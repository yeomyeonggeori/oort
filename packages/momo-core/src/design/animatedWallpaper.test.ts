import { describe, expect, it, vi } from "vitest";
import {
  ANIMATED_WALLPAPER_MAX_BYTES,
  ANIMATED_WALLPAPER_MAX_CHUNKS,
  ANIMATED_WALLPAPER_MAX_DURATION_MS,
  ANIMATED_WALLPAPER_MAX_FRAMES,
  ANIMATED_WALLPAPER_MAX_GIF_SUB_BLOCKS,
  ANIMATED_WALLPAPER_MAX_LONG_SIDE,
  ANIMATED_WALLPAPER_MAX_TOTAL_PIXELS,
  ANIMATED_WALLPAPER_REJECTION_COPY_KEYS,
  ANIMATED_WALLPAPER_REJECTION_REASONS,
  UNSUPPORTED_WALLPAPER_COPY_KEY,
  detectUnsupportedWallpaperBytes,
  inspectAnimatedWallpaper,
  prepareAnimatedWallpaper,
  resolveWallpaperMotion,
  stripAnimatedWallpaperMetadata,
  type AnimatedWallpaperRejectionReason,
} from "./animatedWallpaper";

// =============================================================================
// 움직이는 배경화면(GIF · WebP) 판정 · 상한 · 메타데이터 제거 시험 (#6497).
//
// ADR-0174 증보 2026-11-30 둘째 M1 · M2 · M3 · 수용 기준 1 · 2 · 3 · 3-1을
// 노드에서 바이트 구조로 직접 검증한다.
// =============================================================================

const REASON_SET = new Set<string>(ANIMATED_WALLPAPER_REJECTION_REASONS);

// ---- 바이트 조립 도우미 ---------------------------------------------------------

function ascii(text: string): number[] {
  return Array.from(text, (ch) => ch.charCodeAt(0));
}

function u16le(value: number): [number, number] {
  return [value & 0xff, (value >>> 8) & 0xff];
}

function u24le(value: number): [number, number, number] {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff];
}

function u32le(value: number): [number, number, number, number] {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
}

function u32be(value: number): [number, number, number, number] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

/** ICC.1 헤더(128B) + 태그 1개(`wtpt`)를 갖춘 최소 유효 RGB ICC 프로필을 만든다. */
function buildMinimalIccProfile(tagPayloadBytes = 20): Uint8Array {
  const totalLen = 132 + 12 + tagPayloadBytes;
  const out = new Uint8Array(totalLen);
  out.set(u32be(totalLen), 0); // profile size
  out.set(ascii("mntr"), 12); // display device profile
  out.set(ascii("RGB "), 16); // color space
  out.set(ascii("XYZ "), 20); // PCS
  out.set(ascii("acsp"), 36); // signature
  out.set(u32be(1), 128); // tag count = 1
  out.set(ascii("wtpt"), 132); // tag signature
  out.set(u32be(144), 136); // tag offset
  out.set(u32be(tagPayloadBytes), 140); // tag size
  out.set(ascii("XYZ "), 144); // tag type
  return out;
}

function concatBytes(parts: readonly (readonly number[] | Uint8Array)[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function bytesToLatin1(bytes: Uint8Array): string {
  let text = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    text += String.fromCharCode(...bytes.subarray(i, Math.min(i + step, bytes.length)));
  }
  return text;
}

// ---- GIF 빌더 -----------------------------------------------------------------

interface GifFrameSpec {
  left?: number;
  top?: number;
  width?: number;
  height?: number;
  /** 1/100초 단위. null이면 GCE 생략. */
  delayCs?: number | null;
  /** LZW sub-block들에 채울 총 페이로드 바이트 수(기본 2바이트). */
  payloadBytes?: number;
  minCodeSize?: number;
}

function gifSubBlocks(payload: readonly number[] | Uint8Array): number[] {
  const out: number[] = [];
  let offset = 0;
  while (offset < payload.length) {
    const chunkLen = Math.min(255, payload.length - offset);
    out.push(chunkLen);
    for (let i = 0; i < chunkLen; i += 1) out.push(payload[offset + i]);
    offset += chunkLen;
  }
  out.push(0x00);
  return out;
}

function gifSubBlocksOfSize(totalPayloadBytes: number, fillByte = 0x2a): Uint8Array {
  if (totalPayloadBytes <= 0) return Uint8Array.from([0x00]);
  const fullBlocks = Math.floor(totalPayloadBytes / 255);
  const rem = totalPayloadBytes % 255;
  const totalLen = fullBlocks * 256 + (rem > 0 ? rem + 1 : 0) + 1;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (let i = 0; i < fullBlocks; i += 1) {
    out[pos] = 255;
    out.fill(fillByte, pos + 1, pos + 256);
    pos += 256;
  }
  if (rem > 0) {
    out[pos] = rem;
    out.fill(fillByte, pos + 1, pos + 1 + rem);
    pos += 1 + rem;
  }
  out[pos] = 0x00;
  return out;
}

function gifCommentBlock(text: string): number[] {
  return [0x21, 0xfe, ...gifSubBlocks(ascii(text))];
}

function gifAppExtension(id11: string, payload: readonly number[] | Uint8Array): number[] {
  if (id11.length !== 11) throw new Error("GIF app id must be 11 bytes");
  return [0x21, 0xff, 0x0b, ...ascii(id11), ...gifSubBlocks(payload)];
}

function gifGce(delayCs: number): number[] {
  return [0x21, 0xf9, 0x04, 0x00, ...u16le(delayCs), 0x00, 0x00];
}

function buildGif(options: {
  version?: "GIF89a" | "GIF87a";
  width: number;
  height: number;
  frames: readonly GifFrameSpec[];
  loop?: boolean;
  prefixBlocks?: readonly (readonly number[])[];
  betweenBlocks?: ReadonlyMap<number, readonly (readonly number[])[]>;
  suffixBlocks?: readonly (readonly number[])[];
}): Uint8Array {
  const version = options.version ?? "GIF89a";
  const parts: (readonly number[] | Uint8Array)[] = [];
  // Header + LSD (GCT 2색 = 6바이트)
  parts.push([...ascii(version), ...u16le(options.width), ...u16le(options.height), 0x80, 0x00, 0x00]);
  parts.push([0x00, 0x00, 0x00, 0xff, 0xff, 0xff]); // GCT

  if (options.loop !== false && version === "GIF89a") {
    parts.push(gifAppExtension("NETSCAPE2.0", [0x01, 0x00, 0x00]));
  }
  for (const b of options.prefixBlocks ?? []) parts.push(b);

  options.frames.forEach((frame, idx) => {
    const fw = frame.width ?? options.width;
    const fh = frame.height ?? options.height;
    const left = frame.left ?? 0;
    const top = frame.top ?? 0;
    if (frame.delayCs !== null) {
      const delayCs = frame.delayCs ?? 5;
      if (version === "GIF89a") parts.push(gifGce(delayCs));
    }
    parts.push([0x2c, ...u16le(left), ...u16le(top), ...u16le(fw), ...u16le(fh), 0x00]);
    parts.push([frame.minCodeSize ?? 2]);
    const payloadSize = frame.payloadBytes ?? 2;
    parts.push(gifSubBlocksOfSize(payloadSize, (idx % 200) + 1));
    for (const extra of options.betweenBlocks?.get(idx) ?? []) parts.push(extra);
  });

  for (const b of options.suffixBlocks ?? []) parts.push(b);
  parts.push([0x3b]);
  return concatBytes(parts);
}

/** 정확히 `targetBytes` 길이의 유효한 움직이는 GIF를 만든다. */
function buildExactSizeGif(targetBytes: number, frameCount: number, width = 100, height = 100): Uint8Array {
  const baseFrames: GifFrameSpec[] = Array.from({ length: frameCount }, () => ({
    delayCs: 5,
    payloadBytes: 2,
  }));
  const base = buildGif({ width, height, frames: baseFrames });
  const delta = targetBytes - base.length;
  if (delta < 0) throw new Error(`base GIF (${base.length}) exceeds target (${targetBytes})`);
  if (delta === 0) return base;

  // 마지막 프레임의 이미지 데이터 sub-block 길이를 조절해 정확히 targetBytes에 맞춘다.
  // sub-block 체인 크기 증가량 = delta가 되도록 페이로드 길이를 역산한다.
  // payload P의 sub-block 인코딩 길이 = P + ceil(P / 255) + 1 (P >= 1).
  // 기존 마지막 프레임 payload=2의 인코딩 길이 = 2 + 1 + 1 = 4.
  const wantEncodedLen = 4 + delta;
  // full 255-byte blocks take 256 bytes each; remainder r (1..255) takes r+1 bytes; terminator takes 1 byte.
  // 주의: (wantEncodedLen - 1) % 256 === 1 이면 1바이트만 남아 단일 sub-block(최소 2바이트)으로 못 채우므로
  // 직전 프레임에 1바이트를 옮겨 나머지를 0 또는 >= 2로 만든다.
  const frames = [...baseFrames];
  let remBytes = wantEncodedLen - 1;
  if (remBytes % 256 === 1) {
    frames[0] = { ...frames[0], payloadBytes: 3 }; // +1바이트 소비 → remBytes - 1 (mod 256 === 0)
    remBytes -= 1;
  }
  const full = Math.floor(remBytes / 256);
  const tail = remBytes % 256;
  const lastPayload = full * 255 + (tail > 0 ? tail - 1 : 0);
  frames[frames.length - 1] = { ...frames[frames.length - 1], payloadBytes: lastPayload };
  const exact = buildGif({ width, height, frames });
  if (exact.length !== targetBytes) {
    throw new Error(`exact GIF mismatch: got ${exact.length}, want ${targetBytes}`);
  }
  return exact;
}

// ---- WebP 빌더 ----------------------------------------------------------------

function riffChunk(fourCC: string, payload: readonly number[] | Uint8Array): Uint8Array {
  const padded = payload.length + (payload.length & 1);
  const out = new Uint8Array(8 + padded);
  for (let i = 0; i < 4; i += 1) out[i] = fourCC.charCodeAt(i);
  const size = u32le(payload.length);
  out.set(size, 4);
  out.set(payload, 8);
  return out;
}

function buildVp8Bitstream(width: number, height: number, extraZeroBytes = 0): Uint8Array {
  const out = new Uint8Array(10 + extraZeroBytes);
  // keyframe (bit0=0), start code 9d 01 2a, 14-bit width/height
  out[3] = 0x9d;
  out[4] = 0x01;
  out[5] = 0x2a;
  out[6] = width & 0xff;
  out[7] = (width >>> 8) & 0x3f;
  out[8] = height & 0xff;
  out[9] = (height >>> 8) & 0x3f;
  return out;
}

function buildVp8lBitstream(width: number, height: number, extraBytes = 0): Uint8Array {
  const out = new Uint8Array(5 + extraBytes);
  out[0] = 0x2f;
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  out.set(u32le(bits >>> 0), 1);
  return out;
}

interface WebpFrameSpec {
  /** 픽셀 좌표 (짝수). ANMF에는 /2로 기록된다. */
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  durationMs?: number;
  lossless?: boolean;
  withAlpha?: boolean;
  extraPayloadBytes?: number;
  /** ANMF 내부에 추가 하위 청크를 강제 삽입(오류 시험용). */
  extraSubChunks?: readonly Uint8Array[];
}

function buildAnmfChunk(canvasW: number, canvasH: number, frame: WebpFrameSpec): Uint8Array {
  const x = frame.x ?? 0;
  const y = frame.y ?? 0;
  const fw = frame.width ?? canvasW;
  const fh = frame.height ?? canvasH;
  const dur = frame.durationMs ?? 50;
  const header = [...u24le(Math.floor(x / 2)), ...u24le(Math.floor(y / 2)), ...u24le(fw - 1), ...u24le(fh - 1), ...u24le(dur), 0x00];
  const subChunks: Uint8Array[] = [];
  if (frame.withAlpha) {
    subChunks.push(riffChunk("ALPH", [0x00, 0xaa, 0xbb])); // 홀수 크기 3 + 1바이트 패딩
  }
  if (frame.lossless) {
    subChunks.push(riffChunk("VP8L", buildVp8lBitstream(fw, fh, frame.extraPayloadBytes ?? 0)));
  } else {
    subChunks.push(riffChunk("VP8 ", buildVp8Bitstream(fw, fh, frame.extraPayloadBytes ?? 0)));
  }
  for (const extra of frame.extraSubChunks ?? []) subChunks.push(extra);
  return riffChunk("ANMF", concatBytes([header, ...subChunks]));
}

function wrapRiffWebp(chunks: readonly Uint8Array[]): Uint8Array {
  let payloadLen = 4; // "WEBP"
  for (const c of chunks) payloadLen += c.length;
  const out = new Uint8Array(8 + payloadLen);
  out.set(ascii("RIFF"), 0);
  out.set(u32le(payloadLen), 4);
  out.set(ascii("WEBP"), 8);
  let pos = 12;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

function buildAnimatedWebp(options: {
  width: number;
  height: number;
  frames: readonly WebpFrameSpec[];
  iccp?: Uint8Array;
  exifChunks?: readonly Uint8Array[];
  xmpChunks?: readonly Uint8Array[];
  /** VP8X 플래그 수동 덮어쓰기(거짓 플래그 시험용). */
  vp8xFlagsOverride?: number;
  extraTopChunks?: readonly Uint8Array[];
  /** EXIF/XMP를 ANIM 앞 등 중간에 끼워 넣을지 여부. */
  metadataBeforeAnim?: boolean;
}): Uint8Array {
  const hasIccp = options.iccp !== undefined;
  const hasAlpha = options.frames.some((f) => f.withAlpha);
  const hasExif = (options.exifChunks?.length ?? 0) > 0;
  const hasXmp = (options.xmpChunks?.length ?? 0) > 0;
  const flags =
    options.vp8xFlagsOverride ??
    (0x02 | (hasIccp ? 0x20 : 0) | (hasAlpha ? 0x10 : 0) | (hasExif ? 0x08 : 0) | (hasXmp ? 0x04 : 0));

  const vp8x = riffChunk("VP8X", [flags, 0, 0, 0, ...u24le(options.width - 1), ...u24le(options.height - 1)]);
  const chunks: Uint8Array[] = [vp8x];
  if (options.iccp) chunks.push(riffChunk("ICCP", options.iccp));
  if (options.metadataBeforeAnim) {
    for (const e of options.exifChunks ?? []) chunks.push(riffChunk("EXIF", e));
    for (const x of options.xmpChunks ?? []) chunks.push(riffChunk("XMP ", x));
  }
  chunks.push(riffChunk("ANIM", [0, 0, 0, 0, 0, 0])); // BGRA=0, loopCount=0
  for (const f of options.frames) chunks.push(buildAnmfChunk(options.width, options.height, f));
  if (!options.metadataBeforeAnim) {
    for (const e of options.exifChunks ?? []) chunks.push(riffChunk("EXIF", e));
    for (const x of options.xmpChunks ?? []) chunks.push(riffChunk("XMP ", x));
  }
  for (const extra of options.extraTopChunks ?? []) chunks.push(extra);
  return wrapRiffWebp(chunks);
}

function buildExactSizeWebp(targetBytes: number, frameCount: number, width = 100, height = 100): Uint8Array {
  const frames: WebpFrameSpec[] = Array.from({ length: frameCount }, () => ({ durationMs: 50 }));
  const base = buildAnimatedWebp({ width, height, frames });
  const delta = targetBytes - base.length;
  if (delta < 0) throw new Error(`base WebP (${base.length}) exceeds target (${targetBytes})`);
  if (delta % 2 !== 0) {
    // RIFF 짝수 정렬 때문에 유효한 WebP 파일 크기는 항상 짝수다.
    throw new Error("valid RIFF WebP size must be even");
  }
  frames[frames.length - 1] = { durationMs: 50, extraPayloadBytes: delta };
  const exact = buildAnimatedWebp({ width, height, frames });
  if (exact.length !== targetBytes) {
    throw new Error(`exact WebP mismatch: got ${exact.length}, want ${targetBytes}`);
  }
  return exact;
}

function buildStillSimpleWebp(width: number, height: number, lossless = false, extraBytes = 0): Uint8Array {
  const chunk = lossless
    ? riffChunk("VP8L", buildVp8lBitstream(width, height, extraBytes))
    : riffChunk("VP8 ", buildVp8Bitstream(width, height, extraBytes));
  return wrapRiffWebp([chunk]);
}

function buildStillExtendedWebp(width: number, height: number): Uint8Array {
  const vp8x = riffChunk("VP8X", [0x08, 0, 0, 0, ...u24le(width - 1), ...u24le(height - 1)]);
  const vp8 = riffChunk("VP8 ", buildVp8Bitstream(width, height));
  const exif = riffChunk("EXIF", ascii("Exif\0\0GPS"));
  return wrapRiffWebp([vp8x, vp8, exif]);
}

// ---- 비-GIF/WebP 표본 ---------------------------------------------------------

const STILL_PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, ...ascii("IHDR"), 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0, 0, 0, 0,
  0x00, 0x00, 0x00, 0x00, ...ascii("IEND"), 0xae, 0x42, 0x60, 0x82,
]);

const APNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, ...ascii("IHDR"), 0, 0, 0, 10, 0, 0, 0, 10, 8, 6, 0, 0, 0, 0, 0, 0, 0,
  0x00, 0x00, 0x00, 0x08, ...ascii("acTL"), 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0,
  0x00, 0x00, 0x00, 0x00, ...ascii("IEND"), 0xae, 0x42, 0x60, 0x82,
]);

const STILL_JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xd9]);
const SVG_BYTES = Uint8Array.from(ascii('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'));
const MP4_BYTES = Uint8Array.from([0x00, 0x00, 0x00, 0x18, ...ascii("ftypmp42"), 0, 0, 0, 0, ...ascii("mp42isom")]);
const WEBM_BYTES = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, ...ascii("webm")]);
const MOV_BYTES = Uint8Array.from([0x00, 0x00, 0x00, 0x14, ...ascii("ftypqt  "), 0, 0, 0, 0, ...ascii("qt  ")]);

// ---- WebP/GIF 내부 덩어리 직접 스캔 헬퍼(시험 단정용) ---------------------------

function listWebpChunkIds(bytes: Uint8Array): string[] {
  const ids: string[] = [];
  let at = 12;
  while (at + 8 <= bytes.length) {
    ids.push(String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]));
    const size = (bytes[at + 4] | (bytes[at + 5] << 8) | (bytes[at + 6] << 16) | (bytes[at + 7] << 24)) >>> 0;
    at += 8 + size + (size & 1);
  }
  return ids;
}

function countGifCommentsAndAppIds(bytes: Uint8Array): { comments: number; appIds: string[]; imageCount: number } {
  const gctSize = (bytes[10] & 0x80) !== 0 ? 3 * (1 << ((bytes[10] & 0x07) + 1)) : 0;
  let at = 13 + gctSize;
  let comments = 0;
  const appIds: string[] = [];
  let imageCount = 0;
  const skipSubs = (start: number): number => {
    let p = start;
    while (p < bytes.length) {
      const sz = bytes[p++];
      if (sz === 0) return p;
      p += sz;
    }
    return bytes.length;
  };
  while (at < bytes.length) {
    const b = bytes[at];
    if (b === 0x3b) break;
    if (b === 0x2c) {
      imageCount += 1;
      const lctSize = (bytes[at + 9] & 0x80) !== 0 ? 3 * (1 << ((bytes[at + 9] & 0x07) + 1)) : 0;
      at = skipSubs(at + 11 + lctSize);
    } else if (b === 0x21) {
      const label = bytes[at + 1];
      if (label === 0xf9) {
        at += 8;
      } else if (label === 0xfe) {
        comments += 1;
        at = skipSubs(at + 2);
      } else if (label === 0x01) {
        at = skipSubs(at + 15);
      } else if (label === 0xff) {
        appIds.push(String.fromCharCode(...bytes.subarray(at + 3, at + 14)));
        at = skipSubs(at + 14);
      } else {
        break;
      }
    } else {
      break;
    }
  }
  return { comments, appIds, imageCount };
}

// ---- 결정적 PRNG(무작위 10,000건 시험) -----------------------------------------

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// =============================================================================
// 1. 바이트 판정 · 거짓 확장자 · 선언 종류 무시 (Acceptance #1)
// =============================================================================

describe("1. 바이트 판정: 확장자 · 선언 종류를 속여도 바이트대로 판정한다", () => {
  const animWebp = buildAnimatedWebp({ width: 120, height: 80, frames: [{ durationMs: 50 }, { durationMs: 50 }] });
  const animGif89 = buildGif({ width: 120, height: 80, frames: [{ delayCs: 5 }, { delayCs: 5 }] });
  const animGif87 = buildGif({ version: "GIF87a", width: 64, height: 64, frames: [{ delayCs: null }, { delayCs: null }] });
  const stillGif89 = buildGif({ width: 120, height: 80, frames: [{ delayCs: 5 }] });
  const stillGif87 = buildGif({ version: "GIF87a", width: 64, height: 64, frames: [{ delayCs: null }] });
  const stillWebpLossy = buildStillSimpleWebp(120, 80, false);
  const stillWebpLossless = buildStillSimpleWebp(120, 80, true);
  const stillWebpExtended = buildStillExtendedWebp(120, 80);
  const stillWebpOneFrameAnmf = buildAnimatedWebp({ width: 120, height: 80, frames: [{ durationMs: 50 }] });

  it("움직이는 WebP에 .jpg 확장자와 image/jpeg를 붙여도 움직이는 WebP로 판정한다", () => {
    const direct = inspectAnimatedWallpaper(animWebp);
    const spoofed = inspectAnimatedWallpaper({
      bytes: animWebp,
      fileName: "holiday-photo.jpg",
      mimeType: "image/jpeg",
    });
    expect(direct).toMatchObject({ kind: "animated", format: "webp", width: 120, height: 80, frameCount: 2, durationMs: 100 });
    expect(spoofed).toEqual(direct);
  });

  it("움직이는 GIF(89a · 87a)에 .mp4 · .png · video/mp4를 붙여도 움직이는 GIF로 판정한다", () => {
    const spoof89 = inspectAnimatedWallpaper({ bytes: animGif89, fileName: "clip.mp4", mimeType: "video/mp4" });
    expect(spoof89).toMatchObject({ kind: "animated", format: "gif", width: 120, height: 80, frameCount: 2, durationMs: 100 });
    expect(spoof89).toEqual(inspectAnimatedWallpaper(animGif89));

    const spoof87 = inspectAnimatedWallpaper({ bytes: animGif87, fileName: "still.png", mimeType: "image/png" });
    expect(spoof87).toMatchObject({ kind: "animated", format: "gif", width: 64, height: 64, frameCount: 2, durationMs: 200 });
  });

  it("멈춘 PNG에 .gif와 image/gif를 붙여도 움직이는 파일 아님(not-animated)이다", () => {
    expect(inspectAnimatedWallpaper({ bytes: STILL_PNG, fileName: "fake.gif", mimeType: "image/gif" })).toEqual({
      kind: "not-animated",
    });
    expect(prepareAnimatedWallpaper({ bytes: STILL_PNG, fileName: "fake.gif", mimeType: "image/gif" })).toEqual({
      kind: "not-animated",
    });
  });

  it("닫힌 둘 밖 형식(JPEG · APNG · SVG · MP4 · WebM · MOV)은 .gif/.webp 이름이어도 모두 not-animated다", () => {
    const others: ReadonlyArray<readonly [string, Uint8Array]> = [
      ["JPEG", STILL_JPEG],
      ["APNG", APNG_BYTES],
      ["SVG", SVG_BYTES],
      ["MP4", MP4_BYTES],
      ["WebM", WEBM_BYTES],
      ["MOV", MOV_BYTES],
    ];
    for (const [label, bytes] of others) {
      expect(
        inspectAnimatedWallpaper({ bytes, fileName: "spoofed.gif", mimeType: "image/gif" }),
        `${label} as .gif`
      ).toEqual({ kind: "not-animated" });
      expect(
        inspectAnimatedWallpaper({ bytes, fileName: "spoofed.webp", mimeType: "image/webp" }),
        `${label} as .webp`
      ).toEqual({ kind: "not-animated" });
    }
  });

  it("정상 멈춘 1장 GIF와 멈춘 WebP(단순 손실 · 무손실 · 확장 비애니메이션 · 1장 ANMF)는 not-animated다", () => {
    for (const [label, bytes] of [
      ["GIF89a 1장", stillGif89],
      ["GIF87a 1장", stillGif87],
      ["WebP VP8", stillWebpLossy],
      ["WebP VP8L", stillWebpLossless],
      ["WebP VP8X(anim=0)", stillWebpExtended],
      ["WebP ANMF 1장", stillWebpOneFrameAnmf],
    ] as const) {
      expect(inspectAnimatedWallpaper({ bytes, fileName: "anim.gif", mimeType: "image/gif" }), label).toEqual({
        kind: "not-animated",
      });
    }
  });

  it("3MB를 넘는 일반 멈춘 사진(PNG · 단순 WebP · 1장 GIF)은 file-too-large로 막지 않고 not-animated로 넘긴다", () => {
    const bigPng = new Uint8Array(ANIMATED_WALLPAPER_MAX_BYTES + 1);
    bigPng.set(STILL_PNG, 0);
    expect(inspectAnimatedWallpaper(bigPng)).toEqual({ kind: "not-animated" });

    const bigStillWebp = buildStillSimpleWebp(2000, 1500, false, ANIMATED_WALLPAPER_MAX_BYTES + 100);
    expect(bigStillWebp.length).toBeGreaterThan(ANIMATED_WALLPAPER_MAX_BYTES);
    expect(inspectAnimatedWallpaper(bigStillWebp)).toEqual({ kind: "not-animated" });

    const bigStillGif = buildGif({
      width: 2560,
      height: 1440,
      frames: [{ delayCs: 5, payloadBytes: ANIMATED_WALLPAPER_MAX_BYTES + 100 }],
    });
    expect(bigStillGif.length).toBeGreaterThan(ANIMATED_WALLPAPER_MAX_BYTES);
    expect(inspectAnimatedWallpaper(bigStillGif)).toEqual({ kind: "not-animated" });
  });
});

// =============================================================================
// 2. 상한 다섯 각각의 정확한 경계 표본 (Acceptance #2)
// =============================================================================

describe("2. 상한 다섯 경계: 딱 맞는 값은 통과, 하나 넘는 값은 닫힌 까닭으로 거절 (GIF · WebP)", () => {
  it("파일 크기: 3,000,000바이트 통과 / 3,000,001바이트 거절(file-too-large)", () => {
    // GIF: 정확히 3,000,000 vs 3,000,001
    const gifMax = buildExactSizeGif(ANIMATED_WALLPAPER_MAX_BYTES, 2);
    expect(gifMax.length).toBe(3_000_000);
    expect(inspectAnimatedWallpaper(gifMax)).toMatchObject({ kind: "animated", format: "gif", byteLength: 3_000_000 });

    const gifOver = buildExactSizeGif(ANIMATED_WALLPAPER_MAX_BYTES + 1, 2);
    expect(gifOver.length).toBe(3_000_001);
    expect(inspectAnimatedWallpaper(gifOver)).toEqual({
      kind: "rejected",
      reason: "file-too-large",
      format: "gif",
    });

    // WebP: 정확히 3,000,000 통과
    const webpMax = buildExactSizeWebp(ANIMATED_WALLPAPER_MAX_BYTES, 2);
    expect(webpMax.length).toBe(3_000_000);
    expect(inspectAnimatedWallpaper(webpMax)).toMatchObject({ kind: "animated", format: "webp", byteLength: 3_000_000 });

    // WebP: 3,000,002(RIFF 짝수 정렬 최소 초과) 및 3,000,001(홀수 길이 초과) 모두 거절
    const webpOverEven = buildExactSizeWebp(ANIMATED_WALLPAPER_MAX_BYTES + 2, 2);
    expect(webpOverEven.length).toBe(3_000_002);
    expect(inspectAnimatedWallpaper(webpOverEven)).toEqual({
      kind: "rejected",
      reason: "file-too-large",
      format: "webp",
    });

    // 3,000,001바이트 WebP(실제 길이 = 3,000,001, RIFF 크기 = 3,000,001 - 8)도 반드시 거절
    const webpOverOdd = new Uint8Array(3_000_001);
    webpOverOdd.set(webpMax.subarray(0, 3_000_000), 0);
    webpOverOdd.set(u32le(3_000_001 - 8), 4);
    expect(inspectAnimatedWallpaper(webpOverOdd).kind).toBe("rejected");
  });

  it("긴 변: 1920 통과 / 1921 거절(dimensions-too-large) — 가로 · 세로 모두 검사", () => {
    // GIF
    expect(inspectAnimatedWallpaper(buildGif({ width: 1920, height: 100, frames: [{}, {}] }))).toMatchObject({
      kind: "animated",
      format: "gif",
      width: 1920,
      height: 100,
    });
    expect(inspectAnimatedWallpaper(buildGif({ width: 100, height: 1920, frames: [{}, {}] }))).toMatchObject({
      kind: "animated",
      format: "gif",
      width: 100,
      height: 1920,
    });
    expect(inspectAnimatedWallpaper(buildGif({ width: 1921, height: 100, frames: [{}, {}] }))).toEqual({
      kind: "rejected",
      reason: "dimensions-too-large",
      format: "gif",
    });
    expect(inspectAnimatedWallpaper(buildGif({ width: 100, height: 1921, frames: [{}, {}] }))).toEqual({
      kind: "rejected",
      reason: "dimensions-too-large",
      format: "gif",
    });

    // WebP
    expect(inspectAnimatedWallpaper(buildAnimatedWebp({ width: 1920, height: 100, frames: [{}, {}] }))).toMatchObject({
      kind: "animated",
      format: "webp",
      width: 1920,
      height: 100,
    });
    expect(inspectAnimatedWallpaper(buildAnimatedWebp({ width: 100, height: 1920, frames: [{}, {}] }))).toMatchObject({
      kind: "animated",
      format: "webp",
      width: 100,
      height: 1920,
    });
    expect(inspectAnimatedWallpaper(buildAnimatedWebp({ width: 1921, height: 100, frames: [{}, {}] }))).toEqual({
      kind: "rejected",
      reason: "dimensions-too-large",
      format: "webp",
    });
    expect(inspectAnimatedWallpaper(buildAnimatedWebp({ width: 100, height: 1921, frames: [{}, {}] }))).toEqual({
      kind: "rejected",
      reason: "dimensions-too-large",
      format: "webp",
    });
  });

  it("한 바퀴 길이: 12초(12,000ms) 통과 / 초과 거절(duration-too-long) + 0~10ms 지연 우회 차단", () => {
    // GIF: 10ms 단위이므로 12,000ms vs 12,010ms
    const gif12s = buildGif({ width: 64, height: 64, frames: [{ delayCs: 600 }, { delayCs: 600 }] });
    expect(inspectAnimatedWallpaper(gif12s)).toMatchObject({ kind: "animated", format: "gif", durationMs: 12_000 });

    const gifOver = buildGif({ width: 64, height: 64, frames: [{ delayCs: 600 }, { delayCs: 601 }] });
    expect(inspectAnimatedWallpaper(gifOver)).toEqual({
      kind: "rejected",
      reason: "duration-too-long",
      format: "gif",
    });

    // WebP: 1ms 단위이므로 12,000ms vs 12,001ms
    const webp12s = buildAnimatedWebp({ width: 64, height: 64, frames: [{ durationMs: 6_000 }, { durationMs: 6_000 }] });
    expect(inspectAnimatedWallpaper(webp12s)).toMatchObject({ kind: "animated", format: "webp", durationMs: 12_000 });

    const webpOver = buildAnimatedWebp({ width: 64, height: 64, frames: [{ durationMs: 6_000 }, { durationMs: 6_001 }] });
    expect(inspectAnimatedWallpaper(webpOver)).toEqual({
      kind: "rejected",
      reason: "duration-too-long",
      format: "webp",
    });

    // 0ms · 10ms 지연 스팸으로 12초 상한을 우회하려는 파일(121장 → 실제 웹뷰 12.1초)을 보수적으로 차단
    const gifZeroDelay120 = buildGif({
      width: 32,
      height: 32,
      frames: Array.from({ length: 120 }, () => ({ delayCs: 0 })),
    });
    expect(inspectAnimatedWallpaper(gifZeroDelay120)).toMatchObject({ kind: "animated", durationMs: 12_000 });

    const gifZeroDelay121 = buildGif({
      width: 32,
      height: 32,
      frames: Array.from({ length: 121 }, () => ({ delayCs: 0 })),
    });
    expect(inspectAnimatedWallpaper(gifZeroDelay121)).toEqual({
      kind: "rejected",
      reason: "duration-too-long",
      format: "gif",
    });

    const webpZeroDelay121 = buildAnimatedWebp({
      width: 32,
      height: 32,
      frames: Array.from({ length: 121 }, () => ({ durationMs: 1 })),
    });
    expect(inspectAnimatedWallpaper(webpZeroDelay121)).toEqual({
      kind: "rejected",
      reason: "duration-too-long",
      format: "webp",
    });

    // GIF87a(GCE 없음)도 프레임당 기본 100ms로 계산해 121장은 12초 초과 거절한다.
    const gif87a121 = buildGif({
      version: "GIF87a",
      width: 32,
      height: 32,
      frames: Array.from({ length: 121 }, () => ({ delayCs: null })),
    });
    expect(inspectAnimatedWallpaper(gif87a121)).toEqual({
      kind: "rejected",
      reason: "duration-too-long",
      format: "gif",
    });
  });

  it("장 수: 240장 통과 / 241장 거절(too-many-frames)", () => {
    const gif240 = buildGif({
      width: 64,
      height: 64,
      frames: Array.from({ length: ANIMATED_WALLPAPER_MAX_FRAMES }, () => ({ delayCs: 5 })),
    });
    expect(inspectAnimatedWallpaper(gif240)).toMatchObject({
      kind: "animated",
      format: "gif",
      frameCount: 240,
      durationMs: 12_000,
    });

    const gif241 = buildGif({
      width: 64,
      height: 64,
      frames: Array.from({ length: ANIMATED_WALLPAPER_MAX_FRAMES + 1 }, () => ({ delayCs: 2 })),
    });
    expect(inspectAnimatedWallpaper(gif241)).toEqual({
      kind: "rejected",
      reason: "too-many-frames",
      format: "gif",
    });

    const webp240 = buildAnimatedWebp({
      width: 64,
      height: 64,
      frames: Array.from({ length: ANIMATED_WALLPAPER_MAX_FRAMES }, () => ({ durationMs: 50 })),
    });
    expect(inspectAnimatedWallpaper(webp240)).toMatchObject({
      kind: "animated",
      format: "webp",
      frameCount: 240,
      durationMs: 12_000,
    });

    const webp241 = buildAnimatedWebp({
      width: 64,
      height: 64,
      frames: Array.from({ length: ANIMATED_WALLPAPER_MAX_FRAMES + 1 }, () => ({ durationMs: 20 })),
    });
    expect(inspectAnimatedWallpaper(webp241)).toEqual({
      kind: "rejected",
      reason: "too-many-frames",
      format: "webp",
    });

    // 600장짜리 정상 파일도 청크 상한(too-many-chunks)이 아니라 장 수 상한(too-many-frames)으로 거절된다.
    const gif600 = buildGif({
      width: 32,
      height: 32,
      frames: Array.from({ length: 600 }, () => ({ delayCs: 2 })),
    });
    expect(inspectAnimatedWallpaper(gif600)).toEqual({
      kind: "rejected",
      reason: "too-many-frames",
      format: "gif",
    });
  });

  it("캔버스 넓이 × 장 수: 딱 1억 픽셀 통과 / 100,000,002(+2) 및 101,000,000 거절(total-pixels-too-large)", () => {
    // 1000 × 1000 × 100 = 100,000,000 (딱 1억)
    const gif100m = buildGif({
      width: 1000,
      height: 1000,
      frames: Array.from({ length: 100 }, () => ({ width: 10, height: 10, delayCs: 5 })),
    });
    expect(inspectAnimatedWallpaper(gif100m)).toMatchObject({
      kind: "animated",
      format: "gif",
      totalPixels: ANIMATED_WALLPAPER_MAX_TOTAL_PIXELS,
    });

    // 1187 × 1478 × 57 = 100,000,002 (긴 변 <= 1920, 장 수 <= 240 안에서 가장 가까운 초과값 +2픽셀)
    const gifOver2 = buildGif({
      width: 1187,
      height: 1478,
      frames: Array.from({ length: 57 }, () => ({ width: 10, height: 10, delayCs: 5 })),
    });
    expect(inspectAnimatedWallpaper(gifOver2)).toEqual({
      kind: "rejected",
      reason: "total-pixels-too-large",
      format: "gif",
    });

    // WebP 동일 경계
    const webp100m = buildAnimatedWebp({
      width: 1000,
      height: 1000,
      frames: Array.from({ length: 100 }, () => ({ width: 10, height: 10, durationMs: 50 })),
    });
    expect(inspectAnimatedWallpaper(webp100m)).toMatchObject({
      kind: "animated",
      format: "webp",
      totalPixels: ANIMATED_WALLPAPER_MAX_TOTAL_PIXELS,
    });

    const webpOver2 = buildAnimatedWebp({
      width: 1187,
      height: 1478,
      frames: Array.from({ length: 57 }, () => ({ width: 10, height: 10, durationMs: 50 })),
    });
    expect(inspectAnimatedWallpaper(webpOver2)).toEqual({
      kind: "rejected",
      reason: "total-pixels-too-large",
      format: "webp",
    });

    // 1000 × 1000 × 101 = 101,000,000 (장 수는 240 이하인데 총 픽셀 초과)
    const webpOverFrame = buildAnimatedWebp({
      width: 1000,
      height: 1000,
      frames: Array.from({ length: 101 }, () => ({ width: 10, height: 10, durationMs: 50 })),
    });
    expect(inspectAnimatedWallpaper(webpOverFrame)).toEqual({
      kind: "rejected",
      reason: "total-pixels-too-large",
      format: "webp",
    });
  });

  it("상수 값이 ADR-0174 M2 표와 정확히 일치한다", () => {
    expect(ANIMATED_WALLPAPER_MAX_BYTES).toBe(3_000_000);
    expect(ANIMATED_WALLPAPER_MAX_LONG_SIDE).toBe(1920);
    expect(ANIMATED_WALLPAPER_MAX_DURATION_MS).toBe(12_000);
    expect(ANIMATED_WALLPAPER_MAX_FRAMES).toBe(240);
    expect(ANIMATED_WALLPAPER_MAX_TOTAL_PIXELS).toBe(100_000_000);
  });
});

// =============================================================================
// 3. 낱장 틀 캔버스 밖 · 길이를 속인 덩어리 · 도중에 끊긴 파일 (Acceptance #3)
// =============================================================================

describe("3. 어긋난 컨테이너 · 캔버스 밖 틀 · 길이 속임 · 도중 끊김은 예외 없이 거절한다", () => {
  it("GIF: 낱장 틀이 캔버스 경계 안이면 통과, 1픽셀이라도 밖이면 frame-out-of-bounds로 거절한다", () => {
    const exactFit = buildGif({
      width: 100,
      height: 80,
      frames: [
        { left: 0, top: 0, width: 100, height: 80 },
        { left: 40, top: 30, width: 60, height: 50 },
      ],
    });
    expect(inspectAnimatedWallpaper(exactFit)).toMatchObject({ kind: "animated", format: "gif" });

    const outRight = buildGif({
      width: 100,
      height: 80,
      frames: [
        { left: 0, top: 0, width: 100, height: 80 },
        { left: 41, top: 30, width: 60, height: 50 }, // 41+60 = 101 > 100
      ],
    });
    expect(inspectAnimatedWallpaper(outRight)).toEqual({
      kind: "rejected",
      reason: "frame-out-of-bounds",
      format: "gif",
    });

    const outBottom = buildGif({
      width: 100,
      height: 80,
      frames: [
        { left: 0, top: 0, width: 100, height: 80 },
        { left: 0, top: 31, width: 50, height: 50 }, // 31+50 = 81 > 80
      ],
    });
    expect(inspectAnimatedWallpaper(outBottom)).toEqual({
      kind: "rejected",
      reason: "frame-out-of-bounds",
      format: "gif",
    });
  });

  it("WebP: 낱장 틀이 캔버스 경계 안(2픽셀 좌표 단위 포함)이면 통과, 1픽셀이라도 밖이면 frame-out-of-bounds다", () => {
    const exactFit = buildAnimatedWebp({
      width: 100,
      height: 80,
      frames: [
        { x: 0, y: 0, width: 100, height: 80 },
        { x: 40, y: 30, width: 60, height: 50 },
      ],
    });
    expect(inspectAnimatedWallpaper(exactFit)).toMatchObject({ kind: "animated", format: "webp" });

    const outRight = buildAnimatedWebp({
      width: 100,
      height: 80,
      frames: [
        { x: 0, y: 0, width: 100, height: 80 },
        { x: 42, y: 30, width: 59, height: 50 }, // 42+59 = 101 > 100
      ],
    });
    expect(inspectAnimatedWallpaper(outRight)).toEqual({
      kind: "rejected",
      reason: "frame-out-of-bounds",
      format: "webp",
    });

    const outBottom = buildAnimatedWebp({
      width: 100,
      height: 80,
      frames: [
        { x: 0, y: 0, width: 100, height: 80 },
        { x: 0, y: 32, width: 50, height: 49 }, // 32+49 = 81 > 80
      ],
    });
    expect(inspectAnimatedWallpaper(outBottom)).toEqual({
      kind: "rejected",
      reason: "frame-out-of-bounds",
      format: "webp",
    });
  });

  it("GIF: 평문 확장(그리지 않는 낡은 블록)이 든 파일은 자리와 무관하게 malformed-container로 거절한다", () => {
    // [0x21, 0x01, 0x0C, <12바이트>, <하위 블록 1개>, 0x00]
    const plainText = [0x21, 0x01, 0x0c, ...new Array<number>(12).fill(0), 0x01, 0x41, 0x00];
    const frames = [{ delayCs: 5 }, { delayCs: 5 }];
    // 대조: 같은 파일에서 평문 확장만 빼면 통과한다.
    expect(inspectAnimatedWallpaper(buildGif({ width: 16, height: 16, frames })).kind).toBe("animated");

    const placements = [
      buildGif({ width: 16, height: 16, frames, prefixBlocks: [plainText] }),
      buildGif({ width: 16, height: 16, frames, betweenBlocks: new Map([[0, [plainText]]]) }),
      buildGif({ width: 16, height: 16, frames, suffixBlocks: [plainText] }),
    ];
    for (const bytes of placements) {
      const result = inspectAnimatedWallpaper(bytes);
      expect(result).toMatchObject({ kind: "rejected", reason: "malformed-container" });
      expect(stripAnimatedWallpaperMetadata(bytes).ok).toBe(false);
    }

    // 지연(GCE)과 그림 사이에 끼워도 같다 — 긴 지연이 「지연 없음」으로 읽혀 한 바퀴 상한을 지나는 길이 없다.
    const gceThenPlainText = buildGif({
      width: 16,
      height: 16,
      frames: [{ delayCs: null }, { delayCs: null }],
      prefixBlocks: [gifGce(0xffff), plainText],
      betweenBlocks: new Map([[0, [gifGce(0xffff), plainText]]]),
    });
    expect(inspectAnimatedWallpaper(gceThenPlainText)).toMatchObject({ kind: "rejected", reason: "malformed-container" });
  });

  it("길이를 속인 덩어리(음수 부호 반전 0x80000000 · 0xFFFFFFFF · 초과 길이 · trailing 바이트)를 모두 거절한다", () => {
    const validWebp = buildAnimatedWebp({ width: 64, height: 64, frames: [{}, {}] });

    // 1. RIFF 파일 크기 변조 (0xFFFFFFFF, 0x80000000, 실제+2, 실제-2, 0)
    for (const fakeRiffSize of [0xffffffff, 0x80000000, validWebp.length - 6, validWebp.length - 10, 0]) {
      const mutated = validWebp.slice();
      mutated.set(u32le(fakeRiffSize), 4);
      expect(inspectAnimatedWallpaper(mutated)).toEqual({
        kind: "rejected",
        reason: "malformed-container",
        format: "webp",
      });
    }

    // 2. WebP ANMF 청크 크기 속임 (0xFFFFFFFF, 0x80000000, 실제 끝 초과)
    const anmfPos = bytesToLatin1(validWebp).indexOf("ANMF");
    expect(anmfPos).toBeGreaterThan(30);
    for (const fakeChunkSize of [0xffffffff, 0x80000000, validWebp.length + 100]) {
      const mutated = validWebp.slice();
      mutated.set(u32le(fakeChunkSize), anmfPos + 4);
      expect(inspectAnimatedWallpaper(mutated)).toEqual({
        kind: "rejected",
        reason: "malformed-container",
        format: "webp",
      });
    }

    // 3. WebP ANMF 내부 비트스트림 치수 위조 (ANMF는 64x64인데 내부 VP8은 1920x1920)
    const spoofedFrame = riffChunk(
      "ANMF",
      concatBytes([
        [...u24le(0), ...u24le(0), ...u24le(63), ...u24le(63), ...u24le(50), 0],
        riffChunk("VP8 ", buildVp8Bitstream(1920, 1920)),
      ])
    );
    const vp8x = riffChunk("VP8X", [0x02, 0, 0, 0, ...u24le(63), ...u24le(63)]);
    const anim = riffChunk("ANIM", [0, 0, 0, 0, 0, 0]);
    const validFrame = buildAnmfChunk(64, 64, {});
    expect(inspectAnimatedWallpaper(wrapRiffWebp([vp8x, anim, validFrame, spoofedFrame]))).toEqual({
      kind: "rejected",
      reason: "malformed-container",
      format: "webp",
    });

    // 4. WebP 홀수 청크 패딩 바이트에 0이 아닌 값 은닉
    const oddExifWebp = buildAnimatedWebp({
      width: 64,
      height: 64,
      frames: [{}, {}],
      exifChunks: [Uint8Array.from([1, 2, 3])], // 3바이트(홀수) + 1바이트 패딩
    });
    const dirtyPad = oddExifWebp.slice();
    dirtyPad[dirtyPad.length - 1] = 0x7f;
    expect(inspectAnimatedWallpaper(dirtyPad)).toEqual({
      kind: "rejected",
      reason: "malformed-container",
      format: "webp",
    });

    // 5. GIF sub-block 길이를 실제 파일 끝보다 크게 속임
    const validGif = buildGif({ width: 64, height: 64, frames: [{}, {}] });
    const badSubGif = validGif.slice();
    // 마지막에서 4바이트 앞(두 번째 프레임의 sub-block size=2)을 255로 속인다.
    badSubGif[badSubGif.length - 5] = 0xff;
    expect(inspectAnimatedWallpaper(badSubGif)).toEqual({
      kind: "rejected",
      reason: "malformed-container",
      format: "gif",
    });

    // 6. GIF 트레일러(0x3B) 뒤에 여분 바이트(polyglot) 붙임
    const trailingGif = concatBytes([validGif, ascii("Exif\0\0GPS")]);
    expect(inspectAnimatedWallpaper(trailingGif)).toEqual({
      kind: "rejected",
      reason: "malformed-container",
      format: "gif",
    });

    // 7. GIF 연속 GCE (파싱 차분 차단)
    const doubleGceGif = buildGif({
      width: 64,
      height: 64,
      frames: [{ delayCs: 5 }, { delayCs: 5 }],
      prefixBlocks: [gifGce(500)],
    });
    expect(inspectAnimatedWallpaper(doubleGceGif)).toEqual({
      kind: "rejected",
      reason: "malformed-container",
      format: "gif",
    });
  });

  it("도중에 끊긴 GIF와 WebP(모든 잘림 위치)는 예외 없이 malformed-container로 거절한다", () => {
    const validGif = buildGif({
      width: 32,
      height: 32,
      frames: [{ delayCs: 5, payloadBytes: 6 }, { delayCs: 5, payloadBytes: 6 }],
    });
    // 6바이트(GIF89a 서명 완성) 이후부터 끝 직전까지 모든 바이트 위치에서 잘라 본다.
    for (let cut = 6; cut < validGif.length; cut += 1) {
      const result = inspectAnimatedWallpaper(validGif.subarray(0, cut));
      expect(result, `GIF cut at ${cut}`).toEqual({
        kind: "rejected",
        reason: "malformed-container",
        format: "gif",
      });
    }

    const validWebp = buildAnimatedWebp({
      width: 32,
      height: 32,
      frames: [{ durationMs: 50, withAlpha: true }, { durationMs: 50, lossless: true }],
    });
    // 12바이트(RIFF....WEBP 서명 완성) 이후부터 끝 직전까지 모든 바이트 위치에서 잘라 본다.
    for (let cut = 12; cut < validWebp.length; cut += 1) {
      const result = inspectAnimatedWallpaper(validWebp.subarray(0, cut));
      expect(result, `WebP cut at ${cut}`).toEqual({
        kind: "rejected",
        reason: "malformed-container",
        format: "webp",
      });
    }
  });

  it("머리 글자만 흉내 낸 파일과 은닉 청크(ANMF 안 EXIF · 미지 최상위 청크)를 거절한다", () => {
    const fakeGif = concatBytes([ascii("GIF89a"), SVG_BYTES]);
    expect(inspectAnimatedWallpaper(fakeGif)).toEqual({
      kind: "rejected",
      reason: "malformed-container",
      format: "gif",
    });

    const fakeWebpPayload = concatBytes([ascii("WEBP"), SVG_BYTES]);
    const fakeWebp = concatBytes([ascii("RIFF"), u32le(fakeWebpPayload.length), fakeWebpPayload]);
    expect(inspectAnimatedWallpaper(fakeWebp)).toEqual({
      kind: "rejected",
      reason: "malformed-container",
      format: "webp",
    });

    // ANMF 내부에 EXIF 청크를 숨긴 WebP
    const smuggledExif = buildAnimatedWebp({
      width: 64,
      height: 64,
      frames: [
        { extraSubChunks: [riffChunk("EXIF", ascii("GPS_SECRET"))] },
        {},
      ],
    });
    expect(inspectAnimatedWallpaper(smuggledExif)).toEqual({
      kind: "rejected",
      reason: "malformed-container",
      format: "webp",
    });

    // 최상위에 알 수 없는 청크(JUNK)가 든 WebP
    const unknownChunkWebp = buildAnimatedWebp({
      width: 64,
      height: 64,
      frames: [{}, {}],
      extraTopChunks: [riffChunk("JUNK", ascii("hidden-meta"))],
    });
    expect(inspectAnimatedWallpaper(unknownChunkWebp)).toEqual({
      kind: "rejected",
      reason: "malformed-container",
      format: "webp",
    });
  });

  it("컨테이너 훑기 상한(청크/블록 수 · GIF 하위 블록 수 초과)을 넘는 파일은 too-many-chunks로 거절한다", () => {
    // GIF: 최상위 블록 > ANIMATED_WALLPAPER_MAX_CHUNKS
    const manyComments = Array.from({ length: ANIMATED_WALLPAPER_MAX_CHUNKS + 1 }, () => [0x21, 0xfe, 0x00]);
    const gifTooManyBlocks = buildGif({
      width: 16,
      height: 16,
      frames: [{}, {}],
      prefixBlocks: manyComments,
    });
    expect(inspectAnimatedWallpaper(gifTooManyBlocks)).toEqual({
      kind: "rejected",
      reason: "too-many-chunks",
      format: "gif",
    });

    // GIF: 1바이트 하위 블록 > ANIMATED_WALLPAPER_MAX_GIF_SUB_BLOCKS
    const subBomb = new Uint8Array(2 + (ANIMATED_WALLPAPER_MAX_GIF_SUB_BLOCKS + 1) * 2 + 1);
    subBomb[0] = 0x21;
    subBomb[1] = 0xfe;
    for (let i = 0; i < ANIMATED_WALLPAPER_MAX_GIF_SUB_BLOCKS + 1; i += 1) {
      subBomb[2 + i * 2] = 1;
      subBomb[2 + i * 2 + 1] = 0x41;
    }
    subBomb[subBomb.length - 1] = 0x00;
    const gifTooManySubs = concatBytes([
      [...ascii("GIF89a"), ...u16le(16), ...u16le(16), 0x00, 0x00, 0x00],
      subBomb,
      [0x3b],
    ]);
    expect(inspectAnimatedWallpaper(gifTooManySubs)).toEqual({
      kind: "rejected",
      reason: "too-many-chunks",
      format: "gif",
    });

    // WebP: 최상위 청크 > ANIMATED_WALLPAPER_MAX_CHUNKS
    const manyExif = Array.from({ length: ANIMATED_WALLPAPER_MAX_CHUNKS + 1 }, () => new Uint8Array(0));
    const webpTooManyChunks = buildAnimatedWebp({
      width: 16,
      height: 16,
      frames: [{}, {}],
      exifChunks: manyExif,
    });
    expect(inspectAnimatedWallpaper(webpTooManyChunks)).toEqual({
      kind: "rejected",
      reason: "too-many-chunks",
      format: "webp",
    });
  });
});

// =============================================================================
// 4. 메타데이터 덩어리 걷기 (Acceptance #5)
// =============================================================================

describe("4. 메타데이터 걷기: EXIF · XMP · 주석 0개, 장 수 · 캔버스 크기 · 픽셀 보존, 못 걷으면 거절", () => {
  it("GIF: 모든 주석(0xFE)과 XMP/제조사 응용 확장을 걷고 NETSCAPE2.0 · ICC · 픽셀 · 장 수 · 크기를 보존한다", () => {
    const iccPayload = buildMinimalIccProfile(20);
    const between = new Map<number, readonly (readonly number[])[]>([
      [0, [gifCommentBlock("middle-comment GPSLatitude 37.5")]],
      [1, [gifAppExtension("XMP DataXMP", ascii("<x:xmpmeta>secret-xmp</x:xmpmeta>"))]],
    ]);
    const dirtyGif = buildGif({
      width: 160,
      height: 90,
      frames: [
        { left: 0, top: 0, width: 160, height: 90, delayCs: 10, payloadBytes: 12 },
        { left: 10, top: 5, width: 100, height: 60, delayCs: 15, payloadBytes: 18 },
        { left: 0, top: 0, width: 160, height: 90, delayCs: 20, payloadBytes: 9 },
      ],
      prefixBlocks: [
        gifAppExtension("ICCRGBG1012", iccPayload),
        gifCommentBlock("shot at home"),
        [0x21, 0xfe, 0x00], // 빈 주석
        gifAppExtension("VENDORMETA1", ascii("camera-serial-999")),
      ],
      betweenBlocks: between,
      suffixBlocks: [gifCommentBlock("trailing comment")],
    });
    const originalCopy = dirtyGif.slice();

    // 전제: 원본에는 주석과 XMP가 실제로 들어 있다.
    const beforeScan = countGifCommentsAndAppIds(dirtyGif);
    expect(beforeScan.comments).toBe(4);
    expect(beforeScan.appIds).toContain("XMP DataXMP");
    expect(beforeScan.appIds).toContain("VENDORMETA1");
    expect(inspectAnimatedWallpaper(dirtyGif)).toMatchObject({
      kind: "animated",
      format: "gif",
      width: 160,
      height: 90,
      frameCount: 3,
      durationMs: 450,
      hasMetadata: true,
    });

    const res = stripAnimatedWallpaperMetadata(dirtyGif);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // 입력 배열은 1바이트도 바뀌지 않는다.
    expect(dirtyGif).toEqual(originalCopy);

    // 남은 주석 · XMP · 제조사 메타데이터 덩어리 0개
    const afterScan = countGifCommentsAndAppIds(res.bytes);
    expect(afterScan.comments).toBe(0);
    expect(afterScan.appIds).toEqual(["NETSCAPE2.0", "ICCRGBG1012"]);
    expect(afterScan.imageCount).toBe(3);

    const rawOut = bytesToLatin1(res.bytes);
    for (const secret of ["shot at home", "GPSLatitude", "xmpmeta", "secret-xmp", "camera-serial-999", "trailing comment"]) {
      expect(rawOut, secret).not.toContain(secret);
    }

    // 장 수 · 캔버스 크기 · 길이 보존 + 재검사 동일 & hasMetadata === false
    expect(res.width).toBe(160);
    expect(res.height).toBe(90);
    expect(res.frameCount).toBe(3);
    expect(res.durationMs).toBe(450);
    expect(res.strippedMetadata).toBe(true);
    expect(res.bytes.length).toBeLessThan(dirtyGif.length);

    expect(inspectAnimatedWallpaper(res.bytes)).toEqual({
      kind: "animated",
      format: "gif",
      byteLength: res.bytes.length,
      width: 160,
      height: 90,
      frameCount: 3,
      durationMs: 450,
      totalPixels: 160 * 90 * 3,
      hasMetadata: false,
    });

    // 멱등: 한 번 더 걷으면 바이트가 그대로이고 strippedMetadata === false
    const twice = stripAnimatedWallpaperMetadata(res.bytes);
    expect(twice.ok).toBe(true);
    if (twice.ok) {
      expect(twice.bytes).toEqual(res.bytes);
      expect(twice.strippedMetadata).toBe(false);
    }
  });

  it("WebP: 모든 EXIF · XMP 청크를 걷고 VP8X 플래그 · RIFF 크기를 갱신하며 ICCP · 픽셀 · 장 수 · 크기를 보존한다", () => {
    const iccp = buildMinimalIccProfile(5); // 홀수 크기(149B) 유효 ICCP
    const dirtyWebp = buildAnimatedWebp({
      width: 200,
      height: 120,
      iccp,
      frames: [
        { x: 0, y: 0, width: 200, height: 120, durationMs: 60, withAlpha: true },
        { x: 20, y: 10, width: 100, height: 80, durationMs: 80, lossless: true },
      ],
      exifChunks: [Uint8Array.from(ascii("Exif\0\0GPSLongitude127"))], // 홀수 크기 21 + 1바이트 패딩
      xmpChunks: [
        Uint8Array.from(ascii("<x:xmpmeta>author-meta</x:xmpmeta>")),
        Uint8Array.from(ascii("<x:xmpmeta>dup-xmp</x:xmpmeta>")),
      ],
    });
    const originalCopy = dirtyWebp.slice();

    // 전제: 원본에 EXIF · XMP 청크와 VP8X 메타 비트가 실제로 존재한다.
    expect(listWebpChunkIds(dirtyWebp)).toEqual(["VP8X", "ICCP", "ANIM", "ANMF", "ANMF", "EXIF", "XMP ", "XMP "]);
    expect(dirtyWebp[20] & 0x0c).toBe(0x0c);

    const res = prepareAnimatedWallpaper(dirtyWebp);
    expect(res.kind).toBe("animated");
    if (res.kind !== "animated") return;

    // 입력 배열 불변
    expect(dirtyWebp).toEqual(originalCopy);

    // 남은 EXIF · XMP 청크 0개, ICCP · ANIM · ANMF 보존
    expect(listWebpChunkIds(res.bytes)).toEqual(["VP8X", "ICCP", "ANIM", "ANMF", "ANMF"]);
    // VP8X flags: EXIF(0x08) · XMP(0x04) === 0, ICCP(0x20) · Alpha(0x10) · Anim(0x02) 보존
    expect(res.bytes[20] & 0x0c).toBe(0);
    expect(res.bytes[20] & 0x32).toBe(0x32);
    // RIFF 크기 정확히 일치
    const riffSize =
      (res.bytes[4] | (res.bytes[5] << 8) | (res.bytes[6] << 16) | (res.bytes[7] << 24)) >>> 0;
    expect(riffSize).toBe(res.bytes.length - 8);

    const rawOut = bytesToLatin1(res.bytes);
    for (const secret of ["GPSLongitude", "author-meta", "dup-xmp"]) {
      expect(rawOut, secret).not.toContain(secret);
    }

    // 장 수 · 캔버스 크기 · 길이 보존 + 재검사 hasMetadata === false
    expect(res.width).toBe(200);
    expect(res.height).toBe(120);
    expect(res.frameCount).toBe(2);
    expect(res.durationMs).toBe(140);
    expect(res.strippedMetadata).toBe(true);
    expect(inspectAnimatedWallpaper(res.bytes)).toMatchObject({
      kind: "animated",
      format: "webp",
      width: 200,
      height: 120,
      frameCount: 2,
      durationMs: 140,
      hasMetadata: false,
    });

    // 멱등
    const twice = stripAnimatedWallpaperMetadata(res.bytes);
    expect(twice.ok).toBe(true);
    if (twice.ok) {
      expect(twice.bytes).toEqual(res.bytes);
      expect(twice.strippedMetadata).toBe(false);
    }
  });

  it("WebP: VP8X 메타 비트를 거짓으로 0으로 숨긴 EXIF/XMP와 ANIM 앞 EXIF도 모두 걷는다", () => {
    const sneakyWebp = buildAnimatedWebp({
      width: 64,
      height: 64,
      frames: [{}, {}],
      exifChunks: [Uint8Array.from(ascii("Exif\0\0HiddenGPS"))],
      xmpChunks: [Uint8Array.from(ascii("<x:xmpmeta>hidden</x:xmpmeta>"))],
      vp8xFlagsOverride: 0x02, // EXIF(0x08) · XMP(0x04) 비트를 고의로 0으로 속임
      metadataBeforeAnim: true,
    });
    expect(sneakyWebp[20] & 0x0c).toBe(0);

    const res = stripAnimatedWallpaperMetadata(sneakyWebp);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(listWebpChunkIds(res.bytes)).toEqual(["VP8X", "ANIM", "ANMF", "ANMF"]);
    expect(bytesToLatin1(res.bytes)).not.toContain("HiddenGPS");
    expect(bytesToLatin1(res.bytes)).not.toContain("hidden");

    // 반대 경우: EXIF/XMP 청크가 없는데 VP8X 메타 비트만 켜진 파일도 비트를 0으로 정리한다.
    const flagOnlyWebp = buildAnimatedWebp({
      width: 64,
      height: 64,
      frames: [{}, {}],
      vp8xFlagsOverride: 0x02 | 0x08 | 0x04,
    });
    expect(inspectAnimatedWallpaper(flagOnlyWebp)).toMatchObject({ kind: "animated", hasMetadata: true });
    const cleanedFlag = stripAnimatedWallpaperMetadata(flagOnlyWebp);
    expect(cleanedFlag.ok).toBe(true);
    if (cleanedFlag.ok) {
      expect(cleanedFlag.bytes[20] & 0x0c).toBe(0);
      expect(inspectAnimatedWallpaper(cleanedFlag.bytes)).toMatchObject({ kind: "animated", hasMetadata: false });
    }
  });

  it("GIF: ANIMEXTS1.0 반복 확장도 보존하고 런타임 비정상 입력에는 예외 없이 거절한다", () => {
    const animExtsGif = buildGif({
      width: 40,
      height: 40,
      loop: false,
      prefixBlocks: [gifAppExtension("ANIMEXTS1.0", [0x01, 0x00, 0x00]), gifCommentBlock("strip-me")],
      frames: [{ delayCs: 5 }, { delayCs: 5 }],
    });
    const stripped = stripAnimatedWallpaperMetadata(animExtsGif);
    expect(stripped.ok).toBe(true);
    if (stripped.ok) {
      const scan = countGifCommentsAndAppIds(stripped.bytes);
      expect(scan.comments).toBe(0);
      expect(scan.appIds).toEqual(["ANIMEXTS1.0"]);
    }

    // 런타임 방어: 잘못된 타입이 들어와도 예외 0건
    expect(inspectAnimatedWallpaper(null as unknown as Uint8Array)).toEqual({
      kind: "rejected",
      reason: "malformed-container",
    });
    expect(stripAnimatedWallpaperMetadata(undefined as unknown as Uint8Array)).toEqual({
      ok: false,
      reason: "malformed-container",
    });
  });

  it("걷지 못하는 파일(비움직임 · 깨진 컨테이너 · 상한 초과)은 stripAnimatedWallpaperMetadata가 거절한다", () => {
    const brokenGif = buildGif({ width: 32, height: 32, frames: [{}, {}], prefixBlocks: [gifCommentBlock("abc")] });
    const truncatedGif = brokenGif.subarray(0, brokenGif.length - 3);

    const brokenWebp = buildAnimatedWebp({
      width: 32,
      height: 32,
      frames: [{}, {}],
      exifChunks: [Uint8Array.from(ascii("ExifGPS"))],
    });
    const truncatedWebp = brokenWebp.subarray(0, brokenWebp.length - 2);

    const oversizedGif = buildGif({ width: 1921, height: 64, frames: [{}, {}] });
    const stillGif = buildGif({ width: 32, height: 32, frames: [{}] });

    for (const [label, bytes, expectedReason] of [
      ["빈 입력", new Uint8Array(0), "metadata-strip-failed"],
      ["멈춘 PNG", STILL_PNG, "metadata-strip-failed"],
      ["멈춘 1장 GIF", stillGif, "metadata-strip-failed"],
      ["도중 끊긴 GIF", truncatedGif, "malformed-container"],
      ["도중 끊긴 WebP", truncatedWebp, "malformed-container"],
      ["상한 초과 GIF", oversizedGif, "dimensions-too-large"],
    ] as ReadonlyArray<readonly [string, Uint8Array, AnimatedWallpaperRejectionReason]>) {
      const out = stripAnimatedWallpaperMetadata(bytes);
      expect(out.ok, label).toBe(false);
      if (!out.ok) expect(out.reason, label).toBe(expectedReason);
    }
  });
});

// =============================================================================
// 5. 무작위 · 변조 입력 10,000개 퍼징 (Acceptance #4 & ADR-0174 수용 기준 3-1)
// =============================================================================

describe("5. 무작위 · 변조 입력 10,000개: 예외 0건 · 끝나지 않는 훑기 0건 · 재훑기 결정성", () => {
  it("10,000개 입력(순수 난수 + GIF/WebP 구조 변조 · 잘림 · 길이 속임 · 청크 폭탄)에서 예외 0건이고 결정적이다", () => {
    const rand = mulberry32(0x6497cafe);
    const randInt = (maxExclusive: number): number => Math.floor(rand() * maxExclusive);

    const seedGif = buildGif({
      width: 48,
      height: 48,
      frames: [{ delayCs: 5, payloadBytes: 10 }, { delayCs: 8, payloadBytes: 12 }],
      prefixBlocks: [gifCommentBlock("seed-comment"), gifAppExtension("XMP DataXMP", ascii("<xmp/>"))],
    });
    const seedWebp = buildAnimatedWebp({
      width: 48,
      height: 48,
      iccp: buildMinimalIccProfile(20),
      frames: [
        { durationMs: 50, withAlpha: true },
        { durationMs: 70, lossless: true },
      ],
      exifChunks: [Uint8Array.from(ascii("Exif\0\0seed"))],
      xmpChunks: [Uint8Array.from(ascii("<xmp/>"))],
    });

    const mutateBytes = (base: Uint8Array): Uint8Array => {
      const mode = randInt(5);
      if (mode === 0) {
        // 임의 위치 자르기
        return base.subarray(0, randInt(base.length + 1)).slice();
      }
      if (mode === 1) {
        // 임의 1~8바이트 뒤집기
        const copy = base.slice();
        const flips = 1 + randInt(8);
        for (let f = 0; f < flips; f += 1) {
          copy[randInt(copy.length)] = randInt(256);
        }
        return copy;
      }
      if (mode === 2) {
        // 32비트 극단값(0xFFFFFFFF / 0x80000000 / 0) 삽입
        const copy = base.slice();
        if (copy.length >= 8) {
          const at = randInt(copy.length - 4);
          const extreme = [0xffffffff, 0x80000000, 0x7fffffff, 0][randInt(4)];
          copy.set(u32le(extreme), at);
        }
        return copy;
      }
      if (mode === 3) {
        // 앞·뒤에 무작위 바이트 덧붙이기
        const extra = new Uint8Array(1 + randInt(64));
        for (let i = 0; i < extra.length; i += 1) extra[i] = randInt(256);
        return concatBytes([base, extra]);
      }
      // 중간 청크/바이트 반복 폭탄 (청크 상한 시험)
      const repeat = 1 + randInt(16);
      const sliceStart = Math.min(base.length, 12 + randInt(Math.max(1, base.length - 12)));
      const sliceEnd = Math.min(base.length, sliceStart + 1 + randInt(20));
      const piece = base.subarray(sliceStart, sliceEnd);
      const parts: Uint8Array[] = [base.subarray(0, sliceStart)];
      for (let r = 0; r < repeat; r += 1) parts.push(piece);
      parts.push(base.subarray(sliceEnd));
      return concatBytes(parts);
    };

    const TOTAL = 10_000;
    let animatedHits = 0;
    let rejectedHits = 0;
    let notAnimatedHits = 0;

    for (let i = 0; i < TOTAL; i += 1) {
      let sample: Uint8Array;
      if (i < 2_000) {
        // 완전 무작위 바이트 (0..512바이트)
        const len = randInt(513);
        sample = new Uint8Array(len);
        for (let b = 0; b < len; b += 1) sample[b] = randInt(256);
      } else if (i < 4_500) {
        sample = mutateBytes(seedGif);
      } else if (i < 7_000) {
        sample = mutateBytes(seedWebp);
      } else if (i < 8_500) {
        // GIF 머리글자 + 무작위 바이트
        const len = 6 + randInt(256);
        sample = new Uint8Array(len);
        sample.set(ascii(i % 2 === 0 ? "GIF89a" : "GIF87a"), 0);
        for (let b = 6; b < len; b += 1) sample[b] = randInt(256);
      } else {
        // RIFF + 실제/거짓 크기 + WEBP 머리글자 + 무작위 바이트
        const len = 12 + randInt(256);
        sample = new Uint8Array(len);
        sample.set(ascii("RIFF"), 0);
        sample.set(u32le(i % 2 === 0 ? len - 8 : randInt(0x10000)), 4);
        sample.set(ascii("WEBP"), 8);
        for (let b = 12; b < len; b += 1) sample[b] = randInt(256);
      }

      const first = inspectAnimatedWallpaper(sample);
      const second = inspectAnimatedWallpaper(sample);
      expect(second).toEqual(first);

      if (first.kind === "animated") {
        animatedHits += 1;
        const stripped = stripAnimatedWallpaperMetadata(sample);
        if (stripped.ok) {
          const after = inspectAnimatedWallpaper(stripped.bytes);
          expect(after.kind).toBe("animated");
          if (after.kind === "animated") {
            expect(after.hasMetadata).toBe(false);
            expect(after.format).toBe(first.format);
            expect(after.width).toBe(first.width);
            expect(after.height).toBe(first.height);
            expect(after.frameCount).toBe(first.frameCount);
            expect(after.durationMs).toBe(first.durationMs);
          }
        } else {
          expect(REASON_SET.has(stripped.reason)).toBe(true);
        }
      } else if (first.kind === "rejected") {
        rejectedHits += 1;
        expect(REASON_SET.has(first.reason)).toBe(true);
        const prepared = prepareAnimatedWallpaper(sample);
        expect(prepared).toEqual(first);
      } else {
        notAnimatedHits += 1;
        const stripped = stripAnimatedWallpaperMetadata(sample);
        expect(stripped.ok).toBe(false);
      }
    }

    // 세 갈래가 모두 실제로 밟혔음을 확인한다(한 갈래만 돈 헛된 초록 방지).
    expect(animatedHits).toBeGreaterThan(0);
    expect(rejectedHits).toBeGreaterThan(1_000);
    expect(notAnimatedHits).toBeGreaterThan(1_000);
  });
});

// =============================================================================
// 6. 최대 크기 파일(3,000,000바이트 · 240장) 통과 확인 (Acceptance #6)
// =============================================================================

describe("6. 최대 크기 표본(3,000,000바이트 · 240장) 훑기와 메타데이터 걷기", () => {
  it("GIF 3,000,000바이트 · 240장 파일을 통과시키고 prepare 결과도 일관적이다", () => {
    const maxGif = buildExactSizeGif(ANIMATED_WALLPAPER_MAX_BYTES, ANIMATED_WALLPAPER_MAX_FRAMES, 640, 640);
    expect(maxGif.length).toBe(3_000_000);

    const verdict = inspectAnimatedWallpaper(maxGif);
    expect(verdict).toEqual({
      kind: "animated",
      format: "gif",
      byteLength: 3_000_000,
      width: 640,
      height: 640,
      frameCount: 240,
      durationMs: 12_000,
      totalPixels: 640 * 640 * 240,
      hasMetadata: false,
    });

    const prepared = prepareAnimatedWallpaper(maxGif);
    expect(prepared.kind).toBe("animated");
    if (prepared.kind === "animated") {
      expect(prepared.byteLength).toBe(3_000_000);
      expect(prepared.frameCount).toBe(240);
    }
  });

  it("WebP 3,000,000바이트 · 240장 파일을 통과시키고 prepare 결과도 일관적이다", () => {
    const maxWebp = buildExactSizeWebp(ANIMATED_WALLPAPER_MAX_BYTES, ANIMATED_WALLPAPER_MAX_FRAMES, 640, 640);
    expect(maxWebp.length).toBe(3_000_000);

    const verdict = inspectAnimatedWallpaper(maxWebp);
    expect(verdict).toEqual({
      kind: "animated",
      format: "webp",
      byteLength: 3_000_000,
      width: 640,
      height: 640,
      frameCount: 240,
      durationMs: 12_000,
      totalPixels: 640 * 640 * 240,
      hasMetadata: false,
    });

    const prepared = prepareAnimatedWallpaper(maxWebp);
    expect(prepared.kind).toBe("animated");
    if (prepared.kind === "animated") {
      expect(prepared.byteLength).toBe(3_000_000);
      expect(prepared.frameCount).toBe(240);
    }
  });
});

// =============================================================================
// 7. 정적 · 런타임 보안 가드: 네트워크 0건 · 이름/MIME 분기 0곳 (Acceptance #1 · #7)
// =============================================================================

const nodeModule = <T>(name: string) => import(/* @vite-ignore */ name) as Promise<T>;
const { existsSync, readFileSync } = await nodeModule<{
  existsSync(path: string): boolean;
  readFileSync(path: string, encoding: "utf8"): string;
}>("node:fs");
const { dirname, join, resolve } = await nodeModule<{
  dirname(path: string): string;
  join(...paths: string[]): string;
  resolve(...paths: string[]): string;
}>("node:path");

function findAnimatedWallpaperSource(): string {
  let dir = resolve(".");
  for (let i = 0; i < 8; i += 1) {
    const direct = join(dir, "src/design/animatedWallpaper.ts");
    if (existsSync(direct)) return direct;
    const fromRoot = join(dir, "packages/momo-core/src/design/animatedWallpaper.ts");
    if (existsSync(fromRoot)) return fromRoot;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("animatedWallpaper.ts not found");
}

describe("7. 소스 정적 · 런타임 가드: 네트워크 호출 0건 · 파일 이름/MIME 참조 0건", () => {
  const rawSource = readFileSync(findAnimatedWallpaperSource(), "utf8");
  // 주석만 제거(블록 주석 + 줄 주석)한 실제 실행/타입 코드
  const codeOnly = rawSource.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

  const FORBIDDEN: ReadonlyArray<readonly [string, RegExp]> = [
    ["fetch", /\bfetch\s*\(/],
    ["XMLHttpRequest", /\bXMLHttpRequest\b/],
    ["sendBeacon", /\bsendBeacon\b/],
    ["WebSocket", /\bWebSocket\b/],
    ["EventSource", /\bEventSource\b/],
    ["http URL", /["'`]https?:/i],
    ["blob: URL", /\bblob:|createObjectURL/],
    ["fileName 분기", /\.fileName\b/],
    ["mimeType 분기", /\.mimeType\b/],
  ];

  it("animatedWallpaper.ts에 네트워크 호출과 fileName/mimeType 읽기가 0건이다", () => {
    const hits = FORBIDDEN.filter(([, re]) => re.test(codeOnly)).map(([name]) => name);
    expect(hits).toEqual([]);
  });

  it("자기 점검: 금지된 호출이나 .fileName 분기를 심으면 위 패턴이 잡는다", () => {
    const planted = [
      ["fetch", 'export const x = () => fetch("/x");'],
      ["fileName 분기", 'export const x = (i: { fileName?: string }) => i.fileName?.endsWith(".gif");'],
      ["mimeType 분기", 'export const x = (i: { mimeType?: string }) => i.mimeType === "image/webp";'],
    ] as const;
    for (const [name, snippet] of planted) {
      const found = FORBIDDEN.filter(([, re]) => re.test(snippet)).map(([k]) => k);
      expect(found, name).toContain(name);
    }
  });

  it("런타임에서도 GIF · WebP 판정과 메타데이터 걷기 동안 네트워크 요청은 0건이다", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const gif = buildGif({
        width: 40,
        height: 40,
        frames: [{ delayCs: 5 }, { delayCs: 5 }],
        prefixBlocks: [gifCommentBlock("meta")],
      });
      const webp = buildAnimatedWebp({
        width: 40,
        height: 40,
        frames: [{ durationMs: 50 }, { durationMs: 50 }],
        exifChunks: [Uint8Array.from(ascii("Exif\0\0meta"))],
      });
      expect(inspectAnimatedWallpaper(gif).kind).toBe("animated");
      expect(stripAnimatedWallpaperMetadata(gif).ok).toBe(true);
      expect(prepareAnimatedWallpaper(webp).kind).toBe("animated");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

// =============================================================================
// 8. 첫 조각 보안 검수 낮음 항목 보강 + 닫힌 둘 밖 판정 + 움직임 판정 (#6628)
// =============================================================================

describe("8. 허용된 응용 확장 몸통 검사 · 멈춘 파일 판정 일치 · 닫힌 둘 밖 판정 · 움직임 판정", () => {
  it("허용된 응용 확장(NETSCAPE2.0 · ANIMEXTS1.0 · ICCRGBG1012 · WebP ICCP)에 규격 밖 몸통이나 비밀 문자열을 숨기면 거절한다", () => {
    // 1) NETSCAPE2.0에 3바이트 looping 뒤에 추가 sub-block으로 비밀 문자열 은닉
    const smuggledNetscape = [
      0x21, 0xff, 0x0b, ...ascii("NETSCAPE2.0"),
      0x03, 0x01, 0x00, 0x00,
      0x06, ...ascii("SECRET"),
      0x00,
    ];
    expect(
      inspectAnimatedWallpaper(
        buildGif({ width: 32, height: 32, loop: false, prefixBlocks: [smuggledNetscape], frames: [{}, {}] })
      )
    ).toEqual({ kind: "rejected", reason: "malformed-container", format: "gif" });

    // 2) NETSCAPE2.0 sub-block ID가 0x01이 아닌 경우(예: 0x02 buffering)
    const nonLoopNetscape = [0x21, 0xff, 0x0b, ...ascii("NETSCAPE2.0"), 0x03, 0x02, 0x00, 0x00, 0x00];
    expect(
      inspectAnimatedWallpaper(
        buildGif({ width: 32, height: 32, loop: false, prefixBlocks: [nonLoopNetscape], frames: [{}, {}] })
      )
    ).toEqual({ kind: "rejected", reason: "malformed-container", format: "gif" });

    // 3) ANIMEXTS1.0에 임의 텍스트 은닉
    const smuggledAnimExts = gifAppExtension("ANIMEXTS1.0", ascii("GPS_COORDS"));
    expect(
      inspectAnimatedWallpaper(
        buildGif({ width: 32, height: 32, loop: false, prefixBlocks: [smuggledAnimExts], frames: [{}, {}] })
      )
    ).toEqual({ kind: "rejected", reason: "malformed-container", format: "gif" });

    // 4) ICCRGBG1012에 가짜 4바이트 또는 EXIF 텍스트 위장
    const fakeGifIcc = gifAppExtension("ICCRGBG1012", ascii("Exif\0\0GPS"));
    expect(
      inspectAnimatedWallpaper(
        buildGif({ width: 32, height: 32, prefixBlocks: [fakeGifIcc], frames: [{}, {}] })
      )
    ).toEqual({ kind: "rejected", reason: "malformed-container", format: "gif" });

    // 5) ICCRGBG1012 유효 ICC 프로필 뒤에 꼬리 바이트를 덧붙여 profileSize와 어긋나게 함
    const validIcc = buildMinimalIccProfile(20);
    const trailingIcc = concatBytes([validIcc, ascii("HIDDEN")]);
    expect(
      inspectAnimatedWallpaper(
        buildGif({ width: 32, height: 32, prefixBlocks: [gifAppExtension("ICCRGBG1012", trailingIcc)], frames: [{}, {}] })
      )
    ).toEqual({ kind: "rejected", reason: "malformed-container", format: "gif" });

    // 6) WebP ICCP에 임의 텍스트 위장
    const fakeWebpIcc = buildAnimatedWebp({
      width: 32,
      height: 32,
      iccp: Uint8Array.from(ascii("Exif\0\0GPS")),
      frames: [{}, {}],
    });
    expect(inspectAnimatedWallpaper(fakeWebpIcc)).toEqual({
      kind: "rejected",
      reason: "malformed-container",
      format: "webp",
    });

    // 양성 대조: 정상 ICC 프로필을 넣은 GIF · WebP는 통과한다
    expect(
      inspectAnimatedWallpaper(
        buildGif({ width: 32, height: 32, prefixBlocks: [gifAppExtension("ICCRGBG1012", validIcc)], frames: [{}, {}] })
      ).kind
    ).toBe("animated");
    expect(
      inspectAnimatedWallpaper(buildAnimatedWebp({ width: 32, height: 32, iccp: validIcc, frames: [{}, {}] })).kind
    ).toBe("animated");
  });

  it("멈춘 1장 GIF와 멈춘 확장 WebP(ANIM=0)의 사소한 구조 변형은 거절하지 않고 not-animated로 사진 길에 넘긴다", () => {
    const plainText = [0x21, 0x01, 0x0c, ...new Array<number>(12).fill(0), 0x01, 0x41, 0x00];

    // 1장 GIF + 평문 확장 → not-animated (2장 이상은 malformed-container 유지)
    expect(inspectAnimatedWallpaper(buildGif({ width: 32, height: 32, frames: [{}], prefixBlocks: [plainText] }))).toEqual({
      kind: "not-animated",
    });
    // 1장 GIF + 연속 GCE → not-animated
    expect(inspectAnimatedWallpaper(buildGif({ width: 32, height: 32, frames: [{ delayCs: 5 }], prefixBlocks: [gifGce(10)] }))).toEqual({
      kind: "not-animated",
    });
    // 1장 GIF + 트레일러 뒤 패딩 바이트 → not-animated
    const stillGifWithTrailing = concatBytes([buildGif({ width: 32, height: 32, frames: [{}] }), [0x00, 0x00]]);
    expect(inspectAnimatedWallpaper(stillGifWithTrailing)).toEqual({ kind: "not-animated" });

    // 멈춘 확장 WebP(VP8X ANIM=0): ICCP 플래그 불일치 · 비애니메이션 보조 청크 → not-animated
    const vp8xMissingIccp = riffChunk("VP8X", [0x20, 0, 0, 0, ...u24le(63), ...u24le(63)]); // ICCP=1, ANIM=0
    const vp8Chunk = riffChunk("VP8 ", buildVp8Bitstream(64, 64));
    const auxChunk = riffChunk("META", ascii("extra"));
    expect(inspectAnimatedWallpaper(wrapRiffWebp([vp8xMissingIccp, vp8Chunk, auxChunk]))).toEqual({
      kind: "not-animated",
    });

    // 음성 대조: VP8X ANIM=0인데 ANIM/ANMF를 숨긴 기만 파일은 여전히 거절한다
    const vp8xStill = riffChunk("VP8X", [0x00, 0, 0, 0, ...u24le(63), ...u24le(63)]);
    const animChunk = riffChunk("ANIM", [0, 0, 0, 0, 0, 0]);
    expect(inspectAnimatedWallpaper(wrapRiffWebp([vp8xStill, animChunk, vp8Chunk]))).toEqual({
      kind: "rejected",
      reason: "malformed-container",
      format: "webp",
    });
  });

  it("detectUnsupportedWallpaperBytes는 APNG · SVG · 영상 · 움직이는 AVIF를 바이트만으로 가려내고 일반 사진은 통과시킨다", () => {
    expect(detectUnsupportedWallpaperBytes(APNG_BYTES)).toBe("apng");
    expect(detectUnsupportedWallpaperBytes(SVG_BYTES)).toBe("svg");
    expect(detectUnsupportedWallpaperBytes(Uint8Array.from(ascii('  <?xml version="1.0"?><!-- x --><svg/>')))).toBe("svg");
    expect(detectUnsupportedWallpaperBytes(Uint8Array.from(ascii("<!DOCTYPE svg PUBLIC \"-//W3C//DTD SVG 1.1//EN\">")))).toBe("svg");
    expect(detectUnsupportedWallpaperBytes(MP4_BYTES)).toBe("video");
    expect(detectUnsupportedWallpaperBytes(WEBM_BYTES)).toBe("video");
    expect(detectUnsupportedWallpaperBytes(MOV_BYTES)).toBe("video");
    expect(detectUnsupportedWallpaperBytes(Uint8Array.from([...ascii("RIFF"), 12, 0, 0, 0, ...ascii("AVI ")]))).toBe("video");
    expect(detectUnsupportedWallpaperBytes(Uint8Array.from([0, 0, 0, 20, ...ascii("ftypavis"), 0, 0, 0, 0, ...ascii("avif")]))).toBe("animated-avif");

    // 양성 대조: 일반 멈춘 사진(PNG · JPEG · 멈춘 HEIC · 멈춘 AVIF · GIF · WebP)은 null
    expect(detectUnsupportedWallpaperBytes(STILL_PNG)).toBeNull();
    expect(detectUnsupportedWallpaperBytes(STILL_JPEG)).toBeNull();
    expect(detectUnsupportedWallpaperBytes(Uint8Array.from([0, 0, 0, 20, ...ascii("ftypheic"), 0, 0, 0, 0, ...ascii("mif1")]))).toBeNull();
    expect(detectUnsupportedWallpaperBytes(Uint8Array.from([0, 0, 0, 20, ...ascii("ftypavif"), 0, 0, 0, 0, ...ascii("mif1")]))).toBeNull();
    // 1장 acTL PNG는 멈춘 PNG로 통과
    const oneFrameApng = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x08, ...ascii("acTL"), 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0,
      0x00, 0x00, 0x00, 0x00, ...ascii("IEND"), 0xae, 0x42, 0x60, 0x82,
    ]);
    expect(detectUnsupportedWallpaperBytes(oneFrameApng)).toBeNull();
  });

  it("resolveWallpaperMotion은 모든 정지 조건과 우선순위를 정확히 판정하고 거절 까닭 9종 사전 키가 모두 닫혀 있다", () => {
    const base = {
      featureOpen: true,
      hasAnimatedOriginal: true,
      crashGuardTripped: false,
      reduceMotion: false,
      animateWallpaper: true,
      lowPower: false,
      windowHidden: false,
    };
    expect(resolveWallpaperMotion(base)).toEqual({ play: true, stopReason: null });
    expect(resolveWallpaperMotion({ ...base, hasAnimatedOriginal: false })).toEqual({ play: false, stopReason: null });
    expect(resolveWallpaperMotion({ ...base, featureOpen: false })).toEqual({ play: false, stopReason: "flag-off" });
    expect(resolveWallpaperMotion({ ...base, crashGuardTripped: true })).toEqual({ play: false, stopReason: "crash-guard" });
    expect(resolveWallpaperMotion({ ...base, reduceMotion: true })).toEqual({ play: false, stopReason: "reduce-motion" });
    expect(resolveWallpaperMotion({ ...base, animateWallpaper: false })).toEqual({ play: false, stopReason: "user-off" });
    expect(resolveWallpaperMotion({ ...base, lowPower: true })).toEqual({ play: false, stopReason: "low-power" });
    expect(resolveWallpaperMotion({ ...base, windowHidden: true })).toEqual({ play: false, stopReason: "hidden" });

    expect(Object.keys(ANIMATED_WALLPAPER_REJECTION_COPY_KEYS).sort()).toEqual([...ANIMATED_WALLPAPER_REJECTION_REASONS].sort());
    expect(UNSUPPORTED_WALLPAPER_COPY_KEY).toBe("settings.appearance.wallpaperRejectUnsupported");
  });
});

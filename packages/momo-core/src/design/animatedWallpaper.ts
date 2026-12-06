// =============================================================================
// 움직이는 배경화면(GIF · WebP)의 바이트 판정 · 상한 검사 · 메타데이터 덩어리 걷기
// (이슈 #6497, ADR-0174 증보 2026-11-30 둘째 M1 · M2 · M3 · 시안 8b C21).
//
// ## 계약
//
// 1. 닫힌 형식(M1): 움직이는 GIF(GIF87a · GIF89a)와 움직이는 WebP(RIFF/WEBP + VP8X
//    Animation + ANIM + 2장 이상 ANMF)만 받는다. 판정은 파일 이름이나 선언된 MIME 종류가
//    아니라 **바이트**(머리 글자와 컨테이너의 덩어리)만으로 한다. 그 밖의 형식(PNG ·
//    APNG · JPEG · SVG · MP4 · WebM · MOV 등)과 멈춘 그림(정상 1장 GIF · 정상 멈춘
//    WebP)은 「움직이는 파일 아님」(`not-animated`)이다.
// 2. 상한 검사(M2): 움직이는 GIF · WebP에 다섯 상한을 함께 건다.
//      · 파일 크기        <= 3,000,000바이트
//      · 긴 변            <= 1,920px (`max(width, height)`)
//      · 한 바퀴 길이     <= 12,000ms (12초)
//      · 장 수            <= 240장
//      · 캔버스 넓이×장 수 <= 100,000,000픽셀 (1억 픽셀)
//    낱장 틀이 캔버스 밖으로 나가거나, 길이를 속인 덩어리 · 도중에 끊긴 파일 · 훑기
//    상한(덩어리 수 / GIF 하위 블록 수)을 넘는 파일은 예외 없이 거절(`rejected`)한다.
// 3. 메타데이터 걷기(M3): 저장 전에 픽셀은 건드리지 않고 메타데이터 덩어리만 뺀다.
//      · WebP: 최상위 `EXIF` · `XMP ` 청크를 제거하고, `RIFF` 크기와 `VP8X`의 EXIF/XMP
//        비트를 갱신한다. `ICCP` · `ANIM` · `ANMF`(픽셀 청크 포함)는 보존한다.
//      · GIF: 주석 확장(`0x21 0xFE`)과 필수 허용 목록(`NETSCAPE2.0` · `ANIMEXTS1.0` ·
//        `ICCRGBG1012`) 밖의 응용 확장(`0x21 0xFF`, `XMP DataXMP` 등)을 제거한다.
//        색 표 · 그림 서술자 · LZW 픽셀 데이터 · 그래픽 제어 확장(`0x21 0xF9`)은 보존한다.
//    걷지 못하는 파일이나 걷기 뒤 재검사에 어긋나는 파일은 저장하지 않고 거절한다(fail-closed).
// 4. 순수 함수다: UI · 플랫폼 API · 네트워크 호출 · 외부 의존이 전혀 없다(`scripts/purity.mjs`).
//    `inspectAnimatedWallpaper`는 입력 바이트를 복사하지 않고 제자리에서 훑는다.
// =============================================================================

import { PHOTO_MAX_SOURCE_BYTES } from "./wallpaper";

// ---- 형식 · 상한 상수 -----------------------------------------------------------

export const ANIMATED_WALLPAPER_FORMATS = ["gif", "webp"] as const;
export type AnimatedWallpaperFormat = (typeof ANIMATED_WALLPAPER_FORMATS)[number];

/** ADR-0174 증보 2026-11-30 둘째 M2 표. GIF · WebP에 같이 적용한다. */
export const ANIMATED_WALLPAPER_MAX_BYTES = 3_000_000;
export const ANIMATED_WALLPAPER_MAX_LONG_SIDE = 1920;
export const ANIMATED_WALLPAPER_MAX_DURATION_MS = 12_000;
export const ANIMATED_WALLPAPER_MAX_FRAMES = 240;
export const ANIMATED_WALLPAPER_MAX_TOTAL_PIXELS = 100_000_000;

/**
 * 컨테이너 훑기 상한(ADR-0174 M2: 덩어리 수 상한).
 * 정상 240장 GIF(GCE+Image 약 480블록)와 알파 포함 240장 WebP(VP8X+ANIM+240*(ANMF+ALPH+VP8) 약 722청크)는
 * 충분히 통과하면서 수천~수만 청크 폭탄을 조기에 차단하는 작은 상한이다.
 */
export const ANIMATED_WALLPAPER_MAX_CHUNKS = 1_024;

/**
 * GIF 하위 블록(sub-block) 총합 상한.
 * 3,000,000바이트 GIF의 최대 크기(255바이트) 하위 블록은 약 11,719개, 작은 단위로 쓰는 인코더도
 * 수만 개 안쪽이다. 1바이트 하위 블록을 수십만 개 엮은 악성 입력을 조기에 차단한다.
 */
export const ANIMATED_WALLPAPER_MAX_GIF_SUB_BLOCKS = 65_536;

/**
 * 브라우저 · 웹뷰(WKWebView/ImageIO · Blink · Gecko)의 최소 프레임 지연 보정.
 * 0ms~10ms(GIF delay 0·1, WebP 0~10ms)는 실제 재생에서 100ms로 늘어나므로, 0~10ms 프레임으로
 * 12초 상한을 우회하는 파일을 막기 위해 보수적으로 100ms로 계산한다.
 */
export const ANIMATED_WALLPAPER_MIN_FRAME_DELAY_MS = 11;
export const ANIMATED_WALLPAPER_CLAMPED_FRAME_DELAY_MS = 100;

/** 닫힌 거절 까닭 목록. 화면 조각이 이 값을 사용자 문장으로 바꾼다. */
export const ANIMATED_WALLPAPER_REJECTION_REASONS = [
  "file-too-large",
  "dimensions-too-large",
  "duration-too-long",
  "too-many-frames",
  "total-pixels-too-large",
  "frame-out-of-bounds",
  "too-many-chunks",
  "malformed-container",
  "metadata-strip-failed",
] as const;

export type AnimatedWallpaperRejectionReason =
  (typeof ANIMATED_WALLPAPER_REJECTION_REASONS)[number];

// ---- 입출력 타입 ---------------------------------------------------------------

/**
 * 판정 입력. 바이트 배열 그대로 넣거나, 호출부가 가진 파일 메타와 함께 넣을 수 있다.
 * `fileName` · `mimeType`은 어떤 경로에서도 판정에 쓰지 않는다(바이트만 본다).
 */
export type AnimatedWallpaperInput =
  | Uint8Array
  | {
      readonly bytes: Uint8Array;
      readonly fileName?: string;
      readonly mimeType?: string;
    };

export interface AnimatedWallpaperInfo {
  readonly format: AnimatedWallpaperFormat;
  readonly byteLength: number;
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  readonly durationMs: number;
  readonly totalPixels: number;
  readonly hasMetadata: boolean;
}

export type InspectAnimatedWallpaperResult =
  | ({ readonly kind: "animated" } & AnimatedWallpaperInfo)
  | { readonly kind: "not-animated" }
  | {
      readonly kind: "rejected";
      readonly reason: AnimatedWallpaperRejectionReason;
      readonly format?: AnimatedWallpaperFormat;
    };

export type StripAnimatedWallpaperMetadataResult =
  | {
      readonly ok: true;
      readonly format: AnimatedWallpaperFormat;
      readonly bytes: Uint8Array;
      readonly byteLength: number;
      readonly width: number;
      readonly height: number;
      readonly frameCount: number;
      readonly durationMs: number;
      readonly totalPixels: number;
      readonly strippedMetadata: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: AnimatedWallpaperRejectionReason;
      readonly format?: AnimatedWallpaperFormat;
    };

export type PrepareAnimatedWallpaperResult =
  | {
      readonly kind: "animated";
      readonly format: AnimatedWallpaperFormat;
      readonly bytes: Uint8Array;
      readonly byteLength: number;
      readonly width: number;
      readonly height: number;
      readonly frameCount: number;
      readonly durationMs: number;
      readonly totalPixels: number;
      readonly strippedMetadata: boolean;
    }
  | { readonly kind: "not-animated" }
  | {
      readonly kind: "rejected";
      readonly reason: AnimatedWallpaperRejectionReason;
      readonly format?: AnimatedWallpaperFormat;
    };

// ---- 바이트 읽기 도우미 ---------------------------------------------------------

/** FourCC 4글자 ASCII를 빅엔디안 uint32로 만든다. */
function fourCC(a: number, b: number, c: number, d: number): number {
  return (((a & 0xff) << 24) | ((b & 0xff) << 16) | ((c & 0xff) << 8) | (d & 0xff)) >>> 0;
}

const FOURCC_RIFF = fourCC(0x52, 0x49, 0x46, 0x46); // "RIFF"
const FOURCC_WEBP = fourCC(0x57, 0x45, 0x42, 0x50); // "WEBP"
const FOURCC_VP8 = fourCC(0x56, 0x50, 0x38, 0x20); // "VP8 "
const FOURCC_VP8L = fourCC(0x56, 0x50, 0x38, 0x4c); // "VP8L"
const FOURCC_VP8X = fourCC(0x56, 0x50, 0x38, 0x58); // "VP8X"
const FOURCC_ICCP = fourCC(0x49, 0x43, 0x43, 0x50); // "ICCP"
const FOURCC_ANIM = fourCC(0x41, 0x4e, 0x49, 0x4d); // "ANIM"
const FOURCC_ANMF = fourCC(0x41, 0x4e, 0x4d, 0x46); // "ANMF"
const FOURCC_ALPH = fourCC(0x41, 0x4c, 0x50, 0x48); // "ALPH"
const FOURCC_EXIF = fourCC(0x45, 0x58, 0x49, 0x46); // "EXIF"
const FOURCC_XMP = fourCC(0x58, 0x4d, 0x50, 0x20); // "XMP "

const VP8X_FLAG_ICCP = 0x20;
const VP8X_FLAG_EXIF = 0x08;
const VP8X_FLAG_XMP = 0x04;
const VP8X_FLAG_ANIM = 0x02;
const VP8X_METADATA_FLAGS = VP8X_FLAG_EXIF | VP8X_FLAG_XMP;

const GIF_APP_NETSCAPE = [0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30] as const; // "NETSCAPE2.0"
const GIF_APP_ANIMEXTS = [0x41, 0x4e, 0x49, 0x4d, 0x45, 0x58, 0x54, 0x53, 0x31, 0x2e, 0x30] as const; // "ANIMEXTS1.0"
const GIF_APP_ICC = [0x49, 0x43, 0x43, 0x52, 0x47, 0x42, 0x47, 0x31, 0x30, 0x31, 0x32] as const; // "ICCRGBG1012"

const ALLOWED_GIF_APP_IDS: readonly (readonly number[])[] = [
  GIF_APP_NETSCAPE,
  GIF_APP_ANIMEXTS,
  GIF_APP_ICC,
];

function u16le(bytes: Uint8Array, at: number): number {
  return bytes[at] | (bytes[at + 1] << 8);
}

function u24le(bytes: Uint8Array, at: number): number {
  return bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16);
}

function u32le(bytes: Uint8Array, at: number): number {
  return (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;
}

function u32be(bytes: Uint8Array, at: number): number {
  return ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
}

function matchesBytes(bytes: Uint8Array, at: number, expected: readonly number[]): boolean {
  if (at + expected.length > bytes.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (bytes[at + i] !== expected[i]) return false;
  }
  return true;
}

function extractBytes(input: AnimatedWallpaperInput): Uint8Array | null {
  if (input instanceof Uint8Array) return input;
  if (typeof input === "object" && input !== null && input.bytes instanceof Uint8Array) {
    return input.bytes;
  }
  return null;
}

function hasGifSignature(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 6 &&
    bytes[0] === 0x47 && // 'G'
    bytes[1] === 0x49 && // 'I'
    bytes[2] === 0x46 && // 'F'
    bytes[3] === 0x38 && // '8'
    (bytes[4] === 0x37 || bytes[4] === 0x39) && // '7' | '9'
    bytes[5] === 0x61 // 'a'
  );
}

function hasWebpSignature(bytes: Uint8Array): boolean {
  return bytes.length >= 12 && u32be(bytes, 0) === FOURCC_RIFF && u32be(bytes, 8) === FOURCC_WEBP;
}

function normalizeFrameDurationMs(rawMs: number): number {
  if (rawMs < ANIMATED_WALLPAPER_MIN_FRAME_DELAY_MS) {
    return ANIMATED_WALLPAPER_CLAMPED_FRAME_DELAY_MS;
  }
  return rawMs;
}

function reject(
  reason: AnimatedWallpaperRejectionReason,
  format?: AnimatedWallpaperFormat
): InspectAnimatedWallpaperResult {
  return format === undefined ? { kind: "rejected", reason } : { kind: "rejected", reason, format };
}

function checkAnimatedLimits(
  format: AnimatedWallpaperFormat,
  byteLength: number,
  width: number,
  height: number,
  frameCount: number,
  durationMs: number,
  hasMetadata: boolean
): InspectAnimatedWallpaperResult {
  if (byteLength > ANIMATED_WALLPAPER_MAX_BYTES) return reject("file-too-large", format);
  if (width > ANIMATED_WALLPAPER_MAX_LONG_SIDE || height > ANIMATED_WALLPAPER_MAX_LONG_SIDE) {
    return reject("dimensions-too-large", format);
  }
  if (frameCount > ANIMATED_WALLPAPER_MAX_FRAMES) return reject("too-many-frames", format);
  const totalPixels = width * height * frameCount;
  if (totalPixels > ANIMATED_WALLPAPER_MAX_TOTAL_PIXELS) {
    return reject("total-pixels-too-large", format);
  }
  if (durationMs > ANIMATED_WALLPAPER_MAX_DURATION_MS) return reject("duration-too-long", format);
  return {
    kind: "animated",
    format,
    byteLength,
    width,
    height,
    frameCount,
    durationMs,
    totalPixels,
    hasMetadata,
  };
}

/** 연속 구간은 하나로 합쳐 임시 배열 크기를 최소화한다. */
function pushRange(ranges: number[], start: number, end: number): void {
  if (end <= start) return;
  const len = ranges.length;
  if (len >= 2 && ranges[len - 1] === start) {
    ranges[len - 1] = end;
    return;
  }
  ranges.push(start, end);
}

function assembleRanges(bytes: Uint8Array, ranges: readonly number[]): Uint8Array {
  let total = 0;
  for (let i = 0; i < ranges.length; i += 2) {
    total += ranges[i + 1] - ranges[i];
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < ranges.length; i += 2) {
    const start = ranges[i];
    const end = ranges[i + 1];
    out.set(bytes.subarray(start, end), offset);
    offset += end - start;
  }
  return out;
}

// ---- GIF 컨테이너 훑기 ----------------------------------------------------------

interface SubBlockCounter {
  count: number;
}

/**
 * `at`에서 시작하는 GIF 하위 블록 사슬을 훑고 끝(0x00 다음 바이트) 위치를 돌려준다.
 * `requireNonEmpty`가 참이면 데이터 하위 블록이 1개 이상 있어야 한다(이미지 데이터).
 * 반환값: 양수 = 다음 위치, `-1` = 끊김/구조 오류, `-2` = 하위 블록 수 상한 초과.
 */
function skipGifSubBlocks(
  bytes: Uint8Array,
  at: number,
  counter: SubBlockCounter,
  requireNonEmpty: boolean
): number {
  let pos = at;
  let dataBlocks = 0;
  while (pos < bytes.length) {
    const size = bytes[pos];
    pos += 1;
    if (size === 0) {
      if (requireNonEmpty && dataBlocks === 0) return -1;
      return pos;
    }
    dataBlocks += 1;
    counter.count += 1;
    if (counter.count > ANIMATED_WALLPAPER_MAX_GIF_SUB_BLOCKS) return -2;
    if (size > bytes.length - pos) return -1;
    pos += size;
  }
  return -1;
}

function isAllowedGifAppExtension(bytes: Uint8Array, idStart: number): boolean {
  for (const allowed of ALLOWED_GIF_APP_IDS) {
    if (matchesBytes(bytes, idStart, allowed)) return true;
  }
  return false;
}

function scanGif(bytes: Uint8Array, keepRanges: number[] | null): InspectAnimatedWallpaperResult {
  if (bytes.length < 13) return reject("malformed-container", "gif");

  const canvasWidth = u16le(bytes, 6);
  const canvasHeight = u16le(bytes, 8);
  if (canvasWidth === 0 || canvasHeight === 0) return reject("malformed-container", "gif");

  const packed = bytes[10];
  const gctSize = (packed & 0x80) !== 0 ? 3 * (1 << ((packed & 0x07) + 1)) : 0;
  const headerEnd = 13 + gctSize;
  if (headerEnd > bytes.length) return reject("malformed-container", "gif");

  // 정지 사진 입력 상한(80MB)을 넘는 파일은 훑지 않고 즉시 거절한다.
  if (bytes.byteLength > PHOTO_MAX_SOURCE_BYTES) return reject("file-too-large", "gif");

  if (keepRanges !== null) pushRange(keepRanges, 0, headerEnd);

  let at = headerEnd;
  let chunkCount = 0;
  let frameCount = 0;
  let durationMs = 0;
  let pendingDelayCs: number | null = null;
  let hasMetadata = false;
  let sawTrailer = false;
  const subBlocks: SubBlockCounter = { count: 0 };

  while (at < bytes.length) {
    const introducer = bytes[at];

    if (introducer === 0x3b) {
      // GIF89a §27: 트레일러는 스트림의 마지막 바이트다. 뒤에 붙은 여분 바이트는 거절한다.
      if (at + 1 !== bytes.length) return reject("malformed-container", "gif");
      if (keepRanges !== null) pushRange(keepRanges, at, at + 1);
      sawTrailer = true;
      break;
    }

    chunkCount += 1;
    if (chunkCount > ANIMATED_WALLPAPER_MAX_CHUNKS) return reject("too-many-chunks", "gif");

    if (introducer === 0x2c) {
      if (at + 10 > bytes.length) return reject("malformed-container", "gif");
      const left = u16le(bytes, at + 1);
      const top = u16le(bytes, at + 3);
      const frameWidth = u16le(bytes, at + 5);
      const frameHeight = u16le(bytes, at + 7);
      if (frameWidth === 0 || frameHeight === 0) return reject("malformed-container", "gif");
      if (left + frameWidth > canvasWidth || top + frameHeight > canvasHeight) {
        return reject("frame-out-of-bounds", "gif");
      }

      const imgPacked = bytes[at + 9];
      const lctSize = (imgPacked & 0x80) !== 0 ? 3 * (1 << ((imgPacked & 0x07) + 1)) : 0;
      const lzwPos = at + 10 + lctSize;
      if (lzwPos >= bytes.length) return reject("malformed-container", "gif");

      const minCodeSize = bytes[lzwPos];
      if (minCodeSize < 2 || minCodeSize > 8) return reject("malformed-container", "gif");

      const nextPos = skipGifSubBlocks(bytes, lzwPos + 1, subBlocks, true);
      if (nextPos === -2) return reject("too-many-chunks", "gif");
      if (nextPos < 0) return reject("malformed-container", "gif");

      frameCount += 1;
      const rawDelayMs = pendingDelayCs === null ? 0 : pendingDelayCs * 10;
      durationMs += normalizeFrameDurationMs(rawDelayMs);
      pendingDelayCs = null;

      // 2장 이상이 확정된 시점에 파일 크기 · 치수 · 장 수 상한을 조기에 판정한다.
      // (1장 정지 GIF는 끝까지 봐서 not-animated로 돌린다. 600장 같은 정상 과다 장 파일은
      // 청크 상한보다 장 수 상한(too-many-frames)이 먼저 서도록 한다.)
      if (frameCount >= 2) {
        if (bytes.byteLength > ANIMATED_WALLPAPER_MAX_BYTES) {
          return reject("file-too-large", "gif");
        }
        if (canvasWidth > ANIMATED_WALLPAPER_MAX_LONG_SIDE || canvasHeight > ANIMATED_WALLPAPER_MAX_LONG_SIDE) {
          return reject("dimensions-too-large", "gif");
        }
        if (frameCount > ANIMATED_WALLPAPER_MAX_FRAMES) {
          return reject("too-many-frames", "gif");
        }
      }

      if (keepRanges !== null) pushRange(keepRanges, at, nextPos);
      at = nextPos;
      continue;
    }

    if (introducer === 0x21) {
      if (at + 2 > bytes.length) return reject("malformed-container", "gif");
      const label = bytes[at + 1];

      if (label === 0xf9) {
        // Graphic Control Extension: [0x21, 0xF9, 0x04, packed, delayLo, delayHi, transIdx, 0x00]
        // GIF89a §23: 한 렌더링 블록 앞에 GCE는 최대 하나다(연속 GCE로 인한 디코더별 지연 해석 차분 차단).
        if (
          pendingDelayCs !== null ||
          at + 8 > bytes.length ||
          bytes[at + 2] !== 4 ||
          bytes[at + 7] !== 0
        ) {
          return reject("malformed-container", "gif");
        }
        pendingDelayCs = u16le(bytes, at + 4);
        if (keepRanges !== null) pushRange(keepRanges, at, at + 8);
        at += 8;
        continue;
      }

      if (label === 0xfe) {
        // Comment Extension: 주석 메타데이터. 구조를 검증한 뒤 strip에서 걷는다.
        const nextPos = skipGifSubBlocks(bytes, at + 2, subBlocks, false);
        if (nextPos === -2) return reject("too-many-chunks", "gif");
        if (nextPos < 0) return reject("malformed-container", "gif");
        hasMetadata = true;
        at = nextPos;
        continue;
      }

      if (label === 0x01) {
        // Plain Text Extension: [0x21, 0x01, 0x0C, <12 bytes>, <sub-blocks>, 0x00]
        if (at + 15 > bytes.length || bytes[at + 2] !== 12) {
          return reject("malformed-container", "gif");
        }
        const nextPos = skipGifSubBlocks(bytes, at + 15, subBlocks, false);
        if (nextPos === -2) return reject("too-many-chunks", "gif");
        if (nextPos < 0) return reject("malformed-container", "gif");
        pendingDelayCs = null;
        if (keepRanges !== null) pushRange(keepRanges, at, nextPos);
        at = nextPos;
        continue;
      }

      if (label === 0xff) {
        // Application Extension: [0x21, 0xFF, 0x0B, <11 bytes id>, <sub-blocks>, 0x00]
        if (at + 14 > bytes.length || bytes[at + 2] !== 11) {
          return reject("malformed-container", "gif");
        }
        const nextPos = skipGifSubBlocks(bytes, at + 14, subBlocks, false);
        if (nextPos === -2) return reject("too-many-chunks", "gif");
        if (nextPos < 0) return reject("malformed-container", "gif");

        if (isAllowedGifAppExtension(bytes, at + 3)) {
          if (keepRanges !== null) pushRange(keepRanges, at, nextPos);
        } else {
          // XMP DataXMP 등 허용 목록 밖 응용 확장은 메타데이터로 보고 걷는다.
          hasMetadata = true;
        }
        at = nextPos;
        continue;
      }

      return reject("malformed-container", "gif");
    }

    return reject("malformed-container", "gif");
  }

  if (!sawTrailer || frameCount === 0) return reject("malformed-container", "gif");
  if (frameCount === 1) return { kind: "not-animated" };

  return checkAnimatedLimits(
    "gif",
    bytes.byteLength,
    canvasWidth,
    canvasHeight,
    frameCount,
    durationMs,
    hasMetadata
  );
}

// ---- WebP(RIFF) 컨테이너 훑기 ---------------------------------------------------

/**
 * VP8(RFC 6386 §9.1) 키프레임 헤더 10바이트를 검증한다(객체 할당 0건).
 * `expectedWidth > 0`이면 가로·세로가 기대값과 정확히 일치해야 하고, `0`이면 양수만 확인한다.
 */
function matchesVp8Header(
  bytes: Uint8Array,
  start: number,
  size: number,
  expectedWidth: number,
  expectedHeight: number
): boolean {
  if (size < 10) return false;
  // bit 0 === 0: keyframe (WebP는 키프레임만 허용)
  if ((bytes[start] & 0x01) !== 0) return false;
  if (bytes[start + 3] !== 0x9d || bytes[start + 4] !== 0x01 || bytes[start + 5] !== 0x2a) {
    return false;
  }
  const width = u16le(bytes, start + 6) & 0x3fff;
  const height = u16le(bytes, start + 8) & 0x3fff;
  if (width === 0 || height === 0) return false;
  if (expectedWidth > 0 && (width !== expectedWidth || height !== expectedHeight)) return false;
  return true;
}

/**
 * VP8L(RFC 9649 §3) 헤더 5바이트를 검증한다(객체 할당 0건).
 * `expectedWidth > 0`이면 가로·세로가 기대값과 정확히 일치해야 한다.
 */
function matchesVp8lHeader(
  bytes: Uint8Array,
  start: number,
  size: number,
  expectedWidth: number,
  expectedHeight: number
): boolean {
  if (size < 5) return false;
  if (bytes[start] !== 0x2f) return false;
  const bits = u32le(bytes, start + 1);
  // bits 29..31: version_number MUST be 0
  if (((bits >>> 29) & 0x07) !== 0) return false;
  const width = (bits & 0x3fff) + 1;
  const height = ((bits >>> 14) & 0x3fff) + 1;
  if (expectedWidth > 0 && (width !== expectedWidth || height !== expectedHeight)) return false;
  return true;
}

interface ChunkCounter {
  count: number;
}

/**
 * `ANMF` 내부 Frame Data(`start`..`end`)의 하위 청크 구조를 검증한다.
 * 허용: 선택적 선행 `ALPH`(최대 1개, `VP8 ` 앞) + 필수 1개 `VP8 ` 또는 `VP8L`.
 * 비트스트림 헤더의 가로·세로가 ANMF 프레임 크기와 일치해야 한다(치수 위조 차단).
 * ANMF 안에 EXIF/XMP 등 다른 청크를 숨기는 것도 거절한다.
 */
function validateAnmfFrameData(
  bytes: Uint8Array,
  start: number,
  end: number,
  expectedWidth: number,
  expectedHeight: number,
  chunks: ChunkCounter
): "ok" | "malformed-container" | "too-many-chunks" {
  let pos = start;
  let sawAlph = false;
  let sawBitstream = false;

  while (pos < end) {
    if (end - pos < 8) return "malformed-container";
    chunks.count += 1;
    if (chunks.count > ANIMATED_WALLPAPER_MAX_CHUNKS) return "too-many-chunks";

    const id = u32be(bytes, pos);
    const size = u32le(bytes, pos + 4);
    const payloadStart = pos + 8;
    if (size > end - payloadStart) return "malformed-container";

    const payloadEnd = payloadStart + size;
    let nextPos: number;
    if ((size & 1) === 1) {
      if (payloadEnd === end) {
        // 마지막 하위 청크에서 패딩이 바깥 ANMF 패딩과 겹쳐 생략된 경우
        nextPos = payloadEnd;
      } else {
        if (bytes[payloadEnd] !== 0) return "malformed-container";
        nextPos = payloadEnd + 1;
      }
    } else {
      nextPos = payloadEnd;
    }

    if (id === FOURCC_ALPH) {
      if (sawAlph || sawBitstream || size === 0) return "malformed-container";
      sawAlph = true;
    } else if (id === FOURCC_VP8) {
      if (sawBitstream) return "malformed-container";
      if (!matchesVp8Header(bytes, payloadStart, size, expectedWidth, expectedHeight)) {
        return "malformed-container";
      }
      sawBitstream = true;
    } else if (id === FOURCC_VP8L) {
      // RFC 9649 §2.7.1: VP8L은 자체 알파 채널을 가지므로 ALPH 청크와 함께 올 수 없다.
      if (sawBitstream || sawAlph) return "malformed-container";
      if (!matchesVp8lHeader(bytes, payloadStart, size, expectedWidth, expectedHeight)) {
        return "malformed-container";
      }
      sawBitstream = true;
    } else {
      return "malformed-container";
    }

    pos = nextPos;
  }

  return sawBitstream && pos === end ? "ok" : "malformed-container";
}

function scanStillExtendedWebp(
  bytes: Uint8Array,
  vp8xFlags: number,
  canvasWidth: number,
  canvasHeight: number
): InspectAnimatedWallpaperResult {
  const hasIccpFlag = (vp8xFlags & VP8X_FLAG_ICCP) !== 0;
  let at = 30;
  let chunkCount = 1;
  let sawIccp = false;
  let sawAlph = false;
  let sawBitstream = false;

  while (at < bytes.length) {
    if (bytes.length - at < 8) return reject("malformed-container", "webp");
    chunkCount += 1;
    if (chunkCount > ANIMATED_WALLPAPER_MAX_CHUNKS) return reject("too-many-chunks", "webp");

    const id = u32be(bytes, at);
    const size = u32le(bytes, at + 4);
    const payloadStart = at + 8;
    const paddedSize = size + (size & 1);
    if (paddedSize > bytes.length - payloadStart) return reject("malformed-container", "webp");
    if ((size & 1) === 1 && bytes[payloadStart + size] !== 0) {
      return reject("malformed-container", "webp");
    }

    if (id === FOURCC_ICCP) {
      if (sawIccp || sawAlph || sawBitstream || !hasIccpFlag || size === 0) {
        return reject("malformed-container", "webp");
      }
      sawIccp = true;
    } else if (id === FOURCC_ALPH) {
      if (sawAlph || sawBitstream || size === 0) return reject("malformed-container", "webp");
      sawAlph = true;
    } else if (id === FOURCC_VP8) {
      if (sawBitstream) return reject("malformed-container", "webp");
      if (!matchesVp8Header(bytes, payloadStart, size, canvasWidth, canvasHeight)) {
        return reject("malformed-container", "webp");
      }
      sawBitstream = true;
    } else if (id === FOURCC_VP8L) {
      if (sawBitstream || sawAlph) return reject("malformed-container", "webp");
      if (!matchesVp8lHeader(bytes, payloadStart, size, canvasWidth, canvasHeight)) {
        return reject("malformed-container", "webp");
      }
      sawBitstream = true;
    } else if (id === FOURCC_EXIF || id === FOURCC_XMP) {
      // 정지 확장 WebP의 메타데이터 청크는 구조만 검증하고 넘긴다(멈춘 사진 길에서 다시 쓴다).
    } else {
      // Animation 플래그가 0인데 ANIM/ANMF가 오거나 알 수 없는 청크가 오면 어긋난 파일이다.
      return reject("malformed-container", "webp");
    }

    at = payloadStart + paddedSize;
  }

  if (!sawBitstream || (hasIccpFlag && !sawIccp)) return reject("malformed-container", "webp");
  return { kind: "not-animated" };
}

function scanWebp(bytes: Uint8Array, keepRanges: number[] | null): InspectAnimatedWallpaperResult {
  const riffPayloadSize = u32le(bytes, 4);
  // RIFF 파일 크기 검증: 실제 길이와 다르면 길이를 속인 덩어리거나 도중에 끊긴 파일이다.
  if (riffPayloadSize < 4 || 8 + riffPayloadSize !== bytes.length) {
    return reject("malformed-container", "webp");
  }
  if (bytes.length < 20) return reject("malformed-container", "webp");

  const firstId = u32be(bytes, 12);
  const firstSize = u32le(bytes, 16);
  const firstPadded = firstSize + (firstSize & 1);
  if (firstPadded > bytes.length - 20) return reject("malformed-container", "webp");
  if ((firstSize & 1) === 1 && bytes[20 + firstSize] !== 0) {
    return reject("malformed-container", "webp");
  }

  // 단순 멈춘 WebP(VP8 / VP8L)
  if (firstId === FOURCC_VP8 || firstId === FOURCC_VP8L) {
    if (20 + firstPadded !== bytes.length) return reject("malformed-container", "webp");
    const valid =
      firstId === FOURCC_VP8
        ? matchesVp8Header(bytes, 20, firstSize, 0, 0)
        : matchesVp8lHeader(bytes, 20, firstSize, 0, 0);
    if (!valid) return reject("malformed-container", "webp");
    return { kind: "not-animated" };
  }

  // 확장 WebP는 반드시 VP8X(10바이트)로 시작해야 한다.
  if (firstId !== FOURCC_VP8X || firstSize !== 10) {
    return reject("malformed-container", "webp");
  }

  const vp8xFlags = bytes[20];
  const canvasWidth = u24le(bytes, 24) + 1;
  const canvasHeight = u24le(bytes, 27) + 1;
  // RFC 9649 §2.7: canvasWidth * canvasHeight <= 2^32 - 1
  if (canvasWidth * canvasHeight > 0xffffffff) return reject("malformed-container", "webp");

  const hasAnimFlag = (vp8xFlags & VP8X_FLAG_ANIM) !== 0;
  if (!hasAnimFlag) {
    return scanStillExtendedWebp(bytes, vp8xFlags, canvasWidth, canvasHeight);
  }

  if (bytes.byteLength > PHOTO_MAX_SOURCE_BYTES) return reject("file-too-large", "webp");

  const hasIccpFlag = (vp8xFlags & VP8X_FLAG_ICCP) !== 0;
  let hasMetadata = (vp8xFlags & VP8X_METADATA_FLAGS) !== 0;

  if (keepRanges !== null) pushRange(keepRanges, 0, 30);

  let at = 30;
  const chunks: ChunkCounter = { count: 1 }; // VP8X 포함
  let sawIccp = false;
  let sawAnim = false;
  let frameCount = 0;
  let durationMs = 0;

  while (at < bytes.length) {
    if (bytes.length - at < 8) return reject("malformed-container", "webp");
    chunks.count += 1;
    if (chunks.count > ANIMATED_WALLPAPER_MAX_CHUNKS) return reject("too-many-chunks", "webp");

    const id = u32be(bytes, at);
    const size = u32le(bytes, at + 4);
    const payloadStart = at + 8;
    const paddedSize = size + (size & 1);
    if (paddedSize > bytes.length - payloadStart) return reject("malformed-container", "webp");
    if ((size & 1) === 1 && bytes[payloadStart + size] !== 0) {
      return reject("malformed-container", "webp");
    }
    const chunkEnd = payloadStart + paddedSize;

    if (id === FOURCC_ICCP) {
      if (sawIccp || sawAnim || frameCount > 0 || !hasIccpFlag || size === 0) {
        return reject("malformed-container", "webp");
      }
      sawIccp = true;
      if (keepRanges !== null) pushRange(keepRanges, at, chunkEnd);
    } else if (id === FOURCC_ANIM) {
      if (sawAnim || frameCount > 0 || size !== 6) {
        return reject("malformed-container", "webp");
      }
      sawAnim = true;
      if (keepRanges !== null) pushRange(keepRanges, at, chunkEnd);
    } else if (id === FOURCC_ANMF) {
      if (!sawAnim || size < 16) return reject("malformed-container", "webp");

      // RFC 9649 §2.7.1: Frame X / Frame Y는 2픽셀 단위다.
      const frameX = u24le(bytes, payloadStart) * 2;
      const frameY = u24le(bytes, payloadStart + 3) * 2;
      const frameWidth = u24le(bytes, payloadStart + 6) + 1;
      const frameHeight = u24le(bytes, payloadStart + 9) + 1;
      const rawDurationMs = u24le(bytes, payloadStart + 12);

      if (frameX + frameWidth > canvasWidth || frameY + frameHeight > canvasHeight) {
        return reject("frame-out-of-bounds", "webp");
      }

      const frameStatus = validateAnmfFrameData(
        bytes,
        payloadStart + 16,
        payloadStart + size,
        frameWidth,
        frameHeight,
        chunks
      );
      if (frameStatus !== "ok") return reject(frameStatus, "webp");

      frameCount += 1;
      durationMs += normalizeFrameDurationMs(rawDurationMs);

      if (frameCount >= 2) {
        if (bytes.byteLength > ANIMATED_WALLPAPER_MAX_BYTES) {
          return reject("file-too-large", "webp");
        }
        if (canvasWidth > ANIMATED_WALLPAPER_MAX_LONG_SIDE || canvasHeight > ANIMATED_WALLPAPER_MAX_LONG_SIDE) {
          return reject("dimensions-too-large", "webp");
        }
        if (frameCount > ANIMATED_WALLPAPER_MAX_FRAMES) {
          return reject("too-many-frames", "webp");
        }
      }

      if (keepRanges !== null) pushRange(keepRanges, at, chunkEnd);
    } else if (id === FOURCC_EXIF || id === FOURCC_XMP) {
      // EXIF · XMP 청크: VP8X 플래그 값과 무관하게 감지하고 strip에서 걷는다.
      hasMetadata = true;
    } else {
      // 닫힌 허용 청크 밖(미지 청크 · 최상위 VP8/VP8L/ALPH 등)은 거절한다.
      return reject("malformed-container", "webp");
    }

    at = chunkEnd;
  }

  if (hasIccpFlag && !sawIccp) return reject("malformed-container", "webp");
  if (!sawAnim || frameCount === 0) return reject("malformed-container", "webp");
  if (frameCount === 1) return { kind: "not-animated" };

  return checkAnimatedLimits(
    "webp",
    bytes.byteLength,
    canvasWidth,
    canvasHeight,
    frameCount,
    durationMs,
    hasMetadata
  );
}

// ---- 공개 진입점 ---------------------------------------------------------------

/**
 * 바이트만 훑어 「움직이는 GIF · 움직이는 WebP」 여부와 상한 · 구조 적합성을 판정한다.
 * 입력 배열을 복사하거나 바꾸지 않는다. 예외를 던지지 않는다.
 */
export function inspectAnimatedWallpaper(
  input: AnimatedWallpaperInput
): InspectAnimatedWallpaperResult {
  const bytes = extractBytes(input);
  if (bytes === null) return reject("malformed-container");
  if (hasGifSignature(bytes)) return scanGif(bytes, null);
  if (hasWebpSignature(bytes)) return scanWebp(bytes, null);
  return { kind: "not-animated" };
}

function stripScannedAnimated(
  bytes: Uint8Array,
  verdict: Extract<InspectAnimatedWallpaperResult, { kind: "animated" }>,
  keepRanges: readonly number[]
): StripAnimatedWallpaperMetadataResult {
  const out = assembleRanges(bytes, keepRanges);

  if (verdict.format === "webp") {
    if (out.length < 30) {
      return { ok: false, reason: "metadata-strip-failed", format: "webp" };
    }
    // RIFF 파일 크기 갱신 (전체 길이 - 8)
    const riffSize = out.length - 8;
    out[4] = riffSize & 0xff;
    out[5] = (riffSize >>> 8) & 0xff;
    out[6] = (riffSize >>> 16) & 0xff;
    out[7] = (riffSize >>> 24) & 0xff;
    // VP8X 플래그에서 EXIF(0x08) · XMP(0x04) 비트를 내린다.
    out[20] = out[20] & ~VP8X_METADATA_FLAGS;
  }

  // 방어적 사후 재검사: 걷은 결과를 다시 훑어도 같은 형식 · 치수 · 장 수 · 길이이고 메타데이터 0개여야 한다.
  const recheck = inspectAnimatedWallpaper(out);
  if (
    recheck.kind !== "animated" ||
    recheck.format !== verdict.format ||
    recheck.width !== verdict.width ||
    recheck.height !== verdict.height ||
    recheck.frameCount !== verdict.frameCount ||
    recheck.durationMs !== verdict.durationMs ||
    recheck.hasMetadata
  ) {
    return { ok: false, reason: "metadata-strip-failed", format: verdict.format };
  }

  return {
    ok: true,
    format: recheck.format,
    bytes: out,
    byteLength: recheck.byteLength,
    width: recheck.width,
    height: recheck.height,
    frameCount: recheck.frameCount,
    durationMs: recheck.durationMs,
    totalPixels: recheck.totalPixels,
    strippedMetadata: verdict.hasMetadata,
  };
}

/**
 * 움직이는 GIF · WebP에서 메타데이터 덩어리(WebP EXIF · XMP, GIF 주석 및 허용 목록 밖
 * 응용 확장)를 걷은 새 바이트 배열을 돌려준다. 픽셀 데이터는 한 바이트도 바꾸지 않는다.
 *
 * 걷지 못하는 파일(움직이는 GIF · WebP가 아님, 구조가 깨짐, 상한 초과, 재검사 불일치)은
 * 예외 없이 거절(`ok: false`)한다. 입력 배열은 바꾸지 않는다.
 */
export function stripAnimatedWallpaperMetadata(
  input: AnimatedWallpaperInput
): StripAnimatedWallpaperMetadataResult {
  const bytes = extractBytes(input);
  if (bytes === null) return { ok: false, reason: "malformed-container" };

  const keepRanges: number[] = [];
  let verdict: InspectAnimatedWallpaperResult;
  if (hasGifSignature(bytes)) {
    verdict = scanGif(bytes, keepRanges);
  } else if (hasWebpSignature(bytes)) {
    verdict = scanWebp(bytes, keepRanges);
  } else {
    return { ok: false, reason: "metadata-strip-failed" };
  }

  if (verdict.kind === "rejected") {
    return verdict.format === undefined
      ? { ok: false, reason: verdict.reason }
      : { ok: false, reason: verdict.reason, format: verdict.format };
  }
  if (verdict.kind === "not-animated") {
    return { ok: false, reason: "metadata-strip-failed" };
  }

  return stripScannedAnimated(bytes, verdict, keepRanges);
}

/**
 * 판정 · 상한 검사 · 메타데이터 걷기를 한 번에 수행하는 진입점.
 * 다음 조각(저장 · 그리기)이 고른 파일을 넘기면:
 *   · `not-animated` → 기존 멈춘 사진 길로 진행
 *   · `rejected`     → 닫힌 거절 까닭으로 거절 안내
 *   · `animated`     → 메타데이터가 0개인 `bytes`와 검증된 치수 · 장 수 · 길이를 사용
 */
export function prepareAnimatedWallpaper(
  input: AnimatedWallpaperInput
): PrepareAnimatedWallpaperResult {
  const bytes = extractBytes(input);
  if (bytes === null) return { kind: "rejected", reason: "malformed-container" };

  let verdict: InspectAnimatedWallpaperResult;
  const keepRanges: number[] = [];
  if (hasGifSignature(bytes)) {
    verdict = scanGif(bytes, keepRanges);
  } else if (hasWebpSignature(bytes)) {
    verdict = scanWebp(bytes, keepRanges);
  } else {
    return { kind: "not-animated" };
  }

  if (verdict.kind !== "animated") return verdict;

  const stripped = stripScannedAnimated(bytes, verdict, keepRanges);
  if (!stripped.ok) {
    return stripped.format === undefined
      ? { kind: "rejected", reason: stripped.reason }
      : { kind: "rejected", reason: stripped.reason, format: stripped.format };
  }

  return {
    kind: "animated",
    format: stripped.format,
    bytes: stripped.bytes,
    byteLength: stripped.byteLength,
    width: stripped.width,
    height: stripped.height,
    frameCount: stripped.frameCount,
    durationMs: stripped.durationMs,
    totalPixels: stripped.totalPixels,
    strippedMetadata: stripped.strippedMetadata,
  };
}

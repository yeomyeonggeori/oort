/* eslint-disable no-bitwise */
// =============================================================================
// 사진 메타데이터 · 꼬리 바이트 무손실 제거기 (#7346, ADR-0151 증보 5 D5 · 증보 9).
//
// 순수 `Uint8Array`만 다룬다(네이티브·DOM·Node 의존 0, Hermes 호환).
// 화소 바이트(JPEG SOS, PNG IDAT, WebP VP8/VP8L/ANMF, GIF LZW)를 다시 인코딩하지 않고
// 코어의 `ALLOWED_RESIDUAL_COLOR_AND_STRUCTURE` 허용 목록 밖의 메타데이터 조각과
// 파일 끝(EOI/IEND/RIFF/Trailer) 뒤 꼬리 바이트만 걷어 낸다.
//
// 깨졌거나 끝표지가 없는 바이트는 `null`을 돌려준다(원본 폴백 없음).
// =============================================================================

import {ALLOWED_RESIDUAL_COLOR_AND_STRUCTURE} from '@momo/core/features/attachments/imageSanitizeInspect';

function u16be(buf: Uint8Array, offset: number): number {
  return (buf[offset]! << 8) | buf[offset + 1]!;
}

function u32be(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset]! << 24) |
      (buf[offset + 1]! << 16) |
      (buf[offset + 2]! << 8) |
      buf[offset + 3]!) >>>
    0
  );
}

function u32le(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset]! |
      (buf[offset + 1]! << 8) |
      (buf[offset + 2]! << 16) |
      (buf[offset + 3]! << 24)) >>>
    0
  );
}

function writeU32le(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >>> 8) & 0xff;
  buf[offset + 2] = (value >>> 16) & 0xff;
  buf[offset + 3] = (value >>> 24) & 0xff;
}

function asciiAt(buf: Uint8Array, offset: number, length: number): string {
  if (offset < 0 || offset + length > buf.length) return '';
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += String.fromCharCode(buf[offset + i]!);
  }
  return out;
}

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const chunk of chunks) {
    out.set(chunk, cursor);
    cursor += chunk.length;
  }
  return out;
}

// -----------------------------------------------------------------------------
// JPEG
// -----------------------------------------------------------------------------

export function stripJpegMetadata(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;

  const out: Uint8Array[] = [bytes.subarray(0, 2)];
  let pos = 2;
  let foundEoi = false;

  while (pos < bytes.length) {
    if (bytes[pos] !== 0xff) return null;
    const markerStart = pos;
    while (pos < bytes.length && bytes[pos] === 0xff) pos += 1;
    if (pos >= bytes.length) return null;
    const marker = bytes[pos++]!;

    if (marker === 0xd9) {
      out.push(new Uint8Array([0xff, 0xd9]));
      foundEoi = true;
      break;
    }

    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xd8) {
      out.push(bytes.subarray(markerStart, pos));
      continue;
    }

    if (pos + 2 > bytes.length) return null;
    const segLen = u16be(bytes, pos);
    if (segLen < 2 || pos + segLen > bytes.length) return null;

    const payloadStart = pos + 2;
    const segEnd = pos + segLen;
    const payload = bytes.subarray(payloadStart, segEnd);

    let keep = true;
    if (marker === 0xe0) {
      // APP0: JFIF / JFXX 만 유지
      const head = asciiAt(payload, 0, 5);
      keep = head === 'JFIF\0' || head === 'JFXX\0';
    } else if (marker === 0xe2) {
      // APP2: ICC 프로파일만 유지
      keep = asciiAt(payload, 0, 12) === 'ICC_PROFILE\0';
    } else if (marker === 0xee) {
      // APP14: Adobe 색 변환 표지만 유지
      keep = asciiAt(payload, 0, 5) === 'Adobe';
    } else if ((marker >= 0xe1 && marker <= 0xef) || marker === 0xfe) {
      // APP1(EXIF/XMP/기타), APP3~13, APP15, COM 전부 제거
      keep = false;
    }

    if (marker === 0xda) {
      // SOS: 세그먼트 헤더 + entropy-coded 데이터 전체를 다음 마커까지 복사
      let scan = segEnd;
      while (scan < bytes.length - 1) {
        if (bytes[scan] === 0xff) {
          const next = bytes[scan + 1]!;
          if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
            scan += 2;
            continue;
          }
          if (next === 0xff) {
            scan += 1;
            continue;
          }
          break;
        }
        scan += 1;
      }
      out.push(bytes.subarray(markerStart, scan));
      pos = scan;
      continue;
    }

    if (keep) {
      out.push(bytes.subarray(markerStart, segEnd));
    }
    pos = segEnd;
  }

  if (!foundEoi) return null;
  return concatChunks(out);
}

// -----------------------------------------------------------------------------
// PNG
// -----------------------------------------------------------------------------

const PNG_ALLOWED_CHUNKS = new Set<string>([
  'IHDR',
  'PLTE',
  'IDAT',
  'IEND',
  'tRNS',
  'bKGD',
  'acTL',
  'fcTL',
  'fdAT',
  ...ALLOWED_RESIDUAL_COLOR_AND_STRUCTURE.png,
]);

export function stripPngMetadata(bytes: Uint8Array): Uint8Array | null {
  if (
    bytes.length < 24 ||
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return null;
  }

  const out: Uint8Array[] = [bytes.subarray(0, 8)];
  let pos = 8;
  let foundIhdr = false;
  let foundIend = false;

  while (pos + 12 <= bytes.length) {
    const length = u32be(bytes, pos);
    const type = asciiAt(bytes, pos + 4, 4);
    const chunkEnd = pos + 12 + length;
    if (chunkEnd > bytes.length) return null;

    if (type === 'IHDR') foundIhdr = true;
    if (PNG_ALLOWED_CHUNKS.has(type)) {
      out.push(bytes.subarray(pos, chunkEnd));
    }
    if (type === 'IEND') {
      foundIend = true;
      break;
    }
    pos = chunkEnd;
  }

  if (!foundIhdr || !foundIend) return null;
  return concatChunks(out);
}

// -----------------------------------------------------------------------------
// WebP (정지 · 애니메이션)
// -----------------------------------------------------------------------------

const WEBP_ALLOWED_CHUNKS = new Set<string>(ALLOWED_RESIDUAL_COLOR_AND_STRUCTURE.webp);

export function stripWebpMetadata(bytes: Uint8Array): Uint8Array | null {
  if (
    bytes.length < 12 ||
    asciiAt(bytes, 0, 4) !== 'RIFF' ||
    asciiAt(bytes, 8, 4) !== 'WEBP'
  ) {
    return null;
  }

  const riffSize = u32le(bytes, 4);
  const riffEnd = 8 + riffSize;
  if (riffEnd > bytes.length || riffEnd < 12) return null;

  const kept: Uint8Array[] = [];
  let payloadTotal = 4; // 'WEBP'
  let pos = 12;

  while (pos + 8 <= riffEnd) {
    const fourcc = asciiAt(bytes, pos, 4);
    const size = u32le(bytes, pos + 4);
    const paddedSize = size + (size & 1);
    const dataEnd = pos + 8 + size;
    const chunkEnd = pos + 8 + paddedSize;
    if (dataEnd > riffEnd || chunkEnd > riffEnd) return null;

    if (WEBP_ALLOWED_CHUNKS.has(fourcc)) {
      if (fourcc === 'VP8X' && size >= 10) {
        // VP8X 플래그에서 EXIF(0x08) · XMP(0x04) 비트를 끈다.
        const copy = bytes.slice(pos, chunkEnd);
        copy[8] = copy[8]! & ~0x0c;
        kept.push(copy);
      } else {
        kept.push(bytes.subarray(pos, chunkEnd));
      }
      payloadTotal += chunkEnd - pos;
    }

    pos = chunkEnd;
  }

  if (kept.length === 0) return null;

  const header = new Uint8Array(12);
  header.set(bytes.subarray(0, 4), 0); // 'RIFF'
  writeU32le(header, 4, payloadTotal);
  header.set(bytes.subarray(8, 12), 8); // 'WEBP'

  return concatChunks([header, ...kept]);
}

// -----------------------------------------------------------------------------
// GIF (정지 · 애니메이션)
// -----------------------------------------------------------------------------

const GIF_ALLOWED_APP_IDS = new Set<string>(ALLOWED_RESIDUAL_COLOR_AND_STRUCTURE.gif);

function skipGifSubBlocks(bytes: Uint8Array, start: number): number {
  let pos = start;
  while (pos < bytes.length) {
    const blockSize = bytes[pos++]!;
    if (blockSize === 0) return pos;
    if (pos + blockSize > bytes.length) return -1;
    pos += blockSize;
  }
  return -1;
}

export function stripGifMetadata(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 14) return null;
  const sig = asciiAt(bytes, 0, 6);
  if (sig !== 'GIF87a' && sig !== 'GIF89a') return null;

  const packed = bytes[10]!;
  let pos = 13;
  if ((packed & 0x80) !== 0) {
    pos += 3 * (1 << ((packed & 0x07) + 1));
  }
  if (pos > bytes.length) return null;

  const out: Uint8Array[] = [bytes.subarray(0, pos)];
  let frameCount = 0;
  let foundTrailer = false;

  while (pos < bytes.length) {
    const blockStart = pos;
    const introducer = bytes[pos++]!;

    if (introducer === 0x3b) {
      out.push(new Uint8Array([0x3b]));
      foundTrailer = true;
      break;
    }

    if (introducer === 0x2c) {
      // Image Descriptor + optional LCT + LZW image data
      if (pos + 9 > bytes.length) return null;
      const imgPacked = bytes[pos + 8]!;
      pos += 9;
      if ((imgPacked & 0x80) !== 0) {
        pos += 3 * (1 << ((imgPacked & 0x07) + 1));
      }
      if (pos >= bytes.length) return null;
      pos += 1; // LZW minimum code size
      const next = skipGifSubBlocks(bytes, pos);
      if (next < 0) return null;
      out.push(bytes.subarray(blockStart, next));
      pos = next;
      frameCount += 1;
      continue;
    }

    if (introducer === 0x21) {
      if (pos >= bytes.length) return null;
      const label = bytes[pos++]!;

      if (label === 0xf9) {
        // Graphic Control Extension (애니메이션 딜레이 · 투명색) — 유지
        const next = skipGifSubBlocks(bytes, pos);
        if (next < 0) return null;
        out.push(bytes.subarray(blockStart, next));
        pos = next;
        continue;
      }

      if (label === 0xff) {
        // Application Extension: 허용 목록(NETSCAPE2.0 등)만 유지, XMP 및 기타 제거
        if (pos >= bytes.length) return null;
        const blockSize = bytes[pos++]!;
        if (pos + blockSize > bytes.length) return null;
        const appId = asciiAt(bytes, pos, blockSize);
        pos += blockSize;
        const next = skipGifSubBlocks(bytes, pos);
        if (next < 0) return null;
        if (GIF_ALLOWED_APP_IDS.has(appId)) {
          out.push(bytes.subarray(blockStart, next));
        }
        pos = next;
        continue;
      }

      // Comment Extension(0xFE), Plain Text(0x01) 등 메타데이터 확장 — 제거
      const next = skipGifSubBlocks(bytes, pos);
      if (next < 0) return null;
      pos = next;
      continue;
    }

    return null;
  }

  if (!foundTrailer || frameCount < 1) return null;
  return concatChunks(out);
}

// -----------------------------------------------------------------------------
// 형식 판별 + 무손실 정리 진입점
// -----------------------------------------------------------------------------

export function stripImageMetadata(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 4) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    return stripJpegMetadata(bytes);
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return stripPngMetadata(bytes);
  }
  if (
    bytes.length >= 12 &&
    asciiAt(bytes, 0, 4) === 'RIFF' &&
    asciiAt(bytes, 8, 4) === 'WEBP'
  ) {
    return stripWebpMetadata(bytes);
  }
  if (bytes.length >= 6) {
    const sig = asciiAt(bytes, 0, 6);
    if (sig === 'GIF87a' || sig === 'GIF89a') {
      return stripGifMetadata(bytes);
    }
  }
  return null;
}

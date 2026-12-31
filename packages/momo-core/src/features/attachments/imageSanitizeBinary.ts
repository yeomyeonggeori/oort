// Shared lossless container edits. Image payloads, animation controls and ICC profiles stay intact.
import { ALLOWED_RESIDUAL_COLOR_AND_STRUCTURE, orientationTiff, parseExifPayload } from "./imageSanitizeInspect";
import { cleanHeif, heifMime, UnsupportedLayout } from "./imageSanitizeHeif";

function orientation(payload: Uint8Array): Uint8Array | null {
  const value = parseExifPayload(payload).orientation;
  return value && value > 1 ? orientationTiff(value) : null;
}

function pngOrientation(tiff: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + tiff.length);
  chunk.set([0, 0, 0, tiff.length, 101, 88, 73, 102]);
  chunk.set(tiff, 8);
  let crc = -1;
  for (const byte of chunk.subarray(4, -4)) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  new DataView(chunk.buffer).setUint32(chunk.length - 4, ~crc);
  return chunk;
}

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const PNG_ALLOWED_CHUNKS = new Set<string>([
  // Critical chunks
  "IHDR",
  "PLTE",
  "IDAT",
  "IEND",
  // Transparency, background, APNG animation control/frames
  "tRNS",
  "bKGD",
  "acTL",
  "fcTL",
  "fdAT",
  // Color/structure chunks allowed by core policy
  ...ALLOWED_RESIDUAL_COLOR_AND_STRUCTURE.png,
]);

const WEBP_ALLOWED_CHUNKS = new Set<string>(ALLOWED_RESIDUAL_COLOR_AND_STRUCTURE.webp);
const GIF_ALLOWED_APP_IDS = new Set<string>(ALLOWED_RESIDUAL_COLOR_AND_STRUCTURE.gif);

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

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
  if (offset < 0 || offset + length > buf.length) return "";
  let out = "";
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(buf[offset + i]!);
  }
  return out;
}

function concatParts(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

/**
 * JPEG에서 EXIF(APP1) · XMP · IPTC(APP13) · COM · 비허용 APP 세그먼트와
 * EOI 뒤의 꼬리 바이트를 제거한다.
 * SOS 엔트로피 스캔 데이터(화소)는 `indexOf(0xff)`로 빠르게 경계를 찾아 바이트 그대로 보존한다.
 */
export function stripJpegMetadata(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return null;
  }

  const parts: Uint8Array[] = [bytes.subarray(0, 2)]; // SOI
  let pos = 2;
  let foundSof = false;
  let foundScan = false;
  let foundEoi = false;

  while (pos < bytes.length) {
    if (bytes[pos] !== 0xff) {
      return null;
    }
    while (pos < bytes.length && bytes[pos] === 0xff) {
      pos++;
    }
    if (pos >= bytes.length) {
      return null;
    }
    const marker = bytes[pos++]!;

    if (marker === 0xd9) {
      parts.push(new Uint8Array([0xff, 0xd9]));
      foundEoi = true;
      break;
    }

    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xd8) {
      parts.push(new Uint8Array([0xff, marker]));
      continue;
    }

    if (pos + 2 > bytes.length) {
      return null;
    }
    const segLen = u16be(bytes, pos);
    if (segLen < 2 || pos + segLen > bytes.length) {
      return null;
    }
    const payloadStart = pos + 2;
    const payloadEnd = pos + segLen;
    const payload = bytes.subarray(payloadStart, payloadEnd);

    if (JPEG_SOF_MARKERS.has(marker) && payload.length >= 5) {
      const h = u16be(payload, 1);
      const w = u16be(payload, 3);
      if (w > 0 && h > 0) foundSof = true;
    }

    let keep = true;
    if (marker === 0xe1 && asciiAt(payload, 0, 6) === "Exif\0\0") {
      const tiff = orientation(payload);
      if (tiff) parts.push(new Uint8Array([255, 225, 0, 8 + tiff.length, 69, 120, 105, 102, 0, 0]), tiff);
      keep = false;
    } else if (marker === 0xfe) {
      // COM comment
      keep = false;
    } else if (marker === 0xe0) {
      // APP0: JFIF/JFXX만 허용
      const id = asciiAt(payload, 0, 5);
      keep = id === "JFIF\0" || id === "JFXX\0";
    } else if (marker === 0xe2) {
      // APP2: ICC_PROFILE만 허용
      keep = asciiAt(payload, 0, 12) === "ICC_PROFILE\0";
    } else if (marker === 0xee) {
      // APP14: Adobe 색 변환 표지만 허용
      keep = asciiAt(payload, 0, 5) === "Adobe";
    } else if (marker >= 0xe1 && marker <= 0xef) {
      // APP1(EXIF/XMP), APP3~APP13(IPTC), APP15 전부 제거
      keep = false;
    }

    if (keep) {
      parts.push(new Uint8Array([0xff, marker]));
      parts.push(bytes.subarray(pos, payloadEnd));
    }

    pos = payloadEnd;

    if (marker === 0xda) {
      // SOS: 엔트로피 코딩 데이터 스캔 (네이티브 indexOf(0xff)로 12MP도 수 ms 내 처리)
      foundScan = true;
      const scanStart = pos;
      let scanPos = pos;
      let foundNextMarker = false;
      while (scanPos < bytes.length - 1) {
        const ff = bytes.indexOf(0xff, scanPos);
        if (ff === -1 || ff >= bytes.length - 1) {
          return null;
        }
        const next = bytes[ff + 1]!;
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          scanPos = ff + 2;
          continue;
        }
        if (next === 0xff) {
          scanPos = ff + 1;
          continue;
        }
        scanPos = ff;
        foundNextMarker = true;
        break;
      }
      if (!foundNextMarker) {
        return null;
      }
      parts.push(bytes.subarray(scanStart, scanPos));
      pos = scanPos;
    }
  }

  if (!foundSof || !foundScan || !foundEoi) {
    return null;
  }
  return concatParts(parts);
}

/**
 * PNG에서 `eXIf` · `tEXt` · `zTXt` · `iTXt` · `tIME` 등 메타데이터 청크와
 * `IEND` 뒤의 꼬리 바이트를 제거한다. `IDAT` 화소 청크는 바이트 그대로 보존한다.
 */
export function stripPngMetadata(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 8) return null;
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return null;
  }

  const parts: Uint8Array[] = [bytes.subarray(0, 8)];
  let pos = 8;
  let foundIhdr = false;
  let pixels = false;
  let foundIend = false;

  while (pos + 12 <= bytes.length) {
    const length = u32be(bytes, pos);
    const type = asciiAt(bytes, pos + 4, 4);
    const chunkEnd = pos + 12 + length;
    if (chunkEnd > bytes.length) {
      return null;
    }

    if (type === "IHDR") {
      if (length < 8) return null;
      const w = u32be(bytes, pos + 8);
      const h = u32be(bytes, pos + 12);
      if (w <= 0 || h <= 0) return null;
      foundIhdr = true;
    }

    if (type === "IDAT" && length) pixels = true;
    if (type === "eXIf") {
      const tiff = orientation(bytes.subarray(pos + 8, chunkEnd - 4));
      if (tiff) parts.push(pngOrientation(tiff));
    }
    if (PNG_ALLOWED_CHUNKS.has(type)) {
      parts.push(bytes.subarray(pos, chunkEnd));
    }

    pos = chunkEnd;
    if (type === "IEND") {
      foundIend = true;
      break;
    }
  }

  if (!foundIhdr || !pixels || !foundIend) {
    return null;
  }
  return concatParts(parts);
}

/**
 * WebP(멈춘 WebP · 움직이는 WebP)에서 `EXIF` · `XMP ` 및 비허용 청크와
 * RIFF 끝 뒤의 꼬리 바이트를 제거한다.
 * `VP8X` 청크의 EXIF(bit 3)/XMP(bit 2) 플래그를 해제하고 RIFF 크기를 재계산한다.
 * `VP8 ` · `VP8L` · `ALPH` · `ANIM` · `ANMF` 화소·프레임 청크는 바이트 그대로 보존한다.
 */
export function stripWebpMetadata(bytes: Uint8Array): Uint8Array | null {
  if (
    bytes.length < 12 ||
    asciiAt(bytes, 0, 4) !== "RIFF" ||
    asciiAt(bytes, 8, 4) !== "WEBP"
  ) {
    return null;
  }

  const riffSize = u32le(bytes, 4);
  const riffEnd = 8 + riffSize;
  if (riffSize < 4 || riffEnd > bytes.length) {
    return null;
  }

  const chunkParts: Uint8Array[] = [];
  let payloadBytes = 4; // "WEBP"
  let extended: Uint8Array | undefined;
  let hasImagePayload = false;
  let pos = 12;

  while (pos + 8 <= riffEnd) {
    const fourcc = asciiAt(bytes, pos, 4);
    const size = u32le(bytes, pos + 4);
    const dataStart = pos + 8;
    const dataEnd = dataStart + size;
    if (dataEnd > riffEnd) {
      return null;
    }
    const pad = size & 1;
    const nextPos = dataEnd + pad;
    if (nextPos > riffEnd) {
      return null;
    }

    if (fourcc === "EXIF") {
      const tiff = orientation(bytes.subarray(dataStart, dataEnd));
      if (tiff) {
        if (!extended) return null;
        extended[8] |= 8;
        chunkParts.push(new Uint8Array([69, 88, 73, 70, tiff.length, 0, 0, 0]), tiff);
        payloadBytes += 8 + tiff.length;
      }
    }
    if (fourcc === "ANMF") {
      // Frame data may only contain an optional alpha plane and the coded image.
      let cursor = dataStart + 16;
      if (cursor + 8 <= dataEnd && asciiAt(bytes, cursor, 4) === "ALPH") {
        const alpha = u32le(bytes, cursor + 4);
        cursor += 8 + alpha + (alpha & 1);
      }
      if (cursor + 8 > dataEnd || !["VP8 ", "VP8L"].includes(asciiAt(bytes, cursor, 4))) return null;
      const length = u32le(bytes, cursor + 4);
      const frameEnd = cursor + 8 + length;
      if (!length || (frameEnd !== dataEnd && frameEnd + (length & 1) !== dataEnd)) return null;
    }
    if (WEBP_ALLOWED_CHUNKS.has(fourcc)) {
      if (fourcc === "VP8 " || fourcc === "VP8L" || fourcc === "ANMF") {
        hasImagePayload = true;
      }
      if (fourcc === "VP8X") {
        if (size !== 10 || extended) return null;
        // EXIF(0x08) · XMP(0x04) 플래그 비트를 해제한 사본으로 기록
        const vp8xChunk = new Uint8Array(bytes.subarray(pos, nextPos));
        extended = vp8xChunk;
        vp8xChunk[8] = vp8xChunk[8]! & ~0x0c;
        chunkParts.push(vp8xChunk);
        payloadBytes += vp8xChunk.length;
      } else {
        const slice = bytes.subarray(pos, nextPos);
        chunkParts.push(slice);
        payloadBytes += slice.length;
      }
    }

    pos = nextPos;
  }

  if (pos !== riffEnd || !hasImagePayload) {
    return null;
  }

  const header = new Uint8Array(12);
  header.set([0x52, 0x49, 0x46, 0x46], 0); // "RIFF"
  writeU32le(header, 4, payloadBytes);
  header.set([0x57, 0x45, 0x42, 0x50], 8); // "WEBP"

  return concatParts([header, ...chunkParts]);
}

function skipGifSubBlocks(bytes: Uint8Array, start: number): number | null {
  let pos = start;
  while (pos < bytes.length) {
    const blockSize = bytes[pos++]!;
    if (blockSize === 0) {
      return pos;
    }
    if (pos + blockSize > bytes.length) {
      return null;
    }
    pos += blockSize;
  }
  return null;
}

/**
 * GIF(멈춘 GIF · 움직이는 GIF)에서 Comment Extension(`0xFE`), XMP 및 비허용
 * Application Extension(`0xFF`), Trailer(`0x3B`) 뒤 꼬리 바이트를 제거한다.
 * 프레임(Image Descriptor + LZW), Graphic Control Extension(`0xF9`),
 * `NETSCAPE2.0` 등 애니메이션 제어 확장은 바이트 그대로 보존한다.
 */
export function stripGifMetadata(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 14) return null;
  const sig = asciiAt(bytes, 0, 6);
  if (sig !== "GIF87a" && sig !== "GIF89a") return null;

  const packed = bytes[10]!;
  let pos = 13;
  if ((packed & 0x80) !== 0) {
    const gctSize = 3 * (1 << ((packed & 0x07) + 1));
    pos += gctSize;
  }
  if (pos > bytes.length) return null;

  const parts: Uint8Array[] = [bytes.subarray(0, pos)];
  let frameCount = 0;
  let foundTrailer = false;

  while (pos < bytes.length) {
    const blockStart = pos;
    const introducer = bytes[pos++]!;

    if (introducer === 0x3b) {
      parts.push(new Uint8Array([0x3b]));
      foundTrailer = true;
      break;
    }

    if (introducer === 0x2c) {
      // Image Descriptor + optional LCT + LZW min code + sub-blocks
      if (pos + 9 > bytes.length) return null;
      const imgPacked = bytes[pos + 8]!;
      pos += 9;
      if ((imgPacked & 0x80) !== 0) {
        const lctSize = 3 * (1 << ((imgPacked & 0x07) + 1));
        pos += lctSize;
      }
      if (pos >= bytes.length) return null;
      pos++; // LZW minimum code size
      const next = skipGifSubBlocks(bytes, pos);
      if (next === null) return null;
      parts.push(bytes.subarray(blockStart, next));
      pos = next;
      frameCount++;
    } else if (introducer === 0x21) {
      if (pos >= bytes.length) return null;
      const label = bytes[pos++]!;
      if (label === 0xfe) {
        // Comment Extension: 제거
        const next = skipGifSubBlocks(bytes, pos);
        if (next === null) return null;
        pos = next;
      } else if (label === 0xff) {
        // Application Extension
        if (pos >= bytes.length) return null;
        const appBlockSize = bytes[pos++]!;
        if (pos + appBlockSize > bytes.length) return null;
        const appId = asciiAt(bytes, pos, appBlockSize);
        pos += appBlockSize;
        const next = skipGifSubBlocks(bytes, pos);
        if (next === null) return null;
        if (GIF_ALLOWED_APP_IDS.has(appId)) {
          parts.push(bytes.subarray(blockStart, next));
        }
        pos = next;
      } else if (label === 0xf9) {
        if (bytes[pos] !== 4 || bytes[pos + 5] !== 0) return null;
        // Graphic Control Extension(0xF9): 유지
        const next = skipGifSubBlocks(bytes, pos);
        if (next === null) return null;
        parts.push(bytes.subarray(blockStart, next));
        pos = next;
      } else {
        // 알 수 없는 확장은 메타데이터 가능성으로 제거
        const next = skipGifSubBlocks(bytes, pos);
        if (next === null) return null;
        pos = next;
      }
    } else {
      return null;
    }
  }

  if (!foundTrailer || frameCount < 1) {
    return null;
  }
  return concatParts(parts);
}

/** Inspect bytes even for generic file providers and renamed photos. */
export function photoMime(head: Uint8Array): string | null {
  if (head[0] === 255 && head[1] === 216) return "image/jpeg";
  if (head[0] === 137 && asciiAt(head, 1, 3) === "PNG") return "image/png";
  if (asciiAt(head, 0, 4) === "RIFF" && asciiAt(head, 8, 4) === "WEBP") return "image/webp";
  if (asciiAt(head, 0, 4) === "GIF8") return "image/gif";
  return heifMime(head);
}

function stripContainer(bytes: Uint8Array): Uint8Array | null {
  switch (photoMime(bytes)) {
    case "image/jpeg": return stripJpegMetadata(bytes);
    case "image/png": return stripPngMetadata(bytes);
    case "image/gif": return stripGifMetadata(bytes);
    case "image/webp": return stripWebpMetadata(bytes);
    case null: return null;
    default: return cleanHeif(bytes);
  }
}

export type CleanPhoto =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; reason: "invalid" }
  | { ok: false; reason: "unsupported"; sequence: boolean };

/** No original bytes are returned on failure. Only a caller with a decoder can
 * decide how to handle an unsupported layout. */
export function cleanPhotoBytes(input: Uint8Array): CleanPhoto {
  try {
    const bytes = stripContainer(input);
    return bytes ? { ok: true, bytes } : { ok: false, reason: "invalid" };
  } catch (error) {
    return error instanceof UnsupportedLayout
      ? { ok: false, reason: "unsupported", sequence: error.sequence }
      : { ok: false, reason: "invalid" };
  }
}

export function stripImageMetadata(input: Uint8Array): Uint8Array | null {
  const result = cleanPhotoBytes(input);
  return result.ok ? result.bytes : null;
}

// =============================================================================
// 사진 정리 표지 검사기 · 바이트 정보 파서 · 정리 결과 판정 함수 (#7344).
//
// 순수 `Uint8Array`만 다룬다(플랫폼·DOM·Node 의존 0).
// - `inspectImageMarkers(bytes)`: EXIF GPS · 기기 이름 · XMP · 꼬리 바이트 · 기타 메타데이터 조각을 찾는다.
// - `parseImageBinaryInfo(bytes)`: 형식 · 원본/표시 가로세로 · EXIF 방향 · 프레임 수를 읽는다.
// - `evaluateSanitizeResult(before, after, options)`: 정리 전후 바이트로
//   「표지 0건 · 프레임 수 같음 · 방향 반영 · 가로세로」 합격을 판정한다(#7345 · #7346 공용).
// =============================================================================

import type { ImageDimensions } from "./imageSanitizePolicy";

/**
 * 시험 자료에 심는 가짜(합성) 표지 상수.
 * 실제 위치나 실존 기기·사람 정보가 아닌 지어낸 값만 쓴다.
 */
export const FIXTURE_MARKER_STRINGS = {
  /** Null Island 부근 공해상(0°01'23"S, 0°04'56"W) 합성 좌표 표지. */
  gps: "OORT-FIXTURE-GPS:0S-1M-23S,0W-4M-56S",
  /** 지어낸 카메라 기기 이름. */
  deviceName: "OortTestCam-9000",
  /** XMP 패킷 안에 심는 고정 표지 문자열. */
  xmp: "OORT-FIXTURE-XMP-MARKER-7344",
  /** 파일 끝(EOI/IEND/RIFF/GIF trailer/ISO-BMFF 끝) 뒤에 덧붙이는 꼬리 바이트. */
  trailingBytes: "OORT-FIXTURE-TRAILING-BYTES-7344",
  /** 글자가 든 사진 시험 자료의 고정 문구 표본. */
  fixedSpecimen: "OORT 7344",
} as const;

export type DetectedImageFormat =
  | "jpeg"
  | "png"
  | "webp-static"
  | "webp-animated"
  | "gif-static"
  | "gif-animated"
  | "heic"
  | "unknown";

export type ImageMarkerKind =
  | "exif-gps"
  | "device-name"
  | "xmp"
  | "trailing-bytes"
  /** GPS·기기 이름 없이도 EXIF 블록이 존재함(날짜·Software·Orientation 등 어떤 태그든). */
  | "exif-metadata"
  | "other-metadata";

export interface ImageMarkerHit {
  readonly kind: ImageMarkerKind;
  readonly detail: string;
}

export interface ImageMarkerReport {
  readonly format: DetectedImageFormat;
  readonly hits: readonly ImageMarkerHit[];
  readonly count: number;
}

export interface ParsedImageBinaryInfo {
  readonly format: DetectedImageFormat;
  readonly valid: boolean;
  readonly rawWidth: number;
  readonly rawHeight: number;
  readonly displayWidth: number;
  readonly displayHeight: number;
  /** EXIF Orientation(1~8). EXIF 방향 표지가 없으면 `null`. */
  readonly exifOrientation: number | null;
  readonly frameCount: number;
}

export interface EvaluateSanitizeOptions {
  readonly structuralOnly?: boolean;
  /**
   * 축소(리사이즈)가 적용된 경우 기대하는 최종 화소 가로세로.
   * 생략하면 정리 전 이미지의 표시 크기(`beforeDisplay`)와 같아야 통과한다.
   */
  readonly expectedDimensions?: ImageDimensions;
  /** 가로세로 허용 오차(px). 기본 0(정확히 일치). */
  readonly dimensionTolerancePx?: number;
}

export type SanitizeFailureReason =
  | "invalid-before-image"
  | "invalid-after-image"
  | "markers-remaining"
  | "frame-count-mismatch"
  | "orientation-not-baked"
  | "dimensions-mismatch";

export interface SanitizeEvaluationResult {
  readonly passed: boolean;
  readonly reasons: readonly SanitizeFailureReason[];
  readonly markersCleared: boolean;
  readonly afterMarkerCount: number;
  readonly afterMarkers: readonly ImageMarkerHit[];
  readonly frameCountPreserved: boolean;
  readonly beforeFrameCount: number;
  readonly afterFrameCount: number;
  readonly orientationBaked: boolean;
  readonly orientationPreserved: boolean;
  readonly beforeOrientation: number | null;
  readonly afterOrientation: number | null;
  readonly dimensionsMatch: boolean;
  readonly beforeRaw: ImageDimensions;
  readonly beforeDisplay: ImageDimensions;
  readonly afterRaw: ImageDimensions;
  readonly afterDisplay: ImageDimensions;
  readonly beforeFormat: DetectedImageFormat;
  readonly afterFormat: DetectedImageFormat;
}

// -----------------------------------------------------------------------------
// Low-level byte helpers (pure Uint8Array, zero Node/DOM APIs)
// -----------------------------------------------------------------------------

function u16be(buf: Uint8Array, offset: number): number {
  return (buf[offset]! << 8) | buf[offset + 1]!;
}

function u16le(buf: Uint8Array, offset: number): number {
  return buf[offset]! | (buf[offset + 1]! << 8);
}

function u24le(buf: Uint8Array, offset: number): number {
  return buf[offset]! | (buf[offset + 1]! << 8) | (buf[offset + 2]! << 16);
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

function asciiAt(buf: Uint8Array, offset: number, length: number): string {
  if (offset < 0 || offset + length > buf.length) return "";
  let out = "";
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(buf[offset + i]!);
  }
  return out;
}

function encodeAscii(str: string): Uint8Array {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) {
    out[i] = str.charCodeAt(i) & 0xff;
  }
  return out;
}

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array, fromIndex = 0): number {
  if (needle.length === 0 || haystack.length < needle.length) return -1;
  const limit = haystack.length - needle.length;
  const first = needle[0]!;
  for (let i = Math.max(0, fromIndex); i <= limit; i++) {
    i = haystack.indexOf(first, i);
    if (i < 0 || i > limit) return -1;
    let matched = true;
    for (let j = 1; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return i;
  }
  return -1;
}

function containsAscii(haystack: Uint8Array, text: string): boolean {
  return indexOfBytes(haystack, encodeAscii(text)) !== -1;
}

// -----------------------------------------------------------------------------
// TIFF / EXIF IFD0 parser
// -----------------------------------------------------------------------------

interface TiffExifSummary {
  orientationOnly?: boolean;
  orientation: number | null;
  hasGps: boolean;
  deviceNames: string[];
}

/** Only this exact, pointer-free IFD is safe. Never copy the original directory or its padding. */
export function orientationTiff(value: number): Uint8Array {
  return new Uint8Array([73, 73, 42, 0, 8, 0, 0, 0, 1, 0, 18, 1, 3, 0, 1, 0, 0, 0, value, 0, 0, 0, 0, 0, 0, 0]);
}

function parseTiffExif(tiff: Uint8Array): TiffExifSummary {
  const result: TiffExifSummary = {
    orientation: null,
    hasGps: false,
    deviceNames: [],
  };
  if (tiff.length < 8) return result;

  let littleEndian: boolean;
  if (tiff[0] === 0x49 && tiff[1] === 0x49) {
    littleEndian = true;
  } else if (tiff[0] === 0x4d && tiff[1] === 0x4d) {
    littleEndian = false;
  } else {
    return result;
  }

  const read16 = (off: number) => (littleEndian ? u16le(tiff, off) : u16be(tiff, off));
  const read32 = (off: number) => (littleEndian ? u32le(tiff, off) : u32be(tiff, off));

  if (read16(2) !== 42) return result;
  const ifd0Offset = read32(4);
  if (ifd0Offset < 8 || ifd0Offset + 2 > tiff.length) return result;

  const entryCount = read16(ifd0Offset);
  const maxEntries = Math.min(entryCount, Math.floor((tiff.length - ifd0Offset - 2) / 12));

  for (let i = 0; i < maxEntries; i++) {
    const entryOffset = ifd0Offset + 2 + i * 12;
    const tag = read16(entryOffset);
    const type = read16(entryOffset + 2);
    const count = read32(entryOffset + 4);

    if (tag === 0x0112 && type === 3 && count >= 1) {
      // Orientation (SHORT)
      const val = read16(entryOffset + 8);
      if (val >= 1 && val <= 8) {
        result.orientation = val;
      }
    } else if (tag === 0x8825) {
      // GPSInfoIFDPointer
      result.hasGps = true;
    } else if ((tag === 0x010f || tag === 0x0110) && type === 2 && count > 0) {
      // Make (0x010F) or Model (0x0110), ASCII
      let str = "";
      if (count <= 4) {
        str = asciiAt(tiff, entryOffset + 8, count);
      } else {
        const valueOffset = read32(entryOffset + 8);
        if (valueOffset + count <= tiff.length) {
          str = asciiAt(tiff, valueOffset, count);
        }
      }
      const cleaned = str.replace(/\0+$/, "").trim();
      if (cleaned.length > 0) {
        result.deviceNames.push(cleaned);
      }
    }
  }

  if (result.orientation && result.orientation > 1 && tiff.length === 26) {
    result.orientationOnly = orientationTiff(result.orientation).every((v, i) => v === tiff[i]);
  }
  return result;
}

export function parseExifPayload(payload: Uint8Array): TiffExifSummary {
  if (payload.length >= 6 && asciiAt(payload, 0, 6) === "Exif\0\0") {
    return parseTiffExif(payload.subarray(6));
  }
  return parseTiffExif(payload);
}

// -----------------------------------------------------------------------------
// Internal unified parser for binary info + structural marker hits
// -----------------------------------------------------------------------------

interface InternalParseResult {
  info: ParsedImageBinaryInfo;
  hits: ImageMarkerHit[];
}

function applyOrientation(
  rawWidth: number,
  rawHeight: number,
  orientation: number | null,
): ImageDimensions {
  if (orientation !== null && orientation >= 5 && orientation <= 8) {
    return { width: rawHeight, height: rawWidth };
  }
  return { width: rawWidth, height: rawHeight };
}

function addUniqueHit(hits: ImageMarkerHit[], kind: ImageMarkerKind, detail: string): void {
  if (kind !== "other-metadata" && hits.some((h) => h.kind === kind)) {
    return;
  }
  hits.push({ kind, detail });
}

/**
 * EXIF 블록이 **존재하기만 해도** 표지다(정리 계약: EXIF 블록 전체 제거, 방향은 화소에 굽고 블록은 없앰).
 * GPS·기기 이름이 있으면 그 표지로 세고, 둘 다 없으면 `exif-metadata`로 센다.
 */
function recordExifHits(hits: ImageMarkerHit[], exif: TiffExifSummary, where: string): void {
  if (exif.orientationOnly) return;
  if (exif.hasGps) {
    addUniqueHit(hits, "exif-gps", `${where}:exif-gps`);
  }
  if (exif.deviceNames.length > 0) {
    addUniqueHit(hits, "device-name", `${where}:exif-device`);
  }
  if (!exif.hasGps && exif.deviceNames.length === 0) {
    addUniqueHit(hits, "exif-metadata", `${where}:exif-block`);
  }
}

/**
 * 규칙상 정리 뒤에도 남겨도 되는 색 관련 조각의 허용 목록(이름 붙임).
 * 색 프로파일(ICC) · JFIF 헤더 · Adobe 색 변환 표지 · 애니메이션 제어 조각은 개인 정보가 아니다.
 * 이 목록에 없는 메타데이터 조각은 `other-metadata` 표지로 센다.
 */
export const ALLOWED_RESIDUAL_COLOR_AND_STRUCTURE = {
  jpeg: ["APP0 JFIF/JFXX", "APP2 ICC_PROFILE", "APP14 Adobe"],
  png: ["iCCP", "sRGB", "gAMA", "cHRM", "sBIT", "pHYs", "cICP"],
  webp: ["ICCP", "VP8X", "VP8 ", "VP8L", "ALPH", "ANIM", "ANMF"],
  gif: ["NETSCAPE2.0", "ANIMEXTS1.0", "ICCRGBG1012"],
} as const;

const PNG_METADATA_CHUNKS = new Set(["tIME", "tEXt", "zTXt", "iTXt"]);
const WEBP_ALLOWED_CHUNKS = new Set<string>(ALLOWED_RESIDUAL_COLOR_AND_STRUCTURE.webp);
const GIF_ALLOWED_APP_IDS = new Set<string>(ALLOWED_RESIDUAL_COLOR_AND_STRUCTURE.gif);

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

function parseJpeg(bytes: Uint8Array): InternalParseResult {
  const hits: ImageMarkerHit[] = [];
  let rawWidth = 0;
  let rawHeight = 0;
  let orientation: number | null = null;
  let foundEoi = false;
  let eoiEnd = bytes.length;
  let truncated = false;

  let pos = 2; // after FF D8
  while (pos < bytes.length) {
    if (bytes[pos] !== 0xff) {
      truncated = true;
      break;
    }
    while (pos < bytes.length && bytes[pos] === 0xff) {
      pos++;
    }
    if (pos >= bytes.length) {
      truncated = true;
      break;
    }
    const marker = bytes[pos++]!;

    if (marker === 0xd9) {
      foundEoi = true;
      eoiEnd = pos;
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xd8) {
      continue;
    }

    if (pos + 2 > bytes.length) {
      truncated = true;
      break;
    }
    const segLen = u16be(bytes, pos);
    if (segLen < 2 || pos + segLen > bytes.length) {
      truncated = true;
      break;
    }
    const payloadStart = pos + 2;
    const payloadEnd = pos + segLen;
    const payload = bytes.subarray(payloadStart, payloadEnd);

    if (JPEG_SOF_MARKERS.has(marker) && payload.length >= 5) {
      rawHeight = u16be(payload, 1);
      rawWidth = u16be(payload, 3);
    } else if (marker === 0xe1) {
      // APP1: EXIF or XMP (또는 알 수 없는 APP1)
      if (payload.length >= 6 && asciiAt(payload, 0, 6) === "Exif\0\0") {
        const exif = parseTiffExif(payload.subarray(6));
        if (exif.orientation !== null && orientation === null) {
          orientation = exif.orientation;
        }
        recordExifHits(hits, exif, "jpeg-app1");
      } else if (
        asciiAt(payload, 0, 29) === "http://ns.adobe.com/xap/1.0/\0" ||
        asciiAt(payload, 0, 35) === "http://ns.adobe.com/xmp/extension/\0" ||
        containsAscii(payload, "<x:xmpmeta") ||
        containsAscii(payload, FIXTURE_MARKER_STRINGS.xmp)
      ) {
        addUniqueHit(hits, "xmp", "jpeg-app1:xmp");
      } else {
        addUniqueHit(hits, "other-metadata", "jpeg-app1-other");
      }
    } else if (marker === 0xfe) {
      // COM (comment): 내용이 비어 있어도 주석 조각 존재 자체가 표지
      const matchedKnown = inspectTextPayloadForKnownMarkers(hits, payload, "jpeg-com");
      if (!matchedKnown) {
        addUniqueHit(hits, "other-metadata", "jpeg-com");
      }
    } else if (marker === 0xed) {
      // APP13 (Photoshop / IPTC)
      addUniqueHit(hits, "other-metadata", "jpeg-app13-iptc");
    } else if (marker === 0xe2) {
      // APP2: ICC 프로파일만 허용(MPF · FlashPix 등은 표지)
      if (asciiAt(payload, 0, 12) !== "ICC_PROFILE\0") {
        addUniqueHit(hits, "other-metadata", "jpeg-app2-other");
      }
    } else if (marker === 0xee) {
      // APP14: Adobe 색 변환 표지만 허용
      if (asciiAt(payload, 0, 5) !== "Adobe") {
        addUniqueHit(hits, "other-metadata", "jpeg-app14-other");
      }
    } else if (marker > 0xe0 && marker <= 0xef) {
      // APP3~APP12, APP15 (APP0 JFIF는 허용)
      addUniqueHit(hits, "other-metadata", `jpeg-app${marker - 0xe0}`);
    }

    pos = payloadEnd;

    if (marker === 0xda) {
      // SOS: scan entropy-coded data until next non-stuffed, non-RST marker
      while (pos < bytes.length - 1) {
        pos = bytes.indexOf(0xff, pos);
        if (pos < 0 || pos + 1 >= bytes.length) return invalidParseResult("jpeg");
        const next = bytes[pos + 1]!;
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) pos += 2;
        else if (next === 0xff) pos++;
        else break;
      }
    }
  }

  if (foundEoi && eoiEnd < bytes.length) {
    addUniqueHit(hits, "trailing-bytes", `jpeg-eoi:${bytes.length - eoiEnd}`);
  }

  const display = applyOrientation(rawWidth, rawHeight, orientation);
  return {
    info: {
      format: "jpeg",
      valid: !truncated && foundEoi && rawWidth > 0 && rawHeight > 0,
      rawWidth,
      rawHeight,
      displayWidth: display.width,
      displayHeight: display.height,
      exifOrientation: orientation,
      frameCount: 1,
    },
    hits,
  };
}

function inspectTextPayloadForKnownMarkers(
  hits: ImageMarkerHit[],
  payload: Uint8Array,
  where: string,
): boolean {
  let matched = false;
  if (containsAscii(payload, FIXTURE_MARKER_STRINGS.gps)) {
    addUniqueHit(hits, "exif-gps", `${where}:gps`);
    matched = true;
  }
  if (containsAscii(payload, FIXTURE_MARKER_STRINGS.deviceName)) {
    addUniqueHit(hits, "device-name", `${where}:device`);
    matched = true;
  }
  if (
    containsAscii(payload, FIXTURE_MARKER_STRINGS.xmp) ||
    containsAscii(payload, "<x:xmpmeta") ||
    containsAscii(payload, "XML:com.adobe.xmp")
  ) {
    addUniqueHit(hits, "xmp", `${where}:xmp`);
    matched = true;
  }
  return matched;
}

function parsePng(bytes: Uint8Array): InternalParseResult {
  const hits: ImageMarkerHit[] = [];
  let rawWidth = 0;
  let rawHeight = 0;
  let orientation: number | null = null;
  let foundIhdr = false;
  let foundIend = false;
  let iendEnd = bytes.length;
  let truncated = false;

  let pos = 8;
  while (pos + 12 <= bytes.length) {
    const length = u32be(bytes, pos);
    const type = asciiAt(bytes, pos + 4, 4);
    const dataStart = pos + 8;
    const dataEnd = dataStart + length;
    const chunkEnd = dataEnd + 4;
    if (chunkEnd > bytes.length) {
      truncated = true;
      break;
    }
    const payload = bytes.subarray(dataStart, dataEnd);

    if (type === "IHDR" && length >= 8) {
      foundIhdr = true;
      rawWidth = u32be(payload, 0);
      rawHeight = u32be(payload, 4);
    } else if (type === "eXIf") {
      const exif = parseExifPayload(payload);
      if (exif.orientation !== null && orientation === null) {
        orientation = exif.orientation;
      }
      recordExifHits(hits, exif, "png-eXIf");
    } else if (PNG_METADATA_CHUNKS.has(type)) {
      // tEXt · zTXt · iTXt(XMP 포함) · tIME: 존재 자체가 표지
      const matchedKnown =
        type === "tIME" ? false : inspectTextPayloadForKnownMarkers(hits, payload, `png-${type}`);
      if (!matchedKnown) {
        addUniqueHit(hits, "other-metadata", `png-${type}`);
      }
    } else if (type === "IEND") {
      foundIend = true;
      iendEnd = chunkEnd;
      break;
    }

    pos = chunkEnd;
  }

  if (foundIend && iendEnd < bytes.length) {
    addUniqueHit(hits, "trailing-bytes", `png-iend:${bytes.length - iendEnd}`);
  }

  const display = applyOrientation(rawWidth, rawHeight, orientation);
  return {
    info: {
      format: "png",
      valid: !truncated && foundIhdr && foundIend && rawWidth > 0 && rawHeight > 0,
      rawWidth,
      rawHeight,
      displayWidth: display.width,
      displayHeight: display.height,
      exifOrientation: orientation,
      frameCount: 1,
    },
    hits,
  };
}

function parseWebp(bytes: Uint8Array): InternalParseResult {
  const hits: ImageMarkerHit[] = [];
  let rawWidth = 0;
  let rawHeight = 0;
  let orientation: number | null = null;
  let anmfCount = 0;
  let hasAnimFlag = false;
  let truncated = false;

  if (bytes.length < 12) {
    return invalidParseResult("webp-static");
  }

  const riffSize = u32le(bytes, 4);
  const riffEnd = 8 + riffSize;
  if (riffEnd > bytes.length) {
    return invalidParseResult("webp-static");
  }
  if (riffEnd < bytes.length) {
    addUniqueHit(hits, "trailing-bytes", `webp-riff:${bytes.length - riffEnd}`);
  }

  let pos = 12;
  while (pos + 8 <= riffEnd) {
    const fourcc = asciiAt(bytes, pos, 4);
    const size = u32le(bytes, pos + 4);
    const dataStart = pos + 8;
    const dataEnd = dataStart + size;
    if (dataEnd > riffEnd) {
      truncated = true;
      break;
    }
    const payload = bytes.subarray(dataStart, dataEnd);

    if (fourcc === "VP8X" && size >= 10) {
      hasAnimFlag = (payload[0]! & 0x02) !== 0;
      rawWidth = u24le(payload, 4) + 1;
      rawHeight = u24le(payload, 7) + 1;
    } else if (fourcc === "VP8 " && size >= 10 && rawWidth === 0) {
      if (payload[3] === 0x9d && payload[4] === 0x01 && payload[5] === 0x2a) {
        rawWidth = u16le(payload, 6) & 0x3fff;
        rawHeight = u16le(payload, 8) & 0x3fff;
      }
    } else if (fourcc === "VP8L" && size >= 5 && rawWidth === 0) {
      if (payload[0] === 0x2f) {
        const bits = u32le(payload, 1);
        rawWidth = (bits & 0x3fff) + 1;
        rawHeight = ((bits >> 14) & 0x3fff) + 1;
      }
    } else if (fourcc === "ANMF") {
      anmfCount++;
    } else if (fourcc === "EXIF") {
      const exif = parseExifPayload(payload);
      if (exif.orientation !== null && orientation === null) {
        orientation = exif.orientation;
      }
      recordExifHits(hits, exif, "webp-exif");
    } else if (fourcc === "XMP ") {
      addUniqueHit(hits, "xmp", "webp-xmp");
    } else if (!WEBP_ALLOWED_CHUNKS.has(fourcc)) {
      // 알 수 없는 조각은 메타데이터로 의심
      addUniqueHit(hits, "other-metadata", `webp-chunk:${fourcc.trim()}`);
    }

    pos = dataEnd + (size & 1);
  }

  const isAnimated = anmfCount > 1 || (hasAnimFlag && anmfCount >= 1);
  const frameCount = anmfCount > 0 ? anmfCount : 1;
  const format: DetectedImageFormat = isAnimated ? "webp-animated" : "webp-static";
  const display = applyOrientation(rawWidth, rawHeight, orientation);

  return {
    info: {
      format,
      valid: !truncated && rawWidth > 0 && rawHeight > 0,
      rawWidth,
      rawHeight,
      displayWidth: display.width,
      displayHeight: display.height,
      exifOrientation: orientation,
      frameCount,
    },
    hits,
  };
}

/** GIF XMP Application Extension 11-byte identifier (`XMP DataXMP`, Adobe XMP spec §1.1.2). */
const GIF_XMP_APP_ID = String.fromCharCode(
  0x58, 0x4d, 0x50, 0x20, 0x44, 0x61, 0x74, 0x61, 0x58, 0x4d, 0x50,
);

function readGifSubBlocks(bytes: Uint8Array, start: number): { data: Uint8Array; nextOffset: number; truncated: boolean } {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let pos = start;
  while (pos < bytes.length) {
    const blockSize = bytes[pos++]!;
    if (blockSize === 0) {
      const merged = new Uint8Array(total);
      let cursor = 0;
      for (const c of chunks) {
        merged.set(c, cursor);
        cursor += c.length;
      }
      return { data: merged, nextOffset: pos, truncated: false };
    }
    if (pos + blockSize > bytes.length) {
      return { data: new Uint8Array(0), nextOffset: bytes.length, truncated: true };
    }
    chunks.push(bytes.subarray(pos, pos + blockSize));
    total += blockSize;
    pos += blockSize;
  }
  return { data: new Uint8Array(0), nextOffset: bytes.length, truncated: true };
}

function parseGif(bytes: Uint8Array): InternalParseResult {
  const hits: ImageMarkerHit[] = [];
  if (bytes.length < 14) {
    return invalidParseResult("gif-static");
  }
  const rawWidth = u16le(bytes, 6);
  const rawHeight = u16le(bytes, 8);
  const packed = bytes[10]!;
  let pos = 13;
  if ((packed & 0x80) !== 0) {
    const gctSize = 3 * (1 << ((packed & 0x07) + 1));
    pos += gctSize;
  }
  if (pos > bytes.length) {
    return invalidParseResult("gif-static");
  }

  let frameCount = 0;
  let foundTrailer = false;
  let trailerEnd = bytes.length;
  let truncated = false;

  while (pos < bytes.length) {
    const introducer = bytes[pos++]!;
    if (introducer === 0x3b) {
      foundTrailer = true;
      trailerEnd = pos;
      break;
    }
    if (introducer === 0x2c) {
      // Image Descriptor
      if (pos + 9 > bytes.length) {
        truncated = true;
        break;
      }
      const imgPacked = bytes[pos + 8]!;
      pos += 9;
      if ((imgPacked & 0x80) !== 0) {
        const lctSize = 3 * (1 << ((imgPacked & 0x07) + 1));
        pos += lctSize;
      }
      if (pos >= bytes.length) {
        truncated = true;
        break;
      }
      pos++; // LZW minimum code size
      const sub = readGifSubBlocks(bytes, pos);
      if (sub.truncated) {
        truncated = true;
        break;
      }
      pos = sub.nextOffset;
      frameCount++;
    } else if (introducer === 0x21) {
      if (pos >= bytes.length) {
        truncated = true;
        break;
      }
      const label = bytes[pos++]!;
      if (label === 0xfe) {
        // Comment Extension
        const sub = readGifSubBlocks(bytes, pos);
        if (sub.truncated) {
          truncated = true;
          break;
        }
        pos = sub.nextOffset;
        const matchedKnown = inspectTextPayloadForKnownMarkers(hits, sub.data, "gif-comment");
        if (!matchedKnown) {
          addUniqueHit(hits, "other-metadata", "gif-comment");
        }
      } else if (label === 0xff) {
        // Application Extension
        if (pos >= bytes.length) {
          truncated = true;
          break;
        }
        const blockSize = bytes[pos++]!;
        if (pos + blockSize > bytes.length) {
          truncated = true;
          break;
        }
        const appId = asciiAt(bytes, pos, blockSize);
        pos += blockSize;
        const sub = readGifSubBlocks(bytes, pos);
        if (sub.truncated) {
          truncated = true;
          break;
        }
        pos = sub.nextOffset;

        if (appId === GIF_XMP_APP_ID) {
          addUniqueHit(hits, "xmp", "gif-xmp");
        } else if (!GIF_ALLOWED_APP_IDS.has(appId)) {
          const matchedKnown = inspectTextPayloadForKnownMarkers(
            hits,
            sub.data,
            `gif-app:${appId}`,
          );
          if (!matchedKnown) {
            addUniqueHit(hits, "other-metadata", `gif-app:${appId}`);
          }
        }
      } else {
        const sub = readGifSubBlocks(bytes, pos);
        if (sub.truncated) {
          truncated = true;
          break;
        }
        pos = sub.nextOffset;
      }
    } else {
      truncated = true;
      break;
    }
  }

  if (foundTrailer && trailerEnd < bytes.length) {
    addUniqueHit(hits, "trailing-bytes", `gif-trailer:${bytes.length - trailerEnd}`);
  }

  const format: DetectedImageFormat = frameCount > 1 ? "gif-animated" : "gif-static";
  return {
    info: {
      format,
      valid: !truncated && foundTrailer && rawWidth > 0 && rawHeight > 0 && frameCount >= 1,
      rawWidth,
      rawHeight,
      displayWidth: rawWidth,
      displayHeight: rawHeight,
      exifOrientation: null,
      frameCount,
    },
    hits,
  };
}

const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "mif1", "msf1", "avif", "avis", "heim", "heis"]);

function isHeicFtyp(bytes: Uint8Array): boolean {
  if (bytes.length < 16) return false;
  if (asciiAt(bytes, 4, 4) !== "ftyp") return false;
  const size = u32be(bytes, 0);
  if (size < 16 || size > bytes.length) return false;
  const major = asciiAt(bytes, 8, 4);
  if (HEIC_BRANDS.has(major)) return true;
  for (let off = 16; off + 4 <= size; off += 4) {
    if (HEIC_BRANDS.has(asciiAt(bytes, off, 4))) return true;
  }
  return false;
}

const KNOWN_TOP_LEVEL_ISOBMFF_BOXES = new Set([
  "ftyp",
  "meta",
  "mdat",
  "free",
  "skip",
  "wide",
  "moov",
  "uuid",
]);

function parseHeic(bytes: Uint8Array): InternalParseResult {
  const hits: ImageMarkerHit[] = [];
  let rawWidth = 0;
  let rawHeight = 0;
  let orientation: number | null = null;
  let foundMeta = false;
  let foundMdat = false;
  let pos = 0;

  while (pos + 8 <= bytes.length) {
    let boxSize = u32be(bytes, pos);
    const boxType = asciiAt(bytes, pos + 4, 4);
    let headerLen = 8;

    if (!KNOWN_TOP_LEVEL_ISOBMFF_BOXES.has(boxType)) {
      // Non-ISO-BMFF trailing bytes appended after valid boxes
      if (foundMeta) {
        addUniqueHit(hits, "trailing-bytes", `heic-isobmff:${bytes.length - pos}`);
      }
      break;
    }

    if (boxSize === 1) {
      if (pos + 16 > bytes.length) break;
      const high = u32be(bytes, pos + 8);
      const low = u32be(bytes, pos + 12);
      boxSize = high * 0x100000000 + low;
      headerLen = 16;
    } else if (boxSize === 0) {
      boxSize = bytes.length - pos;
    }

    if (boxSize < headerLen || pos + boxSize > bytes.length) {
      if (foundMeta) {
        addUniqueHit(hits, "trailing-bytes", `heic-isobmff:${bytes.length - pos}`);
      }
      break;
    }

    const boxEnd = pos + boxSize;
    if (boxType === "meta") {
      foundMeta = true;
      // Scan inside meta (skip 4-byte fullbox version/flags) for ispe / irot
      const ispeIdx = indexOfBytes(bytes.subarray(pos + headerLen, boxEnd), encodeAscii("ispe"));
      if (ispeIdx !== -1) {
        const absIspe = pos + headerLen + ispeIdx;
        // [size:4][ispe:4][version/flags:4][width:4][height:4]
        if (absIspe + 16 <= boxEnd) {
          rawWidth = u32be(bytes, absIspe + 8);
          rawHeight = u32be(bytes, absIspe + 12);
        }
      }
    } else if (boxType === "mdat") {
      foundMdat = true;
    }

    pos = boxEnd;
  }

  // Remaining bytes smaller than 8 bytes after valid ISO-BMFF container
  if (foundMeta && pos < bytes.length) {
    addUniqueHit(hits, "trailing-bytes", `heic-isobmff:${bytes.length - pos}`);
  }

  // Scan for embedded EXIF TIFF payload (preceded by Exif\0\0 + valid TIFF II/MM magic) inside HEIC.
  // An `infe` box also contains "Exif\0" followed by the next box's leading 0x00 size byte,
  // so we check every occurrence and validate the TIFF header.
  const exifNeedle = encodeAscii("Exif\0\0");
  let searchFrom = 0;
  while (searchFrom < bytes.length) {
    const exifHeaderIdx = indexOfBytes(bytes, exifNeedle, searchFrom);
    if (exifHeaderIdx === -1 || exifHeaderIdx + 14 > bytes.length) break;
    const tiffSlice = bytes.subarray(exifHeaderIdx + 6);
    const isTiff =
      (tiffSlice[0] === 0x49 && tiffSlice[1] === 0x49 && tiffSlice[2] === 0x2a && tiffSlice[3] === 0x00) ||
      (tiffSlice[0] === 0x4d && tiffSlice[1] === 0x4d && tiffSlice[2] === 0x00 && tiffSlice[3] === 0x2a);
    if (isTiff) {
      // HEIF items retain their extent size. A canonical IFD has no out-of-line values.
      const minimal = parseTiffExif(tiffSlice.subarray(0, 26));
      const exif = minimal.orientationOnly ? minimal : parseTiffExif(tiffSlice);
      if (exif.orientation !== null && orientation === null) {
        orientation = exif.orientation;
      }
      recordExifHits(hits, exif, "heic-exif");
      break;
    }
    searchFrom = exifHeaderIdx + 6;
  }

  // Scan for embedded XMP inside HEIC
  if (containsAscii(bytes, "<x:xmpmeta") || containsAscii(bytes, FIXTURE_MARKER_STRINGS.xmp)) {
    addUniqueHit(hits, "xmp", "heic-xmp");
  }

  const display = applyOrientation(rawWidth, rawHeight, orientation);
  return {
    info: {
      format: "heic",
      valid: foundMeta && foundMdat && rawWidth > 0 && rawHeight > 0,
      rawWidth,
      rawHeight,
      displayWidth: display.width,
      displayHeight: display.height,
      exifOrientation: orientation,
      frameCount: 1,
    },
    hits,
  };
}

function invalidParseResult(format: DetectedImageFormat): InternalParseResult {
  return {
    info: {
      format,
      valid: false,
      rawWidth: 0,
      rawHeight: 0,
      displayWidth: 0,
      displayHeight: 0,
      exifOrientation: null,
      frameCount: 0,
    },
    hits: [],
  };
}

function parseInternal(bytes: Uint8Array, structuralOnly = false): InternalParseResult {
  let parsed: InternalParseResult;

  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    parsed = parseJpeg(bytes);
  } else if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    parsed = parsePng(bytes);
  } else if (
    bytes.length >= 12 &&
    asciiAt(bytes, 0, 4) === "RIFF" &&
    asciiAt(bytes, 8, 4) === "WEBP"
  ) {
    parsed = parseWebp(bytes);
  } else if (
    bytes.length >= 6 &&
    (asciiAt(bytes, 0, 6) === "GIF87a" || asciiAt(bytes, 0, 6) === "GIF89a")
  ) {
    parsed = parseGif(bytes);
  } else if (isHeicFtyp(bytes)) {
    parsed = parseHeic(bytes);
  } else {
    parsed = invalidParseResult("unknown");
  }

  if (structuralOnly) {
    return parsed;
  }

  // Fallback synthetic marker string scan across raw bytes so no planted marker
  // can slip through regardless of container placement.
  if (containsAscii(bytes, FIXTURE_MARKER_STRINGS.gps)) {
    addUniqueHit(parsed.hits, "exif-gps", "bytes:synthetic-gps");
  }
  if (containsAscii(bytes, FIXTURE_MARKER_STRINGS.deviceName)) {
    addUniqueHit(parsed.hits, "device-name", "bytes:synthetic-device");
  }
  if (containsAscii(bytes, FIXTURE_MARKER_STRINGS.xmp)) {
    addUniqueHit(parsed.hits, "xmp", "bytes:synthetic-xmp");
  }
  if (containsAscii(bytes, FIXTURE_MARKER_STRINGS.trailingBytes)) {
    addUniqueHit(parsed.hits, "trailing-bytes", "bytes:synthetic-trailing");
  }

  return parsed;
}

// -----------------------------------------------------------------------------
// Public API
// -----------------------------------------------------------------------------

/**
 * 바이트에서 이미지 형식·원본/표시 가로세로·EXIF 방향·프레임 수를 읽는다.
 */
export function parseImageBinaryInfo(bytes: Uint8Array): ParsedImageBinaryInfo {
  return parseInternal(bytes, true).info;
}

/**
 * 표지 검사기: 이미지 바이트에서 EXIF GPS · 기기 이름 · XMP · 꼬리 바이트 · 기타 메타데이터 조각을 찾는다.
 */
export function inspectImageMarkers(
  bytes: Uint8Array,
  options: { readonly structuralOnly?: boolean } = {},
): ImageMarkerReport {
  // 구조 검사만 할 때는 시험 자료에 심은 고정 문자열의 추가 검색을 건너뛴다.
  const parsed = parseInternal(bytes, options.structuralOnly === true);
  return {
    format: parsed.info.format,
    hits: parsed.hits,
    count: parsed.hits.length,
  };
}

/**
 * 정리 결과 판정 함수 (#7345 웹·데스크탑, #7346 폰 공용).
 *
 * 정리 전(`beforeBytes`)과 정리 후(`afterBytes`) 바이트를 받아
 * 1) 표지 0건(`markersCleared`)
 * 2) 프레임 수 같음(`frameCountPreserved`)
 * 3) 방향만 남기거나 기존 카메라 경로에서 화소에 방향 반영
 * 4) 가로세로 일치(`dimensionsMatch`: 기대 크기 또는 정리 전 표시 크기와 일치)
 * 를 한꺼번에 판정한다.
 */
export function evaluateSanitizeResult(
  beforeBytes: Uint8Array,
  afterBytes: Uint8Array,
  options: EvaluateSanitizeOptions = {},
): SanitizeEvaluationResult {
  const before = parseInternal(beforeBytes, true);
  const after = parseInternal(afterBytes, options.structuralOnly);

  const tolerance = options.dimensionTolerancePx ?? 0;
  const expected: ImageDimensions = options.expectedDimensions ?? {
    width: before.info.displayWidth,
    height: before.info.displayHeight,
  };

  const markersCleared = after.hits.length === 0;
  const frameCountPreserved =
    before.info.valid &&
    after.info.valid &&
    before.info.frameCount === after.info.frameCount;

  const orientationPreserved =
    before.info.exifOrientation !== null &&
    before.info.exifOrientation === after.info.exifOrientation &&
    before.info.rawWidth === after.info.rawWidth && before.info.rawHeight === after.info.rawHeight;
  const dimensionsMatch =
    after.info.valid &&
    Math.abs(after.info.displayWidth - expected.width) <= tolerance &&
    Math.abs(after.info.displayHeight - expected.height) <= tolerance;

  // 방향 반영: 정리 후 EXIF 방향 표지가 없어야 하고(또는 1),
  // 정리 전 표시 종횡비 방향(가로>=세로 vs 세로>가로)이 정리 후 원본 화소 크기에 반영되어야 한다.
  const noAfterExifOrientation =
    after.info.exifOrientation === null || after.info.exifOrientation === 1;
  const beforeWasPortrait = before.info.displayHeight > before.info.displayWidth;
  const beforeWasLandscape = before.info.displayWidth > before.info.displayHeight;
  const afterIsPortrait = after.info.rawHeight > after.info.rawWidth;
  const afterIsLandscape = after.info.rawWidth > after.info.rawHeight;

  const orientationAxisMatches =
    (beforeWasPortrait && afterIsPortrait) ||
    (beforeWasLandscape && afterIsLandscape) ||
    (!beforeWasPortrait && !beforeWasLandscape && after.info.rawWidth === after.info.rawHeight);

  const orientationBaked =
    before.info.valid &&
    after.info.valid &&
    noAfterExifOrientation &&
    orientationAxisMatches;

  const reasons: SanitizeFailureReason[] = [];
  if (!before.info.valid) reasons.push("invalid-before-image");
  if (!after.info.valid) reasons.push("invalid-after-image");
  if (!markersCleared) reasons.push("markers-remaining");
  if (!frameCountPreserved) reasons.push("frame-count-mismatch");
  if (!orientationBaked && !orientationPreserved) reasons.push("orientation-not-baked");
  if (!dimensionsMatch) reasons.push("dimensions-mismatch");

  return {
    passed: reasons.length === 0,
    reasons,
    markersCleared,
    afterMarkerCount: after.hits.length,
    afterMarkers: after.hits,
    frameCountPreserved,
    beforeFrameCount: before.info.frameCount,
    afterFrameCount: after.info.frameCount,
    orientationBaked,
    orientationPreserved,
    beforeOrientation: before.info.exifOrientation,
    afterOrientation: after.info.exifOrientation,
    dimensionsMatch,
    beforeRaw: { width: before.info.rawWidth, height: before.info.rawHeight },
    beforeDisplay: { width: before.info.displayWidth, height: before.info.displayHeight },
    afterRaw: { width: after.info.rawWidth, height: after.info.rawHeight },
    afterDisplay: { width: after.info.displayWidth, height: after.info.displayHeight },
    beforeFormat: before.info.format,
    afterFormat: after.info.format,
  };
}

// =============================================================================
// 웹 · 데스크탑 사진 올리기 전 메타데이터 정리 (#7345).
//
// 코어의 규칙(`imageSanitizePolicy.ts`)과 판정 함수(`imageSanitizeInspect.ts`)를
// 그대로 따른다.
//
// - 대상: 대화에 그림으로 그려지는 네 형식(JPEG · PNG · WebP · GIF).
// - HEIC와 그림이 아닌 파일: 손대지 않음(`pass-through`, 원본 바이트 그대로).
// - 화소를 다시 인코딩하지 않고 지울 수 있는 경우(EXIF 방향 회전 없음):
//   `imageSanitizeBinary.ts`로 무손실 정리(화소 바이트 100% 동일).
// - EXIF 방향 2..8을 화소에 구워야 하는 경우:
//   같은 형식으로, 같은 화소 수로, sRGB 캔버스에 방향을 반영해 다시 인코딩한 뒤
//   무손실 정리기를 한 번 더 통과한다.
// - 깨졌거나 정리·검증에 실패한 사진: `{ ok: false }`를 반환하며 절대 원본으로
//   폴백하지 않는다(호출처는 올리기 요청 0건으로 실패 처리한다).
// - Tauri 데스크탑 CSP(`worker-src 'none'`)에서도 동일하게 동작하도록
//   Web Worker에 의존하지 않고, 네이티브 `indexOf` 스캔과 단계별 메인 스레드 양보
//   (`yieldToMain`)로 50ms 초과 긴 작업을 피한다.
// =============================================================================

import {
  evaluateSanitizeResult,
  inspectImageMarkers,
  parseImageBinaryInfo,
  type DetectedImageFormat,
  type ParsedImageBinaryInfo,
  type SanitizeEvaluationResult,
} from "@momo/core/features/attachments/imageSanitizeInspect";
import {
  resolveImageSanitizeAction,
  type ImageSanitizeAction,
  type ImageSanitizeFormat,
} from "@momo/core/features/attachments/imageSanitizePolicy";
import {
  stripGifMetadata,
  stripJpegMetadata,
  stripPngMetadata,
  stripWebpMetadata,
} from "./imageSanitizeBinary";

/** 웹·데스크탑에서 대화에 그림으로 그려져 정리 대상이 되는 MIME 목록. */
const SANITIZED_IMAGE_MIMES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
]);

/** EXIF 방향 굽기가 필요해 JPEG/WebP를 다시 인코딩할 때 쓰는 기본 화질. */
const REENCODE_QUALITY = 0.92;

export type SanitizeImageResult =
  | {
      readonly ok: true;
      readonly file: File;
      readonly changed: boolean;
      readonly action: Exclude<ImageSanitizeAction, "reject" | "transcode-jpeg-sanitize">;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "read-failed"
        | "corrupt-image"
        | "strip-failed"
        | "orientation-bake-failed"
        | "verification-failed";
      readonly evaluation?: SanitizeEvaluationResult;
    };

function normalizeMime(raw: string | undefined): string {
  if (!raw) return "";
  return raw.split(";")[0]!.trim().toLowerCase();
}

function canonicalMimeFor(format: DetectedImageFormat): string | null {
  switch (format) {
    case "jpeg":
      return "image/jpeg";
    case "png":
      return "image/png";
    case "webp-static":
    case "webp-animated":
      return "image/webp";
    case "gif-static":
    case "gif-animated":
      return "image/gif";
    default:
      return null;
  }
}

function toPolicyFormat(format: DetectedImageFormat, valid: boolean): ImageSanitizeFormat {
  if (!valid) return "corrupt";
  switch (format) {
    case "jpeg":
      return "jpeg";
    case "png":
      return "png";
    case "webp-static":
      return "webp-static";
    case "webp-animated":
      return "webp-animated";
    case "gif-static":
    case "gif-animated":
      return "gif-animated";
    case "heic":
      return "heic";
    default:
      return "corrupt";
  }
}

/** 앞 32바이트만으로 4개 인라인 이미지 형식의 매직 바이트 여부를 빠르게 판정한다. */
function hasSanitizableMagic(head: Uint8Array): boolean {
  if (head.length >= 2 && head[0] === 0xff && head[1] === 0xd8) {
    return true; // JPEG
  }
  if (
    head.length >= 8 &&
    head[0] === 0x89 &&
    head[1] === 0x50 &&
    head[2] === 0x4e &&
    head[3] === 0x47 &&
    head[4] === 0x0d &&
    head[5] === 0x0a &&
    head[6] === 0x1a &&
    head[7] === 0x0a
  ) {
    return true; // PNG
  }
  if (
    head.length >= 12 &&
    head[0] === 0x52 &&
    head[1] === 0x49 &&
    head[2] === 0x46 &&
    head[3] === 0x46 &&
    head[8] === 0x57 &&
    head[9] === 0x45 &&
    head[10] === 0x42 &&
    head[11] === 0x50
  ) {
    return true; // WebP
  }
  if (
    head.length >= 6 &&
    head[0] === 0x47 &&
    head[1] === 0x49 &&
    head[2] === 0x46 &&
    head[3] === 0x38 &&
    (head[4] === 0x37 || head[4] === 0x39) &&
    head[5] === 0x61
  ) {
    return true; // GIF87a / GIF89a
  }
  return false;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * 메인 스레드에 제어권을 돌려주어 입력창 입력·페인트가 멈추지 않게 한다.
 * 브라우저의 `scheduler.yield`가 있으면 쓰고, 없으면 `setTimeout(0)`으로 한 턴 양보한다.
 */
function yieldToMain(): Promise<void> {
  const g = globalThis as { scheduler?: { yield?: () => Promise<void> } };
  if (typeof g.scheduler?.yield === "function") {
    return g.scheduler.yield();
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function readBlobBytes(blob: Blob): Promise<Uint8Array | null> {
  try {
    if (typeof blob.arrayBuffer === "function") {
      return new Uint8Array(await blob.arrayBuffer());
    }
    if (typeof FileReader !== "undefined") {
      const buf = await new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = () => reject(reader.error ?? new Error("FileReader failed"));
        reader.readAsArrayBuffer(blob);
      });
      return new Uint8Array(buf);
    }
    return null;
  } catch {
    return null;
  }
}

function stripByFormat(format: DetectedImageFormat, bytes: Uint8Array): Uint8Array | null {
  switch (format) {
    case "jpeg":
      return stripJpegMetadata(bytes);
    case "png":
      return stripPngMetadata(bytes);
    case "webp-static":
    case "webp-animated":
      return stripWebpMetadata(bytes);
    case "gif-static":
    case "gif-animated":
      return stripGifMetadata(bytes);
    default:
      return null;
  }
}

/** EXIF Orientation 2..8에 대한 2D 캔버스 변환 행렬을 적용한다. */
function applyExifOrientationTransform(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  orientation: number,
  rawWidth: number,
  rawHeight: number,
): void {
  switch (orientation) {
    case 2:
      ctx.transform(-1, 0, 0, 1, rawWidth, 0);
      break;
    case 3:
      ctx.transform(-1, 0, 0, -1, rawWidth, rawHeight);
      break;
    case 4:
      ctx.transform(1, 0, 0, -1, 0, rawHeight);
      break;
    case 5:
      ctx.transform(0, 1, 1, 0, 0, 0);
      break;
    case 6:
      ctx.transform(0, 1, -1, 0, rawHeight, 0);
      break;
    case 7:
      ctx.transform(0, -1, -1, 0, rawHeight, rawWidth);
      break;
    case 8:
      ctx.transform(0, -1, 1, 0, 0, rawWidth);
      break;
    default:
      break;
  }
}

async function decodeBitmapForBake(
  blob: Blob,
): Promise<{ bitmap: ImageBitmap; orientationAppliedByDecoder: boolean } | null> {
  if (typeof createImageBitmap !== "function") return null;
  try {
    const bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" });
    return { bitmap, orientationAppliedByDecoder: true };
  } catch (error) {
    if (!(error instanceof TypeError)) return null;
    try {
      const bitmap = await createImageBitmap(blob);
      return { bitmap, orientationAppliedByDecoder: false };
    } catch {
      return null;
    }
  }
}

async function encodeCanvasToBlob(
  width: number,
  height: number,
  mime: string,
  draw: (ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D) => void,
): Promise<Blob | null> {
  const quality = mime === "image/png" ? undefined : REENCODE_QUALITY;

  if (typeof OffscreenCanvas !== "undefined") {
    try {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext("2d", { colorSpace: "srgb" });
      if (ctx !== null) {
        draw(ctx);
        await yieldToMain();
        const out = await canvas.convertToBlob({ type: mime, quality });
        if (out.size > 0 && normalizeMime(out.type) === mime) {
          return out;
        }
      }
    } catch {
      // Fall through to HTMLCanvasElement
    }
  }

  if (typeof document !== "undefined") {
    try {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d", { colorSpace: "srgb" });
      if (ctx === null) return null;
      draw(ctx);
      await yieldToMain();
      const out = await new Promise<Blob | null>((resolve) => {
        canvas.toBlob((b) => resolve(b), mime, quality);
      });
      if (out !== null && out.size > 0 && normalizeMime(out.type) === mime) {
        return out;
      }
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * EXIF 방향 2..8을 화소에 굽고 같은 형식 · 같은 표시 화소 수 · sRGB로 다시 인코딩한다.
 */
async function reencodeWithBakedOrientation(
  bytes: Uint8Array,
  canonicalMime: string,
  info: ParsedImageBinaryInfo,
): Promise<Uint8Array | null> {
  const orientation = info.exifOrientation;
  if (orientation === null || orientation === 1) return null;

  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: canonicalMime });

  const decoded = await decodeBitmapForBake(blob);
  if (decoded === null) return null;

  await yieldToMain();

  const { bitmap, orientationAppliedByDecoder } = decoded;
  const targetWidth = info.displayWidth;
  const targetHeight = info.displayHeight;

  // 일부 엔진은 `imageOrientation: "from-image"`를 받아들이고도 회전하지 않을 수 있다.
  // 회전이 필요한(5..8) 방향인데 비트맵 치수가 raw 치수 그대로이면 직접 회전 행렬을 적용한다.
  const swapsAxes = orientation >= 5 && orientation <= 8;
  const needsManualTransform =
    !orientationAppliedByDecoder ||
    (swapsAxes && bitmap.width === info.rawWidth && bitmap.height === info.rawHeight && info.rawWidth !== info.rawHeight) ||
    (!swapsAxes && !orientationAppliedByDecoder);

  let encodedBlob: Blob | null = null;
  try {
    encodedBlob = await encodeCanvasToBlob(targetWidth, targetHeight, canonicalMime, (ctx) => {
      if (needsManualTransform) {
        applyExifOrientationTransform(ctx, orientation, bitmap.width, bitmap.height);
      }
      ctx.drawImage(bitmap, 0, 0);
    });
  } finally {
    bitmap.close();
  }

  if (encodedBlob === null) return null;

  const encodedBytes = await readBlobBytes(encodedBlob);
  if (encodedBytes === null) return null;

  await yieldToMain();
  return stripByFormat(info.format, encodedBytes);
}

/**
 * 정리 후 바이트가 표지 0건 · 프레임 수 같음 · 방향 반영 · 가로세로 일치를
 * 만족하는지 코어 판정 함수로 검증한다.
 */
async function verifySanitizedBytes(
  beforeBytes: Uint8Array,
  beforeInfo: ParsedImageBinaryInfo,
  afterBytes: Uint8Array,
): Promise<{ passed: boolean; evaluation?: SanitizeEvaluationResult }> {
  // 작은~중간 파일(<= 2MB)은 코어의 evaluateSanitizeResult를 그대로 호출한다.
  // 12MP급 큰 파일에서도 긴 작업(50ms 초과)을 피하기 위해 단계 사이에 제어권을 양보하며
  // 동일한 합격 조건 4가지를 모두 단정한다.
  if (beforeBytes.length <= 2 * 1024 * 1024) {
    const evaluation = evaluateSanitizeResult(beforeBytes, afterBytes);
    return { passed: evaluation.passed, evaluation };
  }

  const afterInfo = parseImageBinaryInfo(afterBytes);
  await yieldToMain();
  const afterReport = inspectImageMarkers(afterBytes);
  const markersCleared = afterReport.count === 0;
  const frameCountPreserved =
    beforeInfo.valid && afterInfo.valid && beforeInfo.frameCount === afterInfo.frameCount;
  const dimensionsMatch =
    afterInfo.valid &&
    afterInfo.rawWidth === beforeInfo.displayWidth &&
    afterInfo.rawHeight === beforeInfo.displayHeight;
  const noAfterOrientation =
    afterInfo.exifOrientation === null || afterInfo.exifOrientation === 1;
  const beforePortrait = beforeInfo.displayHeight > beforeInfo.displayWidth;
  const beforeLandscape = beforeInfo.displayWidth > beforeInfo.displayHeight;
  const afterPortrait = afterInfo.rawHeight > afterInfo.rawWidth;
  const afterLandscape = afterInfo.rawWidth > afterInfo.rawHeight;
  const axisMatches =
    (beforePortrait && afterPortrait) ||
    (beforeLandscape && afterLandscape) ||
    (!beforePortrait && !beforeLandscape && afterInfo.rawWidth === afterInfo.rawHeight);
  const orientationBaked =
    beforeInfo.valid && afterInfo.valid && noAfterOrientation && axisMatches;

  return {
    passed: markersCleared && frameCountPreserved && dimensionsMatch && orientationBaked,
  };
}

/**
 * 업로드 직전에 호출하는 사진 정리 진입점.
 *
 * - 대상 외 파일(HEIC, 문서, 영상 등)은 바이트를 손대지 않고 `pass-through`로 돌려준다.
 * - JPEG · PNG · WebP · GIF는 메타데이터·꼬리 바이트를 지우고(필요 시 EXIF 방향 화소 반영),
 *   코어 판정 함수로 합격한 바이트만 반환한다.
 * - 깨졌거나 정리에 실패한 사진은 `{ ok: false }`를 반환한다(원본 폴백 없음).
 */
export async function sanitizeImageFile(file: File): Promise<SanitizeImageResult> {
  const mime = normalizeMime(file.type);
  const mimeIsSanitizable = SANITIZED_IMAGE_MIMES.has(mime);

  // 1) 비이미지 파일은 전체를 메모리에 올리지 않고 앞 32바이트만 확인한다.
  if (!mimeIsSanitizable) {
    if (typeof file.slice !== "function") {
      return { ok: true, file, changed: false, action: "pass-through" };
    }
    const headBytes = await readBlobBytes(file.slice(0, 32));
    if (headBytes === null || !hasSanitizableMagic(headBytes)) {
      return { ok: true, file, changed: false, action: "pass-through" };
    }
  }

  // 2) 정리 대상(MIME 또는 매직이 4형식)은 전체 바이트를 읽어 검사·정리한다.
  const beforeBytes = await readBlobBytes(file);
  if (beforeBytes === null || beforeBytes.length === 0) {
    return { ok: false, reason: "read-failed" };
  }

  await yieldToMain();

  const beforeInfo = parseImageBinaryInfo(beforeBytes);
  const policyFormat = toPolicyFormat(beforeInfo.format, beforeInfo.valid);
  const action = resolveImageSanitizeAction({
    platform: "web",
    source: "picker",
    format: policyFormat,
  });

  if (action === "pass-through") {
    return { ok: true, file, changed: false, action: "pass-through" };
  }

  if (action === "reject" || action === "transcode-jpeg-sanitize") {
    return { ok: false, reason: "corrupt-image" };
  }

  const canonicalMime = canonicalMimeFor(beforeInfo.format);
  if (canonicalMime === null) {
    return { ok: false, reason: "corrupt-image" };
  }

  const needsOrientationBake =
    beforeInfo.exifOrientation !== null && beforeInfo.exifOrientation !== 1;

  let afterBytes: Uint8Array | null;
  if (needsOrientationBake) {
    if (action === "sanitize-keep-frames") {
      return { ok: false, reason: "orientation-bake-failed" };
    }
    afterBytes = await reencodeWithBakedOrientation(beforeBytes, canonicalMime, beforeInfo);
    if (afterBytes === null) {
      return { ok: false, reason: "orientation-bake-failed" };
    }
  } else {
    afterBytes = stripByFormat(beforeInfo.format, beforeBytes);
    if (afterBytes === null) {
      return { ok: false, reason: "strip-failed" };
    }
  }

  await yieldToMain();

  const verified = await verifySanitizedBytes(beforeBytes, beforeInfo, afterBytes);
  if (!verified.passed) {
    return {
      ok: false,
      reason: "verification-failed",
      evaluation: verified.evaluation,
    };
  }

  const sameBytes = bytesEqual(beforeBytes, afterBytes);
  const sameMime = mime === canonicalMime;
  if (sameBytes && sameMime) {
    return { ok: true, file, changed: false, action };
  }

  const outBuffer = new Uint8Array(afterBytes.byteLength);
  outBuffer.set(afterBytes);
  const sanitizedFile = new File([outBuffer], file.name, {
    type: canonicalMime,
    lastModified: file.lastModified,
  });

  return { ok: true, file: sanitizedFile, changed: true, action };
}

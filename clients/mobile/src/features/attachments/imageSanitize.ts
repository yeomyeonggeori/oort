// =============================================================================
// 폰 사진 올리기 전 정리 · 카메라 사진 줄이기 · 영상 포스터 정리 (#7346).
//
// 규칙과 합격 판정은 코어(`#7344`)의 `imageSanitizePolicy` · `imageSanitizeInspect`를
// 그대로 따른다.
// - 「파일」 길(`uploadSource: 'file'`): 방향과 색을 남기고 무손실 정리한다.
// - JPEG · PNG · 멈춘 WebP: EXIF · XMP · 기타 메타데이터 · 꼬리 바이트 제거,
//   기존 카메라·보관함은 EXIF 방향(2..8)을 화소에 반영한다. 폰의 카메라 사진(긴 변 > 2560, 비-스크린샷
//   JPEG/HEIC)만 긴 변 2560 · JPEG 품질 0.8로 줄인다.
// - 움직이는 GIF · 움직이는 WebP: 프레임 수를 지키며 무손실 메타데이터 제거(안 줄임).
// - 카메라·보관함 HEIC: JPEG 품질 0.8로 변환(카메라 사진이고 긴 변 > 2560이면 2560으로 축소) 뒤 정리.
// - 깨졌거나 정리 검증(`evaluateSanitizeResult`)을 통과하지 못한 사진: **올리지 않음**
//   (원본 폴백 갈래 없음).
// =============================================================================

import {
  evaluateSanitizeResult,
  inspectImageMarkers,
  parseImageBinaryInfo,
  type DetectedImageFormat,
} from '@momo/core/features/attachments/imageSanitizeInspect';
import {
  CAMERA_PHOTO_JPEG_QUALITY,
  decideCameraPhotoResize,
  resolveImageSanitizeAction,
  type ImageDimensions,
  type ImageSanitizeFormat,
  type ImageUploadSource,
} from '@momo/core/features/attachments/imageSanitizePolicy';
import {Directory, File, FileMode, Paths} from 'expo-file-system';
import {ImageManipulator, SaveFormat} from 'expo-image-manipulator';

import {cleanPhotoBytes, photoMime, stripImageMetadata} from './imageSanitizeBinary';
import {extensionOf, jpegName} from './photoLibrary';
import type {PickedAttachmentFile} from './picker';
import {SANITIZE_CACHE_DIRECTORY} from './tempNames';

const RASTER_IMAGE_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'webp',
  'gif',
  'heic',
  'heif',
  'avif',
]);

export type SanitizeTargetFormat = 'jpeg' | 'png' | 'webp';

export interface NativeTranscodeRequest {
  readonly uri: string;
  readonly targetWidth: number;
  readonly targetHeight: number;
  readonly format: SanitizeTargetFormat;
  readonly quality: number;
}

export type ImageTranscoder = (
  request: NativeTranscodeRequest,
) => Promise<Uint8Array>;

export interface SanitizeImageOptions {
  /** 네이티브 변환기 주입용(기본: `expo-image-manipulator`). */
  readonly transcode?: ImageTranscoder;
}

export type SanitizePickedOutcome =
  | {
      readonly ok: true;
      readonly file: PickedAttachmentFile;
      /** 정리된 바이트에서 직접 잰 표시 크기(ADR-0151 증보 9 선언용). 비이미지면 `null`. */
      readonly declaredSize: ImageDimensions | null;
      /** 새로 만든 정리 파일인가(원본 pass-through면 `false`). */
      readonly rewritten: boolean;
      readonly unsupported?: boolean;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'read-failed'
        | 'invalid-image'
        | 'transcode-failed'
        | 'strip-failed'
        | 'verification-failed'
        | 'write-failed';
    };

function sanitizeCacheDirectory(): Directory {
  const dir = new Directory(Paths.cache, SANITIZE_CACHE_DIRECTORY);
  if (!dir.exists) dir.create({intermediates: true, idempotent: true});
  return dir;
}

function toSaveFormat(format: SanitizeTargetFormat): SaveFormat {
  switch (format) {
    case 'jpeg':
      return SaveFormat.JPEG;
    case 'png':
      return SaveFormat.PNG;
    case 'webp':
      return SaveFormat.WEBP;
  }
}

/**
 * `expo-image-manipulator` 로 크기 조정 · EXIF 방향 화소 굽기 · HEIC→JPEG 변환을 수행하고
 * 결과 바이트를 읽은 뒤 중간 캐시 파일을 즉시 지운다.
 */
async function defaultNativeTranscode(
  request: NativeTranscodeRequest,
): Promise<Uint8Array> {
  const context = ImageManipulator.manipulate(request.uri);
  let savedUri: string | null = null;
  try {
    context.resize({
      width: request.targetWidth,
      height: request.targetHeight,
    });
    const rendered = await context.renderAsync();
    try {
      const saved = await rendered.saveAsync({
        compress: request.quality,
        format: toSaveFormat(request.format),
      });
      savedUri = saved.uri;
      const bytes = await new File(saved.uri).bytes();
      return new Uint8Array(bytes);
    } finally {
      rendered.release?.();
    }
  } finally {
    context.release?.();
    if (savedUri !== null) {
      try {
        new File(savedUri).delete();
      } catch {
        // 중간 캐시 파일 삭제 실패는 무시한다(OS 캐시 폴더).
      }
    }
  }
}

function mapDetectedFormatToPolicy(
  detected: DetectedImageFormat,
): ImageSanitizeFormat {
  switch (detected) {
    case 'jpeg':
      return 'jpeg';
    case 'png':
      return 'png';
    case 'webp-static':
      return 'webp-static';
    case 'webp-animated':
      return 'webp-animated';
    case 'gif-static':
    case 'gif-animated':
      return 'gif-animated';
    case 'heic':
      return 'heic';
    case 'unknown':
      return 'corrupt';
  }
}

function extensionForMime(mime: string, fallbackName: string): string {
  switch (mime.toLowerCase()) {
    case 'image/jpeg':
      return 'jpg';
    case 'image/png':
      return 'png';
    case 'image/webp':
      return 'webp';
    case 'image/gif':
      return 'gif';
    case 'image/heic':
    case 'image/heif':
    case 'image/avif':
      return mime.slice(6);
    default:
      return extensionOf(fallbackName) || 'bin';
  }
}

function looksLikeRasterImage(picked: PickedAttachmentFile): boolean {
  const mime = picked.mime.toLowerCase();
  if (mime === 'image/svg+xml') return false;
  if (mime.startsWith('image/')) return true;
  const ext = extensionOf(picked.name) || extensionOf(picked.uri);
  return RASTER_IMAGE_EXTENSIONS.has(ext);
}

/**
 * 올리기 전에 첨부 파일 한 건을 검사·정리한다.
 *
 * - `uploadSource === 'file'`(「파일」 길): 공유와 같이 화소를 다시 압축하지 않는다.
 * - 비이미지 파일: 그대로 통과한다.
 * - 사진(카메라 · 사진 고르기 · 사진 카드 · 붙여넣기): 코어 규칙에 따라 정리·축소·검증한다.
 *   깨졌거나 정리하지 못하면 `{ ok: false }`를 돌려주며, 원본을 대신 올리지 않는다.
 */
export async function sanitizePickedAttachment(
  picked: PickedAttachmentFile,
  options: SanitizeImageOptions = {},
): Promise<SanitizePickedOutcome> {
  const isRasterHint = looksLikeRasterImage(picked);
  const source: ImageUploadSource = picked.uploadSource ?? 'picker';
  const unchanged = {ok: true, file: picked, declaredSize: null, rewritten: false} as const;
  let originalBytes: Uint8Array;
  try {
    const file = new File(picked.uri);
    // A generic provider can omit both MIME and extension. Probe without
    // loading an entire video or archive into the JS heap.
    if (!isRasterHint && typeof file.open === 'function') {
      const handle = file.open(FileMode.ReadOnly);
      try {
        if (!photoMime(handle.readBytes(256))) return unchanged;
      } finally {
        handle.close();
      }
    }
    originalBytes = await file.bytes();
  } catch {
    return isRasterHint || source === 'share' || source === 'file'
      ? {ok: false, reason: 'read-failed'}
      : unchanged;
  }

  const mime = photoMime(originalBytes);
  if (!mime && !isRasterHint) return unchanged;
  if (originalBytes.length > 2_000_000) {
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
  if (!mime) {
    return {ok: false, reason: 'invalid-image'};
  }
  // File cards do not declare inline dimensions. Validate item locations in
  // the HEIF reader, without the legacy thumbnail probe or a JPEG conversion.
  const libraryPhoto = source === 'camera' || source === 'library';
  if (mime === 'image/avif' || (!libraryPhoto && (mime === 'image/heic' || mime === 'image/heif'))) {
    const result = cleanPhotoBytes(originalBytes);
    if (!result.ok) {
      return result.reason === 'unsupported'
        ? {...unchanged, unsupported: true}
        : {ok: false, reason: 'strip-failed'};
    }
    return saveCleanPhoto(picked, result.bytes, mime, picked.name, null);
  }
  const beforeInfo = parseImageBinaryInfo(originalBytes);

  // 이미지로 들어왔는데 깨졌거나 알 수 없는 바이트면 즉시 거절(올리지 않음)
  if (!beforeInfo.valid || beforeInfo.format === 'unknown') {
    return {ok: false, reason: 'invalid-image'};
  }

  const policyFormat = mapDetectedFormatToPolicy(beforeInfo.format);
  const action = resolveImageSanitizeAction({
    platform: 'mobile',
    source,
    format: policyFormat,
  });

  if (action === 'reject') {
    return {ok: false, reason: 'invalid-image'};
  }

  const transcode = options.transcode ?? defaultNativeTranscode;
  const isScreenshot = picked.isScreenshot === true;
  const resizeDecision = decideCameraPhotoResize({
    platform: 'mobile',
    source,
    format: policyFormat,
    isScreenshot,
    width: beforeInfo.displayWidth,
    height: beforeInfo.displayHeight,
  });

  const needsOrientationBake =
    libraryPhoto &&
    beforeInfo.exifOrientation !== null &&
    beforeInfo.exifOrientation >= 2 &&
    beforeInfo.exifOrientation <= 8;

  let finalBytes: Uint8Array | null = null;
  let outputMime = mime;
  let outputName = picked.name;
  let expectedDimensions: ImageDimensions | undefined;

  if (action === 'transcode-jpeg-sanitize') {
    // HEIC → JPEG 변환(카메라 사진이고 긴 변 > 2560이면 2560으로 축소, 품질 0.8)
    const targetWidth = resizeDecision.shouldResize
      ? resizeDecision.targetWidth
      : beforeInfo.displayWidth;
    const targetHeight = resizeDecision.shouldResize
      ? resizeDecision.targetHeight
      : beforeInfo.displayHeight;
    expectedDimensions = {width: targetWidth, height: targetHeight};

    let transcoded: Uint8Array;
    try {
      transcoded = await transcode({
        uri: picked.uri,
        targetWidth,
        targetHeight,
        format: 'jpeg',
        quality: CAMERA_PHOTO_JPEG_QUALITY,
      });
    } catch {
      return {ok: false, reason: 'transcode-failed'};
    }

    finalBytes = stripImageMetadata(transcoded);
    outputMime = 'image/jpeg';
    outputName = jpegName(picked.name);
  } else if (
    action === 'sanitize' &&
    (resizeDecision.shouldResize || needsOrientationBake)
  ) {
    // 카메라 사진 축소(2560 · JPEG 0.8) 또는 EXIF 방향(2..8) 화소 굽기
    const targetWidth = resizeDecision.shouldResize
      ? resizeDecision.targetWidth
      : beforeInfo.displayWidth;
    const targetHeight = resizeDecision.shouldResize
      ? resizeDecision.targetHeight
      : beforeInfo.displayHeight;
    expectedDimensions = {width: targetWidth, height: targetHeight};

    const targetFormat: SanitizeTargetFormat = resizeDecision.shouldResize
      ? 'jpeg'
      : beforeInfo.format === 'png'
        ? 'png'
        : beforeInfo.format === 'webp-static'
          ? 'webp'
          : 'jpeg';
    const quality = resizeDecision.jpegQuality ?? CAMERA_PHOTO_JPEG_QUALITY;

    let transcoded: Uint8Array;
    try {
      transcoded = await transcode({
        uri: picked.uri,
        targetWidth,
        targetHeight,
        format: targetFormat,
        quality,
      });
    } catch {
      return {ok: false, reason: 'transcode-failed'};
    }

    finalBytes = stripImageMetadata(transcoded);
    if (targetFormat === 'jpeg') {
      outputMime = 'image/jpeg';
    }
  } else {
    // 무손실 메타데이터·꼬리 바이트 제거 (움직이는 GIF/WebP, 2560 이하 JPEG, PNG, 스크린샷)
    finalBytes = stripImageMetadata(originalBytes);
  }

  if (finalBytes === null || finalBytes.length === 0) {
    return {ok: false, reason: 'strip-failed'};
  }

  // 최종 합격 판정 (표지 0건 · 프레임 수 같음 · 방향 반영 · 가로세로 일치)
  if (originalBytes.length > 2_000_000) {
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
  const evaluation = evaluateSanitizeResult(originalBytes, finalBytes, {
    expectedDimensions,
    structuralOnly: true,
  });
  if (!evaluation.passed) {
    return {ok: false, reason: 'verification-failed'};
  }

  return saveCleanPhoto(picked, finalBytes, outputMime, outputName, evaluation.afterDisplay);
}

function saveCleanPhoto(
  picked: PickedAttachmentFile,
  finalBytes: Uint8Array,
  outputMime: string,
  outputName: string,
  declaredSize: ImageDimensions | null,
): SanitizePickedOutcome {
  // 정리본을 캐시 임시 파일로 기록한다(`temporary: true` → 전송/제거/세션 종료 시 자동 정리).
  const ext = extensionForMime(outputMime, outputName);
  let outputFile: File | null = null;
  try {
    outputFile = new File(
      sanitizeCacheDirectory(),
      `sanitized-${crypto.randomUUID()}.${ext}`,
    );
    outputFile.write(finalBytes);
  } catch {
    if (outputFile !== null) {
      try {
        outputFile.delete();
      } catch {
        // 캐시 폴더 정리 실패는 무시한다.
      }
    }
    return {ok: false, reason: 'write-failed'};
  }

  return {
    ok: true,
    file: {
      uri: outputFile.uri,
      name: outputName,
      mime: outputMime,
      sizeBytes: finalBytes.length,
      sizeKnown: true,
      temporary: true,
      uploadSource: picked.uploadSource ?? 'picker',
      isScreenshot: picked.isScreenshot === true,
    },
    declaredSize,
    rewritten: true,
  };
}

/**
 * 영상 포스터(JPEG · WebP, ADR-0151 증보 5 D5) 바이트에서 메타데이터와 꼬리 바이트를 지운다.
 * 깨졌거나 표지가 남으면 `null`을 돌려준다(EXIF째 저장하지 않는다).
 */
export function sanitizeVideoPosterBytes(bytes: Uint8Array): Uint8Array | null {
  const before = parseImageBinaryInfo(bytes);
  if (!before.valid) return null;
  if (before.format !== 'jpeg' && before.format !== 'webp-static') return null;

  const cleaned = stripImageMetadata(bytes);
  if (cleaned === null) return null;

  const markers = inspectImageMarkers(cleaned);
  if (markers.count !== 0) return null;

  const after = parseImageBinaryInfo(cleaned);
  if (!after.valid) return null;
  return cleaned;
}

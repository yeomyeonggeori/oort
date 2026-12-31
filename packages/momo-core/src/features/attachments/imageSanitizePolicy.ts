// Upload metadata policy. File and share inputs retain original pixels, ICC and orientation.
// Existing mobile camera/library resizing and HEIC conversion are separate from these edits.
/** 폰 카메라 사진 축소 시 긴 변 상한(px). */
export const CAMERA_PHOTO_MAX_LONG_EDGE = 2560;

/** 폰 카메라 사진 축소 시 JPEG 품질(0~1). */
export const CAMERA_PHOTO_JPEG_QUALITY = 0.8;

/** 네이티브 변환을 거치는 사진의 출력 색 공간. */
export const SANITIZE_OUTPUT_COLOR_SPACE = "srgb" as const;

/** 네이티브 변환 시 EXIF 방향(Orientation) 처리 방식: 화소에 굽고 표지는 지운다. */
export const SANITIZE_ORIENTATION_HANDLING = "bake-into-pixels" as const;

/** 정리 시 반드시 제거해야 하는 메타데이터·부가 데이터 범주. */
export const SANITIZE_STRIPPED_TARGETS = [
  "exif",
  "xmp",
  "other-metadata-chunks",
  "trailing-bytes",
] as const;

export type SanitizeStrippedTarget = (typeof SANITIZE_STRIPPED_TARGETS)[number];

/** 규칙이 적용되는 클라이언트 플랫폼. */
export type ImageSanitizePlatform = "web" | "desktop" | "mobile";

/** 사진·파일이 들어온 길. */
export type ImageUploadSource =
  /** 폰 카메라로 방금 찍은 것. */
  | "camera"
  /** 폰 사진 보관함 / 갤러리. */
  | "library"
  /** 웹·데스크탑 파일 선택·드래그·붙여넣기 등 일반 사진 길. */
  | "picker"
  /** 파일 · 공유 길은 화소를 다시 인코딩하지 않는다. */
  | "share"
  | "file";

/** 규칙 표의 입력 형식 분류. */
export type ImageSanitizeFormat =
  | "jpeg"
  | "png"
  | "webp-static"
  | "webp-animated"
  | "gif-animated"
  | "heic"
  | "corrupt";

/** 형식·플랫폼·경로에 대한 정리 동작. */
export type ImageSanitizeAction =
  /** 메타데이터 제거 · 방향과 색 보존. */
  | "sanitize"
  /** 프레임 수를 유지하면서 메타데이터·꼬리 바이트 제거. */
  | "sanitize-keep-frames"
  /** HEIC를 JPEG로 변환한 뒤 정리(폰 전용). */
  | "transcode-jpeg-sanitize"
  /** 비이미지 파일 원본 유지. */
  | "pass-through"
  /** 깨졌거나 정리하지 못한 사진 — 올리지 않는다. */
  | "reject";

/** 규칙 표의 칸에서 해당 플랫폼에 경로 자체가 없을 때의 표기. */
export type ImageSanitizeTableCell = ImageSanitizeAction | "not-applicable";

/** 규칙 표의 줄이기 열 값. */
export type ImageResizeRule = "mobile-camera-photo-only" | "never" | "none";

export interface ImageSanitizeRuleRow {
  readonly id:
    | "still-raster"
    | "animated"
    | "heic"
    | "corrupt-or-failed"
    | "file-channel";
  readonly formats: readonly ImageSanitizeFormat[];
  readonly webDesktop: ImageSanitizeTableCell;
  readonly mobile: ImageSanitizeTableCell;
  readonly resize: ImageResizeRule;
}

/**
 * 웹 · 데스크탑 · 폰이 공통으로 따르는 사진 올리기 정리 규칙 표.
 * 각 행은 이슈 #7344 규칙 표의 한 줄과 1:1로 대응한다.
 */
export const IMAGE_SANITIZE_RULE_TABLE: readonly ImageSanitizeRuleRow[] = [
  {
    id: "still-raster",
    formats: ["jpeg", "png", "webp-static"],
    webDesktop: "sanitize",
    mobile: "sanitize",
    resize: "mobile-camera-photo-only",
  },
  {
    id: "animated",
    formats: ["gif-animated", "webp-animated"],
    webDesktop: "sanitize-keep-frames",
    mobile: "sanitize-keep-frames",
    resize: "never",
  },
  {
    id: "heic",
    formats: ["heic"],
    webDesktop: "sanitize",
    mobile: "transcode-jpeg-sanitize",
    resize: "mobile-camera-photo-only",
  },
  {
    id: "corrupt-or-failed",
    formats: ["corrupt"],
    webDesktop: "reject",
    mobile: "reject",
    resize: "none",
  },
  {
    id: "file-channel",
    formats: ["jpeg", "png", "webp-static", "webp-animated", "gif-animated", "heic"],
    webDesktop: "not-applicable",
    mobile: "sanitize",
    resize: "never",
  },
] as const;

/** 정리 정책의 모든 상수·규칙을 한곳에 묶은 명세. */
export const IMAGE_SANITIZE_POLICY_SPEC = {
  stripTargets: SANITIZE_STRIPPED_TARGETS,
  orientation: SANITIZE_ORIENTATION_HANDLING,
  colorSpace: SANITIZE_OUTPUT_COLOR_SPACE,
  cameraMaxLongEdge: CAMERA_PHOTO_MAX_LONG_EDGE,
  cameraJpegQuality: CAMERA_PHOTO_JPEG_QUALITY,
  rules: IMAGE_SANITIZE_RULE_TABLE,
} as const;

export interface ImageSanitizePolicyInput {
  readonly platform: ImageSanitizePlatform;
  readonly source: ImageUploadSource;
  readonly format: ImageSanitizeFormat;
}

/**
 * 규칙 표에 따라 플랫폼·들어온 길·형식 조합의 정리 동작을 반환한다.
 * 파일과 공유 길의 사진도 정리하되 HEIC 변환은 생략한다.
 */
export function resolveImageSanitizeAction(input: ImageSanitizePolicyInput): ImageSanitizeAction {

  switch (input.format) {
    case "jpeg":
    case "png":
    case "webp-static":
      return "sanitize";
    case "gif-animated":
    case "webp-animated":
      return "sanitize-keep-frames";
    case "heic":
      return input.platform === "mobile" && (input.source === "camera" || input.source === "library")
        ? "transcode-jpeg-sanitize" : "sanitize";
    case "corrupt":
      return "reject";
  }
}

export interface ImageDimensions {
  readonly width: number;
  readonly height: number;
}

/**
 * 긴 변이 `maxLongEdge`(기본 2560)를 넘으면 비율을 유지해 긴 변이 정확히 `maxLongEdge`가 되도록
 * 줄인 가로세로를 계산한다. 이미 `maxLongEdge` 이하이면 화소 크기를 그대로 유지한다.
 */
export function computeResizedImageDimensions(
  width: number,
  height: number,
  maxLongEdge: number = CAMERA_PHOTO_MAX_LONG_EDGE,
): ImageDimensions {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new RangeError(`Invalid image dimensions: ${width}x${height}`);
  }
  if (!Number.isFinite(maxLongEdge) || maxLongEdge < 1) {
    throw new RangeError(`Invalid maxLongEdge: ${maxLongEdge}`);
  }

  const roundedWidth = Math.round(width);
  const roundedHeight = Math.round(height);
  const longEdge = Math.max(roundedWidth, roundedHeight);

  if (longEdge <= maxLongEdge) {
    return { width: roundedWidth, height: roundedHeight };
  }

  if (roundedWidth >= roundedHeight) {
    return {
      width: maxLongEdge,
      height: Math.max(1, Math.round((roundedHeight * maxLongEdge) / roundedWidth)),
    };
  }

  return {
    width: Math.max(1, Math.round((roundedWidth * maxLongEdge) / roundedHeight)),
    height: maxLongEdge,
  };
}

export interface CameraPhotoResizeInput {
  /** 플랫폼. 생략하면 `"mobile"`로 본다(줄이기는 폰 카메라 사진에만 적용). */
  readonly platform?: ImageSanitizePlatform;
  /** 들어온 길(카메라 · 보관함 · 일반 선택 · 파일). */
  readonly source: ImageUploadSource;
  /** 이미지 형식. */
  readonly format: ImageSanitizeFormat;
  /** OS/앨범이 알려 준 스크린샷 표시 여부. */
  readonly isScreenshot: boolean;
  /** 표시 기준 화소 가로. */
  readonly width: number;
  /** 표시 기준 화소 세로. */
  readonly height: number;
}

export type CameraPhotoResizeReason =
  | "camera-photo-exceeds-max-edge"
  | "not-mobile"
  | "file-source"
  | "unsupported-source"
  | "unsupported-format"
  | "screenshot"
  | "within-max-edge"
  | "invalid-dimensions";

export interface CameraPhotoResizeDecision {
  readonly shouldResize: boolean;
  readonly reason: CameraPhotoResizeReason;
  readonly targetWidth: number;
  readonly targetHeight: number;
  readonly jpegQuality: number | null;
}

const CAMERA_RESIZABLE_FORMATS: ReadonlySet<ImageSanitizeFormat> = new Set(["jpeg", "heic"]);

/**
 * 「카메라 사진」 축소 여부 판정 함수.
 *
 * 폰에서 카메라로 방금 찍은 사진이거나, 보관함의 스크린샷이 아닌 JPEG·HEIC 중
 * 긴 변이 2560px를 넘는 경우에만 축소(`shouldResize: true`)를 답한다.
 * 스크린샷, PNG, 움직이는 그림, 긴 변 2560px 이하, 「파일」 길, 웹·데스크탑은 줄이지 않는다.
 */
export function decideCameraPhotoResize(input: CameraPhotoResizeInput): CameraPhotoResizeDecision {
  const platform = input.platform ?? "mobile";

  if (
    !Number.isFinite(input.width) ||
    !Number.isFinite(input.height) ||
    input.width <= 0 ||
    input.height <= 0
  ) {
    return {
      shouldResize: false,
      reason: "invalid-dimensions",
      targetWidth: 0,
      targetHeight: 0,
      jpegQuality: null,
    };
  }

  const width = Math.round(input.width);
  const height = Math.round(input.height);

  const keep = (reason: Exclude<CameraPhotoResizeReason, "camera-photo-exceeds-max-edge" | "invalid-dimensions">): CameraPhotoResizeDecision => ({
    shouldResize: false,
    reason,
    targetWidth: width,
    targetHeight: height,
    jpegQuality: null,
  });

  if (input.source === "file" || input.source === "share") {
    return keep("file-source");
  }

  if (platform !== "mobile") {
    return keep("not-mobile");
  }

  if (input.source !== "camera" && input.source !== "library") {
    return keep("unsupported-source");
  }

  if (input.isScreenshot) {
    return keep("screenshot");
  }

  if (!CAMERA_RESIZABLE_FORMATS.has(input.format)) {
    return keep("unsupported-format");
  }

  if (Math.max(width, height) <= CAMERA_PHOTO_MAX_LONG_EDGE) {
    return keep("within-max-edge");
  }

  const resized = computeResizedImageDimensions(width, height, CAMERA_PHOTO_MAX_LONG_EDGE);
  return {
    shouldResize: true,
    reason: "camera-photo-exceeds-max-edge",
    targetWidth: resized.width,
    targetHeight: resized.height,
    jpegQuality: CAMERA_PHOTO_JPEG_QUALITY,
  };
}

import { describe, expect, it } from "vitest";
import {
  CAMERA_PHOTO_JPEG_QUALITY,
  CAMERA_PHOTO_MAX_LONG_EDGE,
  IMAGE_SANITIZE_POLICY_SPEC,
  IMAGE_SANITIZE_RULE_TABLE,
  SANITIZE_ORIENTATION_HANDLING,
  SANITIZE_OUTPUT_COLOR_SPACE,
  SANITIZE_STRIPPED_TARGETS,
  computeResizedImageDimensions,
  decideCameraPhotoResize,
  resolveImageSanitizeAction,
} from "./imageSanitizePolicy";

describe("IMAGE_SANITIZE_POLICY_SPEC & rule table (#7344)", () => {
  it("pins the sanitization contract constants", () => {
    expect(CAMERA_PHOTO_MAX_LONG_EDGE).toBe(2560);
    expect(CAMERA_PHOTO_JPEG_QUALITY).toBe(0.8);
    expect(SANITIZE_OUTPUT_COLOR_SPACE).toBe("srgb");
    expect(SANITIZE_ORIENTATION_HANDLING).toBe("bake-into-pixels");
    expect(SANITIZE_STRIPPED_TARGETS).toEqual([
      "exif",
      "xmp",
      "other-metadata-chunks",
      "trailing-bytes",
    ]);
    expect(IMAGE_SANITIZE_POLICY_SPEC.rules).toBe(IMAGE_SANITIZE_RULE_TABLE);
    expect(IMAGE_SANITIZE_RULE_TABLE).toHaveLength(5);
  });

  it("covers every row and platform cell in the rule table", () => {
    const byId = new Map(IMAGE_SANITIZE_RULE_TABLE.map((row) => [row.id, row]));

    // 1. JPEG · PNG · 멈춘 WebP
    expect(byId.get("still-raster")).toEqual({
      id: "still-raster",
      formats: ["jpeg", "png", "webp-static"],
      webDesktop: "sanitize",
      mobile: "sanitize",
      resize: "mobile-camera-photo-only",
    });
    for (const format of ["jpeg", "png", "webp-static"] as const) {
      expect(resolveImageSanitizeAction({ platform: "web", source: "picker", format })).toBe("sanitize");
      expect(resolveImageSanitizeAction({ platform: "desktop", source: "picker", format })).toBe("sanitize");
      expect(resolveImageSanitizeAction({ platform: "mobile", source: "library", format })).toBe("sanitize");
      expect(resolveImageSanitizeAction({ platform: "mobile", source: "camera", format })).toBe("sanitize");
    }

    // 2. 움직이는 GIF · 움직이는 WebP
    expect(byId.get("animated")).toEqual({
      id: "animated",
      formats: ["gif-animated", "webp-animated"],
      webDesktop: "sanitize-keep-frames",
      mobile: "sanitize-keep-frames",
      resize: "never",
    });
    for (const format of ["gif-animated", "webp-animated"] as const) {
      expect(resolveImageSanitizeAction({ platform: "web", source: "picker", format })).toBe("sanitize-keep-frames");
      expect(resolveImageSanitizeAction({ platform: "desktop", source: "picker", format })).toBe("sanitize-keep-frames");
      expect(resolveImageSanitizeAction({ platform: "mobile", source: "library", format })).toBe("sanitize-keep-frames");
    }

    // 3. HEIC
    expect(byId.get("heic")).toEqual({
      id: "heic",
      formats: ["heic"],
      webDesktop: "sanitize",
      mobile: "transcode-jpeg-sanitize",
      resize: "mobile-camera-photo-only",
    });
    expect(resolveImageSanitizeAction({ platform: "web", source: "picker", format: "heic" })).toBe("sanitize");
    expect(resolveImageSanitizeAction({ platform: "desktop", source: "picker", format: "heic" })).toBe("sanitize");
    expect(resolveImageSanitizeAction({ platform: "mobile", source: "camera", format: "heic" })).toBe("transcode-jpeg-sanitize");
    expect(resolveImageSanitizeAction({ platform: "mobile", source: "library", format: "heic" })).toBe("transcode-jpeg-sanitize");

    // 4. 깨졌거나 정리하지 못한 사진
    expect(byId.get("corrupt-or-failed")).toEqual({
      id: "corrupt-or-failed",
      formats: ["corrupt"],
      webDesktop: "reject",
      mobile: "reject",
      resize: "none",
    });
    expect(resolveImageSanitizeAction({ platform: "web", source: "picker", format: "corrupt" })).toBe("reject");
    expect(resolveImageSanitizeAction({ platform: "desktop", source: "picker", format: "corrupt" })).toBe("reject");
    expect(resolveImageSanitizeAction({ platform: "mobile", source: "library", format: "corrupt" })).toBe("reject");

    // 5. 「파일」로 보낸 것
    expect(byId.get("file-channel")).toEqual({
      id: "file-channel",
      formats: ["jpeg", "png", "webp-static", "webp-animated", "gif-animated", "heic"],
      webDesktop: "not-applicable",
      mobile: "sanitize",
      resize: "never",
    });
    for (const format of ["jpeg", "png", "webp-static", "webp-animated", "gif-animated", "heic"] as const) {
      expect(resolveImageSanitizeAction({ platform: "mobile", source: "file", format })).toBe(
        format.endsWith("-animated") ? "sanitize-keep-frames" : "sanitize",
      );
    }
  });
});

describe("decideCameraPhotoResize (#7344)", () => {
  it("resizes a photo just taken with the mobile camera when long edge exceeds 2560", () => {
    const decision = decideCameraPhotoResize({
      platform: "mobile",
      source: "camera",
      format: "jpeg",
      isScreenshot: false,
      width: 4032,
      height: 3024,
    });
    expect(decision).toEqual({
      shouldResize: true,
      reason: "camera-photo-exceeds-max-edge",
      targetWidth: 2560,
      targetHeight: 1920,
      jpegQuality: 0.8,
    });
  });

  it("resizes library JPEG and HEIC photos with long edge 4032", () => {
    for (const format of ["jpeg", "heic"] as const) {
      const decision = decideCameraPhotoResize({
        source: "library",
        format,
        isScreenshot: false,
        width: 4032,
        height: 3024,
      });
      expect(decision.shouldResize).toBe(true);
      expect(decision.reason).toBe("camera-photo-exceeds-max-edge");
      expect(decision.targetWidth).toBe(2560);
      expect(decision.targetHeight).toBe(1920);
      expect(decision.jpegQuality).toBe(0.8);
    }
  });

  it("keeps pixels unchanged when long edge is 2560 or less", () => {
    const exact = decideCameraPhotoResize({
      source: "camera",
      format: "jpeg",
      isScreenshot: false,
      width: 2560,
      height: 1440,
    });
    expect(exact).toEqual({
      shouldResize: false,
      reason: "within-max-edge",
      targetWidth: 2560,
      targetHeight: 1440,
      jpegQuality: null,
    });

    const smaller = decideCameraPhotoResize({
      source: "library",
      format: "heic",
      isScreenshot: false,
      width: 1920,
      height: 1080,
    });
    expect(smaller.shouldResize).toBe(false);
    expect(smaller.reason).toBe("within-max-edge");
  });

  it("does not resize PNG images even when large", () => {
    const decision = decideCameraPhotoResize({
      source: "library",
      format: "png",
      isScreenshot: false,
      width: 4032,
      height: 3024,
    });
    expect(decision).toEqual({
      shouldResize: false,
      reason: "unsupported-format",
      targetWidth: 4032,
      targetHeight: 3024,
      jpegQuality: null,
    });
  });

  it("does not resize JPEG marked as a screenshot", () => {
    const decision = decideCameraPhotoResize({
      source: "library",
      format: "jpeg",
      isScreenshot: true,
      width: 4032,
      height: 3024,
    });
    expect(decision).toEqual({
      shouldResize: false,
      reason: "screenshot",
      targetWidth: 4032,
      targetHeight: 3024,
      jpegQuality: null,
    });
  });

  it("does not touch images sent via the file channel", () => {
    const decision = decideCameraPhotoResize({
      platform: "mobile",
      source: "file",
      format: "jpeg",
      isScreenshot: false,
      width: 4032,
      height: 3024,
    });
    expect(decision).toEqual({
      shouldResize: false,
      reason: "file-source",
      targetWidth: 4032,
      targetHeight: 3024,
      jpegQuality: null,
    });
  });

  it("never resizes on web or desktop platforms", () => {
    for (const platform of ["web", "desktop"] as const) {
      const decision = decideCameraPhotoResize({
        platform,
        source: "picker",
        format: "jpeg",
        isScreenshot: false,
        width: 4032,
        height: 3024,
      });
      expect(decision.shouldResize).toBe(false);
      expect(decision.reason).toBe("not-mobile");
    }
  });

  it("never resizes animated formats or invalid dimensions", () => {
    for (const format of ["gif-animated", "webp-animated", "webp-static"] as const) {
      expect(
        decideCameraPhotoResize({
          source: "library",
          format,
          isScreenshot: false,
          width: 4032,
          height: 3024,
        }).shouldResize,
      ).toBe(false);
    }

    expect(
      decideCameraPhotoResize({
        source: "camera",
        format: "jpeg",
        isScreenshot: false,
        width: 0,
        height: 3024,
      }).reason,
    ).toBe("invalid-dimensions");
  });
});

describe("computeResizedImageDimensions (#7344)", () => {
  it("scales 4032x3024 to 2560x1920 preserving aspect ratio", () => {
    expect(computeResizedImageDimensions(4032, 3024)).toEqual({
      width: 2560,
      height: 1920,
    });
  });

  it("keeps 2560x1440 unchanged", () => {
    expect(computeResizedImageDimensions(2560, 1440)).toEqual({
      width: 2560,
      height: 1440,
    });
  });

  it("scales portrait 3024x4032 to 1920x2560", () => {
    expect(computeResizedImageDimensions(3024, 4032)).toEqual({
      width: 1920,
      height: 2560,
    });
  });

  it("handles square, smaller, and extreme aspect ratios safely", () => {
    expect(computeResizedImageDimensions(4000, 4000)).toEqual({ width: 2560, height: 2560 });
    expect(computeResizedImageDimensions(800, 600)).toEqual({ width: 800, height: 600 });
    expect(computeResizedImageDimensions(10000, 1)).toEqual({ width: 2560, height: 1 });
  });

  it("rejects non-positive or non-finite dimensions", () => {
    expect(() => computeResizedImageDimensions(0, 100)).toThrow(RangeError);
    expect(() => computeResizedImageDimensions(-10, 100)).toThrow(RangeError);
    expect(() => computeResizedImageDimensions(Number.NaN, 100)).toThrow(RangeError);
    expect(() => computeResizedImageDimensions(100, 100, 0)).toThrow(RangeError);
  });
});

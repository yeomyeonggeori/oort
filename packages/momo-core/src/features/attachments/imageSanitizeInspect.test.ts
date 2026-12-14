import { describe, expect, it } from "vitest";
import manifest from "./__fixtures__/image-sanitize/manifest.json";
import {
  FIXTURE_MARKER_STRINGS,
  evaluateSanitizeResult,
  inspectImageMarkers,
  parseImageBinaryInfo,
} from "./imageSanitizeInspect";

interface NodeFsForTest {
  readFileSync(path: string): Uint8Array;
  fileURLToPath(url: URL): string;
}

const nodeModule = (name: string): Promise<NodeFsForTest> =>
  import(/* @vite-ignore */ name) as Promise<NodeFsForTest>;
const { readFileSync } = await nodeModule("node:fs");
const { fileURLToPath } = await nodeModule("node:url");

function loadFixture(relPath: string): Uint8Array {
  const fullPath = fileURLToPath(
    // Vitest runs in Node; Metro never loads core test files.
    // eslint-disable-next-line no-restricted-syntax
    new URL(`./__fixtures__/image-sanitize/${relPath}`, (import.meta as unknown as { url: string }).url),
  );
  return new Uint8Array(readFileSync(fullPath));
}

describe("image sanitize fixture set & marker inspector (#7344)", () => {
  it("includes every required fixture type with synthetic-only metadata", () => {
    const files = manifest.fixtures.map((f) => f.file);
    expect(files).toEqual([
      "photo-gps-meta.jpg",
      "photo-gps-meta.png",
      "photo-gps-meta.webp",
      "anim-gps-meta.webp",
      "anim-gps-meta.gif",
      "photo-gps-meta.heic",
      "portrait-orientation-6.jpg",
      "text-fixed-copy.png",
      "corrupt.jpg",
    ]);
    expect(manifest.syntheticNote).toContain("No real location or personal information");
    const textFixture = manifest.fixtures.find((f) => f.file === "text-fixed-copy.png");
    expect(textFixture?.fixedText).toBe(FIXTURE_MARKER_STRINGS.fixedSpecimen);
  });

  it("finds every planted marker on each fixture (exact count & kind per file)", () => {
    for (const entry of manifest.fixtures) {
      const bytes = loadFixture(entry.file);
      const report = inspectImageMarkers(bytes);
      const foundKinds = report.hits.map((h) => h.kind).sort();
      const expectedKinds = [...entry.plantedMarkers].sort();

      expect(report.count, `${entry.file} marker count`).toBe(entry.plantedMarkers.length);
      expect(foundKinds, `${entry.file} marker kinds`).toEqual(expectedKinds);
    }
  });

  it("parses format, validity, dimensions, orientation, and frame count for every fixture", () => {
    for (const entry of manifest.fixtures) {
      const bytes = loadFixture(entry.file);
      const info = parseImageBinaryInfo(bytes);

      expect(info.format, `${entry.file} format`).toBe(entry.format);
      expect(info.valid, `${entry.file} valid`).toBe(entry.valid);
      expect(info.rawWidth, `${entry.file} rawWidth`).toBe(entry.rawWidth);
      expect(info.rawHeight, `${entry.file} rawHeight`).toBe(entry.rawHeight);
      expect(info.displayWidth, `${entry.file} displayWidth`).toBe(entry.displayWidth);
      expect(info.displayHeight, `${entry.file} displayHeight`).toBe(entry.displayHeight);
      expect(info.exifOrientation, `${entry.file} exifOrientation`).toBe(entry.exifOrientation);
      expect(info.frameCount, `${entry.file} frameCount`).toBe(entry.frameCount);
    }
  });

  it("reports 0 markers on every stripped clean reference copy", () => {
    for (const entry of manifest.fixtures) {
      if (!entry.cleanFile) continue;
      const cleanBytes = loadFixture(entry.cleanFile);
      const report = inspectImageMarkers(cleanBytes);
      expect(report.count, `${entry.cleanFile} clean marker count`).toBe(0);
      expect(report.hits, `${entry.cleanFile} clean hits`).toEqual([]);
    }
  });
});

describe("evaluateSanitizeResult (#7344)", () => {
  it("passes every valid fixture paired with its clean sanitized copy", () => {
    for (const entry of manifest.fixtures) {
      if (!entry.cleanFile) continue;
      const before = loadFixture(entry.file);
      const after = loadFixture(entry.cleanFile);
      const result = evaluateSanitizeResult(before, after);

      expect(result.passed, `${entry.file} -> ${entry.cleanFile} (${result.reasons.join(",")})`).toBe(true);
      expect(result.reasons).toEqual([]);
      expect(result.markersCleared).toBe(true);
      expect(result.afterMarkerCount).toBe(0);
      expect(result.frameCountPreserved).toBe(true);
      expect(result.orientationBaked).toBe(true);
      expect(result.dimensionsMatch).toBe(true);
    }
  });

  it("fails with markers-remaining if metadata was not stripped", () => {
    const before = loadFixture("photo-gps-meta.jpg");
    const result = evaluateSanitizeResult(before, before);
    expect(result.passed).toBe(false);
    expect(result.markersCleared).toBe(false);
    expect(result.afterMarkerCount).toBe(4);
    expect(result.reasons).toContain("markers-remaining");
  });

  it("fails with orientation-not-baked if EXIF orientation 6 is stripped without rotating pixels", () => {
    const portraitBefore = loadFixture("portrait-orientation-6.jpg");
    // Unrotated clean 24x16 JPEG instead of rotated 16x24
    const unrotatedClean = loadFixture("clean/photo-clean.jpg");
    const result = evaluateSanitizeResult(portraitBefore, unrotatedClean);

    expect(result.passed).toBe(false);
    expect(result.markersCleared).toBe(true);
    expect(result.beforeOrientation).toBe(6);
    expect(result.afterOrientation).toBeNull();
    expect(result.orientationBaked).toBe(false);
    expect(result.dimensionsMatch).toBe(false);
    expect(result.reasons).toContain("orientation-not-baked");
    expect(result.reasons).toContain("dimensions-mismatch");
  });

  it("fails with frame-count-mismatch when an animated image is flattened to 1 frame", () => {
    const animWebp = loadFixture("anim-gps-meta.webp");
    const staticWebp = loadFixture("clean/photo-clean.webp");
    const result = evaluateSanitizeResult(animWebp, staticWebp, {
      expectedDimensions: { width: 24, height: 16 },
    });

    expect(result.passed).toBe(false);
    expect(result.beforeFrameCount).toBe(3);
    expect(result.afterFrameCount).toBe(1);
    expect(result.frameCountPreserved).toBe(false);
    expect(result.reasons).toContain("frame-count-mismatch");
  });

  it("fails when either before or after bytes are corrupt", () => {
    const corrupt = loadFixture("corrupt.jpg");
    const clean = loadFixture("clean/photo-clean.jpg");

    const badBefore = evaluateSanitizeResult(corrupt, clean);
    expect(badBefore.passed).toBe(false);
    expect(badBefore.reasons).toContain("invalid-before-image");

    const badAfter = evaluateSanitizeResult(clean, corrupt);
    expect(badAfter.passed).toBe(false);
    expect(badAfter.reasons).toContain("invalid-after-image");
  });

  it("supports expectedDimensions for resized outputs and rejects wrong sizes", () => {
    const before = loadFixture("photo-gps-meta.jpg");
    const after = loadFixture("clean/photo-clean.jpg");

    const ok = evaluateSanitizeResult(before, after, {
      expectedDimensions: { width: 24, height: 16 },
    });
    expect(ok.passed).toBe(true);

    const mismatch = evaluateSanitizeResult(before, after, {
      expectedDimensions: { width: 12, height: 8 },
    });
    expect(mismatch.passed).toBe(false);
    expect(mismatch.dimensionsMatch).toBe(false);
    expect(mismatch.reasons).toContain("dimensions-mismatch");
  });
});

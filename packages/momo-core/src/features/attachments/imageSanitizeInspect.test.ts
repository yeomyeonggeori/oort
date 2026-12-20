import { describe, expect, it } from "vitest";
import manifest from "./__fixtures__/image-sanitize/manifest.json";
import {
  ALLOWED_RESIDUAL_COLOR_AND_STRUCTURE,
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

// -----------------------------------------------------------------------------
// M1/M2 (#7344 review r1): EXIF 블록은 존재만 해도 표지 · 구조 파서 단독 검증.
// 고정 문자열이 없는 합성 변형을 시험 안에서 만들어 구조 감지만으로 잡히는지 단정한다.
// -----------------------------------------------------------------------------

const enc = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const le16 = (n: number): Uint8Array => Uint8Array.of(n & 0xff, (n >> 8) & 0xff);
const le32 = (n: number): Uint8Array => Uint8Array.of(n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff);
const be16 = (n: number): Uint8Array => Uint8Array.of((n >> 8) & 0xff, n & 0xff);
const be32 = (n: number): Uint8Array => Uint8Array.of((n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff);

interface TiffEntry {
  readonly tag: number;
  readonly ascii?: string;
  readonly short?: number;
  readonly long?: number;
}

/** 리틀엔디언 TIFF(IFD0만). 문자열은 항상 값 영역에 둔다. */
function buildTiff(entries: readonly TiffEntry[]): Uint8Array {
  const ifdSize = 2 + entries.length * 12 + 4;
  let dataOffset = 8 + ifdSize;
  const rows: Uint8Array[] = [];
  const data: Uint8Array[] = [];
  for (const e of entries) {
    if (e.ascii !== undefined) {
      const bytes = concat(enc(e.ascii), Uint8Array.of(0));
      rows.push(concat(le16(e.tag), le16(2), le32(bytes.length), le32(dataOffset)));
      data.push(bytes);
      dataOffset += bytes.length;
    } else if (e.short !== undefined) {
      rows.push(concat(le16(e.tag), le16(3), le32(1), le16(e.short), le16(0)));
    } else {
      rows.push(concat(le16(e.tag), le16(4), le32(1), le32(e.long ?? 0)));
    }
  }
  return concat(enc("II"), le16(42), le32(8), le16(entries.length), ...rows, le32(0), ...data);
}

const jpegSegment = (marker: number, payload: Uint8Array): Uint8Array =>
  concat(Uint8Array.of(0xff, marker), be16(payload.length + 2), payload);
const pngChunk = (type: string, payload: Uint8Array): Uint8Array =>
  concat(be32(payload.length), enc(type), payload, Uint8Array.of(0, 0, 0, 0));
const webpChunk = (fourcc: string, payload: Uint8Array): Uint8Array =>
  concat(enc(fourcc), le32(payload.length), payload, payload.length & 1 ? Uint8Array.of(0) : new Uint8Array(0));
const gifSubBlocks = (data: Uint8Array): Uint8Array => concat(Uint8Array.of(data.length), data, Uint8Array.of(0));

function injectJpeg(base: Uint8Array, segment: Uint8Array): Uint8Array {
  return concat(base.subarray(0, 2), segment, base.subarray(2));
}
function injectPng(base: Uint8Array, chunk: Uint8Array): Uint8Array {
  return concat(base.subarray(0, 33), chunk, base.subarray(33)); // 시그니처 8 + IHDR 25
}
function injectWebp(base: Uint8Array, chunk: Uint8Array): Uint8Array {
  const out = concat(base, chunk);
  out.set(le32(out.length - 8), 4);
  return out;
}
function injectGif(base: Uint8Array, ext: Uint8Array): Uint8Array {
  expect(base[base.length - 1]).toBe(0x3b);
  return concat(base.subarray(0, base.length - 1), ext, base.subarray(base.length - 1));
}
const gifComment = (text: string): Uint8Array => concat(Uint8Array.of(0x21, 0xfe), gifSubBlocks(enc(text)));
const gifAppExt = (id: string, data: Uint8Array): Uint8Array =>
  concat(Uint8Array.of(0x21, 0xff, id.length), enc(id), gifSubBlocks(data));

type BaseFormat = "jpeg" | "png" | "webp" | "gif";
const BASE_FIXTURES: Record<BaseFormat, { dirty: string; clean: string }> = {
  jpeg: { dirty: "photo-gps-meta.jpg", clean: "clean/photo-clean.jpg" },
  png: { dirty: "photo-gps-meta.png", clean: "clean/photo-clean.png" },
  webp: { dirty: "photo-gps-meta.webp", clean: "clean/photo-clean.webp" },
  gif: { dirty: "anim-gps-meta.gif", clean: "clean/anim-clean.gif" },
};

/** 형식별로 EXIF TIFF 바이트를 clean 사본에 끼워 넣는다(GIF는 EXIF 블록이 없어 제외). */
function withExif(format: Exclude<BaseFormat, "gif">, tiff: Uint8Array): Uint8Array {
  const clean = loadFixture(BASE_FIXTURES[format].clean);
  if (format === "jpeg") return injectJpeg(clean, jpegSegment(0xe1, concat(enc("Exif\0\0"), tiff)));
  if (format === "png") return injectPng(clean, pngChunk("eXIf", tiff));
  return injectWebp(clean, webpChunk("EXIF", tiff));
}

describe("residual EXIF block is a marker even without GPS / device (#7344 M1)", () => {
  const dateSoftware = buildTiff([
    { tag: 0x0131, ascii: "SynthSoft 1.0" },
    { tag: 0x0132, ascii: "2020:01:02 03:04:05" },
  ]);
  const orientationOnly = buildTiff([{ tag: 0x0112, short: 1 }]);
  const variants = [
    ["date + Software only (no GPS)", dateSoftware],
    ["Orientation only", orientationOnly],
  ] as const;

  for (const format of ["jpeg", "png", "webp"] as const) {
    for (const [label, tiff] of variants) {
      it(`${format}: EXIF with ${label} is reported as exif-metadata and fails evaluation`, () => {
        const after = withExif(format, tiff);
        for (const structuralOnly of [false, true]) {
          const report = inspectImageMarkers(after, { structuralOnly });
          expect(report.hits.map((h) => h.kind), `${format}/${label}/structuralOnly=${structuralOnly}`).toEqual([
            "exif-metadata",
          ]);
          expect(report.count).toBe(1);
        }
        const before = loadFixture(BASE_FIXTURES[format].dirty);
        const result = evaluateSanitizeResult(before, after);
        expect(result.passed).toBe(false);
        expect(result.markersCleared).toBe(false);
        expect(result.afterMarkerCount).toBe(1);
        expect(result.reasons).toContain("markers-remaining");
      });
    }
  }

  it("clean copies without any EXIF block still report 0 (control)", () => {
    for (const format of ["jpeg", "png", "webp", "gif"] as const) {
      const report = inspectImageMarkers(loadFixture(BASE_FIXTURES[format].clean), { structuralOnly: true });
      expect(report.count, format).toBe(0);
    }
  });
});

describe("other metadata blocks are markers; color profiles are the named allow-list (#7344 M1)", () => {
  const kinds = (b: Uint8Array): string[] => inspectImageMarkers(b, { structuralOnly: true }).hits.map((h) => h.kind);

  it("allow-list names the residuals the rule permits", () => {
    expect(ALLOWED_RESIDUAL_COLOR_AND_STRUCTURE.jpeg).toContain("APP2 ICC_PROFILE");
    expect(ALLOWED_RESIDUAL_COLOR_AND_STRUCTURE.png).toContain("iCCP");
    expect(ALLOWED_RESIDUAL_COLOR_AND_STRUCTURE.webp).toContain("ICCP");
    expect(ALLOWED_RESIDUAL_COLOR_AND_STRUCTURE.gif).toContain("ICCRGBG1012");
  });

  it("ICC color profiles (allow-listed) add no marker", () => {
    const icc = enc("synthetic-icc-bytes");
    const jpg = loadFixture(BASE_FIXTURES.jpeg.clean);
    expect(kinds(injectJpeg(jpg, jpegSegment(0xe2, concat(enc("ICC_PROFILE\0"), Uint8Array.of(1, 1), icc))))).toEqual([]);
    const png = loadFixture(BASE_FIXTURES.png.clean);
    expect(kinds(injectPng(png, pngChunk("iCCP", concat(enc("icc"), Uint8Array.of(0, 0), icc))))).toEqual([]);
    const webp = loadFixture(BASE_FIXTURES.webp.clean);
    expect(kinds(injectWebp(webp, webpChunk("ICCP", icc)))).toEqual([]);
    const gif = loadFixture(BASE_FIXTURES.gif.clean);
    expect(kinds(injectGif(gif, gifAppExt("ICCRGBG1012", icc)))).toEqual([]);
  });

  it("JPEG: APP1 XMP / APP13 / COM / other APPn / non-ICC APP2 are markers", () => {
    const jpg = loadFixture(BASE_FIXTURES.jpeg.clean);
    const xmp = concat(enc("http://ns.adobe.com/xap/1.0/\0"), enc("<x:xmpmeta/>"));
    expect(kinds(injectJpeg(jpg, jpegSegment(0xe1, xmp)))).toEqual(["xmp"]);
    expect(kinds(injectJpeg(jpg, jpegSegment(0xe1, enc("http://ns.adobe.com/xmp/extension/\0abc"))))).toEqual(["xmp"]);
    expect(kinds(injectJpeg(jpg, jpegSegment(0xe1, enc("NotExifNotXmp"))))).toEqual(["other-metadata"]);
    expect(kinds(injectJpeg(jpg, jpegSegment(0xed, enc("Photoshop 3.0\0"))))).toEqual(["other-metadata"]);
    expect(kinds(injectJpeg(jpg, jpegSegment(0xfe, enc("hello"))))).toEqual(["other-metadata"]);
    expect(kinds(injectJpeg(jpg, jpegSegment(0xfe, new Uint8Array(0))))).toEqual(["other-metadata"]);
    expect(kinds(injectJpeg(jpg, jpegSegment(0xe5, enc("junk"))))).toEqual(["other-metadata"]);
    expect(kinds(injectJpeg(jpg, jpegSegment(0xe2, enc("MPF\0junk"))))).toEqual(["other-metadata"]);
  });

  it("PNG: iTXt XMP / tEXt / zTXt / tIME are markers", () => {
    const png = loadFixture(BASE_FIXTURES.png.clean);
    expect(kinds(injectPng(png, pngChunk("iTXt", enc("XML:com.adobe.xmp\0\0\0\0\0data"))))).toEqual(["xmp"]);
    expect(kinds(injectPng(png, pngChunk("tEXt", enc("Comment\0hi"))))).toEqual(["other-metadata"]);
    expect(kinds(injectPng(png, pngChunk("zTXt", enc("Comment\0\0xx"))))).toEqual(["other-metadata"]);
    expect(kinds(injectPng(png, pngChunk("tIME", Uint8Array.of(0x07, 0xe4, 1, 2, 3, 4, 5))))).toEqual(["other-metadata"]);
  });

  it("WebP: XMP chunk and unknown chunks are markers", () => {
    const webp = loadFixture(BASE_FIXTURES.webp.clean);
    expect(kinds(injectWebp(webp, webpChunk("XMP ", enc("<x:xmpmeta/>"))))).toEqual(["xmp"]);
    expect(kinds(injectWebp(webp, webpChunk("ABCD", enc("zzzz"))))).toEqual(["other-metadata"]);
  });

  it("GIF: comment (even empty), XMP and unknown application extensions are markers", () => {
    const gif = loadFixture(BASE_FIXTURES.gif.clean);
    expect(kinds(injectGif(gif, gifComment("hi")))).toEqual(["other-metadata"]);
    expect(kinds(injectGif(gif, gifComment("")))).toEqual(["other-metadata"]);
    expect(kinds(injectGif(gif, gifAppExt("XMP DataXMP", enc("<x:xmpmeta/>"))))).toEqual(["xmp"]);
    expect(kinds(injectGif(gif, gifAppExt("SYNTHAPP1.0", enc("abc"))))).toEqual(["other-metadata"]);
  });
});

describe("structural parser alone catches markers without fixture strings (#7344 M2)", () => {
  it("every fixture keeps its planted count/kinds with the string fallback scan off", () => {
    for (const entry of manifest.fixtures) {
      const report = inspectImageMarkers(loadFixture(entry.file), { structuralOnly: true });
      expect(report.hits.map((h) => h.kind).sort(), `${entry.file} structural kinds`).toEqual(
        [...entry.plantedMarkers].sort(),
      );
    }
  });

  it("arbitrary device name in EXIF Make/Model is found structurally (jpeg/png/webp)", () => {
    const tiff = buildTiff([{ tag: 0x010f, ascii: "ZyxMake" }, { tag: 0x0110, ascii: "ZyxModel" }]);
    for (const format of ["jpeg", "png", "webp"] as const) {
      const report = inspectImageMarkers(withExif(format, tiff), { structuralOnly: true });
      expect(report.hits.map((h) => h.kind), format).toEqual(["device-name"]);
    }
  });

  it("GPS pointer without any fixture string is found structurally", () => {
    const tiff = buildTiff([{ tag: 0x8825, long: 26 }]);
    for (const format of ["jpeg", "png", "webp"] as const) {
      const report = inspectImageMarkers(withExif(format, tiff), { structuralOnly: true });
      expect(report.hits.map((h) => h.kind), format).toEqual(["exif-gps"]);
    }
  });

  it("arbitrary trailing bytes after the end marker are found structurally (every format)", () => {
    const tail = Uint8Array.of(1, 2, 3, 4, 5);
    for (const format of ["jpeg", "png", "gif"] as const) {
      const report = inspectImageMarkers(concat(loadFixture(BASE_FIXTURES[format].clean), tail), {
        structuralOnly: true,
      });
      expect(report.hits.map((h) => h.kind), format).toEqual(["trailing-bytes"]);
    }
    const webp = concat(loadFixture(BASE_FIXTURES.webp.clean), tail); // RIFF 크기는 그대로 → 꼬리
    expect(inspectImageMarkers(webp, { structuralOnly: true }).hits.map((h) => h.kind)).toEqual(["trailing-bytes"]);
  });
});

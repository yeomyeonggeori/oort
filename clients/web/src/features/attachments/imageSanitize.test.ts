import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  evaluateSanitizeResult,
  inspectImageMarkers,
  parseImageBinaryInfo,
} from "@momo/core/features/attachments/imageSanitizeInspect";
import { sanitizeImageFile } from "./imageSanitize";

const FIXTURES_DIR = resolve(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../../../../packages/momo-core/src/features/attachments/__fixtures__/image-sanitize",
);

function loadFixtureBytes(relativePath: string): Uint8Array {
  return new Uint8Array(readFileSync(resolve(FIXTURES_DIR, relativePath)));
}

function makeFile(bytes: Uint8Array, name: string, type: string): File {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new File([copy], name, { type });
}

/** JPEG SOS 엔트로피 스캔 바이트를 추출해 화소 무손실 여부를 비교한다. */
function extractJpegSosPayloads(bytes: Uint8Array): Uint8Array[] {
  const scans: Uint8Array[] = [];
  let pos = 2;
  while (pos < bytes.length) {
    if (bytes[pos] !== 0xff) break;
    while (pos < bytes.length && bytes[pos] === 0xff) pos++;
    if (pos >= bytes.length) break;
    const marker = bytes[pos++]!;
    if (marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xd8) continue;
    const segLen = (bytes[pos]! << 8) | bytes[pos + 1]!;
    pos += segLen;
    if (marker === 0xda) {
      const start = pos;
      while (pos < bytes.length - 1) {
        const ff = bytes.indexOf(0xff, pos);
        if (ff === -1 || ff >= bytes.length - 1) break;
        const next = bytes[ff + 1]!;
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          pos = ff + 2;
          continue;
        }
        if (next === 0xff) {
          pos = ff + 1;
          continue;
        }
        pos = ff;
        break;
      }
      scans.push(bytes.subarray(start, pos));
    }
  }
  return scans;
}

/** PNG IDAT 청크 페이로드를 모두 추출해 화소 무손실 여부를 비교한다. */
function extractPngIdatChunks(bytes: Uint8Array): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  let pos = 8;
  while (pos + 12 <= bytes.length) {
    const length =
      ((bytes[pos]! << 24) |
        (bytes[pos + 1]! << 16) |
        (bytes[pos + 2]! << 8) |
        bytes[pos + 3]!) >>>
      0;
    const type = String.fromCharCode(
      bytes[pos + 4]!,
      bytes[pos + 5]!,
      bytes[pos + 6]!,
      bytes[pos + 7]!,
    );
    if (type === "IDAT") {
      chunks.push(bytes.subarray(pos + 8, pos + 8 + length));
    }
    pos += 12 + length;
    if (type === "IEND") break;
  }
  return chunks;
}

/** WebP 이미지·프레임 청크(VP8 / VP8L / ANMF) 페이로드를 추출한다. */
function extractWebpImageChunks(bytes: Uint8Array): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  const riffSize =
    (bytes[4]! | (bytes[5]! << 8) | (bytes[6]! << 16) | (bytes[7]! << 24)) >>> 0;
  const riffEnd = Math.min(bytes.length, 8 + riffSize);
  let pos = 12;
  while (pos + 8 <= riffEnd) {
    const fourcc = String.fromCharCode(
      bytes[pos]!,
      bytes[pos + 1]!,
      bytes[pos + 2]!,
      bytes[pos + 3]!,
    );
    const size =
      (bytes[pos + 4]! |
        (bytes[pos + 5]! << 8) |
        (bytes[pos + 6]! << 16) |
        (bytes[pos + 7]! << 24)) >>>
      0;
    if (fourcc === "VP8 " || fourcc === "VP8L" || fourcc === "ANMF") {
      chunks.push(bytes.subarray(pos + 8, pos + 8 + size));
    }
    pos += 8 + size + (size & 1);
  }
  return chunks;
}

/** 4000×3000(12MP) SOF0 헤더와 큰 엔트로피 페이로드 + GPS/XMP/꼬리 표지를 가진 합성 JPEG를 만든다. */
function buildSynthetic12MpJpegWithMetadata(): Uint8Array {
  const base = loadFixtureBytes("photo-gps-meta.jpg");
  // 기존 photo-gps-meta.jpg의 SOF0 치수를 4000x3000으로 바꾸고, SOS 데이터를 약 30MB(12MP 실사진 크기)로 확장한다.
  // 0xFF 0x00 byte-stuffing을 섞어 실제 스캔 패턴을 재현한다.
  const paddedScanSize = 30_000_000;
  const extraScan = new Uint8Array(paddedScanSize);
  for (let i = 0; i < extraScan.length - 1; i += 2) {
    if (i % 256 === 0) {
      extraScan[i] = 0xff;
      extraScan[i + 1] = 0x00; // stuffed 0xFF
    } else {
      extraScan[i] = (i * 31) & 0xfe; // non-0xFF
      extraScan[i + 1] = 0x55;
    }
  }

  // base에서 EOI 위치와 SOF0 위치를 찾아 재조립
  let sofPos = -1;
  let eoiPos = -1;
  let pos = 2;
  while (pos < base.length) {
    if (base[pos] !== 0xff) break;
    while (pos < base.length && base[pos] === 0xff) pos++;
    const marker = base[pos++]!;
    if (marker === 0xd9) {
      eoiPos = pos - 2;
      break;
    }
    const segLen = (base[pos]! << 8) | base[pos + 1]!;
    if (marker === 0xc0) {
      sofPos = pos + 2;
    }
    pos += segLen;
    if (marker === 0xda) {
      while (pos < base.length - 1) {
        if (base[pos] === 0xff && base[pos + 1] !== 0x00) break;
        pos++;
      }
    }
  }
  if (sofPos === -1 || eoiPos === -1) {
    throw new Error("failed to locate SOF0/EOI in fixture");
  }

  const head = base.slice(0, eoiPos);
  // SOF0: precision(1) + height(2) + width(2) -> 3000 x 4000 (12MP)
  head[sofPos + 1] = (3000 >> 8) & 0xff;
  head[sofPos + 2] = 3000 & 0xff;
  head[sofPos + 3] = (4000 >> 8) & 0xff;
  head[sofPos + 4] = 4000 & 0xff;
  const tail = base.slice(eoiPos); // EOI + trailing bytes

  const out = new Uint8Array(head.length + extraScan.length + tail.length);
  out.set(head, 0);
  out.set(extraScan, head.length);
  out.set(tail, head.length + extraScan.length);
  return out;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("sanitizeImageFile (#7345)", () => {
  it.each([
    ["photo-gps-meta.jpg", "image/jpeg", 1],
    ["photo-gps-meta.png", "image/png", 1],
    ["photo-gps-meta.webp", "image/webp", 1],
    ["anim-gps-meta.webp", "image/webp", 3],
    ["anim-gps-meta.gif", "image/gif", 3],
    ["text-fixed-copy.png", "image/png", 1],
  ] as const)(
    "strips all markers from %s and passes core evaluateSanitizeResult",
    async (fixtureName, mime, expectedFrames) => {
      const beforeBytes = loadFixtureBytes(fixtureName);
      expect(inspectImageMarkers(beforeBytes).count).toBeGreaterThan(0);

      const result = await sanitizeImageFile(makeFile(beforeBytes, fixtureName, mime));
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.changed).toBe(true);
      expect(result.file.type).toBe(mime);

      const afterBytes = new Uint8Array(await result.file.arrayBuffer());
      expect(inspectImageMarkers(afterBytes).count).toBe(0);

      const evaluation = evaluateSanitizeResult(beforeBytes, afterBytes);
      expect(evaluation.passed).toBe(true);
      expect(evaluation.reasons).toEqual([]);
      expect(evaluation.afterFrameCount).toBe(expectedFrames);
    },
  );

  it("preserves pixel bytes identically for lossless-strippable formats (JPEG SOS, PNG IDAT, WebP VP8/ANMF)", async () => {
    // JPEG
    const jpegBefore = loadFixtureBytes("photo-gps-meta.jpg");
    const jpegRes = await sanitizeImageFile(makeFile(jpegBefore, "photo.jpg", "image/jpeg"));
    expect(jpegRes.ok).toBe(true);
    if (!jpegRes.ok) return;
    const jpegAfter = new Uint8Array(await jpegRes.file.arrayBuffer());
    expect(extractJpegSosPayloads(jpegAfter)).toEqual(extractJpegSosPayloads(jpegBefore));

    // PNG
    const pngBefore = loadFixtureBytes("photo-gps-meta.png");
    const pngRes = await sanitizeImageFile(makeFile(pngBefore, "photo.png", "image/png"));
    expect(pngRes.ok).toBe(true);
    if (!pngRes.ok) return;
    const pngAfter = new Uint8Array(await pngRes.file.arrayBuffer());
    expect(extractPngIdatChunks(pngAfter)).toEqual(extractPngIdatChunks(pngBefore));

    // Static WebP & Animated WebP
    for (const name of ["photo-gps-meta.webp", "anim-gps-meta.webp"] as const) {
      const webpBefore = loadFixtureBytes(name);
      const webpRes = await sanitizeImageFile(makeFile(webpBefore, name, "image/webp"));
      expect(webpRes.ok).toBe(true);
      if (!webpRes.ok) return;
      const webpAfter = new Uint8Array(await webpRes.file.arrayBuffer());
      expect(extractWebpImageChunks(webpAfter)).toEqual(extractWebpImageChunks(webpBefore));
    }
  });

  it("cleans HEIC items without changing the format", async () => {
    const heicBytes = loadFixtureBytes("photo-gps-meta.heic");
    const original = makeFile(heicBytes, "photo.heic", "image/heic");
    const result = await sanitizeImageFile(original);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.action).toBe("sanitize");
    expect(result.file.type).toBe("image/heic");
    const outBytes = new Uint8Array(await result.file.arrayBuffer());
    expect(inspectImageMarkers(outBytes).count).toBe(0);
    expect(parseImageBinaryInfo(outBytes).valid).toBe(true);
  });

  it("leaves non-image files untouched as pass-through", async () => {
    const textBytes = new TextEncoder().encode("plain text log");
    const original = makeFile(textBytes, "notes.txt", "text/plain");
    const result = await sanitizeImageFile(original);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.action).toBe("pass-through");
    expect(result.changed).toBe(false);
    expect(result.file).toBe(original);
  });

  it("sanitizes a JPEG even when the browser provided an empty MIME type", async () => {
    const beforeBytes = loadFixtureBytes("photo-gps-meta.jpg");
    const result = await sanitizeImageFile(makeFile(beforeBytes, "camera_photo", ""));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.changed).toBe(true);
    expect(result.file.type).toBe("image/jpeg");
    const afterBytes = new Uint8Array(await result.file.arrayBuffer());
    expect(inspectImageMarkers(afterBytes).count).toBe(0);
  });

  it("rejects corrupt images and never falls back to original bytes", async () => {
    const corruptBytes = loadFixtureBytes("corrupt.jpg");
    const corruptRes = await sanitizeImageFile(makeFile(corruptBytes, "corrupt.jpg", "image/jpeg"));
    expect(corruptRes.ok).toBe(false);

    const emptyPng = await sanitizeImageFile(makeFile(new Uint8Array(0), "empty.png", "image/png"));
    expect(emptyPng.ok).toBe(false);

    const fakeWebp = await sanitizeImageFile(
      makeFile(new TextEncoder().encode("not a webp"), "fake.webp", "image/webp"),
    );
    expect(fakeWebp.ok).toBe(false);
  });

  it("retains orientation 6 and the exact scan without a canvas", async () => {
    const before = loadFixtureBytes("portrait-orientation-6.jpg");
    vi.stubGlobal("createImageBitmap", undefined);
    const result = await sanitizeImageFile(makeFile(before, "portrait.jpg", "image/jpeg"));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const after = new Uint8Array(await result.file.arrayBuffer());
    expect(extractJpegSosPayloads(after)).toEqual(extractJpegSosPayloads(before));
    expect(evaluateSanitizeResult(before, after)).toMatchObject({
      passed: true, afterOrientation: 6, afterDisplay: { width: 16, height: 24 },
    });
  });

  it.each([
    ["document.pdf", "application/pdf", "%PDF-1.7"],
    ["archive.zip", "application/zip", "PK\x03\x04"],
    ["video.mp4", "video/mp4", "\0\0\0\x18ftypmp42\0\0\0\0isommp42"],
  ])("leaves %s and its contents alone", async (name, type, prefix) => {
    const file = new File([prefix, loadFixtureBytes("photo-gps-meta.jpg") as Uint8Array<ArrayBuffer>], name, { type });
    const result = await sanitizeImageFile(file);
    expect(result.ok && result.file).toBe(file);
  });

  it("redraws an unsupported still when available and reports an unavailable decoder", async () => {
    const file = new File(["BM"], "test.bmp", { type: "image/bmp" });
    vi.stubGlobal("createImageBitmap", undefined);
    expect(await sanitizeImageFile(file)).toMatchObject({ ok: true, unsupported: true, changed: false });
    const close = vi.fn();
    const drawImage = vi.fn();
    const bytes = loadFixtureBytes("clean/photo-clean.png") as Uint8Array<ArrayBuffer>;
    vi.stubGlobal("createImageBitmap", async () => ({ width: 24, height: 16, close }));
    vi.stubGlobal("document", { createElement: () => ({
      getContext: () => ({ drawImage }),
      toBlob: (done: (b: Blob) => void) => done(new Blob([bytes], { type: "image/png" })),
    }) });
    const result = await sanitizeImageFile(file);
    expect(drawImage).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(result.ok && result.file.name).toBe("test.png");
    if (result.ok) expect(new Uint8Array(await result.file.arrayBuffer())).toEqual(bytes);
  });

  it("sanitizes a 30MB 12MP JPEG well within 1 second", async () => {
    const bigJpeg = buildSynthetic12MpJpegWithMetadata();
    const beforeInfo = parseImageBinaryInfo(bigJpeg);
    expect(beforeInfo.valid).toBe(true);
    expect(beforeInfo.rawWidth).toBe(4000);
    expect(beforeInfo.rawHeight).toBe(3000);
    expect(inspectImageMarkers(bigJpeg).count).toBeGreaterThan(0);

    const start = performance.now();
    const result = await sanitizeImageFile(makeFile(bigJpeg, "12mp.jpg", "image/jpeg"));
    const elapsedMs = performance.now() - start;

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(elapsedMs).toBeLessThan(1000);

    const afterBytes = new Uint8Array(await result.file.arrayBuffer());
    expect(inspectImageMarkers(afterBytes).count).toBe(0);
    const afterInfo = parseImageBinaryInfo(afterBytes);
    expect(afterInfo.valid).toBe(true);
    expect(afterInfo.rawWidth).toBe(4000);
    expect(afterInfo.rawHeight).toBe(3000);
  });
});

import {
  evaluateSanitizeResult,
  inspectImageMarkers,
  parseImageBinaryInfo,
} from "@momo/core/features/attachments/imageSanitizeInspect";
import {
  addFiles,
  draftFile,
  readSurface,
  resetAttachmentDraftsForTest,
  surfaceKey,
} from "../src/features/attachments/draftStore";
import { sanitizeImageFile } from "../src/features/attachments/imageSanitize";
import { decodeDisplayBitmap } from "../src/features/attachments/imageDimensions";

declare global {
  interface Window {
    __imageSanitizeGate: {
      reset: () => void;
      uploadFixture: (params: {
        name: string;
        mime: string;
        bytes: number[];
      }) => Promise<{
        status: string;
        issue?: string;
        attachmentId?: string;
        draftFileBytesLength?: number;
        thumbnailOk: boolean;
      }>;
      sanitizeOnly: (params: {
        name: string;
        mime: string;
        bytes: number[];
      }) => Promise<{
        ok: boolean;
        elapsedMs: number;
        longTasks: number[];
        afterBytesLength: number;
        afterMarkers: number;
        afterWidth: number;
        afterHeight: number;
      }>;
      evaluateBytes: (before: number[], after: number[]) => {
        passed: boolean;
        reasons: readonly string[];
        afterMarkerCount: number;
        afterFrameCount: number;
        orientationCorrect: boolean;
        afterDisplay: { width: number; height: number };
      };
      inspectBytes: (bytes: number[]) => {
        count: number;
        format: string;
        valid: boolean;
        rawWidth: number;
        rawHeight: number;
        frameCount: number;
        exifOrientation: number | null;
      };
      benchmarkJpeg: (metadataPrefix: number[], trailing: number[], large?: boolean) => Promise<{
        ok: boolean;
        beforeBytesLength: number;
        afterBytesLength: number;
        beforeMarkers: number;
        afterMarkers: number;
        afterWidth: number;
        afterHeight: number;
        elapsedMs: number;
        longTasks: number[];
      }>;
    };
  }
}

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000002";
const KEY = surfaceKey(WS, CH);
const TARGET = { workspaceId: WS, channelId: CH };

async function waitForTerminalStatus(localId: string, timeoutMs = 15_000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const draft = readSurface(KEY).drafts.find((d) => d.localId === localId);
    if (draft && (draft.status === "uploaded" || draft.status === "failed")) {
      return draft;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for draft ${localId}`);
}

window.__imageSanitizeGate = {
  reset() {
    resetAttachmentDraftsForTest();
  },

  async uploadFixture({ name, mime, bytes }) {
    resetAttachmentDraftsForTest();
    const u8 = new Uint8Array(bytes);
    const file = new File([u8], name, { type: mime });
    addFiles(KEY, TARGET, [file]);
    const initial = readSurface(KEY).drafts[0];
    if (!initial) throw new Error("No draft created");

    const finalDraft = await waitForTerminalStatus(initial.localId);
    const storedFile = draftFile(initial.localId);
    let thumbnailOk = false;
    if (storedFile && finalDraft.status === "uploaded" && mime !== "image/heic") {
      try {
        const bmp = await decodeDisplayBitmap(storedFile);
        thumbnailOk = bmp.width > 0 && bmp.height > 0;
        bmp.close();
      } catch {
        thumbnailOk = false;
      }
    }

    return {
      status: finalDraft.status,
      issue: finalDraft.issue,
      attachmentId: finalDraft.attachmentId,
      draftFileBytesLength: storedFile?.size,
      thumbnailOk,
    };
  },

  async sanitizeOnly({ name, mime, bytes }) {
    const u8 = new Uint8Array(bytes);
    const file = new File([u8], name, { type: mime });

    const longTasks: number[] = [];
    let observer: PerformanceObserver | null = null;
    if (typeof PerformanceObserver !== "undefined") {
      try {
        observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (entry.duration > 50) {
              longTasks.push(Math.round(entry.duration * 10) / 10);
            }
          }
        });
        observer.observe({ type: "longtask", buffered: false });
      } catch {
        observer = null;
      }
    }

    const start = performance.now();
    const res = await sanitizeImageFile(file);
    const elapsedMs = Math.round((performance.now() - start) * 10) / 10;

    // Give PerformanceObserver one macrotask to flush any pending longtask entries
    await new Promise((r) => setTimeout(r, 30));
    observer?.disconnect();

    if (!res.ok) {
      return {
        ok: false,
        elapsedMs,
        longTasks,
        afterBytesLength: 0,
        afterMarkers: -1,
        afterWidth: 0,
        afterHeight: 0,
      };
    }

    const afterBytes = new Uint8Array(await res.file.arrayBuffer());
    const markers = inspectImageMarkers(afterBytes);
    const info = parseImageBinaryInfo(afterBytes);
    return {
      ok: true,
      elapsedMs,
      longTasks,
      afterBytesLength: afterBytes.byteLength,
      afterMarkers: markers.count,
      afterWidth: info.rawWidth,
      afterHeight: info.rawHeight,
    };
  },

  evaluateBytes(before, after) {
    const res = evaluateSanitizeResult(new Uint8Array(before), new Uint8Array(after));
    return {
      passed: res.passed,
      reasons: res.reasons,
      afterMarkerCount: res.afterMarkerCount,
      afterFrameCount: res.afterFrameCount,
      orientationCorrect: res.orientationBaked || res.orientationPreserved,
      afterDisplay: res.afterDisplay,
    };
  },

  inspectBytes(bytes) {
    const u8 = new Uint8Array(bytes);
    const report = inspectImageMarkers(u8);
    const info = parseImageBinaryInfo(u8);
    return {
      count: report.count,
      format: info.format,
      valid: info.valid,
      rawWidth: info.rawWidth,
      rawHeight: info.rawHeight,
      frameCount: info.frameCount,
      exifOrientation: info.exifOrientation,
    };
  },

  async benchmarkJpeg(metadataSegments, trailing, large = false) {
    const canvas = document.createElement("canvas");
    canvas.width = large ? 6000 : 4000;
    canvas.height = large ? 4000 : 3000;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("2d context unavailable");
    // Draw a realistic multi-megabyte 12MP photo texture using a tiled noisy pattern
    const tile = document.createElement("canvas");
    tile.width = 256;
    tile.height = 256;
    const tctx = tile.getContext("2d");
    if (!tctx) throw new Error("tile 2d context unavailable");
    const imgData = tctx.createImageData(256, 256);
    let seed = 0x12345678;
    for (let i = 0; i < imgData.data.length; i += 4) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      imgData.data[i] = (seed >>> 24) & 0xff;
      imgData.data[i + 1] = (seed >>> 16) & 0xff;
      imgData.data[i + 2] = (seed >>> 8) & 0xff;
      imgData.data[i + 3] = 255;
    }
    tctx.putImageData(imgData, 0, 0);
    const pattern = ctx.createPattern(tile, "repeat");
    if (pattern) {
      ctx.fillStyle = pattern;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("toBlob null"))), "image/jpeg", large ? 1 : 0.78);
    });
    canvas.width = canvas.height = 0;
    const clean = new Uint8Array(await blob.arrayBuffer());
    const out = new Uint8Array(2 + metadataSegments.length + (clean.length - 2) + trailing.length);
    out.set(clean.subarray(0, 2), 0);
    out.set(metadataSegments, 2);
    out.set(clean.subarray(2), 2 + metadataSegments.length);
    out.set(trailing, 2 + metadataSegments.length + (clean.length - 2));

    const beforeMarkers = inspectImageMarkers(out).count;
    // Settle before starting PerformanceObserver so canvas creation is excluded
    await new Promise((r) => setTimeout(r, 50));

    const file = new File([out], "12mp-photo.jpg", { type: "image/jpeg" });
    const longTasks: number[] = [];
    let observer: PerformanceObserver | null = null;
    if (typeof PerformanceObserver !== "undefined") {
      try {
        observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (entry.duration > 50) {
              longTasks.push(Math.round(entry.duration * 10) / 10);
            }
          }
        });
        observer.observe({ type: "longtask", buffered: false });
      } catch {
        observer = null;
      }
    }

    const start = performance.now();
    const res = await sanitizeImageFile(file);
    const elapsedMs = Math.round((performance.now() - start) * 10) / 10;
    await new Promise((r) => setTimeout(r, 30));
    observer?.disconnect();

    if (!res.ok) {
      return {
        ok: false,
        beforeBytesLength: out.byteLength,
        afterBytesLength: 0,
        beforeMarkers,
        afterMarkers: -1,
        afterWidth: 0,
        afterHeight: 0,
        elapsedMs,
        longTasks,
      };
    }

    const afterBytes = new Uint8Array(await res.file.arrayBuffer());
    const afterMarkers = inspectImageMarkers(afterBytes).count;
    const afterInfo = parseImageBinaryInfo(afterBytes);
    return {
      ok: true,
      beforeBytesLength: out.byteLength,
      afterBytesLength: afterBytes.byteLength,
      beforeMarkers,
      afterMarkers,
      afterWidth: afterInfo.rawWidth,
      afterHeight: afterInfo.rawHeight,
      elapsedMs,
      longTasks,
    };
  },
};

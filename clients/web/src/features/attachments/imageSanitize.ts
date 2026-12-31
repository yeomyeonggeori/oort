import { evaluateSanitizeResult } from "@momo/core/features/attachments/imageSanitizeInspect";
import { photoMime, cleanPhotoBytes } from "./imageSanitizeBinary";

export type SanitizeImageResult =
  | { ok: true; file: File; changed: boolean; action: "pass-through" | "sanitize" | "sanitize-keep-frames";
      unsupported?: boolean }
  | { ok: false; reason: "read-failed" | "corrupt-image" | "strip-failed" | "verification-failed" };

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


// Only unsupported still images may take this path. Use lossless PNG, never a
// single-frame canvas for sequences. The existing file card remains the last resort.
async function unsupported(file: File, sequence: boolean): Promise<SanitizeImageResult> {
  if (!sequence && typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
      try {
        const canvas = document.createElement("canvas");
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const context = canvas.getContext("2d");
        if (context) {
          context.drawImage(bitmap, 0, 0);
          const png = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/png"));
          if (png && png.size && png.type === "image/png") {
            const name = file.name.replace(/\.[^.]+$/, "") + ".png";
            return { ok: true, changed: true, action: "sanitize",
              file: new File([png], name, { type: png.type, lastModified: file.lastModified }) };
          }
        }
      } finally {
        bitmap.close();
      }
    } catch {
      // No decoder for this layout on this platform.
    }
  }
  return { ok: true, file, changed: false, action: "pass-through", unsupported: true };
}

export async function sanitizeImageFile(file: File): Promise<SanitizeImageResult> {
  try {
    const mime = file.type.toLowerCase().split(";")[0];
    const hinted = /^image\/(jpe?g|png|webp|gif|heic|heif|avif)(-sequence)?$/.test(mime)
      || /\.(jpe?g|png|webp|gif|heic|heif|avif)$/i.test(file.name);
    if (!hinted && typeof file.slice !== "function") {
      return { ok: true, file, changed: false, action: "pass-through" };
    }
    const head = await readBlobBytes(file.slice(0, 256));
    if (!head) return { ok: false, reason: "read-failed" };
    const type = photoMime(head);
    if (!type) {
      if (hinted) return { ok: false, reason: "corrupt-image" };
      if (/^image\/(bmp|x-ms-bmp|tiff|jxl)$/.test(mime)) return unsupported(file, mime === "image/jxl");
      return { ok: true, file, changed: false, action: "pass-through" };
    }
    const before = await readBlobBytes(file);
    if (!before) return { ok: false, reason: "read-failed" };
    await yieldToMain();
    const cleaned = cleanPhotoBytes(before);
    if (!cleaned.ok) {
      if (cleaned.reason === "unsupported") return unsupported(file, cleaned.sequence);
      return { ok: false, reason: "strip-failed" };
    }
    const after = cleaned.bytes;
    await yieldToMain();
    // HEIF item offsets and data bounds are checked in the container reader.
    const itemBased = /^image\/(heic|heif|avif)$/.test(type);
    const check = itemBased ? null : evaluateSanitizeResult(before, after, { structuralOnly: true });
    if (check && !check.passed) return { ok: false, reason: "verification-failed" };
    if (after.length > 2_000_000) await yieldToMain();
    const action = check && check.afterFrameCount > 1 ? "sanitize-keep-frames" : "sanitize";
    const output = new File([after as Uint8Array<ArrayBuffer>], file.name, { type, lastModified: file.lastModified });
    return { ok: true, file: output, changed: true, action };
  } catch {
    return { ok: false, reason: "read-failed" };
  }
}

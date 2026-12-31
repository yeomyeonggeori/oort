import type { SanitizeImageResult } from "./imageSanitize";

let sanitize: ((file: File) => Promise<SanitizeImageResult>) | null = null;

/** 첨부할 때만 불러온다. 로드에 실패하면 원본을 전송하지 않는다. */
export async function sanitizeImageFile(file: File): Promise<SanitizeImageResult> {
  if (sanitize === null) {
    try {
      sanitize = (await import("./imageSanitize")).sanitizeImageFile;
    } catch {
      return { ok: false, reason: "read-failed" };
    }
  }
  return sanitize(file);
}

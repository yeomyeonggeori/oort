import type { SanitizeImageResult } from "./imageSanitize";

let sanitize: ((file: File) => Promise<SanitizeImageResult>) | null = null;

/**
 * 사진 정리(`imageSanitize.ts`)로 가는 문. 첨부 목록과 이모티콘은 로그아웃이 비워야 해서 로그인 화면의 묶음에 있지만, 사진을 고치는 일은 셸
 * 안에서만 하므로 정리하는 코드는 셸과 함께 온다(#8029, `AttachmentTray`가 붙잡는다). 그래도 받지 못했으면 정리하지 못한 것이다: 원본을
 * 보내지 않는다.
 */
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

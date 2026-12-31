import type { SanitizeImageResult } from "./imageSanitize";

// 첨부 단추에서 미리 받고, 붙여넣기나 드롭은 바로 요청한다. 실패한 요청은 다음 시도에 남기지 않는다.
let pending: Promise<typeof import("./imageSanitize")> | undefined;
function load() {
  return pending ??= import("./imageSanitize").catch((error) => {
    pending = undefined;
    throw error;
  });
}

export const imageSanitizer = {
  async preload() {
    await load().catch(() => undefined);
  },
};

export async function sanitizeImageFile(file: File): Promise<SanitizeImageResult> {
  const module = await load().catch(() => null);
  // 정리할 수 없으면 원본도 보내지 않는다.
  return module ? module.sanitizeImageFile(file) : { ok: false, reason: "read-failed" };
}

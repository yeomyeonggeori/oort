import { readFileSync } from "node:fs";

/** 시험용: `sw.js`의 빈자리를 채운 워커. 배포 때는 `vite.config.ts`의 `momoServiceWorker`가 채운다. */
export function serviceWorkerSource(shell: string[] = ["/index.html"]): string {
  return readFileSync(new URL("./sw.js", import.meta.url), "utf8")
    .replace("__MOMO_BUILD_ID__", "test")
    .replace("__MOMO_SHELL_ASSETS__", JSON.stringify(shell))
    .replace("__MOMO_LOCALE_ASSETS__", "{}");
}

import { flushBeforeRelaunch } from "@/features/updates/relaunchFlush";

// 거절된 묶음을 새 문서에서 다시 받는 한 길 (#8029, #4915).
//
// 브라우저는 실패한 `import()`를 문서가 살아 있는 동안 기억하므로 다시 받으려면 새 문서가 필요하다. WebKit(사파리 · 아이폰 홈 화면
// 앱)은 거기서 더 나가, `<link rel="modulepreload">`로 부르다 실패한 묶음을 **새 문서에서도** 네트워크에 묻지 않고 실패로
// 돌려준다(2026-12-22 WebKit 실측: 새로고침 뒤 요청 0번). Vite가 따로 받는 화면마다 그 링크를 만들므로, 새 문서로 가기 전에 실패한
// 주소를 `cache: "reload"`로 한 번 받아 그 기억을 덮는다. 크로미움에는 필요 없지만 해롭지 않다.

const refused = new Set<string>();

const preloads = () => [...document.querySelectorAll<HTMLLinkElement>('link[rel="modulepreload"]')].map((link) => link.href);

/**
 * 묶음 하나를 부르고, 거절되면 그 부름이 만든 링크의 주소를 적어 둔다. 링크의 `error` 사건으로는 모자라다: 배포가 바뀌는
 * 사이에는 없는 묶음 자리에 문서(200, HTML)가 오고, 그때 링크는 실패를 알리지 않는다.
 */
export async function loadChunk<T>(load: () => Promise<T>): Promise<T> {
  const before = new Set(typeof document === "undefined" ? [] : preloads());
  const pending = load();
  const added = typeof document === "undefined" ? [] : preloads().filter((href) => !before.has(href));
  try {
    return await pending;
  } catch (error) {
    for (const href of added) refused.add(href);
    throw error;
  }
}

/** 서버가 답하면 새 문서로 간다. 답하지 않으면(오프라인) 지금 화면을 잃지 않게 그대로 두고 `false`를 돌려준다. */
export async function reloadForRefusedChunks(): Promise<boolean> {
  try {
    await fetch(import.meta.env.BASE_URL, { method: "HEAD", cache: "no-store" });
  } catch {
    return false;
  }
  await Promise.allSettled([...refused].map(async (href) => (await fetch(href, { cache: "reload" })).arrayBuffer()));
  // 스레드 입력창은 쓰던 답글을 메모리에만 들고 있다. 앱이 스스로 다시 시작할 때와 같은 신호로 지금 적어 두게 한다.
  flushBeforeRelaunch();
  window.location.reload();
  return true;
}

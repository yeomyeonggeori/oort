import { keyPlatformOf } from "@momo/core/features/workbench/keymap";
import { isIosWebKit } from "@/features/pwa/store";
import { isDesktop, openExternalUrl } from "@/lib/tauri";

/**
 * 맥에서 「ChatGPT 열기」가 가는 곳(#8092). 사람이 누른 때에만 열린다.
 *
 *   브라우저     ChatGPT 앱을 앞으로 부른다. OpenAI가 문서에 적은 링크 가운데 「추가」 단추가 있는 화면으로 가는 것이다(플러그인 목록을
 *                바로 여는 링크는 문서에 없다). 앱을 열지는 브라우저가 묻는다.
 *   데스크탑 셸  셸은 https만 밖으로 내보낸다(`opener.rs`). 그래서 같은 「추가」가 있는 ChatGPT의 웹 화면이다.
 */
export function chatgptHref(): string | null {
  if (isIosWebKit() || keyPlatformOf(navigator.platform || navigator.userAgent) !== "mac") return null;
  return isDesktop() ? "https://chatgpt.com/plugins" : "codex://skills";
}

/**
 * ChatGPT를 연다. 연결을 만든 뒤에 부르므로 누른 링크가 아니라 여기서 링크를 누른다: 앱을 여는 주소는 새 창으로 열면 빈 창이 남는다.
 * 브라우저가 묻는 창을 띄우는지, 앱이 실제로 열리는지는 화면이 알 수 없어 「ChatGPT 열기」가 곁에 남는다.
 */
export function openChatgpt(): void {
  const href = chatgptHref();
  if (href === null) return;
  if (isDesktop()) {
    void openExternalUrl(href);
    return;
  }
  const link = document.createElement("a");
  link.href = href;
  link.dataset.testid = "chatgpt-link";
  document.body.append(link);
  link.click();
  link.remove();
}

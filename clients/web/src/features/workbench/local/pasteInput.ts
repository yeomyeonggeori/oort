import { terminalPasteText } from "@momo/core/features/workbench/pasteText";

/**
 * 붙여넣기 다리 (#8091). 메뉴 · ⌘V · 가운데 단추가 모두 `paste` 사건으로 오고, 글은 여기 한 길로만 터미널에 간다.
 *
 * 한글 다리(hangulInput.ts)처럼 조상의 캡처 단계에서 xterm보다 먼저 받는다. 브라우저가 같은 글을 입력 칸에도 넣지 않게 막는다:
 * 입력 칸은 치는 글의 자리이고, xterm은 조합이 끝나면 그 칸에 남은 글을 보낸다. 묶음 표지를 두르고 맨 아래로 내리고 골라 둔 글을 푸는 일은
 * xterm의 `paste`가 한다. 그림만 든 클립보드는 빈 글이다(묶음 붙여넣기를 켠 프로그램은 빈 묶음을 받는다).
 */
export function attachPasteInput(host: HTMLElement, paste: (text: string) => void): () => void {
  const onPaste = (event: ClipboardEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (event.clipboardData) paste(terminalPasteText(event.clipboardData.getData("text/plain")));
  };
  host.addEventListener("paste", onPaste, true);
  return () => host.removeEventListener("paste", onPaste, true);
}

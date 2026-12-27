/**
 * 자리를 차지하는 스크롤바인가 (#8119).
 *
 * macOS는 마우스가 연결되어 있거나 「스크롤 막대 보기: 항상」이면 15~17px짜리 막대를 판마다 늘 세운다. 떠 있는
 * (overlay) 막대인지 묻는 CSS는 없으므로, 넘치는 상자 하나를 재어 루트에 표지를 찍는다. 모양은 `tokens.css`의
 * `:root[data-classic-scrollbars]` 한 곳이 진다. 맥 앱은 셸이 떠 있는 막대를 고르므로 표지가 서지 않는다.
 */
export const CLASSIC_SCROLLBARS_ATTRIBUTE = "data-classic-scrollbars";
/** 막대가 차지하는 폭(떠 있는 막대면 0). 목록 옆의 칸이 목록과 선을 맞출 때 읽는다: 입력칸(`composer-dock`, #8126 ⑤). */
export const SCROLLBAR_SIZE_VAR = "--scrollbar-size";

export function markClassicScrollbars(doc: Document = document): void {
  const root = doc.documentElement;
  const probe = doc.createElement("div");
  probe.setAttribute("aria-hidden", "true");
  probe.className = "invisible absolute size-10 overflow-scroll";
  doc.body.append(probe);
  const size = () => probe.offsetWidth - probe.clientWidth;
  root.toggleAttribute(CLASSIC_SCROLLBARS_ATTRIBUTE, size() > 0);
  // 표지가 서면 막대가 얇아지므로 폭은 그 뒤에 잰다.
  root.style.setProperty(SCROLLBAR_SIZE_VAR, `${size()}px`);
  probe.remove();
}

/** 쓰는 동안 마우스를 꽂거나 설정을 바꿀 수 있어, 창으로 돌아올 때 다시 잰다. 구독은 문서와 수명이 같다. */
export function initClassicScrollbars(): void {
  markClassicScrollbars();
  window.addEventListener("focus", () => markClassicScrollbars());
}

// 누른 것을 받는 동안의 표지 (#8029). 창의 묶음이 아직 오지 않았으면 누른 자리가 바쁘다고 말한다: 흐려지고(`tokens.css` `[data-opening]`)
// 낭독에는 `aria-busy`다. 빈 창을 먼저 세우면 초점이 그 창으로 갔다가 진짜 창이 「연 자리」를 잃는다.

/** 이보다 빨리 오면 표지를 세우지 않는다: 받아 둔 묶음에서 단추가 깜빡이지 않는다. */
export const OPENING_MARK_AFTER_MS = 150;

const PRESSABLE = "button, a[href], [role='button'], [role='menuitem'], [role='option']";

/** 누른 단추. 메뉴의 줄이면 메뉴는 곧 닫히므로 그 메뉴를 연 단추다. */
function controlOf(target: EventTarget | null): HTMLElement | null {
  const control = target instanceof Element ? target.closest<HTMLElement>(PRESSABLE) : null;
  const opener = control?.closest("[role='menu']")?.getAttribute("aria-labelledby");
  return opener ? document.getElementById(opener) : control;
}

// WebKit은 마우스로 누른 단추에 초점을 주지 않는다. 그래서 초점이 아니라 누름을 적어 둔다.
let pressed: HTMLElement | null = null;
if (typeof document !== "undefined") {
  document.addEventListener("pointerdown", (event) => (pressed = controlOf(event.target)), true);
  document.addEventListener(
    "keydown",
    (event) => (pressed = event.key === "Enter" || event.key === " " ? controlOf(event.target) : null),
    true
  );
}

/** 조금 뒤에도 받는 중이면 누른 자리에 표지를 세운다. 그 자리가 이미 없으면(마우스가 떠나 걷힌 줄 도구) 커서만 말한다. 돌려주는 함수가 걷는다. */
export function markOpening(): () => void {
  let control: HTMLElement | null = null;
  const timer = window.setTimeout(() => {
    control = pressed?.isConnected ? pressed : document.documentElement;
    if (control.hasAttribute("aria-busy")) control = null;
    control?.setAttribute("aria-busy", "true");
    control?.setAttribute("data-opening", "");
  }, OPENING_MARK_AFTER_MS);
  return () => {
    window.clearTimeout(timer);
    control?.removeAttribute("aria-busy");
    control?.removeAttribute("data-opening");
  };
}

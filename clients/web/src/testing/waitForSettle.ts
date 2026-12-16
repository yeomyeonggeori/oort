import type { Page } from "playwright";

// =============================================================================
// 브라우저 시험의 「움직이는 중에 잼」 흔들림 (#7057).
//
// 키보드 스크롤은 몇 프레임에 걸쳐 끝나고, 떠 있는 메뉴(Radix Popper)는 처음 그려진 뒤 다음 프레임에 자리를 잡는다.
// 고정 시간만 기다리고 재면 가끔 움직이는 도중의 값을 읽는다. 아래 도우미는 값이 두 프레임 연달아 같아질 때까지
// 기다린다(세 번 읽어 모두 같음). 상한(기본 3초)에 닿으면 그냥 돌아온다 — 판정은 뒤따르는 단정이 한다.
// =============================================================================

type Kind = "scroll" | "rect";

async function waitForStable(page: Page, selector: string, kind: Kind, timeoutMs: number): Promise<void> {
  await page.evaluate(
    ({ selector, kind, timeoutMs }) =>
      new Promise<void>((resolve) => {
        const read = () => {
          const el = document.querySelector(selector);
          if (!el) return null;
          if (kind === "scroll") return `${el.scrollTop},${el.scrollLeft}`;
          // Radix Popper는 위치 계산(computePosition) 전까지 래퍼를 translate(0, -200%)에 세워 둔다.
          // 그 대기 상태가 두 프레임 이어져도 「자리가 멈춤」으로 착각하지 않고 배치 뒤의 좌표를 기다린다.
          const popper = el.closest<HTMLElement>("[data-radix-popper-content-wrapper]");
          if (popper && popper.style.transform.includes("-200%")) return null;
          const r = el.getBoundingClientRect();
          return `${r.left},${r.top},${r.width},${r.height}`;
        };
        const deadline = performance.now() + timeoutMs;
        let previous = read();
        let streak = 0;
        const tick = () => {
          const current = read();
          streak = current !== null && current === previous ? streak + 1 : 0;
          previous = current;
          if (streak >= 2 || performance.now() > deadline) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    { selector, kind, timeoutMs }
  );
}

/** 그 요소의 스크롤 위치가 두 프레임 연달아 같아질 때까지 기다린다. */
export function waitForScrollSettle(page: Page, selector: string, timeoutMs = 3_000): Promise<void> {
  return waitForStable(page, selector, "scroll", timeoutMs);
}

/** 그 요소의 자리 · 크기가 두 프레임 연달아 같아질 때까지 기다린다. */
export function waitForRectSettle(page: Page, selector: string, timeoutMs = 3_000): Promise<void> {
  return waitForStable(page, selector, "rect", timeoutMs);
}

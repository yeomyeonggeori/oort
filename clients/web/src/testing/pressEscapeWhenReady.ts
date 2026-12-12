import type { Page } from "playwright";

// =============================================================================
// 브라우저 시험의 「층이 보이자마자 Esc」 흔들림 (#7057, 앞 사례 #7004).
//
// Radix 층(대화상자 · 메뉴 · 판)은 화면에 먼저 그려지고, 층 목록에 자기를 올리는 일과 문서에 Esc 처리를 거는 일은
// 그 뒤의 effect 두 바퀴(층 등록 → 다시 그림 → 맨 위 층만 Esc 처리를 검)에서 일어난다. 그래서 「보인다」를 기다린 직후
// Esc를 누르면 가끔 아무 층도 Esc를 받지 않는다. 층 목록은 페이지 안의 메모리라 DOM에서 직접 읽을 수 없으니,
// 그 effect들이 모두 지나갈 만큼(타이머 한 번 + 두 프레임) 기다린 뒤 누른다.
//
// 새 브라우저 시험은 `page.keyboard.press("Escape")` 대신 `pressEscapeWhenReady(page)`를 쓴다.
// 장부 시험 `escapeWhenReady.test.ts`가 맨 `press("Escape")`를 찾아 빨갛게 한다.
// =============================================================================

/** 층의 effect(층 등록 · Esc 처리 걸기 · 닫힘 뒤 초점 돌려주기)가 지나갈 때까지 기다린다. */
export async function waitForFocusSettle(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())), 30)
      )
  );
}

/** 맨 위 층이 Esc 처리를 건 뒤에 Esc를 누른다. */
export async function pressEscapeWhenReady(page: Page): Promise<void> {
  await waitForFocusSettle(page);
  await page.keyboard.press("Escape");
}

// 화면 게이트가 여는 대화 꼴 (#6999). 웹은 말풍선이 기본이고(ADR-0189 증보 8, #6966) 줄 보기는 개인 설정
// `appearance.bubble.layout = "row"`다. 게이트는 사람이 실제로 보는 기본 꼴(말풍선)을 재고, 줄 보기 장면을 하나씩 남겨 두 꼴을 모두 잰다.
//
// 줄 보기 장면은 외양 기록(v2)을 문서보다 먼저 심어서 연다. 문자열은 코어
// `serializeAppearance({ ...DEFAULT_APPEARANCE, bubble: { layout: "row" } })`가 낸 그대로다(게이트는 번들 밖이라 글자로 적는다).
// 심은 기록이 무시되면 줄 보기 장면이 말풍선을 재며 초록이 될 수 있어, 장면마다 `assertLayout`이 꼴을 먼저 잰다.

export const ROW_VIEW_APPEARANCE =
  '{"v":2,"scheme":"system","theme":"dawnsky","signal":null,"density":"comfortable","bubble":{"layout":"row"}}';

/** `layout`이 "row"면 이 문맥의 모든 문서에 줄 보기 외양을 먼저 심는다. "bubble"(기본)은 아무것도 심지 않는다. */
export async function openLayout(context, layout) {
  if (layout === "row") {
    await context.addInitScript((value) => localStorage.setItem("momo.web.appearance.v2", value), ROW_VIEW_APPEARANCE);
  }
}

/** 장면이 헛돌지 않게: 말풍선 장면은 말풍선 행(`.bubble-row`)이 있고, 줄 보기 장면은 하나도 없다. */
export async function assertLayout(page, layout, where) {
  const { rows, bubbles } = await page.evaluate(() => ({
    rows: document.querySelectorAll('[data-testid="timeline-message"]').length,
    bubbles: document.querySelectorAll('[data-testid="timeline-message"].bubble-row').length,
  }));
  if (rows === 0) throw new Error(`[${where}] 잴 글 행이 없다`);
  if (layout === "bubble" ? bubbles === 0 : bubbles !== 0) {
    throw new Error(`[${where}] ${layout} 장면인데 말풍선 행이 ${bubbles} / ${rows}이다: 꼴을 잘못 열었다`);
  }
  console.log(`[layout] ${where}: ${layout} (말풍선 행 ${bubbles} / ${rows})`);
}

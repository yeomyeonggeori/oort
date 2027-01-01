import type { ExpressionSuggestPace } from "./suggestPace";

// 웹 입력창은 낱말표를 받기 전에도 현재 글과 캐럿을 들고 있어야 한다.
const FIRST_PACE = 220;

export function initialExpressionSuggestPace<T>(): ExpressionSuggestPace<T> {
  return { shown: null, text: "", caret: null, pace: FIRST_PACE, last: 0, candidate: null, held: null, off: [], ignored: {}, frozen: false, chosen: null, taken: null, parked: null };
}

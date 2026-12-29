// =============================================================================
// 당겨서 새로고침의 순수 판정 (#3962). 화면도 햅틱도 모르는 값과 함수만 둔다:
// 거리 → 진행도, 재조회 결과가 실패인가.
//
// 시험은 이 파일을 직접 읽는다(`__tests__/pullRefreshLogic.test.ts`). 훅(`refresh.tsx`)은
// 이 판정에 스크롤 이벤트와 햅틱·접근성 낭독을 연결할 뿐이다.
// =============================================================================

/**
 * 위에서 당겨 새로 받기를 시작하는 거리(pt, #8126).
 *
 * 손가락이 닿은 채로 이 거리를 넘는 순간 가벼운 햅틱과 함께 새로고침을 시작한다(손을 뗄 때가 아니다).
 * iOS 표준 `UIRefreshControl` 은 자체 문턱(약 147pt)을 따로 들고 있으므로, 70pt 에서 먼저 시작한
 * 같은 끌기에서는 시스템 `onRefresh` 가 뒤이어 두 번 시작하지 못하게 잠근다(`refresh.tsx`).
 */
export const PULL_TRIGGER_TOP = 70;

/**
 * 맨 아래에서 끌어올려 새로 받기를 시작하는 거리(pt, #8126).
 *
 * 위 당김보다 조금 더 끌어올려야 시작한다: 아래쪽 가장자리의 작은 튕김으로 우연히 걸리지 않게.
 */
export const PULL_TRIGGER_BOTTOM = 100;

/** 위 당김 문턱의 별칭. 새 호출부는 끝을 밝힌 `PULL_TRIGGER_TOP` / `PULL_TRIGGER_BOTTOM` 을 쓴다. */
export const PULL_TRIGGER = PULL_TRIGGER_TOP;

/**
 * 도는 동안 열려 있는 자리의 높이(pt, #8126). 맨 아래에서는 이만큼 열리고, 작은 혜성 로더(34)가 가운데에 선다.
 */
export const PULL_HEADER_HEIGHT = 56;

/** 당겨서 새로 받기 작은 혜성 로더의 크기(pt, #8126): 고리 하나와 도는 점 셋. */
export const PULL_LOADER_SIZE = 34;

/**
 * 당긴 만큼(진행도) 작은 혜성이 보이기 시작하는 때와 온전히 보이는 때(#8126).
 * 조금 당긴 것으로는 나타나지 않고, 0.16 → 0.46 사이에서 짙어진다.
 */
export const PULL_SEEN = {from: 0.16, whole: 0.46} as const;

/**
 * 당김이 걸리는 목록의 **내용 컨테이너**에 줄 스타일(`contentContainerStyle`): 내용이 뷰포트를 채운다.
 *
 * 내용이 뷰포트보다 짧으면 iOS(RN Fabric)에서 **내용 밖의 빈 자리를 눌러 끄는 제스처가 시작되지 않는다**
 * (그 터치는 스크롤뷰 자신이 아니라 그 부모 뷰가 받는다: `RCTScrollViewComponentView.betterHitTest`).
 * 짧은 목록과 빈 상태에서 엄지가 놓이는 아래쪽 빈 자리가 먹통이 된다. 내용 컨테이너가 뷰포트를 채우면
 * 빈 자리도 내용이라 어디서나 당겨진다.
 */
export const PULL_FILL = {flexGrow: 1} as const;

/** 끝별 문턱 거리(pt). */
export function pullTriggerFor(end: 'top' | 'bottom'): number {
  return end === 'top' ? PULL_TRIGGER_TOP : PULL_TRIGGER_BOTTOM;
}

/** 스크롤 오프셋(위로 넘치면 음수) → 당김 진행도 0~1. */
export function pullProgress(offsetY: number, trigger: number = PULL_TRIGGER_TOP): number {
  if (!(offsetY < 0) || !(trigger > 0)) return 0;
  return Math.min(1, -offsetY / trigger);
}

/** 당긴 거리(양수, pt)가 문턱을 넘었는가. */
export function pullCrossed(distance: number, trigger: number): boolean {
  return trigger > 0 && distance >= trigger;
}

/**
 * 재조회가 **실패했는가**. react-query 의 `refetch()` 는 실패해도 던지지 않고 결과(`isError`)로
 * 답한다. 그래서 던짐뿐 아니라 결과도 본다: 하나라도 오류 상태면 실패다(여러 재조회를 묶은
 * `Promise.all` 의 배열 포함). 결과가 무엇인지 모르면(`void`) 실패라고 단정하지 않는다.
 */
export function refreshFailed(result: unknown): boolean {
  if (Array.isArray(result)) return result.some(refreshFailed);
  if (result === null || typeof result !== 'object') return false;
  const shape = result as {isError?: unknown; status?: unknown};
  return shape.isError === true || shape.status === 'error';
}

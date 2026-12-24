// 줄을 옆으로 밀 때의 판정 (#8126, 확정 시안 phone-ui-b2). 순수 함수뿐이다. 배선은 `SwipeRow.tsx`.

/** 단추 하나의 폭 · 읽음이 서는 거리 · 놓았을 때 열린 채 남는 거리. */
export const SWIPE = {button: 78, arm: 74, stay: 70, claim: 9, lean: 1.2} as const;
/** 줄 폭에 견준 끝: 오른쪽은 여기서부터, 왼쪽은 여기서부터 손가락을 덜 따라간다. */
const RIGHT_END = 0.42;
const LEFT_END = 0.62;
/** 왼쪽으로 이만큼 넘게 밀면 놓는 것만으로 끝 단추(고정)다. */
const FULL = 0.52;
const DRAG_PAST_END = 0.2;

/** 세로로 읽는 손을 뺏지 않는다: 옆으로 분명히 갈 때만 가져온다. */
export function claimsSwipe(dx: number, dy: number): boolean {
  return Math.abs(dx) >= SWIPE.claim && Math.abs(dx) > Math.abs(dy) * SWIPE.lean;
}

/** 손가락 자리에서 줄의 자리. 끝을 넘으면 조금만 더 따라간다. 단추가 없는 쪽으로는 가지 않는다. */
export function swipeAt(raw: number, width: number, sides: {right: boolean; left: boolean}): number {
  if ((raw > 0 && !sides.right) || (raw < 0 && !sides.left)) return 0;
  const right = width * RIGHT_END;
  const left = -width * LEFT_END;
  if (raw > right) return right + (raw - right) * DRAG_PAST_END;
  if (raw < left) return left + (raw - left) * DRAG_PAST_END;
  return raw;
}

export type SwipeEnd = 'right' | 'full' | 'open' | 'close';
export function swipeEnd(x: number, width: number): SwipeEnd {
  if (x > SWIPE.arm) return 'right';
  if (x < -width * FULL) return 'full';
  return x < -SWIPE.stay ? 'open' : 'close';
}

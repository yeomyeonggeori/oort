// =============================================================================
// 보내기 표시의 자리 — 웹 · 폰이 함께 읽는 한 값 (#7051, 보내기 시안 12-10 3판 「말풍선 옆 16 · 마지막 글줄 가운데」).
//
// 시계 · 차오르는 점 · 실패 아이콘 둘(다시 보내기 · 지우기)은 내 말풍선(웹 줄 꼴은 글 끝) 옆에 선다. 눈에 보이는 자리는 어느 폭에서나
// 같다: 말풍선 ↔ 첫 아이콘 16, 아이콘 사이 28(가운데끼리 44). 누르는 자리는 44 정사각이고 아이콘은 그 한가운데라, 말풍선 ↔ 첫 누르는
// 자리는 2다(넓은 웹 창만 누르는 면 24 · 말풍선 ↔ 면 12). 세로는 마지막 글줄의 가운데.
//
// 웹은 `tokens.css`의 `--send-mark-from-bubble`이, 폰은 `sendMark.ts`의 `SEND_MARK`가 이 값을 읽는다(짝 표: 폰
// `designSystem.test.ts`). 순수하다: 플랫폼 · 문구가 없다.
// =============================================================================

/** 보내기 표시의 치수(웹 px · 폰 pt). */
export const SEND_MARK_PLACE = {
  /** 실패 아이콘 · 웹 시계의 글리프. */
  icon: 16,
  /** 말풍선(웹 줄 꼴은 글 끝) ↔ 첫 아이콘. */
  fromBubble: 16,
  /** 아이콘 사이의 보이는 틈. 가운데끼리는 누르는 자리 한 변(44)이다. */
  iconGap: 28,
  /** 누르는 자리 한 변(손가락 · 600 미만 웹 창). */
  hit: 44,
  /** 누르는 면: 넓은 웹 창. */
  hitWide: 24,
} as const;

/** 말풍선 ↔ 첫 누르는 자리(2). 아이콘이 누르는 자리의 한가운데라 `fromBubble − (hit − icon) / 2`다. */
export const SEND_HIT_GAP = SEND_MARK_PLACE.fromBubble - (SEND_MARK_PLACE.hit - SEND_MARK_PLACE.icon) / 2;

/** 아이콘 둘이 말풍선 옆에 기준 꼴로 서는 데 드는 자리(90 = 2 + 44 + 44). */
export const SEND_ACTIONS_ROOM = SEND_HIT_GAP + 2 * SEND_MARK_PLACE.hit;

export interface SendActionsPlacement {
  /** 아이콘 둘이 말풍선 아래 오른쪽으로 내려간다(이때만 줄이 44 + 2 늘어난다). */
  readonly below: boolean;
  /** 누르는 자리가 말풍선 쪽으로 밀린 거리. 아이콘은 밀리지 않는다(누르는 자리 안에서 거꾸로 이만큼 옮겨 선다). */
  readonly shift: number;
}

/**
 * 옆자리(말풍선 바깥 끝 ↔ 줄 안쪽 끝)에 아이콘 둘이 어떻게 서나. 모자라는 만큼 누르는 자리만 말풍선 쪽으로 민다. 밀린 다시 보내기의
 * 누르는 자리가 말풍선의 안쪽 여백(`bubblePadX`)까지만 겹치면 옆에 서고, 그보다 깊으면 글자 위라 아래로 내려간다.
 * 넘김선: `room >= SEND_ACTIONS_ROOM − SEND_HIT_GAP − bubblePadX`(안 여백 12면 76)이면 옆이다.
 */
export function sendActionsPlacement(room: number, bubblePadX: number): SendActionsPlacement {
  const shift = Math.max(0, SEND_ACTIONS_ROOM - room);
  if (shift - SEND_HIT_GAP > bubblePadX) return { below: true, shift: 0 };
  return { below: false, shift };
}

/** 말풍선 아래 끝에서 마지막 글줄의 가운데까지(한 줄 말풍선이면 말풍선의 한가운데). 큰 글씨에서는 줄 높이가 배율만큼 커진다. */
export function lastLineCenterFromBottom(bubblePadY: number, lineHeight: number, fontScale: number): number {
  return bubblePadY + (lineHeight * Math.max(fontScale, 1)) / 2;
}

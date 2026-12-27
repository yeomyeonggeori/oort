import {space, TOUCH_TARGET} from './tokens';

// =============================================================================
// 대화 머리의 치수 (#6423 시안 19 U9 → #8126). 부품(`HeaderActionGroup` · `HuddleChip` · 페이지 머리의 원)이 `design/` 에 있어 값도 여기 있다 —
// 대화 머리의 `CONV`(`features/conversation/convDesign.ts`)가 이 값을 그대로 들고 가 머리 쪽 계산(`headerPill.ts`)이 쓴다.
// =============================================================================

/**
 * 대화 머리의 원 지름(pt). **크기를 바꿀 때 고치는 숫자는 이 하나다** — 그림 · 얼굴 · 이름 글자 · 허들 칩 · 초록 면이 아래 셈으로 따라오고,
 * 대화 · 스레드 · 대화 안 찾기 · 대화 정보 · 사진과 파일 · 고정한 메시지가 같은 값을 읽는다(#8126).
 */
const TALK_CIRCLE = 44;

/** 칸 안쪽 둥근 면(눌림 · 초록 바탕)이 칸의 가장자리에서 띄우는 틈. */
const CELL_FILL_INSET = 3;

/**
 * 원의 지름 하나로 머리의 치수를 낸다. 그려 본 두 벌(36: 그림 19 · 얼굴 28 · 이름 16 / 44: 그림 22 · 얼굴 34 · 이름 17)을 곧게 잇는 셈이라
 * 42 를 넣으면 21 · 32 · 17 이다. 시험이 세 벌을 모두 잰다.
 */
export function headerParts(circle: number) {
  const between = (at36: number, at44: number) => at36 + ((circle - 36) / (44 - 36)) * (at44 - at36);
  const cellHeight = Math.max(TOUCH_TARGET, circle);
  return {
    /** 원의 눈에 보이는 지름 — 묶음 · 이름 알약 · 허들 칩의 높이이기도 하다. */
    circle,
    /** 단추 안 글리프의 한 변. */
    glyph: Math.round(between(19, 22)),
    /** 이름 알약 안 상대 얼굴의 한 변. 반지름을 이어 늘 짝수라 알약 위아래에 같은 틈이 남는다. */
    face: 2 * Math.round(between(28, 34) / 2),
    /** 이름 글자의 크기. */
    title: Math.round(between(16, 17)),
    /** 묶음의 칸 하나 — 가로와 세로 모두 누르는 자리(44) 이상이고, 눈에 보이는 면은 그 안쪽 `circle` 높이다(헛 hitSlop 을 쓰지 않는다). */
    groupCell: TOUCH_TARGET,
    cellHeight,
    /** 칸의 위아래에서 유리 면까지. */
    faceInset: (cellHeight - circle) / 2,
    /** 칩과 묶음 사이 간격(U9-3 ⑤ · 정할 것 24 「묶음 바로 왼쪽」). */
    chipGap: space.sm,
    /** 칩 안쪽 좌우 여백 — 헤드폰(`glyph`) · 수 · (마이크 꺼짐 표지)가 이 안에 한 줄로 선다. */
    chipPadX: 10,
    /** 칩 안 헤드폰 · 수 · 마이크 꺼짐 표지 사이 간격. */
    chipInnerGap: space.xs,
    /** 말하는 중의 링 두께(U9-4, 정지 — D-H3 이 반복해 뛰는 표시를 막았다). */
    chipRing: 2,
    /** 마이크 꺼짐 표지(Lucide mic-off)의 한 변. */
    chipMicOff: 14,
    /** 묶음 안 눌림 면과 「열렸지만 안 들어감」의 초록 바탕 — 칸의 가장자리에서 3 을 띄운 둥근 면. */
    cellFillW: TOUCH_TARGET - 2 * CELL_FILL_INSET,
    cellFillH: circle - 2 * CELL_FILL_INSET,
    /** 초록 바탕 위의 헤드폰 — 두 자리 인원 수와 나란히 그 둥근 면 안에 드는 크기. */
    liveGlyph: 16,
  };
}

/** 대화 머리와, 대화에서 연 페이지. */
export const HEADER_PARTS = headerParts(TALK_CIRCLE);

/** 대화에서 열지 않은 페이지(설정 · 초대 · 업데이트 소식 …)의 머리 원 — 12-23에 정한 크기 그대로다. */
export const PAGE_PARTS = headerParts(36);

/**
 * 허들 인원 수의 눈에 보이는 글자(#6423) — 묶음 안 열림 칸과 참가 칩이 같은 규칙을 쓴다.
 * 0 · 음수 · 유한하지 않은 값은 `'0'` 으로, 100 이상은 `'99+'` 로 줄여 한 줄 폭을 지킨다(홈의 `HomeCount` 와 같은 끝).
 */
export function formatHuddleCount(count: number): string {
  const safe = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  return safe > 99 ? '99+' : String(safe);
}

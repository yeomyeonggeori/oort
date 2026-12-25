// =============================================================================
// 머리 오른쪽 단추 묶음과 허들 칩의 치수 (#6423, 시안 19 U9). 부품(`HeaderActionGroup` · `HuddleChip`)이 `design/` 에 있어 값도 여기 있다 —
// 대화 머리의 `CONV`(`features/conversation/convDesign.ts`)가 이 값을 그대로 들고 가 머리 쪽 계산(`headerPill.ts`)이 쓴다.
// =============================================================================

export const HEADER_PARTS = {
  /** 머리 원의 눈에 보이는 지름 — 묶음 · 이름 알약의 높이이기도 하다(폰 확정 시안 「가」 `.cir{width:36px}`, #8126). 누르는 자리는 44 그대로다. */
  circle: 36,
  /** 머리 단추 안 글리프의 한 변(`.cir svg.i{width:19px}`). */
  glyph: 19,
  /** 묶음의 칸 하나의 가로 — 누르는 자리 44(`TOUCH_TARGET`)와 같다. 높이는 `circle` 로 원과 같고, 칸 자신은 세로 44 를 지닌다(헛 hitSlop 을 쓰지 않는다). */
  groupCell: 44,
  /** 칩과 묶음 사이 간격(U9-3 ⑤ · 정할 것 24 「묶음 바로 왼쪽」). */
  chipGap: 8,
  /** 칩 안쪽 좌우 여백 — 헤드폰(20) · 수 · (마이크 꺼짐 표지)가 이 안에 한 줄로 선다. */
  chipPadX: 10,
  /** 칩 안 헤드폰 · 수 · 마이크 꺼짐 표지 사이 간격. */
  chipInnerGap: 4,
  /** 말하는 중의 링 두께(U9-4, 정지 — D-H3 이 반복해 뛰는 표시를 막았다). */
  chipRing: 2,
  /** 마이크 꺼짐 표지(Lucide mic-off)의 한 변. */
  chipMicOff: 14,
  /** 묶음 안 「열렸지만 안 들어감」 칸의 초록 바탕 — 칸 안쪽 둥근 면의 가로 · 세로(칸 44 × 36 에서 가장자리를 3 띄운다). */
  cellFillW: 38,
  cellFillH: 30,
} as const;

/**
 * 허들 인원 수의 눈에 보이는 글자(#6423) — 묶음 안 열림 칸과 참가 칩이 같은 규칙을 쓴다.
 * 0 · 음수 · 유한하지 않은 값은 `'0'` 으로, 100 이상은 `'99+'` 로 줄여 한 줄 폭을 지킨다(홈의 `HomeCount` 와 같은 끝).
 */
export function formatHuddleCount(count: number): string {
  const safe = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  return safe > 99 ? '99+' : String(safe);
}

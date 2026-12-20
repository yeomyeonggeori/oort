// =============================================================================
// 단추 모양 정본 표 (ADR-0186 증보 v10 C10-16 · 시안 8 C15 · #7703).
//
// 웹 · 데스크탑(`clients/web/src/design/buttonShape.ts`)과 폰(`clients/mobile/src/design/`)이
// 같은 목록 · 기본값 · 정규화 · 반경 표를 읽는다. 저장은 각 기기의 별도 키에 둔다(테마와
// 따로 남고, 워크스페이스 기본 테마 · 서버에 보내지 않는다 — ADR-0174 D3).
// =============================================================================

export const BUTTON_SHAPES = ["pill", "rounded", "square"] as const;
export type ButtonShape = (typeof BUTTON_SHAPES)[number];
export const DEFAULT_BUTTON_SHAPE: ButtonShape = "pill";

export type ButtonRadiusSize = "regular" | "small";

export interface ButtonShapeRadius {
  readonly regular: number;
  readonly small: number;
}

/**
 * 알약 밖 두 모양의 모서리 반경(px/pt).
 * - `rounded`: 기본 10 · 작게 8
 * - `square`: 기본 4 · 작게 4
 * 알약(`pill`)은 각 플랫폼의 완전 알약 상수(웹 `calc(infinity * 1px)`, 폰 `radius.pill` 또는 원의 반지름)를 그대로 쓴다.
 */
export const BUTTON_SHAPE_RADIUS: Readonly<Record<Exclude<ButtonShape, "pill">, ButtonShapeRadius>> = {
  rounded: { regular: 10, small: 8 },
  square: { regular: 4, small: 4 },
};

/** 셋 밖의 값(옛 값 · 손으로 넣은 값 · 빈 값)은 알약이다. */
export function normalizeButtonShape(raw: unknown): ButtonShape {
  return (BUTTON_SHAPES as readonly unknown[]).includes(raw) ? (raw as ButtonShape) : DEFAULT_BUTTON_SHAPE;
}

/** 모양 · 크기에 맞는 모서리 반경. 알약이면 호출처가 준 `pillRadius`를 그대로 돌려준다. */
export function buttonShapeRadius(shape: ButtonShape, size: ButtonRadiusSize, pillRadius: number): number {
  if (shape === "pill") return pillRadius;
  return BUTTON_SHAPE_RADIUS[shape][size];
}

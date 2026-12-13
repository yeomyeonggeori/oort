// 단추 모양 (ADR-0186 증보 v10 C10-16, 시안 8 C15 — 첫 조각): 알약 · 둥근 네모 · 각진 하나를 **이 기기에** 저장하고 `<html>`에
// 찍는다(값은 tokens.css 「단추 모양」 블록). 외양 레코드와 따로 둔 키라 테마를 바꿔도 남고 워크스페이스 기본 테마에 들어가지 않는다.
// 셋 밖의 값은 알약이고, 알약은 속성을 찍지 않는다(화면은 이 파일이 없던 때와 같다). 고르는 화면은 다음 조각이다.

export const BUTTON_SHAPES = ["pill", "rounded", "square"] as const;
export type ButtonShape = (typeof BUTTON_SHAPES)[number];
export const DEFAULT_BUTTON_SHAPE: ButtonShape = "pill";
export const BUTTON_SHAPE_STORAGE_KEY = "momo.web.buttonShape.v1";
export const BUTTON_SHAPE_ATTRIBUTE = "data-button-shape";
type ShapeStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** 셋 밖의 값(옛 값 · 손으로 넣은 값 · 빈 값)은 알약이다. */
export function normalizeButtonShape(raw: unknown): ButtonShape {
  return (BUTTON_SHAPES as readonly unknown[]).includes(raw) ? (raw as ButtonShape) : DEFAULT_BUTTON_SHAPE;
}

function liveStorage(): ShapeStorage | null {
  return quietly(() => (typeof localStorage === "undefined" ? null : localStorage), null);
}

/** 저장소가 막힌 브라우저(공간 부족 · 프라이빗 모드)에서는 조용히 넘어간다: 이 탭에서만 적용된다. */
function quietly<T>(run: () => T, fallback: T): T {
  try {
    return run();
  } catch {
    return fallback;
  }
}

export function readButtonShape(storage: ShapeStorage | null = liveStorage()): ButtonShape {
  return quietly(() => normalizeButtonShape(storage?.getItem(BUTTON_SHAPE_STORAGE_KEY)), DEFAULT_BUTTON_SHAPE);
}

/** 알약은 속성을 지운다(기본 화면 = 속성 없음). */
export function applyButtonShape(shape: ButtonShape, doc: Document | null = typeof document === "undefined" ? null : document): void {
  const root = doc?.documentElement;
  if (!root) return;
  if (shape === DEFAULT_BUTTON_SHAPE) root.removeAttribute(BUTTON_SHAPE_ATTRIBUTE);
  else root.setAttribute(BUTTON_SHAPE_ATTRIBUTE, shape);
}

/** 고른 모양을 저장하고 적용한다. 셋 밖의 값은 알약으로 읽어 저장한다. */
export function setButtonShape(next: unknown, storage: ShapeStorage | null = liveStorage()): ButtonShape {
  const shape = normalizeButtonShape(next);
  quietly(() => storage?.setItem(BUTTON_SHAPE_STORAGE_KEY, shape), undefined);
  applyButtonShape(shape);
  return shape;
}

/** 저장 값을 지우고 알약으로 돌린다(「처음 값으로」의 자리). */
export function resetButtonShape(storage: ShapeStorage | null = liveStorage()): void {
  quietly(() => storage?.removeItem(BUTTON_SHAPE_STORAGE_KEY), undefined);
  applyButtonShape(DEFAULT_BUTTON_SHAPE);
}

/** 앱이 올라올 때 한 번. */
export const initButtonShape = (): void => applyButtonShape(readButtonShape());

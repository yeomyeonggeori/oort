// =============================================================================
// 0.4초 단추 바뀜 누름 막기 (#8092).
//
// 로그인에서 승인 화면으로 바뀌거나, 레이아웃이 밀려 같은 자리에 다른 단추가 내려왔을 때
// 사람이 앞 단추를 두 번 누르다 새 단추(승인 · 거부 등)를 뜻하지 않게 누르는 사고를 막는다.
// =============================================================================

export const CLICK_SWAP_GUARD_MS = 400;
export const CLICK_SWAP_RADIUS_PX = 28;

export interface ClickEventLike {
  clientX?: number;
  clientY?: number;
  detail?: number;
  currentTarget?: EventTarget | null;
}

interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface LastClick {
  action: string;
  at: number;
  x: number;
  y: number;
  hasPointer: boolean;
  element: Element | null;
  rect: Rect | null;
}

function readNonZeroRect(element: Element | null): Rect | null {
  if (!element || typeof element.getBoundingClientRect !== "function") return null;
  const r = element.getBoundingClientRect();
  if (r.width <= 0 && r.height <= 0) return null;
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
}

function rectsOverlap(a: Rect, b: Rect): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

export interface ClickSwapGuard {
  /** 이 누름을 받아들여도 되면 true, 0.4초 안의 자리 바뀜 두 번째 누름이면 false. */
  accept: (action: string, event?: ClickEventLike) => boolean;
  reset: () => void;
}

export function createClickSwapGuard(now: () => number = () => Date.now()): ClickSwapGuard {
  let last: LastClick | null = null;

  return {
    accept(action: string, event?: ClickEventLike): boolean {
      const at = now();
      const element = event?.currentTarget instanceof Element ? event.currentTarget : null;
      const rect = readNonZeroRect(element);
      const x = event?.clientX ?? 0;
      const y = event?.clientY ?? 0;
      const hasPointer = (event?.detail ?? 0) > 0 && (x !== 0 || y !== 0);

      if (last !== null && action !== last.action && at - last.at < CLICK_SWAP_GUARD_MS) {
        const samePointerSpot =
          hasPointer &&
          last.hasPointer &&
          Math.hypot(x - last.x, y - last.y) < CLICK_SWAP_RADIUS_PX;
        const previousUnmounted = last.element !== null && !last.element.isConnected;
        const sameRect = rect !== null && last.rect !== null && rectsOverlap(rect, last.rect);
        if (samePointerSpot || previousUnmounted || sameRect) {
          return false;
        }
      }

      last = { action, at, x, y, hasPointer, element, rect };
      return true;
    },
    reset() {
      last = null;
    },
  };
}

/** 키를 누르고 있어 생기는 Enter/Space 반복 입력을 막는다. */
export function isRepeatActivationKey(event: {
  key: string;
  repeat: boolean;
  isComposing?: boolean;
}): boolean {
  if (event.isComposing) return false;
  return event.repeat && (event.key === "Enter" || event.key === " ");
}

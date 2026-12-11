import { useLayoutEffect, useState, type RefObject } from "react";
import { sendMarkFitsBeside, isFailMark, type SendMarkState } from "./sendMark";

// =============================================================================
// 보내기 표시가 글 옆에 서는지 · 어디에 서는지를 잰다 (#6852).
//
// 글의 마지막 줄 끝(본문 글자의 마지막 조각)에서 줄 안쪽 끝(행의 오른쪽 끝 — 줄의 오른쪽 여백 16 포함)까지 남은 자리를 재고, 표시마다
// 들어가는지 따진다(`sendMark.ts` `sendMarkFitsBeside`). 들어가면 그 줄 끝 · 그 줄의 가운데를 본문 칸 기준 px로 CSS 변수에 건넨다
// (`tokens.css`의 `[data-send-layer="beside"]`). 들어가지 않으면 글 아래 한 줄(`[data-send-below]`)이다.
//
// 표시는 절대 배치이고 아래 한 줄은 본문 **뒤에** 서므로, 어느 쪽으로 서든 글의 줄바꿈은 그대로다: 잰 값이 다시 재는 값을 바꾸지 않는다.
// 창 폭이 바뀌면(행 크기 관찰) 다시 잰다. 좁은 창의 문턱은 `tap-target`과 같은 `(width < 600px)`이다.
// =============================================================================

/** 좁은 창(누르는 면 44)의 문턱. `tokens.css`의 `tap-target` 유틸과 같은 매체 조건이다. */
export const SEND_NARROW_QUERY = "(width < 600px)";

export const SEND_MARK_X_VAR = "--send-mark-x";
export const SEND_MARK_Y_VAR = "--send-mark-y";

function isNarrow(): boolean {
  try {
    return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(SEND_NARROW_QUERY).matches;
  } catch {
    return false;
  }
}

/**
 * 본문의 마지막 글줄 조각(뷰포트 좌표). 글의 끝은 마지막 글자 조각이거나, 그 뒤에 줄 안의 그림(직접 만든 이모티콘 `:이름:` 등 `img`)이
 * 있으면 그 그림의 상자다 — 글자만 재면 표시가 끝의 그림 위에 겹친다. 단추(접기 「더 보기」) · 숨긴 노드는 세지 않는다. 마지막이 코드 블록
 * 안이면 잴 글줄이 없다고 본다(칠한 덩어리 옆이 아니라 아래에 선다). 큰 이모지는 글줄 하나로 잰다. 끝이 없으면(첨부만 보낸 글) `null`.
 */
export function lastTextLineRect(body: Element): DOMRect | null {
  const doc = body.ownerDocument;
  const walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  let last: Node | null = null;
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
    if (element !== null && element.closest('button, [hidden], [aria-hidden="true"]') !== null) continue;
    if (node.nodeType === Node.TEXT_NODE) {
      if ((node.textContent ?? "").trim() !== "") last = node;
    } else if ((node as Element).tagName === "IMG") {
      last = node;
    }
  }
  if (last === null) return null;
  const owner = last.nodeType === Node.ELEMENT_NODE ? (last as Element) : last.parentElement;
  if (owner?.closest("pre")) return null;
  if (last.nodeType === Node.ELEMENT_NODE) {
    const box = (last as Element).getBoundingClientRect();
    return box.width > 0 && box.height > 0 ? box : null;
  }
  const range = doc.createRange();
  range.selectNodeContents(last);
  // 배치를 하지 않는 환경(jsdom)은 글줄 조각을 주지 않는다: 그때는 잴 글줄이 없다(글 아래).
  if (typeof range.getClientRects !== "function") return null;
  const rects = Array.from(range.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0);
  return rects.length === 0 ? null : (rects[rects.length - 1] ?? null);
}

export interface SendMarkPlacement {
  /** 시계 · 점이 글 옆에 들어간다(49). */
  readonly pendingBeside: boolean;
  /** 실패 아이콘 둘이 글 옆에 들어간다(넓은 창 80 · 좁은 창 90). */
  readonly failBeside: boolean;
}

const BELOW: SendMarkPlacement = { pendingBeside: false, failBeside: false };

/**
 * 행(`rowRef`)과 본문(`bodyRef`)을 재서 표시가 글 옆에 들어가는지 돌려주고, 들어가면 본문 칸(`colRef`)에 자리를 적는다. `state`가 `none`이면
 * 재지 않는다(그때는 아무것도 서지 않는다). `forceBelow`(인용 카드가 싼 글)면 늘 글 아래다.
 */
export function useSendMarkPlacement(
  rowRef: RefObject<HTMLElement | null>,
  bodyRef: RefObject<HTMLElement | null>,
  colRef: RefObject<HTMLElement | null>,
  state: SendMarkState,
  forceBelow: boolean
): SendMarkPlacement {
  const [placement, setPlacement] = useState<SendMarkPlacement>(BELOW);
  const measuring = state !== "none";
  const fail = isFailMark(state);

  useLayoutEffect(() => {
    if (!measuring) return undefined;
    const row = rowRef.current;
    const body = bodyRef.current;
    const col = colRef.current;
    if (!row || !body || !col) return undefined;
    const place = () => {
      const narrow = isNarrow();
      const last = forceBelow ? null : lastTextLineRect(body);
      const room = last === null ? null : row.getBoundingClientRect().right - last.right;
      const next: SendMarkPlacement = {
        pendingBeside: sendMarkFitsBeside(room, "clock", narrow),
        failBeside: sendMarkFitsBeside(room, "failed", narrow),
      };
      if (last !== null) {
        const origin = col.getBoundingClientRect();
        col.style.setProperty(SEND_MARK_X_VAR, String(Math.round((last.right - origin.left) * 100) / 100));
        col.style.setProperty(SEND_MARK_Y_VAR, String(Math.round(((last.top + last.bottom) / 2 - origin.top) * 100) / 100));
      }
      setPlacement((previous) =>
        previous.pendingBeside === next.pendingBeside && previous.failBeside === next.failBeside ? previous : next
      );
    };
    place();
    const Resize = (globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
    if (!Resize) return undefined;
    const observer = new Resize(() => place());
    observer.observe(row);
    observer.observe(body);
    return () => observer.disconnect();
  }, [measuring, fail, forceBelow, rowRef, bodyRef, colRef]);

  return measuring ? placement : BELOW;
}

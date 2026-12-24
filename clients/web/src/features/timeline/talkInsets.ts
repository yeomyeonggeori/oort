import { useLayoutEffect, type RefObject } from "react";

// =============================================================================
// 대화 위에 떠 있는 머리와 입력칸이 덮는 높이 (#8126 B).
//
// 넓은 창(600 이상)에서 대화 목록은 머리와 입력칸 뒤로 이어진다(`tokens.css` `talk-bleed`). 목록 상자가 그만큼 커지므로 「목록 상자의
// 맨 위 · 맨 아래」와 「사람이 보는 칸의 맨 위 · 맨 아래」가 다르다. 두 값을 잇는 길은 하나다.
//
//   재기   `trackTalkChrome`이 머리와 입력칸의 높이를 열(`chat-region` · 스레드 판)의 변수 둘에 적는다. 입력칸이 자라면 같은 프레임에
//          바뀐다(ResizeObserver는 그리기 전에 돌고, 목록은 열보다 안쪽이라 뒤이어 다시 잰다).
//   덮기   `talk-bleed`가 그 변수로 바깥 여백을 음수로 당기고 안쪽을 같은 만큼 채운다. 머리와 목록 사이에 줄(찾기 · 배너)이 서면 그쪽은 0이다.
//   읽기   스크롤 상자의 `scroll-padding-block`이 정본이다. 초점과 `scrollIntoView`는 브라우저가 이 값을 지키고, 자리를 직접 세는 곳은
//          아래 `readTalkInsets` · `openBox`로 같은 값을 읽는다.
// =============================================================================

export const TALK_HEAD_VAR = "--talk-head-size";
export const TALK_FOOT_VAR = "--talk-foot-size";

export interface TalkInsets {
  readonly top: number;
  readonly bottom: number;
}

const px = (value: string | undefined): number => Number.parseFloat(value ?? "") || 0;

/** 스크롤 상자의 위아래에서 머리와 입력칸이 덮은 높이(px). 덮은 것이 없으면(폰 폭 · 받은함 · jsdom) 0이다. */
export function readTalkInsets(scroller: Element): TalkInsets {
  const style = getComputedStyle(scroller);
  return { top: px(style.scrollPaddingTop), bottom: px(style.scrollPaddingBottom) };
}

/** 스크롤 상자에서 덮인 띠를 뺀, 사람이 실제로 보는 칸(창 좌표). */
export function openBox(scroller: Element): { left: number; right: number; top: number; bottom: number; height: number } {
  const box = scroller.getBoundingClientRect();
  const inset = readTalkInsets(scroller);
  const top = box.top + inset.top;
  const bottom = Math.max(top, box.bottom - inset.bottom);
  return { left: box.left, right: box.right, top, bottom, height: bottom - top };
}

/** 가상 목록의 「가운데로」는 상자의 가운데다. 거기 더하면 사람이 보는 칸의 가운데가 된다. */
export function centreOffset(scroller: Element | null): number {
  if (scroller === null) return 0;
  const { top, bottom } = readTalkInsets(scroller);
  return (bottom - top) / 2;
}

/** 목록 맨 위 · 맨 아래에서 덮인 높이만큼 비워 두는 칸. 이 칸의 크기가 바뀌면 덮인 높이가 바뀐 것이다. */
export function talkSpaces(scroller: Element): readonly Element[] {
  return Array.from(scroller.querySelectorAll("[data-talk-space]"));
}

/** 열 안의 머리와 입력칸 높이를 재서 열의 변수에 적는다. 돌려주는 함수가 관찰을 거둔다. */
export function trackTalkChrome(column: HTMLElement): () => void {
  if (typeof ResizeObserver === "undefined") return () => {};
  const parts = [
    { name: TALK_HEAD_VAR, selector: ":scope > .channel-head", node: null as Element | null },
    { name: TALK_FOOT_VAR, selector: ":scope > [data-composer-shell]", node: null as Element | null },
  ];
  const write = () => {
    for (const { name, node } of parts) {
      if (node === null) continue;
      const next = `${Math.ceil(node.getBoundingClientRect().height)}px`;
      if (column.style.getPropertyValue(name) !== next) column.style.setProperty(name, next);
    }
  };
  const sizes = new ResizeObserver(write);
  const find = () => {
    for (const part of parts) {
      const node = column.querySelector(part.selector);
      if (node === part.node) continue;
      if (part.node !== null) sizes.unobserve(part.node);
      if (node !== null) sizes.observe(node, { box: "border-box" });
      part.node = node;
    }
    write();
  };
  const structure = new MutationObserver(find);
  structure.observe(column, { childList: true });
  find();
  return () => {
    structure.disconnect();
    sizes.disconnect();
  };
}

/** `trackTalkChrome`을 열에 건다. `scope`가 바뀌면(스레드 판이 다른 상자로 다시 섬) 새 상자에 건다. */
export function useTalkChrome(column: RefObject<HTMLElement | null>, scope: unknown = null): void {
  useLayoutEffect(() => {
    if (column.current === null) return;
    return trackTalkChrome(column.current);
  }, [column, scope]);
}

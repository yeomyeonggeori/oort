// =============================================================================
// 꾹 누르기 메뉴의 자리 (#8126, 확정 시안 phone-ui-a #press — owner 2026-12-23). 화면도 애니메이션도 없는 셈이다.
//
// 누른 글은 **제자리**다. 메뉴는 글 아래, 자리가 없으면 글 위로 선다 — 가장 많이 누르는 글은 맨 아래 새 글이라 거기서도 글이 움직이지
// 않아야 한다. 글을 움직이는 것은 위아래 어디에도 들어가지 않을 때뿐이고 모자란 만큼만이다. 화면보다 긴 글은 움직이지 않고 보이는 창만 줄인다.
// =============================================================================

import {MENU_PANEL_WIDTH} from '../../design/sheetModel';
import {space} from '../../design/tokens';

export const PRESS_MENU = {
  /** 반응 띠: 높이 · 이모지 칸 · 안쪽 여백 · 글과의 틈. */
  stripHeight: 50,
  emojiCell: 43,
  stripPadX: space.xs,
  gap: space.sm,
  /** 메뉴: 폭 · 한 줄 · 머리(때) · 끝 여백 · 화면 가장자리. */
  width: MENU_PANEL_WIDTH,
  /** 줄의 오른쪽에 때가 서는 메뉴(「알림 끄기」의 갈래 · 조용한 동안의 「알림 켜기」)의 폭. 「내일 아침까지」와 때가 한 줄에 선다(확정 시안 1-01 A). */
  timedWidth: MENU_PANEL_WIDTH + 2 * space.xl,
  rowHeight: 46,
  caption: 32,
  end: 6,
  edge: 8,
  /** 이만큼 넘게 옮겨야 「누른 채 고르기」다. 그 전의 떨림은 고르지 않는다. */
  dragStart: 14,
  /** 글을 이보다 많이 올려야 하면 올리는 대신 메뉴가 위로 선다. */
  flipOver: 36,
  /** 긴 글의 창이 줄어도 남기는 높이. */
  minWindow: 96,
} as const;

export interface PressAnchor {
  /** 창 좌표. */
  y: number;
  height: number;
}

export interface PressMenuPlace {
  /** 메뉴가 글의 아래인가 위인가. */
  side: 'below' | 'above';
  /** 글 · 띠 · 메뉴를 함께 옮기는 거리(pt). 대개 0 이다. */
  shift: number;
  /** 글이 보이는 창. 다 보이면 글과 같은 크기다. */
  frame: {top: number; height: number};
  /** 창 안에서 글의 시작(음수면 위가 잘렸다). */
  inset: number;
  stripTop: number;
  /** 메뉴의 위 끝(아래로 설 때) 또는 아래 끝(위로 설 때). 옮기기 전 값이다. */
  menuEdge: number;
  /** 메뉴가 쓸 수 있는 높이. 넘치면 안에서 민다. */
  menuMax: number;
}

export function placePressMenu({
  anchor,
  screenHeight,
  top,
  bottom,
  menuHeight,
  hasStrip,
  keep,
}: {
  anchor: PressAnchor;
  screenHeight: number;
  /** 안전 영역. */
  top: number;
  bottom: number;
  menuHeight: number;
  hasStrip: boolean;
  /** 이미 선 쪽. 「더 보기」로 높이가 바뀌어도 반대쪽으로 튀지 않는다. */
  keep?: 'below' | 'above';
}): PressMenuPlace {
  const {gap, stripHeight, flipOver, minWindow} = PRESS_MENU;
  const strip = hasStrip ? stripHeight + gap : 0;
  const ceiling = top + gap / 2;
  const floor = screenHeight - Math.max(bottom, gap);
  const low = ceiling + strip;
  const room = Math.max(0, floor - low - gap - Math.min(minWindow, anchor.height));
  const wanted = Math.min(menuHeight, room);
  const high = floor - gap - wanted;
  const {y, height} = anchor;

  if (height > high - low && keep !== 'above') {
    // 긴 글: 글은 그대로, 창만 띠와 메뉴 사이로 줄인다.
    const start = Math.min(low, Math.max(y, high - height));
    return {side: 'below', shift: 0, frame: {top: low, height: high - low}, inset: start - low, stripTop: ceiling, menuEdge: high + gap, menuMax: floor - high - gap};
  }
  let shift = Math.min(0, high - y - height);
  if (y + shift < low) shift = low - y;
  // 위로 설 때도 글이 화면 아래로 잘려 있으면 그만큼은 올린다.
  const lift = Math.min(0, floor - y - height);
  const above = y + lift - strip - gap - ceiling;
  const up = keep === undefined ? shift < -flipOver && above >= wanted : keep === 'above';
  if (up) {
    const down = Math.max(0, wanted - above);
    return {side: 'above', shift: lift + down, frame: {top: y, height}, inset: 0, stripTop: y - strip, menuEdge: y - strip - gap, menuMax: above + down};
  }
  return {side: 'below', shift, frame: {top: y, height}, inset: 0, stripTop: y - strip, menuEdge: y + height + gap, menuMax: floor - y - shift - height - gap};
}

/** 띠의 이모지 한 칸. 좁은 화면에서는 줄어 한 줄을 지킨다. */
export function emojiCell(screenWidth: number, count: number): number {
  const {emojiCell: cell, stripPadX, edge} = PRESS_MENU;
  return Math.min(cell, Math.floor((screenWidth - 2 * edge - 2 * stripPadX) / count));
}

/** 글 쪽 끝에 맞추되 화면을 넘지 않는 왼쪽 자리. */
export function alignTo(end: boolean, from: number, to: number, width: number, screenWidth: number): number {
  const {edge} = PRESS_MENU;
  const left = end ? to - width : from;
  return Math.max(edge, Math.min(left, screenWidth - edge - width));
}

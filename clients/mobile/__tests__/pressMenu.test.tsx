import type {Message, RosterMember} from '@momo/core/lib/api';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react-native';
import React from 'react';
import {StyleSheet} from 'react-native';

import {MessageRow, type MessageRowActions} from '../src/features/conversation/MessageRow';
import {alignTo, emojiCell, placePressMenu, PRESS_MENU} from '../src/features/conversation/pressMenuLayout';
import {leadFirst} from '../src/features/conversation/ThreadLead';
import {haptics} from '../src/lib/haptics';

// =============================================================================
// 꾹 누르기 메뉴 (#8126): 누른 글은 제자리, 메뉴는 곁에, 떼지 않고 밀어 고르기.
// 줄의 차례와 권한 판정은 `messageEditEntry` · `messageActions` 가 잰다. 여기는 자리와 손가락이다.
// =============================================================================

const PHONE = {screenHeight: 874, top: 62, bottom: 34, hasStrip: true};
const MENU = 268;

describe('메뉴의 자리', () => {
  it('아래에 자리가 있으면 글 아래에 서고 아무것도 움직이지 않는다', () => {
    const place = placePressMenu({...PHONE, anchor: {y: 380, height: 84}, menuHeight: MENU});
    expect(place).toMatchObject({side: 'below', shift: 0, inset: 0, frame: {top: 380, height: 84}});
    expect(place.menuEdge).toBe(380 + 84 + PRESS_MENU.gap);
    expect(place.stripTop + PRESS_MENU.stripHeight + PRESS_MENU.gap).toBe(380);
  });

  it('맨 아래 글은 그대로 두고 메뉴가 반응 띠 위로 선다', () => {
    const place = placePressMenu({...PHONE, anchor: {y: 720, height: 40}, menuHeight: MENU});
    expect(place).toMatchObject({side: 'above', shift: 0});
    expect(place.menuEdge).toBe(place.stripTop - PRESS_MENU.gap);
    expect(place.menuEdge - MENU).toBeGreaterThan(PHONE.top);
  });

  it('조금만 모자라면 뒤집지 않고 그만큼만 올린다', () => {
    const y = PHONE.screenHeight - PHONE.bottom - MENU - PRESS_MENU.gap - 40 + 20;
    const place = placePressMenu({...PHONE, anchor: {y, height: 40}, menuHeight: MENU});
    expect(place).toMatchObject({side: 'below', shift: -20});
  });

  it('위쪽 글은 반응 띠가 상태 줄에 가리지 않을 만큼 내려온다', () => {
    const place = placePressMenu({...PHONE, anchor: {y: 70, height: 40}, menuHeight: MENU});
    expect(place.stripTop + place.shift).toBeGreaterThanOrEqual(PHONE.top);
  });

  it('한 번 선 쪽은 「더 보기」로 높이가 바뀌어도 그대로다', () => {
    const anchor = {y: 720, height: 40};
    expect(placePressMenu({...PHONE, anchor, menuHeight: 60, keep: 'above'}).side).toBe('above');
    expect(placePressMenu({...PHONE, anchor: {y: 380, height: 84}, menuHeight: 420, keep: 'below'}).side).toBe('below');
  });

  it('화면보다 긴 글은 창만 줄고, 띠와 메뉴는 화면 안에 남는다', () => {
    const place = placePressMenu({...PHONE, anchor: {y: -900, height: 1500}, menuHeight: MENU});
    expect(place.shift).toBe(0);
    expect(place.stripTop).toBeGreaterThanOrEqual(PHONE.top);
    expect(place.frame.height).toBeGreaterThanOrEqual(PRESS_MENU.minWindow);
    expect(place.menuEdge + place.menuMax).toBeLessThanOrEqual(PHONE.screenHeight - PHONE.bottom);
    // 손가락 밑에 있던 줄이 창 안에서도 같은 높이다.
    expect(place.frame.top + place.inset).toBeLessThanOrEqual(place.frame.top);
  });

  it('글자가 아주 커도 메뉴는 남은 자리만 쓰고 안에서 민다', () => {
    const place = placePressMenu({...PHONE, anchor: {y: 300, height: 260}, menuHeight: 900});
    expect(place.menuMax).toBeGreaterThan(0);
    expect(place.menuEdge + place.shift + place.menuMax).toBeLessThanOrEqual(PHONE.screenHeight);
  });

  it('좁은 화면에서는 이모지 칸이 줄어 한 줄을 지키고, 메뉴는 가장자리를 넘지 않는다', () => {
    expect(emojiCell(402, 7)).toBe(PRESS_MENU.emojiCell);
    expect(emojiCell(320, 7) * 7 + 2 * PRESS_MENU.stripPadX).toBeLessThanOrEqual(320 - 2 * PRESS_MENU.edge);
    expect(alignTo(true, 0, 60, 226, 402)).toBe(PRESS_MENU.edge);
    expect(alignTo(false, 300, 380, 226, 402)).toBe(402 - PRESS_MENU.edge - 226);
  });
});

const SELF = '11111111-1111-4111-8111-111111111111';
const OTHER = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const NOW = 1_700_000_000_000;
const person = (id: string, displayName: string) => ({
  id, displayName, handle: displayName, workspaceId: 'ws', kind: 'human', status: 'active', channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0,
}) as unknown as RosterMember;
const DIRECTORY = makeDirectory([person(SELF, '이도현'), person(OTHER, '박서연')]);
const MESSAGE = {
  id: 'msg-1', channelId: 'ch', seq: 1, hlcTs: 1, hlcCount: 0, authorMemberId: SELF, type: 'text', body: '배너는 낮과 밤 둘 다 봤어요', state: 'sent', createdAtMs: NOW,
} as Message;

/** 줄이 선 자리. Jest 의 `measureInWindow` 는 답하지 않으므로 기기처럼 바로 답하게 한다. */
const ROW = {x: 0, y: 300, width: 750, height: 60};
const {default: NATIVE} = jest.requireActual('@react-native/jest-preset/jest/MockNativeMethods') as {default: {measureInWindow: jest.Mock}};

function openMenu(over: Partial<MessageRowActions> = {}) {
  const actions: MessageRowActions = {
    myMemberId: SELF,
    onToggleReaction: jest.fn().mockResolvedValue(undefined),
    onEdit: jest.fn().mockResolvedValue(undefined),
    onDelete: jest.fn().mockResolvedValue(undefined),
    onOpenThread: jest.fn(),
    onReplyInline: jest.fn(),
    ...over,
  };
  render(<MessageRow message={MESSAGE} startsGroup directory={DIRECTORY} chips={[]} nowMs={NOW} actions={actions} />);
  finger('touchStart', 200, 320);
  fireEvent(screen.getByTestId('message-press'), 'longPress');
  return actions;
}
const finger = (kind: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', x: number, y: number) =>
  fireEvent(screen.getAllByTestId('message-row', {includeHiddenElements: true})[0], kind, {nativeEvent: {pageX: x, pageY: y, locationX: x, locationY: y}});

/** 기기의 레이아웃 대신: 때 한 줄 32, 줄마다 46. */
function layOut(ids: string[]) {
  ids.forEach((id, index) => fireEvent(screen.getByTestId(id), 'layout', {nativeEvent: {layout: {x: 0, y: 32 + index * 46, width: 226, height: 46}}}));
}
const styleOf = (id: string) => StyleSheet.flatten(screen.getByTestId(id).props.style) as {left: number; top: number; width: number};

beforeEach(() => {
  NATIVE.measureInWindow.mockImplementation((done: (...at: number[]) => void) => done(ROW.x, ROW.y, ROW.width, ROW.height));
});
afterEach(() => {
  NATIVE.measureInWindow.mockReset();
  cleanup();
});

describe('떼지 않고 밀어 고르기', () => {
  const ROWS = ['sheet-reply', 'sheet-edit', 'sheet-more'];

  it('연 손가락을 그대로 떼면 메뉴가 남고, 아무것도 고르지 않는다', () => {
    const actions = openMenu();
    layOut(ROWS);
    finger('touchMove', 204, 324);
    finger('touchEnd', 204, 324);
    expect(screen.getByTestId('press-menu')).toBeTruthy();
    expect(actions.onOpenThread).not.toHaveBeenCalled();
  });

  it('반응 위로 밀어 떼면 그 반응이 달린다', async () => {
    const pulse = jest.spyOn(haptics, 'event');
    const actions = openMenu();
    const strip = styleOf('quick-reactions');
    const second = strip.left + PRESS_MENU.stripPadX + PRESS_MENU.emojiCell * 1.5;
    finger('touchMove', 200, 320);
    finger('touchMove', second, strip.top + 20);
    expect(pulse).toHaveBeenLastCalledWith('reactionCandidateChanged');
    finger('touchEnd', second, strip.top + 20);
    await waitFor(() => expect(actions.onToggleReaction).toHaveBeenCalledTimes(1), {timeout: 8000});
    expect((actions.onToggleReaction as jest.Mock).mock.calls[0][1]).toBe('✅');
    pulse.mockRestore();
  }, 15000);

  it('메뉴의 줄 위로 밀어 떼면 그 줄이 눌린다', async () => {
    const actions = openMenu();
    layOut(ROWS);
    const x = ROW.width - 60;
    const y = ROW.y + ROW.height + PRESS_MENU.gap + 32 + 20;
    finger('touchMove', 200, 320);
    finger('touchMove', x, y);
    finger('touchEnd', x, y);
    await waitFor(() => expect(actions.onOpenThread).toHaveBeenCalledTimes(1), {timeout: 8000});
  }, 15000);

  it('메뉴 밖에서 떼거나 스크롤이 가져가면 아무것도 고르지 않는다', () => {
    const actions = openMenu();
    const strip = styleOf('quick-reactions');
    finger('touchMove', 200, 320);
    finger('touchMove', strip.left + 20, strip.top + 20);
    finger('touchMove', 5, 800);
    finger('touchEnd', 5, 800);
    expect(screen.getByTestId('press-menu')).toBeTruthy();
    expect(actions.onToggleReaction).not.toHaveBeenCalled();
  });
});

describe('누른 글과 메뉴의 줄', () => {
  it('떠 있는 글은 낭독에서 빠지고, 메뉴의 첫 줄이 누가 언제 쓴 무슨 글인지 말한다', () => {
    openMenu();
    expect(screen.getByTestId('held-message', {includeHiddenElements: true}).props.accessibilityElementsHidden).toBe(true);
    const spoken = screen.getByTestId('sheet-caption').props.accessibilityLabel as string;
    expect(spoken).toContain('이도현');
    expect(spoken).toContain('배너는 낮과 밤 둘 다 봤어요');
  });

  it('「스레드」는 그 글의 스레드로 간다 — 아래 입력창의 답장이 아니다', async () => {
    const actions = openMenu();
    fireEvent.press(screen.getByTestId('sheet-reply'));
    await waitFor(() => expect(actions.onOpenThread).toHaveBeenCalledTimes(1), {timeout: 8000});
    expect(actions.onReplyInline).not.toHaveBeenCalled();
  }, 15000);
});

describe('스레드의 첫 줄들', () => {
  const at = (id: string, startsGroup: boolean) => ({kind: 'message', startsGroup, message: {...MESSAGE, id} as Message});
  const root = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';

  it('원글 위의 날짜는 빠지고, 첫 답글은 제 얼굴 · 이름으로 시작한다', () => {
    const items = leadFirst([{kind: 'day'}, at(root, true), at('r1', false), at('r2', false), {kind: 'day'}, at('r3', true)], root);
    expect(items.map(item => item.kind)).toEqual(['message', 'message', 'message', 'day', 'message']);
    expect(items.slice(1, 3).map(item => (item as {startsGroup?: boolean}).startsGroup)).toEqual([true, false]);
  });

  it('원글이 아직 없으면 그대로 둔다', () => {
    const items = [{kind: 'day'}, at('r1', false)];
    expect(leadFirst(items, root)).toEqual(items);
  });
});

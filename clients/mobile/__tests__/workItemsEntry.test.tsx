import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react-native';
import {QueryClientProvider} from '@tanstack/react-query';
import React from 'react';
import {StyleSheet} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {INITIAL_NAV, type NavState} from '../src/nav/state';
import AppShell from '../src/shell/AppShell';
import {plusMenuGeometry} from '../src/shell/PlusMenu';
import {barSlots, SHELL, shellGeometry, tabWidthFor} from '../src/shell/ShellChrome';
import {forgetKnownServers, knownServer, parseKnownServers, rememberServer} from '../src/storage/knownServer';
import {NON_SECRET_KEYS} from '../src/storage/kv';
import {item, openShell, SELF, serve, world, type WorkWorld} from './fixtures/workServer';
import {drainRender, installAppClock, makeQueryClient, mmkvStore, resetSession, settle, SHELL_WAIT_TEST_TIMEOUT_MS, signIn, WS_ID} from './testkit';

// 하단 줄의 「내 업무」 칸 (#8202 · #8126). 셸 전체를 세우고 가짜는 서버의 답뿐이다. 서버가 업무를 켜지 않았거나 내가 게스트면 칸이 없고, 아직 모르면 자리만
// 비운다. 앱을 켤 때마다 단추가 옆으로 움직이지 않게, 마지막으로 안 답에서 시작한다.

jest.setTimeout(SHELL_WAIT_TEST_TIMEOUT_MS);
beforeEach(() => installAppClock());
afterEach(() => {
  cleanup();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const HIDDEN = {includeHiddenElements: true} as const;
const has = (id: string) => screen.queryByTestId(id, HIDDEN) !== null;
const flat = (id: string) => StyleSheet.flatten(screen.getByTestId(id, HIDDEN).props.style) as {width: number; marginLeft: number; left: number; paddingBottom: number};

/** 화면에 그려진 하단 줄: 칸마다 왼쪽 끝과 폭(폭과 앞의 빈칸으로 세어 나간다), 그리고 알약의 폭. 끝의 칸은 탭이 아닐 수 있어 탭으로는 폭을 알 수 없다. */
function drawn(): {tabs: {id: string; left: number; width: number}[]; face: number | null; bar: number} {
  let at = 1 + SHELL.barPadding;
  const tabs = screen.getAllByTestId(/^tab-(home|work|inbox)$/, HIDDEN).map((node, i) => {
    const {width, marginLeft} = StyleSheet.flatten(node.props.style) as {width: number; marginLeft: number};
    const left = at + (i > 0 ? SHELL.barGap : 0) + marginLeft;
    at = left + width;
    return {id: String(node.props.testID), left, width};
  });
  return {tabs, face: has('shell-ask') ? 1 + flat('shell-ask').left : null, bar: flat('shell-tabs').width + 2 * (SHELL.barPadding + 1)};
}
/** 창(시험의 폭 750) 안에서 + 원의 오른쪽 끝. 알약 + 틈 + 원이 한 묶음으로 가운데에 선다. */
const plusRight = () => (750 + drawn().bar + SHELL.plusGap + SHELL.plus) / 2;
const menuRight = () => {
  fireEvent.press(screen.getByTestId('shell-plus'));
  const {left, width} = flat('plus-menu');
  fireEvent.press(screen.getByTestId('plus-menu-scrim', HIDDEN));
  return left + width;
};

/** 앱을 다시 켠다: 기기에 적어 둔 것은 그대로이고 화면과 캐시는 새것이다. */
async function relaunch(state: WorkWorld, nav: Partial<NavState> = {}): Promise<void> {
  const kept = mmkvStore.get(NON_SECRET_KEYS.knownServer);
  await drainRender();
  resetSession();
  signIn(SELF);
  if (kept !== undefined) mmkvStore.set(NON_SECRET_KEYS.knownServer, kept);
  serve(state);
  render(
    <QueryClientProvider client={makeQueryClient()}>
      <AppShell member={SELF} initialNav={{...INITIAL_NAV, ...nav}} />
    </QueryClientProvider>,
  );
}
/** 업무를 켰는지 묻는 읽기가 끝나지 않는 서버. */
const silent = (over: Partial<WorkWorld> = {}) => world({hold: '/projects', ...over});

describe('업무가 켜진 서버', () => {
  it('홈 · 인박스 · 얼굴 · 내 업무 차례로 서고, 누르면 목록이 탭으로 선다 — 뒤로 단추는 없고 목록 끝은 하단 줄만큼 빈다', async () => {
    openShell(world({items: [item(1)]}));
    await waitFor(() => expect(has('tab-work') && has('shell-ask')).toBe(true));
    const {tabs, face} = drawn();
    expect([...tabs.map(({id, left}) => ({id, left})), {id: 'shell-ask', left: face}].sort((a, b) => a.left! - b.left!).map(({id}) => id)).toEqual(['tab-home', 'tab-inbox', 'shell-ask', 'tab-work']);
    expect(has('work-items-title')).toBe(false);
    fireEvent.press(screen.getByTestId('tab-work'));
    await waitFor(() => expect(screen.getByTestId('work-items-list')).toBeTruthy());
    expect(screen.getByTestId('tab-work').props.accessibilityState).toEqual({selected: true});
    expect(has('work-items-back')).toBe(false);
    expect(StyleSheet.flatten(screen.getByTestId('work-items-list').props.contentContainerStyle).paddingBottom).toBeGreaterThanOrEqual(SHELL.clearance);
    // 다른 탭에 다녀와도 목록은 내려가지 않는다(굴린 자리가 남는다).
    fireEvent.press(screen.getByTestId('tab-home'));
    expect(screen.queryByTestId('work-items-list')).toBeNull();
    expect(has('work-items-list')).toBe(true);
  });

  it('켜져 있다가 꺼지면 홈으로 옮기고 칸이 사라진다', async () => {
    const state = world({items: [item(1)]});
    const {client} = openShell(state, {tab: 'work'});
    await waitFor(() => expect(screen.getByTestId('work-items-list')).toBeTruthy());
    state.projects = null;
    await act(async () => { await client.refetchQueries({queryKey: ['projects']}); });
    await waitFor(() => expect(has('tab-work')).toBe(false));
    expect(screen.getByTestId('tab-home').props.accessibilityState).toEqual({selected: true});
    expect(has('work-items-title')).toBe(false);
    expect(knownServer(WS_ID).work).toBe(false);
  });
});

describe('칸이 없는 곳', () => {
  it.each([
    ['업무를 켜지 않은 서버', {projects: null}],
    ['게스트', {projects: [], guest: true}],
  ])('%s: 칸이 없고 업무도 묻지 않으며, 내 업무로 가는 길은 홈이다', async (_who, over) => {
    const state = world(over);
    openShell(state, {tab: 'work'});
    await waitFor(() => expect(has('shell-ask') && knownServer(WS_ID).work === false).toBe(true));
    const {tabs, face, bar} = drawn();
    expect(tabs.map(({id}) => id)).toEqual(['tab-home', 'tab-inbox']);
    // 얼굴은 여기서도 인박스 바로 다음이고, 끝의 칸이라도 알약 안에 든다.
    const [home, inbox] = tabs;
    expect(face).toBe(inbox!.left + inbox!.width + SHELL.barGap);
    expect(inbox!.left).toBe(home!.left + home!.width + SHELL.barGap);
    expect(bar).toBe(shellGeometry(750, 3).barWidth);
    expect(screen.getByTestId('tab-home').props.accessibilityState).toEqual({selected: true});
    expect(has('work-items-title')).toBe(false);
    fireEvent.press(screen.getByTestId('tab-inbox'));
    await settle(2_000);
    const asked = state.reads.filter(url => url.includes('/work-items')).length;
    await settle(120_000);
    expect(state.reads.filter(url => url.includes('/work-items'))).toHaveLength(asked);
  });
});

describe('앱을 켤 때 단추가 옆으로 움직이지 않는다', () => {
  const places = () => drawn().tabs.filter(({id}) => id !== 'tab-work');

  it('처음이라 모르면 자리만 비우고, 켜졌다는 답이 오면 그 자리에 선다', async () => {
    const state = silent();
    openShell(state);
    await waitFor(() => expect(has('shell-ask')).toBe(true));
    expect(has('tab-work')).toBe(false);
    const [before, {bar, face}] = [places(), drawn()];
    expect(bar).toBe(shellGeometry(750, 4).barWidth);
    expect(menuRight()).toBeCloseTo(plusRight());
    await act(async () => state.release?.());
    await waitFor(() => expect(has('tab-work')).toBe(true));
    expect([places(), drawn().bar, drawn().face]).toEqual([before, bar, face]);
    expect(drawn().tabs.at(-1)!.left).toBe(1 + SHELL.barPadding + 3 * (before[0]!.width + SHELL.barGap));
  });

  it.each([['켜졌던', {}, true], ['꺼졌던', {projects: null}, false]] as const)('%s 서버를 다시 켜면 답을 기다리지 않고 그대로 시작한다', async (_name, over, on) => {
    openShell(world(over));
    await waitFor(() => expect(knownServer(WS_ID).work).toBe(on));
    await relaunch(silent(over));
    // 첫 그림부터: 명부도 프로젝트도 아직 답하지 않았다.
    expect(has('tab-work')).toBe(on);
    const {tabs} = drawn();
    await waitFor(() => expect(has('shell-ask')).toBe(true));
    expect(drawn().tabs).toEqual(tabs);
  });

  it('읽기가 실패한 것은 없다는 답이 아니다: 자리를 그대로 두고 적지도 않는다', async () => {
    const state = world({broken: {'/projects': 500}});
    openShell(state);
    await waitFor(() => expect(has('shell-ask')).toBe(true));
    await settle(2_000);
    expect(barSlots('pending', true)).toHaveLength(4);
    expect(drawn().bar).toBe(shellGeometry(750, 4).barWidth);
    expect(knownServer(WS_ID)).toEqual({latest: true});
  });

  it('로그아웃하면 지운다', async () => {
    openShell(world());
    await waitFor(() => expect(knownServer(WS_ID)).toEqual({work: true, latest: true}));
    fireEvent.press(screen.getByTestId('profile-avatar'));
    fireEvent.press(screen.getByTestId('sign-out'));
    fireEvent.press(screen.getByTestId('sign-out-confirm'));
    expect(mmkvStore.has(NON_SECRET_KEYS.knownServer)).toBe(false);
  });
});

describe('적어 두는 값', () => {
  beforeEach(() => forgetKnownServers());

  it('워크스페이스마다 참 · 거짓 둘뿐이고, 망가진 값은 모르는 것으로 읽는다', () => {
    rememberServer('a', {work: true});
    rememberServer('b', {latest: false});
    rememberServer('a', {latest: true});
    expect([knownServer('a'), knownServer('b'), knownServer('c')]).toEqual([{work: true, latest: true}, {latest: false}, {}]);
    expect(parseKnownServers('{"a":{"work":"yes","latest":true,"text":"안내문 두 번째 안 올렸어요"},"b":3}')).toEqual({a: {latest: true}});
    for (const broken of [undefined, '', '[]', 'null', '{']) expect(parseKnownServers(broken)).toEqual({});
  });
});

describe('칸의 수가 폭과 ＋ 메뉴의 자리를 정한다', () => {
  it('얼굴은 늘 인박스 바로 다음이고, 아직 모르는 업무의 자리는 맨 끝이다', () => {
    expect([barSlots('on', true), barSlots('pending', true), barSlots('off', true)]).toEqual([
      ['home', 'inbox', 'summon', 'work'],
      ['home', 'inbox', 'summon', null],
      ['home', 'inbox', 'summon'],
    ]);
    expect([barSlots('on', false), barSlots('pending', false), barSlots('off', false)]).toEqual([
      ['home', 'inbox', 'work'],
      ['home', 'inbox', null],
      ['home', 'inbox'],
    ]);
  });

  it.each([
    ['네 칸', {}, true, 4],
    ['세 칸(업무 꺼짐)', {projects: null}, true, 3],
  ])('%s: 그려진 알약과 메뉴가 같은 자리를 가리킨다', async (_name, over, face, slots) => {
    openShell(world(over));
    await waitFor(() => expect(has('shell-ask') === face && knownServer(WS_ID).work !== undefined).toBe(true));
    const {tabs, bar} = drawn();
    expect(tabs[0]!.width).toBe(tabWidthFor(750, slots));
    expect(bar).toBe(shellGeometry(750, slots).barWidth);
    expect(menuRight()).toBeCloseTo(plusRight());
  });

  it.each([2, 3, 4].flatMap(slots => [320, 375, 390, 430].map(width => [slots, width] as const)))('%i칸 · %i 폭: 한 묶음으로 가운데에 서고 넘치지 않으며, 메뉴의 오른쪽 끝은 + 를 따라간다', (slots, width) => {
    const bar = shellGeometry(width, slots);
    expect(bar.barLeft).toBeCloseTo(width - bar.plusRight);
    expect(bar.barLeft).toBeGreaterThanOrEqual(16);
    expect(bar.gap).toBe(SHELL.plusGap);
    expect(tabWidthFor(width, slots)).toBeGreaterThanOrEqual(44);
    expect(plusMenuGeometry(width, slots).right).toBeCloseTo(width - bar.plusRight);
  });
});

it('＋ 메뉴의 「작업」은 전과 같은 작업 목록을 연다', async () => {
  openShell(world());
  await waitFor(() => expect(screen.getByTestId('shell-plus')).toBeTruthy());
  fireEvent.press(screen.getByTestId('shell-plus'));
  fireEvent.press(screen.getByTestId('plus-menu-work'));
  await waitFor(() => expect(screen.getByTestId('work-title')).toBeTruthy());
  expect(screen.queryByTestId('work-items-title')).toBeNull();
});

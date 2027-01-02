import type {Channel} from '@momo/core/lib/api';
import {act, cleanup, render, waitFor} from '@testing-library/react-native';
import React from 'react';
import {AccessibilityInfo, Linking, Text} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {installOpenLinkInbox, resetOpenLinkInboxForTest} from '../src/deeplink/openLink';
import {useOpenLinkRouting} from '../src/deeplink/useOpenLinkRouting';
import {AccountsOverride, type AccountsDoor} from '../src/session/accounts';
import {accountsDoor, phoneAccount} from './fixtures/accountsDoor';

// =============================================================================
// 웹의 「앱에서 열기」가 폰에서 여는 대화 (#8092). 주소가 닿는 두 길과, 지금 · 다른 · 없는 워크스페이스의 세 갈래를 잰다.
// =============================================================================

const WS = '22222222-2222-4222-8222-222222222222';
const THERE = '99999999-2222-4222-8222-999999999999';
const NOWHERE = '77777777-2222-4222-8222-777777777777';
const PLAN = '33333333-3333-4333-8333-333333333333';
const FRESH = '44444444-3333-4333-8333-444444444444';
const ME = '11111111-1111-4111-8111-111111111111';

const channel = (id: string, name: string) => ({id, workspaceId: WS, kind: 'public', name, muted: false}) as Channel;
interface ListRead {
  data: Channel[] | undefined;
  isPending: boolean;
  isError: boolean;
  isFetching: boolean;
  isPaused: boolean;
  dataUpdatedAt: number;
  refetch: jest.Mock;
}
let mockList: ListRead;
let mockHere = WS;

jest.mock('../src/features/workspace/queries', () => ({
  useChannels: () => mockList,
  useDirectory: () => ({directory: new Map(), isPending: false}),
}));
jest.mock('../src/session/useSession', () => ({
  ...jest.requireActual('../src/session/useSession'),
  useSession: () => ({workspaceId: mockHere, member: {id: ME}}),
}));

const urlListeners = new Set<(event: {url: string}) => void>();
const arrive = (url: string) =>
  act(async () => {
    for (const listener of [...urlListeners]) listener({url});
  });
const to = (ws: string, id?: string) => `oort://open?ws=${ws}${id ? `&channel=${id}` : ''}`;

const dispatch = jest.fn();
let uninstall: () => void = () => {};

function Shell() {
  const {notice} = useOpenLinkRouting(dispatch);
  return <Text testID="notice">{notice ?? ''}</Text>;
}
const shell = (door: AccountsDoor = accountsDoor()) => (
  <AccountsOverride.Provider value={door}>
    <Shell />
  </AccountsOverride.Provider>
);
const mount = (door?: AccountsDoor) => render(shell(door));
/** 링크보다 나중에 읽은 답. */
const answered = (next: Partial<ListRead>): ListRead => ({...mockList, isFetching: false, dataUpdatedAt: Date.now() + 1, ...next});
const opened = (id: string, title: string) => ({type: 'openFromNotification', conversation: {channelId: id, title}});

beforeEach(() => {
  mockHere = WS;
  // 진짜 `refetch` 는 줄을 돌려주지 않는다: 새 목록은 다음 그리기로만 온다.
  mockList = {data: [channel(PLAN, '기획')], isPending: false, isError: false, isFetching: false, isPaused: false, dataUpdatedAt: 1, refetch: jest.fn(async () => ({isError: false}))};
  dispatch.mockClear();
  urlListeners.clear();
  resetOpenLinkInboxForTest();
  jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockImplementation(() => {});
  jest.spyOn(Linking, 'getInitialURL').mockResolvedValue(null);
  jest.spyOn(Linking, 'addEventListener').mockImplementation(((_type: string, listener: (event: {url: string}) => void) => {
    urlListeners.add(listener);
    return {remove: () => urlListeners.delete(listener)};
  }) as unknown as typeof Linking.addEventListener);
  uninstall = installOpenLinkInbox();
});

afterEach(() => {
  cleanup();
  uninstall();
  jest.restoreAllMocks();
});

describe('앱에서 열기 (#8092)', () => {
  it('지금 워크스페이스의 대화를 홈 위에 연다', async () => {
    mount();
    await arrive(to(WS, PLAN.toUpperCase()));
    expect(dispatch.mock.calls).toEqual([[opened(PLAN, '기획')]]);
  });

  it('앱을 켠 링크는 셸이 설 때까지 남고, 다시 서도 한 번만 연다', async () => {
    uninstall();
    resetOpenLinkInboxForTest();
    (Linking.getInitialURL as jest.Mock).mockResolvedValue(to(WS, PLAN));
    uninstall = installOpenLinkInbox();
    await act(async () => {});
    const first = mount();
    await waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
    first.unmount();
    uninstall();
    uninstall = installOpenLinkInbox();
    mount();
    await act(async () => {});
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('목록이 오기를 기다린다', async () => {
    mockList = {...mockList, data: undefined, isPending: true};
    const view = mount();
    await arrive(to(WS, PLAN));
    expect(dispatch).not.toHaveBeenCalled();
    mockList = {...mockList, data: [channel(PLAN, '기획')], isPending: false};
    view.rerender(shell());
    expect(dispatch.mock.calls).toEqual([[opened(PLAN, '기획')]]);
  });

  it('방금 생긴 대화는 목록을 한 번 더 읽어 연다', async () => {
    const view = mount();
    await arrive(to(WS, FRESH));
    expect(mockList.refetch).toHaveBeenCalledTimes(1);
    mockList = {...mockList, isFetching: true};
    view.rerender(shell());
    expect(dispatch).not.toHaveBeenCalled();
    mockList = answered({data: [channel(PLAN, '기획'), channel(FRESH, '출시')]});
    view.rerender(shell());
    expect(mockList.refetch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls).toEqual([[opened(FRESH, '출시')]]);
  });

  it('볼 수 없는 대화는 목록에서 그렇다고 말한다', async () => {
    const view = mount();
    await arrive(to(WS, FRESH));
    mockList = answered({});
    view.rerender(shell());
    expect(dispatch.mock.calls).toEqual([[{type: 'selectTab', tab: 'home'}]]);
    expect(view.getByTestId('notice').props.children).toBe('이 대화가 없어졌거나 볼 권한이 없어요.');
  });

  it('목록을 읽지 못하면 없다고 하지 않고 목록 자리로 간다', async () => {
    for (const failed of [{isError: true}, {isPaused: true}]) {
      dispatch.mockClear();
      const view = mount();
      await arrive(to(WS, FRESH));
      mockList = {...mockList, ...failed};
      view.rerender(shell());
      expect(dispatch.mock.calls).toEqual([[{type: 'selectTab', tab: 'home'}]]);
      expect(view.getByTestId('notice').props.children).toBe('');
      view.unmount();
      mockList = {...mockList, isError: false, isPaused: false};
    }
  });

  it('이 폰에 든 다른 워크스페이스면 그 계정으로 바꾸고, 새로 선 셸이 마저 연다', async () => {
    const door = accountsDoor({accounts: [phoneAccount(1, {workspaceId: WS}), phoneAccount(2, {workspaceId: THERE})]});
    const view = mount(door);
    await arrive(to(THERE, PLAN));
    expect(door.switchTo.mock.calls).toEqual([['2:gen-2']]);
    expect(dispatch).not.toHaveBeenCalled();
    view.unmount();
    mockHere = THERE;
    mount(door);
    await waitFor(() => expect(dispatch.mock.calls).toEqual([[opened(PLAN, '기획')]]));
    expect(door.switchTo).toHaveBeenCalledTimes(1);
  });

  it('들어 있지 않거나 바꾸지 못한 워크스페이스는 말만 하고, 지금 워크스페이스에서 찾지 않는다', async () => {
    const door = accountsDoor({accounts: [phoneAccount(1, {workspaceId: WS}), phoneAccount(2, {workspaceId: THERE})]});
    door.switchTo.mockResolvedValue({ok: false, why: 'offline'});
    const view = mount(door);
    for (const ws of [NOWHERE, THERE]) {
      dispatch.mockClear();
      await arrive(to(ws, PLAN));
      expect(dispatch.mock.calls).toEqual([[{type: 'selectTab', tab: 'home'}]]);
      expect(view.getByTestId('notice').props.children).toBe('이 대화가 있는 워크스페이스에 아직 로그인하지 않았어요.');
    }
    expect(door.switchTo).toHaveBeenCalledTimes(1);
  });

  it('대화가 없는 링크와 이상한 링크는 아무것도 옮기지 않는다', async () => {
    mount();
    for (const url of [to(WS), 'oort://open', 'oort://open?ws=x&channel=y', `oort://join?code=${PLAN}`]) await arrive(url);
    expect(dispatch).not.toHaveBeenCalled();
  });
});

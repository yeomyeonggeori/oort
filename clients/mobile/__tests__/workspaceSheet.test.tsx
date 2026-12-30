import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react-native';
import React from 'react';
import {AccessibilityInfo, Image, StyleSheet} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {CONFIRM_ARM_MS} from '../src/design/sheetParts';
import {WorkspaceSheet} from '../src/features/workspace/WorkspaceSheet';
import {AccountsOverride, type AccountFailure, type AccountsDoor} from '../src/session/accounts';
import {accountsDoor, phoneAccount} from './fixtures/accountsDoor';
import {describeCloseContract, releaseReduceMotion, setReduceMotion} from './fixtures/sheetContract';

// =============================================================================
// 워크스페이스 시트 (#4289, ADR-0227). 지키는 약속:
//   - 없는 일의 줄은 서지 않는다: 더 넣을 수 없으면 「추가」 가, 초대할 수 없는 사람이면 「멤버 초대하기」 가 없다.
//   - 바꾸는 동안 시트가 서 있고, 안 되면 그 자리에서 까닭을 말한다. 까닭의 낱말은 열한 가지가 모두 있다.
//   - 알림 줄의 이름은 지금 보는 곳이 아니라 알림이 오는 계정의 것이다(`receivesPush`).
//   - 로그아웃은 한 번 묻는다.
// =============================================================================

const three = [phoneAccount(1), phoneAccount(2), phoneAccount(3)];
const spies = {onAdd: jest.fn(), onInvite: jest.fn(), onSignIn: jest.fn(), onClose: jest.fn()};

const open = (door: AccountsDoor, canInvite = true) =>
  render(
    <AccountsOverride.Provider value={door}>
      <WorkspaceSheet canInvite={canInvite} {...spies} />
    </AccountsOverride.Provider>,
  );

const row = (place: number) => screen.getByTestId(`workspace-row-ws-${place}`);
const press = async (testID: string) => {
  await act(async () => {
    fireEvent.press(screen.getByTestId(testID));
  });
};

beforeEach(async () => {
  Object.values(spies).forEach(spy => spy.mockClear());
  await setReduceMotion(true);
});
afterEach(() => {
  cleanup();
  releaseReduceMotion();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describeCloseContract({
  name: 'WorkspaceSheet',
  open: async () => {
    open(accountsDoor());
    await screen.findByTestId('workspace-sheet');
  },
  closedCount: () => spies.onClose.mock.calls.length,
  closeTestID: 'workspace-sheet-close',
  closeLabel: '워크스페이스 닫기',
  scrimTestID: 'workspace-sheet-backdrop',
  scrimLabel: '워크스페이스 닫기',
});

describe('목록', () => {
  it('이름과 지금 보는 곳의 표시가 서고, 하나뿐이어도 열린다', () => {
    open(accountsDoor({accounts: three}));
    expect(within(row(1)).getByText('아침상자')).toBeTruthy();
    expect(row(1).props.accessibilityState).toMatchObject({selected: true});
    expect(row(2).props.accessibilityState).toMatchObject({selected: false});
    expect(screen.getAllByTestId('workspace-chosen', {includeHiddenElements: true})).toHaveLength(1);
    screen.unmount();
    open(accountsDoor());
    expect(row(1)).toBeTruthy();
    expect(screen.queryByTestId('workspace-push')).toBeNull();
  });

  it('이름을 한 번도 읽지 못한 곳은 일반 낱말로 선다', () => {
    open(accountsDoor({accounts: [phoneAccount(1), phoneAccount(2, {workspaceName: ''})]}));
    expect(row(2)).toHaveTextContent('워크스페이스');
  });

  it('다른 워크스페이스의 그림은 요청하지 않는다: 그 계정의 토큰으로만 받을 수 있다', () => {
    const icon = (id: string) => `/v1/workspaces/${id}/avatar/content?v=1`;
    open(accountsDoor({accounts: [phoneAccount(1), phoneAccount(2, {iconUrl: icon('ws-2')})]}));
    const uris = screen.UNSAFE_getAllByType(Image).map(image => (image.props.source as {uri?: string} | undefined)?.uri).filter(Boolean);
    expect(uris).toEqual([]);
    expect(within(row(2)).getByTestId('workspace-letter', {includeHiddenElements: true})).toHaveTextContent('종');
  });

  it('로고가 없는 곳은 지금 있는 곳이든 아니든 첫 글자로 서서 오가도 그림이 바뀌지 않는다 (#4289)', () => {
    open(accountsDoor({accounts: [phoneAccount(1), phoneAccount(2)]}));
    expect(within(row(1)).getByTestId('workspace-letter', {includeHiddenElements: true})).toHaveTextContent('아');
    expect(within(row(2)).getByTestId('workspace-letter', {includeHiddenElements: true})).toHaveTextContent('종');
    expect(screen.queryByTestId('home-logo-brand', {includeHiddenElements: true})).toBeNull();
    screen.unmount();

    open(accountsDoor({accounts: [phoneAccount(1, {active: false}), phoneAccount(2, {active: true})]}));
    expect(within(row(1)).getByTestId('workspace-letter', {includeHiddenElements: true})).toHaveTextContent('아');
    expect(within(row(2)).getByTestId('workspace-letter', {includeHiddenElements: true})).toHaveTextContent('종');
    expect(screen.queryByTestId('home-logo-brand', {includeHiddenElements: true})).toBeNull();
  });

  it('로고가 있는 지금 워크스페이스는 로고를 그린다 (#4289)', () => {
    const icon = '/v1/workspaces/ws-1/avatar/content?v=1';
    open(accountsDoor({accounts: [phoneAccount(1, {iconUrl: icon}), phoneAccount(2)]}));
    expect(within(row(1)).getByTestId('home-logo-avatar', {includeHiddenElements: true})).toBeTruthy();
    expect(within(row(1)).queryByTestId('workspace-letter', {includeHiddenElements: true})).toBeNull();
    expect(within(row(2)).getByTestId('workspace-letter', {includeHiddenElements: true})).toHaveTextContent('종');
  });

  it('로그인이 끝난 지금 줄도 이름의 첫 글자다: 그림을 받을 토큰이 없다 (로그인 화면)', () => {
    open(accountsDoor({accounts: [phoneAccount(1, {needsLogin: true, iconUrl: '/v1/workspaces/ws-1/avatar/content?v=1'}), phoneAccount(2)]}));
    expect(screen.getAllByTestId('workspace-letter', {includeHiddenElements: true})).toHaveLength(2);
  });

  it('더 넣을 수 없으면 「추가」 가 서지 않고, 아홉이 찼을 때만 까닭을 말한다', () => {
    open(accountsDoor({accounts: three, canAdd: false}));
    expect(screen.queryByTestId('workspace-add')).toBeNull();
    expect(screen.queryByTestId('workspace-full')).toBeNull();
    screen.unmount();
    open(accountsDoor({accounts: Array.from({length: 9}, (_, at) => phoneAccount(at + 1)), canAdd: false}));
    expect(screen.queryByTestId('workspace-add')).toBeNull();
    expect(screen.getByTestId('workspace-full')).toHaveTextContent('워크스페이스는 아홉 개까지 함께 쓸 수 있어요.');
  });

  it('초대할 수 없는 사람에게는 「멤버 초대하기」 가 없다', () => {
    open(accountsDoor(), false);
    expect(screen.queryByTestId('workspace-invite')).toBeNull();
  });

  it('「추가」 와 「멤버 초대하기」 는 시트를 내린 뒤 한 번 부른다', async () => {
    open(accountsDoor());
    await press('workspace-add');
    expect(spies.onClose).toHaveBeenCalledTimes(1);
    expect(spies.onAdd).toHaveBeenCalledTimes(1);
    screen.unmount();
    open(accountsDoor());
    await press('workspace-invite');
    expect(spies.onInvite).toHaveBeenCalledTimes(1);
  });
});

describe('알림 한 줄', () => {
  it('알림이 오는 계정의 이름을 말한다. 지금 보는 곳이 아니다', () => {
    open(accountsDoor({accounts: [phoneAccount(1), phoneAccount(2, {receivesPush: true})]}));
    expect(screen.getByTestId('workspace-push')).toHaveTextContent('이 폰의 알림은 종이배 스튜디오 것만 와요');
  });

  it.each([
    ['알림이 오는 계정이 없다', [phoneAccount(1), phoneAccount(2)]],
    ['하나뿐이다', [phoneAccount(1, {receivesPush: true})]],
    ['이름을 모른다', [phoneAccount(1), phoneAccount(2, {receivesPush: true, workspaceName: ''})]],
  ])('%s: 서지 않는다', (_, accounts) => {
    open(accountsDoor({accounts}));
    expect(screen.queryByTestId('workspace-push')).toBeNull();
  });
});

describe('바꾸기', () => {
  it('고른 줄에 도는 표시가 서고 다른 줄은 잠긴다. 되면 시트를 닫는다', async () => {
    let done: (value: {ok: true; value: undefined}) => void = () => {};
    const door = accountsDoor({accounts: three, switchTo: jest.fn(() => new Promise(resolve => { done = resolve as never; }))});
    open(door);
    await press('workspace-row-ws-2');
    expect(door.switchTo).toHaveBeenCalledWith('2:gen-2');
    expect(row(2).props.accessibilityState).toMatchObject({busy: true, disabled: false});
    expect(screen.getAllByTestId('workspace-moving')).toHaveLength(1);
    for (const other of ['workspace-row-ws-1', 'workspace-row-ws-3', 'workspace-add', 'workspace-invite']) {
      expect(screen.getByTestId(other).props.accessibilityState).toMatchObject({disabled: true});
    }
    // 같은 줄을 또 눌러도 한 번이다.
    await press('workspace-row-ws-2');
    expect(door.switchTo).toHaveBeenCalledTimes(1);
    expect(spies.onClose).not.toHaveBeenCalled();
    await act(async () => done({ok: true, value: undefined}));
    expect(spies.onClose).toHaveBeenCalledTimes(1);
  });

  it('다른 데서 도는 전환(`switching`)도 그 줄에 선다', () => {
    open(accountsDoor({accounts: three, switching: '3:gen-3'}));
    expect(row(3).props.accessibilityState).toMatchObject({busy: true});
    expect(row(2).props.accessibilityState).toMatchObject({disabled: true});
  });

  it('지금 보는 곳을 누르면 닫기만 한다', async () => {
    const door = accountsDoor({accounts: three});
    open(door);
    await press('workspace-row-ws-1');
    expect(door.switchTo).not.toHaveBeenCalled();
    expect(spies.onClose).toHaveBeenCalledTimes(1);
  });

  const SAID: Record<AccountFailure, string> = {
    closed: '지금은 워크스페이스를 추가할 수 없어요.',
    busy: '다른 워크스페이스로 바꾸는 중이에요. 잠시 뒤 다시 눌러 주세요.',
    gone: '이미 이 폰에서 로그아웃된 워크스페이스예요.',
    needsLogin: '다시 로그인해 주세요',
    unreachable: '서버에 닿지 못했어요. 잠시 뒤 다시 해 주세요.',
    locked: '폰에 저장된 로그인을 지금 읽지 못해요. 잠시 뒤 다시 해 주세요.',
    otherServer: '이 앱은 지금 한 서버의 워크스페이스만 함께 써요.',
    full: '워크스페이스는 아홉 개까지 함께 쓸 수 있어요.',
    samePlace: '이 워크스페이스에는 다른 계정으로 들어와 있어요. 먼저 그 계정에서 로그아웃해 주세요.',
    invalid: '적은 내용을 다시 확인해 주세요.',
    refused: '끝내지 못했어요. 잠시 뒤 다시 해 주세요.',
  };
  it.each(Object.entries(SAID))('안 되면 시트가 남고 까닭을 말한다: %s', async (reason, sentence) => {
    const said = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    open(accountsDoor({accounts: three, switchTo: jest.fn(async () => ({ok: false as const, reason: reason as AccountFailure, cause: new Error('server said this')}))}));
    await press('workspace-row-ws-2');
    expect(screen.getByTestId('workspace-failure')).toHaveTextContent(sentence);
    expect(said).toHaveBeenCalledWith(sentence);
    expect(spies.onClose).not.toHaveBeenCalled();
    expect(row(2).props.accessibilityState).toMatchObject({busy: false, disabled: false});
    expect(JSON.stringify(screen.toJSON())).not.toContain('server said this');
  });
});

describe('로그인이 끝난 줄', () => {
  it('이름 아래에 말하고, 누르면 바꾸지 않고 다시 로그인하는 장으로 간다', async () => {
    const door = accountsDoor({accounts: [phoneAccount(1), phoneAccount(2, {needsLogin: true})]});
    open(door);
    expect(row(2).props.accessibilityLabel).toBe('종이배 스튜디오, 다시 로그인해 주세요');
    expect(screen.getByText('다시 로그인해 주세요')).toBeTruthy();
    await press('workspace-row-ws-2');
    expect(door.switchTo).not.toHaveBeenCalled();
    expect(spies.onSignIn).toHaveBeenCalledWith(expect.objectContaining({workspaceId: 'ws-2'}));
  });
});

describe('이 폰에서 로그아웃', () => {
  const ask = async () => {
    await act(async () => {
      fireEvent(row(2), 'touchStart', {nativeEvent: {pageX: 10, pageY: 10}});
      fireEvent(row(2), 'longPress');
    });
    await press('workspace-sign-out-row');
  };

  it('꾹 누르면 메뉴가 서고, 한 번 물은 뒤에만 뺀다', async () => {
    const door = accountsDoor({accounts: three});
    open(door);
    await ask();
    expect(screen.getByTestId('workspace-sign-out-headline')).toHaveTextContent('종이배 스튜디오에서 로그아웃할까요?');
    expect(door.signOut).not.toHaveBeenCalled();
    // 줄을 누른 자리에 위험 단추가 선다. 이어 떨어진 누름은 받지 않는다.
    await press('workspace-sign-out-confirm');
    expect(door.signOut).not.toHaveBeenCalled();
    await act(async () => void (await new Promise(resolve => setTimeout(resolve, CONFIRM_ARM_MS + 50))));
    await press('workspace-sign-out-confirm');
    await waitFor(() => expect(door.signOut).toHaveBeenCalledWith('2:gen-2'));
    expect(screen.queryByTestId('workspace-menu')).toBeNull();
    expect(spies.onClose).not.toHaveBeenCalled();
  });

  it('알림이 오던 계정을 빼면 이 폰에 알림이 오지 않는다고 먼저 말한다. 하나뿐이거나 다른 계정이면 말하지 않는다', async () => {
    const detail = async (accounts: ReturnType<typeof phoneAccount>[]) => {
      const view = open(accountsDoor({accounts}));
      await ask();
      const quiet = screen.queryByText(/이 폰에는 알림이 오지 않아요/) !== null;
      view.unmount();
      return quiet;
    };
    expect(await detail([phoneAccount(1), phoneAccount(2, {receivesPush: true})])).toBe(true);
    expect(await detail([phoneAccount(1, {receivesPush: true}), phoneAccount(2)])).toBe(false);
    expect(await detail([phoneAccount(2, {active: true, receivesPush: true})])).toBe(false);
  });

  it('취소하면 아무것도 빼지 않는다', async () => {
    const door = accountsDoor({accounts: three});
    open(door);
    await ask();
    await press('workspace-sign-out-cancel');
    await waitFor(() => expect(screen.queryByTestId('workspace-menu')).toBeNull());
    expect(door.signOut).not.toHaveBeenCalled();
  });

  it('화면을 읽어 주는 기능에서는 줄의 동작이고, 바로 묻는다', async () => {
    open(accountsDoor({accounts: three}));
    const actions = row(2).props.accessibilityActions as {name: string; label: string}[];
    expect(actions).toEqual([{name: 'workspace:sign-out', label: '이 폰에서 로그아웃'}]);
    await act(async () => {
      fireEvent(row(2), 'accessibilityAction', {nativeEvent: {actionName: 'workspace:sign-out'}});
    });
    expect(screen.getByTestId('workspace-sign-out-headline')).toBeTruthy();
  });

  it.each([
    [true, 1],
    [false, 0],
  ])('서버가 못 들었으면, 알림이 오던 계정일 때만 등록이 남을 수 있다고 말한다 (%s)', async (receivesPush, lines) => {
    open(accountsDoor({
      accounts: [phoneAccount(1), phoneAccount(2, {receivesPush})],
      signOut: jest.fn(async () => ({ok: true, value: {server: Promise.resolve('unconfirmed')}})) as never,
    }));
    await ask();
    await act(async () => void (await new Promise(resolve => setTimeout(resolve, CONFIRM_ARM_MS + 50))));
    await press('workspace-sign-out-confirm');
    await act(async () => {});
    expect(screen.queryAllByTestId('workspace-failure')).toHaveLength(lines);
    if (lines > 0) expect(screen.getByTestId('workspace-failure')).toHaveTextContent('서버에 닿지 못했어요. 이 폰의 알림 등록이 서버에 남아 있을 수 있어요.');
  });
});

it('지금 보는 곳만 굵다', () => {
  open(accountsDoor({accounts: three}));
  const weight = (name: string) => StyleSheet.flatten(screen.getByText(name).props.style).fontWeight;
  expect([weight('아침상자'), weight('종이배 스튜디오')]).toEqual(['700', '500']);
});

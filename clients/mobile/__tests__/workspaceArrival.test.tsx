import {act, cleanup, render, screen} from '@testing-library/react-native';
import React from 'react';
import {AccessibilityInfo, Text, View} from 'react-native';

import '../src/boot/polyfills';

import {useHomeToast} from '../src/features/home/HomeToast';
import {useSayArrival, WorkspaceArrivalProvider} from '../src/features/workspace/arrival';
import {AccountsOverride, type PhoneAccount} from '../src/session/accounts';
import {accountsDoor, phoneAccount} from './fixtures/accountsDoor';

// =============================================================================
// 바꾼 뒤의 한 줄 (#4289): 어느 워크스페이스에 들어왔는지 새 홈이 한 번 말하고 낭독한다. 앱을 켠 것 · 첫 로그인 · 같은 곳에 다시 로그인한 것은 바뀐 것이 아니다.
// =============================================================================

const BRAND = {kind: 'brand'} as const;

/** 새로 선 홈. 계정이 바뀌면 앱처럼 통째로 새로 선다. */
function Home({workspaceId, name, visible = true}: {workspaceId: string; name: string; visible?: boolean}): React.JSX.Element {
  const {toast, say} = useHomeToast(visible);
  useSayArrival({workspaceId, name, logo: BRAND, visible, say});
  return (
    <View>
      {toast === null ? null : <Text testID="said">{toast.text}</Text>}
      {toast?.mark}
    </View>
  );
}

const App = ({accounts, name, visible}: {accounts: readonly PhoneAccount[]; name?: string; visible?: boolean}) => {
  const here = accounts.find(account => account.active);
  return (
    <AccountsOverride.Provider value={accountsDoor({accounts})}>
      <WorkspaceArrivalProvider>
        {here === undefined ? null : <Home key={here.key} workspaceId={here.workspaceId} name={name ?? here.workspaceName} visible={visible} />}
      </WorkspaceArrivalProvider>
    </AccountsOverride.Provider>
  );
};

const at = (place: number, over: Partial<PhoneAccount>[] = []) =>
  [1, 2, 3].map((one, index) => phoneAccount(one, {active: one === place, ...over[index]}));
const said = () => screen.queryByTestId('said')?.props.children as string | undefined;
let spoken: jest.SpyInstance;
beforeEach(() => {
  spoken = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
});
afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it('앱을 켰을 때는 말하지 않는다', async () => {
  render(<App accounts={at(1)} />);
  await act(async () => {});
  expect(said()).toBeUndefined();
});

it('있던 곳으로 바꾸면 「바꿨어요」 를 한 번 말하고 낭독한다. 조사는 이름을 따른다', async () => {
  render(<App accounts={at(1)} />);
  screen.rerender(<App accounts={at(2)} />);
  await act(async () => {});
  expect(said()).toBe('종이배 스튜디오로 바꿨어요');
  expect(screen.getByTestId('workspace-arrival-switched', {includeHiddenElements: true})).toBeTruthy();
  expect(spoken.mock.calls).toEqual([['종이배 스튜디오로 바꿨어요']]);
  screen.rerender(<App accounts={at(3)} />);
  await act(async () => {});
  expect(said()).toBe('주말 합창단으로 바꿨어요');
});

it('새로 더한 곳과 다시 로그인한 곳은 「들어왔어요」 다', async () => {
  render(<App accounts={[phoneAccount(1)]} />);
  screen.rerender(<App accounts={[phoneAccount(1, {active: false}), phoneAccount(2, {active: true})]} />);
  await act(async () => {});
  expect(said()).toBe('종이배 스튜디오에 들어왔어요');
  expect(screen.getByTestId('workspace-arrival-entered', {includeHiddenElements: true})).toBeTruthy();
  screen.unmount();
  render(<App accounts={at(1, [{}, {needsLogin: true}])} />);
  screen.rerender(<App accounts={at(2)} />);
  await act(async () => {});
  expect(said()).toBe('종이배 스튜디오에 들어왔어요');
});

it('칸을 옮기는 사이 잠깐 아무도 없어도 앞의 곳을 기억한다', async () => {
  render(<App accounts={at(1)} />);
  screen.rerender(<App accounts={at(0)} />);
  screen.rerender(<App accounts={at(2)} />);
  await act(async () => {});
  expect(said()).toBe('종이배 스튜디오로 바꿨어요');
});

it('모두 로그아웃한 뒤의 첫 로그인은 바뀐 것이 아니다', async () => {
  render(<App accounts={[phoneAccount(1)]} />);
  screen.rerender(<App accounts={[]} />);
  screen.rerender(<App accounts={[phoneAccount(2, {active: true})]} />);
  await act(async () => {});
  expect(said()).toBeUndefined();
});

it('같은 곳에 다시 로그인한 것은 말하지 않는다', async () => {
  render(<App accounts={at(1)} />);
  screen.rerender(<App accounts={at(1, [{key: '1:gen-next'}])} />);
  await act(async () => {});
  expect(said()).toBeUndefined();
});

it('이름을 알게 될 때까지 기다린다', async () => {
  render(<App accounts={at(1)} />);
  screen.rerender(<App accounts={at(2)} name="" />);
  await act(async () => {});
  expect(said()).toBeUndefined();
  screen.rerender(<App accounts={at(2)} name="종이배 스튜디오" />);
  await act(async () => {});
  expect(said()).toBe('종이배 스튜디오로 바꿨어요');
});

it('이름이 너무 늦게 오면 말하지 않는다', async () => {
  const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
  render(<App accounts={at(1)} />);
  screen.rerender(<App accounts={at(2)} name="" />);
  await act(async () => {});
  now.mockReturnValue(1_000_000 + 16_000);
  screen.rerender(<App accounts={at(2)} name="종이배 스튜디오" />);
  await act(async () => {});
  expect(said()).toBeUndefined();
});

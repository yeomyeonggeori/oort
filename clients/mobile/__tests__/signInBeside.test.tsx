// 다른 계정이 이 폰에 남아 있는 동안 선 로그인 화면 (#4289, ADR-0227 D1 · D7 · D8 · I-6 · I-8 · I-15). 진짜 앱의 뿌리와 진짜 로그인 화면 · 저장소로 본다. 로그인된 안쪽만
// 짧은 것으로 바꿨다.
//
// 지키는 약속:
//   - 다른 서버의 주소 · 초대 · QR 은 아무것도 보내기 전에 막히고, 서 있는 자리에서 한 줄로 까닭을 말한다. 남은 계정은 그대로다.
//   - 같은 워크스페이스의 다른 멤버는 물은 뒤에만 바뀐다. 바꾸면 먼저 든 사람이, 그만두면 방금 온 사람이 서버에서도 끝난다.
//   - 어느 걸음에서든 남은 계정의 목록으로 돌아갈 수 있다.
//   - 로그인이 하나뿐인 폰은 아무것도 달라지지 않는다.
import type {QueryClient} from '@tanstack/react-query';
import type {useWorkItemChange} from '../src/features/workItemDetail/useWorkItemDetail';
import type {usePauseNotifications} from '../src/features/profile/selfStatus';
import {workItemQueryKeys} from '@momo/core/features/workItems/api';
import {authenticate, refreshSessionOutcome} from '@momo/core/lib/api';
import {createDeferred} from '@momo/core/testkit';
import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react-native';
import React from 'react';
import {AccessibilityInfo, Linking} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import App from '../App';
import {resetLaunchForTest} from '../src/boot/launch';
import {CONFIRM_ARM_MS} from '../src/design/sheetParts';
import {channelDraftKey, readDraft, readDrafts, saveDraft} from '../src/features/conversation/drafts';
import {addAccount, moveTo} from '../src/session/accountMove';
import {seatHeld, signInBeside, type Entered} from '../src/session/accounts';
import {accountPort, accountRows, copyAccountFace, getCurrentSlot, signOutSlot} from '../src/storage/secureSession';
import {getServerBase, setServerBase} from '../src/storage/serverBase';
import {releaseReduceMotion, setReduceMotion} from './fixtures/sheetContract';
import {accountServer, emailOf, forgetProcess, item, keychain, keychainRefuses, kept, ledgerOnDisk, newPhone, person, quiet, type AccountServer} from './testkit/accounts';
import {BASE_URL} from './testkit/ids';

const A = person(1);
const A2 = person(1, 'b');
const B = person(2);
const B2 = person(2, 'b');
const C = person(3);
const OTHER = 'https://other.example.com';
const CODE = 'Beside-Invite-0123456789abcdef';
const VOUCHER = 'dEv1c3L1nkT0kenF1xtureDoN0tL0gOrSt0reXXXXXX';
const REDEEM = '/v1/auth/device-link/redeem';
const ELSEWHERE = '이 앱은 지금 한 서버의 워크스페이스만 함께 써요.';

let mockProbe = false;
let mockClient: QueryClient;
let mockChange: ReturnType<typeof useWorkItemChange>;
let mockPause: ReturnType<typeof usePauseNotifications>;

jest.mock('../src/shell/AppShell', () => {
  const {useQueryClient} = require('@tanstack/react-query');
  const {useWorkItemChange: useChange} = require('../src/features/workItemDetail/useWorkItemDetail');
  const {usePauseNotifications: usePause} = require('../src/features/profile/selfStatus');
  function Probe({workspace}: {workspace: string}) {
    mockClient = useQueryClient();
    mockChange = useChange(workspace, 7);
    mockPause = usePause(workspace);
    return null;
  }
  const {Text} = require('react-native');
  const {SessionProvider} = require('../src/session/useSession');
  return {
    __esModule: true,
    default: ({member}: {member: {displayName: string; workspaceId: string}}) => (
      <SessionProvider member={member as never}>
        {mockProbe ? <Probe workspace={member.workspaceId} /> : null}
        <Text testID="shell">{member.displayName}</Text>
      </SessionProvider>
    ),
  };
});

const camera = jest.requireMock('expo-camera') as {__reset: () => void; __scan: (data: string) => void};
const link = (server: string, voucher = VOUCHER) => `oort://link?server=${encodeURIComponent(server)}&token=${voucher}`;
const invite = (server: string) => `oort://join?server=${encodeURIComponent(server)}&code=${CODE}`;

let server: AccountServer;
const urlListeners = new Set<(event: {url: string}) => void>();

const settle = () => act(quiet);
const shell = () => (screen.queryByTestId('shell')?.props.children as string | undefined) ?? null;
const value = (testID: string) => screen.getByTestId(testID).props.value as string;
const type = (testID: string, text: string) => fireEvent.changeText(screen.getByTestId(testID), text);
const add = (who: typeof A) => addAccount(undefined, base => authenticate(emailOf(who), 'pw', undefined, base));
const press = async (testID: string) => {
  fireEvent.press(screen.getByTestId(testID));
  await settle();
};
const arrive = async (url: string) => {
  await act(async () => {
    for (const listener of [...urlListeners]) listener({url});
  });
  await settle();
};
const scan = async (data: string) => {
  await press('qr-connect-button');
  await act(async () => camera.__scan(data));
  await settle();
};
/** 확인 단추는 선 뒤 잠깐 눌림을 받지 않는다. */
const confirm = async (testID: string) => {
  await act(() => new Promise(resolve => setTimeout(resolve, CONFIRM_ARM_MS + 30)));
  await press(testID);
};
async function signIn(who: typeof A, workspace?: string): Promise<void> {
  type('email-input', emailOf(who));
  type('password-input', 'pw');
  if (workspace !== undefined) type('workspace-input', workspace);
  await press('submit-button');
}
/** 목록에서 그 계정을 이 폰에서 뺀다. */
async function takeOut(who: typeof A): Promise<void> {
  if (screen.queryByTestId('workspace-sheet') === null) await press('connect-workspaces');
  fireEvent(screen.getByTestId(`workspace-row-${who.workspaceId}`), 'accessibilityAction', {nativeEvent: {actionName: 'workspace:sign-out'}});
  await settle();
  await confirm('workspace-sign-out-confirm');
}
/** 그 길의 답을 붙들어 둔다. 부르면 그때 답한다. */
function late(path: string, answer: () => {status: number; body?: unknown} | undefined): () => Promise<void> {
  const hold = createDeferred<void>();
  const before = server.special;
  server.special = async call => {
    if (call.path !== path) return before(call);
    await hold.promise;
    return answer();
  };
  return async () => {
    await act(async () => hold.resolve());
    await settle();
  };
}
/** 바로 되는 기기 연결의 답. */
const linked = (who: typeof A) => ({status: 200, body: {...server.issue(who), pendingSas: false}});
const draftOf = (who: typeof A) => Object.values(readDrafts()).filter(draft => draft.author === who.id).map(draft => draft.body);
/** 칸마다 누구의 토큰이 들었나. */
const holders = () => Object.fromEntries(Object.entries(kept()).filter(([, token]) => token.startsWith('refresh-')).map(([slot, token]) => [slot.split('.slot')[1] ?? '1', token.split('-')[1]]));

async function open(): Promise<void> {
  await act(async () => cleanup());
  await act(async () => resetLaunchForTest());
  forgetProcess();
  render(<App />);
  await settle();
}

/** A 가 첫 칸, B 가 둘째 칸이고 둘 다 쓰던 글이 있다. A 의 로그인이 끝나 그 로그인 화면이 섰다. */
beforeEach(async () => {
  newPhone();
  camera.__reset();
  urlListeners.clear();
  await setReduceMotion(true);
  jest.spyOn(Linking, 'getInitialURL').mockResolvedValue(null);
  jest.spyOn(Linking, 'addEventListener').mockImplementation(((_: string, listener: (event: {url: string}) => void) => {
    urlListeners.add(listener);
    return {remove: () => urlListeners.delete(listener)};
  }) as unknown as typeof Linking.addEventListener);
  server = accountServer([A, A2, B, B2, C]);
  await open();
  await act(async () => setServerBase(BASE_URL));
  for (const who of [A, B]) {
    await act(async () => void (await add(who)));
    await settle();
    act(() => saveDraft(channelDraftKey(`room-${who.handle}`), `${who.displayName}의 글`));
  }
  await act(async () => void (await moveTo(1)));
  await settle();
  server.end(A);
  await act(async () => void (await refreshSessionOutcome()));
  await settle();
  server.said.length = 0;
  expect([screen.getByTestId('session-expired'), draftOf(A), draftOf(B), holders()]).toEqual([
    expect.anything(), [`${A.displayName}의 글`], [`${B.displayName}의 글`], {1: A.handle, 2: B.handle},
  ]);
});

afterEach(async () => {
  await act(async () => cleanup());
  if (mockProbe) mockClient?.clear();
  mockProbe = false;
  releaseReduceMotion();
  jest.restoreAllMocks();
});

/** 남은 계정이 한 글자도 바뀌지 않았다: 줄도, B 의 토큰도, 두 사람의 글도. */
const untouched = () => {
  expect(ledgerOnDisk()).toEqual(['1 ? reauth', `2 ${B.displayName} ok`]);
  expect([accountPort(2).getRefreshToken(), draftOf(A), draftOf(B), getServerBase()]).toEqual([
    `refresh-${B.handle}-2`, [`${A.displayName}의 글`], [`${B.displayName}의 글`], BASE_URL,
  ]);
};

describe('돌아온 사람', () => {
  it('그 워크스페이스로 채워 둔 로그인이고, 제 칸으로 들어온다. 쓰던 글도 남은 계정도 그대로다', async () => {
    expect(value('workspace-input')).toBe(A.workspaceId);
    expect(screen.queryByTestId('workspace-toggle')).toBeNull();
    let asked: Record<string, string> = {};
    server.special = ({path, body}) => {
      if (path === '/v1/auth/login') asked = body;
      return undefined;
    };
    await signIn(A);
    expect([shell(), getCurrentSlot(), asked.workspace]).toEqual([A.displayName, 1, A.workspaceId]);
    expect(readDraft(channelDraftKey(`room-${A.handle}`))).toBe(`${A.displayName}의 글`);
    expect([ledgerOnDisk(), draftOf(B), accountPort(2).getRefreshToken()]).toEqual([
      [`1 ${A.displayName} ok`, `2 ${B.displayName} ok`], [`${B.displayName}의 글`], `refresh-${B.handle}-2`,
    ]);
    // 방금 받은 것을 스스로 끝내지 않았다.
    expect(server.said.filter(line => line.includes('logout'))).toEqual([]);
    expect(kept()['app.momo.ios.rn.session']).toBe(accountPort(1).getRefreshToken());
  });

  it('비밀번호가 틀리면 그 자리에서 말하고 아무것도 바뀌지 않는다', async () => {
    server.special = ({path}) => (path === '/v1/auth/login' ? {status: 401, body: {error: {message: 'no'}}} : undefined);
    await signIn(A);
    expect([screen.getByTestId('failure'), value('email-input')]).toEqual([expect.anything(), emailOf(A)]);
    untouched();
  });

  it('이미 든 다른 계정으로 로그인하면 그 계정으로 간다. 방금 받은 로그인만 서버에서 끝낸다', async () => {
    await signIn(B, B.workspaceId);
    expect([shell(), getCurrentSlot(), accountRows().length]).toEqual([B.displayName, 2, 2]);
    expect(accountPort(2).getRefreshToken()).toBe(`refresh-${B.handle}-2`);
    expect(server.said).toEqual(['- POST /v1/auth/login', `${B.handle} POST /v1/auth/logout`]);
    expect(draftOf(A)).toEqual([`${A.displayName}의 글`]);
  });

  it('처음 오는 워크스페이스는 빈 칸에 든다. 로그인이 끝난 줄과 쓰던 글은 기다린다', async () => {
    await signIn(C, C.workspaceId);
    expect([shell(), getCurrentSlot()]).toEqual([C.displayName, 3]);
    expect(ledgerOnDisk()).toEqual(['1 ? reauth', `2 ${B.displayName} ok`, `3 ${C.displayName} ok`]);
    expect([draftOf(A), draftOf(B)]).toEqual([[`${A.displayName}의 글`], [`${B.displayName}의 글`]]);
  });

  it('주소 뒤의 경로만 다른 것은 같은 서버다: 남은 계정의 주소로 묻고 아무도 로그아웃되지 않는다', async () => {
    type('server-url-input', `${BASE_URL}/chat`);
    expect(screen.getByTestId('server-url-hint')).toHaveTextContent(`요청 주소: ${BASE_URL}/v1/…`);
    await signIn(A);
    expect([shell(), server.said[0], getServerBase()]).toEqual([A.displayName, '- POST /v1/auth/login', BASE_URL]);
    expect(accountRows().map(row => row.state)).toEqual(['ok', 'ok']);
  });
});

describe('다른 서버의 것 (I-15)', () => {
  it('폼에 적은 주소: 칸 아래에서 말하고 보내기가 서지 않는다', async () => {
    type('server-url-input', OTHER);
    await signIn(A);
    expect(screen.getByTestId('server-url-hint')).toHaveTextContent(ELSEWHERE);
    expect(screen.getByTestId('submit-button').props.accessibilityState).toMatchObject({disabled: true});
    // 자판의 「이동」 도 같은 문을 지난다.
    fireEvent(screen.getByTestId('workspace-input'), 'submitEditing');
    await settle();
    expect(server.said).toEqual([]);
    untouched();
  });

  it.each([
    ['주소', OTHER],
    ['초대 링크', invite(OTHER)],
    ['웹의 초대 링크', `${OTHER}/join?code=${CODE}`],
  ])('한 칸에 넣은 %s: 그 칸 아래에서 말하고 넘어가지 않는다', async (_, text) => {
    await press('connect-back');
    await press('welcome-address');
    type('entry-input', text);
    await press('entry-continue');
    expect(screen.getByTestId('entry-error')).toHaveTextContent(ELSEWHERE);
    expect([screen.queryByTestId('connect-form'), server.said]).toEqual([null, []]);
    untouched();
    // 남은 계정의 서버면 지금처럼 넘어간다. 앞에서 막힌 초대의 코드는 어디에도 남지 않았다.
    type('entry-input', BASE_URL);
    await press('entry-continue');
    expect([value('server-url-input'), screen.queryByTestId('invite-code-input')]).toEqual([BASE_URL, null]);
  });

  const outside: [string, (url: string) => Promise<void>, string][] = [
    ['누른 초대 링크', arrive, invite(OTHER)],
    ['누른 기기 연결 링크', arrive, link(OTHER)],
    ['찍은 초대 QR', scan, invite(OTHER)],
    ['찍은 로그인 QR', scan, link(OTHER)],
  ];

  it.each(outside)('첫 화면에서 %s: 카드 한 장이 까닭 한 줄만 말한다', async (_, act_, url) => {
    await press('connect-back');
    await act_(url);
    expect(screen.getByTestId('other-server')).toHaveTextContent(ELSEWHERE);
    expect([screen.queryByTestId('other-server-retry'), screen.getByTestId('connect-welcome'), server.said]).toEqual([null, expect.anything(), []]);
    untouched();
  });

  it.each(outside.slice(0, 2))('폼에서 %s: 칸은 그대로 두고 까닭을 말하고 읽어 준다', async (_, act_, url) => {
    const said = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    type('email-input', '치던 글');
    await act_(url);
    expect(screen.getByTestId('other-server')).toHaveTextContent(ELSEWHERE);
    expect(said).toHaveBeenCalledWith(ELSEWHERE);
    expect([value('server-url-input'), value('email-input'), screen.queryByTestId('invite-link-chip'), server.said]).toEqual([BASE_URL, '치던 글', null, []]);
    untouched();
    // 그 뒤에 보내는 것은 남은 계정의 서버로 가는 로그인뿐이다: 막힌 초대의 코드가 섞이지 않는다.
    await signIn(A);
    expect([server.said[0], shell()]).toEqual(['- POST /v1/auth/login', A.displayName]);
    expect(server.said.filter(line => line.includes(OTHER) || line.includes('/v1/join'))).toEqual([]);
  });

  it('막힌 까닭은 남은 계정의 서버로 로그인을 시작하면 걷힌다', async () => {
    await arrive(invite(OTHER));
    expect(screen.getByTestId('other-server')).toBeTruthy();
    await signIn(B2, B.workspaceId);
    expect([screen.queryByTestId('other-server'), screen.getByTestId('workspace-replace-step')]).toEqual([null, expect.anything()]);
  });

  it('같은 서버의 초대는 지금처럼 폼을 채우고, 참여하면 빈 칸에 든다', async () => {
    await arrive(invite(BASE_URL));
    expect(screen.getByTestId('invite-link-chip')).toHaveTextContent('api.example.com');
    let asked: Record<string, string> = {};
    server.special = ({path, body}) => {
      if (path !== '/v1/join') return undefined;
      asked = body;
      return {status: 200, body: {...server.issue(C), createdMember: true}};
    };
    type('email-input', emailOf(C));
    type('password-input', 'long enough pw');
    type('display-name-input', '한지후');
    await press('submit-button');
    expect([shell(), getCurrentSlot(), asked.code, asked.displayName]).toEqual([C.displayName, 3, CODE, '한지후']);
    expect(accountRows()).toHaveLength(3);
  });
});

describe('기기 연결 (같은 서버)', () => {
  const answers = (who: typeof A, over: object = {}) => {
    let confirmed = false;
    server.special = ({path, method}) => {
      if (path === '/v1/auth/device-link/redeem') return {status: 200, body: {...server.issue(who), pendingSas: false, ...over}};
      if (method === 'GET' && path.endsWith('/channels') && !confirmed) return {status: 401};
      return undefined;
    };
    return () => {
      confirmed = true;
    };
  };

  it('바로 되면 제 칸에 든다', async () => {
    answers(A);
    await arrive(link(BASE_URL));
    expect([shell(), getCurrentSlot(), accountRows().map(row => row.state)]).toEqual([A.displayName, 1, ['ok', 'ok']]);
    expect([draftOf(A), draftOf(B)]).toEqual([[`${A.displayName}의 글`], [`${B.displayName}의 글`]]);
    expect(server.said.filter(line => line.includes('logout'))).toEqual([]);
  });

  it('확인 번호를 기다리는 동안 아무것도 바뀌지 않고, 확인되면 제 칸에 든다', async () => {
    const confirmIt = answers(C, {pendingSas: true, sas: '4821'});
    await arrive(link(BASE_URL));
    expect(screen.getByTestId('device-link-sas-server')).toHaveTextContent('api.example.com');
    untouched();
    confirmIt();
    await act(() => new Promise(resolve => setTimeout(resolve, 2_200)));
    await settle();
    expect([shell(), getCurrentSlot(), accountRows().length]).toEqual([C.displayName, 3, 3]);
  });

  it('이미 든 워크스페이스의 다른 멤버면 확인된 뒤에도 묻는다', async () => {
    const confirmIt = answers(B2, {pendingSas: true, sas: '4821'});
    await arrive(link(BASE_URL));
    confirmIt();
    await act(() => new Promise(resolve => setTimeout(resolve, 2_200)));
    await settle();
    expect([screen.queryByTestId('device-link-sas'), screen.getByTestId('workspace-replace-step'), shell()]).toEqual([null, expect.anything(), null]);
    await press('workspace-replace-keep');
    untouched();
  });

  it('서버가 거절하면 QR 로 연결하지 못했다고 말하고 다시 찍기를 준다', async () => {
    server.special = ({path}) => (path === '/v1/auth/device-link/redeem' ? {status: 409, body: {error: {message: 'used'}}} : undefined);
    await press('connect-back');
    await arrive(link(BASE_URL));
    expect([screen.getByTestId('device-link-failure-retry'), screen.queryByTestId('other-server')]).toEqual([expect.anything(), null]);
    untouched();
  });

  describe('답을 기다리는 동안', () => {
    it('목록은 「바꾸는 중」 이라고 답한다: 늦은 답이, 남은 계정으로 돌아간 사람을 다른 곳으로 데려가지 않는다', async () => {
      const answer = late(REDEEM, () => linked(C));
      await press('connect-back');
      await arrive(link(BASE_URL));
      await press('welcome-workspaces');
      await press(`workspace-row-${B.workspaceId}`);
      expect([shell(), getCurrentSlot()]).toEqual([null, 1]);
      expect(screen.getByTestId('workspace-failure')).toHaveTextContent('다른 워크스페이스로 바꾸는 중이에요. 잠시 뒤 다시 눌러 주세요.');
      await answer();
      expect([shell(), getCurrentSlot(), draftOf(B)]).toEqual([C.displayName, 3, [`${B.displayName}의 글`]]);
    });

    it('이미 든 곳의 다른 멤버면 열려 있던 목록을 걷고 묻는다. 묻지 않은 채 서버에 남는 로그인이 없다', async () => {
      const answer = late(REDEEM, () => linked(B2));
      await press('connect-back');
      await arrive(link(BASE_URL));
      await press('welcome-workspaces');
      await press(`workspace-row-${B.workspaceId}`);
      await answer();
      expect([shell(), screen.queryByTestId('workspace-sheet'), screen.getByTestId('workspace-replace-step')]).toEqual([null, null, expect.anything()]);
      // iOS 는 걷힌 목록이 다 내려갔다는 말을 막 서는 이 시트로 보낸다. 아직 뜨지 않은 시트를 그 말이 닫지 않는다.
      fireEvent(screen.getByTestId('workspace-replace'), 'dismiss');
      await settle();
      expect([screen.getByTestId('workspace-replace-step'), server.said]).toEqual([expect.anything(), [`- POST ${REDEEM}`]]);
      await press('workspace-replace-keep');
      expect(server.said).toEqual([`- POST ${REDEEM}`, `${B2.handle} POST /v1/auth/logout`]);
      untouched();
    });

    it('누른 로그인은 보내지 않고 까닭을 말한다. 온 확인 번호는 그대로 선다', async () => {
      // 아직 아무도 확인하지 않았다.
      server.special = ({path}) => (path.endsWith('/channels') ? {status: 401} : undefined);
      const answer = late(REDEEM, () => ({status: 200, body: {...server.issue(C), pendingSas: true, sas: '4821'}}));
      await arrive(link(BASE_URL));
      await signIn(A);
      expect([server.said, screen.getByTestId('failure')]).toEqual([[`- POST ${REDEEM}`], expect.anything()]);
      expect(screen.getByTestId('failure')).toHaveTextContent(/바꾸는 중이에요/);
      await answer();
      expect(screen.getByTestId('device-link-sas-digits')).toBeTruthy();
    });

    const SECOND = VOUCHER.replace(/X/g, 'Y');
    const redeems = () => server.said.filter(line => line.includes(REDEEM)).length;

    it('온 다른 기기 연결도 그 답 뒤에 간다', async () => {
      const answer = late(REDEEM, () => ({status: 409, body: {error: {message: 'used'}}}));
      await press('connect-back');
      await arrive(link(BASE_URL));
      await arrive(link(BASE_URL, SECOND));
      expect([redeems(), screen.queryByTestId('device-link-failure')]).toEqual([1, null]);
      await answer();
      expect(redeems()).toBe(2);
    });

    it('찍은 것은 까닭을 말하고 보내지 않는다. 먼저 간 것의 기다림은 그대로다', async () => {
      const answer = late(REDEEM, () => ({status: 409, body: {error: {message: 'used'}}}));
      await press('connect-back');
      await arrive(link(BASE_URL));
      await scan(link(BASE_URL, SECOND));
      expect(screen.getByTestId('device-link-failure')).toHaveTextContent(/바꾸는 중이에요/);
      await arrive(invite(BASE_URL));
      expect([redeems(), screen.queryByTestId('connect-form')]).toEqual([1, null]);
      await answer();
      expect(screen.getByTestId('invite-link-chip')).toBeTruthy();
    });

    it('온 초대는 그 답 뒤에 폼을 채운다', async () => {
      const answer = late(REDEEM, () => ({status: 409, body: {error: {message: 'used'}}}));
      await press('connect-back');
      await arrive(link(BASE_URL));
      await arrive(invite(BASE_URL));
      expect([screen.queryByTestId('connect-form'), screen.getByTestId('connect-welcome')]).toEqual([null, expect.anything()]);
      await answer();
      expect(screen.getByTestId('invite-link-chip')).toBeTruthy();
    });
  });

  it('로그인의 답을 기다리는 동안 온 것은 그 답 뒤에 간다: 두 로그인이 겹치지 않는다', async () => {
    server.special = ({path}) => (path === REDEEM ? linked(C) : undefined);
    const answer = late('/v1/auth/login', () => ({status: 401, body: {error: {message: 'no'}}}));
    await signIn(A);
    await arrive(link(BASE_URL));
    expect(server.said).toEqual(['- POST /v1/auth/login']);
    await answer();
    expect([server.said, shell()]).toEqual([['- POST /v1/auth/login', `- POST ${REDEEM}`], C.displayName]);
  });

  it('바꾸는 중이라 보내지 못한 링크는 다시 누르면 간다', async () => {
    await signIn(A);
    await open();
    server.end(A);
    await act(async () => void (await refreshSessionOutcome()));
    await settle();
    server.special = ({path}) => (path === REDEEM ? linked(C) : undefined);
    const answer = late('/v1/auth/refresh', () => ({status: 503}));
    server.said.length = 0;
    await press('connect-workspaces');
    await press(`workspace-row-${B.workspaceId}`);
    await arrive(link(BASE_URL));
    expect(screen.getByTestId('device-link-failure')).toHaveTextContent(/바꾸는 중이에요/);
    expect(server.said.filter(line => line.includes(REDEEM))).toEqual([]);
    await answer();
    await waitFor(async () => {
      await arrive(link(BASE_URL));
      expect(shell()).toBe(C.displayName);
    }, {timeout: 15_000});
  });

  it('확인된 때에 다른 일이 도는 중이면 넣지 않고, 받은 로그인을 서버에서 끝낸다', async () => {
    const answer = late('/v1/auth/login', () => undefined);
    await signIn(A);
    const held = server.issue(C);
    let out: Entered | null = null;
    await act(async () => void (out = await seatHeld(held, BASE_URL)));
    await settle();
    expect([out, server.said]).toEqual([{ok: false, reason: 'busy'}, ['- POST /v1/auth/login', `${C.handle} POST /v1/auth/logout`]]);
    await answer();
    expect([shell(), accountRows().length]).toEqual([A.displayName, 2]);
  });

  describe('바꿀지 묻는 동안 온 것은 기다린다: 시트가 다시 서면 방금 받은 로그인이 끝난다', () => {
    beforeEach(async () => {
      server.special = ({path}) => (path === REDEEM ? linked(B2) : undefined);
      await press('connect-back');
      await arrive(link(BASE_URL));
      expect([screen.getByTestId('workspace-replace-step'), server.said]).toEqual([expect.anything(), [`- POST ${REDEEM}`]]);
    });
    const stillAsking = () => {
      expect([screen.getByTestId('workspace-replace-step'), screen.queryByTestId('connect-form'), server.said]).toEqual([expect.anything(), null, [`- POST ${REDEEM}`]]);
    };

    it('초대 링크', async () => {
      await arrive(invite(BASE_URL));
      stillAsking();
      await press('workspace-replace-keep');
      expect(screen.getByTestId('invite-link-chip')).toHaveTextContent('api.example.com');
      expect(server.said.at(-1)).toBe(`${B2.handle} POST /v1/auth/logout`);
    });

    it('다른 기기 연결 링크', async () => {
      await arrive(link(BASE_URL, VOUCHER.replace(/X/g, 'Y')));
      stillAsking();
      await press('workspace-replace-keep');
      expect(server.said.filter(line => line.includes(REDEEM))).toHaveLength(2);
    });
  });
});

describe('이미 든 워크스페이스에 다른 멤버로 (D1)', () => {
  it('묻는다. 「그만두기」 면 방금 받은 로그인만 서버에서 끝나고 폼은 그대로 서 있다', async () => {
    await signIn(B2, B.workspaceId);
    expect(screen.getByTestId('workspace-replace-step')).toHaveTextContent(`${B2.displayName} 님으로 바꿀까요?먼저 들어와 있던 계정에서 쓰다 만 글은 지워져요.`);
    expect([screen.getByTestId('workspace-replace-keep'), screen.getByTestId('workspace-replace-go')].map(one => one.props.accessibilityLabel)).toEqual(['그만두기', '바꾸기']);
    expect([shell(), server.said]).toEqual([null, ['- POST /v1/auth/login']]);
    untouched();
    await press('workspace-replace-keep');
    expect([screen.queryByTestId('workspace-replace'), value('email-input')]).toEqual([null, emailOf(B2)]);
    expect(server.said).toEqual(['- POST /v1/auth/login', `${B2.handle} POST /v1/auth/logout`]);
    untouched();
    // 그만둔 것은 다시 끝내지 않는다.
    await act(async () => cleanup());
    expect(server.said).toHaveLength(2);
  });

  it('그만둔 로그인으로는 바꿀 수 없다: 이미 끝난 것이라, 먼저 든 사람만 잃는다', async () => {
    const {newcomer} = await signInBeside({workspace: B.workspaceId, email: emailOf(B2), password: 'pw'});
    newcomer!.giveUp();
    expect(await newcomer!.takeOver()).toEqual({ok: false, reason: 'gone'});
    await settle();
    expect(server.said).toEqual(['- POST /v1/auth/login', `${B2.handle} POST /v1/auth/logout`]);
    untouched();
  });

  it('물을 화면이 그사이 없어졌으면 방금 받은 로그인을 서버에서 끝낸다', async () => {
    const answer = late('/v1/auth/login', () => undefined);
    await signIn(B2, B.workspaceId);
    await act(async () => cleanup());
    await answer();
    expect(server.said).toEqual(['- POST /v1/auth/login', `${B2.handle} POST /v1/auth/logout`]);
    untouched();
  });

  it('토큰을 꺼내는 사이 먼저 든 사람이 이 폰에서 나갔으면 자리를 다시 고른다: 뒤늦은 지우기가 새 사람의 것을 가져가지 않는다', async () => {
    await signIn(A);
    await open();
    server.end(A);
    await act(async () => void (await refreshSessionOutcome()));
    await settle();
    await signIn(B2, B.workspaceId);
    const hold = createDeferred<void>();
    const read = keychain.getGenericPassword.getMockImplementation()!;
    keychain.getGenericPassword.mockImplementation(async options => {
      if (options.service === item(2)) await hold.promise;
      return read(options);
    });
    server.said.length = 0;
    await confirm('workspace-replace-go');
    expect(shell()).toBeNull();
    expect(screen.getByTestId('workspace-replace-go')).toHaveTextContent('바꾸는 중…');
    void signOutSlot(2);
    await act(async () => hold.resolve());
    await settle();
    expect([shell(), getCurrentSlot(), holders()]).toEqual([B2.displayName, 3, expect.objectContaining({3: B2.handle})]);
    expect(kept()[item(2)]).toBeUndefined();
    expect(server.said.filter(line => line.includes('logout'))).toEqual([`${B.handle} POST /v1/auth/logout`]);
  });

  it('바깥을 눌러 내려도 「그만두기」 다', async () => {
    await signIn(B2, B.workspaceId);
    fireEvent.press(screen.getByTestId('workspace-replace-backdrop', {includeHiddenElements: true}));
    await settle();
    expect(server.said.at(-1)).toBe(`${B2.handle} POST /v1/auth/logout`);
    untouched();
  });

  it('머리에 어느 워크스페이스인지 서고, 그 ✕ 도 「그만두기」 다', async () => {
    await signIn(A);
    await act(async () => void (await moveTo(2)));
    await act(async () => copyAccountFace(B.workspaceId, {name: '달빛 스튜디오', slug: null, iconUrl: null}));
    await act(async () => void (await moveTo(1)));
    server.end(A);
    await act(async () => void (await refreshSessionOutcome()));
    await settle();
    await signIn(B2, B.workspaceId);
    expect(screen.getByRole('header', {name: '달빛 스튜디오'})).toBeTruthy();
    const close = screen.getByTestId('workspace-replace-close');
    expect(close.props.accessibilityLabel).toBe('그만두기');
    await press('workspace-replace-close');
    expect([screen.queryByTestId('workspace-replace'), server.said.at(-1)]).toEqual([null, `${B2.handle} POST /v1/auth/logout`]);
    expect([accountRows().map(row => row.memberId), draftOf(B)]).toEqual([[A.id, B.id], [`${B.displayName}의 글`]]);
  });

  it('「바꾸기」 면 먼저 든 계정이 서버에서도 끝나고 그 칸에 새 사람이 든다. 다른 줄은 그대로다', async () => {
    await signIn(B2, B.workspaceId);
    await confirm('workspace-replace-go');
    // 서버의 로그아웃과 새 칸의 저장이 이어지는 일이라, 바쁜 기계에서는 한 번의 비우기로 끝나지 않는다.
    await waitFor(() => expect([shell(), getCurrentSlot()]).toEqual([B2.displayName, 2]), {timeout: 10_000});
    expect(ledgerOnDisk()).toEqual(['1 ? reauth', `2 ${B2.displayName} ok`]);
    expect([draftOf(A), draftOf(B), holders()[2]]).toEqual([[`${A.displayName}의 글`], [], B2.handle]);
    expect(server.said.filter(line => line.includes('logout'))).toEqual([`${B.handle} POST /v1/auth/logout`]);
    expect(server.stolen).toEqual([]);
  });

  it('앱을 다시 켜서 그 계정의 토큰이 보안 저장소에만 있어도 서버에서 끝난다', async () => {
    // 두 로그인이 모두 살아 있는 채 켜고, 그 뒤에 A 의 것이 끝난다: B 의 토큰은 이 실행에서 꺼낸 적이 없다.
    await signIn(A);
    await open();
    server.end(A);
    await act(async () => void (await refreshSessionOutcome()));
    await settle();
    expect(accountPort(2).getRefreshToken()).toBeNull();
    server.said.length = 0;
    await signIn(B2, B.workspaceId);
    await confirm('workspace-replace-go');
    expect([shell(), holders()[2], accountRows().map(row => row.memberId)]).toEqual([B2.displayName, B2.handle, [A.id, B2.id]]);
    expect(server.said.filter(line => line.startsWith(B.handle))).toEqual([`${B.handle} POST /v1/auth/refresh`, `${B.handle} POST /v1/auth/logout`]);
    expect(draftOf(B)).toEqual([]);
  });

  it('그 토큰을 지금 읽지 못하면 바꾸지 않는다', async () => {
    await signIn(A);
    await open();
    server.end(A);
    await act(async () => void (await refreshSessionOutcome()));
    await settle();
    server.said.length = 0;
    await signIn(B2, B.workspaceId);
    const restore = keychainRefuses('getGenericPassword', service => service.endsWith('slot2'));
    await confirm('workspace-replace-go');
    restore();
    expect([shell(), screen.queryByTestId('workspace-replace')]).toEqual([null, null]);
    expect(screen.getByTestId('failure')).toHaveTextContent('폰에 저장된 로그인을 지금 읽지 못해요. 잠시 뒤 다시 해 주세요.다시 시도');
    expect(server.said).toEqual(['- POST /v1/auth/login', `${B2.handle} POST /v1/auth/logout`]);
    expect([draftOf(B), accountRows().map(row => row.memberId)]).toEqual([[`${B.displayName}의 글`], [A.id, B.id]]);
  });

  it('로그인이 끝나 기다리던 자리에 다른 멤버가 와도 묻는다', async () => {
    await signIn(A2, A.workspaceId);
    expect([screen.getByTestId('workspace-replace-step'), draftOf(A)]).toEqual([expect.anything(), [`${A.displayName}의 글`]]);
    await confirm('workspace-replace-go');
    expect([shell(), getCurrentSlot(), ledgerOnDisk()]).toEqual([A2.displayName, 1, [`1 ${A2.displayName} ok`, `2 ${B.displayName} ok`]]);
    expect([draftOf(A), draftOf(B), holders()]).toEqual([[], [`${B.displayName}의 글`], {1: A2.handle, 2: B.handle}]);
  });

  it('로그인이 끝난 채 쉬던 자리도 그렇다: 늦게 지우는 일이 새 사람의 것을 가져가지 않는다', async () => {
    server.end(B);
    await act(async () => void (await moveTo(2)));
    await settle();
    // B 의 줄도 이제 다시 로그인을 기다린다. 앱을 다시 켜도 그렇다.
    await open();
    expect(accountRows().map(row => row.state)).toEqual(['reauth', 'reauth']);
    await press('welcome-address');
    await press('entry-continue');
    await signIn(B2, B.workspaceId);
    await confirm('workspace-replace-go');
    expect([shell(), holders()[2], accountPort(2).getRefreshToken()?.split('-')[1]]).toEqual([B2.displayName, B2.handle, B2.handle]);
  });
});

describe('남은 계정의 목록으로 돌아가는 길', () => {
  it('걸음마다 있다', async () => {
    expect(screen.getByTestId('connect-workspaces')).toHaveTextContent('워크스페이스 바꾸기');
    await press('connect-back');
    expect(screen.getByTestId('welcome-workspaces')).toBeTruthy();
    await press('welcome-address');
    expect(screen.getByTestId('entry-workspaces')).toBeTruthy();
    await press('entry-workspaces');
    expect(screen.getByTestId('workspace-sheet')).toBeTruthy();
    // 이 화면이 곧 더하는 자리이고, 초대할 사람도 없다.
    expect([screen.queryByTestId('workspace-add'), screen.queryByTestId('workspace-invite')]).toEqual([null, null]);  });

  it('남은 계정을 누르면 그 계정으로 간다', async () => {
    await press('connect-workspaces');
    await press(`workspace-row-${B.workspaceId}`);
    expect([shell(), getCurrentSlot()]).toEqual([B.displayName, 2]);
    expect(draftOf(A)).toEqual([`${A.displayName}의 글`]);
  });

  it('로그인이 끝난 줄을 누르면 그 워크스페이스로 채워 둔 폼이다', async () => {
    type('server-url-input', OTHER);
    type('workspace-input', 'somewhere');
    await press('connect-workspaces');
    await press(`workspace-row-${A.workspaceId}`);
    expect([screen.queryByTestId('workspace-sheet'), value('workspace-input'), value('server-url-input')]).toEqual([null, A.workspaceId, BASE_URL]);
  });

  it('남은 계정을 모두 빼면 길도 사라지고, 다시 어느 서버든 된다', async () => {
    for (const who of [B, A]) await takeOut(who);
    expect([accountRows(), screen.queryByTestId('workspace-sheet'), screen.queryByTestId('connect-workspaces')]).toEqual([[], null, null]);
    expect([draftOf(A), draftOf(B)]).toEqual([[], []]);
    server.said.length = 0;
    type('server-url-input', OTHER);
    await signIn(C);
    expect([shell(), server.said[0], getServerBase()]).toEqual([C.displayName, `${OTHER} - POST /v1/auth/login`, OTHER]);
  });

  it('보안 저장소가 잠긴 채 켜져 선 것이면, 선택 표시 없이 지금 줄도 풀린 뒤에 그 계정으로 들어간다', async () => {
    await signIn(A);
    const unlock = keychainRefuses('getGenericPassword');
    await open();
    await waitFor(() => expect(screen.getByTestId('welcome-workspaces')).toBeTruthy(), {timeout: 15_000});
    await press('welcome-workspaces');
    const row = () => screen.getByTestId(`workspace-row-${A.workspaceId}`);
    expect(row().props.accessibilityState.selected).not.toBe(true);
    expect(screen.queryByTestId('workspace-chosen')).toBeNull();
    // 아직 잠겨 있으면 까닭을 말한다.
    await press(`workspace-row-${A.workspaceId}`);
    expect([shell(), screen.getByTestId('workspace-failure')]).toEqual([null, expect.anything()]);
    expect(screen.getByTestId('workspace-failure')).toHaveTextContent('폰에 저장된 로그인을 지금 읽지 못해요. 잠시 뒤 다시 해 주세요.');
    unlock();
    await press(`workspace-row-${A.workspaceId}`);
    expect([shell(), getCurrentSlot(), draftOf(A)]).toEqual([A.displayName, 1, [`${A.displayName}의 글`]]);
  });
});

describe('채워 둔 워크스페이스 칸은 그 계정의 서버에서만 쓴다', () => {
  let asked: Record<string, string>[];
  beforeEach(() => {
    asked = [];
    server.special = ({path, body}) => {
      if (path === '/v1/auth/login') asked.push(body);
      return undefined;
    };
  });
  const inForm = async () => type('server-url-input', OTHER);
  const inEntry = async () => {
    await press('connect-back');
    await press('welcome-address');
    type('entry-input', OTHER);
    await press('entry-continue');
  };

  it.each([
    ['남은 계정만 빼고, 폼에서', [B], inForm],
    ['남은 계정만 빼고, 주소 칸에서', [B], inEntry],
    ['둘 다 빼고, 폼에서', [B, A], inForm],
    ['둘 다 빼고, 주소 칸에서', [B, A], inEntry],
  ])('%s 다른 서버로 가면 앞 워크스페이스의 이름이 따라가지 않는다', async (_, gone, goThere) => {
    for (const who of gone) await takeOut(who);
    if (screen.queryByTestId('workspace-sheet') !== null) await press('workspace-sheet-close');
    await goThere();
    expect(screen.queryByTestId('workspace-input')?.props.value ?? '').toBe('');
    await signIn(C);
    expect([shell(), getServerBase(), asked]).toEqual([C.displayName, OTHER, [expect.not.objectContaining({workspace: expect.anything()})]]);
    expect(JSON.stringify(asked)).not.toContain(A.workspaceId);
  });

  it('주소를 잘못 쳤다 되돌리면 채워 둔 것도 돌아온다', async () => {
    type('server-url-input', OTHER);
    expect(value('workspace-input')).toBe('');
    type('server-url-input', BASE_URL);
    expect(value('workspace-input')).toBe(A.workspaceId);
  });

  it('사람이 친 이름은 서버를 바꿔도 그대로다. 비운 것도 친 것이다', async () => {
    type('workspace-input', 'my-place');
    await takeOut(B);
    await press('workspace-sheet-close');
    type('server-url-input', OTHER);
    await signIn(C);
    expect(asked.map(body => body.workspace)).toEqual(['my-place']);
  });

  it('이미 쓰인 초대라는 답이면 채워 둔 이름을 비우고, 무엇을 받아야 하는지 말한다', async () => {
    server.special = ({path, body}) => {
      if (path === '/v1/join') return {status: 409, body: {error: {message: 'invite code was already redeemed by this member'}}};
      if (path === '/v1/auth/login') asked.push(body);
      return undefined;
    };
    await arrive(invite(BASE_URL));
    type('email-input', emailOf(C));
    type('password-input', 'long enough pw');
    await press('submit-button');
    expect(screen.getByTestId('failure')).toHaveTextContent('이미 이 초대로 가입한 계정이에요. 초대한 사람에게 워크스페이스의 영문 이름이나 새 초대를 받아 주세요.');
    expect([screen.queryByTestId('invite-link-chip'), value('workspace-input')]).toEqual([null, '']);
    untouched();
    // 시키는 대로 이름을 적어 들어간다. 방금 끝난 로그인의 워크스페이스는 실리지 않는다.
    type('workspace-input', 'new-place');
    await press('submit-button');
    expect([asked.map(body => body.workspace), shell()]).toEqual([['new-place'], C.displayName]);
  });
});

describe('로그인이 하나뿐인 폰 (I-6)', () => {
  /** B 를 빼면 로그인이 끝난 A 하나다. */
  beforeEach(async () => {
    await press('connect-workspaces');
    fireEvent(screen.getByTestId(`workspace-row-${B.workspaceId}`), 'accessibilityAction', {nativeEvent: {actionName: 'workspace:sign-out'}});
    await settle();
    await confirm('workspace-sign-out-confirm');
    await open();
    server.said.length = 0;
    expect(accountRows().map(row => row.state)).toEqual(['reauth']);
  });

  it('돌아가는 길이 없고, 워크스페이스 칸은 접혀 비어 있고, 다른 서버의 주소와 초대가 지금 그대로 된다', async () => {
    expect(screen.queryByTestId('welcome-workspaces')).toBeNull();
    await arrive(invite(OTHER));
    expect([screen.getByTestId('invite-link-chip'), screen.queryByTestId('other-server')]).toEqual([expect.anything(), null]);
    await press('connect-back');
    await press('welcome-address');
    type('entry-input', OTHER);
    await press('entry-continue');
    expect([screen.queryByTestId('connect-workspaces'), screen.queryByTestId('workspace-input')]).toEqual([null, null]);
    await signIn(C);
    expect([shell(), server.said[0]]).toEqual([C.displayName, `${OTHER} - POST /v1/auth/login`]);
  });

  it('같은 워크스페이스의 다른 멤버도 묻지 않고 지금처럼 들어온다', async () => {
    await press('welcome-address');
    await press('entry-continue');
    await signIn(A2);
    expect([shell(), screen.queryByTestId('workspace-replace')]).toEqual([A2.displayName, null]);
  });
});

it('마지막 계정을 뺀 뒤 주소만 바꾸고 바로 제출해도 비밀번호를 다시 묻는다', async () => {
  type('email-input', emailOf(B2));
  type('password-input', crypto.randomUUID());
  type('workspace-input', B.workspaceId);
  await press('submit-button');
  await press('workspace-replace-keep');
  await takeOut(B);
  await takeOut(A);
  expect(accountRows()).toHaveLength(0);
  type('server-url-input', OTHER);
  server.said.length = 0;
  await press('submit-button');
  expect(value('password-input')).toBe('');
  expect(server.said).toEqual([]);
});

it('주소 칸에 붙인 링크는 서버만 보이고 계속하면 같은 초대로 참여한다', async () => {
  const code = crypto.randomUUID().replace(/-/g, '');
  await press('connect-back');
  await press('welcome-address');
  type('entry-input', `oort://join?server=${encodeURIComponent(BASE_URL)}&code=${code}`);
  expect(value('entry-input')).toBe(BASE_URL);
  await press('entry-continue');
  expect(screen.getByTestId('invite-link-chip')).toHaveTextContent('api.example.com');
  let matched = false;
  server.special = ({path, body}) => {
    if (path !== '/v1/join') return undefined;
    matched = body.code === code;
    return {status: 200, body: {...server.issue(C), createdMember: true}};
  };
  type('email-input', emailOf(C));
  type('password-input', crypto.randomUUID());
  await press('submit-button');
  expect(matched).toBe(true);
});

it('사람을 바꾼 화면은 새 캐시로 서고 앞사람의 업무와 알림 답을 쓰지 않는다', async () => {
  mockProbe = true;
  const hold = createDeferred<void>();
  const until = Date.now() + 60_000;
  const key = workItemQueryKeys.one(A.workspaceId, 7);
  let started = 0;
  server.special = async ({path, method}) => {
    if (path.endsWith('/notification-rules')) {
      if (method === 'GET') return {status: 200, body: {dnd: false}};
      started++;
      await hold.promise;
      return {status: 200, body: {dnd: true, dndUntilMs: until}};
    }
    if (!path.endsWith('/close')) return undefined;
    started++;
    await hold.promise;
    const workItem = {
      id: crypto.randomUUID(), number: 7, title: A.displayName, homeChannelId: 'c', state: 'done',
      assigneeMemberId: A.id, requestedByMemberId: A.id, onBehalfOfMemberId: A.id, createdByMemberId: A.id, createdAtMs: 1,
    };
    return {status: 200, body: {workItem}};
  };
  await signIn(A);
  await settle();
  const old = mockClient;
  let answers!: Promise<unknown[]>;
  await act(async () => {
    answers = Promise.all([mockChange.mutateAsync({kind: 'close', state: 'done'}), mockPause.pauseUntil(until)]);
    await quiet();
  });
  expect(started).toBe(2);
  server.end(A);
  await act(async () => void (await refreshSessionOutcome()));
  await settle();
  await signIn(A2, A.workspaceId);
  await confirm('workspace-replace-go');
  expect(shell()).toBe(A2.displayName);
  expect(mockClient).not.toBe(old);
  expect(mockPause.ready).toBe(true);
  const write = jest.spyOn(old, 'setQueryData');
  await act(async () => {
    hold.resolve();
    expect(await answers).toMatchObject([{title: A.displayName}, true]);
    await quiet();
  });
  expect(write).not.toHaveBeenCalled();
  old.setQueryData(key, {title: A.displayName});
  expect(old.getQueryData(key)).toBeUndefined();
  expect(mockClient.getQueryData(key)).toBeUndefined();
  expect(mockPause.paused).toBe(false);
});

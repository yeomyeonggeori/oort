// 계정 사이를 옮겨 간다 (#4289, ADR-0227 D4 · D5 · D7 · I-2 · I-3 · I-5 · I-8). 진짜 앱의 뿌리(`App.tsx`)와 진짜 저장소로 본다. 안쪽 화면만 짧은 것으로 바꿨다.
import {authenticate, login, refreshSessionOutcome, rotateAccountOutcome} from '@momo/core/lib/api';
import {createDeferred} from '@momo/core/testkit';
import {dismissTemporarySurfaces} from '@momo/core/features/notifications/entryDismiss';
import {onlineManager} from '@tanstack/react-query';
import {act, cleanup, render, renderHook, screen} from '@testing-library/react-native';
import React from 'react';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import App from '../App';
import {resetLaunchForTest} from '../src/boot/launch';
import {__resetBackgroundStoreForTests, __setDiskPort, getBackground, setBackground} from '../src/design/background/store';
import {attachmentContentGeneration} from '../src/features/attachments/content';
import {memberAvatarGeneration} from '../src/features/conversation/memberAvatarImage';
import {isPhoneFinishArmed, lastConnectRoute, noteConnectRoute, qrKeyEnrollmentArmed} from '../src/features/onboarding/phoneFlow';
import {__resetSearchRecentsCache, recentsFor, recentsScope, rememberSearch} from '../src/features/search/searchRecents';
import {EMPTY_DRAFT, readDraft, writeDraft} from '../src/features/work/delegate/session';
import {__peekEntryDraft, useHoldDraftOnEntry} from '../src/lib/entryDrafts';
import {enqueueLiveActivityDeepLink, getPendingLiveActivityDeepLink} from '../src/liveActivity/linkInbox';
import {addAccount} from '../src/session/accountMove';
import {createWorkspace, joinBeside, type AccountsDoor} from '../src/session/accounts';
import {accountPort, copyAccountFace, getCurrentSlot} from '../src/storage/secureSession';
import {attachmentSizeMemory} from '../src/storage/measureMemory';
import {setServerBase} from '../src/storage/serverBase';
import {accountServer, emailOf, forgetProcess, item, kept, newPhone, person, quiet, type AccountServer} from './testkit/accounts';
import {BASE_URL} from './testkit/ids';

const A = person(1);
const B = person(2);
const C = person(3);
const D = person(4);

/** 더하는 문(`addingDoor.ts`). 닫힌 문도 시험한다. */
const mockDoor = {open: true};
jest.mock('../src/session/addingDoor', () => ({
  __esModule: true,
  get ADDING_OPEN() {
    return mockDoor.open;
  },
}));

/** 화면이 겪은 일의 차례: `누구 up|down @그때의 칸`. */
const mockLog: string[] = [];
const mockApp: {
  door: AccountsDoor | null;
  signOut: (() => void) | null;
  /** 시트의 한 줄을 누른다: 안 되면 까닭을 그 시트가 말한다. */
  press: ((key: string) => Promise<void>) | null;
  ask: (who: string) => Promise<string>;
} = {
  door: null,
  signOut: null,
  press: null,
  ask: async who => `${who}의 판`,
};

jest.mock('../src/shell/AppShell', () => {
  const {useQuery} = require('@tanstack/react-query');
  const {useEffect, useState} = require('react');
  const {Text} = require('react-native');
  const {useAccounts} = require('../src/session/accounts');
  const {RealtimeProvider} = require('../src/realtime/RealtimeProvider');
  const {SessionProvider, useSession} = require('../src/session/useSession');
  const {getCurrentSlot: slotNow} = require('../src/storage/secureSession');
  function Inside() {
    const {member, signOut} = useSession();
    const who = member.displayName;
    const door = useAccounts();
    const [reason, say] = useState('');
    mockApp.door = door;
    mockApp.signOut = signOut;
    mockApp.press = async (key: string) => {
      const done = await door.switchTo(key);
      if (!done.ok) say(done.reason);
    };
    // 열쇠에 워크스페이스가 없다: 두 계정이 똑같은 열쇠로 묻는다. `gcTime` 은 시험이 끝난 뒤 다섯 분짜리 시계가 남지 않게 한다.
    const {data} = useQuery({queryKey: ['board'], queryFn: () => mockApp.ask(who), gcTime: Infinity});
    useEffect(() => {
      mockLog.push(`${who} up @${slotNow()}`);
      return () => void mockLog.push(`${who} down @${slotNow()}`);
    }, [who]);
    return (
      <>
        <Text testID="shell">{`${who}: ${data ?? '-'}`}</Text>
        <Text testID="sheet">{`${door.switching ?? '-'} ${reason}`}</Text>
      </>
    );
  }
  return {
    __esModule: true,
    default: ({member}: {member: never}) => (
      <SessionProvider member={member}>
        <RealtimeProvider>
          <Inside />
        </RealtimeProvider>
      </SessionProvider>
    ),
  };
});

jest.mock('../src/screens/ConnectScreen', () => {
  const {useEffect} = require('react');
  const {Text} = require('react-native');
  const {useAccounts} = require('../src/session/accounts');
  return {
    __esModule: true,
    default: function Connect({sessionExpired}: {sessionExpired: boolean}) {
      mockApp.door = useAccounts();
      useEffect(() => {
        mockLog.push('connect up');
        return () => void mockLog.push('connect down');
      }, []);
      return <Text testID="connect">{sessionExpired ? 'expired' : 'plain'}</Text>;
    },
  };
});

let server: AccountServer;

const settle = () => act(quiet);
const shell = () => (screen.queryByTestId('shell')?.props.children as string | undefined) ?? null;
const sheet = () => screen.getByTestId('sheet').props.children as string;
const keyOf = (who = A) => mockApp.door!.accounts.find(one => one.memberId === who.id)!.key;
const needsLogin = () => mockApp.door!.accounts.map(one => one.needsLogin);
const add = (who = B) => addAccount(undefined, base => authenticate(emailOf(who), 'pw', undefined, base));

async function doing<T>(work: () => Promise<T>): Promise<T> {
  let result!: T;
  await act(async () => {
    result = await work();
  });
  await settle();
  return result;
}

async function launch(): Promise<void> {
  await act(async () => cleanup());
  await act(async () => resetLaunchForTest());
  forgetProcess();
  render(<App />);
  await settle();
  mockLog.length = 0;
  server.said.length = 0;
}

/** A 와 B 가 든 폰. B 를 보고 있다. */
beforeEach(async () => {
  newPhone();
  onlineManager.setOnline(true);
  mockApp.ask = async who => `${who}의 판`;
  server = accountServer([A, B]);
  __setDiskPort({uri: name => name, exists: () => true, remove: jest.fn(), clearAll: jest.fn()});
  await launch();
  await act(async () => setServerBase(BASE_URL));
  await doing(() => add(A));
  await doing(() => add(B));
  mockLog.length = 0;
  server.said.length = 0;
});

afterEach(async () => {
  await act(async () => cleanup());
  __resetBackgroundStoreForTests();
  __resetSearchRecentsCache();
});

describe('옮기기', () => {
  it('앞 화면이 먼저 내려가고, 그 뒤에 칸이 바뀌고, 새 화면은 처음부터 선다', async () => {
    expect(shell()).toBe(`${B.displayName}: ${B.displayName}의 판`);
    expect(await doing(() => mockApp.door!.switchTo(keyOf(A)))).toEqual({ok: true, value: undefined});
    expect(mockLog).toEqual([`${B.displayName} down @2`, `${A.displayName} up @1`]);
    expect(shell()).toBe(`${A.displayName}: ${A.displayName}의 판`);
    expect(mockApp.door!.accounts.map(one => one.active)).toEqual([true, false]);
  });

  describe('옮겨 갈 계정의 토큰을 기다리는 동안', () => {
    let slow: ReturnType<typeof createDeferred<undefined>>;
    let key: string;
    beforeEach(async () => {
      await launch();
      slow = createDeferred<undefined>();
      server.special = ({who, path}) => (who === A.handle && path === '/v1/auth/refresh' ? slow.promise : undefined);
      key = keyOf(A);
      await act(async () => void mockApp.press!(key));
      await settle();
    });
    const answer = async () => {
      await act(async () => slow.resolve(undefined));
      await settle();
    };

    it('부른 화면은 그대로 서 있고 어디로 가는지 안다. 토큰이 오면 그때 옮겨 간다', async () => {
      expect([sheet(), shell(), getCurrentSlot(), mockLog]).toEqual([`${key} `, `${B.displayName}: ${B.displayName}의 판`, 2, []]);
      expect(await mockApp.door!.switchTo(key)).toEqual({ok: false, reason: 'busy'});
      await answer();
      expect([sheet(), mockLog]).toEqual(['- ', [`${B.displayName} down @2`, `${A.displayName} up @1`]]);
      // 되살린 토큰을 새 화면이 다시 돌리지 않는다.
      expect(server.said).toEqual(['p1a POST /v1/auth/refresh']);
    });

    it('그 계정을 이 폰에서 빼면 옮겨 가지 않는다', async () => {
      await doing(() => mockApp.door!.signOut(key));
      await answer();
      expect([sheet(), getCurrentSlot(), mockLog]).toEqual(['- gone', 2, []]);
    });

    it('보던 계정에서 나가면 고른 계정으로 간다. 로그인 화면이 스치지 않는다', async () => {
      await act(async () => mockApp.signOut!());
      await answer();
      expect([getCurrentSlot(), mockLog]).toEqual([1, [`${B.displayName} down @2`, `${A.displayName} up @1`]]);
      expect(sheet()).toBe('- ');
    });
  });

  it('옮기기 전에 떠난 물음의 늦은 답은 새 계정의 화면에 서지 않는다 (I-3)', async () => {
    const late = createDeferred<string>();
    mockApp.ask = who => (who === B.displayName ? late.promise : Promise.resolve(`${who}의 판`));
    await launch();
    expect(shell()).toBe(`${B.displayName}: -`);
    const hold = createDeferred<string>();
    mockApp.ask = () => hold.promise;
    await doing(() => mockApp.door!.switchTo(keyOf(A)));
    await act(async () => late.resolve(`${B.displayName}의 판`));
    await settle();
    expect(shell()).toBe(`${A.displayName}: -`);
  });

  it.each([
    ['옮기기', () => mockApp.door!.switchTo(keyOf(A))],
    ['화면이 선 채로 이미 든 계정에 로그인', () => login(emailOf(A), 'pw')],
  ] as const)('%s: 실시간 연결은 앞 화면과 함께 닫히고 새 계정의 토큰으로 새로 열린다. 두 계정의 주소가 같아도 그렇다', async (_, go) => {
    const sockets = (jest.requireMock('centrifuge') as {__clients: {state: string; options: {getToken: () => Promise<string>}}[]}).__clients;
    const slow = createDeferred<undefined>();
    server.special = async ({who, path}) => {
      if (path !== '/v1/auth/realtime-token') return undefined;
      if (who === B.handle) await slow.promise;
      return {status: 200, body: {token: `${who} 의 연결`}};
    };
    const before = sockets.at(-1)!;
    const answers: string[] = [];
    void before.options.getToken().then(token => answers.push(token));
    await doing<unknown>(go);
    const now = sockets.at(-1)!;
    expect([now === before, before.state, now.state]).toEqual([false, 'disconnected', 'connected']);
    // 앞 연결이 묻던 토큰의 늦은 답은 어디에도 가지 않는다.
    await act(async () => slow.resolve(undefined));
    void now.options.getToken().then(token => answers.push(token));
    await settle();
    expect(answers).toEqual([`${A.handle} 의 연결`]);
  });

  it('떠나며 거둔 읽기는 돌아오면 새로 묻는다', async () => {
    const never = createDeferred<string>();
    const ask = jest.fn((who: string) => (who === B.displayName ? never.promise : Promise.resolve('판')));
    mockApp.ask = ask;
    await launch();
    await doing(() => mockApp.door!.switchTo(keyOf(A)));
    ask.mockClear();
    await doing(() => mockApp.door!.switchTo(keyOf(B)));
    expect(ask.mock.calls).toEqual([[B.displayName]]);
  });

  it.each([
    ['서버에 닿지 못함', () => {
      server.special = ({path}) => {
        if (path === '/v1/auth/refresh') throw new TypeError('Network request failed');
        return undefined;
      };
    }, 'unreachable', [false, false]],
    ['그 로그인이 끝나 있음', () => server.end(A), 'needsLogin', [true, false]],
  ] as const)('%s: 앞 화면은 내려간 적이 없고, 부른 자리에서 까닭을 말한다', async (_, breakIt, reason, waiting) => {
    await launch();
    breakIt();
    const before = accountPort(2).getRefreshToken();
    await doing(() => mockApp.press!(keyOf(A)));
    expect([sheet(), mockLog, getCurrentSlot(), accountPort(2).getRefreshToken()]).toEqual([`- ${reason}`, [], 2, before]);
    expect(needsLogin()).toEqual(waiting);
    expect(server.said).toEqual(['p1a POST /v1/auth/refresh'].map(line => (reason === 'needsLogin' ? line.replace('p1a', 'refresh-p1a-1') : line)));
  });

  it('다시 켜면 마지막에 보던 계정이 선다', async () => {
    await doing(() => mockApp.door!.switchTo(keyOf(A)));
    await launch();
    expect(shell()).toContain(A.displayName);
    await doing(() => mockApp.door!.switchTo(keyOf(B)));
    await launch();
    expect(shell()).toContain(B.displayName);
  });

  it('마지막에 보던 계정의 로그인이 끝나 있으면 그 계정만 다시 로그인을 묻고, 남은 계정으로 갈 수 있다', async () => {
    server.end(B);
    await act(async () => cleanup());
    forgetProcess();
    render(<App />);
    await settle();
    expect(screen.getByTestId('connect')).toBeTruthy();
    expect([needsLogin(), Object.keys(kept())]).toEqual([[false, true], ['app.momo.ios.rn.session', 'app.momo.ios.rn.session.origin']]);
    expect(await doing(() => mockApp.door!.switchTo(keyOf(A)))).toMatchObject({ok: true});
    expect(shell()).toContain(A.displayName);
  });
});

describe('로그인 화면에서 칸이 바뀌면', () => {
  /** B 의 로그인이 끝나 있고, 사람은 그 로그인 화면에서 QR 을 찍었다. */
  beforeEach(async () => {
    server.end(B);
    await doing(() => refreshSessionOutcome());
    mockLog.length = 0;
    noteConnectRoute('qr');
  });

  it('다른 서버로 가면 첫 칸이 되지만 그 화면은 그대로 서 있고, 들어오던 길도 남는다', async () => {
    await act(async () => setServerBase('https://other.example.com'));
    await settle();
    expect([getCurrentSlot(), mockApp.door!.accounts, kept()]).toEqual([1, [], {}]);
    expect([mockLog, screen.getByTestId('connect')]).toEqual([[], expect.anything()]);
    expect([lastConnectRoute(), qrKeyEnrollmentArmed(), isPhoneFinishArmed()]).toEqual(['qr', true, true]);
  });

  it('이미 든 계정으로 로그인하면 그 계정의 화면이 처음부터 선다', async () => {
    await doing(() => login(emailOf(A), 'pw'));
    expect([getCurrentSlot(), mockLog, shell()]).toEqual([1, ['connect down', `${A.displayName} up @1`], `${A.displayName}: ${A.displayName}의 판`]);
    expect(isPhoneFinishArmed()).toBe(true);
    // 그 뒤로 본 것은 A 의 캐시에 있다: 제 칸으로 돌아온 B 에게 보이지 않는다.
    const hold = createDeferred<string>();
    mockApp.ask = () => hold.promise;
    await doing(() => add(B));
    expect([getCurrentSlot(), shell()]).toEqual([2, `${B.displayName}: -`]);
  });
});

describe('화면이 내려가도 남는 메모리', () => {
  it('열쇠에 계정이 없는 것은 칸이 바뀌는 그 자리에서 비워진다', async () => {
    const writing = renderHook(() => useHoldDraftOnEntry('new-channel', () => '쓰던 이름'));
    act(() => dismissTemporarySurfaces());
    writing.unmount();
    noteConnectRoute('qr');
    expect([__peekEntryDraft('new-channel'), lastConnectRoute(), qrKeyEnrollmentArmed(), isPhoneFinishArmed()]).toEqual(['쓰던 이름', 'qr', true, true]);
    await doing(() => mockApp.door!.switchTo(keyOf(A)));
    expect([__peekEntryDraft('new-channel'), lastConnectRoute(), qrKeyEnrollmentArmed(), isPhoneFinishArmed()]).toEqual([undefined, null, false, false]);
  });

  it('나가지 않고 옮기기만 해도 앞 화면이 들고 있던 것은 비워진다', async () => {
    const held = () => [attachmentSizeMemory.get('a1'), getPendingLiveActivityDeepLink()];
    const cleared = () => [memberAvatarGeneration(), attachmentContentGeneration()];
    attachmentSizeMemory.set('a1', [40, 30]);
    enqueueLiveActivityDeepLink('oort://live-activity?k=one');
    const before = cleared();
    expect(held()).toEqual([[40, 30], expect.objectContaining({url: 'oort://live-activity?k=one'})]);
    await doing(() => mockApp.door!.switchTo(keyOf(A)));
    expect(held()).toEqual([null, null]);
    expect(cleared().map((now, at) => now > before[at]!)).toEqual([true, true]);
  });

  it('한 계정에서 나가면 그 사람의 것만 지워진다', async () => {
    const scope = {a: recentsScope(A.workspaceId, A.id), b: recentsScope(B.workspaceId, B.id)};
    const words = () => [scope.a, scope.b].map(one => recentsFor(one).searches.map(row => row.query));
    const written = {title: '하던 일', brief: '', repo: '', branch: ''};
    const fill = () => {
      rememberSearch(scope.a, '배포');
      rememberSearch(scope.b, '견적');
      writeDraft(A.workspaceId, written);
      writeDraft(B.workspaceId, written);
    };
    fill();
    await doing(() => mockApp.door!.signOut(keyOf(A)));
    expect([words(), readDraft(A.workspaceId), readDraft(B.workspaceId)]).toEqual([[[], ['견적']], EMPTY_DRAFT, written]);
    await doing(() => add(A));
    fill();
    await act(async () => mockApp.signOut!());
    await settle();
    expect([words(), readDraft(A.workspaceId), readDraft(B.workspaceId)]).toEqual([[[], ['견적']], EMPTY_DRAFT, written]);
  });
});

describe('로그아웃', () => {
  const photo = {kind: 'photo', file: 'mine.jpg', width: 10, height: 10} as const;

  it('보고 있는 계정에서 나가면 남은 계정으로, 마지막이면 로그인 화면으로 간다. 배경 사진은 마지막에 지운다', async () => {
    act(() => setBackground(photo));
    await doing(() => mockApp.door!.switchTo(keyOf(A)));
    await doing(() => mockApp.door!.switchTo(keyOf(B)));
    mockLog.length = 0;
    noteConnectRoute('qr');
    await act(async () => mockApp.signOut!());
    await settle();
    expect(mockLog).toEqual([`${B.displayName} down @2`, `${A.displayName} up @1`]);
    // B 가 어느 길로 들어왔는지는 A 의 화면에 남지 않는다.
    expect([lastConnectRoute(), isPhoneFinishArmed()]).toEqual([null, false]);
    expect([Object.keys(kept()), getBackground()]).toEqual([['app.momo.ios.rn.session', 'app.momo.ios.rn.session.origin'], photo]);
    await act(async () => mockApp.signOut!());
    await settle();
    expect(mockLog.slice(2)).toEqual([`${A.displayName} down @1`, 'connect up']);
    expect([kept(), getBackground(), mockApp.door!.accounts]).toEqual([{}, {kind: 'none'}, []]);
    expect(server.said).toEqual(['p2a POST /v1/auth/logout', 'p1a POST /v1/auth/logout']);
  });

  it('보지 않는 계정에서 나가도 지금 화면은 그대로다', async () => {
    const left = await doing(() => mockApp.door!.signOut(keyOf(A)));
    expect(left.ok && (await left.value.server)).toBe('revoked');
    expect([mockLog, shell(), Object.keys(kept())]).toEqual([[], `${B.displayName}: ${B.displayName}의 판`, [item(2)]]);
    expect(mockApp.door!.accounts.map(one => one.memberId)).toEqual([B.id]);
  });

  it('남은 계정의 토큰이 아직 보안 저장소에만 있어도 로그인 화면이 스치지 않는다', async () => {
    await launch();
    await act(async () => mockApp.signOut!());
    await settle();
    expect(mockLog).toEqual([`${B.displayName} down @2`, `${A.displayName} up @1`]);
  });

  it.each([
    ['보던 계정에서 나간 칸', 2, async () => {
      await act(async () => mockApp.signOut!());
      await settle();
      await doing(() => add(C));
    }],
    ['보지 않는 계정이 나간 칸', 1, async () => {
      await doing(() => mockApp.door!.signOut(keyOf(A)));
      await doing(() => add(C));
    }],
    ['로그인이 끝난 칸', 2, async () => {
      server.end(B);
      await doing(() => refreshSessionOutcome());
      expect(screen.getByTestId('connect').props.children).toBe('expired');
      await doing(() => login(emailOf(C), 'pw'));
    }],
  ] as const)('%s에 다른 사람이 들어오면 앞 사람이 본 것은 없다 (I-5)', async (_, slot, comesIn) => {
    server = accountServer([A, B, C]);
    for (const who of [A, B]) await doing(() => mockApp.door!.switchTo(keyOf(who)));
    const hold = createDeferred<string>();
    mockApp.ask = () => hold.promise;
    await comesIn();
    expect([getCurrentSlot(), shell()]).toEqual([slot, `${C.displayName}: -`]);
  });
});

describe('화면이 부르는 문', () => {
  it('목록에는 이름 · 영문 이름 · 그림의 사본이 있고, 그 열쇠로만 가리킨다', async () => {
    await act(async () => copyAccountFace(B.workspaceId, {name: '달빛 스튜디오', slug: 'moon', iconUrl: '/v1/workspaces/2/avatar/content?v=1'}));
    // 다른 워크스페이스의 이름이 지금 칸에 적히지 않는다.
    await act(async () => copyAccountFace(A.workspaceId, {name: '엉뚱한 곳', slug: null, iconUrl: null}));
    const expected = [
      {workspaceId: A.workspaceId, workspaceName: '', slug: null, iconUrl: null, memberId: A.id, displayName: A.displayName, active: false},
      {workspaceId: B.workspaceId, workspaceName: '달빛 스튜디오', slug: 'moon', iconUrl: '/v1/workspaces/2/avatar/content?v=1', memberId: B.id, displayName: B.displayName, active: true},
    ].map(row => ({...row, needsLogin: false, receivesPush: false}));
    expect(mockApp.door!.accounts.map(({key: _, ...row}) => row)).toEqual(expected);
    await launch();
    expect(mockApp.door!.accounts.map(({key: _, ...row}) => row)).toEqual(expected);
    const gone = keyOf(A);
    await doing(() => mockApp.door!.signOut(gone));
    await doing(() => add(A));
    expect(await mockApp.door!.switchTo(gone)).toEqual({ok: false, reason: 'gone'});
    expect(await mockApp.door!.signOut(gone)).toEqual({ok: false, reason: 'gone'});
  });

  describe('더하는 문', () => {
    afterEach(() => {
      mockDoor.open = true;
    });

    it('상수 하나로 열려 있다', () => {
      expect(jest.requireActual('../src/session/addingDoor')).toEqual({ADDING_OPEN: true});
    });

    it('로그인이나 초대로 들어온 사람은 새 칸에 들고, 앞 사람들은 그대로다. 초대에는 넘긴 이름이 그대로 간다', async () => {
      server = accountServer([A, B, C]);
      const joins: Record<string, string>[] = [];
      server.special = ({path, body}) => {
        if (path !== '/v1/join') return undefined;
        joins.push(body);
        return {status: 200, body: {...server.issue(D), createdMember: true}};
      };
      expect(mockApp.door!.canAdd).toBe(true);
      const byLogin = await doing(() => mockApp.door!.addByLogin({workspace: C.workspaceId, email: emailOf(C), password: 'pw', server: BASE_URL}));
      expect(byLogin).toEqual({ok: true, value: {key: keyOf(C), existing: false}});
      const byInvite = await doing(() => mockApp.door!.addByInvite({code: 'invite-1', email: emailOf(D), password: 'pw', displayName: C.displayName, server: BASE_URL}));
      expect(byInvite).toEqual({ok: true, value: {key: keyOf(D), existing: false}});
      expect(joins).toEqual([expect.objectContaining({code: 'invite-1', email: emailOf(D), displayName: C.displayName})]);
      expect([getCurrentSlot(), needsLogin(), shell()]).toEqual([4, [false, false, false, false], `${D.displayName}: ${D.displayName}의 판`]);
      // 이미 든 사람이면 늘지 않고 그 계정으로 바뀐다.
      expect(await doing(() => mockApp.door!.addByLogin({email: emailOf(C), password: 'pw'}))).toEqual({ok: true, value: {key: keyOf(C), existing: true}});
      expect([getCurrentSlot(), mockApp.door!.accounts.length]).toEqual([3, 4]);
    });

    it('다른 서버의 것은 비밀번호도 초대 코드도 보내기 전에 거절한다 (I-15)', async () => {
      const there = {email: 'a@example.com', password: 'pw', server: 'https://other.example.com'};
      expect(await mockApp.door!.addByLogin(there)).toEqual({ok: false, reason: 'otherServer'});
      expect(await mockApp.door!.addByInvite({...there, code: 'c'})).toEqual({ok: false, reason: 'otherServer'});
      expect([server.said, getCurrentSlot()]).toEqual([[], 2]);
    });

    it('아홉 줄 가운데 하나가 다시 로그인을 기다려도 빈 칸은 아니다: 초대를 보내지 않는다. 기다리던 사람은 돌아온다', async () => {
      const people = Array.from({length: 9}, (_, at) => person(at + 1));
      const last = people[8]!;
      server = accountServer(people);
      for (const who of people) await doing(() => add(who));
      await doing(() => mockApp.door!.switchTo(keyOf(A)));
      server.end(last);
      await doing(() => rotateAccountOutcome(accountPort(9)));
      expect(needsLogin().filter(Boolean)).toHaveLength(1);
      server.said.length = 0;
      const tenth = {code: 'invite-1', email: 'new@example.com', password: 'pw', server: BASE_URL};
      expect(mockApp.door!.canAdd).toBe(false);
      expect(await doing(() => mockApp.door!.addByInvite(tenth))).toEqual({ok: false, reason: 'full'});
      expect(await doing(() => joinBeside(tenth))).toEqual({ok: false, reason: 'full'});
      expect(server.said).toEqual([]);
      expect(await doing(() => mockApp.door!.addByLogin({workspace: last.workspaceId, email: emailOf(last), password: 'pw'}))).toMatchObject({ok: true, value: {existing: true}});
      expect([getCurrentSlot(), needsLogin().filter(Boolean)]).toEqual([9, []]);
    });

    it('닫으면 아무것도 보내지 않는다. 이미 든 계정은 그대로 오간다', async () => {
      mockDoor.open = false;
      await launch();
      expect(mockApp.door!.canAdd).toBe(false);
      expect(await mockApp.door!.addByLogin({email: 'a@example.com', password: 'pw'})).toEqual({ok: false, reason: 'closed'});
      expect(await mockApp.door!.addByInvite({code: 'c', email: 'a@example.com', password: 'pw'})).toEqual({ok: false, reason: 'closed'});
      expect(server.said).toEqual([]);
      expect(await doing(() => mockApp.door!.switchTo(keyOf(A)))).toEqual({ok: true, value: undefined});
      expect(shell()).toBe(`${A.displayName}: ${A.displayName}의 판`);
    });
  });

  it('워크스페이스 만들기는 지금 계정으로 묻고, 까닭을 그대로 돌려준다', async () => {
    expect(await createWorkspace({name: '', slug: 'team'})).toEqual({ok: false, reason: 'invalid'});
    expect(server.said).toEqual([]);
    server.special = () => ({status: 403, body: {error: {message: 'operator only'}}});
    expect(await createWorkspace({name: '새 팀', slug: 'new-team'})).toMatchObject({ok: false, reason: 'refused', cause: {status: 403}});
    expect(server.said).toEqual(['p2a POST /v1/workspaces']);
  });
});

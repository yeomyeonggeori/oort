// 자료가 섞이는 길, 둘째 (#4289, ADR-0227 I-3 · I-4 · I-5 · D5 · D11 · D13): 쓰던 글과 알림. 진짜 앱의 뿌리와 진짜 세션 · 푸시 공급자로 본다. 안쪽 화면만 빈 것으로 바꿨다.
//
// 이 폰의 알림은 처음 등록한 계정의 것이다: 아래에서 A 가 먼저 로그인해 등록하고, B 를 더해 그 화면을 본다.
import {authenticate, login, refreshSessionOutcome, rotateAccountOutcome} from '@momo/core/lib/api';
import type {PendingMessage} from '@momo/core/features/timeline/model';
import {createDeferred} from '@momo/core/testkit';
import {act, cleanup, fireEvent, render, renderHook, screen, waitFor} from '@testing-library/react-native';
import {requireOptionalNativeModule} from 'expo-modules-core';
import * as Notifications from 'expo-notifications';
import React from 'react';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import App from '../App';
import {resetLaunchForTest} from '../src/boot/launch';
import {forgetDeviceKeyOnSignOut} from '../src/deviceKey/enrollment';
import {
  addPickedFiles,
  attachmentSurfaceKey,
  resetAttachmentDraftsForTest,
  retryDraft,
  takeSent,
  useAttachmentSurface,
} from '../src/features/attachments/draftStore';
import {channelDraftKey, DRAFT_LIMIT, readDraft, readDrafts, saveDraft} from '../src/features/conversation/drafts';
import {FAILED_SEND_LIMIT, readFailedSends, rememberFailedSend} from '../src/features/conversation/failedSends';
import {sendLineDeviceOnline, sendLineRows, sendLineSend} from '../src/features/conversation/sendLine';
import type {useFirstSend} from '../src/features/conversation/useFirstSend';
import type {useQuickAsk} from '../src/features/quickAsk/useQuickAsk';
import {PUSH_ACTION_KEYCHAIN_SERVICE, PUSH_KEYCHAIN_SERVICE} from '../src/push/contract';
import {clearPresentationState, exportAvatarForPush, exportChannelsForPush} from '../src/push/presentation';
import {isPushOptedOut, setPushOptedOut} from '../src/push/pushOptOut';
import type {QueuedReply} from '../src/push/queuedReplies';
import type {usePushSwitch} from '../src/push/usePushSwitch';
import {addAccount} from '../src/session/accountMove';
import {signInBeside, type AccountsDoor} from '../src/session/accounts';
import {NON_SECRET_KEYS} from '../src/storage/kv';
import {accountPort, getCurrentSlot} from '../src/storage/secureSession';
import {setServerBase} from '../src/storage/serverBase';
import {
  accountServer,
  emailOf,
  forgetProcess,
  item,
  keychain,
  keychainRefuses,
  keychainTouched,
  LEDGER,
  ledgerOnDisk,
  mmkv,
  newPhone,
  person,
  quiet,
  type AccountServer,
  type Reply,
} from './testkit/accounts';
import {BASE_URL} from './testkit/ids';

const A = person(1);
const A2 = person(1, 'b');
const B = person(2);
const C = person(3);
const HOUR = 3_600_000;
const channelOf = (who: typeof A) => `${who.workspaceId.slice(0, 8)}-0000-4000-8000-cccccccccccc`;

const mockReplies = new Map<string, string>();
interface MockApp {
  door: AccountsDoor | null;
  signOut: (() => void) | null;
  pushSwitch: ReturnType<typeof usePushSwitch> | null;
  /** 앞 알림 계정의 등록이 서버에 남았다는 말. */
  stuck: string | null;
  /** 켜면 첫 글을 쓰는 장 · 바로 시키기 · 대화가 서기를 기다리는 첫 글의 자리도 선다. */
  talks: boolean;
  quick: ReturnType<typeof useQuickAsk> | null;
  holdFirst: ReturnType<typeof useFirstSend> | null;
}
const mockApp: MockApp = {door: null, signOut: null, pushSwitch: null, stuck: null, talks: false, quick: null, holdFirst: null};
const mockChannelOf = channelOf;

jest.mock('../src/push/native', () => ({
  apnsEnvironment: () => 'sandbox',
  keychainAccessGroup: () => 'YWQQFQM38J.app.momo.ios.shared',
  pushNativeModuleAvailable: () => true,
  nativeApprovalHandlerAttached: () => true,
  nativeReplyOutcome: () => null,
  nativeQueuedReplyStore: () => ({
    list: () => [...mockReplies.values()],
    remove: (id: string) => void mockReplies.delete(id),
    markRefused: () => true,
    clear: () => mockReplies.clear(),
  }),
}));
jest.mock('../src/push/presentation', () => ({
  ...jest.requireActual('../src/push/presentation'),
  clearPresentationState: jest.fn(async () => undefined),
}));
jest.mock('../src/deviceKey/enrollment', () => ({
  ...jest.requireActual('../src/deviceKey/enrollment'),
  forgetDeviceKeyOnSignOut: jest.fn(),
}));
jest.mock('../src/shell/AppShell', () => {
  const {default: PushProvider} = require('../src/push/PushProvider');
  const {usePushSwitch: usePhoneSwitch} = require('../src/push/usePushSwitch');
  const {useAccounts} = require('../src/session/accounts');
  const {SessionProvider, useSession} = require('../src/session/useSession');
  const {memo} = require('react');
  // 따로 둔다: 스위치가 다시 그리는 덕에 목록이 새로 읽히는 일이 없게.
  const Accounts = memo(() => {
    mockApp.door = useAccounts();
    return null;
  });
  function Talks() {
    const {member, workspaceId} = useSession();
    const {PersonLayer} = require('../src/features/conversation/PersonLayer');
    const {makeDirectory} = require('@momo/core/features/workspace/directory');
    const nothing = () => undefined;
    mockApp.quick = require('../src/features/quickAsk/useQuickAsk').useQuickAsk();
    mockApp.holdFirst = require('../src/features/conversation/useFirstSend').useFirstSend({
      workspaceId, selfMemberId: member.id, channelId: mockChannelOf(member), ready: false, send: nothing,
    });
    const me = {...member, role: 'member', status: 'active', channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0};
    const peer = {...me, id: `${workspaceId.slice(0, 8)}-0000-4000-8000-dddddddddddd`, displayName: '동료', handle: 'peer'};
    return (
      <PersonLayer
        person={{memberId: peer.id, view: 'first'}} workspaceId={workspaceId} channelId="here" selfMemberId={member.id} peerId={null} dms={[]}
        directory={makeDirectory([me, peer])} online nowMs={0} onChange={nothing} onOpenInfo={nothing} onEnlargeAvatar={nothing}
      />
    );
  }
  function Inside() {
    const {member, workspaceId, signOut} = useSession();
    mockApp.signOut = signOut;
    mockApp.pushSwitch = usePhoneSwitch(workspaceId, member.id);
    mockApp.stuck = require('../src/push/usePushStuckNotice').usePushStuckNotice().notice;
    return (
      <>
        <Accounts />
        {mockApp.talks ? <Talks /> : null}
      </>
    );
  }
  return {
    __esModule: true,
    default: ({member}: {member: never}) => (
      <SessionProvider member={member}>
        <PushProvider>
          <Inside />
        </PushProvider>
      </SessionProvider>
    ),
  };
});
jest.mock('../src/screens/ConnectScreen', () => {
  const {useAccounts} = require('../src/session/accounts');
  return {
    __esModule: true,
    default: function Connect() {
      mockApp.door = useAccounts();
      return null;
    },
  };
});

const permissions = Notifications.getPermissionsAsync as jest.Mock;
const dismissAll = Notifications.dismissAllNotificationsAsync as jest.Mock;
const presented = jest.mocked(clearPresentationState);
const forgetDeviceKey = jest.mocked(forgetDeviceKeyOnSignOut);

const realNow = Date.now;
/** 앱이 도는 사이 지나간 시간. */
let elapsed: number;
let server: AccountServer;
/** 이 폰의 기기가 등록된 워크스페이스. 서버는 다른 워크스페이스의 등록을 거절한다(#4444). */
let device: string | null;
let answer: (call: {who: string; method: string; path: string}) => Promise<Reply | undefined> | Reply | undefined;

const settle = () => act(quiet);
async function doing<T>(work: () => T | Promise<T>): Promise<T> {
  let out!: T;
  await act(async () => {
    out = await work();
  });
  await settle();
  return out;
}
const keyOf = (who: typeof A) => mockApp.door!.accounts.find(one => one.memberId === who.id)!.key;
const add = (who: typeof A) => doing(() => addAccount(undefined, base => authenticate(emailOf(who), 'pw', undefined, base)));
const go = (who: typeof A) => doing(() => mockApp.door!.switchTo(keyOf(who)));
const leave = () => doing(() => mockApp.signOut!());
const remove = (who: typeof A) => doing(() => mockApp.door!.signOut(keyOf(who)));

/** 앱이 죽었다 다시 뜬다. 죽은 앱은 뒷정리를 하지 않는다: 화면을 내리며 지워진 것은 돌려놓는다. */
async function launch(): Promise<void> {
  const kept = [mmkv, keychain.__items].map(store => [store, [...store]] as const);
  await act(async () => cleanup());
  await act(async () => resetLaunchForTest());
  forgetProcess();
  for (const [store, entries] of kept) {
    store.clear();
    for (const [key, value] of entries) (store as Map<string, unknown>).set(key, value);
  }
  render(<App />);
  await settle();
}

const stored = (service: string) => {
  const found = keychain.__items.get(service);
  return found === undefined ? null : (JSON.parse(found.password) as Record<string, string>);
};
/** 알림 확장에 놓인 토큰과, 잠금 화면 단추에 놓인 토큰. 서버가 토큰의 이름에 주인을 적는다. */
const parked = () => [stored(PUSH_KEYCHAIN_SERVICE)?.accessToken ?? null, stored(PUSH_ACTION_KEYCHAIN_SERVICE)?.actionToken ?? null];
const pushSaid = () => server.said.filter(line => /push-|devices/.test(line)).map(line => line.replace(/ \/v1\/(?:auth|workspaces\/[^/]+)/, ''));
const rings = () => mockApp.door!.accounts.filter(one => one.receivesPush).map(one => one.memberId);

/** A 가 먼저 들어와 알림을 등록하고, B 를 더해 그 화면을 본다. `registered` 는 이 폰이 서버에 이미 등록되어 있던 워크스페이스다. */
async function start(registered: string | null = null): Promise<void> {
  await act(async () => cleanup());
  newPhone();
  resetAttachmentDraftsForTest();
  (jest.requireMock('expo-file-system') as {__reset: () => void}).__reset();
  mockReplies.clear();
  for (const mock of [dismissAll, presented, forgetDeviceKey]) mock.mockClear();
  permissions.mockResolvedValue({granted: true, canAskAgain: true, status: 'granted'});
  elapsed = 0;
  jest.spyOn(Date, 'now').mockImplementation(() => realNow() + elapsed);
  device = registered;
  answer = () => undefined;
  server = accountServer([A, A2, B, C]);
  let minted = 0;
  server.special = async call => {
    const special = await answer(call);
    if (special !== undefined) return special;
    const {who, method, path} = call;
    const owner = [A, A2, B, C].find(one => one.handle === who);
    if (owner === undefined) return undefined;
    if (path.startsWith('/v1/auth/push-')) {
      minted += 1;
      const token = `${path.split('-')[1]}-${who}-${minted}`;
      return {status: 200, body: {token, expiresAtMs: Date.now() + 6 * HOUR, ttlSeconds: 21_600, workspaceId: owner.workspaceId}};
    }
    if (method === 'POST' && path.endsWith('/devices')) {
      device ??= owner.workspaceId;
      return {status: device === owner.workspaceId ? 200 : 403};
    }
    return undefined;
  };
  setServerBase(BASE_URL);
  await login(emailOf(A), crypto.randomUUID());
  await quiet();
  await launch();
  await add(B);
  expect(getCurrentSlot()).toBe(2);
  server.said.length = 0;
  keychainTouched('resetGenericPassword');
}

beforeEach(() => start());
afterEach(async () => {
  await act(async () => cleanup());
  mockApp.talks = false;
  jest.restoreAllMocks();
});

/** 보고 있지 않은 계정의 로그인을 끝낸다. */
const expire = async (who: typeof A) => {
  server.end(who);
  await doing(() => rotateAccountOutcome(accountPort(who === A ? 1 : 2)));
};

describe('알림은 처음 등록한 계정의 것이다 (D11)', () => {
  it('다른 계정을 봐도 놓인 두 토큰은 그 계정의 것이고, 오가는 동안 새로 받지 않는다', async () => {
    const [fetching, acting] = parked();
    expect([fetching, acting]).toEqual([expect.stringMatching(/^fetch-p1a-/), expect.stringMatching(/^action-p1a-/)]);
    for (const who of [A, B, A, B, A, B]) await go(who);
    expect(parked()).toEqual([fetching, acting]);
    expect(stored(PUSH_KEYCHAIN_SERVICE)).toMatchObject({workspaceID: A.workspaceId});
    expect(stored(PUSH_ACTION_KEYCHAIN_SERVICE)).toMatchObject({workspaceID: A.workspaceId, memberID: A.id});
    expect([...new Set(pushSaid())]).toEqual(['p1a POST/devices']);
    expect([rings(), presented.mock.calls.length, dismissAll.mock.calls.length]).toEqual([[A.id], 0, 0]);
  });

  it.each([
    ['첫 칸', A, B],
    ['둘째 칸', B, A],
  ])('앱을 새로 켜면 보고 있지 않아도 그 계정을 한 번 깨워 그 이름으로 받는다. 놓여 있던 승인의 토큰은 이어 쓴다: %s', async (_, owner, viewed) => {
    if (owner === B) await start(B.workspaceId);
    await go(viewed);
    const [, acting] = parked();
    server.said.length = 0;
    await launch();
    const {handle} = owner;
    expect([getCurrentSlot(), parked(), rings()]).toEqual([viewed === A ? 1 : 2, [expect.stringMatching(new RegExp(`^fetch-${handle}-`)), acting], [owner.id]]);
    expect(acting).toMatch(new RegExp(`^action-${handle}-`));
    expect(server.said.filter(line => line.startsWith(handle)).sort()).toEqual([
      `${handle} POST /v1/auth/push-fetch-token`,
      `${handle} POST /v1/auth/refresh`,
      `${handle} POST /v1/workspaces/${owner.workspaceId}/devices`,
    ]);
    expect(pushSaid().filter(line => line.startsWith(viewed.handle))).toEqual([]);
    expect(server.stolen).toEqual([]);
  });

  it('여섯 시간의 절반이 지나면 보고 있지 않아도 그 계정의 토큰을 돌려 새로 받는다', async () => {
    const before = parked();
    elapsed = 4 * HOUR;
    // 그 계정의 15분짜리 토큰은 이미 죽었다.
    const refused = new Set<string>();
    answer = ({path}) => {
      if (!path.startsWith('/v1/auth/push-') || refused.has(path)) return undefined;
      refused.add(path);
      return {status: 401};
    };
    await doing(() => refreshSessionOutcome());
    expect(parked()).toEqual([expect.stringMatching(/^fetch-p1a-/), expect.stringMatching(/^action-p1a-/)]);
    expect(parked().some(token => before.includes(token))).toBe(false);
    expect(Number(stored(PUSH_ACTION_KEYCHAIN_SERVICE)!.expiresAtMs)).toBeGreaterThan(Date.now() + 5 * HOUR);
    expect(server.said.filter(line => line.endsWith('/refresh'))).toEqual(['p2a POST /v1/auth/refresh', 'p1a POST /v1/auth/refresh']);
  });

  it('등록되지 않은 계정의 발급이 늦게 돌아와도 다음 계정이 놓은 것을 덮지 않는다 (I-3)', async () => {
    const hold = createDeferred<void>();
    await start(C.workspaceId);
    await go(A);
    await launch();
    answer = async ({who, path}) => {
      if (who === 'p1a' && path.startsWith('/v1/auth/push-')) await hold.promise;
      return undefined;
    };
    await go(B);
    await go(A);
    await go(B);
    const mine = parked();
    expect([mine, rings()]).toEqual([[expect.stringMatching(/^fetch-p2a-/), expect.stringMatching(/^action-p2a-/)], []]);
    await doing(() => hold.resolve());
    expect(parked()).toEqual(mine);
  });

  it.each(['fetch', 'action'])('받는 사이 그 계정의 로그인이 끝났으면 놓지 않는다. 다시 로그인할 때까지 다른 계정이 대신 등록하지도 않는다: %s', async kind => {
    const hold = createDeferred<void>();
    elapsed = 4 * HOUR;
    answer = async ({path}) => {
      if (!path.endsWith(`/push-${kind}-token`)) return undefined;
      await hold.promise;
      return {status: 200, body: {token: `${kind}-p1a-late`, expiresAtMs: Date.now() + 6 * HOUR, ttlSeconds: 21_600, workspaceId: A.workspaceId}};
    };
    await doing(() => refreshSessionOutcome());
    expect(pushSaid()).toContain(`p1a POST/push-${kind}-token`);
    await expire(A);
    await doing(() => hold.resolve());
    expect([parked(), rings(), presented.mock.calls.length, dismissAll.mock.calls.length]).toEqual([[null, null], [], 1, 0]);
    await launch();
    expect([parked(), pushSaid().filter(line => line.startsWith('p2a'))]).toEqual([[null, null], []]);
    answer = () => undefined;
    await add(A);
    await go(B);
    expect([parked(), rings()]).toEqual([[expect.stringMatching(/^fetch-p1a-/), expect.stringMatching(/^action-p1a-/)], [A.id]]);
  });

  it.each([
    ['다른 워크스페이스를 받지 않는 서버면 어느 줄도 알림이 온다고 하지 않는다', false],
    ['받아 주는 서버면 보고 있는 계정이 잇는다', true],
  ])('그 계정이 나가면 놓인 것과 와 있는 알림이 지워진다. %s (#4444)', async (_, frees) => {
    if (frees) device = null;
    await remove(A);
    expect([presented.mock.calls.length, dismissAll.mock.calls.length, rings()]).toEqual([1, 1, frees ? [B.id] : []]);
    expect(server.said.filter(line => line.startsWith('p1a'))).toEqual([
      expect.stringMatching(new RegExp(`^p1a DELETE /v1/workspaces/${A.workspaceId}/devices/`)),
      'p1a POST /v1/auth/logout',
    ]);
    expect(pushSaid()).toContain('p2a POST/devices');
    expect(parked()).toEqual([expect.stringMatching(/^fetch-p2a-/), expect.stringMatching(/^action-p2a-/)]);
  });

  it('그 계정이 아직 보안 저장소에만 있어도, 뒤늦은 지우기가 다음 계정이 놓은 것을 가져가지 않는다', async () => {
    await start(B.workspaceId);
    expect(rings()).toEqual([B.id]);
    await go(A);
    // B 를 깨우지 못한 채 앱이 켜져 있다.
    const answers = keychainRefuses('getGenericPassword', service => service === item(2));
    await launch();
    answers();
    const hold = createDeferred<void>();
    const read = keychain.getGenericPassword.getMockImplementation()!;
    keychain.getGenericPassword.mockImplementation(async options => {
      if (options.service === item(2)) await hold.promise;
      return read(options);
    });
    await remove(B);
    expect(mockApp.door!.accounts.map(one => one.memberId)).toEqual([A.id]);
    await doing(() => hold.resolve());
    expect(parked()).toEqual([expect.stringMatching(/^fetch-p1a-/), expect.stringMatching(/^action-p1a-/)]);
  });

  describe('로그인 화면에서 알림 계정을 같은 워크스페이스의 다른 멤버로 바꾸면', () => {
    /** 서버의 규칙: 앞사람의 등록이 살아 있는 동안 다른 멤버의 등록은 거절한다. */
    let live: string | null;
    const registrations = () => server.said.filter(line => line.startsWith(A2.handle) && line.endsWith('/devices')).length;
    async function takeOver(asLeaver: typeof answer): Promise<void> {
      live = A.handle;
      answer = async call => {
        if (call.method === 'POST' && call.path.endsWith('/devices')) {
          if (live !== null && live !== call.who) return {status: 403};
          live = call.who;
          return {status: 200};
        }
        return call.who === A.handle ? asLeaver(call) : undefined;
      };
      // 보던 B 의 로그인이 끝나 로그인 화면이 섰다.
      await expire(B);
      const {newcomer} = await doing(() => signInBeside({workspace: A.workspaceId, email: emailOf(A2), password: 'pw'}));
      expect(await doing(() => newcomer!.takeOver())).toMatchObject({ok: true});
      expect(getCurrentSlot()).toBe(1);
    }

    it('앞사람의 접근 토큰이 끝나 있어 서버에서 늦게 끝나면, 그 뒤에 한 번 더 등록한다', async () => {
      const hold = createDeferred<void>();
      let logouts = 0;
      await takeOver(async ({method, path}) => {
        if (method === 'DELETE') return {status: 401};
        if (path.endsWith('/refresh')) await hold.promise;
        if (!path.endsWith('/logout')) return undefined;
        logouts += 1;
        if (logouts === 1) return {status: 401};
        live = null;
        return {status: 200};
      });
      expect([registrations(), rings()]).toEqual([1, []]);
      await doing(() => hold.resolve());
      expect([registrations(), live, rings(), mockApp.stuck]).toEqual([2, A2.handle, [A2.id], null]);
    });

    it('앞사람을 서버에서 끝내지 못했으면, 목록에서 뺄 때와 같은 말을 새 화면이 한다. 나중에 등록되면 걷힌다', async () => {
      await takeOver(async () => {
        throw new TypeError('Network request failed');
      });
      await waitFor(() => expect(mockApp.stuck).toBe('서버에 닿지 못했어요. 이 폰의 알림 등록이 서버에 남아 있을 수 있어요.'), {timeout: 15_000});
      expect([live, rings()]).toEqual([A.handle, []]);
      // 앞사람의 로그인이 서버에서 끝났다. 다음에 등록할 때는 된다.
      live = null;
      await doing(() => mockApp.pushSwitch!.toggle());
      await doing(() => mockApp.pushSwitch!.toggle());
      expect([live, mockApp.stuck, rings()]).toEqual([A2.handle, null, [A2.id]]);
    });
  });

  it('보고 있는 계정이 나가도, 알림이 다른 계정의 것이면 놓인 것과 와 있는 알림은 그대로다', async () => {
    const before = parked();
    await leave();
    expect([getCurrentSlot(), parked(), rings()]).toEqual([1, before, [A.id]]);
    expect([presented.mock.calls.length, dismissAll.mock.calls.length]).toEqual([0, 0]);
    expect(keychainTouched('resetGenericPassword').filter(service => [PUSH_KEYCHAIN_SERVICE, PUSH_ACTION_KEYCHAIN_SERVICE].includes(service))).toEqual([]);
  });

  it('스위치는 이 폰의 것이다: 다른 계정에서 꺼도 그 계정의 등록이 지워지고, 아무도 대신 등록하지 않는다', async () => {
    await doing(() => mockApp.pushSwitch!.toggle());
    expect(pushSaid()).toEqual([expect.stringMatching(/^p1a DELETE\/devices\//)]);
    expect([rings(), mockApp.pushSwitch!.on, parked()[1]]).toEqual([[], false, null]);
    server.said.length = 0;
    await launch();
    await go(A);
    await go(B);
    await leave();
    expect([rings(), mockApp.pushSwitch!.on, pushSaid().filter(line => line.endsWith('/devices'))]).toEqual([[], false, []]);
    await doing(() => mockApp.pushSwitch!.toggle());
    expect([rings(), pushSaid().filter(line => line.endsWith('/devices'))]).toEqual([[A.id], ['p1a POST/devices']]);
  });

  it('끈 채로 로그인이 끝났다 돌아와도 꺼진 채다', async () => {
    await doing(() => mockApp.pushSwitch!.toggle());
    await expire(A);
    server.said.length = 0;
    await add(A);
    expect([rings(), mockApp.pushSwitch!.on, pushSaid().filter(line => line.endsWith('/devices'))]).toEqual([[], false, []]);
  });

  it('등록되기 전에 끈 계정도 알림 계정이다: 끈 폰에 다른 계정이 스스로 등록하지 않는다', async () => {
    await start(C.workspaceId);
    device = null;
    await doing(() => mockApp.pushSwitch!.toggle());
    server.said.length = 0;
    await go(A);
    expect([rings(), pushSaid().filter(line => line.endsWith('/devices')), mockApp.pushSwitch!.on]).toEqual([[], [], false]);
  });

  it('장부에 알림 계정의 자리가 생기기 전에 끈 폰에도, 나중에 더한 계정이 스스로 등록하지 않는다', async () => {
    await start(C.workspaceId);
    await remove(B);
    await act(async () => cleanup());
    setPushOptedOut(A.id, true);
    await launch();
    device = null;
    server.said.length = 0;
    await add(B);
    expect([getCurrentSlot(), rings(), mockApp.pushSwitch!.on, pushSaid().filter(line => line.endsWith('/devices'))]).toEqual([2, [], false, []]);
  });

  it.each([
    ['앱을 새로 켜 깨우다가', () => launch()],
    [
      '여섯 시간의 절반이 지나 새로 받다가',
      async () => {
        elapsed = 4 * HOUR;
        await doing(() => refreshSessionOutcome());
      },
    ],
  ])('보고 있지 않은 알림 계정의 로그인이 서버에서 끝나 있으면, 그것을 안 그때 놓은 것을 지우고 알림이 온다고 하지 않는다: %s', async (_, findOut) => {
    server.end(A);
    expect(rings()).toEqual([A.id]);
    await findOut();
    const lines = () => mockApp.door!.accounts.map(one => [one.memberId, one.needsLogin, one.receivesPush]);
    expect([getCurrentSlot(), lines(), parked()]).toEqual([2, [[A.id, true, false], [B.id, false, false]], [null, null]]);
    expect([presented.mock.calls.length, dismissAll.mock.calls.length]).toEqual([1, 0]);
    // 끝난 로그인으로 다시 묻지 않고, 다른 계정이 대신 등록하지도 않는다.
    server.said.length = 0;
    elapsed += 4 * HOUR;
    await doing(() => refreshSessionOutcome());
    expect(server.said).toEqual(['p2a POST /v1/auth/refresh']);
  });

  it.each([
    ['다른 계정이 남아 있을 때', true],
    ['로그인이 하나일 때', false],
  ])('켤 때 보려던 알림 계정의 로그인이 서버에서 끝나 있으면 놓아둔 것을 지운다: 내려가며 지울 화면이 선 적이 없다. %s', async (_, others) => {
    if (others) await go(A);
    else await remove(B);
    await launch();
    expect(parked()).not.toContain(null);
    // 시험이 앱을 끄는 것도 얼굴과 이름을 한 번 지운다.
    const faces = presented.mock.calls.length;
    presented.mockClear();
    server.end(A);
    await launch();
    expect([mockApp.door!.accounts[0]!.needsLogin, parked(), presented.mock.calls.length, dismissAll.mock.calls.length]).toEqual([true, [null, null], faces + 1, 0]);
  });

  it('iOS 가 알림을 막으면 어느 줄도 알림이 온다고 하지 않는다', async () => {
    permissions.mockResolvedValue({granted: false, canAskAgain: false, status: 'denied'});
    await launch();
    expect(rings()).toEqual([]);
  });

  it('알림 확장에는 알림 계정의 얼굴과 채널만 건넨다', async () => {
    const given: string[] = [];
    const native = jest.mocked(requireOptionalNativeModule);
    native.mockImplementation((() => ({
      exportAvatar: async (_base: string, workspaceId: string) => void given.push(`얼굴 ${workspaceId}`),
      exportChannels: async (_base: string, workspaceId: string) => void given.push(`채널 ${workspaceId}`),
    })) as never);
    for (const who of [B, A]) {
      exportAvatarForPush(`/v1/workspaces/${who.workspaceId}/members/${who.id}/avatar/content?v=1`, 'file:///cache/face.jpg');
      exportChannelsForPush(who.workspaceId, [{id: channelOf(who), kind: 'public', name: '배포'}]);
    }
    native.mockImplementation(() => null);
    expect(given).toEqual([`얼굴 ${A.workspaceId}`, `채널 ${A.workspaceId}`]);
  });

  it('장부를 읽지 못하는 폰에서도 로그인 하나의 알림은 예전처럼 등록되고 받는다 (I-6)', async () => {
    await act(async () => cleanup());
    newPhone();
    mmkv.set(LEDGER, '{"version":9}');
    setServerBase(BASE_URL);
    await login(emailOf(A), 'pw');
    await quiet();
    device = null;
    server.said.length = 0;
    await launch();
    expect(parked()).toEqual([expect.stringMatching(/^fetch-p1a-/), expect.stringMatching(/^action-p1a-/)]);
    expect(pushSaid().sort()).toEqual(['p1a POST/devices', 'p1a POST/push-action-token', 'p1a POST/push-fetch-token']);
    await leave();
    expect([parked(), dismissAll.mock.calls.length]).toEqual([[null, null], 1]);
  });
});

describe('잠금 화면 답장은 쓴 계정의 이름으로만 간다 (D11)', () => {
  function queue(who: typeof A, over: Partial<QueuedReply> = {}): void {
    const id = `${who.id.slice(0, 8)}-1111-4000-8000-000000000001`;
    const momo = {
      schema: 'momo.push.notification.v2',
      server_id: 'srv-1',
      workspace_id: who.workspaceId,
      channel_id: channelOf(who),
      message_id: '44444444-4444-4444-8444-444444444444',
      collapse_id: 'c',
      reason: 'dm',
    };
    const origin = JSON.stringify({aps: {badge: 1, 'thread-id': channelOf(who), category: 'momo.message'}, momo});
    mockReplies.set(id, JSON.stringify({
      v: 1,
      clientMsgId: id,
      workspaceID: who.workspaceId,
      memberID: who.id,
      text: '곧 갈게요',
      requestIdentifier: `apns-${who.handle}`,
      origin,
      createdAtMs: Date.now() - 60_000,
      ...over,
    }));
  }
  const waiting = () => [...mockReplies.values()].map(raw => (JSON.parse(raw) as QueuedReply).memberID);
  const sent = () => server.said.filter(line => line.endsWith('/messages'));
  const messages = (who: typeof A) => `${who.handle} POST /v1/workspaces/${who.workspaceId}/channels/${channelOf(who)}/messages`;

  it('다른 계정을 보는 동안에는 보내지도 지우지도 않고, 그 계정으로 바꾸면 한 번 간다', async () => {
    queue(A);
    await launch();
    expect([sent(), waiting()]).toEqual([[], [A.id]]);
    await go(A);
    expect([sent(), waiting()]).toEqual([[messages(A)], []]);
    await go(B);
    await go(A);
    expect(sent()).toHaveLength(1);
  });

  it('이 폰에 없는 사람의 것과, 이레가 지난 것은 지운다', async () => {
    const day = 24 * HOUR;
    queue(C);
    queue(A, {createdAtMs: Date.now() - 7 * day});
    await launch();
    expect([sent(), waiting()]).toEqual([[], []]);
    queue(A, {createdAtMs: Date.now() - 6 * day});
    await launch();
    expect([sent(), waiting()]).toEqual([[], [A.id]]);
  });

  it('한 계정에서 나가면 그 사람의 것만 지운다. 마지막 계정이면 모두다', async () => {
    queue(A);
    queue(B);
    await remove(A);
    expect(waiting()).toEqual([B.id]);
    await add(A);
    queue(B);
    mockReplies.set('unreadable', '{"v":1}');
    server.said.length = 0;
    // 나간 것은 A 다. B 의 답장은 남아 있다가 B 의 화면이 서며 간다.
    await leave();
    expect([getCurrentSlot(), sent(), waiting()]).toEqual([2, [messages(B)], [undefined]]);
    await leave();
    expect(waiting()).toEqual([]);
  });

  it.each([
    ['보고 있지 않은 계정이 나갈 때', () => mockApp.door!.signOut(keyOf(A))],
    ['보고 있는 계정이 나갈 때', async () => {
      await go(A);
      mockApp.signOut!();
    }],
  ])('%s 잠금 화면의 자격이 지워지기 전에 남은 답장도 지운다', async (_, end) => {
    const hold = createDeferred<void>();
    const reset = keychain.resetGenericPassword.getMockImplementation()!;
    keychain.resetGenericPassword.mockImplementation(async options => {
      if (options.service === PUSH_ACTION_KEYCHAIN_SERVICE) await hold.promise;
      return reset(options);
    });
    await doing<unknown>(end);
    queue(A);
    await doing(() => hold.resolve());
    expect([getCurrentSlot(), waiting()]).toEqual([2, []]);
  });
});

describe('쓰던 글과 보내지 못한 글은 쓴 계정의 자리에 남는다 (I-4 · I-5)', () => {
  const place = (who: typeof A) => channelDraftKey(channelOf(who));
  const failed = (who: typeof A, id = 'm1'): PendingMessage => ({
    clientMsgId: `${who.handle}-${id}`,
    channelId: channelOf(who),
    authorMemberId: who.id,
    body: `${who.displayName}의 못 보낸 글`,
    status: 'failed',
    sinceSeq: 1,
    createdAtMs: Date.now(),
  });
  const unsent = (who: typeof A) => readFailedSends(who.workspaceId, channelOf(who), who.id).map(({row}) => row.clientMsgId);
  /** 이 폰에 적혀 있는 글의 임자들. 읽는 사람과 상관없다. */
  const writers = () => [...new Set(Object.values(readDrafts()).map(draft => draft.author))].sort();
  /** 보낸 글마다 누구의 이름으로 어느 글이 갔나. */
  const posted = () =>
    (globalThis.fetch as jest.Mock).mock.calls
      .filter(([url]) => String(url).endsWith('/messages'))
      .map(([, init]) => [/access-(\w+)-/.exec(new Headers(init.headers).get('Authorization')!)![1], JSON.parse(init.body).clientMsgId]);

  /** 두 사람이 저마다 쓰던 글 하나와 보내지 못한 글 하나씩. B 를 보고 있다. */
  async function write(): Promise<void> {
    await go(A);
    saveDraft(place(A), 'A 가 쓰던 글');
    rememberFailedSend(A.workspaceId, failed(A), null);
    await go(B);
    saveDraft(place(B), 'B 가 쓰던 글');
    rememberFailedSend(B.workspaceId, failed(B), null);
  }

  it('옮기기만 하면 서로의 글이 남고, 서로에게 보이지 않는다', async () => {
    await write();
    expect([readDraft(place(B)), readDraft(place(A)), unsent(B)]).toEqual(['B 가 쓰던 글', '', ['p2a-m1']]);
    await launch();
    await go(A);
    expect([readDraft(place(A)), readDraft(place(B)), unsent(A)]).toEqual(['A 가 쓰던 글', '', ['p1a-m1']]);
    await go(B);
    expect([readDraft(place(B)), unsent(B)]).toEqual(['B 가 쓰던 글', ['p2a-m1']]);
    // 실패로 남은 글은 사람이 누르기 전에는 누구의 이름으로도 가지 않는다.
    expect(posted()).toEqual([]);
  });

  it('로그인이 끝나 기다리는 계정의 글도 남고, 다시 로그인하면 이어 쓴다. 이 폰에 없는 사람의 것은 지운다', async () => {
    await write();
    await expire(A);
    await launch();
    expect([writers(), unsent(A)]).toEqual([[A.id, B.id].sort(), ['p1a-m1']]);
    await add(A);
    expect(readDraft(place(A))).toBe('A 가 쓰던 글');
    const drafts = {...readDrafts(), 'channel:남': {body: '남의 글', savedAtMs: Date.now(), author: C.id}};
    mmkv.set(NON_SECRET_KEYS.composerDrafts, JSON.stringify(drafts));
    expect(writers()).toContain(C.id);
    await go(B);
    expect(writers()).toEqual([A.id, B.id].sort());
  });

  it('보내던 글은 누른 계정의 이름으로 끝까지 가고, 다른 계정을 보는 동안에는 다시 보내지 않는다', async () => {
    const hold = createDeferred<Reply | undefined>();
    answer = ({path}) => (path.endsWith('/messages') ? hold.promise : undefined);
    await doing(() => sendLineSend(B.workspaceId, failed(B, 'mid')));
    expect(posted()).toEqual([['p2a', 'p2a-mid']]);
    await go(A);
    await doing(() => hold.resolve({status: 500}));
    expect([posted(), unsent(B)]).toEqual([[['p2a', 'p2a-mid']], ['p2a-mid']]);
    answer = () => undefined;
    // 돌아오면 같은 열쇠로 이어 보낸다: 서버는 한 번만 받는다.
    await go(B);
    expect([posted(), unsent(B)]).toEqual([[['p2a', 'p2a-mid'], ['p2a', 'p2a-mid']], []]);
  });

  it('보던 계정의 로그인이 끝나면 다시 보내기를 기다리던 줄도 거둔다. 글은 이 폰에 남는다', async () => {
    answer = ({path}) => (path.endsWith('/messages') ? {status: 503} : undefined);
    await doing(() => sendLineSend(B.workspaceId, failed(B, 'mid')));
    const waiting = () => sendLineRows(B.workspaceId, channelOf(B), B.id).map(row => row.clientMsgId);
    expect(waiting()).toEqual(['p2a-mid']);
    server.end(B);
    await doing(() => refreshSessionOutcome());
    expect([waiting(), unsent(B)]).toEqual([[], ['p2a-mid']]);
  });

  it('보던 계정의 로그인이 끝나면 그 줄에서 이름이 빠진다: 목록에서도, 이 폰의 저장소에서도 (#4253)', async () => {
    server.end(B);
    await doing(() => refreshSessionOutcome());
    expect(mockApp.door!.accounts.map(one => [one.displayName, one.needsLogin])).toEqual([[A.displayName, false], ['', true]]);
    expect(ledgerOnDisk()).toEqual([`1 ${A.displayName} ok`, '2 ? reauth']);
  });

  it('한 계정이 많이 써도 다른 계정의 글을 밀어내지 않는다', async () => {
    await write();
    const later = Date.now() + 1_000;
    for (let n = 0; n <= DRAFT_LIMIT; n += 1) saveDraft(`channel:b${n}`, '글', later + n);
    for (let n = 0; n <= FAILED_SEND_LIMIT; n += 1) rememberFailedSend(B.workspaceId, failed(B, `x${n}`), null, later + n);
    expect([writers(), unsent(A), unsent(B).length]).toEqual([[A.id, B.id].sort(), ['p1a-m1'], FAILED_SEND_LIMIT]);
  });

  it('보고 있는 계정에서 나가면 그 사람의 글만 지운다. 마지막 계정이면 모두 지우고, 기기 지시 키도 그때 지운다 (D13)', async () => {
    await write();
    await leave();
    expect([getCurrentSlot(), writers(), unsent(A), unsent(B)]).toEqual([1, [A.id], ['p1a-m1'], []]);
    expect(forgetDeviceKey).not.toHaveBeenCalled();
    await leave();
    expect([readDrafts(), unsent(A)]).toEqual([{}, []]);
    expect(forgetDeviceKey).toHaveBeenCalledTimes(1);
  });

  it('앞 계정의 화면이 쥐고 있던 로그아웃이 늦게 불려도 지금 보는 계정에게는 아무 일도 없다', async () => {
    await go(A);
    const late = mockApp.signOut!;
    await write();
    server.said.length = 0;
    await doing(() => late());
    expect([getCurrentSlot(), mockApp.door!.accounts.map(one => one.needsLogin), server.said]).toEqual([2, [false, false], []]);
    expect([writers(), unsent(A), unsent(B)]).toEqual([[A.id, B.id].sort(), ['p1a-m1'], ['p2a-m1']]);
  });

  it('보고 있지 않은 계정이 나가도 그 사람의 글만 지우고, 보고 있는 사람은 하던 대로 쓴다', async () => {
    await write();
    await remove(A);
    rememberFailedSend(B.workspaceId, failed(B, 'm2'), null);
    expect([writers(), unsent(A), unsent(B)]).toEqual([[B.id], [], ['p2a-m1', 'p2a-m2']]);
    expect(forgetDeviceKey).not.toHaveBeenCalled();
  });

  it('로그인 화면에서 마지막 줄을 빼면 그 사람의 글과 기기 지시 키, 잠금 화면의 알림과 「껐다」는 기억도 지운다', async () => {
    await remove(B);
    await go(A);
    saveDraft(place(A), 'A 가 쓰던 글');
    await doing(() => mockApp.pushSwitch!.toggle());
    server.end(A);
    await doing(() => refreshSessionOutcome());
    expect([writers(), isPushOptedOut(A.id), dismissAll.mock.calls.length]).toEqual([[A.id], true, 0]);
    await remove(A);
    expect([mockApp.door!.accounts, writers(), forgetDeviceKey.mock.calls.length]).toEqual([[], [], 1]);
    expect([isPushOptedOut(A.id), dismissAll.mock.calls.length]).toEqual([false, 1]);
  });

  describe('1:1 을 여는 답이 오기 전에 떠나면 (I-2)', () => {
    const SAID = '우리끼리만 아는 이야기예요';
    /** 접두와 꼬리를 조각으로 잇는다: 저장소의 비밀 검사가 시험 속 가짜 키를 진짜로 읽지 않게. */
    const KEY_LIKE = ['s', 'k-', 'ant-', 'api03-', 'aB3xK9mQ', '2vL7nR4t', 'Y8wZ1cD5', 'fG6hJ0pS'].join('');
    const onPhone = () => JSON.stringify([...mmkv]).includes(SAID);
    /** 이 사람의 토큰으로 A 의 워크스페이스에 간 요청. */
    const intoA = (who: typeof A) => server.said.filter(line => line.startsWith(`${who.handle} `) && line.includes(A.workspaceId));
    const messages = `/v1/workspaces/${A.workspaceId}/channels/${channelOf(A)}/messages`;
    const names = () => posted().map(([who]) => who);
    let opened: ReturnType<typeof createDeferred<Reply | void>>;

    /** A 의 화면을 보고 있고, A 의 1:1 을 여는 답은 붙들려 있다. */
    async function inA(): Promise<void> {
      mockApp.talks = true;
      // 이미 A 를 보고 있으면 화면이 새로 서지 않는다.
      await (getCurrentSlot() === 1 ? launch() : go(A));
      opened = createDeferred<Reply | void>();
      answer = async ({who, method, path}) => {
        if (method !== 'POST' || !path.endsWith('/dms') || who !== A.handle) return undefined;
        const channel = {id: channelOf(A), workspaceId: A.workspaceId, kind: 'dm', muted: false, memberIds: [A.id]};
        return (await opened.promise) ?? {status: 200, body: {channel, created: false}};
      };
      server.said.length = 0;
    }
    async function writeFirst(): Promise<void> {
      await doing(() => fireEvent.changeText(screen.getByTestId('composer-input'), SAID));
      await doing(() => fireEvent.press(screen.getByTestId('composer-send')));
      expect([posted(), intoA(A).some(line => line.endsWith('/dms'))]).toEqual([[], true]);
    }

    it('첫 글은 쓴 사람의 자리에서 기다리다가, 그 사람으로 돌아오면 그 이름으로 한 번 간다', async () => {
      await inA();
      await writeFirst();
      await go(B);
      await doing(() => opened.resolve());
      expect([posted(), intoA(B), onPhone()]).toEqual([[], [], true]);
      await go(A);
      expect([names(), onPhone()]).toEqual([['p1a'], false]);
    });

    it('한참 뒤에 돌아오면 스스로 보내지 않고 못 보낸 글로 서 있다', async () => {
      await inA();
      await writeFirst();
      await go(B);
      await doing(() => opened.resolve());
      elapsed = 6 * 60_000;
      await go(A);
      expect([posted(), unsent(A)]).toEqual([[], [expect.any(String)]]);
    });

    it('늦게 넘어온 글도 API 키 모양이 들었으면 폰에 적지 않는다', async () => {
      sendLineSend(A.workspaceId, {...failed(A, 'plain'), body: SAID});
      sendLineSend(A.workspaceId, {...failed(A, 'key'), body: `키는 ${KEY_LIKE}`});
      await go(A);
      expect([posted(), onPhone(), unsent(A)]).toEqual([[['p1a', 'p1a-plain']], false, []]);
    });

    it.each([
      ['다음 사람이 들어온 뒤에', true],
      ['로그인 화면이 서 있을 때', false],
    ])('그사이 그 사람이 이 폰에서 나갔으면 누구의 이름으로도 가지 않고, 폰에 남지도 않는다: 답이 %s 온다', async (_, someone) => {
      await remove(B);
      await inA();
      await writeFirst();
      await leave();
      if (someone) await doing(() => login(emailOf(C), 'pw'));
      await doing(() => opened.resolve());
      if (!someone) await doing(() => login(emailOf(C), 'pw'));
      expect(mockApp.door!.accounts.map(one => one.memberId)).toEqual([C.id]);
      expect([server.said.filter(line => line.endsWith('/messages')), onPhone()]).toEqual([[], false]);
    });

    describe('들어간 대화가 서기 전에 화면이 내려가면, 들고 있던 글은 먼저 쓴 사람의 이름으로 간다. 그것이 못 갔으면', () => {
      /** 줄은 끊겼다 이어지면 기다리던 글을 곧바로 다시 보낸다. */
      const again = async () => {
        await doing(() => sendLineDeviceOnline(false));
        await doing(() => sendLineDeviceOnline(true));
      };
      const hold = async (body: string) => {
        await inA();
        answer = ({path}) => (path.endsWith('/messages') ? {status: 503} : undefined);
        act(() => mockApp.holdFirst!({channelId: channelOf(A), body}));
      };

      it('옮겨 간 계정의 줄에 남아 있지 않고, 돌아오면 이어 간다', async () => {
        await hold(SAID);
        await go(B);
        expect([names(), sendLineRows(A.workspaceId, channelOf(A), A.id)]).toEqual([['p1a'], []]);
        await again();
        expect(names()).toEqual(['p1a']);
        answer = () => undefined;
        await go(A);
        expect([names(), unsent(A)]).toEqual([['p1a', 'p1a'], []]);
      });

      it.each([
        ['폰에 적힌 글', SAID],
        ['폰에 적지 않는 글', `키는 ${KEY_LIKE}`],
      ])('그 칸에 새로 들어온 사람의 이름으로 다시 가지 않는다: %s', async (_, body) => {
        await remove(B);
        await hold(body);
        server.end(A);
        await doing(() => refreshSessionOutcome());
        expect(server.said.filter(line => line.endsWith('/messages'))).toHaveLength(1);
        await doing(() => login(emailOf(C), 'pw'));
        await again();
        expect(names()).toEqual(['p1a']);
      });
    });

    it.each([
      ['1:1 을 여는', undefined],
      ['그 대화의 새 글을 읽는', {status: 200, body: {messages: []}}],
      ['그 대화의 새 글을 읽다 실패하는', {status: 503}],
    ])('바로 시키기: %s 사이 옮기면 남은 걸음은 하지 않고, 시킨 말은 그 1:1 에 못 보낸 글로 남는다', async (_, page) => {
      await inA();
      const reading = createDeferred<Reply>();
      const open = answer;
      answer = async call => (call.method === 'GET' && call.path.startsWith(messages) ? reading.promise : open(call));
      if (page !== undefined) opened.resolve();
      await doing(() => void mockApp.quick!.ask({id: 'agent-1', displayName: '도우미', kind: 'agent'} as never, SAID));
      expect(intoA(A).some(line => line.includes('/messages'))).toBe(page !== undefined);
      await go(B);
      server.said.length = 0;
      await doing(() => (page === undefined ? opened.resolve() : reading.resolve(page)));
      expect([server.said, posted(), unsent(B)]).toEqual([[], [], []]);
      await go(A);
      expect([posted(), readFailedSends(A.workspaceId, channelOf(A), A.id).map(({row}) => row.body)]).toEqual([[], [SAID]]);
    });

    describe('바로 시키기: 1:1 을 열지도 못했으면 시킨 말은 그 사람의 「시키기」 로 돌아간다', () => {
      const agent = {id: 'agent-1', displayName: '도우미', kind: 'agent'} as never;
      const failure = {status: 503} as const;
      const page = () => mockApp.quick!.book.read();
      /** 층을 연 것처럼 그 에이전트 앞에 선다. */
      const standing = () => {
        act(() => mockApp.quick!.book.stand('agent-1'));
        return [page().draft, page().to?.id ?? null];
      };
      const askInA = async () => {
        await inA();
        await doing(() => void mockApp.quick!.ask(agent, SAID));
      };

      it('옮겨 간 계정에는 아무것도 비치지 않고, 돌아오면 못 갔다는 표시와 함께 쓰던 말로 서 있다', async () => {
        await askInA();
        await go(B);
        await doing(() => opened.resolve(failure));
        expect([page().draft, page().troubles, standing()]).toEqual(['', {}, ['', null]]);
        await go(A);
        // 하단 줄의 점이 말할 것이 있다. 폰의 저장소에는 적지 않는다.
        expect([Object.keys(page().troubles), onPhone(), posted(), unsent(A)]).toEqual([['agent-1'], false, [], []]);
        expect(standing()).toEqual([SAID, 'agent-1']);
        expect(page().troubles['agent-1']?.message).toEqual(expect.stringContaining('도우미'));
      });

      it('실패가 돌아온 뒤에 와도 지금 선 책으로 가고, 그사이 새로 시킨 일은 걷지 않는다', async () => {
        await askInA();
        await go(B);
        await go(A);
        const slow = opened;
        opened = createDeferred<Reply | void>();
        answer = async ({path}) => (path.endsWith('/dms') ? {status: 200, body: {channel: {id: channelOf(A), workspaceId: A.workspaceId, kind: 'dm', muted: false, memberIds: [A.id]}, created: true}} : undefined);
        await doing(() => void mockApp.quick!.ask(agent, '새로 시킨 일'));
        await doing(() => slow.resolve(failure));
        expect([page().desks['agent-1']?.asks, page().troubles['agent-1']?.bodies]).toEqual([['새로 시킨 일'], [SAID]]);
      });

      it('손대지 않은 채 몇 번을 오가도 남아 있고, 쓰던 말도 그렇다', async () => {
        await askInA();
        act(() => mockApp.quick!.book.write({draft: '아직 쓰는 중', to: agent}));
        await go(B);
        await doing(() => opened.resolve(failure));
        for (const who of [A, B, A]) await go(who);
        expect([page().draft, page().to?.id, page().troubles['agent-1']?.bodies]).toEqual(['아직 쓰는 중', 'agent-1', [SAID]]);
      });

      it('그 계정이 이 폰에서 나가면 함께 지워진다. 답이 그 뒤에 와도 남지 않는다', async () => {
        for (const late of [false, true]) {
          await askInA();
          await go(B);
          if (!late) await doing(() => opened.resolve(failure));
          await remove(A);
          if (late) await doing(() => opened.resolve(failure));
          answer = () => undefined;
          await add(A);
          expect([page().draft, page().troubles]).toEqual(['', {}]);
        }
      });

      it('같은 사람이 나갔다 다시 들어와도 앞 로그인에서 온 답으로 초안을 만들지 않는다', async () => {
        await askInA();
        await go(B);
        await remove(A);
        answer = () => undefined;
        await add(A);
        await doing(() => opened.resolve(failure));
        expect([page().draft, page().troubles, standing()]).toEqual(['', {}, ['', null]]);
      });

      it('로그인이 끝난 사람의 것은 그 사람이 돌아올 때까지 기다린다. 다른 사람에게는 보이지 않는다', async () => {
        await askInA();
        server.end(A);
        await doing(() => refreshSessionOutcome());
        await doing(() => opened.resolve(failure));
        await add(C);
        expect(standing()).toEqual(['', null]);
        await add(A);
        expect(standing()).toEqual([SAID, 'agent-1']);
      });
    });
  });
});

describe('올리던 첨부 (I-3 · I-5)', () => {
  const target = (who: typeof A) => ({workspaceId: who.workspaceId, channelId: channelOf(who)});
  const tray = (who: typeof A) => attachmentSurfaceKey(target(who));
  const chips = (who: typeof A) => renderHook(() => useAttachmentSurface(tray(who))).result.current.drafts;
  const states = (who: typeof A) => chips(who).map(chip => `${chip.name} ${chip.status}`);
  const disk = jest.requireMock('expo-file-system') as {
    __files: Set<string>;
    __state: {uploads: unknown[]};
    File: new (uri: string) => {readonly uri: string; write(text: string): void};
    Directory: new (uri: string) => {create(): void};
  };
  const FOLDER = 'file:///cache/ImagePicker';
  /** 고르기 창이 앱 캐시에 남긴 사본. */
  const copy = (name: string): string => {
    const file = new disk.File(`${FOLDER}/${name}`);
    file.write('x');
    return file.uri;
  };
  const copies = () => [...disk.__files].map(uri => uri.split('/').pop()).sort();
  const pick = (who: typeof A, ...names: string[]) => {
    for (const name of names) {
      addPickedFiles(tray(who), target(who), [{uri: copy(name), name, mime: 'application/pdf', sizeBytes: 1, sizeKnown: true, uploadSource: 'file'}]);
    }
  };
  let slow: ReturnType<typeof createDeferred<undefined>> | null;

  beforeEach(() => {
    new disk.Directory(FOLDER).create();
    slow = null;
    let made = 0;
    answer = async ({method, path}) => {
      if (method !== 'POST' || !path.includes('/attachments/')) return undefined;
      if (path.endsWith('/uploads')) {
        await slow?.promise;
        made += 1;
        return {status: 200, body: {id: `att-${made}`, uploadUrl: 'https://files.example.com/put'}};
      }
      return {status: 200, body: {id: path.split('/').at(-2), name: 'x', mime: 'application/pdf', size: 1, status: 'ready'}};
    };
  });

  it('옮겨 가면 멈추고 그 자리에 남는다. 다 올라간 것은 그대로, 올리던 것은 돌아와 다시 올린다', async () => {
    await doing(() => pick(B, '다됨.pdf'));
    slow = createDeferred<undefined>();
    await doing(() => pick(B, '올리던.pdf', '기다리던.pdf'));
    expect(states(B)).toEqual(['다됨.pdf uploaded', '올리던.pdf uploading', '기다리던.pdf ready']);
    copy('이미보낸.pdf');
    await go(A);
    const said = server.said.length;
    await doing(() => slow!.resolve(undefined));
    expect(states(B)).toEqual(['다됨.pdf uploaded', '올리던.pdf failed', '기다리던.pdf failed']);
    // 늦게 온 답은 어느 계정의 요청으로도 이어지지 않는다.
    expect([server.said.slice(said), disk.__state.uploads.length]).toEqual([[], 1]);
    expect(copies()).toEqual(['기다리던.pdf', '다됨.pdf', '올리던.pdf']);
    slow = null;
    await go(B);
    for (const chip of chips(B).slice(1)) await doing(() => retryDraft(tray(B), target(B), chip.localId));
    expect(states(B)).toEqual(['다됨.pdf uploaded', '올리던.pdf uploaded', '기다리던.pdf uploaded']);
    expect(server.said.filter(line => line.includes('/attachments/')).every(line => line.startsWith('p2a'))).toBe(true);
    await doing(() => void takeSent(tray(B)));
  });

  it('고르는 창이 떠 있는 사이 옮겨 갔으면 올리지 않는다. 고른 것은 제 계정에 남아, 돌아와 다시 올린다', async () => {
    server.said.length = 0;
    // B 를 보고 있는데 A 의 입력칸이 연 창이 이제 끝난다.
    await doing(() => pick(A, '늦게고른.pdf'));
    expect([server.said, states(A), copies()]).toEqual([[], ['늦게고른.pdf failed'], ['늦게고른.pdf']]);
    await go(A);
    const [chip] = chips(A);
    await doing(() => retryDraft(tray(A), target(A), chip!.localId));
    expect(states(A)).toEqual(['늦게고른.pdf uploaded']);
    expect(server.said.filter(line => line.includes('/attachments/')).every(line => line.startsWith('p1a'))).toBe(true);
    await doing(() => void takeSent(tray(A)));
  });

  it('그사이 그 계정이 나갔으면 늦게 고른 것은 남지 않는다', async () => {
    await remove(A);
    server.said.length = 0;
    await doing(() => pick(A, '늦게고른.pdf'));
    expect([server.said, states(A), copies()]).toEqual([[], [], []]);
  });

  it.each([
    ['보고 있는 계정이 나가면', B, A, () => leave()],
    ['보고 있지 않은 계정이 나가면', A, B, () => remove(A)],
    ['보고 있지 않은 계정의 로그인이 끝나면', A, B, () => expire(A)],
    ['보고 있는 계정의 로그인이 끝나면', B, A, async () => {
      server.end(B);
      await doing(() => refreshSessionOutcome());
    }],
  ] as const)('%s 그 사람의 트레이와 사본만 없어진다', async (_, gone, stays, end) => {
    await go(A);
    await doing(() => pick(A, 'a.pdf'));
    await go(B);
    await doing(() => pick(B, 'b.pdf'));
    await end();
    expect([states(gone), states(stays)]).toEqual([[], [`${stays === A ? 'a' : 'b'}.pdf uploaded`]]);
    expect(copies()).toEqual([`${stays === A ? 'a' : 'b'}.pdf`]);
  });
});

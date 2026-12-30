// 로그인이 하나인 폰은 그대로다 (#4289, ADR-0227 I-6 · I-7).
//
// 아래에 적힌 값들은 저장소를 칸으로 가르기 **전의** 앱에서 떠낸 것이다. 여기서 보는 것은 넷이다: 보안 저장소에 무엇을 어떤 차례로 읽고 쓰고
// 지우는가, 기기 저장소에 무엇이 남는가, 서버로 무엇이 나가는가, 화면이 몇 번 새로 서는가. 칸이 생긴 뒤에 더해져도 되는 것은 장부 한 줄과 첫 칸의
// 서버 고정 하나뿐이고, 그 둘은 `extra` 로 따로 본다. 둘째 칸부터는 `accountSlots.test.ts` · `accountMove.test.tsx` 에 있다.
import {listChannels, login} from '@momo/core/lib/api';
import {onlineManager} from '@tanstack/react-query';
import {act, cleanup, render, screen} from '@testing-library/react-native';
import React from 'react';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import App from '../App';
import {resetLaunchForTest} from '../src/boot/launch';
import {revokeOwnDevice} from '../src/push/devices';
import {__resetSessionStore, keychainSettled} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';

const mockMounts: string[] = [];
let mockSignOut: (() => void) | null = null;

jest.mock('../src/shell/AppShell', () => {
  const {useEffect} = require('react');
  const {Text} = require('react-native');
  const {SessionProvider, useSession} = require('../src/session/useSession');
  function Inside() {
    const {signOut, member} = useSession();
    mockSignOut = signOut;
    useEffect(() => {
      mockMounts.push('shell');
      return () => void mockMounts.push('shell down');
    }, []);
    return <Text testID="shell">{member.displayName}</Text>;
  }
  return {
    __esModule: true,
    default: ({member}: {member: never}) => (
      <SessionProvider member={member}>
        <Inside />
      </SessionProvider>
    ),
  };
});

jest.mock('../src/screens/ConnectScreen', () => {
  const {useEffect} = require('react');
  const {Text} = require('react-native');
  return {
    __esModule: true,
    default: function Connect({sessionExpired}: {sessionExpired: boolean}) {
      useEffect(() => {
        mockMounts.push('connect');
        return () => void mockMounts.push('connect down');
      }, []);
      return <Text testID="connect">{sessionExpired ? 'expired' : 'plain'}</Text>;
    },
  };
});

const SERVER = 'https://api.example.com';
const SERVICE = 'app.momo.ios.rn.session';
const WS = '22222222-2222-4222-8222-222222222222';
const MEMBER = {id: '11111111-1111-4111-8111-111111111111', workspaceId: WS, kind: 'human', displayName: 'Jihu Han', handle: 'jihu'};
const SOCKET = 'wss://api.example.com/connection/websocket';
const session = (n: number) => ({accessToken: `access-${n}`, refreshToken: `refresh-${n}`, realtimeWebSocketUrl: SOCKET, member: MEMBER});

/** 앞 판이 남기던 글자 그대로. */
const SIGNED_IN_STORE = {
  'momo.mobile.server.v1': SERVER,
  'momo.mobile.session.meta.v1':
    '{"realtimeWebSocketUrl":"wss://api.example.com/connection/websocket","member":{"id":"11111111-1111-4111-8111-111111111111","workspaceId":"22222222-2222-4222-8222-222222222222","kind":"human","displayName":"Jihu Han","handle":"jihu"}}',
};
const SIGNED_OUT_STORE = {'momo.mobile.server.v1': SERVER};
const wrote = (n: number) => `write ${SERVICE} refreshToken refresh-${n} AccessibleAfterFirstUnlockThisDeviceOnly`;
const refreshed = (n: number) => `POST ${SERVER}/v1/auth/refresh - {"refreshToken":"refresh-${n}"}`;

const LEDGER = 'momo.mobile.accounts.ledger.v1';
const PIN = `${SERVICE}.origin`;
const IDLE_SLOT = /^app\.momo\.ios\.rn\.session\.slot[2-9]$/;

const mmkv = (jest.requireMock('react-native-mmkv') as {__store: Map<string, string>}).__store;
const keychain = jest.requireMock('react-native-keychain') as {
  __items: Map<string, {password: string}>;
  setGenericPassword: jest.Mock;
  getGenericPassword: jest.Mock;
  resetGenericPassword: jest.Mock;
};
const OPS = [
  ['write', keychain.setGenericPassword, 2],
  ['read', keychain.getGenericPassword, 0],
  ['delete', keychain.resetGenericPassword, 0],
] as const;

/** 지난번에 본 뒤로 보안 저장소에 한 일을 일어난 차례대로. */
function keychainOps(): Array<{service: string; said: string}> {
  return OPS.flatMap(([name, mock, optionsAt]) =>
    mock.mock.calls.map((args, i) => {
      const {service, accessible} = args[optionsAt] as {service: string; accessible?: string};
      const said = [name, service, ...args.slice(0, optionsAt), accessible].filter(Boolean).join(' ');
      return {at: mock.mock.invocationCallOrder[i]!, service, said};
    }),
  ).sort((a, b) => a.at - b.at);
}

const requests: string[] = [];
/** 서버의 답을 차례대로 준다. 모자라면 닿지 못한 것이다. */
let answers: Array<[status: number, body?: unknown]> = [];

const isNew = (service: string) => service === PIN || IDLE_SLOT.test(service);

/** 칸이 생기며 더해진 것만. */
function extra() {
  const said = keychainOps()
    .filter(op => isNew(op.service))
    .map(op => op.said);
  for (const [, mock] of OPS) mock.mockClear();
  return {keychain: said, pin: keychain.__items.get(PIN)?.password, ledger: mmkv.get(LEDGER)};
}

function look() {
  const ops = keychainOps();
  const report = {
    keychain: ops.filter(op => !isNew(op.service)).map(op => op.said),
    kept: Object.fromEntries([...keychain.__items].filter(([service]) => !isNew(service)).map(([service, item]) => [service, item.password])),
    store: Object.fromEntries([...mmkv].filter(([key]) => key !== LEDGER)),
    requests: requests.splice(0),
    mounts: mockMounts.splice(0),
  };
  for (const [, mock] of OPS) mock.mockClear();
  return report;
}

async function settle() {
  for (let turn = 0; turn < 12; turn += 1) {
    await act(async () => {
      await keychainSettled();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  }
}

/** 앱을 끄고 다시 켠다: 메모리는 비고 두 저장소는 남는다. */
async function launch() {
  await act(async () => cleanup());
  await act(async () => resetLaunchForTest());
  mockMounts.splice(0);
  __resetSessionStore();
  __resetServerBaseCache();
  render(<App />);
  await settle();
}

beforeEach(async () => {
  mmkv.clear();
  keychain.__items.clear();
  answers = [];
  onlineManager.setOnline(true);
  globalThis.fetch = jest.fn(async (url: string, init?: RequestInit) => {
    requests.push([init?.method ?? 'GET', url, new Headers(init?.headers).get('Authorization') ?? '-', init?.body ?? '-'].join(' '));
    const next = answers.shift();
    if (next === undefined) throw new TypeError('Network request failed');
    const [status, body = {}] = next;
    return {status, ok: status < 300, text: async () => JSON.stringify(body)} as unknown as Response;
  }) as unknown as typeof fetch;
  await launch();
  look();
});

afterEach(cleanup);

async function signIn(n = 1) {
  answers.push([200, session(n)]);
  await act(async () => {
    setServerBase(SERVER);
    await login('jihu@example.com', 'pw');
  });
  await settle();
}

it('처음 로그인: 토큰은 보안 저장소의 그 항목에, 신원은 기기 저장소의 그 열쇠에', async () => {
  await signIn();
  expect(look()).toEqual({
    keychain: [wrote(1)],
    kept: {[SERVICE]: 'refresh-1'},
    store: SIGNED_IN_STORE,
    requests: [`POST ${SERVER}/v1/auth/login - {"email":"jihu@example.com","password":"pw"}`],
    mounts: ['connect down', 'shell'],
  });
});

it('돌려 쓰기: 끝난 접근 토큰으로 간 요청이 한 번 돌린 뒤 다시 간다', async () => {
  await signIn();
  look();
  answers.push([401], [200, {accessToken: 'access-2', refreshToken: 'refresh-2'}], [200, {channels: []}]);
  await act(async () => {
    await listChannels(WS);
  });
  await settle();
  expect(look()).toEqual({
    keychain: [wrote(2)],
    kept: {[SERVICE]: 'refresh-2'},
    store: SIGNED_IN_STORE,
    requests: [
      `GET ${SERVER}/v1/workspaces/${WS}/channels Bearer access-1 -`,
      refreshed(1),
      `GET ${SERVER}/v1/workspaces/${WS}/channels Bearer access-2 -`,
    ],
    mounts: [],
  });
});

it('다시 켬: 저장된 로그인이 한 번 돌려 되살아나고, 화면은 한 번만 선다', async () => {
  await signIn();
  look();
  answers.push([200, {accessToken: 'access-2', refreshToken: 'refresh-2'}]);
  await launch();
  expect(look()).toEqual({
    keychain: [`read ${SERVICE}`, wrote(2)],
    kept: {[SERVICE]: 'refresh-2'},
    store: SIGNED_IN_STORE,
    requests: [refreshed(1)],
    mounts: ['shell'],
  });
});

it('다시 켰는데 서버에 닿지 못함: 로그인은 그대로 있고 그렇게 말한다', async () => {
  await signIn();
  look();
  await launch();
  expect(screen.getByTestId('session-unreachable')).toBeTruthy();
  expect(look()).toEqual({
    keychain: [`read ${SERVICE}`],
    kept: {[SERVICE]: 'refresh-1'},
    store: SIGNED_IN_STORE,
    requests: [refreshed(1)],
    mounts: [],
  });
});

it('다시 켰는데 서버가 거절함: 로그인 화면이고 남는 것이 없다', async () => {
  await signIn();
  look();
  answers.push([401, {error: {message: 'invalid refresh token', code: 'refresh_revoked'}}]);
  await launch();
  expect(look()).toEqual({
    keychain: [`read ${SERVICE}`, `delete ${SERVICE}`],
    kept: {},
    store: SIGNED_OUT_STORE,
    requests: [refreshed(1)],
    mounts: ['connect'],
  });
});

it('쓰는 중에 로그인이 끝남: 그 자리에서 로그인 화면이고, 다시 로그인하면 이어진다', async () => {
  await signIn();
  look();
  answers.push([401], [401, {error: {message: 'invalid refresh token', code: 'refresh_revoked'}}]);
  await act(async () => {
    await listChannels(WS).catch(() => undefined);
  });
  await settle();
  expect(screen.getByTestId('connect').props.children).toBe('expired');
  expect(look()).toEqual({
    keychain: [],
    kept: {[SERVICE]: 'refresh-1'},
    store: SIGNED_IN_STORE,
    requests: [`GET ${SERVER}/v1/workspaces/${WS}/channels Bearer access-1 -`, refreshed(1)],
    mounts: ['shell down', 'connect'],
  });
  await signIn(2);
  expect(look()).toEqual({
    keychain: [wrote(2)],
    kept: {[SERVICE]: 'refresh-2'},
    store: SIGNED_IN_STORE,
    requests: [`POST ${SERVER}/v1/auth/login - {"email":"jihu@example.com","password":"pw"}`],
    mounts: ['connect down', 'shell'],
  });
});

it('푸시를 끄는 요청: 끝난 접근 토큰이면 한 번 돌려 다시 가고, 로그인이 끝났으면 그 자리에서 로그인 화면이다', async () => {
  const ending = (n: number) => `DELETE ${SERVER}/v1/workspaces/${WS}/devices/this-phone Bearer access-${n} -`;
  const turnOff = async () => {
    let said: unknown;
    await act(async () => {
      said = await revokeOwnDevice(WS, 'this-phone');
    });
    await settle();
    return said;
  };
  await signIn();
  look();
  answers.push([401], [200, {accessToken: 'access-2', refreshToken: 'refresh-2'}], [200]);
  expect(await turnOff()).toEqual({kind: 'revoked'});
  expect(look()).toMatchObject({keychain: [wrote(2)], requests: [ending(1), refreshed(1), ending(2)], mounts: []});
  answers.push([401], [401, {error: {message: 'invalid refresh token', code: 'refresh_revoked'}}]);
  expect(await turnOff()).toEqual({kind: 'rejected', status: 401});
  expect(screen.getByTestId('connect').props.children).toBe('expired');
  expect(look()).toEqual({
    keychain: [],
    kept: {[SERVICE]: 'refresh-2'},
    store: SIGNED_IN_STORE,
    requests: [ending(2), refreshed(2)],
    mounts: ['shell down', 'connect'],
  });
});

it('로그아웃: 이 기기에서 먼저 지우고 서버에 알린다. 다시 켜도 아무것도 묻지 않는다', async () => {
  await signIn();
  look();
  answers.push([200]);
  await act(async () => mockSignOut!());
  await settle();
  expect(screen.getByTestId('connect').props.children).toBe('plain');
  expect(look()).toEqual({
    keychain: [`delete ${SERVICE}`],
    kept: {},
    store: SIGNED_OUT_STORE,
    requests: [`POST ${SERVER}/v1/auth/logout Bearer access-1 {"refreshToken":"refresh-1"}`],
    mounts: ['shell down', 'connect'],
  });
  await launch();
  expect(look()).toEqual({keychain: [`read ${SERVICE}`], kept: {}, store: SIGNED_OUT_STORE, requests: [], mounts: ['connect']});
});

it('더해진 것은 둘이다: 장부 한 줄과 첫 칸의 서버 고정. 다른 칸은 켤 때 비어 있는지만 본다', async () => {
  await signIn();
  const {ledger, ...first} = extra();
  const owner = JSON.stringify([SERVER, WS, MEMBER.id]);
  expect(first).toEqual({
    keychain: [`delete ${PIN}`, `read ${PIN}`, `write ${PIN} origin ${owner} AccessibleAfterFirstUnlockThisDeviceOnly`, `read ${PIN}`],
    pin: owner,
  });
  expect(JSON.parse(ledger!)).toEqual({
    version: 1,
    rows: [
      {
        slot: 1,
        generation: expect.any(String),
        origin: SERVER,
        base: SERVER,
        workspaceId: WS,
        memberId: MEMBER.id,
        displayName: MEMBER.displayName,
        addedAtMs: expect.any(Number),
        state: 'ok',
      },
    ],
    lastSlot: 1,
  });
  answers.push([200, {accessToken: 'access-2', refreshToken: 'refresh-2'}]);
  await launch();
  expect(extra()).toEqual({
    keychain: [`read ${PIN}`, ...[2, 3, 4, 5, 6, 7, 8, 9].map(slot => `read ${SERVICE}.slot${slot}`)],
    pin: owner,
    ledger,
  });
  answers.push([200]);
  await act(async () => mockSignOut!());
  await settle();
  expect(extra()).toEqual({keychain: [`delete ${PIN}`], pin: undefined, ledger: undefined});
});

it('서버를 바꿈: 앞 서버의 로그인을 그 서버에서 끝낸다', async () => {
  await signIn();
  look();
  answers.push([200]);
  await act(async () => setServerBase('https://other.example.com'));
  await settle();
  expect(look()).toEqual({
    keychain: [`delete ${SERVICE}`],
    kept: {},
    store: {'momo.mobile.server.v1': 'https://other.example.com'},
    requests: [`POST ${SERVER}/v1/auth/logout Bearer access-1 {"refreshToken":"refresh-1"}`],
    mounts: ['shell down', 'connect'],
  });
});

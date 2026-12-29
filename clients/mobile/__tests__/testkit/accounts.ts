import type {LoginResponse, Member} from '@momo/core/lib/api';

import {__resetAskBooks} from '../../src/features/quickAsk/askBook';
import {__forgetParkedPushFetchToken} from '../../src/push/pushFetchSession';
import {__resetPushLeaving} from '../../src/push/pushOwner';
import {__resetAccountStage} from '../../src/session/accountMove';
import {__resetSessionStore, keychainSettled} from '../../src/storage/secureSession';
import {__resetServerBaseCache} from '../../src/storage/serverBase';
import {BASE_URL} from './ids';

// =============================================================================
// 로그인을 여럿 드는 폰의 시험 도구 (#4289, ADR-0227): 워크스페이스마다 한 사람, 그 모두를 아는 서버 하나.
//
// 서버는 토큰의 주인을 안다. 요청마다 **누구의 토큰으로** 왔는지 적으므로(`said`), 한 계정의 토큰이 다른 계정의 일에 실리면 그 줄에 보인다. 갱신 토큰은 한 번만
// 받는다: 쓴 것이 다시 오면 훔친 것으로 보고 `stolen` 에 적는다.
// =============================================================================

const uuid = (n: number, kind: string) => `${String(n).repeat(8)}-0000-4000-8000-${kind.repeat(12)}`;

/** `n` 번 워크스페이스의 그 사람. `n` 은 1~9 다. */
export const person = (n: number, seat = 'a'): Member =>
  ({id: uuid(n, seat), workspaceId: uuid(n, '0'), kind: 'human', displayName: `사람${n}${seat}`, handle: `p${n}${seat}`}) as Member;

export const emailOf = (who: Member): string => `${who.handle}@example.com`;

export type Reply = {status: number; body?: unknown};
type Special = (call: {who: string; method: string; path: string; body: Record<string, string>}) => Promise<Reply | undefined> | Reply | undefined;

export interface AccountServer {
  /** `사람 방법 주소` 의 차례. 토큰이 없으면 `-`, 다른 서버로 갔으면 그 주소가 앞에 붙는다. */
  readonly said: string[];
  readonly stolen: string[];
  /** 이 요청에는 이렇게 답한다. `undefined` 면 평소대로다. */
  special: Special;
  /** 이 사람의 로그인을 서버에서 끝낸다. */
  end(who: Member): void;
  /** 로그인 말고 다른 길(초대 · 기기 연결)의 답에 쓸 새 로그인 하나. */
  issue(who: Member): LoginResponse;
}

/** `globalThis.fetch` 를 이 서버로 바꾼다. */
export function accountServer(people: readonly Member[]): AccountServer {
  const owner = new Map<string, Member>();
  const spent = new Set<string>();
  let turn = 0;
  const issue = (who: Member): LoginResponse => {
    turn += 1;
    const body = {accessToken: `access-${who.handle}-${turn}`, refreshToken: `refresh-${who.handle}-${turn}`};
    owner.set(body.accessToken, who);
    owner.set(body.refreshToken, who);
    return {...body, realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket', member: who} as LoginResponse;
  };
  const server: AccountServer = {
    said: [],
    stolen: [],
    special: () => undefined,
    end(who) {
      for (const [token, held] of owner) if (held.id === who.id) owner.delete(token);
    },
    issue,
  };
  globalThis.fetch = jest.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const sent = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, string>) : {};
    const bearer = new Headers(init?.headers).get('Authorization')?.replace('Bearer ', '');
    const carried = bearer ?? sent.refreshToken;
    const who = carried === undefined ? '-' : owner.get(carried)?.handle ?? carried;
    server.said.push(`${url.origin === BASE_URL ? '' : `${url.origin} `}${who} ${method} ${url.pathname}`);
    const answer = (status: number, body: unknown = {}) =>
      ({status, ok: status < 300, type: 'basic', text: async () => JSON.stringify(body)}) as unknown as Response;
    const special = await server.special({who, method, path: url.pathname, body: sent});
    if (special !== undefined) return answer(special.status, special.body);
    if (url.pathname === '/v1/auth/login') {
      const found = people.find(one => emailOf(one) === sent.email);
      return found === undefined ? answer(401, {error: {message: 'no'}}) : answer(200, issue(found));
    }
    if (url.pathname === '/v1/auth/refresh') {
      const token = sent.refreshToken ?? '';
      const held = owner.get(token);
      if (spent.has(token)) server.stolen.push(token);
      if (held === undefined || spent.has(token)) return answer(401, {error: {message: 'refused', code: 'refresh_revoked'}});
      spent.add(token);
      const {accessToken, refreshToken} = issue(held);
      return answer(200, {accessToken, refreshToken});
    }
    return bearer !== undefined && owner.get(bearer) === undefined ? answer(401) : answer(200);
  }) as unknown as typeof fetch;
  return server;
}

export const mmkv = (jest.requireMock('react-native-mmkv') as {__store: Map<string, string>}).__store;
export const keychain = jest.requireMock('react-native-keychain') as {
  __items: Map<string, {password: string}>;
  setGenericPassword: jest.Mock;
  getGenericPassword: jest.Mock;
  resetGenericPassword: jest.Mock;
};

const HONEST = {
  setGenericPassword: keychain.setGenericPassword.getMockImplementation()!,
  getGenericPassword: keychain.getGenericPassword.getMockImplementation()!,
  resetGenericPassword: keychain.resetGenericPassword.getMockImplementation()!,
};
const serviceOf = (args: readonly unknown[]): string => (args[args.length - 1] as {service: string}).service;

/** 보안 저장소가 이 항목들에 대해 답하지 않게 한다. 돌려주는 함수가 되돌린다. */
export function keychainRefuses(call: keyof typeof HONEST, services: (service: string) => boolean = () => true): () => void {
  keychain[call].mockImplementation(async (...args: unknown[]) => {
    if (services(serviceOf(args))) throw new Error('errSecInteractionNotAllowed');
    return HONEST[call](...args);
  });
  return () => void keychain[call].mockImplementation(HONEST[call]);
}

/** 지난번에 센 뒤로 그 일을 당한 항목들. */
export function keychainTouched(call: keyof typeof HONEST): string[] {
  const touched = keychain[call].mock.calls.map(args => serviceOf(args as unknown[]));
  keychain[call].mockClear();
  return touched;
}

export const TOKEN = 'app.momo.ios.rn.session';
export const PIN = `${TOKEN}.origin`;
export const item = (slot: number): string => `${TOKEN}.slot${slot}`;
export const LEDGER = 'momo.mobile.accounts.ledger.v1';
export const SERVER_KEY = 'momo.mobile.server.v1';
export const META = 'momo.mobile.session.meta.v1';

/** 보안 저장소에 지금 든 것: 항목 이름 → 갱신 토큰(둘째 칸부터는 그 안의 것) 또는 서버. */
export function kept(): Record<string, string> {
  return Object.fromEntries(
    [...keychain.__items].map(([service, {password}]) => [service, password.startsWith('{') ? (JSON.parse(password) as {refreshToken: string}).refreshToken : password]),
  );
}

/** 디스크의 장부를 짧게: `칸 이름 상태`. */
export function ledgerOnDisk(): string[] {
  const raw = mmkv.get(LEDGER);
  if (raw === undefined) return [];
  const {rows} = JSON.parse(raw) as {rows: {slot: number; displayName?: string; state: string; removing?: boolean}[]};
  return rows.map(row => [row.slot, row.displayName ?? '?', row.removing ? 'removing' : row.state].join(' '));
}

/** 떠 있던 약속과 보안 저장소의 줄을 모두 비운다. */
export async function quiet(): Promise<void> {
  for (let turn = 0; turn < 12; turn += 1) {
    await keychainSettled();
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

/** 앱이 꺼졌다 켜진 것처럼: 메모리는 비고 두 저장소는 남는다. */
export function forgetProcess(): void {
  __resetSessionStore();
  __resetServerBaseCache();
  __resetAccountStage();
  __forgetParkedPushFetchToken();
  __resetPushLeaving();
  __resetAskBooks();
}

/** 새 폰. */
export function newPhone(): void {
  mmkv.clear();
  keychain.__items.clear();
  for (const call of ['setGenericPassword', 'getGenericPassword', 'resetGenericPassword'] as const) {
    keychain[call].mockClear();
    keychain[call].mockImplementation(HONEST[call]);
  }
  forgetProcess();
}

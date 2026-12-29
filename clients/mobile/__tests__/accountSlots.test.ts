// 로그인을 칸에 든다 (#4289, ADR-0227 D1 · D2 · D3 · I-1 · I-5 · I-7 · I-8 · I-15). 저장소와 토큰까지만 본다. 화면은 `accountMove.test.tsx` 에 있다.
import {authenticate, listChannels, login, logoutAccount, refreshSessionOutcome, rotateAccountOutcome} from '@momo/core/lib/api';
import {isCurrentSession, sessionStamp} from '@momo/core/lib/sessionStamp';
import {createDeferred} from '@momo/core/testkit';
import {AppState} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {addAccount, moveOn, moveTo} from '../src/session/accountMove';
import {signInBeside} from '../src/session/accounts';
import {
  accountPort,
  accountRows,
  copyAccountFace,
  getAccessToken,
  getAuthExpired,
  getCurrentSlot,
  getPersistedSession,
  getRefreshToken,
  givePushTo,
  initSessionStore,
  LOCKED_RETRY_MS,
  LOCKED_TRIES,
  openSlot,
  signOutSlot,
} from '../src/storage/secureSession';
import {pushHolder} from '../src/storage/accountLedger';
import {setServerBase} from '../src/storage/serverBase';
import {
  accountServer,
  emailOf,
  forgetProcess,
  item,
  keychain,
  keychainRefuses,
  keychainTouched,
  kept,
  LEDGER,
  ledgerOnDisk,
  META,
  mmkv,
  newPhone,
  person,
  PIN,
  quiet,
  SERVER_KEY,
  TOKEN,
  type AccountServer,
} from './testkit/accounts';
import {BASE_URL} from './testkit/ids';

const A = person(1);
const A2 = person(1, 'b');
const B = person(2);
const C = person(3);
const OTHER = 'https://other.example.com';

let server: AccountServer;

const add = (who = B) => addAccount(undefined, base => authenticate(emailOf(who), 'pw', undefined, base));
const shown = () => getPersistedSession()?.member.displayName ?? null;
/** 로그인이 끝난 줄에는 사람의 이름이 없다: `-`. */
const listed = () => accountRows().map(row => `${row.slot} ${row.displayName ?? '-'} ${row.state}`);

async function start(): Promise<void> {
  forgetProcess();
  await initSessionStore();
  await quiet();
}

/** A 가 첫 칸, B 가 둘째 칸. 보고 있는 것은 B 다. */
async function two(): Promise<void> {
  setServerBase(BASE_URL);
  await login(emailOf(A), 'pw');
  await quiet();
  expect(await add()).toMatchObject({ok: true, value: {slot: 2, existing: false}});
  await quiet();
}

beforeEach(() => {
  newPhone();
  server = accountServer([A, B, C]);
});
afterEach(() => jest.useRealTimers());

describe('첫 칸은 앞 판의 로그인 그대로다 (I-7)', () => {
  it('앞 판이 남긴 로그인: 토큰을 옮기지도 다시 쓰지도 않고 장부 한 줄과 사람의 표만 더한다', async () => {
    mmkv.set(SERVER_KEY, BASE_URL);
    mmkv.set(META, JSON.stringify({realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket', member: A}));
    keychain.__items.set(TOKEN, {password: 'refresh-old'});
    await start();
    expect([shown(), getRefreshToken(), getCurrentSlot()]).toEqual([A.displayName, 'refresh-old', 1]);
    expect(keychainTouched('setGenericPassword')).toEqual([PIN]);
    expect(kept()).toEqual({[TOKEN]: 'refresh-old', [PIN]: JSON.stringify([BASE_URL, A.workspaceId, A.id])});
    expect(ledgerOnDisk()).toEqual([`1 ${A.displayName} ok`]);
  });

  it('앞 판이 로그아웃하고 간 폰: 다른 칸의 로그인도 남지 않는다', async () => {
    await two();
    mmkv.delete(META);
    keychain.__items.delete(TOKEN);
    await start();
    expect([shown(), listed(), kept(), ledgerOnDisk()]).toEqual([null, [], {}, []]);
  });
});

describe('둘째 칸부터', () => {
  it('토큰 · 서버 · 신원이 보안 저장소의 항목 하나에 있고, 기기 저장소에는 토큰이 없다', async () => {
    await two();
    expect(kept()).toEqual({[TOKEN]: 'refresh-p1a-1', [PIN]: JSON.stringify([BASE_URL, A.workspaceId, A.id]), [item(2)]: 'refresh-p2a-2'});
    expect(JSON.parse(keychain.__items.get(item(2))!.password)).toMatchObject({base: BASE_URL, member: {id: B.id, workspaceId: B.workspaceId}});
    expect(ledgerOnDisk()).toEqual([`1 ${A.displayName} ok`, `2 ${B.displayName} ok`]);
    expect([...mmkv.values()].join()).not.toMatch(/refresh-|access-/);
  });

  it('다시 켜면 마지막에 보던 계정이고, 다른 칸은 옮길 때 처음 연다', async () => {
    await two();
    await start();
    expect([getCurrentSlot(), shown(), getRefreshToken()]).toEqual([2, B.displayName, 'refresh-p2a-2']);
    expect(await moveTo(1)).toEqual({ok: true, value: undefined});
    expect([getCurrentSlot(), shown()]).toEqual([1, A.displayName]);
    expect(server.said.slice(-1)).toEqual(['p1a POST /v1/auth/refresh']);
    expect(server.stolen).toEqual([]);
  });

  it('아홉까지다. 열 번째는 비밀번호를 보내기 전에 거절한다', async () => {
    const people = Array.from({length: 9}, (_, i) => person(i + 1));
    server = accountServer([...people, person(9, 'b')]);
    setServerBase(BASE_URL);
    await login(emailOf(people[0]!), 'pw');
    for (const who of people.slice(1)) expect(await add(who)).toMatchObject({ok: true});
    await quiet();
    expect(accountRows().map(row => row.slot)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    server.said.length = 0;
    expect(await add(person(9, 'b'))).toEqual({ok: false, reason: 'full'});
    expect(server.said).toEqual([]);
  });
});

describe('더하기는 지금 계정을 건드리지 않는다 (D8 · I-8 · I-15)', () => {
  const everything = () => ({kept: kept(), store: Object.fromEntries(mmkv), slot: getCurrentSlot(), access: getAccessToken()});

  beforeEach(async () => {
    setServerBase(BASE_URL);
    await login(emailOf(A), 'pw');
    await quiet();
    server.said.length = 0;
  });

  it('다른 서버면 아무것도 보내지 않는다', async () => {
    const before = everything();
    const issue = jest.fn();
    expect(await addAccount(OTHER, issue)).toEqual({ok: false, reason: 'otherServer'});
    expect(await addAccount('https://api.example.com.evil.example', issue)).toEqual({ok: false, reason: 'otherServer'});
    expect(await addAccount('not an address', issue)).toEqual({ok: false, reason: 'otherServer'});
    expect([issue.mock.calls, server.said, everything()]).toEqual([[], [], before]);
  });

  it.each([
    ['비밀번호가 틀림', {status: 401, body: {error: {message: 'no'}}}, 'refused'],
    ['서버가 답하지 않음', undefined, 'unreachable'],
  ])('%s: 아무 자국도 남지 않는다', async (_, reply, reason) => {
    const before = everything();
    server.special = ({path}) => {
      if (path !== '/v1/auth/login') return undefined;
      if (reply === undefined) throw new TypeError('Network request failed');
      return reply;
    };
    expect(await add()).toMatchObject({ok: false, reason});
    await quiet();
    expect(everything()).toEqual(before);
  });

  it('같은 워크스페이스의 다른 멤버: 방금 받은 로그인을 그 서버에서 끝내고 지금 계정은 그대로다', async () => {
    const twin = person(1, 'b');
    server = accountServer([A, twin]);
    const before = everything();
    expect(await add(twin)).toEqual({ok: false, reason: 'samePlace'});
    await quiet();
    expect(server.said).toEqual(['- POST /v1/auth/login', 'p1b POST /v1/auth/logout']);
    expect(everything()).toEqual(before);
  });

  it('이미 든 계정: 늘지 않고 그 계정으로 간다. 방금 받은 로그인은 그 서버에서 끝낸다', async () => {
    await add(B);
    await quiet();
    server.said.length = 0;
    expect(await add(A)).toMatchObject({ok: true, value: {slot: 1, existing: true}});
    await quiet();
    expect([shown(), listed()]).toEqual([A.displayName, [`1 ${A.displayName} ok`, `2 ${B.displayName} ok`]]);
    expect(server.said).toEqual(['- POST /v1/auth/login', 'p1a POST /v1/auth/logout']);
  });

  it('로그인이 끝난 계정: 다시 로그인하면 제 칸으로 돌아온다', async () => {
    await add(B);
    await moveTo(1);
    server.end(B);
    expect(await rotateAccountOutcome(accountPort(2))).toBe('rejected');
    await quiet();
    expect([listed()[1], kept()[item(2)]]).toEqual(['2 - reauth', undefined]);
    expect(await add(B)).toMatchObject({ok: true, value: {slot: 2, existing: true}});
    await quiet();
    expect([shown(), listed()[1], kept()[item(2)]]).toEqual([B.displayName, `2 ${B.displayName} ok`, getRefreshToken()]);
  });
});

describe('보고 있는 계정의 로그인이 끝나면', () => {
  beforeEach(async () => {
    await two();
    server.end(B);
    expect(await refreshSessionOutcome()).toBe('rejected');
    await quiet();
  });

  it('둘째 칸부터는 쓸 수 없는 토큰을 보안 저장소에서 바로 지우고, 줄은 다시 로그인을 기다린다', async () => {
    expect([getAuthExpired(), listed()[1], kept()]).toEqual([true, `2 ${B.displayName} reauth`, {[TOKEN]: 'refresh-p1a-1', [PIN]: JSON.stringify([BASE_URL, A.workspaceId, A.id])}]);
    await start();
    expect([getCurrentSlot(), shown()]).toEqual([1, A.displayName]);
  });

  it('그 로그인 화면에서 이미 든 다른 계정으로 로그인하면 그 계정의 칸으로 간다. 두 칸에 한 계정이 들지 않는다 (D1)', async () => {
    await login(emailOf(A), 'pw');
    await quiet();
    expect([getCurrentSlot(), shown(), listed()]).toEqual([1, A.displayName, [`1 ${A.displayName} ok`, '2 - reauth']]);
    expect(kept()).toEqual({[TOKEN]: getRefreshToken(), [PIN]: JSON.stringify([BASE_URL, A.workspaceId, A.id])});
  });

  it('지운 사람의 이름은 기기에 남지 않는다. 어디였는지는 그 목록을 볼 다른 계정이 있을 때만 남는다', async () => {
    const face = {slug: 'moon', iconUrl: '/v1/workspaces/2/avatar/content?v=1'};
    copyAccountFace(B.workspaceId, {name: '달빛 스튜디오', ...face});
    await moveTo(1);
    const told = () => [B.displayName, '달빛 스튜디오', face.iconUrl].map(words => mmkv.get(LEDGER)?.includes(words));
    expect(told()).toEqual([false, true, true]);
    accountPort(1).clearSession();
    await quiet();
    expect([ledgerOnDisk(), told()]).toEqual([['1 ? reauth', '2 ? reauth'], [false, false, false]]);
  });

  it('첫 칸의 쓸 수 없는 토큰은 다른 계정으로 옮길 때 지운다', async () => {
    await add(B);
    await moveTo(1);
    server.end(A);
    expect(await refreshSessionOutcome()).toBe('rejected');
    await quiet();
    expect([getAuthExpired(), Object.keys(kept())]).toEqual([true, [TOKEN, PIN, item(2)]]);
    expect(await moveTo(2)).toMatchObject({ok: true});
    await quiet();
    expect([listed()[0], Object.keys(kept())]).toEqual(['1 - reauth', [item(2)]]);
  });

  it('그 로그인 화면에서 처음 보는 사람이 로그인하면 그 칸이 그 사람의 것이 된다', async () => {
    await login(emailOf(C), 'pw');
    await quiet();
    expect([getCurrentSlot(), listed()]).toEqual([2, [`1 ${A.displayName} ok`, `2 ${C.displayName} ok`]]);
  });
});

describe('읽지 못함은 없음이 아니다 (I-5)', () => {
  it('잠긴 채 켜진 앱은 기다렸다가, 풀리면 그대로 이어진다', async () => {
    await two();
    keychainTouched('resetGenericPassword');
    const before = {kept: kept(), store: Object.fromEntries(mmkv)};
    const unlock = keychainRefuses('getGenericPassword');
    forgetProcess();
    jest.useFakeTimers();
    let ready = false;
    void initSessionStore().then(() => (ready = true));
    await jest.advanceTimersByTimeAsync(LOCKED_RETRY_MS * 2);
    expect([ready, shown()]).toEqual([false, null]);
    unlock();
    await jest.advanceTimersByTimeAsync(LOCKED_RETRY_MS);
    expect([ready, getCurrentSlot(), shown()]).toEqual([true, 2, B.displayName]);
    expect(keychainTouched('resetGenericPassword')).toEqual([]);
    expect({kept: kept(), store: Object.fromEntries(mmkv)}).toEqual(before);
  });

  it('사람 앞에서 끝내 읽지 못하면 앱은 열리고, 지운 것은 없다. 풀린 뒤 그 계정으로 갈 수 있다', async () => {
    setServerBase(BASE_URL);
    await login(emailOf(A), 'pw');
    await quiet();
    keychainTouched('resetGenericPassword');
    const unlock = keychainRefuses('getGenericPassword');
    forgetProcess();
    jest.useFakeTimers();
    let ready = false;
    void initSessionStore().then(() => (ready = true));
    await jest.advanceTimersByTimeAsync(LOCKED_RETRY_MS * LOCKED_TRIES);
    expect([ready, shown(), listed()]).toEqual([true, null, [`1 ${A.displayName} ok`]]);
    expect(await moveTo(1)).toEqual({ok: false, reason: 'locked'});
    unlock();
    jest.useRealTimers();
    expect(await moveTo(1)).toMatchObject({ok: true});
    expect(shown()).toBe(A.displayName);
    expect(keychainTouched('resetGenericPassword')).toEqual([]);
  });

  it.each([
    ['로그인이 끝나 비어 있다', async () => {
      await moveTo(1);
      server.end(A);
      await refreshSessionOutcome();
      await moveTo(2);
    }],
    ['서버 고정이 어긋나 비웠다', () => keychain.__items.set(PIN, {password: OTHER})],
    ['기록이 깨져 있다', () => mmkv.set(META, '{"member":')],
  ])('첫 칸이 %s. 앞 판의 로그아웃이 아니므로 몇 번을 다시 켜도 둘째 칸은 그대로다', async (_, spoil) => {
    await two();
    await spoil();
    await quiet();
    for (let launch = 0; launch < 3; launch += 1) {
      await start();
      expect([getCurrentSlot(), shown(), listed()]).toEqual([2, B.displayName, ['1 - reauth', `2 ${B.displayName} ok`]]);
    }
    expect(kept()[item(2)]).toBe(getRefreshToken());
  });

  it('앱이 뒤에 있는 동안은 몇 번이고 기다린다', async () => {
    setServerBase(BASE_URL);
    await login(emailOf(A), 'pw');
    await quiet();
    const unlock = keychainRefuses('getGenericPassword');
    const state = jest.replaceProperty(AppState, 'currentState', 'background');
    forgetProcess();
    jest.useFakeTimers();
    let ready = false;
    void initSessionStore().then(() => (ready = true));
    await jest.advanceTimersByTimeAsync(LOCKED_RETRY_MS * LOCKED_TRIES * 4);
    expect(ready).toBe(false);
    unlock();
    state.restore();
    await jest.advanceTimersByTimeAsync(LOCKED_RETRY_MS);
    expect([ready, shown()]).toEqual([true, A.displayName]);
  });
});

describe('토큰은 제 서버로만 간다 (I-1 · D2)', () => {
  beforeEach(async () => {
    await two();
    await moveTo(1);
    server.said.length = 0;
  });

  it.each([
    ['기기 저장소의 서버 주소가 바뀌어 있다', () => mmkv.set(SERVER_KEY, OTHER)],
    ['서버 고정이 사라졌다', () => keychain.__items.delete(PIN)],
    ['서버 고정이 다른 곳이다', () => keychain.__items.set(PIN, {password: OTHER})],
  ])('첫 칸: %s. 토큰을 꺼내지 않고 다시 로그인을 묻는다', async (_, tamper) => {
    tamper();
    await start();
    expect([accountPort(1).getRefreshToken(), listed()[0], getAuthExpired()]).toEqual([null, '1 - reauth', getCurrentSlot() === 1]);
    expect(server.said).toEqual([]);
  });

  it('둘째 칸: 장부의 주소를 바꿔도 토큰은 그리로 가지 않는다', async () => {
    mmkv.set(LEDGER, mmkv.get(LEDGER)!.replaceAll(BASE_URL, OTHER));
    mmkv.set(SERVER_KEY, OTHER);
    keychain.__items.set(PIN, {password: OTHER});
    await start();
    expect(await moveTo(2)).toEqual({ok: false, reason: 'needsLogin'});
    expect(server.said).toEqual([]);
  });

  it('둘째 칸: 서버도 사람도 같지만 그 칸에 전에 들었던 로그인의 항목이면 꺼내지 않고 다시 로그인을 묻는다', async () => {
    const stored = keychain.__items.get(item(2))!;
    keychain.__items.set(item(2), {...stored, password: JSON.stringify({...JSON.parse(stored.password), generation: 'before'})});
    await start();
    expect(await moveTo(2)).toEqual({ok: false, reason: 'needsLogin'});
    expect([listed()[1], server.said]).toEqual(['2 - reauth', []]);
  });

  it('읽을 수 없는 장부 위에는 쓰지 않고, 그것으로 무엇을 지우지도 않는다', async () => {
    mmkv.set(LEDGER, '{"version":2,"rows":[]}');
    keychainTouched('resetGenericPassword');
    await start();
    expect([shown(), mmkv.get(LEDGER)]).toEqual([A.displayName, '{"version":2,"rows":[]}']);
    expect(keychainTouched('resetGenericPassword')).toEqual([]);
  });
});

describe('지우는 중 (D3 · I-5)', () => {
  it('지우다 꺼지면 목록에는 없고, 다음에 켤 때 마저 지운다', async () => {
    await two();
    const unlock = keychainRefuses('resetGenericPassword');
    await signOutSlot(1);
    await quiet();
    expect([listed(), ledgerOnDisk()[0], kept()[TOKEN]]).toEqual([[`2 ${B.displayName} ok`], '1 ? removing', 'refresh-p1a-1']);
    unlock();
    await start();
    expect([listed(), ledgerOnDisk(), kept()]).toEqual([[`2 ${B.displayName} ok`], [`2 ${B.displayName} ok`], {[item(2)]: 'refresh-p2a-2'}]);
  });

  it('첫 칸의 사람을 바꾸다 꺼지면, 새 사람의 이름에 앞사람의 토큰이 붙지 않는다: 남은 토큰을 지우고 다시 로그인을 묻는다', async () => {
    server = accountServer([A, A2, B]);
    await two();
    const {newcomer} = await signInBeside({workspace: A.workspaceId, email: emailOf(A2), password: 'pw'});
    // 앞 토큰을 지우는 일이 끝나지 않은 채 앱이 꺼진다.
    const honest = keychainRefuses('resetGenericPassword');
    keychain.resetGenericPassword.mockImplementation(() => new Promise(() => {}));
    expect(await newcomer!.takeOver()).toMatchObject({ok: true});
    expect([shown(), kept()[TOKEN], ledgerOnDisk()[0]]).toEqual([A2.displayName, 'refresh-p1a-1', '1 ? removing']);
    // 그사이 새 홈이 워크스페이스의 이름을 읽어 장부에 적어도, 남은 토큰의 표는 디스크에 그대로다.
    copyAccountFace(A2.workspaceId, {name: '아침상자', slug: 'achim', iconUrl: null});
    expect(ledgerOnDisk()[0]).toBe('1 ? removing');
    honest();
    server.said.length = 0;
    await start();
    expect([getCurrentSlot(), shown(), listed()]).toEqual([2, B.displayName, [`2 ${B.displayName} ok`]]);
    expect([kept()[TOKEN], accountPort(1).getRefreshToken(), server.said]).toEqual([undefined, null, []]);
    // 그 사람이 다시 로그인하면 제 칸이다.
    expect(await add(A2)).toMatchObject({ok: true, value: {slot: 1}});
    await quiet();
    expect([shown(), kept()[TOKEN]?.split('-')[1]]).toEqual([A2.displayName, A2.handle]);
  });

  it('둘째 칸도 같다: 아무도 그 칸을 열지 않아도 켜는 그때 마저 지운다', async () => {
    await two();
    await moveTo(1);
    const unlock = keychainRefuses('resetGenericPassword');
    await signOutSlot(2);
    await quiet();
    expect([ledgerOnDisk()[1], kept()[item(2)]]).toEqual(['2 ? removing', 'refresh-p2a-2']);
    unlock();
    await start();
    expect([getCurrentSlot(), ledgerOnDisk(), Object.keys(kept())]).toEqual([1, [`1 ${A.displayName} ok`], [TOKEN, PIN]]);
  });

  it('지우는 중인 칸은 새 계정에게 주지 않는다', async () => {
    await two();
    await moveTo(1);
    const unlock = keychainRefuses('resetGenericPassword');
    await signOutSlot(2);
    await quiet();
    unlock();
    expect(await add(C)).toMatchObject({ok: true, value: {slot: 3}});
  });

  it('주인 없는 항목(앱을 지웠다 다시 깐 폰)은 켤 때 지우고, 읽지 못한 것은 둔다', async () => {
    keychain.__items.set(item(4), {password: '{"refreshToken":"left"}'});
    keychain.__items.set(item(5), {password: '{"refreshToken":"left"}'});
    keychainRefuses('getGenericPassword', service => service === item(5));
    await start();
    expect(Object.keys(kept())).toEqual([item(5)]);
  });
});

describe('한 칸의 일은 그 칸에서 끝난다', () => {
  beforeEach(async () => {
    await two();
    keychainTouched('resetGenericPassword');
    server.said.length = 0;
  });

  it('한 계정에서 로그아웃: 다른 계정의 항목도 화면도 그대로이고, 서버에는 그 계정의 토큰으로만 말한다', async () => {
    expect(await signOutSlot(1)).toBe('revoked');
    await quiet();
    expect([shown(), listed(), ledgerOnDisk()]).toEqual([B.displayName, [`2 ${B.displayName} ok`], [`2 ${B.displayName} ok`]]);
    expect(kept()).toEqual({[item(2)]: 'refresh-p2a-2'});
    expect(keychainTouched('resetGenericPassword')).toEqual([PIN, TOKEN]);
    expect(server.said).toEqual(['p1a POST /v1/auth/logout']);
  });

  it('아직 열지 않은 칸도 제 토큰으로 서버에서 끝낸다', async () => {
    await moveTo(1);
    await start();
    server.said.length = 0;
    expect(await signOutSlot(2)).toBe('revoked');
    expect(server.said).toEqual(['p2a POST /v1/auth/refresh', 'p2a POST /v1/auth/logout']);
    await quiet();
    expect(kept()).toEqual({[TOKEN]: 'refresh-p1a-1', [PIN]: JSON.stringify([BASE_URL, A.workspaceId, A.id])});
  });

  it('돌려 쓰는 중에 계정을 옮겨도 새 토큰은 제 칸으로 간다', async () => {
    await moveTo(1);
    const slow = createDeferred<undefined>();
    server.special = async ({who, path}) => (who === 'p1a' && path === '/v1/auth/refresh' ? slow.promise : undefined);
    const rotating = refreshSessionOutcome();
    await moveTo(2);
    slow.resolve(undefined);
    expect(await rotating).toBe('rotated');
    await quiet();
    expect([shown(), kept()[TOKEN], kept()[item(2)]]).toEqual([B.displayName, accountPort(1).getRefreshToken(), 'refresh-p2a-2']);
    expect(kept()[TOKEN]).toMatch(/^refresh-p1a-/);
    expect(kept()[TOKEN]).not.toBe('refresh-p1a-1');
    expect(server.stolen).toEqual([]);
  });

  it('같은 칸을 두 번 읽어도 늦게 온 읽기가 이미 돌려 쓴 토큰을 되살리지 않는다', async () => {
    await moveTo(1);
    await start();
    const read = keychain.getGenericPassword.getMockImplementation()!;
    const slow = createDeferred<void>();
    const first = openSlot(2);
    keychain.getGenericPassword.mockImplementationOnce(async (...args: unknown[]) => {
      const found = {...(await read(...args))};
      await slow.promise;
      return found;
    });
    const second = openSlot(2);
    await first;
    expect(await rotateAccountOutcome(accountPort(2))).toBe('rotated');
    const token = accountPort(2).getRefreshToken();
    slow.resolve();
    await second;
    expect(accountPort(2).getRefreshToken()).toBe(token);
  });

  it('옮기기 전에 보낸 요청이 401 을 받으면 제 계정의 토큰을 돌려 제 계정으로 다시 간다 (I-2)', async () => {
    const slow = createDeferred<undefined>();
    let first = true;
    server.special = async ({path}) => {
      if (!path.endsWith('/channels') || !first) return undefined;
      first = false;
      await slow.promise;
      return {status: 401};
    };
    const asked = listChannels(B.workspaceId).catch(() => 'failed');
    await moveTo(1);
    server.said.length = 0;
    slow.resolve(undefined);
    await asked;
    expect(server.said).toEqual(['p2a POST /v1/auth/refresh', `p2a GET /v1/workspaces/${B.workspaceId}/channels`]);
    expect(shown()).toBe(A.displayName);
  });

  it('갔다가 돌아와도 떠나기 전에 보낸 요청은 지금 세션의 것이 아니다 (I-3)', async () => {
    const before = sessionStamp();
    await moveTo(1);
    await moveTo(2);
    expect([sessionStamp().member, isCurrentSession(before)]).toEqual([before.member, false]);
  });

  it('기다리는 사이 보던 계정에서 나가도 고른 계정으로 간다. 남은 계정을 여는 일이 더 늦게 끝나도 그렇다', async () => {
    expect(await add(C)).toMatchObject({ok: true});
    await moveTo(1);
    await start();
    const [token, read] = [createDeferred<undefined>(), createDeferred<void>()];
    server.special = ({who, path}) => (who === C.handle && path === '/v1/auth/refresh' ? token.promise : undefined);
    const picked = moveTo(3);
    await quiet();
    const real = keychain.getGenericPassword.getMockImplementation()!;
    keychain.getGenericPassword.mockImplementationOnce(async (...args: unknown[]) => {
      await read.promise;
      return real(...args);
    });
    void logoutAccount(accountPort(1));
    const next = moveOn();
    token.resolve(undefined);
    expect(await picked).toMatchObject({ok: true});
    read.resolve();
    await next;
    expect([getCurrentSlot(), shown()]).toEqual([3, C.displayName]);
  });

  it('알림 계정은 먼저 된 하나이고 앱을 새로 켜도 그대로다. 그 계정이 나가야 자리가 비고, 나간 줄은 되지 못한다 (D11)', async () => {
    const [a, b] = accountRows().map(row => row.generation) as [string, string];
    givePushTo(b);
    givePushTo(a);
    expect(pushHolder()?.slot).toBe(2);
    await start();
    expect(pushHolder()?.slot).toBe(2);
    // 나간 줄은 지워질 때까지 장부에 있다. 그사이 늦게 된 등록이 자리를 다시 잡지 못한다.
    const left = logoutAccount(accountPort(2));
    givePushTo(b);
    expect(pushHolder()).toBeNull();
    await left;
    givePushTo(a);
    expect(pushHolder()?.slot).toBe(1);
  });

  it('보이지 않는 칸의 로그인이 거절되면 그 칸만 다시 로그인을 묻는다', async () => {
    await moveTo(1);
    server.end(B);
    expect(await rotateAccountOutcome(accountPort(2))).toBe('rejected');
    await quiet();
    expect([shown(), getAuthExpired(), listed()]).toEqual([A.displayName, false, [`1 ${A.displayName} ok`, '2 - reauth']]);
    expect(kept()).toEqual({[TOKEN]: 'refresh-p1a-1', [PIN]: JSON.stringify([BASE_URL, A.workspaceId, A.id])});
  });

  it('서버를 바꾸면 모든 칸이 저마다의 토큰으로 앞 서버에서 끝나고, 남는 것이 없다 (I-15)', async () => {
    setServerBase(OTHER);
    expect([listed(), getCurrentSlot(), shown()]).toEqual([[], 1, null]);
    await quiet();
    expect([...server.said].sort()).toEqual(['p1a POST /v1/auth/logout', 'p2a POST /v1/auth/logout']);
    expect([kept(), ledgerOnDisk()]).toEqual([{}, []]);
  });

  it('아직 열지 않은 칸도 서버를 바꾸면 제 서버에서 끝난다', async () => {
    await moveTo(1);
    await start();
    await refreshSessionOutcome();
    server.said.length = 0;
    setServerBase(OTHER);
    expect([listed(), shown()]).toEqual([[], null]);
    await quiet();
    expect([...server.said].sort()).toEqual(['p1a POST /v1/auth/logout', 'p2a POST /v1/auth/logout', 'p2a POST /v1/auth/refresh']);
    expect([kept(), ledgerOnDisk()]).toEqual([{}, []]);
  });
});

describe('적는 차례: 토큰 → 사람의 표 → 세션 기록 → 장부', () => {
  it('표를 적지 못하면 세션 기록과 장부도 적지 않는다. 다시 켜면 로그인을 묻는다', async () => {
    const allow = keychainRefuses('setGenericPassword', service => service === PIN);
    setServerBase(BASE_URL);
    await login(emailOf(A), crypto.randomUUID());
    copyAccountFace(A.workspaceId, {name: '우리 팀', slug: 'team', iconUrl: null});
    await quiet();
    expect([shown(), ledgerOnDisk(), mmkv.has(META)]).toEqual([A.displayName, [], false]);
    allow();
    await start();
    expect([shown(), getRefreshToken()]).toEqual([null, null]);
  });

  it('둘째 칸의 항목을 적지 못하면 장부에도 없다: 다시 켠 폰에 열 수 없는 줄이 서지 않는다', async () => {
    setServerBase(BASE_URL);
    await login(emailOf(A), 'pw');
    await quiet();
    keychainRefuses('setGenericPassword', service => service === item(2));
    expect(await add()).toMatchObject({ok: true});
    await quiet();
    expect([shown(), ledgerOnDisk()]).toEqual([B.displayName, [`1 ${A.displayName} ok`]]);
    await start();
    expect([getCurrentSlot(), shown()]).toEqual([1, A.displayName]);
  });
});

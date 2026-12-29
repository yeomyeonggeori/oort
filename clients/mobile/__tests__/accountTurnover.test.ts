import {rotateAccountOutcome} from '@momo/core/lib/api';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {pushHolder} from '../src/storage/accountLedger';
import {nonSecretStore} from '../src/storage/kv';
import {
  accountPort,
  accountRows,
  applyLogin,
  copyAccountFace,
  givePushTo,
  initSessionStore,
  keychainSettled,
  openSlot,
  signOutSlot,
} from '../src/storage/secureSession';
import {setServerBase} from '../src/storage/serverBase';
import {accountServer, forgetProcess, item, keychain, keychainRefuses, kept, LEDGER, META, mmkv, newPhone, person, PIN, TOKEN} from './testkit/accounts';
import {BASE_URL} from './testkit/ids';

// 칸의 주인이 바뀌거나 나갈 때 (#4289, ADR-0227 D2 · D3 · I-5). 저장소 둘(기기 · 보안)은 따로 거절할 수 있고, 앱은 어느 쓰기 사이에서나 꺼질 수 있다.
//   나간 사람은 다시 켜도 서지 않는다 · 한 칸의 일이 다른 칸의 로그인을 끝내지 않는다 · 토큰은 그 주인의 기록 곁에만 선다

const OTHER = 'https://new.example.com';
const FUTURE = '{"version":22}';
const [A, X, Y, B] = [person(1), person(1, 'b'), person(1, 'c'), person(2)];
const first = () => accountPort(1);
const token = (slot = 1) => accountPort(slot).getRefreshToken();
const line = (slot = 1) => accountRows().find(row => row.slot === slot)!;
const snap = () => ({disk: new Map(mmkv), vault: new Map(keychain.__items)});
type Image = ReturnType<typeof snap>;

/** 그때의 저장소로 앱을 새로 켠다. */
async function boot(image = snap()): Promise<void> {
  newPhone();
  image.disk.forEach((value, key) => mmkv.set(key, value));
  image.vault.forEach((value, key) => keychain.__items.set(key, value));
  await initSessionStore();
  await keychainSettled();
}

/** 첫 칸은 A, 둘째 칸은 B. */
async function seed(two = true) {
  newPhone();
  setServerBase(BASE_URL);
  const server = accountServer([A, X, Y, B]);
  const [a, b, x, y] = [A, B, X, Y].map(who => server.issue(who)) as [ReturnType<typeof server.issue>, ...ReturnType<typeof server.issue>[]];
  first().applyLogin(a);
  await keychainSettled();
  if (two) {
    accountPort(2).applyLogin(b!);
    await keychainSettled();
  }
  return {server, a, b: b!, x: x!, y: y!};
}

/** 칸이 없던 앞 판의 폰: 장부도 표도 없고, 보안 저장소가 잠겨 아직 읽지 못했다. */
async function oldPhoneLocked() {
  const people = await seed(false);
  mmkv.delete(LEDGER);
  keychain.__items.delete(PIN);
  forgetProcess();
  const unlock = keychainRefuses('getGenericPassword');
  expect(await openSlot(1)).toBe('locked');
  unlock();
  return people;
}

// 거절은 앱이 부르는 저장소에, 관찰(`cuts`)은 그 아래의 표에 건다. 한곳에 걸면 뒤의 것이 앞의 것을 덮는다.
function refuseLedger(times = Infinity) {
  const store = nonSecretStore();
  const set = store.set.bind(store);
  return jest.spyOn(store, 'set').mockImplementation((key, value) => {
    if (key === LEDGER && times-- > 0) throw new Error('write refused');
    return set(key, value);
  });
}
/** 첫 칸의 기록이 지워지지 않는다. `all` 이면 덮어쓰지도 못한다. */
function refuseRecord(all = false): () => void {
  const store = nonSecretStore();
  const [set, remove] = [store.set.bind(store), store.remove.bind(store)];
  const spies = [
    jest.spyOn(store, 'remove').mockImplementation(key => key !== META && remove(key)),
    jest.spyOn(store, 'set').mockImplementation((key, value) => {
      if (all && key === META) throw new Error('write refused');
      return set(key, value);
    }),
  ];
  return () => spies.forEach(spy => spy.mockRestore());
}
/** 그 글을 읽지 못한다. `when` 이면 그때만. */
function failRead(key: string, times = Infinity, when: () => boolean = () => true) {
  const store = nonSecretStore();
  const get = store.getString.bind(store);
  return jest.spyOn(store, 'getString').mockImplementation(asked => {
    if (asked === key && when() && times-- > 0) throw new Error('read refused');
    return get(asked);
  });
}

/** 남는 쓰기 하나하나의 앞과 뒤. 보안 저장소의 쓰기는 지우기와 넣기 둘이라 그 사이도 본다. */
async function cuts(run: () => unknown): Promise<{event: string; image: Image}[]> {
  const out: {event: string; image: Image}[] = [];
  const around = <T>(event: string, work: () => T): T => {
    out.push({event: `before ${event}`, image: snap()});
    const result = work();
    out.push({event, image: snap()});
    return result;
  };
  const watched = (key: string) => key === LEDGER || key === META;
  const [set, drop] = [mmkv.set.bind(mmkv), mmkv.delete.bind(mmkv)];
  const store = jest.spyOn(mmkv, 'set').mockImplementation((key, value) => (watched(key) ? around(`set ${key}`, () => set(key, value)) : set(key, value)));
  const remove = jest.spyOn(mmkv, 'delete').mockImplementation(key => (watched(key) ? around(`remove ${key}`, () => drop(key)) : drop(key)));
  const add = keychain.setGenericPassword.getMockImplementation()!;
  const reset = keychain.resetGenericPassword.getMockImplementation()!;
  keychain.setGenericPassword.mockImplementation((user, secret, options) => {
    around(`empty ${options.service}`, () => keychain.__items.delete(options.service));
    return around(`write ${options.service}`, () => add(user, secret, options));
  });
  keychain.resetGenericPassword.mockImplementation(options => around(`reset ${options.service}`, () => reset(options)));
  try {
    await run();
    await keychainSettled();
    return out;
  } finally {
    store.mockRestore();
    remove.mockRestore();
    keychain.setGenericPassword.mockImplementation(add);
    keychain.resetGenericPassword.mockImplementation(reset);
  }
}

afterEach(() => {
  jest.restoreAllMocks();
  newPhone();
});

describe('어느 쓰기에서 끊겨도', () => {
  it.each(['바뀜', '두 번 바뀜', '나갔다 다른 사람', '셋째 칸에 밀려남', '같은 사람이 다시', '토큰 돌리기', '둘째 칸만 있던 폰', '앞날의 장부', '앞 판의 폰', '만료', '로그아웃'])(
    '%s: 나간 사람은 서지 않고 다른 칸은 그대로다',
    async mode => {
      const alone = mode === '앞 판의 폰';
      const {a, x, y, b, server} = alone ? await oldPhoneLocked() : await seed();
      const again = server.issue(A);
      if (mode === '둘째 칸만 있던 폰') {
        first().clearSession('signed-out');
        await keychainSettled();
        expect(line()).toBeUndefined();
      }
      if (mode === '앞날의 장부') {
        mmkv.set(LEDGER, FUTURE);
        forgetProcess();
        await initSessionStore();
        await keychainSettled();
      }
      const history = await cuts(() => {
        if (mode === '만료') first().clearSession();
        else if (mode === '로그아웃') first().clearSession('signed-out');
        else if (mode === '같은 사람이 다시') applyLogin(again);
        else if (mode === '토큰 돌리기') first().applyRotation(again.accessToken, again.refreshToken);
        else if (mode === '셋째 칸에 밀려남') accountPort(3).applyLogin(x);
        else {
          if (mode === '나갔다 다른 사람') void signOutSlot(1);
          applyLogin(x);
          if (mode === '두 번 바뀜') applyLogin(y);
        }
      });
      const stays = mode === '같은 사람이 다시' || mode === '토큰 돌리기';
      // 만료는 표시부터 적는다. 그 표시만 적힌 폰은 서버가 이미 끝낸 토큰을 한 번 더 물어 다시 로그인을 듣는다.
      const from = mode === '만료' ? 3 : 1;
      for (const [k, cut] of history.entries()) {
        let {image} = cut;
        for (let turn = 0; turn < 2; turn += 1) {
          await boot(image);
          const held = [a, x, y, again].find(login => login.refreshToken === token());
          expect(held?.member.id).toBe(first().getPersistedSession()?.member.id);
          if (!stays && k > from) expect([cut.event, token() === a.refreshToken]).toEqual([cut.event, false]);
          if (mode === '앞날의 장부') expect([mmkv.get(LEDGER), kept()[item(2)]]).toEqual([FUTURE, b.refreshToken]);
          else if (!alone) expect([cut.event, await openSlot(2), token(2)]).toEqual([cut.event, 'ready', b.refreshToken]);
          await keychainSettled();
          image = snap();
        }
      }
    },
  );
});

describe('저장소가 거절해도', () => {
  it('기록이 지워지지 않으면 비우고, 새 로그인은 그대로 남는다', async () => {
    const {x} = await seed();
    const allow = refuseRecord();
    applyLogin(x);
    expect(mmkv.get(META)).toBe('');
    await keychainSettled();
    allow();
    await boot();
    expect([token(), line().memberId, await openSlot(2)]).toEqual([x.refreshToken, X.id, 'ready']);
  });

  it('기록을 지우지도 비우지도 못하면 새 로그인을 적지 않고, 앞사람의 토큰과 표는 지운다', async () => {
    const {x} = await seed();
    const allow = refuseRecord(true);
    applyLogin(x);
    await keychainSettled();
    allow();
    expect([token(), kept()[TOKEN], kept()[PIN]]).toEqual([x.refreshToken, undefined, undefined]);
    await boot();
    expect([token(), await openSlot(2)]).toEqual([null, 'ready']);
  });

  it('기록이 지워졌는지 한 번 읽지 못하고 장부도 안 적힌 로그아웃은, 어디서 끊겨도 다른 칸을 데려가지 않는다', async () => {
    await seed();
    const [refused, unread] = [refuseLedger(), failRead(META, 1, () => !mmkv.has(META))];
    const history = await cuts(() => first().clearSession('signed-out'));
    refused.mockRestore();
    unread.mockRestore();
    for (const {event, image} of history.slice(1)) {
      await boot(image);
      await boot();
      expect([event, token(), await openSlot(2)]).toEqual([event, null, 'ready']);
    }
  });

  it.each(['같은 사람', '다른 사람'])('앞사람의 토큰이 지워지지 않으면, 이어서 온 %s의 로그인도 적지 않는다', async who => {
    const {x, y, server} = await seed();
    const next = who === '같은 사람' ? server.issue(X) : y;
    const reset = keychainRefuses('resetGenericPassword', key => key === TOKEN);
    keychain.setGenericPassword.mockClear();
    applyLogin(x);
    applyLogin(next);
    await keychainSettled();
    reset();
    expect([token(), keychain.setGenericPassword.mock.calls]).toEqual([next.refreshToken, []]);
    await boot();
    expect([token(), await openSlot(2)]).toEqual([null, 'ready']);
  });

  it('돌아온 사람은 장부가 한 번 안 적혀도 남는다', async () => {
    const {server} = await seed();
    const again = server.issue(A);
    const refused = refuseLedger(1);
    applyLogin(again);
    await keychainSettled();
    refused.mockRestore();
    await boot();
    expect([token(), await openSlot(2)]).toEqual([again.refreshToken, 'ready']);
  });

  it('잠긴 첫 칸에서 나가면, 장부가 안 적히고 바로 꺼져도 다시 서지 않는다', async () => {
    const {server} = await seed();
    forgetProcess();
    const unlock = keychainRefuses('getGenericPassword', key => key === PIN);
    await initSessionStore();
    await keychainSettled();
    unlock();
    server.special = ({path}) => (path === '/v1/auth/logout' ? {status: 503} : undefined);
    const refused = refuseLedger(1);
    const leaving = signOutSlot(1);
    const cut = snap();
    await leaving;
    await keychainSettled();
    refused.mockRestore();
    await boot(cut);
    expect([token(), await openSlot(2)]).toEqual([null, 'ready']);
  });

  it.each(['로그아웃', '바뀜'])('장부도 토큰 지우기도 안 되면 다시 켤 때 마저 지운다: %s', async mode => {
    const {x, server} = await seed();
    server.special = ({path}) => (path === '/v1/auth/logout' ? {status: 503} : undefined);
    const refused = refuseLedger();
    const [reset, read] = [keychainRefuses('resetGenericPassword', key => key === TOKEN), keychainRefuses('getGenericPassword', key => key === TOKEN)];
    if (mode === '로그아웃') expect(await signOutSlot(1)).toBe('unconfirmed');
    else applyLogin(x);
    await keychainSettled();
    reset();
    read();
    refused.mockRestore();
    await boot();
    expect([token(), kept()[TOKEN], await openSlot(2)]).toEqual([null, undefined, 'ready']);
  });

  it.each(['바뀜', '로그아웃'])('장부가 한 번 안 적히고 바로 꺼져도 앞사람은 서지 않는다: %s', async mode => {
    const {x} = await seed();
    const refused = refuseLedger(1);
    if (mode === '바뀜') applyLogin(x);
    else first().clearSession('signed-out');
    const cut = snap();
    await keychainSettled();
    refused.mockRestore();
    await boot(cut);
    expect([token(), await openSlot(2)]).toEqual([null, 'ready']);
  });

  it('장부가 한 번 안 적혀도 앞사람의 것을 다 지웠으면 새 로그인은 남는다', async () => {
    const {x, server} = await seed();
    const second = server.issue(person(2, 'b'));
    let refused = refuseLedger(1);
    applyLogin(x);
    await keychainSettled();
    refused.mockRestore();
    refused = refuseLedger(1);
    accountPort(2).applyLogin(second);
    await keychainSettled();
    refused.mockRestore();
    await boot();
    expect([token(), await openSlot(2), token(2)]).toEqual([x.refreshToken, 'ready', second.refreshToken]);
  });

  it('첫 칸의 기록이 사라진 폰에서 장부가 안 적혀도 첫 칸만 비운다', async () => {
    await seed();
    mmkv.delete(META);
    const cut = snap();
    newPhone();
    cut.disk.forEach((value, key) => mmkv.set(key, value));
    cut.vault.forEach((value, key) => keychain.__items.set(key, value));
    const refused = refuseLedger();
    await initSessionStore();
    await keychainSettled();
    refused.mockRestore();
    expect(await openSlot(2)).toBe('ready');
    await boot();
    expect([token(), await openSlot(2)]).toEqual([null, 'ready']);
  });

  it('로그아웃한 칸의 토큰이 안 지워진 채 장부까지 이어서 안 적혀도 다른 칸은 남는다', async () => {
    await seed();
    const refused = refuseLedger();
    const reset = keychainRefuses('resetGenericPassword', key => key === TOKEN);
    first().clearSession('signed-out');
    await keychainSettled();
    reset();
    forgetProcess();
    await initSessionStore();
    await keychainSettled();
    refused.mockRestore();
    await boot();
    expect([token(), await openSlot(2)]).toEqual([null, 'ready']);
  });

  it.each([1, Infinity])('밀려난 첫 칸은 장부가 %s번 안 적혀도 다른 칸을 데려가지 않는다', async times => {
    const {x} = await seed();
    const refused = refuseLedger(times);
    const history = await cuts(() => accountPort(3).applyLogin(x));
    refused.mockRestore();
    for (const {event, image} of history) {
      await boot(image);
      expect([event, await openSlot(2)]).toEqual([event, 'ready']);
    }
  });

  it('밀려난 첫 칸의 줄은 비밀이 지워질 때까지 다른 일로 장부를 적어도 「지우는 중」 으로 남는다', async () => {
    const {x} = await seed();
    givePushTo(line().generation);
    const allow = refuseRecord(true);
    accountPort(3).applyLogin(x);
    const cut = snap();
    await keychainSettled();
    allow();
    await boot(cut);
    expect([token(), await openSlot(2)]).toEqual([null, 'ready']);
  });
});

describe('돌아온 사람을 적는 사이에', () => {
  it.each(['바뀜', '로그아웃'])('첫 칸이 이어서 %s: 나간 사람은 서지 않는다', async mode => {
    const {a, x, server} = await seed();
    applyLogin(server.issue(A));
    const history = await cuts(() => (mode === '바뀜' ? applyLogin(x) : first().clearSession('signed-out')));
    for (const {event, image} of history.slice(1)) {
      await boot(image);
      expect([event, token() === a.refreshToken, await openSlot(2)]).toEqual([event, false, 'ready']);
    }
  });

  it('다른 칸의 줄은 디스크에 그대로 서고, 그 칸의 항목도 지워지지 않는다', async () => {
    const {b, x, server} = await seed();
    accountPort(2).applyLogin(server.issue(B));
    applyLogin(x);
    const cut = snap();
    await keychainSettled();
    await boot(cut);
    expect([await openSlot(2), token(2), kept()[item(2)]]).toEqual(['ready', b.refreshToken, b.refreshToken]);
  });
});

describe('칸이 없던 앞 판의 로그인을 아직 읽지 못했을 때', () => {
  it('서버를 바꾸면 그 로그인은 끝난다. 새 서버로 가지 않는다', async () => {
    const {server} = await oldPhoneLocked();
    setServerBase(OTHER);
    await boot();
    expect([token(), server.said.filter(said => said.startsWith(OTHER))]).toEqual([null, []]);
  });

  it('다른 서버에 로그인하면, 번호가 모두 같은 사람이어도 앞 토큰은 쓰지 않는다', async () => {
    const {a, server} = await oldPhoneLocked();
    setServerBase(OTHER);
    applyLogin(server.issue(A));
    const cut = snap();
    await keychainSettled();
    await boot(cut);
    expect(token() === a.refreshToken).toBe(false);
  });

  it('같은 사람이 돌아왔는데 기록을 읽지도 지우지도 못하면, 있던 로그인을 건드리지 않는다', async () => {
    const {a, server} = await oldPhoneLocked();
    const get = mmkv.get.bind(mmkv);
    const read = jest.spyOn(mmkv, 'get').mockImplementation(key => {
      if (key === META) throw new Error('read refused');
      return get(key);
    });
    const allow = refuseRecord(true);
    applyLogin(server.issue(A));
    await keychainSettled();
    read.mockRestore();
    allow();
    await boot();
    expect(token()).toBe(a.refreshToken);
  });

  it.each([
    ['기록을', META],
    ['장부를', LEDGER],
  ])('%s 읽지 못하는 동안은 기다린다. 로그인은 남는다', async (_name, key) => {
    const {a} = await seed(false);
    mmkv.delete(LEDGER);
    keychain.__items.delete(PIN);
    forgetProcess();
    const unread = failRead(key);
    expect(await openSlot(1)).toBe('locked');
    await keychainSettled();
    unread.mockRestore();
    expect(await openSlot(1)).toBe('ready');
    await keychainSettled();
    await boot();
    expect(token()).toBe(a.refreshToken);
  });

  it.each(['지워짐', '지워지지 않음'])('알림 확장과 함께 쓰던 묶음의 토큰은 새 사람의 것과 함께 있지 않는다: %s', async mode => {
    const {a, x, server} = await seed(false);
    const stuck = mode === '지워지지 않음';
    const [shared, appOnly] = ['TEAM123456.app.momo.ios.shared', 'TEAM123456.app.momo.ios.devicekey'];
    jest.spyOn(require('../src/push/native'), 'keychainAccessGroup').mockReturnValue(shared);
    mmkv.delete(LEDGER);
    keychain.__items.clear();
    forgetProcess();
    const vault = new Map([[`${TOKEN}|${shared}`, a.refreshToken]]);
    type Options = {service: string; accessGroup?: string};
    const at = ({service, accessGroup}: Options) => [...vault.keys()].filter(key => (accessGroup ? key === `${service}|${accessGroup}` : key.startsWith(`${service}|`)));
    const real = [keychain.setGenericPassword, keychain.resetGenericPassword, keychain.getGenericPassword].map(mock => [mock, mock.getMockImplementation()!] as const);
    try {
      keychain.setGenericPassword.mockImplementation(async (_user, secret, options: Options) => {
        vault.set(`${options.service}|${options.accessGroup ?? shared}`, secret);
        return {service: options.service};
      });
      keychain.resetGenericPassword.mockImplementation(async (options: Options) => {
        if (stuck && options.service === TOKEN) throw new Error('refused');
        for (const key of at(options)) vault.delete(key);
        return true;
      });
      let locked = true;
      keychain.getGenericPassword.mockImplementation(async (options: Options) => {
        if (locked) throw new Error('locked');
        const [key] = at(options);
        return key ? {password: vault.get(key)} : false;
      });
      expect(await openSlot(1)).toBe('locked');
      locked = false;
      applyLogin(x);
      await keychainSettled();
      const again = server.issue(X);
      applyLogin(again);
      await keychainSettled();
      expect([vault.get(`${TOKEN}|${appOnly}`), vault.has(`${TOKEN}|${shared}`)]).toEqual(stuck ? [undefined, true] : [again.refreshToken, false]);
      if (!stuck) return;
      forgetProcess();
      await initSessionStore();
      expect(token()).toBeNull();
    } finally {
      for (const [mock, implementation] of real) mock.mockImplementation(implementation);
    }
  });
});

it('앞 판에서 로그아웃한 폰은 어느 쓰기에서 끊겨도 모든 칸이 끝난다', async () => {
  await seed();
  // 앞 판의 로그아웃은 제 기록과 토큰만 지운다.
  mmkv.delete(META);
  keychain.__items.delete(TOKEN);
  forgetProcess();
  const history = await cuts(initSessionStore);
  expect([token(), token(2)]).toEqual([null, null]);
  expect(history.length).toBeGreaterThan(0);
  for (const {event, image} of history) {
    await boot(image);
    expect([event, token(), await openSlot(2)]).toEqual([event, null, 'empty']);
  }
});

describe('늦게 온 답은 새 사람의 것이 아니다', () => {
  it.each([true, false])('앞사람의 토큰 돌리기가 새 로그인 뒤에 돌아온다 (받아짐 %s)', async accepted => {
    const {x, server} = await seed();
    let sent!: () => void;
    let release!: () => void;
    const posted = new Promise<void>(resolve => (sent = resolve));
    const pending = new Promise<void>(resolve => (release = resolve));
    server.special = async ({path}) => {
      if (path !== '/v1/auth/refresh') return undefined;
      sent();
      await pending;
      return accepted ? undefined : {status: 401, body: {error: {code: 'refresh_revoked'}}};
    };
    const rotation = rotateAccountOutcome(first());
    await posted;
    applyLogin(x);
    await keychainSettled();
    release();
    await rotation;
    await keychainSettled();
    await boot();
    expect([token(), await openSlot(2)]).toEqual([x.refreshToken, 'ready']);
  });

  it('잠겨 있던 칸의 로그아웃이 끝나기 전에 들어온 사람은 그대로 남는다', async () => {
    const {x} = await seed();
    forgetProcess();
    const unlock = keychainRefuses('getGenericPassword', key => key === PIN);
    await initSessionStore();
    await keychainSettled();
    unlock();
    const leaving = signOutSlot(1);
    first().applyLogin(x);
    expect(await leaving).toBe('unconfirmed');
    await keychainSettled();
    expect([token(), await openSlot(2)]).toEqual([x.refreshToken, 'ready']);
  });

  it('바뀌는 사이 다른 줄의 이름과 알림을 적어도 앞사람의 줄은 「지우는 중」 이다', async () => {
    const {x, y, b} = await seed();
    givePushTo(line().generation);
    applyLogin(x);
    applyLogin(y);
    copyAccountFace(A.workspaceId, {name: '새 이름', slug: null, iconUrl: null});
    givePushTo(line(2).generation);
    const cut = snap();
    await keychainSettled();
    expect(kept()[TOKEN]).toBe(y.refreshToken);
    await boot(cut);
    expect([token(), pushHolder()?.memberId, await openSlot(2)]).toEqual([null, b.member.id, 'ready']);
  });
});

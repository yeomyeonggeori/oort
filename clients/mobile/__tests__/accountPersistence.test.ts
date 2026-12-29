import {rotateAccountOutcome} from '@momo/core/lib/api';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {accountPort, accountRows, goToSlot, initSessionStore, keychainSettled, openSlot, signOutSlot} from '../src/storage/secureSession';
import {setServerBase} from '../src/storage/serverBase';
import {accountServer, forgetProcess, item, keychain, keychainRefuses, keychainTouched, LEDGER, META, mmkv, newPhone, person, PIN, TOKEN} from './testkit/accounts';
import {BASE_URL} from './testkit/ids';

const a = person(1);
const b = person(2);
const next = person(1, 'b');
const snapshot = () => ({disk: new Map(mmkv), vault: new Map(keychain.__items)});
type Snapshot = ReturnType<typeof snapshot>;

async function restart({disk, vault}: Snapshot) {
  newPhone();
  for (const [key, value] of disk) mmkv.set(key, value);
  for (const [key, value] of vault) keychain.__items.set(key, value);
  await initSessionStore();
  await keychainSettled();
}

// Each snapshot is an independent termination just after write k. No queued work
// from that process can run after restart. For a failure we let the queue finish.
async function trace(save: () => void, failAt = -1) {
  const cuts: Snapshot[] = [];
  let count = 0;
  function attempt<T>(work: () => T): T {
    if (++count === failAt) throw new Error('write refused');
    const result = work();
    cuts.push(snapshot());
    return result;
  }
  const set = mmkv.set.bind(mmkv);
  const remove = mmkv.delete.bind(mmkv);
  const write = jest.spyOn(mmkv, 'set').mockImplementation((k, v) => attempt(() => set(k, v)));
  const drop = jest.spyOn(mmkv, 'delete').mockImplementation(k => attempt(() => remove(k)));
  const methods = [keychain.setGenericPassword, keychain.resetGenericPassword];
  const real = methods.map(mock => mock.getMockImplementation()!);
  methods.forEach((mock, i) => mock.mockImplementation((...args) => attempt(() => real[i]!(...args))));
  try {
    save();
    await keychainSettled();
    if (failAt > 0) expect(count).toBeGreaterThanOrEqual(failAt);
    return cuts;
  } finally {
    write.mockRestore();
    drop.mockRestore();
    methods.forEach((mock, i) => mock.mockImplementation(real[i]!));
  }
}

const flags = [false, true];
const cases = (['present', 'absent', 'locked'] as const).flatMap(previous =>
  flags.flatMap(same => flags.flatMap(ledger => flags.map(other => ({previous, same, ledger, other})))),
);

it.each(cases)('모든 쓰기 경계에서 토큰의 주인과 다른 칸이 유지된다 $previous same=$same ledger=$ledger other=$other', async ({previous, same, ledger, other}) => {
  newPhone();
  setServerBase(BASE_URL);
  const server = accountServer([a, next, b]);
  const old = server.issue(a);
  const incoming = server.issue(same ? a : next);
  const sibling = server.issue(b);
  if (ledger || previous !== 'absent') accountPort(1).applyLogin(old);
  await keychainSettled();
  if (previous === 'absent' && ledger) {
    accountPort(1).clearSession();
    await keychainSettled();
  }
  if (!ledger) {
    mmkv.delete(LEDGER);
    keychain.__items.delete(PIN);
  }
  const start = snapshot();
  async function prepare() {
    newPhone();
    for (const [key, value] of start.disk) mmkv.set(key, value);
    for (const [key, value] of start.vault) keychain.__items.set(key, value);
    const unlock = previous === 'locked' ? keychainRefuses('getGenericPassword') : null;
    expect(await openSlot(1)).toBe(previous === 'present' ? 'ready' : previous === 'locked' ? 'locked' : 'empty');
    unlock?.();
    await keychainSettled();
    // A second account requires its own ledger line. On a phone without
    // a ledger at launch, add it after the first probe, even if that was locked.
    if (other) accountPort(2).applyLogin(sibling);
    await keychainSettled();
  }
  const save = () => accountPort(1).applyLogin(incoming);
  async function verify(image: Snapshot) {
    for (let boot = 0; boot < 2; boot += 1) {
      await restart(image);
      const session = accountPort(1).getPersistedSession();
      if (session) {
        const owner = [old, incoming].find(login => login.refreshToken === session.refreshToken);
        expect(owner?.member.id).toBe(session.member.id);
        expect(owner?.member.workspaceId).toBe(session.member.workspaceId);
      }
      // 자리를 내준 사람은 어디에서 끊겨도 돌아오지 않는다. 새 사람이거나 로그인 화면이다.
      if (!same) expect(session?.refreshToken === old.refreshToken).toBe(false);
      if (other) {
        expect(accountRows().some(row => row.memberId === b.id)).toBe(true);
        expect(await openSlot(2)).toBe('ready');
        expect(accountPort(2).getRefreshToken() === sibling.refreshToken).toBe(true);
      }
      image = snapshot();
    }
  }
  await prepare();
  const cuts = await trace(save);
  expect(cuts.length).toBeGreaterThan(0);
  expect(mmkv.has(META)).toBe(true);
  expect(keychain.__items.get(TOKEN)?.password === incoming.refreshToken).toBe(true);
  for (const [k, cut] of cuts.entries()) {
    await verify(cut);
    await prepare();
    await trace(save, k + 1);
    expect(accountPort(1).getAccessToken() === incoming.accessToken).toBe(true);
    await verify(snapshot());
  }
});

it.each(['member', 'workspace', 'missing'])('표와 기록이 모두 맞아야 첫 칸의 토큰을 읽는다 (%s)', async mismatch => {
  newPhone();
  setServerBase(BASE_URL);
  accountPort(1).applyLogin(accountServer([]).issue(a));
  await keychainSettled();
  if (mismatch === 'missing') keychain.__items.delete(PIN);
  else {
    const meta = JSON.parse(mmkv.get(META)!);
    if (mismatch === 'member') meta.member.id = next.id;
    else meta.member.workspaceId = b.workspaceId;
    mmkv.set(META, JSON.stringify(meta));
  }
  await restart(snapshot());
  expect(keychainTouched('getGenericPassword')).not.toContain(TOKEN);
  expect(accountPort(1).getRefreshToken()).toBeNull();
  expect(accountRows()[0]?.state).toBe('reauth');
});

it('세션 기록이 없고 보안 저장소가 잠겼으면 아무것도 지우지 않는다', async () => {
  newPhone();
  setServerBase(BASE_URL);
  const server = accountServer([]);
  accountPort(1).applyLogin(server.issue(a));
  accountPort(2).applyLogin(server.issue(b));
  await keychainSettled();
  mmkv.delete(META);
  forgetProcess();
  const before = snapshot();
  const unlock = keychainRefuses('getGenericPassword', key => key === TOKEN);
  expect(await openSlot(1)).toBe('locked');
  unlock();
  expect(snapshot()).toEqual(before);
});

it.each(['metadata', 'token'])('쉬던 첫 칸에서 거절된 토큰은 다시 켤 때 삭제를 마친다 (%s)', async fail => {
  newPhone();
  setServerBase(BASE_URL);
  const server = accountServer([]);
  accountPort(1).applyLogin(server.issue(a));
  accountPort(2).applyLogin(server.issue(b));
  await keychainSettled();
  goToSlot(2);
  server.end(a);
  const remove = fail === 'metadata' ? jest.spyOn(mmkv, 'delete').mockReturnValueOnce(false) : null;
  const unlock = fail === 'token' ? keychainRefuses('resetGenericPassword') : null;
  try {
    await rotateAccountOutcome(accountPort(1));
    await keychainSettled();
  } finally {
    unlock?.();
    remove?.mockRestore();
  }
  // 기록을 못 지워도 토큰은 바로 지운다.
  expect(keychain.__items.has(TOKEN)).toBe(fail === 'token');
  await restart(snapshot());
  expect([keychain.__items.has(TOKEN), keychain.__items.has(item(2))]).toEqual([false, true]);
});

it('첫 칸의 삭제나 장부 쓰기가 끝나지 않아도 다음 사람에게 앞 토큰을 주지 않는다', async () => {
  newPhone();
  setServerBase(BASE_URL);
  const server = accountServer([]);
  accountPort(1).applyLogin(server.issue(a));
  accountPort(2).applyLogin(server.issue(b));
  await keychainSettled();
  const initial = snapshot();
  const fresh = server.issue(next);
  const save = () => {
    void signOutSlot(1);
    accountPort(1).applyLogin(fresh);
  };
  const cuts = await trace(save);
  for (const [k, cut] of cuts.entries()) {
    await restart(cut);
    check();
    await restart(initial);
    await trace(save, k + 1);
    await restart(snapshot());
    check();
  }
  function check() {
    const session = accountPort(1).getPersistedSession();
    expect(session?.member.id === a.id).toBe(false);
    if (session?.member.id === next.id) expect(session.refreshToken === fresh.refreshToken).toBe(true);
    expect(keychain.__items.has(item(2))).toBe(true);
    expect(accountRows().some(row => row.memberId === b.id)).toBe(true);
  }
});

it('둘째 칸을 다른 사람이 이어받으면 어디에서 끊겨도 앞 사람은 돌아오지 않는다', async () => {
  newPhone();
  setServerBase(BASE_URL);
  const server = accountServer([]);
  const old = server.issue(b);
  accountPort(1).applyLogin(server.issue(a));
  accountPort(2).applyLogin(old);
  await keychainSettled();
  const initial = snapshot();
  const incoming = server.issue(person(2, 'b'));
  const save = () => accountPort(2).applyLogin(incoming);
  async function check(image: Snapshot) {
    await restart(image);
    expect(await openSlot(1)).toBe('ready');
    await openSlot(2);
    expect(accountPort(2).getRefreshToken() === old.refreshToken).toBe(false);
  }
  const cuts = await trace(save);
  expect(accountPort(2).getRefreshToken() === incoming.refreshToken).toBe(true);
  for (const [k, cut] of cuts.entries()) {
    await check(cut);
    await restart(initial);
    await openSlot(2);
    await trace(save, k + 1);
    await check(snapshot());
  }
});

it('로그아웃을 장부에 적지 못해도 토큰은 바로 지우고 다른 칸은 남는다', async () => {
  newPhone();
  setServerBase(BASE_URL);
  const server = accountServer([]);
  accountPort(1).applyLogin(server.issue(a));
  accountPort(2).applyLogin(server.issue(b));
  await keychainSettled();
  const set = mmkv.set.bind(mmkv);
  const write = jest.spyOn(mmkv, 'set').mockImplementation((key, value) => {
    if (key === LEDGER) throw new Error('write refused');
    return set(key, value);
  });
  try {
    void signOutSlot(1);
    await keychainSettled();
  } finally {
    write.mockRestore();
  }
  expect([keychain.__items.has(TOKEN), keychain.__items.has(PIN)]).toEqual([false, false]);
  await restart(snapshot());
  expect(accountPort(1).getPersistedSession()).toBeNull();
  expect(await openSlot(2)).toBe('ready');
});

it('다른 사람의 로그인은 앞사람의 기록과 표와 토큰을 비운 뒤 토큰과 표와 기록과 장부 순으로 저장한다', async () => {
  newPhone();
  setServerBase(BASE_URL);
  const server = accountServer([]);
  accountPort(1).applyLogin(server.issue(a));
  await keychainSettled();
  const initial = snapshot();
  const incoming = server.issue(next);
  const save = () => accountPort(1).applyLogin(incoming);
  const cuts = await trace(save);
  const held = ({disk, vault}: Snapshot) => [disk.has(META), vault.has(PIN), vault.get(TOKEN)?.password ?? null, disk.get(LEDGER)?.includes(next.id)];
  const [was, is] = [initial.vault.get(TOKEN)!.password, incoming.refreshToken];
  expect(cuts.map(held)).toEqual([
    [true, true, was, false],
    [false, true, was, false],
    [false, false, was, false],
    [false, false, null, false],
    [false, false, is, false],
    [false, true, is, false],
    [true, true, is, false],
    [true, true, is, true],
  ]);
  for (let k = 1; k <= cuts.length; k++) {
    await restart(initial);
    await trace(save, k);
    // 무엇이 거절되든 앞사람의 토큰은 새 사람의 것과 함께 있지 않는다. 다 적지 못한 로그인은 기록이 없어 다음에 켤 때 서지 않는다.
    const [record, slip, token] = held(snapshot());
    expect(token === was).toBe(k === 3 || k === 4);
    if (token === was) expect(record).toBe(false);
    if (record) expect([slip, token]).toEqual([true, is]);
  }
  await restart(initial);
  const [drop, set] = [mmkv.delete.bind(mmkv), mmkv.set.bind(mmkv)];
  const remove = jest.spyOn(mmkv, 'delete').mockImplementation(key => key !== META && drop(key));
  const write = jest.spyOn(mmkv, 'set').mockImplementation((key, value) => (key === META ? mmkv : set(key, value)));
  try {
    save();
    await keychainSettled();
    expect(held(snapshot())).toEqual([true, false, null, false]);
  } finally {
    remove.mockRestore();
    write.mockRestore();
  }
});

it('기록만 사라지면 첫 칸만 비우고 다른 칸은 다시 켜도 유지한다', async () => {
  newPhone();
  setServerBase(BASE_URL);
  const server = accountServer([]);
  accountPort(1).applyLogin(server.issue(a));
  accountPort(2).applyLogin(server.issue(b));
  await keychainSettled();
  mmkv.delete(META);
  for (let i = 0; i < 2; i++) {
    await restart(snapshot());
    expect(accountPort(1).getPersistedSession()).toBeNull();
    expect(await openSlot(2)).toBe('ready');
  }
});

it('같은 사람의 재로그인과 갱신은 표와 기록을 지우지 않고 기록부터 적는다', async () => {
  newPhone();
  setServerBase(BASE_URL);
  const server = accountServer([]);
  accountPort(1).applyLogin(server.issue(a));
  await keychainSettled();
  const again = server.issue({...a, displayName: '새 이름'});
  const cuts = await trace(() => accountPort(1).applyLogin(again));
  expect(cuts.map(({disk, vault}) => [
    disk.get(META)?.includes(again.member.displayName), vault.has(PIN), vault.get(TOKEN)?.password === again.refreshToken,
  ])).toEqual([
    [true, true, false],
    [true, true, true],
    [true, true, true],
    [true, true, true],
  ]);
  const rotated = crypto.randomUUID();
  const rotation = await trace(() => accountPort(1).applyRotation(crypto.randomUUID(), rotated));
  expect(rotation.map(({vault}) => vault.get(TOKEN)?.password === rotated)).toEqual([false, true]);
});

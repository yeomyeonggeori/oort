import {execFileSync} from 'child_process';
import {readFileSync} from 'fs';
import {join} from 'path';
import {logout} from '@momo/core/lib/api';
import {renderHook} from '@testing-library/react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {closeAppRuns, openAppRuns, resetAppRunsForTest, sendUnsent, setAppRunsOn} from '../src/features/appRuns/appRuns';
import {useAppRunsServer} from '../src/features/appRuns/useAppRuns';
import {__setNonSecretStore, nonSecretStore} from '../src/storage/kv';
import {
  clearSession,
  getAccessToken,
  getPersistedSession,
  KEYCHAIN_SERVICE,
  keychainSettled,
  sessionPort,
} from '../src/storage/secureSession';
import {getServerBase, setServerBase} from '../src/storage/serverBase';
import {ledger} from './fixtures/appRunsLedger';
import {BASE_URL, keychainItems, mmkvStore, resetSession, SELF_ID, selfMember, signIn, WS_ID} from './testkit';

// 앱이 꺼진 횟수를 보내는 쪽 (#8174, ADR-0238 CR-2). 언제 보내도 되는지(알림 · 스위치 · 서버)는 `appRunsHome.test.tsx` 가 화면으로 잰다.

jest.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: (name: string) =>
    name === 'MomoAppRuns' ? jest.requireActual<{ledger: unknown}>('./fixtures/appRunsLedger').ledger : null,
}));

const OTHER_SERVER = 'https://other.example.com';
const SLOTS = 'momo.mobile.app-runs.servers.v1';
const slots = () => JSON.parse(mmkvStore.get(SLOTS) ?? '{}') as Record<string, string>;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type Answer = {status: number; retryAfter?: string} | 'cut';
let answers: Answer[];
let sent: {url: string; body: string; headers: Headers}[];
const batchOf = (at: number) => (JSON.parse(sent[at].body) as {batch: string}).batch;
const sessionsOf = (at: number) => (JSON.parse(sent[at].body) as {lines: {sessions: number}[]}).lines.reduce((all, line) => all + line.sessions, 0);

beforeEach(() => {
  jest.useFakeTimers({now: Date.parse('2026-12-24T12:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask']});
  resetSession();
  resetAppRunsForTest();
  ledger.reset();
  signIn(selfMember());
  openAppRuns();
  answers = [];
  sent = [];
  globalThis.fetch = jest.fn(async (url: string, init: {body?: string; headers: Headers}) => {
    if (!url.endsWith('/v1/app-runs')) return {status: 204, ok: true, headers: {get: () => null}, text: async () => ''};
    sent.push({url, body: init.body ?? '', headers: init.headers});
    const answer = answers.shift() ?? {status: 204};
    if (answer === 'cut') throw new TypeError('Network request failed');
    return {
      status: answer.status, ok: answer.status < 300, text: async () => '',
      headers: {get: (name: string) => (name === 'Retry-After' ? answer.retryAfter ?? null : null)},
    };
  }) as unknown as typeof fetch;
});
afterEach(() => jest.useRealTimers());

describe('보내는 본문', () => {
  it('ADR-0238 D3의 칸과 글자까지 같고, 서버 · 공간 · 사람 · 기기의 흔적이 없다', async () => {
    ledger.used(4, {endedUnknown: 1});
    await sendUnsent();
    expect(sent).toHaveLength(1);
    const batch = batchOf(0);
    expect(batch).toMatch(UUID_V4);
    expect(sent[0].body).toBe(
      `{"batch":"${batch}","lines":[{"day":"2026-12-24","surface":"ios","app_version":"0.1.52","build":"3120","sessions":4,"crashed":0,"ended_unknown":1,"screen_lost":0}]}`,
    );
    expect(sent[0].url).toBe(`${BASE_URL}/v1/app-runs`);
    const slot = ledger.slot!;
    for (const trace of [slot, WS_ID, SELF_ID, 'example.com']) expect(sent[0].body).not.toContain(trace);
    expect([...sent[0].headers.keys()].sort()).toEqual(['authorization', 'content-type']);
  });

  it('네이티브에는 서버 주소가 가지 않는다', () => {
    expect(ledger.slot).toMatch(/^[0-9a-f]{8}$/);
  });
});

describe('한 묶음씩', () => {
  it('보낼 것이 없으면 아무것도 보내지 않는다', async () => {
    await sendUnsent();
    expect(sent).toHaveLength(0);
  });

  it('204를 받은 뒤에만 다음 묶음을 만들고, 두 번 세지 않는다', async () => {
    for (let build = 1; build <= 20; build += 1) ledger.used(1, {build: String(build)});
    answers = [{status: 204}, {status: 500}];
    await sendUnsent();
    expect(sent).toHaveLength(2);
    expect(batchOf(0)).not.toBe(batchOf(1));
    expect([sessionsOf(0), sessionsOf(1)]).toEqual([14, 6]);
    await sendUnsent();
    expect(sent[2].body).toBe(sent[1].body);
    expect(ledger.unsent(ledger.slot!)).toBe('{"lines":[],"pending":null}');
  });

  it('보내기 전에 묶음을 적는다. 적지 못하면 보내지 않는다', async () => {
    ledger.used(1);
    let atSend: string | null = null;
    const real = globalThis.fetch;
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      atSend = ledger.unsent(ledger.slot!);
      return real(...args);
    }) as typeof fetch;
    await sendUnsent();
    expect(JSON.parse(atSend!)).toMatchObject({lines: [], pending: {batch: batchOf(0)}});

    ledger.used(1);
    const seal = jest.spyOn(ledger, 'seal').mockReturnValue(false);
    await sendUnsent();
    expect(sent).toHaveLength(1);
    seal.mockRestore();
  });

  it('동시에 둘을 보내지 않는다', async () => {
    ledger.used(1);
    await Promise.all([sendUnsent(), sendUnsent(), sendUnsent()]);
    expect(sent).toHaveLength(1);
  });
});

describe('같은 batch로 다시', () => {
  it.each<[string, Answer]>([
    ['429', {status: 429}], ['503', {status: 503}], ['끊김', 'cut'], ['401', {status: 401}], ['처음 보는 답', {status: 200}],
  ])('%s 뒤에는 같은 본문이 그대로 간다', async (_why, answer) => {
    ledger.used(3, {endedUnknown: 1});
    answers = [answer];
    await sendUnsent();
    // 그 사이에 끝난 몫은 이 묶음에 섞이지 않는다. 이미 받은 batch면 서버가 내용을 안 보기 때문이다.
    ledger.used(1);
    sessionPort.applyLogin({accessToken: 'b', refreshToken: 'r', realtimeWebSocketUrl: 'wss://x', member: selfMember()});
    await sendUnsent();
    expect(sent[1].body).toBe(sent[0].body);
    expect(sessionsOf(2)).toBe(1);
  });

  it('보내다 꺼졌으면, 다시 켠 앱이 남은 묶음을 그대로 보낸다', async () => {
    ledger.pending.set(ledger.slot!, {
      batch: '3f0e6a52-9a0b-4c7e-8d11-5b2f7c9e4a10',
      lines: [{day: '2026-12-23', appVersion: '0.1.52', build: '3120', sessions: 2, endedUnknown: 1}],
    });
    await sendUnsent();
    expect(batchOf(0)).toBe('3f0e6a52-9a0b-4c7e-8d11-5b2f7c9e4a10');
    expect(sessionsOf(0)).toBe(2);
  });

  it('서버가 말한 때까지는 앞에 와도 보내지 않는다', async () => {
    ledger.used(1);
    answers = [{status: 429, retryAfter: '3600'}];
    await sendUnsent();
    jest.setSystemTime(Date.now() + 3_599_000);
    await sendUnsent();
    expect(sent).toHaveLength(1);
    jest.setSystemTime(Date.now() + 1_000);
    await sendUnsent();
    expect(sent).toHaveLength(2);
    expect(sent[1].body).toBe(sent[0].body);
  });

  it('14일이 넘은 줄을 빼도 batch는 그대로다', async () => {
    ledger.used(5, {day: '2026-12-20'});
    ledger.used(1);
    answers = ['cut'];
    await sendUnsent();
    expect(sessionsOf(0)).toBe(6);
    jest.setSystemTime(Date.parse('2027-01-04T00:00:00Z'));
    await sendUnsent();
    expect(batchOf(1)).toBe(batchOf(0));
    expect(sessionsOf(1)).toBe(1);
  });
});

describe('버리는 답', () => {
  it('400이면 그 묶음을 버리고, 이번에는 더 보내지 않는다', async () => {
    for (let build = 1; build <= 15; build += 1) ledger.used(1, {build: String(build)});
    answers = [{status: 400}];
    expect(await sendUnsent()).toBe(true);
    expect(sent).toHaveLength(1);
    await sendUnsent();
    expect(sessionsOf(1)).toBe(1);
  });

  it('404면 받지 않는 서버라고 말한다', async () => {
    ledger.used(1);
    answers = [{status: 404}];
    expect(await sendUnsent()).toBe(false);
  });
});

describe('어느 서버의 몫인가', () => {
  it('만료된 채 다른 서버로 로그인하면 그 서버에는 제 몫만 가고, 앞 서버의 몫과 묶음과 주소는 폰에 남지 않는다', async () => {
    const first = ledger.slot!;
    ledger.used(1);
    answers = [{status: 503}];
    await sendUnsent();
    ledger.used(3);
    clearSession();
    closeAppRuns();
    expect(ledger.exists).toBe(true);
    signIn(selfMember(), OTHER_SERVER);
    openAppRuns();
    expect(ledger.unsent(first)).toBe('{"lines":[],"pending":null}');
    expect(slots()).toEqual({[OTHER_SERVER]: ledger.slot});
    ledger.used(2);
    await sendUnsent();
    expect(sent.slice(1).map(one => one.url)).toEqual([`${OTHER_SERVER}/v1/app-runs`]);
    expect(sessionsOf(1)).toBe(2);
  });

  it.each<[string, () => void]>([
    ['앱을 다시 켤 때', () => closeAppRuns()],
    ['같은 서버에 다시 로그인할 때', () => { signIn(selfMember()); openAppRuns(); }],
    ['다른 서버에 로그인할 때', () => { signIn(selfMember(), OTHER_SERVER); openAppRuns(); }],
  ])('로그아웃할 때 장부에 적지 못했으면 열쇠를 주소 없이 남겼다가, %s 다시 지운다', async (_when, next) => {
    const slot = ledger.slot!;
    ledger.used(3);
    ledger.writes = false;
    clearSession('signed-out');
    closeAppRuns();
    expect(slots()).toEqual({[slot]: slot});
    // 여전히 적지 못하면 그대로 남아 있다.
    next();
    expect(Object.keys(slots())).toContain(slot);
    expect(ledger.slot).not.toBe(slot);
    ledger.writes = true;
    next();
    expect(ledger.unsent(slot)).toBe('{"lines":[],"pending":null}');
    expect(JSON.stringify(slots())).not.toContain(slot);
  });

  it('한 서버의 공간 둘이면 한 번만 간다', async () => {
    ledger.used(3);
    clearSession();
    closeAppRuns();
    signIn(selfMember({id: 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb', workspaceId: '33333333-3333-4333-8333-333333333333'}));
    openAppRuns();
    await sendUnsent();
    await sendUnsent();
    expect(sent).toHaveLength(1);
    expect(sessionsOf(0)).toBe(3);
  });

  it('로그인 전에 센 것은 처음 로그인한 서버로 간다', async () => {
    clearSession();
    closeAppRuns();
    ledger.used(2);
    signIn(selfMember(), OTHER_SERVER);
    openAppRuns();
    await sendUnsent();
    expect(sent[0].url).toBe(`${OTHER_SERVER}/v1/app-runs`);
    expect(sessionsOf(0)).toBe(2);
  });

  it.each<[string, () => void]>([
    ['로그아웃', () => sessionPort.clearSession('signed-out')],
    ['서버 바꾸기', () => setServerBase(OTHER_SERVER)],
  ])('%s: 그 서버의 몫과 열쇠를 지우고, 날아가던 요청의 늦은 답은 아무것도 되살리지 않는다', async (_way, leave) => {
    const slot = ledger.slot!;
    ledger.used(3);
    let release: (() => void) | undefined;
    globalThis.fetch = jest.fn((url: string) =>
      new Promise(settle => {
        const answer = {status: 429, ok: false, headers: {get: () => null}, text: async () => ''};
        if (url.endsWith('/v1/app-runs')) release = () => settle(answer);
        else settle(answer);
      })) as unknown as typeof fetch;
    const flying = sendUnsent();
    await Promise.resolve();
    expect(release).toBeDefined();
    leave();
    expect(ledger.unsent(slot)).toBe('{"lines":[],"pending":null}');
    expect(mmkvStore.get(SLOTS)).toBe('{}');
    release!();
    await flying;
    expect(ledger.unsent(slot)).toBe('{"lines":[],"pending":null}');
  });

  it('만료는 로그아웃이 아니다: 몫이 남는다', () => {
    const slot = ledger.slot!;
    ledger.used(3);
    clearSession();
    closeAppRuns();
    expect(JSON.parse(ledger.unsent(slot)!)).toMatchObject({lines: [{sessions: 3}]});
  });
});

// 진짜 MMKV 의 `set` 은 파일을 늘리지 못하면 던진다(`HybridMMKV.cpp`). 저장 공간이 꽉 찬 폰에서 그렇다.
describe('폰의 저장 공간이 꽉 차 열쇠를 적지 못하면', () => {
  beforeEach(() => {
    const {getString, remove} = nonSecretStore();
    __setNonSecretStore({getString, remove, set: key => { throw new Error(`Failed to set value for key "${key}"!`); }});
  });
  afterEach(() => __setNonSecretStore(null));

  it('로그아웃은 끝까지 된다: 토큰도 키체인도 비고, 서버에 말하고, 셈도 지워진다', async () => {
    const slot = ledger.slot!;
    ledger.used(3);
    await keychainSettled();
    expect(keychainItems.has(KEYCHAIN_SERVICE)).toBe(true);
    await logout();
    await keychainSettled();
    expect([getAccessToken(), getPersistedSession(), keychainItems.size]).toEqual([null, null, 0]);
    expect((globalThis.fetch as jest.Mock).mock.calls.map(([url]: [string]) => url)).toContain(`${BASE_URL}/v1/auth/logout`);
    expect(ledger.unsent(slot)).toBe('{"lines":[],"pending":null}');
  });

  it('서버를 바꾸면 앞 서버의 로그인이 남지 않는다', async () => {
    setServerBase(OTHER_SERVER);
    await keychainSettled();
    expect(getServerBase()).toBe(OTHER_SERVER);
    expect([getAccessToken(), getPersistedSession(), keychainItems.size]).toEqual([null, null, 0]);
  });

  it('열쇠가 아직 없는 폰도 로그인한 화면이 뜬다. 아무도 모르는 열쇠로 세지는 않는다', () => {
    mmkvStore.delete(SLOTS);
    ledger.reset();
    expect(() => renderHook(() => useAppRunsServer('signedIn'))).not.toThrow();
    expect(ledger.slot).toBeNull();
  });

  it('열쇠가 있는 폰은 그대로 센다', () => {
    const slot = ledger.slot;
    closeAppRuns();
    openAppRuns();
    expect(ledger.slot).toBe(slot);
  });
});

it('셈을 지우다 무엇이 던져도 로그아웃은 토큰과 키체인을 비운다', async () => {
  const forget = jest.spyOn(ledger, 'forgetServer').mockImplementation(() => { throw new Error('native'); });
  await logout();
  await keychainSettled();
  forget.mockRestore();
  expect([getAccessToken(), getPersistedSession(), keychainItems.size]).toEqual([null, null, 0]);
});

describe('끄면', () => {
  it('파일도 열쇠도 없고, 날아가던 요청은 멈추고, 보내기가 0이다', async () => {
    ledger.used(3);
    answers = ['cut'];
    await sendUnsent();
    setAppRunsOn(false);
    expect(ledger.exists).toBe(false);
    expect(mmkvStore.has(SLOTS)).toBe(false);
    ledger.used(1);
    openAppRuns();
    await sendUnsent();
    expect(sent).toHaveLength(1);
    expect(ledger.exists).toBe(false);
  });

  it('다시 켜면 그때부터 센다', async () => {
    ledger.used(3);
    setAppRunsOn(false);
    setAppRunsOn(true);
    ledger.used(1);
    await sendUnsent();
    expect(sessionsOf(0)).toBe(1);
  });
});

describe('네이티브와의 약속', () => {
  const root = join(__dirname, '..');
  const read = (path: string) => readFileSync(join(root, path), 'utf8');

  it('Swift 부품이 화면 코드가 부르는 이름을 모두 갖는다', () => {
    const swift = read('modules/momo-app-runs-native/ios/MomoAppRunsNativeModule.swift');
    expect(swift).toContain('Name("MomoAppRuns")');
    const named = [...swift.matchAll(/(?:Function|Constant)\("(\w+)"\)/g)].map(match => match[1]).sort();
    expect(named).toEqual([
      'closeServer', 'counts', 'dropUnsent', 'forgetServer', 'isOn', 'keepPending', 'openServer', 'seal', 'setOn', 'unsent',
    ]);
  });

  it('React Native보다 먼저 켜고, 개발용 빌드는 세지 않는다', () => {
    const delegate = read('ios/MomoMobile/AppDelegate.swift');
    expect(delegate).toMatch(/#if DEBUG\s+MomoAppRuns\.install\(counts: false\)\s+#else\s+MomoAppRuns\.install\(counts: true\)\s+#endif/);
    expect(delegate.indexOf('MomoAppRuns.install')).toBeLessThan(delegate.indexOf('ExpoReactNativeFactory(delegate:'));
  });

  // UIKit 에 붙은 자리는 아래 sim-check 가 못 돌린다. 여기가 틀리면 홈으로 나가기만 해도 꺼진 수가 되거나, 푸시로 깨어난 것을 세거나, 아무것도 세지 않는다.
  it('앞에 오면 시작하고, 뒤로 가거나 끝나면 끝낸다. 사람이 연 것이 아니면 시작하지 않고, 앞에 못 온 것은 10초 뒤 거둔다', () => {
    const swift = read('modules/momo-app-runs-native/ios/MomoAppRuns.swift')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/\s+/g, ' ');
    expect(swift).toContain('guard ledger == nil, counts || ProcessInfo.processInfo.arguments.contains("-momoAppRuns"),');
    expect(swift).toContain('forName: UIApplication.willEnterForegroundNotification, object: nil, queue: nil) { _ in arrived = true ledger.begin() }');
    expect(swift).toContain('for leaving in [UIApplication.didEnterBackgroundNotification, UIApplication.willTerminateNotification] { center.addObserver(forName: leaving, object: nil, queue: nil) { _ in ledger.end() } }');
    expect(swift).toContain('guard isLaunchedToFront() else { return } ledger.begin() DispatchQueue.main.asyncAfter(deadline: .now() + 10) { if !arrived { ledger.cancel() } }');
    expect(swift).toContain('return read == KERN_SUCCESS && policy.role == TASK_FOREGROUND_APPLICATION }');
    // 알림 센터를 잠깐 내린 것(비활성)은 끝이 아니다.
    expect(swift).not.toMatch(/ResignActive|didBecomeActive/);
    expect(swift.match(/ledger\.\w+\(/g)).toEqual(['ledger.begin(', 'ledger.end(', 'ledger.begin(', 'ledger.cancel(']);
  });

  it('매니페스트에서 사용·충돌 집계만 사람과 연결하지 않고 모든 항목을 앱 기능에만 쓴다', () => {
    const plist = read('ios/MomoMobile/PrivacyInfo.xcprivacy');
    const block = plist.slice(plist.indexOf('NSPrivacyCollectedDataTypes</key>'), plist.indexOf('NSPrivacyTracking</key>'));
    const counts = ['CrashData', 'ProductInteraction'];
    const linked = [
      'EmailAddress', 'Name', 'UserID', 'OtherUserContent',
      'PhotosorVideos', 'DeviceID', 'CustomerSupport', 'EmailsOrTextMessages',
    ];
    const entries = [...block.matchAll(/<dict>([\s\S]*?)<\/dict>/g)].map(match => match[1]);
    expect(entries).toHaveLength(counts.length + linked.length);
    for (const type of [...counts, ...linked]) {
      const entry = entries.find(row => row.includes(`<string>NSPrivacyCollectedDataType${type}</string>`));
      expect(entry).toContain('NSPrivacyCollectedDataTypeLinked</key>');
      expect(entry?.replace(/\s/g, '')).toContain(
        `NSPrivacyCollectedDataTypeLinked</key><${linked.includes(type) ? 'true' : 'false'}/>`,
      );
      expect(entry).toMatch(/NSPrivacyCollectedDataTypeTracking<\/key>\s*<false\/>/);
      expect(entry?.match(/NSPrivacyCollectedDataTypePurpose\w+(?=<\/string>)/g))
        .toEqual(['NSPrivacyCollectedDataTypePurposeAppFunctionality']);
    }
  });
});

// 세는 규칙(2초 · 남은 표지 · 서버 가르기 · 묶음 · 끄기)은 진짜 Swift 를 컴파일해 돌린다. macOS 가 아니면(리눅스 CI) 건너뛴다.
(process.platform === 'darwin' ? describe : describe.skip)('네이티브 장부 (macOS 에서 컴파일해 실행)', () => {
  it('sim-check 가 PASS 한다', () => {
    let output = '';
    try {
      output = execFileSync('bash', [join(__dirname, '../modules/momo-app-runs-native/sim-check/run.sh')], {encoding: 'utf8', stdio: 'pipe', timeout: 150_000});
    } catch (failure) {
      const {stdout = '', stderr = ''} = failure as {stdout?: string; stderr?: string};
      throw new Error(`sim-check failed:\n${stdout}\n${stderr}`);
    }
    expect(output).toMatch(/^PASS$/m);
    // 크게 줄었다면 누군가 검사를 지운 것이다.
    expect((output.match(/^ok:/gm) ?? []).length).toBeGreaterThanOrEqual(80);
  }, 180_000);
});

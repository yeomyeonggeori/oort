import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, render, renderHook} from '@testing-library/react-native';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import React from 'react';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {channelDraftKey, saveDraft} from '../src/features/conversation/drafts';
import {SessionProvider, useAuthGate, useSession} from '../src/session/useSession';
import {__setNonSecretStore, nonSecretStore, NON_SECRET_KEYS, rewriteNonSecretStore} from '../src/storage/kv';
import {createMobileRememberedLogin} from '../src/storage/rememberedLogin';
import {__resetSessionStore, accountPort, goToSlot, keychainSettled, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';

// =============================================================================
// 서버의 답을 기기에 두는 자리 (#4253, `modules/momo-answer-store-native`).
//
// 규칙은 하나다: 서버가 얼마 동안 두어도 된다고 말한 GET 의 답만 둔다. 그 규칙과 지우기는 네이티브의 일이라 컴파일해 돌리는
// `sim-check` 가 재고(아래, macOS), 여기서는 그 자리가 **첫 요청보다 먼저** 서는지와 **세션이 끝나는 자리마다** 비우는지를 본다.
// =============================================================================

const mockForget = jest.fn();
jest.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: (name: string) => (name === 'MomoAnswerStore' ? {forget: () => mockForget()} : null),
}));

const APP_ROOT = join(__dirname, '..');
const member = {
  id: '11111111-1111-4111-8111-111111111111',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  kind: 'human' as const,
  displayName: '김도현',
  handle: 'dohyeon',
};
const LOGIN_BODY = {
  accessToken: 'access-token-1',
  refreshToken: 'refresh-token-1',
  realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
  member,
};
const realFetch = globalThis.fetch;

beforeEach(async () => {
  const kept = new Map<string, string>();
  __setNonSecretStore({
    getString: key => kept.get(key),
    set: (key, value) => void kept.set(key, String(value)),
    remove: key => kept.delete(key),
  });
  __resetSessionStore();
  __resetServerBaseCache();
  setServerBase('https://api.example.com');
  await keychainSettled();
  globalThis.fetch = jest.fn(async () => new Response('{}', {status: 200})) as unknown as typeof fetch;
  mockForget.mockReset();
});
afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
  __setNonSecretStore(null);
});

describe('세션이 끝나는 자리마다 비운다', () => {
  function signedIn() {
    let signOut = () => {};
    function Probe() {
      signOut = useSession().signOut;
      return null;
    }
    const view = render(
      <QueryClientProvider client={new QueryClient()}>
        <SessionProvider member={member as never}>
          <Probe />
        </SessionProvider>
      </QueryClientProvider>,
    );
    return {signOut: () => signOut(), unmount: view.unmount};
  }

  it('로그아웃하면 곧바로', () => {
    sessionPort.applyLogin(LOGIN_BODY);
    const session = signedIn();
    expect(mockForget).not.toHaveBeenCalled();
    act(() => session.signOut());
    expect(mockForget).toHaveBeenCalled();
  });

  it('로그아웃을 거치지 않고 세션 화면이 내려갈 때도(계정이 바뀜 · 만료)', () => {
    sessionPort.applyLogin(LOGIN_BODY);
    const session = signedIn();
    session.unmount();
    expect(mockForget).toHaveBeenCalledTimes(1);
  });

  it('로그인 화면에 서 있을 때도, 그리고 로그인해 있는 동안은 부르지 않는다', async () => {
    const wrapper = ({children}: {children: React.ReactNode}) => (
      <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
    );
    sessionPort.applyLogin(LOGIN_BODY);
    renderHook(() => useAuthGate(), {wrapper});
    await act(async () => {});
    expect(mockForget).not.toHaveBeenCalled();
    act(() => sessionPort.markAuthExpired());
    expect(mockForget).toHaveBeenCalledTimes(1);
  });
});

/**
 * 파일에 덧붙여 적는 저장소(MMKV)의 모형: 자리가 모자랄 때만 파일을 늘리며 남은 값을 앞으로 모으고, 늘릴 자리가 없으면 아무것도 바꾸지 않고 던진다.
 * 파일을 깨끗하게 하는 일은 이 저장소에 맡기지 않는다.
 */
function appendingStore() {
  const PAGE = 16 * 1024;
  let file = '\0'.repeat(PAGE);
  let end = 0;
  let most = Infinity;
  const values = new Map<string, string>();
  const gather = () => {
    const left = [...values].map(([key, value]) => `${key}=${value};`).join('');
    file = left + file.slice(left.length);
    end = left.length;
  };
  const append = (text: string) => {
    if (end + text.length >= file.length) {
      const needed = [...values].join('').length + text.length;
      let size = file.length;
      while (size <= 2 * needed) size *= 2;
      if (size > most) throw new Error('Failed to set value!');
      file = file.padEnd(size, '\0');
      gather();
    }
    file = file.slice(0, end) + text + file.slice(end + text.length);
    end += text.length;
  };
  return {
    file: () => file,
    /** 파일이 이보다 커질 수 없다: 기기에 빈자리가 없다. */
    limit: (size: number) => {
      most = size;
    },
    getString: (key: string) => values.get(key),
    set: (key: string, value: string) => {
      append(`${key}=${value};`);
      values.set(key, value);
    },
    remove: (key: string) => {
      if (!values.has(key)) return false;
      append(`${key};`);
      return values.delete(key);
    },
    keys: () => [...values.keys()],
    get byteSize() {
      return end;
    },
    trim: () => {
      if (file.length === PAGE) return;
      gather();
      let size = file.length;
      while (size > PAGE && size > 2 * end) size /= 2;
      file = file.slice(0, size);
    },
  };
}

describe('기기의 작은 저장소도 세션이 끝나면 지운 값을 파일에 남기지 않는다', () => {
  it.each([['짧은 값', 1], ['첫 장보다 긴 값', 3000]])('%s', (_what, times) => {
    const kept = appendingStore();
    __setNonSecretStore(kept);
    kept.set(NON_SECRET_KEYS.composerDrafts, '쓰다 만 글 '.repeat(times));
    kept.set(NON_SECRET_KEYS.appearance, '{"scheme":"dark"}');
    kept.remove(NON_SECRET_KEYS.composerDrafts);
    rewriteNonSecretStore();
    expect(kept.file()).not.toContain('쓰다 만 글');
    expect(kept.keys()).toEqual([NON_SECRET_KEYS.appearance]);
    expect(nonSecretStore().getString(NON_SECRET_KEYS.appearance)).toBe('{"scheme":"dark"}');
  });

  it('기기에 빈자리가 없어도 던지지 않고 남길 값을 그대로 둔다. 자리가 나면 그때 새로 쓴다', () => {
    const kept = appendingStore();
    __setNonSecretStore(kept);
    kept.set(NON_SECRET_KEYS.serverBase, 'https://api.example.com');
    kept.set(NON_SECRET_KEYS.rememberedLogin, 'dohyeon@example.com');
    kept.set(NON_SECRET_KEYS.composerDrafts, '쓰다 만 글');
    kept.remove(NON_SECRET_KEYS.composerDrafts);
    kept.limit(kept.file().length);
    expect(() => rewriteNonSecretStore()).not.toThrow();
    expect(kept.getString(NON_SECRET_KEYS.serverBase)).toBe('https://api.example.com');
    expect(kept.getString(NON_SECRET_KEYS.rememberedLogin)).toBe('dohyeon@example.com');
    kept.limit(Infinity);
    rewriteNonSecretStore();
    expect(kept.file()).not.toContain('쓰다 만 글');
    expect(kept.keys()).toEqual([NON_SECRET_KEYS.serverBase, NON_SECRET_KEYS.rememberedLogin]);
  });

  it('로그인 화면으로 돌아올 때, 지울 것을 다 지운 뒤에 새로 쓴다', async () => {
    const kept = appendingStore();
    __setNonSecretStore(kept);
    sessionPort.applyLogin(LOGIN_BODY);
    renderHook(() => useAuthGate());
    await act(async () => {});
    kept.set(NON_SECRET_KEYS.expressionShelf, '그 팀의 이모티콘');
    act(() => sessionPort.markAuthExpired());
    expect(kept.file()).not.toContain('그 팀의 이모티콘');
  });

  it('만료를 알린 뒤에 세션을 지울 때도 새로 쓴다 — 거절된 복원', async () => {
    const kept = appendingStore();
    __setNonSecretStore(kept);
    sessionPort.applyLogin(LOGIN_BODY);
    renderHook(() => useAuthGate());
    await act(async () => {});
    act(() => sessionPort.markAuthExpired());
    expect(kept.file()).toContain(member.displayName);
    act(() => sessionPort.clearSession());
    expect(kept.file()).not.toContain(member.displayName);
  });

  it('보고 있지 않은 계정의 로그인이 끝나도, 그 사람의 이름은 파일에 남지 않는다 (#4289)', async () => {
    const kept = appendingStore();
    __setNonSecretStore(kept);
    sessionPort.applyLogin(LOGIN_BODY);
    await keychainSettled();
    goToSlot(2);
    const other = {...member, id: '44444444-4444-4444-8444-444444444444', workspaceId: '55555555-5555-4555-8555-555555555555', displayName: '이서연'};
    sessionPort.applyLogin({...LOGIN_BODY, member: other});
    await keychainSettled();
    expect(kept.file()).toContain(member.displayName);
    accountPort(1).clearSession();
    expect(kept.file()).toContain('이서연');
    expect(kept.file()).not.toContain(member.displayName);
  });

  it('만료된 사람 뒤에 다른 사람이 들어오면, 앞 사람의 글과 이름이 파일에 남지 않는다', async () => {
    const kept = appendingStore();
    __setNonSecretStore(kept);
    sessionPort.applyLogin(LOGIN_BODY);
    saveDraft(channelDraftKey('ch'), '쓰다 만 글');
    sessionPort.markAuthExpired();
    const next = {...member, id: '33333333-3333-4333-8333-333333333333', displayName: '이서연', handle: 'seoyeon'};
    sessionPort.applyLogin({...LOGIN_BODY, member: next});
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SessionProvider member={next as never}>{null}</SessionProvider>
      </QueryClientProvider>,
    );
    // 새 사람의 이름은 그 사람의 비밀을 적은 뒤에 적힌다. 앞 사람의 것은 그 전에 이미 없다.
    const gone = () => {
      expect(kept.file()).not.toContain('쓰다 만 글');
      expect(kept.file()).not.toContain(member.displayName);
    };
    gone();
    await act(async () => keychainSettled());
    expect(kept.file()).toContain('이서연');
    gone();
  });
});

it('기억한 이메일이 다른 사람의 것으로 바뀌거나 꺼지면, 앞의 이메일이 파일에 남지 않는다', () => {
  const kept = appendingStore();
  __setNonSecretStore(kept);
  const remembered = createMobileRememberedLogin();
  remembered.remember('https://api.example.com', 'dohyeon@example.com');
  remembered.remember('https://api.example.com', 'seoyeon@example.com');
  expect(kept.file()).toContain('seoyeon@example.com');
  expect(kept.file()).not.toContain('dohyeon@example.com');
  remembered.setEnabled(false);
  expect(kept.file()).not.toContain('seoyeon@example.com');
});

/** 주석을 뺀 소스에서 `from` 뒤 첫 중괄호 묶음. */
function bodyOf(path: string, from: string): string {
  const code = readFileSync(join(APP_ROOT, path), 'utf8').replace(/\/\/.*$/gm, '');
  const start = code.indexOf('{', code.indexOf(from));
  let depth = 0;
  for (let at = start; at < code.length; at += 1) {
    if (code[at] === '{') depth += 1;
    if (code[at] === '}') depth -= 1;
    if (depth === 0) return code.slice(start, at);
  }
  throw new Error(`no ${from} in ${path}`);
}

// `sim-check` 가 돌리지 못하는 자리다.
describe('네이티브와의 약속', () => {
  const MODULE = 'modules/momo-answer-store-native/ios';

  it('쓰지 않게 된 자리는 앱이 켜질 때와 알림이 올 때 지운다', () => {
    expect(bodyOf(`${MODULE}/MomoAnswerStore.swift`, 'static func install()')).toContain('MomoFormerAnswers.remove()');
    expect(bodyOf('ios/NotificationService/NotificationService.swift', 'didReceive(')).toContain('MomoFormerAnswers.remove()');
  });

  it('임시 폴더는 앱이 켜질 때와 세션이 끝날 때 비운다', () => {
    const empty = 'MomoPassingFiles.remove(in: FileManager.default.temporaryDirectory)';
    expect(bodyOf('ios/MomoMobile/AppDelegate.swift', 'didFinishLaunchingWithOptions launchOptions')).toContain(empty);
    expect(bodyOf(`${MODULE}/MomoAnswerStoreNativeModule.swift`, 'Function("forget")')).toContain(empty);
  });

  it('JS 가 찾는 이름이 Swift 부품의 이름이다', () => {
    const [, asked] = /requireOptionalNativeModule<.*>\('(\w+)'\)/.exec(readFileSync(join(APP_ROOT, 'src/storage/answerStore.ts'), 'utf8'))!;
    expect(bodyOf(`${MODULE}/MomoAnswerStoreNativeModule.swift`, 'func definition()')).toContain(`Name("${asked}")`);
  });
});

it('앱이 켜질 때 가장 먼저 선다 — 다른 무엇이 서버에 묻기 전에', () => {
  const launch = readFileSync(join(APP_ROOT, 'ios/MomoMobile/AppDelegate.swift'), 'utf8')
    .replace(/^\s*\/\/.*$/gm, '')
    .split('didFinishLaunchingWithOptions launchOptions')[1]!
    .split('{')[1]!;
  expect(launch.trim().split('\n')[0]).toBe('MomoAnswerStore.install()');
});

(process.platform === 'darwin' ? it : it.skip)('sim-check 가 PASS 한다 — 머리글마다 남는 것, 떠난 뒤, 옛 자리', () => {
  let output = '';
  try {
    output = execFileSync('bash', [join(APP_ROOT, 'modules/momo-answer-store-native/sim-check/run.sh')], {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 150_000,
    });
  } catch (failure) {
    const {stdout = '', stderr = ''} = failure as {stdout?: string; stderr?: string};
    throw new Error(`sim-check failed:\n${stdout}\n${stderr}`);
  }
  expect(output).toContain('PASS momo-answer-store-native sim-check');
  expect(output).not.toMatch(/^FAIL:/m);
}, 180_000);

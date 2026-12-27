import {inviteCardText} from '@momo/core/features/settings/model';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import type {Member, MembershipRole, RosterMember} from '@momo/core/lib/api';
import {encodeQr} from '@momo/core/lib/qr';
import {onlineManager, QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, configure, fireEvent, render, screen, waitFor, within} from '@testing-library/react-native';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import {
  AccessibilityInfo,
  AppState,
  Dimensions,
  PixelRatio,
  Share,
  StyleSheet,
  type AppStateStatus,
} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {FixedScheme} from '../src/design/theme';
import {lightPalette} from '../src/design/tokens';
import {qrRuns} from '../src/features/invite/InviteQrCode';
import {InviteMemberPage} from '../src/features/invite/InviteMemberPage';
import {SettingsPage} from '../src/features/profile/SettingsPage';
import {createMobileLocaleController} from '../src/i18n/controller';
import {MobileLocaleProvider} from '../src/i18n/LocaleProvider';
import {resetShareSheetForTest} from '../src/lib/shareSheet';
import {__resetSessionStore, keychainSettled, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';

// =============================================================================
// 폰의 「멤버 초대」 (ADR-0243 D10 · D11 · D13, #4253).
//
// 서버만 가짜다: 무엇을 보냈는지는 나간 요청에서, 무엇을 건네는지는 클립보드 · 공유 시트 · 화면에 그려진 QR에서 읽는다. QR은 그려진 토막을
// 다시 칸으로 풀어 코어가 만든 것과 한 칸씩 견준다. 카메라가 그것을 읽는지는 여기서 모른다(시뮬레이터의 화면을 Vision 으로 읽었다).
// =============================================================================

// 첫 시험이 첫 그리기까지 치른다. 짐이 큰 CI 기계에서 기본 1초 안에 이름이 안 떠서 붉었다(이 맥에서는 0.17초). 기다림의 상한만 넓힌다.
configure({asyncUtilTimeout: 10_000});
jest.setTimeout(30_000);

const WS = '22222222-2222-4222-8222-222222222222';
const SELF_ID = '11111111-1111-4111-8111-111111111111';
const CODE = 'SAMPLE-CODE-SAMPLE-CODE-SAMPLE01';
const APP = 'https://api.example.com';
const PUBLIC = 'https://team.example.com';
/** 2027-01-02 09:00 KST. */
const EXPIRES = Date.UTC(2027, 0, 2);

const SELF: Member = {
  id: SELF_ID,
  workspaceId: WS,
  kind: 'human',
  displayName: '옛 이름',
  handle: 'jihu',
};

const clipboard = jest.requireMock('expo-clipboard') as {__box: {value: string | null}};
// 복사 실패는 복사 길(`copyText`)의 답으로 흉내 낸다. 보통 때는 진짜 구현이다.
const mockCopy = {refused: false};
jest.mock('../src/features/conversation/copy', () => {
  const actual = jest.requireActual('../src/features/conversation/copy');
  return {...actual, copyText: async (text: string) => !mockCopy.refused && actual.copyText(text)};
});
const mmkvStore = (jest.requireMock('react-native-mmkv') as {__store: Map<string, string>}).__store;
const keychainItems = (
  jest.requireMock('react-native-keychain') as {__items: Map<string, {password: string}>}
).__items;

const appListeners = new Set<(next: AppStateStatus) => void>();
/** 앱이 앞으로 오거나 뒤로 간다. */
const appIs = (next: AppStateStatus) => {
  AppState.currentState = next;
  act(() => appListeners.forEach(listener => listener(next)));
};

/** 글자 배율. 제스트의 기본 창은 2 라서 보통 크기를 보려면 1 을 직접 고른다. */
const BASE_WINDOW = Dimensions.get('window');
const typeScale = (fontScale: number) => {
  const window = {...BASE_WINDOW, fontScale};
  Dimensions.set({window, screen: window});
};

let client: QueryClient;
let fetchMock: jest.Mock;
/** `POST …/invites` 의 답. 시험마다 바꾼다. */
let reply: () => Promise<unknown>;
const sent: Array<{role: string; maxUses: number; expiresAtMs?: number; locale?: string; timeZone?: string}> = [];

const json = (status: number, body: unknown) => ({
  ok: status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
  headers: {get: () => 'application/json'},
});

/** 서버의 답: 요청한 역할과 사람 수를 그대로 받아 적는다. */
const created = (over: Record<string, unknown> = {}) => async () => {
  const input = sent[sent.length - 1];
  return json(201, {
    code: CODE,
    invite: {
      id: '00000000-0000-7000-8000-000000000901',
      workspaceId: WS,
      codePreview: 'SAMPLE',
      role: input.role,
      maxUses: input.maxUses,
      usedCount: 0,
      expiresAtMs: EXPIRES,
      createdBy: SELF_ID,
      createdAtMs: 0,
      updatedAtMs: 0,
    },
    ...over,
  });
};
const page = created({joinPage: true, publicBaseUrl: PUBLIC});
const refused = (status: number, code?: string) => async () =>
  json(status, {error: {code, message: 'english for the log'}});

beforeEach(() => {
  typeScale(1);
  mmkvStore.clear();
  keychainItems.clear();
  clipboard.__box.value = null;
  AppState.currentState = 'active';
  jest.spyOn(AppState, 'addEventListener').mockImplementation(((
    _type: string,
    listener: (next: AppStateStatus) => void,
  ) => {
    appListeners.add(listener);
    return {remove: () => appListeners.delete(listener)};
  }) as unknown as typeof AppState.addEventListener);
  sent.length = 0;
  reply = page;
  resetShareSheetForTest();
  __resetSessionStore();
  __resetServerBaseCache();
  setServerBase(APP);
  sessionPort.applyLogin({
    accessToken: 'access-token-1',
    refreshToken: 'refresh-token-1',
    realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
    member: SELF,
  });
  fetchMock = jest.fn(async (url: string, init?: {method?: string; body?: string}) => {
    if (init?.method === 'POST' && url === `${APP}/v1/workspaces/${WS}/invites`) {
      sent.push(JSON.parse(init.body ?? '{}'));
      return reply();
    }
    if (url === `${APP}/v1/workspaces/${WS}`) {
      return json(200, {workspace: {id: WS, slug: 'morning', name: '아침상자', updatedAtMs: 1}});
    }
    return json(404, {error: {message: 'not here'}});
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  client = new QueryClient({defaultOptions: {queries: {retry: false}, mutations: {retry: false}}});
});

afterEach(() => {
  cleanup();
  client.clear();
  onlineManager.setOnline(true);
  typeScale(BASE_WINDOW.fontScale);
  mockCopy.refused = false;
  jest.restoreAllMocks();
});

const directoryOf = (role: MembershipRole) =>
  makeDirectory([
    {...SELF, displayName: '한지후', status: 'active', role} as unknown as RosterMember,
  ]);

const locale = (language: string, timeZone = 'Asia/Seoul') => () =>
  createMobileLocaleController({
    port: {
      readPreference: () => 'system',
      writePreference: () => {},
      readDevice: () => ({languages: [language], timeZone}),
    },
  });

const tree = (role: MembershipRole, language: string, dark: boolean, timeZone?: string) => {
  const body = (
    <InviteMemberPage
      workspaceId={WS}
      member={SELF}
      directory={directoryOf(role)}
      onBack={() => {}}
    />
  );
  return (
    <MobileLocaleProvider createController={locale(language, timeZone)}>
      <QueryClientProvider client={client}>
        {dark ? <FixedScheme scheme="dark">{body}</FixedScheme> : body}
      </QueryClientProvider>
    </MobileLocaleProvider>
  );
};

async function open(role: MembershipRole = 'owner', language = 'ko-KR', dark = false, timeZone?: string) {
  const view = render(tree(role, language, dark, timeZone));
  await screen.findByText('아침상자');
  return view;
}

const create = async () => {
  fireEvent.press(screen.getByTestId('invite-create'));
  await screen.findByTestId('invite-qr');
};

type ReactTestInstance = ReturnType<typeof screen.getByTestId>;
type Box = {left: number; top: number; width: number; height: number};
const boxOf = (node: ReactTestInstance) => StyleSheet.flatten(node.props.style) as Box;
/** 감싼 컴포넌트를 지나 실제로 그려지는 뷰까지. */
const drawn = (node: ReactTestInstance | string): ReactTestInstance =>
  typeof node === 'string' || typeof node.type === 'string'
    ? (node as ReactTestInstance)
    : drawn(node.children[0]);
/** QR의 칸들이 놓인 상자. */
const qrBox = () => drawn(screen.getByTestId('invite-qr').children[0]);

/** 화면에 그려진 토막을 다시 칸으로 푼다. */
function drawnModules(): string[] {
  const runs = qrBox().children.map((child: ReactTestInstance | string) => boxOf(drawn(child)));
  const unit = runs[0].height;
  const size = Math.round(boxOf(qrBox()).width / unit);
  const rows = Array.from({length: size}, () => Array<string>(size).fill('0'));
  for (const run of runs) {
    const [x, y, width] = [run.left / unit, run.top / unit, run.width / unit].map(Math.round);
    for (let at = x; at < x + width; at += 1) rows[y][at] = '1';
  }
  return rows.map(row => row.join(''));
}
const modulesOf = (link: string) =>
  encodeQr(link).modules.map(row => row.map(dark => (dark ? '1' : '0')).join(''));

describe('만들기', () => {
  it('장을 연 것만으로는 초대가 생기지 않는다. 누르면 한 명 · 7일짜리를 지금 언어와 시간대로 하나 만든다', async () => {
    await open();
    expect(screen.getByTestId('invite-terms')).toHaveTextContent('한 명이 7일 안에 들어올 수 있어요.');
    expect(sent).toEqual([]);
    const before = Date.now();
    await create();
    expect(sent).toHaveLength(1);
    const {expiresAtMs, ...rest} = sent[0];
    expect(rest).toEqual({role: 'member', maxUses: 1, locale: 'ko-KR', timeZone: 'Asia/Seoul'});
    expect(expiresAtMs).toBeGreaterThanOrEqual(before + 7 * 86_400_000);
    expect(expiresAtMs).toBeLessThanOrEqual(Date.now() + 7 * 86_400_000);
  });

  it('두 번 눌러도 하나다', async () => {
    await open();
    const button = screen.getByTestId('invite-create');
    // 단추가 잠긴 모습으로 다시 그려지기 전에 두 번 눌린 때.
    act(() => {
      fireEvent.press(button);
      fireEvent.press(button);
    });
    await screen.findByTestId('invite-qr');
    expect(sent).toHaveLength(1);
  });

  it('관리자를 골라 둔 사이 소유자가 아니게 되면 멤버 초대를 만든다', async () => {
    const view = await open('owner');
    fireEvent.press(screen.getByTestId('invite-role-admin'));
    view.rerender(tree('admin', 'ko-KR', false));
    expect(screen.queryByTestId('invite-roles')).toBeNull();
    await create();
    expect(sent[0].role).toBe('member');
  });

  it('역할은 소유자만 고른다. 관리자 초대는 한 명이고 기한은 서버가 센다', async () => {
    await open('owner');
    expect(screen.getByTestId('invite-role-member').props.accessibilityState).toEqual({selected: true});
    fireEvent.press(screen.getByTestId('invite-role-admin'));
    await create();
    expect(sent).toEqual([{role: 'admin', maxUses: 1, locale: 'ko-KR', timeZone: 'Asia/Seoul'}]);
  });

  it('관리자에게는 고를 역할이 없다', async () => {
    await open('admin');
    expect(screen.queryByTestId('invite-roles')).toBeNull();
    expect(screen.queryByTestId('invite-role-admin')).toBeNull();
    await create();
    expect(sent[0].role).toBe('member');
  });

  it.each([
    ['소유자가 아님', 403, 'invite_owner_required', '관리자 초대는 소유자만 만들 수 있어요.'],
    ['운영자가 아님', 403, undefined, '소유자나 관리자만'],
    ['까닭 모를 실패', 500, undefined, '초대 링크를 만들지 못했어요. 잠시 뒤 다시 해 주세요.'],
  ])('거절되면(%s) 까닭을 보이고 읽어 주며, 다시 누를 수 있다', async (_label, status, code, sentence) => {
    const say = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    reply = refused(status, code);
    await open();
    fireEvent.press(screen.getByTestId('invite-create'));
    const banner = await screen.findByTestId('invite-failure');
    expect(banner).toHaveTextContent(new RegExp(sentence));
    expect(banner).not.toHaveTextContent(/english/);
    expect(say).toHaveBeenLastCalledWith(expect.stringContaining(sentence));
    reply = page;
    await create();
    expect(sent).toHaveLength(2);
  });

  it('오프라인이면 누를 수 없고, 연결이 돌아와도 스스로 만들지 않는다', async () => {
    await open();
    act(() => onlineManager.setOnline(false));
    expect(screen.getByTestId('invite-offline')).toBeTruthy();
    fireEvent.press(screen.getByTestId('invite-create'));
    await act(async () => onlineManager.setOnline(true));
    expect(sent).toEqual([]);
    expect(screen.queryByTestId('invite-offline')).toBeNull();
  });
});

describe('건네기', () => {
  it('페이지를 그리는 서버: QR · 복사 · 공유가 모두 같은 주소다', async () => {
    const share = jest.spyOn(Share, 'share').mockResolvedValue({action: 'dismissedAction'} as never);
    await open();
    await create();
    const link = `${PUBLIC}/join?code=${CODE}`;
    expect(drawnModules()).toEqual(modulesOf(link));
    expect(screen.getByTestId('invite-limit')).toHaveTextContent('한 명만 · 1월 2일까지');
    expect(screen.getByText('폰 카메라로 찍어 주세요')).toBeTruthy();
    expect(screen.getByText('이 QR을 아는 사람은 참여할 수 있어요')).toBeTruthy();

    expect(screen.getByTestId('invite-copy')).toHaveTextContent('링크 복사');
    await act(async () => fireEvent.press(screen.getByTestId('invite-copy')));
    expect(clipboard.__box.value).toBe(link);
    expect(screen.getByTestId('invite-copy')).toHaveTextContent('복사했어요');
    fireEvent.press(screen.getByTestId('invite-share'));
    expect(share.mock.calls).toEqual([[{message: `아침상자에 초대해요\n${link}`}]]);
  });

  it('복사했다고 읽어 주고, 복사하지 못하면 띠와 낭독으로 그렇게 말한다', async () => {
    const say = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    await open();
    await create();
    const press = () => act(async () => fireEvent.press(screen.getByTestId('invite-copy')));
    await press();
    expect(say).toHaveBeenLastCalledWith('복사했어요');
    expect(screen.queryByTestId('invite-copy-failed')).toBeNull();

    mockCopy.refused = true;
    await press();
    expect(say).toHaveBeenLastCalledWith('복사하지 못했어요');
    expect(screen.getByTestId('invite-copy-failed')).toHaveTextContent(/복사하지 못했어요/);
    expect(screen.getByTestId('invite-copy')).toHaveTextContent('링크 복사');
  });

  // 서울과 UTC에서는 1월 2일인 때가 이 사람의 시간대에서는 아직 1월 1일이다.
  it('날짜는 만든 사람의 시간대의 날이고, 카드와 그 위의 줄이 같은 날을 말한다', async () => {
    await open('owner', 'ko-KR', false, 'America/Los_Angeles');
    await create();
    expect(sent[0].timeZone).toBe('America/Los_Angeles');
    expect(screen.getByTestId('invite-limit')).toHaveTextContent('한 명만 · 1월 1일까지');
    expect(screen.getByTestId('invite-card-preview')).toHaveTextContent(/1월 1일/);
  });

  it('받는 사람이 볼 카드: 명부의 내 이름 · 날짜 · 한 명, 한국어 그림, 서버 이름', async () => {
    await open();
    await create();
    const card = screen.getByTestId('invite-card-preview');
    expect(card).toHaveTextContent(/아침상자에 초대해요/);
    expect(card).toHaveTextContent(/한지후/);
    expect(card).toHaveTextContent(/1월 2일/);
    expect(card).toHaveTextContent(/team\.example\.com/);
    expect(card).not.toHaveTextContent(/옛 이름/);
    expect(screen.getByTestId('invite-card-picture').props.source).toEqual(
      require('../src/features/invite/cards/card-ko.jpg'),
    );
  });

  it('영어 화면은 영어 카드이고 한글이 남지 않는다', async () => {
    await open('owner', 'en-US');
    await create();
    expect(sent[0].locale).toBe('en-US');
    expect(screen.getByTestId('invite-card-picture').props.source).toEqual(
      require('../src/features/invite/cards/card-en.jpg'),
    );
    const words = JSON.stringify(screen.toJSON()).replaceAll('아침상자', '').replaceAll('한지후', '');
    expect(words).not.toMatch(/[가-힣]/);
  });

  it.each([
    ['옛 서버', {}],
    ['스위치가 꺼진 서버', {joinPage: false, publicBaseUrl: PUBLIC}],
  ])('%s: 지금의 여섯 줄 글과 앱 링크 QR로 돌아간다', async (_label, over) => {
    reply = created(over);
    const share = jest.spyOn(Share, 'share').mockResolvedValue({action: 'dismissedAction'} as never);
    await open();
    await create();
    const text = inviteCardText({
      workspaceName: '아침상자',
      serverBaseUrl: APP,
      code: CODE,
      expiresAtMs: EXPIRES,
      maxUses: 1,
    });
    expect(text.split('\n').filter(line => line.trim() !== '').length).toBeGreaterThanOrEqual(6);
    expect(drawnModules()).toEqual(modulesOf(`oort://join?server=${encodeURIComponent(APP)}&code=${CODE}`));
    expect(screen.queryByTestId('invite-card-preview')).toBeNull();
    expect(screen.getByTestId('invite-copy')).toHaveTextContent('초대 복사');
    await act(async () => fireEvent.press(screen.getByTestId('invite-copy')));
    expect(clipboard.__box.value).toBe(text);
    fireEvent.press(screen.getByTestId('invite-share'));
    expect(share.mock.calls).toEqual([[{message: text}]]);
  });

  it('같은 망에서만 열리는 주소면 그렇다고 말한다', async () => {
    setServerBase('http://192.168.0.7:8080');
    fetchMock.mockImplementation(async (_url: string, init?: {method?: string; body?: string}) => {
      if (init?.method !== 'POST') return json(200, {workspace: {id: WS, slug: 'morning', name: '아침상자', updatedAtMs: 1}});
      sent.push(JSON.parse(init.body ?? '{}'));
      return created({joinPage: true})();
    });
    await open();
    await create();
    expect(screen.getByTestId('invite-nearby-only')).toHaveTextContent(
      '이 주소는 같은 컴퓨터나 같은 망에서만 열려요.',
    );
  });

  it('관리자 초대는 단추 곁에서 메일로 보내지 말라고 하고, 공유 시트에서도 메일을 뺀다', async () => {
    const share = jest.spyOn(Share, 'share').mockResolvedValue({action: 'dismissedAction'} as never);
    await open();
    fireEvent.press(screen.getByTestId('invite-role-admin'));
    await create();
    expect(screen.getByTestId('invite-admin-note')).toHaveTextContent(
      '한 명만 · 관리자로 들어와요 · 메일로는 보내지 마세요',
    );
    // 날짜는 카드가 이미 말한다.
    expect(screen.queryByTestId('invite-limit')).toBeNull();
    fireEvent.press(screen.getByTestId('invite-share'));
    expect(share.mock.calls[0][1]).toEqual({
      excludedActivityTypes: ['com.apple.UIKit.activity.Mail'],
    });
  });

  // 가장 큰 글자의 작은 폰에서 아래에 붙은 고지가 화면의 반을 차지해 QR이 잘렸다(375×667, 시뮬레이터로 봤다).
  it.each([
    ['보통 글자', 1, false],
    ['아주 큰 글자', 3.571, true],
  ])('고지의 자리: %s', async (_label, fontScale, byQr) => {
    typeScale(fontScale);
    setServerBase('http://192.168.0.7:8080');
    fetchMock.mockImplementation(async (_url: string, init?: {method?: string; body?: string}) => {
      if (init?.method !== 'POST') return json(200, {workspace: {id: WS, slug: 'morning', name: '아침상자', updatedAtMs: 1}});
      sent.push(JSON.parse(init.body ?? '{}'));
      return created({joinPage: true})();
    });
    await open();
    fireEvent.press(screen.getByTestId('invite-role-admin'));
    await create();
    const scrolling = within(screen.getByTestId('invite-handover'));
    for (const id of ['invite-admin-note', 'invite-nearby-only']) {
      expect(screen.getAllByTestId(id)).toHaveLength(1);
      expect([id, scrolling.queryByTestId(id) !== null]).toEqual([id, byQr]);
    }
    expect(scrolling.queryByTestId('invite-copy')).toBeNull();
  });

  it('카드가 없는 서버의 관리자 초대도 언제까지인지 말한다', async () => {
    reply = created({joinPage: false});
    await open();
    fireEvent.press(screen.getByTestId('invite-role-admin'));
    await create();
    expect(screen.getByTestId('invite-admin-note')).toBeOnTheScreen();
    expect(screen.getByTestId('invite-limit')).toHaveTextContent('한 명만 · 1월 2일까지');
  });

  it('어두운 테마에서도 QR의 종이와 카드는 밝다', async () => {
    await open('owner', 'ko-KR', true);
    await create();
    for (const id of ['invite-qr', 'invite-card-preview']) {
      expect(StyleSheet.flatten(screen.getByTestId(id).props.style).backgroundColor).toBe(
        lightPalette.surface,
      );
    }
  });

  it('카드 그림은 웹의 것과 바이트까지 같다', () => {
    for (const name of ['card.jpg', 'card-ko.jpg', 'card-en.jpg']) {
      const phone = fs.readFileSync(path.join(__dirname, '../src/features/invite/cards', name));
      const web = fs.readFileSync(path.join(__dirname, '../../web/public/cards', name));
      expect([name, phone.equals(web)]).toEqual([name, true]);
    }
  });
});

describe('초대 코드는 이 장에만 있다', () => {
  it('낭독 이름 · 콘솔 · 저장소 · 키체인 · 조회 캐시에 없고, 장을 떠나면 사라진다', async () => {
    const lines: string[] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      jest.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(' '));
      });
    }
    jest.spyOn(Share, 'share').mockRejectedValue(new Error('no share sheet'));
    const view = await open();
    await create();
    expect(screen.getByTestId('invite-qr').props.accessibilityLabel).toBe('초대 QR');
    // 화면 어디에도 코드가 글자로 서지 않는다: QR의 칸과 두 단추의 몫이다.
    expect(JSON.stringify(screen.toJSON())).not.toContain(CODE);
    fireEvent.press(screen.getByTestId('invite-share'));
    await act(async () => {});
    await keychainSettled();
    view.unmount();

    expect(client.getQueryCache().getAll().length).toBeGreaterThan(0);
    const kept = [
      ...lines,
      ...mmkvStore.values(),
      ...[...keychainItems.values()].map(item => item.password),
      JSON.stringify(client.getQueryCache().getAll().map(query => query.state.data)),
      JSON.stringify(client.getMutationCache().getAll().map(mutation => mutation.state)),
    ].join('\n');
    expect(kept.includes(CODE)).toBe(false);
    await open();
    expect(screen.queryByTestId('invite-qr')).toBeNull();
    expect(screen.getByTestId('invite-create')).toBeTruthy();
  });

  it('앱이 앞을 떠나면 QR을 그리지 않고, 돌아오면 다시 그린다: iOS 는 떠나는 순간의 화면을 파일로 남긴다', async () => {
    await open();
    await create();
    for (const away of ['inactive', 'background'] as const) {
      appIs(away);
      expect(qrBox().children).toHaveLength(0);
      appIs('active');
      expect(drawnModules()).toEqual(modulesOf(`${PUBLIC}/join?code=${CODE}`));
    }
  });

  it('답이 오기 전에 떠나면 늦은 답은 아무 데도 서지 않는다', async () => {
    const say = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockClear();
    let settle: () => void = () => {};
    reply = () => new Promise(resolve => (settle = () => void page().then(resolve)));
    const view = await open();
    fireEvent.press(screen.getByTestId('invite-create'));
    await waitFor(() => expect(sent).toHaveLength(1));
    view.unmount();
    await act(async () => settle());
    expect(say).not.toHaveBeenCalled();
  });
});

describe('QR의 칸', () => {
  it('이어진 어두운 칸을 한 토막으로 묶는다', () => {
    expect(qrRuns([[true, true, false, true], [false, false, false, false], [false, true, true, true]])).toEqual([
      {x: 0, y: 0, width: 2},
      {x: 3, y: 0, width: 1},
      {x: 1, y: 2, width: 3},
    ]);
  });

  it('한 칸은 화면 픽셀로 떨어지고, 둘레에 네 칸 넘게 비어 있다', async () => {
    await open();
    await create();
    const {size} = encodeQr(`${PUBLIC}/join?code=${CODE}`);
    const {width} = boxOf(qrBox());
    const unit = width / size;
    expect(Number.isInteger(unit * PixelRatio.get())).toBe(true);
    expect((boxOf(screen.getByTestId('invite-qr')).width - width) / 2 / unit).toBeGreaterThanOrEqual(4);
  });
});

describe('들어가는 문', () => {
  const settings = (role: MembershipRole) =>
    render(
      <MobileLocaleProvider createController={locale('ko-KR')}>
        <QueryClientProvider client={client}>
          <SettingsPage
            workspaceId={WS}
            member={SELF}
            directory={directoryOf(role)}
            connected
            onSignOut={() => {}}
            onClose={() => {}}
          />
        </QueryClientProvider>
      </MobileLocaleProvider>,
    );

  it.each(['owner', 'admin'] as const)('%s 의 관리자 설정에서 연다', async role => {
    settings(role);
    fireEvent.press(await screen.findByTestId('settings-invite-members'));
    expect(await screen.findByTestId('invite-create')).toBeTruthy();
    expect(screen.getByTestId('settings-sub-title')).toHaveTextContent('멤버 초대');
  });

  it.each(['member', 'guest'] as const)('%s 에게는 문이 없다', async role => {
    settings(role);
    await screen.findByTestId('settings-account-card');
    expect(screen.queryByTestId('settings-invite-members')).toBeNull();
  });
});

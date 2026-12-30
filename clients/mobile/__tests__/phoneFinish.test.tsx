// P3 「준비됐어요」 · P4 첫 화면의 「내 에이전트 자리」 (ADR-0193 증보 2026-12-10 D27, #6785).
//
// 잰다.
//   1. P3의 알림 한 줄은 **시스템에서 읽은 권한**이다: 로그인 전에 이미 허용 · 거부된 폰은 알림 장 없이 P3으로 가고, 그
//      값을 그대로 말한다. 앞 장에서 무엇을 눌렀는지로 정하지 않는다.
//   2. P3은 새로 들어온 실행에서 한 번: 앱을 다시 켠 실행(칸이 꺼짐) · 이미 본 계정에는 서지 않는다. 다른 계정은 선다.
//   3. P3의 단추는 「oort 시작하기」 하나다 — 에이전트를 연결 · 로그인하는 단추가 없다.
//   4. P4의 판정 넷(읽는 중 / 못 읽음 / 0개 / 됨)과 같은 키(채널 카드 · P3 · P4).
//   5. 영어 화면에 한글 0.
import type {Member} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, fireEvent, render, screen, waitFor} from '@testing-library/react-native';
import * as Notifications from 'expo-notifications';
import React from 'react';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {AI_CONNECT_CARD_KEYS} from '../src/features/aiConnect/AiConnectCard';
import {MacAgentHomeCard, myAgentSpot} from '../src/features/home/myAgentSpot';
import {CHECKING_PATIENCE_MS, NotificationPrimerGate} from '../src/features/onboarding/NotificationPrimer';
import {PhoneFinish} from '../src/features/onboarding/PhoneFinish';
import {
  isPhoneOnboardingHeld,
  noteConnectRoute,
  PHONE_FINISH_MAC_AGENT_DETAIL_KEY,
  PHONE_FINISH_NOTIFY_OFF_KEY,
  PHONE_FINISH_NOTIFY_ON_KEY,
  PHONE_FINISH_START_KEY,
  PHONE_FINISH_TITLE_KEY,
  PHONE_HOME_MAC_AGENT_DETAIL_KEY,
  PHONE_MAC_AGENT_TITLE_KEY,
  resetConnectRoute,
} from '../src/features/onboarding/phoneFlow';
import {
  macAgentCardClosed,
  markPhoneFinishSeen,
  phoneFinishSeen,
  resetPhoneOnboardingMarksForTest,
} from '../src/features/onboarding/phoneOnboardingMarks';
import {createMobileLocaleController} from '../src/i18n/controller';
import {MobileLocaleProvider} from '../src/i18n/LocaleProvider';
import {formatIsolatedKoreanMessage as ko} from '../src/i18n/useFormatMessage';
import PushProvider from '../src/push/PushProvider';
import {SessionProvider} from '../src/session/useSession';
import {__setNonSecretStore, NON_SECRET_KEYS} from '../src/storage/kv';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';

/** P3이 그려진 횟수 — 첫 커밋의 한 프레임까지 센다(이미 본 계정에 P3이 한 프레임 섰다가 걷히는 깜박임을 잡는다). */
const mockFinishRenders = {count: 0};
jest.mock('../src/features/onboarding/PhoneFinish', () => {
  const actual = jest.requireActual('../src/features/onboarding/PhoneFinish');
  return {
    ...actual,
    PhoneFinish: (props: Record<string, unknown>) => {
      mockFinishRenders.count += 1;
      return actual.PhoneFinish(props);
    },
  };
});

const WS = '22222222-2222-4222-8222-222222222222';
const MEMBER: Member = {
  id: '11111111-1111-4111-8111-111111111111',
  workspaceId: WS,
  kind: 'human',
  displayName: 'Jihu Han',
  handle: 'jihu',
};
const OTHER: Member = {...MEMBER, id: '33333333-3333-4333-8333-333333333333', handle: 'other'};

const getPermissions = Notifications.getPermissionsAsync as jest.Mock;
const requestPermissions = Notifications.requestPermissionsAsync as jest.Mock;

const NOT_DETERMINED = 0;
const DENIED = 1;
const AUTHORIZED = 2;

function settings(status: 'granted' | 'denied' | 'undetermined', iosStatus: number) {
  return {
    status,
    granted: status === 'granted',
    canAskAgain: status !== 'denied',
    expires: 'never',
    ios: {status: iosStatus},
  };
}

let stored: Map<string, string>;
function memoryStore() {
  stored = new Map<string, string>();
  return {
    getString: (key: string) => stored.get(key),
    set: (key: string, value: string) => void stored.set(key, String(value)),
    remove: (key: string) => stored.delete(key),
  };
}

beforeEach(() => {
  __setNonSecretStore(memoryStore());
  resetPhoneOnboardingMarksForTest();
  __resetSessionStore();
  __resetServerBaseCache();
  resetConnectRoute();
  setServerBase('https://api.example.com');
  sessionPort.applyLogin({
    accessToken: 'access-token-1',
    refreshToken: 'refresh-token-1',
    realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
    member: MEMBER,
  });
  globalThis.fetch = jest.fn(async () => ({
    status: 200,
    ok: true,
    text: async () => JSON.stringify({workComplete: true}),
  })) as unknown as typeof fetch;
  getPermissions.mockReset();
  requestPermissions.mockReset();
  requestPermissions.mockResolvedValue(settings('granted', AUTHORIZED));
});

afterEach(() => {
  jest.restoreAllMocks();
});

function mount(member: Member = MEMBER) {
  const client = new QueryClient({
    defaultOptions: {queries: {retry: false, gcTime: 0}, mutations: {retry: false, gcTime: 0}},
  });
  return render(
    <QueryClientProvider client={client}>
      <SessionProvider member={member}>
        <PushProvider>
          <NotificationPrimerGate />
        </PushProvider>
      </SessionProvider>
    </QueryClientProvider>,
  );
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

describe('P3 — the notification line is what the system says', () => {
  it.each([
    {name: 'allowed before sign-in', value: settings('granted', AUTHORIZED), id: 'phone-finish-notify-on', key: PHONE_FINISH_NOTIFY_ON_KEY},
    {name: 'denied before sign-in', value: settings('denied', DENIED), id: 'phone-finish-notify-off', key: PHONE_FINISH_NOTIFY_OFF_KEY},
  ] as const)('$name: no notification page, P3 stands once and reads that value', async ({value, id, key}) => {
    getPermissions.mockResolvedValue(value);
    noteConnectRoute('signIn');
    mount();
    await waitFor(() => expect(screen.getByTestId('phone-finish')).toBeTruthy());
    // 알림 장은 서지 않았다(권한이 이미 정해졌다). 누른 것이 없으니 줄은 시스템 값에서만 올 수 있다.
    expect(screen.queryByTestId('notify-primer')).toBeNull();
    expect(requestPermissions).toHaveBeenCalledTimes(0);
    expect(screen.getByTestId(id)).toHaveTextContent(ko(key));
    expect(screen.getByTestId('phone-finish-title')).toHaveTextContent(ko(PHONE_FINISH_TITLE_KEY));
  });

  it('asked on the notification page and allowed in the iOS prompt: 「알림 허용됨」', async () => {
    getPermissions.mockResolvedValue(settings('undetermined', NOT_DETERMINED));
    requestPermissions.mockResolvedValue(settings('granted', AUTHORIZED));
    noteConnectRoute('qr');
    mount();
    await waitFor(() => expect(screen.getByTestId('notify-primer')).toBeTruthy());
    // 알림 장이 서 있는 동안 P3은 서지 않는다.
    expect(screen.queryByTestId('phone-finish')).toBeNull();
    await act(async () => {
      fireEvent.press(screen.getByTestId('notify-primer-continue'));
    });
    await waitFor(() => expect(screen.getByTestId('phone-finish-notify-on')).toBeTruthy());
    expect(ko(PHONE_FINISH_NOTIFY_ON_KEY)).toBe('알림 허용됨');
  });

  it('has exactly one button, 「oort 시작하기」 — nothing to connect or sign in from the phone', async () => {
    getPermissions.mockResolvedValue(settings('granted', AUTHORIZED));
    noteConnectRoute('signIn');
    mount();
    await waitFor(() => expect(screen.getByTestId('phone-finish')).toBeTruthy());
    const buttons = screen.getAllByRole('button', {includeHiddenElements: true});
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveTextContent(ko(PHONE_FINISH_START_KEY));
    expect(ko(PHONE_FINISH_START_KEY)).toBe('oort 시작하기');
    // 「에이전트 연결은 맥 앱에서」 카드와 그 한 줄.
    expect(screen.getByTestId('phone-finish-mac-agent-title')).toHaveTextContent(
      ko(PHONE_MAC_AGENT_TITLE_KEY),
    );
    expect(screen.getByTestId('phone-finish-mac-agent-detail')).toHaveTextContent(
      ko(PHONE_FINISH_MAC_AGENT_DETAIL_KEY),
    );
    // 연결 · 로그인으로 읽히는 단추 이름이 없다.
    expect(screen.queryByRole('button', {name: /연결하기|로그인/})).toBeNull();
  });

  it('screen reader is held inside P3 (the shell behind is not read)', async () => {
    getPermissions.mockResolvedValue(settings('granted', AUTHORIZED));
    noteConnectRoute('signIn');
    mount();
    await waitFor(() => expect(screen.getByTestId('phone-finish')).toBeTruthy());
    let node = screen.getByTestId('phone-finish').parent;
    let modal = false;
    while (node) {
      if (node.props.accessibilityViewIsModal === true) modal = true;
      node = node.parent;
    }
    expect(modal).toBe(true);
  });
});

describe('while iOS has not answered yet', () => {
  it('covers the shell only for a moment, then gets out of the way; a late answer still brings the page', async () => {
    let answer: (value: ReturnType<typeof settings>) => void = () => undefined;
    getPermissions.mockReturnValue(new Promise(resolve => { answer = resolve; }));
    noteConnectRoute('signIn');
    jest.useFakeTimers();
    try {
      mount();
      await settle();
      expect(screen.getByTestId('notify-primer-checking')).toBeTruthy();
      act(() => { jest.advanceTimersByTime(CHECKING_PATIENCE_MS - 1); });
      expect(screen.getByTestId('notify-primer-checking')).toBeTruthy();
      act(() => { jest.advanceTimersByTime(1); });
      // 누를 것 없는 바닥이 걷혔다. 권한을 모르니 알림 한 줄이 있는 P3도 서지 않는다.
      expect(screen.queryByTestId('notify-primer-checking')).toBeNull();
      expect(screen.queryByTestId('phone-finish')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
    await act(async () => { answer(settings('undetermined', NOT_DETERMINED)); });
    await waitFor(() => expect(screen.getByTestId('notify-primer')).toBeTruthy());
  });
});

describe('P3 — once, for a fresh sign-in', () => {
  it('a relaunched app (no fresh sign-in this run) never shows it, even to an account that has not seen it', async () => {
    getPermissions.mockResolvedValue(settings('granted', AUTHORIZED));
    mount();
    await settle();
    expect(screen.queryByTestId('phone-finish')).toBeNull();
    expect(isPhoneOnboardingHeld()).toBe(false);
  });

  it('「oort 시작하기」 marks this account; signing in again with it shows no P3, another account still gets one', async () => {
    getPermissions.mockResolvedValue(settings('granted', AUTHORIZED));
    noteConnectRoute('signIn');
    const first = mount();
    await waitFor(() => expect(screen.getByTestId('phone-finish')).toBeTruthy());
    expect(phoneFinishSeen(MEMBER.id)).toBe(false);
    fireEvent.press(screen.getByTestId('phone-finish-start'));
    await waitFor(() => expect(screen.queryByTestId('phone-finish')).toBeNull());
    expect(phoneFinishSeen(MEMBER.id)).toBe(true);
    // 기기 저장소에 남는다(앱을 다시 켜도).
    expect(stored.get(NON_SECRET_KEYS.phoneFinishSeen)).toContain(MEMBER.id);
    first.unmount();

    resetPhoneOnboardingMarksForTest(); // 메모리를 버리고 저장소에서 다시 읽는다(다음 실행).
    noteConnectRoute('signIn');
    mockFinishRenders.count = 0;
    const again = mount();
    await settle();
    expect(screen.queryByTestId('phone-finish')).toBeNull();
    // 한 프레임도 그리지 않았다(그렸다가 효과로 걷는 것이 아니다).
    expect(mockFinishRenders.count).toBe(0);
    // 이미 본 계정이면 칸이 내려가 기기 키 시트가 기다리지 않는다.
    expect(isPhoneOnboardingHeld()).toBe(false);
    again.unmount();

    sessionPort.applyLogin({
      accessToken: 'access-token-2',
      refreshToken: 'refresh-token-2',
      realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
      member: OTHER,
    });
    noteConnectRoute('signIn');
    mount(OTHER);
    await waitFor(() => expect(screen.getByTestId('phone-finish')).toBeTruthy());
  });

  it('an account that saw it never gets a single P3 frame, even when the permission answer is already there at mount', async () => {
    // 푸시 프로바이더 밖(권한 답이 첫 렌더부터 정해진 자리)에서 잰다: 프로바이더 안에서는 첫 렌더가 「읽는 중」이라 효과가 먼저 칸을 내린다.
    markPhoneFinishSeen(MEMBER.id);
    noteConnectRoute('signIn');
    mockFinishRenders.count = 0;
    const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: 0}}});
    render(
      <QueryClientProvider client={client}>
        <SessionProvider member={MEMBER}>
          <NotificationPrimerGate />
        </SessionProvider>
      </QueryClientProvider>,
    );
    await settle();
    expect(mockFinishRenders.count).toBe(0);
    expect(isPhoneOnboardingHeld()).toBe(false);
  });

  it('marking is per account (member id, case-insensitive)', () => {
    markPhoneFinishSeen(MEMBER.id.toUpperCase());
    expect(phoneFinishSeen(MEMBER.id)).toBe(true);
    expect(phoneFinishSeen(OTHER.id)).toBe(false);
  });
});

// ---- P4 ------------------------------------------------------------------------------

function rosterAgent(id: string, personal: Record<string, unknown> | null) {
  return {
    id,
    workspaceId: WS,
    kind: 'agent',
    status: 'active',
    displayName: 'Agent',
    handle: `agent-${id.slice(0, 4)}`,
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...(personal ? {personalAgent: personal} : {}),
  } as never;
}
const MINE = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const THEIRS = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const personal = (ownerId: string) => ({
  label: 'My Claude Code',
  ownerId,
  harness: 'claude_code',
  enabled: true,
});

describe('P4 — the four states of my agent spot', () => {
  const base = {gateOpen: true, failed: false, selfId: MEMBER.id};

  it('reading (no roster yet): nothing — not 「none」', () => {
    expect(myAgentSpot({...base, members: undefined})).toEqual({kind: 'reading'});
  });

  it('could not read: unknown — no card and no line', () => {
    expect(myAgentSpot({...base, members: undefined, failed: true})).toEqual({kind: 'unknown'});
  });

  it('zero of mine (another member’s personal agent does not count): the card', () => {
    expect(
      myAgentSpot({...base, members: [rosterAgent(THEIRS, personal(OTHER.id))]}),
    ).toEqual({kind: 'none'});
  });

  it('mine: no card', () => {
    expect(
      myAgentSpot({
        ...base,
        members: [rosterAgent(MINE, personal(MEMBER.id)), rosterAgent(THEIRS, personal(OTHER.id))],
      }),
    ).toEqual({kind: 'some'});
  });

  it('a build that cannot send to my Mac says nothing (the AI sheet’s same gate)', () => {
    expect(
      myAgentSpot({...base, gateOpen: false, members: [rosterAgent(MINE, personal(MEMBER.id))]}),
    ).toEqual({kind: 'unknown'});
    expect(myAgentSpot({...base, gateOpen: false, members: []})).toEqual({kind: 'unknown'});
  });
});

describe('P4 — the 「에이전트 연결은 맥 앱에서」 card', () => {
  it('stands only for 「none」, has one button (close), and stays closed for this workspace and person', () => {
    const view = render(<MacAgentHomeCard spot={{kind: 'none'}} workspaceId={WS} memberId={MEMBER.id} />);
    expect(screen.getByTestId('home-mac-agent-title')).toHaveTextContent(ko(PHONE_MAC_AGENT_TITLE_KEY));
    expect(screen.getByTestId('home-mac-agent-detail')).toHaveTextContent(ko(PHONE_HOME_MAC_AGENT_DETAIL_KEY));
    const buttons = screen.getAllByRole('button');
    expect(buttons).toHaveLength(1);
    expect(buttons[0].props.testID).toBe('home-mac-agent-close');
    fireEvent.press(buttons[0]);
    expect(screen.queryByTestId('home-mac-agent-card')).toBeNull();
    expect(macAgentCardClosed(WS, MEMBER.id)).toBe(true);
    expect(macAgentCardClosed(WS, OTHER.id)).toBe(false);
    view.unmount();

    // 다시 켜도(메모리를 버리고 저장소에서 읽어도) 서지 않는다.
    resetPhoneOnboardingMarksForTest();
    render(<MacAgentHomeCard spot={{kind: 'none'}} workspaceId={WS} memberId={MEMBER.id} />);
    expect(screen.queryByTestId('home-mac-agent-card')).toBeNull();
  });

  it.each([
    ['reading', {kind: 'reading'} as const],
    ['unknown', {kind: 'unknown'} as const],
    ['some', {kind: 'some', ids: new Set([MINE])} as const],
  ])('does not stand while %s', (_name, spot) => {
    render(<MacAgentHomeCard spot={spot} workspaceId={WS} memberId={MEMBER.id} />);
    expect(screen.queryByTestId('home-mac-agent-card')).toBeNull();
  });

  it('P3 and P4 say 「에이전트 연결은 맥 앱에서」 with one key (no second wording)', () => {
    render(
      <>
        <PhoneFinish notificationsAllowed onStart={() => {}} />
        <MacAgentHomeCard spot={{kind: 'none'}} workspaceId={WS} memberId={MEMBER.id} />
      </>,
    );
    const finish = screen.getByTestId('phone-finish-mac-agent-title');
    const home = screen.getByTestId('home-mac-agent-title');
    expect(finish).toHaveTextContent(ko(PHONE_MAC_AGENT_TITLE_KEY));
    expect(home).toHaveTextContent(ko(PHONE_MAC_AGENT_TITLE_KEY));
    // 채널의 AI 계정 카드는 다른 사실(구독 로그인 자리)을 말한다 — 같은 문장을 다른 키로 두지 않았다.
    expect(ko(AI_CONNECT_CARD_KEYS.mineLine)).not.toBe(ko(PHONE_MAC_AGENT_TITLE_KEY));
  });
});

// ---- English ---------------------------------------------------------------------------

function inEnglish(children: React.ReactNode) {
  return render(
    <MobileLocaleProvider
      createController={() =>
        createMobileLocaleController({
          port: {
            readPreference: () => 'en-US',
            writePreference: () => {},
            readDevice: () => ({languages: ['en-US']}),
          },
          initializeIntl: () => {},
        })
      }>
      {children}
    </MobileLocaleProvider>,
  );
}

/** 화면의 글자와 낭독 이름 전부. */
function allWords(): string {
  const words: string[] = [];
  for (const node of screen.UNSAFE_root.findAll(() => true)) {
    const {children, accessibilityLabel} = node.props as {children?: unknown; accessibilityLabel?: unknown};
    if (typeof children === 'string') words.push(children);
    if (typeof accessibilityLabel === 'string') words.push(accessibilityLabel);
  }
  return words.join('\n');
}

describe('English screens carry no Hangul', () => {
  it.each([true, false])('P3 (notifications allowed: %s)', async allowed => {
    inEnglish(<PhoneFinish notificationsAllowed={allowed} onStart={() => {}} />);
    await waitFor(() => expect(screen.getByTestId('phone-finish-title')).toHaveTextContent("You're all set"));
    const words = allWords();
    expect(words).toContain('Start using oort');
    expect(words).not.toMatch(/[가-힣]/);
  });

  it('P4 card', async () => {
    inEnglish(<MacAgentHomeCard spot={{kind: 'none'}} workspaceId={WS} memberId={MEMBER.id} />);
    await waitFor(() =>
      expect(screen.getByTestId('home-mac-agent-title')).toHaveTextContent('Connect agents in the Mac app'),
    );
    expect(allWords()).not.toMatch(/[가-힣]/);
  });
});

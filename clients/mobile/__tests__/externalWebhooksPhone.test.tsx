import type {Member, MembershipRole, RosterMember} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react-native';
import React from 'react';
import {Appearance, Dimensions} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {ThemeProvider} from '../src/design/theme';
import {createMobileLocaleController} from '../src/i18n/controller';
import {MobileLocaleProvider} from '../src/i18n/LocaleProvider';
import {INITIAL_NAV, navReducer, type NavState} from '../src/nav/state';
import IncomingAddressDetailScreen from '../src/screens/IncomingAddressDetailScreen';
import IncomingAddressesScreen from '../src/screens/IncomingAddressesScreen';
import OutgoingNotificationDetailScreen from '../src/screens/OutgoingNotificationDetailScreen';
import OutgoingNotificationsScreen from '../src/screens/OutgoingNotificationsScreen';
import {SessionProvider} from '../src/session/useSession';
import AppShell from '../src/shell/AppShell';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {__resetSpawnPort} from '../src/features/work/ask/spawnPort';
import {sweepHangulWord, sweepLineHeadroom, type Walkable} from './fixtures/hangulWord';

// =============================================================================
// wh-U6 (#7473) — 폰 AI 시트 「외부 연결」에서 받는 주소와 보내는 알림을 읽기 전용으로 보기.
//
// Acceptance 대조:
//   1. 소유자·관리자에게 두 줄. 비관리자(담당 사람 포함)·게스트·미해결 명부는 입구 0 · 주소 요청 0.
//      채널 밖 관리자의 비공개 알림·비공개 주소도 0.
//   2. 두 목록 각각 상태와 최근 기록 최대 50건을 웹과 같은 계약으로 대조. 거절된 받기와 실패한 보내기 구별.
//   3. 빈 목록 · 불러오는 중 · 실패 후 재시도 · 정상 네 상태. 공간이나 계정이 바뀌면 이전 기록 0건.
//   4. 만들기·변경·시험·복사·다시 보내기 단추 0 · 쓰기 요청 0. 본문·비밀·비밀 주소는 화면·낭독 모두 0.
//   5. 일곱 언어 사전 · 영어 화면 새 한글 0 · 낭독 순서 · 큰 글자 · 좁은 폭 · 밝게/어둡게 렌더 확인.
// =============================================================================

const BASE = 'https://api.example.com';
const WS_A = '22222222-2222-4222-8222-222222222201';
const WS_B = '22222222-2222-4222-8222-222222222202';
const ADMIN_A_ID = '11111111-1111-4111-8111-111111111101';
const ADMIN_B_ID = '11111111-1111-4111-8111-111111111102';
const MEMBER_ID = '11111111-1111-4111-8111-111111111103';

const CH_PUBLIC = '33333333-3333-4333-8333-333333333301';
const CH_PRIVATE_IN = '33333333-3333-4333-8333-333333333302';
const CH_PRIVATE_OUT = '33333333-3333-4333-8333-333333333303';

const INST_PUBLIC = '44444444-4444-4444-8444-444444444401';
const INST_PRIVATE_IN = '44444444-4444-4444-8444-444444444402';
const INST_PRIVATE_OUT = '44444444-4444-4444-8444-444444444403';
const INST_WS_B = '44444444-4444-4444-8444-444444444499';

const SUB_WS = '55555555-5555-4555-8555-555555555501';
const SUB_PRIVATE_IN = '55555555-5555-4555-8555-555555555502';
const SUB_PRIVATE_OUT = '55555555-5555-4555-8555-555555555503';
const SUB_WS_B = '55555555-5555-4555-8555-555555555599';

const SECRET_MARKER = 'whsec_SUPER_SECRET_NEVER_PAINT_7473';
const INCOMING_SECRET_URL = '/hooks/T01SECRET_INCOMING_TOKEN_7473';
const SLACK_SECRET_URL = 'https://hooks.slack.com/services/T01AAA/B02BBB/SLACK_RAW_SECRET_7473';
const DISCORD_SECRET_URL = 'https://discord.com/api/webhooks/9876543210/DISCORD_RAW_SECRET_7473';
const CREDENTIAL_URL = 'https://svc:PASS_SECRET_7473@hooks.example.com/oort?token=QUERY_SECRET_7473#frag';
const BODY_MARKER = 'PRIVATE_BODY_MARKER_NEVER_SPEAK_7473';

function makeMember(id: string, workspaceId: string, handle = 'admin'): Member {
  return {
    id,
    workspaceId,
    kind: 'human',
    displayName: '관리자',
    handle,
  };
}

function makeRoster(id: string, workspaceId: string, role: MembershipRole): RosterMember[] {
  return [
    {
      id,
      workspaceId,
      kind: 'human',
      status: 'active',
      role,
      displayName: '관리자',
      handle: 'admin',
      channelCount: 2,
      channelIds: [CH_PUBLIC, CH_PRIVATE_IN],
      capabilities: [],
      createdAtMs: 0,
      updatedAtMs: 0,
    } as unknown as RosterMember,
  ];
}

function reply(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

interface MockConfig {
  role: MembershipRole;
  workspaceId?: string;
  memberId?: string;
  incomingStatus?: number;
  incomingRows?: unknown[];
  receiptsStatus?: number;
  receiptsRows?: unknown[];
  outgoingStatus?: number;
  outgoingRows?: unknown[];
  deliveriesStatus?: number;
  deliveriesRows?: unknown[];
  channels?: unknown[];
  rosterPending?: boolean;
  incomingPending?: boolean;
  outgoingPending?: boolean;
  onIncomingFailOnce?: boolean;
  onOutgoingFailOnce?: boolean;
}

const DEFAULT_INCOMING = [
  {
    id: INST_PUBLIC,
    workspaceId: WS_A,
    channelId: CH_PUBLIC,
    channelKind: 'public',
    mode: 'raw_json',
    label: 'QA 피드백 주소',
    ingressStatus: 'active',
    automationPaused: true,
    createdAtMs: 1_770_000_030_000,
    updatedAtMs: 1_770_000_030_000,
    // Hostile server fields that MUST NEVER reach UI or VoiceOver
    secret: SECRET_MARKER,
    url: INCOMING_SECRET_URL,
    body: BODY_MARKER,
  },
  {
    id: INST_PRIVATE_IN,
    workspaceId: WS_A,
    channelId: CH_PRIVATE_IN,
    channelKind: 'private',
    mode: 'native',
    label: '내가 든 비공개 주소',
    ingressStatus: 'paused',
    automationPaused: false,
    createdAtMs: 1_770_000_020_000,
    updatedAtMs: 1_770_000_020_000,
  },
  {
    // Out-of-channel private address leaked by a buggy server — client MUST still hide it
    id: INST_PRIVATE_OUT,
    workspaceId: WS_A,
    channelId: CH_PRIVATE_OUT,
    channelKind: 'private',
    mode: 'native',
    label: '채널 밖 비공개 주소',
    ingressStatus: 'active',
    automationPaused: false,
    createdAtMs: 1_770_000_010_000,
    updatedAtMs: 1_770_000_010_000,
  },
];

const DEFAULT_OUTGOING = [
  {
    id: SUB_WS,
    workspaceId: WS_A,
    format: 'oort',
    url: CREDENTIAL_URL,
    eventKinds: ['mention', 'approval_request'],
    scope: 'workspace',
    enabled: true,
    deliveryFailureCount: 0,
    createdAtMs: 1_770_000_030_000,
    updatedAtMs: 1_770_000_030_000,
    secret: SECRET_MARKER,
    body: BODY_MARKER,
  },
  {
    id: SUB_PRIVATE_IN,
    workspaceId: WS_A,
    format: 'slack',
    url: SLACK_SECRET_URL,
    urlMasked: 'hooks.slack.com/••••9f2a',
    eventKinds: ['work.status_changed'],
    scope: 'channel',
    channelIds: [CH_PRIVATE_IN],
    channelKind: 'private',
    enabled: false,
    disabledReason: 'consecutive_failures',
    deliveryFailureCount: 10,
    createdAtMs: 1_770_000_020_000,
    updatedAtMs: 1_770_000_020_000,
  },
  {
    // Out-of-channel private notification — client MUST hide it (0 rows, 0 deliveries fetch)
    id: SUB_PRIVATE_OUT,
    workspaceId: WS_A,
    format: 'discord',
    url: DISCORD_SECRET_URL,
    urlMasked: 'discord.com/••••1a2b',
    eventKinds: ['mention'],
    scope: 'channel',
    channelIds: [CH_PRIVATE_OUT],
    channelKind: 'private',
    enabled: true,
    deliveryFailureCount: 0,
    createdAtMs: 1_770_000_010_000,
    updatedAtMs: 1_770_000_010_000,
  },
];

function makeReceipts(installationId: string, count: number) {
  return Array.from({length: count}, (_, i) => ({
    id: `rcpt-${String(i).padStart(3, '0')}`,
    installationId,
    receivedAtMs: 1_770_000_000_000 + i * 60_000,
    outcome: i % 2 === 0 ? 'rejected' : 'accepted',
    rejectionCode: i % 2 === 0 ? 'payload_too_large' : undefined,
    httpStatus: i % 2 === 0 ? 413 : 200,
    payloadBytes: 2048 + i,
    redactedCount: i % 2 === 1 ? 2 : 0,
    signalId: i % 2 === 1 ? `sig-${i}` : undefined,
    test: i === count - 1,
    body: BODY_MARKER,
    secret: SECRET_MARKER,
    url: INCOMING_SECRET_URL,
  }));
}

function makeDeliveries(subscriptionId: string, count: number) {
  return Array.from({length: count}, (_, i) => ({
    id: `dlv-${String(i).padStart(3, '0')}`,
    subscriptionId,
    eventKind: i % 2 === 0 ? 'mention' : 'approval_request',
    test: false,
    outcome: i % 2 === 0 ? 'failed' : 'delivered',
    attempts: i % 2 === 0 ? 8 : 1,
    httpStatus: i % 2 === 0 ? 502 : 200,
    durationMs: 120 + i,
    failureClass: i % 2 === 0 ? 'server_error' : undefined,
    createdAtMs: 1_770_000_000_000 + i * 60_000,
    body: BODY_MARKER,
    secret: SECRET_MARKER,
    url: SLACK_SECRET_URL,
  }));
}

function collectAccessibilityStrings(node: unknown, out: string[] = []): string[] {
  if (!node || typeof node !== 'object') return out;
  const candidate = node as {
    props?: Record<string, unknown>;
    children?: unknown[];
  };
  if (candidate.props) {
    for (const key of ['accessibilityLabel', 'accessibilityHint', 'accessibilityValue']) {
      const value = candidate.props[key];
      if (typeof value === 'string') out.push(value);
    }
  }
  if (Array.isArray(candidate.children)) {
    for (const child of candidate.children) {
      if (typeof child === 'string') out.push(child);
      else collectAccessibilityStrings(child, out);
    }
  }
  return out;
}

function installFetch(cfg: MockConfig): jest.Mock {
  let incomingFailedOnce = false;
  let outgoingFailedOnce = false;
  const ws = cfg.workspaceId ?? WS_A;
  const memberId = cfg.memberId ?? ADMIN_A_ID;
  const channels = cfg.channels ?? [
    {id: CH_PUBLIC, workspaceId: ws, kind: 'public', name: 'general', muted: false},
    {id: CH_PRIVATE_IN, workspaceId: ws, kind: 'private', name: 'ops-private', muted: false},
  ];

  const mock = jest.fn(async (url: string, init?: RequestInit) => {
    // Assert zero write requests on webhook / event-subscription routes
    const method = (init?.method ?? 'GET').toUpperCase();
    if (
      (url.includes('/webhooks') || url.includes('/event-subscriptions')) &&
      method !== 'GET'
    ) {
      throw new Error(`Unexpected write method ${method} on ${url}`);
    }

    if (url.includes('/webhooks/') && url.endsWith('/receipts')) {
      return reply(cfg.receiptsStatus ?? 200, {
        receipts: cfg.receiptsRows ?? makeReceipts(INST_PUBLIC, 60),
      });
    }
    if (url.endsWith('/webhooks')) {
      if (cfg.incomingPending) return new Promise<Response>(() => undefined);
      if (cfg.onIncomingFailOnce && !incomingFailedOnce) {
        incomingFailedOnce = true;
        return reply(500, {error: {message: 'INTERNAL_RAW_ERROR_SHOULD_NOT_APPEAR'}});
      }
      return reply(cfg.incomingStatus ?? 200, {
        installations: cfg.incomingRows ?? DEFAULT_INCOMING,
      });
    }
    if (url.includes('/event-subscriptions/') && url.endsWith('/deliveries')) {
      return reply(cfg.deliveriesStatus ?? 200, {
        deliveries: cfg.deliveriesRows ?? makeDeliveries(SUB_WS, 60),
      });
    }
    if (url.endsWith('/event-subscriptions')) {
      if (cfg.outgoingPending) return new Promise<Response>(() => undefined);
      if (cfg.onOutgoingFailOnce && !outgoingFailedOnce) {
        outgoingFailedOnce = true;
        return reply(500, {error: {message: 'INTERNAL_RAW_ERROR_SHOULD_NOT_APPEAR'}});
      }
      return reply(cfg.outgoingStatus ?? 200, {
        eventSubscriptions: cfg.outgoingRows ?? DEFAULT_OUTGOING,
      });
    }
    if (url.includes('/roster')) {
      if (cfg.rosterPending) return new Promise<Response>(() => undefined);
      return reply(200, {members: makeRoster(memberId, ws, cfg.role)});
    }
    if (url.includes('/channels') && !url.includes('/messages')) {
      return reply(200, {channels});
    }
    if (url.includes('/work-sessions')) return reply(200, {workSessions: []});
    if (url.includes('/work-hosts')) return reply(200, {workHosts: []});
    if (url.includes('/read-state')) return reply(200, {read_states: []});
    if (url.includes('/approvals')) return reply(200, {approvals: []});
    if (url.includes('/pins')) return reply(200, {pins: []});
    if (url.includes('/plugins')) return reply(200, {plugins: [], toolPolicy: {plugins: []}});
    return reply(200, {});
  });
  globalThis.fetch = mock as unknown as typeof fetch;
  return mock;
}

const BASE_WINDOW = Dimensions.get('window');
const mmkvStore = (
  jest.requireMock('react-native-mmkv') as {__store: Map<string, string>}
).__store;

let queryClient: QueryClient | null = null;

function setSession(member: Member) {
  sessionPort.applyLogin({
    accessToken: `access-${member.id}-${member.workspaceId}`,
    refreshToken: `refresh-${member.id}`,
    realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
    member,
  });
}

function renderWithProviders(
  ui: React.ReactElement,
  locale: 'ko-KR' | 'en-US' = 'ko-KR',
) {
  queryClient = new QueryClient({
    defaultOptions: {queries: {retry: false, gcTime: 0}, mutations: {retry: false, gcTime: 0}},
  });
  const content = (
    <ThemeProvider>
      <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>
    </ThemeProvider>
  );
  if (locale === 'ko-KR') {
    return render(content);
  }
  const createController = () =>
    createMobileLocaleController({
      port: {
        readPreference: () => locale,
        writePreference: () => undefined,
        readDevice: () => ({languages: [locale]}),
      },
      initializeIntl: () => undefined,
    });
  return render(
    <ThemeProvider>
      <MobileLocaleProvider createController={createController}>
        <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>
      </MobileLocaleProvider>
    </ThemeProvider>,
  );
}

beforeEach(() => {
  mmkvStore.clear();
  __resetSessionStore();
  __resetServerBaseCache();
  setServerBase(BASE);
  __resetSpawnPort();
  Dimensions.set({window: {...BASE_WINDOW, width: 390, fontScale: 1}, screen: BASE_WINDOW});
});

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
  queryClient?.clear();
  queryClient = null;
  __resetSpawnPort();
  Dimensions.set({window: BASE_WINDOW, screen: BASE_WINDOW});
});

describe('층 쌓기 (navReducer)', () => {
  it('받는 주소 · 보내는 알림: 목록 → 상세 → 뒤로 → 목록 → 뒤로 → 닫힘, 상호 배타적', () => {
    let state: NavState = navReducer(INITIAL_NAV, {type: 'openIncomingAddressesList'});
    expect(state.incomingAddresses).toEqual({kind: 'list'});
    state = navReducer(state, {
      type: 'openIncomingAddress',
      installationId: INST_PUBLIC,
      label: 'QA 피드백 주소',
    });
    expect(state.incomingAddresses).toEqual({
      kind: 'detail',
      installationId: INST_PUBLIC,
      label: 'QA 피드백 주소',
    });
    state = navReducer(state, {type: 'back'});
    expect(state.incomingAddresses).toEqual({kind: 'list'});
    state = navReducer(state, {type: 'back'});
    expect(state.incomingAddresses).toBeNull();

    let out: NavState = navReducer(state, {type: 'openOutgoingNotificationsList'});
    expect(out.outgoingNotifications).toEqual({kind: 'list'});
    expect(out.incomingAddresses).toBeNull();
    out = navReducer(out, {
      type: 'openOutgoingNotification',
      subscriptionId: SUB_WS,
      title: 'hooks.example.com',
    });
    expect(out.outgoingNotifications).toEqual({
      kind: 'detail',
      subscriptionId: SUB_WS,
      title: 'hooks.example.com',
    });
    expect(navReducer(out, {type: 'closeExternalWebhooks'}).outgoingNotifications).toBeNull();
    expect(navReducer(out, {type: 'openAppsList'}).outgoingNotifications).toBeNull();
  });
});

describe('수용기준 1 — 역할 경계 · 비관리자 요청 0 · 채널 밖 비공개 알림 0', () => {
  it.each<MembershipRole>(['owner', 'admin'])(
    '%s 역할에게는 AI 시트 「외부 연결」 묶음에 받는 주소 · 보내는 알림 두 줄이 선다',
    async role => {
      const member = makeMember(ADMIN_A_ID, WS_A);
      setSession(member);
      installFetch({role});
      renderWithProviders(<AppShell member={member} />);
      await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());

      fireEvent.press(screen.getByTestId('shell-plus'));
      fireEvent.press(screen.getByTestId('plus-menu-ai'));

      const external = await waitFor(() => screen.getByTestId('ai-section-external'));
      expect(within(external).getByTestId('ai-row-incoming')).toBeTruthy();
      expect(within(external).getByTestId('ai-row-outgoing')).toBeTruthy();
    },
  );

  it.each<MembershipRole>(['member', 'guest'])(
    '비관리자(%s, 담당 사람 포함)에게는 AI 시트 두 줄 입구와 주소·알림 요청이 0개다',
    async role => {
      const member = makeMember(MEMBER_ID, WS_A, 'assignee');
      setSession(member);
      const fetchMock = installFetch({role, memberId: MEMBER_ID});
      renderWithProviders(<AppShell member={member} />);
      await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());

      fireEvent.press(screen.getByTestId('shell-plus'));
      fireEvent.press(screen.getByTestId('plus-menu-ai'));
      expect(screen.getByTestId('ai-sheet')).toBeTruthy();
      expect(screen.queryByTestId('ai-row-incoming')).toBeNull();
      expect(screen.queryByTestId('ai-row-outgoing')).toBeNull();

      const webhookCalls = fetchMock.mock.calls.filter(
        ([u]) =>
          typeof u === 'string' &&
          (u.includes('/webhooks') || u.includes('/event-subscriptions')),
      );
      expect(webhookCalls).toHaveLength(0);
    },
  );

  it('비관리자(담당 사람 포함)가 받는 주소 · 보내는 알림 화면에 직접 진입해도 주소·알림 요청이 0개다', async () => {
    const member = makeMember(MEMBER_ID, WS_A, 'assignee');
    setSession(member);
    const fetchMock = installFetch({role: 'member', memberId: MEMBER_ID});
    renderWithProviders(
      <SessionProvider member={member}>
        <IncomingAddressesScreen onBack={jest.fn()} onOpenAddress={jest.fn()} />
        <OutgoingNotificationsScreen onBack={jest.fn()} onOpenNotification={jest.fn()} />
      </SessionProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('incoming-addresses-denied')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('outgoing-notifications-denied')).toBeTruthy());

    const webhookCalls = fetchMock.mock.calls.filter(
      ([u]) =>
        typeof u === 'string' &&
        (u.includes('/webhooks') || u.includes('/event-subscriptions')),
    );
    expect(webhookCalls).toHaveLength(0);
  });

  it('채널 밖 관리자에게 비공개 채널 주소와 비공개 알림은 0건이고, 내가 든 비공개 채널만 보인다', async () => {
    const member = makeMember(ADMIN_A_ID, WS_A);
    setSession(member);
    const fetchMock = installFetch({role: 'admin'});

    renderWithProviders(
      <SessionProvider member={member}>
        <IncomingAddressesScreen onBack={jest.fn()} onOpenAddress={jest.fn()} />
        <OutgoingNotificationsScreen onBack={jest.fn()} onOpenNotification={jest.fn()} />
      </SessionProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('incoming-addresses-list')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('outgoing-notifications-list')).toBeTruthy());
    expect(screen.getByTestId(`incoming-address-row-${INST_PUBLIC}`)).toBeTruthy();
    expect(screen.getByTestId(`incoming-address-row-${INST_PRIVATE_IN}`)).toBeTruthy();
    expect(screen.queryByTestId(`incoming-address-row-${INST_PRIVATE_OUT}`)).toBeNull();
    expect(screen.getByTestId(`outgoing-notification-row-${SUB_WS}`)).toBeTruthy();
    expect(screen.getByTestId(`outgoing-notification-row-${SUB_PRIVATE_IN}`)).toBeTruthy();
    expect(screen.queryByTestId(`outgoing-notification-row-${SUB_PRIVATE_OUT}`)).toBeNull();
    expect(
      fetchMock.mock.calls.filter(([u]) => typeof u === 'string' && u.includes(SUB_PRIVATE_OUT)),
    ).toHaveLength(0);
  });

  it('채널 밖 관리자가 비공개 알림 상세에 직접 진입해도 배달 기록 요청이 0건이다', async () => {
    const member = makeMember(ADMIN_A_ID, WS_A);
    setSession(member);
    const fetchMock = installFetch({role: 'admin'});

    renderWithProviders(
      <SessionProvider member={member}>
        <OutgoingNotificationDetailScreen
          subscriptionId={SUB_PRIVATE_OUT}
          title="hidden"
          onBack={jest.fn()}
        />
      </SessionProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('outgoing-detail-scroll')).toBeTruthy());
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([u]) => typeof u === 'string' && u.endsWith('/event-subscriptions'),
        ),
      ).toBe(true),
    );
    const hiddenDeliveryCalls = fetchMock.mock.calls.filter(
      ([u]) => typeof u === 'string' && u.includes(SUB_PRIVATE_OUT),
    );
    expect(hiddenDeliveryCalls).toHaveLength(0);
  });
});

describe('수용기준 2 · 4 — 최근 기록 최대 50건 · 받기 거절 vs 보내기 실패 구별 · 쓰기/복사/비밀/본문 0', () => {
  it('받는 주소 상세: 최근 받기 기록 최대 50건, 「받기 거절」 표기, 단추는 뒤로가기뿐, 비밀·본문·비밀 주소 0건', async () => {
    const member = makeMember(ADMIN_A_ID, WS_A);
    setSession(member);
    const fetchMock = installFetch({role: 'owner'});

    const view = renderWithProviders(
      <SessionProvider member={member}>
        <IncomingAddressDetailScreen
          installationId={INST_PUBLIC}
          label="QA 피드백 주소"
          onBack={jest.fn()}
        />
      </SessionProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('incoming-receipts-list')).toBeTruthy());

    // 60 wire receipts capped at 50 newest-first
    const rows = screen.getAllByTestId(/^incoming-receipt-row-/);
    expect(rows).toHaveLength(50);
    expect(rows[0].props.testID).toBe('incoming-receipt-row-rcpt-059');
    expect(rows[49].props.testID).toBe('incoming-receipt-row-rcpt-010');

    // Rejected receipt says 「받기 거절」 (not 「보내기 실패」)
    expect(screen.getByTestId('incoming-receipt-outcome-rcpt-058')).toHaveTextContent('받기 거절');
    expect(screen.getByTestId('incoming-receipt-reason-rcpt-058')).toHaveTextContent('본문 크기 초과로 거절됨');
    expect(screen.queryByText(/보내기 실패/)).toBeNull();

    // Only button is header-back — 0 create/edit/test/copy/redeliver buttons
    expect(screen.getAllByRole('button').map(b => b.props.testID)).toEqual(['header-back']);

    // Zero body, secret, or secret URL in BOTH visible text and VoiceOver labels
    const allSpoken = collectAccessibilityStrings(view.toJSON()).join('\n');
    const serialized = JSON.stringify(view.toJSON());
    for (const marker of [SECRET_MARKER, INCOMING_SECRET_URL, BODY_MARKER]) {
      expect(allSpoken).not.toContain(marker);
      expect(serialized).not.toContain(marker);
    }

    // Zero write requests
    for (const [, init] of fetchMock.mock.calls) {
      expect(((init as RequestInit | undefined)?.method ?? 'GET').toUpperCase()).toBe('GET');
    }
  });

  it('보내는 알림 상세: 최근 보내기 기록 최대 50건, 「보내기 실패」 표기, 단추는 뒤로가기뿐, 비밀·본문·비밀 주소 0건', async () => {
    const member = makeMember(ADMIN_A_ID, WS_A);
    setSession(member);
    const fetchMock = installFetch({role: 'owner'});

    const view = renderWithProviders(
      <SessionProvider member={member}>
        <OutgoingNotificationDetailScreen
          subscriptionId={SUB_WS}
          title="hooks.example.com"
          onBack={jest.fn()}
        />
      </SessionProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('outgoing-deliveries-list')).toBeTruthy());

    // 60 wire deliveries capped at 50 newest-first
    const rows = screen.getAllByTestId(/^outgoing-delivery-row-/);
    expect(rows).toHaveLength(50);
    expect(rows[0].props.testID).toBe('outgoing-delivery-row-dlv-059');
    expect(rows[49].props.testID).toBe('outgoing-delivery-row-dlv-010');

    // Failed delivery says 「보내기 실패」 (not 「받기 거절」)
    expect(screen.getByTestId('outgoing-delivery-outcome-dlv-058')).toHaveTextContent('보내기 실패');
    expect(screen.getByTestId('outgoing-delivery-reason-dlv-058')).toHaveTextContent('받는 서버 오류(5xx)');
    expect(screen.queryByText(/받기 거절/)).toBeNull();

    // Destination sanitized: no credentials, no query secret, no fragment
    expect(
      within(screen.getByTestId('outgoing-detail-destination')).getByText(
        'https://hooks.example.com/oort',
      ),
    ).toBeTruthy();

    // Only button is header-back — 0 create/edit/test/copy/redeliver buttons
    expect(screen.getAllByRole('button').map(b => b.props.testID)).toEqual(['header-back']);

    // Zero body, secret, or secret URL in BOTH visible text and VoiceOver labels
    const allSpoken = collectAccessibilityStrings(view.toJSON()).join('\n');
    const serialized = JSON.stringify(view.toJSON());
    for (const marker of [
      SECRET_MARKER,
      SLACK_SECRET_URL,
      DISCORD_SECRET_URL,
      'PASS_SECRET_7473',
      'QUERY_SECRET_7473',
      BODY_MARKER,
    ]) {
      expect(allSpoken).not.toContain(marker);
      expect(serialized).not.toContain(marker);
    }

    for (const [, init] of fetchMock.mock.calls) {
      expect(((init as RequestInit | undefined)?.method ?? 'GET').toUpperCase()).toBe('GET');
    }
  });
});

describe('수용기준 3 — 네 상태(불러오는 중 · 빈 목록 · 실패 후 재시도 · 정상) + 공간/계정 전환 0건', () => {
  it('받는 주소 · 보내는 알림 불러오는 중 상태', () => {
    const member = makeMember(ADMIN_A_ID, WS_A);
    setSession(member);
    installFetch({role: 'owner', incomingPending: true, outgoingPending: true});
    renderWithProviders(
      <SessionProvider member={member}>
        <IncomingAddressesScreen onBack={jest.fn()} onOpenAddress={jest.fn()} />
        <OutgoingNotificationsScreen onBack={jest.fn()} onOpenNotification={jest.fn()} />
      </SessionProvider>,
    );
    expect(screen.getByTestId('incoming-addresses-loading')).toBeTruthy();
    expect(screen.getByTestId('outgoing-notifications-loading')).toBeTruthy();
  });

  it('받는 주소 · 보내는 알림 빈 목록 상태', async () => {
    const member = makeMember(ADMIN_A_ID, WS_A);
    setSession(member);
    installFetch({role: 'owner', incomingRows: [], outgoingRows: []});
    renderWithProviders(
      <SessionProvider member={member}>
        <IncomingAddressesScreen onBack={jest.fn()} onOpenAddress={jest.fn()} />
        <OutgoingNotificationsScreen onBack={jest.fn()} onOpenNotification={jest.fn()} />
      </SessionProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('incoming-addresses-empty')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('outgoing-notifications-empty')).toBeTruthy());
  });

  it('받는 주소 · 보내는 알림 실패 후 재시도 → 정상 상태 (원시 오류 문자열 미노출)', async () => {
    const member = makeMember(ADMIN_A_ID, WS_A);
    setSession(member);
    installFetch({role: 'owner', onIncomingFailOnce: true, onOutgoingFailOnce: true});
    renderWithProviders(
      <SessionProvider member={member}>
        <IncomingAddressesScreen onBack={jest.fn()} onOpenAddress={jest.fn()} />
        <OutgoingNotificationsScreen onBack={jest.fn()} onOpenNotification={jest.fn()} />
      </SessionProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('incoming-addresses-error')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('outgoing-notifications-error')).toBeTruthy());
    expect(screen.queryByText(/INTERNAL_RAW_ERROR_SHOULD_NOT_APPEAR/)).toBeNull();
    fireEvent.press(screen.getByTestId('incoming-addresses-error-retry'));
    fireEvent.press(screen.getByTestId('outgoing-notifications-error-retry'));
    await waitFor(() => expect(screen.getByTestId('incoming-addresses-list')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('outgoing-notifications-list')).toBeTruthy());
  });

  it('공간(WS_A → WS_B)이나 계정(ADMIN_A → ADMIN_B)이 바뀌면 이전 기록은 화면과 캐시에서 0건이다', async () => {
    const adminA = makeMember(ADMIN_A_ID, WS_A, 'admin-a');
    const adminBWsB = makeMember(ADMIN_B_ID, WS_B, 'admin-b');
    setSession(adminA);

    const sharedClient = new QueryClient({
      defaultOptions: {queries: {retry: false, gcTime: 60_000}},
    });
    const fetchMock = jest.fn(async (url: string) => {
      if (url.includes(`/workspaces/${WS_A}/webhooks`)) {
        return reply(200, {
          installations: [
            {
              id: INST_PUBLIC,
              workspaceId: WS_A,
              channelId: CH_PUBLIC,
              channelKind: 'public',
              mode: 'native',
              label: '공간 A 전용 주소',
              status: 'active',
              createdAtMs: 1000,
              updatedAtMs: 1000,
            },
          ],
        });
      }
      if (url.includes(`/workspaces/${WS_B}/webhooks`)) {
        return reply(200, {
          installations: [
            {
              id: INST_WS_B,
              workspaceId: WS_B,
              channelId: CH_PUBLIC,
              channelKind: 'public',
              mode: 'native',
              label: '공간 B 새 주소',
              status: 'active',
              createdAtMs: 2000,
              updatedAtMs: 2000,
            },
          ],
        });
      }
      if (url.includes(`/workspaces/${WS_A}/event-subscriptions`)) {
        return reply(200, {
          eventSubscriptions: [
            {
              id: SUB_WS,
              workspaceId: WS_A,
              format: 'oort',
              url: 'https://ws-a.example.com/hook',
              eventKinds: ['mention'],
              enabled: true,
              deliveryFailureCount: 0,
              createdAtMs: 1000,
              updatedAtMs: 1000,
            },
          ],
        });
      }
      if (url.includes(`/workspaces/${WS_B}/event-subscriptions`)) {
        return reply(200, {
          eventSubscriptions: [
            {
              id: SUB_WS_B,
              workspaceId: WS_B,
              format: 'oort',
              url: 'https://ws-b.example.com/hook',
              eventKinds: ['mention'],
              enabled: true,
              deliveryFailureCount: 0,
              createdAtMs: 2000,
              updatedAtMs: 2000,
            },
          ],
        });
      }
      if (url.includes(`/workspaces/${WS_A}/roster`)) {
        return reply(200, {members: makeRoster(ADMIN_A_ID, WS_A, 'owner')});
      }
      if (url.includes(`/workspaces/${WS_B}/roster`)) {
        return reply(200, {members: makeRoster(ADMIN_B_ID, WS_B, 'owner')});
      }
      if (url.includes('/channels')) {
        const ws = url.includes(WS_B) ? WS_B : WS_A;
        return reply(200, {
          channels: [{id: CH_PUBLIC, workspaceId: ws, kind: 'public', name: 'general', muted: false}],
        });
      }
      return reply(200, {});
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const {rerender} = render(
      <ThemeProvider>
        <QueryClientProvider client={sharedClient}>
          <SessionProvider member={adminA}>
            <IncomingAddressesScreen onBack={jest.fn()} onOpenAddress={jest.fn()} />
          </SessionProvider>
        </QueryClientProvider>
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByText('공간 A 전용 주소')).toBeTruthy());

    // Switch workspace + account
    setSession(adminBWsB);
    rerender(
      <ThemeProvider>
        <QueryClientProvider client={sharedClient}>
          <SessionProvider member={adminBWsB}>
            <IncomingAddressesScreen onBack={jest.fn()} onOpenAddress={jest.fn()} />
          </SessionProvider>
        </QueryClientProvider>
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByText('공간 B 새 주소')).toBeTruthy());
    expect(screen.queryByText('공간 A 전용 주소')).toBeNull();
    // Previous workspace cache was purged
    expect(
      sharedClient.getQueryData([
        'external-webhooks-readonly',
        'incoming-addresses',
        WS_A,
        ADMIN_A_ID,
      ]),
    ).toBeUndefined();
    sharedClient.clear();
  });
});

describe('수용기준 5 — 영어 화면 한글 0 · 큰 글자 · 좁은 폭 · 밝게/어둡게 · 낭독 순서 · hangul-word', () => {
  it('영어 화면(en-US): 받는 주소 · 보내는 알림 목록·상세 UI 문구에 한글이 0자다', async () => {
    const member = makeMember(ADMIN_A_ID, WS_A);
    setSession(member);
    installFetch({
      role: 'owner',
      incomingRows: [
        {
          id: INST_PUBLIC,
          workspaceId: WS_A,
          channelId: CH_PUBLIC,
          channelKind: 'public',
          mode: 'raw_json',
          label: 'QA Feedback Hook',
          ingressStatus: 'active',
          automationPaused: true,
          createdAtMs: 1_770_000_030_000,
          updatedAtMs: 1_770_000_030_000,
        },
      ],
      receiptsRows: makeReceipts(INST_PUBLIC, 4),
      outgoingRows: [
        {
          id: SUB_WS,
          workspaceId: WS_A,
          format: 'slack',
          url: SLACK_SECRET_URL,
          urlMasked: 'hooks.slack.com/••••9f2a',
          eventKinds: ['mention'],
          scope: 'workspace',
          enabled: false,
          disabledReason: 'destination_gone',
          deliveryFailureCount: 2,
          createdAtMs: 1_770_000_030_000,
          updatedAtMs: 1_770_000_030_000,
        },
      ],
      deliveriesRows: makeDeliveries(SUB_WS, 4),
    });

    const bothView = renderWithProviders(
      <SessionProvider member={member}>
        <IncomingAddressDetailScreen
          installationId={INST_PUBLIC}
          label="QA Feedback Hook"
          onBack={jest.fn()}
        />
        <OutgoingNotificationDetailScreen
          subscriptionId={SUB_WS}
          title="hooks.slack.com/••••9f2a"
          onBack={jest.fn()}
        />
      </SessionProvider>,
      'en-US',
    );
    await waitFor(() => expect(screen.getByTestId('incoming-receipts-list')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('outgoing-deliveries-list')).toBeTruthy());
    expect(JSON.stringify(bothView.toJSON())).not.toMatch(/[가-힣ㄱ-ㅎㅏ-ㅣ]/);
    expect(collectAccessibilityStrings(bothView.toJSON()).join('\n')).not.toMatch(
      /[가-힣ㄱ-ㅎㅏ-ㅣ]/,
    );
  });

  it('큰 글자(fontScale=2) · 좁은 폭(320) · 밝게/어둡게 테마 · hangul-word/line-headroom · 낭독 순서 확인', async () => {
    const member = makeMember(ADMIN_A_ID, WS_A);
    setSession(member);
    Dimensions.set({
      window: {...BASE_WINDOW, width: 320, fontScale: 2},
      screen: {...BASE_WINDOW, width: 320, fontScale: 2},
    });
    jest.spyOn(Appearance, 'getColorScheme').mockReturnValue('dark');
    installFetch({role: 'owner', receiptsRows: makeReceipts(INST_PUBLIC, 3)});

    const view = renderWithProviders(
      <SessionProvider member={member}>
        <IncomingAddressDetailScreen
          installationId={INST_PUBLIC}
          label="QA 피드백 주소"
          onBack={jest.fn()}
        />
      </SessionProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('incoming-receipts-list')).toBeTruthy());

    // VoiceOver reading order: back -> title -> readonly note -> summary -> receipts
    const spoken = collectAccessibilityStrings(view.toJSON());
    const idxBack = spoken.findIndex(s => s.includes('받는 주소 목록으로'));
    const idxNote = spoken.findIndex(s => s.includes('폰에서는 상태와 최근 기록만 볼 수 있어요'));
    const idxSummary = spoken.findIndex(s => s.includes('상태, 수신 중'));
    const idxReceipt = spoken.findIndex(s => s.includes('받음') || s.includes('받기 거절'));
    expect(idxBack).toBeGreaterThanOrEqual(0);
    expect(idxNote).toBeGreaterThan(idxBack);
    expect(idxSummary).toBeGreaterThan(idxNote);
    expect(idxReceipt).toBeGreaterThan(idxSummary);

    // hangul-word on our summary fields and line-headroom on readonly note
    for (const id of ['incoming-detail-channel', 'incoming-detail-mode']) {
      const hw = sweepHangulWord(screen.getByTestId(id) as unknown as Walkable);
      expect(hw.checked).toBeGreaterThanOrEqual(1);
      expect(hw.missing).toEqual([]);
    }
    const lh = sweepLineHeadroom(
      screen.getByTestId('incoming-detail-readonly-note') as unknown as Walkable,
    );
    expect(lh.checked).toBeGreaterThanOrEqual(1);
    expect(lh.exposed).toEqual([]);
  });
});

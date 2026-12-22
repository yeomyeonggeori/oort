import type {Member, MembershipRole, RosterMember} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {
  act,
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
import {useSetPresence} from '../src/features/profile/selfStatus';
import {
  EXTERNAL_WEBHOOKS_QUERY_ROOT,
  externalWebhooksKeys,
} from '../src/features/webhooks/queries';
import {workspaceKeys} from '../src/features/workspace/queries';
import {createMobileLocaleController} from '../src/i18n/controller';
import {MobileLocaleProvider} from '../src/i18n/LocaleProvider';
import {INITIAL_NAV, navReducer, type NavState} from '../src/nav/state';
import {createQueryClient} from '../src/query/queryClient';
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
// wh-U6 (#7473) — 폰 AI 시트 「외부 연결」에서 들어오는 웹훅와 나가는 웹훅을 읽기 전용으로 보기.
//
// Acceptance 대조:
//   1. 소유자·관리자에게 두 줄. 비관리자(담당 사람 포함)·게스트·미해결 명부는 입구 0 · 주소 요청 0.
//      채널 밖 관리자의 비공개 알림·비공개 주소도 0.
//   2. 두 목록 각각 상태와 최근 기록 최대 50건을 웹과 같은 계약으로 대조. 거절된 받기와 실패한 보내기 구별.
//   3. 빈 목록 · 불러오는 중 · 실패 후 재시도 · 정상 네 상태. 공간이나 계정이 바뀌면 이전 기록 0건.
//   4. 만들기·변경·시험·복사·다시 보내기 단추 0 · 쓰기 요청 0. 본문·비밀·비밀 주소는 화면·낭독 모두 0.
//   5. 일곱 언어 사전 · 영어 화면 새 한글 0 · 낭독 순서 · 큰 글자 · 좁은 폭 · 밝게/어둡게 렌더 확인.
// =============================================================================

const BASE = 'https://api.example.test';
const WS_A = '22222222-2222-4222-8222-222222222201';
const WS_B = '22222222-2222-4222-8222-222222222202';
const ADMIN_A_ID = '11111111-1111-4111-8111-111111111101';
const ADMIN_B_ID = '11111111-1111-4111-8111-111111111102';
const MEMBER_ID = '11111111-1111-4111-8111-111111111103';

const CH_PUBLIC = '33333333-3333-4333-8333-333333333301';
const CH_PRIVATE_IN = '33333333-3333-4333-8333-333333333302';
const CH_PRIVATE_OUT = '33333333-3333-4333-8333-333333333303';
const CH_PUBLIC_UNJOINED = '33333333-3333-4333-8333-333333333304';

const INST_PUBLIC = '44444444-4444-4444-8444-444444444401';
const INST_PRIVATE_IN = '44444444-4444-4444-8444-444444444402';
const INST_PRIVATE_OUT = '44444444-4444-4444-8444-444444444403';
const INST_PUBLIC_UNJOINED = '44444444-4444-4444-8444-444444444404';
const INST_WS_B = '44444444-4444-4444-8444-444444444499';

const SUB_WS = '55555555-5555-4555-8555-555555555501';
const SUB_PRIVATE_IN = '55555555-5555-4555-8555-555555555502';
const SUB_PRIVATE_OUT = '55555555-5555-4555-8555-555555555503';
const SUB_PUBLIC_UNJOINED = '55555555-5555-4555-8555-555555555504';
const SUB_WS_B = '55555555-5555-4555-8555-555555555599';

const SECRET_MARKER = 'whsec_' + '0'.repeat(32);
const INCOMING_SECRET_URL = '/hooks/' + '0'.repeat(24);
const SLACK_SECRET_URL = [
  'https://hooks.slack.com',
  'services',
  '0'.repeat(8),
  '0'.repeat(8),
  '0'.repeat(16),
].join('/');
const DISCORD_SECRET_URL = [
  'https://discord.com',
  'api',
  'webhooks',
  '0'.repeat(10),
  '0'.repeat(24),
].join('/');
const GENERIC_PATH_SECRET = '0'.repeat(24);
const CREDENTIAL_PASS_MARKER = '0'.repeat(20);
const CREDENTIAL_QUERY_MARKER = '0'.repeat(22);
const CREDENTIAL_URL = `https://svc:${CREDENTIAL_PASS_MARKER}@receiver.example.test/v1/ingest/${GENERIC_PATH_SECRET}?token=${CREDENTIAL_QUERY_MARKER}#frag`;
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
    label: '공개 채널 수신 주소',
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
    urlMasked: 'hooks.slack.com/••••0000',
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
    urlMasked: 'discord.com/••••0000',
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

function collectAllTreeStrings(
  node: unknown,
  out: string[] = [],
  seen = new Set<unknown>(),
): string[] {
  if (typeof node === 'string') {
    out.push(node);
    return out;
  }
  if (!node || typeof node !== 'object' || seen.has(node)) return out;
  seen.add(node);
  const candidate = node as {
    props?: Record<string, unknown>;
    children?: unknown[];
  };
  if (candidate.props) {
    for (const [key, value] of Object.entries(candidate.props)) {
      if (key === 'children') continue;
      if (typeof value === 'string') out.push(value);
    }
  }
  if (Array.isArray(candidate.children)) {
    for (const child of candidate.children) {
      collectAllTreeStrings(child, out, seen);
    }
  }
  return out;
}

function collectAccessibilityStrings(
  node: unknown,
  out: string[] = [],
  seen = new Set<unknown>(),
): string[] {
  if (!node || typeof node !== 'object' || seen.has(node)) return out;
  seen.add(node);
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
      else collectAccessibilityStrings(child, out, seen);
    }
  }
  return out;
}

function countCachedRows(client: QueryClient, prefix: readonly unknown[]): number {
  return client
    .getQueryCache()
    .findAll({queryKey: prefix})
    .reduce((sum, query) => {
      const data = query.state.data;
      return sum + (Array.isArray(data) ? data.length : data !== undefined ? 1 : 0);
    }, 0);
}

function assertPaneAndAppClean(
  viewJson: unknown,
  paneTestId: string,
  globalForbidden: readonly string[],
  paneForbidden: readonly string[],
): void {
  const allVisible = collectAllTreeStrings(viewJson).join('\n');
  const allSpoken = collectAccessibilityStrings(viewJson).join('\n');
  for (const token of globalForbidden) {
    expect(allVisible).not.toContain(token);
    expect(allSpoken).not.toContain(token);
  }
  const pane = screen.getByTestId(paneTestId);
  const paneVisible = collectAllTreeStrings(pane).join('\n');
  const paneSpoken = collectAccessibilityStrings(pane).join('\n');
  for (const token of [...globalForbidden, ...paneForbidden]) {
    expect(paneVisible).not.toContain(token);
    expect(paneSpoken).not.toContain(token);
  }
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
    realtimeWebSocketUrl: 'wss://api.example.test/connection/websocket',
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
  it('들어오는 웹훅 · 나가는 웹훅: 목록 → 상세(식별자만 보관) → 뒤로 → 목록 → 뒤로 → 닫힘, 상호 배타적', () => {
    let state: NavState = navReducer(INITIAL_NAV, {type: 'openIncomingAddressesList'});
    expect(state.incomingAddresses).toEqual({kind: 'list'});
    state = navReducer(state, {
      type: 'openIncomingAddress',
      installationId: INST_PUBLIC,
    });
    expect(state.incomingAddresses).toEqual({
      kind: 'detail',
      installationId: INST_PUBLIC,
    });
    expect(Object.keys(state.incomingAddresses!)).toEqual(['kind', 'installationId']);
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
    });
    expect(out.outgoingNotifications).toEqual({
      kind: 'detail',
      subscriptionId: SUB_WS,
    });
    expect(Object.keys(out.outgoingNotifications!)).toEqual(['kind', 'subscriptionId']);
    expect(navReducer(out, {type: 'closeExternalWebhooks'}).outgoingNotifications).toBeNull();
    expect(navReducer(out, {type: 'openAppsList'}).outgoingNotifications).toBeNull();
  });
});

describe('수용기준 1 — 역할 경계 · 비관리자 요청 0 · 채널 밖 비공개 알림 0', () => {
  it.each<MembershipRole>(['owner', 'admin'])(
    '%s 역할에게는 AI 시트 「외부 연결」 묶음에 들어오는 웹훅 · 나가는 웹훅 두 줄이 선다',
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

  it('비관리자(담당 사람 포함)가 들어오는 웹훅 · 나가는 웹훅 화면에 직접 진입해도 주소·알림 요청이 0개다', async () => {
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

  it('채널 밖 관리자가 비공개 알림 상세에 직접 진입해도 배달 기록 요청이 0건이고 공통 제목만 남는다', async () => {
    const member = makeMember(ADMIN_A_ID, WS_A);
    setSession(member);
    const fetchMock = installFetch({role: 'admin'});

    const view = renderWithProviders(
      <SessionProvider member={member}>
        <OutgoingNotificationDetailScreen
          subscriptionId={SUB_PRIVATE_OUT}
          onBack={jest.fn()}
        />
      </SessionProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('outgoing-detail-unavailable')).toBeTruthy());
    expect(screen.getByTestId('outgoing-detail-title')).toHaveTextContent('나가는 웹훅');
    expect(screen.queryByTestId('outgoing-detail-summary')).toBeNull();
    const spoken = collectAccessibilityStrings(view.toJSON()).join('\n');
    expect(spoken).not.toContain('discord.com');
    const hiddenDeliveryCalls = fetchMock.mock.calls.filter(
      ([u]) => typeof u === 'string' && u.includes(SUB_PRIVATE_OUT),
    );
    expect(hiddenDeliveryCalls).toHaveLength(0);
  });
});

describe('High 1 · Medium 1 회귀 — 권한 · 채널 가입 변경 · 404 · 세션 전환 뒤 이전 값 0건', () => {
  it('들어오는 웹훅 상세가 열린 상태에서 권한이 멤버로 바뀌면 제목·채널·요약·기록이 화면과 낭독에서 모두 사라진다', async () => {
    const member = makeMember(ADMIN_A_ID, WS_A);
    setSession(member);
    let currentRole: MembershipRole = 'owner';

    const sharedClient = new QueryClient({
      defaultOptions: {queries: {retry: false, gcTime: 60_000}},
    });
    globalThis.fetch = jest.fn(async (url: string) => {
      if (url.includes('/roster')) {
        return reply(200, {members: makeRoster(ADMIN_A_ID, WS_A, currentRole)});
      }
      if (url.includes('/channels') && !url.includes('/messages')) {
        return reply(200, {
          channels: [
            {id: CH_PUBLIC, workspaceId: WS_A, kind: 'public', name: 'general', muted: false},
            {id: CH_PRIVATE_IN, workspaceId: WS_A, kind: 'private', name: 'ops-private', muted: false},
          ],
        });
      }
      if (url.endsWith('/webhooks')) {
        return reply(200, {installations: DEFAULT_INCOMING});
      }
      if (url.includes('/webhooks/') && url.endsWith('/receipts')) {
        return reply(200, {receipts: makeReceipts(INST_PRIVATE_IN, 3)});
      }
      return reply(200, {});
    }) as unknown as typeof fetch;

    const view = render(
      <ThemeProvider>
        <QueryClientProvider client={sharedClient}>
          <SessionProvider member={member}>
            <IncomingAddressDetailScreen
              installationId={INST_PRIVATE_IN}
              onBack={jest.fn()}
            />
          </SessionProvider>
        </QueryClientProvider>
      </ThemeProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('incoming-receipts-list')).toBeTruthy());
    expect(screen.getByTestId('incoming-detail-title')).toHaveTextContent('내가 든 비공개 주소');
    expect(
      within(screen.getByTestId('incoming-detail-channel')).getByText('#ops-private'),
    ).toBeTruthy();

    // Role revoked to member while detail is open
    currentRole = 'member';
    await act(async () => {
      await sharedClient.invalidateQueries({queryKey: ['roster', WS_A]});
    });

    await waitFor(() => expect(screen.getByTestId('incoming-detail-denied')).toBeTruthy());
    expect(screen.getByTestId('incoming-detail-title')).toHaveTextContent('들어오는 웹훅');
    expect(screen.queryByTestId('incoming-detail-summary')).toBeNull();
    expect(screen.queryByTestId('incoming-receipts-list')).toBeNull();

    const serialized = JSON.stringify(view.toJSON());
    const spoken = collectAccessibilityStrings(view.toJSON()).join('\n');
    for (const prior of ['내가 든 비공개 주소', 'ops-private', 'rcpt-002', '본문 크기 초과로 거절됨']) {
      expect(serialized).not.toContain(prior);
      expect(spoken).not.toContain(prior);
    }
    sharedClient.clear();
  });

  it('실제 서버 응답(channelKind 없음)에서 이전 목록이 남은 채 비공개 채널 탈퇴가 먼저 반영돼도 상세 제목·요약·기록이 화면과 낭독에서 즉시 사라진다', async () => {
    const member = makeMember(ADMIN_A_ID, WS_A);
    setSession(member);
    let inPrivateChannel = true;
    let holdListRefetch = false;
    const releaseHeldRefetches: Array<() => void> = [];

    const sharedClient = new QueryClient({
      defaultOptions: {queries: {retry: false, gcTime: 60_000}},
    });
    globalThis.fetch = jest.fn(async (url: string) => {
      if (url.includes('/roster')) {
        return reply(200, {members: makeRoster(ADMIN_A_ID, WS_A, 'admin')});
      }
      if (url.includes('/channels') && !url.includes('/messages')) {
        return reply(200, {
          channels: inPrivateChannel
            ? [
                {id: CH_PUBLIC, workspaceId: WS_A, kind: 'public', name: 'general', muted: false},
                {id: CH_PRIVATE_IN, workspaceId: WS_A, kind: 'private', name: 'ops-private', muted: false},
              ]
            : [{id: CH_PUBLIC, workspaceId: WS_A, kind: 'public', name: 'general', muted: false}],
        });
      }
      if (url.endsWith('/webhooks')) {
        if (holdListRefetch) {
          return new Promise<Response>(resolve => {
            releaseHeldRefetches.push(() => resolve(reply(200, {installations: []})));
          });
        }
        // Real engine WebhookInstallationDto shape: NO channelKind, NO workspaceId
        return reply(200, {
          installations: [
            {
              id: INST_PRIVATE_IN,
              channelId: CH_PRIVATE_IN,
              authorMemberId: ADMIN_A_ID,
              mode: 'native',
              label: '비공개 실제응답 주소',
              status: 'active',
              createdAtMs: 1_770_000_020_000,
              updatedAtMs: 1_770_000_020_000,
            },
          ],
        });
      }
      if (url.includes('/webhooks/') && url.endsWith('/receipts')) {
        return reply(200, {receipts: makeReceipts(INST_PRIVATE_IN, 3)});
      }
      return reply(200, {});
    }) as unknown as typeof fetch;

    const view = render(
      <ThemeProvider>
        <QueryClientProvider client={sharedClient}>
          <SessionProvider member={member}>
            <IncomingAddressDetailScreen
              installationId={INST_PRIVATE_IN}
              onBack={jest.fn()}
            />
          </SessionProvider>
        </QueryClientProvider>
      </ThemeProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('incoming-receipts-list')).toBeTruthy());
    expect(screen.getByTestId('incoming-detail-title')).toHaveTextContent('비공개 실제응답 주소');

    // Channel leave arrives FIRST while list refetch is still pending (prior installations list stays cached)
    inPrivateChannel = false;
    holdListRefetch = true;
    await act(async () => {
      await sharedClient.invalidateQueries({queryKey: ['channels', WS_A]});
    });

    await waitFor(() => expect(screen.getByTestId('incoming-detail-unavailable')).toBeTruthy());
    expect(screen.getByTestId('incoming-detail-title')).toHaveTextContent('들어오는 웹훅');
    expect(screen.queryByTestId('incoming-detail-summary')).toBeNull();
    expect(screen.queryByTestId('incoming-receipts-list')).toBeNull();

    const serialized = JSON.stringify(view.toJSON());
    const spoken = collectAccessibilityStrings(view.toJSON()).join('\n');
    for (const prior of ['비공개 실제응답 주소', 'ops-private', 'rcpt-002', '본문 크기 초과로 거절됨']) {
      expect(serialized).not.toContain(prior);
      expect(spoken).not.toContain(prior);
    }
    view.unmount();
    for (const release of releaseHeldRefetches) release();
    await sharedClient.cancelQueries();
    sharedClient.clear();
  });

  it('받기 기록이 404를 돌려주면 기존 목록이 남아 있어도 제목·요약·기록을 모두 가린다', async () => {
    const member = makeMember(ADMIN_A_ID, WS_A);
    setSession(member);
    let receipts404 = false;

    const sharedClient = new QueryClient({
      defaultOptions: {queries: {retry: false, gcTime: 60_000}},
    });
    globalThis.fetch = jest.fn(async (url: string) => {
      if (url.includes('/roster')) {
        return reply(200, {members: makeRoster(ADMIN_A_ID, WS_A, 'admin')});
      }
      if (url.includes('/channels') && !url.includes('/messages')) {
        return reply(200, {
          channels: [
            {id: CH_PRIVATE_IN, workspaceId: WS_A, kind: 'private', name: 'ops-private', muted: false},
          ],
        });
      }
      if (url.endsWith('/webhooks')) {
        return reply(200, {installations: DEFAULT_INCOMING});
      }
      if (url.includes('/webhooks/') && url.endsWith('/receipts')) {
        if (receipts404) return reply(404, {error: {message: 'not found'}});
        return reply(200, {receipts: makeReceipts(INST_PRIVATE_IN, 3)});
      }
      return reply(200, {});
    }) as unknown as typeof fetch;

    const view = render(
      <ThemeProvider>
        <QueryClientProvider client={sharedClient}>
          <SessionProvider member={member}>
            <IncomingAddressDetailScreen
              installationId={INST_PRIVATE_IN}
              onBack={jest.fn()}
            />
          </SessionProvider>
        </QueryClientProvider>
      </ThemeProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('incoming-receipts-list')).toBeTruthy());
    expect(screen.getByTestId('incoming-detail-title')).toHaveTextContent('내가 든 비공개 주소');

    receipts404 = true;
    await act(async () => {
      await sharedClient.invalidateQueries({
        queryKey: ['external-webhooks-readonly', 'incoming-receipts'],
      });
    });

    await waitFor(() => expect(screen.getByTestId('incoming-detail-unavailable')).toBeTruthy());
    expect(screen.getByTestId('incoming-detail-title')).toHaveTextContent('들어오는 웹훅');
    expect(screen.queryByTestId('incoming-detail-summary')).toBeNull();
    expect(screen.queryByTestId('incoming-receipts-list')).toBeNull();

    const serialized = JSON.stringify(view.toJSON());
    const spoken = collectAccessibilityStrings(view.toJSON()).join('\n');
    for (const prior of ['내가 든 비공개 주소', 'ops-private', 'rcpt-002']) {
      expect(serialized).not.toContain(prior);
      expect(spoken).not.toContain(prior);
    }
    sharedClient.clear();
  });

  it('나가는 웹훅 상세: 권한 상실 · 채널 탈퇴(channelKind 없음) · 배달 기록 404 뒤 이전 목적지·요약·기록이 화면과 낭독에서 모두 사라진다', async () => {
    const member = makeMember(ADMIN_A_ID, WS_A);
    setSession(member);
    let currentRole: MembershipRole = 'owner';
    let inPrivateChannel = true;
    let deliveries404 = false;
    let holdListRefetch = false;

    let deliveryFetchCount = 0;
    const releaseHeldRefetches: Array<() => void> = [];
    const sharedClient = new QueryClient({
      defaultOptions: {queries: {retry: false, gcTime: 60_000}},
    });
    globalThis.fetch = jest.fn(async (url: string) => {
      if (url.includes('/roster')) {
        return reply(200, {members: makeRoster(ADMIN_A_ID, WS_A, currentRole)});
      }
      if (url.includes('/channels') && !url.includes('/messages')) {
        return reply(200, {
          channels: inPrivateChannel
            ? [
                {id: CH_PUBLIC, workspaceId: WS_A, kind: 'public', name: 'general', muted: false},
                {id: CH_PRIVATE_IN, workspaceId: WS_A, kind: 'private', name: 'ops-private', muted: false},
              ]
            : [{id: CH_PUBLIC, workspaceId: WS_A, kind: 'public', name: 'general', muted: false}],
        });
      }
      if (url.endsWith('/event-subscriptions')) {
        if (holdListRefetch) {
          return new Promise<Response>(resolve => {
            releaseHeldRefetches.push(() => resolve(reply(200, {eventSubscriptions: []})));
          });
        }
        // Channel-scoped subscription WITHOUT channelKind/privateChannel
        return reply(200, {
          eventSubscriptions: [
            {
              id: SUB_PRIVATE_IN,
              workspaceId: WS_A,
              format: 'slack',
              url: SLACK_SECRET_URL,
              urlMasked: 'hooks.slack.com/••••0000',
              eventKinds: ['work.status_changed'],
              scope: 'channel',
              channelIds: [CH_PRIVATE_IN],
              enabled: true,
              deliveryFailureCount: 0,
              createdAtMs: 1_770_000_020_000,
              updatedAtMs: 1_770_000_020_000,
            },
          ],
        });
      }
      if (url.includes('/event-subscriptions/') && url.endsWith('/deliveries')) {
        deliveryFetchCount += 1;
        if (deliveries404) return reply(404, {error: {message: 'not found'}});
        return reply(200, {deliveries: makeDeliveries(SUB_PRIVATE_IN, 3)});
      }
      return reply(200, {});
    }) as unknown as typeof fetch;

    const view = render(
      <ThemeProvider>
        <QueryClientProvider client={sharedClient}>
          <SessionProvider member={member}>
            <OutgoingNotificationDetailScreen
              subscriptionId={SUB_PRIVATE_IN}
              onBack={jest.fn()}
            />
          </SessionProvider>
        </QueryClientProvider>
      </ThemeProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('outgoing-deliveries-list')).toBeTruthy());
    expect(screen.getByTestId('outgoing-detail-title')).toHaveTextContent('hooks.slack.com/••••0000');
    expect(
      within(screen.getByTestId('outgoing-detail-scope')).getByText('#ops-private'),
    ).toBeTruthy();

    // 1) Deliveries 404 hides title + summary + deliveries and blocks further delivery fetches until server re-allows
    deliveries404 = true;
    await act(async () => {
      await sharedClient.invalidateQueries({
        queryKey: ['external-webhooks-readonly', 'outgoing-deliveries'],
      });
    });
    await waitFor(() => expect(screen.getByTestId('outgoing-detail-unavailable')).toBeTruthy());
    expect(screen.getByTestId('outgoing-detail-title')).toHaveTextContent('나가는 웹훅');
    expect(screen.queryByTestId('outgoing-detail-summary')).toBeNull();
    for (const prior of ['hooks.slack.com/••••0000', 'ops-private', 'dlv-002']) {
      expect(JSON.stringify(view.toJSON())).not.toContain(prior);
      expect(collectAccessibilityStrings(view.toJSON()).join('\n')).not.toContain(prior);
    }

    // Cannot re-request deliveries while hidden by 404
    const countAfter404 = deliveryFetchCount;
    deliveries404 = false;
    await act(async () => {
      await sharedClient.invalidateQueries({
        queryKey: ['external-webhooks-readonly', 'outgoing-deliveries'],
      });
    });
    expect(deliveryFetchCount).toBe(countAfter404);
    expect(screen.getByTestId('outgoing-detail-unavailable')).toBeTruthy();

    // Server re-allows via fresh list refresh -> deliveries reload so we can verify channel leave
    await act(async () => {
      await sharedClient.invalidateQueries({
        queryKey: ['external-webhooks-readonly', 'outgoing-notifications'],
      });
    });
    await waitFor(() => expect(screen.getByTestId('outgoing-deliveries-list')).toBeTruthy());

    // 2) Channel leave reflected first while list refetch is held
    inPrivateChannel = false;
    holdListRefetch = true;
    await act(async () => {
      await sharedClient.invalidateQueries({queryKey: ['channels', WS_A]});
    });
    await waitFor(() => expect(screen.getByTestId('outgoing-detail-unavailable')).toBeTruthy());
    expect(screen.getByTestId('outgoing-detail-title')).toHaveTextContent('나가는 웹훅');
    expect(screen.queryByTestId('outgoing-detail-summary')).toBeNull();
    for (const prior of ['hooks.slack.com/••••0000', 'ops-private', 'dlv-002']) {
      expect(JSON.stringify(view.toJSON())).not.toContain(prior);
      expect(collectAccessibilityStrings(view.toJSON()).join('\n')).not.toContain(prior);
    }

    // 3) Role revoked to member shows denied with generic title only
    currentRole = 'member';
    await act(async () => {
      await sharedClient.invalidateQueries({queryKey: ['roster', WS_A]});
    });
    await waitFor(() => expect(screen.getByTestId('outgoing-detail-denied')).toBeTruthy());
    expect(screen.getByTestId('outgoing-detail-title')).toHaveTextContent('나가는 웹훅');
    for (const prior of ['hooks.slack.com/••••0000', 'ops-private', 'dlv-002']) {
      expect(JSON.stringify(view.toJSON())).not.toContain(prior);
      expect(collectAccessibilityStrings(view.toJSON()).join('\n')).not.toContain(prior);
    }
    view.unmount();
    for (const release of releaseHeldRefetches) release();
    await sharedClient.cancelQueries();
    sharedClient.clear();
  });

  it('AppShell에서 상세 화면이 열린 채 공간·계정이 바뀌면 전환 즉시 외부 연결 층이 닫혀 이전 값이 화면과 낭독에 0건이다', async () => {
    const adminA = makeMember(ADMIN_A_ID, WS_A, 'admin-a');
    const adminBWsB = makeMember(ADMIN_B_ID, WS_B, 'admin-b');
    setSession(adminA);

    const sharedClient = new QueryClient({
      defaultOptions: {queries: {retry: false, gcTime: 60_000}},
    });
    globalThis.fetch = jest.fn(async (url: string) => {
      if (url.includes(`/workspaces/${WS_A}/webhooks/`) && url.endsWith('/receipts')) {
        return reply(200, {receipts: makeReceipts(INST_PUBLIC, 2)});
      }
      if (url.includes(`/workspaces/${WS_A}/webhooks`)) {
        return reply(200, {installations: DEFAULT_INCOMING});
      }
      if (url.includes(`/workspaces/${WS_B}/webhooks`)) {
        return reply(200, {installations: []});
      }
      if (url.includes(`/workspaces/${WS_A}/roster`)) {
        return reply(200, {members: makeRoster(ADMIN_A_ID, WS_A, 'owner')});
      }
      if (url.includes(`/workspaces/${WS_B}/roster`)) {
        return reply(200, {members: makeRoster(ADMIN_B_ID, WS_B, 'owner')});
      }
      if (url.includes('/channels') && !url.includes('/messages')) {
        const ws = url.includes(WS_B) ? WS_B : WS_A;
        return reply(200, {
          channels: [{id: CH_PUBLIC, workspaceId: ws, kind: 'public', name: 'general', muted: false}],
        });
      }
      if (url.includes('/work-sessions')) return reply(200, {workSessions: []});
      if (url.includes('/work-hosts')) return reply(200, {workHosts: []});
      if (url.includes('/read-state')) return reply(200, {read_states: []});
      if (url.includes('/approvals')) return reply(200, {approvals: []});
      if (url.includes('/pins')) return reply(200, {pins: []});
      if (url.includes('/plugins')) return reply(200, {plugins: [], toolPolicy: {plugins: []}});
      return reply(200, {});
    }) as unknown as typeof fetch;

    const view = render(
      <ThemeProvider>
        <QueryClientProvider client={sharedClient}>
          <AppShell member={adminA} />
        </QueryClientProvider>
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());

    // Open AI sheet -> incoming addresses -> detail
    fireEvent.press(screen.getByTestId('shell-plus'));
    fireEvent.press(screen.getByTestId('plus-menu-ai'));
    fireEvent.press(await waitFor(() => screen.getByTestId('ai-row-incoming')));
    fireEvent.press(await waitFor(() => screen.getByTestId(`incoming-address-row-${INST_PUBLIC}`)));
    await waitFor(() => expect(screen.getByTestId('incoming-receipts-list')).toBeTruthy());
    expect(screen.getByTestId('incoming-detail-title')).toHaveTextContent('공개 채널 수신 주소');

    // Switch workspace + account
    setSession(adminBWsB);
    view.rerender(
      <ThemeProvider>
        <QueryClientProvider client={sharedClient}>
          <AppShell member={adminBWsB} />
        </QueryClientProvider>
      </ThemeProvider>,
    );

    expect(screen.queryByTestId('incoming-address-detail-pane')).toBeNull();
    expect(screen.queryByTestId('incoming-addresses-pane')).toBeNull();
    const serialized = JSON.stringify(view.toJSON());
    const spoken = collectAccessibilityStrings(view.toJSON()).join('\n');
    expect(serialized).not.toContain('공개 채널 수신 주소');
    expect(spoken).not.toContain('공개 채널 수신 주소');
    view.unmount();
    await sharedClient.cancelQueries();
    sharedClient.clear();
  });

  it('Low 회귀 — AppShell에서 공간만(WS_A→WS_B) 또는 계정만(ADMIN_A→ADMIN_B) 바꿔도 전환 첫 화면부터 외부 연결 층과 이전 값이 0건이다', async () => {
    const adminAWsA = makeMember(ADMIN_A_ID, WS_A, 'admin-a');
    const adminAWsB = makeMember(ADMIN_A_ID, WS_B, 'admin-a');
    const adminBWsB = makeMember(ADMIN_B_ID, WS_B, 'admin-b');
    setSession(adminAWsA);

    const sharedClient = new QueryClient({
      defaultOptions: {queries: {retry: false, gcTime: 60_000}},
    });
    globalThis.fetch = jest.fn(async (url: string) => {
      if (url.includes(`/workspaces/${WS_A}/webhooks/`) && url.endsWith('/receipts')) {
        return reply(200, {receipts: makeReceipts(INST_PUBLIC, 2)});
      }
      if (url.includes(`/workspaces/${WS_A}/webhooks`)) {
        return reply(200, {installations: DEFAULT_INCOMING});
      }
      if (url.includes(`/workspaces/${WS_B}/webhooks/`) && url.endsWith('/receipts')) {
        return reply(200, {receipts: makeReceipts(INST_WS_B, 2)});
      }
      if (url.includes(`/workspaces/${WS_B}/webhooks`)) {
        return reply(200, {
          installations: [
            {
              id: INST_WS_B,
              workspaceId: WS_B,
              channelId: CH_PUBLIC,
              mode: 'native',
              label: '공간 B 전용 주소',
              status: 'active',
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
        return reply(200, {
          members: [
            ...makeRoster(ADMIN_A_ID, WS_B, 'owner'),
            ...makeRoster(ADMIN_B_ID, WS_B, 'owner'),
          ],
        });
      }
      if (url.includes('/channels') && !url.includes('/messages')) {
        const ws = url.includes(WS_B) ? WS_B : WS_A;
        return reply(200, {
          channels: [{id: CH_PUBLIC, workspaceId: ws, kind: 'public', name: 'general', muted: false}],
        });
      }
      if (url.includes('/work-sessions')) return reply(200, {workSessions: []});
      if (url.includes('/work-hosts')) return reply(200, {workHosts: []});
      if (url.includes('/read-state')) return reply(200, {read_states: []});
      if (url.includes('/approvals')) return reply(200, {approvals: []});
      if (url.includes('/pins')) return reply(200, {pins: []});
      if (url.includes('/plugins')) return reply(200, {plugins: [], toolPolicy: {plugins: []}});
      return reply(200, {});
    }) as unknown as typeof fetch;

    const view = render(
      <ThemeProvider>
        <QueryClientProvider client={sharedClient}>
          <AppShell member={adminAWsA} />
        </QueryClientProvider>
      </ThemeProvider>,
    );
    try {
      await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());

      // Open detail in WS_A as ADMIN_A
      fireEvent.press(screen.getByTestId('shell-plus'));
      fireEvent.press(screen.getByTestId('plus-menu-ai'));
      fireEvent.press(await waitFor(() => screen.getByTestId('ai-row-incoming')));
      fireEvent.press(await waitFor(() => screen.getByTestId(`incoming-address-row-${INST_PUBLIC}`)));
      await waitFor(() => expect(screen.getByTestId('incoming-receipts-list')).toBeTruthy());
      expect(screen.getByTestId('incoming-detail-title')).toHaveTextContent('공개 채널 수신 주소');

      // 1) Workspace-only change (same member ID, WS_A -> WS_B)
      setSession(adminAWsB);
      view.rerender(
        <ThemeProvider>
          <QueryClientProvider client={sharedClient}>
            <AppShell member={adminAWsB} />
          </QueryClientProvider>
        </ThemeProvider>,
      );
      expect(screen.queryByTestId('incoming-address-detail-pane')).toBeNull();
      expect(screen.queryByTestId('incoming-addresses-pane')).toBeNull();
      expect(collectAllTreeStrings(view.toJSON()).join('\n')).not.toContain('공개 채널 수신 주소');
      expect(collectAccessibilityStrings(view.toJSON()).join('\n')).not.toContain('공개 채널 수신 주소');

      // Open detail in WS_B as ADMIN_A
      fireEvent.press(screen.getByTestId('shell-plus'));
      fireEvent.press(screen.getByTestId('plus-menu-ai'));
      fireEvent.press(await waitFor(() => screen.getByTestId('ai-row-incoming')));
      fireEvent.press(await waitFor(() => screen.getByTestId(`incoming-address-row-${INST_WS_B}`)));
      await waitFor(() => expect(screen.getByTestId('incoming-receipts-list')).toBeTruthy());
      expect(screen.getByTestId('incoming-detail-title')).toHaveTextContent('공간 B 전용 주소');

      // 2) Account-only change (same workspace WS_B, ADMIN_A -> ADMIN_B)
      setSession(adminBWsB);
      view.rerender(
        <ThemeProvider>
          <QueryClientProvider client={sharedClient}>
            <AppShell member={adminBWsB} />
          </QueryClientProvider>
        </ThemeProvider>,
      );
      expect(screen.queryByTestId('incoming-address-detail-pane')).toBeNull();
      expect(screen.queryByTestId('incoming-addresses-pane')).toBeNull();
      expect(collectAllTreeStrings(view.toJSON()).join('\n')).not.toContain('공간 B 전용 주소');
      expect(collectAccessibilityStrings(view.toJSON()).join('\n')).not.toContain('공간 B 전용 주소');
    } finally {
      view.unmount();
      await sharedClient.cancelQueries();
      sharedClient.clear();
    }
  });

  it('High 1 회귀(AppShell 들어오는 웹훅) — 받기 기록 200 대조는 목록 유지, 404는 해당 비공개 항목을 목록·낭독에서도 제거, 403은 전체 차단', async () => {
    const member = makeMember(ADMIN_A_ID, WS_A);
    setSession(member);
    let receiptsStatus = 200;
    let receiptsCalls = 0;

    const sharedClient = new QueryClient({
      defaultOptions: {queries: {retry: false, gcTime: 60_000}},
    });
    globalThis.fetch = jest.fn(async (url: string) => {
      if (url.includes('/roster')) {
        return reply(200, {members: makeRoster(ADMIN_A_ID, WS_A, 'owner')});
      }
      if (url.includes('/channels') && !url.includes('/messages')) {
        return reply(200, {
          channels: [
            {id: CH_PUBLIC, workspaceId: WS_A, kind: 'public', name: 'general', muted: false},
            {id: CH_PRIVATE_IN, workspaceId: WS_A, kind: 'private', name: 'ops-private', muted: false},
          ],
        });
      }
      if (url.endsWith('/webhooks')) {
        return reply(200, {installations: DEFAULT_INCOMING});
      }
      if (url.includes('/webhooks/') && url.endsWith('/receipts')) {
        receiptsCalls += 1;
        if (receiptsStatus !== 200) {
          return reply(receiptsStatus, {error: {message: 'denied or missing'}});
        }
        return reply(200, {receipts: makeReceipts(INST_PRIVATE_IN, 3)});
      }
      if (url.includes('/work-sessions')) return reply(200, {workSessions: []});
      if (url.includes('/work-hosts')) return reply(200, {workHosts: []});
      if (url.includes('/read-state')) return reply(200, {read_states: []});
      if (url.includes('/approvals')) return reply(200, {approvals: []});
      if (url.includes('/pins')) return reply(200, {pins: []});
      if (url.includes('/plugins')) return reply(200, {plugins: [], toolPolicy: {plugins: []}});
      return reply(200, {});
    }) as unknown as typeof fetch;

    const view = render(
      <ThemeProvider>
        <QueryClientProvider client={sharedClient}>
          <AppShell member={member} />
        </QueryClientProvider>
      </ThemeProvider>,
    );
    try {
      await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());

      // Open AI sheet -> incoming list -> private detail
      fireEvent.press(screen.getByTestId('shell-plus'));
      fireEvent.press(screen.getByTestId('plus-menu-ai'));
      fireEvent.press(await waitFor(() => screen.getByTestId('ai-row-incoming')));
      await waitFor(() => expect(screen.getByTestId(`incoming-address-row-${INST_PRIVATE_IN}`)).toBeTruthy());
      fireEvent.press(screen.getByTestId(`incoming-address-row-${INST_PRIVATE_IN}`));
      await waitFor(() => expect(screen.getByTestId('incoming-receipts-list')).toBeTruthy());

      // 200 control: refetch receipts -> go back -> item remains in list
      await act(async () => {
        await sharedClient.invalidateQueries({
          queryKey: ['external-webhooks-readonly', 'incoming-receipts'],
        });
      });
      await waitFor(() => expect(screen.getByTestId('incoming-receipts-list')).toBeTruthy());
      fireEvent.press(within(screen.getByTestId('incoming-address-detail-pane')).getByTestId('header-back'));
      await waitFor(() => expect(screen.queryByTestId('incoming-address-detail-pane')).toBeNull());
      expect(screen.getByTestId(`incoming-address-row-${INST_PRIVATE_IN}`)).toBeTruthy();

      // Re-open private detail -> 404 hides detail AND removes item from list beneath
      fireEvent.press(screen.getByTestId(`incoming-address-row-${INST_PRIVATE_IN}`));
      await waitFor(() => expect(screen.getByTestId('incoming-receipts-list')).toBeTruthy());
      receiptsStatus = 404;
      await act(async () => {
        await sharedClient.invalidateQueries({
          queryKey: ['external-webhooks-readonly', 'incoming-receipts'],
        });
      });
      await waitFor(() => expect(screen.getByTestId('incoming-detail-unavailable')).toBeTruthy());
      assertPaneAndAppClean(
        view.toJSON(),
        'incoming-address-detail-pane',
        ['내가 든 비공개 주소', 'rcpt-002'],
        ['ops-private'],
      );

      // Further receipt invalidation issues 0 requests while hidden
      const callsAfter404 = receiptsCalls;
      await act(async () => {
        await sharedClient.invalidateQueries({
          queryKey: ['external-webhooks-readonly', 'incoming-receipts'],
        });
      });
      expect(receiptsCalls).toBe(callsAfter404);

      // Go back to list: 404 item (title + private channel) is 0 in both visible text and VoiceOver
      fireEvent.press(within(screen.getByTestId('incoming-address-detail-pane')).getByTestId('header-back'));
      await waitFor(() => expect(screen.queryByTestId('incoming-address-detail-pane')).toBeNull());
      expect(screen.queryByTestId(`incoming-address-row-${INST_PRIVATE_IN}`)).toBeNull();
      expect(screen.getByTestId(`incoming-address-row-${INST_PUBLIC}`)).toBeTruthy();
      assertPaneAndAppClean(
        view.toJSON(),
        'incoming-addresses-pane',
        ['내가 든 비공개 주소'],
        ['ops-private'],
      );

      // Open remaining public item -> 403 operator denial hides ENTIRE external webhooks (detail + list + AiSheet)
      receiptsStatus = 200;
      fireEvent.press(screen.getByTestId(`incoming-address-row-${INST_PUBLIC}`));
      await waitFor(() => expect(screen.getByTestId('incoming-detail-summary')).toBeTruthy());
      receiptsStatus = 403;
      await act(async () => {
        await sharedClient.invalidateQueries({
          queryKey: ['external-webhooks-readonly', 'incoming-receipts'],
        });
      });
      await waitFor(() => expect(screen.getByTestId('incoming-detail-denied')).toBeTruthy());

      // Go back to list -> list is ALREADY denied with 0 prior items in visible text & VoiceOver
      fireEvent.press(within(screen.getByTestId('incoming-address-detail-pane')).getByTestId('header-back'));
      await waitFor(() => expect(screen.queryByTestId('incoming-address-detail-pane')).toBeNull());
      expect(screen.getByTestId('incoming-addresses-denied')).toBeTruthy();
      expect(screen.queryByTestId(`incoming-address-row-${INST_PUBLIC}`)).toBeNull();
      assertPaneAndAppClean(
        view.toJSON(),
        'incoming-addresses-pane',
        ['공개 채널 수신 주소', '내가 든 비공개 주소'],
        ['ops-private'],
      );

      // Go back to home -> AiSheet also hides both external webhook entries until roster reconfirms admin
      fireEvent.press(within(screen.getByTestId('incoming-addresses-pane')).getByTestId('header-back'));
      await waitFor(() => expect(screen.queryByTestId('incoming-addresses-pane')).toBeNull());
      fireEvent.press(screen.getByTestId('shell-plus'));
      fireEvent.press(screen.getByTestId('plus-menu-ai'));
      expect(screen.getByTestId('ai-sheet')).toBeTruthy();
      expect(screen.queryByTestId('ai-row-incoming')).toBeNull();
      expect(screen.queryByTestId('ai-row-outgoing')).toBeNull();

      // Server re-allows via fresh roster confirmation -> entries return
      receiptsStatus = 200;
      await act(async () => {
        await sharedClient.invalidateQueries({queryKey: ['roster', WS_A]});
      });
      await waitFor(() => expect(screen.getByTestId('ai-row-incoming')).toBeTruthy());
      expect(screen.getByTestId('ai-row-outgoing')).toBeTruthy();
    } finally {
      view.unmount();
      await sharedClient.cancelQueries();
      sharedClient.clear();
    }
  });

  it('High 1 회귀(AppShell 나가는 웹훅) — 배달 기록 200 대조는 목록 유지, 404는 해당 비공개 항목을 목록·낭독에서도 제거, 403은 전체 차단', async () => {
    const member = makeMember(ADMIN_A_ID, WS_A);
    setSession(member);
    let deliveriesStatus = 200;
    let deliveriesCalls = 0;

    const sharedClient = new QueryClient({
      defaultOptions: {queries: {retry: false, gcTime: 60_000}},
    });
    globalThis.fetch = jest.fn(async (url: string) => {
      if (url.includes('/roster')) {
        return reply(200, {members: makeRoster(ADMIN_A_ID, WS_A, 'owner')});
      }
      if (url.includes('/channels') && !url.includes('/messages')) {
        return reply(200, {
          channels: [
            {id: CH_PUBLIC, workspaceId: WS_A, kind: 'public', name: 'general', muted: false},
            {id: CH_PRIVATE_IN, workspaceId: WS_A, kind: 'private', name: 'ops-private', muted: false},
          ],
        });
      }
      if (url.endsWith('/event-subscriptions')) {
        return reply(200, {eventSubscriptions: DEFAULT_OUTGOING});
      }
      if (url.includes('/event-subscriptions/') && url.endsWith('/deliveries')) {
        deliveriesCalls += 1;
        if (deliveriesStatus !== 200) {
          return reply(deliveriesStatus, {error: {message: 'denied or missing'}});
        }
        const subId = url.includes(SUB_PRIVATE_IN) ? SUB_PRIVATE_IN : SUB_WS;
        return reply(200, {deliveries: makeDeliveries(subId, 3)});
      }
      if (url.includes('/work-sessions')) return reply(200, {workSessions: []});
      if (url.includes('/work-hosts')) return reply(200, {workHosts: []});
      if (url.includes('/read-state')) return reply(200, {read_states: []});
      if (url.includes('/approvals')) return reply(200, {approvals: []});
      if (url.includes('/pins')) return reply(200, {pins: []});
      if (url.includes('/plugins')) return reply(200, {plugins: [], toolPolicy: {plugins: []}});
      return reply(200, {});
    }) as unknown as typeof fetch;

    const view = render(
      <ThemeProvider>
        <QueryClientProvider client={sharedClient}>
          <AppShell member={member} />
        </QueryClientProvider>
      </ThemeProvider>,
    );
    try {
      await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());

      // Open AI sheet -> outgoing list -> private detail
      fireEvent.press(screen.getByTestId('shell-plus'));
      fireEvent.press(screen.getByTestId('plus-menu-ai'));
      fireEvent.press(await waitFor(() => screen.getByTestId('ai-row-outgoing')));
      await waitFor(() => expect(screen.getByTestId(`outgoing-notification-row-${SUB_PRIVATE_IN}`)).toBeTruthy());
      fireEvent.press(screen.getByTestId(`outgoing-notification-row-${SUB_PRIVATE_IN}`));
      await waitFor(() => expect(screen.getByTestId('outgoing-deliveries-list')).toBeTruthy());

      // 200 control: refetch deliveries -> go back -> item remains in list
      await act(async () => {
        await sharedClient.invalidateQueries({
          queryKey: ['external-webhooks-readonly', 'outgoing-deliveries'],
        });
      });
      await waitFor(() => expect(screen.getByTestId('outgoing-deliveries-list')).toBeTruthy());
      fireEvent.press(within(screen.getByTestId('outgoing-notification-detail-pane')).getByTestId('header-back'));
      await waitFor(() => expect(screen.queryByTestId('outgoing-notification-detail-pane')).toBeNull());
      expect(screen.getByTestId(`outgoing-notification-row-${SUB_PRIVATE_IN}`)).toBeTruthy();

      // Re-open private detail -> 404 hides detail AND removes item from list beneath
      fireEvent.press(screen.getByTestId(`outgoing-notification-row-${SUB_PRIVATE_IN}`));
      await waitFor(() => expect(screen.getByTestId('outgoing-deliveries-list')).toBeTruthy());
      deliveriesStatus = 404;
      await act(async () => {
        await sharedClient.invalidateQueries({
          queryKey: ['external-webhooks-readonly', 'outgoing-deliveries'],
        });
      });
      await waitFor(() => expect(screen.getByTestId('outgoing-detail-unavailable')).toBeTruthy());
      assertPaneAndAppClean(
        view.toJSON(),
        'outgoing-notification-detail-pane',
        ['hooks.slack.com/••••0000', 'dlv-002'],
        ['ops-private'],
      );

      const callsAfter404 = deliveriesCalls;
      await act(async () => {
        await sharedClient.invalidateQueries({
          queryKey: ['external-webhooks-readonly', 'outgoing-deliveries'],
        });
      });
      expect(deliveriesCalls).toBe(callsAfter404);

      // Go back to list: 404 item (masked destination + private channel) is 0 in visible text & VoiceOver
      fireEvent.press(within(screen.getByTestId('outgoing-notification-detail-pane')).getByTestId('header-back'));
      await waitFor(() => expect(screen.queryByTestId('outgoing-notification-detail-pane')).toBeNull());
      expect(screen.queryByTestId(`outgoing-notification-row-${SUB_PRIVATE_IN}`)).toBeNull();
      expect(screen.getByTestId(`outgoing-notification-row-${SUB_WS}`)).toBeTruthy();
      assertPaneAndAppClean(
        view.toJSON(),
        'outgoing-notifications-pane',
        ['hooks.slack.com/••••0000'],
        ['ops-private'],
      );

      // Open remaining workspace subscription -> 403 hides ENTIRE external webhooks (detail + list + AiSheet)
      deliveriesStatus = 200;
      fireEvent.press(screen.getByTestId(`outgoing-notification-row-${SUB_WS}`));
      await waitFor(() => expect(screen.getByTestId('outgoing-deliveries-list')).toBeTruthy());
      deliveriesStatus = 403;
      await act(async () => {
        await sharedClient.invalidateQueries({
          queryKey: ['external-webhooks-readonly', 'outgoing-deliveries'],
        });
      });
      await waitFor(() => expect(screen.getByTestId('outgoing-detail-denied')).toBeTruthy());

      // Go back to list -> list is ALREADY denied with 0 prior items in visible text & VoiceOver
      fireEvent.press(within(screen.getByTestId('outgoing-notification-detail-pane')).getByTestId('header-back'));
      await waitFor(() => expect(screen.queryByTestId('outgoing-notification-detail-pane')).toBeNull());
      expect(screen.getByTestId('outgoing-notifications-denied')).toBeTruthy();
      expect(screen.queryByTestId(`outgoing-notification-row-${SUB_WS}`)).toBeNull();
      assertPaneAndAppClean(
        view.toJSON(),
        'outgoing-notifications-pane',
        ['receiver.example.test', 'hooks.slack.com/••••0000'],
        ['ops-private'],
      );

      // Go back to home -> AiSheet also hides both entries until roster confirms admin again
      fireEvent.press(within(screen.getByTestId('outgoing-notifications-pane')).getByTestId('header-back'));
      await waitFor(() => expect(screen.queryByTestId('outgoing-notifications-pane')).toBeNull());
      fireEvent.press(screen.getByTestId('shell-plus'));
      fireEvent.press(screen.getByTestId('plus-menu-ai'));
      expect(screen.getByTestId('ai-sheet')).toBeTruthy();
      expect(screen.queryByTestId('ai-row-incoming')).toBeNull();
      expect(screen.queryByTestId('ai-row-outgoing')).toBeNull();

      deliveriesStatus = 200;
      await act(async () => {
        await sharedClient.invalidateQueries({queryKey: ['roster', WS_A]});
      });
      await waitFor(() => expect(screen.getByTestId('ai-row-outgoing')).toBeTruthy());
      expect(screen.getByTestId('ai-row-incoming')).toBeTruthy();
    } finally {
      view.unmount();
      await sharedClient.cancelQueries();
      sharedClient.clear();
    }
  });

  it('High 2 회귀(양방향 AppShell) — 명부 갱신이 403으로 실패하면 이전 관리자 역할을 무효화해 입구·목록·상세·기록을 모두 막고, 명부 200 복구 시 다시 연다', async () => {
    const member = makeMember(ADMIN_A_ID, WS_A);
    setSession(member);
    let rosterStatus = 200;
    let webhookReadCalls = 0;

    const sharedClient = new QueryClient({
      defaultOptions: {queries: {retry: false, gcTime: 60_000}},
    });
    globalThis.fetch = jest.fn(async (url: string) => {
      if (url.includes('/roster')) {
        if (rosterStatus !== 200) {
          return reply(rosterStatus, {error: {message: 'not active workspace member'}});
        }
        return reply(200, {members: makeRoster(ADMIN_A_ID, WS_A, 'owner')});
      }
      if (url.includes('/channels') && !url.includes('/messages')) {
        return reply(200, {
          channels: [
            {id: CH_PUBLIC, workspaceId: WS_A, kind: 'public', name: 'general', muted: false},
            {id: CH_PRIVATE_IN, workspaceId: WS_A, kind: 'private', name: 'ops-private', muted: false},
          ],
        });
      }
      if (url.includes('/webhooks/') && url.endsWith('/receipts')) {
        webhookReadCalls += 1;
        return reply(200, {receipts: makeReceipts(INST_PRIVATE_IN, 3)});
      }
      if (url.endsWith('/webhooks')) {
        webhookReadCalls += 1;
        return reply(200, {installations: DEFAULT_INCOMING});
      }
      if (url.includes('/event-subscriptions/') && url.endsWith('/deliveries')) {
        webhookReadCalls += 1;
        return reply(200, {deliveries: makeDeliveries(SUB_PRIVATE_IN, 3)});
      }
      if (url.endsWith('/event-subscriptions')) {
        webhookReadCalls += 1;
        return reply(200, {eventSubscriptions: DEFAULT_OUTGOING});
      }
      if (url.includes('/work-sessions')) return reply(200, {workSessions: []});
      if (url.includes('/work-hosts')) return reply(200, {workHosts: []});
      if (url.includes('/read-state')) return reply(200, {read_states: []});
      if (url.includes('/approvals')) return reply(200, {approvals: []});
      if (url.includes('/pins')) return reply(200, {pins: []});
      if (url.includes('/plugins')) return reply(200, {plugins: [], toolPolicy: {plugins: []}});
      return reply(200, {});
    }) as unknown as typeof fetch;

    const view = render(
      <ThemeProvider>
        <QueryClientProvider client={sharedClient}>
          <AppShell member={member} />
        </QueryClientProvider>
      </ThemeProvider>,
    );
    try {
      await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());

      // 1) Incoming: normal roster -> open list & private detail
      fireEvent.press(screen.getByTestId('shell-plus'));
      fireEvent.press(screen.getByTestId('plus-menu-ai'));
      fireEvent.press(await waitFor(() => screen.getByTestId('ai-row-incoming')));
      fireEvent.press(await waitFor(() => screen.getByTestId(`incoming-address-row-${INST_PRIVATE_IN}`)));
      await waitFor(() => expect(screen.getByTestId('incoming-receipts-list')).toBeTruthy());
      expect(screen.getByTestId('incoming-detail-title')).toHaveTextContent('내가 든 비공개 주소');

      // Keep a copy of the real owner roster to simulate a late local rollback.
      const rosterKey = workspaceKeys.roster(WS_A);
      const staleRoster = sharedClient.getQueryData<RosterMember[]>(rosterKey);
      expect(staleRoster).toContainEqual(expect.objectContaining({id: ADMIN_A_ID, role: 'owner'}));
      rosterStatus = 403;
      const callsBeforeRoster403 = webhookReadCalls;
      await act(async () => {
        await sharedClient.invalidateQueries({queryKey: ['roster', WS_A]});
      });
      expect(sharedClient.getQueryData(rosterKey)).toBeUndefined();
      expect(sharedClient.getQueryState(rosterKey)?.status).toBe('error');
      expect(screen.getByTestId('incoming-detail-denied')).toBeTruthy();

      // Recreate the stale-data + error case without changing the 403 status.
      const rosterQuery = sharedClient.getQueryCache().find({queryKey: rosterKey});
      act(() => { rosterQuery?.setState({data: staleRoster}); });
      expect(sharedClient.getQueryState(['roster', WS_A])?.data).toBeTruthy();
      expect(sharedClient.getQueryState(['roster', WS_A])?.status).toBe('error');

      await waitFor(() => expect(screen.getByTestId('incoming-detail-denied')).toBeTruthy());
      expect(screen.getByTestId('incoming-detail-title')).toHaveTextContent('들어오는 웹훅');
      expect(screen.queryByTestId('incoming-detail-summary')).toBeNull();
      expect(screen.queryByTestId('incoming-receipts-list')).toBeNull();
      assertPaneAndAppClean(
        view.toJSON(),
        'incoming-address-detail-pane',
        ['내가 든 비공개 주소', 'rcpt-002'],
        ['ops-private'],
      );

      // Back to list -> list is denied too, zero new webhook reads
      fireEvent.press(within(screen.getByTestId('incoming-address-detail-pane')).getByTestId('header-back'));
      await waitFor(() => expect(screen.queryByTestId('incoming-address-detail-pane')).toBeNull());
      expect(screen.getByTestId('incoming-addresses-denied')).toBeTruthy();
      assertPaneAndAppClean(
        view.toJSON(),
        'incoming-addresses-pane',
        ['내가 든 비공개 주소', '공개 채널 수신 주소'],
        ['ops-private'],
      );
      expect(webhookReadCalls).toBe(callsBeforeRoster403);

      // Back to home -> AI sheet hides both rows while roster is 403
      fireEvent.press(within(screen.getByTestId('incoming-addresses-pane')).getByTestId('header-back'));
      await waitFor(() => expect(screen.queryByTestId('incoming-addresses-pane')).toBeNull());
      fireEvent.press(screen.getByTestId('shell-plus'));
      fireEvent.press(screen.getByTestId('plus-menu-ai'));
      expect(screen.getByTestId('ai-sheet')).toBeTruthy();
      expect(screen.queryByTestId('ai-row-incoming')).toBeNull();
      expect(screen.queryByTestId('ai-row-outgoing')).toBeNull();

      // Roster recovers (200 owner) -> entries reappear; test Outgoing direction too
      rosterStatus = 200;
      await act(async () => {
        await sharedClient.invalidateQueries({queryKey: ['roster', WS_A]});
      });
      await waitFor(() => expect(screen.getByTestId('ai-row-outgoing')).toBeTruthy());
      fireEvent.press(screen.getByTestId('ai-row-outgoing'));
      fireEvent.press(await waitFor(() => screen.getByTestId(`outgoing-notification-row-${SUB_PRIVATE_IN}`)));
      await waitFor(() => expect(screen.getByTestId('outgoing-deliveries-list')).toBeTruthy());
      expect(screen.getByTestId('outgoing-detail-title')).toHaveTextContent('hooks.slack.com/••••0000');

      // Outgoing: roster refresh returns 403 -> detail & list & AiSheet immediately denied
      rosterStatus = 403;
      const callsBeforeOutgoingRoster403 = webhookReadCalls;
      await act(async () => {
        await sharedClient.invalidateQueries({queryKey: ['roster', WS_A]});
      });
      await waitFor(() => expect(screen.getByTestId('outgoing-detail-denied')).toBeTruthy());
      expect(screen.getByTestId('outgoing-detail-title')).toHaveTextContent('나가는 웹훅');
      expect(screen.queryByTestId('outgoing-detail-summary')).toBeNull();
      expect(screen.queryByTestId('outgoing-deliveries-list')).toBeNull();
      assertPaneAndAppClean(
        view.toJSON(),
        'outgoing-notification-detail-pane',
        ['hooks.slack.com/••••0000', 'dlv-002'],
        ['ops-private'],
      );

      fireEvent.press(within(screen.getByTestId('outgoing-notification-detail-pane')).getByTestId('header-back'));
      await waitFor(() => expect(screen.queryByTestId('outgoing-notification-detail-pane')).toBeNull());
      expect(screen.getByTestId('outgoing-notifications-denied')).toBeTruthy();
      assertPaneAndAppClean(
        view.toJSON(),
        'outgoing-notifications-pane',
        ['hooks.slack.com/••••0000', 'receiver.example.test'],
        ['ops-private'],
      );
      expect(webhookReadCalls).toBe(callsBeforeOutgoingRoster403);

      // Roster recovers (200 owner) -> outgoing list & detail re-fetch and render normally
      rosterStatus = 200;
      await act(async () => {
        await sharedClient.invalidateQueries({queryKey: ['roster', WS_A]});
      });
      await waitFor(() => expect(screen.getByTestId(`outgoing-notification-row-${SUB_PRIVATE_IN}`)).toBeTruthy());
      fireEvent.press(screen.getByTestId(`outgoing-notification-row-${SUB_PRIVATE_IN}`));
      await waitFor(() => expect(screen.getByTestId('outgoing-deliveries-list')).toBeTruthy());
      expect(screen.getByTestId('outgoing-detail-title')).toHaveTextContent('hooks.slack.com/••••0000');
    } finally {
      view.unmount();
      await sharedClient.cancelQueries();
      sharedClient.clear();
    }
  });

  it('Medium 1 회귀 — 실제 서버 응답(channelKind 없음)에서 미가입 공개 채널은 보이고, 비공개 채널에서 빠지면 즉시 가려진다', async () => {
    const member = makeMember(ADMIN_A_ID, WS_A);
    setSession(member);
    let inPrivateChannel = true;
    let holdListRefetch = false;
    const releaseHeldRefetches: Array<() => void> = [];

    const sharedClient = new QueryClient({
      defaultOptions: {queries: {retry: false, gcTime: 60_000}},
    });
    globalThis.fetch = jest.fn(async (url: string) => {
      if (url.includes('/roster')) {
        return reply(200, {members: makeRoster(ADMIN_A_ID, WS_A, 'admin')});
      }
      if (url.includes('/channels') && !url.includes('/messages')) {
        // Admin has NOT joined CH_PUBLIC_UNJOINED
        return reply(200, {
          channels: inPrivateChannel
            ? [
                {id: CH_PUBLIC, workspaceId: WS_A, kind: 'public', name: 'general', muted: false},
                {id: CH_PRIVATE_IN, workspaceId: WS_A, kind: 'private', name: 'ops-private', muted: false},
              ]
            : [{id: CH_PUBLIC, workspaceId: WS_A, kind: 'public', name: 'general', muted: false}],
        });
      }
      if (url.endsWith('/webhooks')) {
        if (holdListRefetch) {
          return new Promise<Response>(resolve => {
            releaseHeldRefetches.push(() => resolve(reply(200, {installations: []})));
          });
        }
        // Real engine WebhookInstallationDto shape: NO channelKind, NO workspaceId
        return reply(200, {
          installations: [
            {
              id: INST_PUBLIC_UNJOINED,
              channelId: CH_PUBLIC_UNJOINED,
              authorMemberId: ADMIN_A_ID,
              mode: 'native',
              label: '미가입 공개 채널 주소',
              status: 'active',
              createdAtMs: 1_770_000_040_000,
              updatedAtMs: 1_770_000_040_000,
            },
            {
              id: INST_PRIVATE_IN,
              channelId: CH_PRIVATE_IN,
              authorMemberId: ADMIN_A_ID,
              mode: 'native',
              label: '가입 비공개 채널 주소',
              status: 'active',
              createdAtMs: 1_770_000_030_000,
              updatedAtMs: 1_770_000_030_000,
            },
          ],
        });
      }
      if (url.endsWith('/event-subscriptions')) {
        if (holdListRefetch) {
          return new Promise<Response>(resolve => {
            releaseHeldRefetches.push(() => resolve(reply(200, {eventSubscriptions: []})));
          });
        }
        return reply(200, {
          eventSubscriptions: [
            {
              id: SUB_PUBLIC_UNJOINED,
              workspaceId: WS_A,
              format: 'oort',
              url: 'https://unjoined-public.example.test/hook',
              eventKinds: ['mention'],
              scope: 'channel',
              channelIds: [CH_PUBLIC_UNJOINED],
              enabled: true,
              deliveryFailureCount: 0,
              createdAtMs: 1_770_000_040_000,
              updatedAtMs: 1_770_000_040_000,
            },
            {
              id: SUB_PRIVATE_IN,
              workspaceId: WS_A,
              format: 'slack',
              url: SLACK_SECRET_URL,
              urlMasked: 'hooks.slack.com/••••0000',
              eventKinds: ['mention'],
              scope: 'channel',
              channelIds: [CH_PRIVATE_IN],
              enabled: true,
              deliveryFailureCount: 0,
              createdAtMs: 1_770_000_030_000,
              updatedAtMs: 1_770_000_030_000,
            },
          ],
        });
      }
      return reply(200, {});
    }) as unknown as typeof fetch;

    const view = render(
      <ThemeProvider>
        <QueryClientProvider client={sharedClient}>
          <SessionProvider member={member}>
            <IncomingAddressesScreen onBack={jest.fn()} onOpenAddress={jest.fn()} />
            <OutgoingNotificationsScreen onBack={jest.fn()} onOpenNotification={jest.fn()} />
          </SessionProvider>
        </QueryClientProvider>
      </ThemeProvider>,
    );

    try {
      // Unjoined public channel (without channelKind) IS visible alongside joined private channel
      await waitFor(() => expect(screen.getByTestId(`incoming-address-row-${INST_PUBLIC_UNJOINED}`)).toBeTruthy());
      expect(screen.getByTestId(`incoming-address-row-${INST_PRIVATE_IN}`)).toBeTruthy();
      await waitFor(() => expect(screen.getByTestId(`outgoing-notification-row-${SUB_PUBLIC_UNJOINED}`)).toBeTruthy());
      expect(screen.getByTestId(`outgoing-notification-row-${SUB_PRIVATE_IN}`)).toBeTruthy();

      // Leave private channel while list refetches are held -> private channel items disappear immediately,
      // while unjoined public channel items stay visible!
      inPrivateChannel = false;
      holdListRefetch = true;
      await act(async () => {
        await sharedClient.invalidateQueries({queryKey: ['channels', WS_A]});
      });

      await waitFor(() => expect(screen.queryByTestId(`incoming-address-row-${INST_PRIVATE_IN}`)).toBeNull());
      expect(screen.queryByTestId(`outgoing-notification-row-${SUB_PRIVATE_IN}`)).toBeNull();
      expect(screen.getByTestId(`incoming-address-row-${INST_PUBLIC_UNJOINED}`)).toBeTruthy();
      expect(screen.getByTestId(`outgoing-notification-row-${SUB_PUBLIC_UNJOINED}`)).toBeTruthy();
      const visible = collectAllTreeStrings(view.toJSON()).join('\n');
      const spoken = collectAccessibilityStrings(view.toJSON()).join('\n');
      for (const leaked of ['가입 비공개 채널 주소', 'hooks.slack.com/••••0000', 'ops-private']) {
        expect(visible).not.toContain(leaked);
        expect(spoken).not.toContain(leaked);
      }
    } finally {
      view.unmount();
      for (const release of releaseHeldRefetches) release();
      await sharedClient.cancelQueries();
      sharedClient.clear();
    }
  });

  it('High 1 회귀(r3, 양방향 AppShell) — 404 전에 시작한 늦은 목록 응답은 비공개 항목을 되살리지 못하고, 404 뒤 새로 시작한 목록에서만 복원된다', async () => {
    const member = makeMember(ADMIN_A_ID, WS_A);
    setSession(member);
    let receiptsStatus = 200;
    let deliveriesStatus = 200;
    let receiptsCalls = 0;
    let deliveriesCalls = 0;
    let holdNextIncomingList = false;
    let holdNextOutgoingList = false;
    let incomingRowsOverride: unknown[] = DEFAULT_INCOMING;
    let outgoingRowsOverride: unknown[] = DEFAULT_OUTGOING;
    const heldIncomingResolvers: Array<(rows: unknown[]) => void> = [];
    const heldOutgoingResolvers: Array<(rows: unknown[]) => void> = [];

    const sharedClient = createQueryClient();
    globalThis.fetch = jest.fn(async (url: string) => {
      if (url.includes('/roster')) {
        return reply(200, {members: makeRoster(ADMIN_A_ID, WS_A, 'owner')});
      }
      if (url.includes('/channels') && !url.includes('/messages')) {
        return reply(200, {
          channels: [
            {id: CH_PUBLIC, workspaceId: WS_A, kind: 'public', name: 'general', muted: false},
            {id: CH_PRIVATE_IN, workspaceId: WS_A, kind: 'private', name: 'ops-private', muted: false},
          ],
        });
      }
      if (url.includes('/webhooks/') && url.endsWith('/receipts')) {
        receiptsCalls += 1;
        if (receiptsStatus !== 200) {
          return reply(receiptsStatus, {error: {message: 'not found'}});
        }
        return reply(200, {receipts: makeReceipts(INST_PRIVATE_IN, 3)});
      }
      if (url.endsWith('/webhooks')) {
        if (holdNextIncomingList) {
          holdNextIncomingList = false;
          return new Promise<Response>(resolve => {
            heldIncomingResolvers.push(rows => resolve(reply(200, {installations: rows})));
          });
        }
        return reply(200, {installations: incomingRowsOverride});
      }
      if (url.includes('/event-subscriptions/') && url.endsWith('/deliveries')) {
        deliveriesCalls += 1;
        if (deliveriesStatus !== 200) {
          return reply(deliveriesStatus, {error: {message: 'not found'}});
        }
        return reply(200, {deliveries: makeDeliveries(SUB_PRIVATE_IN, 3)});
      }
      if (url.endsWith('/event-subscriptions')) {
        if (holdNextOutgoingList) {
          holdNextOutgoingList = false;
          return new Promise<Response>(resolve => {
            heldOutgoingResolvers.push(rows => resolve(reply(200, {eventSubscriptions: rows})));
          });
        }
        return reply(200, {eventSubscriptions: outgoingRowsOverride});
      }
      if (url.includes('/work-sessions')) return reply(200, {workSessions: []});
      if (url.includes('/work-hosts')) return reply(200, {workHosts: []});
      if (url.includes('/read-state')) return reply(200, {read_states: []});
      if (url.includes('/approvals')) return reply(200, {approvals: []});
      if (url.includes('/pins')) return reply(200, {pins: []});
      if (url.includes('/plugins')) return reply(200, {plugins: [], toolPolicy: {plugins: []}});
      return reply(200, {});
    }) as unknown as typeof fetch;

    const view = render(
      <ThemeProvider>
        <QueryClientProvider client={sharedClient}>
          <AppShell member={member} />
        </QueryClientProvider>
      </ThemeProvider>,
    );
    try {
      await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());

      // --- 1) Incoming direction ---
      fireEvent.press(screen.getByTestId('shell-plus'));
      fireEvent.press(screen.getByTestId('plus-menu-ai'));
      fireEvent.press(await waitFor(() => screen.getByTestId('ai-row-incoming')));
      fireEvent.press(
        await waitFor(() => screen.getByTestId(`incoming-address-row-${INST_PRIVATE_IN}`)),
      );
      await waitFor(() => expect(screen.getByTestId('incoming-receipts-list')).toBeTruthy());

      // Start list refresh BEFORE receipts 404 and hold it in flight
      holdNextIncomingList = true;
      let pre404IncomingRefresh: Promise<void> = Promise.resolve();
      act(() => {
        pre404IncomingRefresh = sharedClient.invalidateQueries({
          queryKey: externalWebhooksKeys.incomingList(WS_A, ADMIN_A_ID),
        });
      });
      await waitFor(() => expect(heldIncomingResolvers).toHaveLength(1));

      // Receipts return 404 while pre-404 list refresh is still in flight
      receiptsStatus = 404;
      await act(async () => {
        await sharedClient.invalidateQueries({
          queryKey: externalWebhooksKeys.incomingReceiptsPrefix(WS_A, ADMIN_A_ID),
        });
      });
      await waitFor(() => expect(screen.getByTestId('incoming-detail-unavailable')).toBeTruthy());

      // Go back to list -> 404 item is already absent
      fireEvent.press(
        within(screen.getByTestId('incoming-address-detail-pane')).getByTestId('header-back'),
      );
      await waitFor(() => expect(screen.queryByTestId('incoming-address-detail-pane')).toBeNull());
      expect(screen.queryByTestId(`incoming-address-row-${INST_PRIVATE_IN}`)).toBeNull();

      // Release stale pre-404 list response that STILL contains INST_PRIVATE_IN
      const receiptsCallsBeforeStale = receiptsCalls;
      await act(async () => {
        heldIncomingResolvers.shift()?.(DEFAULT_INCOMING);
        await pre404IncomingRefresh;
      });
      expect(screen.queryByTestId(`incoming-address-row-${INST_PRIVATE_IN}`)).toBeNull();
      expect(screen.getByTestId(`incoming-address-row-${INST_PUBLIC}`)).toBeTruthy();
      assertPaneAndAppClean(
        view.toJSON(),
        'incoming-addresses-pane',
        ['내가 든 비공개 주소'],
        ['ops-private'],
      );
      const cachedIncomingAfterStale = sharedClient.getQueryData<Array<{id: string}>>(
        externalWebhooksKeys.incomingList(WS_A, ADMIN_A_ID),
      );
      expect(cachedIncomingAfterStale?.some(r => r.id === INST_PRIVATE_IN)).toBe(false);
      expect(receiptsCalls).toBe(receiptsCallsBeforeStale);

      // Post-404 fresh list response omitting item (control) keeps it hidden
      incomingRowsOverride = [DEFAULT_INCOMING[0]];
      await act(async () => {
        await sharedClient.invalidateQueries({
          queryKey: externalWebhooksKeys.incomingList(WS_A, ADMIN_A_ID),
        });
      });
      expect(screen.queryByTestId(`incoming-address-row-${INST_PRIVATE_IN}`)).toBeNull();

      // Post-404 fresh list response re-allowing item restores it cleanly
      incomingRowsOverride = DEFAULT_INCOMING;
      receiptsStatus = 200;
      await act(async () => {
        await sharedClient.invalidateQueries({
          queryKey: externalWebhooksKeys.incomingList(WS_A, ADMIN_A_ID),
        });
      });
      await waitFor(() =>
        expect(screen.getByTestId(`incoming-address-row-${INST_PRIVATE_IN}`)).toBeTruthy(),
      );
      fireEvent.press(screen.getByTestId(`incoming-address-row-${INST_PRIVATE_IN}`));
      await waitFor(() => expect(screen.getByTestId('incoming-receipts-list')).toBeTruthy());

      // Return to home before testing Outgoing direction
      fireEvent.press(
        within(screen.getByTestId('incoming-address-detail-pane')).getByTestId('header-back'),
      );
      await waitFor(() => expect(screen.queryByTestId('incoming-address-detail-pane')).toBeNull());
      fireEvent.press(
        within(screen.getByTestId('incoming-addresses-pane')).getByTestId('header-back'),
      );
      await waitFor(() => expect(screen.queryByTestId('incoming-addresses-pane')).toBeNull());

      // --- 2) Outgoing direction ---
      fireEvent.press(screen.getByTestId('shell-plus'));
      fireEvent.press(screen.getByTestId('plus-menu-ai'));
      fireEvent.press(await waitFor(() => screen.getByTestId('ai-row-outgoing')));
      fireEvent.press(
        await waitFor(() => screen.getByTestId(`outgoing-notification-row-${SUB_PRIVATE_IN}`)),
      );
      await waitFor(() => expect(screen.getByTestId('outgoing-deliveries-list')).toBeTruthy());

      // Start list refresh BEFORE deliveries 404 and hold it in flight
      holdNextOutgoingList = true;
      let pre404OutgoingRefresh: Promise<void> = Promise.resolve();
      act(() => {
        pre404OutgoingRefresh = sharedClient.invalidateQueries({
          queryKey: externalWebhooksKeys.outgoingList(WS_A, ADMIN_A_ID),
        });
      });
      await waitFor(() => expect(heldOutgoingResolvers).toHaveLength(1));

      // Deliveries return 404 while pre-404 list refresh is still in flight
      deliveriesStatus = 404;
      await act(async () => {
        await sharedClient.invalidateQueries({
          queryKey: externalWebhooksKeys.outgoingDeliveriesPrefix(WS_A, ADMIN_A_ID),
        });
      });
      await waitFor(() => expect(screen.getByTestId('outgoing-detail-unavailable')).toBeTruthy());

      // Go back to list -> 404 item is already absent
      fireEvent.press(
        within(screen.getByTestId('outgoing-notification-detail-pane')).getByTestId('header-back'),
      );
      await waitFor(() =>
        expect(screen.queryByTestId('outgoing-notification-detail-pane')).toBeNull(),
      );
      expect(screen.queryByTestId(`outgoing-notification-row-${SUB_PRIVATE_IN}`)).toBeNull();

      // Release stale pre-404 list response that STILL contains SUB_PRIVATE_IN
      const deliveriesCallsBeforeStale = deliveriesCalls;
      await act(async () => {
        heldOutgoingResolvers.shift()?.(DEFAULT_OUTGOING);
        await pre404OutgoingRefresh;
      });
      expect(screen.queryByTestId(`outgoing-notification-row-${SUB_PRIVATE_IN}`)).toBeNull();
      expect(screen.getByTestId(`outgoing-notification-row-${SUB_WS}`)).toBeTruthy();
      assertPaneAndAppClean(
        view.toJSON(),
        'outgoing-notifications-pane',
        ['hooks.slack.com/••••0000'],
        ['ops-private'],
      );
      const cachedOutgoingAfterStale = sharedClient.getQueryData<Array<{id: string}>>(
        externalWebhooksKeys.outgoingList(WS_A, ADMIN_A_ID),
      );
      expect(cachedOutgoingAfterStale?.some(r => r.id === SUB_PRIVATE_IN)).toBe(false);
      expect(deliveriesCalls).toBe(deliveriesCallsBeforeStale);

      // Post-404 fresh list response omitting item (control) keeps it hidden
      outgoingRowsOverride = [DEFAULT_OUTGOING[0]];
      await act(async () => {
        await sharedClient.invalidateQueries({
          queryKey: externalWebhooksKeys.outgoingList(WS_A, ADMIN_A_ID),
        });
      });
      expect(screen.queryByTestId(`outgoing-notification-row-${SUB_PRIVATE_IN}`)).toBeNull();

      // Post-404 fresh list response re-allowing item restores it cleanly
      outgoingRowsOverride = DEFAULT_OUTGOING;
      deliveriesStatus = 200;
      await act(async () => {
        await sharedClient.invalidateQueries({
          queryKey: externalWebhooksKeys.outgoingList(WS_A, ADMIN_A_ID),
        });
      });
      await waitFor(() =>
        expect(screen.getByTestId(`outgoing-notification-row-${SUB_PRIVATE_IN}`)).toBeTruthy(),
      );
      fireEvent.press(screen.getByTestId(`outgoing-notification-row-${SUB_PRIVATE_IN}`));
      await waitFor(() => expect(screen.getByTestId('outgoing-deliveries-list')).toBeTruthy());
    } finally {
      view.unmount();
      while (heldIncomingResolvers.length > 0) heldIncomingResolvers.shift()?.([]);
      while (heldOutgoingResolvers.length > 0) heldOutgoingResolvers.shift()?.([]);
      await sharedClient.cancelQueries();
      sharedClient.clear();
    }
  });

  it('High 2 회귀(r3, 실제 createQueryClient 양방향) — 명부 자동 재시도 403→500 및 403 뒤 500에도 잠금이 풀리지 않고 추가 목록 요청은 0건이며 서버 200 관리자 명부에서만 열린다', async () => {
    const member = makeMember(ADMIN_A_ID, WS_A);
    setSession(member);
    const rosterQueue: Array<{status: number; role?: MembershipRole}> = [];
    let rosterCalls = 0;
    let webhookListCalls = 0;
    let holdWebhookLists = false;
    const heldWebhookListResolvers: Array<() => void> = [];

    // Use the real app QueryClient (`retry: 1`, `staleTime: 30_000`)
    const sharedClient = createQueryClient();
    globalThis.fetch = jest.fn(async (url: string) => {
      if (url.includes('/roster')) {
        rosterCalls += 1;
        const next = rosterQueue.shift() ?? {status: 200, role: 'owner'};
        if (next.status !== 200) {
          return reply(next.status, {error: {message: `roster ${next.status}`}});
        }
        return reply(200, {
          members: makeRoster(ADMIN_A_ID, WS_A, next.role ?? 'owner'),
        });
      }
      if (url.includes('/channels') && !url.includes('/messages')) {
        return reply(200, {
          channels: [
            {id: CH_PUBLIC, workspaceId: WS_A, kind: 'public', name: 'general', muted: false},
            {id: CH_PRIVATE_IN, workspaceId: WS_A, kind: 'private', name: 'ops-private', muted: false},
          ],
        });
      }
      if (url.includes('/webhooks/') && url.endsWith('/receipts')) {
        return reply(200, {receipts: makeReceipts(INST_PRIVATE_IN, 3)});
      }
      if (url.endsWith('/webhooks')) {
        webhookListCalls += 1;
        if (holdWebhookLists) {
          return new Promise<Response>(resolve => {
            heldWebhookListResolvers.push(() =>
              resolve(reply(200, {installations: DEFAULT_INCOMING})),
            );
          });
        }
        return reply(200, {installations: DEFAULT_INCOMING});
      }
      if (url.includes('/event-subscriptions/') && url.endsWith('/deliveries')) {
        return reply(200, {deliveries: makeDeliveries(SUB_PRIVATE_IN, 3)});
      }
      if (url.endsWith('/event-subscriptions')) {
        webhookListCalls += 1;
        if (holdWebhookLists) {
          return new Promise<Response>(resolve => {
            heldWebhookListResolvers.push(() =>
              resolve(reply(200, {eventSubscriptions: DEFAULT_OUTGOING})),
            );
          });
        }
        return reply(200, {eventSubscriptions: DEFAULT_OUTGOING});
      }
      if (url.includes('/work-sessions')) return reply(200, {workSessions: []});
      if (url.includes('/work-hosts')) return reply(200, {workHosts: []});
      if (url.includes('/read-state')) return reply(200, {read_states: []});
      if (url.includes('/approvals')) return reply(200, {approvals: []});
      if (url.includes('/pins')) return reply(200, {pins: []});
      if (url.includes('/plugins')) return reply(200, {plugins: [], toolPolicy: {plugins: []}});
      return reply(200, {});
    }) as unknown as typeof fetch;

    const view = render(
      <ThemeProvider>
        <QueryClientProvider client={sharedClient}>
          <AppShell member={member} />
        </QueryClientProvider>
      </ThemeProvider>,
    );
    try {
      await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());

      // --- 1) Incoming detail open -> roster retry 403 -> 500 ---
      fireEvent.press(screen.getByTestId('shell-plus'));
      fireEvent.press(screen.getByTestId('plus-menu-ai'));
      fireEvent.press(await waitFor(() => screen.getByTestId('ai-row-incoming')));
      fireEvent.press(
        await waitFor(() => screen.getByTestId(`incoming-address-row-${INST_PRIVATE_IN}`)),
      );
      await waitFor(() => expect(screen.getByTestId('incoming-receipts-list')).toBeTruthy());

      const rosterCallsBefore = rosterCalls;
      rosterQueue.push({status: 403}, {status: 500});
      holdWebhookLists = true;
      const listCallsBefore403 = webhookListCalls;
      await act(async () => {
        await sharedClient.invalidateQueries({queryKey: workspaceKeys.roster(WS_A)});
      });
      expect(rosterCalls).toBe(rosterCallsBefore + 2);
      // Last query error is 500 (from auto-retry), yet first 403 MUST remain latched
      expect(sharedClient.getQueryState(workspaceKeys.roster(WS_A))?.status).toBe('error');
      await waitFor(() => expect(screen.getByTestId('incoming-detail-denied')).toBeTruthy());
      expect(screen.getByTestId('incoming-detail-title')).toHaveTextContent('들어오는 웹훅');
      expect(screen.queryByTestId('incoming-detail-summary')).toBeNull();
      expect(screen.queryByTestId('incoming-receipts-list')).toBeNull();
      assertPaneAndAppClean(
        view.toJSON(),
        'incoming-address-detail-pane',
        ['내가 든 비공개 주소', 'rcpt-002'],
        ['ops-private'],
      );
      expect(webhookListCalls).toBe(listCallsBefore403);

      // Next refresh returns 500 -> still locked, 0 webhook list requests issued
      rosterQueue.push({status: 500}, {status: 500});
      await act(async () => {
        await sharedClient.invalidateQueries({queryKey: workspaceKeys.roster(WS_A)});
      });
      expect(screen.getByTestId('incoming-detail-denied')).toBeTruthy();
      expect(webhookListCalls).toBe(listCallsBefore403);

      // Server 200 with non-admin member -> still denied, 0 webhook list requests
      rosterQueue.push({status: 200, role: 'member'});
      await act(async () => {
        await sharedClient.invalidateQueries({queryKey: workspaceKeys.roster(WS_A)});
      });
      expect(screen.getByTestId('incoming-detail-denied')).toBeTruthy();
      expect(webhookListCalls).toBe(listCallsBefore403);

      // Server 200 confirming owner -> unlocks and reloads
      holdWebhookLists = false;
      rosterQueue.push({status: 200, role: 'owner'});
      await act(async () => {
        await sharedClient.invalidateQueries({queryKey: workspaceKeys.roster(WS_A)});
      });
      await waitFor(() => expect(screen.getByTestId('incoming-receipts-list')).toBeTruthy());

      // Navigate back to home -> open Outgoing detail
      fireEvent.press(
        within(screen.getByTestId('incoming-address-detail-pane')).getByTestId('header-back'),
      );
      await waitFor(() => expect(screen.queryByTestId('incoming-address-detail-pane')).toBeNull());
      fireEvent.press(
        within(screen.getByTestId('incoming-addresses-pane')).getByTestId('header-back'),
      );
      await waitFor(() => expect(screen.queryByTestId('incoming-addresses-pane')).toBeNull());

      // --- 2) Outgoing detail open -> roster retry 403 -> 500, then subsequent 500 ---
      fireEvent.press(screen.getByTestId('shell-plus'));
      fireEvent.press(screen.getByTestId('plus-menu-ai'));
      fireEvent.press(await waitFor(() => screen.getByTestId('ai-row-outgoing')));
      fireEvent.press(
        await waitFor(() => screen.getByTestId(`outgoing-notification-row-${SUB_PRIVATE_IN}`)),
      );
      await waitFor(() => expect(screen.getByTestId('outgoing-deliveries-list')).toBeTruthy());

      const outRosterCallsBefore = rosterCalls;
      rosterQueue.push({status: 403}, {status: 500});
      holdWebhookLists = true;
      const outListCallsBefore403 = webhookListCalls;
      await act(async () => {
        await sharedClient.invalidateQueries({queryKey: workspaceKeys.roster(WS_A)});
      });
      expect(rosterCalls).toBe(outRosterCallsBefore + 2);
      await waitFor(() => expect(screen.getByTestId('outgoing-detail-denied')).toBeTruthy());
      expect(screen.getByTestId('outgoing-detail-title')).toHaveTextContent('나가는 웹훅');
      expect(screen.queryByTestId('outgoing-detail-summary')).toBeNull();
      expect(screen.queryByTestId('outgoing-deliveries-list')).toBeNull();
      assertPaneAndAppClean(
        view.toJSON(),
        'outgoing-notification-detail-pane',
        ['hooks.slack.com/••••0000', 'dlv-002'],
        ['ops-private'],
      );
      expect(webhookListCalls).toBe(outListCallsBefore403);

      // Next refresh returns 500 -> still locked, 0 webhook list requests issued
      rosterQueue.push({status: 500}, {status: 500});
      await act(async () => {
        await sharedClient.invalidateQueries({queryKey: workspaceKeys.roster(WS_A)});
      });
      expect(screen.getByTestId('outgoing-detail-denied')).toBeTruthy();
      expect(webhookListCalls).toBe(outListCallsBefore403);

      // Server 200 confirming owner -> unlocks and reloads
      holdWebhookLists = false;
      rosterQueue.push({status: 200, role: 'owner'});
      await act(async () => {
        await sharedClient.invalidateQueries({queryKey: workspaceKeys.roster(WS_A)});
      });
      await waitFor(() => expect(screen.getByTestId('outgoing-deliveries-list')).toBeTruthy());
    } finally {
      view.unmount();
      while (heldWebhookListResolvers.length > 0) heldWebhookListResolvers.shift()?.();
      await sharedClient.cancelQueries();
      sharedClient.clear();
    }
  });

  it('High 2 회귀(r3·r4, 실제 createQueryClient 응답 순서 고정) — 양쪽 기록 403 뒤 서버 관리자 명부 0건·보류 1건 상태에서 내 상태를 로컬 변경해도 AI 시트 두 줄이 열리지 않고, 서버 200 관리자 명부에서만 열린다', async () => {
    const member = makeMember(ADMIN_A_ID, WS_A);
    setSession(member);
    let receiptsStatus = 200;
    let deliveriesStatus = 200;
    let holdNextRoster = false;
    let countOwnerAfterDeny = false;
    let ownerRosterResponsesAfterDeny = 0;
    const heldRosterResolvers: Array<(role: MembershipRole) => void> = [];

    // Use the real app QueryClient (`retry: 1`, `staleTime: 30_000`) so reopening
    // AiSheet does not silently trigger an immediate server owner roster refetch.
    const sharedClient = createQueryClient();
    globalThis.fetch = jest.fn(async (url: string) => {
      if (url.includes('/roster')) {
        if (holdNextRoster) {
          holdNextRoster = false;
          return new Promise<Response>(resolve => {
            heldRosterResolvers.push(role => {
              if (countOwnerAfterDeny && (role === 'owner' || role === 'admin')) {
                ownerRosterResponsesAfterDeny += 1;
              }
              resolve(reply(200, {members: makeRoster(ADMIN_A_ID, WS_A, role)}));
            });
          });
        }
        if (countOwnerAfterDeny) {
          ownerRosterResponsesAfterDeny += 1;
        }
        return reply(200, {members: makeRoster(ADMIN_A_ID, WS_A, 'owner')});
      }
      if (url.includes('/channels') && !url.includes('/messages')) {
        return reply(200, {
          channels: [
            {id: CH_PUBLIC, workspaceId: WS_A, kind: 'public', name: 'general', muted: false},
            {id: CH_PRIVATE_IN, workspaceId: WS_A, kind: 'private', name: 'ops-private', muted: false},
          ],
        });
      }
      if (url.includes('/webhooks/') && url.endsWith('/receipts')) {
        if (receiptsStatus !== 200) {
          return reply(receiptsStatus, {error: {message: 'forbidden'}});
        }
        return reply(200, {receipts: makeReceipts(INST_PUBLIC, 3)});
      }
      if (url.endsWith('/webhooks')) {
        return reply(200, {installations: DEFAULT_INCOMING});
      }
      if (url.includes('/event-subscriptions/') && url.endsWith('/deliveries')) {
        if (deliveriesStatus !== 200) {
          return reply(deliveriesStatus, {error: {message: 'forbidden'}});
        }
        return reply(200, {deliveries: makeDeliveries(SUB_WS, 3)});
      }
      if (url.endsWith('/event-subscriptions')) {
        return reply(200, {eventSubscriptions: DEFAULT_OUTGOING});
      }
      if (url.includes('/work-sessions')) return reply(200, {workSessions: []});
      if (url.includes('/work-hosts')) return reply(200, {workHosts: []});
      if (url.includes('/read-state')) return reply(200, {read_states: []});
      if (url.includes('/approvals')) return reply(200, {approvals: []});
      if (url.includes('/pins')) return reply(200, {pins: []});
      if (url.includes('/plugins')) return reply(200, {plugins: [], toolPolicy: {plugins: []}});
      return reply(200, {});
    }) as unknown as typeof fetch;

    const view = render(
      <ThemeProvider>
        <QueryClientProvider client={sharedClient}>
          <AppShell member={member} />
        </QueryClientProvider>
      </ThemeProvider>,
    );
    try {
      await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());

      // --- 1) Incoming receipts 403 -> local presence setQueryData while roster refetch is pending ---
      fireEvent.press(screen.getByTestId('shell-plus'));
      fireEvent.press(screen.getByTestId('plus-menu-ai'));
      fireEvent.press(await waitFor(() => screen.getByTestId('ai-row-incoming')));
      fireEvent.press(await waitFor(() => screen.getByTestId(`incoming-address-row-${INST_PUBLIC}`)));
      await waitFor(() => expect(screen.getByTestId('incoming-receipts-list')).toBeTruthy());

      receiptsStatus = 403;
      countOwnerAfterDeny = true;
      ownerRosterResponsesAfterDeny = 0;
      await act(async () => {
        await sharedClient.invalidateQueries({
          queryKey: externalWebhooksKeys.incomingReceiptsPrefix(WS_A, ADMIN_A_ID),
        });
      });
      await waitFor(() => expect(screen.getByTestId('incoming-detail-denied')).toBeTruthy());

      // Return to home and open AI sheet -> 0 owner roster responses arrived & both rows stay hidden
      fireEvent.press(
        within(screen.getByTestId('incoming-address-detail-pane')).getByTestId('header-back'),
      );
      await waitFor(() => expect(screen.queryByTestId('incoming-address-detail-pane')).toBeNull());
      fireEvent.press(
        within(screen.getByTestId('incoming-addresses-pane')).getByTestId('header-back'),
      );
      await waitFor(() => expect(screen.queryByTestId('incoming-addresses-pane')).toBeNull());
      fireEvent.press(screen.getByTestId('shell-plus'));
      fireEvent.press(screen.getByTestId('plus-menu-ai'));
      await act(async () => {
        await Promise.resolve();
      });
      expect(ownerRosterResponsesAfterDeny).toBe(0);
      expect(screen.getByTestId('ai-sheet')).toBeTruthy();
      expect(screen.queryByTestId('ai-row-incoming')).toBeNull();
      expect(screen.queryByTestId('ai-row-outgoing')).toBeNull();

      // Local self-status update (`useSetPresence` optimistic setQueryData) increments roster dataUpdateCount
      // while the server roster refetch is held pending (0 owner responses, 1 held)
      const countBeforeLocalEdit =
        sharedClient.getQueryState(workspaceKeys.roster(WS_A))?.dataUpdateCount ?? 0;
      holdNextRoster = true;
      let heldRosterPromise1: Promise<void> = Promise.resolve();
      act(() => {
        sharedClient.setQueryData<RosterMember[]>(workspaceKeys.roster(WS_A), rows =>
          rows?.map(row =>
            row.id === ADMIN_A_ID ? {...row, presenceStatus: 'away'} : row,
          ),
        );
        heldRosterPromise1 = sharedClient.invalidateQueries({
          queryKey: workspaceKeys.roster(WS_A),
        });
      });
      await waitFor(() => expect(heldRosterResolvers).toHaveLength(1));
      expect(ownerRosterResponsesAfterDeny).toBe(0);
      expect(
        sharedClient.getQueryState(workspaceKeys.roster(WS_A))?.dataUpdateCount,
      ).toBeGreaterThan(countBeforeLocalEdit);
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.queryByTestId('ai-row-incoming')).toBeNull();
      expect(screen.queryByTestId('ai-row-outgoing')).toBeNull();

      // Even if server roster resolves as non-admin member, rows stay hidden (still 0 owner responses)
      await act(async () => {
        heldRosterResolvers.shift()?.('member');
        await heldRosterPromise1;
      });
      expect(ownerRosterResponsesAfterDeny).toBe(0);
      expect(screen.queryByTestId('ai-row-incoming')).toBeNull();
      expect(screen.queryByTestId('ai-row-outgoing')).toBeNull();

      // Fresh server roster confirming owner restores both rows
      receiptsStatus = 200;
      await act(async () => {
        await sharedClient.invalidateQueries({queryKey: workspaceKeys.roster(WS_A)});
      });
      expect(ownerRosterResponsesAfterDeny).toBe(1);
      await waitFor(() => expect(screen.getByTestId('ai-row-outgoing')).toBeTruthy());
      expect(screen.getByTestId('ai-row-incoming')).toBeTruthy();

      // --- 2) Outgoing deliveries 403 -> local presence setQueryData while roster refetch is pending ---
      fireEvent.press(screen.getByTestId('ai-row-outgoing'));
      fireEvent.press(await waitFor(() => screen.getByTestId(`outgoing-notification-row-${SUB_WS}`)));
      await waitFor(() => expect(screen.getByTestId('outgoing-deliveries-list')).toBeTruthy());

      deliveriesStatus = 403;
      ownerRosterResponsesAfterDeny = 0;
      await act(async () => {
        await sharedClient.invalidateQueries({
          queryKey: externalWebhooksKeys.outgoingDeliveriesPrefix(WS_A, ADMIN_A_ID),
        });
      });
      await waitFor(() => expect(screen.getByTestId('outgoing-detail-denied')).toBeTruthy());

      fireEvent.press(
        within(screen.getByTestId('outgoing-notification-detail-pane')).getByTestId('header-back'),
      );
      await waitFor(() =>
        expect(screen.queryByTestId('outgoing-notification-detail-pane')).toBeNull(),
      );
      fireEvent.press(
        within(screen.getByTestId('outgoing-notifications-pane')).getByTestId('header-back'),
      );
      await waitFor(() => expect(screen.queryByTestId('outgoing-notifications-pane')).toBeNull());
      fireEvent.press(screen.getByTestId('shell-plus'));
      fireEvent.press(screen.getByTestId('plus-menu-ai'));
      await act(async () => {
        await Promise.resolve();
      });
      expect(ownerRosterResponsesAfterDeny).toBe(0);
      expect(screen.getByTestId('ai-sheet')).toBeTruthy();
      expect(screen.queryByTestId('ai-row-incoming')).toBeNull();
      expect(screen.queryByTestId('ai-row-outgoing')).toBeNull();

      const countBeforeLocalEdit2 =
        sharedClient.getQueryState(workspaceKeys.roster(WS_A))?.dataUpdateCount ?? 0;
      holdNextRoster = true;
      let heldRosterPromise2: Promise<void> = Promise.resolve();
      act(() => {
        sharedClient.setQueryData<RosterMember[]>(workspaceKeys.roster(WS_A), rows =>
          rows?.map(row =>
            row.id === ADMIN_A_ID ? {...row, presenceStatus: 'dnd'} : row,
          ),
        );
        heldRosterPromise2 = sharedClient.invalidateQueries({
          queryKey: workspaceKeys.roster(WS_A),
        });
      });
      await waitFor(() => expect(heldRosterResolvers).toHaveLength(1));
      expect(ownerRosterResponsesAfterDeny).toBe(0);
      expect(
        sharedClient.getQueryState(workspaceKeys.roster(WS_A))?.dataUpdateCount,
      ).toBeGreaterThan(countBeforeLocalEdit2);
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.queryByTestId('ai-row-incoming')).toBeNull();
      expect(screen.queryByTestId('ai-row-outgoing')).toBeNull();

      // Release server 200 owner roster -> both rows reappear
      deliveriesStatus = 200;
      await act(async () => {
        heldRosterResolvers.shift()?.('owner');
        await heldRosterPromise2;
      });
      expect(ownerRosterResponsesAfterDeny).toBe(1);
      await waitFor(() => expect(screen.getByTestId('ai-row-outgoing')).toBeTruthy());
      expect(screen.getByTestId('ai-row-incoming')).toBeTruthy();
    } finally {
      view.unmount();
      while (heldRosterResolvers.length > 0) heldRosterResolvers.shift()?.('owner');
      await sharedClient.cancelQueries();
      sharedClient.clear();
    }
  });

  it('High 1 회귀(r4, 실제 createQueryClient + AppShell + useSetPresence 양방향) — 서버 200 명부가 일반 멤버 강등 또는 명부 제외를 확인한 뒤 내 상태 저장이 실패해 되돌려도 이전 상세·낭독·캐시·요청 0건이고, 새 서버 200 관리자 명부에서만 열린다', async () => {
    const member = makeMember(ADMIN_A_ID, WS_A);
    setSession(member);

    type RosterReply =
      | {kind: 'role'; role: MembershipRole}
      | {kind: 'removed'}
      | {kind: 'hold'};

    const rosterQueue: RosterReply[] = [];
    const heldRosterResolvers: Array<(replySpec: Exclude<RosterReply, {kind: 'hold'}>) => void> = [];
    const heldPresenceResolvers: Array<(status: number) => void> = [];
    let ownerRosterResponsesAfterRevoke = 0;
    let countOwnerAfterRevoke = false;
    let webhookListCalls = 0;
    let webhookHistoryCalls = 0;

    // Real app QueryClient (`retry: 1`, `staleTime: 30_000`)
    const sharedClient = createQueryClient();
    globalThis.fetch = jest.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/presence') && init?.method === 'PUT') {
        return new Promise<Response>(resolve => {
          heldPresenceResolvers.push(status =>
            resolve(
              status >= 200 && status < 300
                ? reply(status, {ok: true})
                : reply(status, {error: {message: 'presence save failed'}}),
            ),
          );
        });
      }
      if (url.includes('/roster')) {
        const next = rosterQueue.shift() ?? {kind: 'role', role: 'owner'};
        if (next.kind === 'hold') {
          return new Promise<Response>(resolve => {
            heldRosterResolvers.push(resolved => {
              if (
                countOwnerAfterRevoke &&
                resolved.kind === 'role' &&
                (resolved.role === 'owner' || resolved.role === 'admin')
              ) {
                ownerRosterResponsesAfterRevoke += 1;
              }
              resolve(
                reply(200, {
                  members:
                    resolved.kind === 'removed'
                      ? []
                      : makeRoster(ADMIN_A_ID, WS_A, resolved.role),
                }),
              );
            });
          });
        }
        if (
          countOwnerAfterRevoke &&
          next.kind === 'role' &&
          (next.role === 'owner' || next.role === 'admin')
        ) {
          ownerRosterResponsesAfterRevoke += 1;
        }
        return reply(200, {
          members:
            next.kind === 'removed'
              ? []
              : makeRoster(ADMIN_A_ID, WS_A, next.role),
        });
      }
      if (url.includes('/channels') && !url.includes('/messages')) {
        return reply(200, {
          channels: [
            {id: CH_PUBLIC, workspaceId: WS_A, kind: 'public', name: 'general', muted: false},
            {id: CH_PRIVATE_IN, workspaceId: WS_A, kind: 'private', name: 'ops-private', muted: false},
          ],
        });
      }
      if (url.includes('/webhooks/') && url.endsWith('/receipts')) {
        webhookHistoryCalls += 1;
        return reply(200, {receipts: makeReceipts(INST_PRIVATE_IN, 3)});
      }
      if (url.endsWith('/webhooks')) {
        webhookListCalls += 1;
        return reply(200, {installations: DEFAULT_INCOMING});
      }
      if (url.includes('/event-subscriptions/') && url.endsWith('/deliveries')) {
        webhookHistoryCalls += 1;
        return reply(200, {deliveries: makeDeliveries(SUB_PRIVATE_IN, 3)});
      }
      if (url.endsWith('/event-subscriptions')) {
        webhookListCalls += 1;
        return reply(200, {eventSubscriptions: DEFAULT_OUTGOING});
      }
      if (url.includes('/work-sessions')) return reply(200, {workSessions: []});
      if (url.includes('/work-hosts')) return reply(200, {workHosts: []});
      if (url.includes('/read-state')) return reply(200, {read_states: []});
      if (url.includes('/approvals')) return reply(200, {approvals: []});
      if (url.includes('/pins')) return reply(200, {pins: []});
      if (url.includes('/plugins')) return reply(200, {plugins: [], toolPolicy: {plugins: []}});
      return reply(200, {});
    }) as unknown as typeof fetch;

    let presenceMutation: ReturnType<typeof useSetPresence> | null = null;
    function PresenceHarness() {
      presenceMutation = useSetPresence(WS_A, ADMIN_A_ID);
      return null;
    }

    const view = render(
      <ThemeProvider>
        <QueryClientProvider client={sharedClient}>
          <PresenceHarness />
          <AppShell member={member} />
        </QueryClientProvider>
      </ThemeProvider>,
    );

    const runDirection = async (
      direction: 'incoming' | 'outgoing',
      revocation: {kind: 'role'; role: 'member'} | {kind: 'removed'},
    ) => {
      // Open detail screen as confirmed owner
      fireEvent.press(screen.getByTestId('shell-plus'));
      fireEvent.press(screen.getByTestId('plus-menu-ai'));
      if (direction === 'incoming') {
        fireEvent.press(await waitFor(() => screen.getByTestId('ai-row-incoming')));
        fireEvent.press(
          await waitFor(() => screen.getByTestId(`incoming-address-row-${INST_PRIVATE_IN}`)),
        );
        await waitFor(() => expect(screen.getByTestId('incoming-receipts-list')).toBeTruthy());
        expect(
          sharedClient.getQueryData<unknown[]>(
            externalWebhooksKeys.incomingReceipts(WS_A, ADMIN_A_ID, INST_PRIVATE_IN),
          ),
        ).toHaveLength(3);
      } else {
        fireEvent.press(await waitFor(() => screen.getByTestId('ai-row-outgoing')));
        fireEvent.press(
          await waitFor(() => screen.getByTestId(`outgoing-notification-row-${SUB_PRIVATE_IN}`)),
        );
        await waitFor(() => expect(screen.getByTestId('outgoing-deliveries-list')).toBeTruthy());
        expect(
          sharedClient.getQueryData<unknown[]>(
            externalWebhooksKeys.outgoingDeliveries(WS_A, ADMIN_A_ID, SUB_PRIVATE_IN),
          ),
        ).toHaveLength(3);
      }

      // 1) Start real `useSetPresence` save while still owner (captures pre-demotion roster)
      act(() => {
        presenceMutation!.mutate({status: 'away'});
      });
      await waitFor(() => expect(heldPresenceResolvers).toHaveLength(1));

      // 2) While presence save is in flight, server 200 roster demotes to member OR removes self
      const listCallsBeforeRevoke = webhookListCalls;
      const historyCallsBeforeRevoke = webhookHistoryCalls;
      countOwnerAfterRevoke = true;
      ownerRosterResponsesAfterRevoke = 0;
      rosterQueue.push(revocation);
      await act(async () => {
        await sharedClient.invalidateQueries({queryKey: workspaceKeys.roster(WS_A)});
      });

      const deniedId =
        direction === 'incoming' ? 'incoming-detail-denied' : 'outgoing-detail-denied';
      const titleId =
        direction === 'incoming' ? 'incoming-detail-title' : 'outgoing-detail-title';
      const expectedGenericTitle =
        direction === 'incoming' ? '들어오는 웹훅' : '나가는 웹훅';
      const summaryId =
        direction === 'incoming' ? 'incoming-detail-summary' : 'outgoing-detail-summary';
      const listId =
        direction === 'incoming' ? 'incoming-receipts-list' : 'outgoing-deliveries-list';
      const paneId =
        direction === 'incoming'
          ? 'incoming-address-detail-pane'
          : 'outgoing-notification-detail-pane';
      const listPaneId =
        direction === 'incoming'
          ? 'incoming-addresses-pane'
          : 'outgoing-notifications-pane';
      const forbiddenTokens =
        direction === 'incoming'
          ? ['내가 든 비공개 주소', 'rcpt-002', 'rcpt-001', 'rcpt-000']
          : ['hooks.slack.com/••••0000', 'dlv-002', 'dlv-001', 'dlv-000'];

      await waitFor(() => expect(screen.getByTestId(deniedId)).toBeTruthy());
      expect(screen.getByTestId(titleId)).toHaveTextContent(expectedGenericTitle);
      expect(screen.queryByTestId(summaryId)).toBeNull();
      expect(screen.queryByTestId(listId)).toBeNull();
      assertPaneAndAppClean(view.toJSON(), paneId, forbiddenTokens, ['ops-private']);
      // All cached webhook lists + receipts/deliveries MUST already be wiped on normal-200 demotion/removal
      expect(countCachedRows(sharedClient, EXTERNAL_WEBHOOKS_QUERY_ROOT)).toBe(0);
      expect(webhookListCalls).toBe(listCallsBeforeRevoke);
      expect(webhookHistoryCalls).toBe(historyCallsBeforeRevoke);

      // 3) Presence save fails (500) -> rollback runs; hold the post-error roster refetch pending
      rosterQueue.push({kind: 'hold'});
      await act(async () => {
        heldPresenceResolvers.shift()?.(500);
      });
      await waitFor(() => expect(heldRosterResolvers).toHaveLength(1));
      await act(async () => {
        await Promise.resolve();
      });

      // Roster cache itself MUST NOT have resurrected stale `owner` role
      const rosterAfterRollback = sharedClient.getQueryData<RosterMember[]>(
        workspaceKeys.roster(WS_A),
      );
      if (revocation.kind === 'removed') {
        expect(rosterAfterRollback).toEqual([]);
      } else {
        expect(rosterAfterRollback?.find(row => row.id === ADMIN_A_ID)?.role).toBe('member');
      }

      // Detail screen, VoiceOver, cache, and request counts MUST remain clean after presence failure
      expect(ownerRosterResponsesAfterRevoke).toBe(0);
      expect(screen.getByTestId(deniedId)).toBeTruthy();
      expect(screen.getByTestId(titleId)).toHaveTextContent(expectedGenericTitle);
      expect(screen.queryByTestId(summaryId)).toBeNull();
      expect(screen.queryByTestId(listId)).toBeNull();
      assertPaneAndAppClean(view.toJSON(), paneId, forbiddenTokens, ['ops-private']);
      expect(countCachedRows(sharedClient, EXTERNAL_WEBHOOKS_QUERY_ROOT)).toBe(0);
      expect(webhookListCalls).toBe(listCallsBeforeRevoke);
      expect(webhookHistoryCalls).toBe(historyCallsBeforeRevoke);

      // 4) Defense-in-depth: even if local setQueryData forcibly writes stale owner into roster cache,
      // server-confirmed snapshot keeps detail denied, cache empty, requests 0, and AI sheet rows hidden
      act(() => {
        sharedClient.setQueryData<RosterMember[]>(
          workspaceKeys.roster(WS_A),
          makeRoster(ADMIN_A_ID, WS_A, 'owner'),
        );
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.getByTestId(deniedId)).toBeTruthy();
      assertPaneAndAppClean(view.toJSON(), paneId, forbiddenTokens, ['ops-private']);
      expect(countCachedRows(sharedClient, EXTERNAL_WEBHOOKS_QUERY_ROOT)).toBe(0);
      expect(webhookListCalls).toBe(listCallsBeforeRevoke);
      expect(webhookHistoryCalls).toBe(historyCallsBeforeRevoke);

      // Navigate back to Home -> AI sheet MUST still hide both external webhook rows
      fireEvent.press(within(screen.getByTestId(paneId)).getByTestId('header-back'));
      await waitFor(() => expect(screen.queryByTestId(paneId)).toBeNull());
      fireEvent.press(within(screen.getByTestId(listPaneId)).getByTestId('header-back'));
      await waitFor(() => expect(screen.queryByTestId(listPaneId)).toBeNull());
      fireEvent.press(screen.getByTestId('shell-plus'));
      fireEvent.press(screen.getByTestId('plus-menu-ai'));
      await act(async () => {
        await Promise.resolve();
      });
      expect(ownerRosterResponsesAfterRevoke).toBe(0);
      expect(screen.getByTestId('ai-sheet')).toBeTruthy();
      expect(screen.queryByTestId('ai-row-incoming')).toBeNull();
      expect(screen.queryByTestId('ai-row-outgoing')).toBeNull();

      // 5) Only a NEW server 200 roster confirming owner reopens external webhooks
      await act(async () => {
        heldRosterResolvers.shift()?.({kind: 'role', role: 'owner'});
      });
      expect(ownerRosterResponsesAfterRevoke).toBe(1);
      await waitFor(() => expect(screen.getByTestId('ai-row-incoming')).toBeTruthy());
      expect(screen.getByTestId('ai-row-outgoing')).toBeTruthy();
      fireEvent.press(screen.getByTestId('ai-close'));
      await waitFor(() => expect(screen.queryByTestId('ai-sheet')).toBeNull());
    };

    try {
      await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy());
      await runDirection('incoming', {kind: 'role', role: 'member'});
      await runDirection('outgoing', {kind: 'role', role: 'member'});
      await runDirection('incoming', {kind: 'removed'});
      await runDirection('outgoing', {kind: 'removed'});
    } finally {
      view.unmount();
      while (heldPresenceResolvers.length > 0) heldPresenceResolvers.shift()?.(500);
      while (heldRosterResolvers.length > 0) {
        heldRosterResolvers.shift()?.({kind: 'role', role: 'owner'});
      }
      await sharedClient.cancelQueries();
      sharedClient.clear();
    }
  });

  it('Medium 회귀(양방향 4건) — 정상 기록 3건을 연 뒤 404·403 각각에서 거절 안내를 유지하면서 조회 저장소(QueryClient)의 이전 기록은 0건이다', async () => {
    const member = makeMember(ADMIN_A_ID, WS_A);
    setSession(member);
    let receiptsStatus = 200;
    let deliveriesStatus = 200;

    const sharedClient = new QueryClient({
      defaultOptions: {queries: {retry: false, gcTime: 60_000}},
    });
    globalThis.fetch = jest.fn(async (url: string) => {
      if (url.includes('/roster')) {
        return reply(200, {members: makeRoster(ADMIN_A_ID, WS_A, 'owner')});
      }
      if (url.includes('/channels') && !url.includes('/messages')) {
        return reply(200, {
          channels: [
            {id: CH_PUBLIC, workspaceId: WS_A, kind: 'public', name: 'general', muted: false},
            {id: CH_PRIVATE_IN, workspaceId: WS_A, kind: 'private', name: 'ops-private', muted: false},
          ],
        });
      }
      if (url.endsWith('/webhooks')) {
        return reply(200, {installations: DEFAULT_INCOMING});
      }
      if (url.includes('/webhooks/') && url.endsWith('/receipts')) {
        if (receiptsStatus !== 200) {
          return reply(receiptsStatus, {error: {message: 'denied or missing'}});
        }
        const id = url.includes(INST_PRIVATE_IN) ? INST_PRIVATE_IN : INST_PUBLIC;
        return reply(200, {receipts: makeReceipts(id, 3)});
      }
      if (url.endsWith('/event-subscriptions')) {
        return reply(200, {eventSubscriptions: DEFAULT_OUTGOING});
      }
      if (url.includes('/event-subscriptions/') && url.endsWith('/deliveries')) {
        if (deliveriesStatus !== 200) {
          return reply(deliveriesStatus, {error: {message: 'denied or missing'}});
        }
        const id = url.includes(SUB_PRIVATE_IN) ? SUB_PRIVATE_IN : SUB_WS;
        return reply(200, {deliveries: makeDeliveries(id, 3)});
      }
      return reply(200, {});
    }) as unknown as typeof fetch;

    // 1) Incoming 404 wipes all 3 cached receipts & removes item from list while keeping unavailable notice
    const in404View = render(
      <ThemeProvider>
        <QueryClientProvider client={sharedClient}>
          <SessionProvider member={member}>
            <IncomingAddressDetailScreen installationId={INST_PRIVATE_IN} onBack={jest.fn()} />
          </SessionProvider>
        </QueryClientProvider>
      </ThemeProvider>,
    );
    try {
      await waitFor(() => expect(screen.getByTestId('incoming-receipts-list')).toBeTruthy());
      const in404Key = externalWebhooksKeys.incomingReceipts(WS_A, ADMIN_A_ID, INST_PRIVATE_IN);
      expect(sharedClient.getQueryData<unknown[]>(in404Key)).toHaveLength(3);

      receiptsStatus = 404;
      await act(async () => {
        await sharedClient.invalidateQueries({queryKey: in404Key});
      });
      await waitFor(() => expect(screen.getByTestId('incoming-detail-unavailable')).toBeTruthy());
      expect(sharedClient.getQueryData(in404Key)).toBeUndefined();
      expect(sharedClient.getQueryState(in404Key)?.data).toBeUndefined();
      expect(
        countCachedRows(sharedClient, externalWebhooksKeys.incomingReceiptsPrefix(WS_A, ADMIN_A_ID)),
      ).toBe(0);
      expect(
        sharedClient
          .getQueryData<Array<{id: string}>>(externalWebhooksKeys.incomingList(WS_A, ADMIN_A_ID))
          ?.some(r => r.id === INST_PRIVATE_IN),
      ).toBe(false);
    } finally {
      in404View.unmount();
    }

    // 2) Incoming 403 wipes all 3 cached receipts + list while keeping denied notice
    receiptsStatus = 200;
    const in403View = render(
      <ThemeProvider>
        <QueryClientProvider client={sharedClient}>
          <SessionProvider member={member}>
            <IncomingAddressDetailScreen installationId={INST_PUBLIC} onBack={jest.fn()} />
          </SessionProvider>
        </QueryClientProvider>
      </ThemeProvider>,
    );
    try {
      await waitFor(() => expect(screen.getByTestId('incoming-receipts-list')).toBeTruthy());
      const in403Key = externalWebhooksKeys.incomingReceipts(WS_A, ADMIN_A_ID, INST_PUBLIC);
      expect(sharedClient.getQueryData<unknown[]>(in403Key)).toHaveLength(3);

      receiptsStatus = 403;
      await act(async () => {
        await sharedClient.invalidateQueries({queryKey: in403Key});
      });
      await waitFor(() => expect(screen.getByTestId('incoming-detail-denied')).toBeTruthy());
      expect(sharedClient.getQueryData(in403Key)).toBeUndefined();
      expect(sharedClient.getQueryState(in403Key)?.data).toBeUndefined();
      expect(
        sharedClient.getQueryData(externalWebhooksKeys.incomingList(WS_A, ADMIN_A_ID)),
      ).toBeUndefined();
      expect(countCachedRows(sharedClient, EXTERNAL_WEBHOOKS_QUERY_ROOT)).toBe(0);
    } finally {
      in403View.unmount();
    }

    // 3) Outgoing 404 wipes all 3 cached deliveries & removes item from list while keeping unavailable notice
    receiptsStatus = 200;
    deliveriesStatus = 200;
    const out404View = render(
      <ThemeProvider>
        <QueryClientProvider client={sharedClient}>
          <SessionProvider member={member}>
            <OutgoingNotificationDetailScreen subscriptionId={SUB_PRIVATE_IN} onBack={jest.fn()} />
          </SessionProvider>
        </QueryClientProvider>
      </ThemeProvider>,
    );
    try {
      await waitFor(() => expect(screen.getByTestId('outgoing-deliveries-list')).toBeTruthy());
      const out404Key = externalWebhooksKeys.outgoingDeliveries(WS_A, ADMIN_A_ID, SUB_PRIVATE_IN);
      expect(sharedClient.getQueryData<unknown[]>(out404Key)).toHaveLength(3);

      deliveriesStatus = 404;
      await act(async () => {
        await sharedClient.invalidateQueries({queryKey: out404Key});
      });
      await waitFor(() => expect(screen.getByTestId('outgoing-detail-unavailable')).toBeTruthy());
      expect(sharedClient.getQueryData(out404Key)).toBeUndefined();
      expect(sharedClient.getQueryState(out404Key)?.data).toBeUndefined();
      expect(
        countCachedRows(
          sharedClient,
          externalWebhooksKeys.outgoingDeliveriesPrefix(WS_A, ADMIN_A_ID),
        ),
      ).toBe(0);
      expect(
        sharedClient
          .getQueryData<Array<{id: string}>>(externalWebhooksKeys.outgoingList(WS_A, ADMIN_A_ID))
          ?.some(r => r.id === SUB_PRIVATE_IN),
      ).toBe(false);
    } finally {
      out404View.unmount();
    }

    // 4) Outgoing 403 wipes all 3 cached deliveries + list while keeping denied notice
    deliveriesStatus = 200;
    const out403View = render(
      <ThemeProvider>
        <QueryClientProvider client={sharedClient}>
          <SessionProvider member={member}>
            <OutgoingNotificationDetailScreen subscriptionId={SUB_WS} onBack={jest.fn()} />
          </SessionProvider>
        </QueryClientProvider>
      </ThemeProvider>,
    );
    try {
      await waitFor(() => expect(screen.getByTestId('outgoing-deliveries-list')).toBeTruthy());
      const out403Key = externalWebhooksKeys.outgoingDeliveries(WS_A, ADMIN_A_ID, SUB_WS);
      expect(sharedClient.getQueryData<unknown[]>(out403Key)).toHaveLength(3);

      deliveriesStatus = 403;
      await act(async () => {
        await sharedClient.invalidateQueries({queryKey: out403Key});
      });
      await waitFor(() => expect(screen.getByTestId('outgoing-detail-denied')).toBeTruthy());
      expect(sharedClient.getQueryData(out403Key)).toBeUndefined();
      expect(sharedClient.getQueryState(out403Key)?.data).toBeUndefined();
      expect(
        sharedClient.getQueryData(externalWebhooksKeys.outgoingList(WS_A, ADMIN_A_ID)),
      ).toBeUndefined();
      expect(countCachedRows(sharedClient, EXTERNAL_WEBHOOKS_QUERY_ROOT)).toBe(0);
    } finally {
      out403View.unmount();
      await sharedClient.cancelQueries();
      sharedClient.clear();
    }
  });
});

describe('수용기준 2 · 4 — 최근 기록 최대 50건 · 받기 거절 vs 보내기 실패 구별 · 쓰기/복사/비밀/본문 0', () => {
  it('들어오는 웹훅 상세: 최근 받기 기록 최대 50건, 「받기 거절」 표기, 단추는 뒤로가기뿐, 비밀·본문·비밀 주소 0건', async () => {
    const member = makeMember(ADMIN_A_ID, WS_A);
    setSession(member);
    const fetchMock = installFetch({role: 'owner'});

    const view = renderWithProviders(
      <SessionProvider member={member}>
        <IncomingAddressDetailScreen
          installationId={INST_PUBLIC}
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

  it('나가는 웹훅 상세: 최근 보내기 기록 최대 50건, 「보내기 실패」 표기, 단추는 뒤로가기뿐, 비밀·본문·비밀 주소 0건', async () => {
    const member = makeMember(ADMIN_A_ID, WS_A);
    setSession(member);
    const fetchMock = installFetch({role: 'owner'});

    const view = renderWithProviders(
      <SessionProvider member={member}>
        <OutgoingNotificationDetailScreen
          subscriptionId={SUB_WS}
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

    // High 2: generic format strips raw path, path token, credentials, query, and fragment — only host remains
    expect(screen.getByTestId('outgoing-detail-title')).toHaveTextContent('receiver.example.test');
    expect(
      within(screen.getByTestId('outgoing-detail-destination')).getByText(
        'receiver.example.test',
      ),
    ).toBeTruthy();

    // Only button is header-back — 0 create/edit/test/copy/redeliver buttons
    expect(screen.getAllByRole('button').map(b => b.props.testID)).toEqual(['header-back']);

    // Zero body, secret, path token, or secret URL in BOTH visible text and VoiceOver labels
    const allSpoken = collectAccessibilityStrings(view.toJSON()).join('\n');
    const serialized = JSON.stringify(view.toJSON());
    for (const marker of [
      SECRET_MARKER,
      SLACK_SECRET_URL,
      DISCORD_SECRET_URL,
      CREDENTIAL_PASS_MARKER,
      CREDENTIAL_QUERY_MARKER,
      GENERIC_PATH_SECRET,
      '/v1/ingest',
      '#frag',
      BODY_MARKER,
    ]) {
      expect(allSpoken).not.toContain(marker);
      expect(serialized).not.toContain(marker);
    }

    for (const [, init] of fetchMock.mock.calls) {
      expect(((init as RequestInit | undefined)?.method ?? 'GET').toUpperCase()).toBe('GET');
    }
  });

  it('High 2 회귀 — 나가는 웹훅 목록에서도 일반 경로의 비밀 표식은 사라지고 호스트만 화면과 낭독에 남는다', async () => {
    const member = makeMember(ADMIN_A_ID, WS_A);
    setSession(member);
    installFetch({
      role: 'owner',
      outgoingRows: [
        {
          id: SUB_WS,
          workspaceId: WS_A,
          format: 'oort',
          url: `https://relay.example.test/v1/custom-ingest/${GENERIC_PATH_SECRET}/deliver?auth=${CREDENTIAL_QUERY_MARKER}`,
          eventKinds: ['mention'],
          scope: 'workspace',
          enabled: true,
          deliveryFailureCount: 0,
          createdAtMs: 1_770_000_030_000,
          updatedAtMs: 1_770_000_030_000,
        },
      ],
    });

    const view = renderWithProviders(
      <SessionProvider member={member}>
        <OutgoingNotificationsScreen
          onBack={jest.fn()}
          onOpenNotification={jest.fn()}
        />
      </SessionProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('outgoing-notifications-list')).toBeTruthy());

    const row = screen.getByTestId(`outgoing-notification-row-${SUB_WS}`);
    expect(within(row).getByText('relay.example.test')).toBeTruthy();

    const tree = view.toJSON();
    const allSpoken = collectAccessibilityStrings(tree).join('\n');
    const allVisible = collectAllTreeStrings(tree).join('\n');
    expect(allSpoken).toContain('relay.example.test');
    expect(allVisible).toContain('relay.example.test');
    for (const forbidden of [GENERIC_PATH_SECRET, CREDENTIAL_QUERY_MARKER, '/v1/custom-ingest', '/deliver']) {
      expect(allSpoken).not.toContain(forbidden);
      expect(allVisible).not.toContain(forbidden);
    }
  });
});

describe('수용기준 3 — 네 상태(불러오는 중 · 빈 목록 · 실패 후 재시도 · 정상) + 공간/계정 전환 0건', () => {
  it('들어오는 웹훅 · 나가는 웹훅 불러오는 중 상태', () => {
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

  it('들어오는 웹훅 · 나가는 웹훅 빈 목록 상태', async () => {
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

  it('들어오는 웹훅 · 나가는 웹훅 실패 후 재시도 → 정상 상태 (원시 오류 문자열 미노출)', async () => {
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
              url: 'https://ws-a.example.test/hook',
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
              url: 'https://ws-b.example.test/hook',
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
  it('영어 화면(en-US): 들어오는 웹훅 · 나가는 웹훅 목록·상세 UI 문구에 한글이 0자다', async () => {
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
          urlMasked: 'hooks.slack.com/••••0000',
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
          onBack={jest.fn()}
        />
        <OutgoingNotificationDetailScreen
          subscriptionId={SUB_WS}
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
          onBack={jest.fn()}
        />
      </SessionProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('incoming-receipts-list')).toBeTruthy());

    // VoiceOver reading order: back -> title -> readonly note -> summary -> receipts
    const spoken = collectAccessibilityStrings(view.toJSON());
    const idxBack = spoken.findIndex(s => s.includes('들어오는 웹훅 목록으로'));
    const idxNote = spoken.findIndex(s => s.includes('만들고 바꾸는 일은 웹이나 데스크탑에서 해요'));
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

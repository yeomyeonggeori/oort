import {contrast} from '@momo/core/design/color';
import {approvalItem, runItem} from '@momo/core/features/inbox/model';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import type {AgentRun, Approval, Member, MembershipRole, RosterMember} from '@momo/core/lib/api';
import type {MessageKey} from '@momo/core/i18n/generated/messages';
import {catalog as enCatalog} from '@momo/core/i18n/generated/en-US';
import {catalog as esCatalog} from '@momo/core/i18n/generated/es-419';
import {catalog as frCatalog} from '@momo/core/i18n/generated/fr-FR';
import {catalog as jaCatalog} from '@momo/core/i18n/generated/ja-JP';
import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {catalog as zhHansCatalog} from '@momo/core/i18n/generated/zh-Hans';
import {catalog as zhHantCatalog} from '@momo/core/i18n/generated/zh-Hant';
import {createMessageService} from '@momo/core/i18n/service';
import NetInfo from '@react-native-community/netinfo';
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
import {Dimensions, FlatList, Image, StyleSheet, Text} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {BUTTON_MAX_SCALE} from '../src/design/atoms';
import {DEFAULT_THEME_ID} from '../src/design/ds2Tokens';
import {FEED_BADGE_ICONS} from '../src/design/icons/feedRowIcons';
import {FixedScheme} from '../src/design/theme';
import {controlLook, FEED_ROW, paletteFrom, TOUCH_TARGET} from '../src/design/tokens';
import {ApprovalDecision} from '../src/features/inbox/ApprovalDecision';
import {feedItemRowView, teamMemoryNoticeRowView} from '../src/features/inbox/inboxRowModel';
import {
  ConnectionProvider,
  NO_FEED,
  type SocketFeed,
} from '../src/features/connection/ConnectionProvider';
import {
  INBOX_CHIP_ORDER,
  inboxChipCount,
  inboxTabsFor,
  partitionMessagesByDay,
  partitionTodoItems,
  sliceDoneTodoItems,
  TODO_DONE_PAGE_SIZE,
} from '../src/features/inbox/inboxSections';
import {
  canActOnSignalAddress,
  signalSourceText,
  type InboxSignalItem,
} from '../src/features/inbox/inboxSignalModel';
import {filterVisibleTeamMemoryNotices} from '../src/features/memory/agentGrantsPhoneModel';
import {createMobileLocaleController} from '../src/i18n/controller';
import {MobileLocaleProvider} from '../src/i18n/LocaleProvider';
import InboxScreen from '../src/screens/InboxScreen';
import {SessionProvider} from '../src/session/useSession';
import AppShell from '../src/shell/AppShell';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {InboxP1Surface, type InboxP1SurfaceWhich} from '../measure/inboxP1Surfaces';

// =============================================================================
// #7512 (IFS-2) 폰 인박스 P1-A 수용 기준 AC1 ~ AC8 통합 · 단위 시험.
//
// 가짜인 것은 `fetch` 응답뿐이고, 코어 모델 · react-query · `InboxScreen` ·
// `ApprovalDecision` · `SpawnHostChoice` · `FeedListRow` · `FeedWell` · `FeedChip`은
// 모두 실제 배송 코드다.
// =============================================================================

const WS = '22222222-2222-4222-8222-222222227512';
const ME = '11111111-1111-4111-8111-111111117512';
const DAON = '33333333-3333-4333-8333-333333337512';
const BOT = 'cccccccc-1111-4111-8111-cccccccc7512';
const CH_GENERAL = 'aaaaaaaa-0000-4000-8000-000000007501';
const DM_DAON = 'aaaaaaaa-0000-4000-8000-000000007502';
const DM_BOT = 'aaaaaaaa-0000-4000-8000-000000007503';
const AP_PENDING = 'eeeeeeee-1111-4111-8111-eeeeeeee0001';
const AP_SETTLED = 'eeeeeeee-1111-4111-8111-eeeeeeee0002';
const AP_SET_PLAN = 'eeeeeeee-1111-4111-8111-eeeeeeee0003';
const BASE = 'https://api.example.com';

// 로컬 정오 기준: 같은 날(-10분)은 「오늘」, -30시간은 확실히 「어제 · 이전」.
const NOW = new Date(2026, 11, 15, 14, 0, 0).getTime();
const MIN = 60_000;
const HOUR = 3_600_000;
const SETTLE = {timeout: 10_000};

const SELF: Member = {
  id: ME,
  workspaceId: WS,
  kind: 'human',
  displayName: '한지후',
  handle: 'jihu',
};

const LOGIN_BODY = {
  accessToken: 'access-token-7512',
  refreshToken: 'refresh-token-7512',
  realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
  member: SELF,
};

function makeRoster(role: MembershipRole) {
  return [
    {
      id: ME,
      workspaceId: WS,
      kind: 'human',
      role,
      status: 'active',
      displayName: '한지후',
      handle: 'jihu',
      channelCount: 3,
      channelIds: [CH_GENERAL, DM_DAON, DM_BOT],
      capabilities: [],
      createdAtMs: 0,
      updatedAtMs: 0,
    },
    {
      id: DAON,
      workspaceId: WS,
      kind: 'human',
      role: 'member',
      status: 'active',
      displayName: '다온',
      handle: 'daon',
      channelCount: 2,
      channelIds: [CH_GENERAL, DM_DAON],
      capabilities: [],
      createdAtMs: 0,
      updatedAtMs: 0,
    },
    {
      id: BOT,
      workspaceId: WS,
      kind: 'agent',
      role: 'member',
      status: 'active',
      displayName: '김인턴',
      handle: 'kim-intern',
      ownerHumanId: ME,
      channelCount: 2,
      channelIds: [CH_GENERAL, DM_BOT],
      capabilities: [],
      createdAtMs: 0,
      updatedAtMs: 0,
    },
  ];
}

const CHANNELS = [
  {id: CH_GENERAL, workspaceId: WS, kind: 'public', name: 'agent-lab', muted: false},
  {id: DM_DAON, workspaceId: WS, kind: 'dm', dmKey: 'd1', memberIds: [ME, DAON], muted: false},
  {id: DM_BOT, workspaceId: WS, kind: 'dm', dmKey: 'd2', memberIds: [ME, BOT], muted: false},
];

function wireApproval(over: Record<string, unknown> = {}) {
  return {
    id: AP_PENDING,
    workspaceId: WS,
    runId: 'run-1',
    channelId: CH_GENERAL,
    requestedBy: BOT,
    actionType: 'tool_call',
    payload: {
      run_id: 'run-1',
      action_type: 'tool_call',
      tool_call: {call_id: 'call-1', name: 'work.session.end', arguments: '{}'},
      approval_reason: 'irreversible tool',
    },
    status: 'pending',
    expiresAtMs: NOW + HOUR,
    createdAtMs: NOW - 8 * MIN,
    ...over,
  };
}

function wireExpressionPlan(id = AP_SET_PLAN) {
  return {
    id,
    workspaceId: WS,
    runId: 'run-set',
    channelId: CH_GENERAL,
    requestedBy: BOT,
    actionType: 'workspace_action',
    payload: {
      run_id: 'run-set',
      action_type: 'workspace_action',
      action: {id: 'expression.set.plan', rows: [], required_role: 'member'},
    },
    status: 'pending',
    expiresAtMs: NOW + HOUR,
    createdAtMs: NOW - 5 * MIN,
    requestMessageId: 'msg-set-plan',
  };
}

function wireInboxItem(
  id: string,
  over: Record<string, unknown> = {},
) {
  return {
    id,
    kind: 'mention',
    reasons: ['mention'],
    channel: {id: CH_GENERAL, name: 'agent-lab', kind: 'public'},
    message: {
      id: `m-${id}`,
      seq: 11,
      authorMemberId: DAON,
      preview: '체크리스트 초안을 확인해 주세요.',
      deleted: false,
    },
    actorMemberId: DAON,
    createdAt: new Date(NOW - 10 * MIN).toISOString(),
    readAt: null,
    ...over,
  };
}

interface World {
  role?: MembershipRole;
  inboxItems?: unknown[];
  teamMemoryNotices?: Array<{
    id: string;
    kind: 'rollout_required' | 'teammate_call_enabled';
    agentMemberId?: string;
    summaryLine: string;
    createdAt: string;
    readAt: string | null;
  }>;
  pendingApprovals?: unknown[];
  settledApprovals?: unknown[];
  rejectedApprovals?: unknown[];
  expiredApprovals?: unknown[];
  /** 나에게 온 신호. 서버의 받은함 응답이 함께 싣는다. */
  signalItems?: unknown[];
  readStates?: unknown[];
  mentionMessages?: unknown[];
  agentRuns?: unknown[];
  /** 처리함에 열려 있는 신고(ADR-0241). 없으면 처리함이 없는 옛 서버(404)다. */
  openReports?: number;
  failInbox?: boolean;
  holdInbox?: Promise<void>;
  removeApprovalAfterDecision?: boolean;
  /** 묻는 에이전트가 코메토다. 등록한 사람이 있어도 팀이 함께 쓴다. */
  asksAsCometto?: boolean;
}

const json = (status: number, body: unknown): Response =>
  ({status, ok: status >= 200 && status < 300, text: async () => JSON.stringify(body)}) as unknown as Response;

function installFetch(world: World = {}) {
  const decisions: Array<{approvalId: string; approve: boolean; hostId?: string}> = [];
  const readStatePuts: Array<{channelId: string; body: Record<string, unknown>}> = [];
  const inboxReadPuts: string[] = [];
  let decidedIds = new Set<string>();

  const mock = jest.fn(async (url: string, init?: {method?: string; body?: string}) => {
    const target = String(url);
    const parsed = new URL(target);
    const method = (init?.method ?? 'GET').toUpperCase();

    if (target.includes('/decision')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        approve: boolean;
        host_id?: string;
        hostId?: string;
      };
      const approvalId = target.split('/approvals/')[1].split('/')[0];
      decisions.push({
        approvalId,
        approve: body.approve,
        hostId: body.host_id ?? body.hostId,
      });
      if (world.removeApprovalAfterDecision) decidedIds.add(approvalId);
      return json(200, {
        approvalId,
        status: body.approve ? 'approved' : 'rejected',
        decidedBy: ME,
        decidedAtMs: NOW,
      });
    }

    if (target.includes('/moderation/')) {
      if (world.openReports === undefined || !target.includes('/cases')) return json(404, {});
      return json(200, {openCount: world.openReports, cases: []});
    }

    if (/\/inbox(\/|$)/.test(parsed.pathname)) {
      if (method === 'PUT' && parsed.pathname.endsWith('/read')) {
        const id = parsed.pathname.split('/').slice(-2)[0];
        inboxReadPuts.push(id);
        return json(200, {id, readAt: new Date(NOW).toISOString(), unreadCount: 0});
      }
      if (world.failInbox) return json(500, {error: {code: 'internal', message: 'fail'}});
      const probe = parsed.searchParams.get('limit') === '1';
      if (!probe && world.holdInbox) await world.holdInbox;
      // 신호와 팀 기억 알림은 첫 쪽이면 몇 줄을 달라고 했든 함께 온다.
      const asides = {
        ...(world.teamMemoryNotices !== undefined
          ? {teamMemoryNotices: world.teamMemoryNotices}
          : {}),
        ...(world.signalItems !== undefined ? {signalItems: world.signalItems} : {}),
      };
      if (probe) return json(200, {items: [], nextCursor: null, unreadCount: 0, ...asides});
      return json(200, {
        items: world.inboxItems ?? [],
        nextCursor: null,
        unreadCount: (world.inboxItems ?? []).length,
        ...asides,
      });
    }

    if (target.includes('/approvals')) {
      const status = parsed.searchParams.get('status') ?? 'pending';
      if (status === 'pending') {
        const pending = (world.pendingApprovals ?? []).filter(
          item => !decidedIds.has(String((item as {id?: string}).id)),
        );
        return json(200, {approvals: pending});
      }
      if (status === 'approved') {
        return json(200, {approvals: world.settledApprovals ?? []});
      }
      if (status === 'rejected') {
        return json(200, {approvals: world.rejectedApprovals ?? []});
      }
      if (status === 'expired') {
        return json(200, {approvals: world.expiredApprovals ?? []});
      }
      return json(200, {approvals: []});
    }

    if (target.includes('/agent-runs')) {
      const matched = (world.agentRuns ?? []).filter(run => {
        const ch = (run as {channelId?: string}).channelId;
        return !ch || parsed.pathname.includes(ch);
      });
      return json(200, {runs: matched});
    }
    if (target.includes('/roster')) {
      const members = makeRoster(world.role ?? 'owner');
      return json(200, {
        members: world.asksAsCometto ? members.map(row => (row.id === BOT ? {...row, displayName: '코메토', defaultIdentity: true} : row)) : members,
      });
    }
    const rsPut = /\/channels\/([^/]+)\/read-state$/.exec(parsed.pathname);
    if (rsPut && method === 'PUT') {
      readStatePuts.push({
        channelId: rsPut[1],
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return json(200, {
        channel_id: rsPut[1],
        last_read_seq: 11,
        latest_seq: 11,
        unread_count: 0,
        mention_count: 0,
      });
    }
    if (target.includes('/read-state')) {
      return json(200, {read_states: world.readStates ?? []});
    }
    if (target.includes('/messages')) {
      return json(200, {messages: world.mentionMessages ?? []});
    }
    if (target.includes('/channels')) {
      return json(200, {channels: CHANNELS});
    }
    if (target.includes('/notification-rules')) {
      return json(200, {dnd: false});
    }
    return json(200, {});
  });

  globalThis.fetch = mock as unknown as typeof fetch;
  return {mock, decisions, readStatePuts, inboxReadPuts};
}

let queryClient: QueryClient | null = null;
const mmkvStore = (
  jest.requireMock('react-native-mmkv') as {__store: Map<string, string>}
).__store;

function mountInbox(props: {
  signals?: readonly InboxSignalItem[];
  onOpenConversation?: jest.Mock;
  onOpenTeamMemoryGrants?: jest.Mock;
  locale?: 'ko-KR' | 'en-US';
  scheme?: 'light' | 'dark';
  initialTab?: 'all' | 'needs-action' | 'agents';
  initialConfirmApprovalId?: string;
} = {}) {
  queryClient = new QueryClient({
    defaultOptions: {
      queries: {retry: false, gcTime: 0},
      mutations: {retry: false, gcTime: 0},
    },
  });
  const onOpenConversation = props.onOpenConversation ?? jest.fn();
  const onOpenTeamMemoryGrants = props.onOpenTeamMemoryGrants ?? jest.fn();
  const locale = props.locale ?? 'ko-KR';
  const feedRef: React.MutableRefObject<SocketFeed> = {current: NO_FEED};
  const createController = () =>
    createMobileLocaleController({
      port: {
        readPreference: () => locale,
        writePreference: () => undefined,
        readDevice: () => ({languages: [locale]}),
      },
      initializeIntl: () => undefined,
    });

  const core = (
    <SessionProvider member={SELF}>
      <ConnectionProvider feedRef={feedRef}>
        <InboxScreen
          active
          signals={props.signals}
          initialTab={props.initialTab}
          initialConfirmApprovalId={props.initialConfirmApprovalId}
          onOpenConversation={onOpenConversation}
          onOpenTeamMemoryGrants={onOpenTeamMemoryGrants}
        />
      </ConnectionProvider>
    </SessionProvider>
  );

  const localized =
    locale === 'ko-KR' ? (
      <QueryClientProvider client={queryClient}>{core}</QueryClientProvider>
    ) : (
      <QueryClientProvider client={queryClient}>
        <MobileLocaleProvider createController={createController}>{core}</MobileLocaleProvider>
      </QueryClientProvider>
    );

  const tree =
    props.scheme !== undefined ? (
      <FixedScheme scheme={props.scheme}>{localized}</FixedScheme>
    ) : (
      localized
    );

  const rendered = render(tree);
  return {
    rendered,
    feedRef,
    onOpenConversation,
    onOpenTeamMemoryGrants,
  };
}

function makeSignals(spies?: {
  onClaim?: jest.Mock;
  onOpen?: jest.Mock;
  onOpenPr?: jest.Mock;
  onViewAddress?: jest.Mock;
}): InboxSignalItem[] {
  return [
    {
      id: 'sig-unclaimed',
      kind: 'unclaimed',
      title: 'QA 피드백',
      channelName: 'qa-피드백',
      preview: '15분째 아무도 집지 않았어요',
      atMs: NOW - 15 * MIN,
      unread: true,
      onClaim: spies?.onClaim ?? jest.fn(),
      onOpen: spies?.onOpen ?? jest.fn(),
    },
    {
      id: 'sig-pr',
      kind: 'review_waiting',
      title: '코메토',
      channelName: 'qa-피드백',
      preview: 'PR #345를 올렸어요.',
      atMs: NOW - 2 * MIN,
      unread: true,
      onOpenPr: spies?.onOpenPr ?? jest.fn(),
    },
    {
      id: 'sig-paused',
      kind: 'address_paused',
      title: 'QA 피드백',
      channelName: 'qa-피드백',
      preview: '자동 실행이 멈췄어요.',
      atMs: NOW - 2 * HOUR,
      unread: true,
      onViewAddress: spies?.onViewAddress ?? jest.fn(),
    },
  ];
}

jest.setTimeout(30_000);

beforeEach(() => {
  jest.spyOn(Date, 'now').mockImplementation(() => NOW);
  mmkvStore.clear();
  __resetSessionStore();
  __resetServerBaseCache();
  setServerBase(BASE);
  sessionPort.applyLogin(LOGIN_BODY);
  const netInfo = NetInfo as unknown as {
    __emit?: (s: {isConnected: boolean; isInternetReachable: boolean}) => void;
  };
  netInfo.__emit?.({isConnected: true, isInternetReachable: true});
});

afterEach(() => {
  cleanup();
  queryClient?.clear();
  queryClient = null;
  jest.restoreAllMocks();
});

// =============================================================================
// AC 1: 큰 제목 30/36pt · 가로 칩 8개 순서 · 결정 대기 칩 없음
// =============================================================================
describe('AC1: 제목 30/36pt와 칩 8개 순서', () => {
  it('제목이 30/36pt이고 8개 칩이 확정 순서로 서며 결정 대기 칩은 남지 않는다', async () => {
    installFetch({inboxItems: [wireInboxItem('m1')]});
    mountInbox();

    await waitFor(() => expect(screen.getByTestId('inbox-tab-reply')).toBeTruthy(), SETTLE);

    const title = screen.getByTestId('header-title');
    const titleStyle = StyleSheet.flatten(title.props.style);
    expect(titleStyle.fontSize).toBe(30);
    expect(titleStyle.lineHeight).toBe(36);
    expect(title.props.accessibilityRole).toBe('header');

    const chips = screen.getAllByTestId(/^inbox-tab-(?!count-)/);
    expect(chips.map(c => c.props.testID)).toEqual([
      'inbox-tab-all',
      'inbox-tab-unread',
      'inbox-tab-needs-action',
      'inbox-tab-mentions',
      'inbox-tab-dm',
      'inbox-tab-thread',
      'inbox-tab-reply',
      'inbox-tab-agents',
    ]);
    expect(chips.map(c => c.props.accessibilityLabel)).toEqual([
      '전체',
      '안 읽음',
      '처리할 일',
      '멘션',
      'DM',
      '스레드',
      '답글',
      '에이전트',
    ]);
    expect(screen.queryByText(/결정 대기/)).toBeNull();
  });

  it('관리자의 「신고」는 「처리할 일」 다음에 열려 있는 수와 함께 선다 (ADR-0241 D11)', async () => {
    installFetch({inboxItems: [wireInboxItem('m1')], openReports: 3});
    mountInbox();
    const chip = await screen.findByTestId('inbox-tab-reports', {}, SETTLE);
    const order = screen.getAllByTestId(/^inbox-tab-(?!count-)/).map(c => c.props.testID);
    expect(order.indexOf('inbox-tab-reports')).toBe(order.indexOf('inbox-tab-needs-action') + 1);
    expect(chip.props.accessibilityLabel).toMatch(/신고.*3/);
  });

  it('처리함을 볼 수 없는 사람에게는 「신고」가 없다', async () => {
    installFetch({role: 'member', inboxItems: [wireInboxItem('m1')], openReports: 3});
    mountInbox();
    await waitFor(() => expect(screen.getByTestId('inbox-tab-reply')).toBeTruthy(), SETTLE);
    expect(screen.queryByTestId('inbox-tab-reports')).toBeNull();
  });

  it('순수 함수 inboxTabsFor가 확정 순서를 지킨다', () => {
    expect(INBOX_CHIP_ORDER).toEqual([
      'all',
      'unread',
      'needs-action',
      'reports',
      'mentions',
      'dm',
      'thread',
      'reply',
      'agents',
    ]);
    const input = {source: 'server', availableFilters: ['needs-action', 'mentions', 'agents']} as const;
    expect(inboxTabsFor({...input, reports: true})).toEqual(INBOX_CHIP_ORDER);
    expect(inboxTabsFor(input)).toEqual(INBOX_CHIP_ORDER.filter(tab => tab !== 'reports'));
  });
});

// =============================================================================
// AC 2: 전체 세 묶음 순서 · 빈 묶음 생략 · 같은 대화 항목 별도 줄 · 알림 2개 / 0개
// =============================================================================
describe('AC2: 전체 묶음 순서 · 같은 대화 항목 분리 · 알림 2개 / 빈 안내 1개', () => {
  it('처리할 일 → 오늘 → 어제 · 이전 순으로 서고 같은 대화의 서로 다른 항목도 각각 1줄이다', async () => {
    installFetch({
      pendingApprovals: [wireApproval()],
      inboxItems: [
        wireInboxItem('today-mention', {
          kind: 'mention',
          reasons: ['mention'],
          createdAt: new Date(NOW - 5 * MIN).toISOString(),
        }),
        wireInboxItem('today-reply', {
          kind: 'reply_to_me',
          reasons: ['reply_to_me'],
          channel: {id: CH_GENERAL, name: 'agent-lab', kind: 'public'},
          message: {
            id: 'm-reply',
            seq: 12,
            authorMemberId: BOT,
            preview: '같은 채널의 별도 답글이에요.',
            deleted: false,
          },
          createdAt: new Date(NOW - 20 * MIN).toISOString(),
        }),
        wireInboxItem('yesterday-dm', {
          kind: 'dm',
          reasons: ['dm'],
          channel: {id: DM_BOT, name: null, kind: 'dm'},
          actorMemberId: BOT,
          message: {
            id: 'm-old',
            seq: 2,
            authorMemberId: BOT,
            preview: '어제 보낸 요약이에요.',
            deleted: false,
          },
          createdAt: new Date(NOW - 30 * HOUR).toISOString(),
          readAt: new Date(NOW - 29 * HOUR).toISOString(),
        }),
      ],
    });
    mountInbox();

    await waitFor(() => expect(screen.getByTestId('inbox-section-earlier')).toBeTruthy(), SETTLE);

    const sections = screen.getAllByTestId(/^inbox-section-(todo|today|earlier)$/);
    expect(sections.map(s => s.props.testID)).toEqual([
      'inbox-section-todo',
      'inbox-section-today',
      'inbox-section-earlier',
    ]);
    // 같은 채널(#agent-lab)의 멘션과 답글이 합쳐지지 않고 각 1줄로 보인다.
    expect(screen.getByTestId('mailbox-row-inbox:today-mention')).toBeTruthy();
    expect(screen.getByTestId('mailbox-row-inbox:today-reply')).toBeTruthy();
    // 에이전트와의 1:1은 대화 하나가 한 줄이다(#8126).
    expect(screen.getByTestId(`mailbox-row-dm:${DM_BOT}`)).toBeTruthy();
  });

  it('에이전트와의 1:1은 몇 번을 주고받아도 한 줄이고, 그 대화의 승인과 사람끼리의 DM은 저마다의 줄이다 (#8126)', async () => {
    const said = (id: string, channelId: string, author: string, seq: number, preview: string, minutes: number, over: Record<string, unknown> = {}) =>
      wireInboxItem(id, {
        kind: 'reply_to_me',
        reasons: ['reply_to_me', 'dm'],
        channel: {id: channelId, name: null, kind: 'dm'},
        actorMemberId: author,
        message: {id: `m-${id}`, seq, authorMemberId: author, preview, deleted: false},
        createdAt: new Date(NOW - minutes * MIN).toISOString(),
        ...over,
      });
    const world = installFetch({
      pendingApprovals: [wireApproval({channelId: DM_BOT})],
      inboxItems: [
        said('a4', DM_BOT, BOT, 24, '네 번째 답', 2),
        said('h2', DM_DAON, DAON, 8, '리본은 제가 챙길게요', 3, {kind: 'dm', reasons: ['dm']}),
        said('a3', DM_BOT, BOT, 22, '세 번째 답', 4),
        said('t1', DM_BOT, BOT, 21, '스레드의 답', 5, {kind: 'thread_reply', reasons: ['thread_reply'], rootId: 'm-root'}),
        said('h1', DM_DAON, DAON, 7, '사진 보냈어요', 6, {kind: 'dm', reasons: ['dm']}),
        said('a2', DM_BOT, BOT, 19, '두 번째 답', 7),
        said('a1', DM_BOT, BOT, 18, '첫 번째 답', 8),
      ],
    });
    const onOpenConversation = jest.fn();
    mountInbox({onOpenConversation});
    const talk = await waitFor(() => screen.getByTestId(`mailbox-row-dm:${DM_BOT}`), SETTLE);
    expect(talk).toHaveTextContent(/네 번째 답/);
    expect(screen.queryByText('첫 번째 답')).toBeNull();
    expect(screen.getAllByTestId(/^mailbox-row-/).map(row => row.props.testID).sort()).toEqual(
      [`mailbox-row-approval:${AP_PENDING}`, `mailbox-row-dm:${DM_BOT}`, 'mailbox-row-inbox:h1', 'mailbox-row-inbox:h2', 'mailbox-row-inbox:t1'].sort(),
    );
    // 승인의 출처는 채널이 아니라 「DM」이다.
    expect(screen.getByTestId(`mailbox-source-approval:${AP_PENDING}`)).toHaveTextContent('승인 요청 · DM');

    // 누르면 그 대화로 간다. 읽음은 연 대화가 읽은 자리까지 올리므로 답 하나만 따로 읽음으로 적지 않는다.
    fireEvent.press(talk);
    expect(onOpenConversation).toHaveBeenCalledWith(DM_BOT, '김인턴');
    expect(world.inboxReadPuts).toEqual([]);

    // 「처리할 일」 칩의 승인 줄도 같은 출처다. 이름 앞에 #이 서지 않는다.
    fireEvent.press(screen.getByTestId('inbox-tab-needs-action'));
    await waitFor(() => expect(screen.getByTestId(`feed-source-approval:${AP_PENDING}`)).toHaveTextContent('승인 요청 · DM'), SETTLE);
  });

  it('알림만 2개면 빈 묶음을 빼고 2줄 + 조용한 안내를 보여 준다', async () => {
    installFetch({
      inboxItems: [],
      teamMemoryNotices: [
        {
          id: 'tm-1',
          kind: 'rollout_required',
          summaryLine: 'rollout',
          createdAt: new Date(NOW - HOUR).toISOString(),
          readAt: null,
        },
        {
          id: 'tm-2',
          kind: 'teammate_call_enabled',
          agentMemberId: BOT,
          summaryLine: 'teammate',
          createdAt: new Date(NOW - 2 * HOUR).toISOString(),
          readAt: new Date(NOW - 90 * MIN).toISOString(),
        },
      ],
    });
    mountInbox();

    await waitFor(
      () => expect(screen.getAllByTestId(/^team-memory-notice-row-/)).toHaveLength(2),
      SETTLE,
    );
    // 읽은 알림은 자리에 남지만 세지 않는다: 칩 · 하단 줄과 같은 수다(#8126).
    expect(screen.getByTestId('inbox-section-todo-count')).toHaveTextContent('1');
    expect(screen.queryByTestId('inbox-section-today')).toBeNull();
    expect(screen.queryByTestId('inbox-section-earlier')).toBeNull();
    expect(screen.getByTestId('inbox-quiet-messages')).toBeTruthy();
    expect(screen.queryByTestId('inbox-empty')).toBeNull();
  });

  it('항목이 0개면 빈 묶음 없이 빈 안내 1개만 보여 준다', async () => {
    installFetch({inboxItems: [], teamMemoryNotices: [], pendingApprovals: []});
    mountInbox();

    await waitFor(() => expect(screen.getByTestId('inbox-empty')).toBeTruthy(), SETTLE);
    expect(screen.getAllByTestId('inbox-empty')).toHaveLength(1);
    expect(screen.queryByTestId('inbox-section-todo')).toBeNull();
    expect(screen.queryByTestId('inbox-section-today')).toBeNull();
    expect(screen.queryByTestId('inbox-section-earlier')).toBeNull();
  });

  it('순수 함수 partitionMessagesByDay가 오늘/어제·이전을 정확히 나눈다', () => {
    const entries = [
      {key: 'a', kind: 'dm', atMs: NOW - 10 * MIN},
      {key: 'b', kind: 'mention', atMs: NOW - 30 * HOUR},
      {key: 'c', kind: 'task', atMs: NOW - 5 * MIN},
    ] as unknown as Parameters<typeof partitionMessagesByDay>[0];
    const res = partitionMessagesByDay(entries, NOW);
    expect(res.today.map(e => e.key)).toEqual(['a']);
    expect(res.earlier.map(e => e.key)).toEqual(['b']);
  });
});

// =============================================================================
// AC 3 & AC 4: 모두 보기 · 처리할 일/끝난 일 · 중복 0개 · 권한 · 칩 수 & 하단 탭 수
// =============================================================================
describe('AC3 & AC4: 모두 보기 · 처리할 일/끝난 일 · 중복 0개 · 칩 수와 하단 탭 수', () => {
  it('승인 1 · 팀 기억 1 · 신호 1 · 멘션 1이면 묶음과 칩이 같은 3, 멘션 1, 하단 탭은 그 합 4이며 모두 보기가 처리할 일 칩으로 간다 (#8126)', async () => {
    installFetch({
      signalItems: [
        {
          id: 'row-unclaimed',
          signalId: 'sig-unclaimed',
          installationId: 'wh-1',
          channelId: CH_GENERAL,
          channelName: 'agent-lab',
          messageId: 'm-sig',
          messageSeq: 7,
          addressLabel: '배포 알림',
          assignedHumanId: ME,
          status: 'failed',
          severity: 'normal',
          automationStage: 'triage_and_work',
          summary: '배포가 멈췄어요',
          createdAt: new Date(NOW - 40 * MIN).toISOString(),
        },
      ],
      role: 'owner',
      pendingApprovals: [wireApproval()],
      settledApprovals: [
        wireApproval({
          id: AP_SETTLED,
          status: 'approved',
          decidedBy: ME,
          decidedAtMs: NOW - HOUR,
        }),
      ],
      readStates: [
        {
          channel_id: CH_GENERAL,
          last_read_seq: 10,
          latest_seq: 11,
          unread_count: 1,
          mention_count: 1,
        },
      ],
      inboxItems: [wireInboxItem('m1')],
      teamMemoryNotices: [
        {
          id: 'tm-unread',
          kind: 'rollout_required',
          summaryLine: 'rollout',
          createdAt: new Date(NOW - HOUR).toISOString(),
          readAt: null,
        },
      ],
    });

    // AppShell까지 포함해 하단 탭 배지(needsMe.total)를 함께 검증한다.
    queryClient = new QueryClient({
      defaultOptions: {queries: {retry: false, gcTime: 0}, mutations: {retry: false, gcTime: 0}},
    });
    const shell = render(
      <QueryClientProvider client={queryClient}>
        <AppShell member={SELF} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('tab-dot-inbox')).toHaveTextContent('4'), SETTLE);
    shell.unmount();
    queryClient.clear();

    // 인박스 화면 자체에서 묶음 3 · 칩 3과 1 · 모두 보기 전환을 검증한다.
    mountInbox();
    await waitFor(() => expect(screen.getByTestId('inbox-section-todo-count')).toHaveTextContent('3'), SETTLE);

    await waitFor(
      () =>
        expect(
          within(screen.getByTestId('inbox-tab-needs-action')).getByTestId('inbox-tab-count-needs-action'),
        ).toHaveTextContent('3'),
      SETTLE,
    );
    expect(
      within(screen.getByTestId('inbox-tab-mentions')).getByTestId('inbox-tab-count-mentions'),
    ).toHaveTextContent('1');
    for (const hiddenTab of ['all', 'unread', 'dm', 'thread', 'reply', 'agents']) {
      expect(screen.queryByTestId(`inbox-tab-count-${hiddenTab}`)).toBeNull();
    }

    // 「모두 보기」를 1회 누르면 처리할 일 칩으로 이동하고 처리할 일 3개 + 끝난 일 1개로 나뉜다.
    fireEvent.press(screen.getByTestId('inbox-todo-see-all'));
    await waitFor(
      () =>
        expect(screen.getByTestId('inbox-tab-needs-action').props.accessibilityState).toEqual({
          selected: true,
        }),
      SETTLE,
    );
    await waitFor(() => expect(screen.getByTestId('inbox-section-done-todo')).toBeTruthy(), SETTLE);

    expect(screen.getByTestId('inbox-section-active-todo-count')).toHaveTextContent('3');
    const activeWell = screen.getByTestId('inbox-active-todo-well');
    expect(within(activeWell).getByTestId(`feed-row-approval:${AP_PENDING}`)).toBeTruthy();
    expect(within(activeWell).getByTestId('team-memory-notice-row-tm-unread')).toBeTruthy();
    expect(within(activeWell).getByTestId('inbox-signal-row-sig-unclaimed')).toBeTruthy();

    const doneWell = screen.getByTestId('inbox-done-todo-well');
    expect(within(doneWell).getByTestId(`feed-row-approval:${AP_SETTLED}`)).toBeTruthy();
    // 끝난 결정에는 결정 단추가 없고 칩 수에도 더하지 않는다.
    expect(within(doneWell).queryByTestId(`inbox-approval-${AP_SETTLED}-actions`)).toBeNull();
    expect(within(doneWell).queryByTestId(`inbox-approval-${AP_SETTLED}-approve`)).toBeNull();
    expect(within(doneWell).queryByTestId(`inbox-approval-${AP_SETTLED}-reject`)).toBeNull();
    expect(within(doneWell).queryByLabelText(/승인$|거부$/)).toBeNull();
    expect(
      within(screen.getByTestId('inbox-tab-needs-action')).getByTestId('inbox-tab-count-needs-action'),
    ).toHaveTextContent('3');
  });

  it('중복 입력에서도 partitionTodoItems는 중복 0개를 보장하고 비관리자에게 팀 기억 알림을 닫는다', async () => {
    const dupSignal = makeSignals()[0];
    const part = partitionTodoItems({
      approvals: [],
      teamMemoryNotices: [
        {id: 'n1', kind: 'rollout_required', summaryLine: '', createdAtMs: NOW, readAtMs: null},
        {id: 'n1', kind: 'rollout_required', summaryLine: '', createdAtMs: NOW, readAtMs: null},
      ],
      signals: [dupSignal, dupSignal],
      splitReadTeamMemoryAsDone: true,
    });
    expect(part.active).toHaveLength(2);
    expect(inboxChipCount('needs-action', {approvals: 0, arrivals: 0, mentions: 0})).toBe(0);
    expect(inboxChipCount('all', {approvals: 4, arrivals: 1, mentions: 2})).toBe(0);

    // 음성 대조(member): 서버가 알림을 실어 보내도 전체 · 안 읽음 · 처리할 일 모두 0개다.
    const notices = [
      {id: 'tm-1', kind: 'rollout_required' as const, summaryLine: '', createdAtMs: NOW, readAtMs: null},
    ];
    expect(filterVisibleTeamMemoryNotices(notices, 'all', false)).toEqual([]);
    expect(filterVisibleTeamMemoryNotices(notices, 'unread', false)).toEqual([]);
    expect(filterVisibleTeamMemoryNotices(notices, 'needs-action', false)).toEqual([]);

    installFetch({
      role: 'member',
      inboxItems: [wireInboxItem('m1')],
      teamMemoryNotices: [
        {
          id: 'tm-secret',
          kind: 'rollout_required',
          summaryLine: '',
          createdAt: new Date(NOW - MIN).toISOString(),
          readAt: null,
        },
      ],
    });
    mountInbox();
    await waitFor(() => expect(screen.getByTestId('mailbox-row-inbox:m1')).toBeTruthy(), SETTLE);
    expect(screen.queryByTestId('team-memory-notice-row-tm-secret')).toBeNull();
    fireEvent.press(screen.getByTestId('inbox-tab-needs-action'));
    await waitFor(() => expect(screen.getByTestId('inbox-empty')).toBeTruthy(), SETTLE);
    expect(screen.queryByTestId('team-memory-notice-row-tm-secret')).toBeNull();
  });

  it('순수 함수 sliceDoneTodoItems가 20건 상한과 남은 건수 경계를 정확히 계산한다', () => {
    const makeFakeEntry = (index: number) => ({
      kind: 'signal' as const,
      key: `signal:s-${index}`,
      atMs: NOW - index * MIN,
      settled: true,
      signal: {
        id: `s-${index}`,
        kind: 'unclaimed' as const,
        title: `신호 ${index}`,
        channelName: 'qa',
        preview: '끝남',
        atMs: NOW - index * MIN,
        unread: false,
        settled: true,
      },
    });
    const list150 = Array.from({length: 150}, (_, index) => makeFakeEntry(index));
    expect(TODO_DONE_PAGE_SIZE).toBe(20);
    expect(sliceDoneTodoItems([], 20)).toEqual({visible: [], remaining: 0, hasMore: false});
    expect(sliceDoneTodoItems(list150.slice(0, 20), 20)).toMatchObject({
      remaining: 0,
      hasMore: false,
    });
    expect(sliceDoneTodoItems(list150.slice(0, 21), 20)).toMatchObject({
      remaining: 1,
      hasMore: true,
    });
    expect(sliceDoneTodoItems(list150, 20).visible).toHaveLength(20);
    expect(sliceDoneTodoItems(list150, 20).remaining).toBe(130);
    expect(sliceDoneTodoItems(list150, 0).visible).toHaveLength(20);
  });

  const makeSettledApprovals = (
    count: number,
    status: 'approved' | 'rejected' | 'expired',
    offset: number,
  ) =>
    Array.from({length: count}, (_, i) => {
      const idx = offset + i;
      return wireApproval({
        id: `eeeeeeee-1111-4111-8111-${String(idx).padStart(12, '0')}`,
        status,
        decidedBy: ME,
        decidedAtMs: NOW - (idx + 1) * MIN,
        createdAtMs: NOW - (idx + 2) * MIN,
      });
    });

  it('끝난 일이 20건 이하이면 모두 그리고 「더 보기」 단추를 숨긴다', async () => {
    installFetch({settledApprovals: makeSettledApprovals(20, 'approved', 0)});
    mountInbox({initialTab: 'needs-action'});
    await waitFor(() => expect(screen.getByTestId('inbox-done-todo-well')).toBeTruthy(), SETTLE);
    expect(
      within(screen.getByTestId('inbox-done-todo-well')).getAllByTestId(/^feed-row-approval:/),
    ).toHaveLength(20);
    expect(screen.queryByTestId('inbox-done-todo-load-more')).toBeNull();
  });

  it('끝난 일이 20건을 넘으면 처음 20건만 그리고 「더 보기」로 20건씩 이어 그리며 탭을 나갔다 오면 다시 접힌다', async () => {
    installFetch({
      settledApprovals: makeSettledApprovals(25, 'approved', 0),
      rejectedApprovals: makeSettledApprovals(15, 'rejected', 25),
      expiredApprovals: makeSettledApprovals(5, 'expired', 40),
    });
    mountInbox({initialTab: 'needs-action'});
    await waitFor(() => expect(screen.getByTestId('inbox-done-todo-well')).toBeTruthy(), SETTLE);

    const doneRows = () =>
      within(screen.getByTestId('inbox-done-todo-well')).getAllByTestId(/^feed-row-approval:/);

    expect(doneRows()).toHaveLength(20);
    // 최신순 0번은 보이고 20번(21번째)은 아직 그려지지 않는다.
    expect(
      within(screen.getByTestId('inbox-done-todo-well')).getByTestId(
        'feed-row-approval:eeeeeeee-1111-4111-8111-000000000000',
      ),
    ).toBeTruthy();
    expect(
      within(screen.getByTestId('inbox-done-todo-well')).queryByTestId(
        'feed-row-approval:eeeeeeee-1111-4111-8111-000000000020',
      ),
    ).toBeNull();

    const loadMoreBtn = screen.getByTestId('inbox-done-todo-load-more');
    expect(loadMoreBtn.props.accessibilityRole).toBe('button');
    expect(loadMoreBtn).toHaveTextContent('더 보기');
    const loadMoreStyle = StyleSheet.flatten(loadMoreBtn.props.style) ?? {};
    expect(loadMoreStyle.minHeight).toBeGreaterThanOrEqual(TOUCH_TARGET);
    expect(loadMoreStyle.height).toBeUndefined();

    // 1회 누름 → 40건
    fireEvent.press(loadMoreBtn);
    expect(doneRows()).toHaveLength(40);
    expect(
      within(screen.getByTestId('inbox-done-todo-well')).getByTestId(
        'feed-row-approval:eeeeeeee-1111-4111-8111-000000000020',
      ),
    ).toBeTruthy();
    expect(screen.getByTestId('inbox-done-todo-load-more')).toBeTruthy();

    // 2회 누름 → 45건, 남은 건수 0이므로 「더 보기」가 사라진다.
    fireEvent.press(screen.getByTestId('inbox-done-todo-load-more'));
    expect(doneRows()).toHaveLength(45);
    expect(
      within(screen.getByTestId('inbox-done-todo-well')).getByTestId(
        'feed-row-approval:eeeeeeee-1111-4111-8111-000000000044',
      ),
    ).toBeTruthy();
    expect(screen.queryByTestId('inbox-done-todo-load-more')).toBeNull();

    // 다른 칩으로 나갔다 돌아오면 다시 처음 20건으로 접힌다.
    fireEvent.press(screen.getByTestId('inbox-tab-all'));
    fireEvent.press(screen.getByTestId('inbox-tab-needs-action'));
    await waitFor(() => expect(screen.getByTestId('inbox-done-todo-well')).toBeTruthy(), SETTLE);
    expect(doneRows()).toHaveLength(20);
    expect(screen.getByTestId('inbox-done-todo-load-more')).toBeTruthy();
  });

  it('끝난 일이 최대 150건(3상태 × 50건)이어도 첫 화면은 20건 상한을 지킨다', async () => {
    installFetch({
      settledApprovals: makeSettledApprovals(50, 'approved', 0),
      rejectedApprovals: makeSettledApprovals(50, 'rejected', 50),
      expiredApprovals: makeSettledApprovals(50, 'expired', 100),
    });
    mountInbox({initialTab: 'needs-action'});
    await waitFor(() => expect(screen.getByTestId('inbox-done-todo-well')).toBeTruthy(), SETTLE);
    expect(
      within(screen.getByTestId('inbox-done-todo-well')).getAllByTestId(/^feed-row-approval:/),
    ).toHaveLength(20);
    expect(screen.getByTestId('inbox-done-todo-load-more')).toBeTruthy();
  });
});

// =============================================================================
// AC 5: 전체 & 처리할 일 확인 1회 · 이모티콘 열기 1개 · 팀 기억 이동 · 에이전트 결과 분리
// =============================================================================
describe('AC5: 승인 확인 1회 · 이모티콘 열기 · 팀 기억 이동 · 에이전트 결과 분리', () => {
  it('전체에서 승인·거부는 확인 1회 뒤 요청 1회, 취소 시 0회다', async () => {
    const fixture = installFetch({
      pendingApprovals: [wireApproval()],
      inboxItems: [wireInboxItem('m1')],
    });
    mountInbox();

    await waitFor(() => expect(screen.getByTestId(`inbox-approval-${AP_PENDING}-approve`)).toBeTruthy(), SETTLE);
    fireEvent.press(screen.getByTestId(`inbox-approval-${AP_PENDING}-approve`));
    expect(screen.getByTestId(`inbox-approval-${AP_PENDING}-confirm`)).toBeTruthy();
    expect(fixture.decisions).toHaveLength(0);

    fireEvent.press(screen.getByTestId(`inbox-approval-${AP_PENDING}-confirm-cancel`));
    expect(screen.queryByTestId(`inbox-approval-${AP_PENDING}-confirm`)).toBeNull();
    expect(fixture.decisions).toHaveLength(0);

    fireEvent.press(screen.getByTestId(`inbox-approval-${AP_PENDING}-reject`));
    expect(fixture.decisions).toHaveLength(0);
    fireEvent.press(screen.getByTestId(`inbox-approval-${AP_PENDING}-confirm-commit`));
    await waitFor(() => expect(fixture.decisions).toHaveLength(1), SETTLE);
    expect(fixture.decisions[0]).toMatchObject({approvalId: AP_PENDING, approve: false});
  });

  it('처리할 일에서도 승인·거부는 확인 1회 뒤 요청 1회, 취소 시 0회다', async () => {
    const fixture2 = installFetch({pendingApprovals: [wireApproval()]});
    mountInbox({initialTab: 'needs-action'});

    await waitFor(() => expect(screen.getByTestId(`inbox-approval-${AP_PENDING}-approve`)).toBeTruthy(), SETTLE);
    fireEvent.press(screen.getByTestId(`inbox-approval-${AP_PENDING}-approve`));
    expect(fixture2.decisions).toHaveLength(0);
    fireEvent.press(screen.getByTestId(`inbox-approval-${AP_PENDING}-confirm-cancel`));
    expect(fixture2.decisions).toHaveLength(0);

    fireEvent.press(screen.getByTestId(`inbox-approval-${AP_PENDING}-approve`));
    fireEvent.press(screen.getByTestId(`inbox-approval-${AP_PENDING}-confirm-commit`));
    await waitFor(() => expect(fixture2.decisions).toHaveLength(1), SETTLE);
    expect(fixture2.decisions[0]).toMatchObject({approvalId: AP_PENDING, approve: true});
  });

  it('이모티콘 세트는 전체·처리할 일 모두 열기 1개만 두고 팀 기억은 허용 목록으로, 에이전트 결과는 에이전트 칩에만 선다', async () => {
    const fixture = installFetch({
      role: 'admin',
      pendingApprovals: [wireExpressionPlan()],
      teamMemoryNotices: [
        {
          id: 'tm-go',
          kind: 'rollout_required',
          summaryLine: 'rollout',
          createdAt: new Date(NOW - MIN).toISOString(),
          readAt: null,
        },
      ],
      agentRuns: [
        {
          id: 'run-agent-only',
          workspaceId: WS,
          channelId: CH_GENERAL,
          agentMemberId: BOT,
          status: 'succeeded',
          title: '주간 로그 정리',
          stepCount: 2,
          maxSteps: 4,
          startedAtMs: NOW - HOUR,
          finishedAtMs: NOW - 5 * MIN,
          createdAtMs: NOW - HOUR,
        },
      ],
    });
    const onOpenConversation = jest.fn();
    const onOpenTeamMemoryGrants = jest.fn();
    mountInbox({onOpenConversation, onOpenTeamMemoryGrants});

    // 전체: 이모티콘 세트 「열기」 1개만, 승인/거부 0개, 에이전트 결과 0개
    await waitFor(() => expect(screen.getByTestId(`decision-open-approval:${AP_SET_PLAN}`)).toBeTruthy(), SETTLE);
    expect(screen.queryByTestId(`inbox-approval-${AP_SET_PLAN}-approve`)).toBeNull();
    expect(screen.queryByTestId(`inbox-approval-${AP_SET_PLAN}-reject`)).toBeNull();
    expect(screen.queryByTestId('feed-row-run:run-agent-only')).toBeNull();

    fireEvent.press(screen.getByTestId(`decision-open-approval:${AP_SET_PLAN}`));
    expect(onOpenConversation).toHaveBeenCalledTimes(1);
    expect(fixture.decisions).toHaveLength(0);

    // 팀 기억 알림 누름 → 허용 목록으로 이동
    await waitFor(() => expect(screen.getByTestId('team-memory-notice-press-tm-go')).toBeTruthy(), SETTLE);
    fireEvent.press(screen.getByTestId('team-memory-notice-press-tm-go'));
    expect(onOpenTeamMemoryGrants).toHaveBeenCalledTimes(1);

    // 처리할 일 칩에도 에이전트 결과는 없고 이모티콘 세트 「열기」는 1개 유지
    fireEvent.press(screen.getByTestId('inbox-tab-needs-action'));
    await waitFor(() => expect(screen.getByTestId(`decision-open-approval:${AP_SET_PLAN}`)).toBeTruthy(), SETTLE);
    expect(screen.queryByTestId('feed-row-run:run-agent-only')).toBeNull();

    // 에이전트 칩에서만 에이전트 결과가 보인다
    fireEvent.press(screen.getByTestId('inbox-tab-agents'));
    await waitFor(() => expect(screen.getByTestId('feed-row-run:run-agent-only')).toBeTruthy(), SETTLE);
    expect(screen.getByTestId('feed-row-run:run-agent-only')).toHaveTextContent(/작업을 실행했어요/);
  });
});

// =============================================================================
// AC 6: #7471 신호 3종 S11 유지 · 비관리자 주소 조작 0개 · 출처 반복 없음
// =============================================================================
describe('AC6: #7471 신호 3종 · 비관리자 주소 조작 0개 · 출처 반복 없음', () => {
  it('관리자에게는 신호 3종 조작(내가 맡을게요·신호 열기, PR 열기, 주소 보기)이 모두 서고 출처에 처리할 일을 반복하지 않는다', async () => {
    const spies = {
      onClaim: jest.fn(),
      onOpen: jest.fn(),
      onOpenPr: jest.fn(),
      onViewAddress: jest.fn(),
    };
    const signals = makeSignals(spies);
    installFetch({role: 'owner'});
    mountInbox({signals});

    await waitFor(() => expect(screen.getByTestId('inbox-signal-claim-sig-unclaimed')).toBeTruthy(), SETTLE);
    expect(screen.getByTestId('inbox-signal-open-sig-unclaimed')).toBeTruthy();
    expect(screen.getByTestId('inbox-signal-open-pr-sig-pr')).toBeTruthy();
    expect(screen.getByTestId('inbox-signal-view-address-sig-paused')).toBeTruthy();

    fireEvent.press(screen.getByTestId('inbox-signal-claim-sig-unclaimed'));
    fireEvent.press(screen.getByTestId('inbox-signal-open-sig-unclaimed'));
    fireEvent.press(screen.getByTestId('inbox-signal-open-pr-sig-pr'));
    fireEvent.press(screen.getByTestId('inbox-signal-view-address-sig-paused'));
    expect(spies.onClaim).toHaveBeenCalledTimes(1);
    expect(spies.onOpen).toHaveBeenCalledTimes(1);
    expect(spies.onOpenPr).toHaveBeenCalledTimes(1);
    expect(spies.onViewAddress).toHaveBeenCalledTimes(1);

    for (const id of ['sig-unclaimed', 'sig-pr', 'sig-paused']) {
      const source = screen.getByTestId(`inbox-signal-source-${id}`);
      expect(source).not.toHaveTextContent(/처리할 일/);
    }
    expect(canActOnSignalAddress('owner')).toBe(true);
    expect(canActOnSignalAddress('admin')).toBe(true);
  });

  it.each(['member', 'guest'] as const)(
    '비관리자(%s)에게는 주소 조작 버튼이 0개이고 관리자 안내만 선다',
    async role => {
      expect(canActOnSignalAddress(role)).toBe(false);
      expect(canActOnSignalAddress(undefined)).toBe(false);

      installFetch({role});
      mountInbox({signals: makeSignals()});
      await waitFor(() => expect(screen.getByTestId('inbox-signal-row-sig-paused')).toBeTruthy(), SETTLE);
      expect(screen.queryByTestId('inbox-signal-view-address-sig-paused')).toBeNull();
      expect(screen.queryByLabelText(/주소 보기/)).toBeNull();
      expect(screen.getByTestId('inbox-signal-admin-only-sig-paused')).toHaveTextContent(
        /관리자만 주소를 확인하고 다시 켤 수 있어요/,
      );
    },
  );
});

// =============================================================================
// AC 7: 멘션 읽음 · 실행 위치 선택 · 기한 지남 · 오프라인 · 영수증/목적지 없음 · 로딩/오류/끊김
// =============================================================================
describe('AC7: 보존 동작과 네 상태 각 1회 재현', () => {
  it('멘션 읽음을 1회 재현한다', async () => {
    const f1 = installFetch({
      readStates: [
        {
          channel_id: CH_GENERAL,
          last_read_seq: 10,
          latest_seq: 11,
          unread_count: 1,
          mention_count: 1,
        },
      ],
      mentionMessages: [
        {
          id: 'm-mention-11',
          channelId: CH_GENERAL,
          seq: 11,
          hlcTs: NOW - MIN,
          hlcCount: 0,
          authorMemberId: DAON,
          type: 'text',
          body: '@jihu 멘션 확인해 주세요',
          createdAtMs: NOW - MIN,
          props: {mention_member_ids: [ME]},
        },
      ],
    });
    mountInbox();
    fireEvent.press(screen.getByTestId('inbox-tab-mentions'));
    await waitFor(() => expect(screen.getByTestId('mark-read-mention:m-mention-11')).toBeTruthy(), SETTLE);
    fireEvent.press(screen.getByTestId('mark-read-mention:m-mention-11'));
    await waitFor(() => expect(f1.readStatePuts).toHaveLength(1), SETTLE);
    expect(f1.readStatePuts[0].channelId).toBe(CH_GENERAL);
    expect(f1.readStatePuts[0].body.lastReadSeq ?? f1.readStatePuts[0].body.last_read_seq).toBe(11);
    expect(f1.readStatePuts[0].body.read_intent).toBeUndefined();
  });

  it('실행 위치 선택 + 확인 + 목적지 없는 결정 영수증을 1회 재현한다', async () => {
    const f2 = installFetch({
      removeApprovalAfterDecision: true,
      pendingApprovals: [
        wireApproval({
          payload: {
            run_id: 'run-1',
            action_type: 'tool_call',
            tool_call: {call_id: 'call-1', name: 'work.session.end', arguments: '{}'},
            execution: {
              kind: 'work_session_spawn',
              tool: 'codex',
              label: '리팩터링',
              requested_host_id: null,
              default_host_id: 'host-mac',
              host_candidates: [
                {
                  host_id: 'host-mac',
                  display_name: '내 맥북',
                  host_type: 'app',
                  tier: 'local',
                  scope: 'member',
                  online: true,
                  selectable: true,
                  unavailable_reason: null,
                },
                {
                  host_id: 'host-cloud',
                  display_name: '클라우드',
                  host_type: 'cloud',
                  tier: 'cloud',
                  scope: 'workspace',
                  online: true,
                  selectable: true,
                  unavailable_reason: null,
                },
              ],
            },
          },
        }),
      ],
    });
    mountInbox();
    await waitFor(
      () => expect(screen.getByTestId(`inbox-approval-${AP_PENDING}-host-option-host-cloud`)).toBeTruthy(),
      SETTLE,
    );
    fireEvent.press(screen.getByTestId(`inbox-approval-${AP_PENDING}-host-option-host-cloud`));
    fireEvent.press(screen.getByTestId(`inbox-approval-${AP_PENDING}-approve`));
    fireEvent.press(screen.getByTestId(`inbox-approval-${AP_PENDING}-confirm-commit`));
    await waitFor(() => expect(f2.decisions).toHaveLength(1), SETTLE);
    expect(f2.decisions[0].hostId).toBe('host-cloud');
    // 행이 재조회로 빠지면 영수증이 목적지 없는 알림(inbox-decision-note)으로 올라온다.
    await waitFor(() => expect(screen.getByTestId('inbox-decision-note')).toHaveTextContent(/승인을 기록했어요/), SETTLE);
    fireEvent.press(screen.getByTestId('inbox-decision-note-dismiss'));
    expect(screen.queryByTestId('inbox-decision-note')).toBeNull();
  });

  it('기한 지남 + 오프라인 안내 + 끊김 띠를 1회 재현한다', async () => {
    installFetch({
      pendingApprovals: [wireApproval({expiresAtMs: NOW - 5 * MIN})],
    });
    const m3 = mountInbox();
    await act(async () => {
      m3.feedRef.current({kind: 'raw', status: 'connected'});
    });
    await waitFor(() => expect(screen.getByTestId(`inbox-approval-${AP_PENDING}-actions`)).toBeTruthy(), SETTLE);
    expect(screen.getByTestId(`inbox-approval-${AP_PENDING}-actions`)).toHaveTextContent(/기한이 지난 요청이에요/);

    // 오프라인 전환 → shell-connection-strip(끊김 띠) + inbox-offline + decision-offline
    act(() => {
      const netInfo = NetInfo as unknown as {
        __emit: (s: {isConnected: boolean; isInternetReachable: boolean}) => void;
      };
      netInfo.__emit({isConnected: false, isInternetReachable: false});
    });
    await waitFor(() => expect(screen.getByTestId('shell-connection-strip')).toBeTruthy(), SETTLE);
    await waitFor(() => expect(screen.getByTestId('inbox-offline')).toBeTruthy(), SETTLE);
    expect(screen.getByTestId(`decision-offline-approval:${AP_PENDING}`)).toBeTruthy();
  });

  it('불러오기 상태를 1회 재현한다', async () => {
    let releaseInbox: () => void = () => {};
    installFetch({
      holdInbox: new Promise<void>(resolve => {
        releaseInbox = resolve;
      }),
    });
    mountInbox();
    await waitFor(() => expect(screen.getByTestId('inbox-loading')).toBeTruthy(), SETTLE);
    releaseInbox();
    await waitFor(() => expect(screen.getByTestId('inbox-empty')).toBeTruthy(), SETTLE);
  });

  it('오류와 다시 시도 상태를 1회 재현한다', async () => {
    installFetch({failInbox: true});
    mountInbox();
    await waitFor(() => expect(screen.getByTestId('inbox-error')).toBeTruthy(), SETTLE);
    expect(screen.getByTestId('inbox-error-retry')).toBeTruthy();
  });
});

// =============================================================================
// AC 8: 7개 언어 사전 · 영어 화면 한글 0개 · AX5 좁은 폭 조작 노출 · 낭독 구분
// =============================================================================
describe('AC8: 7개 언어 사전 · 영어 한글 0개 · AX5 좁은 폭 · 캡처 표면', () => {
  const NEW_KEYS: readonly MessageKey[] = [
    'inbox.row.sourceApprovalUnknown',
    'inbox.row.sourceExpressionSetUnknown',
    'inbox.row.agentActorAria',
    'inbox.row.decisionApproved',
    'inbox.row.decisionRejected',
    'inbox.row.decisionExpired',
    'inbox.row.decisionCancelled',
    'inbox.row.executionStatusAria',
    'inbox.section.seeAll',
    'inbox.section.today',
    'inbox.section.earlier',
    'inbox.section.activeTodo',
    'inbox.section.doneTodo',
    'inbox.section.headerWithCount',
    'inbox.section.quietMessages',
    'inbox.approval.phoneConfirmApprove',
    'inbox.approval.phoneConfirmReject',
    'inbox.approval.phoneConfirmApproveAction',
    'inbox.approval.phoneConfirmRejectAction',
    'inbox.signal.sourceUnclaimed',
    'inbox.signal.sourceReviewWaiting',
    'inbox.signal.sourceAddressPaused',
    'inbox.signal.claim',
    'inbox.signal.open',
    'inbox.signal.openPr',
    'inbox.signal.viewAddress',
    'inbox.signal.adminOnlyNotice',
  ];

  it('새 문구 27개 키가 7개 언어 사전 모두에 비어 있지 않게 들어 있다', () => {
    const catalogs = [
      ['ko-KR', koCatalog],
      ['en-US', enCatalog],
      ['ja-JP', jaCatalog],
      ['zh-Hans', zhHansCatalog],
      ['zh-Hant', zhHantCatalog],
      ['es-419', esCatalog],
      ['fr-FR', frCatalog],
    ] as const;

    for (const [locale, catalog] of catalogs) {
      for (const key of NEW_KEYS) {
        const entry = catalog[key];
        expect([locale, key, Array.isArray(entry) && entry.length > 0]).toEqual([
          locale,
          key,
          true,
        ]);
      }
    }
    const enFormat = createMessageService({messageLocale: 'en-US', catalog: enCatalog}).formatMessage;
    expect(signalSourceText('unclaimed', 'qa-feedback', enFormat)).toBe(
      'Unclaimed signal · qa-feedback',
    );
  });

  it('영어 화면에서 새 문구와 낭독에 한글이 0자이고 에이전트·사람이 낭독에서 구분된다', async () => {
    const hangul = /[가-힣]/;
    const enSignals: InboxSignalItem[] = [
      {
        id: 'sig-en',
        kind: 'unclaimed',
        title: 'QA Feedback',
        channelName: 'qa-feedback',
        preview: 'Unclaimed for 15 min',
        atMs: NOW - 15 * MIN,
        unread: true,
      },
    ];
    installFetch({
      role: 'owner',
      pendingApprovals: [wireApproval()],
      inboxItems: [
        wireInboxItem('en-msg', {
          message: {
            id: 'm-en',
            seq: 11,
            authorMemberId: DAON,
            preview: 'Please check the checklist.',
            deleted: false,
          },
        }),
      ],
    });
    // 영어 검증용 가상 로스터는 영어 이름으로 둔다.
    const origFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/roster')) {
        return json(200, {
          members: makeRoster('owner').map(m =>
            m.id === ME
              ? {...m, displayName: 'Jihu'}
              : m.id === DAON
                ? {...m, displayName: 'Daon'}
                : {...m, displayName: 'Kim Intern'},
          ),
        });
      }
      return origFetch(url, init);
    }) as unknown as typeof fetch;

    mountInbox({locale: 'en-US', signals: enSignals});
    await waitFor(() => expect(screen.getByTestId('mailbox-row-inbox:en-msg')).toBeTruthy(), SETTLE);
    await waitFor(() => expect(screen.getByTestId(`inbox-approval-${AP_PENDING}-approve`)).toBeTruthy(), SETTLE);
    expect(screen.getByTestId('inbox-signal-claim-sig-en')).toBeTruthy();

    // 승인 확인 단계까지 열어 확인 문구도 함께 검사한다.
    fireEvent.press(screen.getByTestId(`inbox-approval-${AP_PENDING}-approve`));
    expect(screen.getByTestId(`inbox-approval-${AP_PENDING}-confirm`)).toBeTruthy();

    const texts = screen.UNSAFE_getAllByType(require('react-native').Text);
    for (const node of texts) {
      const flat = Array.isArray(node.props.children)
        ? node.props.children.join('')
        : String(node.props.children ?? '');
      expect(flat).not.toMatch(hangul);
    }

    // 낭독 구분: 에이전트 줄에는 "Agent", 사람 줄에는 "Agent"가 없다.
    const approvalButtons = within(screen.getByTestId(`mailbox-row-approval:${AP_PENDING}`)).getAllByRole('button');
    expect(approvalButtons[0].props.accessibilityLabel).toContain('Agent');
    const humanButtons = within(screen.getByTestId('mailbox-row-inbox:en-msg')).getAllByRole('button');
    expect(humanButtons[0].props.accessibilityLabel).not.toContain('Agent');
  });

  it('기본 글자(1.0 · 390pt)에서는 한 줄 규격(.r1 row · sourceMinWidth 56 · 한 줄 줄임표 · 단추 들여쓰기)을 지킨다', async () => {
    const baseWindow = Dimensions.get('window');
    const defaultWindow = {...baseWindow, width: 390, height: 844, fontScale: 1.0};
    Dimensions.set({window: defaultWindow, screen: defaultWindow});
    try {
      installFetch({
        role: 'owner',
        pendingApprovals: [wireApproval()],
        inboxItems: [wireInboxItem('m1')],
      });
      mountInbox({signals: [makeSignals()[0]]});
      await waitFor(() => expect(screen.getByTestId(`mailbox-row-approval:${AP_PENDING}`)).toBeTruthy(), SETTLE);

      const baseApprovalRow = screen.getByTestId(`mailbox-row-approval:${AP_PENDING}`);
      expect(
        StyleSheet.flatten(within(baseApprovalRow).getByTestId('feed-row-head').props.style)
          .flexDirection,
      ).toBe('row');
      const baseSource = screen.getByTestId(`mailbox-source-approval:${AP_PENDING}`);
      expect(baseSource.props.numberOfLines).toBe(1);
      expect(StyleSheet.flatten(baseSource.props.style).flex).toBe(1);
      expect(StyleSheet.flatten(baseSource.props.style).minWidth).toBe(FEED_ROW.sourceMinWidth);
      expect(
        StyleSheet.flatten(within(baseApprovalRow).getByTestId('feed-row-time').props.style)
          .marginLeft,
      ).toBe('auto');
      expect(
        StyleSheet.flatten(within(baseApprovalRow).getByTestId('feed-row-actions').props.style)
          .paddingLeft,
      ).toBe(FEED_ROW.face + FEED_ROW.leadGap);
    } finally {
      cleanup();
      Dimensions.set({window: baseWindow, screen: baseWindow});
    }
  });

  it('가장 큰 글자(AX5 · 375pt)에서는 출처가 온전한 폭으로 내려가며 결정·신호·모두 보기 단추가 잘리거나 가려지지 않고 실제로 눌린다', async () => {
    const baseWindow = Dimensions.get('window');
    const ax5 = {...baseWindow, width: 375, height: 812, fontScale: 3.571};
    Dimensions.set({window: ax5, screen: ax5});

    const effectiveTouchHeight = (node: ReturnType<typeof screen.getByTestId>): number => {
      const style = StyleSheet.flatten(node.props.style) ?? {};
      const base =
        typeof style.minHeight === 'number'
          ? style.minHeight
          : typeof style.height === 'number'
            ? style.height
            : 0;
      const slop = node.props.hitSlop;
      if (typeof slop === 'number') return base + slop * 2;
      if (slop && typeof slop === 'object') {
        const top = typeof slop.top === 'number' ? slop.top : 0;
        const bottom = typeof slop.bottom === 'number' ? slop.bottom : 0;
        return base + top + bottom;
      }
      return base;
    };

    const expectNoClipContainer = (node: ReturnType<typeof screen.getByTestId>) => {
      const style = StyleSheet.flatten(node.props.style) ?? {};
      expect(style.height).toBeUndefined();
      expect(style.maxHeight).toBeUndefined();
      expect(style.overflow).not.toBe('hidden');
    };

    const expectReachableButton = (
      node: ReturnType<typeof screen.getByTestId>,
      options: {expectButtonScaleCap?: boolean} = {},
    ) => {
      expect(node.props.accessibilityRole).toBe('button');
      expect(node.props.disabled).not.toBe(true);
      const style = StyleSheet.flatten(node.props.style) ?? {};
      expect(style.display).not.toBe('none');
      expect(style.opacity).not.toBe(0);
      expect(effectiveTouchHeight(node)).toBeGreaterThanOrEqual(TOUCH_TARGET);

      const labels = within(node).UNSAFE_getAllByType(Text);
      expect(labels.length).toBeGreaterThan(0);
      for (const label of labels) {
        expect(label.props.numberOfLines).toBeUndefined();
        if (options.expectButtonScaleCap) {
          expect(label.props.maxFontSizeMultiplier).toBe(BUTTON_MAX_SCALE);
        }
      }
    };

    try {
      const spies = {
        onClaim: jest.fn(),
        onOpen: jest.fn(),
      };
      const fixture = installFetch({
        role: 'owner',
        pendingApprovals: [wireApproval()],
        inboxItems: [wireInboxItem('m1')],
        teamMemoryNotices: [
          {
            id: 'tm-ax5',
            kind: 'rollout_required',
            summaryLine: 'rollout',
            createdAt: new Date(NOW - HOUR).toISOString(),
            readAt: null,
          },
        ],
      });
      mountInbox({signals: [makeSignals(spies)[0]]});
      await waitFor(() => {
        expect(screen.getByTestId('inbox-todo-see-all')).toBeTruthy();
        expect(screen.getByTestId(`mailbox-row-approval:${AP_PENDING}`)).toBeTruthy();
        expect(screen.getByTestId('team-memory-notice-row-tm-ax5')).toBeTruthy();
        expect(screen.getByTestId('mailbox-row-inbox:m1')).toBeTruthy();
      }, SETTLE);

      // (a) 승인 · 신호 · 팀 기억 · 메시지 모든 줄의 머리/출처/시각이 세로 스택 + 무제한 줄바꿈 + 56pt 폭 갇힘 해제
      const rowChecks: ReadonlyArray<{rowId: string; sourceId: string; titleId?: string}> = [
        {
          rowId: `mailbox-row-approval:${AP_PENDING}`,
          sourceId: `mailbox-source-approval:${AP_PENDING}`,
          titleId: `mailbox-title-approval:${AP_PENDING}`,
        },
        {
          rowId: 'inbox-signal-row-sig-unclaimed',
          sourceId: 'inbox-signal-source-sig-unclaimed',
          titleId: 'inbox-signal-title-sig-unclaimed',
        },
        {
          rowId: 'team-memory-notice-row-tm-ax5',
          sourceId: 'team-memory-notice-source-tm-ax5',
        },
        {
          rowId: 'mailbox-row-inbox:m1',
          sourceId: 'mailbox-source-inbox:m1',
          titleId: 'mailbox-title-inbox:m1',
        },
      ];

      for (const check of rowChecks) {
        const row = screen.getByTestId(check.rowId);
        const head = within(row).getByTestId('feed-row-head');
        const headStyle = StyleSheet.flatten(head.props.style) ?? {};
        expect(headStyle.flexDirection).toBe('column');
        expect(headStyle.alignItems).toBe('stretch');
        expect(headStyle.minWidth).toBe(0);

        const sourceNode = screen.getByTestId(check.sourceId);
        const sourceStyle = StyleSheet.flatten(sourceNode.props.style) ?? {};
        expect(sourceNode.props.numberOfLines).toBeUndefined();
        expect(sourceStyle.flex).toBeUndefined();
        expect(sourceStyle.flexBasis).toBeUndefined();
        expect(sourceStyle.minWidth).not.toBe(FEED_ROW.sourceMinWidth);

        const timeNode = within(row).getByTestId('feed-row-time');
        const timeStyle = StyleSheet.flatten(timeNode.props.style) ?? {};
        expect(timeNode.props.numberOfLines).toBeUndefined();
        expect(timeStyle.marginLeft).toBeUndefined();

        if (check.titleId !== undefined) {
          expect(screen.getByTestId(check.titleId).props.numberOfLines).toBe(2);
        }
      }

      // (b) 묶음 머리와 「모두 보기」 단추: 줄바꿈 허용 · 클립 없음 · 44pt 이상 터치 영역
      const todoHeader = screen.getByTestId('inbox-section-todo-header');
      expectNoClipContainer(todoHeader);
      expect(StyleSheet.flatten(todoHeader.props.style).flexWrap).toBe('wrap');
      expectReachableButton(screen.getByTestId('inbox-todo-see-all'));

      // (c) 승인 단추 줄: 좌측 들여쓰기 0(카드 온전한 폭) · 폭 100% + flexShrink 1 + flexWrap wrap · 실제 확인/취소/전송
      const approvalRow = screen.getByTestId(`mailbox-row-approval:${AP_PENDING}`);
      const approvalActionsBox = within(approvalRow).getByTestId('feed-row-actions');
      expectNoClipContainer(approvalActionsBox);
      const approvalActionsBoxStyle = StyleSheet.flatten(approvalActionsBox.props.style) ?? {};
      expect(approvalActionsBoxStyle.flexDirection).toBe('row');
      expect(approvalActionsBoxStyle.flexWrap).toBe('wrap');
      expect(approvalActionsBoxStyle.paddingLeft).toBe(0);

      const decisionBar = screen.getByTestId(`inbox-approval-${AP_PENDING}-actions`);
      expectNoClipContainer(decisionBar);
      const decisionBarStyle = StyleSheet.flatten(decisionBar.props.style) ?? {};
      expect(decisionBarStyle.width).toBe('100%');
      expect(decisionBarStyle.flexShrink).toBe(1);
      expect(decisionBarStyle.minWidth).toBe(0);

      const decisionButtons = screen.getByTestId(`inbox-approval-${AP_PENDING}-buttons`);
      expectNoClipContainer(decisionButtons);
      expect(StyleSheet.flatten(decisionButtons.props.style).flexWrap).toBe('wrap');

      for (const id of [
        `inbox-approval-${AP_PENDING}-reject`,
        `inbox-approval-${AP_PENDING}-approve`,
      ]) {
        const btn = screen.getByTestId(id);
        expectReachableButton(btn, {expectButtonScaleCap: true});
        const btnStyle = StyleSheet.flatten(btn.props.style) ?? {};
        expect(btnStyle.maxWidth).toBe('100%');
        expect(btnStyle.flexShrink).toBe(1);
      }

      // 승인 누름 → 확인 상자 열림(문장 줄바꿈 제한 없음 · 단추 감싸기 · 취소 0회 → 확정 1회)
      fireEvent.press(screen.getByTestId(`inbox-approval-${AP_PENDING}-approve`));
      const confirmBox = screen.getByTestId(`inbox-approval-${AP_PENDING}-confirm`);
      expectNoClipContainer(confirmBox);
      expect(
        screen.getByTestId(`inbox-approval-${AP_PENDING}-confirm-prompt`).props.numberOfLines,
      ).toBeUndefined();
      const confirmButtons = screen.getByTestId(`inbox-approval-${AP_PENDING}-confirm-buttons`);
      expectNoClipContainer(confirmButtons);
      expect(StyleSheet.flatten(confirmButtons.props.style).flexWrap).toBe('wrap');

      expectReachableButton(screen.getByTestId(`inbox-approval-${AP_PENDING}-confirm-cancel`), {
        expectButtonScaleCap: true,
      });
      expectReachableButton(screen.getByTestId(`inbox-approval-${AP_PENDING}-confirm-commit`), {
        expectButtonScaleCap: true,
      });

      fireEvent.press(screen.getByTestId(`inbox-approval-${AP_PENDING}-confirm-cancel`));
      expect(screen.queryByTestId(`inbox-approval-${AP_PENDING}-confirm`)).toBeNull();
      expect(fixture.decisions).toHaveLength(0);

      fireEvent.press(screen.getByTestId(`inbox-approval-${AP_PENDING}-approve`));
      fireEvent.press(screen.getByTestId(`inbox-approval-${AP_PENDING}-confirm-commit`));
      await waitFor(() => expect(fixture.decisions).toHaveLength(1), SETTLE);
      expect(fixture.decisions[0]).toMatchObject({approvalId: AP_PENDING, approve: true});

      // (d) 신호 조작 줄: 폭 100% + flexWrap wrap + 실제 누름 동작
      const signalActions = screen.getByTestId('inbox-signal-actions-sig-unclaimed');
      expectNoClipContainer(signalActions);
      const signalActionsStyle = StyleSheet.flatten(signalActions.props.style) ?? {};
      expect(signalActionsStyle.width).toBe('100%');
      expect(signalActionsStyle.flexShrink).toBe(1);
      expect(signalActionsStyle.minWidth).toBe(0);
      expect(signalActionsStyle.flexWrap).toBe('wrap');

      const claimBtn = screen.getByTestId('inbox-signal-claim-sig-unclaimed');
      const openBtn = screen.getByTestId('inbox-signal-open-sig-unclaimed');
      expectReachableButton(claimBtn, {expectButtonScaleCap: true});
      expectReachableButton(openBtn, {expectButtonScaleCap: true});
      fireEvent.press(claimBtn);
      fireEvent.press(openBtn);
      expect(spies.onClaim).toHaveBeenCalledTimes(1);
      expect(spies.onOpen).toHaveBeenCalledTimes(1);

      // (e) 「모두 보기」 실제 누름 → 처리할 일 탭으로 이동
      fireEvent.press(screen.getByTestId('inbox-todo-see-all'));
      await waitFor(
        () =>
          expect(screen.getByTestId('inbox-tab-needs-action').props.accessibilityState).toEqual({
            selected: true,
          }),
        SETTLE,
      );
    } finally {
      cleanup();
      Dimensions.set({window: baseWindow, screen: baseWindow});
    }
  });

  it.each<InboxP1SurfaceWhich>(['full', 'notices', 'empty', 'todo', 'confirm'])(
    '시뮬레이터 캡처 표면 InboxP1Surface(%s)가 오류 없이 그려진다',
    which => {
      render(<InboxP1Surface which={which} />);
      expect(screen.getByTestId('header-title')).toHaveTextContent('인박스');
    },
  );
});

// =============================================================================
// 화면 검수 r1 수리 회귀 시험 (High 2건 · Medium 4건)
// =============================================================================
describe('화면 검수 r1 수리 회귀: 끝난 승인 낭독·순서, 팀 기억 출처·에이전트 표식, 402 헤더, 취소 경계', () => {
  const koFormat = createMessageService({messageLocale: 'ko-KR', catalog: koCatalog}).formatMessage;
  const enFormat = createMessageService({messageLocale: 'en-US', catalog: enCatalog}).formatMessage;
  const testDir = makeDirectory(makeRoster('owner') as RosterMember[]);

  it('High ① · Medium ③: 같은 승인 요청의 승인·거부·만료가 낭독에서 서로 다르게 읽히고 결정 결과가 실행 상태보다 먼저 선다', async () => {
    const baseApproval = (status: Approval['status'], id: string): Approval => ({
      id,
      workspaceId: WS,
      runId: 'run-r1',
      channelId: CH_GENERAL,
      requestedBy: BOT,
      actionType: 'tool_call',
      toolName: 'work.session.end',
      status,
      decidedBy: status === 'expired' ? undefined : ME,
      decidedAtMs: NOW - HOUR,
      expiresAtMs: NOW - HOUR + 5 * MIN,
      createdAtMs: NOW - 2 * HOUR,
    });
    const botActor = {name: '김인턴', handle: 'kim-intern', isAgent: true, ownerName: '한지후'};

    const approvedRow = feedItemRowView({
      item: approvalItem(koFormat, baseApproval('approved', 'ap-a'), botActor, 'agent-lab', NOW),
      formatMessage: koFormat,
      directory: testDir,
    });
    const approvedRunningRow = feedItemRowView({
      item: approvalItem(koFormat, baseApproval('approved', 'ap-g'), botActor, 'agent-lab', NOW, {
        run: {phase: 'running'},
      }),
      formatMessage: koFormat,
      directory: testDir,
    });
    const approvedDoneRow = feedItemRowView({
      item: approvalItem(koFormat, baseApproval('approved', 'ap-d'), botActor, 'agent-lab', NOW, {
        run: {phase: 'succeeded'},
      }),
      formatMessage: koFormat,
      directory: testDir,
    });
    const approvedFailedRow = feedItemRowView({
      item: approvalItem(koFormat, baseApproval('approved', 'ap-f'), botActor, 'agent-lab', NOW, {
        run: {phase: 'failed'},
      }),
      formatMessage: koFormat,
      directory: testDir,
    });
    const rejectedRow = feedItemRowView({
      item: approvalItem(koFormat, baseApproval('rejected', 'ap-r'), botActor, 'agent-lab', NOW),
      formatMessage: koFormat,
      directory: testDir,
    });
    const expiredRow = feedItemRowView({
      item: approvalItem(koFormat, baseApproval('expired', 'ap-e'), botActor, 'agent-lab', NOW),
      formatMessage: koFormat,
      directory: testDir,
    });

    // 같은 요청의 세 상태(승인 · 거부 · 만료)가 낭독에서 서로 다르게 읽힌다.
    expect(
      new Set([
        approvedRow.accessibilityLabel,
        rejectedRow.accessibilityLabel,
        expiredRow.accessibilityLabel,
      ]).size,
    ).toBe(3);

    // 낭독: 결정 결과가 맨 앞에 오고, 실행 상태는 따로 구분한다.
    expect(approvedRow.accessibilityLabel.startsWith('승인함.')).toBe(true);
    // 실행 소식이 없으면 「실행 중」이라고 지어내지 않는다(#8126).
    expect(approvedRow.accessibilityLabel).not.toContain('실행');
    expect(approvedRunningRow.accessibilityLabel).toContain('실행 상태: 실행 중');
    expect(approvedRunningRow.accessibilityLabel.indexOf('승인함')).toBeLessThan(
      approvedRunningRow.accessibilityLabel.indexOf('실행 상태: 실행 중'),
    );
    expect(approvedDoneRow.accessibilityLabel.startsWith('승인함.')).toBe(true);
    expect(approvedDoneRow.accessibilityLabel).toContain('실행 상태: 끝');
    expect(approvedFailedRow.accessibilityLabel.startsWith('승인함.')).toBe(true);
    expect(approvedFailedRow.accessibilityLabel).toContain('실행 상태: 실패');

    expect(rejectedRow.accessibilityLabel.startsWith('거부함.')).toBe(true);
    expect(rejectedRow.accessibilityLabel).not.toContain('실행 상태');
    expect(expiredRow.accessibilityLabel.startsWith('만료됨.')).toBe(true);
    expect(expiredRow.accessibilityLabel).not.toContain('실행 상태');

    // 화면 미리보기: 결정 결과가 실행 상태 · 요청보다 먼저 선다(한 줄 줄임표에서도 보존).
    expect(approvedRow.preview.startsWith('승인함 · 작업 세션 종료')).toBe(true);
    expect(approvedRunningRow.preview.startsWith('승인함 · 실행 중 · ')).toBe(true);
    expect(approvedDoneRow.preview.startsWith('승인함 · 끝 · ')).toBe(true);
    expect(approvedFailedRow.preview.startsWith('승인함 · 실패 · ')).toBe(true);
    expect(rejectedRow.preview.startsWith('거부함 · ')).toBe(true);
    expect(expiredRow.preview.startsWith('만료됨 · ')).toBe(true);

    // 실제 InboxScreen(P1-A4 끝난 일) 통합 확인(한국어 + 영어 한글 0자).
    const idApproved = 'eeeeeeee-2222-4111-8111-000000000001';
    const idRejected = 'eeeeeeee-2222-4111-8111-000000000002';
    const idExpired = 'eeeeeeee-2222-4111-8111-000000000003';
    installFetch({
      settledApprovals: [
        wireApproval({id: idApproved, status: 'approved', decidedBy: ME, decidedAtMs: NOW - MIN}),
      ],
      rejectedApprovals: [
        wireApproval({id: idRejected, status: 'rejected', decidedBy: ME, decidedAtMs: NOW - 2 * MIN}),
      ],
      expiredApprovals: [
        wireApproval({id: idExpired, status: 'expired', decidedAtMs: NOW - 3 * MIN}),
      ],
    });
    mountInbox({initialTab: 'needs-action'});
    await waitFor(() => expect(screen.getByTestId('inbox-done-todo-well')).toBeTruthy(), SETTLE);

    const doneApprovedBtn = within(
      screen.getByTestId(`feed-row-approval:${idApproved}`),
    ).getByRole('button');
    const doneRejectedBtn = within(
      screen.getByTestId(`feed-row-approval:${idRejected}`),
    ).getByRole('button');
    const doneExpiredBtn = within(
      screen.getByTestId(`feed-row-approval:${idExpired}`),
    ).getByRole('button');

    expect(doneApprovedBtn.props.accessibilityLabel).toMatch(/^승인함\./);
    expect(doneApprovedBtn.props.accessibilityLabel).not.toContain('실행 상태');
    expect(doneRejectedBtn.props.accessibilityLabel).toMatch(/^거부함\./);
    expect(doneExpiredBtn.props.accessibilityLabel).toMatch(/^만료됨\./);
    expect(screen.getByTestId(`feed-preview-approval:${idApproved}`)).toHaveTextContent(
      /^승인함 · 작업 세션 종료/,
    );
    expect(screen.getByTestId(`feed-preview-approval:${idRejected}`)).toHaveTextContent(/^거부함 · /);
    expect(screen.getByTestId(`feed-preview-approval:${idExpired}`)).toHaveTextContent(/^만료됨 · /);

    // 영어 로케일 확인(한글 0자 · Approved/Rejected/Expired 구분).
    const enApproved = feedItemRowView({
      item: approvalItem(
        enFormat,
        baseApproval('approved', 'ap-en-a'),
        {name: 'Kim Intern', handle: 'kim-intern', isAgent: true},
        'agent-lab',
        NOW,
      ),
      formatMessage: enFormat,
      directory: testDir,
    });
    const enRejected = feedItemRowView({
      item: approvalItem(
        enFormat,
        baseApproval('rejected', 'ap-en-r'),
        {name: 'Kim Intern', handle: 'kim-intern', isAgent: true},
        'agent-lab',
        NOW,
      ),
      formatMessage: enFormat,
      directory: testDir,
    });
    const enExpired = feedItemRowView({
      item: approvalItem(
        enFormat,
        baseApproval('expired', 'ap-en-e'),
        {name: 'Kim Intern', handle: 'kim-intern', isAgent: true},
        'agent-lab',
        NOW,
      ),
      formatMessage: enFormat,
      directory: testDir,
    });
    expect(enApproved.accessibilityLabel).toMatch(/^Approved\./);
    expect(enApproved.accessibilityLabel).not.toContain('Execution status');
    expect(enApproved.preview).toMatch(/^Approved · (?!Working)/);
    expect(enRejected.accessibilityLabel).toMatch(/^Rejected\./);
    expect(enExpired.accessibilityLabel).toMatch(/^Expired\./);
    for (const row of [enApproved, enRejected, enExpired]) {
      expect(row.accessibilityLabel).not.toMatch(/[가-힣]/);
      expect(row.preview).not.toMatch(/[가-힣]/);
    }
  });

  it('High ② · Medium ②: 팀 기억 알림은 안 읽음·읽음·영어 모두 종류만 남기고 실제 에이전트 이름일 때만 에이전트 표식을 더한다', async () => {
    const rolloutNotice = {
      id: 'tm-rollout',
      kind: 'rollout_required' as const,
      summaryLine: 'rollout',
      createdAt: new Date(NOW - HOUR).toISOString(),
      readAt: null,
    };
    const teammateReadNotice = {
      id: 'tm-teammate-read',
      kind: 'teammate_call_enabled' as const,
      agentMemberId: BOT,
      summaryLine: 'teammate',
      createdAt: new Date(NOW - 2 * HOUR).toISOString(),
      readAt: new Date(NOW - 90 * MIN).toISOString(),
    };

    // (a) 순수 모델: 실제 에이전트 vs 일반 「팀 기억」 vs 비에이전트 멤버
    const agentView = teamMemoryNoticeRowView({
      notice: {
        id: 'tm-u1',
        kind: 'teammate_call_enabled',
        agentMemberId: BOT,
        summaryLine: '',
        createdAtMs: NOW - 2 * HOUR,
        readAtMs: NOW - HOUR,
      },
      agentName: '김인턴',
      agentIsAgent: true,
      nowMs: NOW,
      formatMessage: koFormat,
    });
    const rolloutView = teamMemoryNoticeRowView({
      notice: {
        id: 'tm-u2',
        kind: 'rollout_required',
        summaryLine: '',
        createdAtMs: NOW - HOUR,
        readAtMs: null,
      },
      nowMs: NOW,
      formatMessage: koFormat,
    });
    const humanFallbackView = teamMemoryNoticeRowView({
      notice: {
        id: 'tm-u3',
        kind: 'teammate_call_enabled',
        agentMemberId: DAON,
        summaryLine: '',
        createdAtMs: NOW - HOUR,
        readAtMs: null,
      },
      agentName: '다온',
      agentIsAgent: false,
      nowMs: NOW,
      formatMessage: koFormat,
    });
    const missingMemberView = teamMemoryNoticeRowView({
      notice: {
        id: 'tm-u4',
        kind: 'teammate_call_enabled',
        agentMemberId: '00000000-0000-4000-8000-000000000999',
        summaryLine: '',
        createdAtMs: NOW - HOUR,
        readAtMs: null,
      },
      agentName: undefined,
      agentIsAgent: false,
      nowMs: NOW,
      formatMessage: koFormat,
    });

    expect(agentView.source).toBe('팀 기억 허용');
    expect(rolloutView.source).toBe('팀 기억 허용');
    expect(agentView.accessibilityLabel).toContain('팀 기억 허용, 김인턴, 에이전트, ');
    expect(agentView.accessibilityLabel).not.toContain('처리할 일');
    expect(rolloutView.accessibilityLabel).toContain('팀 기억 허용, 팀 기억, ');
    expect(rolloutView.accessibilityLabel).not.toContain('팀 기억, 에이전트');
    expect(rolloutView.accessibilityLabel).not.toContain('처리할 일');
    expect(humanFallbackView.accessibilityLabel).toContain('팀 기억 허용, 다온, ');
    expect(humanFallbackView.accessibilityLabel).not.toContain('다온, 에이전트');
    expect(missingMemberView.title).toBe('팀 기억');
    expect(missingMemberView.accessibilityLabel).toContain('팀 기억 허용, 팀 기억, ');
    expect(missingMemberView.accessibilityLabel).not.toContain('팀 기억, 에이전트');

    // (b) P1-A2(알림 2개) 및 P1-A4(처리할 일 — 처리할 일 / 끝난 일) 한국어 확인
    installFetch({
      role: 'owner',
      inboxItems: [],
      teamMemoryNotices: [rolloutNotice, teammateReadNotice],
    });
    mountInbox();
    await waitFor(
      () => expect(screen.getAllByTestId(/^team-memory-notice-row-/)).toHaveLength(2),
      SETTLE,
    );
    expect(screen.getByTestId('team-memory-notice-source-tm-rollout')).toHaveTextContent('팀 기억 허용');
    expect(screen.getByTestId('team-memory-notice-source-tm-rollout')).not.toHaveTextContent(/처리할 일/);
    expect(screen.getByTestId('team-memory-notice-source-tm-teammate-read')).toHaveTextContent('팀 기억 허용');
    expect(screen.getByTestId('team-memory-notice-source-tm-teammate-read')).not.toHaveTextContent(/처리할 일/);
    expect(
      screen.getByTestId('team-memory-notice-press-tm-teammate-read').props.accessibilityLabel,
    ).toContain('팀 기억 허용, 김인턴, 에이전트, ');
    expect(
      screen.getByTestId('team-memory-notice-press-tm-rollout').props.accessibilityLabel,
    ).toContain('팀 기억 허용, 팀 기억, ');
    expect(
      screen.getByTestId('team-memory-notice-press-tm-rollout').props.accessibilityLabel,
    ).not.toContain('팀 기억, 에이전트');

    // 처리할 일 칩의 「끝난 일」에서도 「처리할 일 ·」이 붙지 않는다.
    fireEvent.press(screen.getByTestId('inbox-tab-needs-action'));
    await waitFor(() => expect(screen.getByTestId('inbox-done-todo-well')).toBeTruthy(), SETTLE);
    const doneWell = screen.getByTestId('inbox-done-todo-well');
    expect(within(doneWell).getByTestId('team-memory-notice-source-tm-teammate-read')).toHaveTextContent(
      '팀 기억 허용',
    );
    expect(within(doneWell).getByTestId('team-memory-notice-source-tm-teammate-read')).not.toHaveTextContent(
      /처리할 일/,
    );
    expect(
      within(doneWell).getByTestId('team-memory-notice-press-tm-teammate-read').props
        .accessibilityLabel,
    ).toContain('김인턴, 에이전트');
  });

  it('High ② · Medium ② (영어): 팀 기억 알림은 Team memory access만 쓰고 Action needed 반복이 없으며 실제 에이전트에만 Agent 표식을 붙인다', async () => {
    const rolloutNotice = {
      id: 'tm-rollout',
      kind: 'rollout_required' as const,
      summaryLine: 'rollout',
      createdAt: new Date(NOW - HOUR).toISOString(),
      readAt: null,
    };
    const teammateReadNotice = {
      id: 'tm-teammate-read',
      kind: 'teammate_call_enabled' as const,
      agentMemberId: BOT,
      summaryLine: 'teammate',
      createdAt: new Date(NOW - 2 * HOUR).toISOString(),
      readAt: new Date(NOW - 90 * MIN).toISOString(),
    };
    installFetch({
      role: 'owner',
      inboxItems: [],
      teamMemoryNotices: [rolloutNotice, teammateReadNotice],
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/roster')) {
        return json(200, {
          members: makeRoster('owner').map(m =>
            m.id === BOT ? {...m, displayName: 'Code Review'} : m,
          ),
        });
      }
      return origFetch(url, init);
    }) as unknown as typeof fetch;

    mountInbox({locale: 'en-US', initialTab: 'needs-action'});
    await waitFor(() => expect(screen.getByTestId('inbox-done-todo-well')).toBeTruthy(), SETTLE);
    const enRolloutSource = screen.getByTestId('team-memory-notice-source-tm-rollout');
    const enDoneSource = within(screen.getByTestId('inbox-done-todo-well')).getByTestId(
      'team-memory-notice-source-tm-teammate-read',
    );
    expect(enRolloutSource).toHaveTextContent('Team memory access');
    expect(enRolloutSource).not.toHaveTextContent(/Action needed/);
    expect(enDoneSource).toHaveTextContent('Team memory access');
    expect(enDoneSource).not.toHaveTextContent(/Action needed/);
    expect(
      screen.getByTestId('team-memory-notice-press-tm-teammate-read').props.accessibilityLabel,
    ).toContain('Code Review, Agent');
    expect(
      screen.getByTestId('team-memory-notice-press-tm-teammate-read').props.accessibilityLabel,
    ).not.toContain('Action needed');
    expect(
      screen.getByTestId('team-memory-notice-press-tm-rollout').props.accessibilityLabel,
    ).toContain('Team memory access, Team memory, ');
    expect(
      screen.getByTestId('team-memory-notice-press-tm-rollout').props.accessibilityLabel,
    ).not.toContain('Team memory, Agent');
  });

  it('Medium ①: 402pt 기본 글자에서 「처리할 일」과 숫자가 한 텍스트로 묶여 숫자만 줄바꿈되지 않으며 큰 글자 줄바꿈은 유지된다', async () => {
    const baseWindow = Dimensions.get('window');
    const w402 = {...baseWindow, width: 402, height: 874, fontScale: 1.0};
    Dimensions.set({window: w402, screen: w402});
    try {
      installFetch({
        role: 'owner',
        pendingApprovals: [wireApproval()],
        teamMemoryNotices: [
          {
            id: 'tm-402',
            kind: 'rollout_required',
            summaryLine: 'rollout',
            createdAt: new Date(NOW - HOUR).toISOString(),
            readAt: null,
          },
        ],
      });
      mountInbox({initialTab: 'needs-action', signals: [makeSignals()[0]]});
      await waitFor(
        () => expect(screen.getByTestId('inbox-section-active-todo-count')).toHaveTextContent('3'),
        SETTLE,
      );

      const header = screen.getByTestId('inbox-section-active-todo-header');
      expect(StyleSheet.flatten(header.props.style).flexWrap).toBe('wrap');

      const group = screen.getByTestId('inbox-section-active-todo-header-group');
      const groupStyle = StyleSheet.flatten(group.props.style) ?? {};
      expect(groupStyle.flexWrap).not.toBe('wrap');
      expect(groupStyle.flexDirection).not.toBe('row');

      // 제목과 숫자가 비분리 공백(\u00A0)으로 이어진 단일 Text 안에 함께 서고 numberOfLines 제한이 없다.
      const titleNode = screen.getByTestId('inbox-section-active-todo-header-title');
      expect(titleNode.props.numberOfLines).toBeUndefined();
      expect(titleNode).toHaveTextContent('처리할 일\u00A03');
      const countNode = within(titleNode).getByTestId('inbox-section-active-todo-count');
      expect(countNode).toHaveTextContent('3');
    } finally {
      cleanup();
      Dimensions.set({window: baseWindow, screen: baseWindow});
    }
  });

  it('Medium ④: 확인 상자의 「취소」 단추는 밝게·어둡게 모두 바탕과 갈리는 채움·경계를 가지며 확정 단추보다 약한 위계를 유지한다', () => {
    for (const scheme of ['light', 'dark'] as const) {
      const palette = paletteFrom(DEFAULT_THEME_ID, scheme);
      for (const direction of ['approve', 'reject'] as const) {
        const localClient = new QueryClient({
          defaultOptions: {queries: {retry: false, gcTime: 0}, mutations: {retry: false, gcTime: 0}},
        });
        const view = render(
          <QueryClientProvider client={localClient}>
            <FixedScheme scheme={scheme}>
              <SessionProvider member={SELF}>
                <ApprovalDecision
                  approvalId={AP_PENDING}
                  confirmBeforeCommit
                  initialConfirm={direction}
                  onSettled={jest.fn()}
                  testIDPrefix="confirm-r1"
                />
              </SessionProvider>
            </FixedScheme>
          </QueryClientProvider>,
        );

        const box = screen.getByTestId('confirm-r1-confirm');
        const cancelBtn = screen.getByTestId('confirm-r1-confirm-cancel');
        const commitBtn = screen.getByTestId('confirm-r1-confirm-commit');

        const boxStyle = StyleSheet.flatten(box.props.style) ?? {};
        const cancelStyle = StyleSheet.flatten(cancelBtn.props.style) ?? {};
        const commitStyle = StyleSheet.flatten(commitBtn.props.style) ?? {};

        // 바탕(surfaceMuted)과 다른 면 + 공용 보조 단추의 테두리(ADR-0189 증보 9). 낱말이 단추를 말하므로 테두리는 3:1 이 아니어도 된다.
        expect(boxStyle.backgroundColor).toBe(palette.surfaceMuted);
        expect(cancelStyle.backgroundColor).toBe(controlLook(palette).fill);
        expect(cancelStyle.backgroundColor).not.toBe(boxStyle.backgroundColor);
        expect(contrast(String(cancelStyle.backgroundColor), String(boxStyle.backgroundColor))).toBeGreaterThanOrEqual(
          1.05,
        );
        expect(cancelStyle.borderWidth).toBe(1);
        expect(cancelStyle.borderColor).toBe(controlLook(palette).line);
        expect(contrast(String(cancelStyle.borderColor), String(boxStyle.backgroundColor))).toBeGreaterThanOrEqual(
          1.7,
        );

        // 약한 위계 유지: 취소는 주/위험 채움이 아니고, 확정 단추만 주(primary) 또는 위험(dangerFill) 채움이다.
        expect(cancelStyle.backgroundColor).not.toBe(palette.primary);
        expect(cancelStyle.backgroundColor).not.toBe(palette.dangerFill);
        expect(commitStyle.backgroundColor).toBe(
          direction === 'approve' ? palette.primary : palette.dangerFill,
        );

        // 누름 영역 44pt + 큰 글자 상한 유지
        const slop = cancelBtn.props.hitSlop as {top?: number; bottom?: number} | undefined;
        expect(
          Number(cancelStyle.minHeight ?? 0) + Number(slop?.top ?? 0) + Number(slop?.bottom ?? 0),
        ).toBeGreaterThanOrEqual(TOUCH_TARGET);
        const cancelLabel = within(cancelBtn).UNSAFE_getAllByType(Text)[0];
        expect(cancelLabel.props.maxFontSizeMultiplier).toBe(BUTTON_MAX_SCALE);

        view.unmount();
        localClient.clear();
      }
    }
  });
});

// =============================================================================
// 화면 재검수 r2 수리 회귀 시험 (High 1건 · Medium 1건 · Nitpick 1건)
// =============================================================================
describe('화면 재검수 r2 수리 회귀: 에이전트 작업 결과 구분(아이콘·색·글·낭독), AX5 취소 스크롤, 줄바꿈', () => {
  const koFormat = createMessageService({messageLocale: 'ko-KR', catalog: koCatalog}).formatMessage;
  const enFormat = createMessageService({messageLocale: 'en-US', catalog: enCatalog}).formatMessage;
  const testDir = makeDirectory(makeRoster('owner') as RosterMember[]);
  const botActor = {name: '김인턴', handle: 'kim-intern', isAgent: true, ownerName: '한지후'};

  function makeRun(
    status: AgentRun['status'],
    id: string,
    ageMinutes: number,
    title = '로그 정리',
  ): AgentRun {
    const isLive =
      status === 'queued' ||
      status === 'running' ||
      status === 'awaiting_approval' ||
      status === 'paused';
    return {
      id,
      workspaceId: WS,
      channelId: CH_GENERAL,
      agentMemberId: BOT,
      status,
      input: {title},
      stepCount: 3,
      maxSteps: 10,
      createdAtMs: NOW - (ageMinutes + 10) * MIN,
      startedAtMs: NOW - (ageMinutes + 8) * MIN,
      updatedAtMs: NOW - ageMinutes * MIN,
      ...(isLive ? {} : {finishedAtMs: NOW - ageMinutes * MIN}),
    };
  }

  it('High ① (순수 모델 · 한영): 같은 제목·단계의 에이전트 작업이 성공·실패·취소·응답 없음·실행 중마다 아이콘·색·글·낭독이 모두 다르게 구분된다', () => {
    const statuses: readonly AgentRun['status'][] = [
      'succeeded',
      'failed',
      'cancelled',
      'timed_out',
      'running',
    ];
    const views = Object.fromEntries(
      statuses.map((status, idx) => [
        status,
        feedItemRowView({
          item: runItem(koFormat, makeRun(status, `run-${status}`, (idx + 1) * 10), botActor, 'agent-lab', NOW),
          formatMessage: koFormat,
          directory: testDir,
        }),
      ]),
    ) as Record<(typeof statuses)[number], ReturnType<typeof feedItemRowView>>;

    // 1) 아이콘(배지 종류 + 실제 래스터 아이콘 자산)이 5가지 모두 다르다.
    expect(views.succeeded.badge).toBe('done');
    expect(views.failed.badge).toBe('failed');
    expect(views.cancelled.badge).toBe('cancelled');
    expect(views.timed_out.badge).toBe('warn');
    expect(views.running.badge).toBe('running');
    expect(new Set(statuses.map(s => views[s].badge)).size).toBe(5);
    expect(
      new Set(statuses.map(s => FEED_BADGE_ICONS[views[s].badge as keyof typeof FEED_BADGE_ICONS])).size,
    ).toBe(5);

    // 2) 끝난 작업은 결과를 미리보기 맨 앞에 세워 작은 폰·큰 글자 줄임표에서도 잘리지 않으며, 색 톤도 구분된다.
    expect(views.succeeded.preview).toMatch(/^완료 · "로그 정리" 작업을 실행했어요 · 3\/10 단계$/);
    expect(views.succeeded.previewOutcome).toEqual({label: '완료', tone: 'ok'});
    expect(views.succeeded.unread).toBe(false);

    expect(views.failed.preview).toMatch(/^실패 · "로그 정리" 작업을 실행했어요 · 3\/10 단계$/);
    expect(views.failed.previewOutcome).toEqual({label: '실패', tone: 'danger'});
    expect(views.failed.unread).toBe(false);

    expect(views.cancelled.preview).toMatch(/^취소 · "로그 정리" 작업을 실행했어요 · 3\/10 단계$/);
    expect(views.cancelled.previewOutcome).toEqual({label: '취소', tone: 'muted'});
    expect(views.cancelled.unread).toBe(false);

    expect(views.timed_out.preview).toMatch(/^응답 없음 · "로그 정리" 작업을 실행했어요 · 3\/10 단계$/);
    expect(views.timed_out.previewOutcome).toEqual({label: '응답 없음', tone: 'warn'});
    expect(views.timed_out.unread).toBe(false);

    expect(views.running.preview).toBe('"로그 정리" 작업을 실행했어요 · 3/10 단계');
    expect(views.running.previewOutcome).toBeUndefined();
    expect(views.running.unread).toBe(true);

    expect(new Set(statuses.map(s => views[s].preview)).size).toBe(5);

    // 3) 낭독(accessibilityLabel): 끝난 4가지 상태는 결과가 맨 앞에 서고, 5가지 상태 모두 서로 다르게 읽힌다.
    expect(views.succeeded.accessibilityLabel).toMatch(/^완료\. 김인턴, 에이전트 /);
    expect(views.failed.accessibilityLabel).toMatch(/^실패\. 김인턴, 에이전트 /);
    expect(views.cancelled.accessibilityLabel).toMatch(/^취소\. 김인턴, 에이전트 /);
    expect(views.timed_out.accessibilityLabel).toMatch(/^응답 없음\. 김인턴, 에이전트 /);
    expect(views.running.accessibilityLabel).toMatch(/^김인턴, 에이전트 /);
    expect(views.running.accessibilityLabel).not.toMatch(/^(완료|실패|취소|응답 없음)\./);
    expect(new Set(statuses.map(s => views[s].accessibilityLabel)).size).toBe(5);

    // 4) 영어 로케일에서도 성공·실패·취소·응답 없음이 서로 다르고 한글이 0자다.
    const enActor = {name: 'Kim Intern', handle: 'kim-intern', isAgent: true};
    const enDone = feedItemRowView({
      item: runItem(enFormat, makeRun('succeeded', 'run-en-ok', 10, 'Log cleanup'), enActor, 'agent-lab', NOW),
      formatMessage: enFormat,
      directory: testDir,
    });
    const enFail = feedItemRowView({
      item: runItem(enFormat, makeRun('failed', 'run-en-fail', 20, 'Log cleanup'), enActor, 'agent-lab', NOW),
      formatMessage: enFormat,
      directory: testDir,
    });
    const enCancel = feedItemRowView({
      item: runItem(enFormat, makeRun('cancelled', 'run-en-cancel', 30, 'Log cleanup'), enActor, 'agent-lab', NOW),
      formatMessage: enFormat,
      directory: testDir,
    });
    const enTimeout = feedItemRowView({
      item: runItem(enFormat, makeRun('timed_out', 'run-en-to', 40, 'Log cleanup'), enActor, 'agent-lab', NOW),
      formatMessage: enFormat,
      directory: testDir,
    });
    expect(enDone.preview).toMatch(/^Done · /);
    expect(enFail.preview).toMatch(/^Failed · /);
    expect(enCancel.preview).toMatch(/^Cancelled · /);
    expect(enTimeout.preview).toMatch(/^No response · /);
    expect(enDone.accessibilityLabel).toMatch(/^Done\./);
    expect(enFail.accessibilityLabel).toMatch(/^Failed\./);
    expect(enCancel.accessibilityLabel).toMatch(/^Cancelled\./);
    expect(enTimeout.accessibilityLabel).toMatch(/^No response\./);
    for (const row of [enDone, enFail, enCancel, enTimeout]) {
      expect(row.preview).not.toMatch(/[가-힣]/);
      expect(row.accessibilityLabel).not.toMatch(/[가-힣]/);
    }
  });

  it.each([
    {label: '밝게·375pt 기본', scheme: 'light' as const, width: 375, height: 667, fontScale: 1.0},
    {label: '어둡게·375pt AX5', scheme: 'dark' as const, width: 375, height: 667, fontScale: 3.571},
  ])(
    'High ① (실제 InboxScreen 에이전트 탭 · $label): 성공·실패·취소·응답 없음이 아이콘·색·글·낭독으로 뚜렷이 구분되고 대비를 지킨다',
    async spec => {
      const baseWindow = Dimensions.get('window');
      const runs = [
        makeRun('running', 'run-ui-live', 5),
        makeRun('succeeded', 'run-ui-ok', 15),
        makeRun('failed', 'run-ui-fail', 25),
        makeRun('cancelled', 'run-ui-cancel', 35),
        makeRun('timed_out', 'run-ui-timeout', 45),
      ];

      try {
        const win = {...baseWindow, width: spec.width, height: spec.height, fontScale: spec.fontScale};
        Dimensions.set({window: win, screen: win});
        const palette = paletteFrom(DEFAULT_THEME_ID, spec.scheme);

        installFetch({agentRuns: runs});
        mountInbox({initialTab: 'agents', scheme: spec.scheme});

        await waitFor(
          () => expect(screen.getByTestId('feed-row-run:run-ui-timeout')).toBeTruthy(),
          SETTLE,
        );

        const expected = [
          {
            id: 'run-ui-ok',
            badge: 'done',
            badgeBg: palette.okSurface,
            badgeTint: palette.ok,
            outcomeText: '완료',
            outcomeColor: palette.ok,
          },
          {
            id: 'run-ui-fail',
            badge: 'failed',
            badgeBg: palette.dangerSurface,
            badgeTint: palette.danger,
            outcomeText: '실패',
            outcomeColor: palette.danger,
          },
          {
            id: 'run-ui-cancel',
            badge: 'cancelled',
            badgeBg: palette.surfaceMuted,
            badgeTint: palette.textMuted,
            outcomeText: '취소',
            outcomeColor: palette.textMuted,
          },
          {
            id: 'run-ui-timeout',
            badge: 'warn',
            badgeBg: palette.warnSurface,
            badgeTint: palette.warn,
            outcomeText: '응답 없음',
            outcomeColor: palette.warn,
          },
        ] as const;

        const badgeSources = new Set<unknown>();
        const badgeBgColors = new Set<string>();
        const outcomeColors = new Set<string>();
        const spokenLabels = new Set<string>();

        for (const item of expected) {
          const row = screen.getByTestId(`feed-row-run:${item.id}`);
          const badgeNode = within(row).getByTestId(`feed-badge-${item.badge}`, {
            includeHiddenElements: true,
          });
          const badgeStyle = StyleSheet.flatten(badgeNode.props.style) ?? {};
          expect(badgeStyle.backgroundColor).toBe(item.badgeBg);
          const badgeImg = within(badgeNode).UNSAFE_getByType(Image);
          const badgeIconStyle = StyleSheet.flatten(badgeImg.props.style) ?? {};
          expect(badgeIconStyle.tintColor).toBe(item.badgeTint);
          expect(contrast(String(badgeIconStyle.tintColor), String(badgeStyle.backgroundColor))).toBeGreaterThanOrEqual(
            3.0,
          );
          badgeSources.add(badgeImg.props.source);
          badgeBgColors.add(String(badgeStyle.backgroundColor));

          const outcomeNode = within(row).getByTestId(`feed-outcome-run:${item.id}`);
          expect(outcomeNode).toHaveTextContent(item.outcomeText);
          const outcomeStyle = StyleSheet.flatten(outcomeNode.props.style) ?? {};
          expect(outcomeStyle.color).toBe(item.outcomeColor);
          expect(contrast(String(outcomeStyle.color), palette.bg)).toBeGreaterThanOrEqual(4.5);
          outcomeColors.add(String(outcomeStyle.color));

          const previewNode = within(row).getByTestId(`feed-preview-run:${item.id}`);
          expect(previewNode).toHaveTextContent(new RegExp(`^${item.outcomeText} · `));

          const rowBtn = within(row).getByRole('button');
          expect(rowBtn.props.accessibilityLabel).toMatch(new RegExp(`^${item.outcomeText}\\.`));
          spokenLabels.add(String(rowBtn.props.accessibilityLabel));
        }

        // 실행 중인 작업은 완료 체크 표시가 아니라 running 배지를 쓴다.
        const liveRow = screen.getByTestId('feed-row-run:run-ui-live');
        expect(
          within(liveRow).queryByTestId('feed-badge-done', {includeHiddenElements: true}),
        ).toBeNull();
        const liveBadge = within(liveRow).getByTestId('feed-badge-running', {
          includeHiddenElements: true,
        });
        expect(StyleSheet.flatten(liveBadge.props.style)?.backgroundColor).toBe(palette.agentSurface);
        expect(within(liveRow).queryByTestId('feed-outcome-run:run-ui-live')).toBeNull();

        // 성공 · 실패 · 취소 · 응답 없음 4종이 아이콘 · 배지 색 · 결과 글자 색 · 낭독 모두 서로 다르다.
        expect(badgeSources.size).toBe(4);
        expect(badgeBgColors.size).toBe(4);
        expect(outcomeColors.size).toBe(4);
        expect(spokenLabels.size).toBe(4);
      } finally {
        cleanup();
        Dimensions.set({window: baseWindow, screen: baseWindow});
      }
    },
  );

  it.each(['all', 'needs-action'] as const)(
    'Medium ① (%s 탭): 최대 글자(AX5)에서 확인 상자까지 스크롤해 내린 뒤 취소하면 원래 요청과 단추가 보이도록 스크롤 위치를 복원한다',
    async initialTab => {
      const baseWindow = Dimensions.get('window');
      const ax5 = {...baseWindow, width: 375, height: 667, fontScale: 3.571};
      Dimensions.set({window: ax5, screen: ax5});
      const scrollSpy = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => {});

      try {
        const {decisions} = installFetch({
          pendingApprovals: [wireApproval()],
          inboxItems: [wireInboxItem('m1')],
          teamMemoryNotices: [
            {
              id: 'tm-scroll',
              kind: 'rollout_required',
              summaryLine: 'rollout',
              createdAt: new Date(NOW - HOUR).toISOString(),
              readAt: null,
            },
          ],
        });
        mountInbox({initialTab});
        await waitFor(
          () => expect(screen.getByTestId(`inbox-approval-${AP_PENDING}-approve`)).toBeTruthy(),
          SETTLE,
        );

        const list = screen.getByTestId('inbox-list');
        const fireScroll = (y: number) =>
          fireEvent.scroll(list, {
            nativeEvent: {
              contentOffset: {x: 0, y},
              contentSize: {width: 375, height: 2400},
              layoutMeasurement: {width: 375, height: 667},
            },
          });

        // 1) 승인 단추가 보이는 위치(y=420)에서 승인 탭 → 확인 상자 끝(y=700)까지 스크롤 → 취소
        fireScroll(420);
        fireEvent.press(screen.getByTestId(`inbox-approval-${AP_PENDING}-approve`));
        expect(screen.getByTestId(`inbox-approval-${AP_PENDING}-confirm`)).toBeTruthy();

        fireScroll(700);
        fireEvent.press(screen.getByTestId(`inbox-approval-${AP_PENDING}-confirm-cancel`));
        expect(screen.queryByTestId(`inbox-approval-${AP_PENDING}-confirm`)).toBeNull();
        expect(screen.getByTestId(`inbox-approval-${AP_PENDING}-approve`)).toBeTruthy();
        expect(decisions).toHaveLength(0);
        expect(scrollSpy).toHaveBeenCalledTimes(1);
        expect(scrollSpy).toHaveBeenLastCalledWith({offset: 420, animated: false});

        // 2) 바로 이어서 거부 → 아래(y=710)로 스크롤 → 취소해도 같은 원래 위치(420)로 돌아온다.
        fireEvent.press(screen.getByTestId(`inbox-approval-${AP_PENDING}-reject`));
        expect(screen.getByTestId(`inbox-approval-${AP_PENDING}-confirm`)).toBeTruthy();
        fireScroll(710);
        fireEvent.press(screen.getByTestId(`inbox-approval-${AP_PENDING}-confirm-cancel`));
        expect(decisions).toHaveLength(0);
        expect(scrollSpy).toHaveBeenCalledTimes(2);
        expect(scrollSpy).toHaveBeenLastCalledWith({offset: 420, animated: false});

        // 3) 스크롤하지 않은 채 바로 취소하면 불필요한 스크롤 점프가 없다.
        fireEvent.press(screen.getByTestId(`inbox-approval-${AP_PENDING}-approve`));
        fireEvent.press(screen.getByTestId(`inbox-approval-${AP_PENDING}-confirm-cancel`));
        expect(scrollSpy).toHaveBeenCalledTimes(2);

        // 4) 취소 직후 같은 화면에서 바로 승인 → 확정하면 1회 전송된다.
        fireEvent.press(screen.getByTestId(`inbox-approval-${AP_PENDING}-approve`));
        fireEvent.press(screen.getByTestId(`inbox-approval-${AP_PENDING}-confirm-commit`));
        await waitFor(() => expect(decisions).toHaveLength(1), SETTLE);
        expect(decisions[0]).toEqual({approvalId: AP_PENDING, approve: true, hostId: undefined});
      } finally {
        scrollSpy.mockRestore();
        cleanup();
        Dimensions.set({window: baseWindow, screen: baseWindow});
      }
    },
  );

  it('Medium ① (initialConfirmApprovalId 경로): 펼침 전 기록이 없어도 접힌 확인 상자 높이만큼 스크롤을 되돌린다', async () => {
    const baseWindow = Dimensions.get('window');
    const ax5 = {...baseWindow, width: 375, height: 667, fontScale: 3.571};
    Dimensions.set({window: ax5, screen: ax5});
    const scrollSpy = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => {});

    try {
      installFetch({pendingApprovals: [wireApproval()]});
      mountInbox({initialTab: 'all', initialConfirmApprovalId: AP_PENDING});
      await waitFor(
        () => expect(screen.getByTestId(`inbox-approval-${AP_PENDING}-confirm`)).toBeTruthy(),
        SETTLE,
      );
      fireEvent(screen.getByTestId(`inbox-approval-${AP_PENDING}-confirm`), 'layout', {
        nativeEvent: {layout: {x: 0, y: 0, width: 320, height: 280}},
      });
      fireEvent.scroll(screen.getByTestId('inbox-list'), {
        nativeEvent: {
          contentOffset: {x: 0, y: 650},
          contentSize: {width: 375, height: 2400},
          layoutMeasurement: {width: 375, height: 667},
        },
      });
      fireEvent.press(screen.getByTestId(`inbox-approval-${AP_PENDING}-confirm-cancel`));
      expect(scrollSpy).toHaveBeenCalledWith({offset: 370, animated: false});
    } finally {
      scrollSpy.mockRestore();
      cleanup();
      Dimensions.set({window: baseWindow, screen: baseWindow});
    }
  });

  it.each([
    ['데려온 에이전트의 승인 줄에는 주인이 있다', false],
    ['코메토의 승인 줄에는 주인이 없다', true],
  ])('%s (#8092)', async (_, asksAsCometto) => {
    installFetch({pendingApprovals: [wireApproval()], asksAsCometto});
    mountInbox({initialTab: 'all'});
    const row = await screen.findByTestId(`mailbox-row-approval:${AP_PENDING}`, {}, SETTLE);
    expect(within(row).queryAllByText('한지후 님이 관리')).toHaveLength(asksAsCometto ? 0 : 1);
  });

  it.each([
    {label: 'AX5(3.571)', fontScale: 3.571, stacked: true},
    {label: '기본(1.0)', fontScale: 1.0, stacked: false},
  ])(
    'Nitpick ① (402pt $label): 출처의 #채널이 한 덩어리로 묶이고 관리·주의 각주가 한글 어절 단위로 줄바꿈된다',
    async spec => {
      const baseWindow = Dimensions.get('window');
      const CH_KR_RELEASE = 'aaaaaaaa-0000-4000-8000-000000007599';
      const win = {...baseWindow, width: 402, height: 874, fontScale: spec.fontScale};
      Dimensions.set({window: win, screen: win});

      installFetch({
        pendingApprovals: [
          wireApproval({id: AP_PENDING, channelId: CH_KR_RELEASE, isReversible: false}),
          {...wireExpressionPlan(AP_SET_PLAN), channelId: CH_KR_RELEASE},
        ],
      });
      const origFetch = globalThis.fetch;
      globalThis.fetch = jest.fn(async (url: string, init?: RequestInit) => {
        if (String(url).includes('/channels')) {
          return json(200, {
            channels: [
              ...CHANNELS,
              {id: CH_KR_RELEASE, workspaceId: WS, kind: 'public', name: '출시-준비', muted: false},
            ],
          });
        }
        return origFetch(url, init);
      }) as unknown as typeof fetch;

      try {
        mountInbox({initialTab: 'all'});
        await waitFor(
          () => expect(screen.getByTestId(`mailbox-source-approval:${AP_SET_PLAN}`)).toBeTruthy(),
          SETTLE,
        );

        const exprSource = screen.getByTestId(`mailbox-source-approval:${AP_SET_PLAN}`);
        const approvalSource = screen.getByTestId(`mailbox-source-approval:${AP_PENDING}`);
        expect(exprSource).toHaveTextContent('이모티콘 세트 · #출시-준비');
        expect(approvalSource).toHaveTextContent('승인 요청 · #출시-준비');

        if (spec.stacked) {
          // AX5: 앞쪽 출처와 `#출시-준비`가 flexWrap 안 별도 Text 덩어리로 분리되어 `#`만 윗줄에 남지 않는다.
          const exprStyle = StyleSheet.flatten(exprSource.props.style) ?? {};
          expect(exprStyle.flexDirection).toBe('row');
          expect(exprStyle.flexWrap).toBe('wrap');
          const exprParts = within(exprSource).UNSAFE_getAllByType(Text);
          expect(exprParts.map(node => node.props.children)).toEqual(['이모티콘 세트 · ', '#출시-준비']);
          expect(exprParts.every(node => node.props.lineBreakStrategyIOS === 'hangul-word')).toBe(true);

          const approvalParts = within(approvalSource).UNSAFE_getAllByType(Text);
          expect(approvalParts.map(node => node.props.children)).toEqual(['승인 요청 · ', '#출시-준비']);
        } else {
          // 기본 글자(1.0): 한 줄 규격 단일 Text 유지
          expect(exprSource.props.numberOfLines).toBe(1);
          expect(exprSource.props.children).toBe('이모티콘 세트 · #출시-준비');
        }

        const approvalRow = screen.getByTestId(`mailbox-row-approval:${AP_PENDING}`);
        const managedText = within(approvalRow).getByText('한지후 님이 관리');
        const noteText = within(approvalRow).getByText('되돌릴 수 없음');
        expect(managedText.props.lineBreakStrategyIOS).toBe('hangul-word');
        expect(noteText.props.lineBreakStrategyIOS).toBe('hangul-word');
      } finally {
        cleanup();
        Dimensions.set({window: baseWindow, screen: baseWindow});
      }
    },
  );
});

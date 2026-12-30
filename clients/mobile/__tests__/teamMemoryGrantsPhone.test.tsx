import {dismissTemporarySurfaces} from '@momo/core/features/notifications/entryDismiss';
import {agentTeamMemoryOutsideNoticeKind} from '@momo/core/features/memory/agentGrantsCopyKeys';
import {
  AGENT_TEAM_MEMORY_GRANTS_LIST_SCHEMA,
  AGENT_TEAM_MEMORY_GRANT_SCHEMA,
  type AgentTeamMemoryGrant,
} from '@momo/core/features/memory/agentGrantsModel';
import type {MemoryOperatorSwitches} from '@momo/core/features/memory/model';
import {catalog as enCatalog} from '@momo/core/i18n/generated/en-US';
import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {createMessageService} from '@momo/core/i18n/service';
import type {Member, MembershipRole} from '@momo/core/lib/api';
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
import {AccessibilityInfo, Dimensions} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {
  buildAgentGrantConfirmView,
  canShowTeamMemoryNoticeEntry,
  filterVisibleTeamMemoryNotices,
  formatPhoneGrantRowDetail,
} from '../src/features/memory/agentGrantsPhoneModel';
import {MobileLocaleProvider} from '../src/i18n/LocaleProvider';
import {createMobileLocaleController} from '../src/i18n/controller';
import TeamMemoryGrantsScreen from '../src/screens/TeamMemoryGrantsScreen';
import {CONFIRM_ARM_MS} from '../src/design/sheetParts';
import AppShell from '../src/shell/AppShell';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {sweepHangulWord, sweepLineHeadroom, type Walkable} from './fixtures/hangulWord';
import {releaseReduceMotion, setReduceMotion} from './fixtures/sheetContract';

jest.mock('react-native/Libraries/ReactNative/RendererProxy', () => ({
  ...jest.requireActual('react-native/Libraries/ReactNative/RendererProxy'),
  findNodeHandle: jest.fn((node: {props?: {testID?: string}} | null) => {
    const id = node?.props?.testID;
    return typeof id === 'string' && id.startsWith('agent-grant-row-') ? id : null;
  }),
}));

// =============================================================================
// Phone team-memory admin grant page (#7411, scene G6, ADR-0196 · ADR-0229 D2·D3).
//
// Verifies:
//   1. Inbox rollout notice entry -> opens modal grant list page + marks read.
//   2. Role matrix (owner / admin positive; member / guest negative — no entry,
//      no list fetch, no switches even if server leaks notice rows).
//   3. Grant list rows show name, personal/team, owner, 3-way execution place,
//      switch, and the "off = no personal memory either" notice.
//   4. Turning ON opens confirmation bottom sheet with shared web dictionary
//      keys (personal teammate-call notice; outside-server destination & model).
//      Turning OFF revokes immediately. Focus restores to trigger row on close.
//   5. All four states (loading, empty, error + retry, offline) + old-server
//      folding + 403/404 unified error + Korean/English dictionary purity +
//      hangul-word & line-headroom sweeps.
// =============================================================================

const WS = '22222222-2222-4222-8222-222222222222';
const SELF_ID = '11111111-1111-4111-8111-111111111111';
const PEER_ID = '33333333-3333-4333-8333-333333333333';
const AGENT_TEAM = 'aaaaaaaa-1111-4111-8111-000000000001';
const AGENT_PERSONAL_IN = 'aaaaaaaa-1111-4111-8111-000000000002';
const AGENT_PERSONAL_OUT = 'aaaaaaaa-1111-4111-8111-000000000003';
const AGENT_EXTERNAL = 'aaaaaaaa-1111-4111-8111-000000000004';
const GENERAL = 'bbbbbbbb-0000-4000-8000-000000000001';
const NOTICE_ROLLOUT = 'cccccccc-0000-4000-8000-000000000001';
const NOTICE_TEAMMATE = 'cccccccc-0000-4000-8000-000000000002';
const BASE = 'https://api.example.com';
const NOW = 1_700_000_000_000;

const SELF: Member = {
  id: SELF_ID,
  workspaceId: WS,
  kind: 'human',
  displayName: '관리자A',
  handle: 'admin-a',
};

const LOGIN_BODY = {
  accessToken: 'access-token-1',
  refreshToken: 'refresh-token-1',
  realtimeWebSocketUrl: 'wss://api.example.com/connection/websocket',
  member: SELF,
};

function makeGrant(over: Partial<AgentTeamMemoryGrant> & {agentId: string; displayName: string}): AgentTeamMemoryGrant {
  return {
    handle: 'bot',
    status: 'active',
    classification: 'team',
    classificationStatus: 'classified',
    invocationScope: 'workspace',
    callableBy: 'teammates',
    executionPlace: 'same_server',
    authLocation: 'server_vault',
    modelLicenseOwner: 'team',
    grantState: 'not_granted',
    adminGranted: false,
    ownerOptedOut: false,
    canReadTeamMemory: false,
    ...over,
  };
}

const SAMPLE_GRANTS: AgentTeamMemoryGrant[] = [
  makeGrant({
    agentId: AGENT_TEAM,
    handle: 'team-helper',
    displayName: '팀 도우미',
    classification: 'team',
    callableBy: 'teammates',
    executionPlace: 'same_server',
    modelLicenseOwner: 'team',
    grantState: 'not_granted',
    adminGranted: false,
  }),
  makeGrant({
    agentId: AGENT_PERSONAL_IN,
    handle: 'code-bot',
    displayName: '개인 도우미',
    classification: 'personal',
    owner: {id: PEER_ID, displayName: '구성원B'},
    invocationScope: 'owner_only',
    callableBy: 'owner_only',
    executionPlace: 'shared_runner',
    authLocation: 'server_vault',
    modelLicenseOwner: 'owner',
    grantState: 'not_granted',
    adminGranted: false,
  }),
  makeGrant({
    agentId: AGENT_PERSONAL_OUT,
    handle: 'local-bot',
    displayName: '로컬 도우미',
    classification: 'personal',
    owner: {id: PEER_ID, displayName: '구성원B'},
    invocationScope: 'owner_only',
    callableBy: 'owner_only',
    executionPlace: 'local_machine',
    authLocation: 'local_device',
    modelLicenseOwner: 'owner',
    grantState: 'granted',
    adminGranted: true,
    canReadTeamMemory: true,
  }),
  makeGrant({
    agentId: AGENT_EXTERNAL,
    handle: 'ext-bot',
    displayName: '외부 도우미',
    classification: 'team',
    callableBy: 'teammates',
    executionPlace: 'external_connection',
    authLocation: 'external_provider',
    modelLicenseOwner: 'external_runtime',
    grantState: 'not_granted',
    adminGranted: false,
  }),
];

interface MockWorld {
  role: MembershipRole;
  grants: AgentTeamMemoryGrant[];
  grantsStatus?: number;
  holdGrants?: Promise<void>;
  mutateStatus?: number;
  mutateErrorMessage?: string;
  operatorSwitches?: MemoryOperatorSwitches;
  notices?: Array<{
    id: string;
    kind: 'rollout_required' | 'teammate_call_enabled';
    agentMemberId?: string;
    actorMemberId?: string;
    summaryLine: string;
    createdAt: string;
    readAt: string | null;
  }>;
}

const json = (status: number, body: unknown): Response =>
  ({
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  }) as unknown as Response;

function installFetch(world: MockWorld) {
  let currentGrants = world.grants.map(g => ({...g}));
  const mock = jest.fn(async (url: string, init?: {method?: string}) => {
    const target = String(url);
    const parsed = new URL(target);
    const method = (init?.method ?? 'GET').toUpperCase();

    if (/\/memory\/settings$/.test(parsed.pathname)) {
      return json(200, {
        workspace: {enabled: true, paused: false, resetEpoch: 1},
        me: {paused: false},
        channels: [],
        ...(world.operatorSwitches !== undefined
          ? {operatorSwitches: world.operatorSwitches}
          : {}),
      });
    }

    if (/\/memory\/agent-grants$/.test(parsed.pathname)) {
      if (world.holdGrants) await world.holdGrants;
      if (world.grantsStatus && world.grantsStatus !== 200) {
        return json(world.grantsStatus, {
          error: {code: 'err', message: 'secret internal detail'},
        });
      }
      return json(200, {
        schema: AGENT_TEAM_MEMORY_GRANTS_LIST_SCHEMA,
        agents: currentGrants,
      });
    }

    const grantMatch = parsed.pathname.match(/\/agents\/([^/]+)\/team-memory-grant$/);
    if (grantMatch) {
      const agentId = decodeURIComponent(grantMatch[1]);
      if (world.mutateStatus && world.mutateStatus !== 200) {
        return json(world.mutateStatus, {
          error: {
            code: 'err',
            message: world.mutateErrorMessage ?? 'raw backend text should never render',
          },
        });
      }
      const existing = currentGrants.find(g => g.agentId === agentId);
      if (!existing) return json(404, {error: {code: 'not_found', message: 'missing'}});
      if (method === 'PUT') {
        const updated: AgentTeamMemoryGrant = {
          ...existing,
          adminGranted: true,
          grantState: existing.ownerOptedOut ? 'owner_opted_out' : 'granted',
          canReadTeamMemory: !existing.ownerOptedOut,
        };
        currentGrants = currentGrants.map(g => (g.agentId === agentId ? updated : g));
        return json(200, {
          schema: AGENT_TEAM_MEMORY_GRANT_SCHEMA,
          changed: !existing.adminGranted,
          grant: updated,
        });
      }
      if (method === 'DELETE') {
        const updated: AgentTeamMemoryGrant = {
          ...existing,
          adminGranted: false,
          grantState: 'revoked',
          canReadTeamMemory: false,
        };
        currentGrants = currentGrants.map(g => (g.agentId === agentId ? updated : g));
        return json(200, {
          schema: AGENT_TEAM_MEMORY_GRANT_SCHEMA,
          changed: existing.adminGranted,
          grant: updated,
        });
      }
    }

    if (/\/inbox(\/|$)/.test(parsed.pathname)) {
      if (parsed.pathname.endsWith('/read')) {
        return json(200, {
          id: parsed.pathname.split('/').slice(-2)[0],
          readAt: '2026-12-14T10:00:00.000Z',
          unreadCount: 0,
        });
      }
      const probe = parsed.searchParams.get('limit') === '1';
      return json(200, {
        items: [],
        nextCursor: null,
        unreadCount: probe ? 0 : (world.notices?.filter(n => n.readAt === null).length ?? 0),
        ...(probe || !world.notices ? {} : {teamMemoryNotices: world.notices}),
      });
    }

    if (target.includes('/approvals')) return json(200, {approvals: []});
    if (target.includes('/roster')) {
      return json(200, {
        members: [
          {
            id: SELF_ID,
            workspaceId: WS,
            kind: 'human',
            role: world.role,
            status: 'active',
            displayName: SELF.displayName,
            handle: SELF.handle,
            channelCount: 1,
            channelIds: [GENERAL],
            capabilities: [],
            createdAtMs: 0,
            updatedAtMs: 0,
          },
          {
            id: PEER_ID,
            workspaceId: WS,
            kind: 'human',
            role: 'member',
            status: 'active',
            displayName: '구성원B',
            handle: 'peer-b',
            channelCount: 1,
            channelIds: [GENERAL],
            capabilities: [],
            createdAtMs: 0,
            updatedAtMs: 0,
          },
          {
            id: AGENT_PERSONAL_IN,
            workspaceId: WS,
            kind: 'agent',
            status: 'active',
            displayName: '개인 도우미',
            handle: 'code-bot',
            channelCount: 1,
            channelIds: [GENERAL],
            capabilities: [],
            createdAtMs: 0,
            updatedAtMs: 0,
          },
        ],
      });
    }
    if (target.includes('/read-state')) return json(200, {read_states: []});
    if (target.includes('/channels')) {
      return json(200, {
        channels: [{id: GENERAL, workspaceId: WS, kind: 'public', name: 'general', muted: false}],
      });
    }
    if (target.includes('/agent-runs')) return json(200, {runs: []});
    throw new Error(`unrouted request: ${method} ${target}`);
  });
  globalThis.fetch = mock as unknown as typeof fetch;
  return mock;
}

const mmkvStore = (jest.requireMock('react-native-mmkv') as {__store: Map<string, string>}).__store;
let queryClient: QueryClient | null = null;
type NetInfoListener = (state: {isConnected: boolean | null; isInternetReachable: boolean | null}) => void;
const netInfoListeners = new Set<NetInfoListener>();

function emitNetInfo(state: {isConnected: boolean | null; isInternetReachable: boolean | null}) {
  for (const listener of [...netInfoListeners]) {
    listener(state);
  }
}

function renderWithProviders(ui: React.ReactElement, locale: 'ko-KR' | 'en-US' = 'ko-KR') {
  queryClient = new QueryClient({
    defaultOptions: {queries: {retry: false, gcTime: 0}, mutations: {retry: false, gcTime: 0}},
  });
  if (locale === 'ko-KR') {
    return render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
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
    <QueryClientProvider client={queryClient}>
      <MobileLocaleProvider createController={createController}>{ui}</MobileLocaleProvider>
    </QueryClientProvider>,
  );
}

const ROLLOUT_NOTICE = {
  id: NOTICE_ROLLOUT,
  kind: 'rollout_required' as const,
  summaryLine: 'rollout',
  createdAt: new Date(NOW - 60_000).toISOString(),
  readAt: null,
};

jest.setTimeout(30_000);

beforeEach(async () => {
  jest.spyOn(Date, 'now').mockImplementation(() => NOW);
  mmkvStore.clear();
  __resetSessionStore();
  __resetServerBaseCache();
  setServerBase(BASE);
  sessionPort.applyLogin(LOGIN_BODY);
  netInfoListeners.clear();
  jest.spyOn(NetInfo, 'addEventListener').mockImplementation(listener => {
    const fn = listener as unknown as NetInfoListener;
    netInfoListeners.add(fn);
    return () => {
      netInfoListeners.delete(fn);
    };
  });
  await setReduceMotion(true);
});

afterEach(() => {
  releaseReduceMotion();
  netInfoListeners.clear();
  cleanup();
  queryClient?.clear();
  queryClient = null;
  jest.restoreAllMocks();
});

describe('순수 모델 판정 (agentGrantsPhoneModel)', () => {
  const koFormat = createMessageService({messageLocale: 'ko-KR', catalog: koCatalog}).formatMessage;
  const enFormat = createMessageService({messageLocale: 'en-US', catalog: enCatalog}).formatMessage;

  it('입구 게이트는 owner/admin만 열고 member/guest/미확인/표면 꺼짐은 닫는다', () => {
    expect(
      canShowTeamMemoryNoticeEntry({teamMemoryProvided: true, directoryReady: true, role: 'owner', hasHandler: true}),
    ).toBe(true);
    expect(
      canShowTeamMemoryNoticeEntry({teamMemoryProvided: true, directoryReady: true, role: 'admin', hasHandler: true}),
    ).toBe(true);
    expect(
      canShowTeamMemoryNoticeEntry({teamMemoryProvided: true, directoryReady: true, role: 'member', hasHandler: true}),
    ).toBe(false);
    expect(
      canShowTeamMemoryNoticeEntry({teamMemoryProvided: true, directoryReady: true, role: 'guest', hasHandler: true}),
    ).toBe(false);
    expect(
      canShowTeamMemoryNoticeEntry({teamMemoryProvided: true, directoryReady: false, role: 'owner', hasHandler: true}),
    ).toBe(false);
    expect(
      canShowTeamMemoryNoticeEntry({teamMemoryProvided: false, directoryReady: true, role: 'owner', hasHandler: true}),
    ).toBe(false);
  });

  it('알림 필터는 all과 unread(안 읽음만)에서만 보이고 dm/reply/thread에서는 비운다', () => {
    const notices = [
      {id: '1', kind: 'rollout_required' as const, summaryLine: 'a', createdAtMs: NOW, readAtMs: null},
      {id: '2', kind: 'teammate_call_enabled' as const, summaryLine: 'b', createdAtMs: NOW, readAtMs: NOW},
    ];
    expect(filterVisibleTeamMemoryNotices(notices, 'all', true)).toHaveLength(2);
    expect(filterVisibleTeamMemoryNotices(notices, 'unread', true).map(n => n.id)).toEqual(['1']);
    expect(filterVisibleTeamMemoryNotices(notices, 'dm', true)).toEqual([]);
    expect(filterVisibleTeamMemoryNotices(notices, 'all', false)).toEqual([]);
  });

  it('줄 보조 문구는 개인용/팀용 · 에이전트 소유자 · 실행 위치 3갈래만 보이고 없는 분류는 지어내지 않는다', () => {
    expect(formatPhoneGrantRowDetail(SAMPLE_GRANTS[0], koFormat)).toBe('팀용 · oort 서버 안 · 팀원 누구나 부를 수 있어요');
    expect(formatPhoneGrantRowDetail(SAMPLE_GRANTS[1], koFormat)).toBe('개인용 · 에이전트 소유자 구성원B 님 · oort 서버 안');
    expect(formatPhoneGrantRowDetail(SAMPLE_GRANTS[2], koFormat)).toBe('개인용 · 에이전트 소유자 구성원B 님 · 에이전트 소유자의 컴퓨터');
    expect(formatPhoneGrantRowDetail(SAMPLE_GRANTS[3], koFormat)).toBe('팀용 · 에이전트를 실행하는 외부 서비스 · 팀원 누구나 부를 수 있어요');

    const pending = makeGrant({
      agentId: 'pending-1',
      displayName: '미분류',
      classification: undefined,
      classificationStatus: 'pending',
    });
    expect(formatPhoneGrantRowDetail(pending, koFormat)).toBe('개인용인지 팀용인지 미확인 · oort 서버 안');
    expect(formatPhoneGrantRowDetail(SAMPLE_GRANTS[2], enFormat)).toBe('Personal · Agent owner 구성원B · Agent owner’s computer');
  });

  it('모델 이름은 서버가 아는 것만 줄과 확인 시트에 보이고, 모르면 비운다 (#8102)', () => {
    const known = {...SAMPLE_GRANTS[1], modelName: 'claude-sonnet-4-6'};
    expect(formatPhoneGrantRowDetail(known, koFormat)).toBe(
      '개인용 · 에이전트 소유자 구성원B 님 · oort 서버 안 · 모델 claude-sonnet-4-6',
    );
    expect(formatPhoneGrantRowDetail(known, enFormat)).toContain('Model claude-sonnet-4-6');
    const rows = buildAgentGrantConfirmView(known, koFormat).summaryRows;
    expect(rows.map(r => r.key)).toEqual(['modelName', 'model', 'callableBy']);
    expect(koFormat(rows[0].labelKey)).toBe('모델');
    expect(rows[0].value).toBe('claude-sonnet-4-6');
    expect(buildAgentGrantConfirmView(SAMPLE_GRANTS[1], koFormat).summaryRows.map(r => r.key)).not.toContain('modelName');
  });

  it('확인 시트 구성: 서버 안 개인 에이전트는 팀원 호출 안내를, 서버 밖은 팀 기억을 보내는 곳과 AI 권한을 싣는다', () => {
    const personalIn = buildAgentGrantConfirmView(SAMPLE_GRANTS[1], koFormat);
    expect(personalIn.isOutsideServer).toBe(false);
    expect(personalIn.summaryRows.map(r => r.key)).toEqual(['model', 'callableBy']);
    expect(personalIn.noticeKeys).toContain('memoryGrantsAdmin.confirm.personalOwnerOnlyBy');
    expect(personalIn.noticeKeys).toContain('memoryGrantsAdmin.confirm.personalHiddenChannel');
    expect(personalIn.noticeKeys).toContain('memoryGrantsAdmin.confirm.personalAdminAlert');
    expect(personalIn.noticeKeys).toContain('memoryGrantsAdmin.confirm.offFooter');

    const outside = buildAgentGrantConfirmView(SAMPLE_GRANTS[2], koFormat);
    expect(outside.isOutsideServer).toBe(true);
    expect(outside.summaryRows.map(r => r.key)).toEqual(['destination', 'model', 'callableBy']);
    expect(outside.noticeKeys).toContain('memoryGrantsAdmin.confirm.descOutsideLocal');
    expect(outside.noticeKeys).toContain('memoryGrantsAdmin.confirm.outsideLocalLater');
    expect(outside.noticeKeys).not.toContain('memoryGrantsAdmin.confirm.descOutside');
    expect(outside.noticeKeys).not.toContain('memoryGrantsAdmin.confirm.outsideOwnerOnly');
    expect(outside.noticeKeys).not.toContain('memoryGrantsAdmin.confirm.personalHiddenChannel');

    const teamIn = buildAgentGrantConfirmView(SAMPLE_GRANTS[0], koFormat);
    expect(teamIn.noticeKeys).not.toContain('memoryGrantsAdmin.confirm.personalOwnerOnlyBy');
    expect(teamIn.noticeKeys).toContain('memoryGrantsAdmin.confirm.descInside');
  });

  it('서버 밖 안내 문장은 실행 자리 × 분류 × 분류 상태로 갈린다(표 시험)', () => {
    const owner = {id: PEER_ID, displayName: '구성원B'};
    const base = {agentId: 'x', displayName: 'x'};
    const rows: Array<{
      name: string;
      over: Partial<AgentTeamMemoryGrant>;
      kind: string;
      keys: string[];
    }> = [
      {
        name: '개인 + 외부 연결',
        over: {classification: 'personal', owner, executionPlace: 'external_connection'},
        kind: 'personal_external',
        keys: ['memoryGrantsAdmin.confirm.descOutside', 'memoryGrantsAdmin.confirm.outsideOwnerOnly'],
      },
      {
        name: '개인 + 주인 컴퓨터',
        over: {classification: 'personal', owner, executionPlace: 'local_machine'},
        kind: 'personal_local',
        keys: ['memoryGrantsAdmin.confirm.descOutsideLocal', 'memoryGrantsAdmin.confirm.outsideLocalLater'],
      },
      {
        name: '팀 + 외부 연결',
        over: {classification: 'team', executionPlace: 'external_connection'},
        kind: 'team_external',
        keys: ['memoryGrantsAdmin.confirm.descOutside', 'memoryGrantsAdmin.confirm.outsideTeam'],
      },
      {
        name: '개인용·팀용 미확인 + 외부 연결',
        over: {classification: undefined, classificationStatus: 'pending', executionPlace: 'external_connection'},
        kind: 'unconfirmed_external',
        // 미확인: 「전달돼요」 첫 문장 없이 「보내지 않아요」 한 문장만(웹과 같은 키, #7411 M2).
        keys: ['memoryGrantsAdmin.confirm.outsideUnconfirmed'],
      },
      {
        name: '개인용·팀용 미확인 + 소유자 컴퓨터는 웹과 같이 「보낼 수 없어요」 갈래다(보내는 길이 없다)',
        over: {classification: undefined, classificationStatus: 'pending', executionPlace: 'local_machine', owner},
        kind: 'personal_local',
        keys: ['memoryGrantsAdmin.confirm.descOutsideLocal', 'memoryGrantsAdmin.confirm.outsideLocalLater'],
      },
    ];
    for (const row of rows) {
      const grant = makeGrant({...base, ...row.over});
      expect(agentTeamMemoryOutsideNoticeKind(grant)).toBe(row.kind);
      const view = buildAgentGrantConfirmView(grant, koFormat);
      expect(view.noticeKeys.slice(0, row.keys.length)).toEqual(row.keys);
      expect(view.noticeKeys).toContain('memoryGrantsAdmin.confirm.offFooter');
      if (row.kind === 'unconfirmed_external') {
        // 같은 시트에 「전달돼요」류 첫 문장이 함께 서지 않는다.
        expect(view.noticeKeys).not.toContain('memoryGrantsAdmin.confirm.descOutside');
        expect(view.noticeKeys).not.toContain('memoryGrantsAdmin.confirm.descOutsideLocal');
      }
      expect(view.summaryRows.map(r => r.key)).toEqual(['destination', 'model', 'callableBy']);
    }
  });

  it('개인 + 소유자 컴퓨터 문장은 소유자 이름을 넣고 「아래에 표시된 곳으로」를 띄우지 않는다', () => {
    const grant = SAMPLE_GRANTS[2];
    const view = buildAgentGrantConfirmView(grant, koFormat);
    expect(view.noticeValues['memoryGrantsAdmin.confirm.descOutsideLocal']).toEqual({name: '구성원B'});
    const lines = view.noticeKeys.map(k => koFormat(k, view.noticeValues[k] as never));
    expect(lines[0]).toBe(
      '이 에이전트는 구성원B 님의 컴퓨터에서 실행돼요. 지금은 허용해도 이 컴퓨터로 팀 기억을 보낼 수 없어요.',
    );
    expect(lines[1]).toBe('나중에 전송이 가능해져도 에이전트 소유자가 직접 부를 때만 보내요.');
    expect(lines.join(' ')).not.toContain('아래에 표시된 곳으로');
  });

  it('서버 밖 개인 + 외부 연결과 미확인 문장은 정해진 한국어 그대로다', () => {
    const personal = buildAgentGrantConfirmView(
      makeGrant({agentId: 'p', displayName: 'p', classification: 'personal', executionPlace: 'external_connection'}),
      koFormat,
    );
    expect(koFormat(personal.noticeKeys[1] as never)).toBe(
      '에이전트 소유자가 직접 부를 때만 팀 기억을 외부로 보내요. 다른 팀원이 부르면 보내지 않아요.',
    );
    const pending = buildAgentGrantConfirmView(
      makeGrant({
        agentId: 'q',
        displayName: 'q',
        classification: undefined,
        classificationStatus: 'pending',
        executionPlace: 'external_connection',
      }),
      koFormat,
    );
    expect(pending.noticeKeys.slice(0, 1)).toEqual(['memoryGrantsAdmin.confirm.outsideUnconfirmed']);
    expect(koFormat(pending.noticeKeys[0] as never)).toBe(
      '아직 개인용인지 팀용인지 확인되지 않았어요. 확인될 때까지 팀 기억을 외부로 보내지 않아요.',
    );
  });

  it('운영자 외부 전송 꺼짐 안내는 웹과 같은 조건(외부 연결 + offServerDeliveryEnabled=false)에서만 붙는다 (#7496)', () => {
    const offSwitches: MemoryOperatorSwitches = {
      readToolsEnabled: true,
      offServerDeliveryEnabled: false,
    };
    const onSwitches: MemoryOperatorSwitches = {
      readToolsEnabled: true,
      offServerDeliveryEnabled: true,
    };
    // 양성 대조: 외부 연결(팀·개인·미확인) + 운영자 외부 전송 꺼짐 -> outsideOperatorOff 포함
    expect(buildAgentGrantConfirmView(SAMPLE_GRANTS[3], koFormat, offSwitches).noticeKeys).toContain(
      'memoryGrantsAdmin.confirm.outsideOperatorOff',
    );
    const pendingExternal = makeGrant({
      agentId: 'pending-ext',
      displayName: '미확인 외부',
      classification: undefined,
      classificationStatus: 'pending',
      executionPlace: 'external_connection',
    });
    expect(buildAgentGrantConfirmView(pendingExternal, koFormat, offSwitches).noticeKeys).toContain(
      'memoryGrantsAdmin.confirm.outsideOperatorOff',
    );
    // 음성 대조: 운영자가 켠 경우 / 옛 서버(undefined) / 소유자 컴퓨터(local_machine) / 서버 안
    expect(buildAgentGrantConfirmView(SAMPLE_GRANTS[3], koFormat, onSwitches).noticeKeys).not.toContain(
      'memoryGrantsAdmin.confirm.outsideOperatorOff',
    );
    expect(buildAgentGrantConfirmView(SAMPLE_GRANTS[3], koFormat, undefined).noticeKeys).not.toContain(
      'memoryGrantsAdmin.confirm.outsideOperatorOff',
    );
    expect(buildAgentGrantConfirmView(SAMPLE_GRANTS[2], koFormat, offSwitches).noticeKeys).not.toContain(
      'memoryGrantsAdmin.confirm.outsideOperatorOff',
    );
    expect(buildAgentGrantConfirmView(SAMPLE_GRANTS[1], koFormat, offSwitches).noticeKeys).not.toContain(
      'memoryGrantsAdmin.confirm.outsideOperatorOff',
    );
  });
});

describe('인박스 알림 줄 -> 허용 목록 페이지 & 역할별 입구 경계 (#7411)', () => {
  async function openInboxWithRole(role: MembershipRole, grants = SAMPLE_GRANTS) {
    const mock = installFetch({role, grants, notices: [ROLLOUT_NOTICE]});
    renderWithProviders(<AppShell member={SELF} />);
    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy(), {timeout: 10_000});
    fireEvent.press(screen.getByTestId('tab-inbox'));
    return mock;
  }

  it.each<MembershipRole>(['owner', 'admin'])(
    '양성 대조 (%s): 인박스 알림 줄이 보이고 누르면 읽음 처리 후 허용 목록 페이지가 열린다',
    async role => {
      const mock = await openInboxWithRole(role);
      const noticeRow = await waitFor(
        () => screen.getByTestId(`team-memory-notice-row-${NOTICE_ROLLOUT}`),
        {timeout: 10_000},
      );
      expect(noticeRow).toHaveTextContent(/팀 기억/);
      expect(screen.getByTestId(`team-memory-notice-source-${NOTICE_ROLLOUT}`)).toHaveTextContent(
        '팀 기억 허용',
      );
      expect(screen.getByTestId(`team-memory-notice-source-${NOTICE_ROLLOUT}`)).not.toHaveTextContent(
        /처리할 일/,
      );
      expect(noticeRow).toHaveTextContent(/팀 기억을 읽을 에이전트를 골라 주세요/);
      expect(screen.getByTestId(`team-memory-notice-unread-${NOTICE_ROLLOUT}`)).toBeTruthy();

      fireEvent.press(screen.getByTestId(`team-memory-notice-press-${NOTICE_ROLLOUT}`));

      await waitFor(() => expect(screen.getByTestId('team-memory-grants-screen')).toBeTruthy(), {
        timeout: 10_000,
      });
      await waitFor(() => expect(screen.getByTestId('team-memory-grants-list')).toBeTruthy(), {
        timeout: 10_000,
      });

      // 읽음 PUT 호출 확인
      await waitFor(() => {
        const readCall = mock.mock.calls.find(c =>
          String(c[0]).endsWith(`/inbox/${NOTICE_ROLLOUT}/read`),
        );
        expect(readCall?.[1]?.method).toBe('PUT');
      });

      // 목록 줄과 확정 안내 문구 확인
      expect(screen.getByTestId(`agent-grant-row-${AGENT_TEAM}`)).toHaveTextContent(/팀용 · oort 서버 안 · 팀원 누구나 부를 수 있어요/);
      expect(screen.getByTestId(`agent-grant-row-${AGENT_PERSONAL_IN}`)).toHaveTextContent(
        /개인용 · 에이전트 소유자 구성원B 님 · oort 서버 안/,
      );
      expect(screen.getByTestId(`agent-grant-row-${AGENT_PERSONAL_OUT}`)).toHaveTextContent(
        /개인용 · 에이전트 소유자 구성원B 님 · 에이전트 소유자의 컴퓨터/,
      );
      expect(screen.getByTestId(`agent-grant-row-${AGENT_EXTERNAL}`)).toHaveTextContent(
        /팀용 · 에이전트를 실행하는 외부 서비스 · 팀원 누구나 부를 수 있어요/,
      );
      expect(screen.getByTestId('team-memory-grants-off-note')).toHaveTextContent(
        /1:1 대화에서도 부른 사람의 개인 기억을 받지 않아요/,
      );

      // X 닫기 누르면 인박스로 복귀
      fireEvent.press(screen.getByTestId('team-memory-grants-close'));
      await waitFor(() => expect(screen.queryByTestId('team-memory-grants-screen')).toBeNull());
    },
  );

  it.each<MembershipRole>(['member', 'guest'])(
    '음성 대조 (%s): 서버가 알림을 내려줘도 인박스에 목록 입구가 없고 목록 요청도 나가지 않는다',
    async role => {
      const mock = await openInboxWithRole(role);
      await waitFor(() => expect(screen.getByTestId('inbox-empty')).toBeTruthy(), {timeout: 10_000});
      expect(screen.queryByTestId(`team-memory-notice-row-${NOTICE_ROLLOUT}`)).toBeNull();
      expect(mock.mock.calls.some(c => String(c[0]).includes('/memory/agent-grants'))).toBe(false);
    },
  );

  it.each<MembershipRole>(['member', 'guest'])(
    '음성 대조 (%s): 허용 목록 화면에 직접 진입해도 목록 요청과 스위치가 없다',
    async role => {
      const directMock = installFetch({role, grants: SAMPLE_GRANTS});
      renderWithProviders(
        <AppShell
          member={SELF}
          initialNav={{
            tab: 'inbox',
            conversation: null,
            searchSeed: null,
            agentList: false,
            agent: null,
            workList: false,
            workSession: null,
            workItem: null,
            hosted: null,
            apps: null,
            incomingAddresses: null,
            outgoingNotifications: null,
            settings: false,
            channelBrowse: null,
            channelPreview: null,
            teamMemoryGrants: true,
            workspacePage: null,
            reportsAsked: 0,
          }}
        />,
      );
      await waitFor(() => expect(screen.getByTestId('team-memory-grants-forbidden')).toBeTruthy(), {
        timeout: 10_000,
      });
      expect(screen.queryByTestId('team-memory-grants-list')).toBeNull();
      expect(directMock.mock.calls.some(c => String(c[0]).includes('/memory/agent-grants'))).toBe(false);
      expect(directMock.mock.calls.some(c => String(c[0]).includes('/memory/settings'))).toBe(false);
    },
  );

  it('팀원 호출 알림 줄에는 폰 범위 밖인 「허용 거두기」 단추가 없다', async () => {
    installFetch({
      role: 'admin',
      grants: SAMPLE_GRANTS,
      notices: [
        {
          id: NOTICE_TEAMMATE,
          kind: 'teammate_call_enabled',
          agentMemberId: AGENT_PERSONAL_IN,
          actorMemberId: PEER_ID,
          summaryLine: 'changed',
          createdAt: new Date(NOW - 30_000).toISOString(),
          readAt: null,
        },
      ],
    });
    renderWithProviders(<AppShell member={SELF} />);
    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy(), {timeout: 10_000});
    fireEvent.press(screen.getByTestId('tab-inbox'));
    const row = await waitFor(
      () => screen.getByTestId(`team-memory-notice-row-${NOTICE_TEAMMATE}`),
      {timeout: 10_000},
    );
    expect(row).toHaveTextContent(/개인 도우미/);
    expect(row).toHaveTextContent(/이제 팀원도 부를 수 있어요/);
    expect(screen.queryByText(/허용 거두기/)).toBeNull();
  });
});

// 시트가 선 뒤 `CONFIRM_ARM_MS` 동안은 확정 누름을 받지 않는다 — 읽고 누르는 사람은 그보다 오래 걸린다.
async function armConfirm() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, CONFIRM_ARM_MS + 50));
  });
}

const putCalls = (mock: jest.Mock, agentId: string) =>
  mock.mock.calls.filter(
    c => String(c[0]).includes(`/agents/${agentId}/team-memory-grant`) && c[1]?.method === 'PUT',
  );

describe('허용 켜기 확인 시트 · 즉시 끄기 · 초점 복귀 (#7411)', () => {
  async function renderGrantsPage(world: MockWorld, locale: 'ko-KR' | 'en-US' = 'ko-KR') {
    const mock = installFetch(world);
    const onClose = jest.fn();
    renderWithProviders(
      <AppShell
        member={SELF}
        initialNav={{
          tab: 'inbox',
          conversation: null,
          searchSeed: null,
          agentList: false,
          agent: null,
          workList: false,
          workSession: null,
          workItem: null,
          hosted: null,
          apps: null,
          incomingAddresses: null,
          outgoingNotifications: null,
          settings: false,
          channelBrowse: null,
          channelPreview: null,
          teamMemoryGrants: true,
          workspacePage: null,
          reportsAsked: 0,
        }}
      />,
      locale,
    );
    return {mock, onClose};
  }

  it('개인 에이전트 켜기: 확인 시트에 팀원 호출 안내가 뜨고, 취소 시 PUT 0건 + 초점 복귀, 확인 시 PUT 후 켜짐', async () => {
    const focusSpy = jest.spyOn(AccessibilityInfo, 'setAccessibilityFocus').mockImplementation(() => {});
    const {mock} = await renderGrantsPage({role: 'owner', grants: SAMPLE_GRANTS});
    await waitFor(() => expect(screen.getByTestId('team-memory-grants-list')).toBeTruthy(), {
      timeout: 10_000,
    });

    // 꺼진 개인 에이전트 스위치 누름 -> 즉시 PUT 안 나가고 확인 시트 열림
    fireEvent.press(screen.getByTestId(`agent-grant-row-${AGENT_PERSONAL_IN}`));
    const sheet = await waitFor(() => screen.getByTestId('agent-grant-confirm-sheet'));
    expect(within(sheet).getByTestId('agent-grant-confirm-title')).toHaveTextContent('개인 도우미');
    expect(within(sheet).getByTestId('agent-grant-confirm-row-model')).toHaveTextContent(/누구의 권한으로 AI를 쓰나요\?/);
    expect(within(sheet).getByTestId('agent-grant-confirm-row-callableBy')).toHaveTextContent(/부를 수 있는 사람/);
    expect(within(sheet).getByTestId('agent-grant-confirm-note-memoryGrantsAdmin.confirm.personalOwnerOnlyBy')).toHaveTextContent(
      /지금은 구성원B 님만 부를 수 있어요\. 소유자가 팀원도 부를 수 있게 바꾸면/,
    );
    expect(within(sheet).getByTestId('agent-grant-confirm-note-memoryGrantsAdmin.confirm.personalHiddenChannel')).toHaveTextContent(
      /그 내용은 소유자에게 전달되지 않아요/,
    );
    expect(within(sheet).getByTestId('agent-grant-confirm-note-memoryGrantsAdmin.confirm.offFooter')).toHaveTextContent(
      /1:1 대화에서도 부른 사람의 개인 기억을 받지 않아요/,
    );
    expect(
      mock.mock.calls.some(
        c => String(c[0]).includes(`/agents/${AGENT_PERSONAL_IN}/team-memory-grant`) && c[1]?.method === 'PUT',
      ),
    ).toBe(false);

    // 취소 -> 시트 닫히고 PUT 0건 + 원래 행으로 초점 복귀
    fireEvent.press(screen.getByTestId('agent-grant-confirm-cancel'));
    await waitFor(() => expect(screen.queryByTestId('agent-grant-confirm-sheet')).toBeNull());
    expect(focusSpy).toHaveBeenCalledWith(`agent-grant-row-${AGENT_PERSONAL_IN}`);
    focusSpy.mockClear();
    expect(
      mock.mock.calls.some(
        c => String(c[0]).includes(`/agents/${AGENT_PERSONAL_IN}/team-memory-grant`) && c[1]?.method === 'PUT',
      ),
    ).toBe(false);

    // 다시 열고 「확인하고 켜기」
    fireEvent.press(screen.getByTestId(`agent-grant-row-${AGENT_PERSONAL_IN}`));
    await waitFor(() => expect(screen.getByTestId('agent-grant-confirm-submit')).toBeTruthy());
    await armConfirm();
    fireEvent.press(screen.getByTestId('agent-grant-confirm-submit'));

    await waitFor(() => expect(screen.queryByTestId('agent-grant-confirm-sheet')).toBeNull(), {
      timeout: 10_000,
    });
    expect(
      mock.mock.calls.some(
        c => String(c[0]).includes(`/agents/${AGENT_PERSONAL_IN}/team-memory-grant`) && c[1]?.method === 'PUT',
      ),
    ).toBe(true);
    await waitFor(() => {
      expect(screen.getByTestId(`agent-grant-row-${AGENT_PERSONAL_IN}`).props.accessibilityState.checked).toBe(true);
    });
    expect(focusSpy).toHaveBeenCalledWith(`agent-grant-row-${AGENT_PERSONAL_IN}`);
  });

  it('서버 밖 에이전트 켜기: 확인 시트에 팀 기억을 보내는 곳과 AI 권한이 보인다', async () => {
    await renderGrantsPage({role: 'admin', grants: SAMPLE_GRANTS});
    await waitFor(() => expect(screen.getByTestId('team-memory-grants-list')).toBeTruthy(), {
      timeout: 10_000,
    });

    fireEvent.press(screen.getByTestId(`agent-grant-row-${AGENT_EXTERNAL}`));
    const sheet = await waitFor(() => screen.getByTestId('agent-grant-confirm-sheet'));
    expect(within(sheet).getByTestId('agent-grant-confirm-row-destination')).toHaveTextContent(/팀 기억을 보내는 곳/);
    expect(within(sheet).getByTestId('agent-grant-confirm-row-destination')).toHaveTextContent(/에이전트를 실행하는 외부 서비스/);
    expect(within(sheet).getByTestId('agent-grant-confirm-row-model')).toHaveTextContent(/누구의 권한으로 AI를 쓰나요\?/);
    expect(within(sheet).getByTestId('agent-grant-confirm-row-model')).toHaveTextContent(/에이전트를 실행하는 외부 서비스/);
    expect(within(sheet).getByTestId('agent-grant-confirm-note-memoryGrantsAdmin.confirm.descOutside')).toHaveTextContent(
      /oort 서버 밖에서 실행돼요/,
    );
    expect(within(sheet).getByTestId('agent-grant-confirm-note-memoryGrantsAdmin.confirm.outsideTeam')).toHaveTextContent(
      '팀용 에이전트에는 개인 소유자가 없어요. 채널에서 누가 불러도 그 사람이 볼 수 있는 팀 기억만 외부로 보내요.',
    );
    expect(within(sheet).queryByTestId('agent-grant-confirm-note-memoryGrantsAdmin.confirm.outsideOwnerOnly')).toBeNull();
    expect(within(sheet).queryByTestId('agent-grant-confirm-note-memoryGrantsAdmin.confirm.outsideOperatorOff')).toBeNull();

    // 알림 새 입구 방송에 확인 시트가 걷힌다
    act(() => {
      dismissTemporarySurfaces();
    });
    await waitFor(() => expect(screen.queryByTestId('agent-grant-confirm-sheet')).toBeNull());
  });

  it('운영자가 외부 전송을 꺼 둔 서버: 목록 위 한 줄 + 외부 에이전트 확인 시트에 outsideOperatorOff가 보인다 (#7496)', async () => {
    await renderGrantsPage({
      role: 'admin',
      grants: SAMPLE_GRANTS,
      operatorSwitches: {readToolsEnabled: true, offServerDeliveryEnabled: false},
    });
    await waitFor(() => expect(screen.getByTestId('team-memory-grants-list')).toBeTruthy(), {
      timeout: 10_000,
    });

    // 허용 목록 위 한 줄(웹과 같은 memoryGrantsAdmin.operator.offServerOff 키)
    const band = await waitFor(() => screen.getByTestId('team-memory-grants-operator-notice'));
    expect(band).toHaveTextContent(
      '서버 운영자가 외부 전송을 꺼 뒀어요. 다시 켤 때까지 oort 서버 밖에서 실행되는 에이전트는 팀 기억을 받지 못해요.',
    );
    expect(sweepHangulWord(band as unknown as Walkable).missing).toEqual([]);
    expect(sweepLineHeadroom(band as unknown as Walkable).exposed).toEqual([]);

    // 외부 연결 에이전트 확인 시트: 웹과 같은 outsideOperatorOff 키
    fireEvent.press(screen.getByTestId(`agent-grant-row-${AGENT_EXTERNAL}`));
    const externalSheet = await waitFor(() => screen.getByTestId('agent-grant-confirm-sheet'));
    const operatorNote = within(externalSheet).getByTestId(
      'agent-grant-confirm-note-memoryGrantsAdmin.confirm.outsideOperatorOff',
    );
    expect(operatorNote).toHaveTextContent(
      '서버 운영자가 외부 전송을 꺼 둔 상태예요. 지금 허용해도 운영자가 켜고 다른 조건도 맞아야 팀 기억을 보내요.',
    );
    expect(sweepLineHeadroom(operatorNote as unknown as Walkable).exposed).toEqual([]);
    fireEvent.press(screen.getByTestId('agent-grant-confirm-cancel'));
    await waitFor(() => expect(screen.queryByTestId('agent-grant-confirm-sheet')).toBeNull());

    // 음성 대조: 서버 안 에이전트 확인 시트에는 outsideOperatorOff가 서지 않는다
    fireEvent.press(screen.getByTestId(`agent-grant-row-${AGENT_PERSONAL_IN}`));
    const insideSheet = await waitFor(() => screen.getByTestId('agent-grant-confirm-sheet'));
    expect(
      within(insideSheet).queryByTestId('agent-grant-confirm-note-memoryGrantsAdmin.confirm.outsideOperatorOff'),
    ).toBeNull();
  });

  it('이미 팀원도 부를 수 있는 개인 에이전트: 「지금은 팀원도 부를 수 있어요」를 말하고 「나중에 바꾸면」 · 알림 문장은 뺀다(r1 H1)', async () => {
    const grants = [
      makeGrant({
        agentId: AGENT_PERSONAL_IN,
        displayName: '공유 개인 도우미',
        classification: 'personal',
        owner: {id: PEER_ID, displayName: '구성원B'},
        invocationScope: 'workspace',
        callableBy: 'teammates',
        executionPlace: 'shared_runner',
        modelLicenseOwner: 'owner',
      }),
    ];
    await renderGrantsPage({role: 'owner', grants});
    await waitFor(() => expect(screen.getByTestId('team-memory-grants-list')).toBeTruthy(), {timeout: 10_000});
    fireEvent.press(screen.getByTestId(`agent-grant-row-${AGENT_PERSONAL_IN}`));
    const sheet = await waitFor(() => screen.getByTestId('agent-grant-confirm-sheet'));
    expect(
      within(sheet).getByTestId('agent-grant-confirm-note-memoryGrantsAdmin.confirm.personalTeammates'),
    ).toHaveTextContent('지금은 팀원도 부를 수 있어요. 팀원이 부르면 그 팀원이 볼 수 있는 팀 기억만 답에 써요.');
    expect(within(sheet).queryByText(/나중에/)).toBeNull();
    expect(within(sheet).queryByText(/알림이 가고/)).toBeNull();
    expect(
      within(sheet).queryByTestId('agent-grant-confirm-note-memoryGrantsAdmin.confirm.personalOwnerOnlyBy'),
    ).toBeNull();
    expect(
      within(sheet).queryByTestId('agent-grant-confirm-note-memoryGrantsAdmin.confirm.personalAdminAlert'),
    ).toBeNull();
  });

  describe('요약 칸 값은 줄 수 때문에 잘리지 않는다(r1 H2)', () => {
    const BASE_WINDOW = Dimensions.get('window');
    afterEach(() => {
      Dimensions.set({window: BASE_WINDOW, screen: BASE_WINDOW});
    });
    const NAMES = ['구성원B', '프로덕트 디자인 리드 박서연', '프로덕트디자인챕터 Alexandria Montgomery-Hartwell'];
    // 기본 글자(1) · 가장 큰 일반 글자(1.4, 접근성 크기 1.5 미만) · 접근성 크기에서 값이 쌓이는 경계(1.5)
    for (const fontScale of [1, 1.4, 1.5]) {
      for (const name of NAMES) {
        it(`글자 배율 ${fontScale} · 주인 이름 「${name}」: 「님의 컴퓨터」 · 「님만」이 줄 수에 막히지 않고 서 있다`, async () => {
          const window = {...BASE_WINDOW, fontScale};
          Dimensions.set({window, screen: window});
          const grants = [
            makeGrant({
              agentId: AGENT_PERSONAL_OUT,
              displayName: '로컬 도우미',
              classification: 'personal',
              owner: {id: PEER_ID, displayName: name},
              invocationScope: 'owner_only',
              callableBy: 'owner_only',
              executionPlace: 'local_machine',
              modelLicenseOwner: 'owner',
              grantState: 'not_granted',
              adminGranted: false,
            }),
          ];
          await renderGrantsPage({role: 'owner', grants});
          await waitFor(() => expect(screen.getByTestId('team-memory-grants-list')).toBeTruthy(), {
            timeout: 10_000,
          });
          fireEvent.press(screen.getByTestId(`agent-grant-row-${AGENT_PERSONAL_OUT}`));
          const sheet = await waitFor(() => screen.getByTestId('agent-grant-confirm-sheet'));
          for (const [row, tail] of [
            ['destination', '님의 컴퓨터'],
            ['callableBy', '님만'],
          ] as const) {
            const value = within(sheet).getByTestId(`agent-grant-confirm-row-${row}-value`, {
              includeHiddenElements: true,
            });
            expect(value).toHaveTextContent(new RegExp(`${name}.*${tail}`));
            // 줄 수 제한이 없어야 끝의 낱말이 말줄임으로 사라지지 않는다(0 = 제한 없음).
            expect(value.props.numberOfLines ?? 0).toBe(0);
          }
        });
      }
    }
  });

  it('켜진 스위치를 끌 때는 확인 시트 없이 즉시 DELETE로 회수한다', async () => {
    const {mock} = await renderGrantsPage({role: 'owner', grants: SAMPLE_GRANTS});
    await waitFor(() => expect(screen.getByTestId('team-memory-grants-list')).toBeTruthy(), {
      timeout: 10_000,
    });

    expect(screen.getByTestId(`agent-grant-row-${AGENT_PERSONAL_OUT}`).props.accessibilityState.checked).toBe(true);
    fireEvent.press(screen.getByTestId(`agent-grant-row-${AGENT_PERSONAL_OUT}`));

    expect(screen.queryByTestId('agent-grant-confirm-sheet')).toBeNull();
    await waitFor(() => {
      expect(
        mock.mock.calls.some(
          c =>
            String(c[0]).includes(`/agents/${AGENT_PERSONAL_OUT}/team-memory-grant`) &&
            c[1]?.method === 'DELETE',
        ),
      ).toBe(true);
    });
    await waitFor(() => {
      expect(screen.getByTestId(`agent-grant-row-${AGENT_PERSONAL_OUT}`).props.accessibilityState.checked).toBe(false);
    });
  });

  it.each([403, 404])(
    '켜기 쓰기 실패 %i는 서버 원문을 숨기고 동일한 닫힌 오류 문구를 보인다',
    async status => {
      await renderGrantsPage({
        role: 'owner',
        grants: SAMPLE_GRANTS,
        mutateStatus: status,
        mutateErrorMessage: `secret-${status}`,
      });
      await waitFor(() => expect(screen.getByTestId('team-memory-grants-list')).toBeTruthy(), {
        timeout: 10_000,
      });
      fireEvent.press(screen.getByTestId(`agent-grant-row-${AGENT_TEAM}`));
      await waitFor(() => expect(screen.getByTestId('agent-grant-confirm-submit')).toBeTruthy());
      await armConfirm();
      fireEvent.press(screen.getByTestId('agent-grant-confirm-submit'));
      const errorNode = await waitFor(() => screen.getByTestId('agent-grant-confirm-error'), {
        timeout: 10_000,
      });
      // 어느 에이전트의 무엇을 못 했는지 + 까닭이 웹과 같은 한 문장으로 서고, 시트 안(눌린 자리 곁)에 선다.
      expect(errorNode).toHaveTextContent(/^팀 도우미의 팀 기억을 허용하지 못했어요\./);
      expect(errorNode).toHaveTextContent(/권한이 없거나 대상을 찾을 수 없어요\./);
      expect(within(screen.getByTestId('agent-grant-confirm-sheet')).getByTestId('agent-grant-confirm-error')).toBe(
        errorNode,
      );
      expect(errorNode).not.toHaveTextContent(new RegExp(`secret-${status}`));
    },
  );

  it('스위치를 빠르게 두 번 누르면: 시트가 선 직후의 확정 누름은 요청 0건, 그 뒤의 누름은 1건', async () => {
    const {mock} = await renderGrantsPage({role: 'owner', grants: SAMPLE_GRANTS});
    await waitFor(() => expect(screen.getByTestId('team-memory-grants-list')).toBeTruthy(), {
      timeout: 10_000,
    });

    fireEvent.press(screen.getByTestId(`agent-grant-row-${AGENT_TEAM}`));
    await waitFor(() => expect(screen.getByTestId('agent-grant-confirm-submit')).toBeTruthy());
    // 더블탭의 둘째 누름: 시트가 선 자리의 「확인하고 켜기」에 떨어진다.
    fireEvent.press(screen.getByTestId('agent-grant-confirm-submit'));
    fireEvent.press(screen.getByTestId('agent-grant-confirm-submit'));
    expect(putCalls(mock, AGENT_TEAM)).toHaveLength(0);
    expect(screen.getByTestId('agent-grant-confirm-sheet')).toBeTruthy();

    await armConfirm();
    fireEvent.press(screen.getByTestId('agent-grant-confirm-submit'));
    await waitFor(() => expect(putCalls(mock, AGENT_TEAM)).toHaveLength(1));
    await waitFor(() => expect(screen.queryByTestId('agent-grant-confirm-sheet')).toBeNull(), {
      timeout: 10_000,
    });
  });

  it('시트가 선 직후에도 취소는 바로 받는다', async () => {
    const {mock} = await renderGrantsPage({role: 'owner', grants: SAMPLE_GRANTS});
    await waitFor(() => expect(screen.getByTestId('team-memory-grants-list')).toBeTruthy(), {
      timeout: 10_000,
    });
    fireEvent.press(screen.getByTestId(`agent-grant-row-${AGENT_TEAM}`));
    await waitFor(() => expect(screen.getByTestId('agent-grant-confirm-cancel')).toBeTruthy());
    fireEvent.press(screen.getByTestId('agent-grant-confirm-cancel'));
    await waitFor(() => expect(screen.queryByTestId('agent-grant-confirm-sheet')).toBeNull());
    expect(putCalls(mock, AGENT_TEAM)).toHaveLength(0);
  });

  it('거두기 실패: 까닭이 누른 줄 바로 밑에 「거두지 못했어요」와 함께 서고, 스위치는 켜진 채 남으며, 목록 맨 위엔 따로 뜨지 않는다', async () => {
    const {mock} = await renderGrantsPage({
      role: 'owner',
      grants: SAMPLE_GRANTS,
      mutateStatus: 500,
      mutateErrorMessage: 'secret-500',
    });
    await waitFor(() => expect(screen.getByTestId('team-memory-grants-list')).toBeTruthy(), {
      timeout: 10_000,
    });

    fireEvent.press(screen.getByTestId(`agent-grant-row-${AGENT_PERSONAL_OUT}`));
    const errorNode = await waitFor(() => screen.getByTestId(`agent-grant-row-error-${AGENT_PERSONAL_OUT}`), {
      timeout: 10_000,
    });
    expect(
      mock.mock.calls.some(
        c => String(c[0]).includes(`/agents/${AGENT_PERSONAL_OUT}/team-memory-grant`) && c[1]?.method === 'DELETE',
      ),
    ).toBe(true);
    expect(errorNode).toHaveTextContent(/의 팀 기억 허용을 취소하지 못했어요\./);
    expect(errorNode).toHaveTextContent(/잠시 뒤에 다시 시도해 주세요\./);
    expect(errorNode).not.toHaveTextContent(/secret-500/);
    // 줄 곁: 같은 카드 안에서 그 줄 바로 다음 자리에 선다(목록 맨 위·맨 아래의 한 곳이 아니다).
    const card = screen.getByTestId('team-memory-grants-card-card');
    const rowNode = screen.getByTestId(`agent-grant-row-${AGENT_PERSONAL_OUT}`);
    expect(within(card).getByTestId(`agent-grant-row-error-${AGENT_PERSONAL_OUT}`)).toBe(errorNode);
    const group = within(card).getByTestId(`agent-grant-row-group-${AGENT_PERSONAL_OUT}`);
    expect(within(group).getByTestId(`agent-grant-row-${AGENT_PERSONAL_OUT}`)).toBe(rowNode);
    expect(within(group).getByTestId(`agent-grant-row-error-${AGENT_PERSONAL_OUT}`)).toBe(errorNode);
    expect(screen.queryByTestId('team-memory-grants-action-error')).toBeNull();
    // 스위치는 원래대로(켜짐) — 서버 값이 그대로이므로.
    expect(rowNode.props.accessibilityState.checked).toBe(true);
    expect(screen.getByTestId(`agent-grant-switch-${AGENT_PERSONAL_OUT}`, {includeHiddenElements: true}).props.value).toBe(true);
    // 다른 줄에는 실패 문장이 없다.
    expect(screen.queryByTestId(`agent-grant-row-error-${AGENT_TEAM}`)).toBeNull();
  });
});

describe('네 상태(불러오는 중 · 빈 · 오류 · 연결 없음) · 옛 서버 · 7개 언어 · 한글 위생 (#7411)', () => {
  function mountStandalone(world: MockWorld, locale: 'ko-KR' | 'en-US' = 'ko-KR') {
    const mock = installFetch(world);
    renderWithProviders(
      <AppShell
        member={SELF}
        initialNav={{
          tab: 'inbox',
          conversation: null,
          searchSeed: null,
          agentList: false,
          agent: null,
          workList: false,
          workSession: null,
          workItem: null,
          hosted: null,
          apps: null,
          incomingAddresses: null,
          outgoingNotifications: null,
          settings: false,
          channelBrowse: null,
          channelPreview: null,
          teamMemoryGrants: true,
          workspacePage: null,
          reportsAsked: 0,
        }}
      />,
      locale,
    );
    return mock;
  }

  it('불러오는 중 -> 목록으로 자연스럽게 전환된다', async () => {
    let release: () => void = () => undefined;
    const hold = new Promise<void>(resolve => {
      release = resolve;
    });
    mountStandalone({role: 'owner', grants: SAMPLE_GRANTS, holdGrants: hold});
    await waitFor(() => expect(screen.getByTestId('team-memory-grants-loading')).toBeTruthy(), {
      timeout: 10_000,
    });
    release();
    await waitFor(() => expect(screen.getByTestId('team-memory-grants-list')).toBeTruthy(), {
      timeout: 10_000,
    });
  });

  it('빈 목록 상태를 정직하게 보여 준다', async () => {
    mountStandalone({role: 'owner', grants: []});
    await waitFor(() => expect(screen.getByTestId('team-memory-grants-empty')).toBeTruthy(), {
      timeout: 10_000,
    });
    expect(screen.getByTestId('team-memory-grants-empty')).toHaveTextContent(
      /허용할 에이전트가 아직 없어요/,
    );
  });

  it('오류 상태에서 다시 시도로 목록을 복구한다', async () => {
    const world: MockWorld = {role: 'owner', grants: SAMPLE_GRANTS, grantsStatus: 500};
    mountStandalone(world);
    await waitFor(() => expect(screen.getByTestId('team-memory-grants-error')).toBeTruthy(), {
      timeout: 10_000,
    });
    expect(screen.getByTestId('team-memory-grants-error')).not.toHaveTextContent(/secret internal detail/);

    world.grantsStatus = 200;
    fireEvent.press(screen.getByTestId('team-memory-grants-retry'));
    await waitFor(() => expect(screen.getByTestId('team-memory-grants-list')).toBeTruthy(), {
      timeout: 10_000,
    });
  });

  it('연결 없음(오프라인)에서는 배너를 보이고 스위치를 잠가 확인 시트/요청을 막는다', async () => {
    const mock = mountStandalone({role: 'owner', grants: SAMPLE_GRANTS});
    await waitFor(() => expect(screen.getByTestId('team-memory-grants-list')).toBeTruthy(), {
      timeout: 10_000,
    });

    act(() => {
      emitNetInfo({isConnected: false, isInternetReachable: false});
    });

    await waitFor(() => expect(screen.getByTestId('team-memory-grants-offline')).toBeTruthy());
    const row = screen.getByTestId(`agent-grant-row-${AGENT_TEAM}`);
    expect(row.props.accessibilityState.disabled).toBe(true);
    fireEvent.press(row);
    expect(screen.queryByTestId('agent-grant-confirm-sheet')).toBeNull();
    expect(
      mock.mock.calls.some(c => String(c[0]).includes('/team-memory-grant')),
    ).toBe(false);
  });

  it('옛 서버(404)에서는 오류/재시도 없이 미제공 안내로 접힌다', async () => {
    mountStandalone({role: 'owner', grants: [], grantsStatus: 404});
    await waitFor(
      () => expect(screen.getByTestId('team-memory-grants-not-provided')).toBeTruthy(),
      {timeout: 10_000},
    );
    expect(screen.queryByTestId('team-memory-grants-retry')).toBeNull();
    expect(screen.queryByTestId('team-memory-grants-error')).toBeNull();
  });

  it('한국어 화면: 본문·확인 시트에 hangul-word 누락 0 · 안내 문장 line-headroom 노출 0', async () => {
    mountStandalone({role: 'owner', grants: SAMPLE_GRANTS});
    await waitFor(() => expect(screen.getByTestId('team-memory-grants-list')).toBeTruthy(), {
      timeout: 10_000,
    });
    const listTree = screen.getByTestId('team-memory-grants-list') as unknown as Walkable;
    const hw = sweepHangulWord(listTree);
    expect(hw.checked).toBeGreaterThanOrEqual(8);
    expect(hw.missing).toEqual([]);
    for (const id of [
      'team-memory-grants-lead',
      'team-memory-grants-off-note',
      'team-memory-grants-on-note',
      'team-memory-grants-desktop-note',
    ]) {
      const lh = sweepLineHeadroom(screen.getByTestId(id) as unknown as Walkable);
      expect(lh.checked).toBeGreaterThanOrEqual(1);
      expect(lh.exposed).toEqual([]);
    }

    // 확인 시트 본문도 함께 검사
    fireEvent.press(screen.getByTestId(`agent-grant-row-${AGENT_PERSONAL_IN}`));
    const sheetTree = (await waitFor(() => screen.getByTestId('agent-grant-confirm-scroll'))) as unknown as Walkable;
    const sheetHw = sweepHangulWord(sheetTree);
    expect(sheetHw.checked).toBeGreaterThanOrEqual(6);
    expect(sheetHw.missing).toEqual([]);
    const sheetNoteLh = sweepLineHeadroom(
      screen.getByTestId('agent-grant-confirm-note-memoryGrantsAdmin.confirm.personalOwnerOnlyBy') as unknown as Walkable,
    );
    expect(sheetNoteLh.checked).toBeGreaterThanOrEqual(1);
    expect(sheetNoteLh.exposed).toEqual([]);
  });

  it('영어 화면(en-US): 허용 목록과 확인 시트의 UI 문구에 한글이 0자다', async () => {
    const enGrants = [
      makeGrant({
        agentId: AGENT_PERSONAL_IN,
        handle: 'bot-a',
        displayName: 'Helper Alpha',
        classification: 'personal',
        owner: {id: PEER_ID, displayName: 'Member B'},
        callableBy: 'owner_only',
        executionPlace: 'same_server',
        modelLicenseOwner: 'owner',
      }),
    ];
    mountStandalone({role: 'owner', grants: enGrants}, 'en-US');
    await waitFor(() => expect(screen.getByTestId('team-memory-grants-list')).toBeTruthy(), {
      timeout: 10_000,
    });
    expect(screen.getByTestId('team-memory-grants-title')).toHaveTextContent('Team memory access');
    const pageJson = JSON.stringify(screen.getByTestId('team-memory-grants-screen').children);
    expect(pageJson).not.toMatch(/[가-힣ㄱ-ㅎㅏ-ㅣ]/);

    fireEvent.press(screen.getByTestId(`agent-grant-row-${AGENT_PERSONAL_IN}`));
    const sheet = await waitFor(() => screen.getByTestId('agent-grant-confirm-sheet'));
    expect(within(sheet).getByTestId('agent-grant-confirm-submit')).toHaveTextContent('Allow team memory');
    const sheetJson = JSON.stringify(sheet.children);
    expect(sheetJson).not.toMatch(/[가-힣ㄱ-ㅎㅏ-ㅣ]/);
  });
});

// Unused direct reference guard to keep standalone TeamMemoryGrantsScreen import exercised by typecheck
export type _TeamMemoryGrantsScreenProps = React.ComponentProps<typeof TeamMemoryGrantsScreen>;

import {
  AGENT_TEAM_MEMORY_GRANTS_LIST_SCHEMA,
  AGENT_TEAM_MEMORY_GRANT_SCHEMA,
  type AgentTeamMemoryGrant,
} from '@momo/core/features/memory/agentGrantsModel';
import {projectQueryKeys} from '@momo/core/features/projects/api';
import type {MemoryOperatorSwitches} from '@momo/core/features/memory/model';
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

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {
  canShowTeamMemoryNoticeEntry,
  filterVisibleTeamMemoryNotices,
} from '../src/features/memory/agentGrantsPhoneModel';
import {MobileLocaleProvider} from '../src/i18n/LocaleProvider';
import {createMobileLocaleController} from '../src/i18n/controller';
import AppShell from '../src/shell/AppShell';
import {__resetSessionStore, sessionPort} from '../src/storage/secureSession';
import {__resetServerBaseCache, setServerBase} from '../src/storage/serverBase';
import {sweepHangulWord, sweepLineHeadroom, type Walkable} from './fixtures/hangulWord';
import {releaseReduceMotion, setReduceMotion} from './fixtures/sheetContract';

import {AppState, StyleSheet} from 'react-native';
import {__resetHapticClockForTests, haptics} from '../src/lib/haptics';

const nativeCalls = (jest.requireMock('expo-haptics') as {__calls: string[]}).__calls;
function resetFeedback() {
  AppState.currentState = 'active';
  __resetHapticClockForTests();
  nativeCalls.length = 0;
}

const WS = '22222222-2222-4222-8222-222222222222';
const SELF_ID = '11111111-1111-4111-8111-111111111111';
const PEER_ID = '33333333-3333-4333-8333-333333333333';
const AGENT_TEAM = 'aaaaaaaa-1111-4111-8111-000000000001';
const AGENT_PERSONAL_IN = 'aaaaaaaa-1111-4111-8111-000000000002';
const AGENT_PERSONAL_OUT = 'aaaaaaaa-1111-4111-8111-000000000003';
const AGENT_EXTERNAL = 'aaaaaaaa-1111-4111-8111-000000000004';
const GENERAL = 'bbbbbbbb-0000-4000-8000-000000000001';
const NOTICE_ASK = 'cccccccc-0000-4000-8000-000000000001';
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
  defaults?: boolean;
  holdGrants?: Promise<void>;
  mutateStatus?: number;
  mutateErrorMessage?: string;
  operatorSwitches?: MemoryOperatorSwitches;
  notices?: Array<{
    id: string;
    kind: 'agent_default_ask' | 'agent_default_reading' | 'rollout_required' | 'teammate_call_enabled';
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
  let defaults = {defaultOn: false, seq: 0, keptOffCount: 0, eligibleCount: 2, operatorEnabled: true};
  const mock = jest.fn(async (url: string, init?: {method?: string; body?: string}) => {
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
        ...(world.defaults ? {agentDefault: defaults} : {}),
      });
    }

    if (parsed.pathname.endsWith('/memory/agent-default/ask/later')) {
      world.notices = [];
      return json(200, {changed: true});
    }
    if (parsed.pathname.endsWith('/memory/agent-default')) {
      const on = JSON.parse(init?.body ?? '{}').choice === 'all_on';
      world.notices = [];
      defaults = {...defaults, seq: defaults.seq + 1, defaultOn: on};
      currentGrants = currentGrants.map(g => ({...g, canReadTeamMemory: on && !!g.defaultEligible}));
      return json(200, {agentDefault: defaults});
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
      world.notices = [];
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
      return json(200, {
        items: [],
        nextCursor: null,
        unreadCount: (world.notices?.filter(n => n.readAt === null && n.kind !== 'agent_default_ask').length ?? 0),
        ...(!world.notices ? {} : {teamMemoryNotices: world.notices}),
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

const ASK_NOTICE = {
  id: NOTICE_ASK,
  kind: 'agent_default_ask' as const,
  summaryLine: 'ask',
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
      {id: '1', kind: 'agent_default_reading' as const, summaryLine: 'a', createdAtMs: NOW, readAtMs: null},
      {id: '2', kind: 'teammate_call_enabled' as const, summaryLine: 'b', createdAtMs: NOW, readAtMs: NOW},
    ];
    expect(filterVisibleTeamMemoryNotices(notices, 'all', true)).toHaveLength(2);
    expect(filterVisibleTeamMemoryNotices(notices, 'unread', true).map(n => n.id)).toEqual(['1']);
    expect(filterVisibleTeamMemoryNotices(notices, 'dm', true)).toEqual([]);
    expect(filterVisibleTeamMemoryNotices(notices, 'all', false)).toEqual([]);
  });

});

describe('인박스 알림 줄 -> 허용 목록 페이지 & 역할별 입구 경계 (#7411)', () => {
  async function openInboxWithRole(role: MembershipRole, grants = SAMPLE_GRANTS) {
    const mock = installFetch({role, grants, notices: [ASK_NOTICE]});
    renderWithProviders(<AppShell member={SELF} />);
    await waitFor(() => expect(screen.getByTestId('sidebar-list')).toBeTruthy(), {timeout: 10_000});
    fireEvent.press(screen.getByTestId('tab-inbox'));
    return mock;
  }

  it.each<MembershipRole>(['owner', 'admin', 'member', 'guest'])('설정의 팀 기억 입구와 뒤로 가기 (%s)', async role => {
    installFetch({role, grants: SAMPLE_GRANTS, notices: []});
    renderWithProviders(<AppShell member={SELF} />);
    await screen.findByTestId('sidebar-list');
    fireEvent.press(screen.getByTestId('profile-avatar'));
    await screen.findByTestId('settings-page');
    if (role === 'member' || role === 'guest') {
      expect(screen.queryByTestId('settings-team-memory')).toBeNull();
      return;
    }
    fireEvent.press(await screen.findByTestId('settings-team-memory'));
    await screen.findByTestId('team-memory-grants-list');
    fireEvent.press(screen.getByTestId('team-memory-grants-close'));
    await screen.findByTestId('settings-team-memory');
  });

  it('물음 단추는 나중에, 고르기, 켜기 순서이고 줄이 바뀌어도 주 단추는 오른쪽 끝이다', async () => {
    await openInboxWithRole('admin');
    const actions = within(await screen.findByTestId('agent-default-ask')).getAllByTestId(/^agent-ask-/);
    expect(actions.map(action => action.props.testID)).toEqual(['agent-ask-later', 'agent-ask-choose', 'agent-ask-enable']);
    expect(StyleSheet.flatten(screen.getByTestId('agent-default-actions').props.style)).toMatchObject({justifyContent: 'flex-end'});
  });

  it.each<MembershipRole>(['owner', 'admin'])(
    '%s는 고르기에서 한 번만 바꿔도 질문이 사라진다',
    async role => {
      const mock = await openInboxWithRole(role);
      await waitFor(() => expect(screen.getByTestId('agent-default-ask')).toBeTruthy());
      expect(screen.getByTestId('inbox-section-todo-count')).toHaveTextContent('1');
      fireEvent.press(screen.getByTestId('agent-ask-choose'));
      await waitFor(() => expect(screen.getByTestId('team-memory-grants-list')).toBeTruthy());
      expect(screen.getByTestId('team-memory-grants-title')).toHaveTextContent('팀 기억');
      expect(screen.queryByTestId('agent-grant-row-all')).toBeNull();
      const refresh = jest.spyOn(queryClient!, 'invalidateQueries');
      resetFeedback();
      const light = jest.spyOn(haptics, 'light');
      fireEvent.press(screen.getByTestId('agent-grant-row-' + AGENT_TEAM));
      expect(screen.queryByTestId('agent-grant-confirm-sheet')).toBeNull();
      expect(light).toHaveBeenCalledTimes(1);
      expect(nativeCalls).toEqual(['impact:light']);
      await waitFor(() => expect(screen.getByTestId('agent-grant-row-' + AGENT_TEAM).props.accessibilityState.checked).toBe(true));
      await waitFor(() => expect(mock.mock.calls.some(c => String(c[0]).endsWith('/team-memory-grant') && c[1]?.method === 'PUT')).toBe(true));
      await waitFor(() => expect(refresh).toHaveBeenCalledWith({queryKey: projectQueryKeys.confirmations(WS)}));
      fireEvent.press(screen.getByTestId('team-memory-grants-close'));
      await waitFor(() => expect(screen.getByTestId('inbox-empty')).toBeTruthy());
      expect(screen.queryByTestId('agent-default-ask')).toBeNull();
      expect(mock.mock.calls.some(c => String(c[0]).endsWith('/read'))).toBe(false);
    },
  );

  it('질문에서 켜고 되돌려도 질문이 돌아오지 않는다', async () => {
    const mock = await openInboxWithRole('owner');
    const enable = await screen.findByTestId('agent-ask-enable');
    const light = jest.spyOn(haptics, 'light');
    fireEvent.press(enable);
    const undo = await screen.findByText('되돌리기');
    expect(light).toHaveBeenCalledTimes(1);
    fireEvent.press(undo);
    await waitFor(() => expect(screen.getByTestId('inbox-empty')).toBeTruthy());
    expect(mock.mock.calls.filter(c => c[0].endsWith('/memory/agent-default')).map(c => JSON.parse(c[1]?.body ?? '{}'))).toEqual([
      {choice: 'all_on', expectedSeq: 0, setPlace: 'one_time_ask'},
      {choice: 'one_by_one', expectedSeq: 1, setPlace: 'one_time_ask'},
    ]);
  });

  it.each<MembershipRole>(['member', 'guest'])(
    '음성 대조 (%s): 서버가 알림을 내려줘도 인박스에 목록 입구가 없고 목록 요청도 나가지 않는다',
    async role => {
      const mock = await openInboxWithRole(role);
      await waitFor(() => expect(screen.getByTestId('inbox-empty')).toBeTruthy(), {timeout: 10_000});
      expect(screen.queryByTestId(`team-memory-notice-row-${NOTICE_ASK}`)).toBeNull();
      expect(screen.queryByTestId('agent-default-ask')).toBeNull();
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

  it.each([true, false])('모두 켜기는 한 번만 떨리고 동작 줄이기 %s를 따른다', async reduced => {
    await setReduceMotion(reduced);
    const grants = SAMPLE_GRANTS.slice(0, 2).map(g => ({...g, reason: 'needs_grant', defaultEligible: true, modelName: 'private-model'}));
    mountStandalone({role: 'owner', grants, defaults: true});
    const all = await screen.findByTestId('agent-grant-row-all');
    expect(screen.getByTestId('team-memory-grants-list')).not.toHaveTextContent(/private-model|구성원B|서버 안/);
    const light = jest.spyOn(haptics, 'light');
    resetFeedback();
    fireEvent.press(all);
    expect(light).toHaveBeenCalledTimes(reduced ? 1 : 0);
    await waitFor(() => expect(light).toHaveBeenCalledTimes(1));
    expect(nativeCalls).toEqual(['impact:light']);
    await waitFor(() => expect(screen.getByTestId('agent-grant-row-' + AGENT_TEAM).props.accessibilityState.checked).toBe(true));
  });

  it('저장에 실패하면 꺼짐으로 돌아오며 한 번 경고한다', async () => {
    mountStandalone({role: 'owner', grants: SAMPLE_GRANTS, mutateStatus: 500});
    const row = await screen.findByTestId('agent-grant-row-' + AGENT_TEAM);
    resetFeedback();
    const event = jest.spyOn(haptics, 'event');
    fireEvent.press(row);
    await waitFor(() => expect(screen.getByTestId('agent-grant-row-' + AGENT_TEAM)).toHaveTextContent(/못 바꿨어요/));
    expect(row.props.accessibilityState.checked).toBe(false);
    await waitFor(() => expect(event.mock.calls.filter(([name]) => name === 'memoryChangeFailed')).toHaveLength(1));
    expect(nativeCalls).toEqual(['impact:light', 'notification:warning']);
  });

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

  it('한국어 화면: 본문에 hangul-word 누락 0 · 안내 문장 line-headroom 노출 0', async () => {
    mountStandalone({role: 'owner', grants: SAMPLE_GRANTS});
    await waitFor(() => expect(screen.getByTestId('team-memory-grants-list')).toBeTruthy(), {
      timeout: 10_000,
    });
    const listTree = screen.getByTestId('team-memory-grants-list') as unknown as Walkable;
    const hw = sweepHangulWord(listTree);
    expect(hw.checked).toBeGreaterThanOrEqual(5);
    expect(hw.missing).toEqual([]);
    const lh = sweepLineHeadroom(screen.getByTestId('team-memory-grants-lead') as unknown as Walkable);
    expect(lh.exposed).toEqual([]);
  });

  it('영어 화면(en-US): 목록의 UI 문구에 한글이 0자다', async () => {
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
    expect(screen.getByTestId('team-memory-grants-title')).toHaveTextContent('Team memory');
    const pageJson = JSON.stringify(screen.getByTestId('team-memory-grants-screen').children);
    expect(pageJson).not.toMatch(/[가-힣ㄱ-ㅎㅏ-ㅣ]/);

  });
});

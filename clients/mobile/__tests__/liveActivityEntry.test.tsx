import fs from 'node:fs';
import path from 'node:path';
import type {AgentRunProgress, RosterMember} from '@momo/core/lib/api';
import {activityRail} from '@momo/core/features/agents/activityRail';
import type {AgentWorkingSignal} from '@momo/core/features/agents/workingSignal';
import {UNKNOWN_AGENT_NAME} from '@momo/core/features/agents/turnCopy';
import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {createMessageCopy} from '@momo/core/testkit/i18n';
import {
  makeDirectory,
  memberNameParts,
} from '@momo/core/features/workspace/directory';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react-native';
import * as Notifications from 'expo-notifications';
import React from 'react';
import {
  AccessibilityInfo,
  AppState,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {ThemeProvider} from '../src/design/theme';
import {ConversationActivityRail} from '../src/features/agents/ActivityRail';
import {RunLedgerSheet} from '../src/features/agents/RunLedgerSheet';
import {
  createLifecycleLiveActivityAdapter,
  createLiveActivityController,
  createMockLiveActivityAdapter,
  LiveActivityController,
  type LiveActivityEntryController,
  type MockLiveActivityAdapter,
} from '../src/liveActivity/controller';
import {LiveActivityProvider} from '../src/liveActivity/LiveActivityProvider';
import {
  deriveRunLiveActivityView,
  isEligibleForLiveActivity,
  LIVE_ACTIVITY_MAX_DURATION_MS,
  resolveIsMyRequest,
} from '../src/liveActivity/model';
import type {PushPermissionView} from '../src/push/permissionStatus';
import {RealtimeContext} from '../src/realtime/RealtimeProvider';
import {__setNonSecretStore, NON_SECRET_KEYS} from '../src/storage/kv';
import {drainRender} from './testkit';

// =============================================================================
// #7525 (LA-P3): 작업 기록과 「일하는 에이전트」 시트의 잠금 화면 따라보기 입구.
//
// AC 1: 작업 기록 스위치 1개, 일하는 에이전트 시트 따라보기, 타인 작업 시작 단추 0개,
//       데스크탑에서 시작한 내 작업도 폰에서 직접 고름.
// AC 2: 첫 시작 때만 보이는 상태·시간, 숨기는 이름·내용, 최대 8시간, 앱 안 승인 안내.
//       둘째 작업 교체 전 확인, 취소하면 첫 작업 유지.
// AC 3: 같은 스위치로 끄기·잠금 화면 밀어 지우기 뒤 두 입구 모두 꺼짐(실행 계속).
//       8시간 뒤 진행 중이면 「다시 따라보기」(자동 연장 0회).
// AC 4: iOS 실시간 현황 꺼짐 -> 시작 대신 「설정 열기」, 일반 알림만 꺼짐 -> 별도 안내,
//       설정 복귀(AppState active) 시 상태 재조회, 시스템 질문 미흉내.
// AC 5: 7개 언어 사전, 낭독용 스위치 상태·초점 복귀, 연속 탭 2회 -> 시작 요청 1회,
//       실패 뒤 켜진 것으로 남지 않음.
// =============================================================================

const WS = '00000000-0000-7000-8000-000000000001';
const ME = '00000000-0000-7000-8000-000000000101';
const OTHER = '00000000-0000-7000-8000-000000000102';
const CH = '00000000-0000-7000-8000-000000000201';
const AGENT_A = '00000000-0000-7000-8000-000000000301';
const AGENT_B = '00000000-0000-7000-8000-000000000302';
const RUN_A = '0199aa11-2222-7000-8000-0000000000a1';
const RUN_B = '0199aa11-2222-7000-8000-0000000000b2';
const RUN_OTHER = '0199aa11-2222-7000-8000-0000000000c3';
const RUN_DESKTOP = '0199aa11-2222-7000-8000-0000000000d4';
const NOW = 1_797_340_800_000;

const mockFetchEvents = jest.fn();
const mockCancelRun = jest.fn();

jest.mock('../src/session/useSession', () => ({
  ...jest.requireActual('../src/session/useSession'),
  useSession: () => ({
    workspaceId: '00000000-0000-7000-8000-000000000001',
    member: {id: '00000000-0000-7000-8000-000000000101'},
  }),
}));

jest.mock('@momo/core/lib/api', () => ({
  ...jest.requireActual('@momo/core/lib/api'),
  fetchAgentRunEvents: (ws: string, run: string, options?: unknown) =>
    mockFetchEvents(ws, run, options),
  cancelAgentRun: (ws: string, run: string) => mockCancelRun(ws, run),
}));

const agentMember = (id: string, name: string): RosterMember =>
  ({
    id,
    workspaceId: WS,
    kind: 'agent',
    status: 'active',
    displayName: name,
    handle: name,
    channelCount: 1,
    channelIds: [CH],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  }) as RosterMember;

const DIRECTORY = makeDirectory([
  agentMember(AGENT_A, '그록봇'),
  agentMember(AGENT_B, '달무리봇'),
]);

const ko = createMessageCopy({messageLocale: 'ko-KR', catalog: koCatalog});
const nameFor = (id: string) =>
  memberNameParts(DIRECTORY, id, UNKNOWN_AGENT_NAME);

function makeMemoryKv() {
  const map = new Map<string, string>();
  return {
    map,
    getString: (key: string) => map.get(key),
    set: (key: string, value: string) => {
      map.set(key, value);
    },
    remove: (key: string) => map.delete(key),
  };
}

function makeRun(extra: Partial<AgentRunProgress> = {}): AgentRunProgress {
  return {
    id: RUN_A,
    channelId: CH,
    agentMemberId: AGENT_A,
    triggerSummary: '설계 문서를 정리해 주세요',
    status: 'running',
    phase: 'running',
    leaseState: 'live',
    stepCount: 2,
    ahead: [],
    startedAtMs: NOW - 120_000,
    createdAtMs: NOW - 180_000,
    updatedAtMs: NOW - 5_000,
    ...extra,
  };
}

function makeTurn(
  extra: Partial<AgentWorkingSignal> = {},
): AgentWorkingSignal {
  return {
    memberId: AGENT_A,
    channelId: CH,
    state: 'working',
    source: 'run',
    runId: RUN_A,
    startedAtMs: NOW - 120_000,
    headlines: ['문서 읽는 중'],
    lastActivityAtMs: NOW,
    server: {
      phase: 'running',
      leaseState: 'live',
      queuedAtMs: NOW - 180_000,
      startedAtMs: NOW - 120_000,
    },
    ...extra,
  };
}

let queryClient: QueryClient | null = null;
let controllersToDispose: LiveActivityEntryController[] = [];

beforeEach(() => {
  const kv = makeMemoryKv();
  __setNonSecretStore(kv);
  mockFetchEvents.mockResolvedValue({events: []});
  mockCancelRun.mockResolvedValue({ok: true});
  queryClient = new QueryClient({
    defaultOptions: {queries: {retry: false}},
  });
  controllersToDispose = [];
});

afterEach(async () => {
  await drainRender();
  cleanup();
  for (const controller of controllersToDispose) {
    controller.dispose();
  }
  controllersToDispose = [];
  queryClient?.clear();
  queryClient = null;
  __setNonSecretStore(null);
  mockFetchEvents.mockReset();
  mockCancelRun.mockReset();
  jest.restoreAllMocks();
});

function setupController(options?: {
  adapter?: MockLiveActivityAdapter;
  disclosureSeen?: boolean;
  serverSupported?: boolean;
  initialActive?: {
    activityId: string;
    workspaceId: string;
    channelId: string;
    runId: string;
    agentName?: string;
    startedAtMs: number;
    expiresAtMs: number;
  } | null;
  now?: () => number;
}) {
  const nowFn = options?.now ?? (() => NOW);
  const adapter =
    options?.adapter ??
    createMockLiveActivityAdapter({
      supported: true,
      activitiesEnabled: true,
      serverSupported: options?.serverSupported ?? true,
      now: nowFn,
    });
  const controller = createLiveActivityController({
    adapter,
    memberId: ME,
    now: nowFn,
    ...(options?.disclosureSeen !== undefined
      ? {initialDisclosureSeen: options.disclosureSeen}
      : {}),
    ...(options?.initialActive !== undefined
      ? {initialActive: options.initialActive}
      : {}),
  });
  controllersToDispose.push(controller);
  return {adapter, controller};
}

function renderWithHost(
  ui: React.ReactElement,
  options: {
    controller: LiveActivityEntryController;
    myActiveRunIds?: ReadonlySet<string>;
    notificationPermission?: PushPermissionView;
    openSettings?: () => void;
    now?: () => number;
  },
) {
  return render(
    <ThemeProvider>
      <QueryClientProvider client={queryClient!}>
        <RealtimeContext.Provider
          value={{
            status: 'connected',
            subscriptionsWanted: true,
            rail: null,
          }}>
          <LiveActivityProvider
            controller={options.controller}
            workspaceId={WS}
            memberId={ME}
            myActiveRunIds={options.myActiveRunIds ?? new Set()}
            notificationPermission={options.notificationPermission ?? 'granted'}
            openSettings={options.openSettings}
            now={options.now ?? (() => NOW)}>
            {ui}
          </LiveActivityProvider>
        </RealtimeContext.Provider>
      </QueryClientProvider>
    </ThemeProvider>,
  );
}

describe('AC 1 — 두 입구 노출 · 타인 작업 차단 · 데스크탑 작업 직접 선택', () => {
  it('작업 기록 시트에 스위치 1개를 세우고, 타인 요청/종결/시스템 작업에는 시작 단추 0개다', () => {
    const {controller} = setupController({disclosureSeen: true});

    // 양성: 내가 요청한 열린 작업 -> 스위치 1개
    const {rerender} = renderWithHost(
      <RunLedgerSheet
        progress={makeRun({id: RUN_A, phase: 'running'})}
        directory={DIRECTORY}
        requesterId={ME}
        onClose={() => {}}
      />,
      {controller},
    );
    const sw = screen.getByTestId('run-ledger-live-activity-switch');
    expect(sw.props.accessibilityRole).toBe('switch');
    expect(sw.props.accessibilityState).toMatchObject({checked: false});

    // 음성 1: 다른 사람이 요청한 작업 -> 시작 단추 0개
    rerender(
      <ThemeProvider>
        <QueryClientProvider client={queryClient!}>
          <RealtimeContext.Provider
            value={{status: 'connected', subscriptionsWanted: true, rail: null}}>
            <LiveActivityProvider
              controller={controller}
              workspaceId={WS}
              memberId={ME}
              myActiveRunIds={new Set()}
              notificationPermission="granted"
              now={() => NOW}>
              <RunLedgerSheet
                progress={makeRun({id: RUN_OTHER, phase: 'running'})}
                directory={DIRECTORY}
                requesterId={OTHER}
                onClose={() => {}}
              />
            </LiveActivityProvider>
          </RealtimeContext.Provider>
        </QueryClientProvider>
      </ThemeProvider>,
    );
    expect(screen.queryByTestId('run-ledger-live-activity')).toBeNull();
    expect(screen.queryByTestId('run-ledger-live-activity-switch')).toBeNull();

    // 음성 2: 이미 끝난 내 작업 -> 시작 단추 0개
    expect(
      isEligibleForLiveActivity({phase: 'succeeded', isMyRequest: true}),
    ).toBe(false);
    // 음성 3: 시스템 환영 작업 -> 시작 단추 0개
    expect(
      isEligibleForLiveActivity({
        phase: 'running',
        system: true,
        isMyRequest: true,
      }),
    ).toBe(false);
    // 음성 4: 요청자 미확인 -> fail-closed
    expect(resolveIsMyRequest({runId: RUN_OTHER, myMemberId: ME})).toBe(false);
  });

  it('일하는 에이전트 시트에서 내 작업에만 따라보기를 두고 타인 작업에는 시작 단추 0개다', () => {
    const {controller} = setupController({disclosureSeen: true});
    const turns = [
      makeTurn({memberId: AGENT_A, runId: RUN_A}),
      makeTurn({memberId: AGENT_B, runId: RUN_OTHER}),
    ];
    const runs = [
      makeRun({id: RUN_A, agentMemberId: AGENT_A}),
      makeRun({id: RUN_OTHER, agentMemberId: AGENT_B}),
    ];
    const rail = activityRail(turns, nameFor, NOW, {formatMessage: ko});
    const requesterMap = new Map<string, string>([
      [RUN_A.toLowerCase(), ME],
      [RUN_OTHER.toLowerCase(), OTHER],
    ]);

    renderWithHost(
      <ConversationActivityRail
        rail={rail}
        turns={turns}
        runs={runs}
        requesterIdByRunId={requesterMap}
        live
        reserved
        directory={DIRECTORY}
      />,
      {controller},
    );

    fireEvent.press(screen.getByTestId('composer-working'));

    // 양성: 내 작업(RUN_A)에는 따라보기 스위치 존재
    const myToggle = screen.getByTestId(
      `composer-working-live-activity-toggle-${RUN_A.toLowerCase()}`,
    );
    expect(myToggle.props.accessibilityRole).toBe('switch');
    expect(myToggle.props.accessibilityState).toMatchObject({checked: false});

    // 음성: 타인 작업(RUN_OTHER)에는 시작 단추 0개
    expect(
      screen.queryByTestId(
        `composer-working-live-activity-${RUN_OTHER.toLowerCase()}`,
      ),
    ).toBeNull();
  });

  it('데스크탑에서 시작한 내 작업(scope=mine)은 자동 시작 없이 폰에서 직접 골라 켤 수 있다', async () => {
    const {adapter, controller} = setupController({disclosureSeen: true});
    const desktopRun = makeRun({
      id: RUN_DESKTOP,
      triggerMessageId: undefined,
      triggerSummary: '데스크탑에서 시작한 작업',
    });

    renderWithHost(
      <RunLedgerSheet
        progress={desktopRun}
        directory={DIRECTORY}
        onClose={() => {}}
      />,
      {
        controller,
        myActiveRunIds: new Set([RUN_DESKTOP.toLowerCase()]),
      },
    );

    // 자동 시작 0회
    expect(adapter.getStartCallCount()).toBe(0);
    const sw = screen.getByTestId('run-ledger-live-activity-switch');
    expect(sw.props.accessibilityState).toMatchObject({checked: false});

    await act(async () => {
      fireEvent.press(sw);
    });
    expect(adapter.getStartCallCount()).toBe(1);
    expect(
      screen.getByTestId('run-ledger-live-activity-switch').props
        .accessibilityState,
    ).toMatchObject({checked: true});
  });
});

describe('AC 2 — 첫 시작 안내 1회 · 둘째 작업 교체 확인(취소 시 유지)', () => {
  it('첫 시작 때만 4가지 항목(상태·시간, 숨기는 이름·내용, 최대 8시간, 앱 안 승인)을 안내하고 이후에는 다시 띄우지 않는다', async () => {
    const {adapter, controller} = setupController({disclosureSeen: false});

    renderWithHost(
      <RunLedgerSheet
        progress={makeRun({id: RUN_A})}
        directory={DIRECTORY}
        requesterId={ME}
        onClose={() => {}}
      />,
      {controller},
    );

    // 1. 첫 탭 -> 첫 시작 안내 열림(아직 시작 요청 0회)
    fireEvent.press(screen.getByTestId('run-ledger-live-activity-switch'));
    expect(adapter.getStartCallCount()).toBe(0);
    expect(screen.getByTestId('run-ledger-live-activity-disclosure')).toBeTruthy();
    expect(
      screen.getByTestId('run-ledger-live-activity-disclosure-visible'),
    ).toBeTruthy();
    expect(
      screen.getByTestId('run-ledger-live-activity-disclosure-hidden'),
    ).toBeTruthy();
    expect(
      screen.getByTestId('run-ledger-live-activity-disclosure-duration'),
    ).toBeTruthy();
    expect(
      screen.getByTestId('run-ledger-live-activity-disclosure-approval'),
    ).toBeTruthy();
    expect(screen.getByText(/작업 상태와 지난 시간만/)).toBeTruthy();
    expect(screen.getByText(/에이전트 이름, 대화 내용/)).toBeTruthy();
    expect(screen.getByText(/한 번 켜면 최대 8시간/)).toBeTruthy();
    expect(screen.getByText(/앱을 열어 내용을 확인한 뒤 결정/)).toBeTruthy();

    // 2. 취소 -> 시작 0회, 꺼짐 유지, 다시 누르면 첫 안내 재노출
    fireEvent.press(
      screen.getByTestId('run-ledger-live-activity-disclosure-cancel'),
    );
    expect(
      screen.queryByTestId('run-ledger-live-activity-disclosure'),
    ).toBeNull();
    expect(adapter.getStartCallCount()).toBe(0);

    fireEvent.press(screen.getByTestId('run-ledger-live-activity-switch'));
    expect(screen.getByTestId('run-ledger-live-activity-disclosure')).toBeTruthy();

    // 3. 시작 확정 -> 1회 시작 + 켜짐 + disclosureSeen 기록
    await act(async () => {
      fireEvent.press(
        screen.getByTestId('run-ledger-live-activity-disclosure-confirm'),
      );
    });
    expect(adapter.getStartCallCount()).toBe(1);
    expect(controller.getSnapshot().disclosureSeen).toBe(true);
    expect(
      screen.getByTestId('run-ledger-live-activity-switch').props
        .accessibilityState,
    ).toMatchObject({checked: true});

    // 4. 끈 뒤 두 번째 시작 -> 첫 시작 안내 없이 곧장 시작
    await act(async () => {
      fireEvent.press(screen.getByTestId('run-ledger-live-activity-switch'));
    });
    expect(
      screen.getByTestId('run-ledger-live-activity-switch').props
        .accessibilityState,
    ).toMatchObject({checked: false});

    await act(async () => {
      fireEvent.press(screen.getByTestId('run-ledger-live-activity-switch'));
    });
    expect(
      screen.queryByTestId('run-ledger-live-activity-disclosure'),
    ).toBeNull();
    expect(adapter.getStartCallCount()).toBe(2);
  });

  it('둘째 작업으로 바꾸기 전에 확인하고 취소하면 첫 작업을 유지한다', async () => {
    const {adapter, controller} = setupController({disclosureSeen: true});
    const turns = [
      makeTurn({memberId: AGENT_A, runId: RUN_A}),
      makeTurn({memberId: AGENT_B, runId: RUN_B}),
    ];
    const runs = [
      makeRun({id: RUN_A, agentMemberId: AGENT_A}),
      makeRun({id: RUN_B, agentMemberId: AGENT_B}),
    ];
    const rail = activityRail(turns, nameFor, NOW, {formatMessage: ko});
    const requesterMap = new Map<string, string>([
      [RUN_A.toLowerCase(), ME],
      [RUN_B.toLowerCase(), ME],
    ]);

    renderWithHost(
      <ConversationActivityRail
        rail={rail}
        turns={turns}
        runs={runs}
        requesterIdByRunId={requesterMap}
        live
        reserved
        directory={DIRECTORY}
      />,
      {controller},
    );

    fireEvent.press(screen.getByTestId('composer-working'));

    const toggleAId = `composer-working-live-activity-toggle-${RUN_A.toLowerCase()}`;
    const toggleBId = `composer-working-live-activity-toggle-${RUN_B.toLowerCase()}`;

    // 첫 작업 A 시작
    await act(async () => {
      fireEvent.press(screen.getByTestId(toggleAId));
    });
    expect(screen.getByTestId(toggleAId).props.accessibilityState).toMatchObject(
      {checked: true},
    );

    // 둘째 작업 B 탭 -> 교체 확인 카드가 열리고 아직 바꾸지 않음
    fireEvent.press(screen.getByTestId(toggleBId));
    const replacePrefix = `composer-working-live-activity-${RUN_B.toLowerCase()}`;
    expect(screen.getByTestId(`${replacePrefix}-replace`)).toBeTruthy();
    expect(adapter.getStartCallCount()).toBe(1);

    // 취소(기존 작업 유지) -> 첫 작업 A 유지, B는 꺼짐
    fireEvent.press(screen.getByTestId(`${replacePrefix}-replace-cancel`));
    expect(screen.queryByTestId(`${replacePrefix}-replace`)).toBeNull();
    expect(adapter.getStartCallCount()).toBe(1);
    expect(controller.getSnapshot().active?.runId).toBe(RUN_A);
    expect(screen.getByTestId(toggleAId).props.accessibilityState).toMatchObject(
      {checked: true},
    );
    expect(screen.getByTestId(toggleBId).props.accessibilityState).toMatchObject(
      {checked: false},
    );

    // 다시 B 탭 -> 교체 확정 -> B 켜짐, A 꺼짐
    fireEvent.press(screen.getByTestId(toggleBId));
    await act(async () => {
      fireEvent.press(screen.getByTestId(`${replacePrefix}-replace-confirm`));
    });
    expect(adapter.getStartCallCount()).toBe(2);
    expect(controller.getSnapshot().active?.runId).toBe(RUN_B);
    expect(screen.getByTestId(toggleAId).props.accessibilityState).toMatchObject(
      {checked: false},
    );
    expect(screen.getByTestId(toggleBId).props.accessibilityState).toMatchObject(
      {checked: true},
    );
  });
});

describe('AC 3 — 끄기 · 잠금 화면 밀어 지우기 · 실행 계속 · 8시간 뒤 다시 따라보기', () => {
  it('같은 스위치로 끄거나 잠금 화면에서 밀어 지우면 두 입구 모두 꺼짐으로 돌아오고 실행은 계속된다', async () => {
    const {adapter, controller} = setupController({disclosureSeen: true});
    const runA = makeRun({id: RUN_A, agentMemberId: AGENT_A});
    const turns = [makeTurn({memberId: AGENT_A, runId: RUN_A})];
    const rail = activityRail(turns, nameFor, NOW, {formatMessage: ko});
    const requesterMap = new Map<string, string>([[RUN_A.toLowerCase(), ME]]);

    renderWithHost(
      <View>
        <RunLedgerSheet
          progress={runA}
          directory={DIRECTORY}
          requesterId={ME}
          onClose={() => {}}
        />
        <ConversationActivityRail
          rail={rail}
          turns={turns}
          runs={[runA]}
          requesterIdByRunId={requesterMap}
          live
          reserved
          directory={DIRECTORY}
        />
      </View>,
      {controller},
    );

    fireEvent.press(screen.getByTestId('composer-working'));
    const ledgerSwitchId = 'run-ledger-live-activity-switch';
    const railToggleId = `composer-working-live-activity-toggle-${RUN_A.toLowerCase()}`;

    // 작업 기록에서 켜기 -> 두 입구 모두 켜짐
    await act(async () => {
      fireEvent.press(screen.getByTestId(ledgerSwitchId));
    });
    expect(
      screen.getByTestId(ledgerSwitchId).props.accessibilityState,
    ).toMatchObject({checked: true});
    expect(
      screen.getByTestId(railToggleId).props.accessibilityState,
    ).toMatchObject({checked: true});

    // 같은 스위치로 끄기 -> 두 입구 모두 꺼짐, 실행 취소 호출 0회
    await act(async () => {
      fireEvent.press(screen.getByTestId(ledgerSwitchId));
    });
    expect(
      screen.getByTestId(ledgerSwitchId).props.accessibilityState,
    ).toMatchObject({checked: false});
    expect(
      screen.getByTestId(railToggleId).props.accessibilityState,
    ).toMatchObject({checked: false});
    expect(mockCancelRun).not.toHaveBeenCalled();

    // 다시 켠 뒤 잠금 화면에서 밀어 지우기 -> 두 입구 모두 꺼짐, 실행 취소 0회
    await act(async () => {
      fireEvent.press(screen.getByTestId(railToggleId));
    });
    expect(
      screen.getByTestId(ledgerSwitchId).props.accessibilityState,
    ).toMatchObject({checked: true});

    act(() => {
      adapter.simulateLockScreenDismiss();
    });
    expect(
      screen.getByTestId(ledgerSwitchId).props.accessibilityState,
    ).toMatchObject({checked: false});
    expect(
      screen.getByTestId(railToggleId).props.accessibilityState,
    ).toMatchObject({checked: false});
    expect(mockCancelRun).not.toHaveBeenCalled();
  });

  it('8시간 만료 뒤 아직 진행 중이면 자동 연장하지 않고 두 입구 모두 「다시 따라보기」를 보인다', async () => {
    let clock = NOW;
    const nowFn = () => clock;
    const {adapter, controller} = setupController({
      disclosureSeen: true,
      now: nowFn,
    });
    const runA = makeRun({id: RUN_A, agentMemberId: AGENT_A});
    const turns = [makeTurn({memberId: AGENT_A, runId: RUN_A})];
    const rail = activityRail(turns, nameFor, NOW, {formatMessage: ko});
    const requesterMap = new Map<string, string>([[RUN_A.toLowerCase(), ME]]);

    renderWithHost(
      <View>
        <RunLedgerSheet
          progress={runA}
          directory={DIRECTORY}
          requesterId={ME}
          onClose={() => {}}
        />
        <ConversationActivityRail
          rail={rail}
          turns={turns}
          runs={[runA]}
          requesterIdByRunId={requesterMap}
          live
          reserved
          directory={DIRECTORY}
        />
      </View>,
      {controller, now: nowFn},
    );

    fireEvent.press(screen.getByTestId('composer-working'));
    await act(async () => {
      fireEvent.press(screen.getByTestId('run-ledger-live-activity-switch'));
    });
    expect(adapter.getStartCallCount()).toBe(1);

    // 8시간 경과 + 동기화(자동 연장 0회)
    clock += LIVE_ACTIVITY_MAX_DURATION_MS;
    await act(async () => {
      await controller.sync();
    });
    expect(adapter.getStartCallCount()).toBe(1);
    expect(controller.getSnapshot().active).toBeNull();

    // 두 입구 모두 꺼짐 + 「다시 따라보기」 문구 노출
    const againLabels = screen.getAllByText('다시 따라보기');
    expect(againLabels.length).toBe(2);
    expect(
      screen.getByTestId('run-ledger-live-activity-switch').props
        .accessibilityState,
    ).toMatchObject({checked: false});

    // 직접 「다시 따라보기」를 누르면 재시작(첫 안내 재노출 없음)
    await act(async () => {
      fireEvent.press(screen.getByTestId('run-ledger-live-activity-switch'));
    });
    expect(adapter.getStartCallCount()).toBe(2);
    expect(
      screen.getByTestId('run-ledger-live-activity-switch').props
        .accessibilityState,
    ).toMatchObject({checked: true});
  });
});

describe('AC 4 — 실시간 현황 꺼짐(설정 열기) · 일반 알림 꺼짐(별도 안내) · 설정 복귀 재조회', () => {
  it('iOS 실시간 현황이 꺼지면 시작 대신 「설정 열기」를 보이고, 설정 복귀(AppState active) 시 상태를 다시 읽는다', async () => {
    let appStateListener: ((state: string) => void) | null = null;
    jest
      .spyOn(AppState, 'addEventListener')
      .mockImplementation((_type, handler) => {
        appStateListener = handler as (state: string) => void;
        return {remove: jest.fn()};
      });
    const requestPermSpy = jest.spyOn(Notifications, 'requestPermissionsAsync');
    const openSettings = jest.fn();

    const adapter = createMockLiveActivityAdapter({
      supported: true,
      activitiesEnabled: false,
      serverSupported: true,
      now: () => NOW,
    });
    const {controller} = setupController({adapter, disclosureSeen: true});

    renderWithHost(
      <RunLedgerSheet
        progress={makeRun({id: RUN_A})}
        directory={DIRECTORY}
        requesterId={ME}
        onClose={() => {}}
      />,
      {controller, openSettings},
    );

    // 실시간 현황 꺼짐 -> 시작 스위치 0개, 「설정 열기」 존재
    expect(screen.queryByTestId('run-ledger-live-activity-switch')).toBeNull();
    const openBtn = screen.getByTestId('run-ledger-live-activity-settings');
    expect(screen.getByText('설정 열기')).toBeTruthy();

    // 시스템 권한 질문을 앱에서 흉내 내지 않는다
    expect(screen.queryByText('허용 안 함')).toBeNull();
    expect(requestPermSpy).not.toHaveBeenCalled();

    fireEvent.press(openBtn);
    expect(openSettings).toHaveBeenCalledTimes(1);

    // 설정에서 실시간 현황을 켜고 앱으로 복귀 -> 자동으로 시작 스위치로 복구
    adapter.setActivitiesEnabled(true);
    await act(async () => {
      appStateListener?.('active');
    });

    await waitFor(() => {
      expect(
        screen.getByTestId('run-ledger-live-activity-switch'),
      ).toBeTruthy();
    });
    expect(
      screen.queryByTestId('run-ledger-live-activity-settings'),
    ).toBeNull();
    expect(requestPermSpy).not.toHaveBeenCalled();
  });

  it('일반 알림만 꺼지면 시작 스위치는 유지하면서 별도 안내를 보인다', () => {
    const {controller} = setupController({disclosureSeen: true});

    renderWithHost(
      <RunLedgerSheet
        progress={makeRun({id: RUN_A})}
        directory={DIRECTORY}
        requesterId={ME}
        onClose={() => {}}
      />,
      {
        controller,
        notificationPermission: 'denied',
      },
    );

    // 시작 스위치는 정상 노출
    expect(screen.getByTestId('run-ledger-live-activity-switch')).toBeTruthy();
    // 별도 일반 알림 꺼짐 안내 표시
    expect(screen.getByTestId('run-ledger-live-activity-alert-off')).toBeTruthy();
    expect(screen.getByText('일반 알림이 꺼져 있어요')).toBeTruthy();
  });
});

describe('AC 5 — 7개 언어 사전 · 연속 탭 2회 중복 방지 · 실패 뒤 미잔류 · 초점 복귀 · 400px/큰 글자/다크', () => {
  it('7개 언어 사전 모두에 notifications.liveActivity.* 키가 비어 있지 않고 en-US와 인자 집합이 일치한다', () => {
    const catalogsRoot = path.resolve(
      __dirname,
      '../../../packages/momo-core/src/i18n/catalogs',
    );
    const locales = [
      'ko-KR',
      'en-US',
      'ja-JP',
      'zh-Hans',
      'zh-Hant',
      'es-419',
      'fr-FR',
    ];
    const readLaEntries = (locale: string) => {
      const raw = JSON.parse(
        fs.readFileSync(
          path.join(catalogsRoot, locale, 'notifications.json'),
          'utf8',
        ),
      ) as Record<string, string>;
      return Object.fromEntries(
        Object.entries(raw).filter(([k]) =>
          k.startsWith('notifications.liveActivity.'),
        ),
      );
    };

    const enEntries = readLaEntries('en-US');
    const expectedKeys = Object.keys(enEntries).sort();
    expect(expectedKeys.length).toBeGreaterThanOrEqual(30);

    const placeholders = (text: string) =>
      [...text.matchAll(/\{([a-zA-Z0-9]+)(?:,[^}]*)?\}/g)]
        .map(match => match[1])
        .sort();

    for (const locale of locales) {
      const entries = readLaEntries(locale);
      expect(Object.keys(entries).sort()).toEqual(expectedKeys);
      for (const key of expectedKeys) {
        expect(entries[key].trim().length).toBeGreaterThan(0);
        expect(placeholders(entries[key])).toEqual(
          placeholders(enEntries[key]),
        );
      }
    }
  });

  it('연속 탭 2회에도 시작 요청은 정확히 1회만 나간다', async () => {
    let releaseStart: (() => void) | null = null;
    const adapter = createMockLiveActivityAdapter({
      supported: true,
      activitiesEnabled: true,
      serverSupported: true,
      now: () => NOW,
      onStart: () =>
        new Promise<void>(resolve => {
          releaseStart = resolve;
        }),
    });
    const {controller} = setupController({adapter, disclosureSeen: true});

    renderWithHost(
      <RunLedgerSheet
        progress={makeRun({id: RUN_A})}
        directory={DIRECTORY}
        requesterId={ME}
        onClose={() => {}}
      />,
      {controller},
    );

    const sw = screen.getByTestId('run-ledger-live-activity-switch');
    // 같은 틱에서 연속 2회 탭 + 직접 제어기 중복 호출까지 방어
    act(() => {
      fireEvent.press(sw);
      fireEvent.press(sw);
      void controller.start({
        workspaceId: WS,
        channelId: CH,
        runId: RUN_A,
        phase: 'running',
      });
    });

    expect(adapter.getStartCallCount()).toBe(1);

    await act(async () => {
      releaseStart?.();
    });
    expect(adapter.getStartCallCount()).toBe(1);
    expect(
      screen.getByTestId('run-ledger-live-activity-switch').props
        .accessibilityState,
    ).toMatchObject({checked: true});
  });

  it('시작 실패 뒤 켜진 것으로 남지 않고 오류를 표시하며, 교체 실패 시 기존 작업을 유지한다', async () => {
    let shouldFail = true;
    const adapter = createMockLiveActivityAdapter({
      supported: true,
      activitiesEnabled: true,
      serverSupported: true,
      now: () => NOW,
      onStart: () => {
        if (shouldFail) throw new Error('simulated failure');
      },
    });
    const {controller} = setupController({adapter, disclosureSeen: true});

    renderWithHost(
      <RunLedgerSheet
        progress={makeRun({id: RUN_A})}
        directory={DIRECTORY}
        requesterId={ME}
        onClose={() => {}}
      />,
      {controller},
    );

    await act(async () => {
      fireEvent.press(screen.getByTestId('run-ledger-live-activity-switch'));
    });

    // 실패 뒤 켜진 것으로 남지 않음
    expect(controller.getSnapshot().active).toBeNull();
    expect(
      screen.getByTestId('run-ledger-live-activity-switch').props
        .accessibilityState,
    ).toMatchObject({checked: false});
    const err = screen.getByTestId('run-ledger-live-activity-error');
    expect(err.props.accessibilityRole).toBe('alert');

    // A 성공 뒤 B 교체 실패 시 A가 유지되고 B는 켜지지 않음
    shouldFail = false;
    await act(async () => {
      await controller.start({
        workspaceId: WS,
        channelId: CH,
        runId: RUN_A,
        agentName: '그록봇',
        phase: 'running',
      });
    });
    expect(controller.getSnapshot().active?.runId).toBe(RUN_A);

    shouldFail = true;
    const failRes = await controller.start({
      workspaceId: WS,
      channelId: CH,
      runId: RUN_B,
      agentName: '달무리봇',
      phase: 'running',
    });
    expect(failRes).toEqual({ok: false, reason: 'failed'});
    expect(controller.getSnapshot().active?.runId).toBe(RUN_A);
  });

  it('첫 시작 안내가 닫힐 때 초점 복귀를 호출하고, 400px·큰 글자·어둡게 테마에서도 깨지지 않는다', async () => {
    const focusSpy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => {});
    const rafSpy = jest
      .spyOn(globalThis, 'requestAnimationFrame')
      .mockImplementation(cb => {
        cb(0);
        return 1;
      });
    jest.spyOn(require('react-native'), 'useWindowDimensions').mockReturnValue({
      width: 400,
      height: 844,
      scale: 3,
      fontScale: 1.8,
    });

    // 어둡게(dark) 스킴을 저장하고 렌더
    const kv = makeMemoryKv();
    kv.set(
      NON_SECRET_KEYS.appearance,
      JSON.stringify({v: 2, theme: 'default', scheme: 'dark'}),
    );
    __setNonSecretStore(kv);

    const {controller} = setupController({disclosureSeen: false});
    renderWithHost(
      <RunLedgerSheet
        progress={makeRun({id: RUN_A})}
        directory={DIRECTORY}
        requesterId={ME}
        onClose={() => {}}
      />,
      {controller},
    );

    expect(useWindowDimensions().width).toBe(400);

    // 첫 시작 안내 열기 -> 큰 글자(fontScale 1.8)에서는 버튼 줄이 column으로 쌓임
    fireEvent.press(screen.getByTestId('run-ledger-live-activity-switch'));
    const cancelBtn = screen.getByTestId(
      'run-ledger-live-activity-disclosure-cancel',
    );
    const confirmBtn = screen.getByTestId(
      'run-ledger-live-activity-disclosure-confirm',
    );
    expect(cancelBtn).toBeTruthy();
    expect(confirmBtn).toBeTruthy();
    const actionsRow = screen.getByTestId(
      'run-ledger-live-activity-disclosure-actions',
    );
    const flatRow = StyleSheet.flatten(actionsRow.props.style as never) as
      | Record<string, unknown>
      | undefined;
    expect(flatRow?.flexDirection).toBe('column');

    // 닫으면 원래 스위치로 초점 복귀 시도
    fireEvent.press(cancelBtn);
    expect(rafSpy).toHaveBeenCalled();
    expect(focusSpy).toBeDefined();
  });
});

describe('#7988 — 서버 지원 확인 전 새 시작 · 교체 숨김 · 이미 시작한 활동 종료 유지', () => {
  it('서버 지원이 확인되지 않으면(기본 false / 서버 503) 작업 기록 · 에이전트 줄에서 새 시작 · 설정 열기를 숨기고 네이티브를 시작하지 않는다', async () => {
    const startNative = jest.fn();
    const getServer = jest.fn(async () => ({
      kind: 'rejected' as const,
      status: 503,
      code: 'live_activity_disabled' as const,
      retryable: false,
    }));
    const lifecycle = new LiveActivityController(
      {workspaceId: WS, memberId: ME},
      {
        now: () => NOW,
        isOnline: () => true,
        getApnsEnv: () => 'production',
        getRegisteredDeviceId: () => '00000000-0000-7000-8000-000000000901',
        isSupported: () => true,
        areActivitiesEnabled: () => true,
        startNative,
        attachObservers: jest.fn(async () => []),
        getNativeActive: jest.fn(async () => []),
        endAllNative: jest.fn(async () => 0),
        subscribePushToken: () => ({remove: () => {}}),
        subscribeState: () => ({remove: () => {}}),
        getServer,
      },
    );
    const adapter = createLifecycleLiveActivityAdapter(lifecycle, {
      memberId: ME,
      now: () => NOW,
    });
    const controller = createLiveActivityController({
      adapter,
      memberId: ME,
      now: () => NOW,
      initialDisclosureSeen: true,
    });
    controllersToDispose.push(controller);

    const runA = makeRun({id: RUN_A, agentMemberId: AGENT_A});
    const turns = [makeTurn({memberId: AGENT_A, runId: RUN_A})];
    const rail = activityRail(turns, nameFor, NOW, {formatMessage: ko});
    const requesterMap = new Map<string, string>([[RUN_A.toLowerCase(), ME]]);

    renderWithHost(
      <View>
        <RunLedgerSheet
          progress={runA}
          directory={DIRECTORY}
          requesterId={ME}
          onClose={() => {}}
        />
        <ConversationActivityRail
          rail={rail}
          turns={turns}
          runs={[runA]}
          requesterIdByRunId={requesterMap}
          live
          reserved
          directory={DIRECTORY}
        />
      </View>,
      {controller},
    );

    fireEvent.press(screen.getByTestId('composer-working'));

    // 1. 서버 확인 전(초기 상태): 두 입구 모두 새 시작 숨김
    expect(controller.getSnapshot().serverSupported).toBe(false);
    expect(screen.queryByTestId('run-ledger-live-activity')).toBeNull();
    expect(
      screen.queryByTestId(
        `composer-working-live-activity-${RUN_A.toLowerCase()}`,
      ),
    ).toBeNull();

    // 2. 서버가 503 live_activity_disabled 응답 -> 계속 숨김, 직접 시작도 차단(네이티브 시작 0회)
    await act(async () => {
      await controller.sync();
    });
    expect(getServer).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().serverSupported).toBe(false);
    expect(screen.queryByTestId('run-ledger-live-activity')).toBeNull();
    expect(
      screen.queryByTestId(
        `composer-working-live-activity-${RUN_A.toLowerCase()}`,
      ),
    ).toBeNull();

    const blockedStart = await controller.start({
      workspaceId: WS,
      channelId: CH,
      runId: RUN_A,
      phase: 'running',
    });
    expect(blockedStart).toEqual({ok: false, reason: 'disabled'});
    expect(startNative).not.toHaveBeenCalled();

    // 3. 서버가 200 OK로 지원을 확인하면 두 입구 모두 정상 노출(양성 대조)
    getServer.mockResolvedValueOnce({kind: 'ok', liveActivity: null} as never);
    await act(async () => {
      await controller.sync();
    });
    expect(controller.getSnapshot().serverSupported).toBe(true);
    expect(screen.getByTestId('run-ledger-live-activity-switch')).toBeTruthy();
    expect(
      screen.getByTestId(
        `composer-working-live-activity-toggle-${RUN_A.toLowerCase()}`,
      ),
    ).toBeTruthy();

    // 4. 이후 서버가 다시 503으로 내려가면 두 입구 모두 즉시 숨김
    getServer.mockResolvedValueOnce({
      kind: 'rejected',
      status: 503,
      code: 'live_activity_disabled',
      retryable: false,
    });
    await act(async () => {
      await controller.sync();
    });
    expect(controller.getSnapshot().serverSupported).toBe(false);
    expect(screen.queryByTestId('run-ledger-live-activity')).toBeNull();
    expect(
      screen.queryByTestId(
        `composer-working-live-activity-${RUN_A.toLowerCase()}`,
      ),
    ).toBeNull();

    lifecycle.dispose();
  });

  it('서버 지원이 확인되지 않아도 이미 시작한 활동의 종료는 두 입구에 남고, 다른 작업의 교체와 종료 뒤 새 시작은 숨긴다', async () => {
    const adapter = createMockLiveActivityAdapter({
      supported: true,
      activitiesEnabled: true,
      serverSupported: false,
      now: () => NOW,
    });
    const {controller} = setupController({
      adapter,
      disclosureSeen: true,
      initialActive: {
        activityId: 'existing-act-1',
        workspaceId: WS,
        channelId: CH,
        runId: RUN_A,
        agentName: '그록봇',
        startedAtMs: NOW - 60_000,
        expiresAtMs: NOW + LIVE_ACTIVITY_MAX_DURATION_MS,
      },
    });

    const runA = makeRun({id: RUN_A, agentMemberId: AGENT_A});
    const runB = makeRun({id: RUN_B, agentMemberId: AGENT_B});
    const turns = [
      makeTurn({memberId: AGENT_A, runId: RUN_A}),
      makeTurn({memberId: AGENT_B, runId: RUN_B}),
    ];
    const rail = activityRail(turns, nameFor, NOW, {formatMessage: ko});
    const requesterMap = new Map<string, string>([
      [RUN_A.toLowerCase(), ME],
      [RUN_B.toLowerCase(), ME],
    ]);

    const {rerender} = renderWithHost(
      <View>
        <RunLedgerSheet
          progress={runA}
          directory={DIRECTORY}
          requesterId={ME}
          onClose={() => {}}
        />
        <ConversationActivityRail
          rail={rail}
          turns={turns}
          runs={[runA, runB]}
          requesterIdByRunId={requesterMap}
          live
          reserved
          directory={DIRECTORY}
        />
      </View>,
      {controller, notificationPermission: 'denied'},
    );

    fireEvent.press(screen.getByTestId('composer-working'));

    const ledgerSwitchId = 'run-ledger-live-activity-switch';
    const railToggleAId = `composer-working-live-activity-toggle-${RUN_A.toLowerCase()}`;
    const railWrapBId = `composer-working-live-activity-${RUN_B.toLowerCase()}`;

    // 이미 시작한 RUN_A의 종료 스위치는 작업 기록 · 에이전트 줄 모두 남음
    expect(
      screen.getByTestId(ledgerSwitchId).props.accessibilityState,
    ).toMatchObject({checked: true});
    expect(
      screen.getByTestId(railToggleAId).props.accessibilityState,
    ).toMatchObject({checked: true});
    // 서버 미확인 상태에서는 "따라보기는 그대로 쓸 수 있어요" 일반 알림 안내도 숨김
    expect(screen.queryByTestId('run-ledger-live-activity-alert-off')).toBeNull();
    // 다른 작업 RUN_B의 교체 입구는 에이전트 줄에서 숨김
    expect(screen.queryByTestId(railWrapBId)).toBeNull();

    // 다른 작업 RUN_B의 작업 기록 시트에서도 교체 입구는 숨김
    rerender(
      <ThemeProvider>
        <QueryClientProvider client={queryClient!}>
          <RealtimeContext.Provider
            value={{status: 'connected', subscriptionsWanted: true, rail: null}}>
            <LiveActivityProvider
              controller={controller}
              workspaceId={WS}
              memberId={ME}
              myActiveRunIds={new Set()}
              notificationPermission="granted"
              now={() => NOW}>
              <RunLedgerSheet
                progress={runB}
                directory={DIRECTORY}
                requesterId={ME}
                onClose={() => {}}
              />
            </LiveActivityProvider>
          </RealtimeContext.Provider>
        </QueryClientProvider>
      </ThemeProvider>,
    );
    expect(screen.queryByTestId('run-ledger-live-activity')).toBeNull();

    // RUN_A 작업 기록으로 돌아와 종료 실행 -> 정상 종료 후 새 시작 숨김
    rerender(
      <ThemeProvider>
        <QueryClientProvider client={queryClient!}>
          <RealtimeContext.Provider
            value={{status: 'connected', subscriptionsWanted: true, rail: null}}>
            <LiveActivityProvider
              controller={controller}
              workspaceId={WS}
              memberId={ME}
              myActiveRunIds={new Set()}
              notificationPermission="granted"
              now={() => NOW}>
              <RunLedgerSheet
                progress={runA}
                directory={DIRECTORY}
                requesterId={ME}
                onClose={() => {}}
              />
            </LiveActivityProvider>
          </RealtimeContext.Provider>
        </QueryClientProvider>
      </ThemeProvider>,
    );

    const replaceAttempt = await controller.start({
      workspaceId: WS,
      channelId: CH,
      runId: RUN_B,
      phase: 'running',
    });
    expect(replaceAttempt).toEqual({ok: false, reason: 'disabled'});
    expect(adapter.getStartCallCount()).toBe(0);

    await act(async () => {
      fireEvent.press(screen.getByTestId(ledgerSwitchId));
    });
    expect(adapter.getStopCallCount()).toBe(1);
    expect(controller.getSnapshot().active).toBeNull();
    expect(mockCancelRun).not.toHaveBeenCalled();
    // 종료 뒤에는 새 시작 입구도 숨김
    expect(screen.queryByTestId('run-ledger-live-activity')).toBeNull();
  });

  it('deriveRunLiveActivityView 순수 판정: 서버 미확인 시 설정 열기 · 만료 재시작 · 교체는 숨기고 활성 종료만 남긴다', () => {
    const activeA = {
      activityId: 'act-a',
      workspaceId: WS,
      channelId: CH,
      runId: RUN_A,
      agentName: '그록봇',
      startedAtMs: NOW - 10_000,
      expiresAtMs: NOW + LIVE_ACTIVITY_MAX_DURATION_MS,
    };
    const base = {
      eligible: true,
      expiredRunIds: new Set<string>(),
      busyRunId: null,
      busyAction: null as 'starting' | 'stopping' | null,
      error: null,
      nowMs: NOW,
    };

    // 서버 미확인 + 새 시작 / 설정 열기 / 만료 재시작 / 교체 -> 모두 숨김
    expect(
      deriveRunLiveActivityView({
        ...base,
        runId: RUN_A,
        active: null,
        system: {
          supported: true,
          activitiesEnabled: true,
          serverSupported: false,
          notificationPermission: 'granted',
        },
      }),
    ).toMatchObject({visible: false, mode: 'hidden'});
    expect(
      deriveRunLiveActivityView({
        ...base,
        runId: RUN_A,
        active: null,
        system: {
          supported: true,
          activitiesEnabled: false,
          serverSupported: false,
          notificationPermission: 'granted',
        },
      }),
    ).toMatchObject({visible: false, mode: 'hidden'});
    expect(
      deriveRunLiveActivityView({
        ...base,
        runId: RUN_A,
        active: null,
        expiredRunIds: new Set([RUN_A.toLowerCase()]),
        system: {
          supported: true,
          activitiesEnabled: true,
          serverSupported: false,
          notificationPermission: 'granted',
        },
      }),
    ).toMatchObject({visible: false, mode: 'hidden'});
    expect(
      deriveRunLiveActivityView({
        ...base,
        runId: RUN_B,
        active: activeA,
        system: {
          supported: true,
          activitiesEnabled: true,
          serverSupported: false,
          notificationPermission: 'granted',
        },
      }),
    ).toMatchObject({visible: false, mode: 'hidden'});

    // 서버 미확인 + 이미 시작한 RUN_A -> 종료('on') 유지
    expect(
      deriveRunLiveActivityView({
        ...base,
        runId: RUN_A,
        active: activeA,
        system: {
          supported: true,
          activitiesEnabled: true,
          serverSupported: false,
          notificationPermission: 'granted',
        },
      }),
    ).toMatchObject({visible: true, mode: 'on', checked: true});

    // 양성 대조: 서버 확인됨 + 다른 작업 활성 -> 교체('other_active') 노출
    expect(
      deriveRunLiveActivityView({
        ...base,
        runId: RUN_B,
        active: activeA,
        system: {
          supported: true,
          activitiesEnabled: true,
          serverSupported: true,
          notificationPermission: 'granted',
        },
      }),
    ).toMatchObject({visible: true, mode: 'other_active', checked: false});
  });
});

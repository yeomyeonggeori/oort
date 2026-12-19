import {fetchAllActiveAgentRuns} from '@momo/core/lib/api';
import {useQuery} from '@tanstack/react-query';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
} from 'react';
import {AppState, Linking} from 'react-native';
import {
  usePushPermissionState,
  type PushPermissionView,
} from '../push/permissionStatus';
import {useSession} from '../session/useSession';
import {
  createDefaultLiveActivityAdapter,
  createLiveActivityController,
  type LiveActivityActionResult,
  type LiveActivityController,
  type LiveActivitySnapshot,
} from './controller';
import type {LiveActivitySystemStatus, LiveActivityTarget} from './model';

// =============================================================================
// 잠금 화면 따라보기 컨텍스트 (#7525, LA-P3).
//
// - AppShell 안에 한 번 마운트되어 작업 기록 시트와 「일하는 에이전트」 시트가
//   같은 활성 상태·첫 안내 완료 여부·iOS 실시간 현황 설정·일반 알림 권한·내 활성 작업 목록을 공유한다.
// - 설정에서 복귀(AppState -> active)할 때 실시간 현황, 일반 알림 권한, 현재 활동, 내 활성 작업 목록을
//   모두 다시 읽는다. 앱에서 시스템 질문 팝업을 흉내 내거나 자동으로 띄우지 않는다.
// =============================================================================

const MY_ACTIVE_RUNS_STALE_MS = 15_000;

export interface LiveActivityContextValue {
  readonly snapshot: LiveActivitySnapshot;
  readonly system: LiveActivitySystemStatus;
  readonly workspaceId?: string;
  readonly myMemberId?: string;
  readonly myActiveRunIds: ReadonlySet<string>;
  readonly now: () => number;
  readonly start: (
    target: LiveActivityTarget,
  ) => Promise<LiveActivityActionResult>;
  readonly stop: (runId: string) => Promise<LiveActivityActionResult>;
  readonly openSettings: () => void;
  readonly refreshStatus: () => void;
}

const EMPTY_SET: ReadonlySet<string> = new Set();

const UNSUPPORTED_SNAPSHOT: LiveActivitySnapshot = {
  supported: false,
  activitiesEnabled: false,
  active: null,
  expiredRunIds: EMPTY_SET,
  busyRunId: null,
  busyAction: null,
  error: null,
  disclosureSeen: false,
};

const NOOP_RESULT: Promise<LiveActivityActionResult> = Promise.resolve({
  ok: false,
  reason: 'disabled',
});

const FALLBACK_CONTEXT: LiveActivityContextValue = {
  snapshot: UNSUPPORTED_SNAPSHOT,
  system: {
    supported: false,
    activitiesEnabled: false,
    notificationPermission: 'checking',
  },
  workspaceId: undefined,
  myMemberId: undefined,
  myActiveRunIds: EMPTY_SET,
  now: () => Date.now(),
  start: () => NOOP_RESULT,
  stop: () => NOOP_RESULT,
  openSettings: () => {
    void Linking.openSettings().catch(() => {});
  },
  refreshStatus: () => {},
};

const LiveActivityContext =
  createContext<LiveActivityContextValue>(FALLBACK_CONTEXT);

export function useLiveActivity(): LiveActivityContextValue {
  return useContext(LiveActivityContext);
}

const openSystemSettings = (): void => {
  void Linking.openSettings().catch(() => {});
};

/**
 * 내가 요청한 활성 작업 id 집합(`GET /v1/workspaces/{ws}/agent-runs?state=active&scope=mine`).
 * 데스크탑에서 시작한 `type=work` 작업이나 아직 타임라인에 로드되지 않은 멘션 작업도 폰에서 직접 고를 수 있게 한다.
 */
function useMyActiveRunIdsQuery(
  workspaceId: string,
  enabled: boolean,
): {runIds: ReadonlySet<string>; refetch: () => void} {
  const query = useQuery({
    queryKey: ['live-activity', 'my-active-runs', workspaceId.toLowerCase()],
    queryFn: async () => {
      const page = await fetchAllActiveAgentRuns(workspaceId, {
        scope: 'mine',
        maxPages: 3,
      });
      return page.runs.map(run => run.id.toLowerCase());
    },
    enabled: enabled && workspaceId !== '',
    staleTime: MY_ACTIVE_RUNS_STALE_MS,
    retry: false,
  });

  const runIds = useMemo<ReadonlySet<string>>(
    () => (query.data ? new Set(query.data) : EMPTY_SET),
    [query.data],
  );

  const refetch = useCallback(() => {
    if (enabled && workspaceId !== '') {
      void query.refetch();
    }
  }, [enabled, workspaceId, query]);

  return {runIds, refetch};
}

export interface LiveActivityProviderProps {
  children: React.ReactNode;
  /** 시험·LA-P2 주입용 제어기. 생략하면 기본 어댑터로 생성한다. */
  controller?: LiveActivityController;
  /** 시험 주입용 멤버 id. 생략하면 `useSession()`에서 읽는다. */
  memberId?: string;
  /** 시험 주입용 워크스페이스 id. 생략하면 `useSession()`에서 읽는다. */
  workspaceId?: string;
  /** 시험 주입용 내 활성 작업 id 집합(주입 시 서버 `scope=mine` 조회 생략). */
  myActiveRunIds?: ReadonlySet<string>;
  /** 시험 주입용 일반 알림 권한(주입 시 OS 권한 읽기 생략). */
  notificationPermission?: PushPermissionView;
  /** 시험 주입용 설정 열기 동작. */
  openSettings?: () => void;
  /** 시험 주입용 현재 시각. */
  now?: () => number;
}

function LiveActivityProviderInner({
  children,
  controller: injectedController,
  memberId,
  workspaceId,
  myActiveRunIds: injectedMyActiveRunIds,
  notificationPermission,
  recheckNotificationPermission,
  openSettings = openSystemSettings,
  now = () => Date.now(),
}: LiveActivityProviderProps & {
  memberId: string;
  workspaceId: string;
  notificationPermission: PushPermissionView;
  recheckNotificationPermission?: () => void;
}): React.JSX.Element {
  const ownedController = useMemo(
    () =>
      injectedController ??
      createLiveActivityController({
        adapter: createDefaultLiveActivityAdapter(),
        memberId,
        now,
      }),
    [injectedController, memberId, now],
  );

  useEffect(() => {
    if (injectedController !== undefined) return undefined;
    return () => {
      ownedController.dispose();
    };
  }, [injectedController, ownedController]);

  const snapshot = useSyncExternalStore(
    ownedController.subscribe,
    ownedController.getSnapshot,
    ownedController.getSnapshot,
  );

  const myRunsQuery = useMyActiveRunIdsQuery(
    workspaceId,
    injectedMyActiveRunIds === undefined && snapshot.supported,
  );
  const myActiveRunIds = injectedMyActiveRunIds ?? myRunsQuery.runIds;

  const refreshStatus = useCallback(() => {
    ownedController.refreshAvailability();
    void ownedController.sync();
    recheckNotificationPermission?.();
    if (injectedMyActiveRunIds === undefined) {
      myRunsQuery.refetch();
    }
  }, [
    ownedController,
    recheckNotificationPermission,
    injectedMyActiveRunIds,
    myRunsQuery,
  ]);

  // 앱이 설정에서 복귀(active)할 때 실시간 현황·일반 알림·현재 활동·내 활성 작업을 다시 읽는다.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', next => {
      if (next !== 'active') return;
      refreshStatus();
    });
    return () => {
      subscription.remove();
    };
  }, [refreshStatus]);

  const system = useMemo<LiveActivitySystemStatus>(
    () => ({
      supported: snapshot.supported,
      activitiesEnabled: snapshot.activitiesEnabled,
      notificationPermission,
    }),
    [snapshot.supported, snapshot.activitiesEnabled, notificationPermission],
  );

  const value = useMemo<LiveActivityContextValue>(
    () => ({
      snapshot,
      system,
      workspaceId,
      myMemberId: memberId,
      myActiveRunIds,
      now,
      start: ownedController.start,
      stop: ownedController.stop,
      openSettings,
      refreshStatus,
    }),
    [
      snapshot,
      system,
      workspaceId,
      memberId,
      myActiveRunIds,
      now,
      ownedController,
      openSettings,
      refreshStatus,
    ],
  );

  return (
    <LiveActivityContext.Provider value={value}>
      {children}
    </LiveActivityContext.Provider>
  );
}

function OsPermissionLiveActivityProvider(
  props: LiveActivityProviderProps & {
    memberId: string;
    workspaceId: string;
  },
): React.JSX.Element {
  const pushPermission = usePushPermissionState();
  return (
    <LiveActivityProviderInner
      {...props}
      notificationPermission={pushPermission.permission}
      recheckNotificationPermission={pushPermission.recheck}
    />
  );
}

/**
 * `AppShell`에서 마운트할 때는 `useSession()`의 멤버·워크스페이스를 쓰고,
 * 시험에서 `memberId`·`workspaceId`를 직접 넘기면 세션 프로바이더 없이도 마운트할 수 있다.
 */
export function LiveActivityProvider(
  props: LiveActivityProviderProps,
): React.JSX.Element {
  if (props.memberId !== undefined && props.workspaceId !== undefined) {
    if (props.notificationPermission !== undefined) {
      return (
        <LiveActivityProviderInner
          {...props}
          memberId={props.memberId}
          workspaceId={props.workspaceId}
          notificationPermission={props.notificationPermission}
        />
      );
    }
    return (
      <OsPermissionLiveActivityProvider
        {...props}
        memberId={props.memberId}
        workspaceId={props.workspaceId}
      />
    );
  }
  return <SessionBoundLiveActivityProvider {...props} />;
}

function SessionBoundLiveActivityProvider(
  props: LiveActivityProviderProps,
): React.JSX.Element {
  const {workspaceId, member} = useSession();
  const resolvedMemberId = props.memberId ?? member.id;
  const resolvedWorkspaceId = props.workspaceId ?? workspaceId;
  if (props.notificationPermission !== undefined) {
    return (
      <LiveActivityProviderInner
        {...props}
        memberId={resolvedMemberId}
        workspaceId={resolvedWorkspaceId}
        notificationPermission={props.notificationPermission}
      />
    );
  }
  return (
    <OsPermissionLiveActivityProvider
      {...props}
      memberId={resolvedMemberId}
      workspaceId={resolvedWorkspaceId}
    />
  );
}

import {dismissTemporarySurfaces} from '@momo/core/features/notifications/entryDismiss';
import {channelLabel, memberFor} from '@momo/core/features/workspace/directory';
import {
  fetchAgentRunDetail,
  fetchAgentRunProgress,
  fetchAllActiveAgentRuns,
  fetchApprovals,
  listChannels,
} from '@momo/core/lib/api';
import {onlineManager} from '@tanstack/react-query';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {AccessibilityInfo, AppState, Linking} from 'react-native';

import {useInvalidateApprovals} from '../features/inbox/useInbox';
import {useDirectory} from '../features/workspace/queries';
import {useFormatMessage} from '../i18n/useFormatMessage';
import type {NavAction, OpenConversation, Tab} from '../nav/state';
import {
  usePushPermissionState,
  type PushPermissionView,
} from '../push/permissionStatus';
import {registeredPushDeviceId} from '../push/registration';
import {notificationLandingCopy} from '../push/tapArrival';
import {useGuardedCachedQuery} from '../query/useGuardedCachedQuery';
import {useSession} from '../session/useSession';
import {getLiveActivity} from './api';
import {
  createDefaultLiveActivityAdapter,
  createLifecycleLiveActivityAdapter,
  createLiveActivityController,
  hasDefaultLiveActivityAdapterFactory,
  LiveActivityController,
  type LiveActivityActionResult,
  type LiveActivityEntryController,
  type LiveActivitySnapshot,
} from './controller';
import {
  consumePendingLiveActivityDeepLink,
  getPendingLiveActivityDeepLink,
  subscribeLiveActivityDeepLink,
} from './linkInbox';
import type {
  ActiveLiveActivity,
  LiveActivitySystemStatus,
  LiveActivityTarget,
} from './model';
import {
  createDefaultNativeTapDeps,
  createDefaultTapLookup,
  resolveLiveActivityTap,
} from './tapResolver';

// =============================================================================
// 잠금 화면 따라보기 컨텍스트 + 탭 라우팅 (#7524 LA-P2 + #7525 LA-P3).
//
// - AppShell 안에 한 번 마운트되어 LA-P2 생명주기 동기화(ActivityKit + 서버 등록/대조)와
//   LA-P3 입구 상태(작업 기록 시트 · 「일하는 에이전트」 시트 공유 상태, 첫 안내 완료,
//   iOS 실시간 현황 설정, 일반 알림 권한, 내 활성 작업 목록)를 하나의 경계로 묶는다.
// - 설정에서 복귀(AppState -> active) 및 네트워크 재연결(onlineManager) 시 상태를 다시 읽고
//   대조한다. 앱에서 시스템 질문 팝업을 흉내 내거나 자동으로 띄우지 않는다.
// - `useLiveActivityTapRouting()`은 `oort://live-activity?k=` 불투명 키 탭을 서버 실시간
//   권한 재확인(AC3·AC4)을 거쳐 대화·승인·작업 기록으로 라우팅한다.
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
  readonly reconcileNow: () => Promise<void>;
}

const EMPTY_SET: ReadonlySet<string> = new Set();

const UNSUPPORTED_SNAPSHOT: LiveActivitySnapshot = {
  supported: false,
  activitiesEnabled: false,
  serverSupported: false,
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
    serverSupported: false,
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
  reconcileNow: async () => {},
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
  const query = useGuardedCachedQuery({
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

  const queryRefetch = query.refetch;
  const refetch = useCallback(() => {
    if (enabled && workspaceId !== '') {
      void queryRefetch();
    }
  }, [enabled, workspaceId, queryRefetch]);

  return {runIds, refetch};
}

export interface LiveActivityProviderProps {
  children: React.ReactNode;
  /** 시험 주입용 제어기. 생략하면 LA-P2 생명주기 제어기를 연결한 기본 제어기를 생성한다. */
  controller?: LiveActivityEntryController;
  /** 시험 주입용 멤버 id. 생략하면 `useSession()`에서 읽는다. */
  memberId?: string;
  /** 시험 주입용 워크스페이스 id. 생략하면 `useSession()`에서 읽는다. */
  workspaceId?: string;
  /** 시험 주입용 내 활성 작업 id 집합(주입하면 원격 조회를 생략한다). */
  myActiveRunIds?: ReadonlySet<string>;
  /** 시험 주입용 일반 알림 권한(주입하면 OS 권한 조회를 생략한다). */
  notificationPermission?: PushPermissionView;
  /** 시험 주입용 설정 열기 핸들러. */
  openSettings?: () => void;
  /** 시험 주입용 시계. */
  now?: () => number;
}

const DEFAULT_NOW = () => Date.now();

function LiveActivityProviderInner({
  children,
  controller: injectedController,
  memberId,
  workspaceId,
  myActiveRunIds: injectedMyActiveRunIds,
  notificationPermission,
  recheckNotificationPermission,
  openSettings = openSystemSettings,
  now = DEFAULT_NOW,
}: LiveActivityProviderProps & {
  memberId: string;
  workspaceId: string;
  notificationPermission: PushPermissionView;
  recheckNotificationPermission?: () => void;
}): React.JSX.Element {
  const ownedBundle = useMemo<{
    readonly controller: LiveActivityEntryController;
    readonly lifecycle: LiveActivityController | null;
  }>(() => {
    if (injectedController !== undefined) {
      return {controller: injectedController, lifecycle: null};
    }
    if (hasDefaultLiveActivityAdapterFactory()) {
      return {
        controller: createLiveActivityController({
          adapter: createDefaultLiveActivityAdapter(),
          memberId,
          now,
        }),
        lifecycle: null,
      };
    }
    const lifecycle = new LiveActivityController(
      {workspaceId, memberId},
      {isOnline: () => onlineManager.isOnline(), now},
    );
    const initialBinding = lifecycle.getSnapshot().active;
    const initialActive: ActiveLiveActivity | null = initialBinding
      ? {
          activityId: initialBinding.activityId,
          workspaceId: initialBinding.workspaceId,
          channelId: initialBinding.channelId,
          runId: initialBinding.runId,
          startedAtMs: initialBinding.selectedAtMs,
          expiresAtMs: initialBinding.expiresAtMs,
        }
      : null;
    const adapter = createLifecycleLiveActivityAdapter(lifecycle, {
      memberId,
      now,
    });
    const controller = createLiveActivityController({
      adapter,
      memberId,
      now,
      initialActive,
    });
    return {controller, lifecycle};
  }, [injectedController, workspaceId, memberId, now]);

  const {controller: ownedController, lifecycle} = ownedBundle;

  useEffect(() => {
    if (injectedController !== undefined) return undefined;
    if (lifecycle !== null) {
      lifecycle.attach();
      void ownedController.sync();
    }
    const netUnsub =
      lifecycle !== null
        ? onlineManager.subscribe(online => {
            if (online) {
              void ownedController.sync();
            }
          })
        : null;
    return () => {
      netUnsub?.();
      ownedController.dispose();
      lifecycle?.dispose();
    };
  }, [injectedController, lifecycle, ownedController]);

  const snapshot = useSyncExternalStore(
    ownedController.subscribe,
    ownedController.getSnapshot,
    ownedController.getSnapshot,
  );

  const myRunsQuery = useMyActiveRunIdsQuery(
    workspaceId,
    injectedMyActiveRunIds === undefined &&
      snapshot.supported &&
      (snapshot.serverSupported || snapshot.active !== null),
  );
  const myActiveRunIds = injectedMyActiveRunIds ?? myRunsQuery.runIds;
  const refetchMyRuns = myRunsQuery.refetch;

  const refreshStatus = useCallback(() => {
    ownedController.refreshAvailability();
    void ownedController.sync();
    recheckNotificationPermission?.();
    if (injectedMyActiveRunIds === undefined) {
      refetchMyRuns();
    }
  }, [
    ownedController,
    recheckNotificationPermission,
    injectedMyActiveRunIds,
    refetchMyRuns,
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
      serverSupported: snapshot.serverSupported,
      notificationPermission,
    }),
    [
      snapshot.supported,
      snapshot.activitiesEnabled,
      snapshot.serverSupported,
      notificationPermission,
    ],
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
      reconcileNow: ownedController.sync,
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
export function LiveActivityProvider({
  memberId,
  workspaceId,
  notificationPermission,
  ...rest
}: LiveActivityProviderProps): React.JSX.Element {
  if (memberId !== undefined && workspaceId !== undefined) {
    if (notificationPermission !== undefined) {
      return (
        <LiveActivityProviderInner
          {...rest}
          memberId={memberId}
          workspaceId={workspaceId}
          notificationPermission={notificationPermission}
        />
      );
    }
    return (
      <OsPermissionLiveActivityProvider
        {...rest}
        memberId={memberId}
        workspaceId={workspaceId}
      />
    );
  }
  return (
    <SessionBoundLiveActivityProvider
      {...rest}
      memberId={memberId}
      workspaceId={workspaceId}
      notificationPermission={notificationPermission}
    />
  );
}

export default LiveActivityProvider;

function SessionBoundLiveActivityProvider({
  memberId,
  workspaceId: providedWorkspaceId,
  notificationPermission,
  ...rest
}: LiveActivityProviderProps): React.JSX.Element {
  const {workspaceId, member} = useSession();
  const resolvedMemberId = memberId ?? member.id;
  const resolvedWorkspaceId = providedWorkspaceId ?? workspaceId;
  if (notificationPermission !== undefined) {
    return (
      <LiveActivityProviderInner
        {...rest}
        memberId={resolvedMemberId}
        workspaceId={resolvedWorkspaceId}
        notificationPermission={notificationPermission}
      />
    );
  }
  return (
    <OsPermissionLiveActivityProvider
      {...rest}
      memberId={resolvedMemberId}
      workspaceId={resolvedWorkspaceId}
    />
  );
}

export interface LiveActivityTapRouting {
  readonly notice: string | null;
  readonly dismissNotice: () => void;
}

interface LiveActivityTapNav {
  readonly tab: Tab;
  readonly conversation: OpenConversation | null;
}

export function useLiveActivityTapRouting(
  dispatch: (action: NavAction) => void,
  _nav: LiveActivityTapNav,
): LiveActivityTapRouting {
  const {workspaceId, member} = useSession();
  const roster = useDirectory(workspaceId);
  const invalidateApprovals = useInvalidateApprovals();
  const formatMessage = useFormatMessage();
  const formatMessageRef = useRef(formatMessage);
  formatMessageRef.current = formatMessage;
  const directoryRef = useRef(roster.directory);
  directoryRef.current = roster.directory;

  const [notice, setNotice] = useState<string | null>(null);
  const dismissNotice = useCallback(() => setNotice(null), []);

  const pendingLink = useSyncExternalStore(
    subscribeLiveActivityDeepLink,
    getPendingLiveActivityDeepLink,
    getPendingLiveActivityDeepLink,
  );
  const handledTokenRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const sessionKey = `${workspaceId.toLowerCase()}|${member.id.toLowerCase()}`;
  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const enter = useCallback(
    (action: NavAction) => {
      dismissTemporarySurfaces();
      dispatch(action);
    },
    [dispatch],
  );

  useEffect(() => {
    if (!pendingLink) return;
    if (handledTokenRef.current === pendingLink.token) return;
    const tapToken = pendingLink.token;
    const tapUrl = pendingLink.url;
    const startedSessionKey = sessionKeyRef.current;
    handledTokenRef.current = tapToken;
    consumePendingLiveActivityDeepLink(tapToken);

    const viewerRole = memberFor(directoryRef.current, member.id)?.role;

    void resolveLiveActivityTap(
      tapUrl,
      {
        workspaceId,
        memberId: member.id,
        ...(viewerRole ? {memberRole: viewerRole} : {}),
      },
      {
        lookupLink: createDefaultTapLookup(),
        ...createDefaultNativeTapDeps(),
        getServer: getLiveActivity,
        getRegisteredDeviceId: registeredPushDeviceId,
        fetchChannels: listChannels,
        fetchRunDetail: fetchAgentRunDetail,
        fetchRunProgress: fetchAgentRunProgress,
        fetchPendingApprovals: ws => fetchApprovals(ws, 'pending'),
      },
    ).then(resolution => {
      // Ignore stale completion if unmounted, superseded by a newer tap, or session switched.
      if (
        !mountedRef.current ||
        handledTokenRef.current !== tapToken ||
        sessionKeyRef.current !== startedSessionKey
      ) {
        return;
      }
      if (resolution.kind === 'notice') {
        const sentence = formatMessageRef.current(resolution.key);
        setNotice(sentence);
        enter({type: 'selectTab', tab: 'home'});
        AccessibilityInfo.announceForAccessibility(sentence);
        return;
      }

      setNotice(null);
      const title = channelLabel(
        formatMessageRef.current,
        resolution.channel,
        directoryRef.current,
        member.id,
      );

      if (resolution.kind === 'openApprovalCard') {
        invalidateApprovals();
        const messageId =
          resolution.approval.requestMessageId ??
          resolution.run.triggerMessageId;
        enter({
          type: 'openFromNotification',
          conversation: {
            channelId: resolution.channel.id,
            title,
            ...(messageId
              ? {
                  notification: {
                    messageId,
                    threadRootId: resolution.approval.rootId ?? null,
                    token: tapToken,
                    noticeCopy: notificationLandingCopy(formatMessageRef.current),
                  },
                }
              : {}),
          },
        });
        return;
      }

      // In-progress (or finished with access): open conversation anchored to the
      // run's trigger message AND open the run's work record (`RunLedgerSheet`).
      const triggerMessageId = resolution.run.triggerMessageId;
      enter({
        type: 'openFromNotification',
        conversation: {
          channelId: resolution.channel.id,
          title,
          ...(triggerMessageId
            ? {
                notification: {
                  messageId: triggerMessageId,
                  threadRootId: null,
                  token: tapToken,
                  noticeCopy: notificationLandingCopy(formatMessageRef.current),
                },
              }
            : {}),
          ...(resolution.progress
            ? {
                liveActivityRun: {
                  runId: resolution.run.id,
                  progress: resolution.progress,
                  token: tapToken,
                },
              }
            : {}),
        },
      });
    });
  }, [pendingLink, workspaceId, member.id, enter, invalidateApprovals]);

  return {notice, dismissNotice};
}

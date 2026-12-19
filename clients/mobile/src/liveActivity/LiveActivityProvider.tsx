import {dismissTemporarySurfaces} from '@momo/core/features/notifications/entryDismiss';
import {channelLabel, memberFor} from '@momo/core/features/workspace/directory';
import {
  fetchAgentRunDetail,
  fetchAgentRunProgress,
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
import {AccessibilityInfo, AppState} from 'react-native';

import {useInvalidateApprovals} from '../features/inbox/useInbox';
import {useDirectory} from '../features/workspace/queries';
import {useFormatMessage} from '../i18n/useFormatMessage';
import type {NavAction, OpenConversation, Tab} from '../nav/state';
import {notificationLandingCopy} from '../push/tapArrival';
import {registeredPushDeviceId} from '../push/registration';
import {useSession} from '../session/useSession';
import {getLiveActivity} from './api';
import {
  LiveActivityController,
  type LiveActivityViewState,
  type StartLiveActivityResult,
  type StartLiveActivityTarget,
} from './controller';
import {
  consumePendingLiveActivityDeepLink,
  getPendingLiveActivityDeepLink,
  subscribeLiveActivityDeepLink,
} from './linkInbox';
import {
  createDefaultNativeTapDeps,
  createDefaultTapLookup,
  resolveLiveActivityTap,
} from './tapResolver';

// =============================================================================
// LA-P2 (#7524) React Provider & tap-routing hook.
//
// Mounted inside `SessionProvider` (and alongside `PushProvider`) in `AppShell`.
// - `useLiveActivity()` is the shared start / stop / reconcile / status surface
//   that LA-P3 (#7525) consumes directly.
// - `useLiveActivityTapRouting()` handles cold and warm `oort://live-activity?k=`
//   taps with live server re-verification (AC3 & AC4).
// =============================================================================

export interface LiveActivityContextValue {
  readonly state: LiveActivityViewState;
  readonly startFollowing: (
    target: StartLiveActivityTarget,
  ) => Promise<StartLiveActivityResult>;
  readonly stopFollowing: () => Promise<void>;
  readonly reconcileNow: () => Promise<void>;
}

const IDLE_STATE: LiveActivityViewState = {
  phase: 'idle',
  active: null,
  lastError: null,
  supported: false,
  activitiesEnabled: false,
};

const NOOP_CONTEXT: LiveActivityContextValue = {
  state: IDLE_STATE,
  startFollowing: async () => ({kind: 'rejected', reason: 'unsupported'}),
  stopFollowing: async () => {},
  reconcileNow: async () => {},
};

const LiveActivityContext = createContext<LiveActivityContextValue>(NOOP_CONTEXT);

export function useLiveActivity(): LiveActivityContextValue {
  return useContext(LiveActivityContext);
}

export default function LiveActivityProvider({
  children,
}: {
  children: React.ReactNode;
}): React.JSX.Element {
  const {workspaceId, member} = useSession();
  const memberId = member.id;

  const controller = useMemo(
    () =>
      new LiveActivityController(
        {workspaceId, memberId},
        {isOnline: () => onlineManager.isOnline()},
      ),
    [workspaceId, memberId],
  );

  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );

  useEffect(() => {
    controller.attach();
    void controller.reconcileNow();

    const appSub = AppState.addEventListener('change', next => {
      if (next === 'active') {
        void controller.reconcileNow();
      }
    });

    const netUnsub = onlineManager.subscribe(online => {
      if (online) {
        void controller.reconcileNow();
      }
    });

    return () => {
      appSub.remove();
      netUnsub();
      controller.dispose();
    };
  }, [controller]);

  const value = useMemo<LiveActivityContextValue>(
    () => ({
      state,
      startFollowing: target => controller.startFollowing(target),
      stopFollowing: () => controller.stopFollowing(),
      reconcileNow: () => controller.reconcileNow(),
    }),
    [controller, state],
  );

  return (
    <LiveActivityContext.Provider value={value}>
      {children}
    </LiveActivityContext.Provider>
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

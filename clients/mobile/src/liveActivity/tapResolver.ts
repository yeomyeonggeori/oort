import type {PlainMessageKey} from '@momo/core/i18n/keys';
import {
  ApiError,
  uuidEq,
  type AgentRun,
  type AgentRunProgress,
  type Approval,
  type Channel,
} from '@momo/core/lib/api';
import {runBundleCanDecide} from '@momo/core/features/timeline/requestBundle';

import {openableChannel} from '../push/tapArrival';
import {
  getLiveActivity,
  type GetLiveActivityOutcome,
} from './api';
import {
  lookupOpaqueLinkRecord,
  parseLiveActivityDeepLink,
  type OpaqueLinkRecord,
} from './bindings';
import {
  endNativeLiveActivity,
  getNativeActiveLiveActivities,
  type LiveActivityNativeSnapshot,
} from './native';

// =============================================================================
// LA-P2 (#7524, AC3 & AC4) Live Activity tap re-verification & destination
// resolver.
//
// Invariants:
// 1. Entry accepts ONLY an opaque link key (`oort://live-activity?k=<key>`).
//    Raw workspace/channel/run/approval IDs in URLs are rejected.
// 2. Account & workspace isolation: if the opaque key belongs to another
//    account or workspace (or none), NEVER auto-switch accounts/workspaces and
//    NEVER show previous content — emit ONLY the notice.
// 3. Always re-verifies session, workspace, channel access, and run access LIVE
//    against the server.
// 4. In progress -> open conversation + run work record (`RunLedgerSheet`).
// 5. Awaiting approval -> re-read pending approval & decision right LIVE:
//    - Pending + can decide -> open in-app approval card (0 lock-screen decisions).
//    - Already decided -> emit ONLY the already-decided notice.
//    - No decision permission -> emit ONLY the no-permission notice.
// =============================================================================

export const LIVE_ACTIVITY_TAP_KEYS = {
  unavailable: 'notifications.liveActivity.unavailable',
  wrongAccount: 'notifications.liveActivity.wrongAccount',
  noAccess: 'notifications.liveActivity.noAccess',
  alreadyDecided: 'notifications.liveActivity.alreadyDecided',
  noApprovalPermission: 'notifications.liveActivity.noApprovalPermission',
  sessionRequired: 'notifications.liveActivity.sessionRequired',
} as const satisfies Record<string, PlainMessageKey>;

export type LiveActivityTapNoticeKey =
  (typeof LIVE_ACTIVITY_TAP_KEYS)[keyof typeof LIVE_ACTIVITY_TAP_KEYS];

export type LiveActivityTapResolution =
  | {
      readonly kind: 'openConversationAndRun';
      readonly channel: Channel;
      readonly run: AgentRun;
      readonly progress: AgentRunProgress | null;
    }
  | {
      readonly kind: 'openApprovalCard';
      readonly channel: Channel;
      readonly run: AgentRun;
      readonly approval: Approval;
      readonly progress: AgentRunProgress | null;
    }
  | {
      readonly kind: 'notice';
      readonly key: LiveActivityTapNoticeKey;
    };

export interface LiveActivityTapSession {
  readonly workspaceId: string;
  readonly memberId: string;
  readonly memberRole?: string;
}

export interface LiveActivityTapResolverDeps {
  readonly lookupLink: (linkKey: string) => OpaqueLinkRecord | null;
  readonly getNativeActive: () => Promise<LiveActivityNativeSnapshot[]>;
  readonly endNative: typeof endNativeLiveActivity;
  readonly getServer?: (
    workspaceId: string,
    deviceId: string,
  ) => Promise<GetLiveActivityOutcome>;
  readonly getRegisteredDeviceId?: () => string | null;
  readonly now?: () => number;
  readonly fetchChannels: (workspaceId: string) => Promise<Channel[]>;
  readonly fetchRunDetail: (workspaceId: string, runId: string) => Promise<AgentRun>;
  readonly fetchRunProgress: (
    workspaceId: string,
    channelId: string,
  ) => Promise<AgentRunProgress[]>;
  readonly fetchPendingApprovals: (workspaceId: string) => Promise<Approval[]>;
}

function canMemberDecidePendingApproval(
  approval: Approval,
  progress: AgentRunProgress | null,
  memberRole: string | undefined,
): boolean {
  // Server-computed per-viewer decision right on the run progress bundle is
  // authoritative whenever present (works even on cold launch before roster loads).
  const serverCanDecide = progress
    ? runBundleCanDecide(progress, approval.id)
    : undefined;
  if (serverCanDecide === false) {
    return false;
  }
  if (serverCanDecide === true) {
    return true;
  }
  // Older server without `progress.bundle.canDecide`: fail-closed on workspace_action.
  if (approval.actionType === 'workspace_action') {
    return memberRole === 'owner' || memberRole === 'admin';
  }
  return true;
}

function fallbackProgressFromRun(run: AgentRun): AgentRunProgress {
  return {
    id: run.id,
    channelId: run.channelId,
    agentMemberId: run.agentMemberId,
    ...(run.triggerMessageId ? {triggerMessageId: run.triggerMessageId} : {}),
    status: run.status,
    phase: run.status,
    leaseState: 'none',
    stepCount: run.stepCount,
    ahead: [],
    createdAtMs: run.createdAtMs,
    updatedAtMs: run.updatedAtMs,
    ...(run.startedAtMs !== undefined ? {startedAtMs: run.startedAtMs} : {}),
    ...(run.finishedAtMs !== undefined ? {finishedAtMs: run.finishedAtMs} : {}),
  };
}

export async function resolveLiveActivityTap(
  url: string,
  session: LiveActivityTapSession | null,
  deps: LiveActivityTapResolverDeps,
): Promise<LiveActivityTapResolution> {
  const linkKey = parseLiveActivityDeepLink(url);
  if (!linkKey) {
    return {kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.unavailable};
  }

  if (!session) {
    return {kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.sessionRequired};
  }

  const currentWs = session.workspaceId.toLowerCase();
  const currentMember = session.memberId.toLowerCase();

  // 1. Resolve opaque link key locally (MMKV index first, then native attributes fallback).
  let record = deps.lookupLink(linkKey);
  let nativeMatch: LiveActivityNativeSnapshot | null = null;
  try {
    const activeList = await deps.getNativeActive();
    nativeMatch = activeList.find(item => item.linkKey === linkKey) ?? null;
  } catch {
    nativeMatch = null;
  }

  if (!record && nativeMatch) {
    // Fail-closed: if the local per-account binding index has no entry (for example
    // after sign-out wiped MMKV while a native activity lingered), NEVER assume the
    // lingering native activity belongs to the current member — verify workspace AND
    // live server ownership (`GET .../live-activity`, scoped to caller) first!
    if (!uuidEq(nativeMatch.workspaceId, currentWs)) {
      await deps.endNative(
        nativeMatch.activityId,
        {status: 'ended', selectedAt: 0, lastConfirmedAt: 0},
        'immediate',
      );
      return {kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.wrongAccount};
    }

    const deviceId = deps.getRegisteredDeviceId?.() ?? null;
    const serverFetch = deps.getServer ?? getLiveActivity;
    if (!deviceId) {
      await deps.endNative(
        nativeMatch.activityId,
        {status: 'ended', selectedAt: 0, lastConfirmedAt: 0},
        'immediate',
      );
      return {kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.wrongAccount};
    }

    const serverOutcome = await serverFetch(currentWs, deviceId);
    if (serverOutcome.kind === 'unreachable') {
      return {kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.unavailable};
    }
    if (
      serverOutcome.kind !== 'ok' ||
      !serverOutcome.liveActivity ||
      serverOutcome.liveActivity.activityId !== nativeMatch.activityId ||
      !uuidEq(serverOutcome.liveActivity.runId, nativeMatch.runId)
    ) {
      await deps.endNative(
        nativeMatch.activityId,
        {status: 'ended', selectedAt: 0, lastConfirmedAt: 0},
        'immediate',
      );
      return {kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.wrongAccount};
    }

    record = {
      linkKey,
      workspaceId: nativeMatch.workspaceId.toLowerCase(),
      memberId: currentMember,
      channelId: nativeMatch.channelId.toLowerCase(),
      runId: nativeMatch.runId.toLowerCase(),
      activityId: nativeMatch.activityId,
      lastKnownStatus: serverOutcome.liveActivity.status,
      createdAtMs: serverOutcome.liveActivity.selectedAtMs,
    };
  }

  if (!record) {
    return {kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.unavailable};
  }

  // 2. Enforce strict account & workspace boundary: NEVER auto-switch, NEVER leak previous content.
  if (
    !uuidEq(record.workspaceId, currentWs) ||
    !uuidEq(record.memberId, currentMember)
  ) {
    if (nativeMatch) {
      await deps.endNative(
        nativeMatch.activityId,
        {status: 'ended', selectedAt: 0, lastConfirmedAt: 0},
        'immediate',
      );
    }
    return {kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.wrongAccount};
  }

  const endStaleLocal = async () => {
    await deps.endNative(
      record.activityId,
      {status: 'ended', selectedAt: 0, lastConfirmedAt: 0},
      'immediate',
    );
  };

  // 3. Re-verify session, workspace, channel membership, and run access LIVE against the server.
  let run: AgentRun;
  let channels: Channel[];
  try {
    [run, channels] = await Promise.all([
      deps.fetchRunDetail(currentWs, record.runId),
      deps.fetchChannels(currentWs),
    ]);
  } catch (cause) {
    if (cause instanceof ApiError) {
      if (cause.status === 401) {
        await endStaleLocal();
        return {kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.sessionRequired};
      }
      if (cause.status === 403 || cause.status === 404) {
        await endStaleLocal();
        return {kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.noAccess};
      }
    }
    return {kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.unavailable};
  }

  // Verify the server-returned run belongs to this workspace and an accessible, unarchived channel.
  if (!uuidEq(run.workspaceId, currentWs)) {
    await endStaleLocal();
    return {kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.wrongAccount};
  }
  const channel = openableChannel(channels, run.channelId);
  if (!channel) {
    await endStaleLocal();
    return {kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.noAccess};
  }

  // Fetch live run progress (best-effort) so both RunLedgerSheet and approval `canDecide`
  // reflect the current server state.
  let progress: AgentRunProgress | null = null;
  try {
    const rows = await deps.fetchRunProgress(currentWs, channel.id);
    progress = rows.find(row => uuidEq(row.id, run.id)) ?? null;
  } catch {
    progress = null;
  }

  const tappedFromApproval =
    nativeMatch?.status === 'awaiting_approval' ||
    record.lastKnownStatus === 'awaiting_approval';

  // 4. Approval re-verification branch (AC3 & AC4): always re-read pending approvals +
  //    decision right live; NEVER decide from lock screen.
  if (run.status === 'awaiting_approval') {
    let pendingApprovals: Approval[];
    try {
      pendingApprovals = await deps.fetchPendingApprovals(currentWs);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) {
        return {kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.sessionRequired};
      }
      if (cause instanceof ApiError && cause.status === 403) {
        return {kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.noApprovalPermission};
      }
      return {kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.unavailable};
    }

    const nowMs = (deps.now ?? Date.now)();
    const matchingPending =
      pendingApprovals.find(
        approval =>
          uuidEq(approval.runId, run.id) &&
          approval.status === 'pending' &&
          (approval.expiresAtMs === undefined || approval.expiresAtMs > nowMs),
      ) ?? null;

    if (!matchingPending) {
      // No pending approval remains for this run -> already decided/settled/expired.
      return {kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.alreadyDecided};
    }

    if (
      progress?.bundle &&
      uuidEq(progress.bundle.approvalId, matchingPending.id) &&
      progress.bundle.status !== 'pending'
    ) {
      return {kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.alreadyDecided};
    }

    if (
      !canMemberDecidePendingApproval(
        matchingPending,
        progress,
        session.memberRole,
      )
    ) {
      return {kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.noApprovalPermission};
    }

    return {
      kind: 'openApprovalCard',
      channel,
      run,
      approval: matchingPending,
      progress: progress ?? fallbackProgressFromRun(run),
    };
  }

  // User tapped an approval Live Activity, but the server says the run is no longer
  // awaiting approval -> show ONLY the already-decided notice (AC4).
  if (tappedFromApproval) {
    return {kind: 'notice', key: LIVE_ACTIVITY_TAP_KEYS.alreadyDecided};
  }

  // 5. In-progress (or normally finished with access) -> open conversation + work record.
  return {
    kind: 'openConversationAndRun',
    channel,
    run,
    progress: progress ?? fallbackProgressFromRun(run),
  };
}

export function createDefaultTapLookup(): (linkKey: string) => OpaqueLinkRecord | null {
  return lookupOpaqueLinkRecord;
}

export function createDefaultNativeTapDeps(): Pick<
  LiveActivityTapResolverDeps,
  'getNativeActive' | 'endNative'
> {
  return {
    getNativeActive: getNativeActiveLiveActivities,
    endNative: endNativeLiveActivity,
  };
}

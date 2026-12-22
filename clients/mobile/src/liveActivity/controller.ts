import {
  fetchAgentRunDetail,
  uuidEq,
  type AgentRun,
  type AgentRunStatus,
} from '@momo/core/lib/api';

import {apnsEnvironment, type ApnsEnvironment} from '../push/native';
import {pushDeviceId, registeredPushDeviceId} from '../push/registration';
import {NON_SECRET_KEYS, nonSecretStore} from '../storage/kv';
import {
  deleteLiveActivity,
  deleteLiveActivityWithToken,
  getLiveActivity,
  LIVE_ACTIVITY_APNS_TOPIC,
  putLiveActivity,
  type DeleteLiveActivityOutcome,
  type GetLiveActivityOutcome,
  type LiveActivityServerDto,
  type LiveActivityServerErrorCode,
  type PutLiveActivityOutcome,
} from './api';
import {
  clearLiveActivityBindings,
  createOpaqueLinkKey,
  LIVE_ACTIVITY_MAX_TTL_MS,
  readLiveActivityBindings,
  writeLiveActivityBindings,
  type ActiveLiveActivityBinding,
  type LiveActivityPersistedState,
  type OpaqueLinkRecord,
  type PendingServerDelete,
} from './bindings';
import {
  LIVE_ACTIVITY_MAX_DURATION_MS,
  type ActiveLiveActivity,
  type LiveActivityAdapter,
  type LiveActivityEndReason,
  type LiveActivityErrorKind,
  type LiveActivityExternalEndEvent,
  type LiveActivityTarget,
} from './model';
import {
  areLiveActivitiesEnabled,
  attachNativeLiveActivityObservers,
  endAllNativeLiveActivitiesImmediate,
  endNativeLiveActivity,
  getNativeActiveLiveActivities,
  isLiveActivitySupported,
  LIVE_ACTIVITY_FALLBACK_LOGO_KEY,
  startNativeLiveActivity,
  subscribeNativeLiveActivityPushToken,
  subscribeNativeLiveActivityState,
  updateNativeLiveActivity,
  type LiveActivityDismissalPolicy,
  type LiveActivityNativeSnapshot,
  type LiveActivityPushTokenEvent,
  type LiveActivityStateEvent,
  type LiveActivityStatus,
  type NativeEventSubscription,
} from './native';

// =============================================================================
// LA-P2 (#7524) + LA-P3 (#7525) Live Activity lifecycle & entry controllers.
//
// - `LiveActivityController` (LA-P2): ActivityKit + server REST lifecycle,
//   opaque link keys, push-token rotation, foreground/reconnect reconcile,
//   and sign-out cleanup. Never cancels runs, never auto-restarts, never
//   persists raw `activityPushToken` or names to MMKV.
// - `createLiveActivityController` (LA-P3): shared UI entry state across
//   RunLedgerSheet and ActivityRail (first-use disclosure persistence,
//   double-tap in-flight lock, 8-hour expiry tracking, inline error state).
// - `createLifecycleLiveActivityAdapter`: plugs LA-P2 `LiveActivityController`
//   directly into LA-P3's `LiveActivityAdapter` boundary.
// =============================================================================

export const LIVE_ACTIVITY_STALE_WINDOW_SECS = 300;
export const LIVE_ACTIVITY_TERMINAL_DISMISS_SECS = 300;

export type LiveActivityLifecyclePhase =
  | 'idle'
  | 'starting'
  | 'active'
  | 'reconciling'
  | 'stopping'
  | 'error';

export type LiveActivityFailureCode =
  | 'unsupported'
  | 'activities_disabled'
  | 'apns_env_missing'
  | 'not_my_run'
  | 'workspace_mismatch'
  | 'run_already_finished'
  | 'native_start_failed'
  | 'unreachable'
  | LiveActivityServerErrorCode;

export interface LiveActivityViewState {
  readonly phase: LiveActivityLifecyclePhase;
  readonly active: ActiveLiveActivityBinding | null;
  readonly lastError: LiveActivityFailureCode | null;
  readonly supported: boolean;
  readonly activitiesEnabled: boolean;
  readonly serverSupported: boolean;
}

export interface StartLiveActivityTarget {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly runId: string;
  /** Caller-verified requester member ID (must match current signed-in member). */
  readonly requesterMemberId: string;
  readonly initialStatus: LiveActivityStatus;
  readonly logoKey?: string;
  readonly canApprove?: boolean;
}

export type StartLiveActivityResult =
  | {readonly kind: 'started'; readonly binding: ActiveLiveActivityBinding}
  | {readonly kind: 'rejected'; readonly reason: LiveActivityFailureCode};

export interface LiveActivitySessionScope {
  readonly workspaceId: string;
  readonly memberId: string;
}

export interface LiveActivityControllerDeps {
  readonly now: () => number;
  readonly isOnline: () => boolean;
  readonly getApnsEnv: () => ApnsEnvironment | null;
  readonly getOrCreateDeviceId: () => string;
  readonly getRegisteredDeviceId: () => string | null;
  readonly createLinkKey: () => string;
  readonly isSupported: () => boolean;
  readonly areActivitiesEnabled: () => boolean;
  readonly startNative: typeof startNativeLiveActivity;
  readonly attachObservers: typeof attachNativeLiveActivityObservers;
  readonly getNativeActive: typeof getNativeActiveLiveActivities;
  readonly updateNative: typeof updateNativeLiveActivity;
  readonly endNative: typeof endNativeLiveActivity;
  readonly endAllNative: typeof endAllNativeLiveActivitiesImmediate;
  readonly subscribePushToken: typeof subscribeNativeLiveActivityPushToken;
  readonly subscribeState: typeof subscribeNativeLiveActivityState;
  readonly putServer: typeof putLiveActivity;
  readonly getServer: typeof getLiveActivity;
  readonly deleteServer: typeof deleteLiveActivity;
  readonly fetchRunDetail: (workspaceId: string, runId: string) => Promise<AgentRun>;
  readonly readStore: () => LiveActivityPersistedState;
  readonly writeStore: (state: LiveActivityPersistedState) => void;
  readonly clearStore: () => void;
}

const DEFAULT_DEPS: LiveActivityControllerDeps = {
  now: Date.now,
  isOnline: () => true,
  getApnsEnv: apnsEnvironment,
  getOrCreateDeviceId: pushDeviceId,
  getRegisteredDeviceId: registeredPushDeviceId,
  createLinkKey: createOpaqueLinkKey,
  isSupported: isLiveActivitySupported,
  areActivitiesEnabled: areLiveActivitiesEnabled,
  startNative: startNativeLiveActivity,
  attachObservers: attachNativeLiveActivityObservers,
  getNativeActive: getNativeActiveLiveActivities,
  updateNative: updateNativeLiveActivity,
  endNative: endNativeLiveActivity,
  endAllNative: endAllNativeLiveActivitiesImmediate,
  subscribePushToken: subscribeNativeLiveActivityPushToken,
  subscribeState: subscribeNativeLiveActivityState,
  putServer: putLiveActivity,
  getServer: getLiveActivity,
  deleteServer: deleteLiveActivity,
  fetchRunDetail: fetchAgentRunDetail,
  readStore: readLiveActivityBindings,
  writeStore: writeLiveActivityBindings,
  clearStore: clearLiveActivityBindings,
};

export function isTerminalLiveActivityStatus(
  status: LiveActivityStatus | AgentRunStatus,
): boolean {
  return (
    status === 'succeeded' ||
    status === 'failed' ||
    status === 'timed_out' ||
    status === 'cancelled' ||
    status === 'ended'
  );
}

function mapRunStatusToLiveActivity(status: AgentRunStatus): LiveActivityStatus {
  switch (status) {
    case 'queued':
    case 'running':
    case 'paused':
    case 'awaiting_approval':
    case 'succeeded':
    case 'failed':
    case 'timed_out':
    case 'cancelled':
      return status;
  }
}

function isHardRevocationCode(
  status: number,
  code: LiveActivityServerErrorCode,
): boolean {
  return (
    status === 401 ||
    status === 403 ||
    status === 404 ||
    code === 'token_revoked' ||
    code === 'forbidden' ||
    code === 'live_activity_requester_only' ||
    code === 'not_found' ||
    code === 'live_activity_disabled' ||
    code === 'device_platform_not_ios' ||
    code === 'apns_env_mismatch' ||
    code === 'live_activity_token_conflict'
  );
}

export class LiveActivityController {
  private readonly scope: LiveActivitySessionScope;
  private readonly deps: LiveActivityControllerDeps;
  private readonly listeners = new Set<() => void>();
  private state: LiveActivityViewState;
  private disposed = false;
  /** Generation counter to drop stale async completions after replace/stop/dispose. */
  private generation = 0;
  /** In-memory only: latest push token per activityId (never persisted to MMKV). */
  private readonly memoryTokens = new Map<string, string>();
  /** In-memory set of locally ended/replaced activity IDs so late tokens are ignored. */
  private readonly endedActivityIds = new Set<string>();
  private tokenSub: NativeEventSubscription | null = null;
  private stateSub: NativeEventSubscription | null = null;
  private reconcileInFlight: Promise<void> | null = null;
  private startInFlight: {
    readonly runId: string;
    readonly promise: Promise<StartLiveActivityResult>;
  } | null = null;

  constructor(
    scope: LiveActivitySessionScope,
    overrides: Partial<LiveActivityControllerDeps> = {},
  ) {
    this.scope = {
      workspaceId: scope.workspaceId.toLowerCase(),
      memberId: scope.memberId.toLowerCase(),
    };
    this.deps = {...DEFAULT_DEPS, ...overrides};

    const persisted = this.deps.readStore();
    const scopedActive =
      persisted.active &&
      uuidEq(persisted.active.workspaceId, this.scope.workspaceId) &&
      uuidEq(persisted.active.memberId, this.scope.memberId)
        ? persisted.active
        : null;

    this.state = {
      phase: scopedActive
        ? scopedActive.registrationState === 'registered'
          ? 'active'
          : 'starting'
        : 'idle',
      active: scopedActive,
      lastError: null,
      supported: this.deps.isSupported(),
      activitiesEnabled: this.deps.areActivitiesEnabled(),
      serverSupported: false,
    };
  }

  getSnapshot = (): LiveActivityViewState => this.state;

  isSupported = (): boolean => this.deps.isSupported();

  areActivitiesEnabled = (): boolean => this.deps.areActivitiesEnabled();

  isServerSupported = (): boolean => this.state.serverSupported;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  private setState(patch: Partial<LiveActivityViewState>): void {
    if (this.disposed) return;
    this.state = {
      ...this.state,
      ...patch,
      supported: this.deps.isSupported(),
      activitiesEnabled: this.deps.areActivitiesEnabled(),
    };
    this.emit();
  }

  private persistActive(
    binding: ActiveLiveActivityBinding | null,
    pendingDelete?: PendingServerDelete | null,
  ): void {
    const current = this.deps.readStore();
    const nextIndex: Record<string, OpaqueLinkRecord> = {...current.linkIndex};
    if (binding) {
      nextIndex[binding.linkKey] = {
        linkKey: binding.linkKey,
        workspaceId: binding.workspaceId,
        memberId: binding.memberId,
        channelId: binding.channelId,
        runId: binding.runId,
        activityId: binding.activityId,
        lastKnownStatus: binding.status,
        createdAtMs: binding.selectedAtMs,
      };
    }
    this.deps.writeStore({
      v: 1,
      active: binding,
      linkIndex: nextIndex,
      pendingDelete:
        pendingDelete !== undefined ? pendingDelete : current.pendingDelete,
    });
  }

  attach(): void {
    if (this.disposed) return;
    this.tokenSub?.remove();
    this.stateSub?.remove();
    this.tokenSub = this.deps.subscribePushToken(event => {
      void this.handlePushTokenEvent(event);
    });
    this.stateSub = this.deps.subscribeState(event => {
      void this.handleActivityStateEvent(event);
    });
  }

  dispose(): void {
    this.disposed = true;
    this.generation += 1;
    this.startInFlight = null;
    this.tokenSub?.remove();
    this.stateSub?.remove();
    this.tokenSub = null;
    this.stateSub = null;
    this.memoryTokens.clear();
    this.listeners.clear();
  }

  /**
   * Starts following ONE selected active run owned by the current member (AC1).
   * Replaces any previously active Live Activity on this phone without cancelling
   * any run.
   */
  async startFollowing(
    target: StartLiveActivityTarget,
  ): Promise<StartLiveActivityResult> {
    if (this.disposed) {
      return {kind: 'rejected', reason: 'unsupported'};
    }
    const normalizedRunId = target.runId.toLowerCase();
    // Deduplicate rapid double-taps for the exact same run (aligns with LA-P3).
    if (this.startInFlight && this.startInFlight.runId === normalizedRunId) {
      return this.startInFlight.promise;
    }
    const run = this.performStartFollowing(target, normalizedRunId).finally(() => {
      if (this.startInFlight?.promise === run) {
        this.startInFlight = null;
      }
    });
    this.startInFlight = {runId: normalizedRunId, promise: run};
    return run;
  }

  private async performStartFollowing(
    target: StartLiveActivityTarget,
    normalizedRunId: string,
  ): Promise<StartLiveActivityResult> {
    if (!this.deps.isSupported()) {
      this.setState({lastError: 'unsupported'});
      return {kind: 'rejected', reason: 'unsupported'};
    }
    if (!this.deps.areActivitiesEnabled()) {
      this.setState({lastError: 'activities_disabled'});
      return {kind: 'rejected', reason: 'activities_disabled'};
    }
    if (!uuidEq(target.workspaceId, this.scope.workspaceId)) {
      this.setState({lastError: 'workspace_mismatch'});
      return {kind: 'rejected', reason: 'workspace_mismatch'};
    }
    if (!uuidEq(target.requesterMemberId, this.scope.memberId)) {
      this.setState({lastError: 'not_my_run'});
      return {kind: 'rejected', reason: 'not_my_run'};
    }
    if (isTerminalLiveActivityStatus(target.initialStatus)) {
      this.setState({lastError: 'run_already_finished'});
      return {kind: 'rejected', reason: 'run_already_finished'};
    }
    const env = this.deps.getApnsEnv();
    if (!env) {
      this.setState({lastError: 'apns_env_missing'});
      return {kind: 'rejected', reason: 'apns_env_missing'};
    }
    if (!this.state.serverSupported) {
      this.setState({lastError: 'live_activity_disabled'});
      return {kind: 'rejected', reason: 'live_activity_disabled'};
    }

    const previous = this.state.active;
    if (previous) {
      this.endedActivityIds.add(previous.activityId);
      this.memoryTokens.delete(previous.activityId);
    }

    const gen = ++this.generation;
    const nowMs = this.deps.now();
    const nowUnix = Math.floor(nowMs / 1000);
    const linkKey = this.deps.createLinkKey();
    const logoKey = target.logoKey ?? LIVE_ACTIVITY_FALLBACK_LOGO_KEY;
    const canApprove = target.canApprove ?? false;

    this.setState({phase: 'starting', lastError: null});

    let snapshot: LiveActivityNativeSnapshot | null;
    try {
      snapshot = await this.deps.startNative({
        workspaceId: this.scope.workspaceId,
        channelId: target.channelId.toLowerCase(),
        runId: normalizedRunId,
        logoKey,
        canApprove,
        linkKey,
        status: target.initialStatus,
        selectedAt: nowUnix,
        lastConfirmedAt: nowUnix,
        staleAtUnix: nowUnix + LIVE_ACTIVITY_STALE_WINDOW_SECS,
      });
    } catch {
      snapshot = null;
    }

    if (this.disposed || gen !== this.generation) {
      if (snapshot) {
        await this.deps.endNative(
          snapshot.activityId,
          {status: 'ended', selectedAt: 0, lastConfirmedAt: 0},
          'immediate',
        );
      }
      return {kind: 'rejected', reason: 'native_start_failed'};
    }

    if (!snapshot) {
      // Never leave a dead "on" binding behind if Swift already ended the previous activity.
      let survivingPrevious: ActiveLiveActivityBinding | null = null;
      if (previous) {
        try {
          const remaining = await this.deps.getNativeActive();
          if (
            remaining.some(
              act =>
                act.activityId === previous.activityId &&
                (act.state === 'active' || act.state === 'stale'),
            )
          ) {
            this.endedActivityIds.delete(previous.activityId);
            survivingPrevious = previous;
          }
        } catch {
          survivingPrevious = null;
        }
      }
      if (!survivingPrevious) {
        this.persistActive(null);
      }
      this.setState({
        phase: survivingPrevious ? 'active' : 'error',
        active: survivingPrevious,
        lastError: 'native_start_failed',
      });
      return {kind: 'rejected', reason: 'native_start_failed'};
    }

    this.endedActivityIds.delete(snapshot.activityId);

    const binding: ActiveLiveActivityBinding = {
      linkKey,
      activityId: snapshot.activityId,
      workspaceId: this.scope.workspaceId,
      memberId: this.scope.memberId,
      channelId: target.channelId.toLowerCase(),
      runId: normalizedRunId,
      logoKey,
      canApprove,
      status: target.initialStatus,
      selectedAtMs: nowMs,
      lastConfirmedAtMs: nowMs,
      expiresAtMs: nowMs + LIVE_ACTIVITY_MAX_TTL_MS,
      registrationState: snapshot.pushTokenHex ? 'registering' : 'awaiting_token',
    };

    // Clear any stale pendingDelete when starting a fresh activity.
    this.persistActive(binding, null);
    this.setState({phase: 'starting', active: binding, lastError: null});

    if (snapshot.pushTokenHex) {
      this.memoryTokens.set(snapshot.activityId, snapshot.pushTokenHex);
      void this.registerTokenWithServer(binding, snapshot.pushTokenHex, gen);
    }

    return {kind: 'started', binding};
  }

  /**
   * Handles a delayed initial token or rotated token from Swift's
   * `activity.pushTokenUpdates` stream (AC1).
   * Strictly ignores tokens from replaced, stopped, or mismatched activities.
   */
  async handlePushTokenEvent(event: LiveActivityPushTokenEvent): Promise<void> {
    if (this.disposed) return;
    if (this.endedActivityIds.has(event.activityId)) return;
    const current = this.state.active;
    if (!current || current.activityId !== event.activityId) return;
    if (!uuidEq(event.workspaceId, this.scope.workspaceId)) return;

    this.memoryTokens.set(event.activityId, event.pushTokenHex);
    await this.registerTokenWithServer(
      current,
      event.pushTokenHex,
      this.generation,
    );
  }

  private async registerTokenWithServer(
    binding: ActiveLiveActivityBinding,
    pushTokenHex: string,
    gen: number,
  ): Promise<void> {
    if (this.disposed || gen !== this.generation) return;
    const env = this.deps.getApnsEnv();
    if (!env) {
      await this.closeLocalOnly(binding.activityId, 'apns_env_missing');
      return;
    }

    if (!this.deps.isOnline()) {
      const pending: ActiveLiveActivityBinding = {
        ...binding,
        registrationState: 'pending_retry',
      };
      this.persistActive(pending);
      this.setState({phase: 'active', active: pending, lastError: 'unreachable'});
      return;
    }

    const deviceId = this.deps.getOrCreateDeviceId();
    const outcome: PutLiveActivityOutcome = await this.deps.putServer({
      workspaceId: this.scope.workspaceId,
      deviceId,
      runId: binding.runId,
      activityId: binding.activityId,
      activityPushToken: pushTokenHex,
      apnsEnv: env,
      apnsTopic: LIVE_ACTIVITY_APNS_TOPIC,
    });

    if (this.disposed || gen !== this.generation) return;
    const latest = this.state.active;
    if (!latest || latest.activityId !== binding.activityId) return;

    if (outcome.kind === 'ok') {
      const dto = outcome.liveActivity;
      const synced: ActiveLiveActivityBinding = {
        ...latest,
        status: dto.status,
        selectedAtMs: dto.selectedAtMs,
        lastConfirmedAtMs: dto.lastConfirmedAtMs,
        expiresAtMs: dto.expiresAtMs,
        tokenSuffix: dto.tokenSuffix,
        registrationState: 'registered',
      };
      this.persistActive(synced);
      this.setState({
        phase: 'active',
        active: synced,
        lastError: null,
        serverSupported: true,
      });
      await this.syncNativeStateFromDto(dto);
      return;
    }

    if (outcome.kind === 'unreachable' || outcome.retryable) {
      const pending: ActiveLiveActivityBinding = {
        ...latest,
        registrationState: 'pending_retry',
      };
      this.persistActive(pending);
      this.setState({
        phase: 'active',
        active: pending,
        lastError: outcome.kind === 'unreachable' ? 'unreachable' : outcome.code,
      });
      return;
    }

    // R6: Run finished before initial token arrived -> fetch terminal status and
    // end locally with 5-minute lock screen keep (or immediate if unreadable).
    if (outcome.code === 'run_already_finished') {
      await this.handleAlreadyFinishedRun(latest);
      return;
    }

    if (isHardRevocationCode(outcome.status, outcome.code)) {
      await this.closeLocalOnly(latest.activityId, outcome.code, false);
      return;
    }

    if (
      outcome.code === 'activity_already_ended' ||
      outcome.code === 'activity_run_mismatch'
    ) {
      await this.closeLocalOnly(latest.activityId, outcome.code);
      return;
    }

    await this.closeLocalOnly(latest.activityId, outcome.code);
  }

  private async handleAlreadyFinishedRun(
    binding: ActiveLiveActivityBinding,
  ): Promise<void> {
    this.endedActivityIds.add(binding.activityId);
    this.memoryTokens.delete(binding.activityId);
    let terminalStatus: LiveActivityStatus | null = null;
    try {
      const detail = await this.deps.fetchRunDetail(
        this.scope.workspaceId,
        binding.runId,
      );
      if (isTerminalLiveActivityStatus(detail.status)) {
        terminalStatus = mapRunStatusToLiveActivity(detail.status);
      }
    } catch {
      terminalStatus = null;
    }

    const nowUnix = Math.floor(this.deps.now() / 1000);
    if (terminalStatus && terminalStatus !== 'ended') {
      await this.deps.endNative(
        binding.activityId,
        {
          status: terminalStatus,
          selectedAt: Math.floor(binding.selectedAtMs / 1000),
          lastConfirmedAt: nowUnix,
        },
        'after_5m',
        nowUnix + LIVE_ACTIVITY_TERMINAL_DISMISS_SECS,
      );
    } else {
      await this.deps.endNative(
        binding.activityId,
        {status: 'ended', selectedAt: 0, lastConfirmedAt: 0},
        'immediate',
      );
    }

    this.persistActive(null);
    this.setState({
      phase: 'idle',
      active: null,
      lastError: 'run_already_finished',
    });
  }

  private async closeLocalOnly(
    activityId: string,
    errorCode: LiveActivityFailureCode | null,
    serverSupported?: boolean,
  ): Promise<void> {
    this.endedActivityIds.add(activityId);
    this.memoryTokens.delete(activityId);
    await this.deps.endNative(
      activityId,
      {status: 'ended', selectedAt: 0, lastConfirmedAt: 0},
      'immediate',
    );
    if (this.state.active?.activityId === activityId) {
      this.persistActive(null);
      this.setState({
        phase: errorCode ? 'error' : 'idle',
        active: null,
        lastError: errorCode,
        ...(serverSupported !== undefined ? {serverSupported} : {}),
      });
    } else if (
      serverSupported !== undefined &&
      this.state.serverSupported !== serverSupported
    ) {
      this.setState({serverSupported});
    }
  }

  /**
   * Handles OS state transitions (`dismissed` via swipe, `ended`, `stale`) (AC2).
   * Never cancels any run and never auto-restarts.
   */
  async handleActivityStateEvent(event: LiveActivityStateEvent): Promise<void> {
    if (this.disposed) return;
    if (event.state === 'stale') {
      const current = this.state.active;
      if (current && current.activityId === event.activityId) {
        const updated: ActiveLiveActivityBinding = {
          ...current,
          status: 'delayed',
        };
        this.persistActive(updated);
        this.setState({active: updated});
      }
      return;
    }

    if (event.state !== 'dismissed' && event.state !== 'ended') {
      return;
    }

    this.endedActivityIds.add(event.activityId);
    this.memoryTokens.delete(event.activityId);

    const wasCurrent = this.state.active?.activityId === event.activityId;
    if (wasCurrent) {
      this.persistActive(null);
      this.setState({phase: 'idle', active: null, lastError: null});
    }

    // Clean up server subscription for this specific activityId (idempotent;
    // safe against race with replacement because server matches `?activityId=`).
    await this.deleteServerOrQueue(event.activityId);
  }

  /**
   * User turns off Live Activity (or permission/withdrawal cleanup) (AC2).
   * Closes locally FIRST (offline-safe), then cleans up server subscription
   * (or queues `pendingDelete` to flush on reconnect/foreground).
   * Never cancels the underlying `agent_run`.
   */
  async stopFollowing(): Promise<void> {
    if (this.disposed) return;
    const current = this.state.active;
    this.generation += 1;

    if (!current) {
      await this.deps.endAllNative();
      this.persistActive(null);
      this.setState({phase: 'idle', active: null, lastError: null});
      return;
    }

    this.endedActivityIds.add(current.activityId);
    this.memoryTokens.delete(current.activityId);
    this.setState({phase: 'stopping', lastError: null});

    // 1. Always close locally FIRST (AC2: "연결이 끊기면 로컬에서 먼저 닫고 복귀 때 대조해요").
    await this.deps.endNative(
      current.activityId,
      {status: 'ended', selectedAt: 0, lastConfirmedAt: 0},
      'immediate',
    );
    this.persistActive(null);
    this.setState({phase: 'idle', active: null, lastError: null});

    // 2. Clean up server subscription or queue pendingDelete if offline/unreachable.
    await this.deleteServerOrQueue(current.activityId);
  }

  private async deleteServerOrQueue(activityId: string): Promise<void> {
    const deviceId = this.deps.getRegisteredDeviceId();
    if (!deviceId) return;

    const pending: PendingServerDelete = {
      workspaceId: this.scope.workspaceId,
      memberId: this.scope.memberId,
      deviceId,
      activityId,
      queuedAtMs: this.deps.now(),
    };

    if (!this.deps.isOnline()) {
      this.persistActive(this.state.active, pending);
      return;
    }

    const outcome: DeleteLiveActivityOutcome = await this.deps.deleteServer(
      this.scope.workspaceId,
      deviceId,
      activityId,
    );

    if (outcome.kind === 'unreachable' || (outcome.kind === 'rejected' && outcome.retryable)) {
      this.persistActive(this.state.active, pending);
      return;
    }

    // `ok` or non-retryable `401`/`403`/`404`/`503`: server subscription is gone or unreachable permanently.
    if (
      outcome.kind === 'rejected' &&
      outcome.code === 'live_activity_disabled' &&
      this.state.serverSupported
    ) {
      this.setState({serverSupported: false});
    }
    const stored = this.deps.readStore();
    if (stored.pendingDelete?.activityId === activityId) {
      this.persistActive(this.state.active, null);
    }
  }

  /**
   * Reconciles device ActivityKit activities against server state (AC1 & AC2).
   * Called on launch, foreground return, reconnect, and after registration failure.
   * Never auto-restarts dismissed/ended/expired activities.
   */
  async reconcileNow(): Promise<void> {
    if (this.disposed) return;
    if (this.reconcileInFlight) {
      return this.reconcileInFlight;
    }
    const run = this.performReconcile().finally(() => {
      if (this.reconcileInFlight === run) {
        this.reconcileInFlight = null;
      }
    });
    this.reconcileInFlight = run;
    return run;
  }

  private async performReconcile(): Promise<void> {
    const stored = this.deps.readStore();
    const nativeSupported = this.deps.isSupported();

    // Zero network requests when Live Activities are unsupported and nothing is persisted
    // (preserves request budgets on simulators/tests/unsupported devices).
    if (!nativeSupported && !stored.active && !stored.pendingDelete) {
      return;
    }

    // Re-attach native observers on launch/foreground so surviving activities continue
    // streaming `pushTokenUpdates` and `activityStateUpdates`.
    const nativeActivities = nativeSupported
      ? await this.deps.attachObservers()
      : await this.deps.getNativeActive();

    if (this.disposed) return;

    // 0. If any local activity belongs to another workspace/member, close it immediately!
    const foreignActivities = nativeActivities.filter(
      act => !uuidEq(act.workspaceId, this.scope.workspaceId),
    );
    for (const foreign of foreignActivities) {
      this.endedActivityIds.add(foreign.activityId);
      await this.deps.endNative(
        foreign.activityId,
        {status: 'ended', selectedAt: 0, lastConfirmedAt: 0},
        'immediate',
      );
    }
    let ownActivities = nativeActivities.filter(
      act =>
        uuidEq(act.workspaceId, this.scope.workspaceId) &&
        (act.state === 'active' || act.state === 'stale'),
    );

    // Cache any synchronous push tokens present on surviving activities.
    for (const act of ownActivities) {
      if (act.pushTokenHex) {
        this.memoryTokens.set(act.activityId, act.pushTokenHex);
      }
    }

    // 1. Check local 8-hour TTL expiration even while offline (AC2: 0 auto-restart).
    const nowMs = this.deps.now();
    if (stored.active && nowMs >= stored.active.expiresAtMs) {
      const expiredId = stored.active.activityId;
      await this.closeLocalOnly(expiredId, null);
      ownActivities = ownActivities.filter(act => act.activityId !== expiredId);
      await this.deleteServerOrQueue(expiredId);
    }

    // 2. If offline, cannot contact server — keep valid local state until reconnect.
    if (!this.deps.isOnline()) {
      return;
    }

    // 3. Flush any pending offline DELETE first.
    if (
      stored.pendingDelete &&
      uuidEq(stored.pendingDelete.workspaceId, this.scope.workspaceId) &&
      uuidEq(stored.pendingDelete.memberId, this.scope.memberId)
    ) {
      const delOutcome = await this.deps.deleteServer(
        this.scope.workspaceId,
        stored.pendingDelete.deviceId,
        stored.pendingDelete.activityId,
      );
      if (
        delOutcome.kind === 'rejected' &&
        delOutcome.code === 'live_activity_disabled' &&
        this.state.serverSupported
      ) {
        this.setState({serverSupported: false});
      }
      if (delOutcome.kind === 'ok' || (delOutcome.kind === 'rejected' && !delOutcome.retryable)) {
        this.persistActive(this.state.active, null);
      }
    }

    const deviceId = this.deps.getRegisteredDeviceId();
    if (!deviceId) {
      if (this.state.serverSupported) {
        this.setState({serverSupported: false});
      }
      // No registered device row yet — if local activity exists with pending_retry,
      // try registering once we have a token; otherwise nothing to query on server.
      const current = this.state.active;
      if (current && current.registrationState === 'pending_retry') {
        const token = this.memoryTokens.get(current.activityId);
        if (token) {
          await this.registerTokenWithServer(current, token, this.generation);
        }
      }
      return;
    }

    // Query server registration to reconcile surviving device activities and clean up
    // server rows after swipe-dismissal, revocation, or expiry (AC1 & AC2).
    const serverOutcome: GetLiveActivityOutcome = await this.deps.getServer(
      this.scope.workspaceId,
      deviceId,
    );

    if (this.disposed) return;

    if (serverOutcome.kind === 'unreachable') {
      return;
    }

    if (serverOutcome.kind === 'rejected') {
      // Offline revocation / permission loss / session dead / feature disabled (R1–R3).
      if (isHardRevocationCode(serverOutcome.status, serverOutcome.code)) {
        await this.endAllLocalAndClear(serverOutcome.code, false);
      }
      return;
    }

    // 서버가 Live Activity 엔드포인트(200 OK)로 응답해야 새 시작·교체를 연다(#7988).
    if (!this.state.serverSupported) {
      this.setState({serverSupported: true});
    }

    const serverDto = serverOutcome.liveActivity;
    const latestStored = this.deps.readStore();
    const localBinding =
      latestStored.active &&
      uuidEq(latestStored.active.workspaceId, this.scope.workspaceId) &&
      uuidEq(latestStored.active.memberId, this.scope.memberId)
        ? latestStored.active
        : null;

    if (serverDto === null) {
      // Server has NO active Live Activity for this device.
      if (
        localBinding &&
        localBinding.registrationState === 'pending_retry' &&
        nowMs < localBinding.expiresAtMs &&
        ownActivities.some(act => act.activityId === localBinding.activityId)
      ) {
        const retryToken = this.memoryTokens.get(localBinding.activityId);
        if (retryToken) {
          await this.registerTokenWithServer(
            localBinding,
            retryToken,
            this.generation,
          );
          return;
        }
      }

      // Otherwise, server ended/revoked/expired it (or R1–R3 offline revocation, or 8h TTL) ->
      // immediately close any lingering local activities and NEVER auto-restart!
      if (ownActivities.length > 0 || localBinding !== null) {
        await this.endAllLocalAndClear(null);
      }
      return;
    }

    // Server HAS an active Live Activity (`serverDto`).
    const matchingNative = ownActivities.find(
      act => act.activityId === serverDto.activityId,
    );

    // End any extra mismatched local activities immediately.
    for (const act of ownActivities) {
      if (act.activityId !== serverDto.activityId) {
        this.endedActivityIds.add(act.activityId);
        await this.deps.endNative(
          act.activityId,
          {status: 'ended', selectedAt: 0, lastConfirmedAt: 0},
          'immediate',
        );
      }
    }

    // If the device no longer has the activity (user swiped it away while app was closed,
    // or OS dismissed after 8h) -> clean up server subscription, NEVER auto-restart!
    if (!matchingNative) {
      await this.deps.deleteServer(
        this.scope.workspaceId,
        deviceId,
        serverDto.activityId,
      );
      if (localBinding) {
        this.persistActive(null);
        this.setState({phase: 'idle', active: null, lastError: null});
      }
      return;
    }

    // If server registration is already past 8h expiry -> end immediately on both sides (0 auto-restart).
    if (nowMs >= serverDto.expiresAtMs) {
      await this.closeLocalOnly(serverDto.activityId, null);
      await this.deps.deleteServer(
        this.scope.workspaceId,
        deviceId,
        serverDto.activityId,
      );
      return;
    }

    // If server status is terminal -> end local activity with 5-minute lock screen window.
    if (isTerminalLiveActivityStatus(serverDto.status)) {
      await this.syncNativeStateFromDto(serverDto);
      this.persistActive(null);
      this.setState({phase: 'idle', active: null, lastError: null});
      return;
    }

    // Both device and server agree on the active activity -> sync state!
    const synced: ActiveLiveActivityBinding = {
      linkKey:
        localBinding?.activityId === serverDto.activityId
          ? localBinding.linkKey
          : matchingNative.linkKey,
      activityId: serverDto.activityId,
      workspaceId: this.scope.workspaceId,
      memberId: this.scope.memberId,
      channelId: matchingNative.channelId.toLowerCase(),
      runId: serverDto.runId.toLowerCase(),
      logoKey: matchingNative.logoKey,
      canApprove: matchingNative.canApprove,
      status: serverDto.status,
      selectedAtMs: serverDto.selectedAtMs,
      lastConfirmedAtMs: serverDto.lastConfirmedAtMs,
      expiresAtMs: serverDto.expiresAtMs,
      tokenSuffix: serverDto.tokenSuffix,
      registrationState: 'registered',
    };
    this.persistActive(synced);
    this.setState({phase: 'active', active: synced, lastError: null});
    await this.syncNativeStateFromDto(serverDto);
  }

  private async syncNativeStateFromDto(dto: LiveActivityServerDto): Promise<void> {
    const selectedAt = Math.floor(dto.selectedAtMs / 1000);
    const lastConfirmedAt = Math.floor(dto.lastConfirmedAtMs / 1000);
    const nowUnix = Math.floor(this.deps.now() / 1000);

    if (dto.status === 'ended') {
      this.endedActivityIds.add(dto.activityId);
      await this.deps.endNative(
        dto.activityId,
        {status: 'ended', selectedAt: 0, lastConfirmedAt: 0},
        'immediate',
      );
      return;
    }

    if (isTerminalLiveActivityStatus(dto.status)) {
      this.endedActivityIds.add(dto.activityId);
      const dismissAt = Math.max(
        nowUnix,
        lastConfirmedAt + LIVE_ACTIVITY_TERMINAL_DISMISS_SECS,
      );
      const policy: LiveActivityDismissalPolicy =
        dismissAt > nowUnix ? 'after_5m' : 'immediate';
      await this.deps.endNative(
        dto.activityId,
        {status: dto.status, selectedAt, lastConfirmedAt},
        policy,
        dismissAt,
      );
      return;
    }

    const staleAt =
      dto.status === 'delayed'
        ? nowUnix
        : Math.max(nowUnix, lastConfirmedAt + LIVE_ACTIVITY_STALE_WINDOW_SECS);
    await this.deps.updateNative(
      dto.activityId,
      {status: dto.status, selectedAt, lastConfirmedAt},
      staleAt,
    );
  }

  private async endAllLocalAndClear(
    errorCode: LiveActivityFailureCode | null,
    serverSupported?: boolean,
  ): Promise<void> {
    if (this.state.active) {
      this.endedActivityIds.add(this.state.active.activityId);
    }
    this.memoryTokens.clear();
    await this.deps.endAllNative();
    this.persistActive(null);
    this.setState({
      phase: errorCode ? 'error' : 'idle',
      active: null,
      lastError: errorCode,
      ...(serverSupported !== undefined ? {serverSupported} : {}),
    });
  }
}

/**
 * Synchronous/fire-and-forget cleanup called on sign-out, token expiry,
 * account switch, and workspace withdrawal (`useSession.tsx`).
 * Immediately ends all local Live Activities and wipes the opaque link-key
 * registry so the next account can never read or open the previous user's work.
 */
export function clearLiveActivityOnSessionEnd(): void {
  clearLiveActivityBindings();
  void endAllNativeLiveActivitiesImmediate();
}

/**
 * Best-effort server DELETE for `logout()`'s `beforeRevoke` window (4s cap).
 */
export async function revokeLiveActivityOnSignOut(
  workspaceId: string,
  deviceId: string,
  accessToken: string,
  base: string,
): Promise<boolean> {
  return deleteLiveActivityWithToken(workspaceId, deviceId, accessToken, base);
}

// =============================================================================
// LA-P3 (#7525) UI entry controller & LA-P2 lifecycle adapter bridge.
// =============================================================================

const DISCLOSURE_SEEN_MAX_ENTRIES = 16;

function readSeenMemberIds(): string[] {
  try {
    const raw = nonSecretStore().getString(
      NON_SECRET_KEYS.liveActivityDisclosureSeen,
    );
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is string => typeof item === 'string' && item.length > 0,
    );
  } catch {
    return [];
  }
}

export function hasSeenLiveActivityDisclosure(memberId: string): boolean {
  const key = memberId.trim().toLowerCase();
  if (!key) return false;
  return readSeenMemberIds().includes(key);
}

export function markLiveActivityDisclosureSeen(memberId: string): void {
  const key = memberId.trim().toLowerCase();
  if (!key) return;
  try {
    const existing = readSeenMemberIds().filter(item => item !== key);
    existing.push(key);
    const trimmed = existing.slice(-DISCLOSURE_SEEN_MAX_ENTRIES);
    nonSecretStore().set(
      NON_SECRET_KEYS.liveActivityDisclosureSeen,
      JSON.stringify(trimmed),
    );
  } catch {
    // 저장소 미초기화 환경(단독 단위 시험 등)에서는 메모리 상태만 갱신한다.
  }
}

/**
 * LA-P2 `LiveActivityController`를 LA-P3 `LiveActivityAdapter` 경계에 꽂는다.
 * 에이전트 이름은 교체 확인 문구용 메모리 맵에만 들고 MMKV·잠금 화면에는 쓰지 않는다.
 */
export function createLifecycleLiveActivityAdapter(
  lifecycle: LiveActivityController,
  options: {
    readonly memberId: string;
    readonly now?: () => number;
  },
): LiveActivityAdapter {
  const now = options.now ?? (() => Date.now());
  const agentNameByActivityId = new Map<string, string>();
  let stoppingLocally = false;

  const toActive = (
    binding: ActiveLiveActivityBinding | null,
  ): ActiveLiveActivity | null => {
    if (binding === null) return null;
    const agentName = agentNameByActivityId.get(binding.activityId);
    return {
      activityId: binding.activityId,
      workspaceId: binding.workspaceId,
      channelId: binding.channelId,
      runId: binding.runId,
      ...(agentName !== undefined ? {agentName} : {}),
      startedAtMs: binding.selectedAtMs,
      expiresAtMs: binding.expiresAtMs,
    };
  };

  return {
    isSupported() {
      return lifecycle.isSupported();
    },
    areActivitiesEnabled() {
      return lifecycle.areActivitiesEnabled();
    },
    isServerSupported() {
      return lifecycle.isServerSupported();
    },
    async start(target) {
      const result = await lifecycle.startFollowing({
        workspaceId: target.workspaceId,
        channelId: target.channelId,
        runId: target.runId,
        requesterMemberId: options.memberId,
        initialStatus: target.phase,
        ...(target.logoKey !== undefined ? {logoKey: target.logoKey} : {}),
        ...(target.canApprove !== undefined
          ? {canApprove: target.canApprove}
          : {}),
      });
      if (result.kind !== 'started') {
        throw new Error(result.reason);
      }
      if (target.agentName !== undefined) {
        agentNameByActivityId.set(result.binding.activityId, target.agentName);
      }
      return toActive(result.binding)!;
    },
    async stop() {
      stoppingLocally = true;
      try {
        const previousId = lifecycle.getSnapshot().active?.activityId;
        await lifecycle.stopFollowing();
        if (previousId !== undefined) {
          agentNameByActivityId.delete(previousId);
        }
      } finally {
        stoppingLocally = false;
      }
    },
    async getCurrent() {
      await lifecycle.reconcileNow();
      return toActive(lifecycle.getSnapshot().active);
    },
    subscribeExternalEnd(listener) {
      let lastActive = lifecycle.getSnapshot().active;
      return lifecycle.subscribe(() => {
        const nextActive = lifecycle.getSnapshot().active;
        const prevActive = lastActive;
        lastActive = nextActive;
        if (prevActive !== null && nextActive === null) {
          agentNameByActivityId.delete(prevActive.activityId);
          if (!stoppingLocally) {
            const reason: LiveActivityEndReason =
              now() >= prevActive.expiresAtMs
                ? 'ttl_expired'
                : 'dismissed_from_lock_screen';
            listener({
              activityId: prevActive.activityId,
              runId: prevActive.runId,
              reason,
            });
          }
        }
      });
    },
    subscribeAvailability(listener) {
      let lastServerSupported = lifecycle.isServerSupported();
      return lifecycle.subscribe(() => {
        const nextServerSupported = lifecycle.isServerSupported();
        if (nextServerSupported !== lastServerSupported) {
          lastServerSupported = nextServerSupported;
          listener();
        }
      });
    },
  };
}

export interface MockLiveActivityAdapter extends LiveActivityAdapter {
  setSupported(supported: boolean): void;
  setActivitiesEnabled(enabled: boolean): void;
  setServerSupported(supported: boolean): void;
  simulateLockScreenDismiss(): void;
  simulateExpire(): void;
  getStartCallCount(): number;
  getStopCallCount(): number;
}

export interface MockLiveActivityAdapterOptions {
  readonly supported?: boolean;
  readonly activitiesEnabled?: boolean;
  readonly serverSupported?: boolean;
  readonly now?: () => number;
  readonly onStart?: (target: LiveActivityTarget) => Promise<void> | void;
  readonly onStop?: (params: {
    activityId: string;
    runId: string;
    reason: 'stopped_by_user' | 'replaced';
  }) => Promise<void> | void;
}

/**
 * 단위 시험용 모의 어댑터.
 * 지원 여부와 iOS 실시간 현황 설정은 명시 주입이 없으면 LA-P1 네이티브 모듈에서 읽고,
 * 서버 지원 여부는 fail-closed 기본값(false)을 따른다.
 */
export function createMockLiveActivityAdapter(
  options: MockLiveActivityAdapterOptions = {},
): MockLiveActivityAdapter {
  let supportedOverride = options.supported;
  let activitiesEnabledOverride = options.activitiesEnabled;
  let serverSupportedOverride = options.serverSupported;
  const now = options.now ?? (() => Date.now());
  let current: ActiveLiveActivity | null = null;
  let sequence = 0;
  let startCalls = 0;
  let stopCalls = 0;
  const externalEndListeners = new Set<
    (event: LiveActivityExternalEndEvent) => void
  >();

  const emitExternalEnd = (
    activity: ActiveLiveActivity,
    reason: LiveActivityEndReason,
  ) => {
    const event: LiveActivityExternalEndEvent = {
      activityId: activity.activityId,
      runId: activity.runId,
      reason,
    };
    for (const listener of [...externalEndListeners]) {
      listener(event);
    }
  };

  return {
    isSupported() {
      return supportedOverride ?? isLiveActivitySupported();
    },
    areActivitiesEnabled() {
      return activitiesEnabledOverride ?? areLiveActivitiesEnabled();
    },
    isServerSupported() {
      return serverSupportedOverride ?? false;
    },
    async start(target) {
      startCalls += 1;
      if (options.onStart) {
        await options.onStart(target);
      }
      sequence += 1;
      const startedAtMs = now();
      const next: ActiveLiveActivity = {
        activityId: `mock-la-${sequence}`,
        workspaceId: target.workspaceId,
        channelId: target.channelId,
        runId: target.runId,
        ...(target.agentName !== undefined
          ? {agentName: target.agentName}
          : {}),
        startedAtMs,
        expiresAtMs: startedAtMs + LIVE_ACTIVITY_MAX_DURATION_MS,
      };
      current = next;
      return next;
    },
    async stop(params) {
      stopCalls += 1;
      if (options.onStop) {
        await options.onStop(params);
      }
      if (current !== null && current.activityId === params.activityId) {
        current = null;
      }
    },
    async getCurrent() {
      if (current !== null && now() >= current.expiresAtMs) {
        current = null;
      }
      return current;
    },
    subscribeExternalEnd(listener) {
      externalEndListeners.add(listener);
      return () => {
        externalEndListeners.delete(listener);
      };
    },
    setSupported(next) {
      supportedOverride = next;
    },
    setActivitiesEnabled(next) {
      activitiesEnabledOverride = next;
    },
    setServerSupported(next) {
      serverSupportedOverride = next;
    },
    simulateLockScreenDismiss() {
      if (current === null) return;
      const ended = current;
      current = null;
      emitExternalEnd(ended, 'dismissed_from_lock_screen');
    },
    simulateExpire() {
      if (current === null) return;
      const ended = current;
      current = null;
      emitExternalEnd(ended, 'ttl_expired');
    },
    getStartCallCount() {
      return startCalls;
    },
    getStopCallCount() {
      return stopCalls;
    },
  };
}

let defaultAdapterFactory: (() => LiveActivityAdapter) | null = null;

/**
 * 시험이나 대체 어댑터를 주입할 때 사용하는 팩토리 이음새.
 * 등록하지 않으면 `LiveActivityProvider`는 LA-P2 `LiveActivityController` 어댑터를 사용한다.
 */
export function setDefaultLiveActivityAdapterFactory(
  factory: (() => LiveActivityAdapter) | null,
): void {
  defaultAdapterFactory = factory;
}

export function hasDefaultLiveActivityAdapterFactory(): boolean {
  return defaultAdapterFactory !== null;
}

export function createDefaultLiveActivityAdapter(): LiveActivityAdapter {
  return defaultAdapterFactory
    ? defaultAdapterFactory()
    : createMockLiveActivityAdapter();
}

export interface LiveActivitySnapshot {
  readonly supported: boolean;
  readonly activitiesEnabled: boolean;
  readonly serverSupported: boolean;
  readonly active: ActiveLiveActivity | null;
  readonly expiredRunIds: ReadonlySet<string>;
  readonly busyRunId: string | null;
  readonly busyAction: 'starting' | 'stopping' | null;
  readonly error: {
    readonly runId: string;
    readonly kind: LiveActivityErrorKind;
  } | null;
  readonly disclosureSeen: boolean;
}

export type LiveActivityActionResult =
  | {readonly ok: true; readonly replaced: boolean}
  | {
      readonly ok: false;
      readonly reason: 'in_flight' | 'disabled' | 'failed';
    };

export interface LiveActivityEntryController {
  getSnapshot(): LiveActivitySnapshot;
  subscribe(listener: () => void): () => void;
  start(target: LiveActivityTarget): Promise<LiveActivityActionResult>;
  stop(runId: string): Promise<LiveActivityActionResult>;
  sync(): Promise<void>;
  refreshAvailability(): void;
  clearError(runId?: string): void;
  dispose(): void;
}

export interface LiveActivityControllerOptions {
  readonly adapter: LiveActivityAdapter;
  readonly memberId: string;
  readonly now?: () => number;
  readonly initialDisclosureSeen?: boolean;
  readonly initialActive?: ActiveLiveActivity | null;
  readonly initialExpiredRunIds?: readonly string[];
}

export function createLiveActivityController(
  options: LiveActivityControllerOptions,
): LiveActivityEntryController {
  const {adapter, memberId} = options;
  const now = options.now ?? (() => Date.now());
  const listeners = new Set<() => void>();
  let expiryTimer: ReturnType<typeof setTimeout> | null = null;
  // React 렌더를 기다리지 않는 동기 잠금: 같은 틱의 연속 탭 2회에도 요청은 1회뿐이다.
  let inFlight = false;
  let disposed = false;

  const initialExpired = new Set(
    (options.initialExpiredRunIds ?? []).map(id => id.toLowerCase()),
  );

  const readServerSupported = (): boolean =>
    adapter.isServerSupported?.() === true;

  let snapshot: LiveActivitySnapshot = {
    supported: adapter.isSupported(),
    activitiesEnabled: adapter.areActivitiesEnabled(),
    serverSupported: readServerSupported(),
    active: options.initialActive ?? null,
    expiredRunIds: initialExpired,
    busyRunId: null,
    busyAction: null,
    error: null,
    disclosureSeen:
      options.initialDisclosureSeen ?? hasSeenLiveActivityDisclosure(memberId),
  };

  const emit = (next: LiveActivitySnapshot) => {
    if (disposed) return;
    snapshot = next;
    for (const listener of [...listeners]) {
      listener();
    }
  };

  const clearExpiryTimer = () => {
    if (expiryTimer !== null) {
      clearTimeout(expiryTimer);
      expiryTimer = null;
    }
  };

  const markExpired = (runId: string) => {
    clearExpiryTimer();
    const nextExpired = new Set(snapshot.expiredRunIds);
    nextExpired.add(runId.toLowerCase());
    emit({
      ...snapshot,
      active:
        snapshot.active !== null && uuidEq(snapshot.active.runId, runId)
          ? null
          : snapshot.active,
      expiredRunIds: nextExpired,
    });
  };

  const scheduleExpiryTimer = (active: ActiveLiveActivity | null) => {
    clearExpiryTimer();
    if (disposed || active === null) return;
    const delayMs = active.expiresAtMs - now();
    if (delayMs <= 0) {
      markExpired(active.runId);
      return;
    }
    // JavaScript 32-bit timer 상한 이내로 안전하게 예약한다(8시간 = 28,800,000ms).
    expiryTimer = setTimeout(() => {
      expiryTimer = null;
      if (disposed) return;
      if (
        snapshot.active !== null &&
        snapshot.active.activityId === active.activityId &&
        now() >= active.expiresAtMs
      ) {
        markExpired(active.runId);
      }
    }, delayMs);
  };

  const handleExternalEnd = (event: LiveActivityExternalEndEvent) => {
    if (disposed) return;
    const matchesCurrent =
      snapshot.active !== null &&
      (snapshot.active.activityId === event.activityId ||
        uuidEq(snapshot.active.runId, event.runId));
    if (!matchesCurrent && event.reason !== 'ttl_expired') return;
    clearExpiryTimer();
    const nextExpired = new Set(snapshot.expiredRunIds);
    if (event.reason === 'ttl_expired') {
      nextExpired.add(event.runId.toLowerCase());
    }
    emit({
      ...snapshot,
      active: matchesCurrent ? null : snapshot.active,
      expiredRunIds: nextExpired,
    });
  };

  const unsubscribeExternal =
    adapter.subscribeExternalEnd?.(handleExternalEnd) ?? null;
  const unsubscribeAvailability =
    adapter.subscribeAvailability?.(() => {
      if (disposed) return;
      const supported = adapter.isSupported();
      const activitiesEnabled = adapter.areActivitiesEnabled();
      const serverSupported = readServerSupported();
      if (
        supported !== snapshot.supported ||
        activitiesEnabled !== snapshot.activitiesEnabled ||
        serverSupported !== snapshot.serverSupported
      ) {
        emit({...snapshot, supported, activitiesEnabled, serverSupported});
      }
    }) ?? null;

  if (snapshot.active !== null) {
    scheduleExpiryTimer(snapshot.active);
  }

  return {
    getSnapshot() {
      return snapshot;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refreshAvailability() {
      const supported = adapter.isSupported();
      const activitiesEnabled = adapter.areActivitiesEnabled();
      const serverSupported = readServerSupported();
      if (
        supported !== snapshot.supported ||
        activitiesEnabled !== snapshot.activitiesEnabled ||
        serverSupported !== snapshot.serverSupported
      ) {
        emit({...snapshot, supported, activitiesEnabled, serverSupported});
      }
    },
    clearError(runId) {
      if (snapshot.error === null) return;
      if (runId !== undefined && !uuidEq(snapshot.error.runId, runId)) return;
      emit({...snapshot, error: null});
    },
    async start(target) {
      const supported = adapter.isSupported();
      const activitiesEnabled = adapter.areActivitiesEnabled();
      const serverSupported = readServerSupported();
      if (!supported || !activitiesEnabled || !serverSupported) {
        emit({
          ...snapshot,
          supported,
          activitiesEnabled,
          serverSupported,
          error: null,
        });
        return {ok: false, reason: 'disabled'};
      }
      if (inFlight) {
        return {ok: false, reason: 'in_flight'};
      }
      inFlight = true;
      const previousActive = snapshot.active;
      const replaced =
        previousActive !== null &&
        !uuidEq(previousActive.runId, target.runId) &&
        now() < previousActive.expiresAtMs;
      emit({
        ...snapshot,
        supported,
        activitiesEnabled,
        serverSupported,
        busyRunId: target.runId,
        busyAction: 'starting',
        error: null,
      });
      try {
        const started = await adapter.start(target);
        const normalizedStarted: ActiveLiveActivity = {
          ...started,
          expiresAtMs:
            started.expiresAtMs > 0
              ? started.expiresAtMs
              : started.startedAtMs + LIVE_ACTIVITY_MAX_DURATION_MS,
        };
        const nextExpired = new Set(snapshot.expiredRunIds);
        nextExpired.delete(target.runId.toLowerCase());
        markLiveActivityDisclosureSeen(memberId);
        inFlight = false;
        emit({
          ...snapshot,
          active: normalizedStarted,
          expiredRunIds: nextExpired,
          busyRunId: null,
          busyAction: null,
          error: null,
          disclosureSeen: true,
        });
        scheduleExpiryTimer(normalizedStarted);
        return {ok: true, replaced};
      } catch {
        inFlight = false;
        // 실패 뒤 새 작업이 켜진 것으로 남지 않는다(이전 작업이 살아 있으면 그대로 유지).
        emit({
          ...snapshot,
          busyRunId: null,
          busyAction: null,
          error: {runId: target.runId, kind: 'start_failed'},
        });
        return {ok: false, reason: 'failed'};
      }
    },
    async stop(runId) {
      if (inFlight) {
        return {ok: false, reason: 'in_flight'};
      }
      const current = snapshot.active;
      if (current === null || !uuidEq(current.runId, runId)) {
        return {ok: true, replaced: false};
      }
      inFlight = true;
      emit({
        ...snapshot,
        busyRunId: runId,
        busyAction: 'stopping',
        error: null,
      });
      try {
        await adapter.stop({
          activityId: current.activityId,
          runId: current.runId,
          reason: 'stopped_by_user',
        });
        clearExpiryTimer();
        inFlight = false;
        emit({
          ...snapshot,
          active: null,
          busyRunId: null,
          busyAction: null,
          error: null,
        });
        return {ok: true, replaced: false};
      } catch {
        inFlight = false;
        emit({
          ...snapshot,
          busyRunId: null,
          busyAction: null,
          error: {runId, kind: 'stop_failed'},
        });
        return {ok: false, reason: 'failed'};
      }
    },
    async sync() {
      const supported = adapter.isSupported();
      const activitiesEnabled = adapter.areActivitiesEnabled();
      try {
        const current = await adapter.getCurrent();
        if (disposed) return;
        const serverSupported = readServerSupported();
        const currentTime = now();
        if (current !== null && currentTime >= current.expiresAtMs) {
          const nextExpired = new Set(snapshot.expiredRunIds);
          nextExpired.add(current.runId.toLowerCase());
          clearExpiryTimer();
          emit({
            ...snapshot,
            supported,
            activitiesEnabled,
            serverSupported,
            active: null,
            expiredRunIds: nextExpired,
          });
          return;
        }
        if (current === null && snapshot.active !== null) {
          const prev = snapshot.active;
          const nextExpired = new Set(snapshot.expiredRunIds);
          if (currentTime >= prev.expiresAtMs) {
            nextExpired.add(prev.runId.toLowerCase());
          }
          clearExpiryTimer();
          emit({
            ...snapshot,
            supported,
            activitiesEnabled,
            serverSupported,
            active: null,
            expiredRunIds: nextExpired,
          });
          return;
        }
        emit({
          ...snapshot,
          supported,
          activitiesEnabled,
          serverSupported,
          active: current,
        });
        scheduleExpiryTimer(current);
      } catch {
        if (disposed) return;
        emit({
          ...snapshot,
          supported,
          activitiesEnabled,
          serverSupported: readServerSupported(),
        });
      }
    },
    dispose() {
      disposed = true;
      clearExpiryTimer();
      unsubscribeExternal?.();
      unsubscribeAvailability?.();
      listeners.clear();
    },
  };
}

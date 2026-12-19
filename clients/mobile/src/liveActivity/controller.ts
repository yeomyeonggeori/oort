import {
  fetchAgentRunDetail,
  uuidEq,
  type AgentRun,
  type AgentRunStatus,
} from '@momo/core/lib/api';

import {apnsEnvironment, type ApnsEnvironment} from '../push/native';
import {pushDeviceId, registeredPushDeviceId} from '../push/registration';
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
// LA-P2 (#7524) Live Activity lifecycle controller.
//
// Shared state contract with LA-P3 (#7525):
// - Exposes `LiveActivityViewState` (`phase`, `active`, `lastError`,
//   `supported`, `activitiesEnabled`) and imperative `startFollowing`,
//   `stopFollowing`, `reconcileNow`, `cleanupForSessionEnd`.
// - Never cancels or kills any `agent_run` (0 run cancellations).
// - Never auto-restarts after dismissal, stop, revocation, or 8-hour expiry
//   (0 auto-restarts, 0 Push-to-Start).
// - Raw `activityPushToken` stays strictly in-memory for the active session
//   and is never written to MMKV or logged.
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
    };
  }

  getSnapshot = (): LiveActivityViewState => this.state;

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
      this.setState({phase: 'active', active: synced, lastError: null});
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

    if (
      outcome.code === 'activity_already_ended' ||
      outcome.code === 'activity_run_mismatch' ||
      isHardRevocationCode(outcome.status, outcome.code)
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
      });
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
      if (delOutcome.kind === 'ok' || (delOutcome.kind === 'rejected' && !delOutcome.retryable)) {
        this.persistActive(this.state.active, null);
      }
    }

    const deviceId = this.deps.getRegisteredDeviceId();
    if (!deviceId) {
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
        await this.endAllLocalAndClear(serverOutcome.code);
      }
      return;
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

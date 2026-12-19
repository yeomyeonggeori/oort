import {uuidEq} from '@momo/core/lib/api';
import {NON_SECRET_KEYS, nonSecretStore} from '../storage/kv';
import {
  LIVE_ACTIVITY_MAX_DURATION_MS,
  type ActiveLiveActivity,
  type LiveActivityAdapter,
  type LiveActivityEndReason,
  type LiveActivityErrorKind,
  type LiveActivityExternalEndEvent,
  type LiveActivityTarget,
} from './model';
import {areLiveActivitiesEnabled, isLiveActivitySupported} from './native';

// =============================================================================
// 잠금 화면 따라보기 단일 상태 제어기 (#7525, LA-P3).
//
// - 작업 기록 시트와 「일하는 에이전트」 시트가 같은 스냅샷을 구독한다.
// - 연속 탭 2회에도 시작/종료 요청은 동기 in-flight 잠금으로 1회만 나간다.
// - 시작 실패 시 낙관적 켜짐을 남기지 않고 오류 상태만 기록한다.
// - 최대 8시간 도달 시 자동 연장하지 않고 만료 집합에 기록해 「다시 따라보기」를 세운다.
// - 잠금 화면에서 밀어 지우거나 앱 전경 복귀 동기화로 종료가 확인되면 두 입구 모두 꺼짐으로 돌아온다.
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

export interface MockLiveActivityAdapter extends LiveActivityAdapter {
  setSupported(supported: boolean): void;
  setActivitiesEnabled(enabled: boolean): void;
  simulateLockScreenDismiss(): void;
  simulateExpire(): void;
  getStartCallCount(): number;
  getStopCallCount(): number;
}

export interface MockLiveActivityAdapterOptions {
  readonly supported?: boolean;
  readonly activitiesEnabled?: boolean;
  readonly now?: () => number;
  readonly onStart?: (target: LiveActivityTarget) => Promise<void> | void;
  readonly onStop?: (params: {
    activityId: string;
    runId: string;
    reason: 'stopped_by_user' | 'replaced';
  }) => Promise<void> | void;
}

/**
 * LA-P1 직후 모의 상태로 동작하는 어댑터.
 * 지원 여부와 iOS 실시간 현황 설정은 명시 주입이 없으면 LA-P1 네이티브 모듈에서 읽는다.
 */
export function createMockLiveActivityAdapter(
  options: MockLiveActivityAdapterOptions = {},
): MockLiveActivityAdapter {
  let supportedOverride = options.supported;
  let activitiesEnabledOverride = options.activitiesEnabled;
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
 * LA-P2(#7524)가 실제 ActivityKit + REST 어댑터를 등록하는 이음새.
 * 등록하지 않으면 LA-P3 모의 어댑터를 사용한다.
 */
export function setDefaultLiveActivityAdapterFactory(
  factory: (() => LiveActivityAdapter) | null,
): void {
  defaultAdapterFactory = factory;
}

export function createDefaultLiveActivityAdapter(): LiveActivityAdapter {
  return defaultAdapterFactory
    ? defaultAdapterFactory()
    : createMockLiveActivityAdapter();
}

export interface LiveActivitySnapshot {
  readonly supported: boolean;
  readonly activitiesEnabled: boolean;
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

export interface LiveActivityController {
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
): LiveActivityController {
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

  let snapshot: LiveActivitySnapshot = {
    supported: adapter.isSupported(),
    activitiesEnabled: adapter.areActivitiesEnabled(),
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
      if (
        supported !== snapshot.supported ||
        activitiesEnabled !== snapshot.activitiesEnabled
      ) {
        emit({...snapshot, supported, activitiesEnabled});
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
      if (!supported || !activitiesEnabled) {
        emit({...snapshot, supported, activitiesEnabled, error: null});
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
        // 실패 뒤 새 작업이 켜진 것으로 남지 않는다(이전 작업이 있었다면 그대로 유지).
        emit({
          ...snapshot,
          active: previousActive,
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
        const currentTime = now();
        if (current !== null && currentTime >= current.expiresAtMs) {
          const nextExpired = new Set(snapshot.expiredRunIds);
          nextExpired.add(current.runId.toLowerCase());
          clearExpiryTimer();
          emit({
            ...snapshot,
            supported,
            activitiesEnabled,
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
            active: null,
            expiredRunIds: nextExpired,
          });
          return;
        }
        emit({
          ...snapshot,
          supported,
          activitiesEnabled,
          active: current,
        });
        scheduleExpiryTimer(current);
      } catch {
        if (disposed) return;
        emit({...snapshot, supported, activitiesEnabled});
      }
    },
    dispose() {
      disposed = true;
      clearExpiryTimer();
      unsubscribeExternal?.();
      listeners.clear();
    },
  };
}

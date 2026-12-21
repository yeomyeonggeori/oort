import {requireOptionalNativeModule} from 'expo-modules-core';

/**
 * Closed Live Activity status vocabulary shared with LA-E0 (ADR-0204 증보 8 LA3-2),
 * LA-E2 (`momo-push-relay`), and the iOS Widget Extension (`MomoMobileLiveActivity`).
 */
export type LiveActivityStatus =
  | 'queued'
  | 'claimed'
  | 'running'
  | 'paused'
  | 'awaiting_approval'
  | 'delayed'
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'cancelled'
  | 'ended';

export type LiveActivitySystemState = 'active' | 'dismissed' | 'ended' | 'stale';

export type LiveActivityDismissalPolicy = 'immediate' | 'after_5m';

export interface LiveActivityContentState {
  readonly status: LiveActivityStatus;
  readonly selected_at?: number;
  readonly last_confirmed_at: number;
}

export interface LiveActivityPayloadBudget {
  readonly fixedBytes: number;
  readonly maxStateBytes: number;
  readonly totalBytes: number;
  readonly budgetBytes: number;
  readonly withinBudget: boolean;
}

export interface LiveActivityNativeSnapshot {
  readonly activityId: string;
  readonly workspaceId: string;
  readonly channelId: string;
  readonly runId: string;
  readonly logoKey: string;
  readonly canApprove: boolean;
  readonly linkKey: string;
  readonly state: LiveActivitySystemState;
  readonly status: LiveActivityStatus;
  readonly selectedAt?: number;
  readonly lastConfirmedAt: number;
  readonly pushTokenHex?: string;
}

export interface LiveActivityStartOptions {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly runId: string;
  readonly logoKey: string;
  readonly canApprove: boolean;
  readonly linkKey: string;
  readonly status: LiveActivityStatus;
  readonly selectedAt?: number;
  readonly lastConfirmedAt: number;
  readonly staleAtUnix?: number;
}

export interface LiveActivityPushTokenEvent {
  readonly activityId: string;
  readonly workspaceId: string;
  readonly channelId: string;
  readonly runId: string;
  readonly linkKey: string;
  readonly pushTokenHex: string;
  readonly isInitial: boolean;
}

export interface LiveActivityStateEvent {
  readonly activityId: string;
  readonly workspaceId: string;
  readonly channelId: string;
  readonly runId: string;
  readonly linkKey: string;
  readonly state: LiveActivitySystemState;
}

export interface NativeEventSubscription {
  remove(): void;
}

export interface MomoLiveActivityNativeSpec {
  isSupported(): boolean;
  areActivitiesEnabled(): boolean;
  resolveLogoAsset(logoKey: string): string;
  decodeContentState(jsonString: string): LiveActivityContentState | null;
  validatePayloadBudget(
    workspaceId: string,
    channelId: string,
    runId: string,
    logoKey: string,
    canApprove: boolean,
  ): LiveActivityPayloadBudget;
  startActivity?(
    options: LiveActivityStartOptions,
  ): Promise<LiveActivityNativeSnapshot>;
  attachObservers?(): Promise<LiveActivityNativeSnapshot[]>;
  getActiveActivities?(): Promise<LiveActivityNativeSnapshot[]>;
  updateActivity?(
    activityId: string,
    state: {
      status: LiveActivityStatus;
      selectedAt?: number;
      lastConfirmedAt: number;
    },
    staleAtUnix?: number | null,
  ): Promise<boolean>;
  endActivity?(
    activityId: string | null,
    state: {
      status: LiveActivityStatus;
      selectedAt?: number;
      lastConfirmedAt: number;
    },
    dismissalPolicy: LiveActivityDismissalPolicy,
    dismissAtUnix?: number | null,
  ): Promise<boolean>;
  endAllActivitiesImmediate?(): Promise<number>;
  addListener?(
    eventName: 'onPushTokenUpdate',
    listener: (event: LiveActivityPushTokenEvent) => void,
  ): NativeEventSubscription;
  addListener?(
    eventName: 'onActivityStateUpdate',
    listener: (event: LiveActivityStateEvent) => void,
  ): NativeEventSubscription;
}

export const LIVE_ACTIVITY_FALLBACK_LOGO_KEY = 'cometto' as const;
export const LIVE_ACTIVITY_FALLBACK_ASSET_NAME = 'cometto-badge' as const;
export const LIVE_ACTIVITY_PAYLOAD_BUDGET_BYTES = 4096 as const;

const defaultNativeModule =
  requireOptionalNativeModule<MomoLiveActivityNativeSpec>(
    'MomoLiveActivityNative',
  );

let nativeModuleOverride: MomoLiveActivityNativeSpec | null | undefined;

function activeNativeModule(): MomoLiveActivityNativeSpec | null {
  if (nativeModuleOverride !== undefined) {
    return nativeModuleOverride;
  }
  return defaultNativeModule ?? null;
}

/** Test seam: swap the native module double, or pass `undefined` to restore default. */
export function __setLiveActivityNativeModuleForTest(
  mock: MomoLiveActivityNativeSpec | null | undefined,
): void {
  nativeModuleOverride = mock;
}

export function isLiveActivitySupported(): boolean {
  return activeNativeModule()?.isSupported() ?? false;
}

export function areLiveActivitiesEnabled(): boolean {
  return activeNativeModule()?.areActivitiesEnabled() ?? false;
}

export function resolveLiveActivityLogoAsset(logoKey: string): string {
  return (
    activeNativeModule()?.resolveLogoAsset(logoKey) ??
    LIVE_ACTIVITY_FALLBACK_ASSET_NAME
  );
}

export function decodeLiveActivityContentState(
  jsonString: string,
): LiveActivityContentState | null {
  return activeNativeModule()?.decodeContentState(jsonString) ?? null;
}

export function validateLiveActivityPayloadBudget(params: {
  workspaceId: string;
  channelId: string;
  runId: string;
  logoKey?: string;
  canApprove?: boolean;
}): LiveActivityPayloadBudget | null {
  const mod = activeNativeModule();
  if (!mod) return null;
  return mod.validatePayloadBudget(
    params.workspaceId,
    params.channelId,
    params.runId,
    params.logoKey ?? LIVE_ACTIVITY_FALLBACK_LOGO_KEY,
    params.canApprove ?? false,
  );
}

export async function startNativeLiveActivity(
  options: LiveActivityStartOptions,
): Promise<LiveActivityNativeSnapshot | null> {
  const mod = activeNativeModule();
  if (!mod?.startActivity) return null;
  return mod.startActivity(options);
}

export async function attachNativeLiveActivityObservers(): Promise<
  LiveActivityNativeSnapshot[]
> {
  const mod = activeNativeModule();
  if (!mod?.attachObservers) return [];
  return mod.attachObservers();
}

export async function getNativeActiveLiveActivities(): Promise<
  LiveActivityNativeSnapshot[]
> {
  const mod = activeNativeModule();
  if (!mod?.getActiveActivities) return [];
  return mod.getActiveActivities();
}

export async function updateNativeLiveActivity(
  activityId: string,
  state: {
    status: LiveActivityStatus;
    selectedAt?: number;
    lastConfirmedAt: number;
  },
  staleAtUnix?: number | null,
): Promise<boolean> {
  const mod = activeNativeModule();
  if (!mod?.updateActivity) return false;
  return mod.updateActivity(activityId, state, staleAtUnix ?? null);
}

export async function endNativeLiveActivity(
  activityId: string | null,
  state: {
    status: LiveActivityStatus;
    selectedAt?: number;
    lastConfirmedAt: number;
  },
  dismissalPolicy: LiveActivityDismissalPolicy,
  dismissAtUnix?: number | null,
): Promise<boolean> {
  const mod = activeNativeModule();
  if (!mod?.endActivity) return false;
  return mod.endActivity(activityId, state, dismissalPolicy, dismissAtUnix ?? null);
}

export async function endAllNativeLiveActivitiesImmediate(): Promise<number> {
  const mod = activeNativeModule();
  if (!mod?.endAllActivitiesImmediate) return 0;
  return mod.endAllActivitiesImmediate();
}

export function subscribeNativeLiveActivityPushToken(
  listener: (event: LiveActivityPushTokenEvent) => void,
): NativeEventSubscription {
  const mod = activeNativeModule();
  if (!mod?.addListener) {
    return {remove: () => {}};
  }
  return mod.addListener('onPushTokenUpdate', listener);
}

export function subscribeNativeLiveActivityState(
  listener: (event: LiveActivityStateEvent) => void,
): NativeEventSubscription {
  const mod = activeNativeModule();
  if (!mod?.addListener) {
    return {remove: () => {}};
  }
  return mod.addListener('onActivityStateUpdate', listener);
}

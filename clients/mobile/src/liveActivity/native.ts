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

interface MomoLiveActivityNativeSpec {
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
}

export const LIVE_ACTIVITY_FALLBACK_LOGO_KEY = 'kometto' as const;
export const LIVE_ACTIVITY_FALLBACK_ASSET_NAME = 'kometto-badge' as const;
export const LIVE_ACTIVITY_PAYLOAD_BUDGET_BYTES = 4096 as const;

const nativeModule =
  requireOptionalNativeModule<MomoLiveActivityNativeSpec>(
    'MomoLiveActivityNative',
  );

export function isLiveActivitySupported(): boolean {
  return nativeModule?.isSupported() ?? false;
}

export function areLiveActivitiesEnabled(): boolean {
  return nativeModule?.areActivitiesEnabled() ?? false;
}

export function resolveLiveActivityLogoAsset(logoKey: string): string {
  return (
    nativeModule?.resolveLogoAsset(logoKey) ?? LIVE_ACTIVITY_FALLBACK_ASSET_NAME
  );
}

export function decodeLiveActivityContentState(
  jsonString: string,
): LiveActivityContentState | null {
  return nativeModule?.decodeContentState(jsonString) ?? null;
}

export function validateLiveActivityPayloadBudget(params: {
  workspaceId: string;
  channelId: string;
  runId: string;
  logoKey?: string;
  canApprove?: boolean;
}): LiveActivityPayloadBudget | null {
  if (!nativeModule) return null;
  return nativeModule.validatePayloadBudget(
    params.workspaceId,
    params.channelId,
    params.runId,
    params.logoKey ?? LIVE_ACTIVITY_FALLBACK_LOGO_KEY,
    params.canApprove ?? false,
  );
}

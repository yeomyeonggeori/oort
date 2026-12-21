import {ApiError, authedRequest} from '@momo/core/lib/api';
import {fetchWithDeadline} from '@momo/core/lib/http';

import {PUSH_TOPIC} from '../push/contract';
import type {ApnsEnvironment} from '../push/native';
import type {LiveActivityStatus} from './native';

// =============================================================================
// LA-E1 (#7520) / LA-P2 (#7524) Live Activity REST client.
//
// Routes (ADR-0204 증보 8 LA1-2):
//   PUT    /v1/workspaces/{ws}/devices/{deviceId}/live-activity
//   GET    /v1/workspaces/{ws}/devices/{deviceId}/live-activity
//   DELETE /v1/workspaces/{ws}/devices/{deviceId}/live-activity[?activityId=...]
//
// Invariants:
// - `apnsTopic` is fixed to `<PUSH_TOPIC>.push-type.liveactivity`
//   (`app.momo.ios.push-type.liveactivity`), never the regular alert topic.
// - Raw `activityPushToken` is never logged or attached to error outcomes.
// - Uses `@momo/core` `authedRequest` for 401 refresh rotation and session
//   pinning (ADR-0227), except sign-out's `beforeRevoke` which passes the
//   departing token + base explicitly with a bounded 4s timeout.
// =============================================================================

export const LIVE_ACTIVITY_APNS_TOPIC = `${PUSH_TOPIC}.push-type.liveactivity` as const;

const SIGN_OUT_DELETE_TIMEOUT_MS = 4_000;

export type LiveActivityServerErrorCode =
  | 'invalid_request'
  | 'token_revoked'
  | 'forbidden'
  | 'live_activity_requester_only'
  | 'not_found'
  | 'device_platform_not_ios'
  | 'apns_env_mismatch'
  | 'run_already_finished'
  | 'activity_already_ended'
  | 'activity_run_mismatch'
  | 'live_activity_token_conflict'
  | 'concurrent_live_activity_update'
  | 'payload_too_large'
  | 'rate_limited'
  | 'live_activity_disabled'
  | 'unknown_error';

const KNOWN_ERROR_CODES = new Set<string>([
  'invalid_request',
  'token_revoked',
  'forbidden',
  'live_activity_requester_only',
  'not_found',
  'device_platform_not_ios',
  'apns_env_mismatch',
  'run_already_finished',
  'activity_already_ended',
  'activity_run_mismatch',
  'live_activity_token_conflict',
  'concurrent_live_activity_update',
  'payload_too_large',
  'rate_limited',
  'live_activity_disabled',
]);

const KNOWN_STATUSES = new Set<string>([
  'queued',
  'claimed',
  'running',
  'paused',
  'awaiting_approval',
  'delayed',
  'succeeded',
  'failed',
  'timed_out',
  'cancelled',
  'ended',
]);

export interface LiveActivityServerDto {
  readonly id: string;
  readonly deviceId: string;
  readonly runId: string;
  readonly activityId: string;
  readonly tokenSuffix: string;
  readonly apnsEnv: ApnsEnvironment;
  readonly status: LiveActivityStatus;
  readonly selectedAtMs: number;
  readonly lastConfirmedAtMs: number;
  readonly expiresAtMs: number;
  readonly replacedPrevious: boolean;
}

export interface PutLiveActivityRequest {
  readonly workspaceId: string;
  readonly deviceId: string;
  readonly runId: string;
  readonly activityId: string;
  readonly activityPushToken: string;
  readonly apnsEnv: ApnsEnvironment;
  readonly apnsTopic?: string;
}

export type PutLiveActivityOutcome =
  | {kind: 'ok'; created: boolean; liveActivity: LiveActivityServerDto}
  | {
      kind: 'rejected';
      status: number;
      code: LiveActivityServerErrorCode;
      retryable: boolean;
    }
  | {kind: 'unreachable'};

export type GetLiveActivityOutcome =
  | {kind: 'ok'; liveActivity: LiveActivityServerDto | null}
  | {
      kind: 'rejected';
      status: number;
      code: LiveActivityServerErrorCode;
      retryable: boolean;
    }
  | {kind: 'unreachable'};

export type DeleteLiveActivityOutcome =
  | {
      kind: 'ok';
      ended: boolean;
      activityId?: string;
      endReason?: string;
      reason?: string;
    }
  | {
      kind: 'rejected';
      status: number;
      code: LiveActivityServerErrorCode;
      retryable: boolean;
    }
  | {kind: 'unreachable'};

function normalizeErrorCode(
  code: string | undefined,
  status: number,
): LiveActivityServerErrorCode {
  if (code && KNOWN_ERROR_CODES.has(code)) {
    return code as LiveActivityServerErrorCode;
  }
  if (status === 401) return 'token_revoked';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 413) return 'payload_too_large';
  if (status === 429) return 'rate_limited';
  if (status === 503) return 'live_activity_disabled';
  return 'unknown_error';
}

function isRetryableFailure(
  status: number,
  code: LiveActivityServerErrorCode,
): boolean {
  if (code === 'concurrent_live_activity_update' || code === 'rate_limited') {
    return true;
  }
  if (status === 503 && code === 'live_activity_disabled') {
    return false;
  }
  return status >= 500;
}

function parseDto(raw: unknown): LiveActivityServerDto | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id : null;
  const deviceId = typeof obj.deviceId === 'string' ? obj.deviceId : null;
  const runId = typeof obj.runId === 'string' ? obj.runId : null;
  const activityId = typeof obj.activityId === 'string' ? obj.activityId : null;
  const tokenSuffix =
    typeof obj.tokenSuffix === 'string' ? obj.tokenSuffix : null;
  const apnsEnv =
    obj.apnsEnv === 'sandbox' || obj.apnsEnv === 'production'
      ? obj.apnsEnv
      : null;
  const status =
    typeof obj.status === 'string' && KNOWN_STATUSES.has(obj.status)
      ? (obj.status as LiveActivityStatus)
      : null;
  const selectedAtMs =
    typeof obj.selectedAtMs === 'number' && Number.isFinite(obj.selectedAtMs)
      ? obj.selectedAtMs
      : null;
  const lastConfirmedAtMs =
    typeof obj.lastConfirmedAtMs === 'number' &&
    Number.isFinite(obj.lastConfirmedAtMs)
      ? obj.lastConfirmedAtMs
      : null;
  const expiresAtMs =
    typeof obj.expiresAtMs === 'number' && Number.isFinite(obj.expiresAtMs)
      ? obj.expiresAtMs
      : null;
  const replacedPrevious =
    typeof obj.replacedPrevious === 'boolean' ? obj.replacedPrevious : false;

  if (
    !id ||
    !deviceId ||
    !runId ||
    !activityId ||
    !tokenSuffix ||
    !apnsEnv ||
    !status ||
    selectedAtMs === null ||
    lastConfirmedAtMs === null ||
    expiresAtMs === null
  ) {
    return null;
  }

  return {
    id,
    deviceId,
    runId,
    activityId,
    tokenSuffix,
    apnsEnv,
    status,
    selectedAtMs,
    lastConfirmedAtMs,
    expiresAtMs,
    replacedPrevious,
  };
}

function liveActivityPath(workspaceId: string, deviceId: string): string {
  return `/v1/workspaces/${encodeURIComponent(
    workspaceId.toLowerCase(),
  )}/devices/${encodeURIComponent(deviceId.toLowerCase())}/live-activity`;
}

export async function putLiveActivity(
  req: PutLiveActivityRequest,
): Promise<PutLiveActivityOutcome> {
  const path = liveActivityPath(req.workspaceId, req.deviceId);
  const body = JSON.stringify({
    runId: req.runId.toLowerCase(),
    activityId: req.activityId,
    activityPushToken: req.activityPushToken.toLowerCase(),
    apnsEnv: req.apnsEnv,
    apnsTopic: req.apnsTopic ?? LIVE_ACTIVITY_APNS_TOPIC,
  });

  try {
    const res = await authedRequest(path, {
      method: 'PUT',
      headers: {'Content-Type': 'application/json'},
      body,
    });
    const parsed = res.json<{liveActivity?: unknown}>();
    const dto = parseDto(parsed?.liveActivity);
    if (!dto) {
      return {
        kind: 'rejected',
        status: res.status,
        code: 'invalid_request',
        retryable: false,
      };
    }
    return {kind: 'ok', created: res.status === 201, liveActivity: dto};
  } catch (cause) {
    if (cause instanceof ApiError) {
      const code = normalizeErrorCode(cause.code, cause.status);
      return {
        kind: 'rejected',
        status: cause.status,
        code,
        retryable: isRetryableFailure(cause.status, code),
      };
    }
    return {kind: 'unreachable'};
  }
}

export async function getLiveActivity(
  workspaceId: string,
  deviceId: string,
): Promise<GetLiveActivityOutcome> {
  const path = liveActivityPath(workspaceId, deviceId);
  try {
    const res = await authedRequest(path, {method: 'GET'});
    const parsed = res.json<{liveActivity?: unknown}>();
    if (parsed?.liveActivity === null || parsed?.liveActivity === undefined) {
      return {kind: 'ok', liveActivity: null};
    }
    const dto = parseDto(parsed.liveActivity);
    return {kind: 'ok', liveActivity: dto};
  } catch (cause) {
    if (cause instanceof ApiError) {
      const code = normalizeErrorCode(cause.code, cause.status);
      return {
        kind: 'rejected',
        status: cause.status,
        code,
        retryable: isRetryableFailure(cause.status, code),
      };
    }
    return {kind: 'unreachable'};
  }
}

export async function deleteLiveActivity(
  workspaceId: string,
  deviceId: string,
  activityId?: string,
): Promise<DeleteLiveActivityOutcome> {
  const basePath = liveActivityPath(workspaceId, deviceId);
  const path =
    activityId && activityId.trim().length > 0
      ? `${basePath}?activityId=${encodeURIComponent(activityId)}`
      : basePath;
  try {
    const res = await authedRequest(path, {method: 'DELETE'});
    const parsed = res.json<{
      ended?: boolean;
      activityId?: string;
      endReason?: string;
      reason?: string;
    }>();
    return {
      kind: 'ok',
      ended: parsed?.ended === true,
      ...(typeof parsed?.activityId === 'string'
        ? {activityId: parsed.activityId}
        : {}),
      ...(typeof parsed?.endReason === 'string'
        ? {endReason: parsed.endReason}
        : {}),
      ...(typeof parsed?.reason === 'string' ? {reason: parsed.reason} : {}),
    };
  } catch (cause) {
    if (cause instanceof ApiError) {
      const code = normalizeErrorCode(cause.code, cause.status);
      return {
        kind: 'rejected',
        status: cause.status,
        code,
        retryable: isRetryableFailure(cause.status, code),
      };
    }
    return {kind: 'unreachable'};
  }
}

/**
 * Best-effort DELETE inside `logout()`'s `beforeRevoke` window (4s deadline,
 * explicit departing token + server base — mirrors `revokeDevice`).
 */
export async function deleteLiveActivityWithToken(
  workspaceId: string,
  deviceId: string,
  accessToken: string,
  base: string,
  activityId?: string,
): Promise<boolean> {
  const basePath = liveActivityPath(workspaceId, deviceId);
  const path =
    activityId && activityId.trim().length > 0
      ? `${basePath}?activityId=${encodeURIComponent(activityId)}`
      : basePath;
  try {
    const response = await fetchWithDeadline(
      `${base}${path}`,
      {
        method: 'DELETE',
        headers: {Authorization: `Bearer ${accessToken}`},
      },
      SIGN_OUT_DELETE_TIMEOUT_MS,
    );
    return response.ok;
  } catch {
    return false;
  }
}

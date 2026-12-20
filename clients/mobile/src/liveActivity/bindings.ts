import {NON_SECRET_KEYS, nonSecretStore} from '../storage/kv';
import type {LiveActivityStatus} from './native';

// =============================================================================
// Opaque link-key & non-secret local binding store (LA-P2 AC1–AC4).
//
// Security & privacy boundaries:
// - NEVER stores raw `activityPushToken`, bearer tokens, message text, or names.
// - Widget deep links carry ONLY `oort://live-activity?k=<opaqueLinkKey>`
//   (no workspaceId, channelId, runId, approvalId, or display names in the URL).
// - Local bindings are scoped to `(workspaceId, memberId)` and cleared on
//   sign-out, session end, account switch, or withdrawal.
// =============================================================================

export const LIVE_ACTIVITY_MAX_TTL_MS = 8 * 60 * 60 * 1000;
const LINK_KEY_REGEX = /^[A-Za-z0-9_-]{16,128}$/;
const MAX_LINK_INDEX_ENTRIES = 8;

export type LiveActivityRegistrationState =
  | 'awaiting_token'
  | 'registering'
  | 'registered'
  | 'pending_retry';

export interface ActiveLiveActivityBinding {
  readonly linkKey: string;
  readonly activityId: string;
  readonly workspaceId: string;
  readonly memberId: string;
  readonly channelId: string;
  readonly runId: string;
  readonly logoKey: string;
  readonly canApprove: boolean;
  readonly status: LiveActivityStatus;
  readonly selectedAtMs: number;
  readonly lastConfirmedAtMs: number;
  readonly expiresAtMs: number;
  readonly tokenSuffix?: string;
  readonly registrationState: LiveActivityRegistrationState;
}

export interface OpaqueLinkRecord {
  readonly linkKey: string;
  readonly workspaceId: string;
  readonly memberId: string;
  readonly channelId: string;
  readonly runId: string;
  readonly activityId: string;
  readonly lastKnownStatus: LiveActivityStatus;
  readonly createdAtMs: number;
}

export interface PendingServerDelete {
  readonly workspaceId: string;
  readonly memberId: string;
  readonly deviceId: string;
  readonly activityId: string;
  readonly queuedAtMs: number;
}

export interface LiveActivityPersistedState {
  readonly v: 1;
  readonly active: ActiveLiveActivityBinding | null;
  readonly linkIndex: Record<string, OpaqueLinkRecord>;
  readonly pendingDelete: PendingServerDelete | null;
}

const EMPTY_STATE: LiveActivityPersistedState = {
  v: 1,
  active: null,
  linkIndex: {},
  pendingDelete: null,
};

export function isValidOpaqueLinkKey(raw: string): boolean {
  return LINK_KEY_REGEX.test(raw);
}

/**
 * Generates an opaque 32-char lowercase hex link key (128-bit random UUIDv4
 * without hyphens). Contains zero workspace, channel, run, or approval IDs.
 */
export function createOpaqueLinkKey(): string {
  return crypto.randomUUID().replace(/-/g, '').toLowerCase();
}

export function buildLiveActivityDeepLink(linkKey: string): string | null {
  if (!isValidOpaqueLinkKey(linkKey)) return null;
  return `oort://live-activity?k=${linkKey}`;
}

/**
 * Parses `oort://live-activity?k=<opaqueKey>` (or legacy `momo://`).
 * Rejects any URL with extra query parameters (such as raw workspace/run/approval IDs),
 * non-oort schemes, or invalid keys.
 */
export function parseLiveActivityDeepLink(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  const match = /^(oort|momo):\/\/live-activity\/?\?([^#]+)$/i.exec(trimmed);
  if (!match) return null;
  const query = match[2];
  const pairs = query.split('&').filter(Boolean);
  if (pairs.length !== 1) return null;
  const eqIdx = pairs[0].indexOf('=');
  if (eqIdx <= 0) return null;
  const name = pairs[0].slice(0, eqIdx);
  if (name !== 'k') return null;
  let value: string;
  try {
    value = decodeURIComponent(pairs[0].slice(eqIdx + 1));
  } catch {
    return null;
  }
  return isValidOpaqueLinkKey(value) ? value : null;
}

export function isLiveActivityDeepLinkUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  return /^(oort|momo):\/\/live-activity(\/|\?|$)/i.test(url.trim());
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseActiveBinding(raw: unknown): ActiveLiveActivityBinding | null {
  if (!isRecord(raw)) return null;
  const {
    linkKey,
    activityId,
    workspaceId,
    memberId,
    channelId,
    runId,
    logoKey,
    canApprove,
    status,
    selectedAtMs,
    lastConfirmedAtMs,
    expiresAtMs,
    tokenSuffix,
    registrationState,
  } = raw;
  if (
    typeof linkKey !== 'string' ||
    !isValidOpaqueLinkKey(linkKey) ||
    typeof activityId !== 'string' ||
    typeof workspaceId !== 'string' ||
    typeof memberId !== 'string' ||
    typeof channelId !== 'string' ||
    typeof runId !== 'string' ||
    typeof logoKey !== 'string' ||
    typeof canApprove !== 'boolean' ||
    typeof status !== 'string' ||
    typeof selectedAtMs !== 'number' ||
    typeof lastConfirmedAtMs !== 'number' ||
    typeof expiresAtMs !== 'number' ||
    (registrationState !== 'awaiting_token' &&
      registrationState !== 'registering' &&
      registrationState !== 'registered' &&
      registrationState !== 'pending_retry')
  ) {
    return null;
  }
  return {
    linkKey,
    activityId,
    workspaceId: workspaceId.toLowerCase(),
    memberId: memberId.toLowerCase(),
    channelId: channelId.toLowerCase(),
    runId: runId.toLowerCase(),
    logoKey,
    canApprove,
    status: status as LiveActivityStatus,
    selectedAtMs,
    lastConfirmedAtMs,
    expiresAtMs,
    ...(typeof tokenSuffix === 'string' ? {tokenSuffix} : {}),
    registrationState,
  };
}

function parseLinkRecord(raw: unknown): OpaqueLinkRecord | null {
  if (!isRecord(raw)) return null;
  const {
    linkKey,
    workspaceId,
    memberId,
    channelId,
    runId,
    activityId,
    lastKnownStatus,
    createdAtMs,
  } = raw;
  if (
    typeof linkKey !== 'string' ||
    !isValidOpaqueLinkKey(linkKey) ||
    typeof workspaceId !== 'string' ||
    typeof memberId !== 'string' ||
    typeof channelId !== 'string' ||
    typeof runId !== 'string' ||
    typeof activityId !== 'string' ||
    typeof lastKnownStatus !== 'string' ||
    typeof createdAtMs !== 'number'
  ) {
    return null;
  }
  return {
    linkKey,
    workspaceId: workspaceId.toLowerCase(),
    memberId: memberId.toLowerCase(),
    channelId: channelId.toLowerCase(),
    runId: runId.toLowerCase(),
    activityId,
    lastKnownStatus: lastKnownStatus as LiveActivityStatus,
    createdAtMs,
  };
}

function parsePendingDelete(raw: unknown): PendingServerDelete | null {
  if (!isRecord(raw)) return null;
  const {workspaceId, memberId, deviceId, activityId, queuedAtMs} = raw;
  if (
    typeof workspaceId !== 'string' ||
    typeof memberId !== 'string' ||
    typeof deviceId !== 'string' ||
    typeof activityId !== 'string' ||
    typeof queuedAtMs !== 'number'
  ) {
    return null;
  }
  return {
    workspaceId: workspaceId.toLowerCase(),
    memberId: memberId.toLowerCase(),
    deviceId: deviceId.toLowerCase(),
    activityId,
    queuedAtMs,
  };
}

export function readLiveActivityBindings(): LiveActivityPersistedState {
  const raw = nonSecretStore().getString(NON_SECRET_KEYS.liveActivityBindings);
  if (!raw) return EMPTY_STATE;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed) || parsed.v !== 1) return EMPTY_STATE;
    const active = parseActiveBinding(parsed.active);
    const pendingDelete = parsePendingDelete(parsed.pendingDelete);
    const linkIndex: Record<string, OpaqueLinkRecord> = {};
    if (isRecord(parsed.linkIndex)) {
      for (const [key, entry] of Object.entries(parsed.linkIndex)) {
        const rec = parseLinkRecord(entry);
        if (rec && rec.linkKey === key) {
          linkIndex[key] = rec;
        }
      }
    }
    return {v: 1, active, linkIndex, pendingDelete};
  } catch {
    return EMPTY_STATE;
  }
}

export function writeLiveActivityBindings(state: LiveActivityPersistedState): void {
  // Trim linkIndex to newest MAX_LINK_INDEX_ENTRIES so MMKV stays bounded.
  const entries = Object.values(state.linkIndex)
    .sort((a, b) => b.createdAtMs - a.createdAtMs)
    .slice(0, MAX_LINK_INDEX_ENTRIES);
  const trimmedIndex: Record<string, OpaqueLinkRecord> = {};
  for (const item of entries) {
    trimmedIndex[item.linkKey] = item;
  }
  const normalized: LiveActivityPersistedState = {
    v: 1,
    active: state.active,
    linkIndex: trimmedIndex,
    pendingDelete: state.pendingDelete,
  };
  nonSecretStore().set(
    NON_SECRET_KEYS.liveActivityBindings,
    JSON.stringify(normalized),
  );
}

export function clearLiveActivityBindings(): void {
  nonSecretStore().remove(NON_SECRET_KEYS.liveActivityBindings);
}

export function lookupOpaqueLinkRecord(linkKey: string): OpaqueLinkRecord | null {
  if (!isValidOpaqueLinkKey(linkKey)) return null;
  const state = readLiveActivityBindings();
  const indexed = state.linkIndex[linkKey];
  if (indexed) return indexed;
  if (state.active && state.active.linkKey === linkKey) {
    return {
      linkKey: state.active.linkKey,
      workspaceId: state.active.workspaceId,
      memberId: state.active.memberId,
      channelId: state.active.channelId,
      runId: state.active.runId,
      activityId: state.active.activityId,
      lastKnownStatus: state.active.status,
      createdAtMs: state.active.selectedAtMs,
    };
  }
  return null;
}

export function hasPersistedLiveActivityState(): boolean {
  const state = readLiveActivityBindings();
  return state.active !== null || state.pendingDelete !== null;
}

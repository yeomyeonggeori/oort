import { ApiError, archiveChannel, authedRequest, buildUnarchiveChannelBody, unarchiveChannel, type Channel, type MembershipRole, type UnarchiveChannelOptions } from "../../lib/api";
import { WireShapeError } from "../../lib/wire";
import { serverSaysAbsent } from "../capabilities/serverSurfaces";
import { NetworkError, networkErrorRef, type NetworkErrorRef } from "../../lib/http";
import type { MessageKey } from "../../i18n/generated/messages";
import { CHANNEL_CREATE_FAILURE_KEYS } from "./model";
import { createGuardedQuery, sameSessionStamp, snapshotSessionStamp, type GuardedQueryDiscardReason, type GuardedQueryOptions, type GuardedQuerySettleResult, type GuardedQueryState } from "../../lib/guardedQuery";
import { sessionStamp } from "../../lib/sessionStamp";

/** Scope key isolating channel archive/unarchive transitions and local channel list by workspace. */
export const channelArchiveScopeKey = (workspaceId: string): string => `channel-archive:${workspaceId.trim().toLowerCase()}`;

/** Replace only the matching `(workspaceId, id)` row; append on restore only when absent; never mutate caller array. */
export function applyChannelArchiveUpdate(channels: readonly Channel[], updated: Channel): Channel[] {
  const id = updated.id.toLowerCase(), ws = updated.workspaceId.toLowerCase();
  const idx = channels.findIndex((row) => row.id.toLowerCase() === id && row.workspaceId.toLowerCase() === ws);
  if (idx >= 0) { const next = channels.slice(); next[idx] = updated; return next; }
  return updated.archivedAtMs === undefined ? [...channels, updated] : channels.slice();
}

export interface ChannelArchiveActionResult extends GuardedQuerySettleResult<Channel> { readonly error: unknown; readonly channels: readonly Channel[] }
export interface ChannelArchiveController {
  getState(): GuardedQueryState<Channel>; channels(): readonly Channel[]; lastChannel(): Channel | null;
  setChannels(workspaceId: string, rows: readonly Channel[]): void; subscribe(listener: (state: GuardedQueryState<Channel>) => void): () => void;
  archive(workspaceId: string, channelId: string): Promise<ChannelArchiveActionResult>;
  unarchive(workspaceId: string, channelId: string, options?: Omit<UnarchiveChannelOptions, "signal">): Promise<ChannelArchiveActionResult>;
  purgeScope(nextScopeKey?: string): void; syncSession(): GuardedQueryState<Channel>;
}

/** Guarded controller keeping local channel list immutable on refusals, failures, and late 200s (#7884). */
export function createChannelArchiveController(options: GuardedQueryOptions = {}): ChannelArchiveController {
  const readStamp = options.readSessionStamp ?? sessionStamp, query = createGuardedQuery<Channel>(options);
  let listScopeKey = options.scopeKey ?? "", listSession = snapshotSessionStamp(readStamp()), list: readonly Channel[] = [];
  const syncBoundary = (nextScopeKey?: string): void => {
    const current = snapshotSessionStamp(readStamp());
    if (!sameSessionStamp(listSession, current) || (nextScopeKey !== undefined && nextScopeKey !== listScopeKey)) {
      list = []; listSession = current; if (nextScopeKey !== undefined) listScopeKey = nextScopeKey;
    }
  };
  const execute = async (workspaceId: string, runAction: (signal: AbortSignal) => Promise<Channel>): Promise<ChannelArchiveActionResult> => {
    const scopeKey = channelArchiveScopeKey(workspaceId); syncBoundary(scopeKey);
    let caught: unknown = undefined;
    const settled = await query.run(async ({ signal }) => { try { return await runAction(signal); } catch (err) { caught = err; throw err; } }, { scopeKey });
    syncBoundary();
    const currentState = query.getState();
    const boundaryMatches =
      currentState === settled.state &&
      listScopeKey === scopeKey &&
      sameSessionStamp(listSession, settled.state.session);
    if (!boundaryMatches) {
      const discardReason: GuardedQueryDiscardReason =
        !sameSessionStamp(listSession, settled.state.session) ||
        !sameSessionStamp(currentState.session, settled.state.session) ||
        (!settled.applied && settled.discardReason === "session_mismatch")
          ? "session_mismatch"
          : listScopeKey !== scopeKey || currentState.scopeKey !== scopeKey || currentState.scopeEpoch !== settled.state.scopeEpoch
            ? "scope_mismatch"
            : currentState.status === "denied"
              ? "denied_lock"
              : (settled.discardReason ?? "stale_seq");
      return { state: currentState, applied: false, discardReason, error: caught, channels: list };
    }
    if (settled.applied && settled.state.status === "granted") list = applyChannelArchiveUpdate(list, settled.state.data);
    return { ...settled, error: caught, channels: list };
  };
  return {
    getState: () => { syncBoundary(); return query.getState(); }, channels: () => { syncBoundary(); query.getState(); return list; },
    lastChannel: () => { syncBoundary(); const s = query.getState(); return s.status === "granted" ? s.data : null; },
    setChannels(workspaceId, rows) {
      const ws = workspaceId.trim().toLowerCase(), scopeKey = channelArchiveScopeKey(ws), current = snapshotSessionStamp(readStamp());
      const needsPurge = query.getState().scopeKey !== scopeKey || !sameSessionStamp(listSession, current);
      listScopeKey = scopeKey; listSession = current; list = rows.filter((row) => row.workspaceId.trim().toLowerCase() === ws);
      if (needsPurge) query.purgeScope(scopeKey);
    },
    subscribe: (listener) => query.subscribe(listener),
    archive: (workspaceId, channelId) => execute(workspaceId, (signal) => archiveChannel(workspaceId, channelId, { signal })),
    unarchive: async (workspaceId, channelId, unarchiveOptions = {}) => { buildUnarchiveChannelBody(unarchiveOptions); return execute(workspaceId, (signal) => unarchiveChannel(workspaceId, channelId, { ...unarchiveOptions, signal })); },
    purgeScope(nextScopeKey) { list = []; if (nextScopeKey !== undefined) listScopeKey = nextScopeKey; listSession = snapshotSessionStamp(readStamp()); query.purgeScope(nextScopeKey); },
    syncSession() { syncBoundary(); return query.syncSession(); },
  };
}

const isAdmin = (role: MembershipRole | undefined) => role === "owner" || role === "admin";
type ArchiveTarget = Pick<Channel, "kind" | "archivedAtMs" | "isDefault">;

/**
 * 「채널 보관」 문을 세울 채널인가(ADR-0229 R19): 공간 관리자가 든, 기본 채널이 아닌 살아 있는 공개 · 비공개 채널. 역할을 모르면 세우지 않는다.
 * 서버는 그 채널의 관리자에게도 허락하지만 채널 안의 역할은 목록에 실려 오지 않아 화면이 알 수 없다.
 */
export const canArchiveChannel = (channel: ArchiveTarget, role: MembershipRole | undefined): boolean =>
  isAdmin(role) && channel.kind !== "dm" && channel.archivedAtMs === undefined && channel.isDefault !== true;
/** 「되살리기」 문을 세울 채널인가. */
export const canUnarchiveChannel = (channel: ArchiveTarget, role: MembershipRole | undefined): boolean =>
  isAdmin(role) && channel.kind !== "dm" && channel.archivedAtMs !== undefined;

/**
 * 이 서버가 채널 보관을 켜 두었는가(`MOMO_CHANNEL_ARCHIVE_ENABLED`, 기본 꺼짐). 켜짐을 알려 주는 값이 서버에 따로 없어 **바꾸는 것 없이** 묻는다:
 * 채널 id 자리에 id 가 아닌 글자(`-`)를 넣어 되살리기를 부른다. 서버는 스위치를 가장 먼저 보고(꺼짐 · 경로 없음 = 404), 그다음에 id 의 꼴을 보며
 * (켜짐 = 400), 둘 다 DB 에 닿기 전이다. 가리키는 채널이 없으므로 무엇도 되살아날 수 없고 감사 기록도 남지 않는다. 역할은 DB 안에서 보므로
 * 일반 멤버도 같은 답을 받는다. 이 차례는 웹의 `channelArchiveRoutes.test.ts` 가 서버 소스를 읽어 잡아 둔다.
 *
 * 그 밖의 답(한도 · 5xx · 끊김)은 스위치에 대한 말이 아니므로 던진다: 앞서 받은 답이 지워지지 않는다.
 */
export async function readChannelArchiveSwitch(workspaceId: string, signal?: AbortSignal): Promise<"on" | "off"> {
  try {
    await authedRequest(`/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/-/unarchive`, { method: "POST", cache: "no-store", ...(signal ? { signal } : {}) });
  } catch (error) {
    if (serverSaysAbsent(error)) return "off";
    if (error instanceof ApiError && error.status === 400) return "on";
    throw error;
  }
  throw new WireShapeError();
}

export type ChannelArchiveFailureKind = "unavailable" | "defaultLocked" | "nameTaken" | "generalLocked" | "forbidden" | "rateLimited" | "network" | "generic";
export interface ChannelArchiveFailure {
  kind: ChannelArchiveFailureKind;
  key: Extract<MessageKey, `channels.archive.${string}` | "channels.rename.generalReserved"> | typeof CHANNEL_CREATE_FAILURE_KEYS.duplicate | typeof CHANNEL_CREATE_FAILURE_KEYS.rateLimited;
  /** `network` 의 `{reason}` 사전 참조. */
  reasonRef?: NetworkErrorRef;
}

/** 거절된 보관 · 되살리기의 말. 404는 서버가 이 기능을 꺼 두었거나(`MOMO_CHANNEL_ARCHIVE_ENABLED`) 닿지 않는 채널이다: 서버가 둘을 같은 답으로 준다. */
export function channelArchiveFailure(error: unknown): ChannelArchiveFailure {
  if (error instanceof NetworkError) return { kind: "network", key: "channels.archive.network", reasonRef: networkErrorRef(error) };
  if (!(error instanceof ApiError)) return { kind: "generic", key: "channels.archive.generic" };
  if (error.status === 409 && error.code === "default_channel_not_archivable") return { kind: "defaultLocked", key: "channels.archive.defaultLocked" };
  if (error.status === 409 && error.code === "channel_name_conflict") return { kind: "nameTaken", key: CHANNEL_CREATE_FAILURE_KEYS.duplicate };
  if (error.status === 409 && error.code === "general_channel_locked") return { kind: "generalLocked", key: "channels.rename.generalReserved" };
  if (error.status === 404) return { kind: "unavailable", key: "channels.archive.unavailable" };
  if (error.status === 403) return { kind: "forbidden", key: "channels.archive.forbidden" };
  if (error.status === 429) return { kind: "rateLimited", key: CHANNEL_CREATE_FAILURE_KEYS.rateLimited };
  return { kind: "generic", key: "channels.archive.generic" };
}

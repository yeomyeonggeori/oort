import koSettings from "../../i18n/catalogs/ko-KR/settings.json";
// =============================================================================
// 이 맥을 작업 호스트로 (ADR-0188 D2 · R1, #2778).
//
// The desktop shell carries `momo-workd` and reports what this Mac is
// (`work_host_status`). The server's registry says whether the host is online
// (90 s heartbeat window). This module turns the two into ONE state the settings
// block renders, so 「등록됐지만 오프라인」 and 「아직 없음」 can never be the same
// sentence (planner decision on #2778, design-review #2886 M-1·M-2).
//
// Pure: no shell call, no fetch. The shell bridge lives in clients/web.
// =============================================================================

import type { WorkHost } from "./api";

/** `work_host_status`, as the shell sends it (`work_host.rs` `LocalStatus`). */
export interface LocalWorkHostStatus {
  sidecar: boolean;
  registered: {
    hostId: string;
    workspaceId: string;
    ownerMemberId: string;
    serverUrl: string;
    /**
     * The account slot and the generation that filled it, when this Mac was
     * registered from slot 2..9 (ADR-0227 마3-23, #6176). Absent or null:
     * slot 1, a registration from before account slots, or a record the shell
     * could not read — the owner identity above decides.
     */
    accountSlot?: number | null;
    accountGeneration?: string | null;
    /** The shell found an owner record it could not read: no account is the owner, clearing is all it takes. */
    ownerRecordUnreadable?: boolean;
  } | null;
  /** A state file that is there and cannot be read — not "not registered" (#6176). */
  registrationUnreadable?: boolean;
  running: boolean;
  heartbeat: { lastOkAtMs: number | null; failing: boolean } | null;
  adapters: { key: string; executable: string; found: boolean }[];
  /** Configured tool allowlist keys from `workd.json` when registered (#7463). */
  allowedTools?: string[] | null;
  workFolder: string;
  displayNameSuggestion: string;
}

/** `work_host_sync_tools`'s answer (#7704): tool keys only and running state. */
export interface LocalWorkHostToolsSynced {
  allowedTools: string[];
  running: boolean;
}

/**
 * Adapters found on this Mac that are missing from the registered host's
 * allowlist (`workd.json` `tools`, #7704). Empty when unregistered, when the
 * allowlist is unavailable (`null`/`undefined`), or when every found adapter
 * is already allowed.
 */
export function unallowedFoundAdapters(local: LocalWorkHostStatus): string[] {
  if (!local.registered || !Array.isArray(local.allowedTools)) return [];
  const allowed = new Set(local.allowedTools.map((tool) => tool.toLowerCase()));
  return local.adapters
    .filter((adapter) => adapter.found && !allowed.has(adapter.key.toLowerCase()))
    .map((adapter) => adapter.key);
}

/**
 * Count active remote work sessions running on `hostId` (excludes local PTYs
 * and ended/orphaned sessions, #7704).
 */
export function countActiveRemoteSessionsOnHost(
  sessions: readonly { hostId: string; status: string; origin?: string }[],
  hostId: string
): number {
  return sessions.filter(
    (session) =>
      sameId(session.hostId, hostId) &&
      (session.status === "running" || session.status === "idle") &&
      session.origin !== "local_pty"
  ).length;
}

export type ThisMacState =
  /** This build has no `momo-workd` (a development build without the sidecar). */
  | { kind: "no_sidecar" }
  /** Not registered. `ready`: an ACP adapter was found, so it can be. */
  | { kind: "not_registered"; ready: boolean }
  /** The shell could not read this Mac's registration: clearing it is the only way on (#6176). */
  | { kind: "unreadable" }
  /** Registered to another workspace or server than the one open now. */
  | { kind: "elsewhere" }
  /** Registered here, but the server revoked the row (or no longer has it). */
  | { kind: "revoked" }
  /** Registered, not online. `stopped`: the app is not running it. */
  | {
      kind: "offline";
      reason: "stopped" | "not_reaching_server";
      lastSeenAtMs?: number;
    }
  | { kind: "online" };

function sameId(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * The one state for the block.
 *
 * `registry` is the server's list, or `undefined` while it has not answered;
 * `serverOrigin` the origin this app talks to. Online is the SERVER's word when
 * it has one (the list polls at half the heartbeat window); until then the local
 * heartbeat decides, so a fresh registration does not read as offline for 30 s.
 */
export function thisMacState(
  local: LocalWorkHostStatus,
  registry: WorkHost[] | undefined,
  workspaceId: string,
  serverOrigin: string
): ThisMacState {
  if (!local.sidecar) return { kind: "no_sidecar" };
  const registered = local.registered;
  if (!registered && local.registrationUnreadable) return { kind: "unreadable" };
  if (!registered) {
    return {
      kind: "not_registered",
      ready: local.adapters.some((adapter) => adapter.found),
    };
  }
  if (
    !sameId(registered.workspaceId, workspaceId) ||
    !sameOrigin(registered.serverUrl, serverOrigin)
  ) {
    return { kind: "elsewhere" };
  }
  const row = registry?.find((host) => sameId(host.id, registered.hostId));
  if (registry && (!row || row.revokedAtMs)) return { kind: "revoked" };
  if (!local.running) {
    return { kind: "offline", reason: "stopped", lastSeenAtMs: row?.lastSeenAtMs };
  }
  const localOk = local.heartbeat !== null && !local.heartbeat.failing;
  const online = row ? row.online || localOk : localOk;
  if (online) return { kind: "online" };
  return {
    kind: "offline",
    reason: "not_reaching_server",
    lastSeenAtMs: row?.lastSeenAtMs ?? local.heartbeat?.lastOkAtMs ?? undefined,
  };
}

/** An account on this device as a work-host command names it (`work_host.rs` `OwnerClaim`). */
export interface WorkHostAccount {
  slot: number;
  generation: string;
  workspaceId: string;
  memberId: string;
  /** The server origin the account signed in on (#6176): the same ids on another server are another account. */
  origin: string;
  /** The registration the screen judged the command against; the shell refuses one replaced since. */
  hostId?: string;
}

/**
 * Whose work host this Mac is, from this account's side (ADR-0227 마3-23, #6176):
 *   none    nothing registered;
 *   mine    the current account registered it — the block as it always was;
 *   other   another account on this device did — the shell refuses this one's
 *           commands, and the block says whose it is;
 *   orphan  the account that registered it is not on this device any more —
 *           any account may clear the registration, and only that.
 * The owner is the registration's identity (workspace, member) and, when the
 * shell recorded them, its slot and generation: a slot number is reused by
 * the next account added, an identity and a generation are not.
 */
export type WorkHostOwnership =
  | { kind: "none" }
  | { kind: "mine" }
  | { kind: "other"; slot: number }
  | { kind: "orphan" }
  /** The registration or its owner record could not be read: no account is its owner (#6176). */
  | { kind: "unreadable" };

export function workHostOwnership(
  local: LocalWorkHostStatus,
  current: WorkHostAccount | null,
  accounts: readonly WorkHostAccount[]
): WorkHostOwnership {
  const registered = local.registered;
  if (!registered) return local.registrationUnreadable ? { kind: "unreadable" } : { kind: "none" };
  if (registered.ownerRecordUnreadable) return { kind: "unreadable" };
  const owns = (account: WorkHostAccount) =>
    sameOrigin(account.origin, registered.serverUrl) &&
    sameId(account.workspaceId, registered.workspaceId) &&
    sameId(account.memberId, registered.ownerMemberId) &&
    (registered.accountGeneration
      ? account.slot === registered.accountSlot && account.generation === registered.accountGeneration
      : true);
  if (current && owns(current)) return { kind: "mine" };
  const other = accounts.find(owns);
  return other ? { kind: "other", slot: other.slot } : { kind: "orphan" };
}

export type ThisMacErrorKey =
  | "settings.thisMac.changed"
  | "settings.thisMac.ownerRecordFailed"
  | "settings.thisMac.errorNoAcpAdapter"
  | "settings.thisMac.errorAlreadyRegistered"
  | "settings.thisMac.errorNotSignedIn"
  | "settings.thisMac.errorServerUrlInvalid"
  | "settings.thisMac.errorDisplayNameInvalid"
  | "settings.thisMac.errorSidecarMissing"
  | "settings.thisMac.errorTimeout"
  | "settings.thisMac.errorRegisterFailed"
  | "settings.thisMac.errorForgetFailed"
  | "settings.thisMac.errorSyncToolsEmpty"
  | "settings.thisMac.errorConfigUnreadable"
  | "settings.thisMac.errorOtherAccount"
  | "settings.thisMac.errorNotRegistered"
  | "settings.thisMac.errorUnsupportedPlatform"
  | "settings.thisMac.errorDefault";

/** Map a desktop work-host error code to its i18n catalog key. */
export function thisMacErrorKey(code: string): ThisMacErrorKey {
  const head = code.split(":")[0]?.trim() ?? code;
  switch (head) {
    case "no_acp_adapter":
      return "settings.thisMac.errorNoAcpAdapter";
    case "already_registered":
      return "settings.thisMac.errorAlreadyRegistered";
    case "not_signed_in":
      return "settings.thisMac.errorNotSignedIn";
    case "server_url_invalid":
      return "settings.thisMac.errorServerUrlInvalid";
    case "display_name_invalid":
      return "settings.thisMac.errorDisplayNameInvalid";
    case "sidecar_missing":
      return "settings.thisMac.errorSidecarMissing";
    case "timeout":
      return "settings.thisMac.errorTimeout";
    case "register_failed":
      return "settings.thisMac.errorRegisterFailed";
    case "work_host_changed":
      return "settings.thisMac.changed";
    case "owner_record_failed":
      return "settings.thisMac.ownerRecordFailed";
    case "forget_failed":
      return "settings.thisMac.errorForgetFailed";
    case "sync_tools_empty":
      return "settings.thisMac.errorSyncToolsEmpty";
    case "work_host_config_unreadable":
      return "settings.thisMac.errorConfigUnreadable";
    case "work_host_other_account":
      return "settings.thisMac.errorOtherAccount";
    case "not_registered":
      return "settings.thisMac.errorNotRegistered";
    case "unsupported_platform":
      return "settings.thisMac.errorUnsupportedPlatform";
    default:
      return "settings.thisMac.errorDefault";
  }
}

/** The shell's error codes, in words a person can act on. */
export function thisMacErrorMessage(
  code: string,
  format?: (key: ThisMacErrorKey) => string
): string {
  const key = thisMacErrorKey(code);
  return format?.(key) ?? koSettings[key];
}

// ---- owner notices (ADR-0188 D2: 「등록 사실을 소유자의 모든 기기에 알린다」) ----

/** The owner's user-limited channel; the realtime token's `sub` is this id. */
export function workHostNoticeChannelName(memberId: string): string {
  return `user:work-host#${memberId.toUpperCase()}`;
}

export interface WorkHostNotice {
  type: "work_host.registered" | "work_host.revoked";
  hostId: string;
  workspaceId: string;
  displayName: string;
  actorMemberId: string;
}

/** A publication on that channel, or `null` for anything else. */
export function asWorkHostNotice(data: unknown): WorkHostNotice | null {
  if (!data || typeof data !== "object") return null;
  const frame = data as { type?: unknown; payload?: Record<string, unknown> };
  if (frame.type !== "work_host.registered" && frame.type !== "work_host.revoked") {
    return null;
  }
  const p = frame.payload;
  if (!p || typeof p !== "object") return null;
  const text = (key: string) => (typeof p[key] === "string" ? (p[key] as string) : null);
  const hostId = text("host_id");
  const workspaceId = text("workspace_id");
  const displayName = text("display_name");
  const actorMemberId = text("actor_member_id");
  if (!hostId || !workspaceId || displayName === null || !actorMemberId) return null;
  return { type: frame.type, hostId, workspaceId, displayName, actorMemberId };
}

/** The OS notification for a notice. */
export function workHostNoticeText(
  notice: WorkHostNotice,
  selfMemberId: string
): { title: string; body: string } {
  const byMe = sameId(notice.actorMemberId, selfMemberId);
  if (notice.type === "work_host.registered") {
    return {
      title: "작업 호스트가 등록됐어요",
      body: `${notice.displayName}. 직접 등록하지 않았다면 설정의 코드 실행 호스트에서 해지하세요.`,
    };
  }
  return {
    title: "작업 호스트 등록이 해지됐어요",
    body: byMe
      ? `${notice.displayName}. 이 호스트로는 더 이상 작업이 가지 않아요.`
      : `${notice.displayName}. 관리자가 해지했어요. 이 호스트로는 더 이상 작업이 가지 않아요.`,
  };
}

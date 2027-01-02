// =============================================================================
// REST client for the canonical web UI (ADR-0133 §1; originated in the MOMO-595
// P0 spike against momowebqa).
//
// Contract source of truth: server Routes + docs/api/openapi.yaml, mirrored by
// the ADR-0119 client at f399e417:clients/web-legacy/src/api. Quirks preserved on purpose:
//   - message ordering authority is `seq` (gapless per channel);
//   - `?before=<seq>` reads OLDER history DESCENDING; `?after=<seq>` backfill is
//     ASCENDING (used to heal realtime gaps);
//   - UUID casing crosses the wire mixed (Swift = UPPER, PG JSON = lower):
//     compare case-insensitively (uuidEq);
//   - the realtime WS URL is authoritative from login, never derived.
//
// Token policy (M9): the access token is kept in memory only and the refresh
// token rotates single-use through POST /v1/auth/refresh. Storage, the XSS
// bound and the deferred Tauri keychain path are documented in ./session.ts,
// ported from f399e417:clients/web-legacy/src/api/client.ts.
//
// Base address (P2, MOMO-604): every path below is relative to `apiBase()`,
// read at call time rather than captured at import. Same-origin stays the
// default (empty base = the existing web deployment and dev proxy); the connect
// screen can point this device at another server, and the Tauri shell must.
// =============================================================================

import { resolveVerifiedBrandBadge, type VerifiedAgentBrandBadge } from "../features/hostedAgents/brand";
import {
  fetchWithDeadline,
  NetworkError,
  networkErrorRef,
  parseRetryAfterSeconds,
  REQUEST_TIMEOUT_MS,
  type HttpResponse,
  type NetworkErrorRef,
} from "./http";
import {
  absoluteApiBase,
  apiBase,
  coreSession,
  type AccountPort,
  type RefreshDeviceProof,
} from "../runtime/host";
import { attachmentMediaFromWire } from "./attachmentMedia";
import { parseExecutionPlan, type SpawnExecutionPlan } from "./executionPlan";
import { restoredLoginResponse } from "./sessionModel";
import { tokenExpiresAtMs } from "./tokenLifetime";
import {
  accountStillHolds,
  anotherSessionStored,
  currentAccount,
  isCurrentSession,
  nextSessionEpoch,
  sessionStamp,
  type SessionStamp,
} from "./sessionStamp";
import {
  assertOwnOrigin,
  AUTHED_REDIRECT,
  bearerHeaders,
  bindCredential,
  bindingOfAccount,
  credentialUrl,
  currentPin,
  isRedirectAnswer,
  pinOfIssuer,
  type OriginPin,
} from "./requestBinding";
import {
  isUnfurlProxyPath,
  messageUnfurlFromWire,
  unfurlPreviewFromWire,
  type MessageUnfurl,
  type UnfurlPreview,
  type WorkspaceUnfurlSettings,
} from "../features/timeline/unfurl";
import {
  presenceWriteBody,
  type PresenceSnapshot,
  type PresenceWrite,
} from "../features/presence/customStatus";
// PresenceSnapshot / PresenceWrite are the GET/PUT shapes of the same surface.
import {
  inboxQueryString,
  isInboxAbsentStatus,
  parseInboxItemRead,
  parseInboxPage,
  parseInboxReadAll,
  parseMentionRenotifyResponse,
  type InboxItemReadResult,
  type InboxQuery,
  type InboxReadAllResult,
  type MentionRenotifyReceipt,
  type ServerInboxPage,
} from "../features/inbox/serverInbox";
import {
  arrayField,
  bool,
  num,
  record,
  responseRecord,
  str,
  stringArrayField,
  WireShapeError,
} from "./wire";
import {
  parseAgentToolCatalog,
  type AgentToolCatalogEntry,
} from "../features/agents/toolCatalog";
import { normalizeWorkRunInput, type WorkRunDraft } from "../features/agents/workRunRequest";
import { APPROVAL_AVATAR_PREVIEW_PATH } from "../features/approvals/avatarPreview";
import { parseAliases } from "../features/routing/helperAliases";
import {
  chunkMessageIdsForResolve, messageRefStubsFromWire, pendingOriginRefMessageIds,
  RESOLVE_MESSAGE_REFS_BATCH_SIZE, resolvedMessageRefsFromWire,
  type MessageRefKind, type MessageRefRole, type MessageRefStub,
  type OriginRefMessageShape, type ResolvedMessageRef, type ResolveMessageRefsResponse,
} from "../features/timeline/originRef";

export { RESOLVE_MESSAGE_REFS_BATCH_SIZE };
export type {
  AgentToolCatalogEntry, MessageRefKind, MessageRefRole, MessageRefStub,
  ResolvedMessageRef, ResolveMessageRefsResponse,
};

export type { PresenceSnapshot, PresenceWrite } from "../features/presence/customStatus";

export interface Member {
  id: string;
  workspaceId: string;
  kind: "human" | "agent";
  displayName: string;
  handle: string;
}

export interface LoginResponse {
  accessToken: string;
  refreshToken: string;
  member: Member;
  realtimeWebSocketUrl: string;
}

/** POST /v1/join: a session plus whether this call created the member row. */
export type JoinResponse = LoginResponse & { createdMember: boolean };

/** Workspace membership role (openapi MembershipRole). Absent on older rows. */
export type MembershipRole = "owner" | "admin" | "member" | "guest";

/**
 * Declared presence status ③ (ADR-0160). The **durable intent**, not the dot on
 * screen: `auto` means "no manual override" and resolves to online/offline by
 * availability, `away`/`dnd` are the two manual overrides. The effective dot is
 * `f(this, availability)`, computed at the render edge and never stored — the
 * wire carries only this intent. Human only; an agent's liveness is its
 * `agent_run`, so its roster row omits the field entirely.
 */
export type PresenceStatus = "auto" | "away" | "dnd";

/** The three labels a client may send, for a runtime membership test. */
export const PRESENCE_STATUSES: readonly PresenceStatus[] = ["auto", "away", "dnd"];

export function isPresenceStatus(value: unknown): value is PresenceStatus {
  return (
    value === "auto" || value === "away" || value === "dnd"
  );
}

/**
 * Roster entry (GET /roster). Superset of `Member`: adds the agent/human split
 * fields the sidebar and timeline need to attribute a message to a real member
 * (display name, handle, owner) instead of a raw uuid prefix.
 */
export interface RosterMember {
  /** 사람이 고른 에이전트 얼굴. 연결이 끊겨도 명부에 남는다. */
  product?: VerifiedAgentBrandBadge;
  id: string;
  workspaceId: string;
  kind: "human" | "agent";
  status: "active" | "invited" | "suspended" | "deleted";
  displayName: string;
  handle: string;
  avatarUrl?: string;
  /** Workspace role, as the roster projection reports it. */
  role?: MembershipRole;
  /**
   * Humans only (openapi `RosterMember.email`): the sign-in address. The server sends it to every
   * reader of the roster today; who may SEE it is the client gate `profileEmail` (guests do not, #5780).
   * Absent for agents and on servers that predate the column; a non-string drops the column.
   */
  email?: string;
  channelCount: number;
  channelIds: string[];
  capabilities: string[];
  /** ADR-0251. An empty list explicitly needs no consent. */
  aiConsentTargets?: readonly { key: string }[];
  /** AgentExecutionPlace (ADR-0228). Older rosters omit it. */
  executionPlace?: string;
  /** AgentAuthLocation (ADR-0228). Older rosters omit it. */
  authLocation?: string;
  /** Agents only: the human accountable for this agent (ADR-0131). */
  ownerHumanId?: string;
  classification?: "personal" | "team";
  classificationStatus?: "classified" | "pending";
  agentModel?: string;
  /**
   * AI 허브 읽기 계약(AIH-2, #3392). 에이전트 행에만 실린다. 값은 서버 문자열을 그대로 받고,
   * 해석은 코어 `classifyAiAgent` 가 한다(모르는 값은 부재와 같다). 구서버는 보내지 않는다.
   */
  /** `subscription` | `team_key` | `external` | `personal_key` | `instance_default`. */
  brain?: string;
  /** `owner_only` | `everyone`. */
  callableBy?: string;
  /** 구독으로 쓰는 에이전트의 소유자. 손님에게는 명부에 없는 소유자가 빠진다. */
  owner?: { id: string; displayName: string };
  /** 에이전트 자격이 최근 10분 안에 Agent Port 에 닿았는가(추정). 손님에게는 없다. */
  hostOnline?: boolean;
  /** 이 에이전트의 brain 이 이 서버에서 지금 쓸 수 없는 이유(`claude_subscription_agent_paused`). */
  brainUnavailableReason?: string;
  /**
   * Agents only: is this agent asleep (goal SRV-R2)?
   *
   * ABSENT is a real answer here, not a default waiting to be filled in. The
   * server carries the column only for `kind === "agent"` — `CASE WHEN m.kind =
   * 'agent' THEN COALESCE(ap.paused, false) END` — so a human has no such fact
   * at all, and a server that predates that projection sends it for nobody.
   *
   * Reading a missing field as `false` is exactly how every agent on an older
   * server would be reported awake, which is the lie the server side went out of
   * its way to avoid (its own red proof was a stray `COALESCE` leaking
   * `paused: false` onto humans). Optional here for the same reason, and every
   * consumer goes through `rosterPaused` rather than touching it directly.
   */
  paused?: boolean;
  /**
   * Declared presence status ③ (ADR-0160), human only.
   *
   * ABSENT is a real answer, exactly like `paused`: the server carries the
   * column only for `kind === "human"`, and a server that predates the projection
   * sends it for nobody. So `undefined` means "no declared status to show" — the
   * effective dot then falls back to availability alone — and is never read as a
   * default. Consumers go through `effectivePresence` rather than touching this.
   */
  presenceStatus?: PresenceStatus;
  /**
   * Availability ② (ADR-0160, #4692), human only: does this person have a live
   * connection to the workspace right now? The second input of the dot
   * (`f(presenceStatus, online)`), never stored and never the effective value.
   *
   * **ABSENT is not `false`.** The server omits the key for agents and for every
   * row of a response whose availability it could not establish (no broker
   * credential, broker slow or down), and an older server never sends it. So
   * `undefined` means "unknown": draw no dot. Only `false` means the broker
   * answered and there is no connection. Reading absence as `false` would paint
   * every colleague offline whenever Centrifugo hiccups. Consumers go through
   * `humanPresenceDot` rather than touching this.
   */
  online?: boolean;
  /**
   * ADR-0124 증보 2: when a running DND ends (epoch ms). Present only while
   * `presenceStatus` is `dnd` with an expiry ahead; past it, treat the member
   * as `auto` (the server sends no event at expiry).
   */
  dndUntilMs?: number;
  /**
   * Custom status (ADR-0176), human only. Orthogonal to `presenceStatus`.
   * ABSENT means there is nothing to show (unset, expired on the server, or
   * an older projection). Consumers go through `visibleCustomStatus`.
   */
  statusEmoji?: string;
  statusText?: string;
  statusExpiresAtMs?: number;
  /**
   * Agents only (ADR-0186 증보 v3 V3-2): the agent's one-line intro. Plain
   * text: never auto-link, mention-parse or render markdown in it.
   */
  tagline?: string;
  /** Agents only (V3-2): the agent's own role label, plain text. */
  roleLabel?: string;
  /** Agents only (V3-2a): a server avatar preset id. An uploaded image wins. */
  avatarPreset?: string;
  /**
   * Agents only (ADR-0201 증보 v2 H2): the other names this member answers to,
   * e.g. the team AI's `oort`·`오르트`·`claude`. Only aliases the server actually
   * registered (a real member's handle always wins). Normalised (NFC, lower case)
   * by `parseAliases`; absent on servers that predate the alias table, and every
   * consumer goes through `features/routing/helperAliases`.
   */
  aliases?: string[];
  /**
   * #6826 (ADR-0201 증보 2026-12-10 KM-V1): `true` on exactly one row — the team AI the server
   * seated as the workspace's default identity (코메토). Absent on every other row and on servers
   * that predate it. Anything but `true` drops the column (`sanitizeRosterMember`), so a
   * non-literal can never turn another agent's face into the brand face.
   */
  defaultIdentity?: true;
  /**
   * #6826 (KM-V2): on the default-identity row only — `true` while the team AI key does not
   * open, `false` once it does. **Not `paused`** (that is the admin switch). ABSENT means the
   * server recorded no verdict: say nothing about sleep (`defaultIdentityAsleep`).
   */
  asleep?: boolean;
  createdAtMs: number;
  updatedAtMs: number;
}

/**
 * Drop a `paused` that is not a boolean, and keep the row.
 *
 * The field is one optional column on a row that also carries the member's
 * identity, their channels and their role. Refusing the whole row over it — the
 * first cut of goal RN-C1 did exactly that — trades a small lie for a much
 * bigger one: the agent vanishes from the roster, the 에이전트 목록 says
 * 「아직 에이전트가 없습니다」, and the sidebar loses a member who is right there.
 * "Cannot read one column" and "does not exist" are not the same statement.
 *
 * Dropping it lands the row in the arm that already exists for exactly this
 * situation: `paused === undefined` means the list did not carry the fact, and
 * the row reads 상태를 볼 수 없음. What must never happen is `"false"` (a string)
 * surviving as a truthy value on the one screen whose job is to say whether an
 * agent is asleep.
 */
function sanitizeRosterMember(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  let row = value as Record<string, unknown>;
  if ("product" in row && (row.kind !== "agent" || resolveVerifiedBrandBadge(row.product) === null)) {
    const { product: _unknown, ...rest } = row;
    row = rest;
  }
  // A `paused` that is not a boolean drops out (see the doc above), keeping the
  // member on the roster rather than deleting them over one unreadable column.
  if ("paused" in row && typeof row.paused !== "boolean") {
    const { paused: _unreadable, ...rest } = row;
    row = rest;
  }
  // Same treatment for a `presenceStatus` the enum does not name: a status this
  // client cannot render is dropped to `undefined` (no declared status) rather
  // than surfaced as a value the effective-dot logic would then have to guess at.
  if ("presenceStatus" in row && !isPresenceStatus(row.presenceStatus)) {
    const { presenceStatus: _unknown, ...rest } = row;
    row = rest;
  }
  // Availability ② (#4692): only a boolean is a statement. Anything else (a string
  // `"false"`, a number, null) drops the column and so reads as unknown, which is
  // the honest reading of a value this client cannot interpret; it must never
  // survive as a truthy value that draws a green dot.
  if ("online" in row && typeof row.online !== "boolean") {
    const { online: _unreadable, ...rest } = row;
    row = rest;
  }
  // Default identity and its sleep verdict (#6826, ADR-0201 KM-V1 · KM-V2): only the literal
  // `true` names the default identity, only a boolean is a verdict. Anything else drops the column.
  if ("defaultIdentity" in row && row.defaultIdentity !== true) {
    const { defaultIdentity: _bad, ...rest } = row;
    row = rest;
  }
  if ("asleep" in row && typeof row.asleep !== "boolean") {
    const { asleep: _bad, ...rest } = row;
    row = rest;
  }
  // Custom-status columns follow the same drop-the-column rule: a bad value
  // must not delete the member. Empty strings stay and `visibleCustomStatus`
  // treats them as absence.
  if ("statusEmoji" in row && typeof row.statusEmoji !== "string") {
    const { statusEmoji: _bad, ...rest } = row;
    row = rest;
  }
  if ("statusText" in row && typeof row.statusText !== "string") {
    const { statusText: _bad, ...rest } = row;
    row = rest;
  }
  if ("classification" in row && row.classification !== "personal" && row.classification !== "team") {
    const { classification: _bad, ...rest } = row;
    row = rest;
  }
  if ("classificationStatus" in row && row.classificationStatus !== "classified" && row.classificationStatus !== "pending") {
    const { classificationStatus: _bad, ...rest } = row;
    row = rest;
  }
  // v3 agent profile text, execution/auth placement (ADR-0228), and the human's email (#5780):
  // a non-string drops the column, never the member.
  for (const key of ["tagline", "roleLabel", "avatarPreset", "email", "executionPlace", "authLocation"] as const) {
    if (key in row && typeof row[key] !== "string") {
      const { [key]: _bad, ...rest } = row;
      row = rest;
    }
  }
  // Aliases (ADR-0201 v2 H2): keep only the grammar the server writes; an
  // unreadable list drops the column, never the member.
  if ("aliases" in row) {
    const aliases = parseAliases(row.aliases);
    const { aliases: _raw, ...rest } = row;
    row = aliases === null ? rest : { ...rest, aliases };
  }
  if (
    "dndUntilMs" in row &&
    (typeof row.dndUntilMs !== "number" || !Number.isFinite(row.dndUntilMs))
  ) {
    const { dndUntilMs: _bad, ...rest } = row;
    row = rest;
  }
  if (
    "statusExpiresAtMs" in row &&
    (typeof row.statusExpiresAtMs !== "number" ||
      !Number.isFinite(row.statusExpiresAtMs))
  ) {
    const { statusExpiresAtMs: _bad, ...rest } = row;
    row = rest;
  }
  return row;
}

function isRosterMember(value: unknown): value is RosterMember {
  const kind = str(value, "kind");
  const status = str(value, "status");
  const channelIds = arrayField(value, "channelIds");
  const capabilities = arrayField(value, "capabilities");
  return (
    str(value, "id") !== undefined &&
    str(value, "workspaceId") !== undefined &&
    (kind === "human" || kind === "agent") &&
    (status === "active" || status === "invited" || status === "suspended" || status === "deleted") &&
    str(value, "displayName") !== undefined &&
    str(value, "handle") !== undefined &&
    num(value, "channelCount") !== undefined &&
    num(value, "createdAtMs") !== undefined &&
    num(value, "updatedAtMs") !== undefined &&
    channelIds !== null && channelIds.every((id) => typeof id === "string") &&
    capabilities !== null && capabilities.every((capability) => typeof capability === "string")
  );
}

export interface Channel {
  id: string;
  workspaceId: string;
  kind: "public" | "private" | "dm";
  name?: string;
  topic?: string;
  dmKey?: string;
  /** 사람이 나가도 그룹이에요. 이 칸이 없는 옛 서버에서만 인원으로 가려요. */
  isGroup?: boolean;
  memberIds?: string[];
  muted: boolean;
  /**
   * ADR-0206 D12 (#4343, additive). 조용히 하기가 끝나는 때(epoch ms). `muted` 이고 기한이 있을 때만 실린다 — 없으면 「계속」이다.
   * 읽을 때는 `features/channels/quiet.ts` 의 `quietUntilOf` 를 지난다.
   */
  mutedUntilMs?: number;
  archivedAtMs?: number;
  /**
   * ADR-0224 D2 (#5837, additive). 정식 멤버가 「채널 둘러보기」에서 찾아 스스로 들어올 수 있는 공개 채널인가.
   * 옛 서버는 싣지 않는다 — 없으면 꺼짐으로 읽는다(지금 동작 그대로).
   */
  browseListed?: boolean;
  /** ADR-0224 D6 (#5837, additive). 새로 합류하는 사람이 자동으로 들어가는 기본 채널인가. 없으면 아니다. */
  isDefault?: boolean;
  /**
   * ADR-0122 증보 2026-09-26 D-H6 (#2763, additive). 이 채널에 서 있는 허들 — 사이드바가 채널을 열지 않고도 어디서 통화 중인지 안다.
   * **와이어 그대로 snake_case**다(채널 DTO의 다른 키는 camelCase지만 이 키만 ADR이 적은 모양이다). `listChannels` 는 이 값을
   * `channelActiveHuddleFromWire` 로 풀어 `activeHuddle` 에 싣고, `channelActiveHuddleOf`(huddleModel)는 `activeHuddle` 과 원시
   * `active_huddle` 둘 다 읽는다.
   */
  active_huddle?: ChannelActiveHuddleWire | null;
  /**
   * ADR-0122 증보 D-H6 (#2763, additive). 이 채널에서 지금 열려 있는 허들 — 사이드바가 채널을 열지 않고 읽는다.
   * `listChannels` 가 wire 의 `active_huddle` 을 `channelActiveHuddleFromWire` 로 풀어 싣는다: 허들이 없거나, 옛 서버가 싣지
   * 않았거나, 모양이 틀리면 `null`. 다른 길(만들기 · 고치기 · 들어가기 · DM 응답)은 풀지 않아 `undefined` 다.
   */
  activeHuddle?: ChannelActiveHuddle | null;
}

/** `Channel.active_huddle`의 와이어 모양 (openapi `ChannelActiveHuddle`). */
export interface ChannelActiveHuddleWire {
  huddle_id: string;
  /** RFC 3339, 밀리초, UTC. */
  started_at: string;
  /** 채널의 살아 있는 활성 멤버인 참가자 수. */
  participant_count: number;
  /** 그 참가자 중 최대 셋, 참가 순서. */
  member_ids: string[];
}

/** ADR-0122 증보 D-H6 — 채널 줄의 진행 중 허들. 그 채널을 읽을 수 있는 사람의 응답에만 실린다. */
export interface ChannelActiveHuddle {
  huddleId: string;
  /** wire `started_at`(RFC 3339)을 epoch ms 로. */
  startedAtMs: number;
  /** 지금 채널에 남아 있는 참가자 수. */
  participantCount: number;
  /** 그중 최대 셋, 참가 순서. */
  memberIds: string[];
}

/**
 * wire `active_huddle`(snake_case, ADR-0122 증보 D-H6)을 읽는다. 없거나(`undefined` · `null`) 모양이 틀리면 `null` —
 * 사이드바는 허들 표시를 그리지 않을 뿐 목록 자체를 버리지 않는다. 모르는 칸은 무시한다.
 */
export function channelActiveHuddleFromWire(value: unknown): ChannelActiveHuddle | null {
  const source = record(value);
  if (source === null) return null;
  const huddleId = str(source, "huddle_id");
  const startedAt = str(source, "started_at");
  const startedAtMs = startedAt === undefined ? Number.NaN : Date.parse(startedAt);
  const participantCount = num(source, "participant_count");
  const memberIds = stringArrayField(source, "member_ids");
  if (
    huddleId === undefined ||
    !Number.isFinite(startedAtMs) ||
    participantCount === undefined ||
    !Number.isInteger(participantCount) ||
    participantCount < 0 ||
    memberIds === null
  ) {
    return null;
  }
  return { huddleId, startedAtMs, participantCount, memberIds: memberIds.slice(0, 3) };
}

/**
 * Read-state projection (ADR-0109 / P7). Unread is SERVER truth, never a local
 * guess: the sidebar renders a count only when this projection supplies one.
 * Wire shape is snake_case here (unlike the camelCase message/channel bodies),
 * so it is normalised on the way in.
 */
export interface ReadState {
  channelId: string;
  lastReadSeq: number;
  latestSeq: number;
  unreadCount: number;
  mentionCount: number;
  /**
   * ADR-0178 D2. Inclusive seq from which this channel is unread. Wire name
   * `marked_unread_before_seq` (always present on a current server, JSON
   * `null` when unmarked). Missing on an older server is treated as unmarked.
   * Do not compose this field here — `effectiveUnreadStartSeq` in
   * `features/readState/model.ts` is the only composition point.
   */
  markedUnreadBeforeSeq: number | null;
  /**
   * ADR-0177 D9 (#4227). The newest seq worth reading (tool calls, system lines and work-session
   * cards do not count; `latestSeq` counts everything). Wire name `latest_readable_seq`.
   *
   * **`undefined` means "this response did not say"**, not zero: an older server, the `PUT
   * read-state` response and the realtime `read_state` frame (ADR-0177 D10: no closure event) all
   * omit it. Only a `GET read-state` row from a server with migration 146 carries it. A merge that
   * replaces a cached row with a response lacking the field must keep the value it already had.
   */
  latestReadableSeq?: number;
  /**
   * ADR-0177 D6/D8 (#4227). The **requesting member's own** DM-closure watermark ("closed having
   * seen up to here"). Wire name `closed_at_seq`. Three distinct states, and the difference between
   * the last two is the point:
   *
   * - `number`: the caller closed this DM at that seq;
   * - `null`: a `GET read-state` row said the caller has NOT closed it (and for every non-DM);
   * - `undefined`: this response did not say (older server, `PUT read-state` response, realtime
   *   frame). Keep what you had — never turn it into `null`, which would reopen a closed DM.
   *
   * Nothing is stored when a DM revives: whether it shows is the comparison of this with
   * `latestReadableSeq` (the shared decision function lands with #4228).
   */
  closedAtSeq?: number | null;
  /**
   * ADR-0124 amendment 4 (#5667). The unread replies, written by other people, in the threads the
   * caller follows in this channel. Wire name `followed_unread_reply_count`. A reply that names the
   * caller is counted here **and** in `mentionCount`.
   *
   * **`undefined` means "this response did not say"**, like `latestReadableSeq`: a server without
   * #5667, the `PUT read-state` response and the realtime `read_state` frame omit it. A merge keeps
   * the cached value; a reader treats a value it never had as `0`.
   */
  followedUnreadReplyCount?: number;
  /**
   * ADR-0177 amendment 2026-11-14 D15/D18. The **requesting member's own** read floor: after
   * 「대화 나가기」 only messages with `seq >= historyFromSeq` reach the caller. Wire name
   * `history_from_seq`. Three states, like `closedAtSeq`:
   *
   * - `number` (≥ 1): the caller left this 1:1 and the floor is here;
   * - `null`: a `GET read-state` row said there is no floor (full history);
   * - `undefined`: this response did not say (a server without the leave route, the `PUT
   *   read-state` response, the realtime frame). Keep what you had — `null` would show a left DM.
   *
   * D21: the key's **presence** on a `GET` row (even with `null`) is how a client knows the server
   * carries 「대화 나가기」 (`dmLeaveMode`).
   */
  historyFromSeq?: number | null;
}

/** ADR-0178 D6. Only `"explicit_open"` is sent; absence means background. */
export type ReadIntent = "explicit_open" | "background";

export interface UpdateReadStateOptions {
  /** D5. Set the mark-unread signal to this existing channel seq. */
  markUnreadBeforeSeq?: number;
  /**
   * D6. Send only `"explicit_open"`. Do not send `"background"` — omitting
   * the field is the wire form of background.
   */
  readIntent?: "explicit_open";
}

/** Thread rollup embedded in a message page (snake_case on the wire). */
export interface ThreadRollup {
  replyCount: number;
  lastReplySeq: number;
  lastReplyAtMs: number;
  /**
   * #4877 — 답글 단 사람, **가장 최근에 단 사람 먼저**, 최대 3명(`participant_ids`). 나간 멤버·지운
   * 멤버의 id도 그대로 온다 — 명부에서 못 푸는 id는 화면이 기존 「알 수 없는 사람」 규칙으로 그린다.
   * 에이전트도 멤버라서 같은 규칙으로 들어 있다.
   *
   * 화면이 읽는 롤업은 두 길에서만 나오고 둘 다 이 값을 **항상** 채운다: `threadRollup()`(서버 요약 — 옛 서버는 두 키를 안
   * 보내서 `[]`·0)과 코어 `liveThreadRollup()`(그 위에 든 새 답글을 얹은 값 — 웹·데스크탑·폰이 같은 함수다). 타입이 선택
   * 필드인 것은 손으로 지은 값(시험·하니스)이 얼굴 없이 설 수 있게 해서일 뿐이다 — 없다는 것은 「얼굴 없음」이지 오류가 아니다.
   */
  participantIds?: string[];
  /**
   * #4877 — 답글 단 **서로 다른** 멤버 수(상한 없음). `participantIds`는 이 중 최근 `min(수, 3)`명이라
   * 화면이 얼굴 뒤에 「+2」를 쓸 수 있다.
   */
  participantCount?: number;
  /**
   * #4889 2단계 — 보는 사람이 **따라가는** 스레드의 안 읽은 답글 수(본인 답글은 세지 않는다). 따라가지
   * 않는 스레드·옛 서버·서버 요약이 없는 루트(방금 달린 첫 답글)에는 없다 — 화면은 값이 없으면 지금 모양 그대로 그린다
   * (강조도 「새 답글 M」 칩도 없이). 0은 「따라가고 있고 새 답글이 없다」다.
   */
  unreadReplyCount?: number;
}

/**
 * 인용된 메시지, 서버가 **읽을 때마다** 다시 만들어 페이지에 동봉한 것
 * (ADR-0148 규칙 3, openapi `QuotedMessage`).
 *
 * 사본이 아니라 참조라서 두 성질이 따라온다: 원본이 수정되면 다음 페이지에서 이
 * 값이 따라 바뀌고, 삭제되면 `body` 없이 `state: "deleted"`로 온다. 그래서 클라가
 * 이것을 저장하면 기록이 아니라 **렌더를 캐시**하는 것이다.
 *
 * 저자는 id로만 온다. 다른 모든 행과 같은 규칙이고(이름은 클라가 이미 들고 있는
 * 명부에서 푼다), 인용 한 줄 때문에 rename에 상하는 두 번째 신원 경로를 만들지
 * 않기 위한 것이다.
 */
export interface QuotedMessage {
  id: string;
  seq: number;
  authorMemberId: string;
  type: Message["type"];
  /** tombstone에는 없다. 삭제는 빠진 본문이 나르고, 플래그가 나르지 않는다. */
  body?: string;
  state: "sent" | "edited" | "deleted" | "failed";
  editedAtMs?: number;
  deletedAtMs?: number;
  /** 규칙 4 — 이 원본이 또 무언가를 인용했다. **표시뿐**이고 대상 id는 없다. */
  quotesAnother?: boolean;
  /**
   * 원본의 `props.kind` 하나. 원본의 props에서 **이것 말고는 오지 않는다**(#1510).
   *
   * 카드 메시지는 평범한 행을 탄다 — `type: "text"`, 본문 없음, 카드는 `props`
   * 안(#1454 완료 리포트). 그래서 위의 어느 칸으로도 묘비와 구별되지 않고,
   * 「본문 없는 text는 지워진 것」이라는 판정이 그 카드를 「삭제된 메시지」로
   * 세운다. 그 둘을 가르는 유일한 신호가 이 필드이고, 서버가 실어 주지 않으면
   * 클라가 단독으로 알아낼 방법이 없다.
   *
   * 카드의 **내용**은 오지 않는다: 요약·불릿·게이트 표는 원본의 것이고, 인용은
   * 두 줄을 그린 뒤 원본으로 보내는 표지판이다(미결 2와 같은 답). 묘비에도 없다 —
   * 지워진 행은 props를 그대로 갖고 있지만, 삭제가 남기는 것은 삭제됐다는 사실
   * 하나뿐이어야 한다(규칙 3).
   */
  propsKind?: string;
  /** 원본의 참조 자리표(ADR-0241 D5). 「○○ 님 요청」 글인지 안다. 옛 서버는 싣지 않는다. */
  refs?: MessageRefStub[];
}

/**
 * ADR-0216 D8 (#4660) · ADR-0222 증보 H2 (#7263) — 서버가 인증된 자격·경로에서 정한
 * 글 보낸 길(`message.sent_via`, openapi `Message.sentVia`).
 *
 * - `"dev"`: 개발자 연결 토큰으로 보낸 글(화면은 「명령줄에서」를 표기 — 도구 이름은 싣지 않는다).
 * - `"server_template"`: 업무 참여 추가 등으로 서버가 사람 이름으로 쓴 틀 글.
 *
 * 앱 세션·에이전트·예약·푸시 답장 등 그 밖의 글은 응답에서 키 자체가 생략된다(`null`을 싣지 않는다).
 * 요청 본문으로 보내지 않는 읽기 전용 값이다.
 */
export type MessageSentVia = "dev" | "server_template";

/**
 * 와이어(`Message.sentVia` · 실시간 `payload.sent_via`)의 보낸 길 값을 닫힌 어휘로 읽는다.
 *
 * 키가 없거나(`undefined` · `null`) 모르는 값이면 `undefined`를 돌려주고 글 자체는 버리지 않는다:
 * 옛 서버 응답이나 뒤 판의 새 값이 와도 글 손실은 0건이다.
 */
export function messageSentViaFromWire(value: unknown): MessageSentVia | undefined {
  return value === "dev" || value === "server_template" ? value : undefined;
}

export interface Message {
  id: string;
  channelId: string;
  rootId?: string;
  /**
   * ADR-0148 — 이 메시지가 **가리키는** 메시지의 id. `rootId`(소속)와 독립이고,
   * 한 메시지가 둘 다 가질 수 있다(규칙 1).
   *
   * 모든 투영에 실린다: 전송 응답, 히스토리, 답글, 그리고 실시간 프레임까지.
   * 아래 `replyTo`와 달리 이쪽이 **영속하는 사실**이다.
   */
  replyToId?: string;
  /**
   * ADR-0148 증보 2026-10-31(#4887) — 보낸 사람이 「대화에도 보내기」를 골랐던 스레드 답글이다. **2026-11-05부터 화면은 이 값을
   * 읽지 않는다**: 이 클라이언트는 더는 켜지 못하고(서버 필드는 호환을 위해 유지), 이미 켜고 보낸 답글도 **스레드에만** 보인다
   * (본류의 행도 한 줄 요약도 없다). 읽는 곳은 「서버가 스레드 요약을 아는가」의 증거(`serverSpeaksThreadHome`)뿐이다.
   *
   * **`true`일 때만 온다 — 켜지 않았으면 키 자체가 없다**(`runEnded`와 같은 모양, `=== true`로 읽는다). 전송 응답·히스토리·답글 페이지·
   * 편집 응답, 그리고 실시간 `message.new`·`message.edited`(`also_in_channel`)에 실린다.
   */
  alsoInChannel?: boolean;
  /**
   * 풀린 인용. 히스토리·답글 페이지에만 있고 전송 응답과 `message.new`에는 없다
   * (서버가 그 둘에서 일부러 뺀다 — 쓰기 경로 안에서 읽기를 한 번 더 하지 않기
   * 위해서다). 그래서 실시간으로 온 인용 답글은 이 값이 없고, 클라가 화면에 이미
   * 들고 있는 행에서 푼다 (`features/timeline/quote.ts` resolveQuote).
   *
   * `message.edited` 프레임과 `PATCH` 응답에도 없다(서버: 「the quote id rides along, the
   * rendered quote comes from the next read」). 거기서 없다는 것은 「인용 없음」이 아니라 「말하지
   * 않음」이므로, `reconcileMessages`가 이미 든 행의 풀린 인용을 잇는다(#4450, `keepHeldProjection`).
   */
  replyTo?: QuotedMessage;
  seq: number;
  hlcTs: number;
  hlcCount: number;
  authorMemberId: string;
  type:
    | "text"
    | "tool_call"
    | "tool_result"
    | "diff"
    | "artifact"
    | "approval_request"
    | "system";
  body?: string;
  state?: "sent" | "edited" | "deleted" | "failed";
  props?: Record<string, unknown>;
  createdAtMs: number;
  editedAtMs?: number;
  deletedAtMs?: number;
  /**
   * ADR-0151 — 이 메시지에 묶인 첨부. 완료된 것만, 만들어진 순서로.
   *
   * **편집이 내는 두 투영만 빼고 모든 투영에 실린다**: 전송 응답, 히스토리, 답글,
   * `message.new` 프레임까지(`message_dto` 주석: 실시간 프레임에서만 첨부를 배우는
   * 클라는 새로고침 한 번에 파일 없는 메시지를 그린다). 그래서 `replyTo`와 달리 이
   * 배열은 그 경로들로 들어온 행에는 있고, 거기서 비어 있다는 것은 첨부가 없다는
   * 뜻이다.
   *
   * **예외는 편집이다**(#4441): `PATCH` 응답과 `message.edited` 프레임은 첨부를 싣지
   * 않는다(편집은 묶인 첨부를 바꾸지 못한다). 거기서 없다는 것은 「없음」이 아니라
   * 「말하지 않음」이므로, `reconcileMessages`가 이미 든 행의 첨부를 잇는다. 이 읽기는
   * 서버에 살아 있는 메시지에서 첨부를 떼는 길이 없다는 사실에 서 있다 — 그런 길이
   * 생기면 명시 신호가 필요하다(`keepHeldProjection` 주석).
   *
   * 업로드 capability URL도 Drive file id도 여기 없다. 바이트로 가는 유일한 길은
   * 인가 프록시(`GET …/attachments/{id}/content`)다.
   */
  attachments?: MessageAttachment[];
  /**
   * 2-hop closure: the reply rollup rides the page, no extra round trip.
   *
   * 편집 투영(`message.edited` 프레임·`PATCH` 응답)에는 없다. 거기서 없다는 것은 「답글 없음」이
   * 아니라 「말하지 않음」이므로, `reconcileMessages`가 이미 든 행의 롤업을 잇는다(#4450,
   * `keepHeldProjection`). 서버는 답글마다 `thread.updated` 를 발행하지만 TS 클라는 그것을 소비하지
   * 않는다(이 화면이 든 답글을 코어 `liveThreadRollup` 이 읽을 때 이 요약 위에 얹는다). 그래서 `message.thread`
   * 는 페이지 읽기에서만 바뀐다.
   */
  thread?: {
    reply_count: number;
    last_reply_seq: number;
    last_reply_at: number;
    /** #4877 — 최근에 답글 단 사람 먼저, 최대 3개. 옛 서버는 보내지 않는다. */
    participant_ids?: string[];
    /** #4877 — 답글 단 서로 다른 멤버 수. 옛 서버는 보내지 않는다. */
    participant_count?: number;
    /**
     * #4889 2단계(owner 10-31 23:49) — **보는 사람 기준** 안 읽은 답글 수. 따라가는 스레드(자동·직접)의
     * 요약에만 실리고(0이어도 실린다), 따라가지 않는 스레드·옛 서버·에이전트·실시간 `thread.updated`
     * (채널 방송이라 사람마다 다른 값을 못 싣는다)에는 없다. 없다는 것은 「0」이 아니라 「말하지 않음」이다.
     */
    unread_reply_count?: number;
  };
  /**
   * ADR-0216 D8 (#4660) · D24 — 서버가 인증된 자격에서 파생한 보낸 길(읽기 전용).
   *
   * 값이 있을 때만 키가 실린다(`"dev"` · `"server_template"`). 앱에서 보낸 글이나 옛 서버 응답에는
   * 키 자체가 없다(없다고 글을 버리지 않는다). 전송 응답·목록·스레드 답글·편집·삭제 응답과
   * 실시간 `message.new` · `message.edited`(`sent_via`)에 모두 실린다.
   */
  sentVia?: MessageSentVia;
  /**
   * #1166 — 이 반쪽 답을 쓴 run 이 **끝났다**고 서버가 말한 것.
   *
   * 페이지 읽기(히스토리·답글)에만, 그리고 `true` 일 때만 실린다. 없다는 것은
   * 세 가지 침묵을 한꺼번에 뜻하므로(스트리밍한 적 없음 · 이미 닫혀서
   * 자기서술적임 · run 이 아직 안 끝남) **없음을 종결로 읽으면 안 된다** —
   * `endedRuns.ts` 가 서 있는 바로 그 규칙이다.
   *
   * 이 값은 화면에 직접 쓰이지 않는다. `features/timeline/streamStop.ts`
   * (`endedStreamRunIds`)가 여기서 run id 를 거두어 호스트의 종결 기록에
   * 심고, 꼬리 판정은 예전처럼 그 기록 하나에 대고 묻는다. 그래야 같은 run 이
   * 쓴 다른 행 — 실시간으로 뒤늦게 도착한 행까지 — 이 같은 답을 받는다.
   */
  runEnded?: boolean;
  /** ADR-0226 D5 (#6366 · #7813): 비민감 참조 자리표 목록(`origin` · `mention`). */
  refs?: MessageRefStub[];
  /** ADR-0226 D5 (#6366 · #7813): 앱 세션 읽기 응답에 함께 실리는 보는 사람 기준 풀린 답. */
  resolvedRefs?: ResolvedMessageRef[];
  /**
   * 글 전송 응답(201)에만 보낸 사람 기준으로 실린다: 허락 대기나 횟수 제한으로 아직 전해지지 않은 에이전트들.
   * 목록 · 실시간 · 편집 응답과 옛 서버에는 없다.
   */
  notDeliveredTo?: MessageNotDeliveredEntry[];
}

export type MessageNotDeliveredReason = "awaiting_consent" | "request_limit";

export interface MessageNotDeliveredEntry {
  agentMemberId: string;
  reason: MessageNotDeliveredReason;
}

function notDeliveredToFromWire(value: unknown): MessageNotDeliveredEntry[] {
  if (!Array.isArray(value)) return [];
  const out: MessageNotDeliveredEntry[] = [];
  for (const item of value) {
    const agentMemberId = str(item, "agentMemberId") ?? str(item, "agent_member_id");
    const reason = str(item, "reason");
    if (
      agentMemberId !== undefined &&
      agentMemberId.trim() !== "" &&
      (reason === "awaiting_consent" || reason === "request_limit")
    ) {
      out.push({ agentMemberId, reason });
    }
  }
  return out;
}

function isMessage(value: unknown): value is Message {
  const type = str(value, "type");
  return (
    str(value, "id") !== undefined &&
    str(value, "channelId") !== undefined &&
    str(value, "authorMemberId") !== undefined &&
    num(value, "seq") !== undefined &&
    num(value, "hlcTs") !== undefined &&
    num(value, "hlcCount") !== undefined &&
    num(value, "createdAtMs") !== undefined &&
    (type === "text" || type === "tool_call" || type === "tool_result" || type === "diff" ||
      type === "artifact" || type === "approval_request" || type === "system")
  );
}

/**
 * REST 응답으로 받은 글의 `sentVia`를 닫힌 어휘로 정규화한다(#7449 · #7454).
 *
 * 빈 응답·객체가 아닌 값·키가 없거나 이미 유효한 값(`"dev"` · `"server_template"`)이면
 * 입력을 그대로 돌려준다. `null`이나 모르는 값이 실려 와도 글 자체는 버리지 않고 `sentVia` 키만 뗀다.
 */
export function normalizeMessageFromWire(message: Message): Message {
  if (
    message === null ||
    typeof message !== "object" ||
    (!("sentVia" in message) &&
      !("refs" in message) &&
      !("resolvedRefs" in message) &&
      !("notDeliveredTo" in message) &&
      !("not_delivered_to" in message))
  ) {
    return message;
  }
  let copy: Message | null = null;
  if ("sentVia" in message) {
    const raw = (message as { sentVia?: unknown }).sentVia, sentVia = messageSentViaFromWire(raw);
    if (sentVia === undefined || sentVia !== raw) { copy = { ...message }; delete copy.sentVia; if (sentVia !== undefined) copy.sentVia = sentVia; }
  }
  if ("refs" in message) {
    copy ??= { ...message };
    const stubs = messageRefStubsFromWire((message as { refs?: unknown }).refs);
    if (stubs.length > 0) copy.refs = stubs; else delete copy.refs;
  }
  if ("resolvedRefs" in message) {
    copy ??= { ...message };
    const resolved = resolvedMessageRefsFromWire((message as { resolvedRefs?: unknown }).resolvedRefs);
    if (resolved.length > 0) copy.resolvedRefs = resolved; else delete copy.resolvedRefs;
  }
  if ("notDeliveredTo" in message || "not_delivered_to" in message) {
    copy ??= { ...message };
    const raw = (message as { notDeliveredTo?: unknown; not_delivered_to?: unknown });
    const entries = notDeliveredToFromWire(raw.notDeliveredTo ?? raw.not_delivered_to);
    delete (copy as { not_delivered_to?: unknown }).not_delivered_to;
    if (entries.length > 0) copy.notDeliveredTo = entries; else delete copy.notDeliveredTo;
  }
  return copy ?? message;
}

/** Normalised reply rollup, or null when the message has no replies. */
export function threadRollup(message: Message): ThreadRollup | null {
  const raw = message.thread;
  if (!raw || !raw.reply_count) return null;
  // #4877 — 옛 서버는 두 키를 안 보낸다. 그때는 얼굴 없음(`[]`·0)으로 읽고, 새 서버는 항상 보낸다.
  // 문자열이 아닌 항목은 버린다(형상이 어긋난 한 건이 나머지 얼굴을 지우지 않게).
  const participantIds = Array.isArray(raw.participant_ids)
    ? raw.participant_ids.filter((id): id is string => typeof id === "string")
    : [];
  // #4889 2단계 — 값이 올바른 정수일 때만 옮긴다. 음수·소수·문자열은 「말하지 않음」으로 읽는다(깨진 한
  // 값이 칩에 `NaN`·음수를 그리지 않게). 0은 올바른 값이다.
  const unread = raw.unread_reply_count;
  const unreadReplyCount =
    typeof unread === "number" && Number.isInteger(unread) && unread >= 0 ? unread : undefined;
  return {
    replyCount: raw.reply_count,
    lastReplySeq: raw.last_reply_seq,
    lastReplyAtMs: raw.last_reply_at,
    participantIds,
    participantCount:
      typeof raw.participant_count === "number"
        ? raw.participant_count
        : participantIds.length,
    ...(unreadReplyCount === undefined ? {} : { unreadReplyCount }),
  };
}

export interface MessagePage {
  messages: Message[];
  nextBefore?: number;
}

export interface RealtimeTokenResponse {
  token: string;
  tokenType: string;
  expiresAtMs: number;
  ttlSeconds: number;
  workspaceId: string;
  memberId: string;
}

export class ApiError extends Error {
  /** Only the named 409 can carry routing keys. Never retain the response envelope. */
  readonly words?: readonly string[];
  readonly consentTargets?: readonly {key: string}[];
  readonly status: number;
  /**
   * `error.code` of the envelope when the server named the refusal (openapi
   * `ErrorResponse`: the message may be reworded, the code is not). Absent for
   * every error older than ADR-0188 R0 and for bodies without one.
   */
  readonly code: string | undefined;
  /**
   * Retry-After (#4663, additive): the answer's `Retry-After` in whole seconds, when the server
   * sent it as an integer (a 429 or 503 does). `parseError` is the only writer. `undefined`
   * means the server did not say how long, never "retry now", so no caller may default it.
   * (`DoorbellRingLimitedError` below narrows this to a required number.)
   */
  readonly retryAfterSeconds?: number;
  constructor(status: number, message: string, code?: string, retryAfterSeconds?: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** 허들 변경이 받은 503에 Retry-After가 있었지만 대기 초를 읽을 수 없었다. */
export class HuddleRetryLaterError extends ApiError {
  constructor(base: ApiError) {
    super(base.status, base.message, base.code);
    this.name = "HuddleRetryLaterError";
  }
}

/** UUIDs cross the wire in mixed case by design; always compare this way. */
export function uuidEq(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  return a.toLowerCase() === b.toLowerCase();
}

// ---- Huddles: channel-bound, temporary LiveKit audio rooms -----------------
// GET  /v1/workspaces/{ws}/channels/{channel}/huddles/active
// POST /v1/workspaces/{ws}/channels/{channel}/huddles
// POST /v1/workspaces/{ws}/huddles/{huddle}/join
// POST /v1/workspaces/{ws}/huddles/{huddle}/leave
//
// The join response is the only authority for the LiveKit address. It must not
// be derived from apiBase(), the page origin, or the realtime URL (ADR-0122 and
// the same address-authority boundary as ADR-0110).

export interface HuddleParticipant {
  memberId: string;
  displayName: string;
  joinedAtMs: number;
}

export interface Huddle {
  id: string;
  workspaceId: string;
  channelId: string;
  startedBy: string;
  startedAtMs: number;
  endedAtMs?: number;
  participants: HuddleParticipant[];
}

export interface JoinedHuddle {
  huddle: Huddle;
  livekitUrl: string;
  token: string;
  expiresAtMs: number;
  ttlSeconds: number;
}

export interface LeftHuddle {
  huddle: Huddle;
  ended: boolean;
}

function huddleParticipantFromWire(value: unknown): HuddleParticipant {
  const memberId = str(value, "memberId");
  const displayName = str(value, "displayName");
  const joinedAtMs = num(value, "joinedAtMs");
  if (
    memberId === undefined ||
    displayName === undefined ||
    joinedAtMs === undefined
  ) {
    throw new WireShapeError();
  }
  return { memberId, displayName, joinedAtMs };
}

/** Defensive huddle decoder shared by all four REST projections. */
export function huddleFromWire(value: unknown): Huddle {
  const source = record(value);
  if (source === null) throw new WireShapeError();
  const id = str(source, "id");
  const workspaceId = str(source, "workspaceId");
  const channelId = str(source, "channelId");
  const startedBy = str(source, "startedBy");
  const startedAtMs = num(source, "startedAtMs");
  const endedAtMs = num(source, "endedAtMs");
  const participants = arrayField(source, "participants");
  if (
    id === undefined ||
    workspaceId === undefined ||
    channelId === undefined ||
    startedBy === undefined ||
    startedAtMs === undefined ||
    participants === null ||
    (source.endedAtMs !== undefined &&
      source.endedAtMs !== null &&
      typeof source.endedAtMs !== "number")
  ) {
    throw new WireShapeError();
  }
  return {
    id,
    workspaceId,
    channelId,
    startedBy,
    startedAtMs,
    ...(endedAtMs === undefined ? {} : { endedAtMs }),
    participants: participants.map(huddleParticipantFromWire),
  };
}

function huddleResponse(value: unknown): Huddle {
  const source = responseRecord(value);
  return huddleFromWire(source.huddle);
}

/**
 * GET …/huddles/active envelope. OpenAPI omits `huddle` when idle
 * ("otherwise the optional field is omitted"); older clients sent
 * `huddle: null`. Both mean no active huddle. A present field still
 * has to be a huddle DTO.
 */
export function activeHuddleFromWire(value: unknown): Huddle | null {
  const source = responseRecord(value);
  if (source.huddle == null) return null;
  return huddleFromWire(source.huddle);
}

export async function fetchActiveHuddle(
  workspaceId: string,
  channelId: string
): Promise<Huddle | null> {
  return activeHuddleFromWire(
    await request<unknown>(
      `/v1/workspaces/${encodeURIComponent(
        workspaceId
      )}/channels/${encodeURIComponent(channelId)}/huddles/active`
    )
  );
}

async function requestHuddleMutation(path: string): Promise<unknown> {
  const response = await authedResponse(path, { method: "POST", body: "{}" });
  if (
    response.status === 503 &&
    response.retryAfter != null &&
    response.retryAfterSeconds === undefined
  ) {
    throw new HuddleRetryLaterError(parseError(response));
  }
  return requireSuccessfulResponse(response).json<unknown>();
}

export async function startHuddle(
  workspaceId: string,
  channelId: string
): Promise<Huddle> {
  const source = await requestHuddleMutation(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/channels/${encodeURIComponent(channelId)}/huddles`
  );
  return huddleResponse(source);
}

export async function joinHuddle(
  workspaceId: string,
  huddleId: string
): Promise<JoinedHuddle> {
  const source = responseRecord(
    await requestHuddleMutation(
      `/v1/workspaces/${encodeURIComponent(
        workspaceId
      )}/huddles/${encodeURIComponent(huddleId)}/join`
    )
  );
  const livekitUrl = str(source, "livekitUrl");
  const token = str(source, "token");
  const expiresAtMs = num(source, "expiresAtMs");
  const ttlSeconds = num(source, "ttlSeconds");
  let livekitAddress: URL;
  try {
    livekitAddress = new URL(livekitUrl ?? "");
  } catch {
    throw new WireShapeError();
  }
  if (
    token === undefined ||
    expiresAtMs === undefined ||
    ttlSeconds === undefined ||
    !["ws:", "wss:", "http:", "https:"].includes(livekitAddress.protocol)
  ) {
    throw new WireShapeError();
  }
  return {
    huddle: huddleFromWire(source.huddle),
    livekitUrl: livekitAddress.toString(),
    token,
    expiresAtMs,
    ttlSeconds,
  };
}

export async function leaveHuddle(
  workspaceId: string,
  huddleId: string
): Promise<LeftHuddle> {
  const source = responseRecord(
    await requestHuddleMutation(
      `/v1/workspaces/${encodeURIComponent(
        workspaceId
      )}/huddles/${encodeURIComponent(huddleId)}/leave`
    )
  );
  const ended = bool(source, "ended");
  if (ended === undefined) throw new WireShapeError();
  return { huddle: huddleFromWire(source.huddle), ended };
}

/**
 * Page/Tauri-webview teardown cannot await React cleanup. A keepalive fetch is
 * the browser primitive that lets the authenticated leave finish after the
 * document starts unloading. The normal awaited leave remains the primary
 * path; this is its last-chance duplicate and the server transition is safe to
 * observe twice (the second request can answer conflict after the first won).
 */
export function leaveHuddleOnPageExit(
  workspaceId: string,
  huddleId: string
): void {
  // The account this page belongs to, read once (ADR-0227 I-1 · D4 #6176).
  const bound = bindCredential();
  const headers = bearerHeaders(bound.token, { "Content-Type": "application/json" });
  let url: string;
  try {
    url = credentialUrl(
      bound,
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/huddles/${encodeURIComponent(huddleId)}/leave`
    );
  } catch {
    return; // the token would leave its own server: send nothing
  }
  void fetch(url, {
    method: "POST",
    headers,
    body: "{}",
    keepalive: true,
    // Only a request that carries the token refuses redirects; one without is sent as before.
    ...(bound.token ? { redirect: AUTHED_REDIRECT } : {}),
  }).catch(() => {
    // The document is leaving and cannot present a retry. The durable path is
    // attempted above; the next active projection heals any missed departure.
  });
}

interface RefreshResponse {
  accessToken: string;
  refreshToken: string;
}

// Every call below goes through `fetchWithDeadline` (./http.ts): a request that
// cannot reach the server fails as a `NetworkError` within seconds instead of
// pending forever, which is what made a `.local` address look like a hung app
// rather than a wrong address (MOMO-609 / G-1).
//
// `base` is the server the credential in `token` (or in the body) belongs to. A
// caller that read the credential and then awaits anything before sending passes
// the base it read in the same tick: the stored server can change in between
// (#5816), and the request must still go where the credential came from.
//
// `pin` is the origin that credential is pinned to (ADR-0227 I-1, #6176), read
// with it: a token-bearing request whose URL leaves it is refused before the
// network.
//
// `bodyCredential`: the body carries a credential of its own (a refresh token,
// or before sign-in a password, an invite code, a claim or device-link voucher —
// each held to the issuing server's own pin, `pinOfIssuer(base)`) though no
// bearer rides in the headers. Such a request is held to the same
// rule as a bearer one — refused before the network off its pin, and never
// following a redirect (ADR-0227 D4, #6176). A request with neither is sent
// exactly as before.
function rawRequest(
  path: string,
  init: RequestInit,
  token: string | null,
  base: string = apiBase(),
  pin: OriginPin = currentPin(),
  bodyCredential = false
): Promise<HttpResponse> {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json");
  if (token) headers.set("Authorization", `Bearer ${token}`);
  let url: string;
  try {
    url = credentialUrl({ token, base, pin }, path);
    if (bodyCredential) assertOwnOrigin(url, pin);
  } catch (error) {
    return Promise.reject(error);
  }
  return fetchWithDeadline(url, {
    ...init,
    headers,
    ...(bodyCredential ? { redirect: AUTHED_REDIRECT } : {}),
  });
}

function parseError(res: HttpResponse): ApiError {
  const body = res.jsonOrNull<{ error?: { message?: string; code?: unknown; words?: unknown; targets?: unknown } }>();
  const message = body?.error?.message ?? `HTTP ${res.status}`;
  const code = body?.error?.code;
  const error = new ApiError(
    res.status,
    message,
    typeof code === "string" && code !== "" ? code : undefined,
    res.retryAfterSeconds
  );
  const words = body?.error?.words;
  if (((res.status === 422 && code === "message_word_blocked") ||
      (res.status === 400 && (code === "message_word_duplicate" || code === "message_word_too_long" || code === "message_word_too_short"))) &&
      Array.isArray(words)) {
    return Object.assign(error, {words: words.filter(word => typeof word === "string" && word.length > 0).slice(0, 10)});
  }
  const targets = body?.error?.targets;
  if (res.status === 409 && code === "ai_consent_required" && Array.isArray(targets) &&
      targets.every(item => typeof item?.key === "string" && item.key.trim())) {
    return Object.assign(error, {consentTargets: targets.map(({key}) => ({key}))});
  }
  return error;
}

// ---- refresh rotation (single flight) ---------------------------------------
// The refresh token is single-use (MOMO-300): the server revokes the presented
// token as it issues the new pair. Concurrent 401s must therefore funnel into
// ONE rotation, because a second concurrent call would present an
// already-revoked token and end the session. That single flight is per JS
// context; across tabs and desktop windows the host's `exclusiveRotation`
// serialises rotations and re-reads the shared store first (#3067).

/**
 * Why a rotation attempt ended. The distinction is load-bearing: **only
 * `rejected` means the session is actually over.**
 *
 * Before this type existed, `refreshSession()` collapsed `rejected` and
 * `unreachable` into one `false`, and `restoreSession()` read that `false` as
 * "session dead" and wiped the refresh token — so **one launch with no network
 * signed the user out for good**, on web and on mobile alike. The comment in the
 * catch branch below already said the session must not be declared dead there;
 * the caller simply had no way to honour it.
 *
 * `unreachable` is every answer that decided nothing: no connection, a blown
 * deadline, a lock that never came free, and a server that says it could not or
 * would not look at the token — a **5xx** (a deploy, a database blip), a **429**
 * (rate limited, which `docs/api/openapi.yaml` lists for this route) or a **408**
 * (#3993). None of those is "the session is over" any more than a dropped
 * connection is. The server says that with a 401 (refused, spent, reused, proof
 * refused) or a 403 (the member is gone), and those stay `rejected`.
 */
export type RefreshOutcome = "rotated" | "rejected" | "unreachable";

/**
 * One rotation, as the single flight carries it. `pair` is what the server
 * minted, kept even when the store dropped it — a `logout()` that wiped the
 * session while the request was in the air has to revoke THIS pair, because
 * the one it captured was spent by the rotation (#2677 review M1).
 */
interface Rotation {
  outcome: RefreshOutcome;
  serverWaitMs?: number;
  pair: RefreshResponse | null;
  /**
   * The pair's refresh token is the host's handle, not a token (#3106): the
   * desktop shell holds the real one. Revoke with the access half only, or
   * through the host.
   */
  handle?: boolean;
  /** The server that minted `pair` (#5816): a pair is revoked there and nowhere else. */
  base?: string;
  /** `base`'s pin, read with it (ADR-0227 I-1). */
  pin?: OriginPin;
}

// ---- refresh proof (#3106, ADR-0146 D-7 증보 #3079) ----------------------------
//
// A native client (phone, desktop) signs every refresh with its refresh key
// (`momo.human.refresh_proof.v1`). The server answers a key-bound lineage's
// unproven or mis-proven refresh with one of four codes; two of them mean
// "sign again", never "signed out". One policy for both hosts:
//
//   refresh_proof_stale      re-sign with the server's clock (response `Date`)
//   refresh_proof_replayed   re-sign (a fresh nonce comes with every proof)
//   refresh_proof_required   sign out (as before)
//   refresh_proof_invalid    sign out (as before)
//   any other 401 on a       re-sign ONCE, then sign out — two recoveries of the
//   proved refresh           same device racing: the loser gets a plain 401
//                            (client contract MUST 2)
//   5xx, 429, 408            keep the session, give this rotation up (#3993): a
//                            server that is failing, busy or too slow has
//                            decided nothing about it
//   any other status         sign out (as before; 403 is the server's "the member
//                            is gone")
//
// A lost answer (timeout, app killed) needs nothing here: the stored token is
// kept, and the next rotation presents it with a fresh proof — the server
// recovers the lineage however long ago the token was spent.

export const REFRESH_PROOF_CODES = [
  "refresh_proof_required",
  "refresh_proof_invalid",
  "refresh_proof_stale",
  "refresh_proof_replayed",
] as const;

/** At most this many refresh POSTs per rotation (1 + retries). */
export const MAX_REFRESH_ATTEMPTS = 3;

/**
 * What one refused refresh attempt means for the next one. `keep` is not a
 * retry: the rotation ends without a verdict and the session stays as it is.
 */
export type RefreshRetry = "sign-out" | "re-sign" | "re-sign-with-server-time" | "keep";

/**
 * A status that says the server did not look at the refresh token: it is failing
 * (5xx), busy (429) or too slow (408). Not a verdict on the session (#3993).
 */
function undecided(status: number): boolean {
  return status >= 500 || status === 429 || status === 408;
}

/**
 * The retry policy, pure. `plainRetried`: a plain 401 on a proved refresh
 * already had its one retry in this rotation.
 */
export function refreshRetry(
  status: number,
  code: string | undefined,
  proved: boolean,
  plainRetried: boolean
): RefreshRetry {
  // These used to fall through to the line below, so a deploy or a database blip
  // during a refresh signed the person out — and `restoreSession()` wiped the
  // stored token for good. Every other status keeps its old reading: 401 and 403
  // are the server's own verdicts, and the rest was never a case this route
  // answered.
  if (undecided(status)) return "keep";
  if (status !== 401) return "sign-out";
  if (code === "refresh_proof_stale") return "re-sign-with-server-time";
  if (code === "refresh_proof_replayed") return "re-sign";
  if (code === "refresh_proof_required" || code === "refresh_proof_invalid") return "sign-out";
  return proved && !plainRetried ? "re-sign" : "sign-out";
}

/** Server time minus local time from a `Date` header, or null. */
export function serverSkewMs(date: string | null | undefined, localNowMs: number): number | null {
  if (!date) return null;
  const server = Date.parse(date);
  return Number.isFinite(server) ? server - localNowMs : null;
}

function refreshDateWaitMs(value?: string | null, date?: string | null): number {
  if (!value || !value.endsWith("GMT")) return 0;
  const serverTime = Date.parse(date ?? "");
  return Math.max(0, serverSkewMs(value, Number.isFinite(serverTime) ? serverTime : Date.now()) ?? 0);
}

class RefreshServerFailure extends Error {
  constructor(status: number, readonly waitMs: number) {
    super(`refresh answered ${status}`);
  }
}

/** One refresh attempt's answer, whoever carried it. */
interface RefreshAttempt {
  retryAfterMs?: number;
  status: number;
  code?: string;
  date?: string | null;
  pair: RefreshResponse | null;
  proved: boolean;
  handle: boolean;
}

/**
 * One POST: through the host when it carries the refresh (desktop shell), else
 * here, with the host's proof when it has a refresh key (phone). Throws when
 * nothing answered.
 */
async function refreshAttempt(
  refreshToken: string,
  identity: { workspaceId: string; memberId: string } | null,
  skewMs: number,
  bind: boolean,
  base: string,
  session: AccountPort,
  pin: OriginPin
): Promise<RefreshAttempt> {
  if (identity && session.refreshThroughHost) {
    const answer = await session.refreshThroughHost({
      ...identity,
      skewMs,
      apiBase: base,
      ...(bind ? { bind } : {}),
    });
    if (answer) {
      const pair =
        answer.status === 200 && answer.accessToken && answer.refreshToken
          ? { accessToken: answer.accessToken, refreshToken: answer.refreshToken }
          : null;
      if (answer.status === 200 && !pair) throw new WireShapeError();
      return {
        status: answer.status,
        code: answer.code,
        date: answer.date,
        pair,
        proved: answer.proved,
        handle: true,
      };
    }
  }
  let deviceProof: RefreshDeviceProof | null = null;
  if (identity && session.signRefreshProof) {
    try {
      deviceProof = await session.signRefreshProof({
        refreshToken,
        ...identity,
        signedAtMs: Date.now() + skewMs,
      });
    } catch {
      // No proof is still a refresh: `observe` rotates it as before, and
      // `require` answers `refresh_proof_required` — a sign-out either way
      // the key could not have prevented.
      deviceProof = null;
    }
  }
  const res = await rawRequest(
    "/v1/auth/refresh",
    {
      method: "POST",
      body: JSON.stringify(deviceProof ? { refreshToken, deviceProof } : { refreshToken }),
    },
    null,
    base,
    pin,
    true
  );
  if (res.ok) {
    return {
      status: res.status,
      pair: refreshResponseFromWire(res.json<unknown>()),
      proved: deviceProof !== null,
      handle: false,
    };
  }
  return {
    status: res.status,
    code: parseError(res).code,
    retryAfterMs: res.retryAfterSeconds !== undefined
      ? res.retryAfterSeconds * 1000
      : refreshDateWaitMs(res.retryAfter, res.date),
    date: res.date ?? null,
    pair: null,
    proved: deviceProof !== null,
    handle: false,
  };
}

/**
 * Attempts until a pair, a sign-out, or `MAX_REFRESH_ATTEMPTS`. Returns the
 * pair (and whether it is a handle), or null for a sign-out. Throws when
 * nothing answered, or when all the server could say was that it is failing
 * (`keep`, #3993): the caller reads a throw as `unreachable`, never as a
 * sign-out.
 */
async function refreshWithRetries(
  refreshToken: string,
  identity: { workspaceId: string; memberId: string } | null,
  bind: boolean,
  base: string,
  pin: OriginPin,
  account: AccountPort = currentAccount()
): Promise<{ pair: RefreshResponse; handle: boolean } | null> {
  // The refresh token rides in the body: it leaves only for the origin it is
  // pinned to (ADR-0227 I-1, #6176). A refusal throws — nothing answered.
  assertOwnOrigin(`${base}/v1/auth/refresh`, pin);
  let skewMs = 0;
  let plainRetried = false;
  for (let attempt = 1; attempt <= MAX_REFRESH_ATTEMPTS; attempt++) {
    const answer = await refreshAttempt(refreshToken, identity, skewMs, bind, base, account, pin);
    if (answer.pair) return { pair: answer.pair, handle: answer.handle };
    const retry = refreshRetry(answer.status, answer.code, answer.proved, plainRetried);
    if (retry === "sign-out") return null;
    if (retry === "keep") {
      if (answer.status === 429 || answer.status >= 500) {
        throw new RefreshServerFailure(answer.status, answer.retryAfterMs ?? 0);
      }
      throw new Error(`refresh answered ${answer.status}`);
    }
    if (retry === "re-sign-with-server-time") {
      skewMs = serverSkewMs(answer.date, Date.now()) ?? skewMs;
    } else if (answer.code !== "refresh_proof_replayed") {
      // A plain 401 — or one with a code this client does not know — gets
      // its one retry, no more.
      plainRetried = true;
    }
  }
  // Out of attempts while the server still said "sign again" (stale or
  // replayed): that is never a sign-out (#3079). Nothing is proven about the
  // session; keep it and let the next rotation try again.
  throw new Error("refresh proof retries exhausted");
}

function identityOf(
  account: AccountPort = currentAccount()
): { workspaceId: string; memberId: string } | null {
  const member = account.getPersistedSession()?.member;
  return member ? { workspaceId: member.workspaceId, memberId: member.id } : null;
}

/**
 * One rotation in flight per account (ADR-0227 D2 · I-2, #6176): two accounts
 * rotate side by side, the same account's callers join one rotation. Keyed by
 * the account's port, captured when the rotation starts — a switch while it is
 * in the air leaves it, and the pair it mints, with the account that sent it.
 */
interface RotationState {
  inFlight: Promise<Rotation> | null;
  /**
   * The in-flight rotation's refresh POST has left (#3067). Before that, the
   * rotation may still be queued behind another tab's lock and has spent
   * nothing, so `logout()` does not wait for it — the wait bought nothing and
   * delayed the server revocation by up to the lock wait.
   */
  posted: boolean;
  /** `logout()` joined the in-flight rotation and will revoke the pair it mints. */
  joinedByLogout: boolean;
}

const rotations = new Map<AccountPort, RotationState>();

/**
 * How long a request the server refused right after an accepted rotation is
 * not rotated for again (ADR-0227 D7, #6176). The rotation proved the session
 * alive and the same request was still refused: asking the refresh endpoint
 * again for that request proves nothing new, so inside this window its 401 is
 * handed straight to the caller — no rotation, no end of session. Without it,
 * a request the server keeps refusing (polled every 30 s, retried once by the
 * query layer) turned the refresh token over on every attempt. Only that
 * request (method and path) on that account in that session is held; every
 * other request's 401 still rotates, so a session the server ended is still
 * found out at the next one. Past the window the request may rotate once more.
 */
export const REFUSED_REQUEST_HOLD_MS = 5 * 60_000;

/**
 * Different operations refused after an accepted rotation that each still
 * cost one rotation inside a window (code r3 High 2, #6176). Past them, the
 * account's next rotations for a 401 are spaced `REFUSED_ROTATION_GAP_MS`
 * apart until the window lets the oldest go — so no run of refused requests
 * turns the token over without bound, and an independent request still
 * rotates (and finds a session the server ended) within a minute.
 */
export const REFUSED_OPERATIONS_PER_WINDOW = 3;
export const REFUSED_ROTATION_GAP_MS = 60_000;

/** One account's refusals in one session: operation → when it was held, and when each hold was taken. */
interface RefusalBook {
  epoch: number;
  held: Map<string, number>;
  rotations: number[];
}

const refusedAfterRotation = new WeakMap<AccountPort, RefusalBook>();

/** The account's book for this session, with what the window has let go dropped. */
function refusalBook(sentAs: SessionStamp): RefusalBook | null {
  const book = refusedAfterRotation.get(sentAs.account);
  if (!book) return null;
  if (book.epoch !== sentAs.epoch) {
    refusedAfterRotation.delete(sentAs.account);
    return null;
  }
  const since = Date.now() - REFUSED_REQUEST_HOLD_MS;
  for (const [key, at] of book.held) if (at <= since) book.held.delete(key);
  book.rotations = book.rotations.filter((at) => at > since);
  return book;
}

/**
 * A path as the operation it names: no query or fragment, and every segment
 * that is not a plain word (an id, a cursor, a version-less number) folded to
 * `*` — the same request on another item or page is the same operation.
 */
function operationOf(path: string): string {
  const bare = path.split(/[?#]/, 1)[0] ?? "";
  return bare
    .split("/")
    .map((segment) => (segment === "" || /^v\d+$/.test(segment) || /^[a-z][a-z_.-]*$/.test(segment) ? segment : "*"))
    .join("/");
}

/** The key a request is held under: its method and the operation its path names. */
export function refusedRequestKey(path: string, init: RequestInit = {}): string {
  return `${(init.method ?? "GET").toUpperCase()} ${operationOf(path)}`;
}

/**
 * True while `key` sent as `sentAs` is not to be rotated for: that operation
 * was refused after a rotation in this session inside the window, or the
 * account has spent its refused rotations for now (see
 * `REFUSED_OPERATIONS_PER_WINDOW`).
 */
export function refusedRequestHeld(sentAs: SessionStamp, key: string): boolean {
  const book = refusalBook(sentAs);
  if (!book) return false;
  if (book.held.has(key)) return true;
  const last = book.rotations[book.rotations.length - 1];
  return book.rotations.length >= REFUSED_OPERATIONS_PER_WINDOW && last !== undefined && Date.now() - last < REFUSED_ROTATION_GAP_MS;
}

/** `key` was refused again right after an accepted rotation: hold it (see `REFUSED_REQUEST_HOLD_MS`). */
export function holdRefusedRequest(sentAs: SessionStamp, key: string): void {
  let book = refusalBook(sentAs);
  if (!book) {
    book = { epoch: sentAs.epoch, held: new Map(), rotations: [] };
    refusedAfterRotation.set(sentAs.account, book);
  }
  const now = Date.now();
  book.held.set(key, now);
  book.rotations.push(now);
}

/**
 * Answers that are a refused request on a live session (ADR-0227 D7): a 401
 * after an accepted rotation, or this same request's 401 while it is held.
 * The session is not over; the screen says the request was not accepted, not
 * that the sign-in expired, and an automatic retry would only ask again.
 */
const refusedOnLiveSession = new WeakSet<object>();

export function isRefusedOnLiveSession(response: object): boolean {
  return refusedOnLiveSession.has(response);
}

/** `authedRequest`'s throw for such an answer: still an `ApiError` with its status. */
export class RequestRefusedError extends ApiError {
  constructor(base: ApiError) {
    super(base.status, base.message, base.code, base.retryAfterSeconds);
    this.name = "RequestRefusedError";
  }
}

function rotateSession(account: AccountPort = currentAccount()): Promise<Rotation> {
  const running = rotations.get(account)?.inFlight;
  if (running) return running;
  const state: RotationState = { inFlight: null, posted: false, joinedByLogout: false };
  rotations.set(account, state);
  state.inFlight = (async (): Promise<Rotation> => {
    try {
      return account.exclusiveRotation
        ? await account.exclusiveRotation(() => rotateOnce(account, state))
        : await rotateOnce(account, state);
    } catch (error) {
      if (error instanceof RefreshServerFailure) {
        return { outcome: "unreachable", pair: null, serverWaitMs: error.waitMs };
      }
      // Offline, unreachable server, a blown deadline, a cross-context lock that
      // never came free, or a 408: the caller keeps rendering cached content (P15) and the
      // session is not declared dead, because nothing answered to say it is.
      return { outcome: "unreachable", pair: null };
    } finally {
      if (rotations.get(account) === state) rotations.delete(account);
    }
  })();
  return state.inFlight;
}

/**
 * The rotation itself. Reads the refresh token only here — inside the host's
 * exclusive section, after its re-read — so a token another tab already spent
 * is never the one presented.
 */
async function rotateOnce(account: AccountPort, state: RotationState): Promise<Rotation> {
  const refreshToken = account.getRefreshToken();
  // The server that token belongs to and the pin it is held to, read from the
  // rotating account in the same tick (ADR-0227 I-1 · I-2): every attempt of
  // this rotation (and the revocation of a pair nobody holds) goes there, and
  // off its pin the refresh is refused before the network.
  const { base, pin } = bindingOfAccount(account);
  // Having no token to present is not a network problem: there is nothing
  // to rotate and nothing to keep waiting for.
  if (!refreshToken) return { outcome: "rejected", pair: null };
  state.posted = true;
  const bind = bindPending.has(account);
  bindPending.delete(account);
  const rotated = await refreshWithRetries(refreshToken, identityOf(account), bind, base, pin, account);
  if (!rotated) {
    // The refusal is about the token presented. A sign-in that landed on this
    // account while it was in the air (or another tab's rotation) is another
    // session: nothing is declared over and nothing is wiped (ADR-0227 I-2).
    if (account.getRefreshToken() !== refreshToken) return { outcome: "unreachable", pair: null };
    account.markAuthExpired();
    return { outcome: "rejected", pair: null };
  }
  const { pair, handle } = rotated;
  // The store may have moved on while the request was in the air: a logout
  // (here or in another tab) emptied it, or another tab signed a DIFFERENT
  // account in and this tab adopted that record. The minted pair belongs to the
  // session that was presented, so it is applied only if that session is still
  // the stored one — otherwise it would land under someone else's identity
  // (#3072 review H1: `{member: Y, refreshToken: X's}`).
  if (account.getRefreshToken() !== refreshToken) {
    // Nobody will hold this pair. A logout that joined this rotation revokes it
    // itself; otherwise end it here so it does not live on the server for 30
    // days (#3072 review M1).
    if (!state.joinedByLogout) void revokePair(pair, handle, base, pin);
    // Nothing is proven about the session now in the store — it is not ours.
    return { outcome: "unreachable", pair, handle, base, pin };
  }
  if (bindingOfAccount(account).base !== base) {
    // The stored session always belongs to the stored server (#5816): a pair
    // minted by another one is ended there and not kept. The account's own
    // server (ADR-0227 I-1): the device's chosen one while that is its origin.
    void revokePair(pair, handle, base, pin);
    account.clearSession();
    return { outcome: "rejected", pair, handle, base, pin };
  }
  account.applyRotation(pair.accessToken, pair.refreshToken);
  return { outcome: "rotated", pair, handle, base, pin };
}

/**
 * Best effort: end a pair nobody will hold. Never rejects. A handle is not a
 * token: the server would refuse the whole logout over it (it validates the
 * refresh half first), so only the access half goes.
 */
async function revokePair(
  pair: RefreshResponse,
  handle: boolean,
  base: string,
  pin: OriginPin = currentPin()
): Promise<void> {
  try {
    await rawRequest(
      "/v1/auth/logout",
      {
        method: "POST",
        body: JSON.stringify(handle ? {} : { refreshToken: pair.refreshToken }),
      },
      pair.accessToken,
      base,
      pin
    );
  } catch {
    // The pair expires on its own; there is no one to tell.
  }
}

/** The detailed rotation. Use this wherever the *reason* changes what you do. */
export function refreshSessionOutcome(): Promise<RefreshOutcome> {
  return rotateSession().then((rotation) => rotation.outcome);
}

/** Boolean view, for callers that only need "did I end up with a usable token". */
export function refreshSession(): Promise<boolean> {
  return refreshSessionOutcome().then((outcome) => outcome === "rotated");
}

/**
 * One rotation of a given account's token, through that account's own single
 * flight and host lock (ADR-0227 D10, #6829): the idle-workspace check renews
 * a slot this context is not showing. The rules are every rotation's — a
 * refusal ends only that account (`markAuthExpired` on its own port), and
 * `unreachable` declares nothing.
 */
export function rotateAccountOutcome(
  account: AccountPort,
  onServerFailure?: (waitMs: number) => void
): Promise<RefreshOutcome> {
  return rotateSession(account).then((rotation) => {
    if (rotation.serverWaitMs !== undefined) onServerFailure?.(rotation.serverWaitMs);
    return rotation.outcome;
  });
}

/** How long to wait before retrying a bind refresh nothing answered. */
export const BIND_RETRY_MS = 30_000;
/** Bind retries after the first attempt; all land well inside 10 minutes. */
export const BIND_RETRIES = 3;

/**
 * Adopt a fresh sign-in and, on a host with a refresh key, refresh ONCE right
 * away with a proof (#3106, client contract MUST 1): the server binds the key
 * to the sign-in only on its first refresh token and only within 10 minutes,
 * so a later first refresh would leave this sign-in unbound — and without
 * `require`'s protection — until the next sign-in. A bind that nothing
 * answered is retried a few times while the first token is still the stored
 * one. A browser (no key) is unchanged: no extra refresh.
 *
 * `base` is the server the sign-in's credential went to (#5816): its answer is
 * a session of that server and is adopted only while this device still points
 * there (see `refuseIfServerMoved`).
 */
function adoptSignIn(response: LoginResponse, base: string): void {
  refuseIfServerMoved(response, base);
  nextSessionEpoch();
  coreSession().applyLogin(response);
  bindRefreshKey(0);
}

/**
 * A session is adopted only under the server that issued it (#5816): the
 * stored session always belongs to the stored server. Otherwise the pair is
 * ended where it was minted and the sign-in fails the way an unanswered one does.
 */
/**
 * End a pair a server has just issued and nobody will hold (ADR-0227 D8: an
 * account that was already on this device, signed in again). Best effort,
 * sent to the issuing server only.
 */
export function revokeIssuedPair(response: LoginResponse, base: string): Promise<void> {
  return revokePair(response, false, base, pinOfIssuer(base));
}

function refuseIfServerMoved(response: LoginResponse, base: string): void {
  if (apiBase() === base) return;
  void revokePair(response, false, base, pinOfIssuer(base));
  throw new NetworkError("unreachable", REQUEST_TIMEOUT_MS);
}

function hostProvesRefresh(): boolean {
  const session = coreSession();
  return Boolean(session.signRefreshProof || session.refreshThroughHost);
}

/**
 * Accounts whose next rotation is a sign-in's bind refresh (see
 * `HostRefreshRequest.bind`). Per account (ADR-0227 D2, #6176): another
 * account's rotation must not take a new sign-in's bind.
 */
const bindPending = new Set<AccountPort>();

function bindRefreshKey(retry: number, account: AccountPort = currentAccount()): void {
  if (!hostProvesRefresh()) return;
  bindPending.add(account);
  void rotateSession(account).then(({ outcome }) => {
    bindPending.delete(account);
    if (outcome !== "unreachable" || retry >= BIND_RETRIES) return;
    // Nothing answered, so what is stored now is still the sign-in's first
    // token (or the desktop shell's handle for it).
    const first = account.getRefreshToken();
    setTimeout(() => {
      // Only while that is still what is stored: once anything rotated it,
      // the bind window has been used (or has passed).
      if (first && account.getRefreshToken() === first) bindRefreshKey(retry + 1, account);
    }, BIND_RETRY_MS);
  });
}

/**
 * The one rotation a 401 gets, read for what it proved about the session
 * (#3993). Every request helper that meets a 401 with a refresh token in hand
 * goes through here, so "is the session over" has one answer.
 *
 * Exported for a host whose own transport meets the 401 — the phone's native file
 * downloads, which cannot go through `authedResponse` — so that the rule is not
 * written a second time there (#3997).
 *
 *   rotated      → true: send the request again with the new token.
 *   rejected     → false: the server looked at the refresh token and ended the
 *                  session (refused, spent, reused, the member is gone). The
 *                  caller still holds the 401 and declares the end with its own
 *                  `markAuthExpired()` right there — not behind a retry or a
 *                  timer, and not after the network comes back. (A refusal the
 *                  server gave has already been declared by the rotation itself;
 *                  the caller's declaration is idempotent and covers what the
 *                  rotation cannot see: nothing was left to present. A 401 the
 *                  new token meets again after `true` is the request's own
 *                  answer and declares nothing — ADR-0227 D7, #6176.)
 *   unreachable  → throws a `NetworkError`. The connection dropped between the
 *                  401 and the rotation (a subway, a lift, a radio still waking
 *                  after the lock screen), the deadline blew, or the server could
 *                  only answer 5xx, 429 or 408: nothing decided anything, so
 *                  the session is not declared over — the rule `restoreSession()`
 *                  and the phone's boot gate already keep. The 401 is not the
 *                  answer either: it described an expired access token, and
 *                  every caller that reads a 401 as "log in again" would lie. A
 *                  `NetworkError` is the failure they already render ("could not
 *                  reach the server, check the connection and try again"); the
 *                  next request, or the reconnect, rotates again.
 */
export async function rotateAfterUnauthorized(sentAs: SessionStamp): Promise<boolean> {
  // A request is retried only as the session that sent it (`sentAs`, read with
  // the token it carried, #5816). Another stored session's credentials are never
  // spent on it: the request fails like an unanswered one, and that session is
  // not declared over.
  //
  // The app may switch to another account before the 401 or while its rotation
  // is in the air (ADR-0227 D4 · I-2, #6176): the request is still its own
  // account's — a write is not cut off — so that account's token is rotated and
  // the request goes again as that account, to the server it was bound to. Only
  // while that account still holds the session the request went out as. While
  // it is still the current account the rule is the single-login one above.
  const own = sentAs.account;
  const stillOwn = (): boolean =>
    own === currentAccount() ? !anotherSessionStored(sentAs) : accountStillHolds(sentAs);
  if (!stillOwn()) throw new NetworkError("unreachable", REQUEST_TIMEOUT_MS);
  const outcome = (await rotateSession(own)).outcome;
  if (outcome === "unreachable" || !stillOwn()) {
    throw new NetworkError("unreachable", REQUEST_TIMEOUT_MS);
  }
  return outcome === "rotated";
}

/**
 * Authenticated exchange with exactly one 401 rotation, answering with the
 * response **whatever its status** (#3926). A 401 that survives a rotation the
 * server refused, or one with no refresh token to present, ends the session
 * (`markAuthExpired`); only that owner may declare expiry. A 401 the new token
 * meets again after an accepted rotation is the caller's answer and ends
 * nothing (ADR-0227 D7, #6176). A rotation that never
 * reached the server declares nothing and fails the request as a `NetworkError`
 * (see `rotateAfterUnauthorized`, #3993).
 * `init.body` is always a string here, so replaying it on the retry is safe,
 * and it is the SAME string: a body that carries an idempotency key carries the
 * same key on the retry, so the server replays instead of recording twice.
 *
 * This is the half of `authedRequest` for callers whose non-2xx answers ARE the
 * contract. The approval decision answers 403/404/409 with the same receipt
 * schema as 200, and `authedRequest` would throw that body away
 * (`features/timeline/approvalDecision.ts`). Before this existed that caller
 * made a private raw fetch, which skipped the rotation: a phone that had been in
 * the background past the access token's life lost the decision with a 401.
 *
 * There is one rotation and no loop. A rotation the server refused leaves the
 * first 401 as the answer, and a second 401 after a rotation is the answer too;
 * neither starts another rotation.
 */
export async function authedResponse(
  path: string,
  init: RequestInit = {}
): Promise<HttpResponse> {
  // The session this request goes out as (#5816): it is sent again only as that
  // session.
  const sentAs = sessionStamp();
  // Its server and pin, read with the token (ADR-0227 I-2): the retry after a
  // rotation goes to the same server, never to whatever is stored by then.
  const bound = bindCredential();
  let res = await rawRequest(path, init, bound.token, bound.base, bound.pin);
  // Its own account's tokens from here on, whichever account is current now.
  // `live`: the session is proven alive — a rotation was accepted for this
  // request, or this same request was refused right after one moments ago.
  let live = false;
  const key = refusedRequestKey(path, init);
  if (res.status === 401 && sentAs.account.getRefreshToken()) {
    if (refusedRequestHeld(sentAs, key)) live = true;
    else if (await rotateAfterUnauthorized(sentAs)) {
      live = true;
      res = await rawRequest(path, init, sentAs.account.getAccessToken(), bound.base, bound.pin);
      if (res.status === 401) holdRefusedRequest(sentAs, key);
    }
  }
  // A 401 on a live session is this request's own answer, not the session's
  // end (ADR-0227 D7, #6176): it goes to the caller and nothing is declared.
  if (res.status === 401) {
    if (live) refusedOnLiveSession.add(res);
    else sentAs.account.markAuthExpired();
  }
  return res;
}

/**
 * A raw GET for bytes (pictures, attachment content, avatars) with the bearer,
 * bound to the account that started it (ADR-0227 I-1 · I-2 · D4, #6176): the
 * token, server and pin are read once; the URL is refused before the network
 * when it would leave the pin; a redirect is not followed; the one 401 rotation
 * resends to the same server. Answers the `Response` whatever its status.
 */
export async function boundContentFetch(path: string, signal?: AbortSignal): Promise<Response> {
  const sentAs = sessionStamp();
  const bound = bindCredential();
  const send = async (token: string | null): Promise<Response> => {
    const url = credentialUrl({ token, base: bound.base, pin: bound.pin }, path);
    const res = await fetch(url, {
      headers: bearerHeaders(token),
      ...(token ? { redirect: AUTHED_REDIRECT } : {}),
      ...(signal ? { signal } : {}),
    });
    if (token && isRedirectAnswer(res)) throw new NetworkError("unreachable", REQUEST_TIMEOUT_MS);
    return res;
  };
  let res = await send(bound.token);
  let live = false;
  const key = refusedRequestKey(path);
  if (res.status === 401 && sentAs.account.getRefreshToken()) {
    if (refusedRequestHeld(sentAs, key)) live = true;
    else if (await rotateAfterUnauthorized(sentAs)) {
      live = true;
      res = await send(sentAs.account.getAccessToken());
      if (res.status === 401) holdRefusedRequest(sentAs, key);
    }
  }
  // As in `authedResponse`: on a live session a 401 is the caller's.
  if (res.status === 401) {
    if (live) refusedOnLiveSession.add(res);
    else sentAs.account.markAuthExpired();
  }
  return res;
}

/**
 * `authedResponse` that throws the server's error for any non-2xx answer.
 *
 * Exported so sibling modules (linked devices, …) reuse this path instead of
 * growing a private fetch wrapper that skips rotation.
 */
export async function authedRequest(
  path: string,
  init: RequestInit = {}
): Promise<HttpResponse> {
  return requireSuccessfulResponse(await authedResponse(path, init));
}

/**
 * Single-shot `authedResponse`: keeps the same session/account binding, server
 * origin pin, and manual-redirect refusal, but never rotates or replays on 401.
 * Only declares `markAuthExpired()` on 401 when the session has no refresh token
 * to present; when a refresh token exists, skipping rotation leaves session
 * liveness undecided. Answers the response whatever its status, for a write a
 * person must press again and whose non-2xx body is the contract (#8080).
 */
export async function authedResponseOnce(
  path: string,
  init: RequestInit = {}
): Promise<HttpResponse> {
  const sentAs = sessionStamp();
  const bound = bindCredential();
  const res = await rawRequest(path, init, bound.token, bound.base, bound.pin);
  if (res.status === 401 && !sentAs.account.getRefreshToken()) {
    if (sentAs.account !== currentAccount() || !anotherSessionStored(sentAs)) {
      sentAs.account.markAuthExpired();
    }
  }
  return res;
}

/** `authedResponseOnce` that throws the server's error for any non-2xx answer. */
export async function authedRequestOnce(
  path: string,
  init: RequestInit = {}
): Promise<HttpResponse> {
  return requireSuccessfulResponse(await authedResponseOnce(path, init));
}

function requireSuccessfulResponse(res: HttpResponse): HttpResponse {
  if (!res.ok) throw isRefusedOnLiveSession(res) ? new RequestRefusedError(parseError(res)) : parseError(res);
  return res;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await authedRequest(path, init);
  return responseRecord(res.json<unknown>()) as T;
}

/**
 * How a JSON call goes out. The default reads the account on screen when it is
 * called; a caller whose work takes several steps hands in one that is bound to
 * the account that started it (ADR-0227 I-2), so a later step cannot carry
 * another account's token.
 */
export type JsonRequest = <T>(path: string, init?: RequestInit) => Promise<T>;

/** The answer's error envelope as an `ApiError`, for a requester of one's own. */
export function apiErrorOf(res: HttpResponse): ApiError {
  return parseError(res);
}

/** Login / join / PATCH members/me `member` object. */
export function memberFromWire(value: unknown): Member {
  const kind = str(value, "kind");
  const id = str(value, "id");
  const workspaceId = str(value, "workspaceId");
  const displayName = str(value, "displayName");
  const handle = str(value, "handle");
  if (
    id === undefined ||
    workspaceId === undefined ||
    (kind !== "human" && kind !== "agent") ||
    displayName === undefined ||
    handle === undefined
  ) {
    throw new WireShapeError();
  }
  return { id, workspaceId, kind, displayName, handle };
}

function loginResponseFromWire(value: unknown): LoginResponse {
  const source = responseRecord(value);
  if (
    typeof source.accessToken !== "string" ||
    typeof source.refreshToken !== "string" ||
    typeof source.realtimeWebSocketUrl !== "string"
  ) {
    throw new WireShapeError();
  }
  return {
    accessToken: source.accessToken,
    refreshToken: source.refreshToken,
    realtimeWebSocketUrl: source.realtimeWebSocketUrl,
    member: memberFromWire(source.member),
  };
}

function joinResponseFromWire(value: unknown): JoinResponse {
  const login = loginResponseFromWire(value);
  const createdMember = bool(responseRecord(value), "createdMember");
  if (createdMember === undefined) throw new WireShapeError();
  return { ...login, createdMember };
}

function refreshResponseFromWire(value: unknown): RefreshResponse {
  const source = responseRecord(value);
  if (typeof source.accessToken !== "string" || typeof source.refreshToken !== "string") {
    throw new WireShapeError();
  }
  return { accessToken: source.accessToken, refreshToken: source.refreshToken };
}

/**
 * The address as the server will store it: trimmed and lowercased.
 *
 * This is a courtesy, not the comparison. Since #1234/#1248 every server-side
 * email lookup folds its own argument with SQL's `lower(btrim(...))`, so an
 * un-normalised address already resolves correctly — what this fixes is the
 * client sending one spelling while the account holds another, which shows up
 * the moment any surface echoes "signed in as …".
 *
 * It is deliberately no cleverer than trim+lowercase. The client must not try to
 * *replace* the server's normalisation (that is the mistake #1234 was about);
 * it only sends the address in the form the server would have written anyway.
 * JS `trim()` also removes the non-space whitespace that Postgres `btrim` leaves
 * alone, so a pasted address with a stray tab now lands instead of 401-ing.
 */
export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export async function login(
  email: string,
  password: string,
  workspace?: string
): Promise<LoginResponse> {
  const body: Record<string, string> = { email: normalizeEmail(email), password };
  // ADR-0227 D9 (#6493): send the typed workspace value verbatim — the server
  // handles case folding and leading/trailing whitespace. An empty/blank field
  // omits `workspace` so the request body stays identical to before.
  if (workspace !== undefined && workspace.trim() !== "") body.workspace = workspace;
  const base = apiBase();
  const res = await rawRequest(
    "/v1/auth/login",
    { method: "POST", body: JSON.stringify(body) },
    null,
    base,
    pinOfIssuer(base),
    true
  );
  if (!res.ok) throw parseError(res);
  const loginResponse = loginResponseFromWire(res.json<unknown>());
  adoptSignIn(loginResponse, base);
  return loginResponse;
}

/**
 * POST /v1/auth/login WITHOUT adopting the answer (ADR-0227 D8 · I-8, #6176):
 * adding an account leaves the current one — its tokens, its server, its
 * caches — untouched until the new sign-in has succeeded. `base` is the server
 * the credentials go to; the caller admits its origin first (I-15). Nothing is
 * stored here; `adoptAuthenticated` takes the answer once a slot is ready.
 */
export async function authenticate(
  email: string,
  password: string,
  workspace: string | undefined,
  base: string
): Promise<LoginResponse> {
  const body: Record<string, string> = { email: normalizeEmail(email), password };
  if (workspace && workspace.trim()) body.workspace = workspace.trim();
  const res = await rawRequest(
    "/v1/auth/login",
    { method: "POST", body: JSON.stringify(body) },
    null,
    base,
    pinOfIssuer(base),
    true
  );
  if (!res.ok) throw parseError(res);
  return loginResponseFromWire(res.json<unknown>());
}

/**
 * Adopt a sign-in `authenticate` returned as the current session — the same
 * step `login` takes (a new session epoch, the store's `applyLogin`, the
 * refresh-key bind on a host that proves). `base` is where it was issued.
 */
export function adoptAuthenticated(response: LoginResponse, base: string): void {
  adoptSignIn(response, base);
}

// ---- invite self-signup (POST /v1/join) -------------------------------------
// Public route, mounted outside AuthMiddleware: the invite code IS the only
// credential, and leaves only in the body of join or its preview. Success
// returns a full session token pair (openapi.yaml JoinResponse), so applying it
// here is the spec'd join-login path, not an invented auto-login.

export interface JoinCompany {
  key: string;
  label: string;
  noticeVersion: number;
}

export interface JoinConsents {
  locale: string;
  choices: { key: string; noticeVersion: number; allowed: boolean }[];
}

/** Public, optional and never cached. Treat a partial or unreadable notice as no preview. */
export async function previewJoin(code: string, base: string): Promise<JoinCompany[]> {
  try {
    const res = await rawRequest("/v1/join/preview", {
      method: "POST", body: JSON.stringify({ code: code.trim() }), cache: "no-store",
    }, null, base, pinOfIssuer(base), true);
    if (!res.ok) return [];
    const { aiConsentTargets } = responseRecord(res.json<unknown>());
    if (!Array.isArray(aiConsentTargets)) return [];
    const seen = new Set<string>();
    return aiConsentTargets.map(item => {
      const { key, label, noticeVersion } = responseRecord(item);
      if (typeof key !== "string" || !key.trim() || seen.has(key) ||
          typeof label !== "string" || !label.trim() || typeof noticeVersion !== "number" ||
          !Number.isInteger(noticeVersion) || noticeVersion < 1 || noticeVersion > 2147483647) {
        throw new WireShapeError();
      }
      seen.add(key);
      return { key, label, noticeVersion };
    });
  } catch {
    return [];
  }
}

/** Display name from the email local part, same derivation as the mac client. */
export function displayNameFromEmail(email: string): string {
  const local = email.split("@")[0] ?? email;
  return local
    .split(".")
    .filter((part) => part !== "")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/** Handle from the email local part: a-z, 0-9 and hyphen, never empty. */
export function handleFromEmail(email: string): string {
  const local = (email.split("@")[0] ?? email).toLowerCase();
  const mapped = Array.from(local)
    .map((ch) => (/[a-z0-9-]/.test(ch) ? ch : "-"))
    .join("");
  const trimmed = mapped.replace(/^-+/, "").replace(/-+$/, "");
  return trimmed === "" ? "oort-user" : trimmed;
}

function browserTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Redeem an invite code and land in the workspace it belongs to. The person
 * supplies an email and a password: the handle is derived from the email
 * exactly as the mac chooser derives it, so the same person joining from either
 * client gets the same identity.
 *
 * `displayName` is the name the invite screen asks for (「팀에서 보일 이름」,
 * ADR-0193 D7 초대 1화면). Blank or absent falls back to the email derivation,
 * because the server rejects an empty `displayName`.
 */
export async function joinWithInvite(
  code: string,
  email: string,
  password: string,
  displayName?: string,
  aiConsents?: JoinConsents
): Promise<JoinResponse> {
  const base = apiBase();
  const joinResponse = await requestJoin(code, email, password, displayName, base, aiConsents);
  adoptSignIn(joinResponse, base);
  return joinResponse;
}

/**
 * POST /v1/join WITHOUT adopting the answer (ADR-0227 D8 · I-8): the invite
 * analogue of `authenticate`. Adding a workspace from the signed-in app leaves
 * the current account untouched until the new account has a slot; `base` is
 * the server the invite belongs to and the caller admits its origin first
 * (I-15). Nothing is stored here.
 */
export function redeemInvite(
  code: string,
  email: string,
  password: string,
  displayName: string | undefined,
  base: string,
  aiConsents?: JoinConsents
): Promise<JoinResponse> {
  return requestJoin(code, email, password, displayName, base, aiConsents);
}

async function requestJoin(
  code: string,
  email: string,
  password: string,
  displayName: string | undefined,
  base: string,
  aiConsents?: JoinConsents
): Promise<JoinResponse> {
  // Normalised rather than merely trimmed, and the derivations read the same
  // value: the row this creates will hold `lower(btrim(...))`, so deriving the
  // display name from any other spelling would name the account after a string
  // it does not contain (`ADA@…` had been shouting "ADA" back at people).
  const normalizedEmail = normalizeEmail(email);
  const res = await rawRequest(
    "/v1/join",
    {
      method: "POST",
      body: JSON.stringify({
        code: code.trim(),
        aiConsents,
        email: normalizedEmail,
        displayName:
          displayName !== undefined && displayName.trim() !== ""
            ? displayName.trim()
            : displayNameFromEmail(normalizedEmail),
        handle: handleFromEmail(normalizedEmail),
        password,
        timeZone: browserTimeZone(),
      }),
    },
    null,
    base,
    pinOfIssuer(base),
    true
  );
  if (!res.ok) throw parseError(res);
  return joinResponseFromWire(res.json<unknown>());
}

/**
 * Which kind of link `POST /v1/claim` spent (ADR-0215 D6, #4603). The server adds it to the 200, 409 and
 * 410 bodies and to nothing else: a 404, 400 or 429 answers the same for every token, so a stranger cannot
 * tell the kinds apart (the token is 256 bits, so the kind is not an oracle for the one who holds it).
 * Absent means an older server or an answer that never carries it; a caller must not guess a kind.
 */
export type ClaimKind = "owner_bootstrap" | "password_reset";

export function parseClaimKind(value: unknown): ClaimKind | undefined {
  return value === "owner_bootstrap" || value === "password_reset" ? value : undefined;
}

/** A claim refusal (409 used, 410 expired) that says which kind of link it was. */
export class ClaimApiError extends ApiError {
  readonly claimKind: ClaimKind;
  constructor(base: ApiError, claimKind: ClaimKind) {
    super(base.status, base.message, base.code, base.retryAfterSeconds);
    this.name = "ClaimApiError";
    this.claimKind = claimKind;
  }
}

/**
 * The refusal, plus the kind when the server named one. Only 409 and 410 are read: the server puts
 * `claimKind` beside `error` there, and this reader also accepts it inside `error` (E-4 #4596 had not
 * landed when this was written, so the exact place is one thing to align after it does). Any other
 * status stays a plain `ApiError`, so a body that grows the field on a 404 is not believed.
 */
function claimErrorFromResponse(res: HttpResponse): ApiError {
  const base = parseError(res);
  if (res.status !== 409 && res.status !== 410) return base;
  const body = res.jsonOrNull<{ claimKind?: unknown; error?: { claimKind?: unknown } }>();
  const kind = parseClaimKind(body?.claimKind) ?? parseClaimKind(body?.error?.claimKind);
  return kind === undefined ? base : new ClaimApiError(base, kind);
}

/** A claim's session, plus the kind of link it spent when the server said (see `ClaimKind`). */
export type ClaimedSession = LoginResponse & { claimKind?: ClaimKind };

/**
 * Consume a claim token (first owner, or a member's password reset) and land signed in. Public route,
 * mounted outside AuthMiddleware: the token IS the only credential. Success returns a LoginResponse, so
 * applying it here is the spec'd claim-login path. `claimKind` rides on the result only for the caller
 * to route on; it never reaches the session store.
 */
export async function claimOwnerPassword(
  token: string,
  password: string
): Promise<ClaimedSession> {
  const base = apiBase();
  const res = await rawRequest(
    "/v1/claim",
    {
      method: "POST",
      body: JSON.stringify({ token: token.trim(), password }),
    },
    null,
    base,
    pinOfIssuer(base),
    true
  );
  if (!res.ok) throw claimErrorFromResponse(res);
  const body = res.json<unknown>();
  const claimResponse = loginResponseFromWire(body);
  adoptSignIn(claimResponse, base);
  const claimKind = parseClaimKind(str(responseRecord(body), "claimKind"));
  return claimKind === undefined ? claimResponse : { ...claimResponse, claimKind };
}

// ---- device-link redeem (POST /v1/auth/device-link/redeem, ADR-0180 D3) -----
// Public, like /v1/join: the phone holds a one-time voucher and no bearer.
// LoginResponse plus `pendingSas`. The session is applied here only when the
// SAS hold is off; public-origin mode keeps tokens in the caller until the
// issuer confirms and a probe returns 200.

export interface DeviceLinkRedeemResult {
  session: LoginResponse;
  pendingSas: boolean;
  /** Four-digit SAS when the server sent one. Null when omitted (OpenAPI). */
  sas: string | null;
  /**
   * The server that redeemed the voucher and issued `session` (#5816). A held
   * session is probed and activated against this server only.
   */
  server: string;
}

export type DeviceLinkProbe = "active" | "pending" | "unreachable";

function fourDigitSas(value: string | undefined): string | null {
  return value !== undefined && /^\d{4}$/.test(value) ? value : null;
}

function deviceLinkRedeemFromWire(value: unknown, server: string): DeviceLinkRedeemResult {
  const source = responseRecord(value);
  const pendingSas = bool(source, "pendingSas");
  if (pendingSas === undefined) throw new WireShapeError();
  return {
    session: loginResponseFromWire(source),
    pendingSas,
    sas: fourDigitSas(str(source, "sas")),
    server,
  };
}

export async function redeemDeviceLink(
  token: string,
  device: { name: string; platform: string }
): Promise<DeviceLinkRedeemResult> {
  const base = apiBase();
  const result = await exchangeDeviceLink(token, device, base);
  if (result.pendingSas) {
    // A held session is not adopted yet, but it is the redeeming server's all
    // the same: when the device already points elsewhere it is never activated.
    refuseIfServerMoved(result.session, base);
  } else {
    adoptSignIn(result.session, base);
  }
  return result;
}

/**
 * POST /v1/auth/device-link/redeem WITHOUT adopting the answer (ADR-0227 D8 ·
 * I-8): the QR analogue of `authenticate`. A phone that still holds other
 * accounts seats the session itself. `base` is the server the voucher goes to
 * and the caller admits its origin first (I-15). Nothing is stored here.
 */
export async function exchangeDeviceLink(
  token: string,
  device: { name: string; platform: string },
  base: string
): Promise<DeviceLinkRedeemResult> {
  const res = await rawRequest(
    "/v1/auth/device-link/redeem",
    {
      method: "POST",
      body: JSON.stringify({
        token: token.trim(),
        device: {
          name: device.name.trim(),
          platform: device.platform.trim(),
        },
      }),
    },
    null,
    base,
    pinOfIssuer(base),
    true
  );
  if (!res.ok) throw parseError(res);
  return deviceLinkRedeemFromWire(res.json<unknown>(), base);
}

/**
 * Land the redeemed session after SAS confirm (or immediately if no hold).
 * `server` is `DeviceLinkRedeemResult.server`: the session is adopted only
 * while this device still points there (#5816).
 */
export function activateDeviceLinkSession(session: LoginResponse, server: string): void {
  adoptSignIn(session, server);
}

/**
 * Ask whether a redeemed access token is usable yet. Does not touch the
 * session store and does not treat 401 as "signed out" — pending SAS is 401
 * until the issuer confirms. Sent to `server` (`DeviceLinkRedeemResult.server`),
 * the one that issued the token, whatever this device points at by now (#5816).
 */
export async function probeDeviceLinkAccess(
  accessToken: string,
  workspaceId: string,
  server: string
): Promise<DeviceLinkProbe> {
  try {
    const res = await rawRequest(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels`,
      { method: "GET" },
      accessToken,
      server,
      pinOfIssuer(server)
    );
    if (res.ok) return "active";
    if (res.status === 401) return "pending";
    return "pending";
  } catch {
    return "unreachable";
  }
}

/**
 * Resume a stored session after a reload or a webview restart (M9). The access
 * token was never persisted, so resuming IS one refresh rotation; identity and
 * the websocket address come from the stored login response.
 *
 * Returns null when there is nothing to resume or the stored refresh token is
 * dead, and wipes local state in that case so the login screen is not shown
 * beside a token that still looks valid.
 */
export async function restoreSession(): Promise<LoginResponse | null> {
  // The account this restore is for, captured now (ADR-0227 I-2 · D4, #6176):
  // its rotation, its result and any wipe are that account's alone, whichever
  // account is current by the time the rotation answers.
  const account = currentAccount();
  if (!account.getPersistedSession()) return null;
  // The sign-in this restore resumes: a newer one on the same account (signed
  // in while the restore was still in the air) is never wiped or replaced here.
  const presented = account.getRefreshToken();
  const outcome = (await rotateSession(account)).outcome;
  // **Nothing answered ⇒ nothing is proven.** Keep the credentials and let the
  // caller render cached content (P15); the next launch with a network can still
  // rotate. Wiping here is what signed people out after one offline start.
  if (outcome === "unreachable") return null;
  const persisted = account.getPersistedSession();
  const token = account.getAccessToken();
  if (outcome !== "rotated" || !persisted || !token) {
    if (outcome !== "rotated" && account.getRefreshToken() !== presented) return null;
    account.clearSession();
    return null;
  }
  // Switched away meanwhile: the restored session is its own account's and is
  // not handed to the screen now showing another one.
  if (account !== currentAccount()) return null;
  return restoredLoginResponse(persisted, token);
}

export interface LogoutOptions {
  /**
   * Host cleanup that needs the leaving session one last time — the phone
   * revoking its push registration (#2677, ADR-0120 D4). Runs AFTER the local
   * wipe (the person is already out) and BEFORE the server revocation (the last
   * moment the leaving access token still authenticates), with that token: the
   * captured one, or the one a rotation in flight minted. Awaited — the
   * revocation waits until it settles, so its request is answered before the
   * token dies; bound its own deadline accordingly. A rejection is swallowed —
   * it never stops the revocation.
   *
   * `apiBase` is the server that issued that token (#5816). Send there, never
   * to the stored server read later: it may already name another one.
   */
  beforeRevoke?: (accessToken: string, apiBase: string) => Promise<unknown>;
}

/**
 * Log out completely. The local wipe happens FIRST and unconditionally, so a
 * slow or failing network can never leave a usable token on the device; the
 * server revocation then runs as a best effort with the leaving pair.
 *
 * The leaving pair is the captured one — unless a refresh rotation is in the
 * air. Then the captured pair is already spent: the server revoked its refresh
 * half when the request arrived, and the pair it minted comes back to a store
 * this function has just wiped (the host's `applyRotation` drops it). Revoking
 * the spent pair ends nothing (`revokedRefresh:false`) and the minted pair would
 * live on the server for 30 days; a QR-linked rotation has also killed the
 * captured access half, so `beforeRevoke` would be refused too. So the network
 * half joins the rotation and uses what it minted (#2677 review M1). When the
 * rotation fails, the captured pair is all there is, as before.
 *
 * Every request this makes — `beforeRevoke`'s, the revocation, the host's
 * revocation, the rotation an expired access token needs — goes to the server
 * that issued the leaving pair, read in the same tick as the tokens (#5816).
 * Changing the stored server afterwards never redirects them.
 */
export async function logout(options: LogoutOptions = {}): Promise<void> {
  await endSession(currentAccount(), options, false);
}

/**
 * What signing an account out achieved on the server (ADR-0227 D7, #6176). The
 * device half is done before any of these: nothing is left on the device
 * whatever the answer.
 *   revoked      the server confirmed the revocation;
 *   unconfirmed  a revocation was sent and not confirmed (unreachable, refused,
 *                or the pair had already ended) — the session ends on its own;
 *   nothing      there was no token to revoke.
 */
export type SignOutOutcome = "revoked" | "unconfirmed" | "nothing";

/**
 * Sign out an account this context is NOT showing (ADR-0227 D7 「○○에서
 * 로그아웃」 · 「모든 워크스페이스에서 로그아웃」, #6176): its device half at
 * once, then its server half with its own tokens to its own pin. It has no
 * access token in memory, so its refresh token is rotated once (with a proof,
 * or through the desktop shell) and the minted pair revoked. The current
 * account's work is untouched: no session epoch moves.
 */
export function logoutAccount(account: AccountPort, options: LogoutOptions = {}): Promise<SignOutOutcome> {
  return endSession(account, options, true);
}

/**
 * `everyToken`: with no access token in memory, the refresh token is rotated
 * once and the minted pair revoked (an account signed out by name, D7). The
 * single sign-in's `logout()` keeps its rule: no access token, nothing sent.
 */
async function endSession(account: AccountPort, options: LogoutOptions, everyToken: boolean): Promise<SignOutOutcome> {
  // The account signing out, captured by the caller (ADR-0227 I-2): everything
  // below is its own, whichever account is current by the time it runs.
  const idle = account !== currentAccount();
  // Whatever this session still has in the air is no longer sent again (#5816).
  // Another account's session is not this context's: its epoch stays.
  if (!idle) nextSessionEpoch();
  // The server this session belongs to. Read first, with the tokens below, in
  // the same tick: nothing after an `await` re-reads it. A pair a joined
  // rotation minted is revoked where that rotation sent its refresh.
  // The origin the leaving tokens are pinned to is read with it (ADR-0227 I-1).
  let { base, pin } = bindingOfAccount(account);
  // Join only a rotation that has actually presented its token. One still
  // waiting for another tab's lock has spent nothing: once the store is wiped
  // below it finds no token and never posts (#3072 review M1).
  const state = rotations.get(account);
  const rotation = state?.posted ? state.inFlight : null;
  if (state && rotation) state.joinedByLogout = true;
  let access = account.getAccessToken();
  let refresh = account.getRefreshToken();
  // Captured before the wipe: the proof and the host's revocation name them.
  const identity = identityOf(account);
  // A sign-out the person asked for: the account goes, not only its tokens (ADR-0227 D7).
  account.clearSession("signed-out");
  if (rotation) {
    // Never rejects: the rotation turns its own failures into an outcome.
    const { pair, base: mintedAt, pin: mintedPin } = await rotation;
    if (pair) {
      access = pair.accessToken;
      refresh = pair.refreshToken;
      if (mintedAt !== undefined) base = mintedAt;
      if (mintedPin !== undefined) pin = mintedPin;
    }
  }
  // Nothing the server will accept a revocation for — unless the account is
  // signed out by name (not the one on screen, or every account at once): it
  // may never have held an access token in this context, and its refresh token
  // is rotated below to revoke the pair (D7).
  if (!access && !((idle || everyToken) && refresh)) return "nothing";
  if (access && options.beforeRevoke) {
    try {
      await options.beforeRevoke(access, base);
    } catch {
      // Best effort by contract: the session still has to end.
    }
  }
  // The desktop shell holds the refresh token (#3106): it revokes with it,
  // and rotates it with a proof first when the access token has expired.
  const session = account;
  if (session.revokeThroughHost && identity) {
    try {
      const carried = await session.revokeThroughHost({
        // No access token: the shell's logout meets a 401 and rotates the
        // stashed refresh token with a proof, then revokes the minted pair.
        accessToken: access ?? "",
        refreshToken: refresh,
        ...identity,
        apiBase: base,
      });
      if (carried === "revoked") return "revoked";
      if (carried) return "unconfirmed";
    } catch {
      // Best effort, like every revocation here.
      return "unconfirmed";
    }
  }
  const revoke = (accessToken: string, refreshToken: string | null) =>
    rawRequest(
      "/v1/auth/logout",
      {
        method: "POST",
        body: JSON.stringify(refreshToken ? { refreshToken } : {}),
      },
      accessToken,
      base,
      pin
    );
  try {
    // No access token (an account not on screen): straight to the rotation.
    const res = access ? await revoke(access, refresh) : null;
    if (res && res.ok) return "revoked";
    if ((res === null || res.status === 401) && refresh) {
      // The access token expired before the server revoked anything, while the
      // refresh token is alive for 30 days. Rotate that pair once and revoke
      // the result, otherwise the session stays valid on the server. The store
      // is already wiped, so this rotation is carried by locals only — with
      // the refresh key's proof like every refresh (#3106): under `require`
      // an unproven one would be refused and the lineage would live on.
      const rotated = await refreshWithRetries(refresh, identity, false, base, pin, account);
      if (rotated && !rotated.handle) {
        const done = await revoke(rotated.pair.accessToken, rotated.pair.refreshToken);
        if (done.ok) return "revoked";
      }
    }
  } catch {
    // A network failure must not trap the user inside the session; the local
    // wipe above already happened and the tokens expire on their own. With a
    // deadline on every call this now also ENDS: before, a logout aimed at an
    // unreachable server left a promise pending for the life of the app.
  }
  return "unconfirmed";
}

/**
 * The realtime token callback of a connection made as `createdAs` (ADR-0227
 * 마3-17, #6176): it answers that session's token only. Once the app has
 * switched to another account (or signed out) it fails the way an unanswered
 * request does, so the old connection never dials with the new account's token.
 */
export async function fetchRealtimeTokenAs(createdAs: SessionStamp): Promise<string> {
  if (!isCurrentSession(createdAs)) throw new NetworkError("unreachable", REQUEST_TIMEOUT_MS);
  const token = await fetchRealtimeToken();
  if (!isCurrentSession(createdAs)) throw new NetworkError("unreachable", REQUEST_TIMEOUT_MS);
  return token;
}

export async function fetchRealtimeToken(): Promise<string> {
  const res = await request<RealtimeTokenResponse>("/v1/auth/realtime-token", {
    method: "POST",
  });
  return res.token;
}

/** A foreground handshake must not first spend a round trip on an expired JWT.
 * Rotation uses the same proof, single flight and session ownership guards as
 * a 401 recovery. Unknown expiry is refreshed conservatively, never trusted.
 */
export async function fetchFreshRealtimeToken(nowMs = Date.now()): Promise<string> {
  const expiresAt = tokenExpiresAtMs(coreSession().getAccessToken());
  if (expiresAt === null || expiresAt - nowMs <= 120_000) {
    if (!(await rotateAfterUnauthorized(sessionStamp()))) throw new ApiError(401, "Session expired");
  }
  return fetchRealtimeToken();
}

export async function listChannels(workspaceId: string): Promise<Channel[]> {
  const res = await request<{ channels: Channel[] }>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels`
  );
  return (arrayField<Channel>(res, "channels") ?? []).filter((row) => record(row)?.archivedAtMs == null).map((row) => {
    // A row that is not an object stays as it was: this decoder adds one field, it does not judge rows.
    if (record(row) === null) return row;
    const { active_huddle: wire, isGroup: flag, ...channel } = row as Channel & { active_huddle?: unknown };
    const isGroup = optionalTyped<boolean>({ isGroup: flag }, "isGroup", "boolean");
    return { ...channel, ...(isGroup === undefined ? {} : { isGroup }), activeHuddle: channelActiveHuddleFromWire(wire) };
  });
}

/** Channel membership row, as the write endpoints return it. */
export interface ChannelMembership {
  id: string;
  workspaceId: string;
  channelId: string;
  memberId: string;
  role: MembershipRole;
  joinedAtMs: number;
  leftAtMs?: number;
}

/**
 * Result of POST /v1/workspaces/{ws}/channels (server CreateChannelResponse).
 * The creator is inserted as `owner` of the new channel in the same
 * transaction, so the caller is already a member when this resolves.
 */
export interface CreatedChannel {
  channel: Channel;
  creatorMembership: ChannelMembership;
}

export interface CreateChannelInput {
  kind: "public" | "private";
  /**
   * Already trimmed and lowercased by the caller. The server normalises again
   * and rejects anything outside `[a-z0-9]` plus hyphen/underscore, so the
   * client applies the same rule up front instead of showing an English 400.
   */
  name: string;
  /** Optional; omitted rather than sent empty, which the server reads as null. */
  topic?: string;
}

/**
 * Create a channel. Requires workspace owner/admin (ChannelRoutes guards it),
 * answers 409 when an unarchived non-DM channel already carries the name
 * case-insensitively, and 201 with the created row otherwise.
 */
export function createChannel(
  workspaceId: string,
  input: CreateChannelInput
): Promise<CreatedChannel> {
  return request<CreatedChannel>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels`,
    { method: "POST", body: JSON.stringify(input) }
  );
}

/**
 * Result of POST /v1/workspaces/{ws}/dms. The call is idempotent per participant
 * pair: it creates the channel on the first call (201) and returns the existing
 * one afterwards (200). `created` tells the two apart; `channel.id` is the
 * SERVER's answer to "which DM is this", so a client never has to match a pair
 * against its own channel list to find out.
 */
export interface OpenedDirectMessage {
  channel: Channel;
  created: boolean;
}

/** Open (or reuse) the 1:1 DM channel with another member. */
/**
 * 부르기 칸에 둔 내 에이전트 (ADR-0239 D7). `null` 은 공간의 기본(코메토)이다. 읽을 때마다 서버가 지금도 고를 수 있는 에이전트인지 다시 보므로 떠난 ·
 * 보관된 에이전트는 `null` 로 온다. 길이 없는 옛 서버는 404 다.
 */
export function fetchMainAgent(workspaceId: string, ask: JsonRequest = request): Promise<string | null> {
  return ask<{ agentMemberId: string | null }>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/members/me/main-agent`
  ).then((answer) => answer.agentMemberId ?? null);
}

/** 고른다. 지금 고를 수 없는 에이전트는 404 다. */
export function setMainAgent(
  workspaceId: string,
  agentMemberId: string | null,
  ask: JsonRequest = request
): Promise<string | null> {
  return ask<{ agentMemberId: string | null }>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/members/me/main-agent`,
    { method: "PUT", body: JSON.stringify({ agentMemberId }) }
  ).then((answer) => answer.agentMemberId ?? null);
}

export function openDirectMessage(
  workspaceId: string,
  memberId: string
): Promise<OpenedDirectMessage> {
  return request<OpenedDirectMessage>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/dms`,
    { method: "POST", body: JSON.stringify({ memberId }) }
  );
}

export interface CreateGroupDmInput {
  memberIds: readonly string[];
  clientRequestId: string;
  name?: string;
}

export interface GroupDmAgentRequest {
  admissionId: string;
  agentMemberId: string;
  approvalIds: string[];
  expiresAtMs: number;
}

export interface CreatedGroupDm extends OpenedDirectMessage {
  agentRequests: GroupDmAgentRequest[];
}

function groupChannel(value: unknown, workspaceId: string, channelId?: string): Channel {
  const channel = decodeArchivedListChannelRow(value);
  if (channel.kind !== "dm" || channel.isGroup !== true || channel.archivedAtMs !== undefined ||
      !uuidEq(channel.workspaceId, workspaceId) || (channelId !== undefined && !uuidEq(channel.id, channelId)) ||
      !channel.memberIds?.length || channel.memberIds.some(id => !id.trim())) throw new WireShapeError();
  return channel;
}

/** 첫 글을 다시 보낼 때도 초안에 붙여 둔 번호를 그대로 써요. */
export async function createGroupDm(
  workspaceId: string, input: CreateGroupDmInput, ask: JsonRequest = request
): Promise<CreatedGroupDm> {
  const result = responseRecord(await ask<unknown>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/dms/groups`,
    { method: "POST", body: JSON.stringify(input) }
  ));
  const created = bool(result, "created");
  const requests = arrayField(result, "agentRequests");
  if (created === undefined || !requests) throw new WireShapeError();
  const agentRequests = requests.map(value => {
    const row = responseRecord(value);
    const approvalIds = stringArrayField(row, "approvalIds");
    const expiresAtMs = optionalSafeIntField(row, "expiresAtMs");
    if (!approvalIds?.length || approvalIds.some(id => !id.trim()) || expiresAtMs === undefined || expiresAtMs <= 0)
      throw new WireShapeError();
    return {
      admissionId: requiredIdField(row, "admissionId"),
      agentMemberId: requiredIdField(row, "agentMemberId"),
      approvalIds, expiresAtMs,
    };
  });
  return { channel: groupChannel(result.channel, workspaceId), created, agentRequests };
}

/** 이름을 지울 때는 null을 보내요. */
export async function renameGroupDm(
  workspaceId: string, channelId: string, name: string | null, ask: JsonRequest = request
): Promise<Channel> {
  const result = responseRecord(await ask<unknown>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/dms/${encodeURIComponent(channelId)}`,
    { method: "PATCH", body: JSON.stringify({ name }) }
  ));
  return groupChannel(result.channel, workspaceId, channelId);
}

/** Closed five-section partition of visible active agents (ADR-0229 「아8·아9 · 명부」, #7424). */
export type RosterAgentSectionId =
  | "local_machine"
  | "our_space"
  | "teammate_agents"
  | "team_agents"
  | "external";

export type RosterAgentSectionStatus = "ok" | "forbidden";

export interface RosterAgentSectionDto {
  section: RosterAgentSectionId;
  status: RosterAgentSectionStatus;
  count: number;
  agentMemberIds: string[];
}

/** Closed three-group overview order (ADR-0229 「아8·아9 · 명부」, #7424): mine → team → teammates. */
export type RosterAgentOverviewGroupId = "mine" | "team" | "teammates";

export interface RosterAgentOverviewItemDto {
  agentMemberId: string;
  group: RosterAgentOverviewGroupId;
}

export interface RosterAgentOverviewGroupDto {
  group: RosterAgentOverviewGroupId;
  count: number;
  agentMemberIds: string[];
}

export interface RosterAgentOverviewDto {
  totalCount: number;
  maxCards: number;
  items: RosterAgentOverviewItemDto[];
  groups: RosterAgentOverviewGroupDto[];
}

export interface WorkspaceRosterMeta {
  agentSections?: RosterAgentSectionDto[];
  agentOverview?: RosterAgentOverviewDto;
}

const VALID_ROSTER_SECTIONS = new Set<string>([
  "local_machine",
  "our_space",
  "teammate_agents",
  "team_agents",
  "external",
]);

const VALID_OVERVIEW_GROUPS = new Set<string>(["mine", "team", "teammates"]);

const rosterMetaByResult = new WeakMap<readonly RosterMember[], WorkspaceRosterMeta>();

/** Read additive `#7424` roster projection metadata attached to a `fetchRoster` result, if present. */
export function getRosterMeta(
  members: readonly RosterMember[] | undefined
): WorkspaceRosterMeta | undefined {
  return members ? rosterMetaByResult.get(members) : undefined;
}

function parseRosterAgentSections(raw: unknown): RosterAgentSectionDto[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const parsed: RosterAgentSectionDto[] = [];
  for (const item of raw) {
    const rec = record(item);
    if (!rec) continue;
    const section = str(rec, "section");
    const status = str(rec, "status");
    const count = num(rec, "count");
    const ids = arrayField(rec, "agentMemberIds");
    if (
      !section ||
      !VALID_ROSTER_SECTIONS.has(section) ||
      (status !== "ok" && status !== "forbidden") ||
      count === undefined ||
      !ids
    ) {
      continue;
    }
    const agentMemberIds = ids.filter((id): id is string => typeof id === "string" && id.trim() !== "");
    parsed.push({
      section: section as RosterAgentSectionId,
      status,
      count: Math.max(0, Math.floor(count)),
      agentMemberIds,
    });
  }
  return parsed.length > 0 ? parsed : undefined;
}

function parseRosterAgentOverview(raw: unknown): RosterAgentOverviewDto | undefined {
  const rec = record(raw);
  if (!rec) return undefined;
  const totalCount = num(rec, "totalCount");
  const maxCards = num(rec, "maxCards");
  const rawItems = arrayField(rec, "items");
  const rawGroups = arrayField(rec, "groups");
  if (totalCount === undefined || maxCards === undefined || !rawItems || !rawGroups) return undefined;
  const items: RosterAgentOverviewItemDto[] = [];
  for (const entry of rawItems) {
    const item = record(entry);
    if (!item) continue;
    const agentMemberId = str(item, "agentMemberId");
    const group = str(item, "group");
    if (!agentMemberId || !group || !VALID_OVERVIEW_GROUPS.has(group)) continue;
    items.push({ agentMemberId, group: group as RosterAgentOverviewGroupId });
  }
  const groups: RosterAgentOverviewGroupDto[] = [];
  for (const entry of rawGroups) {
    const item = record(entry);
    if (!item) continue;
    const group = str(item, "group");
    const count = num(item, "count");
    const ids = arrayField(item, "agentMemberIds");
    if (!group || !VALID_OVERVIEW_GROUPS.has(group) || count === undefined || !ids) continue;
    groups.push({
      group: group as RosterAgentOverviewGroupId,
      count: Math.max(0, Math.floor(count)),
      agentMemberIds: ids.filter((id): id is string => typeof id === "string" && id.trim() !== ""),
    });
  }
  return {
    totalCount: Math.max(0, Math.floor(totalCount)),
    maxCards: Math.max(0, Math.floor(maxCards)),
    items,
    groups,
  };
}

/**
 * Active workspace members, humans and agents alike (agents are members).
 *
 * `includeSuspended` asks for the suspended humans as well (`?include=suspended`, #5814): the server honours it only for
 * an owner or admin person on a full session and ignores it for everyone else, and a server older than #5814 ignores the
 * unknown query key (`RosterQuery` has no `deny_unknown_fields`) and keeps returning the active roster. Only the web
 * roster query that feeds the member tab and the profile's 「정지 풀기」 asks (#5781); every other caller — the phone,
 * one-off reads — keeps the active roster, so a suspended person cannot leak into a picker that never expected one.
 */
export async function fetchRoster(
  workspaceId: string,
  options: { includeSuspended?: boolean; section?: RosterAgentSectionId } = {}
): Promise<RosterMember[]> {
  const params = new URLSearchParams();
  if (options.includeSuspended === true) params.set("include", "suspended");
  if (options.section) params.set("section", options.section);
  const qs = params.toString();
  const query = qs ? `?${qs}` : "";
  const res = await request<{
    members: RosterMember[];
    agentSections?: unknown;
    agentOverview?: unknown;
  }>(`/v1/workspaces/${encodeURIComponent(workspaceId)}/roster${query}`);
  const members = (arrayField(res, "members") ?? [])
    .map(sanitizeRosterMember)
    .filter(isRosterMember);
  const agentSections = parseRosterAgentSections(record(res)?.agentSections);
  const agentOverview = parseRosterAgentOverview(record(res)?.agentOverview);
  if (agentSections || agentOverview) {
    rosterMetaByResult.set(members, { agentSections, agentOverview });
  }
  return members;
}

// ---- Presence (ADR-0160, 사용자 프레즌스 6b) -------------------------------
//   GET /v1/workspaces/{ws}/presence   — the caller's own declared status
//   PUT /v1/workspaces/{ws}/presence   — set it (single write path)
//
// This is the durable ③ half. Availability ② never comes back through THIS API:
// it arrives as `online` on each roster row (read from the transport by the
// server, #4692), and the connection ① fact is the client's own `connStatus`.
// The effective dot is composed on the client via `effectivePresence` /
// `humanPresenceDot`.

/**
 * The four values that actually get rendered — `f(declared, available)`
 * (ADR-0160 D3). Never stored anywhere; computed at the render edge from the
 * durable declared status and a live availability boolean.
 *
 *   * `dnd` wins outright (it means "do not ping me", true even while connected);
 *   * `away` next;
 *   * `auto` resolves by availability: online when available, offline otherwise.
 *
 * `declared` may be `undefined` (a server too old to carry it, or a member with
 * none), in which case only availability decides — online vs offline.
 */
export type EffectivePresence = "online" | "away" | "dnd" | "offline";

export function effectivePresence(
  declared: PresenceStatus | undefined,
  available: boolean
): EffectivePresence {
  if (declared === "dnd") return "dnd";
  if (declared === "away") return "away";
  return available ? "online" : "offline";
}

function parsePresenceSnapshot(
  value: unknown,
  fallbackStatus: PresenceStatus
): PresenceSnapshot {
  const source = record(value) ?? {};
  const status = isPresenceStatus(source.status) ? source.status : fallbackStatus;
  const snapshot: PresenceSnapshot = { status };
  const emoji = str(source, "statusEmoji");
  const text = str(source, "statusText");
  const expires = num(source, "statusExpiresAtMs");
  const dndUntil = num(source, "dndUntilMs");
  if (status === "dnd" && dndUntil !== undefined) snapshot.dndUntilMs = dndUntil;
  if (emoji !== undefined && emoji.trim() !== "") snapshot.statusEmoji = emoji;
  if (text !== undefined && text.trim() !== "") snapshot.statusText = text;
  if (expires !== undefined) snapshot.statusExpiresAtMs = expires;
  return snapshot;
}

/** Read the caller's own declared status (auto/away/dnd) plus custom fields. */
export async function fetchPresenceStatus(
  workspaceId: string
): Promise<PresenceSnapshot> {
  const res = await request<unknown>(
    `/v1/workspaces/${encodeURIComponent(workspaceId.toLowerCase())}/presence`
  );
  return parsePresenceSnapshot(res, "auto");
}

/**
 * Set the caller's own declared status and optional custom status.
 * Untouched custom keys must be omitted so a declared-status write cannot
 * clear emoji/text/expiry. JSON null clears a key. Broadcasts on the existing
 * `type: presence` rail.
 */
export async function setPresenceStatus(
  workspaceId: string,
  write: PresenceWrite
): Promise<PresenceSnapshot> {
  const res = await request<unknown>(
    `/v1/workspaces/${encodeURIComponent(workspaceId.toLowerCase())}/presence`,
    { method: "PUT", body: JSON.stringify(presenceWriteBody(write)) }
  );
  return parsePresenceSnapshot(res, write.status);
}

// ---- 에이전트 만들기 · 채널 배치 -------------------------------------------
// POST   /v1/workspaces/{ws}/agents                        (AgentRoutes.create)
// POST   /v1/workspaces/{ws}/channels/{ch}/members         (ChannelRoutes.addMember)
// DELETE /v1/workspaces/{ws}/channels/{ch}/members/{member} (ChannelRoutes.removeMember)
//
// There is no bot to install (ADR-0004, invariant #5): creating an agent creates
// a `member` with `kind='agent'`, which is why the answer below is a roster row
// and not an installation receipt. Creation stops at the identity boundary on
// purpose, so the agent is mentionable only once it is added to a channel; that
// second half is the membership pair, and it is why the two live together here.
//
// No credential crosses this surface in either direction. The create body is
// closed-world server side and every key whose normalized spelling looks like a
// credential is refused at any depth, so a client that tries to be helpful by
// forwarding a key gets a 400 rather than a stored secret.

/** `POST …/agents` body (server `CreateAgentRequest`, camelCase on the wire). */
export interface CreateAgentInput {
  displayName: string;
  handle: string;
  model: string;
  baseUrl: string;
  /** Blank means absent: the server stores `null`, never an empty section. */
  systemPrompt?: string;
  /** The human accountable for this agent. Defaults to the caller. */
  ownerHumanId?: string;
  /** Optional initial profile. `instructions` is the only field this form sets. */
  profile?: { instructions: string };
}

/** What `POST …/agents` answers with (server `AgentMemberDTO`). */
export interface CreatedAgent {
  id: string;
  handle: string;
  displayName: string;
}

export function createdAgentFromWire(value: unknown): CreatedAgent {
  const source = responseRecord(value);
  const agent = record(source.agent);
  const id = agent === null ? undefined : str(agent, "id");
  const handle = agent === null ? undefined : str(agent, "handle");
  const displayName = agent === null ? undefined : str(agent, "displayName");
  if (id === undefined || handle === undefined || displayName === undefined) {
    throw new WireShapeError();
  }
  return { id: id.toLowerCase(), handle, displayName };
}

/**
 * Create an agent member. Requires a HUMAN workspace owner/admin: minting an
 * identity that can post into channels is not a member-level act, so the server
 * answers 403 for anyone else and 409 when the handle is taken.
 */
export async function createAgent(
  workspaceId: string,
  input: CreateAgentInput
): Promise<CreatedAgent> {
  return createdAgentFromWire(
    await request<unknown>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/agents`,
      { method: "POST", body: JSON.stringify(input) }
    )
  );
}

export function channelMembershipFromWire(value: unknown): ChannelMembership {
  const source = responseRecord(value);
  const membership = record(source.membership);
  if (membership === null) throw new WireShapeError();
  const id = str(membership, "id");
  const workspaceId = str(membership, "workspaceId");
  const channelId = str(membership, "channelId");
  const memberId = str(membership, "memberId");
  const role = str(membership, "role");
  const joinedAtMs = num(membership, "joinedAtMs");
  const leftAtMs = num(membership, "leftAtMs");
  if (
    id === undefined ||
    workspaceId === undefined ||
    channelId === undefined ||
    memberId === undefined ||
    joinedAtMs === undefined ||
    (role !== "owner" && role !== "admin" && role !== "member" && role !== "guest")
  ) {
    throw new WireShapeError();
  }
  return {
    id: id.toLowerCase(),
    workspaceId: workspaceId.toLowerCase(),
    channelId: channelId.toLowerCase(),
    memberId: memberId.toLowerCase(),
    role,
    joinedAtMs,
    ...(leftAtMs === undefined ? {} : { leftAtMs }),
  };
}

/**
 * Put a member (person or agent) into a channel. Upsert by `(channel, member)`:
 * re-adding someone who left clears `left_at` rather than creating a second row,
 * so the button is safe to press twice. Requires workspace owner/admin, and the
 * target channel must be a public/private channel that is not archived, which is
 * why a DM answers 404 rather than silently succeeding.
 */
export async function addChannelMember(
  workspaceId: string,
  channelId: string,
  memberId: string,
  role: MembershipRole = "member"
): Promise<ChannelMembership> {
  return channelMembershipFromWire(
    await request<unknown>(
      `/v1/workspaces/${encodeURIComponent(
        workspaceId
      )}/channels/${encodeURIComponent(channelId)}/members`,
      { method: "POST", body: JSON.stringify({ memberId, role }) }
    )
  );
}

/**
 * Take a member out of a channel. The row is marked `left_at`, not deleted, so
 * the history that member wrote keeps its author. 404 means there was no active
 * membership to end.
 */
export async function removeChannelMember(
  workspaceId: string,
  channelId: string,
  memberId: string
): Promise<ChannelMembership> {
  return channelMembershipFromWire(
    await request<unknown>(
      `/v1/workspaces/${encodeURIComponent(
        workspaceId
      )}/channels/${encodeURIComponent(channelId)}/members/${encodeURIComponent(
        memberId
      )}`,
      { method: "DELETE" }
    )
  );
}

/** What `DELETE …/channels/{ch}/members/me` answers: whose membership ended, and whether it archived the channel. */
export interface ChannelLeaveResult {
  channelId: string;
  memberId: string;
  /** A private channel is archived in the same transaction when its last active member leaves. */
  archived: boolean;
}

/**
 * 채널이나 그룹 대화에서 내가 나가요. 1:1의 기록만 지우는 나가기와 달리 참여도 끝나요.
 */
export async function leaveChannel(
  workspaceId: string,
  channelId: string
): Promise<ChannelLeaveResult> {
  const source = responseRecord(
    await request<unknown>(
      `/v1/workspaces/${encodeURIComponent(
        workspaceId
      )}/channels/${encodeURIComponent(channelId)}/members/me`,
      { method: "DELETE" }
    )
  );
  const leftChannelId = str(source, "channelId");
  const memberId = str(source, "memberId");
  const archived = bool(source, "archived");
  if (leftChannelId === undefined || memberId === undefined || archived === undefined) {
    throw new WireShapeError();
  }
  return { channelId: leftChannelId, memberId, archived };
}

/**
 * Decode the `{ muted }` body the notification-pref write answers with. Pulled
 * out so the wire shape is asserted in one place rather than only inside the
 * async wrapper (same split as `channelMembershipFromWire`).
 */
export function notificationPrefFromWire(value: unknown): boolean {
  const source = responseRecord(value);
  const muted = bool(source, "muted");
  if (muted === undefined) throw new WireShapeError();
  return muted;
}

/**
 * Mute or unmute this channel FOR THE CALLING MEMBER
 * (`PUT …/channels/{ch}/notification-pref`, ADR-0124). The body carries only the
 * flag: the preference's owner is the authenticated principal, so no `memberId`
 * is sent and one member cannot silence another. Requires an active channel
 * membership (not ownership); the server answers with the flag it stored.
 *
 * `mutedUntilMs` is when a mute ends (ADR-0206 D12, #4343). It travels only with `muted: true`: the server
 * refuses it on an un-mute, and leaving it out means open-ended.
 */
export async function setChannelNotificationPref(
  workspaceId: string,
  channelId: string,
  muted: boolean,
  mutedUntilMs?: number
): Promise<boolean> {
  return notificationPrefFromWire(
    await request<unknown>(
      `/v1/workspaces/${encodeURIComponent(
        workspaceId
      )}/channels/${encodeURIComponent(channelId)}/notification-pref`,
      {
        method: "PUT",
        body: JSON.stringify(muted && mutedUntilMs !== undefined ? { muted, mutedUntilMs } : { muted }),
      }
    )
  );
}

// ---- Plugin registry: catalog, manifest and caller-owned grants ------------
//
// `PluginRoutes` deliberately separates these projections. The catalog carries
// only installation state plus the calling member's effective tool policy;
// declared scopes and publisher metadata stay in the manifest detail. Keep
// that split here instead of inferring a grant from an installation.

/**
 * 앱 카탈로그 `category`의 닫힌 목록(ADR-0113 증보 3 F1). 서버 검증기(`ALLOWED_CATEGORIES`)와 같은 다섯이다.
 * 새 서버가 여섯째를 더해도 이 클라이언트는 그 값을 읽지 않는다(`undefined`) - 모르는 분류로 화면이 갈라지지 않게.
 */
export type PluginCategory = "communication" | "productivity" | "developer" | "files" | "project";

const PLUGIN_CATEGORIES: readonly PluginCategory[] = [
  "communication",
  "productivity",
  "developer",
  "files",
  "project",
];

/**
 * 앱 상세의 예시 카드 한 장(ADR-0113 증보 3 F1·F7). `tool`은 같은 매니페스트의 읽기(R)·승인 필요 쓰기(A) 도구다.
 * 텍스트로만 그린다: 마크다운도 링크도 아니다.
 */
export interface PluginStarterPrompt {
  text: string;
  tool: string;
}

export interface PluginCatalogItem {
  pluginId: string;
  name: string;
  version: string;
  description: string;
  official: boolean;
  recommended: boolean;
  egressDomains: string[];
  recommendedFor: string[];
  installed: boolean;
  enabled: boolean;
  termsURL?: string;
  privacyPolicyURL?: string;
  iconText?: string;
  /**
   * 매니페스트 `plugin.publisher.name` - 「개발자」 칸의 유일한 출처(ADR-0113 증보 3 F1: 칸을 따로 두지 않는다).
   * 필드가 없는 옛 서버는 `undefined`.
   */
  publisherName?: string;
  /**
   * 클라이언트 번들 로고 자산의 이름(`[a-z0-9-]{1,32}`, ADR-0113 증보 3 F1·F2). URL도 경로도 아니다: 번들에서
   * 이 이름으로 찾고, 없으면 `iconText`/이름의 첫 글자 타일로 돌아간다. 모양이 어긋난 값은 읽지 않는다.
   */
  logoKey?: string;
  /** 닫힌 목록 중 하나(위 `PluginCategory`). 모르는 값은 `undefined`. */
  category?: PluginCategory;
  /** 예시 카드 0~3장. 없으면 키 자체가 없다(빈 배열을 만들지 않는다). */
  starterPrompts?: PluginStarterPrompt[];
  /** 개발자 웹사이트(https만, 이동 전용). */
  websiteURL?: string;
}

export interface PluginPolicyTool {
  name: string;
  risk: string;
  approvalTier: string;
}

export interface PluginCatalog {
  plugins: PluginCatalogItem[];
  /** Present only for scopes this calling member currently has. */
  toolsByPlugin: Map<string, PluginPolicyTool[]>;
}

export interface PluginManifestTool {
  name: string;
  description?: string;
  scopes: string[];
  risk?: string;
  approvalTier?: string;
  /**
   * 매니페스트 도구의 `approvalPolicy`(`none` · `require_approval` · `always`). 등급 R·A·B(ADR-0113
   * 증보 2 E4)는 `risk`와 이 값으로 정해진다: 승인 단계(`approvalTier`)는 A와 B가 둘 다
   * `network_write`라서 둘을 가르지 못한다. 서버의 정책 목록(`PluginPolicyTool`)에는 이 값이 없다.
   */
  approvalPolicy?: string;
}

export interface PluginDetail {
  pluginId: string;
  name: string;
  version: string;
  description: string;
  official: boolean;
  egressDomains: string[];
  recommendedFor: string[];
  installed: boolean;
  enabled: boolean;
  termsURL?: string;
  privacyPolicyURL?: string;
  iconText?: string;
  /** 목록과 같은 표시 필드(ADR-0113 증보 3 F1). 뜻은 `PluginCatalogItem`의 같은 이름과 같다. */
  logoKey?: string;
  category?: PluginCategory;
  starterPrompts?: PluginStarterPrompt[];
  websiteURL?: string;
  /** DTO의 `publisherName`, 없으면(옛 서버) 매니페스트 `plugin.publisher.name`. */
  publisherName?: string;
  publisherVerified?: boolean;
  license?: string;
  provenanceURL?: string;
  /**
   * 매니페스트 `momo.hosted`: oort 서버가 이 앱의 연결을 직접 들고 있다(예: 팀 공유 드라이브,
   * 서비스 계정). 그런 앱에는 「토큰은 실행 장소에만 있다」(ADR-0113 D1-A)가 맞지 않는다.
   * 필드가 없는 옛 서버는 `undefined`이고, 그때는 D1-A 앱으로 읽는다.
   */
  hosted?: boolean;
  /**
   * 매니페스트 `momo.preview`(ADR-0113 증보 2 E2): 공급자가 아직 미리보기로 내놓은 앱(Google 세 앱).
   * 목록 응답에는 없고 상세 매니페스트에만 있다. 필드가 없는 옛 서버·앱은 `undefined`.
   */
  preview?: boolean;
  tools: PluginManifestTool[];
}

export interface PluginMutation {
  pluginId: string;
  memberId?: string;
  scope?: string;
  status: string;
  enabled: boolean;
  capabilities: string[];
}

/** Manifest display links are navigation only, and must never become script URLs. */
function httpsURL(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    return new URL(value).protocol === "https:" ? value : undefined;
  } catch {
    return undefined;
  }
}

// 서버 `plugin_manifest::is_logo_key`와 같다: `^[a-z0-9-]{1,32}$`.
const LOGO_KEY = /^[a-z0-9-]{1,32}$/;
const STARTER_PROMPT_MAX_CHARS = 140;
const STARTER_PROMPT_MAX_COUNT = 3;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/;

function logoKeyOf(value: unknown): string | undefined {
  const key = str(value, "logoKey");
  return key !== undefined && LOGO_KEY.test(key) ? key : undefined;
}

function categoryOf(value: unknown): PluginCategory | undefined {
  const category = str(value, "category");
  return PLUGIN_CATEGORIES.find((known) => known === category);
}

/**
 * 예시 카드. 서버(`optional_starter_prompts`)의 모양 한도만 같은 값으로 걸러 읽는다: 문자열 둘(`text` 1~140자·제어문자
 * 없음, `tool`), 3장까지. 서버 검증기가 더 하는 검사 - `text`에 URL 모양(`://`·`//`·`www.`) 금지, `tool`이 그 매니페스트의
 * R·A 등급 도구인지 - 는 여기서 되풀이하지 않는다(공식 매니페스트는 서버가 이미 거른 값이다). 어긋난 카드는 건너뛴다 -
 * 카드 하나가 틀렸다고 앱 전체를 못 그리지는 않는다. 하나도 남지 않으면 `undefined`(빈 배열을 만들지 않는다).
 */
function starterPromptsOf(value: unknown): PluginStarterPrompt[] | undefined {
  const entries = arrayField(value, "starterPrompts");
  if (entries === null) return undefined;
  const prompts: PluginStarterPrompt[] = [];
  for (const entry of entries.slice(0, STARTER_PROMPT_MAX_COUNT)) {
    const text = str(entry, "text");
    const tool = str(entry, "tool");
    if (text === undefined || tool === undefined || tool === "") continue;
    const length = Array.from(text).length;
    if (length === 0 || length > STARTER_PROMPT_MAX_CHARS || text.trim() !== text) continue;
    if (CONTROL_CHARACTER.test(text)) continue;
    prompts.push({ text, tool });
  }
  return prompts.length > 0 ? prompts : undefined;
}

function requiredPluginItem(value: unknown): PluginCatalogItem | null {
  const pluginId = str(value, "pluginId");
  const name = str(value, "name");
  const version = str(value, "version");
  const description = str(value, "description");
  const official = bool(value, "official");
  const recommended = bool(value, "recommended");
  const egressDomains = stringArrayField(value, "egressDomains");
  const recommendedFor = stringArrayField(value, "recommendedFor");
  const installed = bool(value, "installed");
  const enabled = bool(value, "enabled");
  if (
    pluginId === undefined || name === undefined || version === undefined ||
    description === undefined || official === undefined || recommended === undefined ||
    egressDomains === null || recommendedFor === null || installed === undefined ||
    enabled === undefined
  ) return null;
  return {
    pluginId, name, version, description, official, recommended,
    egressDomains, recommendedFor, installed, enabled,
    termsURL: httpsURL(str(value, "termsURL")),
    privacyPolicyURL: httpsURL(str(value, "privacyPolicyURL")),
    iconText: str(value, "iconText"),
    publisherName: str(value, "publisherName"),
    logoKey: logoKeyOf(value),
    category: categoryOf(value),
    starterPrompts: starterPromptsOf(value),
    websiteURL: httpsURL(str(value, "websiteURL")),
  };
}

function policyTool(value: unknown): PluginPolicyTool | null {
  const name = str(value, "name");
  const risk = str(value, "risk");
  const approvalTier = str(value, "approvalTier");
  return name === undefined || risk === undefined || approvalTier === undefined
    ? null
    : { name, risk, approvalTier };
}

/** Exported for the wire contract test; every field read uses lib/wire helpers. */
export function pluginCatalogFromWire(value: unknown): PluginCatalog {
  const root = responseRecord(value);
  const plugins = arrayField(root, "plugins");
  if (plugins === null) throw new WireShapeError();
  const parsedPlugins = plugins.map(requiredPluginItem);
  if (parsedPlugins.some((plugin) => plugin === null)) throw new WireShapeError();

  const toolsByPlugin = new Map<string, PluginPolicyTool[]>();
  const policy = record(root.toolPolicy);
  const descriptors = policy === null ? null : arrayField(policy, "plugins");
  if (descriptors !== null) {
    for (const descriptor of descriptors) {
      const pluginId = str(descriptor, "pluginId");
      const tools = arrayField(descriptor, "tools");
      if (pluginId === undefined || tools === null) continue;
      const parsedTools = tools.map(policyTool);
      if (parsedTools.some((tool) => tool === null)) continue;
      toolsByPlugin.set(pluginId, parsedTools as PluginPolicyTool[]);
    }
  }
  return { plugins: parsedPlugins as PluginCatalogItem[], toolsByPlugin };
}

function manifestTool(value: unknown, approvalTiers: Record<string, unknown> | null): PluginManifestTool | null {
  const name = str(value, "name");
  const scopes = stringArrayField(value, "scopes");
  if (name === undefined || scopes === null) return null;
  const approvalTier = approvalTiers ? approvalTiers[name] : undefined;
  return {
    name,
    description: str(value, "description"),
    scopes,
    risk: str(value, "risk"),
    approvalTier: typeof approvalTier === "string" ? approvalTier : undefined,
    approvalPolicy: str(value, "approvalPolicy"),
  };
}

/** Parse only the manifest fields the product is allowed to display. */
export function pluginDetailFromWire(value: unknown): PluginDetail {
  const root = responseRecord(value);
  const detail = record(root.plugin);
  // Detail intentionally omits the catalog-only `recommended` bit. Supply no
  // meaning beyond a type placeholder while sharing the required field check.
  const item = detail === null ? null : requiredPluginItem({ ...detail, recommended: false });
  const manifest = record(detail?.manifest);
  if (item === null || manifest === null) throw new WireShapeError();
  const plugin = record(manifest.plugin);
  const publisher = record(plugin?.publisher);
  const license = record(plugin?.license);
  const provenance = record(plugin?.provenance);
  const mcp = record(manifest.mcp);
  const momo = record(manifest.momo);
  const tools = mcp === null ? null : arrayField(mcp, "tools");
  if (tools === null) throw new WireShapeError();
  const approvalTiers = record(momo?.approvalTier);
  const parsedTools = tools.map((tool) => manifestTool(tool, approvalTiers));
  if (parsedTools.some((tool) => tool === null)) throw new WireShapeError();
  return {
    ...item,
    publisherName: item.publisherName ?? str(publisher, "name"),
    publisherVerified: bool(publisher, "verified"),
    license: str(license, "spdx"),
    provenanceURL: httpsURL(str(provenance, "sourceURL")),
    hosted: bool(momo, "hosted"),
    preview: bool(momo, "preview"),
    tools: parsedTools as PluginManifestTool[],
  };
}

function pluginMutationFromWire(value: unknown): PluginMutation {
  const root = responseRecord(value);
  const pluginId = str(root, "pluginId");
  const status = str(root, "status");
  const enabled = bool(root, "enabled");
  const capabilities = stringArrayField(root, "capabilities");
  if (pluginId === undefined || status === undefined || enabled === undefined || capabilities === null) {
    throw new WireShapeError();
  }
  return {
    pluginId,
    status,
    enabled,
    capabilities,
    memberId: str(root, "memberId"),
    scope: str(root, "scope"),
  };
}

/** GET /plugins: catalog plus this caller's effective, credential-free policy. */
export async function listPlugins(workspaceId: string): Promise<PluginCatalog> {
  return pluginCatalogFromWire(await request<unknown>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/plugins`
  ));
}

/** GET /plugins/:plugin: registry manifest, never a credential. */
export async function getPlugin(workspaceId: string, pluginId: string): Promise<PluginDetail> {
  return pluginDetailFromWire(await request<unknown>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/plugins/${encodeURIComponent(pluginId)}`
  ));
}

// ---- 내 앱 실행 장소: GET …/members/me/app-runtimes (ADR-0113 증보 3 F8) -----------------
//
// 컴포저의 앱 칩이 보내기 전에 묻는 읽기다: 내 에이전트 가운데 내 앱이 도는 곳이 어디이고, 지금 그곳에 보내면
// 배달되는가. 요청자 본인 소유 에이전트만 오고(남의 에이전트·남의 grant는 응답에 없다), 로스터·에이전트 DTO에는
// 싣지 않는다. 최상위는 다른 읽기 API처럼 **객체** `{ runtimes: [...] }`다(항목마다 이미 `apps`가 있어 키 이름은
// `runtimes`; ADR의 모양 그대로, planner 결정 1).

/** 실행 장소의 얼굴. 모르는 값(새 서버의 새 경로)은 항목째 읽지 않는다 - 그 경로의 규칙을 이 클라이언트는 모른다. */
export type AppRuntimePath = "hermes_trial" | "hosted_vendor";

/**
 * 지금 배달되지 않는 이유 - 배달 관문의 에이전트 단 단계 중 **처음 막히는 하나**. `null`이면 배달된다.
 * `unknown`은 이 클라이언트가 모르는 이유(새 서버)이고, 모르는 이유도 **막힘**이다(배달된다고 읽지 않는다).
 */
export type AppRuntimeBlocked =
  | "hosted_off"
  | "connection"
  | "attest"
  | "members"
  | "apps"
  | "paused"
  | "unknown";

export interface AppRuntime {
  agentId: string;
  path: AppRuntimePath;
  /** 요청자 본인의 활성 grant의 부분집합인 플러그인 id들(Hermes 시험은 운영자가 켠 앱과의 교집합). */
  apps: string[];
  /** `true`면 oort가 그 목록을 강제한다(Hermes 시험). `false`면 허용 기록만 남긴다(호스팅 벤더). */
  enforced: boolean;
  blocked: AppRuntimeBlocked | null;
}

const APP_RUNTIME_PATHS: readonly AppRuntimePath[] = ["hermes_trial", "hosted_vendor"];
const APP_RUNTIME_BLOCKED: readonly AppRuntimeBlocked[] = [
  "hosted_off",
  "connection",
  "attest",
  "members",
  "apps",
  "paused",
];

function appRuntimeFromWire(value: unknown): AppRuntime | null {
  const agentId = str(value, "agentId");
  const path = APP_RUNTIME_PATHS.find((known) => known === str(value, "path"));
  const apps = stringArrayField(value, "apps");
  const enforced = bool(value, "enforced");
  if (agentId === undefined || path === undefined || apps === null || enforced === undefined) {
    return null;
  }
  const source = record(value);
  // `blocked`는 **키가 있어야** 한다: `null`(배달됨)과 키 없음(모르는 모양)은 다른 말이다.
  if (source === null || !("blocked" in source)) return null;
  const rawBlocked = source.blocked;
  let blocked: AppRuntimeBlocked | null;
  if (rawBlocked === null) blocked = null;
  else if (typeof rawBlocked === "string") {
    blocked = APP_RUNTIME_BLOCKED.find((known) => known === rawBlocked) ?? "unknown";
  } else return null;
  return { agentId, path, apps, enforced, blocked };
}

/**
 * 와이어를 읽는다. 최상위가 객체가 아니거나 `runtimes`가 배열이 아니면 `WireShapeError`(옛 최상위 배열도 모양
 * 오류다). 항목이 어긋나면(필수 키 없음·모르는 경로) **그 항목만** 건너뛴다 - 읽지 못한 에이전트는 칩 후보가
 * 아닐 뿐 다른 에이전트까지 막지 않는다.
 */
export function appRuntimesFromWire(value: unknown): AppRuntime[] {
  const raws = arrayField(responseRecord(value), "runtimes");
  if (raws === null) throw new WireShapeError();
  const runtimes: AppRuntime[] = [];
  for (const raw of raws) {
    const runtime = appRuntimeFromWire(raw);
    if (runtime !== null) runtimes.push(runtime);
  }
  return runtimes;
}

/** GET …/members/me/app-runtimes: 요청자 본인의 앱 실행 장소들(없으면 빈 배열). */
export async function listAppRuntimes(workspaceId: string): Promise<AppRuntime[]> {
  return appRuntimesFromWire(await request<unknown>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/members/me/app-runtimes`
  ));
}

export async function installPlugin(workspaceId: string, pluginId: string): Promise<PluginMutation> {
  return pluginMutationFromWire(await request<unknown>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/plugins/${encodeURIComponent(pluginId)}/install`,
    { method: "POST", body: JSON.stringify({ enabled: true }) }
  ));
}

export async function revokePluginInstall(workspaceId: string, pluginId: string): Promise<PluginMutation> {
  return pluginMutationFromWire(await request<unknown>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/plugins/${encodeURIComponent(pluginId)}/install`,
    { method: "DELETE" }
  ));
}

export async function grantPluginScope(
  workspaceId: string,
  pluginId: string,
  scope: string
): Promise<PluginMutation> {
  return pluginMutationFromWire(await request<unknown>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/plugins/${encodeURIComponent(pluginId)}/grants`,
    { method: "POST", body: JSON.stringify({ scope }) }
  ));
}

export async function revokePluginScope(
  workspaceId: string,
  pluginId: string,
  scope: string
): Promise<PluginMutation> {
  return pluginMutationFromWire(await request<unknown>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/plugins/${encodeURIComponent(pluginId)}/grants/${encodeURIComponent(scope)}`,
    { method: "DELETE" }
  ));
}

/**
 * 「앱 설치」 탐지: 설치·권한 경로가 이 서버에 서 있는지 **바꾸는 것 없이** 묻는다
 * (ADR-0113 증보 P3, #3860).
 *
 * 두 경로(`…/install`, `…/grants`)에 GET을 보내고 상태 코드만 돌려준다. 두 경로는
 * POST·DELETE로만 등록되므로, 서 있으면 라우터가 핸들러를 부르기 전에 405를 돌려주고
 * 없으면 404다. GET이어야 한다: 쓰기 동사로 물으면 서 있는 경로가 실제로 실행된다.
 * 읽는 법(405가 「있다」)과 엔진 랜딩 시 재확인은 `pluginInstallVerdict`가 갖고 있다.
 *
 * 경로에 실리는 `pluginId`는 카탈로그가 준 실제 앱이어야 한다. 앞에 앱 조회 층이 서도
 * 같은 답이 오게 하려는 것이다.
 *
 * `ApiError`는 상태 코드로 접는다(그것이 이 함수의 답이다). 네트워크 실패는 그대로
 * 던진다: 아무도 답하지 않은 것은 경로에 대한 진술이 아니다.
 */
export async function probePluginWriteRoutes(
  workspaceId: string,
  pluginId: string,
  signal?: AbortSignal
): Promise<number[]> {
  const root = `/v1/workspaces/${encodeURIComponent(workspaceId)}/plugins/${encodeURIComponent(pluginId)}`;
  return Promise.all(
    ["install", "grants"].map(async (leaf) => {
      try {
        return (await authedRequest(`${root}/${leaf}`, { signal })).status;
      } catch (error) {
        if (error instanceof ApiError) return error.status;
        throw error;
      }
    })
  );
}

interface WireReadState {
  channel_id: string;
  last_read_seq: number;
  latest_seq: number;
  unread_count: number;
  mention_count: number;
  marked_unread_before_seq?: number | null;
  /** ADR-0177 D9. Absent on an older server and on a `PUT read-state` response. */
  latest_readable_seq?: number;
  /** ADR-0177 D6/D8. `null` = not closed (GET), absent = the response did not say. */
  closed_at_seq?: number | null;
  /** ADR-0124 amendment 4 (#5667). Absent on an older server and on a `PUT read-state` response. */
  followed_unread_reply_count?: number;
  /** ADR-0177 D15/D18 (2026-11-14). `null` = no floor (GET), absent = the response did not say. */
  history_from_seq?: number | null;
}

function markedUnreadBeforeSeqFromWire(
  wire: WireReadState
): number | null {
  const value = wire.marked_unread_before_seq;
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }
  return null;
}

/** A non-negative integer seq, or `undefined` for anything else (including absent). */
function seqFromWire(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : undefined;
}

/**
 * ADR-0177 D6/D8: keeps `undefined` ("did not say"), `null` ("not closed") and a number
 * ("closed at") apart. A malformed value is "did not say" - neither a claim that the DM is closed
 * nor one that it is open.
 */
function closedAtSeqFromWire(wire: WireReadState): number | null | undefined {
  const value = wire.closed_at_seq;
  if (value === null) return null;
  return seqFromWire(value);
}

/**
 * ADR-0177 D15/D18 (2026-11-14): `null` stays `null` ("no floor"), a positive integer is the floor
 * (the column is `CHECK (history_from_seq > 0)`), anything else — absent, zero, negative, fractional,
 * not a number — is "did not say". A malformed value is neither a floor nor a claim that there is none.
 */
function historyFromSeqFromWire(wire: WireReadState): number | null | undefined {
  const value = wire.history_from_seq;
  if (value === null) return null;
  const seq = seqFromWire(value);
  return seq !== undefined && seq > 0 ? seq : undefined;
}

function toReadState(wire: WireReadState): ReadState {
  const state: ReadState = {
    channelId: wire.channel_id,
    lastReadSeq: wire.last_read_seq,
    latestSeq: wire.latest_seq,
    unreadCount: wire.unread_count,
    mentionCount: wire.mention_count,
    markedUnreadBeforeSeq: markedUnreadBeforeSeqFromWire(wire),
  };
  // Present only when the response said something: an absent key stays absent so a caller can tell
  // "not closed" (`null`) from "not told" (no key).
  const latestReadableSeq = seqFromWire(wire.latest_readable_seq);
  if (latestReadableSeq !== undefined) state.latestReadableSeq = latestReadableSeq;
  const closedAtSeq = closedAtSeqFromWire(wire);
  if (closedAtSeq !== undefined) state.closedAtSeq = closedAtSeq;
  // A count, not a seq, but the same shape: a non-negative integer, anything else is "did not say".
  const followedUnreadReplyCount = seqFromWire(wire.followed_unread_reply_count);
  if (followedUnreadReplyCount !== undefined) state.followedUnreadReplyCount = followedUnreadReplyCount;
  const historyFromSeq = historyFromSeqFromWire(wire);
  if (historyFromSeq !== undefined) state.historyFromSeq = historyFromSeq;
  return state;
}

/** Bulk read-state, one entry per membership (P7 server single truth). */
export async function fetchReadStates(
  workspaceId: string
): Promise<ReadState[]> {
  const res = await request<{ read_states: WireReadState[] }>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/read-state`
  );
  return readStatesFromWire(arrayField(res, "read_states"));
}

/** The rows of a `read_states` array that have the six required fields, as domain rows. */
export function readStatesFromWire(states: readonly unknown[] | null): ReadState[] {
  return states === null ? [] : states.filter((state): state is WireReadState => {
    return typeof state === "object" && state !== null &&
      typeof (state as Record<string, unknown>).channel_id === "string" &&
      typeof (state as Record<string, unknown>).last_read_seq === "number" &&
      typeof (state as Record<string, unknown>).latest_seq === "number" &&
      typeof (state as Record<string, unknown>).unread_count === "number" &&
      typeof (state as Record<string, unknown>).mention_count === "number";
  }).map(toReadState);
}

/**
 * 이 DM 을 닫는다 (ADR-0177 증보 D7, #4227). `seenSeq` 는 **화면이 본** 마지막 seq(읽음 투영의 `latestSeq`)다.
 * 서버는 `GREATEST(기존 값, LEAST(seenSeq, 채널의 마지막 seq))` 로 저장해서, 투영과 이 호출 사이에 온 메시지는 묻히지
 * 않고 같은 호출의 재전송은 결과가 같다. 204 - 본문이 없다. 참여자가 아니거나 보관된 DM 이면 404.
 */
export async function closeDm(
  workspaceId: string,
  channelId: string,
  seenSeq: number
): Promise<void> {
  await authedRequest(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/closure`,
    { method: "PUT", body: JSON.stringify({ seenSeq }) }
  );
}

/**
 * 사람끼리의 1:1 에서 나간다 (ADR-0177 증보 2026-11-14 D16). `seenSeq` 는 이 대화에서 클라이언트가 **들고 있는 가장 큰 seq**
 * (`dmLeaveSeenSeq`)다. 서버는 하한을 `GREATEST(기존, LEAST(seenSeq, 마지막 seq) + 1)` 로 올리고 내리지 않는다. 204 - 본문이 없고
 * 하한 값도 싣지 않는다(다음 `GET read-state` 가 싣는다). 되돌리는 경로는 없다. 응답 갈래는 `dmLeaveOutcome` 이 가른다.
 */
export async function leaveDm(
  workspaceId: string,
  channelId: string,
  seenSeq: number
): Promise<void> {
  await authedRequest(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/dm-leave`,
    { method: "PUT", body: JSON.stringify({ seenSeq }) }
  );
}

/** 닫은 DM 을 다시 연다 (D7·D8). 행이 없어도 204, 참여자가 아니거나 보관된 DM 이면 404. */
export async function reopenDm(workspaceId: string, channelId: string): Promise<void> {
  await authedRequest(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/closure`,
    { method: "DELETE" }
  );
}

/**
 * Advance the caller's read cursor. The server clamps to
 * `max(current, min(requested, latestSeq))`, so it can never regress.
 *
 * Optional `markUnreadBeforeSeq` / `readIntent` are ADR-0178 D5/D6.
 * `readIntent` is sent only as `"explicit_open"`; omitting the field is
 * background. Product code must go through `advertiseReadState` so the
 * reason is classified in one place.
 */
export async function updateReadState(
  workspaceId: string,
  channelId: string,
  lastReadSeq: number,
  options?: UpdateReadStateOptions
): Promise<ReadState> {
  const body: Record<string, unknown> = { last_read_seq: lastReadSeq };
  if (options?.markUnreadBeforeSeq !== undefined) {
    body.mark_unread_before_seq = options.markUnreadBeforeSeq;
  }
  if (options?.readIntent === "explicit_open") {
    body.read_intent = "explicit_open";
  }
  const res = await request<WireReadState>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/channels/${encodeURIComponent(channelId)}/read-state`,
    { method: "PUT", body: JSON.stringify(body) }
  );
  return toReadState(res);
}

/** `POST …/threads/read-all` answer (ADR-0124 amendment 5, #5689). */
export interface FollowedThreadsReadAll {
  /** Read-state rows of the channels whose followed-thread position moved; same shape as `GET read-state`. */
  readStates: ReadState[];
  /** How many followed threads this call moved. */
  markedThreadCount: number;
  /** The server stopped at its per-call cap: send the same request again until this is `false`. */
  hasMore: boolean;
}

/**
 * Move every followed thread (optionally only those in `channelIds`) to its last reply (ADR-0124 amendment 5, #5689).
 * The body is required: `{}` means every channel the caller is in, `channel_ids: []` means none (so an empty list is
 * never sent by accident: an absent `channelIds` omits the key). A server that does not know the route answers 404/405
 * and the caller falls back to the old behaviour. It does not read the inbox "thread" rows and does not move channel cursors.
 */
export async function markFollowedThreadsRead(
  workspaceId: string,
  channelIds?: readonly string[]
): Promise<FollowedThreadsReadAll> {
  const body: Record<string, unknown> = {};
  if (channelIds !== undefined) body.channel_ids = channelIds;
  const res = await request<{
    read_states?: unknown;
    marked_thread_count?: unknown;
    has_more?: unknown;
  }>(`/v1/workspaces/${encodeURIComponent(workspaceId)}/threads/read-all`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  const count = seqFromWire(res.marked_thread_count);
  return {
    readStates: readStatesFromWire(arrayField(res, "read_states")),
    markedThreadCount: count ?? 0,
    hasMore: res.has_more === true,
  };
}

/**
 * 「이 채널을 화면에 띄워 두고 있어요」 존재 신호 (ADR-0204 증보 3, #4018/#4063).
 * `PUT /v1/workspaces/{ws}/channels/{ch}/viewing` - 본문 없음, 204. 주기·멈춤은
 * `features/readState/viewingBeat.ts`가 정하고 이 함수는 한 번 보내기만 한다.
 * 옛 서버는 404·405를 준다 - 호출자가 `ApiError.status`로 가려 읽는다.
 */
export async function touchChannelViewing(
  workspaceId: string,
  channelId: string
): Promise<void> {
  await authedRequest(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/channels/${encodeURIComponent(channelId)}/viewing`,
    { method: "PUT" }
  );
}

export interface MessageQuery {
  limit?: number;
  /** Older history: seq strictly BELOW this (descending page). */
  before?: number;
  /** Realtime-gap backfill: seq strictly ABOVE this (ascending page). */
  after?: number;
}

export async function fetchMessages(
  workspaceId: string,
  channelId: string,
  query: MessageQuery = {}
): Promise<MessagePage> {
  const params = new URLSearchParams();
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.before !== undefined) params.set("before", String(query.before));
  if (query.after !== undefined) params.set("after", String(query.after));
  const suffix = params.size > 0 ? `?${params.toString()}` : "";
  const page = await request<MessagePage>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/channels/${encodeURIComponent(channelId)}/messages${suffix}`
  );
  const messages = arrayField<Message>(page, "messages");
  // 서버는 글이 든 쪽에는 언제나 숫자를 주고(대화의 맨 처음이 든 쪽도), 더 옛 글이 없어 빈 쪽을 줄
  // 때만 `nextBefore: null` 을 준다(키는 늘 실린다). 클라이언트는 「없음」을 `undefined` 로만
  // 읽으므로(`nextBefore === undefined` = 더 옛 글 없음) 여기서 한 번 키를 지운다 — `null` 이 새면
  // 「끝」이 영영 서지 않아 맨 위에 닿을 때마다 빈 쪽을 되풀이해 읽는다(#5757).
  const { nextBefore, ...rest } = page;
  return {
    ...rest,
    ...(typeof nextBefore === "number" ? { nextBefore } : {}),
    messages: (messages ?? []).filter(isMessage).map(normalizeMessageFromWire),
  };
}

// ---- 링크 언퍼얼 (ADR-0170 D5) ---------------------------------------------
//
// 원격 URL을 읽는 주체는 서버뿐이다. 클라이언트가 받는 것은 정제된 메타데이터와
// 인가가 걸린 same-origin 이미지 프록시 경로뿐이며, failed/blocked 행도 그대로
// 보존해 순수 상태 기계가 둘을 조용한 부재로 판정하게 한다.

function messageUnfurlPath(workspaceId: string, messageId: string): string {
  return `/v1/workspaces/${encodeURIComponent(
    workspaceId
  )}/messages/${encodeURIComponent(messageId)}/unfurls`;
}

export async function fetchMessageUnfurls(
  workspaceId: string,
  messageId: string
): Promise<MessageUnfurl[]> {
  const source = responseRecord(
    await request<unknown>(messageUnfurlPath(workspaceId, messageId))
  );
  const rows = arrayField(source, "unfurls");
  if (rows === null) throw new WireShapeError();
  return rows
    .map(messageUnfurlFromWire)
    .filter((row): row is MessageUnfurl => row !== null);
}

/** Author-only, idempotent removal. The server tombstones regeneration. */
export async function removeMessageUnfurls(
  workspaceId: string,
  messageId: string
): Promise<{ removed: boolean }> {
  const source = responseRecord(
    await request<unknown>(messageUnfurlPath(workspaceId, messageId), {
      method: "DELETE",
    })
  );
  const removed = bool(source, "removed");
  if (removed === undefined) throw new WireShapeError();
  return { removed };
}

function workspaceUnfurlSettingsFromWire(
  value: unknown
): WorkspaceUnfurlSettings {
  const source = responseRecord(value);
  const enabled = bool(source, "enabled");
  if (enabled === undefined) throw new WireShapeError();
  const updatedAtMs = num(source, "updatedAtMs");
  return {
    enabled,
    ...(updatedAtMs === undefined ? {} : { updatedAtMs }),
  };
}

export async function fetchWorkspaceUnfurlSettings(
  workspaceId: string
): Promise<WorkspaceUnfurlSettings> {
  return workspaceUnfurlSettingsFromWire(
    await request<unknown>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/unfurl-settings`
    )
  );
}

export async function updateWorkspaceUnfurlSettings(
  workspaceId: string,
  enabled: boolean
): Promise<WorkspaceUnfurlSettings> {
  return workspaceUnfurlSettingsFromWire(
    await request<unknown>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/unfurl-settings`,
      { method: "PUT", body: JSON.stringify({ enabled }) }
    )
  );
}

/**
 * 보내기 전 입력칸에 있는 링크 한 개의 카드 (ADR-0170 증보 2026-11-01 D14, #4884).
 *
 * 본문이 아니라 **주소 하나**만 보낸다(주소는 쿼리·경로가 아니라 본문에 싣는다 — 링크의 쿼리는 흔히
 * 토큰이다). 허용된 요청의 답은 늘 200이고, `failed`는 모든 실패(거절된 목적지·느리거나 없는 사이트·
 * 보여 줄 것이 없는 페이지·꺼진 스위치)의 한 가지 모양이라 이유를 말하지 않는다 — 조용히 카드를
 * 그리지 않으면 된다. 429(예산·자리)는 `ApiError.status`로 나오고, `Retry-After` 뒤에 한 번 다시 묻는다.
 *
 * 권고(서버가 강제하지 않는다): 주소가 끝났다고 볼 수 있을 때(붙여넣기 직후, 뒤에 공백) 입력을 멈추고
 * 350ms 뒤에 한 입력칸에서 같은 주소는 한 번만 묻는다. `ok`의 `imageUrl`·`iconUrl`은 `fetchUnfurlImage`로만 받는다.
 */
export async function fetchUnfurlPreview(
  workspaceId: string,
  channelId: string,
  url: string,
  signal?: AbortSignal
): Promise<UnfurlPreview> {
  const source = await request<unknown>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/channels/${encodeURIComponent(channelId)}/unfurl-previews`,
    {
      method: "POST",
      body: JSON.stringify({ url }),
      ...(signal ? { signal } : {}),
    }
  );
  const preview = unfurlPreviewFromWire(source);
  if (preview === null) throw new WireShapeError();
  return preview;
}

/**
 * Fetch image bytes through the authenticated server proxy: a card's preview
 * picture (`imageUrl`) or its site icon (`iconUrl`), stored card or composer
 * preview alike. The strict path gate makes it impossible to attach a bearer
 * to a remote image host.
 */
export async function fetchUnfurlImage(
  imageUrl: string,
  signal?: AbortSignal
): Promise<Blob> {
  if (!isUnfurlProxyPath(imageUrl)) {
    throw new ApiError(400, "not an unfurl image proxy path");
  }
  const res = await boundContentFetch(imageUrl, signal);
  // A 429 from the proxy says when to come back (#4956); keep it so a screen can wait that long
  // instead of asking again on every remount.
  if (!res.ok) {
    throw new ApiError(
      res.status,
      `HTTP ${res.status}`,
      undefined,
      parseRetryAfterSeconds(res.headers.get("Retry-After"))
    );
  }
  return res.blob();
}

// ---- 메시지 검색 (goal B12 H5) ----------------------------------------------
// GET /v1/workspaces/{ws}/search/messages?q=&limit=&cursor=
//
// 서버가 **이미** 싣고 있는 경로다(routes::search::messages, 도메인
// crates/momo-messaging/src/search.rs). 아래 모양은 그 두 파일에서 읽은 것이고
// 추측이 없다:
//
//   q       공백을 걷어낸 뒤 2자 미만이면 서버가 400. 그래서 이 클라이언트도
//           2자 미만은 아예 보내지 않는다(features/search/searchModel.ts).
//   limit   기본 20, 서버가 1..50으로 clamp한다.
//   cursor  불투명 문자열. 깨진 커서는 400이지 1페이지로 조용히 되감기지 않는다.
//
// 응답은 `{ hits: [...], nextCursor?: string }`이고 **마지막 페이지는
// `nextCursor` 키 자체가 없다**(null이 아니다). 서버 테스트가 그 사실을 못으로
// 박아 두었다(`a_last_page_omits_the_cursor_key`), 그래서 여기서도 `undefined`로
// 읽는다.
//
// 범위는 워크스페이스 전체지만 **호출자가 떠나지 않은 채널로 JOIN이 한정**된다.
// 즉 검색은 비공개 채널을 여는 구멍이 될 수 없다. 결과 없음 문구는 그 사실을
// 말해야 한다: 사용자는 "그런 말이 없었다"와 "내가 속하지 않은 채널의 말은 안
// 보인다"를 구분할 수 있어야 한다.
//
// 매칭은 pg_trgm ILIKE 부분일치라 단어 안쪽과 한국어에도 걸리고, `%`/`_`는
// 와일드카드가 아니라 **글자 그대로** 찾는다(서버가 이스케이프한다).

/** 서버 기본 페이지 크기. 서버가 1..50으로 clamp한다. */
export const SEARCH_LIMIT_DEFAULT = 20;

/** 결과 한 건 (서버 `WorkspaceMessageSearchHitDto`). */
export interface MessageSearchHit {
  channelId: string;
  messageId: string;
  seq: number;
  authorMemberId: string;
  /** 에포크 밀리초. 커서는 마이크로초를 들지만 와이어는 늘 ms다. */
  createdAtMs: number;
  /** 첫 일치 주변으로 서버가 잘라 준 본문 조각. */
  snippet: string;
  /** `snippet` 안에서 일치가 시작하는 0-기준 위치. */
  matchOffset: number;
  /** 그 글의 참조 자리표(ADR-0241 D5). 옛 서버는 싣지 않는다. */
  refs?: MessageRefStub[];
}

export interface MessageSearchPage {
  hits: MessageSearchHit[];
  /** 다음 페이지가 없으면 서버가 이 키를 아예 빼고 보낸다. */
  nextCursor?: string;
  /** 조건이 적용된 서버 전체 건수(나27 계약). 구형 서버에서는 생략된다. */
  totalCount?: number;
}

/** 답에 실린 참조 자리표. 없거나 읽지 못하면 칸을 만들지 않는다. */
function refsOf(value: unknown): { refs?: MessageRefStub[] } {
  const refs = messageRefStubsFromWire(record(value)?.refs);
  return refs.length > 0 ? { refs } : {};
}

function searchHitFromWire(value: unknown): MessageSearchHit | null {
  const channelId = str(value, "channelId");
  const messageId = str(value, "messageId");
  const authorMemberId = str(value, "authorMemberId");
  const seq = num(value, "seq");
  const createdAtMs = num(value, "createdAtMs");
  const snippet = str(value, "snippet");
  const matchOffset = num(value, "matchOffset");
  if (
    channelId === undefined ||
    messageId === undefined ||
    authorMemberId === undefined ||
    seq === undefined ||
    createdAtMs === undefined ||
    snippet === undefined
  ) {
    return null;
  }
  return {
    channelId: channelId.toLowerCase(),
    messageId: messageId.toLowerCase(),
    authorMemberId: authorMemberId.toLowerCase(),
    seq,
    createdAtMs,
    snippet,
    // 위치를 못 읽으면 강조만 포기한다. 결과 한 건을 통째로 버릴 이유는 아니다.
    matchOffset: matchOffset ?? 0,
    ...refsOf(value),
  };
}

/**
 * `channelId` narrows the search to one channel (BT-3 / #1931). It is left OFF
 * the query string when absent rather than sent empty: the server reads `?
 * channel=` as the workspace scope too, but an absent parameter is what this
 * request actually means, and a cursor minted under one scope is refused under
 * the other — so the two spellings must not blur here.
 */
export async function searchMessages(
  workspaceId: string,
  query: string,
  options: {
    limit?: number;
    cursor?: string;
    channelId?: string;
    authorMemberId?: string;
    fromMs?: number;
    toMs?: number;
    signal?: AbortSignal;
  } = {}
): Promise<MessageSearchPage> {
  const params = new URLSearchParams({ q: query });
  params.set("limit", String(options.limit ?? SEARCH_LIMIT_DEFAULT));
  if (options.cursor !== undefined) params.set("cursor", options.cursor);
  if (options.channelId !== undefined) params.set("channel", options.channelId);
  if (options.authorMemberId !== undefined) params.set("author", options.authorMemberId);
  if (options.fromMs !== undefined) params.set("from", String(Math.trunc(options.fromMs)));
  if (options.toMs !== undefined) params.set("to", String(Math.trunc(options.toMs)));
  const res = await request<unknown>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/search/messages?${params.toString()}`,
    options.signal === undefined ? {} : { signal: options.signal }
  );
  const source = responseRecord(res);
  const hits = arrayField<unknown>(source, "hits") ?? [];
  const nextCursor = str(source, "nextCursor");
  const rawTotal = num(source, "totalCount");
  const totalCount =
    rawTotal !== undefined && Number.isInteger(rawTotal) && rawTotal >= 0
      ? rawTotal
      : undefined;
  return {
    hits: hits
      .map(searchHitFromWire)
      .filter((hit): hit is MessageSearchHit => hit !== null),
    ...(nextCursor === undefined ? {} : { nextCursor }),
    ...(totalCount === undefined ? {} : { totalCount }),
  };
}

/**
 * One page of thread replies, oldest first. `following` is the **caller's own** follow state of this
 * thread (ADR-0206 증보 1 F8, #4889): an automatic or a direct follow reads `true`; a thread they
 * stopped following and one they never joined both read `false`. A server that predates the field
 * omits the key — read a missing `following` as `false`, never as "unknown".
 */
export interface ThreadRepliesPage {
  messages: Message[];
  nextCursor?: number;
  following?: boolean;
}

/**
 * One oldest-first page of thread replies (ascending channel seq). `limit` is
 * clamped to 1...200 by the server; the work session panel asks for the ceiling
 * because a session thread is an event log, not a conversation.
 */
export async function fetchThreadReplies(
  workspaceId: string,
  channelId: string,
  rootId: string,
  cursor?: number,
  limit?: number
): Promise<ThreadRepliesPage> {
  const params = new URLSearchParams();
  if (cursor !== undefined) params.set("cursor", String(cursor));
  if (limit !== undefined) params.set("limit", String(limit));
  const suffix = params.size > 0 ? `?${params.toString()}` : "";
  const page = await request<ThreadRepliesPage>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(
      rootId
    )}/replies${suffix}`
  );
  const messages = arrayField<Message>(page, "messages");
  return {
    ...page,
    messages: (messages ?? []).filter(isMessage).map(normalizeMessageFromWire),
  };
}

/** 「보낸 곳」 카드 한 장(OpenAPI `SentPlace`, ADR-0226 증보 E5 · #7207). */
export interface SentPlace {
  state: "ready" | "deleted" | "hidden";
  channelId?: string;
  messageId?: string;
  seq?: number;
  rootId?: string;
  authorMemberId?: string;
  messageType?: Message["type"];
  excerpt?: string;
  createdAtMs?: number;
}
export interface SentPlacesEntry { places: SentPlace[]; more: number; }
export interface SentPlacesResponse { sent: Record<string, SentPlacesEntry>; }

/** 요청한 글 id 목록으로 다른 자리에 올라간 글(앞 3장 + `more`)을 읽는다(앱 세션만, 폴링 없음). */
export function fetchSentPlaces(workspaceId: string, messageIds: readonly string[]): Promise<SentPlacesResponse> {
  const unique = Array.from(new Set(messageIds)).slice(0, 50);
  if (unique.length === 0) return Promise.resolve({ sent: {} });
  return request<SentPlacesResponse>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/message-refs/sent-places`,
    { method: "POST", body: JSON.stringify({ messageIds: unique }) }
  );
}

/** 실시간 글 등의 참조를 보는 사람 권한으로 묶어 푼다(ADR-0226 D5 · D10, 최대 50개씩 분할). */
export async function resolveMessageRefs(
  workspaceId: string, messageIds: readonly string[], init?: Pick<RequestInit, "signal">
): Promise<ResolveMessageRefsResponse> {
  const chunks = chunkMessageIdsForResolve(messageIds, RESOLVE_MESSAGE_REFS_BATCH_SIZE);
  if (chunks.length === 0) return { refs: {} };
  const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/message-refs/resolve`, merged: Record<string, ResolvedMessageRef[]> = {};
  for (const chunk of chunks) {
    const raw = await request<unknown>(path, { method: "POST", body: JSON.stringify({ messageIds: chunk }), ...(init?.signal ? { signal: init.signal } : {}) });
    const map = record(record(raw)?.refs);
    if (map) for (const [id, entries] of Object.entries(map)) merged[id] = resolvedMessageRefsFromWire(entries);
  }
  return { refs: merged };
}

/** 현재 보이는 글 중 읽기 응답에 풀린 답이 없는 출처 글만 골라 `resolveMessageRefs`를 부른다. */
export function resolveVisibleOriginRefs(
  workspaceId: string, visibleMessages: readonly OriginRefMessageShape[],
  resolvedByMessageId?: ReadonlyMap<string, readonly ResolvedMessageRef[]> | ReadonlySet<string>,
  init?: Pick<RequestInit, "signal"> & { readonly ignoreInline?: boolean }
): Promise<ResolveMessageRefsResponse> {
  const ids = pendingOriginRefMessageIds(visibleMessages, resolvedByMessageId, init);
  return ids.length === 0 ? Promise.resolve({ refs: {} }) : resolveMessageRefs(workspaceId, ids, init);
}

function threadFollowPath(workspaceId: string, channelId: string, rootId: string): string {
  return `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(
    channelId
  )}/messages/${encodeURIComponent(rootId)}/follow`;
}

/**
 * 스레드를 직접 따라간다 (ADR-0206 증보 1 F8, #4889) — `PUT …/messages/{rootId}/follow`. 본문이 없고
 * 멱등이다. 응답의 `following` 은 쓴 뒤의 **효과값**이다. 그만 따라간 스레드로 돌아오는 길은 이 호출
 * 하나뿐이다(새 답글·멘션은 되돌리지 못한다). 채널 멤버가 아니면 403, 루트가 없으면 404, 루트가 답글이거나
 * DM 채널이면 400(`thread_follow_not_applicable`). 옛 서버는 404·405 — 호출부가 「기능 없음」으로 보고
 * 칸을 숨긴다.
 */
export async function followThread(
  workspaceId: string,
  channelId: string,
  rootId: string
): Promise<{ following: boolean }> {
  const res = await request<{ following?: unknown }>(
    threadFollowPath(workspaceId, channelId, rootId),
    { method: "PUT" }
  );
  return { following: res.following === true };
}

/**
 * 스레드를 그만 따라간다 — `DELETE …/messages/{rootId}/follow`. 같은 가드·같은 오류·멱등이다. 이 선택은
 * 유지된다: 뒤의 답글·멘션·루트 작성자라는 사실이 다시 따라가게 만들지 않는다. 막히는 것은 새 답글 알림
 * (`thread_reply`)뿐이고, 나를 부른 멘션·키워드·채널 단계 `all` 은 각자의 규칙대로 온다.
 */
export async function unfollowThread(
  workspaceId: string,
  channelId: string,
  rootId: string
): Promise<{ following: boolean }> {
  const res = await request<{ following?: unknown }>(
    threadFollowPath(workspaceId, channelId, rootId),
    { method: "DELETE" }
  );
  return { following: res.following === true };
}

/**
 * 스레드 읽음 신호의 응답 — 쓴 뒤의 **효과값**이다(#4889 2단계). 따라가지 않는 스레드(행이 없음·그만 따라감)는
 * `following: false` 이고 두 수가 없다.
 */
export interface ThreadReadState {
  following: boolean;
  /** 읽은 위치(마지막으로 읽은 답글의 seq). 앞으로만 간다. 따라가는 스레드에만 있다. */
  lastReadReplySeq?: number;
  /** 지금 안 읽은 답글 수(본인 답글 제외). 따라가는 스레드에만 있다. */
  unreadReplyCount?: number;
}

interface WireThreadReadState {
  following?: unknown;
  last_read_reply_seq?: unknown;
  unread_reply_count?: unknown;
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/**
 * 「여기까지 읽었어요」 — `PUT …/messages/{rootId}/read` (#4889 2단계, owner 10-31 23:49). 스레드를 열어 둔
 * 화면이 보낸다: 열 때, 열려 있는 동안 새 답글이 그려질 때마다. 서버는 읽은 위치를
 * `GREATEST(현재, LEAST(요청, 스레드의 마지막 답글 seq))` 로 **앞으로만** 올린다 — 뒤로 가는 요청은 무시되고
 * 머리를 넘는 요청은 머리까지만 간다. 행을 만들지 않는다: 따라가지 않는 스레드에 보내면 아무것도 쓰지 않고
 * `following: false` 가 돌아온다(보내도 해롭지 않아서 호출부가 따라가는지 먼저 알 필요가 없다).
 *
 * `GET …/replies` 는 읽음으로 치지 않는다 — 인박스·작업 세션 목록도 같은 읽기를 부르기 때문이다. 채널 읽음
 * 커서(`updateReadState`)와도 별개다: 채널을 끝까지 읽어도 스레드 안의 답글은 읽은 것이 아니다.
 * 채널 멤버가 아니면 403, 루트가 없으면 404, 루트가 답글이면 400. 옛 서버는 404·405 — 호출부가 「기능 없음」으로
 * 보고 더 보내지 않는다.
 */
export async function markThreadRead(
  workspaceId: string,
  channelId: string,
  rootId: string,
  lastReadReplySeq: number
): Promise<ThreadReadState> {
  const res = await request<WireThreadReadState>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(
      channelId
    )}/messages/${encodeURIComponent(rootId)}/read`,
    { method: "PUT", body: JSON.stringify({ last_read_reply_seq: lastReadReplySeq }) }
  );
  const position = nonNegativeInt(res.last_read_reply_seq);
  const unread = nonNegativeInt(res.unread_reply_count);
  return {
    following: res.following === true,
    ...(position === undefined ? {} : { lastReadReplySeq: position }),
    ...(unread === undefined ? {} : { unreadReplyCount: unread }),
  };
}

/**
 * 한 번의 전송에 실을 수 있는 선택들.
 *
 * 위치 인자를 늘리는 대신 객체인 이유: 서로 아무 관계가 없는 선택들이고 없을 때가
 * 대부분이라, `send(ws, ch, id, body, undefined, quoteId)`처럼 빈 자리를 세는 호출부가 생기면 그 자리를 하나 밀어
 * 쓰는 실수가 조용히 컴파일된다.
 */
export interface SendMessageOptions {
  /**
   * ADR-0148 — 이 전송이 가리키는 메시지. 같은 채널이어야 하고(규칙 2), 서버가
   * 트랜잭션 안에서 확인한 뒤 아니면 거절한다. `rootId`와 독립이다.
   */
  replyToId?: string;
  /**
   * ADR-0151 — 이 전송에 묶을, **이미 완료된** 첨부의 id들. 서버는 메시지를 쓰는
   * 그 트랜잭션 안에서 묶고, 한 건이라도 거절되면 메시지째 롤백한다
   * (`attachment.rs:399-403`). 그래서 이 배열이 비어 있지 않은 전송은 전부
   * 성공하거나 전부 실패하며, 파일 없이 나간 메시지라는 중간 결과가 없다.
   *
   * 없을 때는 키 자체가 빠진다. 전송 요청은 closed-world라 모르는 키는 400이고,
   * 첨부 없는 전송은 이 티켓 이전과 **바이트 단위로 같은 요청**이어야 한다.
   */
  attachmentIds?: string[];
  /**
   * ADR-0113 증보 3 F5 - 컴포저에서 고른 공식 앱의 id들(앱 칩). 서버가 전송 트랜잭션 안에서 검증한다: 사람이
   * 쓴 메시지, 이 워크스페이스에 설치된 활성 공식 앱, 중복을 뺀 3개 이하. 어기면 코드 달린 400
   * `apps_unavailable`이고, 그때 클라이언트는 칩을 지우고 앱 목록을 새로 받는다(초안 본문은 남긴다).
   * 통과한 목록은 서버 소유 키 `props.requestedApps`로 저장된다(`requestedAppsFromWire`).
   *
   * **표시일 뿐 허가가 아니다** - 배달과 `tool_grants`는 이 필드를 읽지 않는다. 없거나 비어 있으면 키 자체가 빠진다.
   * 옛 서버의 전송 요청은 closed-world라 이 키를 400으로 거절하므로, `listAppRuntimes`가 표면을 확인해 주기 전에는
   * 보내지 않는다.
   */
  apps?: string[];
  /**
   * ADR-0170 증보 2026-11-01(#4884) - 「미리보기 없이 보내기」: 이 메시지에는 링크 카드가 **하나도** 생기지
   * 않는다(서버가 같은 전송 트랜잭션에서 그 메시지의 묘비를 심고, 워커는 아무것도 받지 않고 끝낸다). 입력칸의
   * ✕가 이번 메시지의 미리보기를 끈 채 보낼 때 쓴다. 보낸 뒤에 바꾸는 길은 없고(멱등 재시도도 저장된 메시지를
   * 돌려줄 뿐이다), 보낸 뒤 카드 제거는 `removeMessageUnfurls`다.
   *
   * **켠 때(`true`)만 키가 간다.** 전송 요청은 closed-world라 옛 서버는 모르는 키를 400으로 거절하므로,
   * 켜지 않은 전송은 이 필드 이전과 바이트 단위로 같은 요청이어야 하고, 미리보기 요청(`fetchUnfurlPreview`)이
   * 통하는 서버에만 켠다.
   */
  suppressUnfurl?: boolean;
  /**
   * ADR-0218 말만으로 부탁한 만들기(#8136) - 이 글은 「만들기」 양식이 **사진 없이** 보낸 부탁이다. 첨부와 함께 보내지 않는다(서버가 코드 달린
   * 400 `expression_make_not_allowed`로 거절한다). **켠 때(`true`)만 키가 간다**: 이 키를 모르는 서버는 글을 저장하지 않고 422로 답하고, 그
   * 답에는 코드가 없다. 그때 표시만 떼어 다시 보내지 않는다 - 카드가 오지 않는 부탁이 된다.
   */
  expressionMake?: boolean;
  /** ADR-0240 D2(#8158) - 이 글은 앱 아이콘을 부탁하는 글이다. `expressionMake`와 같은 규칙이고 함께 보내지 않는다. */
  appIconMake?: boolean;
}

export function sendMessage(
  workspaceId: string,
  channelId: string,
  clientMsgId: string,
  bodyText: string,
  options?: SendMessageOptions
): Promise<Message> {
  // The key is absent, not null, when there is no override: the server's send
  // path is closed-world, so a key it does not know is a 400 whether its value
  // is meaningful or not.
  const body: Record<string, unknown> = {
    clientMsgId,
    type: "text",
    body: bodyText,
  };
  if (options?.replyToId !== undefined) body.replyToId = options.replyToId;
  if (options?.attachmentIds !== undefined && options.attachmentIds.length > 0) {
    body.attachmentIds = options.attachmentIds;
  }
  if (options?.apps !== undefined && options.apps.length > 0) {
    body.apps = options.apps;
  }
  if (options?.suppressUnfurl === true) body.suppressUnfurl = true;
  if (options?.expressionMake === true) body.expressionMake = true;
  if (options?.appIconMake === true) body.appIconMake = true;
  return request<Message>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/channels/${encodeURIComponent(channelId)}/messages`,
    { method: "POST", body: JSON.stringify(body) }
  ).then(normalizeMessageFromWire);
}

/**
 * 스레드 답글 전송(`sendThreadReply`)의 선택들.
 *
 * 서버의 `alsoInChannel`(ADR-0148 증보 2026-10-31)은 호환을 위해 서버에 남아 있지만, 2026-11-05 owner 결정으로 **이 클라이언트는 더는
 * 보내지 않는다** — 옵션도 없다. 답글은 스레드에만 선다.
 */
export interface ThreadReplyOptions {
  attachmentIds?: SendMessageOptions["attachmentIds"];
  /** `SendMessageOptions.suppressUnfurl`와 같다 — 켠 때(`true`)만 키가 간다. */
  suppressUnfurl?: SendMessageOptions["suppressUnfurl"];
}

/**
 * Reply inside a thread. The SAME write path as `sendMessage` with `rootId`
 * set (server `SendMessageRequest.rootId`), which is exactly how the mac client
 * shares a work excerpt into a session thread (ChatViewModel.shareWorkExcerpt
 * calls sendReply with the session's root message). There is no dedicated
 * excerpt endpoint on the server, and inventing one client-side would be a
 * second write path into the same ledger.
 */
export function sendThreadReply(
  workspaceId: string,
  channelId: string,
  rootId: string,
  clientMsgId: string,
  bodyText: string,
  options?: ThreadReplyOptions
): Promise<Message> {
  const body: Record<string, unknown> = {
    clientMsgId,
    rootId,
    type: "text",
    body: bodyText,
  };
  if (options?.suppressUnfurl === true) body.suppressUnfurl = true;
  if (options?.attachmentIds !== undefined && options.attachmentIds.length > 0) {
    body.attachmentIds = options.attachmentIds;
  }
  return request<Message>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/channels/${encodeURIComponent(channelId)}/messages`,
    { method: "POST", body: JSON.stringify(body) }
  ).then(normalizeMessageFromWire);
}

// ---- 첨부 3경로 (ADR-0151 D1 / openapi tag `attachments`) --------------------
//
// 비대칭이 이 세 함수의 전부다: **올라갈 때 바이트는 이 서버를 지나지 않고,
// 내려올 때는 반드시 지난다.**
//
//   POST …/attachments/uploads          → Drive 재개 가능 세션 + pending 행
//   PUT  <uploadUrl>                    → 브라우저가 Drive에 직접 (여기 없다)
//   POST …/attachments/{id}/complete    → 크기·mime·file id 대조 후 complete
//   GET  …/attachments/{id}/content     → 멤버십 확인 후 바이트 프록시
//
// 가운데 PUT이 이 파일에 없는 이유는 두 가지다. 첫째, 그것은 **베어러를 실으면
// 안 되는 유일한 요청**이다(capability URL이 곧 인가다 — mac 테스트가 그
// Authorization 부재를 단정한다). 둘째, 진행률을 재려면 `XMLHttpRequest`가
// 필요하고 코어는 그것을 들일 수 없다. 그 절반은
// `clients/web/src/features/attachments/uploadTransport.ts`에 있다.

/**
 * openapi `VideoAttachmentMedia` — 영상 첨부의 요약 (ADR-0151 증보 5 D5, #4673).
 *
 * **보내는 기기가 잰 선언**이다. 서버는 영상을 열어 보지 않고 범위만 본다(`durationMs` 1~86,400,000 정수,
 * `width`·`height` 1~16,384 정수). 그래서 이 값으로 칸을 그리는 쪽이 한 번 더 거르고 칸을 가둔다
 * (`attachmentMedia.ts` 의 `attachmentMediaFromWire`, `videoCardSize`). 포스터의 바이트는 어느 투영에도 실리지 않는다 —
 * `hasPoster` 가 `GET …/attachments/{id}/poster` 에 줄 것이 있는지 알릴 뿐이다.
 */
export interface VideoMedia {
  kind: "video";
  durationMs: number;
  width: number;
  height: number;
  hasPoster: boolean;
}

/**
 * openapi `ImageAttachmentMedia` — 사진·GIF 첨부의 가로세로 (ADR-0151 증보 9, #5469).
 *
 * 보내는 기기가 **표시되는 크기**(EXIF 방향을 적용한 값)로 잰 선언이고 서버는 범위(1~16,384 정수)와 파일의 종류·매직만 본다.
 * 길이도 포스터도 없다. 받는 쪽은 이 값을 **그림이 오기 전까지의 칸**으로만 쓰고(`attachmentImageSizeOf`), 그림이 디코드되면 실제
 * 크기가 이긴다.
 */
export interface ImageMedia {
  kind: "image";
  width: number;
  height: number;
}

/** openapi `AttachmentMedia` — 영상 또는 정지 그림의 요약. `kind` 로 가른다. */
export type AttachmentMedia = VideoMedia | ImageMedia;

/** openapi `MessageAttachment` — 메시지에 묶인 첨부 한 건. */
export interface MessageAttachment {
  id: string;
  name: string;
  mime: string;
  sizeBytes: number;
  /**
   * 미디어 요약. 보내는 기기가 길이·치수(영상) 또는 치수(사진·GIF)를 재서 보냈을 때만 있다(문서와 재지 않는 클라의 파일에는 **키가 없다**).
   * 없다는 것은 「영상·사진이 아님」이 아니라 「요약을 모름」일 수 있으니, 종류는 `mime` 으로 가른다(`isVideoAttachment`).
   * 영상 요약은 `attachmentMediaOf`, 사진 요약은 `attachmentImageSizeOf` 로 읽는다 — 어긋난 요약은 거기서 버려진다.
   */
  media?: AttachmentMedia;
}

/** openapi `AttachmentUploadResponse`. `uploadUrl`은 불투명한 capability다. */
export interface AttachmentUpload {
  id: string;
  status: "pending";
  uploadUrl: string;
}

/** openapi `Attachment` — 완료 라우트가 돌려주는 행. */
export interface AttachmentRow {
  id: string;
  channelId: string;
  uploaderMemberId: string;
  messageId?: string;
  name: string;
  mime: string;
  size: number;
  status: "pending" | "complete" | "failed";
  createdAtMs: number;
}

function attachmentPath(workspaceId: string, channelId: string): string {
  return `/v1/workspaces/${encodeURIComponent(
    workspaceId
  )}/channels/${encodeURIComponent(channelId)}/attachments`;
}

/**
 * 재개 가능 업로드 세션을 연다. 아직 바이트는 한 바이트도 움직이지 않았다.
 *
 * 응답의 `uploadUrl`은 **비밀**이다. 로그에도, 오류 문장에도, 화면에도 남기지
 * 않는다(mac `MomoServerRESTChatBackend.swift:262-264`이 같은 규율을 적는다).
 */
export async function createAttachmentUpload(
  workspaceId: string,
  channelId: string,
  file: { name: string; mime: string; size: number }
): Promise<AttachmentUpload> {
  const source = responseRecord(
    await request<unknown>(`${attachmentPath(workspaceId, channelId)}/uploads`, {
      method: "POST",
      body: JSON.stringify(file),
    })
  );
  const id = str(source, "id");
  const uploadUrl = str(source, "uploadUrl");
  if (id === undefined || uploadUrl === undefined) throw new WireShapeError();
  return { id, status: "pending", uploadUrl };
}

/**
 * Drive가 실제로 들고 있는 것과 사람이 선언한 것을 대조하게 한다.
 *
 * 멱등이다: 이미 complete인 행을 다시 완료하면 그 행이 그대로 돌아온다. 어긋나면
 * 서버는 `failed`를 **커밋한 뒤** 409로 답한다 — 그 순서가 정직한 순서라고
 * 서버가 자기 주석에 적어 뒀다.
 */
export async function completeAttachmentUpload(
  workspaceId: string,
  channelId: string,
  attachmentId: string
): Promise<AttachmentRow> {
  const source = responseRecord(
    await request<unknown>(
      `${attachmentPath(workspaceId, channelId)}/${encodeURIComponent(
        attachmentId
      )}/complete`,
      { method: "POST" }
    )
  );
  const id = str(source, "id");
  const name = str(source, "name");
  const mime = str(source, "mime");
  const size = num(source, "size");
  const status = str(source, "status");
  if (
    id === undefined ||
    name === undefined ||
    mime === undefined ||
    size === undefined ||
    status === undefined
  ) {
    throw new WireShapeError();
  }
  return {
    id,
    channelId: str(source, "channelId") ?? channelId,
    uploaderMemberId: str(source, "uploaderMemberId") ?? "",
    ...(str(source, "messageId") === undefined
      ? {}
      : { messageId: str(source, "messageId") as string }),
    name,
    mime,
    size,
    status: status as AttachmentRow["status"],
    createdAtMs: num(source, "createdAtMs") ?? 0,
  };
}

/** openapi `SetAttachmentMediaRequest` 의 사진 모양 — 종류와 가로세로 둘뿐이다(길이·포스터는 모르는 키다). */
export interface SetImageMediaBody {
  kind: "image";
  width: number;
  height: number;
}

/**
 * 올린 사진·GIF 의 가로세로를 서버에 선언한다 (`PUT …/attachments/{id}/media`, ADR-0151 증보 9).
 *
 * **보내기 전에, 완료(`completeAttachmentUpload`) 뒤에** 부른다: 서버는 업로더 본인의 `complete` 이고 아직 메시지에 안 묶인
 * 첨부에만 쓴다(그 밖은 같은 404). 이 호출은 **덤**이다 — 실패해도 보내기는 진행하고(호출처가 잡는다) 요약 없이 간다.
 * 응답은 서버가 저장한 요약이고, 어긋난 모양이면 `WireShapeError` 다.
 */
export async function setAttachmentMedia(
  workspaceId: string,
  channelId: string,
  attachmentId: string,
  body: SetImageMediaBody
): Promise<AttachmentMedia> {
  const source = responseRecord(
    await request<unknown>(
      `${attachmentPath(workspaceId, channelId)}/${encodeURIComponent(attachmentId)}/media`,
      { method: "PUT", body: JSON.stringify(body) }
    )
  );
  const media = attachmentMediaFromWire(source);
  if (media === undefined) throw new WireShapeError();
  return media;
}

/** openapi `listChannelMedia` 기본 쪽 크기(ADR-0151 증보 11 VD7). */
export const CHANNEL_MEDIA_LIMIT_DEFAULT = 60;

/** openapi `listChannelMedia` 쪽 크기 상한(ADR-0151 증보 11 VD7). */
export const CHANNEL_MEDIA_LIMIT_MAX = 100;

/** openapi `ChannelMediaPage.total` 셈 상한(ADR-0151 증보 11 VD8). */
export const CHANNEL_MEDIA_TOTAL_CAP = 5000;

/** openapi `ChannelMediaItem.message` — 첨부를 실은 글의 최소 사실(본문 · 반응 · 인용 없음). */
export interface ChannelMediaMessage {
  id: string;
  seq: number;
  authorMemberId: string;
  createdAtMs: number;
  /** 스레드 답글일 때만 있다. */
  rootId?: string;
}

/** openapi `ChannelMediaItem` — 한 대화의 사진 · 동영상 목록 한 줄. */
export interface ChannelMediaItem {
  attachment: MessageAttachment;
  message: ChannelMediaMessage;
}

/**
 * openapi `ChannelMediaPage` — `listChannelMedia` 한 쪽(ADR-0151 증보 11 VD1 · VD8).
 *
 * `total`과 `totalCapped`는 커서 없는 첫 쪽에만 실린다. 둘째 쪽부터는 두 키가 없다.
 */
export interface ChannelMediaPage {
  items: ChannelMediaItem[];
  /** 다음 쪽을 여는 불투명 커서. 끝이면 `null`. */
  nextCursor: string | null;
  /** 첫 쪽에만 있다. 5,000까지 센 개수. */
  total?: number;
  /** 첫 쪽에만 있다. 셈이 5,000에서 멈췄으면 `true`. */
  totalCapped?: boolean;
}

export interface ListChannelMediaOptions {
  /** 서버 기본 60, 상한 100. 비우면 서버 기본을 따른다. */
  limit?: number;
  /** 앞 쪽의 `nextCursor` 그대로. 비우거나 `null`이면 첫 쪽이다. */
  cursor?: string | null;
  signal?: AbortSignal;
}

function channelMediaAttachmentFromWire(value: unknown): MessageAttachment {
  const source = record(value);
  const id = str(source, "id");
  const name = str(source, "name");
  const mime = str(source, "mime");
  const sizeBytes = num(source, "sizeBytes");
  if (
    source === null ||
    id === undefined ||
    id === "" ||
    name === undefined ||
    mime === undefined ||
    sizeBytes === undefined ||
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes < 0
  ) {
    throw new WireShapeError();
  }
  const media = attachmentMediaFromWire(source.media);
  return media === undefined
    ? { id, name, mime, sizeBytes }
    : { id, name, mime, sizeBytes, media };
}

function channelMediaMessageFromWire(value: unknown): ChannelMediaMessage {
  const source = record(value);
  const id = str(source, "id");
  const seq = num(source, "seq");
  const authorMemberId = str(source, "authorMemberId");
  const createdAtMs = num(source, "createdAtMs");
  if (
    source === null ||
    id === undefined ||
    id === "" ||
    seq === undefined ||
    !Number.isSafeInteger(seq) ||
    seq < 0 ||
    authorMemberId === undefined ||
    authorMemberId === "" ||
    createdAtMs === undefined
  ) {
    throw new WireShapeError();
  }
  const rawRootId = source.rootId;
  if (rawRootId !== undefined && rawRootId !== null && typeof rawRootId !== "string") {
    throw new WireShapeError();
  }
  const rootId = typeof rawRootId === "string" && rawRootId !== "" ? rawRootId : undefined;
  return {
    id,
    seq,
    authorMemberId,
    createdAtMs,
    ...(rootId === undefined ? {} : { rootId }),
  };
}

function channelMediaItemFromWire(value: unknown): ChannelMediaItem {
  const source = record(value);
  if (source === null) throw new WireShapeError();
  return {
    attachment: channelMediaAttachmentFromWire(source.attachment),
    message: channelMediaMessageFromWire(source.message),
  };
}

/**
 * `GET …/channels/{ch}/attachments?kind=media` 응답 한 쪽을 파싱한다.
 *
 * 필수 키(`items`, `nextCursor`)나 각 줄의 필수 키가 어긋나면 `WireShapeError`를 던진다.
 * `attachment.media`의 어긋난 요약만 버리고 첨부 줄은 살린다(ADR-0151 증보 5 · 9).
 */
export function channelMediaPageFromWire(value: unknown): ChannelMediaPage {
  const source = responseRecord(value);
  const rawItems = arrayField(source, "items");
  if (rawItems === null) throw new WireShapeError();
  const rawNextCursor = source.nextCursor;
  if (rawNextCursor !== null && typeof rawNextCursor !== "string") {
    throw new WireShapeError();
  }
  const nextCursor = rawNextCursor === null || rawNextCursor === "" ? null : rawNextCursor;

  const rawTotal = source.total;
  if (
    rawTotal !== undefined &&
    (typeof rawTotal !== "number" || !Number.isInteger(rawTotal) || rawTotal < 0)
  ) {
    throw new WireShapeError();
  }

  const rawTotalCapped = source.totalCapped;
  if (rawTotalCapped !== undefined && typeof rawTotalCapped !== "boolean") {
    throw new WireShapeError();
  }

  return {
    items: rawItems.map(channelMediaItemFromWire),
    nextCursor,
    ...(rawTotal === undefined ? {} : { total: rawTotal }),
    ...(rawTotalCapped === undefined ? {} : { totalCapped: rawTotalCapped }),
  };
}

/**
 * 한 대화의 사진 · 동영상 목록 한 쪽을 읽는다 (`GET …/channels/{ch}/attachments?kind=media`, ADR-0151 증보 11).
 *
 * 최신 글 순번 내림차순, 같은 글 안에서는 첨부 id 내림차순이다. 커서가 없는 첫 쪽에만 `total`과 `totalCapped`가 실린다.
 * 이 길은 켜져 있을 때 스스로 404를 내지 않는다(비멤버 · 보관된 채널은 403, 잘못된 인자 · 커서는 400). 운영자가 스위치를 끄거나
 * 옛 서버면 404 · 405 · 501이 오고, 호출자는 `features/attachments/channelMedia`의 표면 열쇠로 접는다.
 */
export async function listChannelMedia(
  workspaceId: string,
  channelId: string,
  options: ListChannelMediaOptions = {}
): Promise<ChannelMediaPage> {
  const params = new URLSearchParams({ kind: "media" });
  if (options.limit !== undefined) params.set("limit", String(options.limit));
  if (options.cursor !== undefined && options.cursor !== null && options.cursor !== "") {
    params.set("cursor", options.cursor);
  }
  const raw = await request<unknown>(
    `${attachmentPath(workspaceId, channelId)}?${params.toString()}`,
    options.signal === undefined ? {} : { signal: options.signal }
  );
  return channelMediaPageFromWire(raw);
}

/**
 * 인가 프록시로 바이트를 받는다.
 *
 * `request()`를 쓰지 않는 이유는 그것이 JSON만 아는 문이기 때문이다: `Blob`을
 * 텍스트로 읽어 `JSON.parse`에 넣는 순간 이미지가 파싱 오류가 된다. 401 회전은
 * 여기서 다시 한 번 손으로 적는다 — 세션 만료가 첨부에서만 다르게 보이면 안 된다.
 *
 * 마감도 다르다. 15초는 REST 한 왕복의 인내심이지 8 MB 이미지의 것이 아니다.
 */
export async function fetchAttachmentContent(
  workspaceId: string,
  channelId: string,
  attachmentId: string,
  signal?: AbortSignal,
  onProgress?: AttachmentProgress
): Promise<Blob> {
  const path = `${attachmentPath(workspaceId, channelId)}/${encodeURIComponent(
    attachmentId
  )}/content`;
  const res = await boundContentFetch(path, signal);
  if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
  return onProgress === undefined ? res.blob() : readBlobWithProgress(res, onProgress);
}

/**
 * `HEAD …/attachments/{id}/content` — 바이트를 받지 않고 **지금 이 세션이 그 파일을 읽을 수 있는가**를 묻고 상태 숫자만 돌려준다
 * (#5208, ADR-0151 증보 5 D3: `HEAD` 는 파일을 열지 않는다).
 *
 * 폰의 영상 플레이어는 소스(주소 + `Authorization` 머리)를 **에셋을 만들 때 고정**한다. 만료된 토큰으로 소스를 만들면 첫 구간 읽기가
 * 401 이라 재생이 시작도 못 한다. 그래서 소스를 만들기 직전에 이 물음으로 토큰이 살아 있는지 확인한다 — 401 이면 코어의 단 한 번의
 * 회전(`authedResponse`) 뒤 새 토큰으로 다시 묻고, 회전이 거절되거나 갱신 토큰이 없으면 세션 만료를 **여기서 한 번** 선언한 채 401 을
 * 돌려준다. 서버에 닿지 못하면 `NetworkError` 로 던진다(만료로 읽지 않는다).
 *
 * 상태를 해석하지 않는다: 403·404 는 「더는 볼 수 없는 파일」, 2xx 는 읽을 수 있음 — 그 판단은 부르는 화면의 몫이다.
 */
export async function probeAttachmentContent(
  workspaceId: string,
  channelId: string,
  attachmentId: string
): Promise<number> {
  const res = await authedResponse(
    `${attachmentPath(workspaceId, channelId)}/${encodeURIComponent(attachmentId)}/content`,
    { method: "HEAD" }
  );
  return res.status;
}

/**
 * 받은 바이트 수(`loaded`)와 전체(`total`). 전체는 서버가 `Content-Length`로 알려 준 값이고,
 * 알려 주지 않았거나(교차 출처 응답은 그 헤더를 노출해야 읽힌다) 압축된 응답이라 헤더가 풀린
 * 바이트 수를 말하지 않으면 `null`이다. 그때는 부르는 쪽이 아는 크기(첨부 메타)로 가늠한다.
 */
export type AttachmentProgress = (loaded: number, total: number | null) => void;

/**
 * 본문을 스트림으로 읽으며 진행을 알린다. `res.blob()`과 같은 값을 돌려주되 바이트가 오는 동안
 * 몇 번째까지 왔는지 말한다 — 잰 값 없이 퍼센트를 만들지 않는다(데스크탑 다운로드 패널, #4587).
 * 스트림이 없는 런타임은 다 받은 뒤 한 번만 알린다.
 */
async function readBlobWithProgress(
  res: Response,
  onProgress: AttachmentProgress
): Promise<Blob> {
  const declared = Number(res.headers.get("content-length"));
  const encoded = (res.headers.get("content-encoding") ?? "").trim() !== "";
  const total = !encoded && Number.isFinite(declared) && declared > 0 ? declared : null;
  const type = res.headers.get("content-type") ?? "";
  const stream = res.body;
  if (stream === null) {
    const blob = await res.blob();
    onProgress(blob.size, total ?? blob.size);
    return blob;
  }
  const reader = stream.getReader();
  const chunks: BlobPart[] = [];
  let loaded = 0;
  onProgress(0, total);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value as BlobPart);
    loaded += value.byteLength;
    onProgress(loaded, total);
  }
  return new Blob(chunks, { type });
}

// ---- 워크스페이스 아바타 (ADR-0161 D5) --------------------------------------
//
// 첨부(위)의 세 경로를 워크스페이스에 맞춰 다시 쓴 것이다. 올릴 때 바이트는 이
// 서버를 지나지 않고(Drive capability URL), 내려올 때는 인가 프록시를 지난다 —
// 같은 비대칭. 다른 것은 셋: 채널이 아니라 워크스페이스에 묶이고, content 는
// 워크스페이스 멤버 누구나 읽으며(레일 상시 렌더), 세터는 owner/admin 이다.

/** `AvatarUploadResponse` — `uploadUrl` 은 불투명한 Drive capability다(로그 금지). */
export interface WorkspaceAvatarUpload {
  id: string;
  status: "pending";
  uploadUrl: string;
}

function avatarPath(workspaceId: string): string {
  return `/v1/workspaces/${encodeURIComponent(workspaceId)}/avatar`;
}

/** 재개 가능 아바타 업로드 세션을 연다(owner/admin 만). `mime` 은 image/* 여야 한다. */
export async function createWorkspaceAvatarUpload(
  workspaceId: string,
  file: { name: string; mime: string; size: number }
): Promise<WorkspaceAvatarUpload> {
  const source = responseRecord(
    await request<unknown>(`${avatarPath(workspaceId)}/uploads`, {
      method: "POST",
      body: JSON.stringify(file),
    })
  );
  const id = str(source, "id");
  const uploadUrl = str(source, "uploadUrl");
  if (id === undefined || uploadUrl === undefined) throw new WireShapeError();
  return { id, status: "pending", uploadUrl };
}

/** Drive 가 실제로 든 것과 선언한 것을 대조하게 하고, 맞으면 워크스페이스 아바타를 교체한다. */
export async function completeWorkspaceAvatarUpload(
  workspaceId: string,
  mediaId: string
): Promise<{ id: string; status: string }> {
  const source = responseRecord(
    await request<unknown>(
      `${avatarPath(workspaceId)}/${encodeURIComponent(mediaId)}/complete`,
      { method: "POST" }
    )
  );
  const id = str(source, "id");
  const status = str(source, "status");
  if (id === undefined || status === undefined) throw new WireShapeError();
  return { id, status };
}

/**
 * 아바타 바이트를 인가 프록시로 받는다(`fetchAttachmentContent` 와 같은 이유로
 * `request()` 를 쓰지 않는다: JSON 문이 이미지를 파싱 오류로 만든다).
 *
 * `avatarUrl` 은 서버 DTO 가 준 same-origin content 경로다(`?v={media}` 로 immutable).
 * 서버가 준 값만 받으므로 그 형태를 확인하고 넘긴다 — 임의 주소를 베어러로 치지
 * 않게 한다.
 */
export async function fetchWorkspaceAvatar(avatarUrl: string): Promise<Blob> {
  return fetchAvatarBlob(
    avatarUrl,
    /^\/v1\/workspaces\/[^/]+\/avatar\/content(\?|$)/,
    "not a workspace avatar content path"
  );
}

async function fetchAvatarBlob(
  avatarUrl: string,
  shape: RegExp,
  refusal: string
): Promise<Blob> {
  if (!shape.test(avatarUrl)) {
    throw new ApiError(400, refusal);
  }
  const res = await boundContentFetch(avatarUrl);
  if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
  return res.blob();
}

// ---- 멤버 아바타 (ADR-0161 증보 2026-10-01, #3277) ---------------------------
//
// 워크스페이스 아바타(위)를 사람에게 다시 쓴 것. 쓰기는 `members/me` 뿐이다 — 경로에
// 멤버 id 가 없으므로 남의 사진을 바꾸는 요청은 만들 수조차 없다(self-only). 읽기는
// 같은 워크스페이스의 활성 멤버 누구나. 에이전트는 못 바꾼다(사람 전용).
// mime 은 png/jpeg/webp/gif 만(SVG 거절), 크기는 1B~5MiB, 서버가 파일 첫 바이트의
// 매직 넘버까지 대조해 어긋나면 complete 가 409 다.

/** 서버가 받는 멤버 아바타 mime. 클라가 파일 선택 단계에서 미리 거르는 데 쓴다. */
export const MEMBER_AVATAR_MIMES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

/** 서버 상한(5 MiB). */
export const MEMBER_AVATAR_MAX_BYTES = 5 * 1024 * 1024;

/** `MemberAvatarResponse` — complete 가 돌려주는 완료된 미디어 행. */
export interface MemberAvatarMedia {
  id: string;
  memberId: string;
  status: string;
  /** 이 멤버의 roster `avatarUrl` 이 이제 가질 버전 붙은 content 경로. */
  avatarUrl: string;
}

function myAvatarPath(workspaceId: string): string {
  return `/v1/workspaces/${encodeURIComponent(workspaceId)}/members/me/avatar`;
}

/** 에이전트의 사진(#8092). 본문 · 답 · 한도는 내 사진과 같고, 그 에이전트를 고칠 수 있는 사람만 쓴다. */
function agentAvatarPath(workspaceId: string, agentId: string): string {
  return `/v1/workspaces/${encodeURIComponent(workspaceId)}/agents/${encodeURIComponent(agentId)}/avatar`;
}

/** 아바타 업로드 세션을 연다. `uploadUrl` 은 불투명한 Drive capability 다(로그 금지). */
async function createAvatarUploadAt(
  path: string,
  file: { name: string; mime: string; size: number }
): Promise<WorkspaceAvatarUpload> {
  const source = responseRecord(
    await request<unknown>(`${path}/uploads`, {
      method: "POST",
      body: JSON.stringify(file),
    })
  );
  const id = str(source, "id");
  const uploadUrl = str(source, "uploadUrl");
  if (id === undefined || uploadUrl === undefined) throw new WireShapeError();
  return { id, status: "pending", uploadUrl };
}

/** Drive 가 든 바이트를 서버가 대조(크기·mime·매직 넘버)하게 하고, 맞으면 그 멤버의 아바타로 삼는다. */
async function completeAvatarUploadAt(path: string, mediaId: string): Promise<MemberAvatarMedia> {
  const source = responseRecord(
    await request<unknown>(
      `${path}/${encodeURIComponent(mediaId)}/complete`,
      { method: "POST" }
    )
  );
  const id = str(source, "id");
  const memberId = str(source, "memberId");
  const status = str(source, "status");
  const avatarUrl = str(source, "avatarUrl");
  if (
    id === undefined ||
    memberId === undefined ||
    status === undefined ||
    avatarUrl === undefined
  ) {
    throw new WireShapeError();
  }
  return { id, memberId, status, avatarUrl };
}

export const createMyAvatarUpload = (
  workspaceId: string,
  file: { name: string; mime: string; size: number }
): Promise<WorkspaceAvatarUpload> => createAvatarUploadAt(myAvatarPath(workspaceId), file);

export const completeMyAvatarUpload = (workspaceId: string, mediaId: string): Promise<MemberAvatarMedia> =>
  completeAvatarUploadAt(myAvatarPath(workspaceId), mediaId);

/** 내 아바타를 지운다(이니셜로 돌아간다). 멱등 — 없어도 성공한다. 204 라 본문이 없다. */
export async function removeMyAvatar(workspaceId: string): Promise<void> {
  await authedRequest(myAvatarPath(workspaceId), { method: "DELETE" });
}

export const createAgentAvatarUpload = (
  workspaceId: string,
  agentId: string,
  file: { name: string; mime: string; size: number }
): Promise<WorkspaceAvatarUpload> => createAvatarUploadAt(agentAvatarPath(workspaceId, agentId), file);

export const completeAgentAvatarUpload = (
  workspaceId: string,
  agentId: string,
  mediaId: string
): Promise<MemberAvatarMedia> => completeAvatarUploadAt(agentAvatarPath(workspaceId, agentId), mediaId);

/** 에이전트의 사진을 지운다(제품 그림 · 이니셜로 돌아간다). */
export async function removeAgentAvatar(workspaceId: string, agentId: string): Promise<void> {
  await authedRequest(agentAvatarPath(workspaceId, agentId), { method: "DELETE" });
}

/**
 * 멤버 아바타 바이트를 인가 프록시로 받는다. `avatarUrl` 은 roster 가 준
 * same-origin content 경로(`…/members/{id}/avatar/content?v={media}`)이고, 그 형태가
 * 아니면 베어러를 싣지 않고 거절한다(임의 주소로 토큰이 새지 않게).
 */
export async function fetchMemberAvatar(avatarUrl: string): Promise<Blob> {
  return fetchAvatarBlob(
    avatarUrl,
    /^\/v1\/workspaces\/[^/]+\/members\/[^/]+\/avatar\/content(\?|$)/,
    "not a member avatar content path"
  );
}

/**
 * 승인 카드가 제안하는 사진의 바이트 (`GET …/approvals/{approval}/avatar-preview?v={sha256}`,
 * ADR-0186 증보 v3 V3-2a · v4 V4-2, #4394). 베어러가 있어야 읽히므로 `<img src>` 에 그대로 실을 수
 * 없다 — 호스트가 이 함수로 받아 실을 수 있는 스킴으로 바꾼다. 읽을 수 있는 사람은 서버가 정하고
 * (`member.avatar.set` 은 사진 주인 본인뿐) 나머지는 모두 같은 404 다. 경로가 그 모양이 아니면
 * 베어러를 싣지 않고 거절한다(임의 주소로 토큰이 새지 않게).
 */
export async function fetchApprovalAvatarPreview(previewPath: string): Promise<Blob> {
  return fetchAvatarBlob(
    previewPath,
    APPROVAL_AVATAR_PREVIEW_PATH,
    "not an approval avatar preview path"
  );
}

// ---- 자기 표시 이름 (#1873 / BZ-4e) ----------------------------------------
// PATCH /v1/workspaces/{ws}/members/me `{displayName}` and/or `{handle}`
// 사람 본인만. 표시명 정규화는 join과 같고, 위반은 400 `displayName is required`.
// 핸들은 `normalized_requested_handle`; 형식 400, 점유 409 `handle is already in use`.
// 응답 `{ member }` (login Member 형상). 역할·아바타는 이 표면의 것이 아니다.

/** PATCH /members/me with display name and/or handle in one body. */
export async function changeMyProfile(
  workspaceId: string,
  patch: { displayName?: string; handle?: string }
): Promise<Member> {
  const body: Record<string, string> = {};
  if (patch.displayName !== undefined) body.displayName = patch.displayName;
  if (patch.handle !== undefined) body.handle = patch.handle;
  const source = responseRecord(
    await request<unknown>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/members/me`,
      { method: "PATCH", body: JSON.stringify(body) }
    )
  );
  return memberFromWire(source.member);
}

/**
 * PATCH /v1/workspaces/{ws}/agents/{agent} `{displayName}` (ADR-0186 증보 V4).
 * Human bearer, and the caller must be the agent's owner or a workspace
 * owner/admin. The handle never changes. 400 (empty / too long), 403, 404 and
 * 409 (`display name is already in use`) arrive as `ApiError`.
 */
export async function renameAgent(
  workspaceId: string,
  agentId: string,
  displayName: string
): Promise<Member> {
  const source = responseRecord(
    await request<unknown>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/agents/${encodeURIComponent(agentId)}`,
      { method: "PATCH", body: JSON.stringify({ displayName }) }
    )
  );
  return memberFromWire(source.member);
}

/**
 * PUT /v1/workspaces/{ws}/agents/{agent}/product (#8092). 붙어 있는 바깥 에이전트가 무엇인지 사람이 고른다. `null`은 지우기다. 이름 바꾸기와 같은
 * 사람만 할 수 있고, 바깥 연결이 한 번도 없던 에이전트는 409 `agent_has_no_connection`이다.
 */
export async function setAgentProduct(
  workspaceId: string,
  agentId: string,
  product: VerifiedAgentBrandBadge | null
): Promise<VerifiedAgentBrandBadge | null> {
  const source = responseRecord(
    await request<unknown>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/agents/${encodeURIComponent(agentId)}/product`,
      { method: "PUT", body: JSON.stringify({ product }) }
    )
  );
  return resolveVerifiedBrandBadge(source.product);
}

/** Change the signed-in human member's display name. */
export async function changeMyDisplayName(
  workspaceId: string,
  displayName: string
): Promise<Member> {
  return changeMyProfile(workspaceId, { displayName });
}

/** Change the signed-in human member's handle. Past `@oldhandle` bodies stay. */
export async function changeMyHandle(
  workspaceId: string,
  handle: string
): Promise<Member> {
  return changeMyProfile(workspaceId, { handle });
}

// ---- 워크스페이스 나가기 (ADR-0161 D4) --------------------------------------
// DELETE /v1/workspaces/{ws}/members/me — 마지막 owner 는 409(먼저 이전).
// 채널 나가기(removeChannelMember)와는 다른 상위 개념이다.

/** 자기 워크스페이스 멤버십을 종료한다. 마지막 owner 면 서버가 409 로 거절한다. */
export async function leaveWorkspace(
  workspaceId: string
): Promise<{ memberId: string; status: string }> {
  const source = responseRecord(
    await request<unknown>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/members/me`,
      { method: "DELETE" }
    )
  );
  return leftFromWire(source);
}

function leftFromWire(source: unknown): { memberId: string; status: string } {
  const memberId = str(source, "memberId");
  const status = str(source, "status");
  if (memberId === undefined || status === undefined) throw new WireShapeError();
  return { memberId, status };
}

/**
 * 「워크스페이스 나가기」 as an account this context is NOT showing (ADR-0227 D7 · I-1 · I-2, #7188): its own token,
 * server and pin only. No access token in memory → rotate its refresh token first (`rotateSession(account)`); nothing
 * goes without a bearer. One 401 gets one more rotation. Non-2xx throws the server's `ApiError` (409 = last owner).
 */
export async function leaveWorkspaceAs(
  account: AccountPort,
  workspaceId: string
): Promise<{ memberId: string; status: string }> {
  const { base, pin } = bindingOfAccount(account);
  const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/members/me`;
  const tokenNow = (): string | null => account.getAccessToken();
  const rotated = async (): Promise<string | null> => {
    const { outcome } = await rotateSession(account);
    if (outcome === "unreachable") throw new NetworkError("unreachable", REQUEST_TIMEOUT_MS);
    return outcome === "rotated" ? tokenNow() : null;
  };
  const send = (token: string) => rawRequest(path, { method: "DELETE" }, token, base, pin);
  const first = tokenNow() ?? (await rotated());
  if (!first) throw new ApiError(401, "Session expired");
  let res = await send(first);
  if (res.status === 401) {
    const again = await rotated();
    if (again) res = await send(again);
  }
  if (!res.ok) throw parseError(res);
  return leftFromWire(responseRecord(res.json<unknown>()));
}

// ---- 워크스페이스 멤버 역할 (#1848 / ADR-0128 D2) ---------------------------
// PATCH /v1/workspaces/{ws}/members/{member}/role
// 채널 sibling(`…/channels/{ch}/members/{member}/role`)은 범위 밖.

function isMembershipRole(value: string | undefined): value is MembershipRole {
  return (
    value === "owner" ||
    value === "admin" ||
    value === "member" ||
    value === "guest"
  );
}

/** `PATCH …/members/{id}/role` 200 body (openapi `MembershipRoleResponse`). */
export interface WorkspaceMemberRoleChange {
  memberId: string;
  scope: "workspace";
  role: MembershipRole;
}

export function workspaceMemberRoleFromWire(
  value: unknown
): WorkspaceMemberRoleChange {
  const source = responseRecord(value);
  const memberId = str(source, "memberId");
  const scope = str(source, "scope");
  const role = str(source, "role");
  if (
    memberId === undefined ||
    scope !== "workspace" ||
    !isMembershipRole(role)
  ) {
    throw new WireShapeError();
  }
  return {
    memberId: memberId.toLowerCase(),
    scope: "workspace",
    role,
  };
}

/**
 * Change a workspace membership role. The server is the authority on hierarchy,
 * last-owner, and self-management; this client only ships the requested label.
 */
export async function changeWorkspaceMemberRole(
  workspaceId: string,
  memberId: string,
  role: MembershipRole
): Promise<WorkspaceMemberRoleChange> {
  return workspaceMemberRoleFromWire(
    await request<unknown>(
      `/v1/workspaces/${encodeURIComponent(
        workspaceId
      )}/members/${encodeURIComponent(memberId)}/role`,
      { method: "PATCH", body: JSON.stringify({ role }) }
    )
  );
}

// ---- 워크스페이스 멤버 정지·정지 풀기·내보내기 (#5781 / ADR-0128 D2·D3) --------
// POST   /v1/workspaces/{ws}/members/{member}/suspend
// POST   /v1/workspaces/{ws}/members/{member}/reinstate
// DELETE /v1/workspaces/{ws}/members/{member}   { ban, reason }
//
// 서열(자기보다 낮은 역할만 · 자기 자신 불가 · 마지막 소유자 보호)과 상태(정지는 활성만, 풀기는 정지된 멤버만)는
// 서버가 판정한다. 이 클라이언트는 요청을 보내고 서버가 말한 새 상태를 돌려줄 뿐이다. 차단(`ban`)은 이 화면의 범위가
// 아니라 늘 `false` 로 보낸다(차단 목록 화면은 따로).

/** `MembershipLifecycleResponse`(`memberId`, `status`). `status` 는 서버가 적은 새 멤버 상태다. */
export interface WorkspaceMemberLifecycle {
  memberId: string;
  status: RosterMember["status"];
}

export function workspaceMemberLifecycleFromWire(value: unknown): WorkspaceMemberLifecycle {
  const source = responseRecord(value);
  const memberId = str(source, "memberId");
  const status = str(source, "status");
  if (
    memberId === undefined ||
    (status !== "active" && status !== "invited" && status !== "suspended" && status !== "deleted")
  ) {
    throw new WireShapeError();
  }
  return { memberId: memberId.toLowerCase(), status };
}

function memberLifecyclePath(workspaceId: string, memberId: string): string {
  return `/v1/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(memberId)}`;
}

/** 멤버를 정지한다. 서버가 그 멤버의 모든 세션·푸시 등록을 끝낸다. 활성이 아니면 409. */
export async function suspendWorkspaceMember(
  workspaceId: string,
  memberId: string
): Promise<WorkspaceMemberLifecycle> {
  return workspaceMemberLifecycleFromWire(
    await request<unknown>(`${memberLifecyclePath(workspaceId, memberId)}/suspend`, { method: "POST" })
  );
}

/** 정지를 푼다. 끝난 세션은 되살아나지 않는다(다시 로그인). 정지된 멤버가 아니면 409. */
export async function reinstateWorkspaceMember(
  workspaceId: string,
  memberId: string
): Promise<WorkspaceMemberLifecycle> {
  return workspaceMemberLifecycleFromWire(
    await request<unknown>(`${memberLifecyclePath(workspaceId, memberId)}/reinstate`, { method: "POST" })
  );
}

/** 워크스페이스에서 내보낸다(모든 채널·DM 에서 빠지고 세션이 끝난다). 차단은 하지 않는다. */
export async function removeWorkspaceMember(
  workspaceId: string,
  memberId: string
): Promise<WorkspaceMemberLifecycle> {
  return workspaceMemberLifecycleFromWire(
    await request<unknown>(memberLifecyclePath(workspaceId, memberId), {
      method: "DELETE",
      body: JSON.stringify({ ban: false }),
    })
  );
}

// ---- 관리자 재설정 링크 발급 (ADR-0215 D6, #4603) ----------------------------
// POST /v1/workspaces/{ws}/members/{member}/password-reset  { currentPassword }
//
// 발급하는 **관리자 본인**의 현재 비밀번호가 필수다(E-4 #4596의 파괴적 변경): 없거나 비면 400
// `current_password_required`, 틀리면 403 `current_password_incorrect`. 그 전의 서버는 본문을 읽지
// 않고 201을 주므로 같은 요청이 양쪽에 간다. 비밀번호는 입력 그대로(다듬지 않음) 보내고 이 모듈
// 어디에도 남기지 않는다.

/**
 * 발급 결과. 링크 원문은 `claimUrl` 하나로만 나가고 `token`을 따로 나르지 않는다: 이 값이 화면에
 * 한 번 서고 닫으면 사라진다(서버도 원문을 보관하지 않는다).
 */
export interface PasswordResetIssue {
  /** 받는 사람에게 전할 절대 링크. */
  claimUrl: string;
  /**
   * 서버가 말한 「이 링크가 다른 곳에서도 열리는 주소인가」(E-4 `claimUrlSecure`). `false`면 요청 헤더로
   * 도출한 `http://`·loopback·사설 주소라 이 컴퓨터(같은 네트워크)에서만 열릴 수 있다. 말하지 않은
   * 서버는 `undefined`다 — 모름은 안전이 아니다.
   */
  claimUrlSecure: boolean | undefined;
  expiresAtMs: number;
}

function absoluteHttpUrl(value: string | undefined): string | undefined {
  if (value === undefined || value === "") return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 서버가 준 `claimUrl`이 이긴다(설정된 공개 주소가 요청 `Host`보다 먼저다, ADR-0215 D6). 없거나
 * 절대 http(s) 주소가 아니면(E-4 전의 서버) `claimPath`를 이 클라이언트가 아는 서버 주소의 **출처**에
 * 붙인다: claim 화면은 출처 루트의 `/claim/<token>`이라 경로 접두가 있는 API 주소(`/momo`)가 아니라
 * 출처에 붙는다.
 */
export function passwordResetIssueFromWire(
  value: unknown,
  knownServerBase: string
): PasswordResetIssue {
  const source = responseRecord(value);
  const expiresAtMs = num(source, "expiresAtMs");
  const claimPath = str(source, "claimPath");
  if (expiresAtMs === undefined || claimPath === undefined) throw new WireShapeError();
  let claimUrl = absoluteHttpUrl(str(source, "claimUrl"));
  if (claimUrl === undefined) {
    // 이 클라이언트가 직접 링크를 짓는 갈래라서 모양을 확인한다: `/claim/<token>` 한 가지뿐이다.
    if (!claimPath.startsWith("/claim/")) throw new WireShapeError();
    try {
      claimUrl = new URL(claimPath, knownServerBase).toString();
    } catch {
      throw new WireShapeError();
    }
  }
  return { claimUrl, claimUrlSecure: bool(source, "claimUrlSecure"), expiresAtMs };
}

export async function issueMemberPasswordReset(
  workspaceId: string,
  memberId: string,
  currentPassword: string
): Promise<PasswordResetIssue> {
  return passwordResetIssueFromWire(
    await request<unknown>(
      `/v1/workspaces/${encodeURIComponent(
        workspaceId
      )}/members/${encodeURIComponent(memberId)}/password-reset`,
      { method: "POST", body: JSON.stringify({ currentPassword }) }
    ),
    absoluteApiBase()
  );
}

// ---- 휘발 신호: 「작성 중」 (ADR-0149) ---------------------------------------
// POST /v1/workspaces/{ws}/channels/{ch}/typing/grant   ← 멤버십 읽기 1회
// POST /v1/workspaces/{ws}/channels/{ch}/typing         ← 발행, **PG 미접촉**
//
// 두 라우트인 이유는 서버 쪽 문서(`routes/ephemeral.rs`)가 길게 적어 뒀고, 클라가
// 알아야 할 결론은 하나다: **grant를 재사용해라.** 3초 주기로 grant를 다시 받으면
// 분당 20번의 멤버십 SELECT가 되고, 그것이 두 라우트로 나눈 이유를 정확히 되돌린다.
// 만료 판단과 재사용은 `features/chat/typing.ts`의 순수 기계가 한다.

/** `POST …/typing/grant` 응답의 와이어 형상 (server `TypingGrantResponse`). */
export interface TypingGrantResponse {
  grant: string;
  /** 구독할 Centrifugo 채널. 메시지 레일과 **다른** 이름이다(가드 1). */
  channel: string;
  expiresAtMs: number;
  ttlSeconds: number;
  /** 받은 신호가 살아 있는 시간. 클라가 스스로 잊는 근거. */
  signalTtlMs: number;
  /** 아직 치고 있는 클라가 다시 보내는 간격. */
  republishIntervalMs: number;
  /** 몇 명부터 이름을 개수로 뭉치나. 서버는 뭉치지 않는다(상태가 없다). */
  aggregateThreshold: number;
}

/**
 * 60초짜리 발행 자격을 받는다. **이 채널의 멤버인지**를 서버가 여기서 한 번 읽고,
 * 발행 라우트는 그 증명을 HMAC으로만 확인한다.
 *
 * 읽기만 하는 사람은 이것을 부르지 않는다: grant는 「봐도 되나」가 아니라 「보내도
 * 되나」이고, 구독 인가는 realtime 토큰 발급과 subscribe 프록시가 이미 한다.
 */
export function requestTypingGrant(
  workspaceId: string,
  channelId: string
): Promise<TypingGrantResponse> {
  return request<TypingGrantResponse>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/channels/${encodeURIComponent(channelId)}/typing/grant`,
    { method: "POST" }
  );
}

/** `POST …/typing` 응답 (202). */
export interface TypingSignalAck {
  channel: string;
  expiresAtMs: number;
  republishAfterMs: number;
}

/**
 * 「작성 중」 한 건을 발행한다. 바디는 grant **하나뿐**이다.
 *
 * 멤버 id도 채널 id도 「시작/정지」 플래그도 싣지 않는다 — 서버 dto가 그 부재를
 * 하나하나 의도로 적어 뒀고, 그중 클라가 지켜야 할 것은 **정지 신호를 만들지 않는
 * 것**이다. 입력이 멈추면 이 함수를 그냥 안 부르고, 소멸은 TTL이 한다.
 */
export function publishTyping(
  workspaceId: string,
  channelId: string,
  grant: string
): Promise<TypingSignalAck> {
  return request<TypingSignalAck>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/channels/${encodeURIComponent(channelId)}/typing`,
    { method: "POST", body: JSON.stringify({ grant }) }
  );
}

// ---- Message actions (B11): edit, delete, react ----------------------------
// PATCH  /v1/workspaces/{ws}/messages/{id}
// DELETE /v1/workspaces/{ws}/messages/{id}
// PUT    /v1/workspaces/{ws}/messages/{id}/reactions/{emoji}
// DELETE /v1/workspaces/{ws}/messages/{id}/reactions/{emoji}
// GET    /v1/workspaces/{ws}/channels/{ch}/reactions
//
// Note the shape of the first four: **message-scoped, not channel-scoped**. A
// message id is already unique inside a tenant and its channel is a fact about
// the row, not something the caller asserts — so none of these takes a channel,
// and no client can move a message by naming the wrong one.

/**
 * Rewrite one's own message. The server is the authority on who may — it answers
 * 403 for anyone but the author — and the action bar's visibility rule is only
 * an affordance layered on top of that.
 *
 * Answers with the updated message so the caller applies what was actually stored,
 * rather than what it hoped the edit did. The answer is an edit projection — it
 * says the row, not the attachments, thread rollup, resolved quote or run verdict
 * around it — so the caller updates the row it holds (`applyEditedMessage`), keeps
 * those four, and drops the answer when it holds no such row (#4450).
 */
export function editMessage(
  workspaceId: string,
  messageId: string,
  bodyText: string
): Promise<Message> {
  return request<Message>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/messages/${encodeURIComponent(messageId)}`,
    { method: "PATCH", body: JSON.stringify({ body: bodyText }) }
  ).then(normalizeMessageFromWire);
}

/**
 * Soft-delete one's own message. Answers with the **tombstone** (`state:
 * "deleted"`, no body), not 204: the timeline replaces the row instead of
 * dropping it, because a message that silently vanishes leaves what reads as a
 * hole in `seq`.
 */
export function deleteMessage(
  workspaceId: string,
  messageId: string
): Promise<Message> {
  return request<Message>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/messages/${encodeURIComponent(messageId)}`,
    { method: "DELETE" }
  ).then(normalizeMessageFromWire);
}

/** One member's reaction moving one way (server `ReactionDeltaDto`). */
export interface ReactionDelta {
  action: "added" | "removed";
  messageId: string;
  memberId: string;
  emoji: string;
}

/**
 * Toggle one reaction. Idempotent server-side: a duplicate add and a removal of
 * something that was never there both answer 200 having changed nothing, so a
 * double-tap is harmless rather than an error the UI has to explain away.
 *
 * The emoji is a path segment, percent-encoded here — `encodeURIComponent`
 * covers both unicode emoji and the `:shortcode:` form the schema allows.
 */
export function setReaction(
  workspaceId: string,
  messageId: string,
  emoji: string,
  action: "added" | "removed"
): Promise<ReactionDelta> {
  return request<ReactionDelta>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/messages/${encodeURIComponent(
      messageId
    )}/reactions/${encodeURIComponent(emoji)}`,
    { method: action === "added" ? "PUT" : "DELETE" }
  );
}

/**
 * The cold-load reaction map for a channel: `message id -> emoji -> member ids`.
 *
 * Encoded as the mapping itself with no wrapper key (the server's
 * `ReactionSnapshotDTO` uses a single-value container), which is why this is the
 * record and not `{ snapshot: … }`.
 *
 * **Ids arrive UPPERCASE here** and lowercase from the message projections — the
 * same mixed-case wire `uuidEq` exists for. `normalizeReactionSnapshot`
 * (`features/timeline/reactions.ts`) is the one place that case is folded.
 */
export type ReactionSnapshotWire = Record<string, Record<string, string[]>>;

export function fetchReactionSnapshot(
  workspaceId: string,
  channelId: string
): Promise<ReactionSnapshotWire> {
  return request<ReactionSnapshotWire>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(
      channelId
    )}/reactions`
  );
}

// ---- Message pin (이슈 #1112) ----------------------------------------------
// PUT    /v1/workspaces/{ws}/messages/{id}/pin
// DELETE /v1/workspaces/{ws}/messages/{id}/pin
// GET    /v1/workspaces/{ws}/channels/{ch}/pins
//
// The reaction shape above, verbatim: message-scoped verbs plus a channel-scoped
// cold load. The one difference is on the server and it shows here as the
// *absence* of a member in the path — a pin is the channel's fact, so there is
// no per-member axis to name and any channel member may undo one.

/** One entry of a channel's pin list (server `PinnedMessageDto`). */
export interface PinnedMessageWire {
  messageId: string;
  channelId: string;
  /** The message's own seq — what a jump scrolls to. Pinning mints none. */
  seq: number;
  authorMemberId: string;
  type: string;
  state: string;
  body: string | null;
  createdAtMs: number;
  pinnedBy: string;
  pinnedAtMs: number;
  /** ADR-0241 D5: the pinned message's reference stubs. An older server never sends them. */
  refs?: MessageRefStub[];
}

/** A pin moving one way (server `PinDeltaDto`). */
export interface PinDelta {
  action: "pinned" | "unpinned";
  messageId: string;
  channelId: string;
  /** false when it was already in that state. Still a success. */
  changed: boolean;
  /** The list entry, on an effective pin only. */
  pinned?: PinnedMessageWire;
}

/**
 * Pin or unpin a message. Idempotent server-side in both directions, like the
 * reaction toggle: a second pin, and an unpin of something not pinned, both
 * answer 200 having changed nothing.
 *
 * An effective pin answers with the whole list entry, so the caller inserts the
 * row it just created rather than re-reading the list to learn what it did.
 */
export function setPin(
  workspaceId: string,
  messageId: string,
  action: "pinned" | "unpinned"
): Promise<PinDelta> {
  return request<PinDelta>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/messages/${encodeURIComponent(
      messageId
    )}/pin`,
    { method: action === "pinned" ? "PUT" : "DELETE" }
  );
}

/**
 * The cold-load pin list for a channel, newest pin first.
 *
 * Wrapped on the wire (`{ pins: [...] }`) unlike the reaction snapshot, which is
 * bare only because a Swift `singleValueContainer` shipped that way. This
 * unwraps so no caller has to know that.
 */
export function fetchChannelPins(
  workspaceId: string,
  channelId: string
): Promise<PinnedMessageWire[]> {
  return request<{ pins?: PinnedMessageWire[] }>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(
      channelId
    )}/pins`
  ).then((page) => page.pins ?? []);
}

// ---- Work sessions: the ADR-0114 session ledger (AX-3 / MOMO-618) ----------
// GET   /v1/workspaces/{ws}/work-sessions[?active=1]   (WorkSessionRoutes.list)
// PATCH /v1/workspaces/{ws}/work-sessions/{session}     (owner ends it)
//
// camelCase on the wire, ids UPPERCASE (Swift `uuidString`) while the ids
// inside a projected ACP event payload are lowercase Postgres JSON: measured
// against momowebqa on 2026-07-26, which is why every comparison here folds
// case through `uuidEq`.
//
// The list is workspace-wide and already scoped to the caller's channel
// memberships server-side (it JOINs `membership`), so a channel filter is a
// presentation choice, never an access control.

/**
 * `idle` still belongs to the live host and keeps its PTY attached. It is not
 * an ended session: `exitCode` is the last tool result across every state.
 */
export type WorkSessionStatusWire = "running" | "idle" | "orphaned" | "ended";

export interface WorkSession {
  id: string;
  workspaceId: string;
  channelId: string;
  /** The HUMAN who owns the session; only they may end it. */
  memberId: string;
  hostId: string;
  /** The channel card this session hangs under; its thread carries the events. */
  rootMessageId: string;
  tool: string;
  label: string;
  status: WorkSessionStatusWire;
  observation: "open" | "owner_only";
  observerGrantCount: number;
  remoteAttachAvailable: boolean;
  /**
   * The host published a live screen for this session (LIVE-1, ADR-0165).
   *
   * INDEPENDENT of `remoteAttachAvailable`, and the server's own DTO says so in
   * the same words: a session can offer a screen and no terminal, or the
   * reverse. A client that folds the two into one boolean offers the wrong verb
   * on one of them, so nothing here may derive one from the other.
   *
   * The signalling endpoint itself is deliberately NOT in this shape, exactly as
   * `attach_endpoint` is not: a session read is a list a whole channel can
   * fetch, and an endpoint is only ever handed out beside the capability that
   * authorises dialling it (`DisplayAttachGrant`).
   */
  remoteDisplayAvailable: boolean;
  /**
   * Somebody holds this session's keyboard, since that epoch millisecond
   * (LIVE-5a projection).
   *
   * ABSENT means nobody does. It is optional rather than `0` for the reason the
   * server's own DTO gives: a zero renders as 1970, and a surface that draws a
   * date is drawing a fact.
   *
   * THIS IS THE FIELD A RELOAD READS. `work.session.control` says the same thing
   * over Centrifugo, but that is transport: a surface that only heard the
   * envelope forgets it on refresh, and then reports "nobody is holding this"
   * about a window it simply did not hear open. The value here comes from the
   * `display_control_window` ledger, which is the boundary's source of truth.
   *
   * WHO holds it is deliberately absent, matching the broadcast. Control is
   * owner-only, so "somebody has control" is everything a reader or an agent
   * needs, and nothing typed during the window is reachable from here or from
   * anything this links to (ADR-0004 증보 3 D2).
   */
  controlStartedAt?: number;
  startedAtMs: number;
  endedAtMs?: number;
  exitCode?: number;
  endReason?: string;
  resumedFromSessionId?: string;
  /**
   * ADR-0190 D4: `host`(호스트가 연 세션) 또는 `local_pty`(맥에서 직접 연 창을 공유한 것). 서버 DTO가
   * 늘 싣는다. 옛 시험 줄처럼 없으면 `host`로 읽는다. kill 라우트는 `local_pty`를 받지 않는다(#5595).
   */
  origin?: "host" | "local_pty";
}

export async function fetchWorkSessions(
  workspaceId: string,
  activeOnly = false
): Promise<WorkSession[]> {
  const suffix = activeOnly ? "?active=1" : "";
  const res = await request<{ workSessions: WorkSession[] }>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/work-sessions${suffix}`
  );
  return res.workSessions;
}

// ---- 팀 보드 (#2863, ADR-0194 증보 읽기 경로, #3322) ----------------------------
//
// 공유된 세션의 큐레이션 요약. 서버가 **보는 사람이 집 채널의 멤버인 것만** 돌려준다.
// 이 모양에는 터미널 글, 입력, 컨트롤, PTY, 호스트, 커밋 제목 필드가 없다. 클라이언트는
// 받은 줄을 그대로 그린다: 멤버십 거르기를 다시 하지 않는다(서버가 정본이다).

/**
 * `agent_run`은 호스팅 에이전트의 작업 실행 한 건이다(ADR-0162 증보 3 D13, AT-4 #3517).
 * 세션 원장이 아니라 `agent_run` 원장에서 온 줄이라 `sessionId`가 없고 `runId`가 있다.
 */
export type SharedSessionOrigin = "local_pty" | "host" | "agent_run";
export type SharedSessionState =
  | "waiting"
  | "running"
  | "review"
  | "idle"
  | "done"
  | "failed"
  | "stopped";

/** 숫자만. null = 모름(에이전트 레인은 항상 null). 파일 이름은 없다. */
export interface SharedWorkSessionDiff {
  added: number | null;
  deleted: number | null;
  files: number | null;
  ahead: number | null;
  behind: number | null;
  uncommitted: number | null;
}

export interface SharedWorkSession {
  /**
   * 보드 줄의 **한 가지 id**. 세션 줄은 `sessionId`, 실행(run) 줄은 `runId`다(서버는 run
   * 줄에 `sessionId` 키를 내지 않는다). 키·열기·포커스는 모두 이 값 하나로 한다.
   */
  sessionId: string;
  /** 줄의 출처. 없으면(AT-4 이전 서버·옛 시험 줄) `session`이다. */
  source?: SharedBoardSource;
  /** 실행 줄에만. `sessionId`와 같은 값이다. */
  runId?: string | null;
  /** 실행 줄: 시킨 사람. 없거나 null이면 기록이 없는 것이다(푸시도 가지 않는다). */
  requestedBy?: { memberId: string; displayName: string } | null;
  /** 실행 줄: 에이전트가 보고한 단계 수. */
  stepCount?: number | null;
  origin: SharedSessionOrigin;
  /** 세션 줄은 사람이 쓴 이름, 실행 줄은 요청자가 쓴 작업 제목. 둘 다 일반 텍스트로만 그린다. */
  label: string;
  folderLabel: string | null;
  /**
   * 세션 줄은 원장 상태(칩은 `state`를 쓴다). 실행 줄은 보드 어휘다
   * (`waiting|running|done|failed|stopped`).
   */
  status: string;
  /** 세션 줄은 시킨 사람, 실행 줄은 에이전트 멤버다. */
  owner: { memberId: string; displayName: string };
  homeChannel: { id: string; name: string | null };
  startedAtMs: number;
  endedAtMs: number | null;
  sharedAtMs: number | null;
  repo: string | null;
  /** 에이전트가 보고한 문자열일 수 있다(신뢰하지 않는다): 일반 텍스트로만 그린다. */
  branch: string | null;
  /** 로컬은 닫힌 하네스 목록, 에이전트 레인은 도구 키, 실행 줄은 `hosted`. */
  harness: string;
  state: SharedSessionState;
  /** 에이전트가 보고한 단계 표식. 신뢰하지 않는다: 일반 텍스트로만 그린다. */
  stages: string[];
  diff: SharedWorkSessionDiff;
  prUrl: string | null;
  /** 에포크 **초**. 목록 순서의 기준이다. */
  lastActivityAt: number;
  /**
   * `include=jobs` 응답의 run 줄에만(ADR-0202 D3·D4). 무엇이 이 일을 만들었나:
   * `work`(맡긴 일)·`mention`(멘션)·`thread_reply`(스레드 답글 깨우기). 모르는 값·옛 서버는 null.
   */
  trigger?: WorkJobTrigger | null;
  /** `include=jobs` 응답의 run 줄에만: ADR-0200 phase 그대로. 옛 서버는 null(보드 어휘만 있다). */
  phase?: string | null;
  /**
   * `include=jobs` 응답의 run 줄에만: 에이전트가 **스스로 보고한** 코드 결과(ADR-0162 증보 5 C1·C2).
   * 서버는 사실인지 검증하지 않는다. 화면은 항상 「에이전트 보고」 꼬리표와 함께 그린다.
   */
  agentReported?: AgentReportedResult | null;
  /**
   * `include=jobs` 응답의 run 줄에만: 이 실행에 업무가 있는가(ADR-0222 증보 2026-12-22 K6).
   * 「업무 없는 작업」은 `false`로만 가른다. 옛 서버는 null(모름)이다.
   */
  hasWorkItem?: boolean | null;
  /** 그 업무의 번호. 내가 볼 수 없는 업무면 `hasWorkItem`이 참이어도 null이다. */
  workItemNumber?: number | null;
  /** `include=jobs` 응답의 run 줄에만: 이 실행을 부른 글의 번호(ADR-0241 D5). `label`이 그 글의 말이라, 그 글을 가리면 이것도 가린다. */
  triggerMessageId?: string | null;
  /**
   * `include=jobs` 응답의 run 줄에만: 이 실행이 대화에 남긴 가장 새 글의 id(글 자체는 싣지 않는다). 남긴 글이 없거나
   * 옛 서버면 null이다.
   */
  resultMessageId?: string | null;
}

export type SharedBoardSource = "session" | "run";

/** ADR-0202 D3: run 줄을 만든 것. */
export type WorkJobTrigger = "work" | "mention" | "thread_reply";

/** ADR-0162 증보 5 C1의 닫힌 칸. 모르는 값은 null로 비운다(예외 없음). */
export type AgentResultKind = "pr_opened" | "branch_only" | "vm_only" | "no_change";
export type AgentNextAction = "merge_ok" | "please_test" | "blocked" | "none";
/** ADR-0162 증보 5 C2의 닫힌 범주. */
export type AgentToolCountKey = "run" | "edit" | "read" | "search" | "web" | "other";

export interface AgentReportedResult {
  resultKind: AgentResultKind | null;
  tests: { passed: number; failed: number; notRun: number } | null;
  nextAction: AgentNextAction | null;
  /** 소문자 7~40자 hex만. */
  commitSha: string | null;
  /** 있는 범주만. 비면 null. */
  toolCounts: Partial<Record<AgentToolCountKey, number>> | null;
}

export interface SharedWorkSessionPage {
  sessions: SharedWorkSession[];
  nextCursor: string | null;
}

const SHARED_STATES: ReadonlySet<string> = new Set<SharedSessionState>([
  "waiting",
  "running",
  "review",
  "idle",
  "done",
  "failed",
  "stopped",
]);

function sharedCount(source: Record<string, unknown>, key: string): number | null {
  const value = source[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function sharedText(source: Record<string, unknown>, key: string): string | null {
  const value = source[key];
  return typeof value === "string" ? value : null;
}

function sharedPerson(
  value: unknown
): { memberId: string; displayName: string } | null {
  const source = record(value);
  if (source === null) return null;
  const memberId = str(source, "memberId");
  const displayName = str(source, "displayName");
  return memberId === undefined || displayName === undefined
    ? null
    : { memberId, displayName };
}

/**
 * 보드 한 줄을 **너그럽게** 읽는다(AT-5 #3518). 모르는 키는 버리고, 빠진 키는 비운다.
 * 줄의 id(`sessionId` 또는 `runId`)가 없으면 그릴 수 없으니 그 줄만 건너뛴다(null).
 *
 * 실행 줄은 두 가지를 세션 줄의 모양에 맞춘다(화면이 한 벌로 그리도록):
 * - 보드 어휘 `waiting`(= 큐에 있고 아직 시작 전)은 **사람의 응답을 기다리는** 세션의
 *   `waiting`과 다른 뜻이다. 그 칸에 섞이면 「응답 필요」로 읽히므로 `idle`로 옮긴다.
 * - `commits`(이 작업이 만든 커밋 수)는 `diff.ahead` 자리에 둔다.
 */
export function sharedWorkSessionFromWire(value: unknown): SharedWorkSession | null {
  const raw = record(value);
  if (raw === null) return null;
  const isRun = raw.source === "run";
  const id = isRun ? str(raw, "runId") : str(raw, "sessionId");
  if (id === undefined) return null;
  const owner = sharedPerson(raw.owner);
  const channel = record(raw.homeChannel);
  const channelId = channel === null ? undefined : str(channel, "id");
  if (owner === null || channel === null || channelId === undefined) return null;
  const diffRaw = record(raw.diff) ?? {};
  const wireState = sharedText(raw, "state") ?? "";
  const known = SHARED_STATES.has(wireState)
    ? (wireState as SharedSessionState)
    : "idle";
  const state: SharedSessionState = isRun && known === "waiting" ? "idle" : known;
  const commits = isRun ? sharedCount(raw, "commits") : null;
  const pr = record(raw.pr);
  const origin: SharedSessionOrigin = isRun
    ? "agent_run"
    : raw.origin === "host"
      ? "host"
      : "local_pty";
  const stages = Array.isArray(raw.stages)
    ? raw.stages.filter((stage): stage is string => typeof stage === "string")
    : [];
  const workItem = isRun ? runWorkItemFromWire(raw) : {};
  return {
    sessionId: id,
    source: isRun ? "run" : "session",
    runId: isRun ? id : null,
    requestedBy: isRun ? sharedPerson(raw.requestedBy) : null,
    stepCount: isRun ? sharedCount(raw, "stepCount") : null,
    origin,
    label: sharedText(raw, "label") ?? "",
    folderLabel: sharedText(raw, "folderLabel"),
    status: sharedText(raw, "status") ?? "",
    owner,
    homeChannel: { id: channelId, name: sharedText(channel, "name") },
    startedAtMs: sharedCount(raw, "startedAtMs") ?? 0,
    endedAtMs: sharedCount(raw, "endedAtMs"),
    sharedAtMs: sharedCount(raw, "sharedAtMs"),
    repo: sharedText(raw, "repo"),
    branch: sharedText(raw, "branch"),
    harness: sharedText(raw, "harness") ?? "",
    state,
    stages,
    diff: {
      added: sharedCount(diffRaw, "added"),
      deleted: sharedCount(diffRaw, "deleted"),
      files: sharedCount(diffRaw, "files"),
      ahead: sharedCount(diffRaw, "ahead") ?? commits,
      behind: sharedCount(diffRaw, "behind"),
      uncommitted: sharedCount(diffRaw, "uncommitted"),
    },
    // 최상위 `prUrl`이 정본이고, 없으면 run 줄의 `pr.url`을 쓴다. 링크로 그리기 전에
    // 화면이 한 번 더 https·모양을 확인한다(`prFacts`).
    prUrl: sharedText(raw, "prUrl") ?? (pr === null ? null : sharedText(pr, "url")),
    lastActivityAt: sharedCount(raw, "lastActivityAt") ?? 0,
    trigger: isRun ? workJobTriggerOf(raw.trigger) : null,
    phase: isRun ? sharedText(raw, "phase") : null,
    agentReported: isRun ? agentReportedFromWire(raw.agentReported) : null,
    hasWorkItem: workItem.hasWorkItem ?? null,
    workItemNumber: workItem.workItemNumber ?? null,
    triggerMessageId: isRun ? sharedText(raw, "triggerMessageId") : null,
    resultMessageId: isRun ? sharedText(raw, "resultMessageId") : null,
  };
}

/**
 * 실행의 업무 두 칸(`hasWorkItem`·`workItemNumber`). 진행 읽기와 작업 화면이 같은 키로 싣는다.
 * 절대 던지지 않는다. 번호는 업무가 있다고 한 줄에서만 읽는다.
 */
function runWorkItemFromWire(
  source: Record<string, unknown>
): Pick<AgentRunProgress, "hasWorkItem" | "workItemNumber"> {
  const has = source.hasWorkItem;
  if (typeof has !== "boolean") return {};
  const number = source.workItemNumber;
  return has && typeof number === "number" && Number.isSafeInteger(number) && number > 0
    ? { hasWorkItem: has, workItemNumber: number }
    : { hasWorkItem: has };
}

const WORK_JOB_TRIGGERS: ReadonlySet<string> = new Set<WorkJobTrigger>([
  "work",
  "mention",
  "thread_reply",
]);
const AGENT_RESULT_KINDS: ReadonlySet<string> = new Set<AgentResultKind>([
  "pr_opened",
  "branch_only",
  "vm_only",
  "no_change",
]);
const AGENT_NEXT_ACTIONS: ReadonlySet<string> = new Set<AgentNextAction>([
  "merge_ok",
  "please_test",
  "blocked",
  "none",
]);
const AGENT_TOOL_COUNT_KEYS: readonly AgentToolCountKey[] = [
  "run",
  "edit",
  "read",
  "search",
  "web",
  "other",
];
/** ADR-0162 증보 5 C1·C2의 정수 상한. 넘거나 음수·소수면 그 칸은 모름이다. */
const AGENT_REPORT_COUNT_MAX = 100_000;

function workJobTriggerOf(value: unknown): WorkJobTrigger | null {
  return typeof value === "string" && WORK_JOB_TRIGGERS.has(value)
    ? (value as WorkJobTrigger)
    : null;
}

function reportCount(source: Record<string, unknown>, key: string): number | null {
  const value = source[key];
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= AGENT_REPORT_COUNT_MAX
    ? value
    : null;
}

/**
 * 에이전트 보고 칸을 **너그럽게** 읽는다. 서버가 이미 닫힌 형식으로 검증했지만, 이 클라보다
 * 새 서버가 범주를 늘려도 화면이 깨지지 않게 모르는 값은 그 칸만 비운다. 칸이 하나도
 * 없으면 null이다(「에이전트 보고」 꼬리표를 빈 채로 세우지 않는다).
 */
export function agentReportedFromWire(value: unknown): AgentReportedResult | null {
  const raw = record(value);
  if (raw === null) return null;
  const resultKind =
    typeof raw.resultKind === "string" && AGENT_RESULT_KINDS.has(raw.resultKind)
      ? (raw.resultKind as AgentResultKind)
      : null;
  const nextAction =
    typeof raw.nextAction === "string" && AGENT_NEXT_ACTIONS.has(raw.nextAction)
      ? (raw.nextAction as AgentNextAction)
      : null;
  const testsRaw = record(raw.tests);
  let tests: AgentReportedResult["tests"] = null;
  if (testsRaw !== null) {
    const passed = reportCount(testsRaw, "passed");
    const failed = reportCount(testsRaw, "failed");
    const notRun = reportCount(testsRaw, "notRun");
    if (passed !== null && failed !== null && notRun !== null) {
      tests = { passed, failed, notRun };
    }
  }
  const sha =
    typeof raw.commitSha === "string" && /^[0-9a-fA-F]{7,40}$/.test(raw.commitSha)
      ? raw.commitSha.toLowerCase()
      : null;
  const countsRaw = record(raw.toolCounts);
  let toolCounts: AgentReportedResult["toolCounts"] = null;
  if (countsRaw !== null) {
    const counts: Partial<Record<AgentToolCountKey, number>> = {};
    for (const key of AGENT_TOOL_COUNT_KEYS) {
      const n = reportCount(countsRaw, key);
      if (n !== null) counts[key] = n;
    }
    toolCounts = Object.keys(counts).length > 0 ? counts : null;
  }
  if (
    resultKind === null &&
    tests === null &&
    nextAction === null &&
    sha === null &&
    toolCounts === null
  ) {
    return null;
  }
  return { resultKind, tests, nextAction, commitSha: sha, toolCounts };
}

export function sharedWorkSessionPageFromWire(value: unknown): SharedWorkSessionPage {
  const source = record(value);
  const rows = source === null ? null : arrayField(source, "sessions");
  const sessions = (rows ?? [])
    .map(sharedWorkSessionFromWire)
    .filter((row): row is SharedWorkSession => row !== null);
  const next = source === null ? undefined : source["nextCursor"];
  return {
    sessions,
    nextCursor: typeof next === "string" ? next : null,
  };
}

export async function fetchSharedWorkSessions(
  workspaceId: string,
  opts: {
    cursor?: string | null;
    limit?: number;
    /**
     * `runs`: 호스팅 에이전트의 작업 실행도 같은 목록에 섞어 달라고 한다(AT-4 #3517,
     * opt-in). 이 값을 모르는 서버는 무시하고 세션 줄만 준다.
     */
    include?: "runs";
  } = {}
): Promise<SharedWorkSessionPage> {
  const query = new URLSearchParams();
  if (opts.limit !== undefined) query.set("limit", String(opts.limit));
  if (opts.cursor) query.set("cursor", opts.cursor);
  if (opts.include) query.set("include", opts.include);
  const text = query.toString();
  const suffix = text === "" ? "" : `?${text}`;
  const res = await request<unknown>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/work-sessions/shared${suffix}`
  );
  return sharedWorkSessionPageFromWire(res);
}

// ---- 「작업」 한 화면의 읽기 (ADR-0202 D4, U1 #3842 · #6383) ----------------------
//
// 같은 보드 경로에 `include=runs,jobs`·`who=mine|team`을 보낸다(v0.1.26부터 서버가 늘 지원).

export type WorkJobsWho = "mine" | "team";

export async function fetchWorkJobs(
  workspaceId: string,
  opts: { who: WorkJobsWho; cursor?: string | null; limit?: number }
): Promise<SharedWorkSessionPage> {
  const query = new URLSearchParams();
  if (opts.limit !== undefined) query.set("limit", String(opts.limit));
  if (opts.cursor) query.set("cursor", opts.cursor);
  query.set("include", "runs,jobs");
  query.set("who", opts.who);
  const res = await request<unknown>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/work-sessions/shared?${query.toString()}`
  );
  return sharedWorkSessionPageFromWire(res);
}

/** 단건. 보이지 않는 이유가 무엇이든 404 하나다(보드에서 지우라는 뜻). */
export async function fetchSharedWorkSession(
  workspaceId: string,
  sessionId: string
): Promise<SharedWorkSession> {
  const res = await request<unknown>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/work-sessions/${encodeURIComponent(sessionId)}/shared`
  );
  const session = sharedWorkSessionFromWire(record(res)?.["session"]);
  if (session === null) throw new WireShapeError();
  return session;
}

/**
 * 「채널에 공유」 (#2867, ADR-0190 D4·D4-b, Q5): register one local pane as a
 * shared session. A HUMAN call (the person shares their own pane; a work host
 * never registers one for them). The server does the rest in one transaction:
 * it checks the host is this person's own registered desktop and that the person
 * is an active member of `channelId`, posts the root card into that channel and
 * inserts the ledger row (`origin = local_pty`). The page never publishes.
 *
 * Refusals the caller must tell apart, by `ApiError.code` (not by message):
 * `local_share_requires_registered_host` (403) → the desktop is not registered,
 * `local_share_limit` (409) → too many shared panes. A plain 403 is a channel the
 * person cannot post in.
 *
 * `folderLabel` is the folder's last path element, never a path.
 */
export interface CreateLocalWorkSessionInput {
  channelId: string;
  hostId: string;
  tool: string;
  label: string;
  folderLabel?: string | null;
}

export async function createLocalWorkSession(
  workspaceId: string,
  input: CreateLocalWorkSessionInput
): Promise<WorkSession> {
  const res = await request<{ workSession: WorkSession }>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/work-sessions`,
    {
      method: "POST",
      body: JSON.stringify({
        origin: "local_pty",
        channelId: input.channelId,
        hostId: input.hostId,
        tool: input.tool,
        label: input.label,
        ...(input.folderLabel ? { folderLabel: input.folderLabel } : {}),
      }),
    }
  );
  return res.workSession;
}

/**
 * End a session. This is the PROCESS side of the ledger (the host stops holding
 * it), not "stop the current turn": the server has no turn-scoped stop for a
 * work session, and the two are deliberately different words in the UI.
 */
export async function endWorkSession(
  workspaceId: string,
  sessionId: string
): Promise<WorkSession> {
  const res = await request<{ workSession: WorkSession }>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/work-sessions/${encodeURIComponent(sessionId)}`,
    { method: "PATCH", body: JSON.stringify({ status: "ended" }) }
  );
  return res.workSession;
}

/**
 * 작업 멈추기 응답 (N4a #3628, `WorkKillResponse`). `hostOnline`이 false면 컨트롤은 지워지지
 * 않고 맥이 다시 켜질 때 실행된다 - 화면은 「멈췄다」가 아니라 「켜지면 멈춘다」를 말해야 한다.
 */
export interface WorkKillResult {
  sessionStatus: string;
  hostOnline: boolean;
  /** 새로 쓴 것이 없다(대기 중인 kill이 이미 있거나 세션이 이미 끝났다). */
  replayed: boolean;
}

/**
 * 소유자가 자기 맥의 작업을 멈춘다 (`POST …/work-sessions/{id}/kill`, ADR-0198 「N4 확정」).
 * 본문 없음, **서명 없음**(끄는 쪽은 서명이 필요 없다 - 기기를 잃어도 멈출 수 있어야 한다).
 * `endWorkSession`(PATCH ended)은 원장 정리일 뿐 맥 프로세스를 멈추지 않는다.
 * 거절은 `ApiError.code`: kill_owner_only · kill_member_host_only · local_session_no_control ·
 * work_session_not_running · work_host_revoked.
 */
export async function killWorkSession(
  workspaceId: string,
  sessionId: string
): Promise<WorkKillResult> {
  const res = await request<Record<string, unknown>>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/work-sessions/${encodeURIComponent(sessionId)}/kill`,
    { method: "POST" }
  );
  const sessionStatus = str(res, "sessionStatus");
  const hostOnline = bool(res, "hostOnline");
  const replayed = bool(res, "replayed");
  if (sessionStatus === undefined || hostOnline === undefined || replayed === undefined) {
    throw new WireShapeError();
  }
  return { sessionStatus, hostOnline, replayed };
}

/**
 * Continue an orphaned git lineage on an explicitly chosen eligible host.
 *
 * `signed` (#3027 → #3028): the successor session id the owner chose and the
 * owner's `momo.human.control.v2` spawn over it. They travel together or not
 * at all (400 `resume_signature_incomplete`); the server creates the new
 * session under exactly that id. Required for a member host when the server
 * requires signed instructions (403 `device_signature_required`).
 */
export async function resumeWorkSession(
  workspaceId: string,
  sessionId: string,
  targetHostId: string,
  signed?: { sessionId: string; humanSignature: HumanSignatureRequest }
): Promise<WorkSession> {
  const body: Record<string, unknown> = { targetHostId };
  if (signed) {
    body.sessionId = signed.sessionId;
    body.humanSignature = humanSignatureRequestBody(signed.humanSignature);
  }
  const res = await request<{ workSession: WorkSession }>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/work-sessions/${encodeURIComponent(sessionId)}/resume`,
    {
      method: "POST",
      body: JSON.stringify(body),
    }
  );
  return res.workSession;
}

/**
 * Who may watch this session's terminal (ADR-0126 D1). `open` is the default and
 * matches the fact that the session thread is already public in the channel;
 * `owner_only` is the owner closing it, which also revokes every observer
 * capability already issued (server `updateObservation`).
 */
export async function setWorkSessionObservation(
  workspaceId: string,
  sessionId: string,
  observation: WorkSession["observation"]
): Promise<WorkSession> {
  const res = await request<{ workSession: WorkSession }>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/work-sessions/${encodeURIComponent(sessionId)}`,
    { method: "PATCH", body: JSON.stringify({ observation }) }
  );
  return res.workSession;
}

// ---- Permission decision (ADR-0188 D5 §8.6, #3000 / #3013) ------------------
// POST /v1/workspaces/{ws}/work-sessions/{session}/permission-decisions
//
// Golden contract: docs/api/work-permission-decision.golden.json. The body is
// `requestEventId`·`optionId`·`kind`, plus `humanSignature` on a signed allow
// (#3028, ADR-0146 개정 D-8). `instruction` is NEVER sent: 「거부 + 지시」 is a
// plain reject here followed by a signed `input` on the instruction route
// (`sendWorkInstruction`), so the route's 400 `permission_instruction_unsupported`
// stays what it is. Only the session owner
// (= host owner) may decide; the first decision wins (same again → 200 with the
// same row, a different one → 409 `permission_already_decided`), and a lapsed,
// cancelled or withdrawn request answers 409 `permission_request_closed`.

export type WorkPermissionKind = "allow_once" | "reject_once";

export interface WorkPermissionDecisionBody {
  requestEventId: string;
  optionId: string;
  kind: WorkPermissionKind;
  /** The owner's device signature over an allow (never on a reject, D-8). */
  humanSignature?: HumanSignatureRequest;
}

// ---- The owner's device signature on the wire (ADR-0146 개정 D-5 · D-10) ----
//
// Server `HumanSignatureRequest` is `deny_unknown_fields`: a signer's extra
// output (the phone's `schema`, the desktop shell's `devicePublicKey` and
// `payloadSha256`) would turn every signed request into a 400. So the body is
// rebuilt key by key, like the decision body.

export interface HumanSignatureRequest {
  deviceKeyId: string;
  /** 128-bit random; for `input` the `clientMsgId`. */
  nonce: string;
  issuedAtMs: number;
  expiresAtMs: number;
  /** base64 raw r‖s. */
  signature: string;
  /** `input`: `queue` | `interrupt`. */
  mode?: "queue" | "interrupt";
  /** `permission`: `once` | `session`. */
  scope?: "once" | "session";
  /** `spawn` only. */
  agentMemberId?: string;
  folderId?: string;
}

export function humanSignatureRequestBody(
  signature: HumanSignatureRequest
): HumanSignatureRequest {
  const body: HumanSignatureRequest = {
    deviceKeyId: signature.deviceKeyId,
    nonce: signature.nonce,
    issuedAtMs: signature.issuedAtMs,
    expiresAtMs: signature.expiresAtMs,
    signature: signature.signature,
  };
  if (signature.mode !== undefined) body.mode = signature.mode;
  if (signature.scope !== undefined) body.scope = signature.scope;
  if (signature.agentMemberId !== undefined) body.agentMemberId = signature.agentMemberId;
  if (signature.folderId !== undefined) body.folderId = signature.folderId;
  return body;
}

export interface WorkPermissionRequest {
  id: string;
  sessionId: string;
  requestEventId: string;
  status: "pending" | "approved" | "rejected" | "expired" | "cancelled";
  decidedOptionId?: string;
  decidedKind?: WorkPermissionKind;
  expiresAtMs?: number;
}

/**
 * The wire body, built key by key. Nothing else the caller carries (a draft
 * instruction, the session id, a stray field) can ride along: the session goes
 * in the path, and the three keys are the whole body.
 */
export function workPermissionDecisionBody(
  decision: WorkPermissionDecisionBody
): WorkPermissionDecisionBody {
  const body: WorkPermissionDecisionBody = {
    requestEventId: decision.requestEventId,
    optionId: decision.optionId,
    kind: decision.kind,
  };
  if (decision.humanSignature) {
    body.humanSignature = humanSignatureRequestBody(decision.humanSignature);
  }
  return body;
}

export async function decideWorkPermission(
  workspaceId: string,
  sessionId: string,
  decision: WorkPermissionDecisionBody
): Promise<WorkPermissionRequest> {
  const res = await request<{ permissionRequest: WorkPermissionRequest }>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/work-sessions/${encodeURIComponent(sessionId)}/permission-decisions`,
    { method: "POST", body: JSON.stringify(workPermissionDecisionBody(decision)) }
  );
  return res.permissionRequest;
}

// ---- The owner's read of one permission request (#3118 → #3128) -------------
// GET /v1/workspaces/{ws}/work-sessions/{session}/permission-requests/{requestEventId}
//
// ADR-0188 D5 「미리보기는 소유자의 조회로만」, ADR-0146 증보 2026-09-29 (R2 H1).
// The host's closed preview (`momo.work_permission.preview.v1`) as the host
// relayed it, to the session owner only (404 for anyone else — the same answer
// as a missing request). `preview` is null for a request relayed without one.
// The caller never trusts it: `checkPermissionPreview` re-hashes what it renders.

export interface WorkPermissionPreviewResponse {
  permissionRequest: WorkPermissionRequest & {
    /** Lowercase hex SHA-256 of the host's preview; absent without one. */
    previewSha256?: string;
  };
  options: Array<{ optionId: string; kind: string }>;
  /** The closed preview object, unchecked (`checkPermissionPreview` reads it). */
  preview: unknown;
}

export async function fetchWorkPermissionPreview(
  workspaceId: string,
  sessionId: string,
  requestEventId: string
): Promise<WorkPermissionPreviewResponse> {
  const res = await request<Partial<WorkPermissionPreviewResponse>>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/work-sessions/${encodeURIComponent(
      sessionId
    )}/permission-requests/${encodeURIComponent(requestEventId)}`
  );
  if (typeof res.permissionRequest !== "object" || res.permissionRequest === null) {
    throw new ApiError(0, "permission preview response has no request");
  }
  return {
    permissionRequest: res.permissionRequest,
    options: Array.isArray(res.options) ? res.options : [],
    preview: res.preview ?? null,
  };
}

// ---- Signed instruction (#3027 R2-E7 → #3028) --------------------------------
// POST /v1/workspaces/{ws}/work-sessions/{session}/instructions
//
// Golden: docs/api/work-instruction.golden.json. The owner's signed `input`:
// `clientMsgId` MUST equal the signature's nonce and `mode` the signed mode
// (400 `instruction_signature_mismatch`). Closed while the server does not
// require signed instructions (403 `signed_instructions_disabled`). A retry
// of the same signed instruction answers 200 with `replayed: true`.

export type WorkInstructionMode = "queue" | "interrupt";

export interface WorkInstructionBody {
  text: string;
  mode: WorkInstructionMode;
  clientMsgId: string;
  humanSignature: HumanSignatureRequest;
}

export interface WorkInstructionResult {
  workControl: { id: string; status: string };
  message: { id: string; channelId: string; rootId: string; seq: number; clientMsgId: string };
  replayed: boolean;
}

export function workInstructionBody(body: WorkInstructionBody): WorkInstructionBody {
  return {
    text: body.text,
    mode: body.mode,
    clientMsgId: body.clientMsgId,
    humanSignature: humanSignatureRequestBody(body.humanSignature),
  };
}

export async function sendWorkInstruction(
  workspaceId: string,
  sessionId: string,
  body: WorkInstructionBody
): Promise<WorkInstructionResult> {
  return request<WorkInstructionResult>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/work-sessions/${encodeURIComponent(sessionId)}/instructions`,
    { method: "POST", body: JSON.stringify(workInstructionBody(body)) }
  );
}

// ---- Signed new-work spawn (#3570 T5 → #3592 P1) -----------------------------
// POST /v1/workspaces/{ws}/work-spawns
//
// The owner's `momo.human.control.v4` over a NEW task on their own Mac: a
// harness (「내 도구」) or a personal agent called by its alias (ADR-0198 D7).
// It is not a chat message — the message is sent first by the ordinary send
// path and this call names it (`originMessageId`). Closed while the server
// does not require signed controls (403 `signed_spawn_disabled`); a retry of
// the same signed spawn answers 200 with `replayed: true`.

export interface WorkSpawnBody {
  /** The harness key the host launches (`claude`, `codex`, …): signed. */
  tool: string;
  /** The card title: one trimmed NFC line, signed. */
  label: string;
  /** The whole first prompt, NFC: signed. */
  prompt: string;
  channelId: string;
  /** The thread the owner called from, when it was said in one: signed. */
  threadRootId?: string;
  /** The owner's own message the call came from: signed. */
  originMessageId?: string;
  /** Narrows which of the owner's Macs; the server derives the host. */
  targetHostId?: string;
  /** `folderId` required; `agentMemberId` only for a personal agent. */
  humanSignature: HumanSignatureRequest;
}

export interface WorkSpawnResult {
  workControl: { id: string; status: string };
  replayed: boolean;
}

/** The request body, key by key: the server's body is closed-world. */
export function workSpawnBody(body: WorkSpawnBody): WorkSpawnBody {
  const out: WorkSpawnBody = {
    tool: body.tool,
    label: body.label,
    prompt: body.prompt,
    channelId: body.channelId,
    humanSignature: humanSignatureRequestBody(body.humanSignature),
  };
  if (body.threadRootId !== undefined) out.threadRootId = body.threadRootId;
  if (body.originMessageId !== undefined) out.originMessageId = body.originMessageId;
  if (body.targetHostId !== undefined) out.targetHostId = body.targetHostId;
  return out;
}

export async function postWorkSpawn(
  workspaceId: string,
  body: WorkSpawnBody,
  ask: JsonRequest = request
): Promise<WorkSpawnResult> {
  return ask<WorkSpawnResult>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/work-spawns`,
    { method: "POST", body: JSON.stringify(workSpawnBody(body)) }
  );
}

// ---- Terminal attach capability (ADR-0126 D1 / ADR-0125 D10) ----------------
// POST /v1/workspaces/{ws}/work-sessions/{session}/terminal-attach
//
// This is a CONTROL PLANE call and nothing else. The server mints a 60 second
// opaque bearer and hands back the host's own endpoint; it carries no stream,
// no socket and no relay (TerminalAttachRoutes: "There is intentionally no
// stream, websocket, stdin, stdout, resize, or relay route in this server").
// The bytes then flow client <-> host directly, which is the invariant that
// keeps raw terminal output off momo's servers.
//
// The response is snake_case, unlike every camelCase body above; it is the
// wire shape the mac client already consumes, and renaming it here would hide
// which fields came from the server.
//
// `mode` is the D1 grade. The web client only ever asks for `observer`: a
// controller grant carries stdin/resize/kill rights this client has no code to
// use (see features/work/observerStream.ts, which cannot encode those frames).

export interface TerminalAttachGrant {
  /** The HOST's endpoint, https/wss, credential free (server-validated). */
  attach_endpoint: string;
  /** Opaque bearer, 60s TTL, validated by the host against this server. */
  capability_token: string;
  pty_id: string;
}

export async function issueObserverTerminalAttach(
  workspaceId: string,
  sessionId: string
): Promise<TerminalAttachGrant> {
  return request<TerminalAttachGrant>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/work-sessions/${encodeURIComponent(sessionId)}/terminal-attach`,
    { method: "POST", body: JSON.stringify({ mode: "observer" }) }
  );
}

// ---- Display attach capability (LIVE-1 / ADR-0165) --------------------------
// POST /v1/workspaces/{ws}/work-sessions/{session}/display-attach
//
// The screen twin of the block above, and the same kind of call: a control
// plane request that mints a 60 second bearer and hands back the HOST's own
// address. What it hands back is the sandbox's WebRTC SIGNALLING socket, and
// momo carries neither the signalling nor the media that follows: no SFU, no
// TURN of ours, no recording (ADR-0165 D2/D3/D5). The server module holding the
// other end says it plainly: "nothing here opens a socket".
//
// It is a separate function rather than a `kind` argument on the one above for
// the reason the server split the routes: the two responses carry different
// required fields (`pty_id` vs `display_id`), and one shape with both optional
// would let a caller dial the wrong stream on a typo.
//
// snake_case for `TerminalAttachGrant`'s reason: it is the sibling of a body
// two shipped clients already parse that way, and one attach response in each
// case would be a trap for whoever writes the third.

/**
 * One entry of `RTCConfiguration.iceServers`, in the W3C's own spelling because
 * the array is handed to `RTCPeerConnection` unchanged.
 *
 * The credential is minted per work session and expires on its own; momo hands
 * it out and still carries no media (ADR-0165 D3 — the relay is oort-operated
 * and never a third party's).
 */
export interface IceServerConfig {
  urls: string[];
  username: string;
  credential: string;
}

export interface DisplayAttachGrant {
  /**
   * The HOST's own WebRTC signalling endpoint, https/wss, credential free and
   * query free (server-validated on the way in AND on the way out).
   */
  display_endpoint: string;
  /** Opaque bearer, 60s TTL, validated by the producer against this server. */
  capability_token: string;
  display_id: string;
  /**
   * The grade the server actually minted: `"observer"` or, for the session
   * owner asking for it by name, `"controller"`.
   *
   * It is read rather than assumed. A view-only stream that LOOKS identical to a
   * controllable one is how a person ends up typing into a window that will
   * never deliver a keystroke, so the client checks the word the server sent
   * before it renders a screen, and refuses anything else instead of guessing.
   */
  mode: string;
  /**
   * When the control window opened, in epoch milliseconds. Present only on a
   * controller grant.
   *
   * The caller's own copy of the boundary event `work.session.control` carries,
   * so the surface that just took the keyboard can say when it took it without
   * waiting for the relay to tell it what it already did.
   */
  control_started_at?: number;
  /**
   * The relay this grant may allocate through, with a credential minted for
   * this session.
   *
   * ALWAYS PRESENT and EMPTY on an instance that was given no relay policy. A
   * client must read empty as **use what you were already configured with**,
   * never as an error: the openapi description says so in those words, and a
   * client that draws an error there would break every self-hosted instance
   * that never had a relay to be given.
   */
  ice_servers: IceServerConfig[];
}

/**
 * Ask for a view-only display capability.
 *
 * `observer` is sent explicitly rather than left to the route's default, and it
 * is HARDCODED rather than taken as an argument. That is the whole boundary in
 * one line: a caller of this function cannot ask for `controller`, because
 * there is no parameter to ask with, so no typo and no forwarded variable can
 * turn a watch into a takeover.
 *
 * The grade that CAN stop an agent lives in its own function below, with its
 * own name, so that "who can mint a controller grant" is answerable by grepping
 * for one identifier.
 */
export async function issueDisplayAttach(
  workspaceId: string,
  sessionId: string
): Promise<DisplayAttachGrant> {
  return request<DisplayAttachGrant>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/work-sessions/${encodeURIComponent(sessionId)}/display-attach`,
    { method: "POST", body: JSON.stringify({ mode: "observer" }) }
  );
}

/**
 * Take this session's keyboard (ADR-0004 증보 3 / LIVE-5).
 *
 * A SEPARATE FUNCTION, not a `mode` argument on the one above, and the reason
 * is what this call does rather than what it returns. It opens a control window
 * in the ledger, and while that window stands the agent's own path into this
 * session is refused and observation is forced to 소유자만 보기. That is not a
 * variation of watching; it is the act of stopping a running agent, and the
 * call that performs it should be impossible to reach by passing a variable to
 * the call that does not.
 *
 * Owner only, and the server is the one that enforces it (403 for anybody
 * else). A surface must still not OFFER it to a non-owner: a control that
 * exists only to answer 403 is an affordance that lies.
 */
export async function issueControllerDisplayAttach(
  workspaceId: string,
  sessionId: string
): Promise<DisplayAttachGrant> {
  return request<DisplayAttachGrant>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/work-sessions/${encodeURIComponent(sessionId)}/display-attach`,
    { method: "POST", body: JSON.stringify({ mode: "controller" }) }
  );
}

/** What the server says about the window this return just closed, or did not. */
export interface DisplayControlReturn {
  /**
   * Whether THIS call is what closed a standing window. `false` is a success:
   * a retried return, a lease that had already lapsed, or a session that ended
   * underneath it. All three mean the same thing to a reader — nobody holds the
   * keyboard now — and none of them is an error to report.
   */
  closed: boolean;
}

/**
 * Hand the screen back to the agent.
 *
 * IDEMPOTENT by the server's contract, which is what makes it safe to call from
 * an automatic path: the three ways a window closes (this call, a lapsed lease,
 * the session ending) can race, and a client that treated "already closed" as a
 * failure would put an error banner in front of a person whose control had in
 * fact been returned.
 */
export async function returnDisplayControl(
  workspaceId: string,
  sessionId: string
): Promise<DisplayControlReturn> {
  return request<DisplayControlReturn>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/work-sessions/${encodeURIComponent(sessionId)}/display-control`,
    { method: "DELETE" }
  );
}

/**
 * Registered execution host (ADR-0125 D1). `type` is what decides whether the
 * ACP event relay behind a session is a verified path: `app` is the local
 * client host, everything else is a remote workd/cloud host whose normalised
 * ACP relay is still in flight (X-11 / MOMO-546), so the panel must not draw a
 * remote session's silence as "quiet".
 */
export interface WorkHost {
  id: string;
  workspaceId: string;
  scope: "member" | "workspace";
  ownerMemberId: string;
  type: string;
  displayName: string;
  capabilities: Record<string, boolean>;
  lastSeenAtMs?: number;
  revokedAtMs?: number;
  createdAtMs: number;
  online: boolean;
  /**
   * The folders this host issued (#3590, ADR-0188 D6): an opaque id and the
   * name to show — never a path. Present only on the viewer's OWN live host;
   * absent on anybody else's row (ADR-0188 §8.8) and on a revoked host.
   */
  folders?: WorkHostFolder[];
  /**
   * The folder a request that names none uses: the host's `question` folder
   * (ADR-0198 증보 1 D7). Absent when the host has none — a client then asks the
   * owner to pick; it never falls back to a project folder on its own.
   */
  defaultFolderId?: string;
}

export interface WorkHostFolder {
  id: string;
  displayName: string;
  /** `question` = the host-issued empty 「질문용 폴더」. */
  kind: "project" | "question";
}

export async function fetchWorkHosts(workspaceId: string): Promise<WorkHost[]> {
  const res = await request<{ workHosts: WorkHost[] }>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/work-hosts`
  );
  return arrayField<WorkHost>(res, "workHosts") ?? [];
}

// ---- Workstreams: the goal layer over Runs (ADR-0143, WorkstreamRoutes) -----
// GET /v1/workspaces/{ws}/workstreams?status=&channelId=&sessionId=&limit=
// GET /v1/workspaces/{ws}/workstreams/{workstream}
// GET /v1/workspaces/{ws}/workstreams/{workstream}/runs
//
// A workstream is one GOAL anchored on a thread root message; a work session is
// one RUN of it. `run.memberId` is that Run's actor and is never transferred
// (D2), so the run list is the evidence that a goal outlived the person who
// started it: A's run and B's run stand side by side under one goal.
//
// THE THREE READS ARE DELIBERATELY ASYMMETRIC AND A CLIENT MUST NOT EVEN THEM
// OUT (WorkstreamRoutes "minimum exposure"): a caller outside the anchor channel
// gets ZERO rows from the list and 404 — not 403 — from the detail and the run
// list, so these reads cannot be used to probe for other people's work. Only
// `resumeWorkSession` answers 403, and only because by then the caller is acting
// on a session they were shown. `isNotFound` is exported so a surface can say
// "찾을 수 없습니다" for the first case and talk about permission only for the
// second; a UI that renders 404 as "권한이 없습니다" hands back exactly the
// existence signal the server refused.
//
// There is no write here on purpose: explicit create/split/merge is ADR-0143 P2,
// and continuing a workstream reuses the lineage resume above rather than
// inventing a second verb for the same act.

export const WORKSTREAM_STATUSES = [
  "active",
  "paused",
  "done",
  "cancelled",
] as const;

export type WorkstreamStatus = (typeof WORKSTREAM_STATUSES)[number];

export interface Workstream {
  id: string;
  workspaceId: string;
  channelId: string;
  /** The anchor thread. The workstream extends the thread, never replaces it. */
  rootMessageId: string;
  goal: string;
  status: WorkstreamStatus;
  /** Provenance only. Eligibility to continue is channel membership (D3). */
  createdByMemberId: string;
  createdAtMs: number;
  updatedAtMs: number;
  runCount: number;
  activeRunCount: number;
}

/**
 * One Run of a workstream. `status` stays a plain string rather than the work
 * session union: `workSessionStatus()` already answers "상태 확인 필요" for a
 * value it does not know, and a goal's whole history failing to render because
 * the ledger grew a fifth state is a worse answer than one unnamed row.
 */
export interface WorkstreamRun {
  id: string;
  memberId: string;
  hostId: string;
  tool: string;
  label: string;
  status: string;
  startedAtMs: number;
  endedAtMs?: number;
  exitCode?: number;
  endReason?: string;
  /** Set when this Run continued another one — the lineage, inside one goal. */
  resumedFromSessionId?: string;
}

export interface WorkstreamRunList {
  workstreamId: string;
  runs: WorkstreamRun[];
}

export interface WorkstreamQuery {
  status?: WorkstreamStatus;
  channelId?: string;
  sessionId?: string;
  limit?: number;
}

function isWorkstreamStatus(value: string): value is WorkstreamStatus {
  return (WORKSTREAM_STATUSES as readonly string[]).includes(value);
}

export function workstreamFromWire(value: unknown): Workstream {
  const source = record(value);
  if (source === null) throw new WireShapeError();
  const id = str(source, "id");
  const workspaceId = str(source, "workspaceId");
  const channelId = str(source, "channelId");
  const rootMessageId = str(source, "rootMessageId");
  const goal = str(source, "goal");
  const status = str(source, "status");
  const createdByMemberId = str(source, "createdByMemberId");
  const createdAtMs = num(source, "createdAtMs");
  const updatedAtMs = num(source, "updatedAtMs");
  const runCount = num(source, "runCount");
  const activeRunCount = num(source, "activeRunCount");
  if (
    id === undefined ||
    workspaceId === undefined ||
    channelId === undefined ||
    rootMessageId === undefined ||
    goal === undefined ||
    status === undefined ||
    !isWorkstreamStatus(status) ||
    createdByMemberId === undefined ||
    createdAtMs === undefined ||
    updatedAtMs === undefined ||
    runCount === undefined ||
    activeRunCount === undefined
  ) {
    throw new WireShapeError();
  }
  return {
    id: id.toLowerCase(),
    workspaceId: workspaceId.toLowerCase(),
    channelId: channelId.toLowerCase(),
    rootMessageId: rootMessageId.toLowerCase(),
    goal,
    status,
    createdByMemberId: createdByMemberId.toLowerCase(),
    createdAtMs,
    updatedAtMs,
    runCount,
    activeRunCount,
  };
}

export function workstreamListFromWire(value: unknown): Workstream[] {
  const source = responseRecord(value);
  const workstreams = arrayField(source, "workstreams");
  if (workstreams === null) throw new WireShapeError();
  return workstreams.map(workstreamFromWire);
}

export function workstreamRunFromWire(value: unknown): WorkstreamRun {
  const source = record(value);
  if (source === null) throw new WireShapeError();
  const id = str(source, "id");
  const memberId = str(source, "memberId");
  const hostId = str(source, "hostId");
  const tool = str(source, "tool");
  const label = str(source, "label");
  const status = str(source, "status");
  const startedAtMs = num(source, "startedAtMs");
  if (
    id === undefined ||
    memberId === undefined ||
    hostId === undefined ||
    tool === undefined ||
    label === undefined ||
    status === undefined ||
    startedAtMs === undefined
  ) {
    throw new WireShapeError();
  }
  const endedAtMs = optionalFiniteNumber(source, "endedAtMs");
  const exitCode = optionalFiniteNumber(source, "exitCode");
  const endReason = optionalString(source, "endReason");
  const resumedFromSessionId = optionalString(source, "resumedFromSessionId");
  return {
    id: id.toLowerCase(),
    memberId: memberId.toLowerCase(),
    hostId: hostId.toLowerCase(),
    tool,
    label,
    status,
    startedAtMs,
    ...(endedAtMs === undefined ? {} : { endedAtMs }),
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(endReason === undefined ? {} : { endReason }),
    ...(resumedFromSessionId === undefined
      ? {}
      : { resumedFromSessionId: resumedFromSessionId.toLowerCase() }),
  };
}

export function workstreamRunListFromWire(value: unknown): WorkstreamRunList {
  const source = responseRecord(value);
  const workstreamId = str(source, "workstreamId");
  const runs = arrayField(source, "runs");
  if (workstreamId === undefined || runs === null) throw new WireShapeError();
  return {
    workstreamId: workstreamId.toLowerCase(),
    runs: runs.map(workstreamRunFromWire),
  };
}

export async function fetchWorkstreams(
  workspaceId: string,
  query: WorkstreamQuery = {}
): Promise<Workstream[]> {
  const params = new URLSearchParams();
  if (query.status !== undefined) params.set("status", query.status);
  if (query.channelId !== undefined) {
    params.set("channelId", query.channelId.toLowerCase());
  }
  if (query.sessionId !== undefined) {
    params.set("sessionId", query.sessionId.toLowerCase());
  }
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  const search = params.toString();
  return workstreamListFromWire(
    await request<unknown>(
      `/v1/workspaces/${encodeURIComponent(workspaceId.toLowerCase())}/workstreams${
        search === "" ? "" : `?${search}`
      }`
    )
  );
}

export async function fetchWorkstream(
  workspaceId: string,
  workstreamId: string
): Promise<Workstream> {
  const source = responseRecord(
    await request<unknown>(
      `/v1/workspaces/${encodeURIComponent(
        workspaceId.toLowerCase()
      )}/workstreams/${encodeURIComponent(workstreamId.toLowerCase())}`
    )
  );
  return workstreamFromWire(source.workstream);
}

export async function fetchWorkstreamRuns(
  workspaceId: string,
  workstreamId: string
): Promise<WorkstreamRunList> {
  return workstreamRunListFromWire(
    await request<unknown>(
      `/v1/workspaces/${encodeURIComponent(
        workspaceId.toLowerCase()
      )}/workstreams/${encodeURIComponent(workstreamId.toLowerCase())}/runs`
    )
  );
}

// ---- Approvals: read projection over the decision ledger --------------------
// GET /v1/workspaces/{ws}/approvals?status=&scope=&cursor=&limit= (ApprovalDecisionRoutes).
// Rows are scoped by channel membership server-side. `status=pending` is the
// to-decide queue (soonest expiry first, not paged); every other status and
// `all` is newest-first and paged by keyset (`nextCursor` → `cursor`, ADR-0186
// v6 R-f, #4763). `scope=team` (default) is every approval on the caller's
// channels, `scope=mine` the ones they decided, requested or own the agent of.
//
// ## 두 표기를 다 읽는다 (goal M-AP1 2R)
//
// 이 클라이언트가 만나는 서버는 둘이고 **키 표기가 다르다**:
//
//   * 정본 스펙 `docs/api/openapi.yaml`의 `ApprovalProjection` = snake_case
//     (Swift 서버가 그렇게 보냈고, 이 파서는 원래 그것만 읽었다).
//   * 이식된 Rust 서버의 `ApprovalDto`(`bins/momo-server/src/dto.rs:2213`) =
//     `#[serde(rename_all = "camelCase")]`.
//
// 한쪽만 읽는 파서는 다른 쪽 서버에서 **모든 행을 조용히 버린다** — `filter`가
// 형상 검사를 통과하지 못한 행을 떨어뜨리므로 오류 하나 없이 빈 목록이 되고,
// 빈 목록은 사람 자리에서 「결정할 것이 없다」로 읽힌다. 그 문장은 승인이 실제로
// 기다리고 있을 때 거짓이다. 그래서 필드마다 두 표기를 모두 본다.
//
// 어느 쪽이 옳은지는 이 파일이 정할 일이 아니다(서버/스펙 소유자의 결정이고 PR
// 이탈로 올렸다). 클라이언트가 할 수 있는 정직한 일은 **둘 다 읽는 것**이다.
//
// ## `payload`는 이제 타입에 있다 — 필요한 한 조각만
//
// 예전 주석은 "tool 인자/경로는 제품 UI에서 불투명하게 둔다"며 payload를 통째로
// 제외했다. 그 결과 화면에는 `action_type`만 남았는데, 이 서버가 보내는
// action_type은 언제나 `tool_call`이라 행 제목이 내부 식별자가 됐다.
// 무엇을 허가하는지는 `payload.tool_call.name`에만 있다
// (`crates/momo-agent/src/approval.rs:566-590` 실측). 그래서 **이름 하나만**
// 꺼낸다 — 인자는 여전히 꺼내지 않는다(경로·프롬프트는 제품 UI의 몫이 아니다).

export type ApprovalStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "expired"
  | "cancelled";

/**
 * 어디서 결정하는가 (ADR-0186 v6 R-f). `inline`: 보인 자리에서 결정해도 된다.
 * `open`: 앱에서 열어야 한다. **서버의 한 판정**(`decision_mode()`)이고 클라이언트가
 * 다시 계산하지 않는다 — 모르는 낱말은 더 조심스러운 `open`으로 읽는다.
 */
export type ApprovalDecisionMode = "inline" | "open";

/** 승인 목록이 거르는 상태. `all`은 다섯 상태를 한 줄기로 준다(목록 전용, 행의 상태가 아니다). */
export type ApprovalListStatus = ApprovalStatus | "all";

/** `team`(기본): 내 채널의 모든 승인. `mine`: 내가 결정·요청했거나 내 에이전트의 것. */
export type ApprovalScope = "team" | "mine";

export interface Approval {
  id: string;
  workspaceId: string;
  runId: string;
  channelId: string;
  /** The message carrying the approval card, when the run wrote one. */
  requestMessageId?: string;
  /** The AGENT member that asked. Agents are members (ADR-0004). */
  requestedBy: string;
  /** The human the agent acted for, when the run recorded one. */
  onBehalfOf?: string;
  /** Approval class as the ledger stores it, e.g. `tool_call` / `work.spawn`. */
  actionType: string;
  /**
   * 이 승인이 실행하려는 툴의 이름 (`payload.tool_call.name`), 있을 때만.
   *
   * `actionType`과 다른 층위다: `tool_call`은 "툴 호출 승인"이라는 갈래 이름이고
   * 사람이 알아야 하는 것은 **어떤 툴인가**이다. 없을 수도 있으므로 옵셔널이고,
   * 없으면 화면은 지어내지 않는다.
   */
  toolName?: string;
  status: ApprovalStatus;
  /**
   * 지금 보는 사람이 이 승인을 승인할 수 있는가(#8126). 새 서버는 늘 싣고, 옛 서버에는 없다.
   */
  canDecide?: boolean;
  /** 글 없이 에이전트를 부른 요청인가(서버가 실었을 때만). */
  admissionOnly?: boolean;
  /**
   * 서버가 **명시적으로** 실은 가역성 플래그.
   *
   * 부재는 "모른다"이지 "되돌릴 수 있다"가 아니다 — 서버가 그렇게 못박았다
   * (`dto.rs:2210-2212`). 판정은 `features/inbox/model.ts`가 fail-closed로 한다.
   */
  isReversible?: boolean;
  /**
   * 이 승인이 **어디서 실행할지**까지 묻는 경우의 재료 (ADR-0125 D6-A, #1114).
   *
   * `payload.execution`에만 있고 스폰 승인에만 실린다. 여기서 이름 한 조각이
   * 아니라 객체를 통째로 꺼내는 것이 위 `toolName`의 규율과 어긋나 보이지만
   * 아니다: 그 규율이 막는 것은 **호스트 로컬 사실**(경로·프롬프트·인자)이
   * 화면으로 새는 것이고, 이 객체에는 그런 것이 한 조각도 없다. 서버가 이 칸에
   * 무엇을 넣지 않기로 했는지 명시해 두었다(`SpawnHostCandidate::to_json`:
   * 호스트 로컬 경로·환경·프로세스 상태·자격증명 없음). 남은 것은 등록된 기계의
   * 표시 이름과 그것을 고를 수 있는지 여부뿐이고, 그 둘은 **사람이 결정하기 위해
   * 반드시 봐야 하는 것**이다.
   */
  execution?: SpawnExecutionPlan;
  decidedBy?: string;
  decidedAtMs?: number;
  decisionReason?: string;
  expiresAtMs?: number;
  /**
   * 워크스페이스 행동 승인(`actionType === "workspace_action"`)의 레지스트리 id
   * (`payload.action.id`, ADR-0186 부록 A). 이름 한 조각만 꺼낸다 — `args`에는
   * 사람이 판단할 값이 들어 있지만 행 문장은 카드가 이미 갖고 있고, 인박스 행이
   * 할 말은 「무엇을 허가하는가」 한마디다 (#3729).
   */
  workspaceActionId?: string;
  /** 행동이 가리키는 멤버(`payload.action.pins.target`). 뜻은 행동마다 다르다: 결정자인 행동은 `channelAsks.ts`가 가른다. */
  pinnedTargetId?: string;
  /**
   * 서버가 판정한 결정 자리 (ADR-0186 v6 R-f, #4763). 옛 서버는 보내지 않으므로
   * **없을 수 있고, 없음은 `inline`이 아니다** — 화면은 지금처럼 읽는다.
   */
  decisionMode?: ApprovalDecisionMode;
  /** 이 승인의 채널이 다이렉트 메시지인가. `channelId`·`rootId`와 함께 카드의 전체 주소다. */
  isDirect?: boolean;
  /** 카드가 선 스레드(카드 메시지의 `rootId`). 본류의 카드나 카드 없는 승인에는 없다. */
  rootId?: string;
  /** 승인이 요청된 때. 이 서버는 항상 싣는다(옛 서버는 없을 수 있다). */
  createdAtMs?: number;
  /**
   * 끝난 승인의 결과 한 문장 (`result.line`, 서버가 쓴 한국어). 대기 중이거나
   * 결과가 아직 카드에 패치되지 않은 승인에는 없다. 화면은 이 문장을 그대로 읽는다.
   */
  resultLine?: string;
}

/**
 * 한 필드를 두 표기로 찾는다: snake_case(정본 스펙) 먼저, 없으면 camelCase(Rust).
 *
 * 순서에 의미는 없다 — 한 행이 두 표기를 섞어 보낼 일은 없고, 섞여 오더라도 먼저
 * 발견된 값을 쓰는 것이 "둘 다 못 읽어 행을 버리는 것"보다 낫다.
 */
function wireStr(source: unknown, snake: string, camel: string): string | undefined {
  return str(source, snake) ?? str(source, camel);
}

function wireNum(source: unknown, snake: string, camel: string): number | undefined {
  return num(source, snake) ?? num(source, camel);
}

function wireBool(source: unknown, snake: string, camel: string): boolean | undefined {
  return bool(source, snake) ?? bool(source, camel);
}

/**
 * 승인이 실행하려는 툴의 이름.
 *
 * 서버가 쓰는 payload는 `{run_id, action_type, tool_call: {call_id, name,
 * arguments, arguments_json, tool_grant?}, approval_reason, resume_model}`이다
 * (`crates/momo-agent/src/approval.rs:566-590`). 여기서 **이름 한 조각만** 꺼낸다:
 * arguments에는 세션 id·경로·프롬프트가 들어 있고 그것은 인박스 행이 할 말이 아니다.
 */
function toolNameFromPayload(payload: unknown): string | undefined {
  const call = record(payload)?.["tool_call"];
  const name = str(call, "name")?.trim();
  return name !== undefined && name !== "" ? name : undefined;
}

/** `payload.action.id` — 워크스페이스 행동 승인에만 있다. */
function workspaceActionIdFromPayload(payload: unknown): string | undefined {
  const id = str(record(payload)?.["action"], "id")?.trim();
  return id !== undefined && id !== "" ? id : undefined;
}

/** `payload.action.pins.target` — 카드에 못 박힌 멤버가 있는 행동에만 있다. */
function pinnedTargetFromPayload(payload: unknown): string | undefined {
  const target = str(record(record(record(payload)?.["action"])?.["pins"]), "target")?.trim();
  return target !== undefined && target !== "" ? target : undefined;
}

function toApproval(value: unknown): Approval {
  const approval: Approval = {
    id: wireStr(value, "id", "id") as string,
    workspaceId: wireStr(value, "workspace_id", "workspaceId") as string,
    runId: wireStr(value, "run_id", "runId") as string,
    channelId: wireStr(value, "channel_id", "channelId") as string,
    requestedBy: wireStr(value, "requested_by", "requestedBy") as string,
    actionType: wireStr(value, "action_type", "actionType") as string,
    status: wireStr(value, "status", "status") as ApprovalStatus,
  };
  const requestMessageId = wireStr(value, "request_message_id", "requestMessageId");
  if (requestMessageId !== undefined) approval.requestMessageId = requestMessageId;
  const onBehalfOf = wireStr(value, "on_behalf_of", "onBehalfOf");
  if (onBehalfOf !== undefined) approval.onBehalfOf = onBehalfOf;
  const toolName = toolNameFromPayload(record(value)?.["payload"]);
  if (toolName !== undefined) approval.toolName = toolName;
  const execution = parseExecutionPlan(record(value)?.["payload"]);
  if (execution !== null) approval.execution = execution;
  const workspaceActionId = workspaceActionIdFromPayload(record(value)?.["payload"]);
  if (workspaceActionId !== undefined) approval.workspaceActionId = workspaceActionId;
  const pinnedTargetId = pinnedTargetFromPayload(record(value)?.["payload"]);
  if (pinnedTargetId !== undefined) approval.pinnedTargetId = pinnedTargetId;
  const canDecide = wireBool(value, "can_decide", "canDecide");
  if (canDecide !== undefined) approval.canDecide = canDecide;
  const payload = record(value)?.["payload"];
  const admissionOnly =
    wireBool(value, "admission_only", "admissionOnly") === true ||
    wireBool(payload, "admission_only", "admissionOnly") === true ||
    wireBool(value, "with_message", "withMessage") === false ||
    wireBool(payload, "with_message", "withMessage") === false ||
    wireStr(value, "mode", "mode") === "pre_admission" ||
    wireStr(payload, "mode", "mode") === "pre_admission";
  if (admissionOnly) approval.admissionOnly = true;
  const isReversible = wireBool(value, "is_reversible", "isReversible");
  if (isReversible !== undefined) approval.isReversible = isReversible;
  const decidedBy = wireStr(value, "decided_by", "decidedBy");
  if (decidedBy !== undefined) approval.decidedBy = decidedBy;
  const decidedAtMs = wireNum(value, "decided_at_ms", "decidedAtMs");
  if (decidedAtMs !== undefined) approval.decidedAtMs = decidedAtMs;
  const decisionReason = wireStr(value, "decision_reason", "decisionReason");
  if (decisionReason !== undefined) approval.decisionReason = decisionReason;
  const expiresAtMs = wireNum(value, "expires_at_ms", "expiresAtMs");
  if (expiresAtMs !== undefined) approval.expiresAtMs = expiresAtMs;
  const decisionMode = wireStr(value, "decision_mode", "decisionMode");
  if (decisionMode !== undefined) {
    approval.decisionMode = decisionMode === "inline" ? "inline" : "open";
  }
  const isDirect = wireBool(value, "is_direct", "isDirect");
  if (isDirect !== undefined) approval.isDirect = isDirect;
  const rootId = wireStr(value, "root_id", "rootId");
  if (rootId !== undefined) approval.rootId = rootId;
  const createdAtMs = wireNum(value, "created_at_ms", "createdAtMs");
  if (createdAtMs !== undefined) approval.createdAtMs = createdAtMs;
  const resultLine = str(record(value)?.["result"], "line")?.trim();
  if (resultLine !== undefined && resultLine !== "") approval.resultLine = resultLine;
  return approval;
}

/** 필수 칸이 두 표기 중 하나로라도 다 있는 행만 쓴다. */
export function isWireApproval(value: unknown): boolean {
  return (
    wireStr(value, "id", "id") !== undefined &&
    wireStr(value, "workspace_id", "workspaceId") !== undefined &&
    wireStr(value, "run_id", "runId") !== undefined &&
    wireStr(value, "channel_id", "channelId") !== undefined &&
    wireStr(value, "requested_by", "requestedBy") !== undefined &&
    wireStr(value, "action_type", "actionType") !== undefined &&
    wireStr(value, "status", "status") !== undefined
  );
}

/** 승인 목록 한 쪽: 행들과, 다음 쪽이 있을 때만 `nextCursor`. */
export interface ApprovalPage {
  approvals: Approval[];
  /**
   * 다음 쪽의 위치. **불투명한 값**이라 고치지도 소문자로 바꾸지도 않고 그대로
   * `cursor`로 돌려준다(위치일 뿐 권한이 아니다). `status=pending`은 쪽매김이 없어
   * 이 값이 오지 않는다.
   */
  nextCursor?: string;
}

export interface ApprovalPageQuery {
  /** 기본 `pending`. 쪽매김(`cursor`)은 `pending` 밖의 상태와 `all`에만 쓴다(서버가 400으로 막는다). */
  status?: ApprovalListStatus;
  /** 기본은 보내지 않는다 — 서버 기본(`team`)이다. */
  scope?: ApprovalScope;
  /** 이전 쪽의 `nextCursor` 그대로. */
  cursor?: string;
  /** The server clamps `limit` to 1...500. */
  limit?: number;
}

/**
 * 한 쪽을 읽는다. `status`가 첫 쿼리라 옛 호출과 URL의 앞부분이 같다. `scope`·`cursor`는
 * 줄 때만 붙고, 커서는 불투명하므로 인코딩만 한다.
 */
export async function fetchApprovalPage(
  workspaceId: string,
  query: ApprovalPageQuery = {}
): Promise<ApprovalPage> {
  const { status = "pending", scope, cursor, limit = 50 } = query;
  const params = [`status=${status}`, `limit=${limit}`];
  if (scope !== undefined) params.push(`scope=${scope}`);
  if (cursor !== undefined) params.push(`cursor=${encodeURIComponent(cursor)}`);
  const res = await request<unknown>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/approvals?${params.join("&")}`
  );
  return approvalPageFromWire(res);
}

/**
 * One approval status page as rows. The server clamps `limit` to 1...500.
 *
 * 반환형을 행 목록으로 둔 것은 호출처 대부분이 한 쪽만 읽기 때문이다. 다음 쪽이 필요하면
 * `fetchApprovalPage`를 쓴다.
 */
export async function fetchApprovals(
  workspaceId: string,
  status: ApprovalListStatus = "pending",
  limit = 50,
  options: { scope?: ApprovalScope; cursor?: string } = {}
): Promise<Approval[]> {
  return (await fetchApprovalPage(workspaceId, { status, limit, ...options })).approvals;
}

/**
 * `{approvals: [...]}` 한 페이지를 행 목록으로. 형상이 아닌 행은 조용히 버린다 —
 * 한 행이 이상하다고 나머지를 못 보여줄 이유는 없다.
 *
 * 내보내는 이유는 이 파일의 다른 디코더들과 같다: 네트워크 없이 **와이어 형상
 * 자체**를 테스트할 수 있어야 하고, 이 프로젝션은 표기가 둘이라 그 테스트가 특히
 * 필요하다.
 */
export function approvalsFromWire(value: unknown): Approval[] {
  const approvals = arrayField(value, "approvals");
  return approvals === null ? [] : approvals.filter(isWireApproval).map(toApproval);
}

/** `{approvals, nextCursor?}` 한 쪽. 빈 커서는 「다음 쪽 없음」이다(서버는 없을 때 키를 빼고 보낸다). */
export function approvalPageFromWire(value: unknown): ApprovalPage {
  const nextCursor = str(value, "nextCursor");
  return {
    approvals: approvalsFromWire(value),
    ...(nextCursor === undefined || nextCursor === "" ? {} : { nextCursor }),
  };
}

// ---- Agent runs: work projection ------------------------------------------
// GET /v1/workspaces/{ws}/channels/{ch}/agent-runs (type=work only, the server
// rejects any other value). camelCase on the wire, unlike read-state/approvals.

export type AgentRunStatus =
  | "queued"
  | "running"
  | "awaiting_approval"
  | "paused"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "timed_out";

export interface AgentRun {
  id: string;
  workspaceId: string;
  agentMemberId: string;
  channelId: string;
  triggerMessageId?: string;
  /** 이 실행을 시킨 사람(ADR-0241 D5). 옛 서버는 싣지 않는다. */
  requestedByMemberId?: string;
  status: AgentRunStatus;
  /** 서버가 남긴 종료 사유(`stayed_quiet` 등). 옛 서버 응답에는 없다. */
  endReason?: string;
  stepCount: number;
  maxSteps: number;
  /** Validated work input: `{ type, title, brief, repo?, branch? }`. */
  input?: Record<string, unknown>;
  /**
   * 에이전트가 스스로 알린 보고(`{ stages, artifacts }`, ADR-0162 증보 3 D11·D12).
   * 모양을 믿지 않는다: `agentRunReport`가 읽는다.
   */
  output?: unknown;
  /**
   * 「쓴 앱」(ADR-0113 증보 2 E8, #3946): 실행 장소가 **스스로 알린** 앱 사용. 서버가
   * 검증하지 않은 자기 보고다. 보고가 없으면(옛 서버·벤더 경로) 키 자체가 없다.
   */
  appsUsed?: AppsUsedEntry[];
  /** 이 run이 쓴 양(`AgentRunSpent`). 팀 AI 작업 run의 상세에만 있고, 다른 run·옛 서버는 키가 없다. */
  spent?: AgentRunSpent;
  startedAtMs?: number;
  finishedAtMs?: number;
  createdAtMs: number;
  updatedAtMs: number;
}

/**
 * 한 run이 쓴 양(openapi `AgentRunSpent` — ADR-0201 증보 v3 B12 #4968, `delegations`는 증보 v4 P7 #5370). 팀 AI 작업
 * run에만 서버가 싣는다. **한 run이지 한 사람이 아니다**: 요청자·멤버 칸이 없다(ADR-0147 증보 2026-10-30 D6).
 * 금액도 없다 — 단가가 있으면 화면이 토큰으로 「약 … 이상」을 계산한다.
 */
export interface AgentRunSpent {
  promptTokens: number;
  completionTokens: number;
  /** 공급자 쪽 웹 검색 횟수(원장의 `web_search_requests`). */
  webSearches: number;
  /** 토큰 일부가 oort의 어림이다(공급자가 알려 주지 않았다). 그 숫자는 어림이라고 말한다(ADR-0147 D3). */
  estimated: boolean;
  /**
   * 이 run에서 도우미가 팀 Hermes에 맡긴 횟수(지금은 0 또는 1 — 한 요청은 한 번 맡긴다). 위의 토큰·검색은 **도우미
   * 자신의 행(팀 크레딧)만**이고, Hermes 쪽은 구독이라 oort가 금액을 재지 못해 여기 섞이지 않는다(P7·P8 「Hermes
   * 1회(구독 — oort가 금액을 못 재요)」). 이 칸을 모르는 옛 서버(#5370 전)는 맡긴 적이 없으므로 0으로 읽는다.
   */
  delegations: number;
}

function spentCount(source: Record<string, unknown>, key: string): number | undefined {
  const value = source[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * run의 `spent` 하나를 읽는다. **절대 던지지 않는다**: 진행 쪽은 `runs.map(parse)`라 더해진 칸 하나가 채널 전체의
 * 진행을 비우면 안 된다. 칸이 모자라거나 모양이 다르면(음수·소수·문자열) `undefined` — 쓴 양을 말하지 않는다
 * (모르는 숫자를 지어내지 않는다). `delegations`만은 **없으면 0**이다(그 칸 전의 서버); 있는데 모양이 다르면
 * 나머지처럼 `undefined`다.
 */
export function agentRunSpentFromWire(value: unknown): AgentRunSpent | undefined {
  const source = record(value);
  if (source === null) return undefined;
  const promptTokens = spentCount(source, "promptTokens");
  const completionTokens = spentCount(source, "completionTokens");
  const webSearches = spentCount(source, "webSearches");
  const estimated = source["estimated"];
  const delegations =
    source["delegations"] === undefined ? 0 : spentCount(source, "delegations");
  if (
    promptTokens === undefined ||
    completionTokens === undefined ||
    webSearches === undefined ||
    typeof estimated !== "boolean" ||
    delegations === undefined
  ) {
    return undefined;
  }
  return { promptTokens, completionTokens, webSearches, estimated, delegations };
}

/** 「쓴 앱」 한 줄. 와이어 키는 이 셋뿐이다(본문·인자·결과·URL·토큰이 실릴 키가 없다). */
export interface AppsUsedEntry {
  pluginId: string;
  tool: string;
  calls: number;
}

const APPS_USED_MAX_ENTRIES = 16;
const APPS_USED_KEYS = new Set(["pluginId", "tool", "calls"]);
// 서버 `is_plugin_id`와 같다: `^[a-z0-9][a-z0-9._-]{2,127}$`.
const APPS_USED_PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{2,127}$/;
const APPS_USED_TOOL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const APPS_USED_MAX_CALLS = 100000;

/**
 * 서버(`routes::apps_used`)와 **같은 닫힌 규칙**으로 「쓴 앱」을 읽는다: 모양이 하나라도
 * 어긋나면(미지 키·중복 쌍·범위 밖 calls·17개) 보고 전체를 버린다. 빈 배열·없음도 null이라
 * 빈 꼬리를 만들지 않는다. 던지지 않는다.
 */
export function appsUsedFromWire(value: unknown): AppsUsedEntry[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  if (value.length > APPS_USED_MAX_ENTRIES) return null;
  const entries: AppsUsedEntry[] = [];
  const pairs = new Set<string>();
  for (const raw of value as unknown[]) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    const item = raw as Record<string, unknown>;
    if (Object.keys(item).some((key) => !APPS_USED_KEYS.has(key))) return null;
    const { pluginId, tool, calls } = item;
    if (typeof pluginId !== "string" || !APPS_USED_PLUGIN_ID.test(pluginId)) return null;
    if (typeof tool !== "string" || !APPS_USED_TOOL.test(tool)) return null;
    if (
      typeof calls !== "number" ||
      !Number.isInteger(calls) ||
      calls < 1 ||
      calls > APPS_USED_MAX_CALLS
    ) {
      return null;
    }
    const pair = `${pluginId}\u0000${tool}`;
    if (pairs.has(pair)) return null;
    pairs.add(pair);
    entries.push({ pluginId, tool, calls });
  }
  return entries;
}

const REQUESTED_APPS_MAX = 3;

/**
 * `message.props.requestedApps`(ADR-0113 증보 3 F5): 요청자가 컴포저에서 고른 공식 앱의 id들. 서버
 * (`routes::requested_apps`)는 중복 없는 3개 이하의 플러그인 id 배열만 쓴다. **모르는 모양이면 통째로 무시한다**
 * (`null`): 배열이 아니거나, 비었거나, 4개 이상이거나, 문자열이 아닌 항목·id 문법에 안 맞는 항목·중복이 하나라도
 * 있으면 서버가 쓴 값이 아니다. 던지지 않는다.
 *
 * 이 키는 **표시용 표식**이다 - 허가도 배달 판정도 아니다. 칩은 사람이 쓴 메시지에만 그린다(그 판단은 호출부).
 */
export function requestedAppsFromWire(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > REQUESTED_APPS_MAX) {
    return null;
  }
  const ids: string[] = [];
  for (const raw of value as unknown[]) {
    if (typeof raw !== "string" || !APPS_USED_PLUGIN_ID.test(raw) || ids.includes(raw)) {
      return null;
    }
    ids.push(raw);
  }
  return ids;
}

/** 메시지의 `props.requestedApps`를 읽는다. 없거나 모르는 모양이면 빈 배열. */
export function requestedAppsOfMessage(message: Pick<Message, "props">): string[] {
  return requestedAppsFromWire(message.props?.["requestedApps"]) ?? [];
}

export interface AgentRunSummary {
  id: string;
  channelId: string;
  triggerMessageId?: string;
  /** 이 실행을 시킨 사람(ADR-0241 D5). 내가 차단한 사람이면 부른 말을 가린다. 옛 서버는 싣지 않는다. */
  requestedByMemberId?: string;
  triggerSummary?: string;
  status: AgentRunStatus;
  /** 서버가 남긴 종료 사유(`stayed_quiet` 등). 옛 서버 응답에는 없다. */
  endReason?: string;
  startedAtMs?: number;
  finishedAtMs?: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface AgentRunSummaryPage {
  runs: AgentRunSummary[];
  nextCursor?: string;
}

const AGENT_RUN_STATUSES = new Set<AgentRunStatus>([
  "queued",
  "running",
  "awaiting_approval",
  "paused",
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
]);

function optionalFiniteNumber(
  source: Record<string, unknown>,
  key: string
): number | undefined {
  const value = source[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new WireShapeError();
  }
  return value;
}

function optionalString(
  source: Record<string, unknown>,
  key: string
): string | undefined {
  const value = source[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new WireShapeError();
  return value;
}

/** 실행을 시킨 사람. 가리기에만 쓰는 칸이라 모양이 틀려도 실행을 버리지 않는다. */
function requestedByOf(source: unknown): { requestedByMemberId?: string } {
  const id = str(source, "requestedByMemberId");
  return id ? { requestedByMemberId: id.toLowerCase() } : {};
}

function agentRunSummaryFromWire(value: unknown): AgentRunSummary {
  const source = record(value);
  if (source === null) throw new WireShapeError();
  const id = str(source, "id");
  const channelId = str(source, "channelId");
  const status = str(source, "status");
  const createdAtMs = num(source, "createdAtMs");
  const updatedAtMs = num(source, "updatedAtMs");
  if (
    id === undefined ||
    channelId === undefined ||
    status === undefined ||
    !AGENT_RUN_STATUSES.has(status as AgentRunStatus) ||
    createdAtMs === undefined ||
    updatedAtMs === undefined
  ) {
    throw new WireShapeError();
  }
  const endReason = optionalString(source, "endReason");
  return {
    id: id.toLowerCase(),
    channelId: channelId.toLowerCase(),
    status: status as AgentRunStatus,
    ...(endReason === undefined ? {} : { endReason }),
    createdAtMs,
    updatedAtMs,
    ...(optionalString(source, "triggerMessageId") === undefined
      ? {}
      : { triggerMessageId: optionalString(source, "triggerMessageId")?.toLowerCase() }),
    ...requestedByOf(source),
    ...(optionalString(source, "triggerSummary") === undefined
      ? {}
      : { triggerSummary: optionalString(source, "triggerSummary") }),
    ...(optionalFiniteNumber(source, "startedAtMs") === undefined
      ? {}
      : { startedAtMs: optionalFiniteNumber(source, "startedAtMs") }),
    ...(optionalFiniteNumber(source, "finishedAtMs") === undefined
      ? {}
      : { finishedAtMs: optionalFiniteNumber(source, "finishedAtMs") }),
  };
}

/** Parse the bounded MOMO-653 history page without accepting partial rows. */
export function agentRunSummaryPageFromWire(value: unknown): AgentRunSummaryPage {
  const source = responseRecord(value);
  const runs = arrayField(source, "runs");
  if (runs === null) throw new WireShapeError();
  const nextCursor = optionalString(source, "nextCursor");
  return {
    runs: runs.map(agentRunSummaryFromWire),
    ...(nextCursor === undefined ? {} : { nextCursor: nextCursor.toLowerCase() }),
  };
}

// ---- Agent runs: server-derived progress (ADR-0200 D1~D3) ------------------
// GET /v1/workspaces/{ws}/channels/{ch}/agent-runs/progress
// GET /v1/workspaces/{ws}/agent-runs/{run}/events
//
// 이 두 읽기는 클라이언트가 추정하던 것(「작업 중」·「신호 소실」)을 서버가 직접
// 답하게 한다. `AgentRunPhase`는 realtime 프레임의 `AgentPhaseWire`
// (thinking/streaming/done/error)와 **다른 어휘**다: 앞의 것은 서버가 DB 사실로
// 파생한 run 상태이고, 뒤의 것은 워커가 스트림 도중 내보내는 단계다. 두 낱말이
// 한 변수에 섞이면 「대기」를 「작업 중」으로 그리던 옛 버그가 돌아온다.

/** 서버가 파생한 run 상태. 클라이언트는 이 값을 고르지 않고 그린다. */
export type AgentRunPhase =
  | "queued"
  | "claimed"
  | "running"
  | "awaiting_approval"
  | "paused"
  | "succeeded"
  | "failed"
  | "timed_out"
  | "cancelled";

/**
 * 전달 job의 lease. `stale`은 만료됐고 아무도 다시 가져가지 않았다는 뜻이다:
 * 에이전트가 돌아올 수 있으므로 「끊김」이 아니다.
 */
export type AgentLeaseState = "live" | "stale" | "none";

/**
 * run 진행이 싣는 **승인 하나의 읽기, 보는 사람 기준** (ADR-0186 v6 R-f, #4763). 그 run이 멈춰
 * 선 승인, 없으면 가장 최근에 물은 승인이고 상태는 가리지 않는다. 채널의 상태 칩과 스레드 요약
 * 줄이 승인 카드를 손에 쥐지 않고 읽는 자리다.
 *
 * 키는 와이어 그대로 camelCase다(옛 snake 표기는 카드 props의 일이고 `parseRequestBundleSnapshot`이
 * 읽는다). **와이어보다 좁게 읽는다**: 아래 값들은 이미 판정을 거친 것이고 화면은 다시 계산하지
 * 않는다. 서버가 뜻을 바꾸는 칸을 못 채웠거나 모르는 상태 낱말을 보내면 `bundle` 자체가 없다 —
 * 곧 「이 서버는 bundle을 안 보낸다」와 같아서 칩·요약 줄은 예전처럼 `phase`로 읽는다.
 */
export interface AgentRunBundle {
  approvalId: string;
  /** 닫힌 다섯. **지금 기준**이다: 기한이 지난 대기는 서버가 이미 `expired`로 말한다. */
  status: ApprovalStatus;
  /** 서버의 판정 그대로. 모르는 낱말은 `open`. */
  decisionMode: ApprovalDecisionMode;
  /**
   * **보는 사람**이 지금 결정할 수 있는가. 대기(`pending`)가 아니면 늘 `false`다 — 서버도 그렇게
   * 보내지만 모양이 어긋난 응답이 단추를 세우지 못하게 여기서도 한 번 더 닫는다. 사람마다 다른
   * 값이라 멤버 사이에 캐시하지 않는다.
   */
  canDecide: boolean;
  /** `tool_call`, `workspace_action` … 승인된 도구 호출이 아직 도는 것과 이미 끝난 행동을 가른다. */
  actionType: string;
  /** 카드의 한 문장: 대기 중에는 물음, 끝난 뒤에는 결과. 서버가 줄 말이 없으면 없다. */
  line?: string;
  /** 대기 중에만 오는, `line`과 같은 문장(출하된 요약 줄·칩이 읽는 키). */
  intent?: string;
}

/**
 * 끝난 실행이 남긴 것(ADR-0222 증보 2026-12-22 K6, #8072). `messageId` 말고는 모두 **에이전트가
 * 스스로 보고한 값**이고 서버는 사실인지 확인하지 않는다: 화면은 「에이전트 보고」 꼬리표와 함께 그린다.
 * 작업 화면의 같은 실행(`SharedWorkSession`)과 값이 같다.
 */
export interface AgentRunResult {
  agentReported?: AgentReportedResult;
  /** `https://` 주소만. 링크로 그리기 전에 화면이 모양을 한 번 더 확인한다(`prFacts`). */
  prUrl?: string;
  /** 일반 텍스트로만 그린다. */
  branch?: string;
  /** 이 실행의 마지막 답 글. 내가 읽을 수 있는 글일 때만 온다. */
  messageId?: string;
}

export interface AgentRunProgress {
  id: string;
  channelId: string;
  agentMemberId: string;
  triggerMessageId?: string;
  /** 이 실행을 시킨 사람(ADR-0241 D5). 옛 서버는 싣지 않는다. */
  requestedByMemberId?: string;
  triggerSummary?: string;
  status: AgentRunStatus;
  phase: AgentRunPhase;
  leaseState: AgentLeaseState;
  stepCount: number;
  claimedAtMs?: number;
  latestStage?: string;
  lastEventAtMs?: number;
  approvalId?: string;
  approvalExpiresAtMs?: number;
  /** 서버가 이 run의 승인 하나를 보는 사람 기준으로 읽어 준 것. 옛 서버·승인 없는 run은 없다. */
  bundle?: AgentRunBundle;
  /** 이 run이 쓴 양(`AgentRunSpent`, 팀 AI 작업 run만). 다른 run·옛 서버·모양이 다른 값은 없다. */
  spent?: AgentRunSpent;
  /** 서버가 쓴 닫힌 코드(`approval_expired` …). 모르는 코드도 그대로 온다. */
  endReason?: string;
  /** 1 = 다음에 가져갈 순서. 아직 아무도 가져가지 않은 run에만 있다. */
  queuePosition?: number;
  /** 에이전트 큐에서 내 앞에 있는 가져가지 않은 run 수(모든 채널). */
  aheadTotal?: number;
  /** 그중 내가 멤버인 채널의 것. 다른 채널의 것은 숫자로만 센다. */
  ahead: { runId: string; channelId: string }[];
  /**
   * 아무도 안 가져간 부름이 아직 기다리는 까닭의 짐작(ADR-0162 증보 22 WK9). 부를 때만 오는 비서의 부름에, 그 연결을 관리하는 사람에게만
   * 온다. 서버도 모르는 일이라 화면은 「~ 수 있어요」로만 말하고(`waitingReasonText`), 모르는 값은 말하지 않는다.
   */
  waitingReason?: string;
  /**
   * 이 부름을 지금 다시 알릴 수 있는가(ADR-0162 증보 27, #8092). 누를 수 있는 사람(부른 본인 · 연결을 관리하는 사람)인지는 **서버가 이미
   * 정했다**: 화면은 역할을 다시 따지지 않는다. `recallAtMs`는 그때부터 된다는 뜻이고 둘은 함께 있지 않다. 둘 다 없으면 단추가 없다.
   */
  canRecall?: true;
  recallAtMs?: number;
  /**
   * 부른 비서가 지금 자고 있는가(#8092). 깨울 길도 없고 최근에 살피지도 않았다는 **서버의 판정**이고, 화면은 초를 세지 않는다. 부른 사람과 그 연결을
   * 관리하는 사람에게만 온다. `asleepAtMs`는 그때 한 번 다시 물어보라는 뜻이며 둘은 함께 있지 않다. 둘 다 없으면 자고 있다고 말하지 않는다.
   */
  asleep?: true;
  asleepAtMs?: number;
  /**
   * 내 차례가 오기 전에 끝나야 하는 일의 수(ADR-0245 CQ7). 우리 워커의 줄에서 기다리는 실행을 **부탁한 본인에게만** 온다. 0은 바로
   * 다음이다. 번호표가 아니라 어림이라 늘 수도 있고, 다시 하기를 기다리는 동안에는 없다.
   */
  turnsAhead?: number;
  /** 멤버의 개인 연결이 하는 실행에만 있다: 부른 사람이 그 연결의 주인인가 동료인가. */
  invokerRelation?: "owner" | "teammate";
  /**
   * 우리 워커의 줄에서 기다리는 실행인가, 그렇다면 내가 부탁한 것인가. **서버가 보낸 값이 아니다**: 진행을 읽는 쪽이
   * `markOurRuns`로 단다(`features/agents/ourRuns`).
   */
  ours?: "mine" | "other";
  /**
   * 가장 최근 계획의 끝난 걸음 수와 전체 걸음 수. 늘 둘이 함께 있거나 함께 없다(계획이 없거나 비운
   * 실행 · 옛 서버). 걸음의 글은 여기 없고 원장(`include=activity`)에서만 읽는다.
   */
  planDone?: number;
  planTotal?: number;
  /** 끝난 실행에만 있다. 남긴 것이 없으면 빈 객체다. 옛 서버는 칸이 없다. */
  result?: AgentRunResult;
  /** 이 실행에 업무가 있는가. 옛 서버는 칸이 없다(모름). */
  hasWorkItem?: boolean;
  /** 그 업무의 번호. 내가 볼 수 없는 업무면 `hasWorkItem`만 참이고 번호가 없다. */
  workItemNumber?: number;
  startedAtMs?: number;
  finishedAtMs?: number;
  createdAtMs: number;
  updatedAtMs: number;
  /**
   * 부른 사람이 없는 시스템 작업(환영 run, ADR-0181)인가. **서버가 보낸 값이 아니다.**
   * 진행 읽기에는 환영 표지(`welcome_kind`)가 없고 ADR-0200 증보 3 E6은 새 필드를 만들지
   * 않았다. 그래서 와이어 경계(`agentRunProgressFromWire`)가 「트리거 메시지도 사람이 쓴
   * 작업 제목도 없다」로 가른다. 서버의 트리거는 넷이고(멘션·스레드 답글은 메시지 id,
   * 작업은 필수 제목, 환영만 둘 다 없다) 그 밖의 모양은 만들지 않는다 — 사람이 부른 run이
   * 둘 다 없이 오는 길은 없다(`RunTrigger::trigger_message_id`, `validated_work_input`의
   * `required_string`, `trigger_summary`; 시험 「서버가 만드는 네 트리거의 와이어 모양」).
   * 서버가 새 트리거를 더하면 이 판별을 서버의 명시 표지로 바꾼다(#4442).
   */
  system?: true;
}

const AGENT_RUN_PHASES = new Set<AgentRunPhase>([
  "queued",
  "claimed",
  "running",
  "awaiting_approval",
  "paused",
  "succeeded",
  "failed",
  "timed_out",
  "cancelled",
]);

const AGENT_LEASE_STATES = new Set<AgentLeaseState>(["live", "stale", "none"]);

function optionalPositiveInt(
  source: Record<string, unknown>,
  key: string
): number | undefined {
  const value = optionalFiniteNumber(source, key);
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 0) throw new WireShapeError();
  return value;
}

const APPROVAL_STATUSES = new Set<ApprovalStatus>([
  "pending",
  "approved",
  "rejected",
  "expired",
  "cancelled",
]);

/**
 * run 진행 `bundle` 하나. **절대 던지지 않는다**: 쪽은 `runs.map(parse)`이고 더해진 칸 하나가
 * 채널 전체의 진행을 비우면 안 된다.
 *
 * 두 갈래로 읽는다. **뜻을 바꾸는 칸**(`approvalId`·`status`·`actionType`)이 모자라거나 모르는
 * 상태면 `undefined`(= bundle 없음)다: 모르는 상태를 닫힌 다섯 중 하나로 우기지 않고, `actionType`
 * 없이는 승인된 도구 호출이 아직 도는지 이미 끝났는지 가를 수 없다. 칩·요약 줄은 그때 예전처럼
 * `phase`로 읽는다. **권한만 줄이는 칸**(`decisionMode`·`canDecide`)이 없거나 모르는 값이면 제한
 * 쪽(`open`·`false`)으로 읽는다 — 모르는 서버가 단추를 더 세우게 하지 않는다.
 */
function agentRunBundleFromWire(value: unknown): AgentRunBundle | undefined {
  if (record(value) === null) return undefined;
  const approvalId = str(value, "approvalId");
  const status = str(value, "status");
  const actionType = str(value, "actionType");
  if (
    approvalId === undefined ||
    approvalId === "" ||
    status === undefined ||
    !APPROVAL_STATUSES.has(status as ApprovalStatus) ||
    actionType === undefined
  ) {
    return undefined;
  }
  const line = str(value, "line")?.trim();
  const intent = str(value, "intent")?.trim();
  return {
    approvalId: approvalId.toLowerCase(),
    status: status as ApprovalStatus,
    decisionMode: str(value, "decisionMode") === "inline" ? "inline" : "open",
    canDecide: status === "pending" && bool(value, "canDecide") === true,
    actionType,
    ...(line === undefined || line === "" ? {} : { line }),
    ...(intent === undefined || intent === "" ? {} : { intent }),
  };
}

/**
 * 계획 수 두 칸. **절대 던지지 않는다**(`agentRunBundleFromWire`와 같은 까닭). 둘 가운데 하나가
 * 없거나 어긋나면 둘 다 없다: 「3/?」는 그릴 수 없다.
 */
function planCountsFromWire(
  source: Record<string, unknown>
): Pick<AgentRunProgress, "planDone" | "planTotal"> {
  const { planDone, planTotal } = source;
  return typeof planDone === "number" &&
    typeof planTotal === "number" &&
    Number.isInteger(planDone) &&
    Number.isInteger(planTotal) &&
    planDone >= 0 &&
    planTotal >= 1 &&
    planDone <= planTotal
    ? { planDone, planTotal }
    : {};
}

/** 「다시 부르기」 두 칸. 던지지 않는다: 모양이 다르면 없는 것이고, 둘이 함께 오면 지금 되는 쪽이다. */
function recallFromWire(
  source: Record<string, unknown>
): Pick<AgentRunProgress, "canRecall" | "recallAtMs"> {
  if (source.canRecall === true) return { canRecall: true };
  const recallAtMs = nonNegativeInteger(num(source, "recallAtMs"));
  return recallAtMs === undefined ? {} : { recallAtMs };
}

/** 「자고 있어요」 두 칸. `recallFromWire`와 같은 규칙이다. */
function asleepFromWire(
  source: Record<string, unknown>
): Pick<AgentRunProgress, "asleep" | "asleepAtMs"> {
  if (source.asleep === true) return { asleep: true };
  const asleepAtMs = nonNegativeInteger(num(source, "asleepAtMs"));
  return asleepAtMs === undefined ? {} : { asleepAtMs };
}

/** 끝난 실행의 결과. 던지지 않는다: 어긋난 칸은 그 칸만 비운다. */
function agentRunResultFromWire(value: unknown): AgentRunResult | undefined {
  const source = record(value);
  if (source === null) return undefined;
  const agentReported = agentReportedFromWire(source.agentReported);
  const prUrl = str(source, "prUrl");
  const branch = str(source, "branch");
  const messageId = str(source, "messageId");
  return {
    ...(agentReported === null ? {} : { agentReported }),
    ...(prUrl?.startsWith("https://") ? { prUrl } : {}),
    ...(branch ? { branch } : {}),
    ...(messageId ? { messageId: messageId.toLowerCase() } : {}),
  };
}

export function agentRunProgressFromWire(value: unknown): AgentRunProgress {
  const source = record(value);
  if (source === null) throw new WireShapeError();
  const id = str(source, "id");
  const channelId = str(source, "channelId");
  const agentMemberId = str(source, "agentMemberId");
  const status = str(source, "status");
  const phase = str(source, "phase");
  const leaseState = str(source, "leaseState");
  const stepCount = num(source, "stepCount");
  const createdAtMs = num(source, "createdAtMs");
  const updatedAtMs = num(source, "updatedAtMs");
  if (
    id === undefined ||
    channelId === undefined ||
    agentMemberId === undefined ||
    status === undefined ||
    !AGENT_RUN_STATUSES.has(status as AgentRunStatus) ||
    phase === undefined ||
    !AGENT_RUN_PHASES.has(phase as AgentRunPhase) ||
    leaseState === undefined ||
    !AGENT_LEASE_STATES.has(leaseState as AgentLeaseState) ||
    stepCount === undefined ||
    createdAtMs === undefined ||
    updatedAtMs === undefined
  ) {
    throw new WireShapeError();
  }
  const aheadRaw = source.ahead;
  if (aheadRaw !== undefined && aheadRaw !== null && !Array.isArray(aheadRaw)) {
    throw new WireShapeError();
  }
  const ahead = (aheadRaw ?? []).map((entry: unknown) => {
    const row = record(entry);
    const runId = row === null ? undefined : str(row, "runId");
    const aheadChannel = row === null ? undefined : str(row, "channelId");
    if (runId === undefined || aheadChannel === undefined) {
      throw new WireShapeError();
    }
    return { runId: runId.toLowerCase(), channelId: aheadChannel.toLowerCase() };
  });
  const triggerMessageId = optionalString(source, "triggerMessageId");
  const triggerSummary = optionalString(source, "triggerSummary");
  const claimedAtMs = optionalFiniteNumber(source, "claimedAtMs");
  const latestStage = optionalString(source, "latestStage");
  const lastEventAtMs = optionalFiniteNumber(source, "lastEventAtMs");
  const approvalId = optionalString(source, "approvalId");
  const approvalExpiresAtMs = optionalFiniteNumber(source, "approvalExpiresAtMs");
  const bundle = agentRunBundleFromWire(source.bundle);
  const spent = agentRunSpentFromWire(source.spent);
  const result = agentRunResultFromWire(source.result);
  const endReason = optionalString(source, "endReason");
  const queuePosition = optionalPositiveInt(source, "queuePosition");
  const aheadTotal = optionalPositiveInt(source, "aheadTotal");
  // 던지지 않는다: 더해진 칸 하나가 채널 전체의 진행을 비우면 안 된다(`agentRunBundleFromWire`와 같은 까닭).
  const turnsAhead = nonNegativeInteger(num(source, "turnsAhead"));
  const invokerRelation = str(source, "invokerRelation");
  const waitingReason = str(source, "waitingReason");
  const startedAtMs = optionalFiniteNumber(source, "startedAtMs");
  const finishedAtMs = optionalFiniteNumber(source, "finishedAtMs");
  // 「부른 사람이 없다」: 메시지도, 사람이 쓴 작업 제목·멘션 발췌도 없다(`AgentRunProgress.system`).
  // 비었는지는 **글자 그대로** 본다(`=== ""`). 서버가 이미 다듬어(Rust `trim()`) 보내고 빈 것은
  // 싣지 않는다(`trigger_summary`) — 여기서 JS `trim()`으로 한 번 더 다듬으면 서버는 제목으로 센
  // 글자(U+FEFF만 있는 제목)를 우리는 「제목 없음」으로 읽어, 사람이 부른 작업이 홈 카드에서
  // 사라진다. 의심스러우면 숨기지 않는 쪽으로 틀린다(#4285 planner 결정 1).
  const system =
    (triggerMessageId === undefined || triggerMessageId === "") &&
    (triggerSummary === undefined || triggerSummary === "");
  return {
    id: id.toLowerCase(),
    channelId: channelId.toLowerCase(),
    agentMemberId: agentMemberId.toLowerCase(),
    status: status as AgentRunStatus,
    phase: phase as AgentRunPhase,
    leaseState: leaseState as AgentLeaseState,
    stepCount,
    ahead,
    createdAtMs,
    updatedAtMs,
    ...(system ? { system: true as const } : {}),
    ...(triggerMessageId === undefined
      ? {}
      : { triggerMessageId: triggerMessageId.toLowerCase() }),
    ...requestedByOf(source),
    ...(triggerSummary === undefined ? {} : { triggerSummary }),
    ...(claimedAtMs === undefined ? {} : { claimedAtMs }),
    ...(latestStage === undefined ? {} : { latestStage }),
    ...(lastEventAtMs === undefined ? {} : { lastEventAtMs }),
    ...(approvalId === undefined ? {} : { approvalId: approvalId.toLowerCase() }),
    ...(approvalExpiresAtMs === undefined ? {} : { approvalExpiresAtMs }),
    ...(bundle === undefined ? {} : { bundle }),
    ...(spent === undefined ? {} : { spent }),
    ...(endReason === undefined ? {} : { endReason }),
    ...(queuePosition === undefined ? {} : { queuePosition }),
    ...(aheadTotal === undefined ? {} : { aheadTotal }),
    ...(turnsAhead === undefined ? {} : { turnsAhead }),
    ...(invokerRelation === "owner" || invokerRelation === "teammate" ? { invokerRelation } : {}),
    ...(waitingReason && { waitingReason }),
    ...recallFromWire(source),
    ...asleepFromWire(source),
    ...planCountsFromWire(source),
    ...(result === undefined ? {} : { result }),
    ...runWorkItemFromWire(source),
    ...(startedAtMs === undefined ? {} : { startedAtMs }),
    ...(finishedAtMs === undefined ? {} : { finishedAtMs }),
  };
}

export function agentRunProgressPageFromWire(value: unknown): AgentRunProgress[] {
  const source = responseRecord(value);
  const runs = arrayField(source, "runs");
  if (runs === null) throw new WireShapeError();
  return runs.map(agentRunProgressFromWire);
}

/**
 * 원장 행의 닫힌 어휘(openapi `AgentRunEvent.kind`). `doorbell_rung`은
 * `?include=doorbell`로, `tool_call`은 `?include=tools`로, `activity`·`plan`은
 * `?include=activity`로 읽을 때만 온다(ADR-0200 증보 2026-10-14 #3824, 증보 2026-10-15 T4 #4654,
 * 증보 7 7-7 #4657).
 */
export type AgentRunLedgerKnownKind =
  | "queued"
  | "claimed"
  | "started"
  | "stage"
  | "paused"
  | "resumed"
  | "approval_requested"
  | "approval_decided"
  | "succeeded"
  | "failed"
  | "timed_out"
  | "cancelled"
  | "doorbell_rung"
  | "tool_call"
  | "activity"
  | "plan";

/**
 * 이 클라이언트가 아는 종류, 그리고 모르는 종류 하나(`unknown`). 서버는 클라이언트보다
 * 먼저 새 종류를 싣는다(#3830 `doorbell_rung`, ADR-0200 증보 2026-10-15 `tool_call`).
 * 모르는 행 하나 때문에 원장 전체를 버리면 사람은 기록이 통째로 사라진 화면을 본다.
 */
export type AgentRunLedgerKind = AgentRunLedgerKnownKind | "unknown";

const AGENT_RUN_LEDGER_KINDS = new Set<AgentRunLedgerKnownKind>([
  "queued",
  "claimed",
  "started",
  "stage",
  "paused",
  "resumed",
  "approval_requested",
  "approval_decided",
  "succeeded",
  "failed",
  "timed_out",
  "cancelled",
  "doorbell_rung",
  "tool_call",
  "activity",
  "plan",
]);

/**
 * 에이전트가 보고한 활동 하나의 최신 상태(ADR-0200 증보 7 7-7, openapi `AgentRunActivity`).
 * 서버는 `?include=activity`일 때만 싣는다. **에이전트 자기 보고**이고 신뢰하지 않는 일반
 * 텍스트다: 그릴 때는 항상 「에이전트 보고」 꼬리표와 함께, 이스케이프해서, 서버가 잰 줄
 * (`tool_call`·`claimed`)과 한 칸에 섞지 않는다. `kind`·`status`는 서버의 닫힌 낱말이지만
 * 클라이언트보다 서버가 먼저 낱말을 늘릴 수 있어 `string`으로 둔다(닫힌 목록과 모르는 낱말
 * 처리는 UXUI 슬라이스 7-S4의 몫이다).
 */
export interface AgentRunActivity {
  /** 에이전트가 붙인 뜻 없는 번호 이름(`a1`). 글자는 `A-Za-z0-9_-`뿐, 1~32자. */
  id: string;
  /** `run`·`edit`·`read`·`search`·`web`·`other`·`delegate`. */
  kind: string;
  /** 일의 이름(1~40자). 없으면 화면이 종류 낱말을 쓴다. */
  label?: string;
  /** `in_progress`·`completed`·`failed`. 끝난 run의 `in_progress`는 진행 중으로 그리지 않는다. */
  status: string;
  /** 그 항목이 묶은 일의 수(1~100000). */
  n: number;
  /** 그 id의 첫 보고 시각. 행의 `createdAtMs`는 마지막 갱신 시각이다. */
  startedAtMs: number;
}

/** 에이전트가 보고한 계획의 한 단계(openapi `AgentRunPlanStep`). 에이전트 자기 보고다. */
export interface AgentRunPlanStep {
  /** 단계 이름(1~60자). */
  text: string;
  /** `pending`·`in_progress`·`completed`. */
  status: string;
}

/** 종류별로 끝난 활동의 단위 합(openapi `AgentRunActivityTally`). 에이전트의 자기 보고 합이다. */
export interface AgentRunActivityTally {
  kind: string;
  completed: number;
  failed: number;
}

export interface AgentRunLedgerEvent {
  /** 읽는 순간의 1-기반 순번. 키로 쓰지 않는다(200행 상한이 오래된 stage를 지운다). */
  ordinal: number;
  kind: AgentRunLedgerKind;
  /** `kind === "unknown"`일 때 서버가 보낸 낱말 그대로. 화면에 내지 않는다(진단용). */
  rawKind?: string;
  /** 에이전트가 보고한 단계 표식(≤80자). 신뢰하지 않는 일반 텍스트. `stage`에만 있다. */
  stage?: string;
  /** 서버가 쓴 닫힌 코드(`approved`, `approval_expired` …). */
  code?: string;
  approvalId?: string;
  actorMemberId?: string;
  /**
   * `tool_call` 행에만(`?include=tools`, ADR-0200 증보 2026-10-15 T1): 서버가 기록한 oort 도구 이름.
   * 닫힌 모양(`^oort_[a-z_]{1,40}$`)이 아니면 싣지 않는다. 인자·결과 본문은 서버가 애초에 안 준다.
   * 결과는 `code`(`ok` 또는 닫힌 실패 코드)에 있다.
   */
  tool?: string;
  /** `tool_call` 행에만: 서버가 자기 시계로 잰 처리 시간(ms, 0~600000). 범위 밖이면 싣지 않는다. */
  durationMs?: number;
  /**
   * `activity` 행에만, 서버가 `?include=activity`일 때만 싣는다(ADR-0200 증보 7 7-7). id별 최신
   * 상태 하나다. **에이전트 자기 보고**라 믿지 않는 일반 텍스트다. 모양이 틀린 `activity` 칸은 그 행을
   * `unknown`으로 내리고 원장 전체를 거부하지 않는다.
   */
  activity?: AgentRunActivity;
  /**
   * `plan` 행에만(같은 조건): 최신 계획 전체. 빈 배열은 에이전트가 비웠다는 뜻이다. 한 단계라도 모양이
   * 틀리면 그 행을 `unknown`으로 내린다: 일부만 남기면 「4단계 중 2단계」의 4가 조용히 줄어든다.
   */
  plan?: AgentRunPlanStep[];
  createdAtMs: number;
}

/**
 * 한 도구의 이 run 합계(openapi `AgentRunToolTally`, ADR-0200 증보 2026-10-15 T3). 행 상한(100)을
 * 넘은 호출까지 모두 센 값이다. `ok`+`error`가 그 도구의 호출 수다.
 */
export interface AgentRunToolTally {
  /** 닫힌 oort 도구 이름(`^oort_[a-z_]{1,40}$`). */
  tool: string;
  ok: number;
  error: number;
  durationMsSum: number;
}

export interface AgentRunLedger {
  runId: string;
  events: AgentRunLedgerEvent[];
  /**
   * `?include=tools`에 **답한** 서버만 싣는다(빈 배열은 「물었고 호출이 없다」). 없으면 이 서버는
   * `tools`를 모른다(구 서버·400으로 물러선 읽기): 호출이 0번이라는 뜻이 아니다. 모양이 틀린
   * 합계도 「없음」으로 읽는다 — 파서는 전체를 거부하지 않는다.
   */
  toolTally?: AgentRunToolTally[];
  /** `include=tools`일 때만: 호출이 `tool_call` 100행 상한 너머까지 세어졌다(합계가 행보다 많다). */
  toolCallRowsCapped?: boolean;
  /**
   * `?include=activity`에 **답한** 서버만 싣는다(빈 배열은 「물었고 끝난 활동이 없다」). 없으면 이 서버는
   * `activity`를 모른다(구 서버·400으로 물러선 읽기): 보고가 없다는 뜻이 아니다. `toolTally`와 같은
   * 규칙으로 모양이 틀린 합계는 「없음」으로 읽고 원장을 거부하지 않는다. **에이전트의 자기 보고 합**이다.
   */
  activityTally?: AgentRunActivityTally[];
  /** `?include=activity`일 때만: 합계가 보이는 끝난 활동보다 커서 일부는 합계로만 남았다. */
  activityRowsTrimmed?: boolean;
}

/** 서버가 `tool`에 쓰는 닫힌 모양(openapi `AgentRunEvent.tool`, migration CHECK와 같다). */
const OORT_TOOL_NAME = /^oort_[a-z_]{1,40}$/;

/** 서버가 잰 처리 시간의 천장(openapi `AgentRunEvent.durationMs`). */
const MAX_TOOL_DURATION_MS = 600_000;

function nonNegativeInteger(value: number | undefined): number | undefined {
  return value !== undefined && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/**
 * `toolTally`는 배열이고 모든 칸이 닫힌 모양일 때만 읽는다. 하나라도 틀리면 **전체를 없음으로** 둔다:
 * 일부만 남기면 합계가 조용히 줄어든다. 던지지 않는 이유는 합계가 덤이어서다 — 합계 때문에
 * 같은 응답의 수명주기 줄까지 잃지 않는다.
 */
function toolTallyFromWire(value: unknown): AgentRunToolTally[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const tally: AgentRunToolTally[] = [];
  for (const entry of value) {
    const tool = str(entry, "tool");
    const ok = nonNegativeInteger(num(entry, "ok"));
    const error = nonNegativeInteger(num(entry, "error"));
    const durationMsSum = nonNegativeInteger(num(entry, "durationMsSum"));
    if (
      tool === undefined ||
      !OORT_TOOL_NAME.test(tool) ||
      ok === undefined ||
      error === undefined ||
      durationMsSum === undefined
    ) {
      return undefined;
    }
    tally.push({ tool, ok, error, durationMsSum });
  }
  return tally;
}

/** 활동 식별자의 닫힌 모양(openapi `AgentRunActivity.id`). */
const ACTIVITY_ID = /^[A-Za-z0-9_-]{1,32}$/;

/** 한 활동이 묶는 일의 수 천장(openapi `AgentRunActivity.n`, `toolCounts`와 같은 값). */
const MAX_ACTIVITY_N = 100_000;

/**
 * `activity` 행의 본문. 식별자·종류·상태·시작 시각 중 하나라도 없거나 틀리면 undefined(그 행은 모르는
 * 종류가 된다). `n`이 틀리면 「보고하지 않음」의 1이다: 서버는 항상 1 이상을 쓰므로 틀린 값은 서버가 앞서
 * 간 것이고, 거기서 큰 수를 짓지 않는다. 종류·상태는 닫힌 낱말이지만 서버가 먼저 늘릴 수 있어 문자열로 둔다.
 */
function activityFromWire(value: unknown): AgentRunActivity | undefined {
  const id = str(value, "id");
  const kind = str(value, "kind");
  const status = str(value, "status");
  const startedAtMs = num(value, "startedAtMs");
  if (
    id === undefined ||
    !ACTIVITY_ID.test(id) ||
    kind === undefined ||
    kind === "" ||
    status === undefined ||
    status === "" ||
    startedAtMs === undefined
  ) {
    return undefined;
  }
  const label = str(value, "label");
  const n = num(value, "n");
  return {
    id,
    kind,
    status,
    startedAtMs,
    n: n !== undefined && Number.isInteger(n) && n >= 1 && n <= MAX_ACTIVITY_N ? n : 1,
    ...(label === undefined || label.trim() === "" ? {} : { label }),
  };
}

/** `plan` 행의 본문. 배열이고 모든 단계가 글과 상태를 가질 때만 읽는다(`[]`는 비웠다는 뜻으로 읽는다). */
function planFromWire(value: unknown): AgentRunPlanStep[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const steps: AgentRunPlanStep[] = [];
  for (const entry of value) {
    const text = str(entry, "text");
    const status = str(entry, "status");
    if (text === undefined || text.trim() === "" || status === undefined || status === "") {
      return undefined;
    }
    steps.push({ text, status });
  }
  return steps;
}

/** `toolTallyFromWire`와 같은 규칙: 하나라도 틀리면 전체를 없음으로(일부만 남기면 합계가 조용히 줄어든다). */
function activityTallyFromWire(value: unknown): AgentRunActivityTally[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const tally: AgentRunActivityTally[] = [];
  for (const entry of value) {
    const kind = str(entry, "kind");
    const completed = nonNegativeInteger(num(entry, "completed"));
    const failed = nonNegativeInteger(num(entry, "failed"));
    if (kind === undefined || kind === "" || completed === undefined || failed === undefined) {
      return undefined;
    }
    tally.push({ kind, completed, failed });
  }
  return tally;
}

export function agentRunLedgerFromWire(value: unknown): AgentRunLedger {
  const source = responseRecord(value);
  const runId = str(source, "runId");
  const events = arrayField(source, "events");
  if (runId === undefined || events === null) throw new WireShapeError();
  const toolTally = toolTallyFromWire(record(source)?.toolTally);
  const toolCallRowsCapped = toolTally === undefined ? undefined : bool(source, "toolCallRowsCapped");
  const activityTally = activityTallyFromWire(record(source)?.activityTally);
  const activityRowsTrimmed =
    activityTally === undefined ? undefined : bool(source, "activityRowsTrimmed");
  return {
    runId: runId.toLowerCase(),
    ...(toolTally === undefined ? {} : { toolTally }),
    ...(toolCallRowsCapped === undefined ? {} : { toolCallRowsCapped }),
    ...(activityTally === undefined ? {} : { activityTally }),
    ...(activityRowsTrimmed === undefined ? {} : { activityRowsTrimmed }),
    events: events.map((entry) => {
      const row = record(entry);
      if (row === null) throw new WireShapeError();
      const ordinal = num(row, "ordinal");
      const kind = str(row, "kind");
      const createdAtMs = num(row, "createdAtMs");
      if (ordinal === undefined || kind === undefined || createdAtMs === undefined) {
        throw new WireShapeError();
      }
      // 모르는 종류는 원장을 거부하지 않고 `unknown` 한 줄로 남긴다(#3824). 행의
      // 모양(순번·시각) 자체가 틀린 것은 여전히 거부한다.
      // `activity`·`plan`은 자기 종류의 행에만 본문이 있다. 본문이 틀린 행은 모르는 종류로 내리고
      // 원장은 그대로 읽는다(위 `unknown`과 같은 이유: 행 하나 때문에 기록이 통째로 사라지지 않게).
      const activity = kind === "activity" ? activityFromWire(row.activity) : undefined;
      const plan = kind === "plan" ? planFromWire(row.plan) : undefined;
      const known =
        AGENT_RUN_LEDGER_KINDS.has(kind as AgentRunLedgerKnownKind) &&
        !(kind === "activity" && activity === undefined) &&
        !(kind === "plan" && plan === undefined);
      const stage = optionalString(row, "stage");
      const code = optionalString(row, "code");
      const approvalId = optionalString(row, "approvalId");
      const actorMemberId = optionalString(row, "actorMemberId");
      // `tool`·`durationMs`는 `tool_call` 행의 열이다. 다른 종류 행에 실려 와도 읽지 않는다.
      const rawTool = kind === "tool_call" ? optionalString(row, "tool") : undefined;
      const tool = rawTool !== undefined && OORT_TOOL_NAME.test(rawTool) ? rawTool : undefined;
      const rawDuration = kind === "tool_call" ? nonNegativeInteger(num(row, "durationMs")) : undefined;
      const durationMs =
        rawDuration !== undefined && rawDuration <= MAX_TOOL_DURATION_MS ? rawDuration : undefined;
      return {
        ordinal,
        kind: known ? (kind as AgentRunLedgerKnownKind) : "unknown",
        ...(known ? {} : { rawKind: kind }),
        createdAtMs,
        ...(stage === undefined ? {} : { stage }),
        ...(code === undefined ? {} : { code }),
        ...(tool === undefined ? {} : { tool }),
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(activity === undefined ? {} : { activity }),
        ...(plan === undefined ? {} : { plan }),
        ...(approvalId === undefined ? {} : { approvalId: approvalId.toLowerCase() }),
        ...(actorMemberId === undefined
          ? {}
          : { actorMemberId: actorMemberId.toLowerCase() }),
      };
    }),
  };
}

/**
 * 이 채널의 hosted 에이전트 run들의 서버 판정(ADR-0200 D1·D3). 구 서버에는 이
 * 경로가 없고 404/405/501로 답한다 — 호출자는 `serverSaysAbsent`로 접는다.
 *
 * `include=waiting`(ADR-0245 CQ7)은 우리 워커의 줄에서 아직 시작하지 않은 실행을 더한다. 시작하면 이 목록에서 빠진다. 이 인자를 모르는
 * 옛 서버는 무시하고 예전 답을 준다.
 */
export async function fetchAgentRunProgress(
  workspaceId: string,
  channelId: string,
  options: { state?: "active" | "all"; limit?: number } = {}
): Promise<AgentRunProgress[]> {
  const query = new URLSearchParams({
    state: options.state ?? "all",
    limit: String(options.limit ?? 50),
    include: "waiting",
  });
  return agentRunProgressPageFromWire(
    await request<unknown>(
      `/v1/workspaces/${encodeURIComponent(
        workspaceId.toLowerCase()
      )}/channels/${encodeURIComponent(
        channelId.toLowerCase()
      )}/agent-runs/progress?${query.toString()}`
    )
  );
}

// ---- Agent runs: 「지금 실행 중」 (ADR-0200 증보 2026-10-15 R1, #3847) ----------
// GET /v1/workspaces/{ws}/agent-runs?state=active&limit=&cursor=
//
// 내가 멤버인 채널의 안 끝난 run 전부(queued·claimed·running·awaiting_approval·paused), 새것부터.
// 행 모양은 채널 진행 읽기와 같다(`agentRunProgressFromWire`). 채널 진행 읽기와 다른 점은 **에이전트
// 종류를 가리지 않는다**는 것이다: 관리형·BYOA·gateway(Hermes) run도 나온다. 채널 멤버 패널이 이 읽기를
// 채널로 걸러 쓴다(#5686).
//
// 응답의 `agents[]`(에이전트별 수, 그중 `activeTotal`은 **워크스페이스 전체** 수)는 여기서 읽지 않는다.
// 지금 부르는 쪽(채널 멤버 패널)은 다른 채널의 수를 보이면 안 되므로, 읽지 않는 것이 가장 단단한 막음이다.
// 수가 필요한 화면이 생기면 그 화면의 결정(ADR-0194 D5·ADR-0202 D5)과 함께 더한다.

/** 「지금 실행 중」 한 쪽. */
export interface AgentRunActivePage {
  runs: AgentRunProgress[];
  nextCursor?: string;
}

/** 서버의 한 쪽 상한(`ACTIVE_RUN_PAGE_MAX`). 이보다 크게 물어도 서버가 이 값으로 자른다. */
export const ACTIVE_RUN_PAGE_LIMIT = 100;

export function agentRunActivePageFromWire(value: unknown): AgentRunActivePage {
  const source = responseRecord(value);
  const runs = arrayField(source, "runs");
  if (runs === null) throw new WireShapeError();
  const nextCursor = optionalString(source, "nextCursor");
  return {
    runs: runs.map(agentRunProgressFromWire),
    ...(nextCursor === undefined || nextCursor === ""
      ? {}
      : { nextCursor: nextCursor.toLowerCase() }),
  };
}

/** 「지금 실행 중」 한 쪽을 읽는다. 구 서버는 404/405/501 — 호출자는 `serverSaysAbsent`로 접는다. */
export async function fetchActiveAgentRuns(
  workspaceId: string,
  options: { limit?: number; cursor?: string; scope?: "team" | "mine" } = {}
): Promise<AgentRunActivePage> {
  const query = new URLSearchParams({
    state: "active",
    limit: String(options.limit ?? ACTIVE_RUN_PAGE_LIMIT),
    include: "waiting",
  });
  if (options.scope !== undefined) query.set("scope", options.scope);
  if (options.cursor !== undefined) query.set("cursor", options.cursor);
  return agentRunActivePageFromWire(
    await request<unknown>(
      `/v1/workspaces/${encodeURIComponent(
        workspaceId.toLowerCase()
      )}/agent-runs?${query.toString()}`
    )
  );
}

/**
 * 「지금 실행 중」을 쪽 상한(`maxPages`)까지 이어 읽어 한 목록으로. 서버는 내가 멤버인 **모든** 채널의
 * run을 새것부터 주므로, 한 채널의 run은 다른 채널이 바쁘면 다음 쪽에 있을 수 있다. 상한에 닿으면 거기서
 * 멈추고 `truncated`를 세운다(그 뒤의 run은 가장 오래된 것들이다).
 */
export async function fetchAllActiveAgentRuns(
  workspaceId: string,
  options: {
    maxPages?: number;
    scope?: "team" | "mine";
    fetchPage?: typeof fetchActiveAgentRuns;
  } = {}
): Promise<{ runs: AgentRunProgress[]; truncated: boolean; pages: number }> {
  const fetchPage = options.fetchPage ?? fetchActiveAgentRuns;
  const maxPages = Math.max(1, options.maxPages ?? 3);
  const runs: AgentRunProgress[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let pages = 1; ; pages += 1) {
    const page = await fetchPage(workspaceId, {
      limit: ACTIVE_RUN_PAGE_LIMIT,
      ...(options.scope === undefined ? {} : { scope: options.scope }),
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const run of page.runs) {
      if (seen.has(run.id)) continue;
      seen.add(run.id);
      runs.push(run);
    }
    // 같은 커서가 돌아오면(서버 결함) 무한히 돌지 않는다.
    if (page.nextCursor === undefined || page.nextCursor === cursor) {
      return { runs, truncated: false, pages };
    }
    if (pages >= maxPages) return { runs, truncated: true, pages };
    cursor = page.nextCursor;
  }
}

/**
 * run 하나의 원장 전체(≤200행). 커서가 없으니 매번 통째로 다시 읽는다.
 *
 * `include`는 쉼표로 나눈 닫힌 집합이다(openapi `listAgentRunEvents`). 이 읽기가 묻는 값은 둘이다.
 *
 * - `doorbell`(#3824): 깨우는 신호 행(`doorbell_rung`). 그 행을 아는 서버(#3830)만 싣고, 모르는
 *   서버(v0.1.24 이전)는 쿼리를 읽지 않으므로 그냥 예전 원장을 준다 — 그것이 옛 서버의 폴백이다.
 * - `tools`(#4654, ADR-0200 증보 2026-10-15 T4): oort가 직접 잰 도구 호출 행(`tool_call`)과 합계
 *   (`toolTally`·`toolCallRowsCapped`). 쿼리를 무시하는 서버는 합계 없이 200을 주고(호출 0번이 아니라
 *   「모름」이다: `toolTally` 부재), 쿼리를 읽고 모르는 값에 400을 내는 서버는 아래 사다리로 간다.
 * - `activity`(#4657, 증보 7 7-7): 에이전트가 스스로 알린 활동·계획 행(`activity`·`plan`)과 합계
 *   (`activityTally`·`activityRowsTrimmed`). `tools`와 같은 모양이다: 합계 부재 = 「모름」.
 *
 * **한 번만 물러서기.** 400이면 물을 것을 **가장 새로 생긴 것부터** 한 칸씩 줄여 다시 읽는다:
 * `doorbell,tools,activity` → `doorbell,tools` → `doorbell` → 쿼리 없음(서버가 늘린 순서의 거꾸로라서
 * 「doorbell은 알고 tools는 모르는」 서버에는 가운데 칸이 맞는 읽기다: 깨움 줄을 잃지 않는다). 물러선 읽기가
 * **성공했을 때만** 빠진 값을 거절로 기억하고 다음부터는 묻지 않는다 — 같은 경로가 틀린 run id에도 400을
 * 내므로, 끝칸(쿼리 없음)까지 400이면 아무것도 기억하지 않고 던진다. 기억하지 않으면 30초 폴링마다
 * 400 왕복이 영원히 붙는다.
 */
export async function fetchAgentRunEvents(
  workspaceId: string,
  runId: string,
  options: { includeDoorbell?: boolean; includeTools?: boolean; includeActivity?: boolean } = {}
): Promise<AgentRunLedger> {
  const base = `/v1/workspaces/${encodeURIComponent(
    workspaceId.toLowerCase()
  )}/agent-runs/${encodeURIComponent(runId.toLowerCase())}/events`;
  const asked: string[] = [
    ...(options.includeDoorbell === true && !ledgerDoorbellRejected ? ["doorbell"] : []),
    ...(options.includeTools === true && !ledgerToolsRejected ? ["tools"] : []),
    ...(options.includeActivity === true && !ledgerActivityRejected ? ["activity"] : []),
  ];
  // 물어볼 값은 서버가 늘린 순서(doorbell, tools, activity)로 줄을 서 있으므로 앞쪽 접두를 차례로 시도하면
  // 가장 새 값부터 물러선다. 물은 것이 없으면 한 칸(쿼리 없음)뿐이다.
  const rungs: string[][] = asked.map((_, cut) => asked.slice(0, asked.length - cut));
  rungs.push([]);
  for (const [index, include] of rungs.entries()) {
    try {
      const ledger = agentRunLedgerFromWire(
        await request<unknown>(include.length === 0 ? base : `${base}?include=${include.join(",")}`)
      );
      if (index > 0) {
        if (asked.includes("activity") && !include.includes("activity")) ledgerActivityRejected = true;
        if (asked.includes("tools") && !include.includes("tools")) ledgerToolsRejected = true;
        if (asked.includes("doorbell") && !include.includes("doorbell")) ledgerDoorbellRejected = true;
      }
      return ledger;
    } catch (error) {
      if (index === rungs.length - 1 || !(error instanceof ApiError) || error.status !== 400) throw error;
    }
  }
  // `rungs`는 비지 않고 마지막 칸은 위에서 던진다.
  throw new WireShapeError();
}

/** 이 서버가 `?include=doorbell`을 400으로 거절했는가. 거절했으면 다시 묻지 않는다. */
let ledgerDoorbellRejected = false;

/** 이 서버가 `include=tools`를 400으로 거절했는가(`doorbell`은 알아도). 거절했으면 다시 묻지 않는다. */
let ledgerToolsRejected = false;

/** 이 서버가 `include=activity`를 400으로 거절했는가(`doorbell`·`tools`는 알아도). 거절했으면 다시 묻지 않는다. */
let ledgerActivityRejected = false;

/** 세션·워크스페이스가 바뀌면 다시 물어본다(다른 서버일 수 있다). 시험 seam이기도 하다. */
export function resetRunLedgerIncludeProbe(): void {
  ledgerDoorbellRejected = false;
  ledgerToolsRejected = false;
  ledgerActivityRejected = false;
}

// ---- Hosted agent liveness (ADR-0200 D4, #3742) -----------------------------
// GET /v1/workspaces/{ws}/agents/{agent}/liveness
//
// 토큰 등록 여부가 아니라 런타임의 현재 생존 여부를 확인하기 위한 엔드포인트다. 연결
// 상태(`status: active`)는 자격증명이 한 번 증명됐다는 뜻이고 시간이 지나도 변하지
// 않는다. 이 라벨은 서버가 자기 사실(수령·읽기·run 이벤트·ping)로 **지금** 파생한다.

export type AgentLivenessState =
  | "inactive"
  | "error"
  | "woken_not_collected"
  | "work_waiting"
  | "responsive"
  | "alive_idle"
  | "quiet"
  | "unresponsive";

const AGENT_LIVENESS_STATES = new Set<AgentLivenessState>([
  "inactive",
  "error",
  "woken_not_collected",
  "work_waiting",
  "responsive",
  "alive_idle",
  "quiet",
  "unresponsive",
]);

/**
 * 부를 때만 오는 비서의 상태(ADR-0162 증보 22 WK9). 있으면 화면은 이것을 말한다. 신호 주소를 본 적이 없거나 옛 서버면 없다. 마지막으로
 * 본 때는 여기 없다: 연결을 관리하는 사람의 읽기(`ManagedWake`)에만 온다.
 */
export interface AgentWake {
  state: "ready" | "quiet" | "ended";
  /** `look` = 비서의 스크립트가 신호 주소를 본다 · `signal` = oort가 신호를 보낸다. */
  by: "look" | "signal";
  /** 신호가 잇따라 실패해 스스로 멈췄다. */
  stopped?: boolean;
}

/** 채널을 공유하는 멤버가 보는 것: 라벨과 마지막으로 말한 때뿐이다. */
export interface AgentLiveness {
  agentMemberId: string;
  state: AgentLivenessState;
  lastSignalAtMs?: number;
  /** 있으면 `state`는 이 셋이 앉는 자리다(`agentLivenessFromWire`). */
  wake?: AgentWake;
}

/** 셋이 앉는 자리. 상태로 가르는 곳(점의 색 · 「아직 못 봤어요」의 앞말 · 다시 깨우기)이 따로 묻지 않아도 맞다. */
const WAKE_SEAT = { ready: "alive_idle", quiet: "quiet", ended: "inactive" } as const;

/** 던지지 않는다: 더해진 칸을 못 읽으면 지금 라벨 그대로다. */
export function agentWakeFromWire(value: unknown): AgentWake | undefined {
  const row = record(value) ?? {};
  return /^(ready|quiet|ended) (look|signal)$/.test(`${row.state} ${row.by}`)
    ? { state: row.state, by: row.by, stopped: row.stopped === true } as AgentWake
    : undefined;
}

/**
 * 서버의 `state`는 15분마다 오는 에이전트를 바탕으로 한 판정이라, 부를 때만 오는 비서에게는 「응답 없음」이 정상인 때에도 나온다.
 * `wake`가 오면 그 자리로 바꿔 읽는다. 거절된 호출(`error`)은 까닭을 말하는 상태라 먼저이고, 그때는 셋을 싣지 않는다.
 */
export function agentLivenessFromWire(value: unknown): AgentLiveness {
  const source = responseRecord(value);
  const agentMemberId = str(source, "agentMemberId");
  const state = str(source, "state");
  if (
    agentMemberId === undefined ||
    state === undefined ||
    !AGENT_LIVENESS_STATES.has(state as AgentLivenessState)
  ) {
    throw new WireShapeError();
  }
  const lastSignalAtMs = optionalFiniteNumber(source, "lastSignalAtMs");
  const wake = state === "error" ? undefined : agentWakeFromWire(source.wake);
  return {
    agentMemberId: agentMemberId.toLowerCase(),
    state: wake ? WAKE_SEAT[wake.state] : (state as AgentLivenessState),
    ...(lastSignalAtMs === undefined ? {} : { lastSignalAtMs }),
    ...(wake && { wake }),
  };
}

/**
 * 이 hosted 에이전트가 지금 살아 있는가. hosted가 아닌 에이전트와 채널을 공유하지
 * 않는 에이전트는 같은 404다(이 경로는 「hosted인가」를 알아내는 탐침이 아니다):
 * 호출자는 404를 「라벨 없음」으로 접는다.
 */
export async function fetchAgentLiveness(
  workspaceId: string,
  agentMemberId: string
): Promise<AgentLiveness> {
  return agentLivenessFromWire(
    await request<unknown>(
      `/v1/workspaces/${encodeURIComponent(
        workspaceId.toLowerCase()
      )}/agents/${encodeURIComponent(agentMemberId.toLowerCase())}/liveness`
    )
  );
}

/**
 * What `POST …/agent-runs/{run}/cancel` answers (openapi
 * `AgentRunCancelResponse`, server-rust `dto.rs`).
 *
 * Four fields and every one load-bearing, which is why none is optional.
 * `status` is always the literal `"cancelled"` — a refusal never reaches this
 * shape, it is an `ErrorResponse` — and the pair `linkedWorkSessionIds` +
 * `workSessionsTerminated: false` is the response telling the truth about what
 * it did NOT do. Cancelling stops the run and retires its queued jobs; it does
 * not kill the work sessions that run touched. A client that reports "중단했습니다"
 * without reading these two is telling someone their terminal stopped when it
 * did not.
 */
export interface AgentRunCancelResult {
  runId: string;
  status: "cancelled";
  linkedWorkSessionIds: string[];
  workSessionsTerminated: boolean;
}

/**
 * Stop one agent run, as a human channel member (ADR-0132 D1).
 *
 * Authorization is CHANNEL MEMBERSHIP, not workspace ownership — this is the
 * human stop right, and gating it on ownership would mean the person watching an
 * agent do the wrong thing has to go find someone else. Agent and work-host
 * bearers are rejected server side.
 *
 * Idempotent: cancelling an already-cancelled run answers 200 with the same body
 * and writes nothing. Every other refusal throws `ApiError` and is read by
 * `features/agents/runCancel`, which is where the sentences live.
 */
export async function cancelAgentRun(
  workspaceId: string,
  runId: string
): Promise<AgentRunCancelResult> {
  const res = await request<unknown>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/agent-runs/${encodeURIComponent(runId)}/cancel`,
    { method: "POST" }
  );
  return {
    runId: str(res, "runId") ?? runId,
    status: "cancelled",
    linkedWorkSessionIds: (arrayField(res, "linkedWorkSessionIds") ?? []).filter(
      (id): id is string => typeof id === "string"
    ),
    // Read, never assumed. The schema pins it to `false` today; a server that
    // one day terminates sessions must be able to say so without this client
    // continuing to promise the opposite.
    workSessionsTerminated:
      (res as Record<string, unknown> | null)?.workSessionsTerminated === true,
  };
}

export async function fetchAgentRuns(
  workspaceId: string,
  channelId: string,
  limit = 20
): Promise<AgentRun[]> {
  const res = await request<{ runs: AgentRun[] }>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/channels/${encodeURIComponent(channelId)}/agent-runs?limit=${limit}`
  );
  return res.runs;
}

export async function fetchAgentRunSummaries(
  workspaceId: string,
  agentMemberId: string,
  cursor?: string,
  limit = 20
): Promise<AgentRunSummaryPage> {
  const query = new URLSearchParams({ limit: String(limit) });
  if (cursor) query.set("cursor", cursor.toLowerCase());
  return agentRunSummaryPageFromWire(await request<unknown>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId.toLowerCase()
    )}/agents/${encodeURIComponent(
      agentMemberId.toLowerCase()
    )}/runs?${query.toString()}`
  ));
}

function agentRunDetailFromWire(value: unknown): AgentRun {
  const source = responseRecord(value);
  const summary = agentRunSummaryFromWire(source);
  const workspaceId = str(source, "workspaceId");
  const agentMemberId = str(source, "agentMemberId");
  const stepCount = num(source, "stepCount");
  const maxSteps = num(source, "maxSteps");
  if (
    workspaceId === undefined ||
    agentMemberId === undefined ||
    stepCount === undefined ||
    maxSteps === undefined
  ) {
    throw new WireShapeError();
  }
  const input = record(source.input);
  const output = source.output;
  // 최상위 `appsUsed`가 정본이고, 없을 때만 저장 원문(`output.appsUsed`)을 본다.
  const appsUsed = appsUsedFromWire(
    source.appsUsed ?? record(output)?.["appsUsed"]
  );
  const spent = agentRunSpentFromWire(source.spent);
  const endReason = summary.endReason ?? str(record(source.error), "code");
  return {
    ...summary,
    ...(endReason === undefined ? {} : { endReason }),
    workspaceId: workspaceId.toLowerCase(),
    agentMemberId: agentMemberId.toLowerCase(),
    stepCount,
    maxSteps,
    ...(input === null ? {} : { input }),
    ...(output === undefined || output === null ? {} : { output }),
    ...(appsUsed === null ? {} : { appsUsed }),
    ...(spent === undefined ? {} : { spent }),
  };
}

export async function fetchAgentRunDetail(
  workspaceId: string,
  runId: string
): Promise<AgentRun> {
  return agentRunDetailFromWire(await request<unknown>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId.toLowerCase()
    )}/agent-runs/${encodeURIComponent(runId.toLowerCase())}`
  ));
}

/**
 * 에이전트에게 작업을 맡기는 요청의 결과.
 * `replayed`는 같은 `clientRunId`의 요청이 이미 접수돼 있어서 서버가 새로 만들지
 * 않고 그 run을 돌려줬다는 뜻이다(HTTP 200, 새로 만들면 201). 두 경우 모두 성공이다.
 */
export interface CreatedAgentWorkRun {
  run: AgentRun;
  replayed: boolean;
}

/**
 * `POST /v1/workspaces/{ws}/channels/{ch}/agent-runs` 의 `type=work` (ADR-0198 D4
 * 「에이전트」 경로, ADR-0162 증보 3). 서버 변경 없음 — 이미 있는 경로의 호출이다.
 *
 * 멱등: 서버는 `(channel, actor, agent, clientRunId)`로 run을 한 건만 만든다.
 * 요청이 갔는지 모를 때(네트워크 끊김·5xx) **같은 `clientRunId`와 같은 내용**으로
 * 다시 보내면 중복 없이 같은 run이 온다. 같은 id에 다른 내용을 실으면 409다.
 *
 * 입력은 보내기 전에 서버와 같은 방식(공백 다듬기·빈 선택값 생략·UTF-8 바이트 한도)
 * 으로 정규화하고, 어긋나면 `WorkRunDraftError`를 던진다(서버는 호출되지 않는다).
 * 거절은 `ApiError`로 던져지고 문장은 `features/agents/workRunRequest`의
 * `workRunFailure`가 만든다. 응답은 느슨하게 읽는다: 모르는 필드는 무시하고,
 * run을 가리킬 `id`·`channelId`·`status` 등 필수 값이 없을 때만 `WireShapeError`다.
 */
export async function createAgentWorkRun(
  workspaceId: string,
  channelId: string,
  draft: WorkRunDraft
): Promise<CreatedAgentWorkRun> {
  const input = normalizeWorkRunInput(draft);
  const res = await authedRequest(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId.toLowerCase()
    )}/channels/${encodeURIComponent(channelId.toLowerCase())}/agent-runs`,
    {
      method: "POST",
      body: JSON.stringify({
        agentMemberId: draft.agentMemberId.toLowerCase(),
        clientRunId: draft.clientRunId.toLowerCase(),
        input,
      }),
    }
  );
  return {
    run: agentRunDetailFromWire(responseRecord(res.json<unknown>())),
    replayed: res.status === 200,
  };
}

// ---- 모델·추론 강도 라우팅 (ADR-0134) ---------------------------------------
// GET     /v1/provider/effort-table                    (D2, MOMO-621)
// GET/PUT /v1/workspaces/{ws}/agents/{agent}/profile    (D3 상속 체인의 2층)
//
// The effort table is the ONE endpoint of this surface that is safe to probe:
// no side effect, no tenant row, no credential-shaped field (ADR-0004), and any
// authenticated principal may read it. features/routing/capability.ts uses that
// property to decide what this server can honestly be asked for.
//
// The body is returned untyped and shaped by `parseEffortTable`
// (features/routing/routingModel.ts), which is where the contract is pinned and
// fixture-tested, the same split the usage summary uses.

export function fetchEffortTable(signal?: AbortSignal): Promise<unknown> {
  return request<unknown>("/v1/provider/effort-table", { signal });
}

/**
 * The agent profile projection (openapi `AgentProfile`).
 *
 * `effortPref` is ADR-0134 D3's new tier and is absent from a server that
 * predates it. Absent is not "none": the two are told apart by the routing
 * capability probe, never by guessing from a missing key.
 */
export interface AgentProfile {
  agentMemberId: string;
  workspaceId: string;
  instructions: string;
  modelPref?: string;
  effortPref?: string;
  enabledTools: string[];
  /**
   * `mention` is pinned to true by the contract on both ends (openapi
   * `AgentProfileTriggers.mention` is `enum: [true]`, and the server rejects
   * anything else), so the only part that varies is `schedule`. Typed as the
   * literal because a caller echoing this object back into a PUT is doing the
   * right thing, and the type should not make it look like a re-decision.
   */
  triggers: AgentProfileTriggers;
  paused: boolean;
  /**
   * #6651 (ADR-0229 D1-3 · R06): `true` when the active pause was imposed by
   * a workspace administrator on a personal agent. `undefined` when an older
   * server does not send the discriminator (never defaulted to `false`).
   */
  pausedByAdmin?: boolean;
  /** #3147: where the model comes from. Absent on older servers. */
  modelSource?: "agent" | "instance_default";
  /** #8099: no other model answers in place of the chosen one. Absent when the server has no such switch. */
  modelOnly?: boolean;
  version: number;
  updatedBy: string;
  updatedAtMs: number;
}

/**
 * `schedule` is defined but not executed in v0 (openapi says so in as many
 * words). It is still round-tripped verbatim: a client that edits routing and
 * drops the key would delete a stored schedule, because the server upsert is
 * `triggers = EXCLUDED.triggers` (AgentProfileRoutes.swift), not a merge.
 */
export interface AgentProfileTriggers {
  mention: true;
  schedule?: unknown;
}

/**
 * Closed-world PUT body (`AgentProfileInput`): a key the server does not know is
 * a 400, and it is a REPLACE, not a patch. `instructions` and `enabledTools`
 * are therefore always sent back as read, so editing one routing field cannot
 * erase the profile's instructions.
 */
export interface AgentProfileInput {
  instructions: string;
  enabledTools: string[];
  modelPref?: string;
  effortPref?: string;
  triggers?: AgentProfileTriggers;
  /** Omitted leaves it as it is, unlike the rest of this body. */
  modelSource?: "agent" | "instance_default";
  /** Omitted leaves it as it is. Send it only to a server whose read carried it. */
  modelOnly?: boolean;
}

export const PERSONAL_AGENT_ADMIN_PAUSED_CODE = "personal_agent_admin_paused" as const;

export function isPersonalAgentAdminPausedError(error: unknown): error is ApiError {
  return (
    error instanceof ApiError &&
    error.status === 409 &&
    error.code === PERSONAL_AGENT_ADMIN_PAUSED_CODE
  );
}

/**
 * Preserves `pausedByAdmin` only when the server explicitly sent a boolean.
 * Missing or non-boolean wire values stay `undefined` so callers stay
 * fail-closed until a server confirms the pause owner (#7996).
 */
export function sanitizeAgentProfile(raw: AgentProfile): AgentProfile {
  if (!raw || typeof raw !== "object") return raw;
  const candidate = (raw as { pausedByAdmin?: unknown }).pausedByAdmin;
  if (typeof candidate === "boolean") return raw;
  if ("pausedByAdmin" in raw) {
    const rest = { ...raw };
    delete rest.pausedByAdmin;
    return rest;
  }
  return raw;
}

export async function fetchAgentProfile(
  workspaceId: string,
  agentMemberId: string
): Promise<AgentProfile> {
  const res = await request<{ profile: AgentProfile }>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/agents/${encodeURIComponent(agentMemberId)}/profile`
  );
  return sanitizeAgentProfile(res.profile);
}

/**
 * The list is agent-specific (`agent.model ∪ allowed_agent_models`). `null`
 * means this server did not send a usable list, so routing keeps its compatible
 * broad-picker fallback rather than trapping a user behind an empty select.
 */
export async function fetchAgentAllowedModels(
  workspaceId: string,
  agentMemberId: string,
  signal?: AbortSignal
): Promise<string[] | null> {
  const response = await request<unknown>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/agents/${encodeURIComponent(agentMemberId)}/allowed-models`,
    { signal }
  );
  const models = stringArrayField(response, "allowedAgentModels");
  if (
    models === null ||
    models.length === 0 ||
    models.some((model) => model.trim() === "") ||
    new Set(models).size !== models.length
  ) {
    return null;
  }
  return models;
}

export async function putAgentProfile(
  workspaceId: string,
  agentMemberId: string,
  input: AgentProfileInput
): Promise<AgentProfile> {
  const res = await request<{ profile: AgentProfile }>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId
    )}/agents/${encodeURIComponent(agentMemberId)}/profile`,
    { method: "PUT", body: JSON.stringify(input) }
  );
  return sanitizeAgentProfile(res.profile);
}

export type AgentToolCatalogRead =
  | { kind: "ready"; tools: AgentToolCatalogEntry[] }
  | { kind: "absent" }
  | { kind: "forbidden"; message: string }
  | { kind: "unknown"; message: string; reasonRef?: NetworkErrorRef };

export const AGENT_TOOL_CATALOG_FORBIDDEN =
  "이 계정으로는 이 에이전트의 도구 허용을 바꿀 수 없어요.";

export const AGENT_TOOL_CATALOG_UNKNOWN =
  "도구 목록을 불러오지 못했어요. 연결을 확인하고 다시 시도하세요.";

/**
 * Workspace tool catalog for Agent Hub enabledTools editing (UX-R4a).
 *
 * GET `/v1/workspaces/{ws}/agent-tool-catalog` is not in OpenAPI yet. 404/405/501
 * and an unreadable 200 are `absent` (display-only chips). The client never
 * copies `tools.rs` CATALOG.
 */
export async function fetchAgentToolCatalog(
  workspaceId: string,
  signal?: AbortSignal
): Promise<AgentToolCatalogRead> {
  try {
    const body = await request<unknown>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/agent-tool-catalog`,
      { signal }
    );
    const tools = parseAgentToolCatalog(body);
    if (tools === null) return { kind: "absent" };
    return { kind: "ready", tools };
  } catch (error) {
    if (error instanceof ApiError) {
      if (error.status === 404 || error.status === 405 || error.status === 501) {
        return { kind: "absent" };
      }
      if (error.status === 403) {
        return { kind: "forbidden", message: AGENT_TOOL_CATALOG_FORBIDDEN };
      }
    }
    if (error instanceof NetworkError) {
      return { kind: "unknown", message: AGENT_TOOL_CATALOG_UNKNOWN, reasonRef: networkErrorRef(error) };
    }
    return { kind: "unknown", message: AGENT_TOOL_CATALOG_UNKNOWN };
  }
}

export async function putAgentPause(
  workspaceId: string,
  agentMemberId: string,
  paused: boolean
): Promise<AgentProfile> {
  const res = await request<{ profile: AgentProfile }>(
    `/v1/workspaces/${encodeURIComponent(
      workspaceId.toLowerCase()
    )}/agents/${encodeURIComponent(
      agentMemberId.toLowerCase()
    )}/pause`,
    { method: "PUT", body: JSON.stringify({ paused }) }
  );
  return sanitizeAgentProfile(res.profile);
}

// ---- Agent owner notifications (ADR-0186 v11 Q2 · ADR-0229 R10·D3, #7829) ---
export const AGENT_OWNER_NOTIFICATION_ACTIONS = [
  "paused", "resumed", "archived", "restored", "suspended", "removed", "profile_changed",
  "invite_entered", "invite_reused",
] as const;
export type AgentOwnerNotificationAction = (typeof AGENT_OWNER_NOTIFICATION_ACTIONS)[number];
const AGENT_OWNER_NOTIFICATION_ACTION_SET: ReadonlySet<string> = new Set(AGENT_OWNER_NOTIFICATION_ACTIONS);
export const AGENT_OWNER_NOTIFICATION_MIN_LIMIT = 1;
export const AGENT_OWNER_NOTIFICATION_DEFAULT_LIMIT = 50;
export const AGENT_OWNER_NOTIFICATION_MAX_LIMIT = 200;

export interface AgentOwnerNotification {
  id: string; workspaceId: string; agentMemberId: string; actorMemberId: string;
  action: AgentOwnerNotificationAction; auditLogId: string;
  summaryLine: string; createdAtMs: number; readAtMs?: number;
  /** 초대 두 행동에만: 어느 초대이고 그 초대가 연 채널이 어디인가. */
  inviteId?: string; channelId?: string;
}
export interface ListAgentOwnerNotificationsOptions { agentMemberId?: string; limit?: number; signal?: AbortSignal }
export interface AgentOwnerNotificationScope { workspaceId?: string; agentMemberId?: string }

function requiredIdField(source: Record<string, unknown>, key: string): string {
  const value = str(source, key)?.trim();
  if (!value) throw new WireShapeError();
  return value.toLowerCase();
}

function optionalSafeIntField(source: Record<string, unknown>, key: string): number | undefined {
  const value = source[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new WireShapeError();
  return value;
}

/** Parse one `AgentOwnerNotification` row without altering `summaryLine`. */
export function agentOwnerNotificationFromWire(value: unknown): AgentOwnerNotification {
  const source = record(value);
  if (source === null) throw new WireShapeError();
  const action = str(source, "action"), summaryLine = str(source, "summaryLine"), createdAtMs = num(source, "createdAtMs");
  if (!action || !AGENT_OWNER_NOTIFICATION_ACTION_SET.has(action) || !summaryLine || createdAtMs === undefined || !Number.isSafeInteger(createdAtMs)) {
    throw new WireShapeError();
  }
  const readAtMs = optionalSafeIntField(source, "readAtMs");
  const inviteId = optionalIdField(source, "inviteId"), channelId = optionalIdField(source, "channelId");
  return {
    id: requiredIdField(source, "id"), workspaceId: requiredIdField(source, "workspaceId"),
    agentMemberId: requiredIdField(source, "agentMemberId"), actorMemberId: requiredIdField(source, "actorMemberId"),
    action: action as AgentOwnerNotificationAction, auditLogId: requiredIdField(source, "auditLogId"),
    summaryLine, createdAtMs, ...(readAtMs === undefined ? {} : { readAtMs }),
    ...(inviteId === undefined ? {} : { inviteId }), ...(channelId === undefined ? {} : { channelId }),
  };
}

/** Parse list response: fail closed on cross-workspace/filter rows, dedupe `id`, preserve `summaryLine`. */
export function agentOwnerNotificationsFromWire(
  value: unknown, expected?: AgentOwnerNotificationScope
): AgentOwnerNotification[] {
  const rawList = arrayField(responseRecord(value), "notifications");
  if (rawList === null) throw new WireShapeError();
  let expectedWs = expected?.workspaceId?.trim().toLowerCase() || undefined;
  const expectedAgent = expected?.agentMemberId?.trim().toLowerCase() || undefined;
  const seenIds = new Set<string>(), notifications: AgentOwnerNotification[] = [];
  for (const entry of rawList) {
    // 모르는 행동 한 줄만 건너뛴다(ADR-0162 증보 18 IV7). 그 밖에 어긋난 줄은 지금처럼 목록 전체를 거절한다.
    const action = str(record(entry), "action");
    if (action && !AGENT_OWNER_NOTIFICATION_ACTION_SET.has(action)) continue;
    const item = agentOwnerNotificationFromWire(entry);
    if (expectedWs === undefined) expectedWs = item.workspaceId;
    else if (item.workspaceId !== expectedWs) throw new WireShapeError();
    if (expectedAgent !== undefined && item.agentMemberId !== expectedAgent) throw new WireShapeError();
    if (seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    notifications.push(item);
  }
  return notifications;
}

function ownerNotificationSessionAbortError(): Error {
  const msg = "Session changed while reading agent owner notifications.";
  if (typeof DOMException === "function") return new DOMException(msg, "AbortError");
  const err = new Error(msg);
  err.name = "AbortError";
  return err;
}

/** OpenAPI `listAgentOwnerNotifications`: omits `limit` by default (server 50), 0 recipient args. */
export async function listAgentOwnerNotifications(
  workspaceId: string, options: ListAgentOwnerNotificationsOptions = {}
): Promise<AgentOwnerNotification[]> {
  const ws = workspaceId.trim().toLowerCase();
  if (ws === "") throw new WireShapeError();
  // 서버는 초대 행동 둘을 물을 때만 싣는다: 이미 깔린 앱은 모르는 행동에 목록을 통째로 버린다. 옛 서버는 이 값을 무시한다.
  const query = new URLSearchParams({ include: "invite" });
  const agentMemberId = options.agentMemberId?.trim().toLowerCase() || undefined;
  if (agentMemberId !== undefined) query.set("agentMemberId", agentMemberId);
  if (options.limit !== undefined) {
    if (!Number.isFinite(options.limit)) throw new RangeError("Invalid agent owner notification limit");
    const bounded = Math.min(AGENT_OWNER_NOTIFICATION_MAX_LIMIT, Math.max(AGENT_OWNER_NOTIFICATION_MIN_LIMIT, Math.trunc(options.limit)));
    query.set("limit", String(bounded));
  }
  const path = `/v1/workspaces/${encodeURIComponent(ws)}/agent-owner-notifications?${query.toString()}`;
  const startedAs = sessionStamp();
  const raw = await request<unknown>(path, options.signal ? { signal: options.signal } : {});
  if (!isCurrentSession(startedAs)) throw ownerNotificationSessionAbortError();
  return agentOwnerNotificationsFromWire(raw, { workspaceId: ws, ...(agentMemberId === undefined ? {} : { agentMemberId }) });
}

/** 받은 사람 본인이 읽었다고 적는다(ADR-0162 증보 18 IV7, #8079). 여러 번 불러도 답이 같고 처음 시각이 남는다. */
export async function markAgentOwnerNotificationRead(workspaceId: string, notificationId: string): Promise<void> {
  await authedRequest(
    `/v1/workspaces/${encodeURIComponent(workspaceId.toLowerCase())}/agent-owner-notifications/${encodeURIComponent(
      notificationId.toLowerCase()
    )}/read`,
    { method: "POST" }
  );
}

// ---- Agent promotion proposals & decisions (ADR-0229 D1-4·R13~R15·D3, #7879) ---
export const AGENT_PROMOTION_SCHEMA = "momo.agent.promotion.v1" as const;
export type AgentPromotionRole = "owner" | "workspace_admin";
export type AgentPromotionDecisionKind = "approve" | "reject";
export type AgentPromotionStatus = "pending" | "promoted" | "rejected";
export type AgentPromotionClassification = "personal" | "team";
export type AgentPromotionConnectionState = "none" | "detached" | "retained";
export type AgentPromotionAppState = "none" | "detached" | "retained_suspended";
const PROMOTION_ROLES = new Set<string>(["owner", "workspace_admin"]);
const PROMOTION_DECISIONS = new Set<string>(["approve", "reject"]);
const PROMOTION_STATUSES = new Set<string>(["pending", "promoted", "rejected"]);
const PROMOTION_CLASSES = new Set<string>(["personal", "team"]);
const PROMOTION_CONNS = new Set<string>(["none", "detached", "retained"]);
const PROMOTION_APPS = new Set<string>(["none", "detached", "retained_suspended"]);
export interface AgentPromotionRetentionInput { keepPersonalSubscription?: boolean; keepPersonalKey?: boolean; keepPersonalApp?: boolean; ownerPaysConfirmed?: boolean }
export interface CreateAgentPromotionProposalInput extends AgentPromotionRetentionInput { actingRole?: AgentPromotionRole; signal?: AbortSignal }
export interface DecideAgentPromotionProposalInput extends AgentPromotionRetentionInput { actingRole?: AgentPromotionRole; decision: AgentPromotionDecisionKind; signal?: AbortSignal }
export interface AgentPromotionDecisionRecord {
  role: AgentPromotionRole; decidedByMemberId: string; decision: AgentPromotionDecisionKind;
  keepPersonalSubscription: boolean; keepPersonalKey: boolean; keepPersonalApp: boolean; ownerPaysConfirmed: boolean; decidedAtMs: number;
}
export interface AgentPromotionConnections { personalSubscription: AgentPromotionConnectionState; personalKey: AgentPromotionConnectionState; personalApp: AgentPromotionAppState; ownerPaysConfirmed: boolean }
export interface AgentPromotionProposal {
  schema: typeof AGENT_PROMOTION_SCHEMA; proposalId: string; agentId: string; status: AgentPromotionStatus; classification: AgentPromotionClassification;
  coManagingOwnerId: string | null; soleAdminSelfPromotion: boolean; promoted: boolean; promotedNow: boolean; changed: boolean;
  decisions: AgentPromotionDecisionRecord[]; connections: AgentPromotionConnections | null;
}
export interface AgentPromotionExpectedScope { agentId?: string; proposalId?: string }

function requireBoolField(source: Record<string, unknown>, key: string): boolean {
  const value = bool(source, key);
  if (value === undefined) throw new WireShapeError();
  return value;
}
function requireBoolOpt(value: boolean | undefined, field: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new RangeError(`Invalid ${field}`);
  return value;
}
function buildAgentPromotionBody(input: AgentPromotionRetentionInput & { actingRole?: AgentPromotionRole }, decision?: AgentPromotionDecisionKind): Record<string, unknown> {
  if (input.actingRole !== undefined && !PROMOTION_ROLES.has(input.actingRole)) throw new RangeError("Invalid actingRole");
  if (decision !== undefined && !PROMOTION_DECISIONS.has(decision)) throw new RangeError("Invalid decision");
  const keepPersonalSubscription = requireBoolOpt(input.keepPersonalSubscription, "keepPersonalSubscription");
  const keepPersonalKey = requireBoolOpt(input.keepPersonalKey, "keepPersonalKey");
  const keepPersonalApp = requireBoolOpt(input.keepPersonalApp, "keepPersonalApp");
  const ownerPaysConfirmed = requireBoolOpt(input.ownerPaysConfirmed, "ownerPaysConfirmed");
  const anyKept = keepPersonalSubscription || keepPersonalKey || keepPersonalApp;
  if (input.actingRole === "workspace_admin" && (anyKept || ownerPaysConfirmed)) throw new RangeError("Only owner may retain personal connections");
  if (decision === "reject" && (anyKept || ownerPaysConfirmed)) throw new RangeError("Reject cannot retain personal connections");
  if (anyKept && !ownerPaysConfirmed) throw new RangeError("ownerPaysConfirmed is required");
  return { ...(input.actingRole !== undefined ? { actingRole: input.actingRole } : {}), ...(decision !== undefined ? { decision } : {}), keepPersonalSubscription, keepPersonalKey, keepPersonalApp, ownerPaysConfirmed };
}
/** Parse `AgentPromotionProposalResponse`: whitelist keys (no raw keys), enforce two-role invariants and id scope. */
export function agentPromotionProposalFromWire(value: unknown, expected?: AgentPromotionExpectedScope): AgentPromotionProposal {
  const s = responseRecord(value), status = str(s, "status"), classification = str(s, "classification"), rawDecisions = arrayField(s, "decisions");
  if (str(s, "schema") !== AGENT_PROMOTION_SCHEMA || !status || !PROMOTION_STATUSES.has(status) || !classification || !PROMOTION_CLASSES.has(classification) || rawDecisions === null) throw new WireShapeError();
  const proposalId = requiredIdField(s, "proposalId"), agentId = requiredIdField(s, "agentId");
  if ((expected?.agentId !== undefined && !uuidEq(agentId, expected.agentId)) || (expected?.proposalId !== undefined && !uuidEq(proposalId, expected.proposalId))) throw new WireShapeError();
  const coManagingOwnerId = s.coManagingOwnerId === null ? null : requiredIdField(s, "coManagingOwnerId");
  const soleAdminSelfPromotion = requireBoolField(s, "soleAdminSelfPromotion"), promoted = requireBoolField(s, "promoted"), promotedNow = requireBoolField(s, "promotedNow"), changed = requireBoolField(s, "changed");
  const seenRoles = new Set<string>(), decisions: AgentPromotionDecisionRecord[] = [];
  for (const entry of rawDecisions) {
    const d = record(entry), role = str(d, "role"), decision = str(d, "decision"), decidedAtMs = num(d, "decidedAtMs");
    if (!d || !role || !PROMOTION_ROLES.has(role) || seenRoles.has(role) || !decision || !PROMOTION_DECISIONS.has(decision) || decidedAtMs === undefined || !Number.isSafeInteger(decidedAtMs)) throw new WireShapeError();
    seenRoles.add(role);
    decisions.push({ role: role as AgentPromotionRole, decidedByMemberId: requiredIdField(d, "decidedByMemberId"), decision: decision as AgentPromotionDecisionKind, keepPersonalSubscription: requireBoolField(d, "keepPersonalSubscription"), keepPersonalKey: requireBoolField(d, "keepPersonalKey"), keepPersonalApp: requireBoolField(d, "keepPersonalApp"), ownerPaysConfirmed: requireBoolField(d, "ownerPaysConfirmed"), decidedAtMs });
  }
  let connections: AgentPromotionConnections | null = null;
  if (s.connections !== null) {
    const c = record(s.connections), personalSubscription = str(c, "personalSubscription"), personalKey = str(c, "personalKey"), personalApp = str(c, "personalApp");
    if (!c || !personalSubscription || !PROMOTION_CONNS.has(personalSubscription) || !personalKey || !PROMOTION_CONNS.has(personalKey) || !personalApp || !PROMOTION_APPS.has(personalApp)) throw new WireShapeError();
    connections = { personalSubscription: personalSubscription as AgentPromotionConnectionState, personalKey: personalKey as AgentPromotionConnectionState, personalApp: personalApp as AgentPromotionAppState, ownerPaysConfirmed: requireBoolField(c, "ownerPaysConfirmed") };
  }
  const bothApproved = decisions.some((d) => d.role === "owner" && d.decision === "approve") && decisions.some((d) => d.role === "workspace_admin" && d.decision === "approve");
  if (status === "promoted") {
    if (classification !== "team" || !promoted || connections === null || !bothApproved || (promotedNow && !changed)) throw new WireShapeError();
  } else if (classification !== "personal" || promoted || promotedNow || soleAdminSelfPromotion || coManagingOwnerId !== null || connections !== null || (status === "rejected" && !decisions.some((d) => d.decision === "reject"))) {
    throw new WireShapeError();
  }
  return { schema: AGENT_PROMOTION_SCHEMA, proposalId, agentId, status: status as AgentPromotionStatus, classification: classification as AgentPromotionClassification, coManagingOwnerId, soleAdminSelfPromotion, promoted, promotedNow, changed, decisions, connections };
}
async function postAgentPromotion(path: string, body: Record<string, unknown>, scope: AgentPromotionExpectedScope, signal?: AbortSignal): Promise<AgentPromotionProposal> {
  const startedAs = sessionStamp();
  const raw = await request<unknown>(path, { method: "POST", cache: "no-store", body: JSON.stringify(body), ...(signal ? { signal } : {}) });
  if (!isCurrentSession(startedAs)) throw ownerNotificationSessionAbortError();
  return agentPromotionProposalFromWire(raw, scope);
}
/** OpenAPI `createAgentPromotionProposal`: POST `/promotion-proposals` with closed body and `no-store`. */
export async function createAgentPromotionProposal(workspaceId: string, agentId: string, input: CreateAgentPromotionProposalInput = {}): Promise<AgentPromotionProposal> {
  const ws = workspaceId.trim().toLowerCase(), agent = agentId.trim().toLowerCase();
  if (!ws || !agent) throw new WireShapeError();
  return postAgentPromotion(`/v1/workspaces/${encodeURIComponent(ws)}/agents/${encodeURIComponent(agent)}/promotion-proposals`, buildAgentPromotionBody(input), { agentId: agent }, input.signal);
}
/** OpenAPI `decideAgentPromotionProposal`: POST `/promotion-proposals/{proposalId}/decisions` with closed body and `no-store`. */
export async function decideAgentPromotionProposal(workspaceId: string, agentId: string, proposalId: string, input: DecideAgentPromotionProposalInput): Promise<AgentPromotionProposal> {
  const ws = workspaceId.trim().toLowerCase(), agent = agentId.trim().toLowerCase(), proposal = proposalId.trim().toLowerCase();
  if (!ws || !agent || !proposal) throw new WireShapeError();
  return postAgentPromotion(`/v1/workspaces/${encodeURIComponent(ws)}/agents/${encodeURIComponent(agent)}/promotion-proposals/${encodeURIComponent(proposal)}/decisions`, buildAgentPromotionBody(input, input.decision), { agentId: agent, proposalId: proposal }, input.signal);
}

// ---- Team agent archive & restore (ADR-0229 D1-8·R18·D3 · ADR-0228 D1, #7886) ---
export const TEAM_AGENT_LIFECYCLE_STATUSES = ["active", "resting", "archived"] as const;
export type TeamAgentLifecycleStatus = (typeof TEAM_AGENT_LIFECYCLE_STATUSES)[number];
export type TeamAgentArchiveAction = "archive" | "restore";
export type TeamAgentArchiveFailureKind = "forbidden" | "unavailable" | "conflict" | "error";
export interface TeamAgentLifecycleResponse {
  agentMemberId: string; lifecycleStatus: TeamAgentLifecycleStatus; paused: boolean; pausedByAdmin: boolean;
  archivedAtMs: number | null; restoredAtMs: number | null; changed: boolean;
}
export interface TeamAgentArchiveOptions { signal?: AbortSignal }
export interface TeamAgentArchiveExpectation { agentMemberId?: string; action?: TeamAgentArchiveAction }
const TEAM_AGENT_ARCHIVE_STATUSES: ReadonlySet<string> = new Set<TeamAgentLifecycleStatus>(["active", "resting", "archived"]);

function requiredNullableSafeIntField(source: Record<string, unknown>, key: string): number | null {
  if (!(key in source)) throw new WireShapeError();
  const value = source[key];
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new WireShapeError();
  return value;
}

/** Archived truth comes from `lifecycleStatus` + `archivedAtMs`, never `paused` alone. */
export function isTeamAgentArchived(lifecycle: Pick<TeamAgentLifecycleResponse, "lifecycleStatus" | "archivedAtMs">): boolean {
  return lifecycle.lifecycleStatus === "archived" && lifecycle.archivedAtMs !== null;
}

/** Distinguish permission revocation / guest refusal (401/403), feature-off/missing (404), and 409 conflicts. */
export function classifyTeamAgentArchiveFailure(error: unknown): TeamAgentArchiveFailureKind {
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) return "forbidden";
    if (error.status === 404) return "unavailable";
    if (error.status === 409) return "conflict";
  }
  return "error";
}

/** Parse OpenAPI `TeamAgentLifecycleResponse` with 7-key whitelist and archive/restore invariants. */
export function teamAgentArchiveLifecycleFromWire(value: unknown, expected?: TeamAgentArchiveExpectation): TeamAgentLifecycleResponse {
  const s = responseRecord(value), agentMemberId = requiredIdField(s, "agentMemberId"), status = str(s, "lifecycleStatus");
  if (!status || !TEAM_AGENT_ARCHIVE_STATUSES.has(status)) throw new WireShapeError();
  const lifecycleStatus = status as TeamAgentLifecycleStatus;
  const paused = requireBoolField(s, "paused"), pausedByAdmin = requireBoolField(s, "pausedByAdmin");
  const archivedAtMs = requiredNullableSafeIntField(s, "archivedAtMs"), restoredAtMs = requiredNullableSafeIntField(s, "restoredAtMs");
  const changed = requireBoolField(s, "changed");
  if (pausedByAdmin && !paused) throw new WireShapeError();
  if (expected?.agentMemberId !== undefined && !uuidEq(agentMemberId, expected.agentMemberId)) throw new WireShapeError();
  if (lifecycleStatus === "archived") { if (archivedAtMs === null) throw new WireShapeError(); }
  else if (archivedAtMs !== null || (lifecycleStatus === "active" && paused) || (lifecycleStatus === "resting" && !paused)) throw new WireShapeError();
  if (expected?.action === "archive" && lifecycleStatus !== "archived") throw new WireShapeError();
  if (expected?.action === "restore" && (lifecycleStatus === "archived" || (changed && restoredAtMs === null))) throw new WireShapeError();
  return { agentMemberId, lifecycleStatus, paused, pausedByAdmin, archivedAtMs, restoredAtMs, changed };
}

async function postTeamAgentArchiveAction(workspaceId: string, agentMemberId: string, action: TeamAgentArchiveAction, options: TeamAgentArchiveOptions = {}): Promise<TeamAgentLifecycleResponse> {
  const ws = workspaceId.trim().toLowerCase(), agent = agentMemberId.trim().toLowerCase();
  if (!ws || !agent) throw new WireShapeError();
  const startedAs = sessionStamp();
  const raw = await request<unknown>(`/v1/workspaces/${encodeURIComponent(ws)}/agents/${encodeURIComponent(agent)}/${action}`, { method: "POST", cache: "no-store", ...(options.signal ? { signal: options.signal } : {}) });
  if (!isCurrentSession(startedAs)) throw ownerNotificationSessionAbortError();
  return teamAgentArchiveLifecycleFromWire(raw, { agentMemberId: agent, action });
}

/** OpenAPI `archiveTeamAgent` / `restoreTeamAgent`: POST `/v1/workspaces/{ws}/agents/{agent}/{archive|restore}`. */
export function archiveTeamAgent(workspaceId: string, agentMemberId: string, options: TeamAgentArchiveOptions = {}): Promise<TeamAgentLifecycleResponse> {
  return postTeamAgentArchiveAction(workspaceId, agentMemberId, "archive", options);
}
export function restoreTeamAgent(workspaceId: string, agentMemberId: string, options: TeamAgentArchiveOptions = {}): Promise<TeamAgentLifecycleResponse> {
  return postTeamAgentArchiveAction(workspaceId, agentMemberId, "restore", options);
}

// ---- Channel access request decisions (ADR-0229 R23·R24·R28·R29·R31·D3, #7891) ---
export const CHANNEL_ACCESS_DECISION_ALREADY_DECIDED_CODE = "access_request_already_decided" as const;
export const CHANNEL_ACCESS_DECISION_ARCHIVED_CODE = "channel_archived" as const;
export const CHANNEL_ACCESS_DECISION_LAYER_DISABLED_CODE = "channel_access_layer_disabled" as const;
export type ChannelAccessDecisionExecutionPlace = "local_machine" | "same_server" | "shared_runner" | "dedicated_runner" | "external_connection";
export type ChannelAccessDecisionRequestedTier = "since_approved" | "history";
export type ChannelAccessDecisionReadTier = "mention_thread" | "since_approved" | "history";
export type ChannelAccessDecisionRequesterKind = "human" | "agent";
export type ChannelAccessDecisionStatus = "approved" | "declined";
export type ChannelAccessDecisionMode = "in_channel" | "out_of_channel_fallback";
export type ChannelAccessDecisionGrantSource = "legacy_team_migration" | "direct_channel_add" | "access_request";
export type ChannelAccessDecisionFailureKind = "already_decided" | "archived" | "conflict" | "forbidden" | "not_found" | "error";
export interface DecideChannelAccessRequestBody { approve: boolean }
export interface DecideChannelAccessRequestOptions { signal?: AbortSignal }
export interface ChannelAccessDecisionExpectation { workspaceId?: string; requestId?: string; approve?: boolean }
export interface ChannelAccessDecisionRequest {
  id: string; workspaceId: string; agentMemberId: string; agentDisplayName: string; agentHandle: string;
  ownerMemberId: string | null; ownerDisplayName: string | null; executionPlace: ChannelAccessDecisionExecutionPlace;
  channelId?: string; channelName?: string; requestedTier: ChannelAccessDecisionRequestedTier; ownerIsChannelMember: boolean;
  requesterKind: ChannelAccessDecisionRequesterKind; requestedByMemberId: string; cardMessageId?: string;
  status: ChannelAccessDecisionStatus; decidedByMemberId: string; decidedAtMs: number;
  approvedGrantId: string | null; decidedAsFallback: boolean; decisionMode: ChannelAccessDecisionMode; createdAtMs: number;
}
export interface ChannelAccessDecisionGrantSummary {
  id: string; channelId?: string; agentMemberId: string; tier: ChannelAccessDecisionReadTier;
  grantSource: ChannelAccessDecisionGrantSource; approvedByMemberId: string | null; approvedAtMs: number;
}
export interface DecideChannelAccessRequestResponse { changed: boolean; request: ChannelAccessDecisionRequest; grant?: ChannelAccessDecisionGrantSummary }
const DECISION_PLACES = new Set(["local_machine", "same_server", "shared_runner", "dedicated_runner", "external_connection"]);
const DECISION_REQ_TIERS = new Set(["since_approved", "history"]), DECISION_READ_TIERS = new Set(["mention_thread", "since_approved", "history"]), DECISION_GRANT_SOURCES = new Set(["legacy_team_migration", "direct_channel_add", "access_request"]);
const reqNullableId = (s: Record<string, unknown>, k: string): string | null => { if (!(k in s)) throw new WireShapeError(); const v = s[k]; if (v === null) return null; if (typeof v !== "string" || !v.trim()) throw new WireShapeError(); return v.trim().toLowerCase(); };
const reqNullableStr = (s: Record<string, unknown>, k: string): string | null => { if (!(k in s)) throw new WireShapeError(); const v = s[k]; if (v === null) return null; if (typeof v !== "string") throw new WireShapeError(); return v; };

/** Closed 1-key body for `decideChannelAccessRequest` preserving boolean `approve` verbatim. */
export function buildDecideChannelAccessRequestBody(approve: boolean): DecideChannelAccessRequestBody { if (typeof approve !== "boolean") throw new RangeError("Invalid approve flag"); return { approve }; }
/** True iff the server refused an opposite decision with `409 access_request_already_decided`. */
export function isChannelAccessAlreadyDecidedError(error: unknown): boolean { return error instanceof ApiError && error.status === 409 && error.code === CHANNEL_ACCESS_DECISION_ALREADY_DECIDED_CODE; }
/** Classify decision refusals without ever turning archived, revoked, or guest failures into success. */
export function classifyChannelAccessDecisionFailure(error: unknown): ChannelAccessDecisionFailureKind {
  if (!(error instanceof ApiError)) return "error";
  if (error.status === 401 || error.status === 403) return "forbidden";
  if (error.status === 404) return "not_found";
  return error.status === 409 ? (error.code === CHANNEL_ACCESS_DECISION_ALREADY_DECIDED_CODE ? "already_decided" : error.code === CHANNEL_ACCESS_DECISION_ARCHIVED_CODE ? "archived" : "conflict") : "error";
}
/** Parse OpenAPI `DecideChannelAccessRequestResponse` enforcing request id, status, grant, and fallback redaction. */
export function decideChannelAccessRequestFromWire(value: unknown, expected?: ChannelAccessDecisionExpectation): DecideChannelAccessRequestResponse {
  const s = responseRecord(value), changed = requireBoolField(s, "changed"), r = record(s.request);
  if (r === null) throw new WireShapeError();
  const id = requiredIdField(r, "id"), workspaceId = requiredIdField(r, "workspaceId"), agentMemberId = requiredIdField(r, "agentMemberId"), requestedByMemberId = requiredIdField(r, "requestedByMemberId");
  if ((expected?.requestId !== undefined && !uuidEq(id, expected.requestId)) || (expected?.workspaceId !== undefined && !uuidEq(workspaceId, expected.workspaceId))) throw new WireShapeError();
  const agentDisplayName = str(r, "agentDisplayName"), agentHandle = str(r, "agentHandle"), executionPlace = str(r, "executionPlace"), requestedTier = str(r, "requestedTier"), requesterKind = str(r, "requesterKind"), status = str(r, "status"), decisionMode = str(r, "decisionMode"), createdAtMs = num(r, "createdAtMs"), decidedAtMs = num(r, "decidedAtMs");
  if (agentDisplayName === undefined || agentHandle === undefined || !executionPlace || !DECISION_PLACES.has(executionPlace) || !requestedTier || !DECISION_REQ_TIERS.has(requestedTier) || (requesterKind !== "human" && requesterKind !== "agent") || (status !== "approved" && status !== "declined") || (decisionMode !== "in_channel" && decisionMode !== "out_of_channel_fallback") || createdAtMs === undefined || !Number.isSafeInteger(createdAtMs) || decidedAtMs === undefined || !Number.isSafeInteger(decidedAtMs)) throw new WireShapeError();
  if ((expected?.approve === true && status !== "approved") || (expected?.approve === false && status !== "declined")) throw new WireShapeError();
  const decidedByMemberId = requiredIdField(r, "decidedByMemberId"), approvedGrantId = reqNullableId(r, "approvedGrantId");
  if ((status === "approved" && approvedGrantId === null) || (status === "declined" && approvedGrantId !== null)) throw new WireShapeError();
  const ownerMemberId = reqNullableId(r, "ownerMemberId"), ownerDisplayName = reqNullableStr(r, "ownerDisplayName"), ownerIsChannelMember = requireBoolField(r, "ownerIsChannelMember"), decidedAsFallback = requireBoolField(r, "decidedAsFallback");
  let channelId: string | undefined, channelName: string | undefined, cardMessageId: string | undefined;
  if (decisionMode === "out_of_channel_fallback") { if (r.channelId !== undefined || r.channelName !== undefined || r.cardMessageId !== undefined) throw new WireShapeError(); }
  else { channelId = requiredIdField(r, "channelId"); channelName = str(r, "channelName"); if (channelName === undefined) throw new WireShapeError(); if (r.cardMessageId !== undefined) cardMessageId = requiredIdField(r, "cardMessageId"); }
  let grant: ChannelAccessDecisionGrantSummary | undefined;
  if (s.grant !== undefined) {
    if (status !== "approved") throw new WireShapeError();
    const g = record(s.grant); if (g === null) throw new WireShapeError();
    const grantId = requiredIdField(g, "id"), grantAgentId = requiredIdField(g, "agentMemberId"), tier = str(g, "tier"), grantSource = str(g, "grantSource"), approvedAtMs = num(g, "approvedAtMs");
    if (!uuidEq(grantAgentId, agentMemberId) || (changed && (approvedGrantId === null || !uuidEq(grantId, approvedGrantId))) || !tier || !DECISION_READ_TIERS.has(tier) || (changed && tier !== requestedTier) || !grantSource || !DECISION_GRANT_SOURCES.has(grantSource) || approvedAtMs === undefined || !Number.isSafeInteger(approvedAtMs)) throw new WireShapeError();
    let grantChannelId: string | undefined;
    if (decisionMode === "out_of_channel_fallback") { if (g.channelId !== undefined) throw new WireShapeError(); }
    else { grantChannelId = requiredIdField(g, "channelId"); if (!uuidEq(grantChannelId, channelId)) throw new WireShapeError(); }
    grant = { id: grantId, ...(grantChannelId === undefined ? {} : { channelId: grantChannelId }), agentMemberId: grantAgentId, tier: tier as ChannelAccessDecisionReadTier, grantSource: grantSource as ChannelAccessDecisionGrantSource, approvedByMemberId: reqNullableId(g, "approvedByMemberId"), approvedAtMs };
  } else if (status === "approved" && changed) throw new WireShapeError();
  return {
    changed, ...(grant === undefined ? {} : { grant }),
    request: { id, workspaceId, agentMemberId, agentDisplayName, agentHandle, ownerMemberId, ownerDisplayName, executionPlace: executionPlace as ChannelAccessDecisionExecutionPlace, ...(channelId === undefined ? {} : { channelId }), ...(channelName === undefined ? {} : { channelName }), requestedTier: requestedTier as ChannelAccessDecisionRequestedTier, ownerIsChannelMember, requesterKind, requestedByMemberId, ...(cardMessageId === undefined ? {} : { cardMessageId }), status, decidedByMemberId, decidedAtMs, approvedGrantId, decidedAsFallback, decisionMode, createdAtMs },
  };
}
/** OpenAPI `decideChannelAccessRequest`: POST `/v1/workspaces/{ws}/channel-access-requests/{requestId}/decision` with closed `{ approve }` body. */
export async function decideChannelAccessRequest(workspaceId: string, requestId: string, approve: boolean, options: DecideChannelAccessRequestOptions = {}): Promise<DecideChannelAccessRequestResponse> {
  const ws = workspaceId.trim().toLowerCase(), reqId = requestId.trim().toLowerCase();
  if (!ws || !reqId) throw new WireShapeError();
  const body = buildDecideChannelAccessRequestBody(approve), startedAs = sessionStamp();
  const raw = await request<unknown>(`/v1/workspaces/${encodeURIComponent(ws)}/channel-access-requests/${encodeURIComponent(reqId)}/decision`, { method: "POST", cache: "no-store", body: JSON.stringify(body), ...(options.signal ? { signal: options.signal } : {}) });
  if (!isCurrentSession(startedAs)) throw ownerNotificationSessionAbortError();
  return decideChannelAccessRequestFromWire(raw, { workspaceId: ws, requestId: reqId, approve });
}

// ---- Inbox projection (ADR-0199 D6, E3 #3684) -------------------------------
// GET  /v1/workspaces/{ws}/inbox?filter=&cursor=&limit=&muted=
// PUT  /v1/workspaces/{ws}/inbox/{id}/read
// POST /v1/workspaces/{ws}/inbox/read-all?filter=&muted=
//
// A server older than E2 answers 404 to the GET. Callers tell that apart from an
// outage with `isInboxAbsent` and fall back to the composed mailbox.

export async function fetchInbox(
  workspaceId: string,
  query: InboxQuery = {}
): Promise<ServerInboxPage> {
  const res = await request<unknown>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/inbox${inboxQueryString(query)}`
  );
  const page = parseInboxPage(res);
  if (page === null) throw new WireShapeError();
  return page;
}

export async function markInboxItemRead(
  workspaceId: string,
  itemId: string
): Promise<InboxItemReadResult> {
  const res = await request<unknown>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/inbox/${encodeURIComponent(itemId)}/read`,
    { method: "PUT" }
  );
  const done = parseInboxItemRead(res);
  if (done === null) throw new WireShapeError();
  return done;
}

export async function markInboxReadAll(
  workspaceId: string,
  query: Pick<InboxQuery, "filter" | "muted"> = {}
): Promise<InboxReadAllResult> {
  const res = await request<unknown>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/inbox/read-all${inboxQueryString(query)}`,
    { method: "POST" }
  );
  const done = parseInboxReadAll(res);
  if (done === null) throw new WireShapeError();
  return done;
}

/** True when the server has no inbox projection (404), false for any other failure. */
export function isInboxAbsent(error: unknown): boolean {
  return error instanceof ApiError && isInboxAbsentStatus(error.status);
}


/**
 * ADR-0199 증보 3 (A1 #7508 · A2 #7509): request a privacy-preserving mention
 * re-notification for an eligible source message. Sends only `clientRequestId`.
 */
export async function requestMentionRenotify(
  workspaceId: string,
  messageId: string,
  clientRequestId: string
): Promise<MentionRenotifyReceipt> {
  const res = await request<unknown>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/messages/${encodeURIComponent(messageId)}/mention-renotify`,
    {
      method: "POST",
      body: JSON.stringify({ clientRequestId }),
    }
  );
  const parsed = parseMentionRenotifyResponse(res);
  if (parsed === null) throw new WireShapeError();
  return parsed;
}

/** ADR-0217: any human DM participant may remove a consented agent. */
export async function removeDmAgent(workspaceId: string, channelId: string, agentId: string): Promise<void> {
  await request<unknown>(`/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/dm-agents/${encodeURIComponent(agentId)}`, { method: "DELETE" });
}

/** ADR-0217 증보: the person who called an agent asks again after nobody answered in time. The new request arrives as new cards. */
export async function askDmAgentAgain(workspaceId: string, channelId: string, admissionId: string): Promise<void> {
  await request<unknown>(`/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/dm-agent-requests/${encodeURIComponent(admissionId)}/again`, { method: "POST" });
}

// ---- Agent ownership transitions: transfer & revert (ADR-0229 D1-4·R16, #7880) ---
export const AGENT_OWNERSHIP_TRANSITION_SCHEMA = "momo.agent.ownership_transition.v1" as const;
export const AGENT_OWNERSHIP_TRANSITION_KINDS = ["transfer_to_team", "revert_to_personal"] as const;
export type AgentOwnershipTransitionKind = (typeof AGENT_OWNERSHIP_TRANSITION_KINDS)[number];
export type AgentOwnershipClassification = "personal" | "team";
export type OwnershipPersonalConnectionState = "none" | "detached" | "retained";
export type OwnershipPersonalAppState = "none" | "detached" | "retained_suspended" | "restored";
const OWNERSHIP_CONN_STATES: ReadonlySet<string> = new Set(["none", "detached", "retained"]);
const OWNERSHIP_APP_STATES: ReadonlySet<string> = new Set(["none", "detached", "retained_suspended", "restored"]);
export interface OwnershipTransitionConnections { personalSubscription: OwnershipPersonalConnectionState; personalKey: OwnershipPersonalConnectionState; personalApp: OwnershipPersonalAppState; ownerPaysConfirmed: boolean }
export interface DetachedTeamConnections { providerPinDetached: boolean; modelSourceReset: boolean; executionProfileReset: boolean; waitingTeamTurnsCancelled: number; teammateCallsDisabled: boolean }
export interface AgentOwnershipTransitionResponse {
  schema: typeof AGENT_OWNERSHIP_TRANSITION_SCHEMA; transitionId: string; agentId: string;
  transitionKind: AgentOwnershipTransitionKind; classification: AgentOwnershipClassification;
  coManagingOwnerId: string | null; sourcePromotionProposalId: string | null;
  connections: OwnershipTransitionConnections; detachedTeamConnections?: DetachedTeamConnections;
  teamMemoryAllowed: boolean; remainingGrantCount: number; notifiedRecipientCount: number; changed: boolean;
}
export interface TransferAgentToTeamBody { keepPersonalSubscription: boolean; keepPersonalKey: boolean; ownerPaysConfirmed: boolean }
export interface TransferAgentToTeamOptions { keepPersonalSubscription?: boolean; keepPersonalKey?: boolean; ownerPaysConfirmed?: boolean; signal?: AbortSignal }
export interface RevertAgentToPersonalOptions { signal?: AbortSignal }
export interface AgentOwnershipTransitionScope { agentId?: string; transitionKind?: AgentOwnershipTransitionKind }
const reqBool = (s: Record<string, unknown>, k: string): boolean => { const v = bool(s, k); if (v === undefined) throw new WireShapeError(); return v; };
const reqNonNegInt = (s: Record<string, unknown>, k: string): number => { const v = num(s, k); if (v === undefined || !Number.isSafeInteger(v) || v < 0) throw new WireShapeError(); return v; };

/** Closed 3-key body for `transferAgentToTeam` without promotion's `keepPersonalApp`. */
export function buildTransferAgentToTeamBody(options: Omit<TransferAgentToTeamOptions, "signal"> = {}): TransferAgentToTeamBody {
  const keepPersonalSubscription = options.keepPersonalSubscription ?? false, keepPersonalKey = options.keepPersonalKey ?? false, ownerPaysConfirmed = options.ownerPaysConfirmed ?? false;
  if (typeof keepPersonalSubscription !== "boolean" || typeof keepPersonalKey !== "boolean" || typeof ownerPaysConfirmed !== "boolean") throw new RangeError("Invalid transfer retention flags");
  if ((keepPersonalSubscription || keepPersonalKey) && !ownerPaysConfirmed) throw new RangeError("ownerPaysConfirmed is required when retaining personal subscription or key");
  return { keepPersonalSubscription, keepPersonalKey, ownerPaysConfirmed };
}

/** Parse OpenAPI `AgentOwnershipTransitionResponse` with strict kind, target, and enum checks. */
export function agentOwnershipTransitionFromWire(value: unknown, expected?: AgentOwnershipTransitionScope): AgentOwnershipTransitionResponse {
  const src = responseRecord(value);
  if (str(src, "schema") !== AGENT_OWNERSHIP_TRANSITION_SCHEMA) throw new WireShapeError();
  const transitionId = requiredIdField(src, "transitionId"), agentId = requiredIdField(src, "agentId");
  const kind = str(src, "transitionKind"), classification = str(src, "classification");
  if ((kind !== "transfer_to_team" && kind !== "revert_to_personal") || (classification !== "personal" && classification !== "team")) throw new WireShapeError();
  if ((expected?.agentId && !uuidEq(agentId, expected.agentId)) || (expected?.transitionKind && kind !== expected.transitionKind)) throw new WireShapeError();
  if ((kind === "transfer_to_team" && classification !== "team") || (kind === "revert_to_personal" && classification !== "personal")) throw new WireShapeError();
  if (src.coManagingOwnerId !== null) throw new WireShapeError();
  const rawProp = src.sourcePromotionProposalId;
  const sourcePromotionProposalId = rawProp === null ? null : typeof rawProp === "string" && rawProp.trim() ? rawProp.trim().toLowerCase() : undefined;
  if (sourcePromotionProposalId === undefined || (kind === "revert_to_personal" && sourcePromotionProposalId === null)) throw new WireShapeError();
  const conn = record(src.connections);
  if (conn === null) throw new WireShapeError();
  const personalSubscription = str(conn, "personalSubscription"), personalKey = str(conn, "personalKey"), personalApp = str(conn, "personalApp");
  if (!personalSubscription || !OWNERSHIP_CONN_STATES.has(personalSubscription) || !personalKey || !OWNERSHIP_CONN_STATES.has(personalKey) || !personalApp || !OWNERSHIP_APP_STATES.has(personalApp)) throw new WireShapeError();
  if (kind === "transfer_to_team" && (personalApp === "retained_suspended" || personalApp === "restored")) throw new WireShapeError();
  const connections: OwnershipTransitionConnections = {
    personalSubscription: personalSubscription as OwnershipPersonalConnectionState, personalKey: personalKey as OwnershipPersonalConnectionState,
    personalApp: personalApp as OwnershipPersonalAppState, ownerPaysConfirmed: reqBool(conn, "ownerPaysConfirmed"),
  };
  let detachedTeamConnections: DetachedTeamConnections | undefined;
  if (kind === "revert_to_personal") {
    const dt = record(src.detachedTeamConnections);
    if (dt === null) throw new WireShapeError();
    detachedTeamConnections = {
      providerPinDetached: reqBool(dt, "providerPinDetached"), modelSourceReset: reqBool(dt, "modelSourceReset"),
      executionProfileReset: reqBool(dt, "executionProfileReset"), waitingTeamTurnsCancelled: reqNonNegInt(dt, "waitingTeamTurnsCancelled"),
      teammateCallsDisabled: reqBool(dt, "teammateCallsDisabled"),
    };
  } else if (src.detachedTeamConnections !== undefined) throw new WireShapeError();
  return {
    schema: AGENT_OWNERSHIP_TRANSITION_SCHEMA, transitionId, agentId, transitionKind: kind, classification, coManagingOwnerId: null,
    sourcePromotionProposalId, connections, ...(detachedTeamConnections === undefined ? {} : { detachedTeamConnections }),
    teamMemoryAllowed: reqBool(src, "teamMemoryAllowed"), remainingGrantCount: reqNonNegInt(src, "remainingGrantCount"),
    notifiedRecipientCount: reqNonNegInt(src, "notifiedRecipientCount"), changed: reqBool(src, "changed"),
  };
}

async function postAgentOwnershipTransition(
  workspaceId: string, agentId: string, transitionKind: AgentOwnershipTransitionKind, body: Record<string, unknown>, signal?: AbortSignal
): Promise<AgentOwnershipTransitionResponse> {
  const ws = workspaceId.trim().toLowerCase(), agent = agentId.trim().toLowerCase();
  if (ws === "" || agent === "") throw new WireShapeError();
  const slug = transitionKind === "transfer_to_team" ? "transfer-to-team" : "revert-to-personal";
  const path = `/v1/workspaces/${encodeURIComponent(ws)}/agents/${encodeURIComponent(agent)}/${slug}`;
  const startedAs = sessionStamp();
  const raw = await request<unknown>(path, { method: "POST", body: JSON.stringify(body), cache: "no-store", ...(signal ? { signal } : {}) });
  if (!isCurrentSession(startedAs)) {
    const msg = "Session changed while applying agent ownership transition.";
    if (typeof DOMException === "function") throw new DOMException(msg, "AbortError");
    const err = new Error(msg); err.name = "AbortError"; throw err;
  }
  return agentOwnershipTransitionFromWire(raw, { agentId: agent, transitionKind });
}

/** OpenAPI `transferAgentToTeam`: closed 3-key body, no `keepPersonalApp`. */
export async function transferAgentToTeam(workspaceId: string, agentId: string, options: TransferAgentToTeamOptions = {}): Promise<AgentOwnershipTransitionResponse> {
  return postAgentOwnershipTransition(workspaceId, agentId, "transfer_to_team", { ...buildTransferAgentToTeamBody(options) }, options.signal);
}
/** OpenAPI `revertAgentToPersonal`: empty JSON object body only. */
export async function revertAgentToPersonal(workspaceId: string, agentId: string, options: RevertAgentToPersonalOptions = {}): Promise<AgentOwnershipTransitionResponse> {
  return postAgentOwnershipTransition(workspaceId, agentId, "revert_to_personal", {}, options.signal);
}

// ---- Archived channel list separation (ADR-0229 D1-8·R19·R20, #7883) --------
export const CHANNEL_LIST_MIN_LIMIT = 1;
export const CHANNEL_LIST_DEFAULT_LIMIT = 200;
export const CHANNEL_LIST_MAX_LIMIT = 500;
export interface ListArchivedChannelsOptions { limit?: number; signal?: AbortSignal }
export interface ChannelListPartition { active: Channel[]; archived: Channel[] }

function optionalTyped<T>(source: Record<string, unknown>, key: string, kind: "string" | "boolean"): T | undefined {
  const value = source[key];
  if (value == null) return undefined;
  if (typeof value !== kind) throw new WireShapeError();
  return value as T;
}

function decodeArchivedListChannelRow(value: unknown): Channel {
  const source = record(value);
  if (source === null) throw new WireShapeError();
  const kind = str(source, "kind"), muted = bool(source, "muted");
  if ((kind !== "public" && kind !== "private" && kind !== "dm") || muted === undefined) throw new WireShapeError();
  const name = optionalTyped<string>(source, "name", "string"), topic = optionalTyped<string>(source, "topic", "string");
  const isGroup = optionalTyped<boolean>(source, "isGroup", "boolean");
  const dmKey = optionalTyped<string>(source, "dmKey", "string"), archivedAtMs = optionalSafeIntField(source, "archivedAtMs");
  const mutedUntilMs = optionalSafeIntField(source, "mutedUntilMs");
  const browseListed = optionalTyped<boolean>(source, "browseListed", "boolean"), isDefault = optionalTyped<boolean>(source, "isDefault", "boolean");
  const memberIds = source.memberIds == null ? undefined : stringArrayField(source, "memberIds");
  if (memberIds === null) throw new WireShapeError();
  return {
    id: requiredIdField(source, "id"), workspaceId: requiredIdField(source, "workspaceId"),
    kind, muted, activeHuddle: channelActiveHuddleFromWire(source.active_huddle),
    ...(mutedUntilMs === undefined ? {} : { mutedUntilMs }),
    ...(name === undefined ? {} : { name }), ...(topic === undefined ? {} : { topic }),
    ...(isGroup === undefined ? {} : { isGroup }),
    ...(dmKey === undefined ? {} : { dmKey }), ...(memberIds === undefined ? {} : { memberIds }),
    ...(archivedAtMs === undefined ? {} : { archivedAtMs }),
    ...(browseListed === undefined ? {} : { browseListed }), ...(isDefault === undefined ? {} : { isDefault }),
  };
}

/** Partition `GET .../channels?include_archived=true` into active and archived candidates with 0 duplicates. */
export function channelsWithArchivedFromWire(value: unknown, expectedWorkspaceId?: string): ChannelListPartition {
  const rawList = arrayField(responseRecord(value), "channels");
  if (rawList === null) throw new WireShapeError();
  let expectedWs = expectedWorkspaceId?.trim().toLowerCase() || undefined;
  const seenIds = new Set<string>(), active: Channel[] = [], archived: Channel[] = [];
  for (const entry of rawList) {
    const row = decodeArchivedListChannelRow(entry);
    if (expectedWs === undefined) expectedWs = row.workspaceId;
    else if (row.workspaceId !== expectedWs) throw new WireShapeError();
    if (seenIds.has(row.id)) continue;
    seenIds.add(row.id);
    if (row.archivedAtMs !== undefined) { if (row.kind !== "dm") archived.push(row); } else active.push(row);
  }
  return { active, archived };
}

/** Return only archived non-DM candidates from an `include_archived=true` wire payload. */
export function archivedChannelsFromWire(value: unknown, expectedWorkspaceId?: string): Channel[] {
  return channelsWithArchivedFromWire(value, expectedWorkspaceId).archived;
}

/** OpenAPI `listChannels` with `include_archived=true`, separated from default `listChannels`. */
export async function listArchivedChannels(workspaceId: string, options: ListArchivedChannelsOptions = {}): Promise<Channel[]> {
  const ws = workspaceId.trim().toLowerCase();
  if (ws === "") throw new WireShapeError();
  const query = new URLSearchParams({ include_archived: "true" });
  if (options.limit !== undefined) {
    if (!Number.isFinite(options.limit)) throw new RangeError("Invalid channel list limit");
    query.set("limit", String(Math.min(CHANNEL_LIST_MAX_LIMIT, Math.max(CHANNEL_LIST_MIN_LIMIT, Math.trunc(options.limit)))));
  }
  const startedAs = sessionStamp();
  const raw = await request<unknown>(`/v1/workspaces/${encodeURIComponent(ws)}/channels?${query.toString()}`, {
    cache: "no-store", ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!isCurrentSession(startedAs)) {
    const msg = "Session changed while reading archived channels.";
    throw typeof DOMException === "function" ? new DOMException(msg, "AbortError") : Object.assign(new Error(msg), { name: "AbortError" });
  }
  return archivedChannelsFromWire(raw, ws);
}

// ---- Team agent rest & wake (ADR-0229 D1-8 · R17 · D3, ADR-0228 D1, #7885) -
// Shares `TEAM_AGENT_LIFECYCLE_STATUSES`, `TeamAgentLifecycleStatus`, and `TeamAgentLifecycleResponse` declared above (#7886).
const TEAM_AGENT_LIFECYCLE_STATUS_SET: ReadonlySet<string> = new Set(TEAM_AGENT_LIFECYCLE_STATUSES);
export const TEAM_AGENT_HIGHER_STOP_ACTIVE_CODE = "team_agent_higher_stop_active" as const;
export const TEAM_AGENT_ARCHIVED_CODE = "team_agent_archived" as const;
export const TEAM_AGENT_REQUIRED_CODE = "team_agent_required" as const;
export interface TeamAgentRestWakeOptions { signal?: AbortSignal }
export interface TeamAgentLifecycleExpectation { agentMemberId?: string; action?: "rest" | "wake" }

/** True when wake was refused because a higher-level stop (`paused_by_admin` or suspension) is active. */
export function isTeamAgentHigherStopError(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status === 409 && error.code === TEAM_AGENT_HIGHER_STOP_ACTIVE_CODE;
}
function nullableSafeIntField(source: Record<string, unknown>, key: string): number | null {
  if (!(key in source)) throw new WireShapeError();
  const value = source[key];
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new WireShapeError();
  return value;
}

/** Parse OpenAPI `TeamAgentLifecycleResponse` with whitelist copy and action/state consistency checks. */
export function teamAgentLifecycleFromWire(value: unknown, expected?: TeamAgentLifecycleExpectation): TeamAgentLifecycleResponse {
  const source = responseRecord(value), agentMemberId = requiredIdField(source, "agentMemberId");
  const expectedAgent = expected?.agentMemberId?.trim().toLowerCase() || undefined;
  if (expectedAgent !== undefined && agentMemberId !== expectedAgent) throw new WireShapeError();
  const lifecycleStatus = str(source, "lifecycleStatus"), paused = bool(source, "paused");
  const pausedByAdmin = bool(source, "pausedByAdmin"), changed = bool(source, "changed");
  if (!lifecycleStatus || !TEAM_AGENT_LIFECYCLE_STATUS_SET.has(lifecycleStatus) || paused === undefined || pausedByAdmin === undefined || changed === undefined) throw new WireShapeError();
  const archivedAtMs = nullableSafeIntField(source, "archivedAtMs"), restoredAtMs = nullableSafeIntField(source, "restoredAtMs");
  if ((!paused && pausedByAdmin) || (lifecycleStatus === "active" && (paused || archivedAtMs !== null)) ||
    (lifecycleStatus === "resting" && (!paused || archivedAtMs !== null)) || (lifecycleStatus === "archived" && archivedAtMs === null) ||
    (expected?.action === "rest" && lifecycleStatus !== "resting") || (expected?.action === "wake" && lifecycleStatus !== "active")) {
    throw new WireShapeError();
  }
  return { agentMemberId, lifecycleStatus: lifecycleStatus as TeamAgentLifecycleStatus, paused, pausedByAdmin, archivedAtMs, restoredAtMs, changed };
}

async function postTeamAgentRestWake(
  workspaceId: string, agentMemberId: string, action: "rest" | "wake", options: TeamAgentRestWakeOptions = {}
): Promise<TeamAgentLifecycleResponse> {
  const ws = workspaceId.trim().toLowerCase(), agent = agentMemberId.trim().toLowerCase();
  if (!ws || !agent) throw new WireShapeError();
  const startedAs = sessionStamp();
  const raw = await request<unknown>(
    `/v1/workspaces/${encodeURIComponent(ws)}/agents/${encodeURIComponent(agent)}/${action}`,
    { method: "POST", cache: "no-store", ...(options.signal ? { signal: options.signal } : {}) }
  );
  if (!isCurrentSession(startedAs)) {
    throw typeof DOMException === "function" ? new DOMException("Session changed during team agent action.", "AbortError") : Object.assign(new Error("Session changed during team agent action."), { name: "AbortError" });
  }
  return teamAgentLifecycleFromWire(raw, { agentMemberId: agent, action });
}

/** OpenAPI `restTeamAgent`: POST `/v1/workspaces/{ws}/agents/{agent}/rest` (separate from `putAgentPause`). */
export const restTeamAgent = (workspaceId: string, agentMemberId: string, options?: TeamAgentRestWakeOptions): Promise<TeamAgentLifecycleResponse> =>
  postTeamAgentRestWake(workspaceId, agentMemberId, "rest", options);
/** OpenAPI `wakeTeamAgent`: POST `/v1/workspaces/{ws}/agents/{agent}/wake` (separate from `putAgentPause`). */
export const wakeTeamAgent = (workspaceId: string, agentMemberId: string, options?: TeamAgentRestWakeOptions): Promise<TeamAgentLifecycleResponse> =>
  postTeamAgentRestWake(workspaceId, agentMemberId, "wake", options);

// ---- Channel archive & unarchive (ADR-0229 D1-8·R19·D3 · ADR-0225, #7884) --
export const CHANNEL_ARCHIVE_CONFLICT_CODES = [
  "default_channel_not_archivable", "channel_not_archived", "channel_name_conflict", "general_channel_locked",
] as const;
export type ChannelArchiveConflictCode = (typeof CHANNEL_ARCHIVE_CONFLICT_CODES)[number];
export type ChannelArchiveAction = "archive" | "unarchive";
export interface ChannelArchiveRequestOptions { signal?: AbortSignal }
export interface UnarchiveChannelOptions extends ChannelArchiveRequestOptions { name?: string }
export interface UnarchiveChannelBody { name?: string }
export interface ChannelArchiveWireExpected { action: ChannelArchiveAction; workspaceId?: string; channelId?: string }

/** Closed 1-key body for `POST .../unarchive`: omits `name` when unnamed, never appends suffixes. */
export function buildUnarchiveChannelBody(options?: Pick<UnarchiveChannelOptions, "name">): UnarchiveChannelBody {
  if (options === undefined || options.name === undefined) return {};
  if (typeof options.name !== "string" || options.name.trim() === "") throw new RangeError("Replacement channel name must be a non-empty string");
  return { name: options.name };
}

function optionalWireField<T>(source: Record<string, unknown>, key: string, kind: "string" | "boolean"): T | undefined {
  const v = source[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== kind) throw new WireShapeError();
  return v as T;
}

/** Parse `UpdateChannelResponse` (`{ channel }`) for archive/unarchive; whitelist-copies permitted `Channel` keys. */
export function channelArchiveResultFromWire(value: unknown, expected: ChannelArchiveWireExpected): Channel {
  const raw = record(responseRecord(value).channel);
  if (raw === null) throw new WireShapeError();
  const id = requiredIdField(raw, "id"), workspaceId = requiredIdField(raw, "workspaceId"), kind = str(raw, "kind"), muted = bool(raw, "muted");
  if ((kind !== "public" && kind !== "private") || muted === undefined || raw.isGroup === true || (raw.dmKey !== undefined && raw.dmKey !== null)) throw new WireShapeError();
  const expectedWs = expected.workspaceId?.trim().toLowerCase() || undefined, expectedCh = expected.channelId?.trim().toLowerCase() || undefined;
  if ((expectedWs !== undefined && workspaceId !== expectedWs) || (expectedCh !== undefined && id !== expectedCh)) throw new WireShapeError();
  const mutedUntilMs = optionalSafeIntField(raw, "mutedUntilMs");
  const archivedAtMs = optionalSafeIntField(raw, "archivedAtMs"), isDefault = optionalWireField<boolean>(raw, "isDefault", "boolean");
  if ((expected.action === "archive" && (archivedAtMs === undefined || isDefault === true)) || (expected.action === "unarchive" && archivedAtMs !== undefined)) throw new WireShapeError();
  const name = optionalWireField<string>(raw, "name", "string"), topic = optionalWireField<string>(raw, "topic", "string"), browseListed = optionalWireField<boolean>(raw, "browseListed", "boolean");
  const parsedIds = raw.memberIds === undefined || raw.memberIds === null ? undefined : stringArrayField(raw, "memberIds");
  if (parsedIds === null) throw new WireShapeError();
  const memberIds = parsedIds?.map((entry) => entry.toLowerCase());
  return {
    id, workspaceId, kind, muted, ...(mutedUntilMs === undefined ? {} : { mutedUntilMs }), activeHuddle: channelActiveHuddleFromWire(raw.active_huddle),
    ...(name === undefined ? {} : { name }), ...(topic === undefined ? {} : { topic }), ...(memberIds === undefined ? {} : { memberIds }),
    ...(archivedAtMs === undefined ? {} : { archivedAtMs }), ...(browseListed === undefined ? {} : { browseListed }), ...(isDefault === undefined ? {} : { isDefault }),
  };
}

async function postChannelArchiveAction(
  workspaceId: string, channelId: string, action: ChannelArchiveAction, options: UnarchiveChannelOptions = {}
): Promise<Channel> {
  const ws = workspaceId.trim().toLowerCase(), ch = channelId.trim().toLowerCase();
  if (!ws || !ch) throw new WireShapeError();
  const body = action === "unarchive" ? buildUnarchiveChannelBody(options) : undefined;
  const startedAs = sessionStamp();
  const raw = await request<unknown>(`/v1/workspaces/${encodeURIComponent(ws)}/channels/${encodeURIComponent(ch)}/${action}`, {
    method: "POST", cache: "no-store", ...(body === undefined ? {} : { body: JSON.stringify(body) }), ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!isCurrentSession(startedAs)) {
    const msg = "Session changed during channel archive request.";
    throw typeof DOMException === "function" ? new DOMException(msg, "AbortError") : Object.assign(new Error(msg), { name: "AbortError" });
  }
  return channelArchiveResultFromWire(raw, { action, workspaceId: ws, channelId: ch });
}

/** OpenAPI `archiveChannel`: archives a public/private channel without leaving or removing members (#7884). */
export const archiveChannel = (workspaceId: string, channelId: string, options?: ChannelArchiveRequestOptions): Promise<Channel> => postChannelArchiveAction(workspaceId, channelId, "archive", options);
/** OpenAPI `unarchiveChannel`: restores an archived channel under its same id; omits `name` unless explicitly given (#7884). */
export const unarchiveChannel = (workspaceId: string, channelId: string, options?: UnarchiveChannelOptions): Promise<Channel> => postChannelArchiveAction(workspaceId, channelId, "unarchive", options);

// ---- Channel agent read grant (ADR-0229 D3·R23·R24·R28·R29·R31, #7887) -----
export const CHANNEL_READ_TIERS = ["mention_thread", "since_approved", "history"] as const;
export type ChannelReadTier = (typeof CHANNEL_READ_TIERS)[number];
const CHANNEL_READ_TIER_SET: ReadonlySet<string> = new Set(CHANNEL_READ_TIERS);
export const CHANNEL_READ_GRANT_SOURCES = ["legacy_team_migration", "direct_channel_add", "access_request"] as const;
export type ChannelReadGrantSource = (typeof CHANNEL_READ_GRANT_SOURCES)[number];
const CHANNEL_READ_GRANT_SOURCE_SET: ReadonlySet<string> = new Set(CHANNEL_READ_GRANT_SOURCES);
export interface ChannelReadGrant {
  id: string; workspaceId: string; channelId: string; agentMemberId: string; tier: ChannelReadTier;
  grantSource: ChannelReadGrantSource; approvedByMemberId: string | null; approvedAtMs: number;
  revokedByMemberId: string | null; revokedAtMs: number | null;
}
export interface ChannelReadGrantResponse {
  channelId: string; agentMemberId: string; effectiveTier: ChannelReadTier;
  grant: ChannelReadGrant | null; lastRevokedAtMs: number | null;
}
export interface GetChannelAgentReadGrantOptions { signal?: AbortSignal }
export interface ChannelReadGrantExpectedScope { workspaceId?: string; channelId?: string; agentMemberId?: string }

function nullableIdField(source: Record<string, unknown>, key: string): string | null {
  if (!(key in source)) throw new WireShapeError();
  return source[key] === null ? null : requiredIdField(source, key);
}
function readGrantSessionAbortError(): Error {
  const msg = "Session changed while reading channel agent read grant.";
  if (typeof DOMException === "function") return new DOMException(msg, "AbortError");
  const err = new Error(msg); err.name = "AbortError"; return err;
}
/** Parse live `ChannelReadGrant` row (OpenAPI 10-key whitelist; rejects revoked rows). */
export function channelReadGrantFromWire(value: unknown): ChannelReadGrant {
  const s = record(value);
  if (s === null) throw new WireShapeError();
  const tier = str(s, "tier"), grantSource = str(s, "grantSource"), approvedAtMs = num(s, "approvedAtMs");
  if (!tier || !CHANNEL_READ_TIER_SET.has(tier) || !grantSource || !CHANNEL_READ_GRANT_SOURCE_SET.has(grantSource) || approvedAtMs === undefined || !Number.isSafeInteger(approvedAtMs)) throw new WireShapeError();
  const revokedByMemberId = nullableIdField(s, "revokedByMemberId"), revokedAtMs = nullableSafeIntField(s, "revokedAtMs");
  if (revokedByMemberId !== null || revokedAtMs !== null) throw new WireShapeError();
  return { id: requiredIdField(s, "id"), workspaceId: requiredIdField(s, "workspaceId"), channelId: requiredIdField(s, "channelId"), agentMemberId: requiredIdField(s, "agentMemberId"), tier: tier as ChannelReadTier, grantSource: grantSource as ChannelReadGrantSource, approvedByMemberId: nullableIdField(s, "approvedByMemberId"), approvedAtMs, revokedByMemberId, revokedAtMs };
}
/** Parse `ChannelReadGrantResponse`: keeps `effectiveTier` and `grant` separate with OpenAPI 5-key whitelist. */
export function channelReadGrantResponseFromWire(value: unknown, expected?: ChannelReadGrantExpectedScope): ChannelReadGrantResponse {
  const s = responseRecord(value), channelId = requiredIdField(s, "channelId"), agentMemberId = requiredIdField(s, "agentMemberId"), effectiveTier = str(s, "effectiveTier");
  if (!effectiveTier || !CHANNEL_READ_TIER_SET.has(effectiveTier) || !("grant" in s)) throw new WireShapeError();
  if ((expected?.channelId !== undefined && !uuidEq(channelId, expected.channelId)) || (expected?.agentMemberId !== undefined && !uuidEq(agentMemberId, expected.agentMemberId))) throw new WireShapeError();
  const grant = s.grant === null ? null : channelReadGrantFromWire(s.grant);
  if (grant !== null && (grant.channelId !== channelId || grant.agentMemberId !== agentMemberId || (expected?.workspaceId !== undefined && !uuidEq(grant.workspaceId, expected.workspaceId)))) throw new WireShapeError();
  return { channelId, agentMemberId, effectiveTier: effectiveTier as ChannelReadTier, grant, lastRevokedAtMs: nullableSafeIntField(s, "lastRevokedAtMs") };
}
/** OpenAPI `getChannelAgentReadGrant`: GET read-grant with `no-store`, 0 query params, and session-switch abort. */
export async function getChannelAgentReadGrant(workspaceId: string, channelId: string, agentId: string, options: GetChannelAgentReadGrantOptions = {}): Promise<ChannelReadGrantResponse> {
  const ws = workspaceId.trim().toLowerCase(), ch = channelId.trim().toLowerCase(), agent = agentId.trim().toLowerCase();
  if (!ws || !ch || !agent) throw new WireShapeError();
  const path = `/v1/workspaces/${encodeURIComponent(ws)}/channels/${encodeURIComponent(ch)}/agents/${encodeURIComponent(agent)}/read-grant`;
  const startedAs = sessionStamp();
  const raw = await request<unknown>(path, { cache: "no-store", ...(options.signal ? { signal: options.signal } : {}) });
  if (!isCurrentSession(startedAs)) throw readGrantSessionAbortError();
  return channelReadGrantResponseFromWire(raw, { workspaceId: ws, channelId: ch, agentMemberId: agent });
}

// ---- Channel agent read-grant downgrade & direct revoke (ADR-0229 R24·R28·D3, #7888) ---
// Shares `CHANNEL_READ_TIERS`, `ChannelReadTier`, `CHANNEL_READ_GRANT_SOURCES`, `ChannelReadGrantSource`, `CHANNEL_READ_GRANT_SOURCE_SET`, and `ChannelReadGrant` declared above (#7887).
export const CHANNEL_READ_TIER_UPGRADE_NOT_ALLOWED_CODE = "read_tier_upgrade_not_allowed" as const;
export const CHANNEL_READ_GRANT_ARCHIVED_CODE = "channel_archived" as const;
export const CHANNEL_ACCESS_LAYER_DISABLED_CODE = "channel_access_layer_disabled" as const;
export const CHANNEL_READ_GRANT_UPGRADE_409_CODES = [CHANNEL_READ_TIER_UPGRADE_NOT_ALLOWED_CODE, CHANNEL_READ_GRANT_ARCHIVED_CODE, CHANNEL_ACCESS_LAYER_DISABLED_CODE] as const;
const CHANNEL_READ_TIER_RANK: Record<ChannelReadTier, number> = { mention_thread: 1, since_approved: 2, history: 3 };
const CHANNEL_READ_GRANT_UPGRADE_409_SET: ReadonlySet<string> = new Set(CHANNEL_READ_GRANT_UPGRADE_409_CODES);
export interface DowngradeChannelAgentReadGrantInput { tier: ChannelReadTier; signal?: AbortSignal }
export interface RevokeChannelAgentReadGrantOptions { signal?: AbortSignal }
export interface DowngradeChannelReadGrantResponse { channelId: string; agentMemberId: string; previousTier: ChannelReadTier; effectiveTier: ChannelReadTier; changed: boolean; grant: ChannelReadGrant | null }
export interface RevokeChannelReadGrantResponse { channelId: string; agentMemberId: string; previousTier: ChannelReadTier; effectiveTier: ChannelReadTier; changed: boolean; revokedGrant: ChannelReadGrant | null; lastRevokedAtMs: number | null }
export interface ChannelReadGrantMutationScope { workspaceId?: string; channelId?: string; agentMemberId?: string; tier?: ChannelReadTier; priorGrant?: Pick<ChannelReadGrant, "id" | "approvedByMemberId" | "approvedAtMs"> }
export const isWideChannelReadTier = (tier: ChannelReadTier): boolean => tier === "since_approved" || tier === "history";
export const isChannelReadGrantUpgradeConflict = (error: unknown): boolean => error instanceof ApiError && error.status === 409 && error.code !== undefined && CHANNEL_READ_GRANT_UPGRADE_409_SET.has(error.code);
const reqReadTier = (s: Record<string, unknown>, k: string): ChannelReadTier => { const raw = str(s, k); if (!raw || !(raw in CHANNEL_READ_TIER_RANK)) throw new WireShapeError(); return raw as ChannelReadTier; };
const optIdField = (s: Record<string, unknown>, k: string): string | null => (s[k] === null ? null : requiredIdField(s, k));
const optIntField = (s: Record<string, unknown>, k: string): number | null => { if (s[k] === null) return null; const v = num(s, k); if (v === undefined || !Number.isSafeInteger(v)) throw new WireShapeError(); return v; };
function parseChannelReadGrantRow(value: unknown, expected: { workspaceId?: string; channelId: string; agentMemberId: string }, expectRevoked: boolean): ChannelReadGrant {
  const s = record(value); if (!s) throw new WireShapeError();
  const id = requiredIdField(s, "id"), workspaceId = requiredIdField(s, "workspaceId"), channelId = requiredIdField(s, "channelId"), agentMemberId = requiredIdField(s, "agentMemberId");
  const tier = reqReadTier(s, "tier"), grantSource = str(s, "grantSource"), approvedAtMs = num(s, "approvedAtMs");
  const approvedByMemberId = optIdField(s, "approvedByMemberId"), revokedByMemberId = optIdField(s, "revokedByMemberId"), revokedAtMs = optIntField(s, "revokedAtMs");
  if (!grantSource || !CHANNEL_READ_GRANT_SOURCE_SET.has(grantSource) || approvedAtMs === undefined || !Number.isSafeInteger(approvedAtMs)) throw new WireShapeError();
  if ((expected.workspaceId && !uuidEq(workspaceId, expected.workspaceId)) || !uuidEq(channelId, expected.channelId) || !uuidEq(agentMemberId, expected.agentMemberId)) throw new WireShapeError();
  if (expectRevoked ? (revokedAtMs === null || revokedAtMs < approvedAtMs) : (revokedAtMs !== null || revokedByMemberId !== null)) throw new WireShapeError();
  return { id, workspaceId, channelId, agentMemberId, tier, grantSource: grantSource as ChannelReadGrantSource, approvedByMemberId, approvedAtMs, revokedByMemberId, revokedAtMs };
}
/** Parse OpenAPI `DowngradeChannelReadGrantResponse`: 6-key whitelist, non-widening & immutable approval origin. */
export function downgradeChannelReadGrantFromWire(value: unknown, expected?: ChannelReadGrantMutationScope): DowngradeChannelReadGrantResponse {
  const s = responseRecord(value), channelId = requiredIdField(s, "channelId"), agentMemberId = requiredIdField(s, "agentMemberId"), previousTier = reqReadTier(s, "previousTier"), effectiveTier = reqReadTier(s, "effectiveTier"), changed = reqBool(s, "changed");
  if ((expected?.channelId && !uuidEq(channelId, expected.channelId)) || (expected?.agentMemberId && !uuidEq(agentMemberId, expected.agentMemberId)) || (expected?.tier && effectiveTier !== expected.tier) || CHANNEL_READ_TIER_RANK[effectiveTier] > CHANNEL_READ_TIER_RANK[previousTier]) throw new WireShapeError();
  const grant = s.grant === null ? null : parseChannelReadGrantRow(s.grant, { workspaceId: expected?.workspaceId, channelId, agentMemberId }, false);
  if (changed ? (CHANNEL_READ_TIER_RANK[effectiveTier] >= CHANNEL_READ_TIER_RANK[previousTier] || grant === null) : effectiveTier !== previousTier) throw new WireShapeError();
  if (grant === null ? effectiveTier !== "mention_thread" : grant.tier !== effectiveTier) throw new WireShapeError();
  const prior = expected?.priorGrant;
  if (prior && grant && uuidEq(grant.id, prior.id) && (!(prior.approvedByMemberId === null ? grant.approvedByMemberId === null : uuidEq(prior.approvedByMemberId, grant.approvedByMemberId ?? undefined)) || grant.approvedAtMs !== prior.approvedAtMs)) throw new WireShapeError();
  return { channelId, agentMemberId, previousTier, effectiveTier, changed, grant };
}
/** Parse OpenAPI `RevokeChannelReadGrantResponse`: 7-key whitelist, strict `mention_thread` post-revoke invariant. */
export function revokeChannelReadGrantFromWire(value: unknown, expected?: ChannelReadGrantMutationScope): RevokeChannelReadGrantResponse {
  const s = responseRecord(value), channelId = requiredIdField(s, "channelId"), agentMemberId = requiredIdField(s, "agentMemberId"), previousTier = reqReadTier(s, "previousTier"), effectiveTier = reqReadTier(s, "effectiveTier"), changed = reqBool(s, "changed"), lastRevokedAtMs = optIntField(s, "lastRevokedAtMs");
  if ((expected?.channelId && !uuidEq(channelId, expected.channelId)) || (expected?.agentMemberId && !uuidEq(agentMemberId, expected.agentMemberId)) || effectiveTier !== "mention_thread") throw new WireShapeError();
  const revokedGrant = s.revokedGrant === null ? null : parseChannelReadGrantRow(s.revokedGrant, { workspaceId: expected?.workspaceId, channelId, agentMemberId }, true);
  if (changed ? (revokedGrant === null || lastRevokedAtMs === null || revokedGrant.tier !== previousTier || lastRevokedAtMs !== revokedGrant.revokedAtMs) : (previousTier !== "mention_thread" || revokedGrant !== null)) throw new WireShapeError();
  return { channelId, agentMemberId, previousTier, effectiveTier, changed, revokedGrant, lastRevokedAtMs };
}
async function requestChannelReadGrantMutation(workspaceId: string, channelId: string, agentId: string, init: RequestInit): Promise<{ raw: unknown; ws: string; ch: string; agent: string }> {
  const ws = workspaceId.trim().toLowerCase(), ch = channelId.trim().toLowerCase(), agent = agentId.trim().toLowerCase();
  if (!ws || !ch || !agent) throw new WireShapeError();
  const startedAs = sessionStamp(), raw = await request<unknown>(`/v1/workspaces/${encodeURIComponent(ws)}/channels/${encodeURIComponent(ch)}/agents/${encodeURIComponent(agent)}/read-grant`, { ...init, cache: "no-store" });
  if (!isCurrentSession(startedAs)) { const msg = "Session changed while mutating channel agent read grant."; if (typeof DOMException === "function") throw new DOMException(msg, "AbortError"); const err = new Error(msg); err.name = "AbortError"; throw err; }
  return { raw, ws, ch, agent };
}
/** OpenAPI `downgradeChannelAgentReadGrant`: `PATCH .../read-grant` with closed `{ tier }` body and `no-store`. */
export async function downgradeChannelAgentReadGrant(workspaceId: string, channelId: string, agentId: string, input: DowngradeChannelAgentReadGrantInput): Promise<DowngradeChannelReadGrantResponse> {
  if (!(input.tier in CHANNEL_READ_TIER_RANK)) throw new RangeError("Invalid channel read tier");
  const { raw, ws, ch, agent } = await requestChannelReadGrantMutation(workspaceId, channelId, agentId, { method: "PATCH", body: JSON.stringify({ tier: input.tier }), ...(input.signal ? { signal: input.signal } : {}) });
  return downgradeChannelReadGrantFromWire(raw, { workspaceId: ws, channelId: ch, agentMemberId: agent, tier: input.tier });
}
/** OpenAPI `revokeChannelAgentReadGrant`: `DELETE .../read-grant` with no body and `no-store`. */
export async function revokeChannelAgentReadGrant(workspaceId: string, channelId: string, agentId: string, options: RevokeChannelAgentReadGrantOptions = {}): Promise<RevokeChannelReadGrantResponse> {
  const { raw, ws, ch, agent } = await requestChannelReadGrantMutation(workspaceId, channelId, agentId, { method: "DELETE", ...(options.signal ? { signal: options.signal } : {}) });
  return revokeChannelReadGrantFromWire(raw, { workspaceId: ws, channelId: ch, agentMemberId: agent });
}

// ---- Channel agent access requests: human session only (ADR-0229 R23·R24·D3, #7889) ---
export const REQUESTABLE_CHANNEL_READ_TIERS = ["since_approved", "history"] as const;
export type RequestableChannelReadTier = (typeof REQUESTABLE_CHANNEL_READ_TIERS)[number];
export const CHANNEL_ACCESS_EXECUTION_PLACES = ["local_machine", "same_server", "shared_runner", "dedicated_runner", "external_connection"] as const;
export type ChannelAccessExecutionPlace = (typeof CHANNEL_ACCESS_EXECUTION_PLACES)[number];
export type ChannelAccessRequesterKind = "human" | "agent";
export const CHANNEL_ACCESS_REQUEST_STATUSES = ["pending", "approved", "declined"] as const;
export type ChannelAccessRequestStatus = (typeof CHANNEL_ACCESS_REQUEST_STATUSES)[number];
// Shares `ChannelAccessDecisionMode` declared above (#7891).
const CHANNEL_ACCESS_EXECUTION_PLACE_SET: ReadonlySet<string> = new Set(CHANNEL_ACCESS_EXECUTION_PLACES);
const CHANNEL_ACCESS_REQUEST_STATUS_SET: ReadonlySet<string> = new Set(CHANNEL_ACCESS_REQUEST_STATUSES);
export interface CreateChannelAccessRequestBody { requestedTier: RequestableChannelReadTier }
export interface CreateChannelAccessRequestOptions { signal?: AbortSignal }
export interface ChannelAccessRequest {
  id: string; workspaceId: string; agentMemberId: string; agentDisplayName: string; agentHandle: string;
  ownerMemberId: string | null; ownerDisplayName: string | null; executionPlace: ChannelAccessExecutionPlace;
  channelId?: string; channelName?: string; requestedTier: RequestableChannelReadTier;
  ownerIsChannelMember: boolean; requesterKind: ChannelAccessRequesterKind; requestedByMemberId: string;
  cardMessageId?: string; status: ChannelAccessRequestStatus; decidedByMemberId: string | null;
  decidedAtMs: number | null; approvedGrantId: string | null; decidedAsFallback: boolean;
  decisionMode: ChannelAccessDecisionMode; createdAtMs: number;
}
export interface CreateChannelAccessRequestResponse { created: boolean; request: ChannelAccessRequest }
export interface ChannelAccessRequestExpectedScope { workspaceId?: string; channelId?: string; agentMemberId?: string; requestedTier?: RequestableChannelReadTier }
// Reuses `nullableIdField` (#7887) and `nullableSafeIntField` (#7885) declared above.
const nullableStrField = (s: Record<string, unknown>, k: string): string | null => { if (s[k] === null) return null; const v = str(s, k); if (v === undefined) throw new WireShapeError(); return v; };

/** Closed 1-key body for human `createChannelAgentAccessRequest` (no `runId`, no requester override). */
export function buildCreateChannelAccessRequestBody(requestedTier: RequestableChannelReadTier): CreateChannelAccessRequestBody {
  if (requestedTier !== "since_approved" && requestedTier !== "history") throw new RangeError("Invalid requestedTier");
  return { requestedTier };
}

/** Parse OpenAPI `ChannelAccessRequest` with closed enums, whitelist copy, and cross-workspace checks. */
export function channelAccessRequestFromWire(value: unknown, expected?: ChannelAccessRequestExpectedScope): ChannelAccessRequest {
  const s = responseRecord(value);
  const id = requiredIdField(s, "id"), workspaceId = requiredIdField(s, "workspaceId"), agentMemberId = requiredIdField(s, "agentMemberId");
  const agentDisplayName = str(s, "agentDisplayName"), agentHandle = str(s, "agentHandle"), executionPlace = str(s, "executionPlace");
  const requestedTier = str(s, "requestedTier"), requesterKind = str(s, "requesterKind"), status = str(s, "status"), decisionMode = str(s, "decisionMode");
  const createdAtMs = num(s, "createdAtMs");
  if (
    agentDisplayName === undefined || agentHandle === undefined || !executionPlace || !CHANNEL_ACCESS_EXECUTION_PLACE_SET.has(executionPlace) ||
    (requestedTier !== "since_approved" && requestedTier !== "history") || (requesterKind !== "human" && requesterKind !== "agent") ||
    !status || !CHANNEL_ACCESS_REQUEST_STATUS_SET.has(status) || (decisionMode !== "in_channel" && decisionMode !== "out_of_channel_fallback") ||
    createdAtMs === undefined || !Number.isSafeInteger(createdAtMs)
  ) throw new WireShapeError();
  const channelId = s.channelId === undefined ? undefined : requiredIdField(s, "channelId");
  const channelName = s.channelName === undefined ? undefined : str(s, "channelName");
  if (s.channelName !== undefined && channelName === undefined) throw new WireShapeError();
  const cardMessageId = s.cardMessageId === undefined ? undefined : requiredIdField(s, "cardMessageId");
  if (
    (expected?.workspaceId && !uuidEq(workspaceId, expected.workspaceId)) ||
    (expected?.channelId && channelId !== undefined && !uuidEq(channelId, expected.channelId)) ||
    (expected?.agentMemberId && !uuidEq(agentMemberId, expected.agentMemberId)) ||
    (expected?.requestedTier && requestedTier !== expected.requestedTier)
  ) throw new WireShapeError();
  return {
    id, workspaceId, agentMemberId, agentDisplayName, agentHandle,
    ownerMemberId: nullableIdField(s, "ownerMemberId"), ownerDisplayName: nullableStrField(s, "ownerDisplayName"),
    executionPlace: executionPlace as ChannelAccessExecutionPlace, ...(channelId === undefined ? {} : { channelId }),
    ...(channelName === undefined ? {} : { channelName }), requestedTier, ownerIsChannelMember: reqBool(s, "ownerIsChannelMember"),
    requesterKind, requestedByMemberId: requiredIdField(s, "requestedByMemberId"),
    ...(cardMessageId === undefined ? {} : { cardMessageId }), status: status as ChannelAccessRequestStatus,
    decidedByMemberId: nullableIdField(s, "decidedByMemberId"), decidedAtMs: nullableSafeIntField(s, "decidedAtMs"),
    approvedGrantId: nullableIdField(s, "approvedGrantId"), decidedAsFallback: reqBool(s, "decidedAsFallback"), decisionMode, createdAtMs,
  };
}

/** Parse OpenAPI `CreateChannelAccessRequestResponse` for the human session route (`201`/`200`). */
export function createChannelAgentAccessRequestResponseFromWire(value: unknown, expected?: ChannelAccessRequestExpectedScope): CreateChannelAccessRequestResponse {
  const src = responseRecord(value), created = reqBool(src, "created"), req = channelAccessRequestFromWire(src.request, expected);
  if (req.status !== "pending" || req.decisionMode !== "in_channel" || req.channelId === undefined || req.decidedByMemberId !== null || req.decidedAtMs !== null || req.approvedGrantId !== null || req.decidedAsFallback) throw new WireShapeError();
  if ((expected?.channelId && !uuidEq(req.channelId, expected.channelId)) || (created && req.requesterKind !== "human")) throw new WireShapeError();
  return { created, request: req };
}

/** OpenAPI `createChannelAgentAccessRequest`: human session only, closed body, `no-store`, and session-stamp guard. */
export async function createChannelAgentAccessRequest(
  workspaceId: string, channelId: string, agentMemberId: string, requestedTier: RequestableChannelReadTier, options: CreateChannelAccessRequestOptions = {}
): Promise<CreateChannelAccessRequestResponse> {
  const ws = workspaceId.trim().toLowerCase(), ch = channelId.trim().toLowerCase(), agent = agentMemberId.trim().toLowerCase();
  if (ws === "" || ch === "" || agent === "") throw new WireShapeError();
  const startedAs = sessionStamp();
  if (startedAs.member !== null && startedAs.memberKind !== "human") throw new RangeError("Human session required for channel access request");
  const body = buildCreateChannelAccessRequestBody(requestedTier);
  const path = `/v1/workspaces/${encodeURIComponent(ws)}/channels/${encodeURIComponent(ch)}/agents/${encodeURIComponent(agent)}/access-requests`;
  const raw = await request<unknown>(path, { method: "POST", body: JSON.stringify(body), cache: "no-store", ...(options.signal ? { signal: options.signal } : {}) });
  if (!isCurrentSession(startedAs)) {
    const msg = "Session changed while creating channel access request.";
    if (typeof DOMException === "function") throw new DOMException(msg, "AbortError");
    const err = new Error(msg); err.name = "AbortError"; throw err;
  }
  return createChannelAgentAccessRequestResponseFromWire(raw, { workspaceId: ws, channelId: ch, agentMemberId: agent, requestedTier });
}

// ---- Channel access request read & out-of-channel redaction (ADR-0229 R23·R24·R28·R29·R31·D3, #7890) ---
// Shares `CHANNEL_ACCESS_REQUEST_STATUSES` and `ChannelAccessRequestStatus` declared above (#7889).
export const CHANNEL_ACCESS_REQUEST_READ_TIERS = ["since_approved", "history"] as const;
export type ChannelAccessRequestReadTier = (typeof CHANNEL_ACCESS_REQUEST_READ_TIERS)[number];
export const CHANNEL_ACCESS_REQUEST_EXECUTION_PLACES = ["local_machine", "same_server", "shared_runner", "dedicated_runner", "external_connection"] as const;
export type ChannelAccessRequestExecutionPlace = (typeof CHANNEL_ACCESS_REQUEST_EXECUTION_PLACES)[number];
export const CHANNEL_ACCESS_REQUEST_REQUESTER_KINDS = ["human", "agent"] as const;
export type ChannelAccessRequestRequesterKind = (typeof CHANNEL_ACCESS_REQUEST_REQUESTER_KINDS)[number];
export const CHANNEL_ACCESS_REQUEST_DECISION_MODES = ["in_channel", "out_of_channel_fallback"] as const;
export type ChannelAccessRequestDecisionMode = (typeof CHANNEL_ACCESS_REQUEST_DECISION_MODES)[number];
const ACCESS_REQUEST_TIER_SET: ReadonlySet<string> = new Set(CHANNEL_ACCESS_REQUEST_READ_TIERS);
const ACCESS_REQUEST_PLACE_SET: ReadonlySet<string> = new Set(CHANNEL_ACCESS_REQUEST_EXECUTION_PLACES);
const ACCESS_REQUEST_STATUS_SET: ReadonlySet<string> = new Set(CHANNEL_ACCESS_REQUEST_STATUSES);
const ACCESS_REQUEST_REQUESTER_SET: ReadonlySet<string> = new Set(CHANNEL_ACCESS_REQUEST_REQUESTER_KINDS);
const ACCESS_REQUEST_MODE_SET: ReadonlySet<string> = new Set(CHANNEL_ACCESS_REQUEST_DECISION_MODES);
const OUT_OF_CHANNEL_REDACTED_KEYS = ["channelId", "channelName", "cardMessageId", "body", "messageBody"] as const;

export interface ChannelAccessRequestCommonFields {
  id: string; workspaceId: string; agentMemberId: string; agentDisplayName: string; agentHandle: string;
  ownerMemberId: string | null; ownerDisplayName: string | null; executionPlace: ChannelAccessRequestExecutionPlace;
  requestedTier: ChannelAccessRequestReadTier; ownerIsChannelMember: boolean;
  requesterKind: ChannelAccessRequestRequesterKind; requestedByMemberId: string;
  status: ChannelAccessRequestStatus; decidedByMemberId: string | null; decidedAtMs: number | null;
  approvedGrantId: string | null; decidedAsFallback: boolean; createdAtMs: number;
}
export interface InChannelAccessRequestView extends ChannelAccessRequestCommonFields { decisionMode: "in_channel"; channelId: string; channelName: string; cardMessageId?: string }
export interface OutOfChannelFallbackAccessRequestView extends ChannelAccessRequestCommonFields { decisionMode: "out_of_channel_fallback" }
export type ChannelAccessRequestView = InChannelAccessRequestView | OutOfChannelFallbackAccessRequestView;
export interface GetChannelAccessRequestOptions { signal?: AbortSignal }
export interface ChannelAccessRequestReadScope { workspaceId?: string; requestId?: string }

function requiredNullableStrField(source: Record<string, unknown>, key: string, normalizeId = false): string | null {
  if (!(key in source)) throw new WireShapeError();
  const value = source[key];
  if (value === null) return null;
  if (typeof value !== "string" || value.trim() === "") throw new WireShapeError();
  return normalizeId ? value.trim().toLowerCase() : value;
}

/** Parse OpenAPI `ChannelAccessRequestResponse`, splitting `in_channel` vs redacted `out_of_channel_fallback`. */
export function channelAccessRequestViewFromWire(value: unknown, expected?: ChannelAccessRequestReadScope): ChannelAccessRequestView {
  const s = record(responseRecord(value).request);
  if (s === null) throw new WireShapeError();
  const id = requiredIdField(s, "id"), workspaceId = requiredIdField(s, "workspaceId");
  if ((expected?.workspaceId && !uuidEq(workspaceId, expected.workspaceId)) || (expected?.requestId && !uuidEq(id, expected.requestId))) throw new WireShapeError();
  const agentDisplayName = str(s, "agentDisplayName"), agentHandle = str(s, "agentHandle"), executionPlace = str(s, "executionPlace");
  const requestedTier = str(s, "requestedTier"), requesterKind = str(s, "requesterKind"), status = str(s, "status");
  const decisionMode = str(s, "decisionMode"), createdAtMs = num(s, "createdAtMs");
  if (
    !agentDisplayName?.trim() || !agentHandle?.trim() || !executionPlace || !ACCESS_REQUEST_PLACE_SET.has(executionPlace) ||
    !requestedTier || !ACCESS_REQUEST_TIER_SET.has(requestedTier) || !requesterKind || !ACCESS_REQUEST_REQUESTER_SET.has(requesterKind) ||
    !status || !ACCESS_REQUEST_STATUS_SET.has(status) || !decisionMode || !ACCESS_REQUEST_MODE_SET.has(decisionMode) ||
    createdAtMs === undefined || !Number.isSafeInteger(createdAtMs)
  ) throw new WireShapeError();
  const ownerMemberId = requiredNullableStrField(s, "ownerMemberId", true), ownerDisplayName = requiredNullableStrField(s, "ownerDisplayName");
  const ownerIsChannelMember = requireBoolField(s, "ownerIsChannelMember");
  if (ownerMemberId === null && (ownerDisplayName !== null || ownerIsChannelMember)) throw new WireShapeError();
  const decidedByMemberId = requiredNullableStrField(s, "decidedByMemberId", true), decidedAtMs = requiredNullableSafeIntField(s, "decidedAtMs");
  const approvedGrantId = requiredNullableStrField(s, "approvedGrantId", true), decidedAsFallback = requireBoolField(s, "decidedAsFallback");
  if (status === "pending" && (decidedByMemberId !== null || decidedAtMs !== null || approvedGrantId !== null || decidedAsFallback)) throw new WireShapeError();
  if (status === "approved" && (decidedByMemberId === null || decidedAtMs === null || approvedGrantId === null)) throw new WireShapeError();
  if (status === "declined" && (decidedByMemberId === null || decidedAtMs === null || approvedGrantId !== null)) throw new WireShapeError();
  const common: ChannelAccessRequestCommonFields = {
    id, workspaceId, agentMemberId: requiredIdField(s, "agentMemberId"), agentDisplayName, agentHandle,
    ownerMemberId, ownerDisplayName, executionPlace: executionPlace as ChannelAccessRequestExecutionPlace,
    requestedTier: requestedTier as ChannelAccessRequestReadTier, ownerIsChannelMember,
    requesterKind: requesterKind as ChannelAccessRequestRequesterKind, requestedByMemberId: requiredIdField(s, "requestedByMemberId"),
    status: status as ChannelAccessRequestStatus, decidedByMemberId, decidedAtMs, approvedGrantId, decidedAsFallback, createdAtMs,
  };
  if (decisionMode === "out_of_channel_fallback") {
    if (OUT_OF_CHANNEL_REDACTED_KEYS.some((key) => s[key] !== undefined)) throw new WireShapeError();
    return { ...common, decisionMode: "out_of_channel_fallback" };
  }
  const channelId = requiredIdField(s, "channelId"), channelName = str(s, "channelName");
  if (!channelName?.trim()) throw new WireShapeError();
  const cardMessageId = s.cardMessageId === undefined ? undefined : requiredIdField(s, "cardMessageId");
  return { ...common, decisionMode: "in_channel", channelId, channelName, ...(cardMessageId === undefined ? {} : { cardMessageId }) };
}

/** OpenAPI `getChannelAccessRequest`: GET `/v1/workspaces/{ws}/channel-access-requests/{requestId}` (`no-store`, human session). */
export async function getChannelAccessRequest(workspaceId: string, requestId: string, options: GetChannelAccessRequestOptions = {}): Promise<ChannelAccessRequestView> {
  const ws = workspaceId.trim().toLowerCase(), reqId = requestId.trim().toLowerCase();
  if (!ws || !reqId) throw new WireShapeError();
  const startedAs = sessionStamp();
  if (startedAs.member !== null && startedAs.memberKind !== "human") throw new RangeError("Human session required for channel access request");
  const raw = await request<unknown>(`/v1/workspaces/${encodeURIComponent(ws)}/channel-access-requests/${encodeURIComponent(reqId)}`, { cache: "no-store", ...(options.signal ? { signal: options.signal } : {}) });
  if (!isCurrentSession(startedAs)) throw ownerNotificationSessionAbortError();
  return channelAccessRequestViewFromWire(raw, { workspaceId: ws, requestId: reqId });
}

// ---- Channel access notifications (ADR-0229 R23·R24·R28·R29·R31·D3, #7892) ---
export const CHANNEL_ACCESS_NOTIFICATION_KINDS = ["fallback_decision_needed", "execution_place_moved_outside", "reconfirm_90d"] as const;
export type ChannelAccessNotificationKind = (typeof CHANNEL_ACCESS_NOTIFICATION_KINDS)[number];
const CHANNEL_ACCESS_NOTIFICATION_KIND_SET: ReadonlySet<string> = new Set(CHANNEL_ACCESS_NOTIFICATION_KINDS);
export const CHANNEL_ACCESS_NOTIFICATION_REQUESTED_TIERS = ["since_approved", "history"] as const;
export type ChannelAccessNotificationRequestedTier = (typeof CHANNEL_ACCESS_NOTIFICATION_REQUESTED_TIERS)[number];
const CHANNEL_ACCESS_NOTIFICATION_TIER_SET: ReadonlySet<string> = new Set(CHANNEL_ACCESS_NOTIFICATION_REQUESTED_TIERS);
export const CHANNEL_ACCESS_NOTIFICATION_EXECUTION_PLACES = ["local_machine", "same_server", "shared_runner", "dedicated_runner", "external_connection"] as const;
export type ChannelAccessNotificationExecutionPlace = (typeof CHANNEL_ACCESS_NOTIFICATION_EXECUTION_PLACES)[number];
const CHANNEL_ACCESS_NOTIFICATION_PLACE_SET: ReadonlySet<string> = new Set(CHANNEL_ACCESS_NOTIFICATION_EXECUTION_PLACES);
export const CHANNEL_ACCESS_NOTIFICATION_MIN_LIMIT = 1, CHANNEL_ACCESS_NOTIFICATION_DEFAULT_LIMIT = 50, CHANNEL_ACCESS_NOTIFICATION_MAX_LIMIT = 200;
export interface ChannelAccessNotification {
  id: string; kind: ChannelAccessNotificationKind; agentMemberId: string;
  requestId?: string; grantId?: string; requestedTier?: ChannelAccessNotificationRequestedTier;
  executionPlace?: ChannelAccessNotificationExecutionPlace; summaryLine: string; createdAtMs: number; readAtMs?: number;
}
export interface ListChannelAccessNotificationsOptions { limit?: number; signal?: AbortSignal }
export interface ChannelAccessNotificationScope { workspaceId?: string }

function optionalIdField(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) throw new WireShapeError();
  return value.trim().toLowerCase();
}
function optionalEnumField<T extends string>(source: Record<string, unknown>, key: string, allowed: ReadonlySet<string>): T | undefined {
  const value = source[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !allowed.has(value)) throw new WireShapeError();
  return value as T;
}

/** Parse one OpenAPI `ChannelAccessNotification` row; strips any non-contract channel/body fields. */
export function channelAccessNotificationFromWire(value: unknown, expected?: ChannelAccessNotificationScope): ChannelAccessNotification {
  const source = record(value);
  if (source === null) throw new WireShapeError();
  if (source.workspaceId !== undefined) {
    const rawWs = typeof source.workspaceId === "string" ? source.workspaceId.trim().toLowerCase() : "";
    const expectedWs = expected?.workspaceId?.trim().toLowerCase();
    if (!rawWs || (expectedWs && rawWs !== expectedWs)) throw new WireShapeError();
  }
  const kind = str(source, "kind"), summaryLine = str(source, "summaryLine"), createdAtMs = num(source, "createdAtMs");
  if (!kind || !CHANNEL_ACCESS_NOTIFICATION_KIND_SET.has(kind) || !summaryLine || createdAtMs === undefined || !Number.isSafeInteger(createdAtMs)) throw new WireShapeError();
  const requestId = optionalIdField(source, "requestId"), grantId = optionalIdField(source, "grantId"), readAtMs = optionalSafeIntField(source, "readAtMs");
  const requestedTier = optionalEnumField<ChannelAccessNotificationRequestedTier>(source, "requestedTier", CHANNEL_ACCESS_NOTIFICATION_TIER_SET);
  const executionPlace = optionalEnumField<ChannelAccessNotificationExecutionPlace>(source, "executionPlace", CHANNEL_ACCESS_NOTIFICATION_PLACE_SET);
  return {
    id: requiredIdField(source, "id"), kind: kind as ChannelAccessNotificationKind, agentMemberId: requiredIdField(source, "agentMemberId"),
    ...(requestId === undefined ? {} : { requestId }), ...(grantId === undefined ? {} : { grantId }),
    ...(requestedTier === undefined ? {} : { requestedTier }), ...(executionPlace === undefined ? {} : { executionPlace }),
    summaryLine, createdAtMs, ...(readAtMs === undefined ? {} : { readAtMs }),
  };
}

/** Parse `ChannelAccessNotificationListResponse`: dedupe by normalized `id` and whitelist OpenAPI fields. */
export function channelAccessNotificationsFromWire(value: unknown, expected?: ChannelAccessNotificationScope): ChannelAccessNotification[] {
  const rawList = arrayField(responseRecord(value), "notifications");
  if (rawList === null) throw new WireShapeError();
  const seenIds = new Set<string>(), notifications: ChannelAccessNotification[] = [];
  for (const entry of rawList) {
    const item = channelAccessNotificationFromWire(entry, expected);
    if (seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    notifications.push(item);
  }
  return notifications;
}

/** OpenAPI `listChannelAccessNotifications`: omits `limit` by default (server 50), 0 recipient args. */
export async function listChannelAccessNotifications(workspaceId: string, options: ListChannelAccessNotificationsOptions = {}): Promise<ChannelAccessNotification[]> {
  const ws = workspaceId.trim().toLowerCase();
  if (ws === "") throw new WireShapeError();
  const query = new URLSearchParams();
  if (options.limit !== undefined) {
    if (!Number.isFinite(options.limit)) throw new RangeError("Invalid channel access notification limit");
    query.set("limit", String(Math.min(CHANNEL_ACCESS_NOTIFICATION_MAX_LIMIT, Math.max(CHANNEL_ACCESS_NOTIFICATION_MIN_LIMIT, Math.trunc(options.limit)))));
  }
  const suffix = query.toString();
  const path = `/v1/workspaces/${encodeURIComponent(ws)}/channel-access-notifications${suffix ? `?${suffix}` : ""}`;
  const startedAs = sessionStamp();
  const raw = await request<unknown>(path, { cache: "no-store", ...(options.signal ? { signal: options.signal } : {}) });
  if (!isCurrentSession(startedAs)) {
    const msg = "Session changed while reading channel access notifications.";
    if (typeof DOMException === "function") throw new DOMException(msg, "AbortError");
    const err = new Error(msg); err.name = "AbortError"; throw err;
  }
  return channelAccessNotificationsFromWire(raw, { workspaceId: ws });
}

// ---- Agent ownership transition notifications (ADR-0198 v3 D9 · ADR-0229 R16, #7882) ---
export const AGENT_OWNERSHIP_NOTIFICATION_SCHEMA = "momo.agent.ownership_notifications.v1" as const;
export const AGENT_OWNERSHIP_NOTIFICATION_TRANSITION_KINDS = ["transfer_to_team", "revert_to_personal"] as const;
export type AgentOwnershipNotificationTransitionKind = (typeof AGENT_OWNERSHIP_NOTIFICATION_TRANSITION_KINDS)[number];
const AGENT_OWNERSHIP_NOTIFICATION_KIND_SET: ReadonlySet<string> = new Set(AGENT_OWNERSHIP_NOTIFICATION_TRANSITION_KINDS);
export const AGENT_OWNERSHIP_NOTIFICATION_GRANT_TIERS = ["mention_thread", "since_approved", "history"] as const;
export type RemainingChannelGrantTier = (typeof AGENT_OWNERSHIP_NOTIFICATION_GRANT_TIERS)[number];
const AGENT_OWNERSHIP_NOTIFICATION_TIER_SET: ReadonlySet<string> = new Set(AGENT_OWNERSHIP_NOTIFICATION_GRANT_TIERS);
export const AGENT_OWNERSHIP_NOTIFICATION_MIN_LIMIT = 1, AGENT_OWNERSHIP_NOTIFICATION_DEFAULT_LIMIT = 50, AGENT_OWNERSHIP_NOTIFICATION_MAX_LIMIT = 200;
export interface RemainingChannelGrantNotice {
  grantId: string; channelId: string | null; channelName: string | null; channelVisible: boolean; tier: RemainingChannelGrantTier;
}
export interface AgentOwnershipNotification {
  id: string; transitionId: string; agentMemberId: string; transitionKind: AgentOwnershipNotificationTransitionKind;
  teamMemoryAllowed: boolean; remainingGrants: RemainingChannelGrantNotice[]; summaryLine: string; createdAtMs: number; readAtMs: number | null;
}
export interface ListAgentOwnershipNotificationsOptions { limit?: number; signal?: AbortSignal }

/** Parse one grant notice: clears channelId/channelName whenever channelVisible is false. */
export function remainingChannelGrantNoticeFromWire(value: unknown): RemainingChannelGrantNotice {
  const source = record(value);
  if (source === null) throw new WireShapeError();
  const grantId = requiredIdField(source, "grantId"), channelVisible = bool(source, "channelVisible"), tier = str(source, "tier");
  if (channelVisible === undefined || !tier || !AGENT_OWNERSHIP_NOTIFICATION_TIER_SET.has(tier)) throw new WireShapeError();
  if (!channelVisible) return { grantId, channelId: null, channelName: null, channelVisible: false, tier: tier as RemainingChannelGrantTier };
  const channelId = requiredIdField(source, "channelId"), rawName = source.channelName;
  if (rawName !== undefined && rawName !== null && typeof rawName !== "string") throw new WireShapeError();
  return { grantId, channelId, channelName: typeof rawName === "string" ? rawName : null, channelVisible: true, tier: tier as RemainingChannelGrantTier };
}

/** Parse one ownership notification: separates grants and teamMemoryAllowed, whitelists keys. */
export function agentOwnershipNotificationFromWire(value: unknown, expectedWorkspaceId?: string): AgentOwnershipNotification {
  const source = record(value);
  if (source === null) throw new WireShapeError();
  if ("workspaceId" in source && source.workspaceId !== undefined) {
    const rowWs = str(source, "workspaceId")?.trim().toLowerCase();
    if (!rowWs || (expectedWorkspaceId !== undefined && rowWs !== expectedWorkspaceId)) throw new WireShapeError();
  }
  const transitionKind = str(source, "transitionKind"), teamMemoryAllowed = bool(source, "teamMemoryAllowed");
  const rawGrants = arrayField(source, "remainingGrants"), summaryLine = str(source, "summaryLine"), createdAtMs = num(source, "createdAtMs");
  if (!transitionKind || !AGENT_OWNERSHIP_NOTIFICATION_KIND_SET.has(transitionKind) || teamMemoryAllowed === undefined ||
      rawGrants === null || !summaryLine || createdAtMs === undefined || !Number.isSafeInteger(createdAtMs)) throw new WireShapeError();
  const seenGrantIds = new Set<string>(), remainingGrants: RemainingChannelGrantNotice[] = [];
  for (const entry of rawGrants) {
    const grant = remainingChannelGrantNoticeFromWire(entry);
    if (!seenGrantIds.has(grant.grantId)) { seenGrantIds.add(grant.grantId); remainingGrants.push(grant); }
  }
  return {
    id: requiredIdField(source, "id"), transitionId: requiredIdField(source, "transitionId"),
    agentMemberId: requiredIdField(source, "agentMemberId"), transitionKind: transitionKind as AgentOwnershipNotificationTransitionKind,
    teamMemoryAllowed, remainingGrants, summaryLine, createdAtMs, readAtMs: optionalSafeIntField(source, "readAtMs") ?? null,
  };
}

/** Parse list response: validates schema, dedupes ids, preserves summaryLine and server mask. */
export function agentOwnershipNotificationsFromWire(value: unknown, expectedWorkspaceId?: string): AgentOwnershipNotification[] {
  const root = responseRecord(value);
  if (str(root, "schema") !== AGENT_OWNERSHIP_NOTIFICATION_SCHEMA) throw new WireShapeError();
  const rawList = arrayField(root, "notifications");
  if (rawList === null) throw new WireShapeError();
  const expectedWs = expectedWorkspaceId?.trim().toLowerCase() || undefined;
  const seenIds = new Set<string>(), notifications: AgentOwnershipNotification[] = [];
  for (const entry of rawList) {
    const item = agentOwnershipNotificationFromWire(entry, expectedWs);
    if (!seenIds.has(item.id)) { seenIds.add(item.id); notifications.push(item); }
  }
  return notifications;
}

/** OpenAPI `listAgentOwnershipNotifications`: omits limit by default (50), sends 0 recipient args. */
export async function listAgentOwnershipNotifications(
  workspaceId: string, options: ListAgentOwnershipNotificationsOptions = {}
): Promise<AgentOwnershipNotification[]> {
  const ws = workspaceId.trim().toLowerCase();
  if (ws === "") throw new WireShapeError();
  const query = new URLSearchParams();
  if (options.limit !== undefined) {
    if (!Number.isFinite(options.limit)) throw new RangeError("Invalid agent ownership notification limit");
    query.set("limit", String(Math.min(AGENT_OWNERSHIP_NOTIFICATION_MAX_LIMIT, Math.max(AGENT_OWNERSHIP_NOTIFICATION_MIN_LIMIT, Math.trunc(options.limit)))));
  }
  const suffix = query.toString(), startedAs = sessionStamp();
  const path = `/v1/workspaces/${encodeURIComponent(ws)}/agent-ownership-notifications${suffix ? `?${suffix}` : ""}`;
  const raw = await request<unknown>(path, { cache: "no-store", ...(options.signal ? { signal: options.signal } : {}) });
  if (!isCurrentSession(startedAs)) throw ownerNotificationSessionAbortError();
  return agentOwnershipNotificationsFromWire(raw, ws);
}

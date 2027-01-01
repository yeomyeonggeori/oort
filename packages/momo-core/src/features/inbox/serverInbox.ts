import { takesFinalForm } from "../../lib/koreanParticle";
import { messageRefStubsFromWire, type MessageRefStub } from "../timeline/originRef";
import { isHostedScope } from "../hostedAgents/scopes";
import type { MessageService } from "../../i18n/types";
import type { MessageRef } from "../../i18n/keys";
import { arrayField, bool, num, record, str, stringArrayField } from "../../lib/wire";
import type {
  ServerInboxSignalItem,
  ServerSignalAutomationStage,
  ServerSignalSeverity,
  ServerSignalStatus,
} from "./signalInbox";

// =============================================================================
// 서버 인박스 투영의 와이어 모양 (ADR-0199 D6, E2 #3683). 순수 파서다.
//
//   GET  /v1/workspaces/{ws}/inbox?filter=&cursor=&limit=&muted=
//   PUT  /v1/workspaces/{ws}/inbox/{id}/read
//   POST /v1/workspaces/{ws}/inbox/read-all?filter=&muted=
//
// 서버가 준 사실만 옮긴다. 커서는 불투명 토큰이라 해석하지 않고 그대로 돌려보낸다.
// 시각은 RFC3339 마이크로초(`…:07.123456Z`)인데, 소수 3자리를 넘는 문자열을
// `Date.parse`가 어떻게 읽는지는 엔진마다 다르다(Hermes 포함). 그래서 밀리초까지만
// 남기고 읽는다.
// =============================================================================

/** 서버 항목 종류(D2). `kind`는 `reasons[0]`과 같다. */
export type InboxWireKind = "reply_to_me" | "mention" | "thread_reply" | "dm";

export const INBOX_WIRE_KINDS: readonly InboxWireKind[] = [
  "reply_to_me",
  "mention",
  "thread_reply",
  "dm",
];

/** 서버가 받는 필터 값. 「처리할 일」은 서버 필터가 아니다(승인은 따로 합친다). */
export type InboxServerFilter =
  | "all"
  | "unread"
  | "mention"
  | "reply"
  | "dm"
  | "thread";

export interface InboxQuery {
  filter?: InboxServerFilter;
  cursor?: string;
  seatRequestsCursor?: string;
  limit?: number;
  muted?: "hide" | "show";
}

export interface ServerInboxQuoted {
  id: string;
  authorMemberId: string;
  preview: string;
  deleted: boolean;
}

export interface ServerInboxItem {
  id: string;
  kind: InboxWireKind;
  reasons: InboxWireKind[];
  channel: { id: string; name: string | null; kind: string };
  message: {
    id: string;
    seq: number;
    authorMemberId: string;
    preview: string;
    deleted: boolean;
  };
  quotedMessage?: ServerInboxQuoted;
  rootId?: string;
  /** 그 글의 참조 자리표. 「○○ 님 요청」 글이면 있다. 부탁한 사람은 따로 풀어서 안다. */
  refs?: MessageRefStub[];
  actorMemberId: string;
  createdAtMs: number;
  readAtMs: number | null;
}

export const TEAM_MEMORY_ADMIN_NOTICE_KINDS = [
  "agent_default_ask",
  "agent_default_reading",
  "rollout_required",
  "teammate_call_enabled",
] as const;
export type TeamMemoryAdminNoticeKind = (typeof TEAM_MEMORY_ADMIN_NOTICE_KINDS)[number];

/**
 * One team-memory administrator notice merged onto the first page of
 * `GET /v1/workspaces/{ws}/inbox` (`teamMemoryNotices`, #7381). Carries only
 * the agent name / changed fact — never memory titles, bodies, or counts.
 */
export interface TeamMemoryAdminNotice {
  id: string;
  kind: TeamMemoryAdminNoticeKind;
  agentMemberId?: string;
  actorMemberId?: string;
  summaryLine: string;
  createdAtMs: number;
  readAtMs: number | null;
}

/**
 * Latest valid mention re-notification surfaced on the first page of
 * `GET /v1/workspaces/{ws}/inbox` (`mentionRenotify`, ADR-0199 증보 3, #7508).
 * Omitted when none is active, on follow-up pages, or on older servers.
 */
export interface ServerMentionRenotify {
  inboxItemId: string;
  messageId: string;
  channelId: string;
  requesterMemberId: string;
  requestedAtMs: number;
  expiresAtMs: number;
}

/**
 * 「내 확인 차례」 한 건 (`workConfirmationsPending`, ADR-0236 D10): 프로젝트의 업무가 이 사람의 확인을 기다린다. 사람의 앱 세션의 첫 쪽에만,
 * 오래 기다린 것부터 20건까지 온다. 프로젝트 기능이 꺼졌거나 모르는 서버는 칸을 보내지 않는다. 안 읽음 수에는 들지 않는다.
 */
export interface ServerWorkConfirmation {
  number: number;
  title: string;
  projectId: string;
  projectName: string;
  stageName: string;
  /** 확인은 이 값을 보낸다. 늦은 누름이 다음 확인에 닿지 않는다. */
  stepId: string;
  requestedAtMs: number;
}

/**
 * 「나에게 온 업무」 한 건 (`workArrivalsPending`, ADR-0236 증보 `#work-arrivals` 가7): 남이 나에게 맡겼거나(`assigned`), 수정 요청으로
 * 돌아왔거나(`returned`), 프로젝트에 넣었다(`joined`). 사람의 앱 세션의 첫 쪽에만 스무 건까지 오고, 업무 하나에 줄은 하나다. 시각은 어느
 * 줄에도 없다. 서버의 어느 수에도 들지 않아서 앱이 줄을 센다.
 */
interface WorkArrivalFrom {
  projectId: string;
  projectName: string;
  /** 맡기거나 되돌리거나 넣은 사람. 서버도 모르면 null이고 얼굴 없이 그린다. */
  byMemberId: string | null;
}
interface WorkArrivalItem extends WorkArrivalFrom {
  number: number;
  title: string;
  /** 이미 받은 업무면 null이다. 아직이면, 이 줄에 보이지 않는 설명이 있는지다. */
  hasDescription: boolean | null;
  /** 받기가 함께 보내는 글의 판. 설명이 있으면 오지 않는다: 보이지 않은 글은 줄에서 받지 못한다. */
  textVersion: string | null;
}
export type ServerWorkArrival =
  | (WorkArrivalItem & { kind: "assigned" })
  /** `reason`이 null이면 까닭의 글이 가려졌다. */
  | (WorkArrivalItem & { kind: "returned"; reason: string | null })
  | (WorkArrivalFrom & { kind: "joined" });

/** Only the authenticated inbox grants a place in the decision list. Never infer eligibility from roles. */
type SeatRead = MessageRef<"hostedAgents.seat.none" | "hostedAgents.seat.thread" | "hostedAgents.seat.since" | "hostedAgents.seat.history">;

export interface HostedSeatInboxRow {
  seatRequestId: string;
  requestedAtMs: number;
  requester: { memberId: string; displayName: string; handle: string };
  agent: { memberId: string; displayName: string; handle: string };
  channel: { id: string; name: string; hasGuests: boolean; isConfidential: boolean };
  /** No approval when we cannot explain every permission. Declining is still safe. */
  read: SeatRead | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function seatMember(value: unknown) {
  const memberId = str(value, "memberId");
  const displayName = str(value, "displayName")?.trim();
  const handle = str(value, "handle")?.trim();
  return memberId && UUID.test(memberId) && displayName && handle ? { memberId, displayName, handle } : null;
}

function seatRead(raw: Record<string, unknown>): SeatRead | null {
  const agent = record(raw.agent);
  const target = record(raw.channel);
  const grant = raw.effectiveReadGrantId;
  const date = raw.effectiveReadApprovedAtMs;
  if (
    agent?.classification !== "personal" || agent.executionPlace !== "external_connection" ||
    agent.verifiedBrandBadge !== null || raw.callableAudience !== "owner_only" ||
    (target?.kind !== "public" && target?.kind !== "private") ||
    typeof target.hasGuests !== "boolean" || typeof target.isConfidential !== "boolean" ||
    (grant !== null && (typeof grant !== "string" || !UUID.test(grant))) ||
    (date !== null && (typeof date !== "number" || !Number.isSafeInteger(date) || date > 8.64e15))
  ) return null;
  // evaluate_personal_seat_scopes_and_read_tier permits connect-only and existing grants.
  const scopes = stringArrayField(raw, "effectiveScopes");
  if (!scopes?.every(isHostedScope) || !scopes.includes("agent:port:connect") ||
      scopes.includes("messages:write") !== raw.canWriteMessages ||
      scopes.includes("agent:runs:callback") !== raw.canReportRuns ||
      scopes.includes("agent:inbox:read") !== raw.canReceiveInbox ||
      scopes.includes("agent:jobs:read") !== raw.canClaimJobs ||
      scopes.includes("workspace:propose") !== raw.canProposeWorkspaceActions) return null;
  if (!scopes.includes("messages:read")) {
    return raw.effectiveReadTier === "none" && grant === null && date === null
      ? { key: "hostedAgents.seat.none" } : null;
  }
  if ((grant === null) !== (date === null) || (date !== null && date <= 0)) return null;
  if (raw.effectiveReadTier === "mention_thread") return { key: "hostedAgents.seat.thread" };
  if (date === null) return null;
  if (raw.effectiveReadTier === "since_approved") return { key: "hostedAgents.seat.since", values: { date } };
  if (raw.effectiveReadTier === "history") return { key: "hostedAgents.seat.history" };
  return null;
}

export function seatWords(row: HostedSeatInboxRow, t: MessageService["formatMessage"]) {
  const owner = row.requester.displayName;
  const channel = row.channel.name ? `#${row.channel.name}` : t("hostedAgents.entry.channelGroup");
  const agent = `${row.agent.displayName} @${row.agent.handle}`;
  const risk = [
    row.channel.hasGuests && t("hostedAgents.entry.cardGuests"),
    row.channel.isConfidential && t("hostedAgents.seat.confidential"),
  ].filter(Boolean).join(" ");
  const unknown = t("hostedAgents.seat.unknown");
  const read = row.read ? t(row.read.key, row.read.values as never) : unknown;
  const callers = row.read ? t("hostedAgents.entry.initialOwner", { owner }) : "";
  const request = t("hostedAgents.entry.request");
  const asks = t("hostedAgents.entry.otherHead", {
    requester: owner,
    agent: row.agent.displayName,
    agentJosa: takesFinalForm(row.agent.displayName) ? "final" : "other",
  });
  return { owner, channel, agent, risk, read, callers, request, asks };
}

function parseSeatRequest(value: unknown): HostedSeatInboxRow | null {
  const raw = record(value);
  if (raw?.kind !== "hosted_seat_request") return null;
  const seatRequestId = str(raw, "seatRequestId");
  const requestedAtMs = parseInboxTimeMs(str(raw, "requestedAt"));
  const requester = seatMember(raw.requester);
  const agent = seatMember(raw.agent);
  const id = str(raw.channel, "id");
  const name = str(raw.channel, "name")?.trim();
  if (!seatRequestId || !UUID.test(seatRequestId) || requestedAtMs === null ||
      !requester || !agent || !id || !UUID.test(id)) return null;
  return {
    seatRequestId, requestedAtMs, requester, agent,
    channel: { id, name: name ?? "", hasGuests: bool(raw.channel, "hasGuests") === true, isConfidential: bool(raw.channel, "isConfidential") === true },
    read: name ? seatRead(raw) : null,
  };
}

export interface ServerInboxPage {
  hostedSeatRequestsPending?: HostedSeatInboxRow[];
  hostedSeatRequestsNextCursor?: string | null;
  todoCount?: number;
  items: ServerInboxItem[];
  nextCursor: string | null;
  /** 보이는 안 읽음 수(서버 상한 1000). 필터와 무관한 전체 수다. */
  unreadCount: number;
  /**
   * First page of a full person session only (#7381). Omitted when empty or on
   * servers predating team-memory admin notices.
   */
  teamMemoryNotices?: TeamMemoryAdminNotice[];
  /**
   * First page of a full person session only (ADR-0199 증보 3, #7508/#7509).
   * At most one active mention re-notification, never counted in `unreadCount`.
   */
  mentionRenotify?: ServerMentionRenotify;
  /**
   * Signal items assigned to the current viewer (#7471, S11). Omitted when empty
   * or on servers predating signal inbox projection.
   */
  signalItems?: ServerInboxSignalItem[];
  workConfirmations?: ServerWorkConfirmation[];
  workArrivals?: ServerWorkArrival[];
}

export interface InboxItemReadResult {
  id: string;
  readAtMs: number;
  unreadCount: number;
}

export interface InboxReadAllResult {
  marked: number;
  unreadCount: number;
}

/** RFC3339 → epoch ms. 소수부는 3자리로 자른다. 읽을 수 없으면 `null`. */
export function parseInboxTimeMs(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.replace(/(\.\d{3})\d+/, "$1");
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function wireKind(raw: unknown): InboxWireKind | null {
  return INBOX_WIRE_KINDS.find((kind) => kind === raw) ?? null;
}

function parseQuoted(raw: unknown): ServerInboxQuoted | undefined {
  const id = str(raw, "id");
  const authorMemberId = str(raw, "authorMemberId");
  if (id === undefined || authorMemberId === undefined) return undefined;
  return {
    id,
    authorMemberId,
    preview: str(raw, "preview") ?? "",
    deleted: bool(raw, "deleted") ?? false,
  };
}

/** 모양이 어긋난 항목은 `null`. 한 줄이 깨졌다고 목록 전체를 버리지 않는다. */
export function parseInboxItem(raw: unknown): ServerInboxItem | null {
  const id = str(raw, "id");
  const kind = wireKind(str(raw, "kind"));
  const channel = record(record(raw)?.channel);
  const message = record(record(raw)?.message);
  const actorMemberId = str(raw, "actorMemberId");
  const createdAtMs = parseInboxTimeMs(str(raw, "createdAt"));
  const channelId = str(channel, "id");
  const messageId = str(message, "id");
  const seq = num(message, "seq");
  const authorMemberId = str(message, "authorMemberId");
  if (
    id === undefined ||
    kind === null ||
    channelId === undefined ||
    messageId === undefined ||
    seq === undefined ||
    authorMemberId === undefined ||
    actorMemberId === undefined ||
    createdAtMs === null
  ) {
    return null;
  }
  const reasons = (arrayField(raw, "reasons") ?? [])
    .map(wireKind)
    .filter((reason): reason is InboxWireKind => reason !== null);
  const readAtRaw = str(raw, "readAt");
  const readAtMs = parseInboxTimeMs(readAtRaw);
  const quoted = parseQuoted(record(raw)?.quotedMessage);
  const rootId = str(raw, "rootId");
  const refs = messageRefStubsFromWire(record(raw)?.refs);
  return {
    id,
    kind,
    reasons: reasons.length > 0 ? reasons : [kind],
    channel: {
      id: channelId,
      name: str(channel, "name") ?? null,
      kind: str(channel, "kind") ?? "",
    },
    message: {
      id: messageId,
      seq,
      authorMemberId,
      preview: str(message, "preview") ?? "",
      deleted: bool(message, "deleted") ?? false,
    },
    ...(quoted === undefined ? {} : { quotedMessage: quoted }),
    ...(rootId === undefined ? {} : { rootId }),
    ...(refs.length === 0 ? {} : { refs }),
    actorMemberId,
    createdAtMs,
    // readAt이 문자열인데 못 읽으면 읽은 것으로 본다(안 읽음으로 되돌려 알림처럼 굴지 않는다).
    readAtMs: readAtRaw === undefined ? null : (readAtMs ?? 0),
  };
}

function teamMemoryNoticeKind(raw: unknown): TeamMemoryAdminNoticeKind | null {
  return TEAM_MEMORY_ADMIN_NOTICE_KINDS.find((kind) => kind === raw) ?? null;
}

/** One malformed admin notice is dropped without discarding the inbox page. */
export function parseTeamMemoryAdminNotice(raw: unknown): TeamMemoryAdminNotice | null {
  const id = str(raw, "id");
  const kind = teamMemoryNoticeKind(str(raw, "kind"));
  const summaryLine = str(raw, "summaryLine");
  const createdAtMs = parseInboxTimeMs(str(raw, "createdAt"));
  if (
    id === undefined ||
    id.length === 0 ||
    kind === null ||
    summaryLine === undefined ||
    summaryLine.length === 0 ||
    createdAtMs === null
  ) {
    return null;
  }
  const agentMemberId = str(raw, "agentMemberId");
  if (kind === "agent_default_reading" && !agentMemberId) return null;
  const actorMemberId = str(raw, "actorMemberId");
  const readAtRaw = str(raw, "readAt");
  const readAtMs = parseInboxTimeMs(readAtRaw);
  return {
    id,
    kind,
    ...(agentMemberId !== undefined && agentMemberId.length > 0 ? { agentMemberId } : {}),
    ...(actorMemberId !== undefined && actorMemberId.length > 0 ? { actorMemberId } : {}),
    summaryLine,
    createdAtMs,
    readAtMs: readAtRaw === undefined ? null : (readAtMs ?? 0),
  };
}

export interface MentionRenotifyReceipt {
  status: "accepted";
  messageId: string;
  requestedAtMs: number;
  expiresAtMs: number;
}

export function parseMentionRenotifyResponse(raw: unknown): MentionRenotifyReceipt | null {
  const obj = record(raw);
  if (obj === null) return null;
  if (str(obj, "status") !== "accepted") return null;
  const messageId = str(obj, "messageId");
  const requestedAtMs = parseInboxTimeMs(str(obj, "requestedAt"));
  const expiresAtMs = parseInboxTimeMs(str(obj, "expiresAt"));
  if (
    messageId === undefined ||
    messageId.length === 0 ||
    requestedAtMs === null ||
    expiresAtMs === null
  ) {
    return null;
  }
  return {
    status: "accepted",
    messageId,
    requestedAtMs,
    expiresAtMs,
  };
}

/** Malformed `mentionRenotify` is ignored without discarding the inbox page. */
export function parseMentionRenotify(raw: unknown): ServerMentionRenotify | null {
  const obj = record(raw);
  if (obj === null) return null;
  const inboxItemId = str(obj, "inboxItemId");
  const messageId = str(obj, "messageId");
  const channelId = str(obj, "channelId");
  const requesterMemberId = str(obj, "requesterMemberId");
  const requestedAtMs = parseInboxTimeMs(str(obj, "requestedAt"));
  const expiresAtMs = parseInboxTimeMs(str(obj, "expiresAt"));
  if (
    inboxItemId === undefined ||
    inboxItemId.length === 0 ||
    messageId === undefined ||
    messageId.length === 0 ||
    channelId === undefined ||
    channelId.length === 0 ||
    requesterMemberId === undefined ||
    requesterMemberId.length === 0 ||
    requestedAtMs === null ||
    expiresAtMs === null
  ) {
    return null;
  }
  return {
    inboxItemId,
    messageId,
    channelId,
    requesterMemberId,
    requestedAtMs,
    expiresAtMs,
  };
}

const SIGNAL_STATUSES: readonly ServerSignalStatus[] = [
  "received",
  "triaging",
  "work_opened",
  "working",
  "pr_opened",
  "awaiting_merge",
  "resolved",
  "dismissed",
  "handed_off",
  "paused",
  "failed",
];

const SIGNAL_SEVERITIES: readonly ServerSignalSeverity[] = ["info", "normal", "urgent"];

const SIGNAL_STAGES: readonly ServerSignalAutomationStage[] = [
  "notify_only",
  "triage_and_work",
  "pull_request",
];

function signalStatus(raw: unknown): ServerSignalStatus | null {
  return SIGNAL_STATUSES.find((status) => status === raw) ?? null;
}

function signalSeverity(raw: unknown): ServerSignalSeverity {
  return SIGNAL_SEVERITIES.find((sev) => sev === raw) ?? "normal";
}

function signalStage(raw: unknown): ServerSignalAutomationStage {
  return SIGNAL_STAGES.find((stage) => stage === raw) ?? "triage_and_work";
}

/** One malformed signal inbox item is dropped without discarding the inbox page. */
export function parseServerInboxSignalItem(raw: unknown): ServerInboxSignalItem | null {
  const id = str(raw, "id");
  const signalId = str(raw, "signalId") ?? id;
  const installationId = str(raw, "installationId") ?? "";
  const channel = record(record(raw)?.channel);
  const channelId = str(raw, "channelId") ?? str(channel, "id");
  const channelName = str(raw, "channelName") ?? str(channel, "name") ?? null;
  const message = record(record(raw)?.message);
  const messageId = str(raw, "messageId") ?? str(message, "id");
  const messageSeq = num(raw, "messageSeq") ?? num(message, "seq") ?? 0;
  const addressLabel = str(raw, "addressLabel") ?? str(raw, "title");
  const assignedHumanId = str(raw, "assignedHumanId");
  const status = signalStatus(str(raw, "status"));
  const createdAtMs = parseInboxTimeMs(str(raw, "createdAt"));
  if (
    id === undefined ||
    signalId === undefined ||
    channelId === undefined ||
    messageId === undefined ||
    addressLabel === undefined ||
    assignedHumanId === undefined ||
    status === null ||
    createdAtMs === null
  ) {
    return null;
  }
  const updatedAtMs = parseInboxTimeMs(str(raw, "updatedAt")) ?? createdAtMs;
  const claimedAtRaw = str(raw, "claimedAt");
  const claimedAtMs = claimedAtRaw === undefined ? null : parseInboxTimeMs(claimedAtRaw);
  const readAtRaw = str(raw, "readAt");
  const readAtMs = readAtRaw === undefined ? null : (parseInboxTimeMs(readAtRaw) ?? 0);
  const prUrl = str(raw, "prUrl") ?? null;
  const prNumber = num(raw, "prNumber") ?? null;
  const pausedReason = str(raw, "pausedReason") ?? null;
  const failureReason = str(raw, "failureReason") ?? null;
  const automationPaused = bool(raw, "automationPaused") ?? false;
  return {
    id,
    signalId,
    installationId,
    channelId,
    channelName,
    messageId,
    messageSeq,
    addressLabel,
    assignedHumanId,
    status,
    severity: signalSeverity(str(raw, "severity")),
    automationStage: signalStage(str(raw, "automationStage")),
    summary: str(raw, "summary") ?? str(message, "preview") ?? "",
    createdAtMs,
    updatedAtMs,
    claimedAtMs,
    readAtMs,
    ...(prUrl !== null ? { prUrl } : {}),
    ...(prNumber !== null ? { prNumber } : {}),
    ...(pausedReason !== null ? { pausedReason } : {}),
    ...(failureReason !== null ? { failureReason } : {}),
    ...(automationPaused ? { automationPaused: true } : {}),
  };
}

/** 모양이 어긋난 줄은 `null`. 확인할 단계를 모르면 답할 수 없으므로 그리지 않는다. */
export function parseWorkConfirmation(raw: unknown): ServerWorkConfirmation | null {
  const number = num(raw, "number");
  const title = str(raw, "title");
  const projectId = str(raw, "projectId");
  const projectName = str(raw, "projectName");
  const stageName = str(raw, "stageName");
  const stepId = str(raw, "stepId");
  const requestedAtMs = parseInboxTimeMs(str(raw, "requestedAt"));
  if (number === undefined || !title || !projectId || !projectName || stageName === undefined || !stepId || requestedAtMs === null) return null;
  return { number, title, projectId, projectName, stageName, stepId, requestedAtMs };
}

/** 어긋난 줄과 모르는 `kind`는 `null`이다. 그리지도 세지도 않는다. */
export function parseWorkArrival(raw: unknown): ServerWorkArrival | null {
  const kind = str(raw, "kind");
  const projectId = str(raw, "projectId");
  const projectName = str(raw, "projectName");
  if (!projectId || !projectName) return null;
  const from = { projectId, projectName, byMemberId: str(raw, "byMemberId") || null };
  if (kind === "joined") return { kind, ...from };
  const number = num(raw, "number");
  const title = str(raw, "title");
  if ((kind !== "assigned" && kind !== "returned") || number === undefined || !title) return null;
  // 맡음은 늘 받을 것이 있다. 설명이 있는지를 서버가 말하지 않았으면 있는 것으로 보고 업무를 열어 읽게 한다.
  const hasDescription = bool(raw, "hasDescription") ?? (kind === "assigned" ? true : null);
  const item = { ...from, number, title, hasDescription, textVersion: str(raw, "textVersion") || null };
  return kind === "assigned" ? { kind, ...item } : { kind, ...item, reason: str(raw, "reason") || null };
}

export function parseInboxPage(raw: unknown): ServerInboxPage | null {
  const items = arrayField(raw, "items");
  if (items === null) return null;
  const nextCursor = str(raw, "nextCursor");
  const seats = arrayField(raw, "hostedSeatRequestsPending");
  const todoCount = num(raw, "todoCount");
  const rawNotices = arrayField(raw, "teamMemoryNotices");
  const teamMemoryNotices =
    rawNotices === null
      ? []
      : rawNotices
          .map(parseTeamMemoryAdminNotice)
          .filter((notice): notice is TeamMemoryAdminNotice => notice !== null);
  const mentionRenotify = parseMentionRenotify(record(raw)?.mentionRenotify);
  const rawSignals = arrayField(raw, "signalItems") ?? arrayField(raw, "signals");
  const signalItems =
    rawSignals === null
      ? []
      : rawSignals
          .map(parseServerInboxSignalItem)
          .filter((item): item is ServerInboxSignalItem => item !== null);
  const workConfirmations = (arrayField(raw, "workConfirmationsPending") ?? [])
    .map(parseWorkConfirmation)
    .filter((row): row is ServerWorkConfirmation => row !== null);
  const workArrivals = (arrayField(raw, "workArrivalsPending") ?? [])
    .map(parseWorkArrival)
    .filter((row): row is ServerWorkArrival => row !== null);
  return {
    items: items
      .map(parseInboxItem)
      .filter((item): item is ServerInboxItem => item !== null),
    nextCursor: nextCursor === undefined || nextCursor === "" ? null : nextCursor,
    unreadCount: Math.max(0, num(raw, "unreadCount") ?? 0),
    ...(seats === null ? {} : {
      hostedSeatRequestsPending: seats.map(parseSeatRequest).filter((row): row is HostedSeatInboxRow => row !== null),
      hostedSeatRequestsNextCursor: str(raw, "hostedSeatRequestsNextCursor") || null,
    }),
    ...(todoCount === undefined ? {} : { todoCount }),
    ...(teamMemoryNotices.length > 0 ? { teamMemoryNotices } : {}),
    ...(mentionRenotify !== null ? { mentionRenotify } : {}),
    ...(signalItems.length > 0 ? { signalItems } : {}),
    ...(workConfirmations.length > 0 ? { workConfirmations } : {}),
    ...(workArrivals.length > 0 ? { workArrivals } : {}),
  };
}

export function parseInboxItemRead(raw: unknown): InboxItemReadResult | null {
  const id = str(raw, "id");
  const readAtMs = parseInboxTimeMs(str(raw, "readAt"));
  if (id === undefined || readAtMs === null) return null;
  return { id, readAtMs, unreadCount: Math.max(0, num(raw, "unreadCount") ?? 0) };
}

export function parseInboxReadAll(raw: unknown): InboxReadAllResult | null {
  const marked = num(raw, "marked");
  if (marked === undefined) return null;
  return { marked, unreadCount: Math.max(0, num(raw, "unreadCount") ?? 0) };
}

export function inboxQueryString(query: InboxQuery): string {
  const params = new URLSearchParams();
  if (query.filter !== undefined && query.filter !== "all") {
    params.set("filter", query.filter);
  }
  if (query.seatRequestsCursor !== undefined) params.set("seatRequestsCursor", query.seatRequestsCursor);
  if (query.cursor !== undefined) params.set("cursor", query.cursor);
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.muted !== undefined) params.set("muted", query.muted);
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
}

// ---- 구 서버 판별 ---------------------------------------------------------

/**
 * `GET …/inbox`가 404면 이 서버에는 인박스 투영이 없다(v0.1.20 이하). 404만 그렇다:
 * 5xx·네트워크 오류는 「서버가 없다」가 아니라 장애이므로 후퇴하지 않는다.
 */
export function isInboxAbsentStatus(status: number): boolean {
  return status === 404;
}

// ---- 실시간 ---------------------------------------------------------------

/** 개인 채널. 접미사는 연결 토큰의 `sub`와 바이트 단위로 같아야 해서 대문자다. */
export function readStateRailChannelName(memberId: string): string {
  return `user:read-state#${memberId.toUpperCase()}`;
}

export type InboxEventType =
  | "inbox_item.created"
  | "inbox_item.read"
  | "inbox.read_all";

export interface InboxEvent {
  type: InboxEventType;
  /** `inbox_item.*`의 항목 id. read_all에는 없다. */
  itemId?: string;
}

/**
 * 개인 채널의 발행물이 인박스 신호인가. 페이로드는 id와 시각뿐이고 본문이 없어서,
 * 받으면 목록을 다시 조회한다. 같은 채널의 read-state 프레임 등은 `null`.
 */
export function asInboxEvent(data: unknown): InboxEvent | null {
  const frame = record(data);
  const type = str(frame, "type");
  if (
    type !== "inbox_item.created" &&
    type !== "inbox_item.read" &&
    type !== "inbox.read_all"
  ) {
    return null;
  }
  const itemId = str(record(frame?.payload), "item_id");
  return itemId === undefined ? { type } : { type, itemId };
}

/** 같은 개인 채널의 「따라가는 스레드의 안 읽은 답글 수가 바뀌었을 수 있다」 신호(서버 #5667, ADR-0124 증보 4). */
export const FOLLOWED_UNREAD_EVENT = "followed_unread.updated";

/**
 * 개인 채널의 발행물이 `followed_unread.updated`인가. 프레임은 id만 싣고 수를 싣지 않는다: 뜻은 「읽음 투영을 다시 읽어라」뿐이라
 * `type`만 본다. 인박스 신호와 따로 둔다 — 인박스 목록은 이 신호로 다시 읽을 까닭이 없다(인박스 항목이 생기지 않는 직접 따라가기에도 온다).
 */
export function isFollowedUnreadSignal(data: unknown): boolean {
  return str(record(data), "type") === FOLLOWED_UNREAD_EVENT;
}

/** 같은 개인 채널의 「DM 참여자가 바뀌었다」 신호(#8126). */
export const DM_MEMBERS_CHANGED_EVENT = "dm.members.changed";

/**
 * 개인 채널의 발행물이 `dm.members.changed`이면 그 대화 번호를 돌려주고, 아니면 `null`이다.
 * 낯선 종류나 `payload.channel_id`가 없는 어긋난 프레임은 버린다.
 */
export function dmMembersChangedChannelId(data: unknown): string | null {
  const frame = record(data);
  if (str(frame, "type") !== DM_MEMBERS_CHANGED_EVENT) return null;
  const channelId = str(record(frame?.payload), "channel_id");
  return channelId !== undefined && channelId.length > 0 ? channelId : null;
}

/**
 * 개인 채널의 발행물이 `dm.members.changed`인가.
 * 서버는 대화 번호만 싣고 누가 바뀌었는지는 싣지 않는다: 뜻은 「대화 목록을 다시 읽어라」다.
 */
export function isDmMembersChangedSignal(data: unknown): boolean {
  return dmMembersChangedChannelId(data) !== null;
}

/** Thin realtime signal on `user:read-state#<ADMIN>` for team-memory admin notices (#7381). */
export const TEAM_MEMORY_ADMIN_NOTIFIED_EVENT = "memory.agent_grant.admin_notified";

export function isTeamMemoryAdminNotifiedSignal(data: unknown): boolean {
  return str(record(data), "type") === TEAM_MEMORY_ADMIN_NOTIFIED_EVENT;
}

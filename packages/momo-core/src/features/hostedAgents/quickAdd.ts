import type { PlainMessageKey } from "../../i18n/keys";
import {
  uuidEq,
  type Channel,
  type MembershipRole,
  type RosterMember,
} from "../../lib/api";
import { arrayField, bool, num, record, str, stringArrayField } from "../../lib/wire";
import { isChannelMember } from "../channels/memberAdd";
import { isMyExternalAgent } from "./entry";
import type { HostedAgentConnection } from "./model";
import {
  canRequestHostedSeat,
  hostedConnectionForAgent,
  type HostedSeatRequestRow,
  type HostedSeatRequestStatus,
} from "./seatRequest";

// =============================================================================
// 채널에서 이미 연결한 에이전트 빠른 추가 · 개인 요청 모형 (AI-U1 #7506 · AI-E1 #7505)
//
// 계약:
//   * GET  /v1/workspaces/{ws}/channels/{ch}/hosted-team-agents/addable
//   * POST /v1/workspaces/{ws}/channels/{ch}/hosted-team-agents/{conn}/approve
//     본문 닫힌 객체: {"previewToken": "qapv1...."} (추가 키 0)
//   * 개인용 연결은 기존 PX2 경로(seat-requests)만 쓰며 자기 승인 단추를 두지 않는다.
//   * 공식 제품 로고는 서버가 검증해 내려준 닫힌 enum(`verifiedBrandBadge`)에만 연결한다.
//     이름 · 핸들 · 로컬 앱 감지만으로 제품 로고를 붙이지 않는다.
//   * previewToken · 서버 영어 원문 · 비밀값은 화면 문구나 로그로 옮기지 않는다.
// =============================================================================

export const VERIFIED_AGENT_BRAND_BADGES = [
  "grokbot",
  "muse",
  "dots",
  "pickle",
] as const;
export type VerifiedAgentBrandBadge = (typeof VERIFIED_AGENT_BRAND_BADGES)[number];

/**
 * 공식 출처와 사용 조건이 확인된 제품 식별자만 통과시킨다.
 * 이름 · 핸들 · 로컬 감지 결과는 여기로 넘기지 않으며, 모르는 값은 모두 `null`(기본 아이콘)이다.
 */
export function resolveVerifiedBrandBadge(raw: unknown): VerifiedAgentBrandBadge | null {
  if (typeof raw !== "string") return null;
  return (VERIFIED_AGENT_BRAND_BADGES as readonly string[]).includes(raw)
    ? (raw as VerifiedAgentBrandBadge)
    : null;
}

export const QUICK_ADD_INELIGIBLE_REASONS = [
  "has_guests",
  "is_confidential",
  "archived",
  "dm",
] as const;
export type QuickAddIneligibleReason = (typeof QUICK_ADD_INELIGIBLE_REASONS)[number];

export const QUICK_ADD_READ_TIERS = [
  "none",
  "mention_thread",
  "since_approved",
  "history",
] as const;
export type QuickAddReadTier = (typeof QUICK_ADD_READ_TIERS)[number];

/** #7505(`hosted_team_quick_add.rs`)의 닫힌 오류 코드 16종. */
export const QUICK_ADD_ERROR_CODES = [
  "invalid_request",
  "forbidden",
  "not_found",
  "hosted_delivery_disabled",
  "channel_not_eligible_quick_add",
  "personal_connection_requires_seat_request",
  "classification_pending",
  "connection_not_ready",
  "scope_combination_not_eligible",
  "read_tier_unresolvable",
  "already_seated",
  "channel_limit_reached",
  "pending_approval_exists",
  "approval_preview_expired",
  "approval_preview_reused",
  "approval_preview_stale",
] as const;
export type QuickAddErrorCode = (typeof QUICK_ADD_ERROR_CODES)[number];

export interface QuickAddChannelInfo {
  channelId: string;
  channelName: string;
  kind: string;
  browseListed: boolean;
  memberCount: number;
  hasGuests: boolean;
  isConfidential: boolean;
  archived: boolean;
  eligibleForQuickAdd: boolean;
  ineligibleReason: QuickAddIneligibleReason | null;
}

export interface QuickAddCandidate {
  connectionId: string;
  agentMemberId: string;
  agentDisplayName: string;
  handle: string;
  classification: "team";
  executionPlace: "external_connection";
  verifiedBrandBadge: VerifiedAgentBrandBadge | null;
  authMode: string;
  approvedChannelCountBefore: number;
  approvedChannelCountAfter: number;
  maxApprovedChannels: number;
  effectiveScopes: string[];
  effectiveReadTier: QuickAddReadTier;
  effectiveReadGrantId: string | null;
  effectiveReadApprovedAtMs: number | null;
  canWriteMessages: boolean;
  canReportRuns: boolean;
  canReceiveInbox: boolean;
  canClaimJobs: boolean;
  canProposeWorkspaceActions: boolean;
  existingTeamMemoryGrant: boolean;
  newlyGrantedScopesCount: number;
  newlyGrantedTeamMemoryCount: number;
  newlyGrantedReadTierUpgradesCount: number;
  newlyGrantedTeammateCallCount: number;
  jobsEnqueuedOnApprove: number;
  alreadyChannelMember: boolean;
  reSeat: boolean;
  /** 서버가 서명한 5분 1회용 표지. POST 본문에만 싣고 화면 · 로그 · 클립보드에 쓰지 않는다. */
  previewToken: string;
  expiresAtMs: number;
}

export interface QuickAddListData {
  channel: QuickAddChannelInfo;
  maxApprovedChannels: number;
  candidates: QuickAddCandidate[];
}

export type QuickAddListResult =
  | { kind: "ok"; data: QuickAddListData }
  | { kind: "forbidden" }
  | { kind: "notFound" }
  | { kind: "disabled" }
  | { kind: "unsupported" }
  | { kind: "failed"; status?: number };

export interface QuickAddApproveData {
  connectionId: string;
  channelId: string;
  agentMemberId: string;
  approvedChannelCount: number;
  effectiveReadTier: QuickAddReadTier;
  effectiveReadGrantId: string | null;
  effectiveReadApprovedAtMs: number | null;
  reSeated: boolean;
  jobsEnqueued: 0;
}

export type QuickAddApproveResult =
  | { kind: "ok"; data: QuickAddApproveData }
  | { kind: "refused"; code: QuickAddErrorCode; status: number }
  | { kind: "unsupported" }
  | { kind: "failed"; status?: number };

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function isReadTier(value: string | undefined): value is QuickAddReadTier {
  return (QUICK_ADD_READ_TIERS as readonly (string | undefined)[]).includes(value);
}

function isIneligibleReason(value: unknown): value is QuickAddIneligibleReason {
  return (
    typeof value === "string" &&
    (QUICK_ADD_INELIGIBLE_REASONS as readonly string[]).includes(value)
  );
}

function extractErrorCode(body: unknown): QuickAddErrorCode | null {
  const err = record(record(body)?.error);
  const code = str(err, "code");
  if (!code) return null;
  return (QUICK_ADD_ERROR_CODES as readonly string[]).includes(code)
    ? (code as QuickAddErrorCode)
    : null;
}

function failed(status?: number): { kind: "failed"; status?: number } {
  return status === undefined ? { kind: "failed" } : { kind: "failed", status };
}

function parseChannelInfo(raw: unknown, requestedChannelId: string): QuickAddChannelInfo | null {
  const obj = record(raw);
  if (!obj) return null;
  const channelId = str(obj, "channelId");
  const channelName = str(obj, "channelName");
  const kind = str(obj, "kind");
  const browseListed = bool(obj, "browseListed");
  const memberCount = num(obj, "memberCount");
  const hasGuests = bool(obj, "hasGuests");
  const isConfidential = bool(obj, "isConfidential");
  const archived = bool(obj, "archived");
  const eligibleForQuickAdd = bool(obj, "eligibleForQuickAdd");
  const rawReason = obj.ineligibleReason;
  const ineligibleReason =
    rawReason === null || rawReason === undefined
      ? null
      : isIneligibleReason(rawReason)
        ? rawReason
        : undefined;
  if (
    !channelId ||
    !sameId(channelId, requestedChannelId) ||
    channelName === undefined ||
    !kind ||
    browseListed === undefined ||
    memberCount === undefined ||
    hasGuests === undefined ||
    isConfidential === undefined ||
    archived === undefined ||
    eligibleForQuickAdd === undefined ||
    ineligibleReason === undefined
  ) {
    return null;
  }
  return {
    channelId,
    channelName,
    kind,
    browseListed,
    memberCount,
    hasGuests,
    isConfidential,
    archived,
    eligibleForQuickAdd,
    ineligibleReason,
  };
}

function parseCandidate(raw: unknown): QuickAddCandidate | null {
  const obj = record(raw);
  if (!obj) return null;
  const connectionId = str(obj, "connectionId");
  const agentMemberId = str(obj, "agentMemberId");
  const agentDisplayName = str(obj, "agentDisplayName");
  const handle = str(obj, "handle");
  const classification = str(obj, "classification");
  const executionPlace = str(obj, "executionPlace");
  const authMode = str(obj, "authMode");
  const approvedChannelCountBefore = num(obj, "approvedChannelCountBefore");
  const approvedChannelCountAfter = num(obj, "approvedChannelCountAfter");
  const maxApprovedChannels = num(obj, "maxApprovedChannels");
  const effectiveScopes = stringArrayField(obj, "effectiveScopes");
  const effectiveReadTier = str(obj, "effectiveReadTier");
  const canWriteMessages = bool(obj, "canWriteMessages");
  const canReportRuns = bool(obj, "canReportRuns");
  const canReceiveInbox = bool(obj, "canReceiveInbox");
  const canClaimJobs = bool(obj, "canClaimJobs");
  const canProposeWorkspaceActions = bool(obj, "canProposeWorkspaceActions");
  const existingTeamMemoryGrant = bool(obj, "existingTeamMemoryGrant");
  const newlyGrantedScopesCount = num(obj, "newlyGrantedScopesCount");
  const newlyGrantedTeamMemoryCount = num(obj, "newlyGrantedTeamMemoryCount");
  const newlyGrantedReadTierUpgradesCount = num(obj, "newlyGrantedReadTierUpgradesCount");
  const newlyGrantedTeammateCallCount = num(obj, "newlyGrantedTeammateCallCount");
  const jobsEnqueuedOnApprove = num(obj, "jobsEnqueuedOnApprove");
  const alreadyChannelMember = bool(obj, "alreadyChannelMember");
  const reSeat = bool(obj, "reSeat");
  const previewToken = str(obj, "previewToken");
  const expiresAtMs = num(obj, "expiresAtMs");

  if (
    !connectionId ||
    !agentMemberId ||
    agentDisplayName === undefined ||
    !handle ||
    classification !== "team" ||
    executionPlace !== "external_connection" ||
    !authMode ||
    approvedChannelCountBefore === undefined ||
    approvedChannelCountAfter === undefined ||
    maxApprovedChannels === undefined ||
    effectiveScopes === null ||
    !isReadTier(effectiveReadTier) ||
    canWriteMessages === undefined ||
    canReportRuns === undefined ||
    canReceiveInbox === undefined ||
    canClaimJobs === undefined ||
    canProposeWorkspaceActions === undefined ||
    existingTeamMemoryGrant === undefined ||
    newlyGrantedScopesCount === undefined ||
    newlyGrantedTeamMemoryCount === undefined ||
    newlyGrantedReadTierUpgradesCount === undefined ||
    newlyGrantedTeammateCallCount === undefined ||
    jobsEnqueuedOnApprove === undefined ||
    alreadyChannelMember === undefined ||
    reSeat === undefined ||
    !previewToken ||
    expiresAtMs === undefined
  ) {
    return null;
  }

  const rawGrantId = obj.effectiveReadGrantId;
  const effectiveReadGrantId =
    rawGrantId === null || rawGrantId === undefined
      ? null
      : typeof rawGrantId === "string"
        ? rawGrantId
        : undefined;
  const rawApprovedAt = obj.effectiveReadApprovedAtMs;
  const effectiveReadApprovedAtMs =
    rawApprovedAt === null || rawApprovedAt === undefined
      ? null
      : typeof rawApprovedAt === "number" && Number.isFinite(rawApprovedAt)
        ? rawApprovedAt
        : undefined;
  if (effectiveReadGrantId === undefined || effectiveReadApprovedAtMs === undefined) {
    return null;
  }

  return {
    connectionId,
    agentMemberId,
    agentDisplayName,
    handle,
    classification,
    executionPlace,
    verifiedBrandBadge: resolveVerifiedBrandBadge(obj.verifiedBrandBadge),
    authMode,
    approvedChannelCountBefore,
    approvedChannelCountAfter,
    maxApprovedChannels,
    effectiveScopes,
    effectiveReadTier,
    effectiveReadGrantId,
    effectiveReadApprovedAtMs,
    canWriteMessages,
    canReportRuns,
    canReceiveInbox,
    canClaimJobs,
    canProposeWorkspaceActions,
    existingTeamMemoryGrant,
    newlyGrantedScopesCount,
    newlyGrantedTeamMemoryCount,
    newlyGrantedReadTierUpgradesCount,
    newlyGrantedTeammateCallCount,
    jobsEnqueuedOnApprove,
    alreadyChannelMember,
    reSeat,
    previewToken,
    expiresAtMs,
  };
}

export function parseQuickAddList(
  status: number,
  body: unknown,
  requestedChannelId: string
): QuickAddListResult {
  if (status === 405 || status === 501) return { kind: "unsupported" };
  const code = extractErrorCode(body);
  if (status === 403) return { kind: "forbidden" };
  if (status === 404) {
    // 옛 서버(경로 미지원)는 닫힌 error.code 없이 404를 돌려준다.
    return code === "not_found" ? { kind: "notFound" } : { kind: "unsupported" };
  }
  if (status === 409 && code === "hosted_delivery_disabled") return { kind: "disabled" };
  if (status !== 200) return failed(status);

  const root = record(body);
  const channel = parseChannelInfo(root?.channel, requestedChannelId);
  const maxApprovedChannels = num(root, "maxApprovedChannels");
  const rawCandidates = arrayField(root, "candidates");
  if (!channel || maxApprovedChannels === undefined || rawCandidates === null) {
    return failed(status);
  }
  const candidates = rawCandidates
    .map(parseCandidate)
    .filter((item): item is QuickAddCandidate => item !== null);
  return {
    kind: "ok",
    data: {
      channel,
      maxApprovedChannels,
      candidates,
    },
  };
}

export function parseQuickAddApprove(
  status: number,
  body: unknown,
  requestedChannelId: string,
  requestedConnectionId: string
): QuickAddApproveResult {
  if (status === 405 || status === 501) return { kind: "unsupported" };
  const code = extractErrorCode(body);
  if (status === 404 && code !== "not_found") return { kind: "unsupported" };
  if ((status === 400 || status === 403 || status === 404 || status === 409) && code !== null) {
    return { kind: "refused", code, status };
  }
  if (status !== 200) return failed(status);

  const obj = record(body);
  const connectionId = str(obj, "connectionId");
  const channelId = str(obj, "channelId");
  const agentMemberId = str(obj, "agentMemberId");
  const approvedChannelCount = num(obj, "approvedChannelCount");
  const effectiveReadTier = str(obj, "effectiveReadTier");
  const reSeated = bool(obj, "reSeated");
  const jobsEnqueued = num(obj, "jobsEnqueued");
  const rawGrantId = obj?.effectiveReadGrantId;
  const effectiveReadGrantId =
    rawGrantId === null || rawGrantId === undefined
      ? null
      : typeof rawGrantId === "string"
        ? rawGrantId
        : undefined;
  const rawApprovedAt = obj?.effectiveReadApprovedAtMs;
  const effectiveReadApprovedAtMs =
    rawApprovedAt === null || rawApprovedAt === undefined
      ? null
      : typeof rawApprovedAt === "number" && Number.isFinite(rawApprovedAt)
        ? rawApprovedAt
        : undefined;

  if (
    !connectionId ||
    !sameId(connectionId, requestedConnectionId) ||
    !channelId ||
    !sameId(channelId, requestedChannelId) ||
    !agentMemberId ||
    approvedChannelCount === undefined ||
    !isReadTier(effectiveReadTier) ||
    reSeated === undefined ||
    jobsEnqueued !== 0 ||
    effectiveReadGrantId === undefined ||
    effectiveReadApprovedAtMs === undefined
  ) {
    return failed(status);
  }

  return {
    kind: "ok",
    data: {
      connectionId,
      channelId,
      agentMemberId,
      approvedChannelCount,
      effectiveReadTier,
      effectiveReadGrantId,
      effectiveReadApprovedAtMs,
      reSeated,
      jobsEnqueued: 0,
    },
  };
}

// ---- 권한 · 자격 · 문장 판정 ------------------------------------------------

/** 팀 에이전트 빠른 추가 목록 읽기 · 승인 권한: 공간 소유자/관리자만(일반 팀원 · 게스트 차단). */
export function canViewTeamQuickAdd(role: MembershipRole | undefined): boolean {
  return role === "owner" || role === "admin";
}

/** 채널의 에이전트 초대 입구(멤버 추가 에이전트 칸 · 멘션 맨 아래 줄)를 열 수 있는가. */
export function canOpenChannelAgentInvite(
  role: MembershipRole | undefined,
  kind: Channel["kind"] | undefined | null,
  archived = false
): boolean {
  if (!role || role === "guest") return false;
  if (archived) return false;
  return kind === "public" || kind === "private";
}

/** 현재 채널에 나 말고 승인할 수 있는 활성 공간 관리자가 있는지(I4-5 판정). */
export function hasOtherChannelAdmin(
  members: readonly RosterMember[],
  channelId: string,
  viewerId: string
): boolean {
  return members.some(
    (m) =>
      m.kind === "human" &&
      m.status === "active" &&
      (m.role === "owner" || m.role === "admin") &&
      !uuidEq(m.id, viewerId) &&
      isChannelMember(m, channelId)
  );
}

/** 현재 채널에 활성 게스트 멤버가 있는지(I5-1 개인 카드 표시). */
export function hasChannelGuests(
  members: readonly RosterMember[],
  channelId: string
): boolean {
  return members.some(
    (m) => m.status === "active" && m.role === "guest" && isChannelMember(m, channelId)
  );
}

export type QuickAddPermissionRef =
  | { key: "hostedAgents.quickAdd.permReadOnly"; values: { channel: string } }
  | { key: "hostedAgents.quickAdd.permMentionOnly"; values: { channel: string } }
  | { key: "hostedAgents.quickAdd.permMentionThread"; values: { channel: string } }
  | { key: "hostedAgents.quickAdd.permSinceApproved"; values: { channel: string } }
  | { key: "hostedAgents.quickAdd.permHistory"; values: { channel: string } };

/** 서버가 계산한 실제 읽기 · 쓰기 권한을 거짓 없이 한 문장으로 옮긴다(I2-Q4). */
export function describeQuickAddPermission(
  candidate: Pick<QuickAddCandidate, "effectiveReadTier" | "canWriteMessages">,
  channelName: string
): QuickAddPermissionRef {
  if (!candidate.canWriteMessages) {
    return {
      key: "hostedAgents.quickAdd.permReadOnly",
      values: { channel: channelName },
    };
  }
  switch (candidate.effectiveReadTier) {
    case "none":
      return {
        key: "hostedAgents.quickAdd.permMentionOnly",
        values: { channel: channelName },
      };
    case "mention_thread":
      return {
        key: "hostedAgents.quickAdd.permMentionThread",
        values: { channel: channelName },
      };
    case "since_approved":
      return {
        key: "hostedAgents.quickAdd.permSinceApproved",
        values: { channel: channelName },
      };
    case "history":
      return {
        key: "hostedAgents.quickAdd.permHistory",
        values: { channel: channelName },
      };
  }
}

export type QuickAddIneligibleBannerRef =
  | { key: "hostedAgents.quickAdd.restrictedGuests"; values: { channel: string } }
  | { key: "hostedAgents.quickAdd.restrictedConfidential"; values: { channel: string } }
  | { key: "hostedAgents.quickAdd.restrictedArchived"; values?: undefined }
  | { key: "hostedAgents.quickAdd.restrictedDm"; values?: undefined };

export function quickAddIneligibleBannerRef(
  reason: QuickAddIneligibleReason,
  channelName: string
): QuickAddIneligibleBannerRef {
  switch (reason) {
    case "has_guests":
      return { key: "hostedAgents.quickAdd.restrictedGuests", values: { channel: channelName } };
    case "is_confidential":
      return {
        key: "hostedAgents.quickAdd.restrictedConfidential",
        values: { channel: channelName },
      };
    case "archived":
      return { key: "hostedAgents.quickAdd.restrictedArchived" };
    case "dm":
      return { key: "hostedAgents.quickAdd.restrictedDm" };
  }
}

export type QuickAddRefusalRecovery =
  | "already_seated"
  | "refresh"
  | "disconnected"
  | "locked"
  | "unsupported"
  | "restricted"
  | "pending_approval"
  | "limit"
  | "personal_flow"
  | "retry";

export function quickAddRefusalFeedback(code: QuickAddErrorCode): {
  recovery: QuickAddRefusalRecovery;
  messageKey: PlainMessageKey;
} {
  switch (code) {
    case "already_seated":
      return { recovery: "already_seated", messageKey: "hostedAgents.quickAdd.alreadyInChannel" };
    case "approval_preview_stale":
    case "approval_preview_expired":
    case "approval_preview_reused":
      return { recovery: "refresh", messageKey: "hostedAgents.quickAdd.permissionChanged" };
    case "connection_not_ready":
    case "classification_pending":
      return { recovery: "disconnected", messageKey: "hostedAgents.quickAdd.disconnected" };
    case "read_tier_unresolvable":
    case "scope_combination_not_eligible":
      return { recovery: "locked", messageKey: "hostedAgents.quickAdd.unknownScopeReason" };
    case "hosted_delivery_disabled":
      return { recovery: "unsupported", messageKey: "hostedAgents.quickAdd.serverUnsupportedDesktop" };
    case "channel_not_eligible_quick_add":
      return { recovery: "restricted", messageKey: "hostedAgents.quickAdd.restrictedChannel" };
    case "pending_approval_exists":
      return { recovery: "pending_approval", messageKey: "hostedAgents.quickAdd.pendingApprovalExists" };
    case "channel_limit_reached":
      return { recovery: "limit", messageKey: "hostedAgents.quickAdd.channelLimitReached" };
    case "personal_connection_requires_seat_request":
      return { recovery: "personal_flow", messageKey: "hostedAgents.quickAdd.personalRequiresRequest" };
    case "forbidden":
      return { recovery: "locked", messageKey: "hostedAgents.quickAdd.teamAdminOnly" };
    case "not_found":
    case "invalid_request":
      return { recovery: "retry", messageKey: "hostedAgents.quickAdd.unconfirmed" };
  }
}

function matchesQuery(fields: readonly string[], query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return fields.some((field) => field.toLowerCase().includes(needle));
}

export function filterQuickAddTeamCandidates(
  candidates: readonly QuickAddCandidate[],
  query: string
): QuickAddCandidate[] {
  return candidates.filter((c) =>
    matchesQuery([c.agentDisplayName, c.handle, `@${c.handle}`], query)
  );
}

export interface PersonalAgentInviteRow {
  agent: RosterMember;
  connection: HostedAgentConnection | null;
  ready: boolean;
  alreadySeated: boolean;
  latestRequest: HostedSeatRequestRow | null;
  seatStatus: HostedSeatRequestStatus | null;
}

/**
 * 내 개인 외부 에이전트 목록(I1 · I3 · I4).
 * 남의 개인 에이전트는 명부에 있더라도 절대 싣지 않는다. 이미 이 채널에 있는 항목은 맨 아래로 내린다(I4-2).
 */
export function buildPersonalAgentInviteRows(input: {
  roster: readonly RosterMember[];
  connections: readonly HostedAgentConnection[];
  ownRequestsByConnection: Readonly<Record<string, readonly HostedSeatRequestRow[] | undefined>>;
  channelId: string;
  viewerId: string;
  query: string;
}): PersonalAgentInviteRow[] {
  const { roster, connections, ownRequestsByConnection, channelId, viewerId, query } = input;
  const rows: PersonalAgentInviteRow[] = [];
  for (const member of roster) {
    if (member.status !== "active" || !isMyExternalAgent(member, viewerId)) continue;
    if (!matchesQuery([member.displayName, member.handle, `@${member.handle}`], query)) continue;
    const connection = hostedConnectionForAgent(connections, member.id);
    const ready = connection !== null && canRequestHostedSeat(connection);
    const alreadySeated = isChannelMember(member, channelId);
    const requests = connection ? ownRequestsByConnection[connection.id] : undefined;
    const latestRequest =
      requests?.find((row) => uuidEq(row.channelId, channelId)) ?? null;
    rows.push({
      agent: member,
      connection,
      ready,
      alreadySeated,
      latestRequest,
      seatStatus: latestRequest?.status ?? null,
    });
  }
  return rows.sort((a, b) => {
    if (a.alreadySeated !== b.alreadySeated) return a.alreadySeated ? 1 : -1;
    return a.agent.displayName.localeCompare(b.agent.displayName);
  });
}

/**
 * 응답 유실 · 재진입 뒤 팀 에이전트 완료 판정(AC #4).
 * 서버 재조회(승인 집합)와 명부(채널 멤버십) **둘 다** 확인될 때만 참이다.
 */
export function confirmTeamQuickAddSeated(input: {
  listResult: QuickAddListResult;
  roster: readonly RosterMember[];
  channelId: string;
  connectionId: string;
  agentMemberId: string;
}): boolean {
  const { listResult, roster, channelId, connectionId, agentMemberId } = input;
  if (listResult.kind !== "ok") return false;
  const agent = roster.find((m) => uuidEq(m.id, agentMemberId));
  if (!agent || !isChannelMember(agent, channelId)) return false;
  // 서버의 미승인 후보 목록에 여전히 남아 있으면 승인이 확인되지 않은 것이다.
  const stillAddable = listResult.data.candidates.some(
    (c) => uuidEq(c.connectionId, connectionId)
  );
  return !stillAddable;
}

/**
 * 응답 유실 · 재진입 뒤 개인 요청 상태 판정(AC #4).
 * 승인 완료(`approved`)는 서버 요청 상태 `approved`와 채널 멤버십 **둘 다** 확인될 때만 돌려준다.
 */
export function confirmPersonalSeatStatus(input: {
  requests: readonly HostedSeatRequestRow[] | undefined;
  roster: readonly RosterMember[];
  channelId: string;
  agentMemberId: string;
}): "approved" | "pending" | "declined" | "unknown" {
  const { requests, roster, channelId, agentMemberId } = input;
  if (!requests) return "unknown";
  const latest = requests.find((row) => uuidEq(row.channelId, channelId));
  if (!latest) return "unknown";
  if (latest.status === "pending") return "pending";
  if (latest.status === "declined") return "declined";
  if (latest.status === "approved") {
    const agent = roster.find((m) => uuidEq(m.id, agentMemberId));
    return agent && isChannelMember(agent, channelId) ? "approved" : "pending";
  }
  return "unknown";
}

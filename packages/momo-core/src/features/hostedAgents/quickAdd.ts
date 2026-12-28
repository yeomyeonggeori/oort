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
import { isHostedScope, type HostedAgentConnection } from "./model";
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
//   * 엔진은 증명된 일반 팀 연결에도 `verifiedBrandBadge`를 항상 `null`로 내려준다(ADR-0162:1757).
//     따라서 배지는 로고 표시 근거로만 쓰고, 시험 중 제품과 허용된 일반 연결의 구분은
//     서버 자격 판정(`GET …/addable` · `POST …/approve` 닫힌 계약)으로 보장한다.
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

const VERIFIED_BRAND_NAME: Readonly<Record<VerifiedAgentBrandBadge, PlainMessageKey>> = {
  grokbot: "hostedAgents.quickAdd.guideGrokName",
  muse: "hostedAgents.quickAdd.guideMuseName",
  dots: "hostedAgents.quickAdd.guideDotsName",
  pickle: "hostedAgents.quickAdd.guidePickleName",
};

/**
 * 연결 카드의 계정 줄이 여는 말. 이을 때는 ` · `로 잇는다. 검증된 제품이면 그 이름이 먼저 서고, 어느 연결이든 「바깥 연결」이 함께 선다:
 * 에이전트가 이 서버 밖에서 돈다는 것은 승인 전에 반드시 보여 줄 사실이다(ADR-0162 증보 17 QA2 「실행 자리」).
 */
export function describeQuickAddBrand(
  badge: VerifiedAgentBrandBadge | null | undefined
): readonly PlainMessageKey[] {
  const verified = resolveVerifiedBrandBadge(badge);
  return verified === null
    ? ["hostedAgents.quickAdd.brandGeneric"]
    : [VERIFIED_BRAND_NAME[verified], "hostedAgents.quickAdd.brandGeneric"];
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

export const QUICK_ADD_AUTH_MODES = ["static_bearer", "oauth"] as const;
export type QuickAddAuthMode = (typeof QUICK_ADD_AUTH_MODES)[number];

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
  /** 같은 제품에 계정이 둘 이상일 때 구분하는 선택적 계정 라벨(서버 제공 시). */
  accountLabel?: string;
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

export function isQuickAddAuthMode(value: unknown): value is QuickAddAuthMode {
  return (
    typeof value === "string" &&
    (QUICK_ADD_AUTH_MODES as readonly string[]).includes(value)
  );
}

/**
 * 기존 읽기 승인 메타(`effectiveReadGrantId` · `effectiveReadApprovedAtMs`)의 무결성을 검사한다.
 * `since_approved` · `history` 는 기존 읽기 승인 ID와 양수 유한 시각을 둘 다 확인할 수 있을 때만 참이다.
 * 확인하지 못하면 한 번 누르기 승인 후보에서 잠그고 기존 승인 길로 넘긴다(ADR-0162 증보 17 · #7516).
 */
export function hasKnownExistingReadGrant(
  candidate: Pick<
    QuickAddCandidate,
    "effectiveReadTier" | "effectiveReadGrantId" | "effectiveReadApprovedAtMs"
  >
): boolean {
  const grantId = candidate.effectiveReadGrantId;
  const approvedAtMs = candidate.effectiveReadApprovedAtMs;
  if (candidate.effectiveReadTier === "none") {
    return grantId === null && approvedAtMs === null;
  }
  const hasValidGrant =
    typeof grantId === "string" &&
    grantId.trim().length > 0 &&
    typeof approvedAtMs === "number" &&
    Number.isFinite(approvedAtMs) &&
    approvedAtMs > 0;
  if (
    candidate.effectiveReadTier === "since_approved" ||
    candidate.effectiveReadTier === "history"
  ) {
    return hasValidGrant;
  }
  // mention_thread: 살아 있는 1단계 행(둘 다 유효) 또는 회수/최초 행(둘 다 null)만 허용한다.
  return (grantId === null && approvedAtMs === null) || hasValidGrant;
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
  const channel: QuickAddChannelInfo = {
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
  if (!isQuickAddChannelConsistent(channel)) {
    return null;
  }
  return channel;
}

/**
 * 채널 자격 응답의 자체 일관성을 검사한다.
 * 게스트 · 기밀 · 보관 · DM 채널은 `eligibleForQuickAdd: false` 와 일치하는 `ineligibleReason`을
 * 가져야 하며, 허용 채널은 `ineligibleReason: null` 이어야 한다.
 */
export function isQuickAddChannelConsistent(channel: QuickAddChannelInfo): boolean {
  if (!Number.isInteger(channel.memberCount) || channel.memberCount < 0) return false;
  const restrictedByFacts =
    channel.hasGuests ||
    channel.isConfidential ||
    channel.archived ||
    channel.kind === "dm";
  if (restrictedByFacts && channel.eligibleForQuickAdd) return false;
  if (
    channel.eligibleForQuickAdd &&
    channel.kind !== "public" &&
    channel.kind !== "private"
  ) {
    return false;
  }
  if (!channel.eligibleForQuickAdd && channel.ineligibleReason === null) return false;
  if (channel.eligibleForQuickAdd && channel.ineligibleReason !== null) return false;
  if (channel.ineligibleReason === "has_guests" && !channel.hasGuests) return false;
  if (channel.ineligibleReason === "is_confidential" && !channel.isConfidential) return false;
  if (channel.ineligibleReason === "archived" && !channel.archived) return false;
  if (channel.ineligibleReason === "dm" && channel.kind !== "dm") return false;
  return true;
}

/** 이 채널 응답이 일관되고 빠른 추가가 허용된 상태인가. */
export function isQuickAddChannelEligible(channel: QuickAddChannelInfo): boolean {
  return isQuickAddChannelConsistent(channel) && channel.eligibleForQuickAdd;
}

export type QuickAddChannelSummaryRef =
  | { key: "hostedAgents.quickAdd.channelPublicListed"; values: { memberCount: number } }
  | { key: "hostedAgents.quickAdd.channelPublicUnlisted"; values: { memberCount: number } }
  | { key: "hostedAgents.quickAdd.channelPrivate"; values: { memberCount: number } };

/** 서버가 내려준 채널 공개·둘러보기·활성 멤버 수 요약을 반환한다(ADR-0162:1622). */
export function describeQuickAddChannel(
  channel: QuickAddChannelInfo
): QuickAddChannelSummaryRef | null {
  if (!isQuickAddChannelEligible(channel)) return null;
  if (channel.kind === "private") {
    return {
      key: "hostedAgents.quickAdd.channelPrivate",
      values: { memberCount: channel.memberCount },
    };
  }
  if (channel.kind === "public") {
    return channel.browseListed
      ? {
          key: "hostedAgents.quickAdd.channelPublicListed",
          values: { memberCount: channel.memberCount },
        }
      : {
          key: "hostedAgents.quickAdd.channelPublicUnlisted",
          values: { memberCount: channel.memberCount },
        };
  }
  return null;
}

export type QuickAddAuthModeRef =
  | { key: "hostedAgents.quickAdd.authModeStaticBearer" }
  | { key: "hostedAgents.quickAdd.authModeOauth" };

/** 서버가 내려준 인증 방식(`static_bearer` | `oauth`)을 사람 말 키로 옮긴다(ADR-0162:1621). */
export function describeQuickAddAuthMode(authMode: string): QuickAddAuthModeRef | null {
  if (authMode === "static_bearer") {
    return { key: "hostedAgents.quickAdd.authModeStaticBearer" };
  }
  if (authMode === "oauth") {
    return { key: "hostedAgents.quickAdd.authModeOauth" };
  }
  return null;
}

/** 추가 부여 권한 · 팀 기억 · 읽기 승격 · 동료 호출 · 일감 수가 모두 0인지 검사한다(ADR-0162 증보 17). */
export function hasZeroExtraGrantsAndJobs(
  candidate: Pick<
    QuickAddCandidate,
    | "newlyGrantedScopesCount"
    | "newlyGrantedTeamMemoryCount"
    | "newlyGrantedReadTierUpgradesCount"
    | "newlyGrantedTeammateCallCount"
    | "jobsEnqueuedOnApprove"
  >
): boolean {
  return (
    candidate.newlyGrantedScopesCount === 0 &&
    candidate.newlyGrantedTeamMemoryCount === 0 &&
    candidate.newlyGrantedReadTierUpgradesCount === 0 &&
    candidate.newlyGrantedTeammateCallCount === 0 &&
    candidate.jobsEnqueuedOnApprove === 0
  );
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
    !isQuickAddAuthMode(authMode) ||
    approvedChannelCountBefore === undefined ||
    approvedChannelCountAfter === undefined ||
    maxApprovedChannels === undefined ||
    !Number.isInteger(approvedChannelCountBefore) ||
    !Number.isInteger(approvedChannelCountAfter) ||
    !Number.isInteger(maxApprovedChannels) ||
    approvedChannelCountBefore < 0 ||
    approvedChannelCountAfter < approvedChannelCountBefore ||
    maxApprovedChannels <= 0 ||
    approvedChannelCountAfter > maxApprovedChannels ||
    effectiveScopes === null ||
    !isReadTier(effectiveReadTier) ||
    canWriteMessages === undefined ||
    canReportRuns === undefined ||
    canReceiveInbox === undefined ||
    canClaimJobs === undefined ||
    canProposeWorkspaceActions === undefined ||
    existingTeamMemoryGrant === undefined ||
    newlyGrantedScopesCount !== 0 ||
    newlyGrantedTeamMemoryCount !== 0 ||
    newlyGrantedReadTierUpgradesCount !== 0 ||
    newlyGrantedTeammateCallCount !== 0 ||
    jobsEnqueuedOnApprove !== 0 ||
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
  if (
    effectiveReadGrantId === undefined ||
    effectiveReadApprovedAtMs === undefined ||
    !hasKnownExistingReadGrant({
      effectiveReadTier,
      effectiveReadGrantId,
      effectiveReadApprovedAtMs,
    })
  ) {
    return null;
  }

  const rawAccountLabel = str(obj, "accountLabel") ?? str(obj, "accountName");
  const accountLabel = rawAccountLabel?.trim();

  return {
    connectionId,
    agentMemberId,
    agentDisplayName,
    handle,
    classification,
    executionPlace,
    verifiedBrandBadge: resolveVerifiedBrandBadge(obj.verifiedBrandBadge),
    ...(accountLabel ? { accountLabel } : {}),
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
  // 제한된 채널 응답에 후보가 섞이면 일관되지 않은 응답이므로 잠근다(fail-closed).
  if (!channel.eligibleForQuickAdd && rawCandidates.length > 0) {
    return failed(status);
  }
  const candidates: QuickAddCandidate[] = [];
  for (const raw of rawCandidates) {
    const parsed = parseCandidate(raw);
    if (!parsed) return failed(status);
    candidates.push(parsed);
  }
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
    effectiveReadApprovedAtMs === undefined ||
    !hasKnownExistingReadGrant({
      effectiveReadTier,
      effectiveReadGrantId,
      effectiveReadApprovedAtMs,
    })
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

/**
 * 개인 외부 에이전트 채널 추가 요청 가능 여부(ADR-0229 R91).
 * 활성 비게스트 사람이고 해당 채널의 활성 멤버임이 명부에서 확인될 때만 참이다.
 */
export function canRequestChannelPersonalAgent(
  viewer: RosterMember | null | undefined,
  channelId: string
): boolean {
  if (!viewer || viewer.kind !== "human" || viewer.status !== "active") return false;
  if (viewer.role === "guest") return false;
  return isChannelMember(viewer, channelId);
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

export type QuickAddReadScopeRef =
  | { key: "hostedAgents.quickAdd.permReadNone"; values: { channel: string } }
  | { key: "hostedAgents.quickAdd.permReadMentionThread"; values: { channel: string } }
  | {
      key: "hostedAgents.quickAdd.permReadSinceApproved";
      values: { channel: string; approvedAt: number };
    }
  | {
      key: "hostedAgents.quickAdd.permReadHistory";
      values: { channel: string; approvedAt: number };
    };

export type QuickAddReceiveScopeRef =
  | { key: "hostedAgents.quickAdd.permReceiveInboxAndJobs" }
  | { key: "hostedAgents.quickAdd.permReceiveInboxOnly" }
  | { key: "hostedAgents.quickAdd.permReceiveJobsOnly" };

export type QuickAddWriteScopeRef =
  | { key: "hostedAgents.quickAdd.permWriteMessagesOnly" }
  | { key: "hostedAgents.quickAdd.permReportRunsOnly" }
  | { key: "hostedAgents.quickAdd.permWriteAndReportRuns" };

export type QuickAddProposeScopeRef =
  | { key: "hostedAgents.quickAdd.permProposeAllowed" }
  | { key: "hostedAgents.quickAdd.permProposeNone" };

export type QuickAddPermissionDescription =
  | {
      explainable: true;
      read: QuickAddReadScopeRef;
      /** 이미 있는 읽기 허락의 ID(ADR-0162 QA2 ②/③). 긴 값이라 문장에 넣지 않고 카드의 「자세히」 안에 따로 선다. 없으면 null이다. */
      readGrantId: string | null;
      receive: QuickAddReceiveScopeRef;
      write: QuickAddWriteScopeRef;
      propose: QuickAddProposeScopeRef;
    }
  | {
      explainable: false;
    };

export type QuickAddPermissionCandidate = Pick<
  QuickAddCandidate,
  | "effectiveReadTier"
  | "effectiveReadGrantId"
  | "effectiveReadApprovedAtMs"
  | "effectiveScopes"
  | "canWriteMessages"
  | "canReportRuns"
  | "canReceiveInbox"
  | "canClaimJobs"
  | "canProposeWorkspaceActions"
>;

/**
 * 서버가 계산한 실제 읽기 범위(기존 읽기 승인 ID·시각 포함) · 부름/일감 수신 · 일반 글 쓰기 ·
 * 결과 게시 · 작업 제안 여부를 각각 실제 값으로 설명한다(ADR-0162 허용 A/B · 읽기 4단계).
 * 허용 A/B 밖이거나 scope·flag·읽기 단계가 모순되거나, `since_approved` · `history` 의 기존 읽기 승인
 * ID·시각을 확인할 수 없으면 `explainable: false`로 잠근다.
 */
export function describeQuickAddPermission(
  candidate: QuickAddPermissionCandidate,
  channelName: string
): QuickAddPermissionDescription {
  if (!isReadTier(candidate.effectiveReadTier)) {
    return { explainable: false };
  }
  if (!hasKnownExistingReadGrant(candidate)) {
    return { explainable: false };
  }

  // 모든 실효 scope가 닫힌 집합 안이고, 필수/금지 조건과 boolean 플래그가 일치해야 한다.
  const scopes = candidate.effectiveScopes;
  if (!Array.isArray(scopes)) return { explainable: false };
  for (const s of scopes) {
    if (!isHostedScope(s)) return { explainable: false };
  }
  const has = (scope: string) => scopes.includes(scope);
  if (!has("agent:port:connect") || has("workspace:initiate")) {
    return { explainable: false };
  }
  if (
    has("messages:write") !== candidate.canWriteMessages ||
    has("agent:runs:callback") !== candidate.canReportRuns ||
    has("agent:inbox:read") !== candidate.canReceiveInbox ||
    has("agent:jobs:read") !== candidate.canClaimJobs ||
    has("workspace:propose") !== candidate.canProposeWorkspaceActions
  ) {
    return { explainable: false };
  }
  const hasMessagesRead = has("messages:read");
  if (!hasMessagesRead && candidate.effectiveReadTier !== "none") {
    return { explainable: false };
  }
  if (hasMessagesRead && candidate.effectiveReadTier === "none") {
    return { explainable: false };
  }

  // 엔진 허용 A / 허용 B 불변식 (hosted_quick_add.rs:246-259).
  const allowedA =
    (candidate.canReceiveInbox || candidate.canClaimJobs) && candidate.canWriteMessages;
  const allowedB = candidate.canClaimJobs && candidate.canReportRuns;
  if (!allowedA && !allowedB) {
    return { explainable: false };
  }

  let read: QuickAddReadScopeRef;
  let readGrantId: string | null = null;
  switch (candidate.effectiveReadTier) {
    case "none":
      read = { key: "hostedAgents.quickAdd.permReadNone", values: { channel: channelName } };
      break;
    case "mention_thread":
      read = {
        key: "hostedAgents.quickAdd.permReadMentionThread",
        values: { channel: channelName },
      };
      break;
    case "since_approved":
      read = {
        key: "hostedAgents.quickAdd.permReadSinceApproved",
        values: { channel: channelName, approvedAt: candidate.effectiveReadApprovedAtMs! },
      };
      readGrantId = candidate.effectiveReadGrantId!.trim();
      break;
    case "history":
      read = {
        key: "hostedAgents.quickAdd.permReadHistory",
        values: { channel: channelName, approvedAt: candidate.effectiveReadApprovedAtMs! },
      };
      readGrantId = candidate.effectiveReadGrantId!.trim();
      break;
  }

  let receive: QuickAddReceiveScopeRef;
  if (candidate.canReceiveInbox && candidate.canClaimJobs) {
    receive = { key: "hostedAgents.quickAdd.permReceiveInboxAndJobs" };
  } else if (candidate.canReceiveInbox) {
    receive = { key: "hostedAgents.quickAdd.permReceiveInboxOnly" };
  } else if (candidate.canClaimJobs) {
    receive = { key: "hostedAgents.quickAdd.permReceiveJobsOnly" };
  } else {
    return { explainable: false };
  }

  let write: QuickAddWriteScopeRef;
  if (candidate.canWriteMessages && candidate.canReportRuns) {
    write = { key: "hostedAgents.quickAdd.permWriteAndReportRuns" };
  } else if (candidate.canWriteMessages) {
    write = { key: "hostedAgents.quickAdd.permWriteMessagesOnly" };
  } else if (candidate.canReportRuns) {
    write = { key: "hostedAgents.quickAdd.permReportRunsOnly" };
  } else {
    return { explainable: false };
  }

  const propose: QuickAddProposeScopeRef = candidate.canProposeWorkspaceActions
    ? { key: "hostedAgents.quickAdd.permProposeAllowed" }
    : { key: "hostedAgents.quickAdd.permProposeNone" };

  return { explainable: true, read, readGrantId, receive, write, propose };
}

/**
 * 한 번 누르기 승인을 허용해도 안전한 후보인지 최종 검사한다.
 * 추가 부여 권한·일감 수가 0이 아니거나, 인증 방식·기존 읽기 승인·권한 조합을 확인할 수 없으면 거짓(잠금)이다.
 */
export function isQuickAddCandidateSafeToApprove(candidate: QuickAddCandidate): boolean {
  if (
    candidate.classification !== "team" ||
    candidate.executionPlace !== "external_connection"
  ) {
    return false;
  }
  if (!isQuickAddAuthMode(candidate.authMode)) return false;
  if (!hasZeroExtraGrantsAndJobs(candidate)) return false;
  if (!hasKnownExistingReadGrant(candidate)) return false;
  if (
    !Number.isInteger(candidate.approvedChannelCountBefore) ||
    !Number.isInteger(candidate.approvedChannelCountAfter) ||
    !Number.isInteger(candidate.maxApprovedChannels) ||
    candidate.approvedChannelCountBefore < 0 ||
    candidate.approvedChannelCountAfter < candidate.approvedChannelCountBefore ||
    candidate.maxApprovedChannels <= 0 ||
    candidate.approvedChannelCountAfter > candidate.maxApprovedChannels
  ) {
    return false;
  }
  return describeQuickAddPermission(candidate, "").explainable;
}

export type QuickAddIneligibleBannerRef =
  | { key: "hostedAgents.quickAdd.restrictedGuests"; values: { channel: string } }
  | { key: "hostedAgents.quickAdd.restrictedConfidential"; values: { channel: string } }
  | { key: "hostedAgents.quickAdd.restrictedArchived"; values?: undefined }
  | { key: "hostedAgents.quickAdd.restrictedDm"; values?: undefined }
  | { key: "hostedAgents.quickAdd.restrictedChannel"; values?: undefined };

export function quickAddIneligibleBannerRef(
  reason: QuickAddIneligibleReason | "inconsistent",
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
    case "inconsistent":
      return { key: "hostedAgents.quickAdd.restrictedChannel" };
  }
}

/**
 * 채널 목록 응답이 제한되거나 일관되지 않았는지 판정한다.
 * 제한 안내가 서거나 일관되지 않은 응답(예: 제한 채널인데 후보가 섞임)이면
 * 이유·배너를 돌려주고, 호출자는 팀 후보 승인 단추를 0개로 잠가야 한다.
 */
export function resolveQuickAddRestrictedState(
  data: QuickAddListData | null | undefined,
  channelName: string
): {
  reason: QuickAddIneligibleReason | "inconsistent";
  banner: QuickAddIneligibleBannerRef;
} | null {
  if (!data) return null;
  const { channel, candidates } = data;
  if (!isQuickAddChannelConsistent(channel)) {
    const reason = channel.ineligibleReason ?? "inconsistent";
    return { reason, banner: quickAddIneligibleBannerRef(reason, channelName) };
  }
  if (!channel.eligibleForQuickAdd) {
    const reason = channel.ineligibleReason ?? "inconsistent";
    return { reason, banner: quickAddIneligibleBannerRef(reason, channelName) };
  }
  if (candidates.some((c) => !hasZeroExtraGrantsAndJobs(c))) {
    // 개별 카드가 잠금 표시를 하므로 채널 자체는 제한 배너가 아니다.
    return null;
  }
  return null;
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

export type PersonalAgentCardLocalState =
  | {
      kind: "pending";
      sentRequestId: string | null;
      priorRequestId: string | null;
      withdrawErrorKey?: PlainMessageKey;
    }
  | { kind: "withdrawn"; withdrawnRequestId: string }
  | { kind: "withdraw_error"; messageKey: PlainMessageKey; seatRequestId: string | null }
  | { kind: "unconfirmed" }
  | { kind: "rechecking" }
  | { kind: "error"; messageKey: PlainMessageKey };

export interface PersonalAgentCardViewState {
  alreadySeated: boolean;
  isWaiting: boolean;
  isDeclined: boolean;
  isUnconfirmed: boolean;
  isRechecking: boolean;
  isDisconnected: boolean;
  withdrawErrorKey: PlainMessageKey | null;
}

/**
 * 창·시트가 열려 있는 동안 카드 순서를 고정한다(I4-1 · I4-Q1).
 * 완료되거나 상태가 바뀌더라도 처음 부여된 순서대로 제자리에 두고, 새로 들어온 카드만 뒤에 붙인다.
 */
export function sortWithStableOrder<T>(
  items: readonly T[],
  getId: (item: T) => string,
  orderMap: ReadonlyMap<string, number>,
  fallbackCompare: (a: T, b: T) => number
): T[] {
  return [...items].sort((a, b) => {
    const aOrder = orderMap.get(getId(a));
    const bOrder = orderMap.get(getId(b));
    if (aOrder !== undefined && bOrder !== undefined) return aOrder - bOrder;
    if (aOrder !== undefined) return -1;
    if (bOrder !== undefined) return 1;
    return fallbackCompare(a, b);
  });
}

/** 대기 중인 개인 요청의 seatRequestId를 서버 최신 행 또는 로컬 전송 상태에서 찾는다. */
export function resolvePendingPersonalSeatRequestId(
  row: PersonalAgentInviteRow,
  localState: PersonalAgentCardLocalState | undefined
): string | null {
  if (
    localState?.kind === "withdrawn" &&
    row.latestRequest &&
    uuidEq(row.latestRequest.seatRequestId, localState.withdrawnRequestId)
  ) {
    return null;
  }
  if (row.latestRequest?.status === "pending") {
    return row.latestRequest.seatRequestId;
  }
  if (localState?.kind === "pending" && localState.sentRequestId) {
    return localState.sentRequestId;
  }
  if (localState?.kind === "withdraw_error" && localState.seatRequestId) {
    return localState.seatRequestId;
  }
  return null;
}

/**
 * 내 개인 외부 에이전트 목록(I1 · I3 · I4).
 * 남의 개인 에이전트는 명부에 있더라도 절대 싣지 않는다.
 * `alreadySeated` 는 명부 활성 참여와 연결/요청 승인 **둘 다** 확인될 때만 참이다.
 * 최신 요청이 대기·거절 상태이면 명부에만 남아 있더라도 완료로 표시하지 않는다.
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
    const requests = connection ? ownRequestsByConnection[connection.id] : undefined;
    const latestRequest =
      requests?.find((row) => uuidEq(row.channelId, channelId)) ?? null;
    const inChannelRoster = isChannelMember(member, channelId);
    const connectionApproved =
      ready &&
      connection.approvedChannelIds.some((id) => uuidEq(id, channelId));
    const approvalConfirmed =
      connectionApproved || (ready && latestRequest?.status === "approved");
    const latestBlocksSeated =
      latestRequest !== null &&
      (latestRequest.status === "pending" || latestRequest.status === "declined");
    const alreadySeated = inChannelRoster && approvalConfirmed && !latestBlocksSeated;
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
 * 개인 에이전트 카드의 표시 상태를 계산한다(웹·폰 공용).
 * 1. 미확인/재확인 중이거나 승인과 채널 참여 중 하나만 확인된 경우, 대화로 단추가 재확인을 가리지 않는다.
 * 2. 서버의 최신 요청 상태(예: 거절)는 이전에 로컬에 저장한 대기 상태보다 우선한다.
 */
export function resolvePersonalAgentCardState(
  row: PersonalAgentInviteRow,
  localState: PersonalAgentCardLocalState | undefined
): PersonalAgentCardViewState {
  const approvalWithoutRoster = row.seatStatus === "approved" && !row.alreadySeated;
  const isRechecking = localState?.kind === "rechecking";
  const isUnconfirmed =
    isRechecking || localState?.kind === "unconfirmed" || approvalWithoutRoster;
  if (isUnconfirmed) {
    return {
      alreadySeated: false,
      isWaiting: false,
      isDeclined: false,
      isUnconfirmed: true,
      isRechecking,
      isDisconnected: false,
      withdrawErrorKey: null,
    };
  }

  if (row.alreadySeated) {
    return {
      alreadySeated: true,
      isWaiting: false,
      isDeclined: false,
      isUnconfirmed: false,
      isRechecking: false,
      isDisconnected: false,
      withdrawErrorKey: null,
    };
  }

  const locallyWithdrawn =
    localState?.kind === "withdrawn" &&
    row.latestRequest !== null &&
    row.latestRequest.status === "pending" &&
    uuidEq(row.latestRequest.seatRequestId, localState.withdrawnRequestId);

  let optimisticPending = false;
  if (localState?.kind === "pending") {
    if (!row.latestRequest) {
      optimisticPending = true;
    } else if (
      localState.sentRequestId !== null &&
      !uuidEq(row.latestRequest.seatRequestId, localState.sentRequestId) &&
      localState.priorRequestId !== null &&
      uuidEq(row.latestRequest.seatRequestId, localState.priorRequestId)
    ) {
      optimisticPending = true;
    }
  }

  const isWaiting = (!locallyWithdrawn && row.seatStatus === "pending") || optimisticPending;
  const isDeclined = !isWaiting && row.seatStatus === "declined";
  const isDisconnected = !row.ready && !isWaiting;
  const withdrawErrorKey = !isWaiting
    ? null
    : localState?.kind === "withdraw_error"
      ? localState.messageKey
      : localState?.kind === "pending"
        ? (localState.withdrawErrorKey ?? null)
        : null;

  return {
    alreadySeated: false,
    isWaiting,
    isDeclined,
    isUnconfirmed: false,
    isRechecking: false,
    isDisconnected,
    withdrawErrorKey,
  };
}

/**
 * 응답 유실 · 재진입 뒤 팀 에이전트 완료 판정(AC #4).
 * 후보 목록에서 빠졌다는 추측을 쓰지 않고, 같은 공간·연결의 최신 `approvedChannelIds`와
 * 최신 명부의 해당 에이전트 활성 채널 멤버십 **둘 다** 직접 확인될 때만 참이다.
 */
export function confirmTeamQuickAddSeated(input: {
  connection: HostedAgentConnection | null | undefined;
  roster: readonly RosterMember[] | null | undefined;
  workspaceId: string;
  channelId: string;
  connectionId: string;
  agentMemberId: string;
}): boolean {
  const { connection, roster, workspaceId, channelId, connectionId, agentMemberId } = input;
  if (!connection || !roster) return false;
  if (connection.status !== "active") return false;
  if (!uuidEq(connection.id, connectionId)) return false;
  if (!uuidEq(connection.agentMemberId, agentMemberId)) return false;
  if (!connection.approvedChannelIds.some((id) => uuidEq(id, channelId))) return false;
  const agent = roster.find((m) => uuidEq(m.id, agentMemberId));
  if (!agent) return false;
  if (!uuidEq(agent.workspaceId, workspaceId)) return false;
  if (agent.kind !== "agent" || agent.status !== "active") return false;
  return isChannelMember(agent, channelId);
}

/**
 * 응답 유실 · 재진입 뒤 개인 요청 상태 판정(AC #4).
 * 승인 완료(`approved`)는 서버 요청 상태 `approved`와 최신 명부의 활성 채널 멤버십 **둘 다** 확인될 때만 돌려준다.
 * 승인과 참여 중 하나라도 미확인이면 `"unknown"`을 돌려주어 재확인 단추를 유지한다.
 */
export function confirmPersonalSeatStatus(input: {
  requests: readonly HostedSeatRequestRow[] | undefined;
  roster: readonly RosterMember[] | null | undefined;
  workspaceId?: string;
  channelId: string;
  agentMemberId: string;
}): "approved" | "pending" | "declined" | "withdrawn" | "cancelled" | "unknown" {
  const { requests, roster, workspaceId, channelId, agentMemberId } = input;
  if (!requests) return "unknown";
  const latest = requests.find((row) => uuidEq(row.channelId, channelId));
  if (!latest) return "unknown";
  if (latest.status === "pending") return "pending";
  if (latest.status === "declined") return "declined";
  if (latest.status === "withdrawn") return "withdrawn";
  if (latest.status === "cancelled") return "cancelled";
  if (latest.status === "approved") {
    if (!roster) return "unknown";
    const agent = roster.find((m) => uuidEq(m.id, agentMemberId));
    if (!agent || agent.kind !== "agent" || agent.status !== "active") return "unknown";
    if (workspaceId && !uuidEq(agent.workspaceId, workspaceId)) return "unknown";
    return isChannelMember(agent, channelId) ? "approved" : "unknown";
  }
  return "unknown";
}

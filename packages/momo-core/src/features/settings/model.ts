// =============================================================================
// Pure logic behind the settings shell (R-1 §5 / MOMO-601): catalogs, input
// validation mirrored from the server, machine-reason to user-copy mapping,
// and the oort://join deep link assembly (goal B13: was momo://).
//
// Nothing here touches React or the network, so model.test.ts can hold the
// contract without a DOM: the slug rule has to match WorkspaceRoutes exactly
// (a client that accepts what the server rejects is a 400 the user cannot
// read), and the deep link has to match docs/onboarding-deeplink.md character
// for character (macOS/iOS parse the same string).
// =============================================================================

import type { LocaleService } from "../../i18n/context";
import { ApiError, type MembershipRole } from "../../lib/api";

type FormatMessage = LocaleService["formatMessage"];
import { causeOfFailure } from "../connection/failure";
import {
  DEFAULT_ROLE_LABELS,
  ROLE_KEYS,
  roleKeyLabel,
  type RoleKey,
  type RoleLabels,
} from "../directory/model";
import { JOIN_SCHEME } from "../auth/deepLink";

// --- catalogs ---------------------------------------------------------------

export interface Choice {
  id: string;
  label: string;
  detail: string;
}

/** `AgentProviderMode` (server). Configuring a real key implies external. */
export const PROVIDER_MODES: Choice[] = [
  {
    id: "external-hermes",
    label: "외부 provider",
    detail: "저장한 주소와 키로 실제 provider에 연결해요.",
  },
  {
    id: "internal-host-mock",
    label: "내부 호스트 목",
    detail: "서버가 자체 목 응답을 돌려줘요. 실제 provider는 부르지 않아요.",
  },
  {
    id: "local-mock",
    label: "로컬 목",
    detail: "개발용 목 응답이에요. 실제 provider는 부르지 않아요.",
  },
];

/**
 * `WorkTierPolicyRoutes.validatedMode`. The tier NUMBERS (T1/T2/T3) are an
 * internal ADR-0125 vocabulary and stay out of user copy, exactly as on macOS:
 * the person picks a behaviour, not a tier. Two of the three labels are the mac
 * strings verbatim (MomoWorkConsoleCopy.swift). The first is not: the mac says
 * "이 Mac에서만" because there the client IS the host, while a browser or a
 * Tauri window can be looking at a Linux workd it will never run code on, so
 * the web names the host by its role instead of by the reader's machine.
 */
export const WORK_TIER_MODES: Choice[] = [
  {
    id: "t1_only",
    label: "처음 시작한 호스트에서만",
    detail: "연결이 끊겨도 다른 곳으로 옮기지 않고, 그 호스트가 돌아오기를 기다려요.",
  },
  {
    id: "ask",
    label: "연결 끊김 시 묻기",
    detail: "호스트를 잃으면 어디서 이어갈지 물어봐요. 고르지 않으면 이 값이 쓰여요.",
  },
  {
    id: "auto",
    label: "자동 재개",
    detail: "고른 호스트에서 마지막 push 커밋으로 새 세션을 시작해요. 비용이 생길 수 있어요.",
  },
];

/** Reserved target selector in `validatedAutoTarget`, alongside a host id. */
export const CLOUD_TARGET = "cloud";

/** `WorkHostRoutes.validatedType`. */
export function workHostTypeLabel(type: string): string {
  if (type === "app") return "데스크탑 앱";
  if (type === "workd") return "workd 데몬";
  if (type === "cloud") return "oort Cloud";
  return type;
}

/** `WorkHostRoutes.validatedScope`. */
export function workHostScopeLabel(scope: string): string {
  if (scope === "workspace") return "워크스페이스 공용";
  if (scope === "member") return "개인";
  return scope;
}

/**
 * Host status from the server row only. `online` is the server's 90 second
 * heartbeat window (`WorkHostRoutes.onlineWindowSeconds`), never a client clock
 * comparison, and a revoked row outranks it: a revoked host is gone whatever
 * its last heartbeat said.
 */
export function workHostStatus(host: {
  online: boolean;
  revokedAtMs?: number;
  lastSeenAtMs?: number;
}): { tone: "ok" | "warn" | "muted"; label: string } {
  if (host.revokedAtMs) return { tone: "muted", label: "해지됨" };
  if (host.online) return { tone: "ok", label: "온라인" };
  if (host.lastSeenAtMs) return { tone: "warn", label: "오프라인" };
  return { tone: "muted", label: "연결된 적 없음" };
}

/**
 * Last 6 characters of a work host id.
 *
 * The registry re-registers a host as a NEW row every time it pairs, so three
 * live rows can carry the identical `displayName` (the momowebqa ledger has
 * exactly that: "성재 iMac, 집 작업실" three times). A name is therefore not a
 * discriminator, in the row and least of all in an accessible name, where three
 * buttons called "성재 iMac, 집 작업실 호스트 ID 복사" are three indistinguishable
 * stops in the tab order. UUIDv7 ids share their prefix (time-ordered) and
 * differ in the tail, so the tail is what identifies a row.
 */
export function workHostIdTail(id: string, length = 6): string {
  return id.length <= length ? id.toLowerCase() : id.slice(-length).toLowerCase();
}

export interface WorkHostLiveness {
  online: boolean;
  revokedAtMs?: number;
  lastSeenAtMs?: number;
}

/**
 * Registry rank: online, offline, never connected, revoked.
 *
 * The server returns creation order, so whether a usable host is on the first
 * screen is an accident of when it happened to be registered. A registry whose
 * top rows are four revoked hosts answers "어디에 붙지" with the four answers
 * that cannot be picked.
 */
function livenessRank(host: WorkHostLiveness): number {
  if (host.revokedAtMs) return 3;
  if (host.online) return 0;
  return host.lastSeenAtMs ? 1 : 2;
}

/** Stable within a rank: same-rank rows keep the order the server sent. */
export function sortWorkHosts<T extends WorkHostLiveness>(hosts: T[]): T[] {
  return hosts
    .map((host, index) => ({ host, index }))
    .sort((a, b) => livenessRank(a.host) - livenessRank(b.host) || a.index - b.index)
    .map((entry) => entry.host);
}

/**
 * What "등록 6대" hides. Four of those six are revoked in the live workspace, so
 * one number reads as "이 워크스페이스에 호스트가 여섯 대 있다" when the true
 * answer is two.
 */
export function workHostCounts(hosts: WorkHostLiveness[]): {
  usable: number;
  revoked: number;
} {
  const revoked = hosts.filter((host) => host.revokedAtMs).length;
  return { usable: hosts.length - revoked, revoked };
}

/** "방금", "12분 전", or a calendar day once it stops being a recent event. */
export function relativeSince(epochMs: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - epochMs) / 1000));
  if (seconds < 60) return "방금";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}분 전`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}시간 전`;
  return formatDay(epochMs);
}

export interface AutoTargetHost {
  id: string;
  scope: string;
  ownerMemberId: string;
  displayName: string;
  revokedAtMs?: number;
}

/**
 * Which hosts the server will accept as an auto target for a scope, mirroring
 * `WorkTierPolicyRoutes.requireAllowedTarget`: the workspace default may only
 * point at a workspace-scoped host, a member override may also point at a host
 * that member owns, and a revoked host is never eligible. Offering a target the
 * server answers 409 for is the same bug as showing a form that cannot save.
 *
 * Every id comparison is lower-cased: work host ids arrive lower-cased from the
 * registry while member ids can arrive upper-cased from login, and `===` on the
 * raw strings silently drops the owner's own host out of the list.
 */
export function eligibleAutoTargets<T extends AutoTargetHost>(
  hosts: T[],
  scope: "member" | "workspace",
  memberId: string
): T[] {
  return hosts.filter((host) => {
    if (host.revokedAtMs) return false;
    if (host.scope === "workspace") return true;
    if (scope === "workspace") return false;
    return host.ownerMemberId.toLowerCase() === memberId.toLowerCase();
  });
}

/**
 * Target as the person named it, not as the ledger stores it.
 *
 * Only ever called with a registry that actually loaded: "이 호스트는 등록에
 * 없다" is a claim about the registry, and an empty array can also mean the read
 * is still in flight or failed, so the caller decides that first (see
 * `registryState` in WorkHostSection). A stored id that survives that check is
 * named as missing WITHOUT the raw UUID: the id belongs in the 등록된 호스트 row
 * where it can be copied, not in a sentence.
 *
 * A revoked host keeps its name and gains the same 해지됨 word the registry row
 * uses, because the server will answer 409 for it and a bare display name reads
 * as a healthy choice.
 */
export function autoTargetLabel(
  target: string | undefined,
  hosts: AutoTargetHost[]
): string {
  if (!target) return "고른 대상 없음";
  if (target === CLOUD_TARGET) return "oort Cloud";
  const host = hosts.find((h) => h.id.toLowerCase() === target.toLowerCase());
  if (!host) return "등록 목록에 없는 호스트";
  return host.revokedAtMs ? `${host.displayName} (해지됨)` : host.displayName;
}

/**
 * `error.code` of the refusal the server gives, on every invite door, while guest
 * invites are paused until invites can name the channels a guest may see
 * (ADR-0128 D1, ADR-0219 GS-0). A 400 on create, regenerate, redeem and join.
 */
export const GUEST_INVITES_PAUSED_CODE = "guest_invites_paused";

/**
 * `InviteRoutes.normalizedRole`. Labels are defaults; use `inviteRoles`.
 *
 * Guest is not offered: the server refuses it while guest invites are paused
 * (`GUEST_INVITES_PAUSED_CODE`), and a role the server turns away must not be a
 * choice on the screen. Invites made before the pause still list as guest rows
 * (`inviteRoleName`, `inviteStatus`).
 */
export const INVITE_ROLES: Choice[] = [
  { id: "member", label: DEFAULT_ROLE_LABELS.member, detail: "채널을 읽고 써요." },
  { id: "admin", label: DEFAULT_ROLE_LABELS.admin, detail: "초대와 워크스페이스 설정을 다뤄요." },
];

/**
 * Invite catalog with workspace `roleLabels` applied. Override wins; empty
 * or absent uses the current locale dictionary when `formatMessage` is given
 * (or the Korean default without one so unconfigured callers match `INVITE_ROLES`).
 */
export function inviteRoles(
  labels?: RoleLabels | null,
  formatMessage?: FormatMessage
): Choice[] {
  return INVITE_ROLES.map((choice) => {
    const role = choice.id as RoleKey;
    const label = roleKeyLabel(role, labels, formatMessage);
    const detail = formatMessage
      ? formatMessage(
          role === "admin"
            ? "settings.invite.roleDetailAdmin"
            : "settings.invite.roleDetailMember"
        )
      : choice.detail;
    if (label === choice.label && detail === choice.detail) return choice;
    return { ...choice, label, detail };
  });
}

/**
 * A role's name in the invite list. The list reads all four roles, not only the
 * ones `inviteRoles` offers: an invite made before the pause is still a guest row
 * and should read in the active language (or the workspace's own word for it), not
 * as the raw wire value. A value no role table knows is shown as it is.
 */
export function inviteRoleName(
  role: string,
  labels?: RoleLabels | null,
  formatMessage?: FormatMessage
): string {
  return (ROLE_KEYS as readonly string[]).includes(role)
    ? roleKeyLabel(role as RoleKey, labels, formatMessage)
    : role;
}

export const INVITE_EXPIRY_DAYS = [1, 7, 30] as const;

export function choiceLabel(choices: Choice[], id: string): string {
  return choices.find((c) => c.id === id)?.label ?? id;
}

/** Server `role_labels` value ceiling (UTF-8 bytes). */
export const ROLE_LABEL_MAX_BYTES = 48;

export function roleLabelUtf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

/**
 * Client-side gate for one role display field. Empty is valid (restore
 * default). Whitespace-only and over-long strings are refused here so the
 * save does not wait for a server 400.
 */
export function roleLabelFieldError(raw: string): string | null {
  if (raw.length === 0) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "공백만으로는 저장할 수 없어요. 비우면 기본 이름이 쓰여요.";
  if (roleLabelUtf8Bytes(trimmed) > ROLE_LABEL_MAX_BYTES) {
    return "역할 이름은 한글 기준 16자까지 쓸 수 있어요.";
  }
  return null;
}

/**
 * Rebuild the PATCH `role_labels` object from the four fields. Empty after
 * trim is omitted (that role returns to the default). All four empty is
 * `null` (delete the key, restore every default). The object is always the
 * full intended set so a partial send cannot wipe another role's override.
 */
export function buildRoleLabelsPayload(
  draft: Record<RoleKey, string>
): RoleLabels | null {
  const next: RoleLabels = {};
  for (const key of ROLE_KEYS) {
    const trimmed = draft[key].trim();
    if (trimmed === "") continue;
    next[key] = trimmed;
  }
  return Object.keys(next).length === 0 ? null : next;
}

export function draftFromRoleLabels(labels?: RoleLabels | null): Record<RoleKey, string> {
  return {
    owner: labels?.owner ?? "",
    admin: labels?.admin ?? "",
    member: labels?.member ?? "",
    guest: labels?.guest ?? "",
  };
}

export function roleLabelsEqual(a: RoleLabels | null, b: RoleLabels | null): boolean {
  if (a === b) return true;
  for (const key of ROLE_KEYS) {
    if ((a?.[key] ?? "") !== (b?.[key] ?? "")) return false;
  }
  return true;
}

/** Owner or admin: the roles that may write workspace settings. */
export function isWorkspaceOperator(role: MembershipRole | undefined): boolean {
  return role === "owner" || role === "admin";
}

// --- provider link copy -----------------------------------------------------

/** Masked tail of the stored bearer. The full key never leaves the server. */
export function maskedBearer(last4: string | undefined): string {
  if (!last4) return "저장된 키 없음";
  return `••••${last4}`;
}

/** GET /v1/provider/link tells us where the effective config came from. */
export function providerSourceLabel(source: string): string {
  if (source === "database") return "이 서버에 저장됨";
  if (source === "environment") return "서버 환경값 사용 중";
  return source;
}

/**
 * `provider_egress_denied` (#2960) in the settings panel's 해요체: the server's
 * egress guard refused a private, loopback or metadata address before dialling.
 * Only the operator's opt-in (ADR-0004 증보 2026-09-08) changes that.
 */
export const PROVIDER_EGRESS_DENIED_HINT =
  "사설·루프백·메타데이터 주소라 서버가 부르지 않았어요. 같은 망의 provider를 쓰려면 서버 운영자가 AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK=1을 켜고 그 호스트를 AGENT_PROVIDER_LOCAL_HOSTS에 넣어야 해요.";

/**
 * POST /v1/provider/link/test returns a machine label. Turn it into what
 * happened plus the next step, never an apology.
 */
export function providerTestMessage(test: {
  ok: boolean;
  reason?: string;
  endpointLabel: string;
}): string {
  if (test.ok) return `${test.endpointLabel} 응답을 확인했어요.`;
  switch (test.reason) {
    case "not_external_provider":
      return "지금은 목 모드예요. 실제 provider를 쓰려면 모드를 외부 provider로 바꾸고 주소와 키를 저장하세요.";
    case "provider_not_configured":
      return "저장된 키가 없어요. 키를 입력해 저장한 뒤 다시 확인하세요.";
    case "provider_unreachable":
      return `${test.endpointLabel} 에 연결하지 못했어요. 주소를 확인하고, 이 서버에서 그 주소로 나갈 수 있는지 확인하세요.`;
    // #2960: the server now dials, so these are real answers, not the default.
    case "provider_auth_failed":
      return "provider가 저장된 키를 받아들이지 않았어요. 키가 맞는지, 만료되지 않았는지 확인한 뒤 새 키를 저장하세요.";
    case "provider_rate_limited":
      return "provider의 요청 한도에 걸렸어요. 잠시 뒤 다시 확인하세요.";
    case "provider_egress_denied":
      return PROVIDER_EGRESS_DENIED_HINT;
    case "provider_invalid_response":
      return `${test.endpointLabel} 의 응답이 provider API 모양이 아니에요. API 주소(예: …/v1)인지 확인하세요.`;
    case "hop_disabled":
      return "꺼 둔 연결이라 확인하지 않았어요.";
    case "probe_not_run":
      // Legacy oauth-openai head: the worker refreshes that token, so the server
      // does not dial it. Not a failure of the key.
      return "이 연결은 서버가 직접 확인하지 않아요.";
    default: {
      const status = /^provider_status_(\d{3})$/.exec(test.reason ?? "");
      if (status) return `provider가 ${status[1]} 응답을 줬어요. 주소와 키를 확인하세요.`;
      return `연결을 확인하지 못했어요. 서버가 보고한 사유: ${test.reason ?? "알 수 없음"}`;
    }
  }
}

// --- workspace input (mirrors WorkspaceRoutes.normalizedSlug/normalizedName) -

/** Server lowercases and trims before validating; do the same before sending. */
export function normalizeSlug(raw: string): string {
  return raw.trim().toLowerCase();
}

const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** null when valid. Same rule as infra/prod/create_workspace.sql. */
export function slugError(raw: string): string | null {
  const value = normalizeSlug(raw);
  if (value.length === 0) return "슬러그를 입력하세요.";
  if (value.length > 63) return "슬러그는 63자까지 쓸 수 있어요.";
  if (!SLUG_PATTERN.test(value)) {
    return "슬러그는 영문 소문자, 숫자, 하이픈만 쓸 수 있고 하이픈으로 시작하거나 끝날 수 없어요.";
  }
  return null;
}

/** Control characters are rejected by the server, so reject them here too. */
function hasControlCharacter(value: string): boolean {
  return Array.from(value).some((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });
}

export function workspaceNameError(raw: string): string | null {
  const value = raw.trim();
  if (value.length === 0) return "이름을 입력하세요.";
  if (value.length > 80) return "이름은 80자까지 쓸 수 있어요.";
  if (hasControlCharacter(value)) return "이름에 쓸 수 없는 문자가 있어요.";
  return null;
}

// --- oort://join deep link (docs/onboarding-deeplink.md is the contract) -----

/**
 * RFC 3986 percent-encoding: unreserved is `A-Z a-z 0-9 - . _ ~`.
 * encodeURIComponent leaves `!'()*` alone, which the contract does not, so
 * those five are encoded explicitly.
 */
export function percentEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/**
 * `oort://join?server=<percent-encoded base URL>&code=<invite code>`.
 *
 * goal B13: minted as `oort://` since the rebrand. Links already in someone's
 * inbox under the old `momo://` scheme still open — every consumer accepts both
 * (`deepLink.ts` ACCEPTED_SCHEMES) and the OS keeps both registrations.
 */
export function buildJoinLink(serverBaseUrl: string, code: string): string {
  return `${JOIN_SCHEME}://join?server=${percentEncode(serverBaseUrl)}&code=${percentEncode(code)}`;
}

/** Local calendar day as `YYYY-MM-DD`: unambiguous in a pasted invite. */
export function formatDay(epochMs: number): string {
  const d = new Date(epochMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export interface InviteCardInput {
  workspaceName: string;
  serverBaseUrl: string;
  code: string;
  expiresAtMs: number;
  maxUses: number;
}

/**
 * The paste-anywhere invite card (온보딩 감사 W-O5): deep link first, manual
 * fallback second, expiry last. Plain text so it survives any chat client.
 */
export function inviteCardText(input: InviteCardInput): string {
  return [
    `${input.workspaceName} 워크스페이스에 초대해요.`,
    "",
    "1. oort 앱을 설치하고 아래 링크를 열어요.",
    `   ${buildJoinLink(input.serverBaseUrl, input.code)}`,
    "",
    "2. 링크가 앱에서 열리지 않으면 직접 입력하세요.",
    `   서버 주소: ${input.serverBaseUrl}`,
    `   초대 코드: ${input.code}`,
    "",
    `이 코드는 ${formatDay(input.expiresAtMs)}까지, ${input.maxUses}명까지 쓸 수 있어요.`,
  ].join("\n");
}

/** mailto: with the same card as the body. No recipient: the operator picks. */
export function buildInviteMailto(input: InviteCardInput): string {
  const subject = `${input.workspaceName} 워크스페이스 초대`;
  return `mailto:?subject=${percentEncode(subject)}&body=${percentEncode(
    inviteCardText(input)
  )}`;
}

// --- error mapping ----------------------------------------------------------

/** 403 on an operator surface is a permission answer, not a failure. */
export function isOperatorDenied(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403;
}

/** Save failure on the role-label form. Never the wire 400 sentence. */
export function roleLabelsSaveMessage(error: unknown): string {
  if (isOperatorDenied(error)) {
    return "역할 표시명은 소유자나 관리자만 바꿀 수 있어요.";
  }
  return "표시명을 저장하지 못했어요. 잠시 뒤에 다시 시도하세요.";
}

export function isSlugConflict(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409;
}

/**
 * 서버가 준 문장이 있으면 그것, 없으면 읽을 수 있는 폴백.
 *
 * 폴백은 해요체다(#2988): 이 문장은 AI 계정 카드(웹·폰)의 해요체 앞말
 * 「팀 AI 키를 불러오지 못했어요.」 뒤에 이어 붙고, 확인 실패 줄에도 홀로 선다.
 */
export const ERROR_MESSAGE_FALLBACK = "요청을 끝내지 못했어요. 잠시 뒤에 다시 시도해 주세요.";

/** 서버에 닿지 못했을 때(응답 없음·502·504·코드 없는 503). 사전 `connection.load.reasonServer`와 같은 문장이다(시험이 잠근다). */
export const ERROR_MESSAGE_UNREACHABLE = "서버에 닿지 못했어요. 잠시 뒤 다시 시도해 주세요.";

/** 로그인이 만료됐을 때(401). 사전 `connection.session.expired`와 같은 문장이다(시험이 잠근다). */
export const ERROR_MESSAGE_EXPIRED = "로그인이 만료됐어요. 다시 로그인해 주세요.";

/**
 * 실패를 사람 문장으로(#5221, #5201 S-C 5번). **서버가 준 문장·오류 객체의 문장은 어떤 경우에도 돌려주지 않는다**:
 * 서버 원문은 사용자가 할 수 있는 일이 없는 영어 문장이거나 내부 사정이고(ADR-0213 §4·§7), Buzz가 사이드바에 서버
 * 응답 코드를 붉은 글로 그대로 낸 것과 같은 위험이다. 닫힌 분류로만 말한다: 서버에 닿지 못함 · 로그인 만료 · 그 밖
 * (안전한 한 문장). 서버 문장을 일부러 같이 보여 주는 자리는 `serverWireMessage`를 명시해서 부른다.
 */
export function errorMessage(error: unknown): string {
  if (error instanceof ApiError && error.status === 401) return ERROR_MESSAGE_EXPIRED;
  if (causeOfFailure(error, null) !== null) return ERROR_MESSAGE_UNREACHABLE;
  return ERROR_MESSAGE_FALLBACK;
}

/**
 * 서버가 준 문장 그대로(없으면 안전한 한 문장). **서버 원문을 일부러 같이 보여 주는 자리에서만** 쓴다(AI 연결의 loopback
 * 거절 안내가 서버의 사유 줄을 안내 아래에 붙인다, #2204). 그 밖의 모든 실패 표시는 `errorMessage`다.
 */
export function serverWireMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return ERROR_MESSAGE_FALLBACK;
}

function statusOf(error: unknown): number {
  return error instanceof ApiError ? error.status : 0;
}

/**
 * Profile 표시 이름 저장 answers in Korean, not in the wire message.
 *
 * PATCH /members/me speaks operator English ("displayName is required"), which
 * is the right thing to log and the wrong thing to put on the form. The one
 * status this client can provoke (empty name → 400) gets copy that says what
 * happened and the next move; anything unmapped falls back to the generic line
 * rather than leaking the wire string.
 */
export function displayNameSaveMessage(error: unknown): string {
  if (
    error instanceof ApiError &&
    error.status === 400 &&
    error.message === "displayName is required"
  ) {
    return "표시 이름을 비울 수 없어요. 한 글자 이상 적고 다시 저장하세요.";
  }
  return "요청을 끝내지 못했어요. 잠시 뒤에 다시 시도하세요.";
}

/** Wire sentence for a taken handle. Never render this; map through handleSaveMessage. */
export const HANDLE_TAKEN_SENTENCE = "handle is already in use";

const HANDLE_PATTERN = /^[a-z0-9_-]+$/;

export function normalizeHandle(raw: string): string {
  return raw.trim().toLowerCase();
}

export function isValidHandle(value: string): boolean {
  const length = [...value].length;
  return length >= 2 && length <= 32 && HANDLE_PATTERN.test(value);
}

/** Live field gate for S1 and 설정 › 프로필. Product Korean, names the rule. */
export function handleFieldError(raw: string): string | null {
  const value = normalizeHandle(raw);
  if (!isValidHandle(value)) {
    return "핸들은 영문 소문자·숫자·하이픈 2~32자예요.";
  }
  return null;
}

/** Handle save answers in Korean, not in the wire message. */
export function handleSaveMessage(error: unknown): string {
  if (
    error instanceof ApiError &&
    error.status === 409 &&
    error.message === HANDLE_TAKEN_SENTENCE
  ) {
    return "이미 쓰는 핸들이에요. 다른 핸들을 골라주세요.";
  }
  if (error instanceof ApiError && error.status === 400) {
    return "핸들은 영문 소문자·숫자·하이픈 2~32자예요.";
  }
  return "핸들을 저장하지 못했어요. 다시 시도해 주세요.";
}

/** Workspace rename 400 answers in Korean and names the next move. */
export function workspaceNameSaveMessage(error: unknown): string {
  if (error instanceof ApiError && error.status === 400) {
    return "이름은 1~80자예요. 다시 입력해 주세요.";
  }
  return "이름을 저장하지 못했어요. 다시 시도해 주세요.";
}

/**
 * Server join/PATCH ceiling for `displayName` (Unicode scalar values, not bytes).
 * Mirrors `normalized_join_display_name`: trimmed · non-empty · ≤ 100
 * (`server-rust/crates/momo-settings/src/join.rs:167`).
 */
export const DISPLAY_NAME_MAX_CHARS = 100;

/**
 * Live field gate shared by 설정 › 프로필 and onboarding S3.
 * One sentence per failure (empty/whitespace, or over 100). Never a fragment
 * like "100자 초과".
 */
export function displayNameFieldError(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return "표시 이름을 비울 수 없어요. 한 글자 이상 적으세요.";
  }
  if ([...trimmed].length > DISPLAY_NAME_MAX_CHARS) {
    return "표시 이름은 100자까지 쓸 수 있어요.";
  }
  return null;
}

/**
 * 코드 실행 호스트 surfaces answer in Korean, not in the wire message.
 *
 * WorkTierPolicyRoutes and WorkHostRoutes speak operator English ("auto target
 * work host is unavailable", "not a workspace member"), which is the right
 * thing to log and the wrong thing to put on screen next to a select. Each
 * status the client can actually provoke gets copy that says what happened and
 * the next move; anything unmapped falls back to the generic line rather than
 * leaking the wire string.
 */
export function workTierPolicySaveMessage(error: unknown): string {
  switch (statusOf(error)) {
    case 400:
      return "자동 재개는 재개 대상을 함께 골라야 저장돼요. 대상을 고른 뒤 다시 저장하세요.";
    case 403:
      return "워크스페이스 기본값은 소유자나 관리자만 바꿀 수 있어요. 내 정책은 그대로 바꿀 수 있어요.";
    case 409:
      // The next step names a control that exists: 등록된 호스트 블록의
      // '등록 목록 다시 불러오기'. Before MOMO-617 R2 that sentence asked for an
      // action the panel had no button for, so the only way to do it was a
      // browser reload.
      return "고른 호스트는 지금 재개 대상이 될 수 없어요. 해지됐거나 이 정책이 쓸 수 없는 호스트예요. 등록된 호스트에서 등록 목록 다시 불러오기를 누른 뒤 고르세요.";
    default:
      return "정책을 저장하지 못했어요. 잠시 뒤에 다시 시도하세요.";
  }
}

/** 403 is answered by OperatorNotice, so this is only the non-permission half. */
export function workHostRegistryMessage(): string {
  return "등록된 호스트 목록을 불러오지 못했어요. 잠시 뒤에 다시 불러오세요.";
}

/**
 * Invite status for the list, derived from the server row (never guessed).
 *
 * A guest invite that is otherwise live reads 멈춤: the server refuses to spend it
 * while guest invites are paused (ADR-0128 D1, ADR-0219 GS-0). The dead states
 * come first, because a revoked, spent or expired code is over whatever its role.
 */
export function inviteStatus(invite: {
  role?: string;
  revokedAtMs?: number;
  expiresAtMs: number;
  usedCount: number;
  maxUses: number;
}): { tone: "ok" | "warn" | "muted"; label: string } {
  if (invite.revokedAtMs) return { tone: "muted", label: "해지됨" };
  if (invite.usedCount >= invite.maxUses) return { tone: "muted", label: "모두 사용됨" };
  if (invite.expiresAtMs <= Date.now()) return { tone: "warn", label: "만료됨" };
  if (invite.role === "guest") return { tone: "muted", label: "멈춤" };
  return { tone: "ok", label: "사용 가능" };
}

import type { PlainMessageKey } from "../../i18n/keys";
import type { LocaleService } from "../../i18n";
import { uuidEq, type Channel, type Message, type RosterMember } from "../../lib/api";
import { directionParticle, takesFinalForm } from "../../lib/koreanParticle";
import { arrayField, num, record, str, stringArrayField } from "../../lib/wire";
import { GROUP_MENTION_TOKEN_RE } from "../timeline/mentionRenotify";
import { memberFor, type Directory } from "../workspace/directory";
import { numberedAgentHandle, ownedAgentHandle, ownedAgentName, type AgentNameOwner } from "../agents/ownedAgentName";
import type { VerifiedAgentBrandBadge } from "./brand";
import { assistantName, isAssistantKind, numberedIdentitySeed, outsideAgentSeed, type AssistantKind } from "./externalPresets";
import { boundedLabel, hasFullHostedAccess, HOSTED_AGENT_SCOPES, type HostedAgentConnection } from "./model";
import { agentPortEndpoint, type HostedPresetId } from "./presets";
import { hasChannelGuests } from "./quickAdd";

// =============================================================================
// 미리 승인한 에이전트 초대 (ADR-0162 증보 18, 서버 #8079 · 화면 #8153).
//
//   1. 「초대 복사」를 누르는 것이 승인이다. 창을 연 것만으로는 아무것도 만들지 않는다.
//   2. 코드는 만들기와 새로 복사의 답에만 있다. `AgentInvite`에는 담을 칸이 없고, 사전 형식기 · 쿼리 캐시 · 기록으로
//      넘기지 않는다. 부르는 창의 메모리에만 산다.
//   3. 들어왔는지는 서버의 `status`만 말한다. 화면의 시계는 남은 시간과 「시간이 끝났다」만 앞당겨 말한다.
//   4. 서버의 영어 문장은 화면으로 옮기지 않는다. 거절은 코드로만 가른다.
// =============================================================================

const STATUSES = ["pending", "number_pending", "redeemed", "entered", "expired", "cancelled", "closed"] as const;
export type AgentInviteStatus = (typeof STATUSES)[number];

/** 초대로 데려올 때 누가 부를 수 있는지(ADR-0162 증보 18). */
export const AGENT_INVITE_CLASSIFICATIONS = ["team", "personal"] as const;
export type AgentInviteClassification = (typeof AGENT_INVITE_CLASSIFICATIONS)[number];

export interface AgentInvite {
  id: string;
  connectionId: string;
  agentMemberId: string;
  channelId: string;
  status: AgentInviteStatus;
  closedReason?: string;
  invitedByMemberId: string;
  createdAtMs: number;
  expiresAtMs: number;
  enteredAtMs?: number;
  reusedAtMs?: number;
  /** 전 권한으로 만든 초대다(ADR-0162 증보 20). */
  fullAccess?: true;
  /** 만든 사람이 「내 비서예요」를 골랐다(증보 22 WK6). 만든 뒤에는 바뀌지 않고, 새로 복사하면 따라간다. */
  isMyAssistant?: true;
  /** 「팀 모두 / 나만」 분류(ADR-0162 증보 18). 옛 서버의 답에는 없고, 없을 때는 팀이다. */
  classification?: AgentInviteClassification;
}

export function parseAgentInvite(value: unknown): AgentInvite | null {
  const row = record(value);
  const id = str(row, "id");
  const connectionId = str(row, "connectionId");
  const agentMemberId = str(row, "agentMemberId");
  const channelId = str(row, "channelId");
  const status = STATUSES.find((word) => word === str(row, "status"));
  const invitedByMemberId = str(row, "invitedByMemberId");
  const createdAtMs = num(row, "createdAtMs");
  const expiresAtMs = num(row, "expiresAtMs");
  if (
    !id || !connectionId || !agentMemberId || !channelId || !status || !invitedByMemberId ||
    createdAtMs === undefined || expiresAtMs === undefined
  ) {
    return null;
  }
  const closedReason = str(row, "closedReason");
  const enteredAtMs = num(row, "enteredAtMs");
  const reusedAtMs = num(row, "reusedAtMs");
  const classificationRaw = str(row, "classification");
  const classification = AGENT_INVITE_CLASSIFICATIONS.find((word) => word === classificationRaw);
  return {
    id, connectionId, agentMemberId, channelId, status, invitedByMemberId, createdAtMs, expiresAtMs,
    ...(closedReason ? { closedReason } : {}),
    ...(enteredAtMs !== undefined ? { enteredAtMs } : {}),
    ...(reusedAtMs !== undefined ? { reusedAtMs } : {}),
    ...(hasFullHostedAccess(stringArrayField(row, "approvedScopes") ?? []) ? { fullAccess: true } : {}),
    ...(row?.isMyAssistant === true ? { isMyAssistant: true } : {}),
    ...(classification ? { classification } : {}),
  };
}

/** 초대 창에 「누가 부르나요」 고르개를 세울지와 「나만」 줄이 열렸는지(ADR-0162 증보 18). */
export interface AgentInviteScopeChoice {
  /** `workspace.agentInviteClassifications`에 `"personal"`이 있을 때만 참. */
  visible: boolean;
  /** `canRegister === true`일 때만 「나만」을 고를 수 있다. */
  personalEnabled: boolean;
  /** `canRegister === false`이면 공간 설정에서 켜야 한다. */
  personalLocked: boolean;
}

export function agentInviteScopeChoice(input: {
  classifications?: readonly string[] | null;
  canRegister?: boolean | null;
}): AgentInviteScopeChoice {
  const visible = Array.isArray(input.classifications) && input.classifications.includes("personal");
  if (!visible) return { visible: false, personalEnabled: false, personalLocked: false };
  if (input.canRegister === true) return { visible: true, personalEnabled: true, personalLocked: false };
  if (input.canRegister === false) return { visible: true, personalEnabled: false, personalLocked: true };
  return { visible: true, personalEnabled: false, personalLocked: false };
}

export interface AgentInviteCreateOptions {
  product?: VerifiedAgentBrandBadge;
  fullAccess?: boolean;
  isMyAssistant?: boolean;
  classification?: AgentInviteClassification;
}

/**
 * 초대 만들기 요청 본문. 기본(`team` · 옛 서버)은 `classification`을 싣지 않아 예전 요청과 글자까지 같다.
 */
export function buildAgentInviteCreateBody(
  { displayName, handle }: Pick<AgentInviteDraft, "displayName" | "handle">,
  options: AgentInviteCreateOptions = {}
): Record<string, unknown> {
  return {
    displayName,
    handle,
    ...(options.product ? { product: options.product } : {}),
    ...(options.fullAccess ? { approvedScopes: HOSTED_AGENT_SCOPES } : {}),
    ...(options.isMyAssistant ? { isMyAssistant: true } : {}),
    ...(options.classification === "personal" ? { classification: "personal" } : {}),
  };
}

/** 「나만」으로 만든 초대인가. 칸이 없거나 `"team"`이면 거짓이다. */
export function isPersonalAgentInvite(invite: Pick<AgentInvite, "classification"> | null | undefined): boolean {
  return invite?.classification === "personal";
}

/** 들어온 뒤의 다음 자리. 「나만」은 1:1로 들어가고, 고른 채널에 대기 중인 앉히기 요청이 있으면 그 채널만 알린다. */
export type AgentInviteEnteredNext =
  | { kind: "channel" }
  | { kind: "openDm"; agentMemberId: string; pendingSeatChannelId: string | null };

export function agentInviteEnteredNext(
  invite: Pick<AgentInvite, "classification" | "agentMemberId" | "channelId">,
  seatRequests?: readonly { channelId: string; status: string }[] | null
): AgentInviteEnteredNext {
  if (!isPersonalAgentInvite(invite)) return { kind: "channel" };
  const pending =
    seatRequests?.some((row) => row.status === "pending" && uuidEq(row.channelId, invite.channelId)) ?? false;
  return {
    kind: "openDm",
    agentMemberId: invite.agentMemberId,
    pendingSeatChannelId: pending ? invite.channelId : null,
  };
}

/** 초대 목록 · 초대 창에서 「나만」 초대의 이름표(「○○ · 나만」). 남에게는 주인 이름만, 팀 초대는 `null`이다. */
export function agentInviteOwnerBadge(
  invite: Pick<AgentInvite, "classification" | "invitedByMemberId">,
  directory: Directory | undefined,
  viewerId: string | null | undefined,
  onlyMeLabel: string
): string | null {
  if (!isPersonalAgentInvite(invite)) return null;
  const owner = directory === undefined ? null : memberFor(directory, invite.invitedByMemberId)?.displayName.trim() || null;
  const isOwner = viewerId != null && uuidEq(invite.invitedByMemberId, viewerId);
  if (!isOwner) return owner;
  return owner !== null ? `${owner} · ${onlyMeLabel}` : onlyMeLabel;
}

// ---- 응답 -------------------------------------------------------------------

/** `channel_not_eligible`의 까닭. 비공개 채널은 `not_listed`다. */
const CHANNEL_REASON_KEY = {
  not_listed: "hostedAgents.invite.channelNotListed",
  archived: "hostedAgents.invite.channelArchived",
  dm: "hostedAgents.invite.channelNotListed",
  has_guests: "hostedAgents.invite.channelHasGuests",
  confidential: "hostedAgents.invite.channelConfidential",
} as const satisfies Record<string, PlainMessageKey>;
export type AgentInviteChannelReason = keyof typeof CHANNEL_REASON_KEY;

export function agentInviteChannelReasonKey(reason: AgentInviteChannelReason | null): PlainMessageKey {
  return reason === null ? "hostedAgents.invite.channelNotEligible" : CHANNEL_REASON_KEY[reason];
}

/**
 * 누르기 전에 아는 「이 채널에는 초대할 수 없어요」의 까닭. 서버가 고르는 차례 그대로다(DM · 보관 · 공개 목록 · 게스트).
 * 화면이 모르는 것(기밀 채널)은 `null`이고, 그때는 서버의 답을 따른다.
 */
export function knownAgentInviteBlock(
  channel: Pick<Channel, "id" | "kind" | "browseListed" | "archivedAtMs"> | undefined,
  members: readonly RosterMember[]
): AgentInviteChannelReason | null {
  if (channel === undefined) return null;
  if (channel.kind === "dm") return "dm";
  if (channel.archivedAtMs !== undefined) return "archived";
  if (channel.kind === "private" || channel.browseListed === false) return "not_listed";
  return hasChannelGuests(members, channel.id) ? "has_guests" : null;
}

/** 초대를 시작할 채널이나, 그런 채널이 없는 까닭. */
export type AgentInviteStart = { channel: { id: string; name: string } } | { reason: AgentInviteChannelReason };

/** 채널 밖에서 시작하는 초대의 첫 채널: 내가 있고 초대할 수 있는 첫 공개 채널이다. 창 안에서 바꿀 수 있다. */
export function agentInviteStart(
  channels: readonly Pick<Channel, "id" | "kind" | "name" | "browseListed" | "archivedAtMs">[],
  members: readonly RosterMember[],
  viewerId: string
): AgentInviteStart {
  const viewer = members.find((member) => uuidEq(member.id, viewerId));
  const seated = channels.filter((channel) => viewer?.channelIds.some((id) => uuidEq(id, channel.id)));
  const blocks = seated.map((channel) => knownAgentInviteBlock(channel, members));
  const first = seated[blocks.indexOf(null)];
  if (first !== undefined) return { channel: { id: first.id, name: first.name ?? "" } };
  return { reason: blocks.includes("has_guests") ? "has_guests" : "not_listed" };
}

export type AgentInviteFailure =
  /** 서버가 이름 붙인 거절. 만든 것은 없다. */
  | { kind: "refused"; code: string; reason: AgentInviteChannelReason | null }
  /** 답을 못 받았거나 못 읽었다. 만들었는지 알 수 없다. */
  | { kind: "failed" };
export type AgentInviteResult = { kind: "ok"; invite: AgentInvite } | AgentInviteFailure;
export type AgentInviteWithCodeResult = { kind: "ok"; invite: AgentInvite; code: string } | AgentInviteFailure;
export type AgentInviteListResult = { kind: "ok"; invites: AgentInvite[] } | AgentInviteFailure;

function failure(status: number, body: unknown): AgentInviteFailure {
  const error = record(record(body)?.error);
  const code = str(error, "code");
  if (!code || status < 400 || status >= 500) return { kind: "failed" };
  const reason = str(error, "reason");
  return {
    kind: "refused",
    code,
    reason: reason !== undefined && reason in CHANNEL_REASON_KEY ? (reason as AgentInviteChannelReason) : null,
  };
}

export function parseAgentInviteAnswer(status: number, body: unknown): AgentInviteResult {
  const invite = status === 200 ? parseAgentInvite(record(body)?.invite) : null;
  return invite ? { kind: "ok", invite } : failure(status, body);
}

/** 주소의 `#` 뒤에 그대로 붙는 값이라 봉투의 글자만 받는다. */
const CODE_SHAPE = /^[A-Za-z0-9._~-]+$/;

export function parseAgentInviteWithCode(status: number, body: unknown): AgentInviteWithCodeResult {
  const invite = status === 201 ? parseAgentInvite(record(body)?.invite) : null;
  const code = str(record(body), "code");
  return invite && code && CODE_SHAPE.test(code) ? { kind: "ok", invite, code } : failure(status, body);
}

export function parseAgentInviteList(status: number, body: unknown): AgentInviteListResult {
  const raw = status === 200 ? arrayField(record(body), "invites") : null;
  if (raw === null) return failure(status, body);
  return { kind: "ok", invites: raw.flatMap((row) => parseAgentInvite(row) ?? []) };
}

/** 만들기의 거절을 말하는 문장. 채널이 까닭이면 `agentInviteChannelReasonKey`가 말한다. */
export function agentInviteFailureKey(failed: AgentInviteFailure): PlainMessageKey {
  if (failed.kind === "failed") return "hostedAgents.invite.failed";
  switch (failed.code) {
    case "forbidden":
      return "hostedAgents.invite.adminOnly";
    case "not_found":
      return "hostedAgents.invite.notInChannel";
    case "agent_invite_limit_reached":
      return "hostedAgents.invite.limitReached";
    case "display_name_invalid":
    case "handle_invalid":
      return "hostedAgents.invite.nameInvalid";
    case "channel_not_eligible":
      return agentInviteChannelReasonKey(failed.reason);
    case "personal_external_connections_disabled":
      return "hostedAgents.invite.scopePersonalDisabled";
    default:
      return "hostedAgents.invite.failed";
  }
}

/** 「나만」 초대를 받지 못한 거절. 400 `invalid_request`가 와도 칸을 빼고 다시 보내지 않는다(팀으로 만들어진다). */
export function isPersonalInviteRefused(failed: AgentInviteFailure): boolean {
  return (
    failed.kind === "refused" &&
    (failed.code === "personal_external_connections_disabled" || failed.code === "invalid_request")
  );
}

/** 전 권한 초대를 아직 만들지 못하는 서버의 답이다. 이름 · 핸들이 틀렸다는 400과는 코드가 다르다. */
export function isFullAccessInviteRefused(failed: AgentInviteFailure): boolean {
  return failed.kind === "refused" && (failed.code === "agent_invite_scope_not_open" || failed.code === "invalid_request");
}

/** 「내 비서예요」를 아직 모르는 서버의 답이다. 그 서버는 모르는 칸이 있는 본문을 이 코드로 거절한다. */
export function isMyAssistantInviteRefused(failed: AgentInviteFailure): boolean {
  return failed.kind === "refused" && failed.code === "invalid_request";
}

/** 이 서버는 초대를 받지 않는다(그 사이 꺼졌다). 지금의 연결 창으로 간다. */
export function isAgentInviteSwitchedOff(failed: AgentInviteFailure): boolean {
  return failed.kind === "refused" && (failed.code === "agent_invites_disabled" || failed.code === "hosted_delivery_disabled");
}

// ---- 종류와 이름 --------------------------------------------------------------

/** 멤버 추가 창이 줄로 세우는 종류와 차례. 뮤즈는 열어 둔 동안에만 답해서 끝이다(#8092). 닷츠는 초대가 아니라 로그인으로 붙어서 여기 없다: 그 줄은 서버가 문을 열었을 때 창이 따로 세운다. */
export const AGENT_INVITE_KINDS = ["grok", "hermes", "generic", "muse"] as const;
/** 초대 창이 받는 종류. 그 밖의 비서(닷츠 · 피클)는 그 비서를 아는 자리가 연다. */
export type AgentInviteKind = (typeof AGENT_INVITE_KINDS)[number] | AssistantKind;

/** 종류의 이름. 창의 제목과 목록의 줄이 부른다. */
export function agentInviteKindName(formatMessage: LocaleService["formatMessage"], kind: AgentInviteKind): string {
  if (kind === "hermes") return "Hermes";
  return isAssistantKind(kind) ? assistantName(formatMessage, kind) : formatMessage("hostedAgents.quickAdd.guideGenericName");
}

/** 초대 대신 지금의 연결 창으로 갈 때의 종류. 그 창은 Hermes를 따로 다루지 않는다. */
export function agentInviteFallbackPreset(kind: AgentInviteKind): HostedPresetId {
  return kind === "grok" ? "grok" : "generic";
}

export interface AgentInviteDraft {
  displayName: string;
  handle: string;
  /** 사람이 이름을 지었다: 그 이름에서 나온 핸들의 뿌리. 겹치면 핸들에만 번호를 붙이고 이름은 그대로 둔다. */
  base?: string;
}

/** 종류에서 채운 이름과 핸들. 비서와 Hermes는 주인의 것이다(「이서연의 뮤즈」 · 「이서연의 Hermes」). 겹치면 둘에 같은 번호를 붙인다. */
export function agentInviteSeed(
  kind: AgentInviteKind,
  formatMessage: LocaleService["formatMessage"],
  members: readonly { displayName: string; handle: string }[],
  owner: AgentNameOwner
): AgentInviteDraft {
  const { displayName, handle } =
    kind === "hermes"
      ? numberedIdentitySeed("generic", ownedAgentName(formatMessage, owner, "Hermes"), members, 1, ownedAgentHandle(owner.handle, "hermes"))
      : outsideAgentSeed(kind, formatMessage, owner, members);
  return { displayName, handle };
}

const HANDLE_NUMBER = /-(\d+)$/;

/** 서버의 핸들은 32자까지다. 번호(`-999`)가 들어갈 자리를 남긴다. */
const HANDLE_ROOT_MAX = 28;

/**
 * 이름에서 부르는 이름으로 쓸 수 있는 영문 · 숫자. 「Codex」는 `codex`. 영문이 하나도 없거나(「팀 2」 · 「디자인 도우미」) 모두를 부르는
 * 낱말이면(「디자인 all」) `null`이다. 서버는 `@all`도 받아서 여기서 막는다.
 */
function handleRootOf(name: string): string | null {
  const root = name
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    // 「Seoyeon's Muse」는 `seoyeon-muse`다.
    .replace(/['’]s(?![a-z0-9])/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, HANDLE_ROOT_MAX)
    .replace(/-+$/, "");
  return root.length >= 2 && /[a-z]/.test(root) && !GROUP_MENTION_TOKEN_RE.test(root) ? root : null;
}

type Named = { handle: string; aliases?: readonly string[] };

/**
 * 뿌리에서 비어 있는 첫 핸들. `from`은 이미 안 된다고 들은 번호의 다음이다. 팀 AI의 별칭(`@oort`)도 이미 쓰는 이름으로 센다:
 * 새 멤버의 핸들이 별칭과 겹치면 서버가 별칭을 지워서, 그 이름으로 팀 AI를 부르던 말이 새 에이전트에게 간다.
 */
function freeHandle(base: string, members: readonly Named[], from = 1): string {
  const taken = new Set(members.flatMap((member) => [member.handle.trim().toLowerCase(), ...(member.aliases ?? [])]));
  for (let number = from; ; number += 1) {
    const handle = numberedAgentHandle(base, number);
    if (!taken.has(handle)) return handle;
  }
}

/**
 * 사람이 이름을 고쳤다. 부르는 이름이 이름을 따라간다: 「Codex」면 `@codex`. 쓸 글자가 없으면 종류가 채운 핸들로 돌아간다.
 * 종류가 채운 이름 그대로면 채운 것 그대로다.
 */
export function renamedAgentInviteDraft(
  seed: AgentInviteDraft,
  displayName: string,
  members: readonly Named[]
): AgentInviteDraft {
  if (displayName.trim() === seed.displayName) return { ...seed, displayName };
  const base = handleRootOf(displayName);
  return base === null
    ? { displayName, handle: seed.handle, base: seed.base ?? seed.handle.replace(HANDLE_NUMBER, "") }
    : { displayName, handle: freeHandle(base, members), base };
}

/** 내보낸 에이전트의 자리에 다시 초대한다. 그 핸들은 아직 쓰이고 있어서 이름은 그대로 두고 핸들만 다음 번호다. */
export function reinvitedAgentDraft(
  agent: { displayName: string; handle: string },
  members: readonly Named[]
): AgentInviteDraft {
  const root = handleRootOf(agent.displayName);
  const base = root !== null && (agent.handle === root || agent.handle.startsWith(`${root}-`)) ? root : agent.handle.replace(HANDLE_NUMBER, "");
  return { displayName: agent.displayName, handle: freeHandle(base, members, handleNumber(agent.handle, base) + 1), base };
}

/** `base`에 붙은 번호. 붙지 않았으면 1이다. */
function handleNumber(handle: string, base: string): number {
  const number = Number(HANDLE_NUMBER.exec(handle)?.[1] ?? 1);
  return numberedAgentHandle(base, number) === handle ? number : 1;
}

/**
 * 그 핸들은 이미 있다고 서버가 말했다. 다음 번호로 바꾸고, 종류가 번호를 붙여 채운 이름이면 이름의 번호도 함께 바꾼다.
 * 사람이 지은 이름(「Claude 4」)은 번호로 끝나도 그대로 둔다.
 */
export function nextAgentInviteDraft(draft: AgentInviteDraft): AgentInviteDraft {
  if (draft.base !== undefined) return { ...draft, handle: numberedAgentHandle(draft.base, handleNumber(draft.handle, draft.base) + 1) };
  const number = Number(HANDLE_NUMBER.exec(draft.handle)?.[1] ?? 1);
  const next = number + 1;
  const nameNumber = ` ${number}`;
  return {
    handle: numberedAgentHandle(draft.handle.replace(HANDLE_NUMBER, ""), next),
    displayName: draft.displayName.endsWith(nameNumber) ? `${draft.displayName.slice(0, -nameNumber.length)} ${next}` : draft.displayName,
  };
}

/** 한국어 문장이 고르는 조사. 다른 언어의 사전은 읽지 않는다. */
export function agentInviteJosa(name: string): "final" | "other" {
  return takesFinalForm(name) ? "final" : "other";
}
export function agentInviteHandleJosa(handle: string): "euro" | "other" {
  return directionParticle(handle).length > 1 ? "euro" : "other";
}

// ---- 붙여 넣을 글 -------------------------------------------------------------

/** `#` 앞까지. 앱이 붙은 서버의 주소로만 짓고, 지을 수 없으면 `null`이다. */
export function agentInviteAddress(apiBase: string, inviteId: string): string | null {
  const port = agentPortEndpoint(apiBase);
  if (port === null) return null;
  return new URL(`/v1/agent-invites/${encodeURIComponent(inviteId)}`, port).toString();
}

/** 사람이 지은 채널 이름은 글자로만 들어간다. 줄바꿈 · 제어 문자 · 보이지 않는 방향 글자는 뺀다. */
export function agentInviteChannelLabel(name: string): string {
  return boundedLabel(name.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " "), 80);
}

/** 클립보드로만 가는 글. 코드는 형식기를 지나지 않고 마지막에 붙는다. */
export function agentInvitePasteText(sentence: string, address: string, code: string): string {
  return `${sentence}\n${address}#${code}`;
}

// ---- 지금 어디인가 ------------------------------------------------------------

export type AgentInvitePhase =
  | "waiting"
  | "joining"
  | "entered"
  /** 들어온 뒤 같은 코드가 한 번 더 왔다. */
  | "reused"
  | "expired"
  | "cancelled"
  | "closed";

export function agentInvitePhase(invite: AgentInvite, nowMs: number): AgentInvitePhase {
  switch (invite.status) {
    case "pending":
    case "number_pending":
      return nowMs >= invite.expiresAtMs ? "expired" : "waiting";
    case "redeemed":
      return "joining";
    case "entered":
      return invite.reusedAtMs === undefined ? "entered" : "reused";
    default:
      return invite.status;
  }
}

/** 서버 쪽에서 더 바뀔 수 있어 되묻는가. */
export function agentInviteStillMoving(invite: AgentInvite, nowMs: number): boolean {
  const phase = agentInvitePhase(invite, nowMs);
  return phase === "waiting" || phase === "joining";
}

/** 올림한 남은 분. 서버의 시계가 이 기계보다 조금만 빨라도 「1시간」이 61분이 되므로, 만든 때부터의 길이를 넘지 않는다. */
export function agentInviteMinutesLeft(invite: AgentInvite, nowMs: number): number {
  const left = Math.min(invite.expiresAtMs - nowMs, invite.expiresAtMs - invite.createdAtMs);
  return Math.max(1, Math.ceil(left / 60_000));
}

const CLOSED_LINE = {
  reused_before_entry: "hostedAgents.invite.closedReused",
  first_connect_timeout: "hostedAgents.invite.closedTimeout",
  inviter_not_eligible: "hostedAgents.invite.closedInviter",
  channel_not_eligible: "hostedAgents.invite.channelNotEligible",
  agent_not_eligible: "hostedAgents.invite.closedAgent",
  disabled: "hostedAgents.invite.closedDisabled",
} as const satisfies Record<string, PlainMessageKey>;

export function agentInviteEndedLineKey(invite: AgentInvite, phase: "expired" | "cancelled" | "closed"): PlainMessageKey {
  if (phase === "expired") return "hostedAgents.invite.expiredBody";
  if (phase === "cancelled") return "hostedAgents.invite.cancelledBody";
  return CLOSED_LINE[invite.closedReason as keyof typeof CLOSED_LINE] ?? "hostedAgents.invite.cancelledBody";
}

/** 같은 에이전트 · 채널로 새 코드를 받을 수 있는가. 초대한 사람만이고, 들어온 적이 있거나 꺼진 멤버면 안 된다. */
export function canRenewAgentInvite(invite: AgentInvite, viewerId: string): boolean {
  return (
    uuidEq(invite.invitedByMemberId, viewerId) &&
    invite.status !== "entered" &&
    invite.closedReason !== "agent_not_eligible"
  );
}

const DAY_MS = 86_400_000;

/**
 * 멤버 추가 창에 서는 초대. 에이전트마다 가장 새것 하나다(새로 복사하면 앞의 줄이 남는다).
 * 끝난 초대는 하루만, 사람이 취소한 초대는 세우지 않는다. 두 번 쓰인 초대는 그 연결이 살아 있는 동안 선다.
 */
export function agentInviteRows(
  invites: readonly AgentInvite[],
  connections: readonly HostedAgentConnection[] | null,
  nowMs: number
): AgentInvite[] {
  const newest = new Map<string, AgentInvite>();
  for (const invite of invites) {
    const key = invite.agentMemberId.toLowerCase();
    const seen = newest.get(key);
    if (!seen || invite.createdAtMs > seen.createdAtMs) newest.set(key, invite);
  }
  return [...newest.values()]
    .filter((invite) => {
      switch (agentInvitePhase(invite, nowMs)) {
        case "waiting":
        case "joining":
          return true;
        case "reused":
          return connections?.some((row) => uuidEq(row.id, invite.connectionId) && row.status === "active") ?? true;
        case "expired":
        case "closed":
          return nowMs - invite.expiresAtMs < DAY_MS;
        default:
          return false;
      }
    })
    .sort((a, b) => b.createdAtMs - a.createdAtMs);
}

/**
 * 답을 잃은 만들기가 실제로 남긴 초대. 앞서 알던 것에 없고, 내가 이 채널에 만든, 아직 안 쓰인 것이다.
 * 이것을 새로 복사하면 같은 에이전트를 하나 더 만들지 않는다. 권한이나 「내 비서예요」가 창에 적힌 것과 다른 초대는 내주지 않는다(그 사이
 * 바꿨다).
 */
export function lostAgentInvite(
  invites: readonly AgentInvite[],
  known: ReadonlySet<string>,
  viewerId: string,
  channelId: string,
  fullAccess = false,
  isMyAssistant = false,
  classification: AgentInviteClassification = "team"
): AgentInvite | null {
  return (
    invites.find(
      (invite) =>
        invite.status === "pending" &&
        !known.has(invite.id) &&
        (invite.fullAccess ?? false) === fullAccess &&
        (invite.isMyAssistant ?? false) === isMyAssistant &&
        (invite.classification ?? "team") === classification &&
        uuidEq(invite.invitedByMemberId, viewerId) &&
        uuidEq(invite.channelId, channelId)
    ) ?? null
  );
}

// ---- 도착 줄 ------------------------------------------------------------------

/** REST는 `server.`로 시작하는 출처를 벗겨 내므로 사람이나 에이전트가 흉내 낼 수 없다. */
export const AGENT_INVITE_ARRIVAL_SOURCE = "server.agent_invite.v1";

export interface AgentInviteArrival {
  agentMemberId: string;
  invitedByMemberId: string;
  /** 알림에서 이 줄을 찾아올 때 맞춘다. */
  inviteId?: string;
}

export function agentInviteArrival(message: { type?: string; props?: Message["props"] }): AgentInviteArrival | null {
  if (message.type !== "system" || message.props?.["source"] !== AGENT_INVITE_ARRIVAL_SOURCE) return null;
  const props = record(message.props);
  const agentMemberId = str(props, "agent_member_id");
  const invitedByMemberId = str(props, "invited_by_member_id");
  const inviteId = str(props, "agent_invite_id");
  return agentMemberId && invitedByMemberId ? { agentMemberId, invitedByMemberId, ...(inviteId ? { inviteId } : {}) } : null;
}

import type { PlainMessageKey } from "../../i18n/keys";
import type { MessageKey } from "../../i18n/generated/messages";
import {
  agentClassificationDisplay,
  agentExecutionPlaceGroup,
  agentExecutionSide,
  classifyAgentTeamMemoryGrantError,
  deriveMemoryOperatorSwitchNotice,
  type AgentTeamMemoryCallableBy,
  type AgentTeamMemoryClassificationDisplay,
  type AgentTeamMemoryExecutionPlace,
  type AgentTeamMemoryExecutionPlaceGroup,
  type AgentTeamMemoryExecutionSide,
  type AgentTeamMemoryGrant,
  type AgentTeamMemoryGrantErrorKind,
  type AgentTeamMemoryGrantState,
  type AgentTeamMemoryModelLicenseOwner,
  type MemoryOperatorSwitchNoticeKind,
} from "./agentGrantsModel";
import type { MemoryOperatorSwitches } from "./model";

// =============================================================================
// Closed i18n key tables for per-agent team-memory grants (#7390).
//
// Zero user-visible strings live in this file — every sentence lives in
// `i18n/catalogs/<locale>/memoryGrants.json` across all seven locales.
// `satisfies` ensures adding any enum value or error kind stops typecheck
// until its dictionary key is wired.
// =============================================================================

export const AGENT_TEAM_MEMORY_GRANT_STATE_KEYS = {
  not_granted: "memoryGrants.state.notGranted",
  granted: "memoryGrants.state.granted",
  revoked: "memoryGrants.state.revoked",
  owner_opted_out: "memoryGrants.state.ownerOptedOut",
} as const satisfies Record<AgentTeamMemoryGrantState, PlainMessageKey>;

export const AGENT_TEAM_MEMORY_CLASSIFICATION_KEYS = {
  personal: "memoryGrants.kind.personal",
  team: "memoryGrants.kind.team",
  pending: "memoryGrants.kind.pending",
} as const satisfies Record<AgentTeamMemoryClassificationDisplay, PlainMessageKey>;

export const AGENT_TEAM_MEMORY_EXECUTION_SIDE_KEYS = {
  inside_server: "memoryGrants.place.insideServer",
  outside_server: "memoryGrants.place.outsideServer",
} as const satisfies Record<AgentTeamMemoryExecutionSide, PlainMessageKey>;

export const AGENT_TEAM_MEMORY_EXECUTION_PLACE_KEYS = {
  same_server: "memoryGrants.place.sameServer",
  shared_runner: "memoryGrants.place.sharedRunner",
  dedicated_runner: "memoryGrants.place.dedicatedRunner",
  local_machine: "memoryGrants.place.localMachine",
  external_connection: "memoryGrants.place.externalConnection",
} as const satisfies Record<AgentTeamMemoryExecutionPlace, PlainMessageKey>;

export const AGENT_TEAM_MEMORY_CALLABLE_BY_KEYS = {
  owner_only: "memoryGrants.callable.ownerOnly",
  teammates: "memoryGrants.callable.teammates",
} as const satisfies Record<AgentTeamMemoryCallableBy, PlainMessageKey>;

export const AGENT_TEAM_MEMORY_MODEL_LICENSE_OWNER_KEYS = {
  owner: "memoryGrants.license.owner",
  team: "memoryGrants.license.team",
  external_runtime: "memoryGrants.license.externalRuntime",
} as const satisfies Record<AgentTeamMemoryModelLicenseOwner, PlainMessageKey>;

export const AGENT_TEAM_MEMORY_GRANT_ERROR_KEYS = {
  unavailable_or_forbidden: "memoryGrants.error.unavailableOrForbidden",
  admin_grant_required: "memoryGrants.error.adminGrantRequired",
  not_provided: "memoryGrants.error.notProvided",
  unauthorized: "memoryGrants.error.unauthorized",
  rate_limited: "memoryGrants.error.rateLimited",
  offline: "memoryGrants.error.offline",
  failed: "memoryGrants.error.failed",
} as const satisfies Record<AgentTeamMemoryGrantErrorKind, PlainMessageKey>;

export const AGENT_TEAM_MEMORY_GRANT_ACTION_KEYS = {
  grant: "memoryGrants.action.grant",
  revoke: "memoryGrants.action.revoke",
  ownerTurnOff: "memoryGrants.action.ownerTurnOff",
  ownerResume: "memoryGrants.action.ownerResume",
} as const satisfies Record<string, PlainMessageKey>;

export const AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS = {
  title: "memoryGrants.screen.title",
  lead: "memoryGrants.screen.lead",
  empty: "memoryGrants.screen.empty",
  teammateCallNotice: "memoryGrants.screen.teammateCallNotice",
  ownerTitle: "memoryGrants.screen.ownerTitle",
  ownerLead: "memoryGrants.screen.ownerLead",
  notProvided: "memoryGrants.screen.notProvided",
} as const satisfies Record<string, PlainMessageKey>;

export function agentTeamMemoryGrantStateKey(state: AgentTeamMemoryGrantState): PlainMessageKey {
  return AGENT_TEAM_MEMORY_GRANT_STATE_KEYS[state];
}

export function agentTeamMemoryClassificationKey(
  grant: Pick<AgentTeamMemoryGrant, "classification" | "classificationStatus">
): PlainMessageKey {
  return AGENT_TEAM_MEMORY_CLASSIFICATION_KEYS[agentClassificationDisplay(grant)];
}

export function agentTeamMemoryExecutionSideKey(
  place: AgentTeamMemoryExecutionPlace
): PlainMessageKey {
  return AGENT_TEAM_MEMORY_EXECUTION_SIDE_KEYS[agentExecutionSide(place)];
}

export function agentTeamMemoryExecutionPlaceKey(
  place: AgentTeamMemoryExecutionPlace
): PlainMessageKey {
  return AGENT_TEAM_MEMORY_EXECUTION_PLACE_KEYS[place];
}

export function agentTeamMemoryCallableByKey(
  callableBy: AgentTeamMemoryCallableBy
): PlainMessageKey {
  return AGENT_TEAM_MEMORY_CALLABLE_BY_KEYS[callableBy];
}

export const AGENT_TEAM_MEMORY_EXECUTION_PLACE_GROUP_KEYS = {
  inside_server: "memoryGrants.place.insideServer",
  local_machine: "memoryGrants.place.localMachine",
  external_connection: "memoryGrants.place.externalConnection",
} as const satisfies Record<AgentTeamMemoryExecutionPlaceGroup, PlainMessageKey>;

export const AGENT_TEAM_MEMORY_OPERATOR_NOTICE_KEYS = {
  both_off: "memoryGrantsAdmin.operator.bothOff",
  read_tools_off: "memoryGrantsAdmin.operator.readToolsOff",
  off_server_off: "memoryGrantsAdmin.operator.offServerOff",
} as const satisfies Record<MemoryOperatorSwitchNoticeKind, PlainMessageKey>;

export function agentTeamMemoryExecutionPlaceDisplayKey(
  place: AgentTeamMemoryExecutionPlace
): PlainMessageKey {
  return AGENT_TEAM_MEMORY_EXECUTION_PLACE_GROUP_KEYS[agentExecutionPlaceGroup(place)];
}

export function agentTeamMemoryOperatorNoticeKey(
  switches: MemoryOperatorSwitches | undefined
): PlainMessageKey | null {
  const kind = deriveMemoryOperatorSwitchNotice(switches);
  return kind === null ? null : AGENT_TEAM_MEMORY_OPERATOR_NOTICE_KEYS[kind];
}

export function agentTeamMemoryGrantErrorKey(error: unknown): PlainMessageKey {
  return AGENT_TEAM_MEMORY_GRANT_ERROR_KEYS[classifyAgentTeamMemoryGrantError(error)];
}

/** 켜기 · 거두기 쓰기 실패의 앞 문장: 어느 에이전트의 무엇을 못 했는지(`{name}`)에 까닭(`{reason}`)을 잇는다. */
export const AGENT_TEAM_MEMORY_GRANT_WRITE_ERROR_LEAD_KEYS = {
  grant: "memoryGrantsAdmin.error.grantFailed",
  revoke: "memoryGrantsAdmin.error.revokeFailed",
} as const satisfies Record<"grant" | "revoke", MessageKey>;

/**
 * 쓰기 실패의 뒤 문장(까닭). 일반 실패(`failed`)는 앞 문장이 이미 「못 했어요」를 말하므로
 * 「다시 시도」 안내만 잇고, 나머지는 기존 닫힌 까닭 문장을 그대로 쓴다.
 */
/**
 * 목록을 못 불러왔을 때의 뒤 문장(까닭). 앞 문장 `memoryGrantsAdmin.error.loadFailed`가 무엇을 못 했는지 말하므로
 * 일반 실패(`failed`)는 「다시 시도」 안내만 잇는다(이웃 「기억 설정을 불러오지 못했어요. …」와 같은 꼴).
 */
export function agentTeamMemoryLoadErrorReasonKey(
  kind: AgentTeamMemoryGrantErrorKind
): PlainMessageKey {
  return kind === "failed"
    ? "memoryGrantsAdmin.error.retryLater"
    : AGENT_TEAM_MEMORY_GRANT_ERROR_KEYS[kind];
}

export function agentTeamMemoryWriteErrorReasonKey(error: unknown): PlainMessageKey {
  const kind = classifyAgentTeamMemoryGrantError(error);
  return kind === "failed"
    ? "memoryGrantsAdmin.error.retryLater"
    : AGENT_TEAM_MEMORY_GRANT_ERROR_KEYS[kind];
}

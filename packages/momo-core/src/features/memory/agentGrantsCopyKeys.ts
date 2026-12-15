import type { PlainMessageKey } from "../../i18n/keys";
import type { MessageKey } from "../../i18n/generated/messages";
import {
  agentClassificationDisplay,
  agentExecutionSide,
  classifyAgentTeamMemoryGrantError,
  type AgentTeamMemoryCallableBy,
  type AgentTeamMemoryClassificationDisplay,
  type AgentTeamMemoryExecutionPlace,
  type AgentTeamMemoryExecutionSide,
  type AgentTeamMemoryGrant,
  type AgentTeamMemoryGrantErrorKind,
  type AgentTeamMemoryGrantState,
  type AgentTeamMemoryModelLicenseOwner,
} from "./agentGrantsModel";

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

export const AGENT_TEAM_MEMORY_CALLABLE_EXTRA_KEYS = {
  everyoneCalls: "memoryGrants.callable.everyoneCalls",
} as const satisfies Record<string, PlainMessageKey>;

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

/**
 * Lead sentence naming WHAT could not be done (turn on / revoke). Rendered as its own line above the
 * reason from `AGENT_TEAM_MEMORY_GRANT_ERROR_KEYS` — two separate sentences, never concatenated (#7411).
 */
export const AGENT_TEAM_MEMORY_GRANT_FAILURE_KEYS = {
  grant: "memoryGrants.error.grantFailed",
  revoke: "memoryGrants.error.revokeFailed",
} as const satisfies Record<string, PlainMessageKey>;

export const AGENT_TEAM_MEMORY_GRANT_ACTION_KEYS = {
  grant: "memoryGrants.action.grant",
  revoke: "memoryGrants.action.revoke",
  ownerTurnOff: "memoryGrants.action.ownerTurnOff",
  ownerResume: "memoryGrants.action.ownerResume",
} as const satisfies Record<string, PlainMessageKey>;

export const AGENT_TEAM_MEMORY_GRANT_NOTICE_KEYS = {
  sender: "memoryGrants.notice.sender",
  source: "memoryGrants.notice.source",
  rolloutPreview: "memoryGrants.notice.rolloutPreview",
  teammateCallPreview: "memoryGrants.notice.teammateCallPreview",
} as const satisfies Record<string, PlainMessageKey>;

export const AGENT_TEAM_MEMORY_GRANT_FIELD_KEYS = {
  owner: "memoryGrants.field.owner",
  place: "memoryGrants.field.place",
  destination: "memoryGrants.field.destination",
  model: "memoryGrants.field.model",
  callableBy: "memoryGrants.field.callableBy",
} as const satisfies Record<string, PlainMessageKey>;

export const AGENT_TEAM_MEMORY_GRANT_CONFIRM_KEYS = {
  closeLabel: "memoryGrants.confirm.closeLabel",
  leadInside: "memoryGrants.confirm.leadInside",
  leadOutside: "memoryGrants.confirm.leadOutside",
  personalOwnerOnlyNow: "memoryGrants.confirm.personalOwnerOnlyNow",
  personalNoLeakToOwner: "memoryGrants.confirm.personalNoLeakToOwner",
  personalAdminAlert: "memoryGrants.confirm.personalAdminAlert",
  outsideOwnerOnly: "memoryGrants.confirm.outsideOwnerOnly",
  outsideOwnerOnlyLater: "memoryGrants.confirm.outsideOwnerOnlyLater",
  outsideTeamAnyCaller: "memoryGrants.confirm.outsideTeamAnyCaller",
  outsideUnclassified: "memoryGrants.confirm.outsideUnclassified",
  submit: "memoryGrants.confirm.submit",
  submitting: "memoryGrants.confirm.submitting",
  cancel: "memoryGrants.confirm.cancel",
} as const satisfies Record<string, PlainMessageKey>;

/**
 * The one confirm-sheet sentence that takes a value (`{name}`: the owner's display name), so it stays out of
 * the plain-key table above. Used for a personal agent that runs on its owner's computer.
 */
export const AGENT_TEAM_MEMORY_GRANT_CONFIRM_LOCAL_MACHINE_LEAD_KEY =
  "memoryGrants.confirm.leadOutsideLocalMachine" as const satisfies MessageKey;

export const AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS = {
  title: "memoryGrants.screen.title",
  lead: "memoryGrants.screen.lead",
  loading: "memoryGrants.screen.loading",
  empty: "memoryGrants.screen.empty",
  emptyDetail: "memoryGrants.screen.emptyDetail",
  loadError: "memoryGrants.screen.loadError",
  retry: "memoryGrants.screen.retry",
  offline: "memoryGrants.screen.offline",
  offNoMemory: "memoryGrants.screen.offNoMemory",
  onReadsSummary: "memoryGrants.screen.onReadsSummary",
  teammateCallNotice: "memoryGrants.screen.teammateCallNotice",
  ownerTitle: "memoryGrants.screen.ownerTitle",
  ownerLead: "memoryGrants.screen.ownerLead",
  notProvided: "memoryGrants.screen.notProvided",
  phoneCloseLabel: "memoryGrants.screen.phoneCloseLabel",
  phoneDesktopOnlyNote: "memoryGrants.screen.phoneDesktopOnlyNote",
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

/**
 * Three-way UI label key shared by web and phone:
 * inside-server places collapse to "서버 안", while outside-server places keep
 * "주인 컴퓨터" vs "외부 연결".
 */
export function agentTeamMemoryExecutionPlaceSummaryKey(
  place: AgentTeamMemoryExecutionPlace
): PlainMessageKey {
  switch (place) {
    case "same_server":
    case "shared_runner":
    case "dedicated_runner":
      return AGENT_TEAM_MEMORY_EXECUTION_SIDE_KEYS.inside_server;
    case "local_machine":
      return AGENT_TEAM_MEMORY_EXECUTION_PLACE_KEYS.local_machine;
    case "external_connection":
      return AGENT_TEAM_MEMORY_EXECUTION_PLACE_KEYS.external_connection;
  }
}

export function agentTeamMemoryModelLicenseOwnerKey(
  owner: AgentTeamMemoryModelLicenseOwner
): PlainMessageKey {
  return AGENT_TEAM_MEMORY_MODEL_LICENSE_OWNER_KEYS[owner];
}

export function agentTeamMemoryCallableByKey(
  callableBy: AgentTeamMemoryCallableBy
): PlainMessageKey {
  return AGENT_TEAM_MEMORY_CALLABLE_BY_KEYS[callableBy];
}

export function agentTeamMemoryGrantErrorKey(error: unknown): PlainMessageKey {
  return AGENT_TEAM_MEMORY_GRANT_ERROR_KEYS[classifyAgentTeamMemoryGrantError(error)];
}

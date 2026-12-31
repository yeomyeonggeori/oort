import type { MessageService } from "../../i18n/types";
import { ApiError } from "../../lib/api";
import type { Directory } from "../workspace/directory";
import type { MemoryOperatorSwitches } from "./model";
import {
  agentExecutionSide, classifyAgentTeamMemoryGrantError,
  type AgentGrantList, type AgentTeamMemoryGrant,
} from "./agentGrantsModel";
import { AGENT_TEAM_MEMORY_GRANT_ERROR_KEYS, agentTeamMemoryOutsideNoticeKind } from "./agentGrantsCopyKeys";
import {
  askAgentDefaultLater, grantAgentTeamMemory, revokeAgentTeamMemory, setAgentDefault,
  type AgentDefaultPlace,
} from "./agentGrantsApi";

type Format = MessageService["formatMessage"];
export type GrantChange =
  | { kind: "agent"; id: string; on: boolean }
  | { kind: "default"; seq: number; on: boolean; place: AgentDefaultPlace };

export type AskAction = { kind: "enable" } | { kind: "later" } | { kind: "undo"; seq: number };

export async function answerAgentAsk(ws: string, action: AskAction) {
  if (action.kind === "later") return askAgentDefaultLater(ws);
  if (action.kind === "undo") return setAgentDefault(ws, "one_by_one", action.seq, "one_time_ask");
  return setAgentDefault(ws, "all_on", 0, "one_time_ask");
}

export async function saveGrantChange(ws: string, change: GrantChange) {
  if (change.kind === "agent") {
    return change.on ? grantAgentTeamMemory(ws, change.id) : revokeAgentTeamMemory(ws, change.id);
  }
  return setAgentDefault(ws, change.on ? "all_on" : "all_off", change.seq, change.place);
}

export function isGrantConflict(error: unknown) {
  return error instanceof ApiError && error.status === 409;
}

export function grantFailureKey(error: unknown) {
  if (isGrantConflict(error)) return "memoryGrantsAdmin.page.conflict";
  const reason = classifyAgentTeamMemoryGrantError(error);
  return reason === "failed" ? "memoryGrantsAdmin.page.failed" : AGENT_TEAM_MEMORY_GRANT_ERROR_KEYS[reason];
}

export function askFaces(directory: Directory) {
  return [...directory.byId.values()].filter(m => m.kind === "agent" && m.status === "active").slice(0, 3);
}

export function replaceListedGrant(list: AgentGrantList | undefined, grant: AgentTeamMemoryGrant) {
  return list && { ...list, agents: list.agents.map(row => row.agentId === grant.agentId ? grant : row) };
}

export interface GrantRow {
  id: string;
  title: string;
  detail?: string;
  checked: boolean;
  locked: boolean;
}

function destination(provider: string | undefined, format: Format) {
  const names: Record<string, string> = {
    "openai-codex": "ChatGPT", chatgpt: "ChatGPT", openai: "OpenAI",
    anthropic: "Anthropic", google: "Google", gemini: "Gemini", claude: "Claude",
  };
  const key = provider?.toLowerCase();
  return key && Object.hasOwn(names, key)
    ? format("memoryGrantsAdmin.page.destination", { name: names[key] })
    : format("memoryGrantsAdmin.page.outside");
}

function keptOff(g: AgentTeamMemoryGrant) {
  return g.reason === "admin_off" || g.reason === "owner_off" || g.ownerOptedOut || g.grantState === "revoked";
}

function exceptLabel(list: AgentGrantList, format: Format) {
  const off = list.agents.filter(keptOff);
  const count = list.agentDefault?.keptOffCount ?? off.length;
  if (!count) return undefined;
  const name = off[0]?.displayName;
  if (!name) return format("memoryGrantsAdmin.page.count", { count: String(count) });
  return count === 1
    ? format("memoryGrantsAdmin.page.except", { name })
    : format("memoryGrantsAdmin.page.more", { name, count: String(count - 1) });
}

function editable(g: AgentTeamMemoryGrant, legacy: boolean) {
  if (g.ownerOptedOut || g.grantState === "owner_opted_out" || g.status !== "active") return false;
  switch (g.reason) {
    case undefined: return legacy;
    case "direct_grant":
    case "workspace_default":
    case "workspace_default_owner_calls":
    case "admin_off":
    case "needs_grant":
    case "grant_site_changed":
    case "confidential_channel": return true;
    default: return false;
  }
}

export function grantPage(
  list: AgentGrantList, switches: MemoryOperatorSwitches | undefined, format: Format,
  pending?: GrantChange
) {
  const defaults = list.agentDefault;
  const inside: GrantRow[] = [];
  const outside: GrantRow[] = [];
  const confidential = list.agents.some(g => g.reason === "confidential_channel");
  const all = defaults && !confidential ? {
    id: "all",
    title: format("memoryGrantsAdmin.page.all"),
    checked: defaults.operatorEnabled && (pending?.kind === "default" ? pending.on : defaults.defaultOn === true),
    locked: !defaults.operatorEnabled,
    detail: defaults.operatorEnabled ? exceptLabel(list, format) : format("memoryGrantsAdmin.page.blocked"),
    seq: defaults.seq,
  } : undefined;

  for (const g of list.agents) {
    const away = agentExecutionSide(g.executionPlace) === "outside_server";
    const blocked = away && (switches?.offServerDeliveryEnabled !== true ||
      agentTeamMemoryOutsideNoticeKind(g) === "unconfirmed_external");
    const locked = blocked || !editable(g, !defaults);
    let checked = !locked && g.canReadTeamMemory;
    if (!locked && pending?.kind === "agent" && pending.id === g.agentId) checked = pending.on;
    if (!locked && pending?.kind === "default") {
      if (!pending.on) checked = false;
      else if (!away && g.defaultEligible && !keptOff(g)) checked = true;
    }
    (away ? outside : inside).push({
      id: g.agentId, title: g.displayName, checked, locked,
      detail: blocked ? format("memoryGrantsAdmin.page.blocked")
        : away && !locked ? destination(g.modelProvider, format) : undefined,
    });
  }
  return { inside, outside, all, confidential };
}

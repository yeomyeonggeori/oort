import type { LocaleService } from "../../i18n/context";
import type { PlainMessageKey } from "../../i18n/keys";
import { ApiError, uuidEq, type Message, type RosterMember } from "../../lib/api";
import { arrayField, bool, num, record, str } from "../../lib/wire";
import { agentInviteJosa } from "../hostedAgents/agentInvite";
import { memberFor, type Directory } from "../workspace/directory";
import { resolveApprovalStatus, type ApprovalStatus } from "./agentCardModel";

// =============================================================================
// 1:1과 여럿의 대화에 에이전트를 부르는 요청 (ADR-0217, #8126). 상자를 만들지 않고, 사람이 들어오고 나갈 때의 줄과 같은 자리(대화 가운데)에
// 작은 줄로 선다. 웹 · 맥 · 폰 · 인박스가 이 판정과 이 글을 함께 읽는다.
//
// 서버는 허락할 사람마다 카드를 한 장 남긴다. 한 부름의 카드들은 여기서 한 줄로 접고, 글 없이 불렀다는 줄과 그 부름으로 들어왔다는 줄도 같은 말이라 함께
// 접는다.
// =============================================================================

export const AGENT_CALL_ACTION = "dm.agent.admit";

type FormatMessage = LocaleService["formatMessage"];

export interface AgentCallCard {
  messageId: string;
  approvalId: string | null;
  status: ApprovalStatus;
  expiresAtMs?: number;
  /** 이 카드에 답할 사람. */
  targetMemberId?: string;
}

export interface AgentCall {
  /** 한 부름의 열쇠. */
  key: string;
  channelId: string;
  /** 허락을 기다리며 붙들어 둔 실행. 이 줄이 대신 말하므로 화면은 따로 세우지 않는다. */
  runId?: string;
  /** 「다시 요청」이 부를 요청. 그 길이 없는 옛 서버의 카드에는 없다. */
  admissionId?: string;
  requestedBy?: string;
  agentMemberId?: string;
  /** 명부에 없을 때 부를 이름(서버가 카드에 적은 것). */
  agentText?: string;
  cards: readonly AgentCallCard[];
  /** 이 부름으로 들어왔다는 줄이 대화에 있다. */
  joined: boolean;
  /** 글 없이 부른 요청인가(들어온 뒤의 글만 본다). */
  noMessage?: boolean;
}

interface ParsedCard extends AgentCallCard {
  key: string;
  channelId: string;
  runId?: string;
  admissionId?: string;
  superseded: boolean;
  requestedBy?: string;
  /** 서버가 카드에 적은 부른 사람. 글쓴이로 짐작한 것이 아니다. */
  callerOnCard?: string;
  agentMemberId?: string;
  agentText?: string;
  agentHandle?: string;
  noMessage?: boolean;
}

const STATUSES: ReadonlySet<string> = new Set(["pending", "approved", "rejected", "expired", "cancelled"]);

function parseCard(message: Message): ParsedCard | null {
  if (message.type !== "approval_request" || message.state === "deleted") return null;
  const { props } = message;
  const action = record(record(props)?.["action"]);
  if (str(action, "id") !== AGENT_CALL_ACTION) return null;
  const status = str(props, "approval_status") ?? str(props, "status") ?? "pending";
  const admissionId = str(props, "dm_admission_id");
  // 옛 서버의 카드에는 에이전트의 id가 없고 첫 줄에 「이름 (@핸들)」만 있다.
  const row = str(arrayField(action, "rows")?.[0], "value") ?? "";
  const named = /^(.*?)\s*\(@([^)]+)\)\s*$/.exec(row);
  const noMessage =
    bool(props, "admission_only") === true ||
    bool(props, "with_message") === false ||
    str(props, "mode") === "pre_admission";
  return {
    messageId: message.id,
    approvalId: str(props, "approval_id") ?? null,
    status: (STATUSES.has(status) ? status : "pending") as ApprovalStatus,
    expiresAtMs: num(props, "expires_at_ms"),
    targetMemberId: str(props, "target_member_id") ?? str(action, "target_member_id"),
    key: (admissionId ?? str(props, "run_id") ?? message.id).toLowerCase(),
    channelId: message.channelId,
    runId: str(props, "run_id"),
    admissionId,
    superseded: str(props, "superseded_by") !== undefined,
    requestedBy: str(props, "requested_by") ?? message.authorMemberId,
    callerOnCard: str(props, "requested_by"),
    agentMemberId: str(props, "agent_member_id"),
    agentText: (named?.[1] ?? row).trim() || undefined,
    agentHandle: named?.[2],
    ...(noMessage ? { noMessage: true } : {}),
  };
}

/** 에이전트를 부르는 요청 카드인가. 이 글은 말풍선도 상자도 아니라 가운데의 줄로 그린다. */
export function isAgentCallMessage(message: Pick<Message, "type" | "props" | "state">): boolean {
  return parseCard(message as Message) !== null;
}

/** 에이전트 부르기 카드의 대기 run id(소문자). 입력창 위 레일이 같은 요청을 중복 표시하지 않도록 거른다. */
export function agentCallRunId(message: Pick<Message, "type" | "props" | "state">): string | null {
  const parsed = parseCard(message as Message);
  return parsed?.runId ? parsed.runId.toLowerCase() : null;
}

interface Invited {
  messageId: string;
  agentMemberId: string;
  actorMemberId?: string;
}

/** 글 없이 부른 요청 직전에 서버가 남긴 `agent_invited` 시스템 줄인가. */
function invitedTrigger(message: Message): Invited | undefined {
  if (message.type !== "system" || message.state === "deleted") return undefined;
  if (str(message.props, "kind") !== "agent_invited") return undefined;
  const agentMemberId = str(message.props, "agent_member_id");
  if (agentMemberId === undefined) return undefined;
  return { messageId: message.id, agentMemberId, actorMemberId: str(message.props, "actor_member_id") ?? message.authorMemberId };
}

/** 이 부름으로 들어왔다는 서버의 줄이면 들어온 에이전트의 id. */
function joinedAgent(message: Message): string | undefined {
  if (message.type !== "system" || message.state === "deleted") return undefined;
  if (str(message.props, "kind") !== "dm_agent_membership" || str(message.props, "event") !== "joined") return undefined;
  return str(message.props, "agent_member_id");
}

type Row = { kind: string; message?: Message; hidden?: { open: boolean } };

/** 접힌 목록과, 남은 줄의 글 id(소문자)로 찾는 부름. 카드가 없으면 받은 배열을 그대로 돌려준다. */
export interface FoldedAgentCalls<T> {
  items: T[];
  calls: ReadonlyMap<string, AgentCall>;
}

const NO_CALLS: ReadonlyMap<string, AgentCall> = new Map();

/**
 * 한 부름의 카드들을 한 줄로 접는다. 남는 줄은 **보는 사람이 답할 카드**이고(인박스와 알림이 그 글로 데려온다), 답할 카드가 없으면 첫 장이다.
 * 다시 요청해서 새 부름이 선 지난 부름은 통째로 뺀다. 가린 글(신고 · 차단)은 건드리지 않는다.
 *
 * 들어왔다는 줄은 하나씩 짝짓는다: 내보낸 뒤 다시 들어온 줄까지 지우지 않게, 바로 앞의 같은 에이전트 부름 하나만 가져간다. 카드가 아직 안 읽힌
 * 옛 글이면 짝이 없으니 들어왔다는 줄이 그대로 선다.
 *
 * 글 없이 불렀다는 줄은 뒤에 오는 카드와 짝짓고, 그 카드의 줄이 대신 말한다. 다시 요청해서 빠진 카드(`superseded_by`)도 짝이다: 처음 줄은 위에
 * 남아 있고, 부름은 새 줄이 말한다. 부른 사람을 적지 않은 옛 카드는 아무 줄도 가져가지 않는다.
 */
export function foldAgentCalls<T extends Row>(items: T[], directory: Directory, viewerId: string | undefined): FoldedAgentCalls<T> {
  const groups = new Map<string, { cards: ParsedCard[]; joined: boolean; noMessage: boolean }>();
  const drop = new Set<string>();
  /** 아직 짝이 없는 부름, 가장 가까운 것이 앞이다. */
  const open: { cards: ParsedCard[]; joined: boolean; noMessage: boolean }[] = [];
  /** 글 없이 부르기 직전에 서버가 쓴 `agent_invited` 시스템 줄(아직 부름 카드와 짝짓지 않은 것). */
  const invited: Invited[] = [];
  const invitedFor = (card: ParsedCard): number => {
    const agentId = agentOf(card, directory)?.id ?? card.agentMemberId;
    if (agentId === undefined) return -1;
    return invited.findIndex(
      (entry) =>
        uuidEq(entry.agentMemberId, agentId) &&
        (entry.actorMemberId === undefined || card.requestedBy === undefined || uuidEq(entry.actorMemberId, card.requestedBy))
    );
  };
  /** 그 줄은 카드의 줄이 대신 말한다. */
  const saidBy = (card: ParsedCard, line: Invited | undefined) => {
    if (line !== undefined && card.callerOnCard !== undefined) drop.add(line.messageId);
  };
  for (const item of items) {
    if (item.message === undefined || item.kind !== "message" || item.hidden?.open === false) continue;
    const inv = invitedTrigger(item.message);
    if (inv !== undefined) {
      invited.unshift(inv);
      continue;
    }
    const card = parseCard(item.message);
    if (card !== null) {
      if (card.superseded) {
        // 줄은 접되 짝은 새 카드에게 남겨 둔다: 새 줄도 글 없이 부른 요청이라고 말해야 한다.
        saidBy(card, invited[invitedFor(card)]);
        drop.add(card.messageId);
        continue;
      }
      let group = groups.get(card.key);
      if (group === undefined) {
        const matched = invitedFor(card);
        if (matched >= 0) saidBy(card, invited.splice(matched, 1)[0]);
        group = { cards: [], joined: false, noMessage: card.noMessage === true || matched >= 0 };
        groups.set(card.key, group);
        open.unshift(group);
      } else if (card.noMessage === true) {
        group.noMessage = true;
      }
      group.cards.push(card);
      continue;
    }
    const agent = joinedAgent(item.message);
    if (agent === undefined) continue;
    const pair = open.findIndex((group) => {
      const first = group.cards[0]!;
      return uuidEq(agentOf(first, directory)?.id ?? first.agentMemberId, agent) && group.cards.every(({ status }) => status === "pending" || status === "approved");
    });
    if (pair < 0) continue;
    open.splice(pair, 1)[0]!.joined = true;
    drop.add(item.message.id);
  }
  if (groups.size === 0 && drop.size === 0) return { items, calls: NO_CALLS };

  const calls = new Map<string, AgentCall>();
  for (const [key, { cards, joined, noMessage }] of groups) {
    const shown = cards.find((card) => uuidEq(card.targetMemberId, viewerId)) ?? cards[0]!;
    for (const card of cards) if (card !== shown) drop.add(card.messageId);
    calls.set(shown.messageId.toLowerCase(), {
      key, cards, joined,
      ...(noMessage ? { noMessage: true } : {}),
      channelId: shown.channelId,
      runId: shown.runId,
      admissionId: shown.admissionId,
      requestedBy: shown.requestedBy,
      agentMemberId: agentOf(shown, directory)?.id ?? shown.agentMemberId,
      agentText: shown.agentText,
    });
  }
  return { items: items.filter((item) => item.message === undefined || !drop.has(item.message.id)), calls };
}

function agentOf(card: Pick<ParsedCard, "agentMemberId" | "agentHandle">, directory: Directory): RosterMember | null {
  if (card.agentMemberId !== undefined) return memberFor(directory, card.agentMemberId);
  const handle = card.agentHandle?.toLowerCase();
  return handle === undefined ? null : (directory.members.find((member) => member.kind === "agent" && member.handle.toLowerCase() === handle) ?? null);
}

// ---- 줄이 말하는 것 -----------------------------------------------------------

export type AgentCallState = "waiting" | "asking" | "joined" | "rejected" | "expired" | "cancelled";

export interface AgentCallView {
  state: AgentCallState;
  agent: RosterMember | null;
  agentName: string;
  /** 줄의 글. 에이전트의 이름만 진하다. */
  text: readonly { text: string; strong: boolean }[];
  /** 허락할 사람에게만: 무엇을 보게 되는지 한 줄. */
  scope?: string;
  /** 허락할 사람에게만: 두 단추가 무엇을 정하는지(보이지 않는 이름). */
  question?: string;
  /** 허락할 사람에게만: 그 사람의 승인. */
  approvalId?: string;
  /** 부른 사람에게만, 만료됐을 때만: 다시 요청할 부름. */
  again?: string;
}

// 이름의 앞뒤에 두었다가 가를 때 쓰는 보이지 않는 글자. 이름이 다른 이름의 일부여도 헷갈리지 않는다.
const OPEN = "\u2068";
const CLOSE = "\u2069";

/** 한 부름이 지금 어떤가. 서버가 적은 카드들의 상태를 이 차례로 본다: 거부 · 만료 · 거둠 · 기다림 · 들어옴. */
function stateOf(call: AgentCall, statusOf: (card: AgentCallCard) => ApprovalStatus, nowMs: number): Exclude<AgentCallState, "asking"> {
  const statuses = call.cards.map(statusOf);
  if (statuses.includes("rejected")) return "rejected";
  if (statuses.includes("expired")) return "expired";
  // 카드가 옛 모습으로 남아 있어도 들어왔다는 줄이 있으면 들어온 것이다.
  if (call.joined) return "joined";
  if (statuses.includes("cancelled")) return "cancelled";
  const late = call.cards.some((card, i) => statuses[i] === "pending" && card.expiresAtMs !== undefined && card.expiresAtMs <= nowMs);
  if (late) return "expired";
  return statuses.includes("pending") ? "waiting" : "joined";
}

export function agentCallView(
  call: AgentCall,
  input: {
    formatMessage: FormatMessage;
    directory: Directory;
    viewerId: string | undefined;
    nowMs: number;
    /** 이 화면에서 이미 낸 결정. 서버가 카드를 고쳐 주기 전에도 줄이 옛말을 하지 않는다. */
    decided?: (approvalId: string) => ApprovalStatus | undefined;
  }
): AgentCallView {
  const { formatMessage, directory, viewerId, nowMs } = input;
  const statusOf = (card: AgentCallCard) =>
    resolveApprovalStatus((card.approvalId === null ? undefined : input.decided?.(card.approvalId)) ?? null, card.status);
  const nameOf = (id: string | undefined) => memberFor(directory, id)?.displayName.trim() || undefined;

  const agent = memberFor(directory, call.agentMemberId);
  const agentName = agent?.displayName.trim() || call.agentText || formatMessage("timeline.agentCall.someAgent");
  const named = { agent: `${OPEN}${agentName}${CLOSE}`, josa: agentInviteJosa(agentName) };
  const mine = uuidEq(call.requestedBy, viewerId);
  const pending = call.cards.filter((card) => statusOf(card) === "pending");
  const own = pending.find((card) => card.approvalId !== null && uuidEq(card.targetMemberId, viewerId));
  const live = stateOf(call, statusOf, nowMs);
  const state: AgentCallState = live === "waiting" && own !== undefined && !mine ? "asking" : live;

  const say = (): string => {
    switch (state) {
      case "asking": {
        const name = nameOf(call.requestedBy);
        return formatMessage("timeline.agentCall.asking", { ...named, who: name ? "one" : "other", name: name ?? "" });
      }
      case "waiting": {
        const names = pending.map((card) => nameOf(card.targetMemberId));
        const name = names.find((known) => known !== undefined);
        return formatMessage("timeline.agentCall.waiting", {
          ...named,
          by: mine ? "me" : "other",
          who: name === undefined ? "other" : pending.length > 1 ? "more" : "one",
          name: name ?? "",
          count: pending.length - 1,
        });
      }
      case "joined":
        return formatMessage("timeline.systemLine.agentJoined", named);
      case "rejected": {
        const by = call.cards.find((card) => statusOf(card) === "rejected")?.targetMemberId;
        const name = nameOf(by);
        return formatMessage("timeline.agentCall.rejected", { agent: named.agent, who: uuidEq(by, viewerId) ? "me" : name ? "one" : "other", name: name ?? "" });
      }
      case "expired":
        return formatMessage("timeline.agentCall.expired", { agent: named.agent, by: mine ? "me" : "other" });
      case "cancelled":
        return formatMessage("timeline.agentCall.cancelled", named);
    }
  };
  const text = say()
    .split(CLOSE)
    .flatMap((part) => {
      const [plain = "", strong = ""] = part.split(OPEN);
      return [{ text: plain, strong: false }, { text: strong, strong: true }];
    })
    .filter((part) => part.text !== "");

  return {
    state, agent, agentName, text,
    ...(state === "asking"
      ? {
          scope: formatMessage(call.noMessage === true ? "timeline.agentCall.scopeAfterOnly" : "timeline.agentCall.scope"),
          question: formatMessage("timeline.agentCall.question", { agent: agentName, josa: agentInviteJosa(agentName) }),
          approvalId: own!.approvalId!,
        }
      : {}),
    ...(state === "expired" && mine && call.admissionId !== undefined ? { again: call.admissionId } : {}),
  };
}

/**
 * 다른 사람의 부르기 요청이 기다리는 사이 `@`로 부른 글 아래에 보낸 사람에게만 서는 한 줄.
 * 서버의 `notDeliveredTo` 칸이 없거나(옛 서버) `awaiting_consent`가 없으면 `null`이다.
 */
export function notDeliveredNoticeKey(
  message: Pick<Message, "notDeliveredTo" | "authorMemberId">,
  viewerId: string | undefined
): PlainMessageKey | null {
  if (viewerId === undefined || !uuidEq(message.authorMemberId, viewerId)) return null;
  if (message.notDeliveredTo?.some((entry) => entry.reason === "awaiting_consent") !== true) return null;
  return "timeline.agentCall.notDeliveredAwaitingConsent";
}

/** 보는 사람의 답을 기다리는 부름의 글. 대화를 열면 이 줄까지 간다. 여럿이면 가장 새 것이다. */
function agentCallAskingMe(calls: ReadonlyMap<string, AgentCall>, viewerId: string | undefined, nowMs: number): string | undefined {
  let found: string | undefined;
  for (const [messageId, call] of calls) {
    if (stateOf(call, ({ status }) => status, nowMs) !== "waiting") continue;
    if (call.cards.some((card) => card.status === "pending" && uuidEq(card.targetMemberId, viewerId))) found = messageId;
  }
  return found;
}

/** 바닥에서 이만큼 안에 있는 줄은 바닥을 열어도 보인다. */
const NEAR_BOTTOM_ROWS = 4;

/** 내 답을 기다리는 부름이 다른 글에 밀려 올라가 있으면 그 글. 바닥 가까이 있으면 없다: 대화는 늘 하던 대로 바닥에서 열린다. */
export function agentCallAbove(rows: readonly Row[], calls: ReadonlyMap<string, AgentCall>, viewerId: string | undefined, nowMs: number): Message | undefined {
  const messageId = agentCallAskingMe(calls, viewerId, nowMs);
  if (messageId === undefined) return undefined;
  const index = rows.findIndex((row) => row.message?.id.toLowerCase() === messageId);
  return index >= 0 && rows.length - 1 - index > NEAR_BOTTOM_ROWS ? rows[index]!.message : undefined;
}

/** 가장 이른 만료 시각. 화면의 시계가 이때까지만 돈다. */
export function agentCallDeadline(call: AgentCall): number | undefined {
  const times = call.cards.flatMap(({ status, expiresAtMs }) => (status === "pending" && expiresAtMs !== undefined ? [expiresAtMs] : []));
  return times.length === 0 ? undefined : Math.min(...times);
}

/**
 * 「다시 요청」이 안 됐을 때 할 말. 이미 새 요청이 섰거나 그 사이 답이 왔으면 잘못된 것이 없으므로 `null`이다: 새 줄이 곧 말한다.
 */
export function agentCallAgainFailure(error: unknown, formatMessage: FormatMessage): string | null {
  const reasons: Readonly<Record<string, string>> = {
    dm_agent_request_limit: "limit",
    dm_agent_request_declined: "declined",
    dm_agent_call_deleted: "deleted",
    dm_agent_room_full: "full",
    dm_agent_not_callable: "agent",
    dm_agent_nobody_to_ask: "room",
    dm_unavailable: "room",
  };
  const code = error instanceof ApiError ? error.code : undefined;
  if (code === "dm_agent_request_waiting" || code === "dm_agent_request_not_expired") return null;
  return formatMessage("timeline.agentCall.againFailed", { reason: (code && reasons[code]) || "other" });
}

import type { MembershipRole, RosterMember } from "../../lib/api";
import type { PlainMessageKey } from "../../i18n/keys";
import { dmCallableAgent } from "../agents/dmAdmission";
import { isPersonalAgent } from "../agents/hubModel";
import { canCreateChannelNow } from "../channels/model";
import { isDefaultIdentity } from "../workspace/avatar";
import { idKey } from "../workspace/directory";

// =============================================================================
// 바로 시키기 (#8125). 이름을 치면 가고, 문장을 치면 메인 에이전트가 한다.
//
// 여기에는 판정만 있다: 친 말이 시키는 말인가, 누구에게 가나, 무엇을 권하나. 보내는 길은 새로 만들지 않는다 —
// 메인 에이전트와의 1:1 대화에 보통 메시지로 가고, 할 수 있는 일과 확인은 그 대화의 규칙 그대로다(ADR-0186 · ADR-0201).
// =============================================================================

/** 부탁 · 물음으로 끝나는 말. 「공지」 「보고」 「필요」처럼 이름으로 끝날 수 있는 한 글자 어미(지 · 고 · 요 · 해)는 넣지 않는다. */
const KOREAN_ASK =
  /(줘요?|주세요|주십시오|줄래요?|줄 수 있어요?|해라|하자|합시다|할래요?|하세요|할까요?|될까요?|까요|나요|인가요|습니까|부탁해요?|부탁합니다|부탁드려요|부탁드립니다|알려 ?주[^\s]*|있어요?|뭐야|뭐예요|어때요?|싶어요?)$/;

const ENGLISH_ASK =
  /^(please|can|could|would|will|help|create|make|add|invite|connect|set|change|turn|find|show|tell|summari[sz]e|write|list|give|what|what's|who|how|when|where|why|which|is|are|do|does|did)\s+\S+/i;

/** 이만큼 길면 이름이 아니다. */
const SENTENCE_WORDS = 5;

/** 친 말이 이름 · 찾는 말이 아니라 시키는 말인가. ↵가 메시지를 보내게 되는 판정이라 모르겠으면 거짓이다. */
export function looksLikeAsk(text: string): boolean {
  const line = text.trim().replace(/[.!~…\s]+$/u, "");
  if (line === "") return false;
  if (/[?？]$/u.test(line)) return true;
  if (KOREAN_ASK.test(line)) return true;
  if (ENGLISH_ASK.test(line)) return true;
  return line.split(/\s+/u).length >= SENTENCE_WORDS;
}

/**
 * 시킬 수 있는 상대. 1:1에 쓰기만 하면 답하는 팀 에이전트다. 개인 에이전트는 주인의 기기가 서명해야 부를 수 있어(ADR-0198)
 * 이 칸에 넣지 않는다. 기본 신원(코메토)이 늘 맨 앞이다.
 */
export function askableAgents(members: readonly RosterMember[], selfMemberId: string): RosterMember[] {
  const agents = members.filter(
    (member) =>
      (isDefaultIdentity(member) ? member.asleep !== true : !isPersonalAgent(member)) &&
      dmCallableAgent(member, selfMemberId)
  );
  return [...agents.filter(isDefaultIdentity), ...agents.filter((member) => !isDefaultIdentity(member))];
}

export type AskTarget =
  /** 보내면 답한다. `options`는 고를 수 있는 상대 모두(이 상대 포함). */
  | { readonly kind: "ready"; readonly agent: RosterMember; readonly options: readonly RosterMember[] }
  /** 기본 신원은 있는데 지금은 일을 못 한다: 쓸 수 있는 AI가 없거나(asleep) 일시정지했다(paused). 다른 상대도 없다. */
  | { readonly kind: "resting"; readonly agent: RosterMember; readonly reason: "asleep" | "paused" }
  /** 시킬 상대가 아무도 없다. */
  | { readonly kind: "none" };

/** 누구에게 가나: 이 기기에서 고른 상대 → 기본 신원 → 남은 팀 에이전트. */
export function askTarget(
  members: readonly RosterMember[],
  selfMemberId: string,
  chosenId: string | null
): AskTarget {
  const options = askableAgents(members, selfMemberId);
  const chosen = chosenId === null ? undefined : options.find((agent) => idKey(agent.id) === idKey(chosenId));
  const agent = chosen ?? options[0];
  if (agent !== undefined) return { kind: "ready", agent, options };
  const resting = members.find((member) => isDefaultIdentity(member) && member.status === "active");
  if (resting === undefined) return { kind: "none" };
  return { kind: "resting", agent: resting, reason: resting.paused === true ? "paused" : "asleep" };
}

/** 고르는 자리에 서지만 지금은 시킬 수 없는 까닭. 명부가 아는 만큼만이다: 연결이 끊겼는지는 1:1이 있어야 안다. */
export type AskRest = "paused" | "asleep" | "unavailable";

export interface AskSeat {
  readonly agent: RosterMember;
  /** `null` 이면 시킬 수 있다. */
  readonly rest: AskRest | null;
}

/**
 * 고르는 자리에 서는 에이전트. 시킬 수 있는 상대(`askableAgents`)에 **쉬지만 않으면 내가 시킬 수 있는** 에이전트를 까닭과 함께 더한다.
 * 나는 부를 수 없는 에이전트(주인만 부르는 것 · 개인 에이전트)는 여기에도 없다. 차례는 기본 신원, 그다음은 명부의 차례 그대로다 —
 * 쉬었다 깨도 얼굴의 자리가 바뀌지 않는다.
 */
export function askLineup(members: readonly RosterMember[], selfMemberId: string): AskSeat[] {
  const seats = members.flatMap((member): AskSeat[] => {
    const [able] = askableAgents([member], selfMemberId);
    if (able !== undefined) return [{ agent: able, rest: null }];
    // 쉬는 까닭을 걷어 낸 채로 다시 묻는다: 그래도 부를 수 없으면 쉬는 것이 아니라 내 것이 아니다.
    const awake: RosterMember = { ...member, paused: false, asleep: false, brainUnavailableReason: undefined };
    if (askableAgents([awake], selfMemberId).length === 0) return [];
    return [{ agent: member, rest: member.paused === true ? "paused" : member.asleep === true ? "asleep" : "unavailable" }];
  });
  return [...seats.filter(({ agent }) => isDefaultIdentity(agent)), ...seats.filter(({ agent }) => !isDefaultIdentity(agent))];
}

/** 상대가 없거나 쉬는 때, 그것을 바꿀 수 있는 사람인가(AI 화면으로 가는 줄을 세운다). */
export function canSeatAskAgent(role: MembershipRole | undefined): boolean {
  return role === "owner" || role === "admin";
}

export type AskStarterId = "channel" | "summary" | "find" | "invite" | "agent";

export interface AskStarter {
  readonly id: AskStarterId;
  readonly labelKey: PlainMessageKey;
  /** 고르면 입력칸에 흐리게 서는 보기. 이 말을 대신 보내지 않는다. */
  readonly exampleKey: PlainMessageKey;
}

const STARTER: Record<AskStarterId, AskStarter> = {
  channel: { id: "channel", labelKey: "quickAsk.starter.channel", exampleKey: "quickAsk.example.channel" },
  summary: { id: "summary", labelKey: "quickAsk.starter.summary", exampleKey: "quickAsk.example.summary" },
  find: { id: "find", labelKey: "quickAsk.starter.find", exampleKey: "quickAsk.example.find" },
  invite: { id: "invite", labelKey: "quickAsk.starter.invite", exampleKey: "quickAsk.example.invite" },
  agent: { id: "agent", labelKey: "quickAsk.starter.agent", exampleKey: "quickAsk.example.agent" },
};

/**
 * 빈 칸이 권하는 일. **기본 신원이 지금 정말 할 수 있는 것만** 적는다(서버 `team_ai_actions` · `team_ai_tools`의 목록):
 * 채널 만들기 `channel.create` · 대화 요약 `read_channel` · 대화 찾기 `search_messages` · 초대 `invite.create` ·
 * 에이전트 초대 `agent.invite`. 관리자가 승인해야 하는 둘은 관리자에게만 권한다(ADR-0201 D3: 다른 사람이 시키면 카드가 서지 않는다).
 * 화면 모양(`appearance.*`)은 권하지 않는다: 카드가 값만 보여 주고 바꾸지는 못한다(#7904). 요약과 찾기는 게스트에게도 된다: 1:1에서는 시킨 사람이 볼 수 있는 대화를 그 사람의 권한으로 읽는다(H4-3).
 * 다른 에이전트는 무엇을 할 수 있는지 모르므로 권하지 않는다.
 */
export function askStarters(target: AskTarget, role: MembershipRole | undefined, rosterSettled: boolean): readonly AskStarter[] {
  if (target.kind !== "ready" || !isDefaultIdentity(target.agent) || !rosterSettled) return [];
  return [
    ...(canCreateChannelNow(rosterSettled, role) ? [STARTER.channel] : []),
    STARTER.summary,
    STARTER.find,
    ...(canSeatAskAgent(role) ? [STARTER.invite, STARTER.agent] : []),
  ];
}

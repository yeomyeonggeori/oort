import type { PlainMessageKey } from "../../i18n/keys";
import { ApiError, type Channel, type Message, type RosterMember } from "../../lib/api";
import { arrayField, bool, num, str, WireShapeError } from "../../lib/wire";
import { serverSaysAbsent } from "../capabilities/serverSurfaces";
import { settingsRequest } from "../settings/api";
import { dmCompany, idKey, memberFor, type Directory } from "../workspace/directory";
import { agentNameParts } from "./agentOwner";
import { dmCallableAgent } from "./dmAdmission";

// =============================================================================
// 대화에 함께 있는 에이전트들 (#8126, ADR-0217 증보 3). 폰과 웹 · 맥의 이름표와 판이 이 파일 하나를 읽는다.
//
//   이름표   사람의 이름 뒤에 「코메토」, 둘 이상이면 「코메토 +1」. 앞에 서는 것은 마지막으로 말한 에이전트다(`dmAgentLead`).
//   판       에이전트마다 한 줄 → 「에이전트 추가」 → 「태그 없이도 답하기」 스위치 하나(`dmAnswerSwitch`).
//   고르기   명단은 `dmAgentPicks`. 이미 있는 것은 「여기 있어요」, 허락을 기다리는 것은 「승인 기다리는 중」이다.
//
// **서버의 길 둘은 따로 있을 수 있다.** 읽기 · 바꾸기(`GET …/dm-agents` · `PUT …/answer-mode`)가 없으면 스위치만 서지 않고, 부르기(`POST …/dm-agents`)가
// 없으면 그 누름이 입력칸의 `@이름`으로 바뀐다. 하나로 다른 하나를 짐작하지 않는다.
// =============================================================================

const path = (workspaceId: string, channelId: string) =>
  `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/dm-agents`;

// ---- 이름표의 차례 ---------------------------------------------------------

/** 말이 아닌 글: 도구 기록과 시스템 줄. 첫 화면의 마지막 글도 같은 것을 건너뛴다(`features/sidebar/latest`). */
const QUIET_TYPES: ReadonlySet<string> = new Set(["tool_call", "tool_result", "system"]);

type Spoken = Pick<Message, "authorMemberId" | "type" | "seq" | "rootId" | "props">;

/**
 * 이름표의 앞에 설 에이전트: 대화에서 **마지막으로 말한** 에이전트, 없으면 가장 먼저 들어온 에이전트. 읽어 둔 글로 알 수 없으면 `null`이고 그때는
 * 명단의 차례다. 스레드에만 있는 답은 세지 않는다(첫 화면의 마지막 글과 같은 규칙).
 */
export function dmAgentLead(agents: readonly RosterMember[], messages: readonly Spoken[]): string | null {
  const seated = new Set(agents.map((agent) => idKey(agent.id)));
  let spoke: Spoken | null = null;
  const joined = new Map<string, number>();
  for (const message of messages) {
    if (message.type === "system") {
      const agent = idKey(str(message.props, "agent_member_id") ?? "");
      // 나갔다 다시 들어왔으면 나중 것이 지금 자리다.
      if (str(message.props, "event") === "joined" && seated.has(agent))
        joined.set(agent, Math.max(joined.get(agent) ?? 0, message.seq));
      continue;
    }
    if (QUIET_TYPES.has(message.type) || message.rootId != null || !seated.has(idKey(message.authorMemberId))) continue;
    if (spoke === null || message.seq > spoke.seq) spoke = message;
  }
  if (spoke !== null) return idKey(spoke.authorMemberId);
  return [...joined].sort((a, b) => a[1] - b[1])[0]?.[0] ?? null;
}

/** 앞에 설 에이전트를 맨 앞으로. 나머지 차례는 그대로다. */
export function dmAgentsInOrder(agents: readonly RosterMember[], lead: string | null | undefined): RosterMember[] {
  if (lead == null) return [...agents];
  const first = agents.filter((agent) => idKey(agent.id) === idKey(lead));
  return [...first, ...agents.filter((agent) => idKey(agent.id) !== idKey(lead))];
}

// 목록은 열어 보지 않은 대화의 글을 갖고 있지 않다. 대화가 알게 된 앞자리를 여기 적어 두어, 같은 대화를 두고 목록과 머리가 다른 이름을 말하지 않게 한다.
// 에이전트의 id뿐이고 기기에 저장하지 않는다.
const leads = new Map<string, string>();
const leadWatchers = new Set<() => void>();

/** 이 대화의 앞자리를 적어 둔다. `null`(모름)은 아는 것을 지우지 않는다. */
export function noteDmAgentLead(channelId: string, agentId: string | null): void {
  const channel = idKey(channelId);
  if (agentId === null || leads.get(channel) === idKey(agentId)) return;
  leads.set(channel, idKey(agentId));
  for (const watch of [...leadWatchers]) watch();
}
export const dmAgentLeadOf = (channelId: string): string | null => leads.get(idKey(channelId)) ?? null;
export function watchDmAgentLeads(watch: () => void): () => void {
  leadWatchers.add(watch);
  return () => {
    leadWatchers.delete(watch);
  };
}

// ---- 태그 없이도 답하기 ------------------------------------------------------

export type DmAnswerMode = "follow_up" | "called_only";
export interface DmAgentSeat {
  agentMemberId: string;
  answerMode: DmAnswerMode;
  /** 이 대화에서 바꿀 수 있는가. 사람이 셋 이상이면 언제나 부를 때만 답한다. */
  changeable: boolean;
}

function seatFromWire(value: unknown): DmAgentSeat | null {
  const agentMemberId = str(value, "agentMemberId");
  const answerMode = str(value, "answerMode");
  if (agentMemberId === undefined || (answerMode !== "follow_up" && answerMode !== "called_only")) return null;
  return { agentMemberId, answerMode, changeable: bool(value, "changeable") === true };
}

/** 앉은 에이전트마다의 값. 이 길이 없는 서버면 `null`이다. */
export async function fetchDmAgentSeats(workspaceId: string, channelId: string): Promise<DmAgentSeat[] | null> {
  try {
    const rows = arrayField(await settingsRequest<unknown>(path(workspaceId, channelId)), "agents");
    return rows === null ? null : rows.map(seatFromWire).filter((seat): seat is DmAgentSeat => seat !== null);
  } catch (error) {
    if (serverSaysAbsent(error)) return null;
    throw error;
  }
}

/** 스위치의 모습. 에이전트가 여럿이어도 하나다: 하나라도 켜져 있으면 켜짐. 바꿀 수 있는 것이 없으면 `null`이고 스위치를 세우지 않는다. */
export function dmAnswerSwitch(seats: readonly DmAgentSeat[] | null | undefined): boolean | null {
  const mine = (seats ?? []).filter((seat) => seat.changeable);
  return mine.length === 0 ? null : mine.some((seat) => seat.answerMode === "follow_up");
}

/** 바꿀 수 있는 에이전트 모두에 함께 적용한다. 하나라도 실패하면 그 까닭을 던진다 — 나머지는 이미 바뀌었으니 부르는 쪽은 다시 읽는다. */
export async function setDmAnswerSwitch(
  workspaceId: string,
  channelId: string,
  seats: readonly DmAgentSeat[],
  on: boolean
): Promise<void> {
  const answerMode: DmAnswerMode = on ? "follow_up" : "called_only";
  const answers = await Promise.allSettled(
    seats
      .filter((seat) => seat.changeable && seat.answerMode !== answerMode)
      .map((seat) =>
        settingsRequest<unknown>(
          `${path(workspaceId, channelId)}/${encodeURIComponent(seat.agentMemberId)}/answer-mode`,
          { method: "PUT", body: JSON.stringify({ answerMode }) }
        )
      )
  );
  const failed = answers.find((answer) => answer.status === "rejected");
  if (failed !== undefined) throw (failed as PromiseRejectedResult).reason;
}

// ---- 부르기 --------------------------------------------------------------------

export interface DmAgentCall {
  status: "waiting" | "joined" | "absent";
  /** 기다리는 부름의 열쇠. 허락 카드가 대화에 도착하면 카드가 상태를 말한다(`dmAgentsWaiting`). */
  admissionId: string | null;
}

/**
 * 부른 뒤의 상태. `absent`는 글 없이 부르는 길이 없는 서버다 — 부르는 쪽은 입력칸에 `@이름`을 넣는다.
 * 대화가 보이지 않는 사람의 404도 `absent`로 읽힌다: 이 화면을 연 사람은 그 대화에 있다.
 */
export async function callDmAgent(
  workspaceId: string,
  channelId: string,
  agentMemberId: string
): Promise<DmAgentCall> {
  try {
    const answer = await settingsRequest<unknown>(path(workspaceId, channelId), {
      method: "POST",
      body: JSON.stringify({ agentMemberId }),
    });
    const status = str(answer, "status");
    if (status !== "waiting" && status !== "joined") throw new WireShapeError();
    return { status, admissionId: str((answer as { request?: unknown }).request, "admissionId") ?? null };
  } catch (error) {
    if (serverSaysAbsent(error)) return { status: "absent", admissionId: null };
    throw error;
  }
}

/** 부르기가 거절된 까닭의 문장. 못 부르는 까닭은 서버가 가르지 않는다(ADR-0221 D7). */
export function dmAgentCallErrorKey(error: unknown): PlainMessageKey {
  switch (error instanceof ApiError ? error.code : undefined) {
    case "dm_agent_room_full":
      return "chat.dmAgents.roomFull";
    case "dm_agent_not_callable":
    case "dm_agent_nobody_to_ask":
    case "dm_unavailable":
      return "chat.dmAgents.notCallable";
    default:
      return "chat.dmAgents.callFailed";
  }
}

/**
 * 허락을 기다리는 에이전트. 서버가 쓴 허락 카드에서 읽는다: 같은 부름의 카드가 하나라도 거절 · 만료 · 거둠이면 끝난 부름이다.
 *
 * `sent`는 이 화면이 방금 부른 것(부름의 열쇠 → 에이전트)이다. 카드가 아직 도착하지 않은 동안만 기다리는 것으로 센다.
 */
export function dmAgentsWaiting(
  messages: readonly Pick<Message, "type" | "props">[],
  nowMs: number,
  sent: ReadonlyMap<string, string> = new Map()
): ReadonlySet<string> {
  const calls = new Map<string, { agent: string; asking: boolean; over: boolean }>();
  for (const { type, props } of messages) {
    const key = str(props, "dm_admission_id");
    const agent = str(props, "agent_member_id");
    if (type !== "approval_request" || key === undefined || agent === undefined) continue;
    const call = calls.get(key) ?? { agent: idKey(agent), asking: false, over: false };
    const status = str(props, "status");
    if (status === "pending" && (num(props, "expires_at_ms") ?? Infinity) > nowMs) call.asking = true;
    else if (status !== "approved") call.over = true;
    calls.set(key, call);
  }
  for (const [key, agent] of sent) if (!calls.has(key)) calls.set(key, { agent: idKey(agent), asking: true, over: false });
  return new Set([...calls.values()].filter((call) => call.asking && !call.over).map((call) => call.agent));
}

export interface DmAgentPick {
  member: RosterMember;
  /** 이름 곁의 둘째 줄: 주인의 이름, 그것으로도 갈리지 않으면 핸들까지(`agentNameParts`). */
  handle: string | null;
  /** `here` 이미 들어와 있다 · `waiting` 허락을 기다린다 · `open` 부를 수 있다. */
  state: "here" | "waiting" | "open";
}

/**
 * 고르는 목록. 들어와 있는 것 → 기다리는 것 → 부를 수 있는 것의 차례다. 허락할 다른 사람이 없는 대화(에이전트와의 1:1 · 나뿐인 대화)와 보관된 대화, 게스트에게는
 * 비어 있다: 부를 수 없는 목록을 열지 않는다. 폰의 ＋ · 판 · 대화 정보와 웹의 ⋮ · 판이 모두 이것을 읽으므로 문이 서는 곳도 함께 정해진다(`canAddDmAgent`).
 * 표시는 권한이 아니다 — 서버가 다시 판정한다.
 */
export function dmAgentPicks(
  channel: Channel | null | undefined,
  directory: Directory,
  selfId: string,
  waiting: ReadonlySet<string> = new Set(),
  onlyMeLabel?: string
): DmAgentPick[] {
  if (channel?.kind !== "dm" || channel.archivedAtMs !== undefined) return [];
  if (memberFor(directory, selfId)?.role === "guest") return [];
  const seated = new Set((channel.memberIds ?? []).map(idKey));
  const someoneToAsk = directory.members.some(
    (member) =>
      member.kind === "human" && member.status === "active" && seated.has(idKey(member.id)) && idKey(member.id) !== idKey(selfId)
  );
  if (!someoneToAsk) return [];
  const stateOf = (member: RosterMember): DmAgentPick["state"] | null => {
    if (seated.has(idKey(member.id))) return "here";
    if (waiting.has(idKey(member.id))) return "waiting";
    // 내 컴퓨터의 개인 에이전트는 따로 부르는 길이 있다(ADR-0198).
    return dmCallableAgent(member, selfId) && !("personalAgent" in member && member.personalAgent != null) ? "open" : null;
  };
  const picks: DmAgentPick[] = [];
  for (const member of directory.members) {
    const state = member.kind === "agent" ? stateOf(member) : null;
    if (state !== null)
      picks.push({
        member,
        state,
        handle: agentNameParts(directory, member, onlyMeLabel === undefined ? undefined : { viewerId: selfId, onlyMeLabel }).handle ?? null,
      });
  }
  return (["here", "waiting", "open"] as const).flatMap((state) => picks.filter((pick) => pick.state === state));
}

/** 「에이전트 추가」를 세울 것인가. 이미 다 들어와 있으면 누를 것이 없다. */
export const canAddDmAgent = (picks: readonly DmAgentPick[]): boolean => picks.some((pick) => pick.state !== "here");

// ---- 판 -----------------------------------------------------------------------

/**
 * 머리의 이름을 누르면 여는 판의 에이전트들. 셋 이상인 대화에 에이전트가 하나라도 있을 때만 판이다 — 에이전트와의 1:1과 사람끼리의 대화는 빈 배열이고,
 * 그 이름은 지금 여는 것(프로필 · 대화 정보)을 그대로 연다.
 */
export function dmPanelAgents(channel: Channel | null | undefined, directory: Directory, selfId: string): RosterMember[] {
  return channel == null ? [] : (dmCompany(channel, directory, selfId)?.agents ?? []);
}

/** 이름표에 서는 글: 앞의 하나와 나머지의 수. */
export function dmAgentTagText(agents: readonly RosterMember[]): { name: string; more: string | null } {
  return { name: agents[0]?.displayName ?? "", more: agents.length > 1 ? `+${agents.length - 1}` : null };
}

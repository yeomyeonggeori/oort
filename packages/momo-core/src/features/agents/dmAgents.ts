import type { PlainMessageKey } from "../../i18n/keys";
import type { MessageService } from "../../i18n/types";
import { ApiError, type Channel, type Message, type RosterMember } from "../../lib/api";
import { directionParticle } from "../../lib/koreanParticle";
import { arrayField, bool, num, record, str, stringArrayField, WireShapeError } from "../../lib/wire";
import { serverSaysAbsent } from "../capabilities/serverSurfaces";
import { settingsRequest } from "../settings/api";
import { dmCompany, idKey, memberFor, type Directory } from "../workspace/directory";
import { agentNameParts } from "./agentOwner";
import { dmCallableAgent } from "./dmAdmission";

// =============================================================================
// 대화에 함께 있는 에이전트들 (#8126, ADR-0217 증보 4). 목록과 머리에 같은 대표와 참여 수를 표시한다.
//   판       에이전트마다 한 줄 → 「에이전트 추가」 → 「태그 없이도 답하기」 스위치 하나(`dmAnswerSwitch`).
//   고르기   명단은 `dmAgentPicks`. 이미 있는 것은 「여기 있어요」, 허락을 기다리는 것은 「승인 기다리는 중」이다.
//
// **서버의 길 둘은 따로 있을 수 있다.** 읽기 · 바꾸기(`GET …/dm-agents` · `PUT …/answer-mode`)가 없으면 스위치만 서지 않고, 부르기(`POST …/dm-agents`)가
// 없으면 그 누름이 입력칸의 `@이름`으로 바뀐다. 하나로 다른 하나를 짐작하지 않는다.
// =============================================================================

const path = (workspaceId: string, channelId: string) =>
  `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/dm-agents`;

/** 현재 명단에서만 고른다. 발화 순서가 바뀌어도 대표는 그대로다. */
export function representativeAgent(
  agents: readonly RosterMember[],
  mainAgentId: string | null | undefined,
  speakerId?: string | null
): RosterMember | null {
  const seated = (id: string | null | undefined) =>
    id == null ? undefined : agents.find((agent) => idKey(agent.id) === idKey(id));
  return seated(speakerId) ?? seated(mainAgentId) ?? agents.find((agent) => agent.defaultIdentity === true) ?? agents[0] ?? null;
}

// ---- 태그 없이도 답하기 ------------------------------------------------------

export type DmAnswerMode = "follow_up" | "called_only";
export interface DmAgentSeat {
  agentMemberId: string;
  answerMode: DmAnswerMode;
  /** 이 대화에서 바꿀 수 있는가. 사람이 셋 이상이면 언제나 부를 때만 답한다. */
  changeable: boolean;
}

export interface DmSpeaker {
  /** 지금 부르지 않아도 답하는 에이전트. `null`이면 「없음」이다. */
  agentMemberId: string | null;
  /** 지금 고를 수 있는 에이전트 번호들. 비어 있지 않다. */
  candidates: readonly string[];
  /** 부르지 않은 말이 가는 AI 회사 이름. `null`이면 「팀 AI 회사」로 말한다. */
  company: string | null;
}

export interface DmAgentSeats {
  agents: DmAgentSeat[];
  /** 없거나 모양이 틀리면 `undefined`다. */
  speaker?: DmSpeaker;
}

function seatFromWire(value: unknown): DmAgentSeat | null {
  const agentMemberId = str(value, "agentMemberId");
  const answerMode = str(value, "answerMode");
  if (agentMemberId === undefined || (answerMode !== "follow_up" && answerMode !== "called_only")) return null;
  return { agentMemberId, answerMode, changeable: bool(value, "changeable") === true };
}

function speakerFromWire(value: unknown): DmSpeaker | undefined {
  const row = record(value);
  if (row === null) return undefined;
  const rawAgent = row["agentMemberId"];
  const agentMemberId =
    rawAgent === null ? null : typeof rawAgent === "string" && rawAgent.trim() !== "" ? rawAgent : undefined;
  if (agentMemberId === undefined) return undefined;
  const candidates = stringArrayField(row, "candidates");
  if (candidates === null || candidates.length === 0 || candidates.some((id) => id.trim() === "")) return undefined;
  if (agentMemberId !== null && !candidates.some((id) => idKey(id) === idKey(agentMemberId))) return undefined;
  const rawCompany = row["company"];
  const company =
    rawCompany === null ? null : typeof rawCompany === "string" && rawCompany.trim() !== "" ? rawCompany.trim() : undefined;
  if (company === undefined) return undefined;
  return { agentMemberId, candidates, company };
}

function seatsFromWire(value: unknown): DmAgentSeats | null {
  const body = record(value);
  const rows = arrayField(body, "agents");
  if (rows === null) return null;
  const agents = rows.map(seatFromWire).filter((seat): seat is DmAgentSeat => seat !== null);
  const speaker = speakerFromWire(body?.["speaker"]);
  return speaker === undefined ? { agents } : { agents, speaker };
}

/** 앉은 에이전트마다의 값과 부르지 않아도 답할 자리. 이 길이 없는 서버면 `null`이다. */
export async function fetchDmAgentSeats(workspaceId: string, channelId: string): Promise<DmAgentSeats | null> {
  try {
    return seatsFromWire(await settingsRequest<unknown>(path(workspaceId, channelId)));
  } catch (error) {
    if (serverSaysAbsent(error)) return null;
    throw error;
  }
}

/** 부르지 않아도 답할 하나를 고르거나(`agentMemberId`) 끈다(`null`). 답의 전체 모양을 그대로 돌려준다. */
export async function setDmSpeaker(
  workspaceId: string,
  channelId: string,
  agentMemberId: string | null
): Promise<DmAgentSeats> {
  const answer = await settingsRequest<unknown>(`${path(workspaceId, channelId)}/speaker`, {
    method: "PUT",
    body: JSON.stringify({ agentMemberId }),
  });
  const parsed = seatsFromWire(answer);
  if (parsed === null) throw new WireShapeError();
  return parsed;
}

/** 고르기 실패를 화면 문장 열쇠로 바꾼다. */
export function dmSpeakerErrorKey(error: unknown): PlainMessageKey {
  if (error instanceof ApiError) {
    if (error.status === 409) {
      if (error.code === "dm_speaker_not_available") return "chat.dmAgents.speakerNotAvailable";
      if (error.code === "dm_unavailable") return "chat.dmAgents.speakerUnavailable";
    }
    if (error.status === 404) return "chat.dmAgents.speakerNotFound";
    if (error.status === 429) return "chat.dmAgents.speakerRateLimited";
  }
  return "chat.dmAgents.answerFailed";
}

/** 404와 409 `dm_speaker_not_available`은 상태가 달라졌을 수 있어 다시 읽는다. */
export function dmSpeakerErrorNeedsRefresh(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.status === 404 || (error.status === 409 && error.code === "dm_speaker_not_available"))
  );
}

/** 「없음」이 아닐 때 고르는 자리 아래에 보이는 한 문장. 회사 이름에 맞춰 조사(로 · 으로)를 붙인다. */
export function dmSpeakerNoticeText(
  company: string | null,
  formatMessage: MessageService["formatMessage"]
): string {
  if (company === null) return formatMessage("chat.dmAgents.speakerNoticeTeam");
  return formatMessage("chat.dmAgents.speakerNotice", {
    company,
    josa: directionParticle(company).length > 1 ? "euro" : "other",
  });
}

/** 스위치의 모습. 에이전트가 여럿이어도 하나다: 하나라도 켜져 있으면 켜짐. 바꿀 수 있는 것이 없으면 `null`이고 스위치를 세우지 않는다. */
export function dmAnswerSwitch(seats: DmAgentSeats | readonly DmAgentSeat[] | null | undefined): boolean | null {
  const rows: readonly DmAgentSeat[] = seats == null ? [] : "agents" in seats ? seats.agents : seats;
  const mine = rows.filter((seat) => seat.changeable);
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
    // 이 둘은 다시 눌러도 하루 동안은 같은 답이다. 다시 해 보라고 하지 않는다.
    case "dm_agent_request_limit":
      return "chat.dmAgents.callLimit";
    case "dm_agent_request_declined":
      return "chat.dmAgents.callDeclined";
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

/** 1:1에서는 에이전트 자신이 상대다. 셋 이상인 DM에서만 별도로 판을 연다. */
export function dmPanelAgents(channel: Channel | null | undefined, directory: Directory, selfId: string): RosterMember[] {
  return channel == null ? [] : (dmCompany(channel, directory, selfId)?.agents ?? []);
}

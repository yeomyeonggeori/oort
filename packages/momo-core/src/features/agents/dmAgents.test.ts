import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Channel, type Message, type RosterMember } from "../../lib/api";
import { makeDirectory } from "../workspace/directory";
import * as settings from "../settings/api";
import {
  callDmAgent,
  canAddDmAgent,
  dmAgentCallErrorKey,
  dmAgentLead,
  dmAgentLeadOf,
  dmAgentPicks,
  dmAgentsInOrder,
  dmAgentsWaiting,
  dmAgentTagText,
  dmAnswerSwitch,
  dmPanelAgents,
  fetchDmAgentSeats,
  noteDmAgentLead,
  setDmAnswerSwitch,
  watchDmAgentLeads,
  type DmAgentSeat,
} from "./dmAgents";

// 이름은 모두 지어낸 것이다. 처음부터 에이전트가 둘 이상인 대화를 잰다(#8126).
const person = (id: string, over: Partial<RosterMember> = {}) =>
  ({ id, workspaceId: "ws", kind: "human", status: "active", displayName: id, handle: id, channelIds: [], channelCount: 0, capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...over }) as RosterMember;
const agent = (id: string, over: Partial<RosterMember> = {}) => person(id, { kind: "agent", ...over });
const [me, yun, mun] = ["me", "yun", "mun"].map((id) => person(id)) as [RosterMember, RosterMember, RosterMember];
const [com, dot, mus] = ["com", "dot", "mus"].map((id) => agent(id)) as [RosterMember, RosterMember, RosterMember];
const directory = makeDirectory([me, yun, mun, com, dot, mus]);
const dm = (memberIds: string[], over: Partial<Channel> = {}): Channel => ({ id: "dm", workspaceId: "ws", kind: "dm", muted: false, memberIds, ...over });

let seq = 0;
const say = (authorMemberId: string, over: Partial<Message> = {}) => ({ authorMemberId, type: "text" as const, seq: ++seq, ...over }) as Message;
const line = (event: string, id: string) => say("yun", { type: "system", props: { kind: "dm_agent_membership", event, agent_member_id: id } });

afterEach(() => vi.restoreAllMocks());

describe("이름표의 차례", () => {
  it("앞에 서는 것은 마지막으로 말한 에이전트다. 사람 · 시스템 줄 · 도구 기록 · 스레드의 답 · 나간 에이전트는 세지 않는다", () => {
    const rows = [say("com"), say("dot"), say("yun"), say("com", { type: "tool_call" }), say("com", { rootId: "root" }), line("answer_mode", "com"), say("mus")];
    expect(dmAgentLead([com, dot], rows)).toBe("dot");
    // 읽은 글의 차례가 뒤섞여 있어도 seq가 정한다. id의 큰 글자와 작은 글자는 같다.
    expect(dmAgentLead([com, dot], [...rows].reverse())).toBe("dot");
    expect(dmAgentLead([agent("COM"), dot], [say("Com")])).toBe("com");
  });

  it("말한 적이 없으면 먼저 들어온 에이전트, 그것도 모르면 명단의 차례다", () => {
    const rows = [line("joined", "dot"), line("joined", "com"), say("yun")];
    expect(dmAgentLead([com, dot], rows)).toBe("dot");
    // 나갔다 다시 들어온 것은 나중 자리다.
    expect(dmAgentLead([com, dot], [...rows, line("removed", "dot"), line("joined", "dot")])).toBe("com");
    expect(dmAgentLead([com, dot], [say("yun")])).toBeNull();
    expect(dmAgentsInOrder([com, dot, mus], "DOT").map((one) => one.id)).toEqual(["dot", "com", "mus"]);
    expect(dmAgentsInOrder([com, dot], null)).toEqual([com, dot]);
    // 앞에 세울 에이전트가 이미 나갔으면 명단 그대로다.
    expect(dmAgentsInOrder([com, dot], "mus")).toEqual([com, dot]);
  });

  it("하나면 이름, 둘이면 +1, 넷이면 +3이다", () => {
    expect(dmAgentTagText([com])).toEqual({ name: "com", more: null });
    expect(dmAgentTagText([com, dot])).toEqual({ name: "com", more: "+1" });
    expect(dmAgentTagText([com, dot, mus, agent("her")])).toEqual({ name: "com", more: "+3" });
  });

  it("대화가 알게 된 앞자리를 목록이 함께 읽는다. 모르는 답은 아는 것을 지우지 않는다", () => {
    const heard = vi.fn();
    const stop = watchDmAgentLeads(heard);
    noteDmAgentLead("Room", "Dot");
    noteDmAgentLead("room", "dot");
    noteDmAgentLead("room", null);
    expect(dmAgentLeadOf("ROOM")).toBe("dot");
    expect(dmAgentLeadOf("other")).toBeNull();
    expect(heard).toHaveBeenCalledTimes(1);
    stop();
    noteDmAgentLead("room", "com");
    expect(heard).toHaveBeenCalledTimes(1);
  });
});

describe("태그 없이도 답하기", () => {
  const seat = (agentMemberId: string, answerMode: DmAgentSeat["answerMode"], changeable = true): DmAgentSeat => ({ agentMemberId, answerMode, changeable });

  it("에이전트가 여럿이어도 스위치는 하나다: 하나라도 켜져 있으면 켜짐, 바꿀 수 있는 것이 없으면 없다", () => {
    expect(dmAnswerSwitch([seat("com", "called_only"), seat("dot", "follow_up")])).toBe(true);
    expect(dmAnswerSwitch([seat("com", "called_only"), seat("dot", "called_only")])).toBe(false);
    expect(dmAnswerSwitch([seat("com", "called_only", false), seat("dot", "called_only", false)])).toBeNull();
    for (const none of [null, undefined, []]) expect(dmAnswerSwitch(none)).toBeNull();
  });

  it("누르면 바꿀 수 있는 모두에게 간다. 이미 그 값인 것과 바꿀 수 없는 것은 묻지 않는다", async () => {
    const sent = vi.spyOn(settings, "settingsRequest").mockResolvedValue({});
    await setDmAnswerSwitch("w s", "c/h", [seat("a/b", "follow_up"), seat("dot", "called_only"), seat("mus", "follow_up"), seat("her", "follow_up", false)], false);
    expect(sent.mock.calls.map(([url, init]) => [url, init?.method, init?.body])).toEqual([
      ["/v1/workspaces/w%20s/channels/c%2Fh/dm-agents/a%2Fb/answer-mode", "PUT", '{"answerMode":"called_only"}'],
      ["/v1/workspaces/w%20s/channels/c%2Fh/dm-agents/mus/answer-mode", "PUT", '{"answerMode":"called_only"}'],
    ]);
  });

  it("하나가 실패해도 나머지는 보내고, 실패를 삼키지 않는다", async () => {
    const boom = new ApiError(500, "boom");
    const sent = vi.spyOn(settings, "settingsRequest").mockRejectedValueOnce(boom).mockResolvedValue({});
    await expect(setDmAnswerSwitch("w", "c", [seat("com", "called_only"), seat("dot", "called_only")], true)).rejects.toBe(boom);
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it("이 길이 없는 서버와 다른 몸통은 null이고, 아픈 서버는 오류다", async () => {
    const sent = vi.spyOn(settings, "settingsRequest");
    sent.mockResolvedValueOnce({ agents: [{ agentMemberId: "com", answerMode: "follow_up", changeable: true }, { agentMemberId: "dot", answerMode: "sometimes" }] });
    expect(await fetchDmAgentSeats("w", "c")).toEqual([seat("com", "follow_up")]);
    for (const status of [404, 405, 501]) {
      sent.mockRejectedValueOnce(new ApiError(status, "no"));
      expect(await fetchDmAgentSeats("w", "c")).toBeNull();
    }
    sent.mockResolvedValueOnce({});
    expect(await fetchDmAgentSeats("w", "c")).toBeNull();
    sent.mockRejectedValueOnce(new ApiError(503, "busy"));
    await expect(fetchDmAgentSeats("w", "c")).rejects.toMatchObject({ status: 503 });
  });
});

describe("에이전트 추가", () => {
  it("이미 있는 것 → 기다리는 것 → 부를 수 있는 것의 차례다. 못 부르는 것은 서지 않는다", () => {
    const roster = makeDirectory([me, yun, agent("new"), com, agent("asleep", { paused: true }), dot, agent("theirs", { callableBy: "owner_only", ownerHumanId: "yun" }), { ...agent("mine"), personalAgent: { ownerId: "me" } } as unknown as RosterMember]);
    const picks = dmAgentPicks(dm(["me", "yun", "com"]), roster, "me", new Set(["dot"]));
    expect(picks.map(({ member, state }) => [member.id, state])).toEqual([["com", "here"], ["dot", "waiting"], ["new", "open"]]);
    // 이름이 같은 둘은 핸들로 갈린다.
    const twins = makeDirectory([me, yun, agent("a1", { displayName: "같은 이름" }), agent("a2", { displayName: "같은 이름" }), dot]);
    expect(dmAgentPicks(dm(["me", "yun"]), twins, "me").map((pick) => pick.handle)).toEqual(["@a1", "@a2", null]);
    expect(canAddDmAgent(picks)).toBe(true);
    // 다 들어와 있으면 누를 것이 없다. 기다리는 것만 있어도 문은 선다: 어디까지 됐는지 볼 자리다.
    expect(canAddDmAgent(picks.slice(0, 1))).toBe(false);
    expect(canAddDmAgent(picks.slice(0, 2))).toBe(true);
  });

  it("허락할 사람이 없는 대화 · 채널 · 보관된 대화에는 목록이 없다", () => {
    for (const room of [dm(["me", "com"]), dm(["me", "com", "dot"]), dm(["me"]), dm(["me", "yun"], { kind: "public" }), dm(["me", "yun"], { archivedAtMs: 1 }), null])
      expect(dmAgentPicks(room, directory, "me")).toEqual([]);
    expect(dmAgentPicks(dm(["me", "yun"]), directory, "me").map((pick) => pick.member.id)).toEqual(["com", "dot", "mus"]);
    // 게스트는 부르지 못한다. 함께 있는 상대가 게스트인 것은 상관없다.
    const as = (id: string) => makeDirectory([{ ...me, role: id === "me" ? "guest" : "member" }, { ...yun, role: id === "yun" ? "guest" : "member" }, com]);
    expect(dmAgentPicks(dm(["me", "yun"]), as("me"), "me")).toEqual([]);
    expect(dmAgentPicks(dm(["me", "yun"]), as("yun"), "me")).toHaveLength(1);
  });

  it("기다림은 허락 카드에서 읽는다: 하나라도 거절 · 만료 · 거둠이면 끝난 부름이고, 때가 지난 카드는 기다림이 아니다", () => {
    const card = (call: string, id: string, status: string, over = {}) => ({ type: "approval_request" as const, props: { dm_admission_id: call, agent_member_id: id, status, expires_at_ms: 100, ...over } });
    expect([...dmAgentsWaiting([card("1", "COM", "pending"), card("1", "com", "approved"), card("2", "dot", "pending"), card("2", "dot", "rejected"), card("3", "mus", "pending", { expires_at_ms: 10 })], 50)]).toEqual(["com"]);
    // 지난 부름이 끝났어도 새 부름이 기다리면 기다림이다. 다른 승인 카드와 옛 카드(에이전트를 말하지 않음)는 세지 않는다.
    expect([...dmAgentsWaiting([card("1", "com", "expired", { superseded_by: "2" }), card("2", "com", "pending"), { type: "approval_request", props: { status: "pending" } }, { type: "text", props: card("4", "dot", "pending").props }], 50)]).toEqual(["com"]);
    // 방금 부른 것은 카드가 올 때까지만 기다림이다. 카드가 오면 카드가 말한다.
    const sent = new Map([["9", "MUS"]]);
    expect([...dmAgentsWaiting([], 50, sent)]).toEqual(["mus"]);
    expect([...dmAgentsWaiting([card("9", "mus", "rejected")], 50, sent)]).toEqual([]);
  });

  it("부르면 기다림이나 들어옴이고, 그 길이 없는 서버는 absent다. 다른 거절은 까닭을 말한다", async () => {
    const sent = vi.spyOn(settings, "settingsRequest");
    sent.mockResolvedValueOnce({ status: "waiting", created: true, request: { admissionId: "call" } });
    expect(await callDmAgent("w", "c", "com")).toEqual({ status: "waiting", admissionId: "call" });
    expect(sent.mock.calls[0]).toEqual(["/v1/workspaces/w/channels/c/dm-agents", { method: "POST", body: '{"agentMemberId":"com"}' }]);
    sent.mockResolvedValueOnce({ status: "joined", created: false, request: null });
    expect(await callDmAgent("w", "c", "com")).toEqual({ status: "joined", admissionId: null });
    for (const status of [404, 405, 501]) {
      sent.mockRejectedValueOnce(new ApiError(status, "no"));
      expect(await callDmAgent("w", "c", "com")).toMatchObject({ status: "absent" });
    }
    sent.mockResolvedValueOnce({});
    await expect(callDmAgent("w", "c", "com")).rejects.toThrow();
    const full = new ApiError(409, "full", "dm_agent_room_full");
    sent.mockRejectedValueOnce(full);
    await expect(callDmAgent("w", "c", "com")).rejects.toBe(full);
    expect(dmAgentCallErrorKey(full)).toBe("chat.dmAgents.roomFull");
    expect(dmAgentCallErrorKey(new ApiError(409, "", "dm_agent_not_callable"))).toBe("chat.dmAgents.notCallable");
    expect(dmAgentCallErrorKey(new Error("offline"))).toBe("chat.dmAgents.callFailed");
  });
});

it("판은 셋 이상인 대화에 에이전트가 있을 때만이다: 1:1과 사람끼리의 대화는 지금 여는 것을 그대로 연다", () => {
  const ids = (memberIds: string[]) => dmPanelAgents(dm(memberIds), directory, "me").map((one) => one.id);
  expect(ids(["me", "yun", "com"])).toEqual(["com"]);
  expect(ids(["me", "yun", "com", "dot", "mus"])).toEqual(["com", "dot", "mus"]);
  expect(ids(["me", "yun", "mun", "com"])).toEqual(["com"]);
  expect(ids(["me", "com", "dot"])).toEqual(["com", "dot"]);
  for (const none of [["me", "com"], ["me", "yun"], ["me", "yun", "mun"], ["me"]]) expect(ids(none)).toEqual([]);
  expect(dmPanelAgents(null, directory, "me")).toEqual([]);
});

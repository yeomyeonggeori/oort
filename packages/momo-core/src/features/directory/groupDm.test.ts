import { describe, expect, it, vi } from "vitest";
import { ApiError, createGroupDm, renameGroupDm, type Channel, type JsonRequest, type Message, type RosterMember } from "../../lib/api";
import { NetworkError } from "../../lib/http";
import { WireShapeError } from "../../lib/wire";
import { catalog } from "../../i18n/generated/ko-KR";
import { createMessageCopy } from "../../testkit";
import { dmMembershipRevision } from "../agents/dmAdmission";
import { isPersonToPersonDm } from "../channels/dmLeave";
import { reportScene } from "../moderation/report";
import { channelLabelKind, channelLabelParts, dmAutoReplyAgent, dmFace, dmPeer, groupDmFaces, isGroupDm, makeDirectory } from "../workspace/directory";
import { dmRecipients, dmStart, editGroupDmDraft, groupDmError, groupDmName, newGroupDmDraft, seedDmRecipients, sendFirstGroupMessage, toggleDmRecipient } from "./groupDm";

const ko = createMessageCopy({ messageLocale: "ko-KR", catalog });
const member = (id: string, patch: Partial<RosterMember> = {}): RosterMember => ({
  id, displayName: id, handle: id, workspaceId: "w", kind: "human", status: "active",
  createdAtMs: 0, updatedAtMs: 0, channelIds: [], channelCount: 0, capabilities: [], ...patch,
});
const people = Array.from("ABCDEFGHIJ", id => member(id));
const bot = member("bot", { kind: "agent" });
const directory = makeDirectory([member("me"), ...people, bot]);
const room = (ids: string[], name?: string): Channel => ({
  id: "ch", workspaceId: "w", kind: "dm", isGroup: true, muted: false, memberIds: ["me", ...ids], ...(name === undefined ? {} : { name }),
} as Channel);
const channel = room(["A", "B"]);
const input = { memberIds: ["A", "B"], clientRequestId: "r" };
const created = { channel, created: true, agentRequests: [] };
const agentRequest = { admissionId: "a", agentMemberId: "bot", approvalIds: ["one"], expiresAtMs: 2000 };
const ask = (answer: unknown) => vi.fn(async () => answer) as unknown as JsonRequest;

describe("그룹 대화 응답", () => {
  it("만들기와 재시도, 승인 요청을 읽어요", async () => {
    const replay = { ...created, created: false, agentRequests: [agentRequest] };
    const post = ask(replay);
    await expect(createGroupDm("w", input, post)).resolves.toMatchObject(replay);
    expect(post).toHaveBeenCalledWith("/v1/workspaces/w/dms/groups", { method: "POST", body: JSON.stringify(input) });
    await expect(createGroupDm("w", input, ask(created))).resolves.toMatchObject(created);
  });
  it.each([{ created: 1 }, { channel: room([]) , agentRequests: null }, { channel: { ...channel, isGroup: false } },
    { channel: { ...channel, workspaceId: "x" } }, { channel: { ...channel, memberIds: [1] } },
    { agentRequests: [{ ...agentRequest, approvalIds: [1] }] }, { agentRequests: [{ ...agentRequest, expiresAtMs: 1.2 }] },
  ])("잘못된 응답을 거절해요 %j", async bad => {
    await expect(createGroupDm("w", input, ask({ ...created, ...bad }))).rejects.toThrow(WireShapeError);
  });
  it("같은 방만 받고 이름을 지울 때 null을 보내요", async () => {
    const patch = ask({ channel });
    await expect(renameGroupDm("w", "ch", null, patch)).resolves.toMatchObject(channel);
    expect(patch).toHaveBeenCalledWith("/v1/workspaces/w/dms/ch", { method: "PATCH", body: '{"name":null}' });
    await expect(renameGroupDm("w", "other", "이름", patch)).rejects.toThrow(WireShapeError);
  });
  it("거절 네 가지와 끊김, 응답 오류를 구별해요", () => {
    expect([400, 404, 409, 429].map(status => groupDmError(new ApiError(status, ""), "create"))).toEqual(
      ["badRecipients", "unavailable", "conflict", "limit"].map(key => "memberList.groupDm." + key));
    expect(groupDmError(new NetworkError("timeout", 10), "send")).toBe("memberList.groupDm.offline");
    expect(groupDmError(new WireShapeError(), "create")).toBe("memberList.groupDm.failed");
  });
});

describe("이름과 얼굴", () => {
  it("isGroup 우선", () => {
    const pair = room(["A"]);
    expect(isGroupDm(pair)).toBe(true);
    expect(isGroupDm({ ...channel, isGroup: false })).toBe(false);
    expect(isGroupDm({ ...channel, isGroup: undefined })).toBe(true);
    expect(isGroupDm({ ...pair, isGroup: undefined })).toBe(false);
    expect(dmFace(pair, directory, "me")).toBeNull();
    expect(dmPeer(pair, directory, "me")).toBeNull();
    expect(isPersonToPersonDm(pair, directory, "me")).toBe(false);
    expect(dmAutoReplyAgent(room(["bot"]), directory, "me")).toBeNull();
    expect(channelLabelKind(room(["gone"]), directory, "me")).toBe("group");
    expect(reportScene("message", null, pair).place).toBe("closed");
  });
  it("사람만 세고 셋 뒤에는 남은 수를 붙여요", () => {
    const label = (ids: string[], name?: string) => channelLabelParts(ko, room(ids, name), directory, "me");
    expect(label(["bot"]).text).toBe("나");
    expect(label(["A", "bot"]).text).toBe("A · 2명");
    expect(label(["A", "bot", "B", "C"]).text).toBe("A, B, C");
    expect(label(["bot", "A", "B", "C", "D", "E"]).text).toBe("A, B, C 외 2명");
    expect(label(["A", "bot", "B"], "봄 메뉴").text).toBe("봄 메뉴 · 3명");
    expect(label(["A", "B"], "  ").text).toBe("A, B");
  });
  it("첫 두 사람을 고르고 한 명이면 나를 보태요", () => {
    const faces = (ids: string[]) => groupDmFaces(room(ids), directory, "ME").map(one => one.id);
    expect(faces(["bot", "A", "B", "C"])).toEqual(["A", "B"]);
    expect(faces(["bot", "B"])).toEqual(["B", "me"]);
    expect(faces([])).toEqual(["me"]);
  });
  it("빈 이름, 한글 조합, 글자 수와 숨은 문자를 확인해요", () => {
    expect(groupDmName("  ")).toBeNull();
    expect(groupDmName("  가 ")).toBe("가");
    expect(groupDmName("🌷".repeat(60))).toHaveLength(120);
    for (const name of ["a".repeat(61), "a\nb", "a\u200bb"]) expect(groupDmName(name)).toBeUndefined();
  });
  it("이름과 사람이 바뀐 시스템 줄만 명단을 다시 읽게 해요", () => {
    expect(dmMembershipRevision(["renamed", "member_left", "group_created"].map(kind =>
      ({ id: kind, type: "system", props: { kind } })))).toBe("renamed,member_left");
  });
});

describe("고르기와 첫 글", () => {
  it("9명 상한과 백 번 넣고 빼기", () => {
    let picked = people.slice(0, 8);
    for (let n = 0; n < 100; n++) {
      picked = toggleDmRecipient(picked, bot, "me");
      expect(picked).toHaveLength(9);
      expect(toggleDmRecipient(picked, people[9], "me")).toBe(picked);
      picked = toggleDmRecipient(picked, { ...bot, id: "BOT" }, "me");
      expect(picked).toHaveLength(8);
    }
  });
  it("사람 더하기에는 현재 사람만 담아요", () => {
    expect(seedDmRecipients(room(["A", "bot", "B"]), directory, "me")).toEqual(people.slice(0, 2));
  });
  it("한 명이면 1:1이고 여럿이면 상대 중 사람이 필요해요", () => {
    expect(dmStart([], "me")).toBe("invalid");
    expect(dmStart([bot], "me")).toBe("direct");
    expect(dmStart([people[0]], "me")).toBe("direct");
    expect(dmStart([bot, { ...bot, id: "second" }], "me")).toBe("needsHuman");
    expect(dmStart([bot, people[0]], "me")).toBe("group");
    expect(dmStart([people[0], member("a")], "me")).toBe("invalid");
    expect(dmStart(people, "me")).toBe("invalid");
  });
  it("내가 부를 수 있는 에이전트와 활동 중인 사람만 보여요", () => {
    const mine = { ...bot, id: "mine", callableBy: "owner_only", ownerHumanId: "me" };
    expect(dmRecipients([member("ME"), people[0], member("s", { status: "suspended" }), bot, mine,
      { ...mine, ownerHumanId: "other" }, { ...bot, paused: true }, { ...bot, hostOnline: false },
      { ...bot, classification: "personal" }, { ...bot, classificationStatus: "pending" },
      { ...bot, asleep: true }, { ...bot, brainUnavailableReason: "paused" }], "me")).toEqual([people[0], bot, mine]);
  });
  const draft = () => {
    const ids = ["r", "m"];
    const blank = newGroupDmDraft(people.slice(0, 2), "me", () => ids.shift()!);
    return editGroupDmDraft(blank, "  같이 봐요  ", () => "new");
  };
  it("재시도 같은 번호", async () => {
    const api = { createGroupDm: vi.fn().mockRejectedValueOnce(new NetworkError("timeout", 10)).mockResolvedValue(created),
      sendMessage: vi.fn().mockResolvedValue({ seq: 5 } as Message) };
    const first = await sendFirstGroupMessage("w", draft(), api);
    if (first.sent) throw new Error();
    expect(first.draft.body).toBe("  같이 봐요  ");
    expect(api.sendMessage).not.toHaveBeenCalled();
    // 방을 열기 전에 어디까지 읽었다고 적을지 함께 돌려줘요.
    expect(await sendFirstGroupMessage("w", first.draft, api)).toMatchObject({ sent: true, seq: 5 });
    expect(api.createGroupDm.mock.calls).toEqual([["w", input], ["w", input]]);
  });
  it("실패 때 글 남기기", async () => {
    const api = { createGroupDm: vi.fn().mockResolvedValue(created),
      sendMessage: vi.fn().mockRejectedValueOnce(new ApiError(429, "")).mockResolvedValue({}) };
    const first = await sendFirstGroupMessage("w", draft(), api);
    if (first.sent) throw new Error();
    expect(first.draft.body).toBe("  같이 봐요  ");
    expect(first.draft.error).toBe("memberList.groupDm.limit");
    expect(editGroupDmDraft(first.draft, "다른 글", () => "next").clientMsgId).toBe("next");
    expect((await sendFirstGroupMessage("w", first.draft, api)).sent).toBe(true);
    expect(api.createGroupDm).toHaveBeenCalledTimes(1);
    expect(api.sendMessage.mock.calls).toEqual(Array(2).fill(["w", "ch", "m", "  같이 봐요  "]));
  });
});

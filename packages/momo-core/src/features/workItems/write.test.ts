import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RosterMember } from "../../lib/api";
import { ApiError } from "../../lib/api";
import type { WorkItem } from "./model";

// 업무 쓰기(#7272): 화면이 흐리게 할 줄은 서버 규칙(F1.1 · R61 · R71 · H3 · H5)을 그대로 비춘다 — 닫힌 쪽과 열린 쪽을 짝으로 잰다.
const request = vi.hoisted(() => vi.fn());
vi.mock("../../lib/api", async (orig) => ({ ...(await orig<object>()), authedRequest: request }));
const w = await import("./write");

const item = (o: Partial<WorkItem> = {}): WorkItem => ({
  id: "w1", number: 7, title: "t", homeChannelId: "C1", status: "planned", assigneeMemberId: "AS",
  doerMemberId: null, requestedByMemberId: "RQ", onBehalfOfMemberId: "RQ", createdAtMs: 0, closedAtMs: null,
  pendingHandoff: false, participants: [], dots: { inProgress: false, approvalRequested: false }, ...o,
});
const person = (id: string, o: Partial<RosterMember> = {}) => ({
  id, workspaceId: "ws", kind: "human", status: "active", displayName: id, handle: id.toLowerCase(), role: "member",
  channelCount: 1, channelIds: ["c1"], capabilities: [], ...o,
}) as RosterMember;

beforeEach(() => request.mockReset());

describe("workItemRights (#7272)", () => {
  it("닫기 · 취소는 담당(대소문자 무관)과 공간 관리자만, 예정 ↔ 진행 중은 게스트 아닌 사람 누구나", () => {
    expect(w.workItemRights(item(), "x", "member")).toEqual({ move: true, close: false, cancel: false, assign: false });
    expect(w.workItemRights(item(), "as", "member")).toEqual({ move: true, close: true, cancel: true, assign: true });
    expect(w.workItemRights(item(), "x", "admin")).toEqual({ move: true, close: true, cancel: true, assign: true });
    expect(w.workItemRights(item(), "x", "owner").close).toBe(true);
  });

  it("게스트 · 역할 모름 · 닫힌 업무는 아무것도 고르지 못한다(담당 본인이어도)", () => {
    const none = { move: false, close: false, cancel: false, assign: false };
    expect(w.workItemRights(item(), "AS", "guest")).toEqual(none);
    expect(w.workItemRights(item(), "AS", undefined)).toEqual(none);
    expect(w.workItemRights(item({ status: "done" }), "AS", "admin")).toEqual(none);
    expect(w.workItemRights(item({ status: "cancelled" }), "AS", "owner")).toEqual(none);
  });

  it("담당이 빈 동안 등록한 사람은 취소만 하고 완료는 못 한다(H3), 담당이 있으면 등록한 사람도 못 한다", () => {
    expect(w.workItemRights(item({ assigneeMemberId: null }), "RQ", "member")).toMatchObject({ close: false, cancel: true });
    expect(w.workItemRights(item(), "RQ", "member")).toMatchObject({ close: false, cancel: false });
    expect(w.workItemRights(item({ assigneeMemberId: null }), "x", "member")).toMatchObject({ close: false, cancel: false });
  });

  it("인계 대기의 다시 맡기기는 서버 canReassign일 때만 더해지고 닫기 권한은 늘지 않는다(R71)", () => {
    const pending = item({ pendingHandoff: true });
    expect(w.workItemRights(pending, "x", "member", { workItemNumber: 7, canReassign: true })).toMatchObject({ assign: true, close: false, cancel: false });
    expect(w.workItemRights(pending, "x", "member", { workItemNumber: 7, canReassign: false }).assign).toBe(false);
  });
});

describe("후보 (#7272)", () => {
  const roster = [
    person("ME"), person("B", { displayName: "가나" }),
    person("GUEST", { role: "guest" }), person("NOROLE", { role: undefined }), person("OUT", { channelIds: ["c2"] }),
    person("SUSP", { status: "suspended" }), person("AG", { kind: "agent" }),
    person("OTHERS", { kind: "agent", callableBy: "owner_only", ownerHumanId: "B" }),
    person("MINE", { kind: "agent", callableBy: "owner_only", ownerHumanId: "me" }),
  ];
  it("담당 후보는 집 채널의 활성 · 게스트 아닌 사람만(채널 id 대소문자 무관)", () => {
    expect(w.assigneeCandidates(roster, "C1").map((m) => m.id)).toEqual(["B", "ME"]);
  });
  it("함께 후보는 사람과 내가 부를 수 있는 에이전트, 이미 함께인 멤버는 빠진다", () => {
    const { people, agents } = w.participantCandidates(roster, "c1", "ME", ["b"]);
    expect(people.map((m) => m.id)).toEqual(["ME"]);
    expect(agents.map((m) => m.id)).toEqual(["AG", "MINE"]);
  });
  it("채널 없는 업무(#8084)는 후보가 없다 — 공간 전체로 넓어지지 않는다", () => {
    expect(w.assigneeCandidates(roster, null)).toEqual([]);
    expect(w.participantCandidates(roster, null, "ME", [])).toEqual({ people: [], agents: [] });
  });
  it("내 역할은 명부의 내 줄에서, 없으면 undefined", () => {
    expect(w.viewerRole(roster, "me")).toBe("member");
    expect(w.viewerRole(roster, "nobody")).toBeUndefined();
  });
});

describe("쓰기 길 (#7272)", () => {
  it("거절 이유: 403 권한 · 409 닫힘 · 그 밖은 대신 쓸 말", () => {
    expect(w.writeFailureKey(new ApiError(403, "x"), "workItems.write.failed")).toBe("workItems.write.forbidden");
    expect(w.writeFailureKey(new ApiError(409, "x"), "workItems.write.failed")).toBe("workItems.write.closed");
    expect(w.writeFailureKey(new ApiError(500, "x"), "workItems.create.failed")).toBe("workItems.create.failed");
    expect(w.writeFailureKey(new Error("net"), "workItems.write.failed")).toBe("workItems.write.failed");
  });
  it("고치기는 PATCH 네 칸 계약, 인계 대기는 그 채널의 pending 줄만 canReassign이 참일 때만 참", async () => {
    request.mockResolvedValueOnce({ json: () => ({ workItem: null }) });
    await w.updateWorkItem("ws", 7, { openStatus: "in_progress", dueDate: null });
    expect(request).toHaveBeenLastCalledWith("/v1/workspaces/ws/work-items/7", expect.objectContaining({ method: "PATCH", body: JSON.stringify({ openStatus: "in_progress", dueDate: null }) }));
    request.mockResolvedValueOnce({
      json: () => ({ handoffs: [
        { workItemNumber: 7, status: "pending", canReassign: true },
        { workItemNumber: 8, status: "pending", canReassign: "yes" },
        { workItemNumber: 9, status: "reassigned", canReassign: true },
      ] }),
    });
    expect(await w.listWorkItemHandoffs("ws", "C1")).toEqual([{ workItemNumber: 7, canReassign: true }, { workItemNumber: 8, canReassign: false }]);
    expect(request).toHaveBeenLastCalledWith("/v1/workspaces/ws/work-item-handoffs?channelId=C1");
  });
});

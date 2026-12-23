import { beforeEach, describe, expect, it, vi } from "vitest";

// 목록 계약(#7266): 보기 · 묶음은 쿼리로 보내고(모르는 칸은 400이라 정한 둘만), 점은 서버가 정한 `activity` 한 값에서만 켠다.
const request = vi.hoisted(() => vi.fn());
vi.mock("../../lib/api", () => ({ authedRequest: request }));
const {
  addWorkItemParticipant, attachWorkItemLink, confirmWorkItemLink, detachWorkItemLink, listWorkItemLinks, listWorkItemParticipants,
  listWorkItems, postWorkItemNote, removeWorkItemParticipant, updateWorkItem, WorkItemNoteRejected, workItemListSearch,
} = await import("./api");

const row = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `id${n}`, number: n, title: `t${n}`, homeChannelId: "c", state: "open", assigneeMemberId: "a",
  requestedByMemberId: "a", onBehalfOfMemberId: "a", createdAtMs: 1, ...extra,
});

beforeEach(() => request.mockReset());

describe("listWorkItems (#7271)", () => {
  it("sends view and group only when asked", async () => {
    request.mockResolvedValue({ json: () => ({ workItems: [], counts: { open: 0 } }) });
    await listWorkItems("ws", { view: "mine", group: "done", cursor: "k", limit: 50 });
    expect(request).toHaveBeenLastCalledWith("/v1/workspaces/ws/work-items?view=mine&group=done&cursor=k&limit=50");
    await listWorkItems("ws");
    expect(request).toHaveBeenLastCalledWith("/v1/workspaces/ws/work-items");
  });

  it("reads what a row of my own work says beside the item, and nothing where the server says nothing (#8202)", async () => {
    const now = { stageName: "확인", holderMemberId: "a1", waitsFor: [{ number: 2, title: "카드 등록 화면", state: "open" }], waitsForHidden: true, yourTurn: true };
    const broken = { waitsFor: [{ number: 5 }, { number: 6, title: "t6", state: "lunch" }] };
    request.mockResolvedValue({ json: () => ({ workItems: [row(3, { now }), row(2, { now: { waitsFor: [], yourTurn: false } }), row(1, { now: broken }), row(4)], counts: { open: 4 } }) });
    const { items } = await listWorkItems("ws", { view: "mine_or_confirm" });
    expect(request).toHaveBeenLastCalledWith("/v1/workspaces/ws/work-items?view=mine_or_confirm");
    const silent = { stageName: null, holderMemberId: null, waitsFor: [], waitsForHidden: false, yourTurn: false };
    expect(items.map((i) => i.now)).toEqual([now, silent, silent, undefined]);
  });

  it("lights a dot only from the server's activity, approval apart from working, and reads the done count when present", async () => {
    request.mockResolvedValue({
      json: () => ({
        workItems: [row(3, { activity: "working" }), row(2, { activity: "approval" }), row(1, { activity: "none" }), row(4, { activity: "lunch" })],
        counts: { open: 4, done: 12 },
      }),
    });
    const { items, doneCount } = await listWorkItems("ws", { view: "team" });
    expect(items.map((i) => i.dots)).toEqual([
      { inProgress: true, approvalRequested: false },
      { inProgress: false, approvalRequested: true },
      { inProgress: false, approvalRequested: false },
      { inProgress: false, approvalRequested: false },
    ]);
    expect(doneCount).toBe(12);
    request.mockResolvedValue({ json: () => ({ workItems: [], counts: { open: 0 } }) });
    expect((await listWorkItems("ws", { view: "team" })).doneCount).toBeNull();
  });
});

// 남은 길(#7283): 이름은 서버 계약 그대로 — 고치기 · 함께는 openapi, 링크는 서버 DTO(openapi에 아직 없음).
describe("filters, edit, participants, links, note (#7283)", () => {
  const init = () => request.mock.lastCall?.[1] as RequestInit | undefined;
  const sent = () => JSON.parse(String(init()?.body)) as Record<string, unknown>;

  it("sends every list filter with the server's names in one path, and leaves empty ones out", async () => {
    request.mockResolvedValue({ json: () => ({ workItems: [], counts: { open: 0 } }) });
    await listWorkItems("ws", { view: "team", assignee: "m1", channel: "c1", doer: "agent", dot: "approval", group: "done", limit: 50 });
    expect(request).toHaveBeenLastCalledWith("/v1/workspaces/ws/work-items?view=team&assignee=m1&channel=c1&doer=agent&dot=approval&group=done&limit=50");
    await listWorkItems("ws", { view: "mine", assignee: null, channel: null, doer: null, dot: null });
    expect(request).toHaveBeenLastCalledWith("/v1/workspaces/ws/work-items?view=mine");
  });

  // 폰 목록(#7268)이 쓰던 `listWorkItemsFiltered` · `workItemListSearch` 시험을 이 한 길로 옮겼다.
  it("sends view, channel, doer, dot and group with the server's value names (#7268)", async () => {
    request.mockResolvedValue({ json: () => ({ workItems: [], counts: { open: 0, done: 3 } }) });
    const out = await listWorkItems("ws", { view: "team", channel: "c1", doer: "agent", dot: "approval", group: "done", limit: 50 });
    expect(request).toHaveBeenLastCalledWith("/v1/workspaces/ws/work-items?view=team&channel=c1&doer=agent&dot=approval&group=done&limit=50");
    expect(out.doneCount).toBe(3);
  });

  it("leaves empty filters out of the query string (#7268)", () => {
    expect(workItemListSearch({ view: "mine", channel: null, doer: null, dot: null })).toBe("?view=mine");
    expect(workItemListSearch({})).toBe("");
  });

  it("patches only the fields given, null clears, and reads in-progress back", async () => {
    request.mockResolvedValue({ json: () => ({ workItem: row(7, { openStatus: "in_progress", dueDate: "2026-12-20", description: "a\nb" }) }) });
    const out = await updateWorkItem("ws", 7, { openStatus: "inProgress", description: null });
    expect(request.mock.lastCall?.[0]).toBe("/v1/workspaces/ws/work-items/7");
    expect(init()?.method).toBe("PATCH");
    expect(sent()).toEqual({ openStatus: "in_progress", description: null });
    expect(out?.status).toBe("inProgress");
    expect([out?.dueDate, out?.description]).toEqual(["2026-12-20", "a\nb"]);
    await updateWorkItem("ws", 7, { title: "t", openStatus: "planned", dueDate: null });
    expect(sent()).toEqual({ title: "t", openStatus: "planned", dueDate: null });
    request.mockClear();
    await expect(updateWorkItem("ws", 7, {})).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it("adds, lists and removes participants, and tells an already-added member apart", async () => {
    const p = { memberId: "a1", kind: "agent", addedByMemberId: "h1", addedAtMs: 5 };
    request.mockResolvedValue({ json: () => ({ participant: p, created: false, runId: null }) });
    expect(await addWorkItemParticipant("ws", 3, "a1")).toEqual({ participant: p, created: false, runId: null });
    expect([request.mock.lastCall?.[0], init()?.method, sent()]).toEqual(["/v1/workspaces/ws/work-items/3/participants", "POST", { memberId: "a1" }]);
    request.mockResolvedValue({ json: () => ({ participant: p, created: true, runId: "r1" }) });
    expect((await addWorkItemParticipant("ws", 3, "a1")).runId).toBe("r1");
    request.mockResolvedValue({ json: () => ({ participants: [p, { ...p, memberId: "x", kind: "robot" }] }) });
    expect((await listWorkItemParticipants("ws", 3)).map((r) => r.memberId)).toEqual(["a1"]);
    request.mockResolvedValue({});
    await removeWorkItemParticipant("ws", 3, "a1");
    expect([request.mock.lastCall?.[0], init()?.method]).toEqual(["/v1/workspaces/ws/work-items/3/participants/a1", "DELETE"]);
  });

  it("attaches a link with the url only, confirms and detaches it, and reads the signal", async () => {
    const link = {
      id: "l1", system: "github", kind: "pr", url: "https://github.com/o/r/pull/1", attachedByKind: "agent", attachedByMemberId: "a1",
      state: "merged", stateOrigin: "external", stateAtMs: 9, countsForSignal: false, createdAtMs: 4,
    };
    request.mockResolvedValue({ json: () => ({ link }) });
    const attached = await attachWorkItemLink("ws", 3, link.url);
    expect([request.mock.lastCall?.[0], init()?.method, sent()]).toEqual(["/v1/workspaces/ws/work-items/3/links", "POST", { url: link.url }]);
    expect(attached.confirmedByMemberId).toBeNull();
    request.mockResolvedValue({ json: () => ({ link: { ...link, confirmedByMemberId: "h1", confirmedAtMs: 10, countsForSignal: true } }) });
    expect((await confirmWorkItemLink("ws", 3, "l1")).countsForSignal).toBe(true);
    expect([request.mock.lastCall?.[0], init()?.method]).toEqual(["/v1/workspaces/ws/work-items/3/links/l1/confirm", "POST"]);
    request.mockResolvedValue({ json: () => ({ links: [link, { ...link, id: "l2", system: "gitlab" }], signal: { linkId: "l1", state: "merged", stateOrigin: "external" } }) });
    const listed = await listWorkItemLinks("ws", 3);
    expect(listed.links.map((l) => l.id)).toEqual(["l1"]);
    expect(listed.signal).toEqual({ linkId: "l1", state: "merged", stateOrigin: "external" });
    request.mockResolvedValue({ json: () => ({ links: [] }) });
    expect((await listWorkItemLinks("ws", 3)).signal).toBeNull();
    request.mockResolvedValue({});
    await detachWorkItemLink("ws", 3, "l1");
    expect([request.mock.lastCall?.[0], init()?.method]).toEqual(["/v1/workspaces/ws/work-items/3/links/l1", "DELETE"]);
  });

  it("never sends a note the server would refuse for its length", async () => {
    request.mockResolvedValue({});
    await expect(postWorkItemNote("ws", 3, "😀".repeat(201))).rejects.toEqual(new WorkItemNoteRejected("tooLong"));
    await expect(postWorkItemNote("ws", 3, "   ")).rejects.toEqual(new WorkItemNoteRejected("empty"));
    expect(request).not.toHaveBeenCalled();
    await postWorkItemNote("ws", 3, `  ${"😀".repeat(200)}  `);
    expect(sent()).toEqual({ kind: "prompt", body: "😀".repeat(200) });
  });
});

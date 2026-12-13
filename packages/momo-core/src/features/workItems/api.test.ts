import { beforeEach, describe, expect, it, vi } from "vitest";

// 목록 계약(#7266): 보기 · 묶음은 쿼리로 보내고(모르는 칸은 400이라 정한 둘만), 점은 서버가 정한 `activity` 한 값에서만 켠다.
const request = vi.hoisted(() => vi.fn());
vi.mock("../../lib/api", () => ({ authedRequest: request }));
const { listWorkItems } = await import("./api");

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

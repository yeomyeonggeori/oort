import { beforeEach, describe, expect, it, vi } from "vitest";

// 목록 거르기(#7266): 서버와 같은 값 이름을 쿼리로 보내고, 빈 값은 보내지 않는다.
const request = vi.hoisted(() => vi.fn());
vi.mock("../../lib/api", () => ({ authedRequest: request }));
const { listWorkItemsFiltered, workItemListSearch } = await import("./listFilter");

beforeEach(() => request.mockReset());

describe("listWorkItemsFiltered (#7268)", () => {
  it("sends view, channel, doer, dot and group with the server's value names", async () => {
    request.mockResolvedValue({ json: () => ({ workItems: [], counts: { open: 0, done: 3 } }) });
    const out = await listWorkItemsFiltered("ws", { view: "team", channel: "c1", doer: "agent", dot: "approval", group: "done", limit: 50 });
    expect(request).toHaveBeenLastCalledWith("/v1/workspaces/ws/work-items?view=team&channel=c1&doer=agent&dot=approval&group=done&limit=50");
    expect(out.doneCount).toBe(3);
  });

  it("leaves empty filters out", () => {
    expect(workItemListSearch({ view: "mine", channel: null, doer: null, dot: null })).toBe("?view=mine");
    expect(workItemListSearch({})).toBe("");
  });
});

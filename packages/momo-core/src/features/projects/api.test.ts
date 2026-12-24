import { beforeEach, describe, expect, it, vi } from "vitest";

const request = vi.hoisted(() => vi.fn());
vi.mock("../../lib/api", async (original) => ({ ...(await original<typeof import("../../lib/api")>()), authedRequest: request }));
const { ApiError } = await import("../../lib/api");
const { listMyWork } = await import("./api");

const row = (number: number) => ({
  id: `i${number}`, number, title: `업무 ${number}`, projectId: "p", state: "open", assigneeMemberId: "a", requestedByMemberId: "a", onBehalfOfMemberId: "a",
});
const page = (nextCursor: string | null, ...numbers: number[]) => ({ json: () => ({ workItems: numbers.map(row), counts: { open: 9 }, ...(nextCursor === null ? {} : { nextCursor }) }) });
const badRequest = () => new ApiError(400, "unknown view", "bad_request");
const asked = () => request.mock.calls.map(([path]) => String(path).split("?")[1]);

beforeEach(() => request.mockReset());

describe("내 업무 읽기", () => {
  it("확인할 차례까지 든 보기를 끝까지 읽는다", async () => {
    request.mockResolvedValueOnce(page("k", 3, 2)).mockResolvedValueOnce(page(null, 1));
    expect((await listMyWork("ws")).map((i) => i.number)).toEqual([3, 2, 1]);
    expect(asked()).toEqual(["view=mine_or_confirm&limit=100", "view=mine_or_confirm&cursor=k&limit=100"]);
  });

  it("그 보기를 모르는 옛 서버(400)에서는 담당인 것만 읽고, 뒤쪽도 같은 보기로 읽는다", async () => {
    request.mockRejectedValueOnce(badRequest()).mockResolvedValueOnce(page("k", 2)).mockResolvedValueOnce(page(null, 1));
    expect((await listMyWork("ws")).map((i) => i.number)).toEqual([2, 1]);
    expect(asked()).toEqual(["view=mine_or_confirm&limit=100", "view=mine&limit=100", "view=mine&cursor=k&limit=100"]);
  });

  it("뒤쪽의 400과 다른 실패에서는 물러나지 않는다. 두 보기를 섞지 않는다", async () => {
    request.mockResolvedValueOnce(page("k", 2)).mockRejectedValueOnce(badRequest());
    await expect(listMyWork("ws")).rejects.toMatchObject({ status: 400 });
    expect(asked()).toHaveLength(2);
    request.mockReset().mockRejectedValueOnce(new ApiError(404, "gone", "not_found"));
    await expect(listMyWork("ws")).rejects.toMatchObject({ status: 404 });
    expect(asked()).toHaveLength(1);
  });
});

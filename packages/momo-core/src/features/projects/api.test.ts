import { beforeEach, describe, expect, it, vi } from "vitest";

const request = vi.hoisted(() => vi.fn());
const inbox = vi.hoisted(() => vi.fn());
vi.mock("../../lib/api", async (original) => ({ ...(await original<typeof import("../../lib/api")>()), authedRequest: request, fetchInbox: inbox }));
const { ApiError } = await import("../../lib/api");
const { listMyWork, listWorkWaiting } = await import("./api");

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

describe("인박스의 결정 대기", () => {
  it("확인할 차례와 나에게 온 업무를 한 응답에서 꺼내고, 칸이 없으면 빈 목록이다", async () => {
    const arrival = { kind: "joined", projectId: "p", projectName: "랜딩", byMemberId: null };
    inbox.mockReset().mockResolvedValueOnce({ items: [], workArrivals: [arrival] }).mockResolvedValueOnce({ items: [] });
    expect(await listWorkWaiting("ws")).toEqual({ confirmations: [], arrivals: [arrival], signals: [], notices: [] });
    expect(await listWorkWaiting("ws")).toEqual({ confirmations: [], arrivals: [], signals: [], notices: [] });
    expect(inbox.mock.calls).toEqual([["ws", { limit: 1 }], ["ws", { limit: 1 }]]);
  });

  it("인박스가 없는 옛 서버(404)는 빈 목록이고, 다른 실패는 실패다", async () => {
    inbox.mockReset().mockRejectedValueOnce(new ApiError(404, "gone", "not_found")).mockRejectedValueOnce(new ApiError(500, "x"));
    expect(await listWorkWaiting("ws")).toEqual({ confirmations: [], arrivals: [] });
    await expect(listWorkWaiting("ws")).rejects.toMatchObject({ status: 500 });
  });
});

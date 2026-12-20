import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../lib/api";
import { WireShapeError } from "../../lib/wire";
import { installCoreHost, resetCoreHost, type SessionPort } from "../../runtime/host";
import {
  listChannelMemoryTopics, listWorkspaceMemoryTopics,
  readChannelMemoryTopicsPage, readWorkspaceMemoryTopicsPage,
} from "./api";
import {
  describeMemoryTopicItemCount, MEMORY_TOPIC_DETAIL_JUDGMENT_CAP, MEMORY_TOPIC_LIST_JUDGMENT_CAP,
} from "./topics";

const WS = "00000000-0000-7000-8000-000000000001", CH = "00000000-0000-7000-8000-000000000201";
const CH_EMPTY = "00000000-0000-7000-8000-000000000202", TOPIC = "00000000-0000-7000-8000-000000000801";
const ITEM = "00000000-0000-7000-8000-000000000691", MSG = "00000000-0000-7000-8000-000000000301";

function installHost(): void {
  const noop = () => {};
  const session: SessionPort = {
    getAccessToken: () => "session-1", getRefreshToken: () => null, getPersistedSession: () => null,
    applyLogin: noop, applyRotation: noop, markAuthExpired: noop, clearSession: noop,
  };
  installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const topicWire = (overrides: Record<string, unknown> = {}) => ({
  id: TOPIC, channelId: CH, depth: 0, name: "릴리스 일정", path: ["릴리스 일정"], itemCount: 3,
  latestItemAtMs: 1_800_000_000_000, evidence: [{ itemId: ITEM, messageId: MSG, channelId: CH, seq: 7 }],
  ...overrides,
});

afterEach(() => { vi.unstubAllGlobals(); resetCoreHost(); });

describe("memory topics list and paging (#7817)", () => {
  it("reads channel and workspace topic endpoints, strips stray counts, and rejects bad wire shapes", async () => {
    installHost();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(200, { topics: [topicWire({ hiddenCount: 9, totalCount: 12 })], nextCursor: "cur-1" }))
      .mockResolvedValueOnce(json(200, { channels: [{ channelId: CH_EMPTY, topics: [] }, { channelId: CH, topics: [topicWire()] }] }));
    vi.stubGlobal("fetch", fetchMock);

    const chPage = await listChannelMemoryTopics(WS, CH, { cursor: "cur-0", limit: 10 });
    expect(chPage.nextCursor).toBe("cur-1");
    expect(chPage.topics[0]).toMatchObject({ id: TOPIC, name: "릴리스 일정", itemCount: 3 });
    expect("hiddenCount" in chPage.topics[0] || "totalCount" in chPage.topics[0]).toBe(false);
    expect(fetchMock).toHaveBeenNthCalledWith(1, `https://oort.test/v1/workspaces/${WS}/channels/${CH}/memory/topics?cursor=cur-0&limit=10`, expect.anything());

    const wsPage = await listWorkspaceMemoryTopics(WS, { limit: 5 });
    expect(wsPage.channels.map((g) => g.channelId)).toEqual([CH]);
    expect(fetchMock).toHaveBeenNthCalledWith(2, `https://oort.test/v1/workspaces/${WS}/memory/topics?limit=5`, expect.anything());

    for (const bad of [topicWire({ itemCount: 0 }), topicWire({ depth: 4 }), topicWire({ evidence: [{ itemId: ITEM, messageId: MSG, channelId: CH, seq: 1.5 }] })]) {
      vi.stubGlobal("fetch", vi.fn(async () => json(200, { topics: [bad] })));
      await expect(listChannelMemoryTopics(WS, CH)).rejects.toBeInstanceOf(WireShapeError);
    }
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 404 })));
    await expect(listWorkspaceMemoryTopics(WS)).rejects.toMatchObject({ status: 404 });
    vi.stubGlobal("fetch", vi.fn(async () => json(403, { error: { message: "human only" } })));
    await expect(listChannelMemoryTopics(WS, CH)).rejects.toBeInstanceOf(ApiError);
  });

  it("follows nextCursor past an empty first channel page to show the next visible topic and stops on the last page", async () => {
    installHost();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(200, { topics: [], nextCursor: "cur-1" }))
      .mockResolvedValueOnce(json(200, { topics: [topicWire()] }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await readChannelMemoryTopicsPage(WS, CH, { limit: 20 });
    expect(result).toMatchObject({ hasMore: false, pagesRead: 2 });
    expect(result.topics.map((t) => t.id)).toEqual([TOPIC]);
    expect(result.nextCursor).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(2, `https://oort.test/v1/workspaces/${WS}/channels/${CH}/memory/topics?cursor=cur-1&limit=20`, expect.anything());

    const emptyAll = vi.fn()
      .mockResolvedValueOnce(json(200, { topics: [], nextCursor: "cur-a" }))
      .mockResolvedValueOnce(json(200, { topics: [] }));
    vi.stubGlobal("fetch", emptyAll);
    expect(await readChannelMemoryTopicsPage(WS, CH)).toEqual({ topics: [], hasMore: false, pagesRead: 2 });
    expect(emptyAll).toHaveBeenCalledTimes(2);
  });

  it("follows empty workspace pages, keeps remaining cursor, and guards repeated cursors and walk caps", async () => {
    installHost();
    const wsFetch = vi.fn()
      .mockResolvedValueOnce(json(200, { channels: [], nextCursor: "cur-1" }))
      .mockResolvedValueOnce(json(200, { channels: [{ channelId: CH, topics: [topicWire()] }], nextCursor: "cur-2" }));
    vi.stubGlobal("fetch", wsFetch);
    const wsRes = await readWorkspaceMemoryTopicsPage(WS);
    expect(wsRes).toMatchObject({ hasMore: true, nextCursor: "cur-2", pagesRead: 2 });
    expect(wsRes.channels).toHaveLength(1);

    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(json(200, { channels: [], nextCursor: "same-1" }))
      .mockResolvedValueOnce(json(200, { channels: [], nextCursor: "same-1" })));
    expect(await readWorkspaceMemoryTopicsPage(WS)).toEqual({ channels: [], hasMore: false, pagesRead: 2 });

    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(json(200, { topics: [], nextCursor: "cur-1" }))
      .mockResolvedValueOnce(json(200, { topics: [], nextCursor: "cur-2" })));
    expect(await readChannelMemoryTopicsPage(WS, CH, { maxEmptyPages: 1 })).toEqual({ topics: [], nextCursor: "cur-2", hasMore: true, pagesRead: 2 });
  });

  it("never asserts a capped or partial topic itemCount as an exact total", () => {
    expect(describeMemoryTopicItemCount(MEMORY_TOPIC_LIST_JUDGMENT_CAP, "list")).toEqual({ confirmedCount: 300, atCap: true, isExactTotal: false });
    expect(describeMemoryTopicItemCount(299, "list")).toEqual({ confirmedCount: 299, atCap: false, isExactTotal: false });
    expect(describeMemoryTopicItemCount(300, "detail")).toEqual({ confirmedCount: 300, atCap: false, isExactTotal: false });
    expect(describeMemoryTopicItemCount(MEMORY_TOPIC_DETAIL_JUDGMENT_CAP, "detail")).toEqual({ confirmedCount: 1500, atCap: true, isExactTotal: false });
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../lib/api";
import { nextSessionEpoch } from "../../lib/sessionStamp";
import { WireShapeError } from "../../lib/wire";
import { installCoreHost, resetCoreHost, type SessionPort } from "../../runtime/host";
import { createDeferred } from "../../testkit";
import {
  createMemoryTopicReader, getMemoryTopic,
  listChannelMemoryTopics, listWorkspaceMemoryTopics,
  readChannelMemoryTopicsPage, readWorkspaceMemoryTopicsPage,
} from "./api";
import {
  describeMemoryTopicDetail, describeMemoryTopicItemCount, followEmptyTopicPages,
  mergeMemoryTopicGroups, parseMemoryTopicDetailResponse,
} from "./topics";

const WS = "00000000-0000-7000-8000-000000000001", CH = "00000000-0000-7000-8000-000000000201";
const CH_EMPTY = "00000000-0000-7000-8000-000000000202", TOPIC = "00000000-0000-7000-8000-000000000801";
const ITEM = "00000000-0000-7000-8000-000000000691", MSG = "00000000-0000-7000-8000-000000000301";

interface HostState {
  token: string | null;
  server: string;
  workspaceId: string;
  memberId: string | null;
}

function installHost(initial: Partial<HostState> = {}): HostState {
  const state: HostState = {
    token: "session-1",
    server: "https://oort.test",
    workspaceId: WS,
    memberId: "00000000-0000-7000-8000-000000000101",
    ...initial,
  };
  const noop = () => {};
  const session: SessionPort = {
    getAccessToken: () => state.token,
    getRefreshToken: () => null,
    getPersistedSession: () =>
      state.memberId === null
        ? null
        : {
            refreshToken: "rt-1",
            realtimeWebSocketUrl: `${state.server}/rt`,
            member: {
              id: state.memberId,
              workspaceId: state.workspaceId,
              kind: "human",
              displayName: "Member",
              handle: "member",
            },
          },
    applyLogin: noop,
    applyRotation: noop,
    markAuthExpired: noop,
    clearSession: noop,
  };
  installCoreHost({
    apiBase: () => state.server,
    absoluteApiBase: () => state.server,
    buildMode: () => "test",
    session,
  });
  return state;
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

  it("treats every positive topic itemCount as a confirmed lower bound, never an exact total or inferred cap", () => {
    for (const count of [1, 3, 299, 300, 1500]) {
      const view = describeMemoryTopicItemCount(count);
      expect(view).toEqual({ confirmedCount: count, isLowerBound: true, isExactTotal: false });
      expect("atCap" in view).toBe(false);
    }
  });

  it("rejects with the abort error instead of returning stale results when AbortSignal fires before or after a page resolves", async () => {
    installHost();

    // Pre-aborted signal with a custom reason: no fetch is sent.
    const preAborted = new AbortController();
    const customReason = new Error("switched-channel");
    preAborted.abort(customReason);
    const neverFetch = vi.fn();
    vi.stubGlobal("fetch", neverFetch);
    await expect(readChannelMemoryTopicsPage(WS, CH, { signal: preAborted.signal })).rejects.toBe(customReason);
    expect(neverFetch).not.toHaveBeenCalled();

    // Post-response abort on visible topics, last empty page, and empty page with nextCursor.
    for (const body of [
      { topics: [topicWire()], nextCursor: "cur-1" },
      { topics: [] },
      { topics: [], nextCursor: "cur-1" },
    ]) {
      const controller = new AbortController();
      const fetchMock = vi.fn(async () => {
        controller.abort();
        return json(200, body);
      });
      vi.stubGlobal("fetch", fetchMock);
      await expect(readChannelMemoryTopicsPage(WS, CH, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }

    // Signal without `.reason` still rejects with an AbortError.
    const reasonlessSignal = { aborted: true, reason: undefined } as unknown as AbortSignal;
    const directFetch = vi.fn(async () => ({ topics: [topicWire()], nextCursor: undefined as string | undefined }));
    await expect(
      followEmptyTopicPages(directFetch, (page) => page.topics.length > 0, { signal: reasonlessSignal })
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(directFetch).not.toHaveBeenCalled();
  });

  it("stops multi-page topic walks when the session switches or rotates epoch mid-flight, and continues while the session stays pinned", async () => {
    // Negative control 1: channel walk switches account + server after empty page 1 — never leaks cursor/ids to account B.
    const chState = installHost({ token: "token-a", server: "https://a.oort.test", memberId: "00000000-0000-7000-8000-000000000101" });
    const chFetch = vi.fn(async () => {
      chState.token = "token-b";
      chState.server = "https://b.oort.test";
      chState.memberId = "00000000-0000-7000-8000-000000000102";
      return json(200, { topics: [], nextCursor: "sealed-a-1" });
    });
    vi.stubGlobal("fetch", chFetch);
    await expect(readChannelMemoryTopicsPage(WS, CH)).rejects.toMatchObject({ name: "AbortError" });
    expect(chFetch).toHaveBeenCalledTimes(1);

    // Negative control 2: session switch while visible topics page 1 is in flight rejects stale topics.
    const visibleState = installHost({ token: "token-a", server: "https://a.oort.test", memberId: "00000000-0000-7000-8000-000000000101" });
    const visibleFetch = vi.fn(async () => {
      visibleState.memberId = "00000000-0000-7000-8000-000000000102";
      return json(200, { topics: [topicWire()] });
    });
    vi.stubGlobal("fetch", visibleFetch);
    await expect(readChannelMemoryTopicsPage(WS, CH)).rejects.toMatchObject({ name: "AbortError" });
    expect(visibleFetch).toHaveBeenCalledTimes(1);

    // Negative control 3: workspace walk bumps session epoch (sign-out / re-login) during page 1 — stops before page 2.
    installHost({ token: "token-a", server: "https://a.oort.test", memberId: "00000000-0000-7000-8000-000000000101" });
    const wsFetch = vi.fn(async () => {
      nextSessionEpoch();
      return json(200, { channels: [], nextCursor: "sealed-ws-1" });
    });
    vi.stubGlobal("fetch", wsFetch);
    await expect(readWorkspaceMemoryTopicsPage(WS)).rejects.toMatchObject({ name: "AbortError" });
    expect(wsFetch).toHaveBeenCalledTimes(1);

    // Positive control: unchanged session follows empty page 1 to visible page 2 with the same pinned server & token.
    installHost({ token: "token-a", server: "https://a.oort.test", memberId: "00000000-0000-7000-8000-000000000101" });
    const steadyFetch = vi.fn()
      .mockResolvedValueOnce(json(200, { channels: [], nextCursor: "cur-1" }))
      .mockResolvedValueOnce(json(200, { channels: [{ channelId: CH, topics: [topicWire()] }] }));
    vi.stubGlobal("fetch", steadyFetch);
    const steadyResult = await readWorkspaceMemoryTopicsPage(WS);
    expect(steadyResult).toMatchObject({ hasMore: false, pagesRead: 2 });
    expect(steadyResult.channels).toHaveLength(1);
    expect(steadyFetch).toHaveBeenCalledTimes(2);
    for (const call of steadyFetch.mock.calls) {
      expect(call[0]).toMatch(/^https:\/\/a\.oort\.test\//);
      expect((call[1] as RequestInit).cache).toBe("no-store");
      expect(new Headers((call[1] as RequestInit).headers).get("Authorization")).toBe("Bearer token-a");
    }
  });

  it("deduplicates duplicate topic ids within a page and across repeated pages (#7903)", async () => {
    installHost();
    vi.stubGlobal("fetch", vi.fn(async () => json(200, { topics: [topicWire(), topicWire()] })));
    const page = await readChannelMemoryTopicsPage(WS, CH);
    expect(page.topics).toHaveLength(1);
    const merged = mergeMemoryTopicGroups([{ channelId: CH, topics: page.topics }], [{ channelId: CH, topics: [topicWire(), topicWire({ id: "00000000-0000-7000-8000-000000000802", name: "배포 절차" })] }]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.topics.map((t) => t.id)).toEqual([TOPIC, "00000000-0000-7000-8000-000000000802"]);
  });
});

const TOPIC_2 = "00000000-0000-7000-8000-000000000802";
const CH_PRIVATE = "00000000-0000-7000-8000-000000000203", CH_ARCHIVED = "00000000-0000-7000-8000-000000000204";
const notFoundBody = { error: { code: "NOT_FOUND", message: "topic not found" } };

describe("single memory topic read (#7893)", () => {
  it("reads GET memory/topics/{topicId}, distinguishes missing summary from empty list, and treats itemCount as lower bound", async () => {
    installHost();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(200, { topic: topicWire({ parentId: TOPIC_2, depth: 1, path: ["릴리스", "릴리스 일정"], itemCount: 1500, summary: "금요일 배포 확정", summaryCreatedAtMs: 1_800_000_000_500, hiddenCount: 4, totalCount: 1600, messageBody: "비밀 원문", preview: "미리보기" }) }))
      .mockResolvedValueOnce(json(200, { topic: topicWire({ itemCount: 2 }) }))
      .mockResolvedValueOnce(json(200, { topic: topicWire({ summary: "요약 있음", evidence: [] }) }))
      .mockResolvedValueOnce(json(200, { topic: topicWire({ summary: "  ", summaryCreatedAtMs: 1_800_000_000_900, evidence: [] }) }))
      .mockResolvedValueOnce(json(200, { topics: [] }));
    vi.stubGlobal("fetch", fetchMock);

    const full = await getMemoryTopic(WS, TOPIC);
    expect(full).toEqual({
      id: TOPIC, channelId: CH, parentId: TOPIC_2, depth: 1, name: "릴리스 일정", path: ["릴리스", "릴리스 일정"],
      itemCount: 1500, summary: "금요일 배포 확정", summaryCreatedAtMs: 1_800_000_000_500,
      latestItemAtMs: 1_800_000_000_000, evidence: [{ itemId: ITEM, messageId: MSG, channelId: CH, seq: 7 }],
    });
    expect("hiddenCount" in full || "totalCount" in full || "messageBody" in full || "preview" in full).toBe(false);
    expect(describeMemoryTopicDetail(full)).toEqual({ topic: full, count: { confirmedCount: 1500, isLowerBound: true, isExactTotal: false }, hasSummary: true, hasEvidence: true });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect([url, init.method, init.body, init.cache]).toEqual([`https://oort.test/v1/workspaces/${WS}/memory/topics/${TOPIC}`, undefined, undefined, "no-store"]);

    const noSum = describeMemoryTopicDetail(await getMemoryTopic(WS, TOPIC));
    expect(noSum).toMatchObject({ hasSummary: false, hasEvidence: true, count: { confirmedCount: 2, isLowerBound: true, isExactTotal: false } });
    expect(noSum.topic.summary).toBeUndefined();
    expect(describeMemoryTopicDetail(await getMemoryTopic(WS, TOPIC))).toMatchObject({ hasSummary: true, hasEvidence: false, topic: { evidence: [] } });
    const blankSum = describeMemoryTopicDetail(await getMemoryTopic(WS, TOPIC));
    expect(blankSum).toMatchObject({ hasSummary: false, hasEvidence: false });
    expect([blankSum.topic.summary, blankSum.topic.summaryCreatedAtMs]).toEqual([undefined, undefined]);
    expect(await readChannelMemoryTopicsPage(WS, CH)).toEqual({ topics: [], hasMore: false, pagesRead: 1 });

    for (const bad of [
      {}, { topic: null }, { topic: topicWire({ itemCount: 0 }) }, { topic: topicWire({ name: "  " }) },
      { topic: topicWire({ path: [] }) }, { topic: topicWire({ latestItemAtMs: 1.5 }) },
      { topic: topicWire({ summary: 123 }) }, { topic: topicWire({ parentId: "" }) },
      { topic: topicWire({ evidence: [{ itemId: ITEM, messageId: MSG, channelId: CH, seq: -1 }] }) },
    ]) {
      vi.stubGlobal("fetch", vi.fn(async () => json(200, bad)));
      await expect(getMemoryTopic(WS, TOPIC)).rejects.toBeInstanceOf(WireShapeError);
    }
    await expect(getMemoryTopic(WS, "  ")).rejects.toBeInstanceOf(WireShapeError);
    const ac = new AbortController(), reason = new Error("topic-cancelled"), neverFetch = vi.fn();
    ac.abort(reason);
    vi.stubGlobal("fetch", neverFetch);
    await expect(getMemoryTopic(WS, TOPIC, { signal: ac.signal })).rejects.toBe(reason);
    expect(neverFetch).not.toHaveBeenCalled();
  });

  it("clears previous topic name and itemCount on 404 across guest floor, deletion, revocation, missing topic, and switch-off", async () => {
    installHost();
    for (const deny of [json(404, notFoundBody), json(404, notFoundBody), json(404, notFoundBody), json(404, notFoundBody), new Response("", { status: 404 })]) {
      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(json(200, { topic: topicWire({ name: "비공개 릴리스 계획", itemCount: 12 }) }))
        .mockResolvedValueOnce(deny)
        .mockResolvedValueOnce(json(500, { error: { message: "transient" } })));
      const reader = createMemoryTopicReader();
      await reader.read(WS, TOPIC);
      expect(reader.topic()).toMatchObject({ name: "비공개 릴리스 계획", itemCount: 12 });
      expect(await reader.read(WS, TOPIC)).toMatchObject({ applied: true, state: { status: "denied", deniedStatus: 404 } });
      expect([reader.topic(), reader.detail()]).toEqual([null, null]);
      const snap = JSON.stringify(reader.getState());
      expect(snap).not.toContain("비공개 릴리스 계획");
      expect(snap).not.toContain("12");
      expect(await reader.read(WS, TOPIC)).toMatchObject({ applied: false, discardReason: "denied_lock", state: { status: "denied" } });
      expect(reader.topic()).toBeNull();
    }
  });

  it("discards late responses after topic switch, rejects mismatched topicId, never accumulates itemCount on re-read, and aborts on session switch", async () => {
    const host = installHost();
    const slowA = createDeferred<Response>(), fastB = createDeferred<Response>();
    vi.stubGlobal("fetch", vi.fn((url: RequestInfo | URL) => (String(url).endsWith(TOPIC) ? slowA.promise : fastB.promise)));
    const reader = createMemoryTopicReader();
    const pA = reader.read(WS, TOPIC), pB = reader.read(WS, TOPIC_2);
    fastB.resolve(json(200, { topic: topicWire({ id: TOPIC_2, name: "전환된 주제", itemCount: 4 }) }));
    await expect(pB).resolves.toMatchObject({ applied: true, state: { status: "granted" } });
    expect(reader.topic()).toMatchObject({ id: TOPIC_2, name: "전환된 주제", itemCount: 4 });
    slowA.resolve(json(200, { topic: topicWire({ id: TOPIC, name: "늦게 온 이전 주제", itemCount: 99 }) }));
    await expect(pA).resolves.toMatchObject({ applied: false, discardReason: "scope_mismatch" });
    expect(reader.topic()).toMatchObject({ id: TOPIC_2, name: "전환된 주제", itemCount: 4 });
    expect(JSON.stringify(reader.getState())).not.toContain("늦게 온 이전 주제");

    expect(() => parseMemoryTopicDetailResponse({ topic: topicWire({ id: TOPIC_2 }) }, TOPIC)).toThrow(WireShapeError);
    expect(parseMemoryTopicDetailResponse({ topic: topicWire({ id: TOPIC }) }, TOPIC.toUpperCase()).id).toBe(TOPIC);
    vi.stubGlobal("fetch", vi.fn(async () => json(200, { topic: topicWire({ id: TOPIC_2, name: "다른 주제", itemCount: 8 }) })));
    await expect(getMemoryTopic(WS, TOPIC)).rejects.toBeInstanceOf(WireShapeError);
    await reader.read(WS, TOPIC);
    expect(reader.topic()).toBeNull();

    const rereadFetch = vi.fn()
      .mockResolvedValueOnce(json(200, { topic: topicWire({ itemCount: 3 }) }))
      .mockResolvedValueOnce(json(200, { topic: topicWire({ itemCount: 3 }) }))
      .mockResolvedValueOnce(json(200, { topic: topicWire({ itemCount: 2 }) }));
    vi.stubGlobal("fetch", rereadFetch);
    const sameReader = createMemoryTopicReader();
    await sameReader.read(WS, TOPIC);
    expect(sameReader.topic()?.itemCount).toBe(3);
    await sameReader.read(WS, TOPIC);
    expect(sameReader.topic()).toMatchObject({ itemCount: 3, evidence: [{ itemId: ITEM, messageId: MSG, channelId: CH, seq: 7 }] });
    await sameReader.read(WS, TOPIC);
    expect(sameReader.topic()?.itemCount).toBe(2);
    expect(rereadFetch).toHaveBeenCalledTimes(3);

    const inflight = createDeferred<Response>();
    vi.stubGlobal("fetch", vi.fn(() => inflight.promise));
    const direct = getMemoryTopic(WS, TOPIC);
    host.memberId = "00000000-0000-7000-8000-000000000102";
    nextSessionEpoch();
    inflight.resolve(json(200, { topic: topicWire() }));
    await expect(direct).rejects.toMatchObject({ name: "AbortError" });
    sameReader.syncSession();
    expect(sameReader.topic()).toBeNull();
  });

  it("blocks late 200 after faster revocation, contrasts repeated calls, and keeps only server-allowed scope for guest, archived, and private channels", async () => {
    installHost();
    for (const status of [404, 403] as const) {
      const slow200 = createDeferred<Response>();
      let call = 0;
      const fetchMock = vi.fn(() => (++call === 1 ? slow200.promise : Promise.resolve(json(status, { error: { message: "denied" } }))));
      vi.stubGlobal("fetch", fetchMock);
      const reader = createMemoryTopicReader();
      const first = reader.read(WS, TOPIC), second = reader.read(WS, TOPIC);
      await expect(second).resolves.toMatchObject({ applied: true, state: { status: "denied", deniedStatus: status } });
      slow200.resolve(json(200, { topic: topicWire({ name: "회수 직전 비공개 주제", itemCount: 17 }) }));
      await expect(first).resolves.toMatchObject({ applied: false, discardReason: "denied_lock" });
      expect(reader.topic()).toBeNull();
      expect(JSON.stringify(reader.getState())).not.toContain("회수 직전 비공개 주제");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    }

    const twiceFetch = vi.fn(async () => json(200, { topic: topicWire({ itemCount: 5 }) }));
    vi.stubGlobal("fetch", twiceFetch);
    expect(await getMemoryTopic(WS, TOPIC)).toEqual(await getMemoryTopic(WS, TOPIC));
    expect(twiceFetch).toHaveBeenCalledTimes(2);

    const scopeFetch = vi.fn()
      .mockResolvedValueOnce(json(200, { topic: topicWire({ itemCount: 1, guestJoinedAt: 100, hiddenCount: 6 }) }))
      .mockResolvedValueOnce(json(200, { topic: topicWire({ channelId: CH_ARCHIVED, name: "보관 채널 결정", archived: true, totalCount: 10 }) }))
      .mockResolvedValueOnce(json(200, { topic: topicWire({ channelId: CH_PRIVATE, name: "비공개 채널 결정", itemCount: 4 }) }))
      .mockResolvedValueOnce(json(404, notFoundBody));
    vi.stubGlobal("fetch", scopeFetch);

    const guestDetail = describeMemoryTopicDetail(await getMemoryTopic(WS, TOPIC));
    expect(guestDetail).toMatchObject({ hasSummary: false, hasEvidence: true, count: { confirmedCount: 1, isLowerBound: true, isExactTotal: false } });
    expect("guestJoinedAt" in guestDetail.topic || "hiddenCount" in guestDetail.topic).toBe(false);
    const archived = await getMemoryTopic(WS, TOPIC);
    expect(archived).toMatchObject({ channelId: CH_ARCHIVED, name: "보관 채널 결정" });
    expect("archived" in archived || "totalCount" in archived).toBe(false);
    const privReader = createMemoryTopicReader();
    await privReader.read(WS, TOPIC);
    expect(privReader.topic()).toMatchObject({ channelId: CH_PRIVATE, name: "비공개 채널 결정", itemCount: 4 });
    await privReader.read(WS, TOPIC);
    expect(privReader.topic()).toBeNull();
    expect(JSON.stringify(privReader.getState())).not.toContain("비공개 채널 결정");
    for (const [, init] of scopeFetch.mock.calls as Array<[string, RequestInit]>) {
      expect(init.method).toBeUndefined();
      expect(init.body).toBeUndefined();
      expect(init.cache).toBe("no-store");
    }
  });
});

import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../testkit";
import { projectDetailFromWire } from "./model";
import { isProjectNews, newsCardsFromWire, newsChannelFromWire, newsRoom, ProjectNews } from "./news";
import { projectNewsFor, setNewsChannel } from "./newsApi";

const request = vi.hoisted(() => vi.fn());
vi.mock("../../lib/api", () => ({ authedRequest: request }));

const id = (n: number) => "0190aaaa-0000-7000-8000-" + String(n).padStart(12, "0");
const row = { messageId: id(1), title: "안내문 쓰기", result: "세 문단", done: true };
const answer = { cards: [row] };
const linked = { linked: true, stopped: false, channelId: id(3), name: "배송", kind: "public" };
const settle = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

describe("업무 소식", () => {
  it("시스템 글과 같은 표시를 흉내 낸 글, 지운 글을 가린다", () => {
    const message = { type: "system", props: { kind: "project_news", source: "server.project_news.v1", announce: true } } as const;
    expect(isProjectNews(message)).toBe(true);
    expect(isProjectNews({ ...message, type: "text" })).toBe(false);
    expect(isProjectNews({ ...message, state: "deleted" })).toBe(false);
    expect(isProjectNews({ type: "system" })).toBe(false);
  });

  it("다음 단계가 빠진 답을 버리고 두 값이 함께 있을 때만 열 수 있다", () => {
    const cards = newsCardsFromWire({ cards: [
      { ...row, number: 3 }, { ...row, messageId: id(2), done: false },
      { ...row, messageId: id(3), done: false, stageName: "확인", projectId: id(7), number: 17, result: "a\nb" },
      { ...row, messageId: id(4), title: 5 }, null,
    ] });
    expect(cards.size).toBe(2);
    expect(cards.get(id(1))?.item).toBeUndefined();
    expect(cards.get(id(3))).toMatchObject({ item: { projectId: id(7), number: 17 }, stageName: "확인", result: "a b" });
  });

  it("이끄는 사람에게만 보이고 빠진 이름은 채우지 않는다", () => {
    const detail = (myRole: string) => projectDetailFromWire({
      project: { id: id(8), name: "배송", myRole }, newsChannel: linked, members: [], stages: [], milestones: [],
    });
    expect(detail("lead").newsChannel?.channel?.name).toBe("배송");
    expect(detail("member").newsChannel).toBeUndefined();
    expect(newsChannelFromWire({ linked: true, stopped: true, name: "가린 이름" })).toEqual({ linked: true, stopped: true });
    expect(newsChannelFromWire({ linked: false, stopped: true })).toBeUndefined();
    expect(newsChannelFromWire(undefined)).toBeUndefined();
  });

  it("채널별로 중복 없이 50개씩만 보내고 디스크 캐시를 끈다", async () => {
    request.mockResolvedValue({ json: () => answer });
    const news = projectNewsFor(id(2), id(3));
    news.connect();
    for (let i = 1; i <= 51; i++) news.watch(id(i), vi.fn());
    news.watch(id(1).toUpperCase(), vi.fn());
    news.watch("bad", vi.fn());
    await settle();
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0]?.[0]).toBe(`/v1/workspaces/${id(2)}/channels/${id(3)}/project-news/lookup`);
    expect(request.mock.calls[0]?.[1]).toMatchObject({ method: "POST", cache: "no-store" });
    expect(request.mock.calls.map(([, init]) => JSON.parse(init.body).messageIds.length)).toEqual([50, 1]);
    expect(news.read(id(1))?.title).toBe(row.title);
    expect(news.read(id(2))).toBeUndefined();
    news.disconnect();
  });

  it("편집 뒤 늦은 답을 버린다", async () => {
    const old = createDeferred<unknown>();
    const lookup = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValue({ cards: [] });
    const news = new ProjectNews(lookup);
    news.watch(id(1), vi.fn());
    news.connect();
    await settle();
    news.edited(id(1).toUpperCase());
    await settle();
    old.resolve(answer);
    await settle();
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(news.read(id(1))).toBeUndefined();
    news.disconnect();
  });

  it("편집 · 끊김 때 바로 비우고 재연결 때만 새로 읽는다", async () => {
    const lookup = vi.fn().mockResolvedValue(answer);
    const news = new ProjectNews(lookup);
    const close = news.watch(id(1), vi.fn());
    news.connect();
    await settle();
    expect(news.read(id(1))?.title).toBe(row.title);
    news.edited(id(1));
    expect(news.read(id(1))).toBeUndefined();
    await settle();
    expect(news.read(id(1))?.title).toBe(row.title);
    news.disconnect();
    expect(news.read(id(1))).toBeUndefined();
    news.edited(id(1));
    await settle();
    expect(lookup).toHaveBeenCalledTimes(2);
    news.connect();
    await settle();
    expect(lookup).toHaveBeenCalledTimes(3);
    close();
    expect(news.read(id(1))).toBeUndefined();
  });

  it("기밀 전환 등으로 조회가 거절되면 비우고 보관 · 나간 채널은 읽지 않는다", async () => {
    const room = { id: id(2), workspaceId: id(1), kind: "private", muted: false } as const;
    expect(newsRoom(room)).toBe(true);
    expect(newsRoom({ ...room, archivedAtMs: 1 })).toBe(false);
    expect(newsRoom({ ...room, kind: "dm" })).toBe(false);
    expect(newsRoom({ ...room, isConfidential: true })).toBe(false);
    expect(newsRoom(null)).toBe(false);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const news = new ProjectNews(vi.fn().mockResolvedValueOnce(answer).mockRejectedValue(new Error("404")));
      news.watch(id(1), vi.fn());
      news.connect();
      await settle();
      expect(news.read(id(1))?.title).toBe(row.title);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(news.read(id(1))).toBeUndefined();
      news.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  it("붐비거나 끊겨 못 물었으면 30초를 기다리지 않고 다시 묻는다", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const cases: [unknown, number, number][] = [
        [new Error("끊김"), 3_000, 2],
        [Object.assign(new Error("붐빔"), { status: 503 }), 3_000, 2],
        [Object.assign(new Error("많음"), { status: 429, retryAfterSeconds: 8 }), 7_900, 1],
        [Object.assign(new Error("없음"), { status: 404 }), 29_000, 1],
      ];
      for (const [error, wait, asked] of cases) {
        const lookup = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(answer);
        const news = new ProjectNews(lookup);
        news.watch(id(1), vi.fn());
        news.connect();
        await settle();
        expect(news.read(id(1))).toBeUndefined();
        await vi.advanceTimersByTimeAsync(wait);
        expect(lookup).toHaveBeenCalledTimes(asked);
        expect(news.read(id(1))?.title).toBe(asked === 2 ? row.title : undefined);
        news.disconnect();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(lookup).toHaveBeenCalledTimes(asked);
      }
      // 계속 못 물으면 3 · 6 · 12초 뒤까지만 서두르고, 그다음은 30초 차례를 따른다.
      const lookup = vi.fn().mockRejectedValue(new Error("끊김"));
      const news = new ProjectNews(lookup);
      news.watch(id(1), vi.fn());
      news.connect();
      await vi.advanceTimersByTimeAsync(29_000);
      expect(lookup).toHaveBeenCalledTimes(4);
      news.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  it("채널 하나 또는 null만 저장한다", async () => {
    for (const channelId of [id(3), null]) {
      request.mockResolvedValueOnce({ json: () => ({ newsChannel: channelId ? linked : { linked: false, stopped: false } }) });
      await setNewsChannel(id(1), id(2), channelId);
      expect(request).toHaveBeenLastCalledWith(`/v1/workspaces/${id(1)}/projects/${id(2)}/news-channel`,
        expect.objectContaining({ method: "PUT", body: JSON.stringify({ channelId }) }));
    }
  });
});

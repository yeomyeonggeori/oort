// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { RealtimeHandle } from "@momo/core/lib/realtimeEvents";
import { createDeferred } from "@momo/core/testkit";
import { useTimeline } from "./useTimeline";

const api = vi.hoisted(() => ({ fetchMessages: vi.fn(), authedRequest: vi.fn() }));
vi.mock("@momo/core/lib/api", async (original) => ({
  ...await original<typeof import("@momo/core/lib/api")>(),
  ...api,
  fetchReactionSnapshot: async () => ({ reactions: [] }),
  fetchChannelPins: async () => ({ pins: [] }),
  fetchMessageUnfurls: async () => ({ unfurls: [] }),
}));

afterEach(cleanup);

it("방 구독의 끊김 · 재연결 · 편집으로 카드를 회수하고 원래 글은 바꾸지 않는다", async () => {
  const channelId = "0190aaaa-0000-7000-8000-000000000001";
  const id = "0190aaaa-0000-7000-8000-000000000002";
  const props = { kind: "project_news", source: "server.project_news.v1", announce: true };
  const message = { id, channelId, props, type: "system" as const, body: "업무 소식이 있어요",
    authorMemberId: "server", seq: 1, hlcTs: 1, hlcCount: 0, createdAtMs: 1 };
  api.fetchMessages.mockResolvedValue({ messages: [message] });
  const card = { messageId: id, title: "연두색 리본", result: "배송", done: true };
  const edited = createDeferred<unknown>();
  api.authedRequest.mockResolvedValue({ json: () => ({ cards: [card] }) });
  type Handlers = Parameters<RealtimeHandle["subscribeChannel"]>[2];
  let handlers!: Handlers;
  const rail = {
    subscribeChannel: (_ws: string, _room: string, next: Handlers) => {
      handlers = next;
      next.onAttachedLive?.();
      return () => {};
    },
  } as unknown as RealtimeHandle;
  const { result, unmount } = renderHook(() => useTimeline(rail, "ws", channelId, "me"));
  const news = result.current.projectNews!;
  const off = news.watch(id, vi.fn());
  await waitFor(() => expect(news.read(id)?.title).toBe(card.title));
  expect(JSON.stringify(result.current.state)).not.toContain(card.title);
  act(() => handlers.onInterrupted?.());
  expect(news.read(id)).toBeUndefined();
  act(() => handlers.onSubscribed({ recovered: true }));
  await waitFor(() => expect(news.read(id)?.title).toBe(card.title));
  api.authedRequest.mockReturnValueOnce(edited.promise);
  act(() => handlers.onMessage({
    type: "message.edited", v: 1, ts: 2, seq: 1,
    payload: { id, props, seq: 1, channel_id: channelId, type: "system", body: message.body,
      author_member_id: "server", hlc_ts: 2, hlc_count: 0, edited_at_ms: 2 },
  }));
  expect(news.read(id)).toBeUndefined();
  await waitFor(() => expect(api.authedRequest).toHaveBeenCalledTimes(3));
  unmount();
  edited.resolve({ json: () => ({ cards: [card] }) });
  await edited.promise;
  expect(news.read(id)).toBeUndefined();
  off();
});

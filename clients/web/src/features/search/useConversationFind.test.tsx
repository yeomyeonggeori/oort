// @vitest-environment jsdom

import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Message, type MessageSearchHit } from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import type { UseTimelineResult } from "@/features/timeline/useTimeline";
import type { FindController } from "./findController";
import { useConversationFind } from "./useConversationFind";

const searchMessages = vi.hoisted(() => vi.fn());
vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  searchMessages,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CH = "00000000-0000-7000-8000-000000000201";
const id = (seq: number) => `00000000-0000-7000-8000-${String(seq).padStart(12, "0")}`;
const message = (seq: number) => ({ id: id(seq), channelId: CH, seq, body: "배포" }) as Message;
const hit = (seq: number) => ({ channelId: CH, messageId: id(seq), seq, snippet: "배포", matchOffset: 0 }) as MessageSearchHit;

type Load = NonNullable<UseTimelineResult["loadUntilMessage"]>;

let root: Root;
let find: FindController;
let landed: string[];

/** 목록이 든 글(`loaded`)과, 옛 글을 불러오는 손(`load`, 두 번째 인자로 목록에 더한다). */
function mount(loaded: number[], load?: (add: (seq: number) => void) => Load, channelId = CH) {
  function Harness() {
    const [messages, setMessages] = useState(() => loaded.map(message));
    const add = (seq: number) => setMessages((current) => [message(seq), ...current]);
    find = useConversationFind({
      channelId,
      isDirect: false,
      messages,
      loadUntilMessage: load?.(add),
      bringIntoView: (messageId) => {
        landed.push(messageId);
        return true;
      },
      onClosed: () => undefined,
    });
    return null;
  }
  root = createRoot(document.createElement("div"));
  act(() =>
    root.render(
      createElement(
        SessionProvider,
        { value: { workspaceId: "ws" } as SessionContextValue },
        createElement(QueryClientProvider, { client: new QueryClient() }, createElement(Harness))
      )
    )
  );
}

async function settle(ms = 0) {
  // act가 끝나야 그려지고, 그려져야 다음 일(요청 · 착지)이 나간다.
  for (const wait of [ms, 1, 1, 1]) await act(async () => void (await vi.advanceTimersByTimeAsync(wait)));
}

async function type(text: string) {
  act(() => find.setQuery(text));
  await settle(300);
}

beforeEach(() => {
  vi.useFakeTimers();
  searchMessages.mockReset();
  landed = [];
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

describe("useConversationFind (#6676)", () => {
  it("멈춘 뒤 두 글자부터 이 대화로 좁혀 묻고, 가장 최근 결과에 서며, 분모는 서버 총수다", async () => {
    searchMessages.mockResolvedValue({ hits: [hit(50), hit(48)], nextCursor: "c", totalCount: 204 });
    mount([48, 50]);
    act(() => find.open());
    await type("배");
    expect(find.phase).toBe("tooShort");
    act(() => find.setQuery("배포"));
    await settle(200);
    expect(searchMessages).not.toHaveBeenCalled();
    await settle(100);
    expect(searchMessages.mock.calls).toHaveLength(1);
    expect(searchMessages.mock.calls[0][2]).toMatchObject({ channelId: CH });
    expect(find.position).toEqual({ index: 1, total: 204, more: false });
    expect(landed).toEqual([id(50)]);

    act(() => find.older());
    expect(find.position?.index).toBe(2);
    expect(landed.at(-1)).toBe(id(48));

    act(() => find.close());
    expect(find.highlight).toBeNull();
  });

  it("불러온 끝에서 ↑를 누르면 다음 쪽을 받아 이어서 옮긴다", async () => {
    searchMessages
      .mockResolvedValueOnce({ hits: [hit(50)], nextCursor: "c2" })
      .mockResolvedValueOnce({ hits: [hit(48)] });
    mount([48, 50]);
    act(() => find.open());
    await type("배포");
    expect(find.position).toEqual({ index: 1, total: 1, more: true });
    act(() => find.older());
    await settle();
    expect(searchMessages.mock.calls[1][2]).toMatchObject({ cursor: "c2" });
    expect(find.position).toEqual({ index: 2, total: 2, more: false });
    expect(landed.at(-1)).toBe(id(48));
  });

  it("목록에 없는 옛 글은 묶음 한도에 닿아도 이어서 불러온 뒤, 줄이 그려지면 옮긴다", async () => {
    searchMessages.mockResolvedValue({ hits: [hit(12)] });
    const calls: unknown[] = [];
    mount([90], (add) => async (messageId, seq) => {
      calls.push([messageId, seq]);
      if (calls.length === 1) return "older";
      add(12);
      return "found";
    });
    act(() => find.open());
    await type("배포");
    expect(calls).toEqual([
      [id(12), 12],
      [id(12), 12],
    ]);
    expect(landed).toEqual([id(12)]);
    expect(find.moving).toBe(false);
    expect(find.trouble).toBeNull();
  });

  it("불러오기에 실패하면 그렇게 말하고 다시 시도할 수 있고, 목록에 서지 않는 글(스레드 답글)은 다르게 말하며 다음으로 넘어간다", async () => {
    searchMessages.mockResolvedValue({ hits: [hit(12), hit(11), hit(90)] });
    const load = vi.fn<Load>();
    load.mockResolvedValueOnce("failed").mockResolvedValue("missing");
    mount([90], () => load);
    act(() => find.open());
    await type("배포");
    expect(find.trouble).toBe("seekFailed");
    act(() => find.retry());
    await settle();
    expect(load).toHaveBeenCalledTimes(2);
    expect(find.trouble).toBe("notInList");
    act(() => find.older());
    await settle();
    act(() => find.older());
    await settle();
    expect(find.trouble).toBeNull();
    expect(landed).toEqual([id(90)]);
  });

  it("읽을 수 없는 대화라고 서버가 답하면(404) 결과 없이 그 사정만 말한다", async () => {
    searchMessages
      .mockResolvedValueOnce({ hits: [hit(50)], nextCursor: "c2" })
      .mockRejectedValueOnce(new ApiError(404, "channel not found"));
    mount([50]);
    act(() => find.open());
    await type("배포");
    expect(find.highlight).not.toBeNull();
    // 찾는 도중에 자격을 잃었다: 앞 쪽의 결과도 더는 보이지 않는다.
    act(() => find.older());
    await settle();
    expect(find.trouble).toBe("refused");
    expect(find.position).toBeNull();
    expect(find.highlight).toBeNull();
  });
});

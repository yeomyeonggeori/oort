// @vitest-environment jsdom
// #8126: 에이전트와의 1:1에서 답이 서는 그 그리기에 부른 글의 👀도 함께 떨어진다. 서버의 두 알림(새 글 · 반응 뗌)을 따로 그리면 부른 글이
// 올라갔다가 한 번 더 내려온다. 진짜 `useTimeline` 을 가짜 연결 위에서 돌려 **그린 차례**(렌더마다의 답과 👀)를 적는다.
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@momo/core/lib/api";
import type { ReactionMap } from "@momo/core/features/timeline/reactions";
import type { RealtimeHandle } from "@/lib/realtime";
import { currentReactionChipSeq } from "./reactionChipMotion";
import { useTimeline } from "./useTimeline";

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000002";
const ME = "00000000-0000-7000-8000-0000000001ff";
const AGENT = "00000000-0000-7000-8000-00000000030a";
const CALL = "0199ffff-0000-7000-8000-00000000000c";
const ANSWER = "0199ffff-0000-7000-8000-00000000000d";
const EYE = "\u{1F440}";

vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  fetchMessages: vi.fn(async () => ({ messages: [{ id: CALL, channelId: CH, seq: 12, hlcTs: 12, hlcCount: 0, authorMemberId: ME, type: "text", body: "정리해 줄래?", state: "sent", createdAtMs: 12 }], nextBefore: undefined })),
  fetchReactionSnapshot: vi.fn(async () => ({ reactions: [] })),
  fetchChannelPins: vi.fn(async () => ({ pins: [] })),
  fetchMessageUnfurls: vi.fn(async () => ({ unfurls: [] })),
}));

type Handlers = Parameters<RealtimeHandle["subscribeChannel"]>[2];
let handlers: Handlers | null = null;
const nothing = () => () => undefined;
const realtime = {
  subscribeChannel: (_ws: string, _ch: string, given: Handlers) => {
    handlers = given;
    return () => { handlers = null; };
  },
  subscribeAgent: nothing, subscribeTyping: nothing, subscribeWorkSession: nothing, subscribeCascade: nothing, subscribeHuddle: nothing,
  reconnect: () => undefined, dispose: () => undefined,
} as unknown as RealtimeHandle;

let oneToOne: string | null = AGENT;
let now: { messages: Message[]; reactions: ReactionMap };
/** 그릴 때마다의 [답이 섰는가, 👀가 섰는가]. */
let drawn: string[] = [];
function Probe(): ReactElement {
  const t = useTimeline(realtime, WS, CH, ME, { oneToOneAgentOf: () => oneToOne });
  now = { messages: t.state.messages, reactions: t.reactions };
  const at = `${t.state.messages.some((m) => m.id === ANSWER) ? "답" : "-"}${t.reactions[CALL]?.[EYE]?.length ? "눈" : "-"}`;
  if (drawn.at(-1) !== at) drawn.push(at);
  return createElement("div");
}
let root: Root;
const step = (run: () => void) => act(async () => { run(); await Promise.resolve(); await Promise.resolve(); });
const answer = (over: Record<string, unknown> = {}, type: "message.new" | "message.edited" = "message.new") =>
  step(() => handlers!.onMessage?.({
    type, v: 1, ts: Date.now(), seq: 13,
    payload: { id: ANSWER, channel_id: CH, seq: 13, type: "text", body: "정리했어요", author_member_id: AGENT, hlc_ts: 13, hlc_count: 0, created_at_ms: 13, state: "sent", reply_to_id: CALL, props: { source: "team_ai" }, ...over },
  }));
const eye = (action: "added" | "removed") =>
  step(() => handlers!.onReaction?.({ type: `reaction.${action}`, v: 1, ts: Date.now(), seq: 12, payload: { action, message_id: CALL.toUpperCase(), member_id: AGENT.toUpperCase(), emoji: EYE } } as Parameters<NonNullable<Handlers["onReaction"]>>[0]));

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia ??= ((media: string) => ({ matches: false, media, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
});
beforeEach(async () => {
  vi.useFakeTimers();
  oneToOne = AGENT;
  root = createRoot(document.createElement("div"));
  await step(() => root.render(createElement(Probe)));
  await eye("added");
  drawn = drawn.slice(-1);
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

describe("1:1의 답과 👀 (#8126)", () => {
  it("답이 서는 그리기에 👀도 함께 떨어지고, 뒤에 온 알림은 아무것도 바꾸지 않는다", async () => {
    const noted = currentReactionChipSeq();
    await answer();
    await eye("removed");
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(drawn).toEqual(["-눈", "답-"]);
    // 사라지는 칩의 그림자(자리를 120ms 붙든다)를 부르지 않는다.
    expect(currentReactionChipSeq()).toBe(noted);
  });

  it("쓰는 중인 답은 👀를 두고, 다 쓴 때에 함께 뗀다", async () => {
    const stream = (streaming: boolean, rev: number) => ({ props: { source: "agent_worker.final_text.v0", "momo.stream": { rev, streaming } } });
    await answer(stream(true, 1));
    expect(drawn).toEqual(["-눈", "답눈"]);
    await answer({ ...stream(false, 2), body: "정리했어요. 셋이에요.", edited_at_ms: 14 }, "message.edited");
    expect(drawn).toEqual(["-눈", "답눈", "답-"]);
    expect(now.messages.find((m) => m.id === ANSWER)?.body).toBe("정리했어요. 셋이에요.");
  });

  it("서버가 뗐다고 하지 않으면(같은 글로 다른 일을 하는 중) 2초 뒤 도로 선다", async () => {
    await answer();
    await act(async () => { await vi.advanceTimersByTimeAsync(1_900); });
    expect(drawn.at(-1)).toBe("답-");
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(now.reactions[CALL]?.[EYE]).toEqual([AGENT]);
  });

  it("다시 이어진 뒤에는 도로 세우지 않는다: 끊긴 사이의 일은 다시 읽은 것이 말한다", async () => {
    await step(() => handlers!.onSubscribed?.({ recovered: true } as Parameters<NonNullable<Handlers["onSubscribed"]>>[0]));
    await answer();
    await step(() => handlers!.onSubscribed?.({ recovered: true } as Parameters<NonNullable<Handlers["onSubscribed"]>>[0]));
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(now.reactions[CALL]?.[EYE] ?? []).toEqual([]);
  });

  it("여럿이 있는 방 · 끝이 아닌 글 · 다른 이의 글은 👀를 그대로 둔다", async () => {
    oneToOne = null;
    await answer();
    expect(drawn.at(-1)).toBe("답눈");
    oneToOne = AGENT;
    await answer({ id: "0199ffff-0000-7000-8000-00000000000e", seq: 14, props: { source: "prime" } });
    await answer({ id: "0199ffff-0000-7000-8000-00000000000f", seq: 15, author_member_id: ME });
    expect(now.reactions[CALL]?.[EYE]).toEqual([AGENT]);
  });
});

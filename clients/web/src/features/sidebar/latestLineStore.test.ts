// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { MessageDeletedEvent, MessageNewEvent } from "@/lib/realtime";
import type { ConversationLine, LatestConversations } from "@momo/core/features/sidebar/latest";
import { createDeferred } from "@momo/core/testkit";
import { forgetLatestLines, keepLatestLines, noteDeleted, noteFrame, seedLatestLines, useLatestLines, type LatestLine } from "./latestLineStore";

const ROOM = "AAAAAAAA-0000-4000-8000-000000000001";
const ANN = "00000000-0000-4000-8000-000000000011";

let seen: ReadonlyMap<string, LatestLine> = new Map();
function read(): LatestLine | undefined {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(() => ((seen = useLatestLines()), null))));
  act(() => root.unmount());
  return seen.get(ROOM.toLowerCase());
}
const frame = (id: string, seq: number, body: string, more: Record<string, unknown> = {}, type = "message.new") =>
  ({
    type, ts: seq,
    payload: { id, channel_id: ROOM, seq, author_member_id: ANN, type: "text", body, ...more },
  }) as unknown as MessageNewEvent;
const deleted = (id: string) => ({ type: "message.deleted", payload: { message_id: id } }) as unknown as MessageDeletedEvent;

afterEach(forgetLatestLines);

it("가장 새 글이 남는다. 늦게 온 앞 글은 덮지 않는다", () => {
  noteFrame(frame("m2", 2, "둘"));
  noteFrame(frame("m1", 1, "하나"));
  expect(read()).toMatchObject({ seenSeq: 2, line: { id: "m2", text: "둘" } });
});

it("스레드 답글은 본 자리만 옮기고 줄은 그대로다", () => {
  noteFrame(frame("m1", 1, "하나"));
  noteFrame(frame("m2", 2, "답글", { root_id: "m1" }));
  expect(read()).toMatchObject({ seenSeq: 2, line: { id: "m1" } });
});

it("고치면 글이 바뀌고 자리는 그대로, 지우면 줄이 없다", () => {
  noteFrame(frame("m1", 1, "하나"));
  noteFrame(frame("m1", 9, "고침", {}, "message.edited"));
  expect(read()).toMatchObject({ seenSeq: 1, line: { seq: 1, text: "고침" } });
  noteFrame(frame("m0", 9, "다른 글 고침", {}, "message.edited"));
  expect(read()).toMatchObject({ line: { text: "고침" } });
  noteDeleted(ROOM, deleted("m1"));
  expect(read()).toEqual({ seenSeq: 1, line: null });
});

it("서버만 가릴 수 있는 글(링크)은 글 없이 둔다", () => {
  noteFrame(frame("m1", 1, "https://oort.test/join?code=x"));
  expect(read()?.line).not.toBeNull();
  expect(read()?.line?.text).toBeUndefined();
});

it("공간을 떠나면 비운다", () => {
  noteFrame(frame("m1", 1, "하나"));
  forgetLatestLines();
  expect(read()).toBeUndefined();
});

describe("켤 때 한 번 메우기", () => {
  const ID = ROOM.toLowerCase();
  const told = (id: string, seq: number, text?: string): LatestConversations => ({
    [ID]: { id, seq, authorMemberId: ANN, createdAtMs: 1, type: "text", edited: false, images: 0, videos: 0, files: 0, ...(text === undefined ? {} : { text }) } as ConversationLine,
  });
  const seed = (answer: Promise<LatestConversations>, covered = 0, wanted = true) =>
    seedLatestLines(() => answer, () => covered, () => wanted);

  it("켜기 전의 글이 서고, 글은 서버가 준 그대로다(링크가 든 글도)", async () => {
    await seed(Promise.resolve(told("m5", 5, "oort.test/… 봐 주세요")), 8);
    // 8번 자리가 스레드 답글이어도 답은 거기까지 본 것이다.
    expect(read()).toMatchObject({ seenSeq: 8, line: { id: "m5", text: "oort.test/… 봐 주세요" } });
    forgetLatestLines();
    await seed(Promise.resolve(told("m5", 5)));
    expect(read()?.line?.text).toBeUndefined();
  });

  it("기다리는 사이 온 더 새로운 글을 옛 답이 덮지 않는다", async () => {
    const answer = createDeferred<LatestConversations>();
    const done = seed(answer.promise);
    noteFrame(frame("m6", 6, "방금"));
    answer.resolve(told("m5", 5, "옛 글"));
    await done;
    expect(read()).toMatchObject({ seenSeq: 6, line: { id: "m6", text: "방금" } });
  });

  it("기다리는 사이 지운 글은 되살아나지 않고, 고친 글은 고친 모습이다", async () => {
    const first = createDeferred<LatestConversations>();
    const one = seed(first.promise);
    noteDeleted(ROOM, deleted("M5"));
    first.resolve(told("m5", 5, "지운 글"));
    await one;
    expect(read()).toBeUndefined();

    const second = createDeferred<LatestConversations>();
    const two = seed(second.promise);
    noteFrame(frame("m5", 9, "고친 글", {}, "message.edited"));
    second.resolve(told("m5", 5, "고치기 전"));
    await two;
    expect(read()).toMatchObject({ line: { seq: 5, text: "고친 글" } });
  });

  it("못 읽었거나 이 길이 없는 서버면 있던 그대로다", async () => {
    noteFrame(frame("m1", 1, "하나"));
    await seed(Promise.reject(new Error("offline")));
    await seed(Promise.resolve(null));
    expect(read()).toMatchObject({ line: { text: "하나" } });
  });

  it("떠난 공간의 답은 버리고, 듣지 않는 방의 글은 두지 않는다", async () => {
    const late = createDeferred<LatestConversations>();
    const done = seed(late.promise);
    forgetLatestLines();
    late.resolve(told("m5", 5, "남의 글"));
    await done;
    expect(read()).toBeUndefined();

    await seed(Promise.resolve(told("m5", 5, "글")), 0, false);
    expect(read()).toBeUndefined();
    noteFrame(frame("m6", 6, "글"));
    keepLatestLines(() => false);
    expect(read()).toBeUndefined();
  });
});

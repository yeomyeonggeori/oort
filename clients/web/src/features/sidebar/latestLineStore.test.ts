// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { MessageDeletedEvent, MessageNewEvent } from "@/lib/realtime";
import { forgetLatestLines, noteDeleted, noteFrame, useLatestLines, type LatestLine } from "./latestLineStore";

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

import { describe, expect, it } from "vitest";
import type { Message } from "../../lib/api";
import { payloadToMessage } from "../../lib/realtimeEvents";
import { asCreatedSignal, signalledMessage, signalWorthReading, type CreatedSignal } from "./personalSignal";

const ID = "019F96A4-E717-7F82-9750-0000000000A1";
const ROOM = "00000000-0000-7000-8000-0000000002AB";
const NOW = 1_800_000_000_000;

/** 서버가 싣는 모양 그대로(ADR-0199 증보 4 N1): id는 대문자, 본문은 없다. */
const frame = (over: Record<string, unknown> = {}) => ({
  type: "inbox_item.created",
  v: 1,
  ts: NOW,
  payload: {
    workspace_id: "00000000-0000-7000-8000-000000000001",
    member_id: "00000000-0000-7000-8000-000000000101",
    item_id: "019F96A4-E717-7F82-9750-0000000000B1",
    kind: "mention",
    reasons: ["mention", "dm"],
    channel_id: ROOM,
    message_id: ID,
    seq: 7,
    root_id: null,
    created_at: "2027-01-15T08:00:00.000000Z",
    ...over,
  },
});
const signal = (over: Record<string, unknown> = {}): CreatedSignal => {
  const read = asCreatedSignal(frame(over));
  if (read === null) throw new Error("a signal");
  return read;
};
const message = (over: Partial<Message> = {}): Message => ({
  id: ID.toLowerCase(),
  channelId: ROOM.toLowerCase(),
  seq: 7,
  hlcTs: NOW,
  hlcCount: 0,
  authorMemberId: "00000000-0000-7000-8000-0000000005d1",
  type: "text",
  body: "확인 부탁드려요",
  state: "sent",
  props: { mention_member_ids: ["00000000-0000-7000-8000-000000000101"] },
  createdAtMs: NOW,
  ...over,
});

describe("개인 통로의 새 항목 신호 (#8126)", () => {
  it("글을 가리키는 신호만 읽고, 옛 서버의 신호와 다른 프레임은 아니다", () => {
    expect(signal()).toMatchObject({ channelId: ROOM, messageId: ID, seq: 7, reasons: ["mention", "dm"], ts: NOW });
    for (const missing of ["message_id", "seq", "reasons", "channel_id", "workspace_id"]) {
      expect(asCreatedSignal(frame({ [missing]: undefined })), missing).toBeNull();
    }
    expect(asCreatedSignal(frame({ seq: 0 }))).toBeNull();
    expect(asCreatedSignal({ ...frame(), type: "inbox_item.read" })).toBeNull();
    // 방에서 옮겨 온 프레임은 고친 옛 글일 수 있다.
    expect(asCreatedSignal({ type: "message.new", ts: NOW, room_channel: "ch:ws1", payload: { id: ID } })).toBeNull();
    expect(asCreatedSignal(null)).toBeNull();
  });

  it("까닭은 될 수 있는 종류로 거르는 데만 쓰고, 2분이 넘은 신호는 읽지 않는다", () => {
    const on = (...kinds: string[]) => (kind: string) => kinds.includes(kind);
    const worth = (reasons: string[], enabled: (kind: string) => boolean, at = NOW) =>
      signalWorthReading(signal({ reasons }), enabled, at);
    expect(worth(["mention", "dm"], on("mention"))).toBe(true);
    expect(worth(["reply_to_me"], on("mention"))).toBe(true);
    expect(worth(["dm"], on("mention"))).toBe(false);
    expect(worth(["dm"], on("dm"))).toBe(true);
    expect(worth(["mention", "dm"], on("dm"))).toBe(true);
    expect(worth(["mention"], on("dm"))).toBe(false);
    expect(worth(["thread_reply"], on("mention", "dm", "thread-reply"))).toBe(false);
    expect(worth(["a_word_from_tomorrow"], on("mention", "dm"))).toBe(false);
    expect(worth(["mention"], on("mention"), NOW + 120_000)).toBe(true);
    expect(worth(["mention"], on("mention"), NOW + 120_001)).toBe(false);
  });

  it("읽은 글이 신호의 글이면 방에서 온 것과 같은 모양이 된다", () => {
    const attachments = [{ id: "a", name: "그림.png", mime: "image/png", sizeBytes: 3 }];
    const read = message({ rootId: "00000000-0000-7000-8000-000000000311", attachments });
    const event = signalledMessage(signal(), [read]);
    expect(event?.type).toBe("message.new");
    expect(payloadToMessage(event!.payload)).toEqual(read);
  });

  it("지운 글 · 다른 글 · 빈 답이면 아무것도 아니다", () => {
    for (const [why, page] of [
      ["비었다", []],
      ["지운 자리", [message({ state: "deleted", body: undefined })]],
      ["지운 때가 있다", [message({ deletedAtMs: NOW })]],
      ["다음 글이 왔다", [message({ id: "019f96a4-e717-7f82-9750-0000000000a2", seq: 8 })]],
      ["다른 방", [message({ channelId: "00000000-0000-7000-8000-0000000002ac" })]],
    ] as const) {
      expect(signalledMessage(signal(), page), why).toBeNull();
    }
  });
});

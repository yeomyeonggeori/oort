import { describe, expect, it } from "vitest";
import type { BubbleLayoutRow } from "@momo/core/features/timeline/bubbleLayout";
import type { PendingMessage, TimelineItem } from "@momo/core/features/timeline/model";
import type { Message } from "@momo/core/lib/api";
import { bubbleViews, cardEndsMinute, type BubbleFacts } from "./bubbleRows";

// 웹 말풍선 ①(시안 D-2 · C-1b · C-2): 보이는 목록 전체를 코어 판정에 넘기는 규칙.
const ME = "00000000-0000-7000-8000-0000000001ff";
const PEER = "00000000-0000-7000-8000-000000000101";
const T0 = new Date(2026, 11, 11, 10, 41, 10).getTime();
let n = 0;

function msg(author: string, atMs: number, extra: Partial<Message> = {}): TimelineItem {
  n += 1;
  const message = { id: `m-${n}`, channelId: "c", seq: n, hlcTs: n, hlcCount: 0, authorMemberId: author, type: "text", body: "글", state: "sent", createdAtMs: atMs, ...extra } as Message;
  return { kind: "message", key: `m-${n}`, message, startsGroup: false };
}

function pending(atMs: number): TimelineItem {
  const row = { clientMsgId: "p-1", channelId: "c", authorMemberId: ME, body: "글", createdAtMs: atMs, sinceSeq: null, status: "sending" } as PendingMessage;
  return { kind: "pending", key: "p-1", pending: row, startsGroup: false };
}

const facts = (extra: Partial<BubbleFacts> = {}): BubbleFacts => ({
  viewerMemberId: ME,
  conversation: "dm",
  authorKindOf: () => "human",
  hasReactions: () => false,
  hasThreadRow: () => false,
  ...extra,
});

describe("웹 말풍선 ① — 코어 판정에 넘기는 목록", () => {
  it("1:1 DM: 받은 묶음은 보낸 쪽(왼쪽) 모서리만 4로 잇고, 사진 28은 마지막 말풍선에만, 이름은 없다", () => {
    const items = [msg(PEER, T0), msg(PEER, T0 + 30_000), msg(PEER, T0 + 60_000)];
    const views = items.map((item) => bubbleViews(items, facts()).get(item.key));
    expect(views.map((v) => v?.shape)).toEqual(["first", "middle", "last"]);
    expect(views.map((v) => v?.joins)).toEqual([["bl"], ["tl", "bl"], ["tl"]]);
    expect(views.map((v) => v?.avatarSize)).toEqual([0, 0, 28]);
    expect(views.every((v) => v?.side === "other" && !v.showName)).toBe(true);
  });

  it("내 글은 오른쪽(tr · br)을 잇고 사진 · 이름이 없다", () => {
    const items = [msg(ME, T0), msg(ME, T0 + 10_000)];
    const views = bubbleViews(items, facts());
    expect(views.get(items[0].key)).toMatchObject({ side: "mine", joins: ["br"], avatarSize: 0, showName: false });
    expect(views.get(items[1].key)).toMatchObject({ side: "mine", joins: ["tr"] });
  });

  it("구분 줄은 건너뛰지 않고 이웃으로 넘겨 묶음을 끊는다", () => {
    const items: TimelineItem[] = [msg(PEER, T0), { kind: "unread", key: "u", count: 1 }, msg(PEER, T0 + 10_000)];
    const views = bubbleViews(items, facts());
    expect([views.get(items[0].key)?.shape, views.get(items[2].key)?.shape]).toEqual(["single", "single"]);
    expect(views.has("u")).toBe(false);
  });

  it("시스템 줄은 따로 넘겨 묶음을 끊는다", () => {
    const system = msg(PEER, T0 + 5_000, { type: "system", body: "멈췄어요", props: { kind: "agent_run_cancelled" } });
    const items = [msg(PEER, T0), system, msg(PEER, T0 + 10_000)];
    const views = bubbleViews(items, facts());
    expect(views.has(system.key)).toBe(false);
    expect(views.get(items[0].key)?.shape).toBe("single");
    expect(views.get(items[2].key)?.shape).toBe("single");
  });

  it("보내는 중인 글은 서버 기준 시각으로 앞 글과 잇는다", () => {
    const items = [msg(ME, T0), pending(T0 + 10 * 60_000)];
    expect(bubbleViews(items, facts({ serverOffsetMs: -9 * 60_000 })).get("p-1")?.shape).toBe("last");
    expect(bubbleViews(items, facts()).get("p-1")?.shape).toBe("single");
  });

  it("구분 줄 · 맨 위 바로 아래 첫 말풍선만 위 여백 0(flush)이다 (시안 D-3b)", () => {
    const items: TimelineItem[] = [msg(PEER, T0), msg(PEER, T0 + 10_000), { kind: "unread", key: "u", count: 1 }, msg(PEER, T0 + 20_000)];
    const views = bubbleViews(items, facts({ conversation: "channel" }));
    expect([items[0], items[1], items[3]].map((item) => views.get(item.key)?.flush)).toEqual([true, false, true]);
  });

  it("넓은 카드로 끝나는 분의 시각은 목록 배선(bubbleViews)을 거쳐 카드 앞 말풍선에 선다", () => {
    const card = msg(PEER, T0 + 20_000, { props: { kind: "completion_report", gates: [{ surface: "웹", checks: [{ label: "시험", outcome: "pass" }] }] } });
    const items = [msg(PEER, T0), card];
    const views = bubbleViews(items, facts({ conversation: "channel", authorKindOf: () => "agent" }));
    expect(views.get(card.key)?.content).toBe("fullCard");
    expect(views.get(items[0].key)?.showTime).toBe(true);
  });

  it("데스크탑 여러 사람 DM은 받은 묶음의 첫 말풍선 위에 이름을 둔다", () => {
    const items = [msg(PEER, T0), msg(PEER, T0 + 10_000)];
    const views = bubbleViews(items, facts({ conversation: "groupDm" }));
    expect([views.get(items[0].key)?.showName, views.get(items[1].key)?.showName]).toEqual([true, false]);
  });
});

describe("같은 분이 넓은 카드로 끝날 때의 시각", () => {
  const row = (content?: "fullCard", startsGroup = false): BubbleLayoutRow => ({ kind: "message", authorMemberId: PEER, createdAtMs: T0, startsGroup, content });

  it("카드 앞 마지막 말풍선이 그 분의 시각을 받는다", () => {
    expect(cardEndsMinute([row(), row("fullCard")], 0)).toBe(true);
    expect(cardEndsMinute([row(), row("fullCard"), { kind: "day" }], 0)).toBe(true);
    expect(cardEndsMinute([row(), row("fullCard"), row(undefined, true)], 0)).toBe(true);
  });

  it("카드 뒤에 같은 분의 말풍선이 이어지면 받지 않는다", () => {
    expect(cardEndsMinute([row(), row("fullCard"), row()], 0)).toBe(false);
    expect(cardEndsMinute([row(), row()], 0)).toBe(false);
  });
});

describe("웹 말풍선 ③ — 답글 줄 다음 글 (#6966 · 시안 D-3b)", () => {
  it("스레드 답글 줄이 달린 글 바로 다음 글만 위 14 표지를 받는다", () => {
    const items = [msg(PEER, T0), msg(PEER, T0 + 10_000), msg(PEER, T0 + 20_000)];
    const views = bubbleViews(items, facts({ hasThreadRow: (message) => message.id === items[1].key }));
    expect(items.map((item) => views.get(item.key)?.afterThread)).toEqual([false, false, true]);
  });
});

describe("웹 반응 알약 — 다음 글 (#6974 · 시안 R-1 · R-5)", () => {
  it("바로 위 글에 반응이 달렸으면 다음 글은 알약 틈 끝에서 14(afterReactions), 그 글의 아래 모서리와 다음 글의 위 모서리는 끊긴다", () => {
    const items = [msg(PEER, T0), msg(PEER, T0 + 10_000), msg(PEER, T0 + 20_000)];
    const reacted = items[0].kind === "message" ? items[0].message.id : "";
    const views = bubbleViews(items, facts({ hasReactions: (message) => message.id === reacted }));
    expect(views.get(items[1].key)?.afterReactions).toBe(true);
    expect(views.get(items[2].key)?.afterReactions).toBe(false);
    expect(views.get(items[0].key)?.joins).toEqual([]);
    expect(views.get(items[1].key)?.joins).toEqual(["bl"]);
  });
});

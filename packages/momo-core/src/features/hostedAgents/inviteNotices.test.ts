import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchMessages, type AgentOwnerNotification } from "../../lib/api";
import {
  agentArrivalNotices,
  answeredInviteNotices,
  findAgentArrivalLine,
  findAgentArrivalLineBounded,
  isAgentInviteNoticeFrame,
  markInviteNoticeRowsRead,
  mergeWithAgentArrivals,
  openReuseNotices,
  unreadAgentArrivalIds,
  visibleAgentArrivals,
} from "./inviteNotices";

vi.mock("../../lib/api", async (original) => ({ ...(await original<typeof import("../../lib/api")>()), fetchMessages: vi.fn() }));

const WS = "00000000-0000-7000-8000-000000000001", AT = 1_785_238_400_000, DAY = 86_400_000;
const row = (id: string, over: Partial<AgentOwnerNotification> = {}): AgentOwnerNotification => ({
  id, workspaceId: WS, agentMemberId: "agent", actorMemberId: "agent", action: "invite_entered", auditLogId: "audit",
  summaryLine: "x", createdAtMs: AT, inviteId: "invite", channelId: "channel", ...over,
});
const ids = (rows: { id: string }[]) => rows.map((one) => one.id);

describe("초대한 사람에게 가는 두 알림 (#8079)", () => {
  it("들어왔어요는 새것부터 서고, 읽은 줄은 30일 남는다", () => {
    const rows = [
      row("old", { createdAtMs: AT - 40 * DAY }),
      row("old-read", { createdAtMs: AT - 40 * DAY, readAtMs: AT }),
      row("read", { createdAtMs: AT - DAY, readAtMs: AT }),
      row("new"),
      row("reused", { action: "invite_reused" }),
      row("profile", { action: "profile_changed" }),
    ];
    expect(ids(agentArrivalNotices(rows, AT))).toEqual(["new", "read", "old"]);
    expect(agentArrivalNotices(rows, AT).map((one) => one.read)).toEqual([false, true, false]);
  });

  it("두 번 쓰였어요는 답하지 않은 것만 오래된 것부터 하나씩이다", () => {
    const rows = [
      row("second", { action: "invite_reused", createdAtMs: AT }),
      row("answered", { action: "invite_reused", createdAtMs: AT - 2, readAtMs: AT }),
      row("first", { action: "invite_reused", createdAtMs: AT - 1 }),
      row("entered"),
    ];
    expect(ids(openReuseNotices(rows))).toEqual(["first", "second"]);
  });

  it("한 초대나 에이전트에 답하면 그것에 관한 안 읽은 알림만 함께 읽는다", () => {
    const rows = [
      row("entered"), row("reused", { action: "invite_reused" }), row("read", { readAtMs: AT }), row("profile", { action: "profile_changed" }),
      row("other", { agentMemberId: "other", inviteId: "other" }),
    ];
    expect(ids(answeredInviteNotices(rows, { inviteId: "INVITE" })).sort()).toEqual(["entered", "reused"]);
    expect(ids(answeredInviteNotices(rows, { agentMemberId: "agent" })).sort()).toEqual(["entered", "reused"]);
    expect(ids(answeredInviteNotices(rows, { agentMemberId: "other" }))).toEqual(["other"]);
  });

  it("초대나 채널의 번호를 주지 않는 서버의 줄은 세우지 않는다", () => {
    const rows = [row("a", { inviteId: undefined }), row("b", { channelId: undefined }), row("c", { action: "invite_reused", inviteId: undefined })];
    expect(agentArrivalNotices(rows, AT)).toEqual([]);
    expect(openReuseNotices(rows)).toEqual([]);
  });

  it("초대의 신호만 알아본다", () => {
    const frame = (action: string, type = "agent.owner_notified") => ({ type, v: 1, payload: { action } });
    expect(isAgentInviteNoticeFrame(frame("invite_entered"))).toBe(true);
    expect(isAgentInviteNoticeFrame(frame("invite_reused"))).toBe(true);
    expect(isAgentInviteNoticeFrame(frame("profile_changed"))).toBe(false);
    expect(isAgentInviteNoticeFrame(frame("invite_entered", "work_item.changed"))).toBe(false);
    expect(isAgentInviteNoticeFrame(null)).toBe(false);
  });
});

describe("도착 줄 찾기", () => {
  const line = (seq: number, over: Record<string, unknown> = {}) => ({ id: `m${seq}`, seq, createdAtMs: AT, type: "text", ...over });
  const arrival = (inviteId: string) => ({
    type: "system",
    props: { source: "server.agent_invite.v1", agent_member_id: "a", invited_by_member_id: "b", agent_invite_id: inviteId },
  });
  const notice = { channelId: "channel", inviteId: "INVITE", createdAtMs: AT };
  const answers = (...pages: unknown[]) => {
    for (const page of pages) vi.mocked(fetchMessages).mockResolvedValueOnce(page as never);
  };
  beforeEach(() => { vi.mocked(fetchMessages).mockReset(); });
  afterEach(() => { vi.mocked(fetchMessages).mockReset(); });

  it("그 초대의 줄을 거슬러 올라가 찾는다", async () => {
    answers(
      { messages: [line(9), line(8, arrival("other"))], nextBefore: 8 },
      { messages: [line(7), line(6, arrival("invite"))], nextBefore: 6 }
    );
    expect(await findAgentArrivalLine(WS, notice)).toEqual({ id: "m6", seq: 6 });
    expect(vi.mocked(fetchMessages).mock.calls.map((call) => call[2]?.before)).toEqual([undefined, 8]);
  });

  it("알림보다 앞선 글까지 갔거나, 끝이거나, 다섯 쪽을 읽었으면 그만 찾는다", async () => {
    answers({ messages: [line(9, { createdAtMs: AT - DAY })], nextBefore: 9 });
    expect(await findAgentArrivalLine(WS, notice)).toBeNull();
    expect(fetchMessages).toHaveBeenCalledTimes(1);
    answers({ messages: [] });
    expect(await findAgentArrivalLine(WS, notice)).toBeNull();
    vi.mocked(fetchMessages).mockReset();
    vi.mocked(fetchMessages).mockResolvedValue({ messages: [line(9)], nextBefore: 9 } as never);
    expect(await findAgentArrivalLine(WS, notice)).toBeNull();
    expect(fetchMessages).toHaveBeenCalledTimes(5);
  });

  it("시간 제한 안에 못 찾거나 실패하면 null을 돌려준다 (#8126)", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(fetchMessages).mockReturnValueOnce(new Promise(() => undefined) as never);
      const pending = findAgentArrivalLineBounded(WS, notice, 50);
      await vi.advanceTimersByTimeAsync(50);
      expect(await pending).toBeNull();

      vi.mocked(fetchMessages).mockRejectedValueOnce(new Error("offline"));
      expect(await findAgentArrivalLineBounded(WS, notice, 50)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("인박스 공용 셈과 줄 규칙 (#8126)", () => {
  it("안 읽은 도착 줄 id만 고르고, 탭과 끝 시각에 맞는 줄만 남긴다", () => {
    const arrivals = agentArrivalNotices(
      [
        row("unread-new", { createdAtMs: AT }),
        row("read-mid", { createdAtMs: AT - 5_000, readAtMs: AT }),
        row("read-old", { createdAtMs: AT - 20_000, readAtMs: AT }),
      ],
      AT
    );
    expect(unreadAgentArrivalIds(arrivals)).toEqual(["unread-new"]);
    expect(
      ids(visibleAgentArrivals(arrivals, { filter: "all", hasMore: true, oldestEntryAtMs: AT - 10_000 }))
    ).toEqual(["unread-new", "read-mid"]);
    expect(
      ids(visibleAgentArrivals(arrivals, { filter: "all", hasMore: false, oldestEntryAtMs: AT - 10_000 }))
    ).toEqual(["unread-new", "read-mid", "read-old"]);
    expect(ids(visibleAgentArrivals(arrivals, { filter: "unread", hasMore: false }))).toEqual(["unread-new"]);
    expect(visibleAgentArrivals(arrivals, { filter: "dm", hasMore: false })).toEqual([]);
  });

  it("처리할 일 아래에서 도착 줄을 시간 차례로 끼워 넣고, 캐시 읽음 갱신은 안 읽은 줄만 적는다", () => {
    const merged = mergeWithAgentArrivals(
      [
        { kind: "task", key: "t1", atMs: 10 },
        { kind: "dm", key: "m1", atMs: 300 },
        { kind: "mention", key: "m2", atMs: 100 },
      ],
      [
        { kind: "arrival", key: "a1", atMs: 200 },
        { kind: "arrival", key: "a2", atMs: 400 },
      ]
    );
    expect(merged.map((item) => item.key)).toEqual(["t1", "a2", "m1", "a1", "m2"]);

    const rows = [row("a"), row("b", { readAtMs: AT - 1 }), row("c")];
    const next = markInviteNoticeRowsRead(rows, ["a", "b"], AT);
    expect(next?.map((one) => one.readAtMs)).toEqual([AT, AT - 1, undefined]);
    expect(markInviteNoticeRowsRead(undefined, ["a"], AT)).toBeUndefined();
  });
});

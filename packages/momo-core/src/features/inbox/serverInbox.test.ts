import { afterEach, describe, expect, it, vi } from "vitest";
import { installCoreHost, resetCoreHost, type SessionPort } from "../../runtime/host";
import { ApiError, fetchInbox, isInboxAbsent, markInboxItemRead, markInboxReadAll } from "../../lib/api";
import {
  DM_MEMBERS_CHANGED_EVENT,
  TEAM_MEMORY_ADMIN_NOTIFIED_EVENT,
  asInboxEvent,
  dmMembersChangedChannelId,
  inboxQueryString,
  isDmMembersChangedSignal,
  isFollowedUnreadSignal,
  isTeamMemoryAdminNotifiedSignal,
  parseInboxItem,
  parseInboxPage,
  parseInboxTimeMs,
  parseTeamMemoryAdminNotice,
  readStateRailChannelName,
} from "./serverInbox";
import { isServerItemUnread, matchesMailboxFilter, mailboxCounts, serverEntry } from "./mailbox";

import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { createMessageCopy } from "../../testkit";

// 낱말은 사전에 있다(#6045). 시험은 한국어 생성물로 풀어 예전과 같은 문장을 그대로 단정한다.
const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });

const ME = "00000000-0000-7000-8000-000000000101";
const BOT = "00000000-0000-7000-8000-000000000301";

// E2 응답 모양 그대로(camelCase, 시각은 마이크로초 Z).
const WIRE_ITEM = {
  id: "00000000-0000-7000-8000-0000000009a1",
  kind: "reply_to_me",
  reasons: ["reply_to_me", "mention"],
  channel: { id: "00000000-0000-7000-8000-000000000201", name: "agent-lab", kind: "public" },
  message: {
    id: "00000000-0000-7000-8000-0000000008a1",
    seq: 41,
    authorMemberId: BOT,
    preview: "배포 로그 확인했어요",
    deleted: false,
  },
  quotedMessage: {
    id: "00000000-0000-7000-8000-0000000008a0",
    authorMemberId: ME,
    preview: "배포 어떻게 됐어?",
    deleted: false,
  },
  actorMemberId: BOT,
  createdAt: "2026-10-11T04:07:12.123456Z",
  readAt: null,
};

describe("부제: 제품 말투(#3694)", () => {
  it("모든 종류의 이유 문장이 「회원님」 없이 해요체다", () => {
    const kinds = ["reply_to_me", "mention", "thread_reply", "dm"] as const;
    const reasons = kinds.map(
      (kind) =>
        serverEntry(parseInboxItem({ ...WIRE_ITEM, kind })!, {
          formatMessage: ko,
          channelLabel: "#agent-lab",
          place: { kind: "channel" as const, name: "agent-lab" },
          actor: { name: "그록봇", isAgent: false },
          nowMs: 0,
        }).reason
    );
    expect(reasons[0]).toBe("내 글에 답하거나 인용했어요.");
    for (const reason of reasons) expect(reason).not.toContain("회원님");
  });
});

describe("시각: 마이크로초를 밀리초로 자른 뒤 읽는다", () => {
  it("6자리 소수부를 밀리초까지만 쓴다", () => {
    expect(parseInboxTimeMs("2026-10-11T04:07:12.123456Z")).toBe(
      Date.UTC(2026, 9, 11, 4, 7, 12, 123)
    );
    expect(parseInboxTimeMs("2026-10-11T04:07:12.9Z")).toBe(
      Date.UTC(2026, 9, 11, 4, 7, 12, 900)
    );
    expect(parseInboxTimeMs("nope")).toBeNull();
  });
});

describe("parseInboxItem / parseInboxPage", () => {
  it("서버 종류를 화면 종류로 옮기고 안 읽음은 readAt이 비었는지로 정한다", () => {
    const item = parseInboxItem(WIRE_ITEM);
    expect(item?.kind).toBe("reply_to_me");
    expect(item?.readAtMs).toBeNull();
    const entry = serverEntry(item!, {
      formatMessage: ko,
      channelLabel: "#agent-lab",
          place: { kind: "channel" as const, name: "agent-lab" },
      actor: { name: "그록봇", handle: "grokbot", isAgent: true },
      nowMs: Date.UTC(2026, 9, 11, 4, 8, 12),
    });
    expect(entry.kind).toBe("reply");
    expect(entry.itemId).toBe(WIRE_ITEM.id);
    expect(entry.unread).toBe(true);
    expect(entry.typeLabel).toBe("답글 · #agent-lab");
    expect(entry.actor).toBe("그록봇");
    expect(entry.actorIsAgent).toBe(true);
    expect(entry.quotedPreview).toBe("배포 어떻게 됐어?");
    expect(entry.timeLabel).toBe("1분 전");
  });

  it("읽은 항목은 항목으로 남고 안 읽음이 아니다", () => {
    const read = parseInboxItem({ ...WIRE_ITEM, readAt: "2026-10-11T04:09:00.000001Z" })!;
    const entry = serverEntry(read, { formatMessage: ko,
      channelLabel: "#agent-lab",
          place: { kind: "channel" as const, name: "agent-lab" },
      actor: { name: "그록봇", isAgent: false },
      nowMs: Date.UTC(2026, 9, 11, 5),
    });
    expect(entry.unread).toBe(false);
  });

  it("삭제된 메시지와 빈 미리보기는 자리표시 문장으로 말한다", () => {
    const del = parseInboxItem({
      ...WIRE_ITEM,
      message: { ...WIRE_ITEM.message, preview: "", deleted: true },
    })!;
    const entry = serverEntry(del, { formatMessage: ko,
      channelLabel: "#x",
      place: { kind: "channel", name: "x" },
      actor: { name: "a", isAgent: false },
      nowMs: 0,
    });
    expect(entry.preview).toBe("삭제된 메시지예요.");
  });

  it("모양이 깨진 줄만 버리고 모르는 종류는 받지 않는다", () => {
    const page = parseInboxPage({
      items: [WIRE_ITEM, { id: "x" }, { ...WIRE_ITEM, kind: "task" }],
      nextCursor: "abc",
      unreadCount: 3,
    });
    expect(page?.items).toHaveLength(1);
    expect(page?.nextCursor).toBe("abc");
    expect(page?.unreadCount).toBe(3);
    expect(parseInboxPage({ nope: true })).toBeNull();
    expect(parseInboxPage({ items: [], nextCursor: null, unreadCount: 0 })?.nextCursor).toBeNull();
  });

  it("필터는 종류가 아니라 사유로 건다(멘션이기도 한 답글은 멘션 탭에도 있다)", () => {
    const entry = serverEntry(parseInboxItem(WIRE_ITEM)!, {
      formatMessage: ko,
      channelLabel: "#a",
      place: { kind: "channel", name: "a" },
      actor: { name: "a", isAgent: false },
      nowMs: 0,
    });
    expect(matchesMailboxFilter(entry, "reply")).toBe(true);
    expect(matchesMailboxFilter(entry, "mention")).toBe(true);
    expect(matchesMailboxFilter(entry, "thread")).toBe(false);
    expect(mailboxCounts([entry]).mention).toBe(1);
    expect(mailboxCounts([entry]).reply).toBe(1);
    expect(mailboxCounts([entry]).all).toBe(1);
  });
});

describe("쿼리·실시간 이름", () => {
  it("all은 생략하고 나머지만 싣는다", () => {
    expect(inboxQueryString({})).toBe("");
    expect(inboxQueryString({ filter: "all" })).toBe("");
    expect(inboxQueryString({ filter: "reply", cursor: "a b", limit: 30 })).toBe(
      "?filter=reply&cursor=a+b&limit=30"
    );
  });

  it("개인 채널 접미사는 대문자고 인박스 신호만 거른다", () => {
    expect(readStateRailChannelName("ab-cd")).toBe("user:read-state#AB-CD");
    expect(
      asInboxEvent({ type: "inbox_item.created", v: 1, payload: { item_id: "X1" } })
    ).toEqual({ type: "inbox_item.created", itemId: "X1" });
    expect(asInboxEvent({ type: "inbox.read_all", payload: { marked: 2 } })).toEqual({
      type: "inbox.read_all",
    });
    expect(asInboxEvent({ type: "read_state.updated" })).toBeNull();
    expect(asInboxEvent("x")).toBeNull();
  });

  it("따라가는 스레드의 답글 신호(#5667)는 따로 읽고, 인박스 신호로 읽지 않는다(인박스 목록을 다시 읽을 까닭이 없다)", () => {
    const frame = {
      type: "followed_unread.updated",
      v: 1,
      payload: { workspace_id: "W", member_id: "M", channel_id: "C", root_id: "R" },
    };
    expect(isFollowedUnreadSignal(frame)).toBe(true);
    expect(asInboxEvent(frame)).toBeNull();
    expect(isFollowedUnreadSignal({ type: "inbox_item.created", payload: { item_id: "X1" } })).toBe(false);
    expect(isFollowedUnreadSignal({ type: "scheduled_message.updated" })).toBe(false);
    expect(isFollowedUnreadSignal("followed_unread.updated")).toBe(false);
  });

  // 되돌리면 빨개지는 줄: `serverInbox.ts`의 `dmMembersChangedChannelId`에서 `DM_MEMBERS_CHANGED_EVENT` 비교나 `payload.channel_id` 확인을 빼면 실패한다.
  it("DM 참여자 바뀜 신호(#8126)만 참으로 가르고, 다른 종류 · 문자열 · 빈 값 · payload 없음은 버린다", () => {
    const channelId = "00000000-0000-7000-8000-000000000201";
    const frame = { type: DM_MEMBERS_CHANGED_EVENT, payload: { channel_id: channelId } };
    expect(isDmMembersChangedSignal(frame)).toBe(true);
    expect(dmMembersChangedChannelId(frame)).toBe(channelId);
    expect(asInboxEvent(frame)).toBeNull();
    expect(isFollowedUnreadSignal(frame)).toBe(false);
    // 다른 종류
    expect(isDmMembersChangedSignal({ type: "inbox_item.created", payload: { item_id: "X1" } })).toBe(false);
    expect(isDmMembersChangedSignal({ type: "followed_unread.updated", payload: { channel_id: channelId } })).toBe(false);
    // 문자열
    expect(isDmMembersChangedSignal("dm.members.changed")).toBe(false);
    // 빈 것
    expect(isDmMembersChangedSignal(null)).toBe(false);
    expect(isDmMembersChangedSignal(undefined)).toBe(false);
    expect(isDmMembersChangedSignal({})).toBe(false);
    // payload 없음 · 어긋난 payload
    expect(isDmMembersChangedSignal({ type: DM_MEMBERS_CHANGED_EVENT })).toBe(false);
    expect(isDmMembersChangedSignal({ type: DM_MEMBERS_CHANGED_EVENT, payload: {} })).toBe(false);
    expect(isDmMembersChangedSignal({ type: DM_MEMBERS_CHANGED_EVENT, payload: { channel_id: "" } })).toBe(false);
    expect(isDmMembersChangedSignal({ type: DM_MEMBERS_CHANGED_EVENT, payload: { channel_id: 123 } })).toBe(false);
  });
});

function installHost(): void {
  const session: SessionPort = {
    getAccessToken: () => "t",
    getRefreshToken: () => null,
    getPersistedSession: () => null,
    applyLogin: () => {},
    applyRotation: () => {},
    markAuthExpired: () => {},
    clearSession: () => {},
  };
  installCoreHost({
    apiBase: () => "https://oort.test",
    absoluteApiBase: () => "https://oort.test",
    buildMode: () => "test",
    session,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetCoreHost();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("API 클라이언트", () => {
  it("GET /inbox, PUT read, POST read-all의 경로·메서드", async () => {
    installHost();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ items: [WIRE_ITEM], nextCursor: "n", unreadCount: 1 }))
      .mockResolvedValueOnce(
        json({ id: WIRE_ITEM.id, readAt: "2026-10-11T04:10:00.000001Z", unreadCount: 0 })
      )
      .mockResolvedValueOnce(json({ marked: 4, unreadCount: 0 }));
    vi.stubGlobal("fetch", fetchMock);

    const page = await fetchInbox("ws-1", { filter: "unread", limit: 30 });
    expect(page.items).toHaveLength(1);
    const read = await markInboxItemRead("ws-1", WIRE_ITEM.id);
    expect(read.unreadCount).toBe(0);
    const all = await markInboxReadAll("ws-1", { filter: "mention" });
    expect(all.marked).toBe(4);

    const calls = fetchMock.mock.calls.map((c) => [String(c[0]), c[1]?.method ?? "GET"]);
    expect(calls).toEqual([
      ["https://oort.test/v1/workspaces/ws-1/inbox?filter=unread&limit=30", "GET"],
      [`https://oort.test/v1/workspaces/ws-1/inbox/${WIRE_ITEM.id}/read`, "PUT"],
      ["https://oort.test/v1/workspaces/ws-1/inbox/read-all?filter=mention", "POST"],
    ]);
  });

  it("404만 구 서버다: 5xx는 장애이므로 후퇴하지 않는다", async () => {
    installHost();
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(json({ error: { message: "not found" } }, 404))
        .mockResolvedValueOnce(json({ error: { message: "boom" } }, 500))
    );
    const absent = await fetchInbox("ws-1").catch((e: unknown) => e);
    expect(isInboxAbsent(absent)).toBe(true);
    const outage = await fetchInbox("ws-1").catch((e: unknown) => e);
    expect(outage).toBeInstanceOf(ApiError);
    expect(isInboxAbsent(outage)).toBe(false);
    expect(isInboxAbsent(new TypeError("network"))).toBe(false);
  });
});

// ---- 점은 항목의 readAt과 채널 읽음 위치를 합쳐 정한다 (#5331) ----------------------

describe("isServerItemUnread: 위치가 항목을 지났으면 목록이 낡았어도 안 읽음이 아니다(ADR-0199 D3)", () => {
  const at = (seq: number, readAt: string | null = null) =>
    parseInboxItem({ ...WIRE_ITEM, message: { ...WIRE_ITEM.message, seq }, readAt })!;
  const READ = "2026-11-05T05:00:00.000000Z";

  it("위치를 모르면(읽음 투영이 아직 안 왔다) 항목의 readAt만 본다", () => {
    expect(isServerItemUnread(at(5), undefined)).toBe(true);
    expect(isServerItemUnread(at(5, READ), undefined)).toBe(false);
  });

  it("목록은 안 읽음이라 해도 위치가 항목에 닿았거나 지났으면 안 읽음이 아니다(같은 seq 포함)", () => {
    expect(isServerItemUnread(at(5), 5)).toBe(false);
    expect(isServerItemUnread(at(5), 9)).toBe(false);
    expect(isServerItemUnread(at(5), 0)).toBe(true);
  });

  it("위치가 항목에 한 칸 못 미치면 안 읽음이다", () => {
    expect(isServerItemUnread(at(5), 4)).toBe(true);
  });

  it("목록이 읽음이라 하면 위치가 어디든 읽음이다 — 점을 켜는 방향은 없다", () => {
    expect(isServerItemUnread(at(5, READ), 0)).toBe(false);
    expect(isServerItemUnread(at(5, READ), 2)).toBe(false);
  });

  it("serverEntry는 그 판정을 쓰고 안 읽음 말고는 아무것도 바꾸지 않는다", () => {
    const input = { formatMessage: ko, channelLabel: "#agent-lab",
          place: { kind: "channel" as const, name: "agent-lab" }, actor: { name: "그록봇", isAgent: false }, nowMs: 0 };
    const plain = serverEntry(at(5), input);
    const passed = serverEntry(at(5), { ...input, lastReadSeq: 5 });
    expect(plain.unread).toBe(true);
    expect(passed.unread).toBe(false);
    expect({ ...passed, unread: true }).toEqual(plain);
  });
});

describe("팀 기억 관리자 알림 (InboxPage.teamMemoryNotices, #7381 · #7390)", () => {
  const NOTICE_ID = "00000000-0000-7000-8000-0000000009c1";
  const AGENT_ID = "00000000-0000-7000-8000-0000000009c2";
  const ACTOR_ID = "00000000-0000-7000-8000-0000000009c3";

  it("rollout_required와 teammate_call_enabled 알림을 파싱하고 없는 필드는 지어내지 않는다", () => {
    const rollout = parseTeamMemoryAdminNotice({
      id: NOTICE_ID,
      kind: "rollout_required",
      summaryLine: "에이전트별 팀 기억 허용을 확인해 주세요.",
      createdAt: "2026-12-14T08:00:00.123456Z",
      readAt: null,
    });
    expect(rollout).toEqual({
      id: NOTICE_ID,
      kind: "rollout_required",
      summaryLine: "에이전트별 팀 기억 허용을 확인해 주세요.",
      createdAtMs: Date.UTC(2026, 11, 14, 8, 0, 0, 123),
      readAtMs: null,
    });
    expect("agentMemberId" in rollout!).toBe(false);
    expect("actorMemberId" in rollout!).toBe(false);

    const teammate = parseTeamMemoryAdminNotice({
      id: NOTICE_ID,
      kind: "teammate_call_enabled",
      agentMemberId: AGENT_ID,
      actorMemberId: ACTOR_ID,
      summaryLine: "내 비서의 팀원 호출이 켜졌어요.",
      createdAt: "2026-12-14T08:01:00.000000Z",
      readAt: "2026-12-14T08:02:00.000000Z",
    });
    expect(teammate).toEqual({
      id: NOTICE_ID,
      kind: "teammate_call_enabled",
      agentMemberId: AGENT_ID,
      actorMemberId: ACTOR_ID,
      summaryLine: "내 비서의 팀원 호출이 켜졌어요.",
      createdAtMs: Date.UTC(2026, 11, 14, 8, 1, 0),
      readAtMs: Date.UTC(2026, 11, 14, 8, 2, 0),
    });

    expect(parseTeamMemoryAdminNotice({ id: NOTICE_ID, kind: "unknown", summaryLine: "x", createdAt: "2026-12-14T08:00:00Z", readAt: null })).toBeNull();
    expect(parseTeamMemoryAdminNotice({ id: "", kind: "rollout_required", summaryLine: "x", createdAt: "2026-12-14T08:00:00Z", readAt: null })).toBeNull();
  });

  it("InboxPage에서 teamMemoryNotices가 비거나 없으면 키를 생략하고, 있으면 깨진 줄만 걸러 싣는다", () => {
    const legacy = parseInboxPage({ items: [], nextCursor: null, unreadCount: 0 });
    expect(legacy).toEqual({ items: [], nextCursor: null, unreadCount: 0 });
    expect("teamMemoryNotices" in legacy!).toBe(false);

    const empty = parseInboxPage({ items: [], nextCursor: null, unreadCount: 0, teamMemoryNotices: [] });
    expect("teamMemoryNotices" in empty!).toBe(false);

    const withNotices = parseInboxPage({
      items: [],
      nextCursor: null,
      unreadCount: 1,
      teamMemoryNotices: [
        {
          id: NOTICE_ID,
          kind: "rollout_required",
          summaryLine: "허용 목록을 확인해 주세요.",
          createdAt: "2026-12-14T08:00:00Z",
          readAt: null,
        },
        { id: "bad", kind: "invalid" },
      ],
    });
    expect(withNotices?.teamMemoryNotices).toHaveLength(1);
    expect(withNotices?.teamMemoryNotices?.[0]?.id).toBe(NOTICE_ID);
  });

  it("「내 확인 차례」는 있을 때만 싣고, 답할 단계를 모르는 줄은 버린다 (#8202)", () => {
    const row = { number: 12, title: "배너 글자", projectId: "p", projectName: "랜딩", stageName: "확인", stepId: "s", requestedAt: "2026-12-23T01:00:00.123456Z" };
    const page = parseInboxPage({ items: [], nextCursor: null, unreadCount: 0, todoCount: 2, workConfirmationsPending: [row, { ...row, stepId: undefined }] });
    expect(page?.workConfirmations).toEqual([
      { number: 12, title: "배너 글자", projectId: "p", projectName: "랜딩", stageName: "확인", stepId: "s", requestedAtMs: Date.UTC(2026, 11, 23, 1, 0, 0, 123) },
    ]);
    expect("workConfirmations" in parseInboxPage({ items: [], nextCursor: null, unreadCount: 0 })!).toBe(false);
  });

  it("「나에게 온 업무」는 아는 종류만 싣고, 모르는 종류와 어긋난 줄은 버린다 (#8202)", () => {
    const from = { projectId: "p", projectName: "겨울 꾸러미", byMemberId: "m" };
    const read = (...rows: unknown[]) => parseInboxPage({ items: [], nextCursor: null, unreadCount: 0, todoCount: 0, workArrivalsPending: rows })?.workArrivals;
    expect(read(
      { ...from, kind: "assigned", number: 12, title: "책갈피 종이", hasDescription: false, textVersion: "v1" },
      { ...from, kind: "returned", number: 9, title: "안내문", reason: "둘째 줄이 길어요" },
      { kind: "joined", projectId: "p", projectName: "겨울 꾸러미" },
      { ...from, kind: "handed_over", number: 3, title: "나중에 생긴 종류" },
      { ...from, kind: "assigned", title: "번호 없는 줄" },
    )).toEqual([
      { ...from, kind: "assigned", number: 12, title: "책갈피 종이", hasDescription: false, textVersion: "v1" },
      { ...from, kind: "returned", number: 9, title: "안내문", reason: "둘째 줄이 길어요", hasDescription: null, textVersion: null },
      { kind: "joined", projectId: "p", projectName: "겨울 꾸러미", byMemberId: null },
    ]);
    // 설명이 있는지 모르는 맡음은 줄에서 받지 않고 열어 읽는다.
    expect(read({ ...from, kind: "assigned", number: 12, title: "책갈피 종이", textVersion: "v1" })).toMatchObject([{ hasDescription: true }]);
    expect(read()).toBeUndefined();
  });

  it("개인 채널의 memory.agent_grant.admin_notified 신호만 참으로 가른다", () => {
    expect(isTeamMemoryAdminNotifiedSignal({ type: TEAM_MEMORY_ADMIN_NOTIFIED_EVENT })).toBe(true);
    expect(isTeamMemoryAdminNotifiedSignal({ type: "inbox_item.created" })).toBe(false);
    expect(isTeamMemoryAdminNotifiedSignal(null)).toBe(false);
  });
});

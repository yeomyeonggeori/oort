import { describe, expect, it } from "vitest";
import { parseTeamMemoryAdminNotice } from "./serverInbox";
import { agentDefaultAsk, visibleMemoryNotices, needsMe, needsMeTodo, waitingNoticeIds, waitingSignalIds } from "./needsMe";
import type { ServerInboxSignalItem } from "./signalInbox";

describe("needsMe (#3337 단일 출처)", () => {
  it("승인·응답 필요 칸·멘션을 모두 합한다", () => {
    expect(
      needsMe({
        decidableApprovalIds: ["a1", "a2"],
        waitingPaneIds: ["p1"],
        unreadMentions: 3,
      })
    ).toEqual({ approvals: 2, panes: 1, mentions: 3, arrivals: 0, signals: 0, total: 6 });
  });

  it("승인만 있어도 센다 (멘션만 세던 옛 배지의 회귀)", () => {
    expect(
      needsMe({ decidableApprovalIds: ["a1"], waitingPaneIds: [], unreadMentions: 0 }).total
    ).toBe(1);
  });

  it("응답 필요 칸만 있어도 센다", () => {
    expect(
      needsMe({ decidableApprovalIds: [], waitingPaneIds: ["p1", "p2"], unreadMentions: 0 }).total
    ).toBe(2);
  });

  it("같은 승인 id와 같은 칸 id는 한 번만 센다 (이중 계산 금지)", () => {
    const n = needsMe({
      decidableApprovalIds: ["a1", "a1", "a1"],
      waitingPaneIds: ["p1", "p1"],
      unreadMentions: 0,
    });
    expect(n).toEqual({ approvals: 1, panes: 1, mentions: 0, arrivals: 0, signals: 0, total: 2 });
  });

  it("내 확인을 기다리는 업무는 결정 대기로 함께 센다 (#8202)", () => {
    expect(
      needsMe({ decidableApprovalIds: ["a1"], workConfirmationIds: ["s1", "s2", "s2"], waitingPaneIds: [], unreadMentions: 1 })
    ).toEqual({ approvals: 3, panes: 0, mentions: 1, arrivals: 0, signals: 0, total: 4 });
  });

  it("나에게 온 업무는 따로 세어 합에 더한다. 답할 일(`approvals`)이 아니고, 같은 줄은 한 번만 센다 (#8202)", () => {
    expect(
      needsMe({ decidableApprovalIds: ["a1"], waitingPaneIds: [], unreadMentions: 1, workArrivalKeys: ["item:9", "item:9", "project:p"] })
    ).toEqual({ approvals: 1, panes: 0, mentions: 1, arrivals: 2, signals: 0, total: 4 });
  });

  it("들어온 에이전트의 안 읽은 알림은 합에만 들고 결정 대기에는 들지 않는다 (#8079)", () => {
    expect(
      needsMe({ decidableApprovalIds: ["a1"], waitingPaneIds: [], unreadMentions: 1, unreadArrivalIds: ["n1", "n2", "n2"] })
    ).toEqual({ approvals: 1, panes: 0, mentions: 1, arrivals: 0, signals: 0, total: 4 });
  });

  it("온 업무와 들어온 에이전트가 함께 있으면 합에는 둘 다 들고, 받아야 닫히는 수(`arrivals`)에는 업무만 든다", () => {
    expect(
      needsMe({ decidableApprovalIds: [], waitingPaneIds: [], unreadMentions: 0, workArrivalKeys: ["item:9"], unreadArrivalIds: ["n1", "n2"] })
    ).toEqual({ approvals: 0, panes: 0, mentions: 0, arrivals: 1, signals: 0, total: 3 });
  });

  it("처리함에 열린 신고는 합에만 든다 (ADR-0241 D11)", () => {
    expect(needsMe({ decidableApprovalIds: ["a1"], waitingPaneIds: [], unreadMentions: 1, openReports: 3 })).toEqual({ approvals: 1, panes: 0, mentions: 1, arrivals: 0, signals: 0, total: 5 });
  });

  it("음수·NaN 멘션 수는 0으로 접는다", () => {
    expect(needsMe({ decidableApprovalIds: [], waitingPaneIds: [], unreadMentions: -2 }).total).toBe(0);
    expect(needsMe({ decidableApprovalIds: [], waitingPaneIds: [], unreadMentions: NaN }).total).toBe(0);
  });

  it("나에게 온 신호와 안 읽은 팀 기억 알림은 처리할 일과 합에 함께 든다 (#8126)", () => {
    const n = needsMe({ decidableApprovalIds: ["a1"], waitingPaneIds: [], unreadMentions: 1, signalIds: ["s1", "s1"], noticeIds: ["n1"], openReports: 2 });
    expect(n).toEqual({ approvals: 1, panes: 0, mentions: 1, arrivals: 0, signals: 2, total: 6 });
    // 칩의 수는 묶음에 선 것이고, 멘션과 신고는 제 칩이 센다. 셋을 더하면 옆 메뉴의 알약이다.
    expect(needsMeTodo(n)).toBe(3);
    expect(needsMeTodo(n) + n.mentions + 2).toBe(n.total);
  });

  it("신호는 줄이 서는 것만, 알림은 관리자가 아직 안 읽은 것만 센다 (#8126)", () => {
    const NOW = 1_800_000_000_000;
    const signal = (over: Partial<ServerInboxSignalItem>): ServerInboxSignalItem => ({
      id: "i", signalId: "s1", installationId: "w1", channelId: "c1", channelName: "배포", messageId: "m1", messageSeq: 3, addressLabel: "배포 알림",
      assignedHumanId: "me", status: "failed", severity: "normal", automationStage: "triage_and_work", summary: "", createdAtMs: NOW, updatedAtMs: NOW,
      claimedAtMs: null, readAtMs: null, ...over,
    });
    const options = {
      viewerMemberId: "me", viewerRole: "member" as const, viewerMemberKind: "human" as const, rosterReady: true,
      accessibleChannels: [{ id: "c1", kind: "public" as const }], channelsReady: true, nowMs: NOW,
    };
    const signals = [signal({}), signal({ signalId: "s2", status: "resolved" }), signal({ signalId: "s3", assignedHumanId: "you" }), signal({ signalId: "s4", channelId: "gone" })];
    expect(waitingSignalIds(signals, options)).toEqual(["s1"]);

    const notice = (id: string, readAtMs: number | null) => ({ id, kind: "teammate_call_enabled" as const, summaryLine: "정해 주세요", createdAtMs: NOW, readAtMs });
    const notices = [notice("n1", null), notice("n2", NOW)];
    const admin = { provided: true, rosterReady: true, role: "owner" as const };
    expect(waitingNoticeIds(notices, admin)).toEqual(["n1"]);
    expect(waitingNoticeIds(notices, { ...admin, role: "member" })).toEqual([]);
    expect(waitingNoticeIds(notices, { ...admin, rosterReady: false })).toEqual([]);
    expect(waitingNoticeIds(notices, { ...admin, provided: false })).toEqual([]);
  });
});

it("한 장만 세며 읽기 알림은 일반 목록에만 선다. 더 새 답에서 질문이 빠지면 사라진다", () => {
  const raw = { id: "n1", kind: "agent_default_ask", summaryLine: "질문", createdAt: "2026-12-31T00:00:00Z", readAt: null };
  const ask = parseTeamMemoryAdminNotice(raw)!;
  const reading = parseTeamMemoryAdminNotice({ ...raw, id: "n2", kind: "agent_default_reading", agentMemberId: "a" })!;
  expect(ask.kind).toBe("agent_default_ask");
  expect(reading.kind).toBe("agent_default_reading");
  const notices = [ask, { ...ask, id: "dup" }, reading, { ...ask, kind: "rollout_required" as const }];
  expect(waitingNoticeIds(notices, { provided: true, rosterReady: true, role: "admin" })).toEqual(["n1"]);
  expect(visibleMemoryNotices(notices, "task", true)).toEqual([]);
  expect(visibleMemoryNotices(notices, "all", true)).toEqual([reading]);
  expect(visibleMemoryNotices(notices, "unread", true)).toEqual([reading]);
  expect(agentDefaultAsk(notices)).toBe(ask);
  expect(agentDefaultAsk([reading])).toBeUndefined();
  expect(agentDefaultAsk([{...ask, readAtMs: 1}])).toBeUndefined();
  expect(agentDefaultAsk()).toBeUndefined();
});

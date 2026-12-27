import { describe, expect, it } from "vitest";
import { needsMe } from "./needsMe";

describe("needsMe (#3337 단일 출처)", () => {
  it("승인·응답 필요 칸·멘션을 모두 합한다", () => {
    expect(
      needsMe({
        decidableApprovalIds: ["a1", "a2"],
        waitingPaneIds: ["p1"],
        unreadMentions: 3,
      })
    ).toEqual({ approvals: 2, panes: 1, mentions: 3, arrivals: 0, total: 6 });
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
    expect(n).toEqual({ approvals: 1, panes: 1, mentions: 0, arrivals: 0, total: 2 });
  });

  it("내 확인을 기다리는 업무는 결정 대기로 함께 센다 (#8202)", () => {
    expect(
      needsMe({ decidableApprovalIds: ["a1"], workConfirmationIds: ["s1", "s2", "s2"], waitingPaneIds: [], unreadMentions: 1 })
    ).toEqual({ approvals: 3, panes: 0, mentions: 1, arrivals: 0, total: 4 });
  });

  it("나에게 온 업무는 따로 세어 합에 더한다. 답할 일(`approvals`)이 아니고, 같은 줄은 한 번만 센다 (#8202)", () => {
    expect(
      needsMe({ decidableApprovalIds: ["a1"], waitingPaneIds: [], unreadMentions: 1, workArrivalKeys: ["item:9", "item:9", "project:p"] })
    ).toEqual({ approvals: 1, panes: 0, mentions: 1, arrivals: 2, total: 4 });
  });

  it("들어온 에이전트의 안 읽은 알림은 합에만 들고 결정 대기에는 들지 않는다 (#8079)", () => {
    expect(
      needsMe({ decidableApprovalIds: ["a1"], waitingPaneIds: [], unreadMentions: 1, unreadArrivalIds: ["n1", "n2", "n2"] })
    ).toEqual({ approvals: 1, panes: 0, mentions: 1, arrivals: 0, total: 4 });
  });

  it("온 업무와 들어온 에이전트가 함께 있으면 합에는 둘 다 들고, 받아야 닫히는 수(`arrivals`)에는 업무만 든다", () => {
    expect(
      needsMe({ decidableApprovalIds: [], waitingPaneIds: [], unreadMentions: 0, workArrivalKeys: ["item:9"], unreadArrivalIds: ["n1", "n2"] })
    ).toEqual({ approvals: 0, panes: 0, mentions: 0, arrivals: 1, total: 3 });
  });

  it("처리함에 열린 신고는 합에만 든다 (ADR-0241 D11)", () => {
    expect(needsMe({ decidableApprovalIds: ["a1"], waitingPaneIds: [], unreadMentions: 1, openReports: 3 })).toEqual({ approvals: 1, panes: 0, mentions: 1, arrivals: 0, total: 5 });
  });

  it("음수·NaN 멘션 수는 0으로 접는다", () => {
    expect(needsMe({ decidableApprovalIds: [], waitingPaneIds: [], unreadMentions: -2 }).total).toBe(0);
    expect(needsMe({ decidableApprovalIds: [], waitingPaneIds: [], unreadMentions: NaN }).total).toBe(0);
  });
});

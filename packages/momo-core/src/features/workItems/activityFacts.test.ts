import { describe, expect, it } from "vitest";
import { groupByActivity, localActivityCalendar, workItemActivityFacts } from "./activityView";
import type { WorkItem } from "./model";

// 업무 → 활동 사실(#7292): 서버 `activity`만 「하는 중」을 켜고, 닫은 시각으로 날짜를 짐작하지 않는다(H8).
const item = (number: number, o: Partial<WorkItem> = {}): WorkItem => ({
  id: `w${number}`, number, title: `T${number}`, homeChannelId: "c", status: "planned", assigneeMemberId: "me",
  doerMemberId: null, requestedByMemberId: "me", onBehalfOfMemberId: "me", createdAtMs: 0, closedAtMs: null,
  pendingHandoff: false, participants: [], dots: { inProgress: false, approvalRequested: false }, ...o,
});

describe("workItemActivityFacts (#7292)", () => {
  it("진행 중 · 승인 요청 점은 하는 중, 닫힌 업무는 끝남(닫은 시각이 어제여도), 아무 일 없는 예정은 빠진다", () => {
    const now = Date.UTC(2026, 11, 14, 12);
    const rows = [
      item(1, { dots: { inProgress: true, approvalRequested: false } }),
      item(2, { dots: { inProgress: false, approvalRequested: true } }),
      item(3, { status: "done", closedAtMs: now - 86_400_000 * 3 }),
      item(4, { status: "cancelled" }),
      item(5),
    ].map(workItemActivityFacts);
    const groups = groupByActivity(rows, localActivityCalendar(now));
    expect(groups.map((g) => [g.bucket, g.rows.map((r) => r.number)])).toEqual([
      ["doing", [2, 1]], ["finished", [4, 3]], ["yesterday", []], ["thisWeek", []], ["earlier", []],
    ]);
    expect(rows.every((r) => r.runStartedAtMs === null && r.runEndedAtMs === null && r.hasRun === null)).toBe(true);
  });
});

describe("localActivityCalendar (#7292)", () => {
  it("오늘 · 어제 · 주 시작을 이 기기 시간대 날 번호로 잰다", () => {
    const now = new Date(2026, 11, 16, 15, 0).getTime(); // 수요일
    const cal = localActivityCalendar(now);
    expect(cal.dayOf(new Date(2026, 11, 16, 0, 5).getTime())).toBe(cal.today);
    expect(cal.dayOf(new Date(2026, 11, 15, 23, 55).getTime())).toBe(cal.today - 1);
    expect(cal.weekStartDay).toBe(cal.dayOf(new Date(2026, 11, 14, 9).getTime())); // 월요일
    expect(localActivityCalendar(now, 7).weekStartDay).toBe(cal.dayOf(new Date(2026, 11, 13, 9).getTime())); // 일요일
    const sunday = new Date(2026, 11, 20, 9).getTime();
    expect(localActivityCalendar(sunday).weekStartDay).toBe(cal.weekStartDay);
  });
});

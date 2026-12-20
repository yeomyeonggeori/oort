import type { MessageKey } from "../../i18n/generated/messages";
import type { WorkJobRow } from "../workbench/workJobs";
import type { WorkItem } from "./model";

// =============================================================================
// 눈 단추 — 활동 보기(증보 H8, 시안 W1b · W13b): 하는 중 → 끝남 → 어제 · 이번 주 · 그 전.
// 경과 시간 · 끝난 시각은 에이전트 작업(run)에만 싣는다. 사람이 하는 업무에는 시간이 없다.
// =============================================================================

export type ActivityBucket = "doing" | "finished" | "yesterday" | "thisWeek" | "earlier";

export const ACTIVITY_BUCKET_KEY: Record<ActivityBucket, MessageKey> = {
  doing: "workItems.activity.doing",
  finished: "workItems.activity.finished",
  yesterday: "workItems.activity.yesterday",
  thisWeek: "workItems.activity.thisWeek",
  earlier: "workItems.activity.earlier",
};

/** 활동 보기 한 줄의 사실. 서버가 정해 내려 준 값만(W9-A2) — 클라이언트는 짐작하지 않는다. */
export interface ActivityFacts {
  number: number;
  /** 살아 있는 관련 작업이 있거나 사람이 진행 중으로 둔 업무. */
  live: boolean;
  /** 관련 작업(에이전트 run)이 있는 업무인가. 서버가 아직 싣지 않으면(null) 없음으로 읽는다. */
  hasRun: boolean | null;
  /** 완료 · 취소로 닫힌 업무. */
  closed: boolean;
  /** 지금 도는 에이전트 작업이 시작한 때. 사람이 하는 업무는 null. */
  runStartedAtMs: number | null;
  /** 에이전트 작업이 끝난 때. 날짜 묶음은 이 시각으로만 나눈다 — 업무를 닫은 시각은 받지 않는다. */
  runEndedAtMs: number | null;
}

/** 달력 기준(사용자 시간대 · 주 시작)은 부르는 쪽이 정해 넘긴다. `dayOf`는 그 시간대의 날 번호. */
export interface ActivityCalendar { dayOf: (ms: number) => number; today: number; weekStartDay: number }

/**
 * H8: 관련 작업이 없는(사람이 한) 닫힌 업무는 날짜와 상관없이 「끝남」에 시각 없이 선다 — 사람이 닫은 때를
 * 날짜 묶음으로 드러내지 않는다. 날짜 묶음은 에이전트 run이 끝난 시각으로만 나눈다. 활동이 없는 예정 업무는
 * 활동 보기에 서지 않는다(시안 W1b — 목록과 같은 집합 가운데 활동이 있는 줄만 그린다).
 */
export function activityBucket(f: ActivityFacts, cal: ActivityCalendar): ActivityBucket | null {
  if (f.live) return "doing";
  if (f.hasRun !== true || f.runEndedAtMs === null) return f.closed ? "finished" : null;
  const day = cal.dayOf(f.runEndedAtMs);
  if (day >= cal.today) return "finished";
  if (day === cal.today - 1) return "yesterday";
  if (day >= cal.weekStartDay) return "thisWeek";
  return "earlier";
}

/** 눈 단추 묶기: 다섯 구간 순서 그대로, 구간 안은 큰 번호가 위. 어느 구간에도 들지 않는 줄은 빠진다. */
export function groupByActivity<T extends ActivityFacts>(rows: readonly T[], cal: ActivityCalendar): { bucket: ActivityBucket; rows: T[] }[] {
  const order: ActivityBucket[] = ["doing", "finished", "yesterday", "thisWeek", "earlier"];
  return order.map((bucket) => ({
    bucket,
    rows: rows.filter((r) => activityBucket(r, cal) === bucket).sort((a, b) => b.number - a.number),
  }));
}

/** 줄에 그릴 끝난 시각. 에이전트 run이 끝난 때만 — 사람 업무는 늘 null. */
export function activityTimeMs(f: ActivityFacts): number | null {
  return f.hasRun === true ? f.runEndedAtMs : null;
}

/** 경과 분. 에이전트 작업이 도는 줄만 — 사람이 하는 업무(run 없음)는 null이라 시간이 그려지지 않는다. */
export function elapsedMinutes(f: ActivityFacts, nowMs: number): number | null {
  if (!f.live || f.runStartedAtMs === null) return null;
  return Math.max(0, Math.floor((nowMs - f.runStartedAtMs) / 60_000));
}

/** 눈 단추 켬/끔 기억 — 기기마다(계정 · 서버에 올리지 않는다). 모르는 값은 끔. */
export const WORK_ITEMS_ACTIVITY_VIEW_STORAGE_KEY = "oort.workItems.activityView";
export function parseActivityViewPref(value: string | null | undefined): boolean {
  return value === "on";
}
export function activityViewPrefValue(on: boolean): "on" | "off" {
  return on ? "on" : "off";
}

/**
 * 업무 한 줄 → 활동 사실(#7292 웹 · #7268 폰과 같은 읽기). 「하는 중」은 서버 `activity`가 `working` · `approval`인
 * 업무다 — 둘 다 그 업무에 묶인 끝나지 않은 run · 결정 대기 카드가 있다는 서버 사실이다(H6). 관련 작업 칸 · run 시각은
 * 서버가 아직 싣지 않아 비워 둔다: 날짜 묶음 · 경과 시간이 서지 않고, 닫힌 업무는 「끝남」에 시각 없이 선다(H8).
 * 업무를 닫은 시각(`closedAtMs`)으로 날짜를 짐작하지 않는다.
 */
export function workItemActivityFacts(item: WorkItem): ActivityFacts {
  return {
    number: item.number,
    live: item.dots.inProgress || item.dots.approvalRequested,
    hasRun: null,
    closed: item.status === "done" || item.status === "cancelled",
    runStartedAtMs: null,
    runEndedAtMs: null,
  };
}

const DAY_MS = 86_400_000;
/**
 * 이 기기 시간대의 달력. 날 번호는 그 시간대의 자정 기준, 주 시작은 `weekStartsOn`(ISO 1 = 월요일 ~ 7 = 일요일,
 * 로캘 문맥의 값)이다.
 */
export function localActivityCalendar(nowMs: number, weekStartsOn = 1): ActivityCalendar {
  const dayOf = (ms: number) => Math.floor((ms - new Date(ms).getTimezoneOffset() * 60_000) / DAY_MS);
  const today = dayOf(nowMs);
  const isoWeekday = new Date(nowMs).getDay() || 7; // 1 = 월요일 ~ 7 = 일요일
  return { dayOf, today, weekStartDay: today - ((isoWeekday - weekStartsOn + 7) % 7) };
}

/** 맨 아래 「업무 없는 작업」은 지금 「작업」 화면의 줄(`WorkJobRow`)을 그대로 읽는다. */
export type RunWithoutWorkItemRow = WorkJobRow;

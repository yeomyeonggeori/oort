import type { MessageKey } from "../../i18n/generated/messages";
import type { WorkJobRow } from "../workbench/workJobs";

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
  /** 지금 도는 에이전트 작업이 시작한 때. 사람이 하는 업무는 null. */
  runStartedAtMs: number | null;
  /** 끝난 때. 서버가 내려 준 경우에만. */
  endedAtMs: number | null;
}

/** 달력 기준(사용자 시간대 · 주 시작)은 부르는 쪽이 정해 넘긴다. `dayOf`는 그 시간대의 날 번호. */
export interface ActivityCalendar { dayOf: (ms: number) => number; today: number; weekStartDay: number }

export function activityBucket(f: ActivityFacts, cal: ActivityCalendar): ActivityBucket | null {
  if (f.live) return "doing";
  if (f.endedAtMs === null) return null;
  const day = cal.dayOf(f.endedAtMs);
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

/** 맨 아래 「업무 없는 작업」은 지금 「작업」 화면의 줄(`WorkJobRow`)을 그대로 읽는다. */
export type RunWithoutWorkItemRow = WorkJobRow;

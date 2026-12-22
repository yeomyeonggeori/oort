import { uuidEq } from "../../lib/api";
import { matchesPickerQuery } from "../../lib/pickerSearch";
import type { WorkItem } from "../workItems/model";
import { WORK_PRIORITIES, WORK_STATES, type WorkPriority, type WorkState } from "../workItems/workState";

// =============================================================================
// 프로젝트 업무의 상태 · 거르기 · 묶기 (#8202). 서버가 준 사실만으로 고른다.
//
// 서버가 아직 주지 않는 것: 막힘, 끝남, 지금 단계, 덩어리, 에이전트의 「지금」 한 줄(ADR-0236 WV-3a와 함께 온다). 그 전에는 짐작하지
// 않고 세지도 않는다. 덩어리와 단계로 묶기는 그때 `WORK_GROUPINGS`와 `groupKey`에 더한다.
// =============================================================================

/**
 * 지금 어떤가. `approvalRequested`는 「내가 볼 수 있는 승인 요청이 걸려 있다」이지 「내가 답할 차례」가 아니다(서버 `activity`).
 * 답할 차례는 담당에게만 있다: 남의 업무의 요청은 기다림이다.
 */
export function workStateOf(item: WorkItem, me: string): WorkState {
  if (item.status === "done" || item.status === "cancelled") return "done";
  if (item.dots.approvalRequested) return mine(item, me) ? "needsReply" : "waiting";
  if (item.dots.inProgress || item.status === "inProgress") return "doing";
  return item.doerMemberId === null ? "ready" : "waiting";
}

const mine = (item: WorkItem, me: string) => item.assigneeMemberId !== null && uuidEq(item.assigneeMemberId, me);

export const priorityOf = (item: WorkItem): WorkPriority => item.priority ?? "none";

/** 차례: 우선순위, 그다음 상태, 그다음 만든 차례(새로 만든 줄은 맨 뒤). */
function sortWork(items: readonly WorkItem[], me: string): WorkItem[] {
  const rank = (i: WorkItem) => WORK_PRIORITIES.indexOf(priorityOf(i)) * WORK_STATES.length + WORK_STATES.indexOf(workStateOf(i, me));
  return [...items].sort((a, b) => rank(a) - rank(b) || a.number - b.number);
}

/** 열린 업무와 받지 않은 제안을 가른다. 제안은 업무로 세지 않는다(ADR-0236 D8). */
export function splitProposals(items: readonly WorkItem[]): { work: WorkItem[]; proposals: WorkItem[] } {
  return { work: items.filter((i) => i.proposal !== true), proposals: items.filter((i) => i.proposal === true) };
}

export function countWork(items: readonly WorkItem[], me: string): { needsReply: number; doing: number } {
  const states = splitProposals(items).work.map((i) => workStateOf(i, me));
  return { needsReply: states.filter((s) => s === "needsReply").length, doing: states.filter((s) => s === "doing").length };
}

/** 「하고 있는 일」에 서는 줄: 하고 있거나 내 답을 기다리는 업무. */
export function activeWork(items: readonly WorkItem[], me: string): WorkItem[] {
  return sortWork(splitProposals(items).work.filter((i) => ["needsReply", "doing"].includes(workStateOf(i, me))), me);
}

/**
 * 한 사람(담당) 또는 한 에이전트(하는 쪽)가 지금 하는 일과 예정 (ADR-0236 「표시만」 증보 S9). S9가 정한 꼴이라 시각 · 날짜 · 개수 · 순위를
 * 내지 않고 끝난 업무와 제안은 넣지 않는다. 남의 승인을 기다리는 업무도 이미 시작한 것이라 「지금」이다 — 보는 사람에 따라 갈리는
 * `workStateOf`로 가르면 같은 업무가 남에게는 예정으로 보인다.
 */
export function workOfMember(items: readonly WorkItem[], memberId: string, kind: "human" | "agent", me: string): { now: WorkItem[]; next: WorkItem[] } {
  const theirs = splitProposals(items).work.filter((i) => {
    const holder = kind === "human" ? i.assigneeMemberId : i.doerMemberId;
    return holder !== null && uuidEq(holder, memberId) && workStateOf(i, me) !== "done";
  });
  const started = (i: WorkItem) => i.dots.approvalRequested || i.dots.inProgress || i.status === "inProgress";
  return { now: sortWork(theirs.filter(started), me), next: sortWork(theirs.filter((i) => !started(i)), me) };
}

export const WORK_GROUPINGS = ["state", "priority", "agent"] as const;
export type WorkGrouping = (typeof WORK_GROUPINGS)[number];

/** 거르기 창에서 고른 것. 같은 갈래 안은 「또는」, 갈래끼리는 「그리고」다. */
export type WorkPick = `priority:${WorkPriority}` | `assignee:${string}` | `agent:${string}`;
export const pickOf = (kind: "priority" | "assignee" | "agent", value: string) => `${kind}:${value.toLowerCase()}` as WorkPick;

export interface WorkLook {
  quick: "needsReply" | "doing" | null;
  query: string;
  picked: readonly string[];
}

export function filterWork(items: readonly WorkItem[], look: WorkLook, me: string): WorkItem[] {
  const wanted = (kind: string) => look.picked.filter((p) => p.startsWith(`${kind}:`));
  const passes = (kind: "priority" | "assignee" | "agent", value: string | null) => {
    const picks = wanted(kind);
    return picks.length === 0 || (value !== null && picks.includes(pickOf(kind, value)));
  };
  return items.filter((i) =>
    (look.quick === null || workStateOf(i, me) === look.quick)
    && matchesPickerQuery(look.query, i.title)
    && passes("priority", priorityOf(i)) && passes("assignee", i.assigneeMemberId) && passes("agent", i.doerMemberId));
}

export interface WorkGroup { key: string; items: WorkItem[] }

function groupKey(item: WorkItem, by: WorkGrouping, me: string): string {
  if (by === "state") return workStateOf(item, me);
  if (by === "priority") return priorityOf(item);
  return item.doerMemberId?.toLowerCase() ?? "";
}

/** 줄이 있는 묶음만. 에이전트로 묶으면 열쇠는 소문자 ID이고 맡은 쪽이 없는 묶음(`""`)이 맨 뒤다. */
export function groupWork(items: readonly WorkItem[], by: WorkGrouping, me: string): WorkGroup[] {
  const groups = new Map<string, WorkItem[]>();
  for (const item of sortWork(items, me)) {
    const key = groupKey(item, by, me);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const order: readonly string[] = by === "state" ? WORK_STATES : by === "priority" ? WORK_PRIORITIES : [...groups.keys()].filter((k) => k !== "").concat("");
  return order.flatMap((key) => (groups.has(key) ? [{ key, items: groups.get(key)! }] : []));
}

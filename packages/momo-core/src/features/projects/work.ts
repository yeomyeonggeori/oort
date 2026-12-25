import { uuidEq } from "../../lib/api";
import { matchesPickerQuery } from "../../lib/pickerSearch";
import type { WorkItem } from "../workItems/model";
import { holderNow, type StepsByNumber } from "./steps";
import { WORK_PRIORITIES, WORK_STATES, type WorkPriority, type WorkState } from "../workItems/workState";

// =============================================================================
// 프로젝트 업무의 상태 · 거르기 · 묶기 (#8202). 서버가 준 사실만으로 고른다. 단계를 모르는 옛 서버의 업무에는 `flow`가 없고, 그때는
// 막힘을 세지 않고 단계로도 묶지 않는다.
// =============================================================================

/** 이 사람이 지금 확인할 줄인가. 이끄는 사람도 담당도 대신하지 못한다(ADR-0236 D7). */
export function confirmsNow(item: WorkItem, me: string): boolean {
  const { flow } = item;
  return flow !== undefined && flow.stepId !== null && flow.reviewerMemberId !== null && uuidEq(flow.reviewerMemberId, me) && item.status !== "done";
}

/**
 * 지금 어떤가. 앞 업무를 기다리는 것(`flow.blocked`)은 막힘이 아니라 기다림이고, 막힘은 사람이 풀기 전에는 저절로 풀리지 않는 것이다.
 * 한 단계를 지났지만 아무도 쥐지 않은 업무는 서버의 상태가 진행 중이어도 「하고 있음」이 아니다. 담당이 손으로 하고 있을 때만 그렇고, 그것은
 * 서버가 정한다(`flow.byHand`): 도구가 쥐었다 놓은 것은 단계 줄로 가릴 수 없다. 담당이 프로젝트에서 빠지면 누구의 도구도 쥐지 못해(ADR-0236 D8)
 * 막힘이다. `approvalRequested`는 「내가 볼 수 있는 승인 요청이 걸려 있다」이지 「내가 답할 차례」가 아니다(서버 `activity`).
 * 답할 차례는 담당에게만 있다: 남의 업무의 요청은 기다림이다.
 */
export function workStateOf(item: WorkItem, me: string): WorkState {
  if (item.status === "done" || item.status === "cancelled") return "done";
  const { flow } = item;
  if (flow !== undefined) {
    if (flow.reviewerMemberId !== null) return !flow.reviewerAvailable ? "blocked" : confirmsNow(item, me) ? "needsReply" : "waiting";
    if (flow.halt === "ask") return mine(item, me) ? "needsReply" : "waiting";
    if (flow.halt !== null) return "blocked";
  }
  if (item.dots.approvalRequested) return mine(item, me) ? "needsReply" : "waiting";
  if (flow !== undefined) {
    if (flow.held || item.dots.inProgress) return "doing";
    if (assigneeGone(item)) return "blocked";
    return flow.blocked ? "waiting" : flow.byHand ? "doing" : "ready";
  }
  if (item.dots.inProgress || item.status === "inProgress") return "doing";
  return item.doerMemberId === null ? "ready" : "waiting";
}

/** 담당이 지금 프로젝트에 없다. 제안은 업무로 세지 않아 막혔다고도 하지 않는다. */
export const assigneeGone = (item: WorkItem) => item.proposal !== true && item.flow?.assigneeAvailable === false;

const mine = (item: WorkItem, me: string) => item.assigneeMemberId !== null && uuidEq(item.assigneeMemberId, me);

/**
 * 담당을 막 바꾼 줄. 단계의 두 사실(`byHand` · `assigneeAvailable`)은 앞 담당의 것이라, 서버의 답이 올 때까지 새 담당의 말로 하지 않는다.
 */
export const withAssignee = (item: WorkItem, assigneeMemberId: string): WorkItem =>
  (item.assigneeMemberId !== null && uuidEq(item.assigneeMemberId, assigneeMemberId)
    ? item
    : { ...item, assigneeMemberId, flow: item.flow && { ...item.flow, byHand: false, assigneeAvailable: true } });

/** 남이 맡겼거나 받은 뒤 남이 글을 고쳐서, 내가 받아야 하는 업무(ADR-0236 D8). 글의 판을 모르면 받을 수 없어 묻지 않는다. */
export const awaitsTaking = (item: WorkItem, me: string) =>
  item.proposal !== true && item.status !== "done" && item.status !== "cancelled" && mine(item, me) && item.flow?.assigneeAccepted === false && item.flow.textVersion !== null;

/** 화면에 보인 글의 판: 업무 번호 → 그때의 판. 받기는 여기 적힌 글만 받는다(ADR-0236 D8). */
export type ReadWords = ReadonlyMap<number, string | null>;
export const readWords = (items: readonly WorkItem[]): ReadWords => new Map(items.map((i) => [i.number, i.flow?.textVersion ?? null]));
/** 보인 뒤에 글이 바뀐 업무. 실시간으로 새 글이 와도 사람이 그것을 읽었다고 치지 않는다. */
export const changedSince = (read: ReadWords, items: readonly WorkItem[]): WorkItem[] =>
  items.filter((i) => read.has(i.number) && read.get(i.number) !== (i.flow?.textVersion ?? null));

/**
 * 남에게 맡긴 업무를 그 사람이 아직 받지 않았나. 맡긴 사람은 이것으로 기다릴지 다른 사람에게 맡길지 정한다. 누가 맡겼는지는 서버가 주지
 * 않아서 프로젝트에 든 사람이 함께 본다.
 */
export const untakenByOther = (item: WorkItem, me: string) =>
  item.proposal !== true && item.status !== "done" && item.status !== "cancelled" && item.assigneeMemberId !== null && !mine(item, me) && item.flow?.assigneeAccepted === false;

/** 제목과 설명을 고칠 수 있나: 이끄는 사람 · 담당 · 등록한 사람 (ADR-0236 D13). 닫힌 업무와 받기 전의 제안은 고치지 않는다. */
export const mayReword = (item: WorkItem, me: string, lead: boolean) =>
  item.proposal !== true && item.status !== "done" && item.status !== "cancelled"
  && (lead || mine(item, me) || (item.createdByMemberId !== undefined && uuidEq(item.createdByMemberId, me)));

export const TITLE_MAX = 200;
export const DESCRIPTION_MAX = 4000;
/** 서버는 눈에 보이지 않는 글자(`report_text.rs` is_unsafe_char: 제어 · 서식 · 이모지의 모양 고르기)가 하나라도 있으면 글 전체를 거절한다. 붙여 넣은 글과 이모지에 흔해서 보내기 전에 걷는다. */
const seen = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, (c) => (c === "\n" ? c : ""));
export const titleToSend = (raw: string) => seen(raw.replace(/\s+/g, " ")).trim();
/** 비었으면 null이고, 서버는 그것을 「설명 없음」으로 읽는다. */
export const descriptionToSend = (raw: string): string | null => seen(raw.replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(/\t/g, "  ")).trim() || null;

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

/** 서버가 단계를 준 업무인가. 하나라도 있으면 그 서버는 막힘과 덩어리를 안다. */
export const knowsFlow = (items: readonly WorkItem[]) => items.some((i) => i.flow !== undefined);

/** `blocked`는 셀 수 있을 때만 있다. 모르는 것을 0이라고 하지 않는다. */
export function countWork(items: readonly WorkItem[], me: string): { needsReply: number; doing: number; blocked?: number } {
  const { work } = splitProposals(items);
  const of = (state: WorkState) => work.filter((i) => workStateOf(i, me) === state).length;
  return { needsReply: of("needsReply"), doing: of("doing"), ...(knowsFlow(work) ? { blocked: of("blocked") } : {}) };
}

/**
 * 이 단계의 맡는 쪽을 바꾸면 멈추는 업무의 수. 서버는 그 단계에서 누가 쥔 것을 놓되, 그 업무만의 맡는 쪽을 따로 정해 둔 것은 두고 간다. 그 표시는
 * 단계 줄에만 있어서, 읽지 못한 업무가 하나라도 있으면 수를 모르는 것(null)이다.
 */
export function stoppedByStageChange(items: readonly WorkItem[] | undefined, stageId: string, steps: StepsByNumber): number | null {
  if (items === undefined) return null;
  const held = items.filter((i) => i.proposal !== true && i.flow?.held === true && i.flow.stageId !== null && uuidEq(i.flow.stageId, stageId));
  return held.every((i) => steps.has(i.number)) ? held.filter((i) => !steps.get(i.number)!.choices.has(stageId.toLowerCase())).length : null;
}

/** 첫 화면의 「결정 대기」에 서나: 내가 답해야 이어지거나, 남이 맡겨서 내가 받아야 한다. */
export const waitsForMe = (item: WorkItem, me: string) => workStateOf(item, me) === "needsReply" || awaitsTaking(item, me);

/** 첫 화면의 「결정 대기」. 답할 것이 먼저고 받을 것이 그 뒤다. 받을 것은 「응답 필요」로 세지 않는다(ADR-0236 D10). */
export function decisionsOf(items: readonly WorkItem[], me: string): WorkItem[] {
  const asked = sortWork(splitProposals(items).work.filter((i) => waitsForMe(i, me)), me);
  const replies = (i: WorkItem) => workStateOf(i, me) === "needsReply";
  return [...asked.filter(replies), ...asked.filter((i) => !replies(i))];
}

/** 「내 업무」의 세 묶음(폰, 확정 시안 B). 이 차례로 서고, 빈 묶음은 서지 않는다. */
export const MY_WORK_GROUPS = ["needsReply", "doing", "waiting"] as const;
export type MyWorkGroup = (typeof MY_WORK_GROUPS)[number];

/**
 * 내 업무 한 줄의 묶음. 끝난 것과 받지 않은 제안은 업무로 세지 않아 null이다.
 *
 * **내가 답할 차례인지는 서버의 `now.yourTurn`을 따른다.** `workStateOf`는 프로젝트를 보관했는지 몰라서, 거기서 내 확인을 기다리던 업무를
 * 「응답 필요」로 센다(답할 길은 없다). 승인 요청만은 서버가 `yourTurn`에 넣지 않고 `activity`로 주므로 그것까지 더한다. `now`를 모르는 옛 서버
 * (`view=mine`으로 물러난 목록)에서는 `workStateOf`의 판정 그대로다. 답할 것도 하는 중도 아니면 기다림이다: 어느 업무도 빠지지 않는다.
 */
export function myWorkGroupOf(item: WorkItem, me: string): MyWorkGroup | null {
  const state = workStateOf(item, me);
  if (state === "done" || item.proposal === true) return null;
  const { flow, now } = item;
  const byApproval = !flow?.reviewerMemberId && flow?.halt == null && item.dots.approvalRequested;
  if (now === undefined ? state === "needsReply" : now.yourTurn || (state === "needsReply" && byApproval)) return "needsReply";
  return state === "doing" ? "doing" : "waiting";
}

export function groupMyWork(items: readonly WorkItem[], me: string): { key: MyWorkGroup; items: WorkItem[] }[] {
  const sorted = sortWork(items, me);
  return MY_WORK_GROUPS.map((key) => ({ key, items: sorted.filter((i) => myWorkGroupOf(i, me) === key) })).filter((g) => g.items.length > 0);
}

/** 덩어리마다 전체와 끝난 수. 받은 업무만 세고 취소한 것은 세지 않는다. 열쇠는 소문자 ID이고 덩어리가 없으면 `""`다. */
export function progressOf(open: readonly WorkItem[], done: readonly WorkItem[]): ReadonlyMap<string, { done: number; total: number }> {
  const counts = new Map<string, { done: number; total: number }>();
  const add = (item: WorkItem, ended: number) => {
    const key = item.milestoneId?.toLowerCase() ?? "";
    const now = counts.get(key) ?? { done: 0, total: 0 };
    counts.set(key, { done: now.done + ended, total: now.total + 1 });
  };
  for (const item of splitProposals(open).work) add(item, 0);
  for (const item of done) add(item, 1);
  return counts;
}

/**
 * 이 업무를 옮길 수 있는 단계. 사람의 확인을 건너뛰는 옮기기는 이 화면이 내지 않는다: 다음 확인 단계까지만 가고, 그 뒤는 확인을 받아야 열린다.
 * 흐름이 바뀌어 멈춘 업무는 어느 확인이 살아 있는지 서버만 알아서 막지 않고 묻는다. `end`는 마지막 단계를 지난 끝이다.
 */
export function reachOfMove(item: WorkItem, stages: readonly { id: string; person: boolean }[]): { stages: number; end: boolean } {
  const at = stages.findIndex((s) => s.id === item.flow?.stageId);
  if (item.status === "done") return { stages: stages.length, end: false };
  if (item.flow?.halt === "flow" || at < 0) return { stages: stages.length, end: true };
  const gate = stages.findIndex((s, i) => s.person && (item.flow?.halt === "ask" ? i > at : i >= at));
  return gate < 0 ? { stages: stages.length, end: true } : { stages: gate + 1, end: false };
}

/**
 * 끝나면 시작할 업무: 열린 업무 → 그것을 앞 업무로 둔 업무들. 목록이 앞 업무의 번호를 주지 않아서, 막힌 업무의 단계 줄을 읽은 만큼만 안다.
 * `others`는 그것 말고도 끝나야 하는 앞 업무다.
 */
export function followersOf(items: readonly WorkItem[], needs: ReadonlyMap<number, readonly { number: number; title: string; state: string }[]>): ReadonlyMap<number, { item: WorkItem; others: string[] }[]> {
  const after = new Map<number, { item: WorkItem; others: string[] }[]>();
  for (const item of items) {
    const waits = (needs.get(item.number) ?? []).filter((n) => n.state !== "done");
    for (const need of waits) {
      after.set(need.number, [...(after.get(need.number) ?? []), { item, others: waits.filter((n) => n !== need).map((n) => n.title) }]);
    }
  }
  return after;
}

/** 「하고 있는 일」에 서는 줄: 하고 있거나, 내 답을 기다리거나, 막힌 업무. */
export function activeWork(items: readonly WorkItem[], me: string): WorkItem[] {
  return sortWork(splitProposals(items).work.filter((i) => ["needsReply", "blocked", "doing"].includes(workStateOf(i, me))), me);
}

/**
 * 한 사람(담당) 또는 한 에이전트(지금 쥔 쪽, `holderNow`)가 지금 하는 일과 예정 (ADR-0236 「표시만」 증보 S9). S9가 정한 꼴이라 시각 · 날짜 · 개수 · 순위를
 * 내지 않고 끝난 업무와 제안은 넣지 않는다. 남의 승인을 기다리는 업무도 이미 시작한 것이라 「지금」이다 — 보는 사람에 따라 갈리는
 * `workStateOf`로 가르면 같은 업무가 남에게는 예정으로 보인다. 담당이 바뀌어 아직 받지 않은 업무는 앞사람이 시작했어도 이 사람에게는 예정이다.
 * `unread`면 누가 쥐었는지 읽지 못한 업무가 있다. 그 에이전트의 것일 수 있으니 「없어요」라고 하지 않는다.
 */
export function workOfMember(items: readonly WorkItem[], memberId: string, kind: "human" | "agent", me: string, steps: StepsByNumber): { now: WorkItem[]; next: WorkItem[]; unread: boolean } {
  const open = splitProposals(items).work.filter((i) => workStateOf(i, me) !== "done");
  const holderOf = (i: WorkItem) => (kind === "human" ? i.assigneeMemberId : holderNow(i, steps.get(i.number)));
  const theirs = open.filter((i) => { const holder = holderOf(i); return holder != null && uuidEq(holder, memberId); });
  const started = (i: WorkItem) => i.dots.approvalRequested || i.dots.inProgress || i.flow?.held === true || i.flow?.halt != null || i.flow?.reviewerMemberId != null
    || (i.status === "inProgress" && i.flow?.assigneeAccepted !== false);
  return { now: sortWork(theirs.filter(started), me), next: sortWork(theirs.filter((i) => !started(i)), me), unread: open.some((i) => holderOf(i) === undefined) };
}

export const WORK_GROUPINGS = ["milestone", "state", "stage", "priority", "agent"] as const;
export type WorkGrouping = (typeof WORK_GROUPINGS)[number];

/** 거르기 창에서 고른 것. 같은 갈래 안은 「또는」, 갈래끼리는 「그리고」다. */
export type WorkPick = `priority:${WorkPriority}` | `assignee:${string}` | `agent:${string}`;
export const pickOf = (kind: "priority" | "assignee" | "agent", value: string) => `${kind}:${value.toLowerCase()}` as WorkPick;

export interface WorkLook {
  quick: "needsReply" | "blocked" | "doing" | null;
  query: string;
  picked: readonly string[];
}

export function filterWork(items: readonly WorkItem[], look: WorkLook, me: string, steps: StepsByNumber): WorkItem[] {
  const wanted = (kind: string) => look.picked.filter((p) => p.startsWith(`${kind}:`));
  const passes = (kind: "priority" | "assignee" | "agent", value: string | null | undefined) => {
    const picks = wanted(kind);
    return picks.length === 0 || (value != null && picks.includes(pickOf(kind, value)));
  };
  return items.filter((i) =>
    (look.quick === null || workStateOf(i, me) === look.quick)
    && matchesPickerQuery(look.query, i.title)
    && passes("priority", priorityOf(i)) && passes("assignee", i.assigneeMemberId) && passes("agent", holderNow(i, steps.get(i.number))));
}

export interface WorkGroup { key: string; items: WorkItem[] }
/** 에이전트로 묶을 때, 누가 쥐었는지 아직 읽지 못한 업무의 묶음. 「비어 있음」이 아니다. */
export const HOLDER_UNREAD = "unread";

function groupKey(item: WorkItem, by: WorkGrouping, me: string, steps: StepsByNumber): string {
  if (by === "state") return workStateOf(item, me);
  if (by === "priority") return priorityOf(item);
  if (by === "agent") {
    const holder = holderNow(item, steps.get(item.number));
    return holder === undefined ? HOLDER_UNREAD : holder?.toLowerCase() ?? "";
  }
  return (by === "milestone" ? item.milestoneId : item.flow?.stageId)?.toLowerCase() ?? "";
}

/** 줄이 있는 묶음만. 덩어리 · 단계 · 에이전트의 열쇠는 소문자 ID이고 없는 묶음(`""`)이 뒤, 모르는 묶음이 맨 뒤다. 덩어리와 단계의 차례는 프로젝트의 것(`ids`)이다. */
export function groupWork(items: readonly WorkItem[], by: WorkGrouping, me: string, steps: StepsByNumber, ids: readonly string[] = []): WorkGroup[] {
  const groups = new Map<string, WorkItem[]>();
  for (const item of sortWork(items, me)) {
    const key = groupKey(item, by, me, steps);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const given = ids.map((id) => id.toLowerCase());
  const order: readonly string[] = by === "state" ? WORK_STATES : by === "priority" ? WORK_PRIORITIES
    : [...given, ...[...groups.keys()].filter((k) => k !== "" && k !== HOLDER_UNREAD && !given.includes(k)), "", HOLDER_UNREAD];
  return order.flatMap((key) => (groups.has(key) ? [{ key, items: groups.get(key)! }] : []));
}

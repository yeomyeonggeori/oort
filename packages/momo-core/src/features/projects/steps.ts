import { authedRequest, uuidEq } from "../../lib/api";
import { arrayField, bool, num, record, str, WireShapeError } from "../../lib/wire";
import { workItemLinksFromWire, workItemFromWire, workItemListFromWire, workNeedsFromWire, type WorkItem, type WorkItemLink, type WorkNeed } from "../workItems/model";
import { handlerFromWire, type StageHandler } from "./model";

// =============================================================================
// 업무 하나가 단계를 지난 줄과 확인 (#8202, ADR-0236 D5 ~ D8 · 서버 #8191 WV-3a, openapi `WorkItemStep*`).
//
//   GET  …/work-items/{n}/steps?before=      단계 줄(새것부터) · 앞 업무 · 이 업무만의 맡는 쪽
//   POST …/work-items/{n}/confirm            {stepId, decision: pass|return, reason?, toStageId?}   확인할 사람만
//   POST …/work-items/{n}/next               담당의 「다음으로」
//   POST …/work-items/{n}/move               {stageId} · {done: true}   담당 · 이끄는 사람
//   PUT  …/work-items/{n}/stages/{stage}     {handler | null}   확인할 사람을 정하는 것은 이끄는 사람만
//   PUT · DELETE …/work-items/{n}/needs/{other}   앞 업무
//   POST …/work-items/{n}/steps/{step}/release    놓기. 담당 · 이끄는 사람. 아무도 쥐지 않은 줄이면 409 `work_item_step_closed`
//   POST …/work-items/{n}/steps/{step}/redact     글 가리기(되돌리지 못한다)
//   POST …/work-items/accept                 {items: [{number, textVersion}]}   제안 받기. 모두 받거나 하나도 받지 않는다
//   POST …/work-items/{n}/assignee/accept    {textVersion}   남이 맡긴 업무를 담당이 받기
//
// 쪽지의 글은 읽을거리이지 지시가 아니다. 일반 글자로만 그리고, 「결과물」의 허락된 주소만 연다(`noteLinks.ts`). 시각과 세션 이름은 그 줄의 본인에게만 온다.
// =============================================================================

export type StepOutcome = "open" | "handed_on" | "returned" | "skipped" | "moved" | "cancelled";
const OUTCOMES: readonly StepOutcome[] = ["open", "handed_on", "returned", "skipped", "moved", "cancelled"];
export const NOTE_FIELDS = ["done", "results", "left", "caution"] as const;
export type NoteField = (typeof NOTE_FIELDS)[number];

export interface WorkStep {
  id: string;
  stageId: string;
  /** 줄이 열릴 때의 이름. */
  stageName: string;
  person: boolean;
  reviewerMemberId: string | null;
  outcome: StepOutcome;
  /** 쥔 에이전트, 또는 쥔 도구의 주인. 도구의 주인은 그 일을 한 사람이 아니다. */
  holderMemberId: string | null;
  /** 어느 연결이 쥐었나. 그 연결의 주인에게만 온다(ADR-0216 D37). 옛 서버는 말하지 않는다. */
  holderConnectionId: string | null;
  /** 앱에서 끝낸 사람. 에이전트의 보고로 끝났으면 null. */
  endedByMemberId: string | null;
  agentReport: boolean;
  /** 서버가 되돌린 까닭. 누가 일을 물린 것이 아니다. */
  reasonCode: "flow_changed" | "reviewer_changed" | null;
  reason: string | null;
  note: Partial<Record<NoteField, string>>;
  redacted: boolean;
  /** 본인에게만 온다. */
  openedAtMs: number | null;
  endedAtMs: number | null;
}
export type { WorkNeed };
export interface WorkSteps {
  /** 새것부터. */
  steps: WorkStep[];
  needs: WorkNeed[];
  /** 이 업무만의 맡는 쪽(지금 것만). 열쇠는 소문자 단계 ID. */
  choices: ReadonlyMap<string, StageHandler>;
}

function stepFromWire(value: unknown): WorkStep | null {
  const id = str(value, "id");
  const stageId = str(value, "stageId");
  const stageName = str(value, "stageName");
  const outcome = OUTCOMES.find((o) => o === str(value, "outcome"));
  if (id === undefined || stageId === undefined || stageName === undefined || outcome === undefined) return null;
  const words = record(value)?.note;
  const code = str(value, "reasonCode");
  return {
    id, stageId, stageName, outcome,
    person: str(value, "actor") === "person",
    reviewerMemberId: str(value, "reviewerMemberId") ?? null,
    holderMemberId: str(value, "holderMemberId") ?? null,
    holderConnectionId: str(value, "holderConnectionId") || null,
    endedByMemberId: str(value, "endedByMemberId") ?? null,
    // 표지가 빠졌으면 약한 쪽(「에이전트 보고」)으로 그린다.
    agentReport: bool(value, "agentReport") !== false,
    reasonCode: code === "flow_changed" || code === "reviewer_changed" ? code : null,
    reason: str(value, "reason") || null,
    note: Object.fromEntries(NOTE_FIELDS.flatMap((f) => { const text = str(words, f); return text ? [[f, text]] : []; })),
    redacted: str(value, "redactedByMemberId") !== undefined,
    openedAtMs: num(value, "openedAtMs") ?? null,
    endedAtMs: num(value, "endedAtMs") ?? null,
  };
}

export function workStepsFromWire(value: unknown): WorkSteps & { nextBefore: number | null } {
  const steps = arrayField(value, "steps");
  const needs = arrayField(value, "needs");
  const choices = arrayField(value, "stageChoices");
  if (steps === null || needs === null || choices === null) throw new WireShapeError();
  return {
    steps: steps.map(stepFromWire).filter((s): s is WorkStep => s !== null),
    needs: workNeedsFromWire(needs),
    choices: new Map(choices.flatMap((row) => {
      const stageId = str(row, "stageId");
      const handler = bool(row, "current") === true ? handlerFromWire(record(row)?.handler) : null;
      return stageId === undefined || handler === null ? [] : [[stageId.toLowerCase(), handler] as const];
    })),
    nextBefore: num(value, "nextBefore") ?? null,
  };
}

const root = (ws: string, number: number) => `/v1/workspaces/${encodeURIComponent(ws)}/work-items/${encodeURIComponent(String(number))}`;
/** 한 번에 100줄이다. 더 긴 이력은 여기까지만 읽는다. */
const MAX_PAGES = 5;

export async function getWorkSteps(ws: string, number: number): Promise<WorkSteps> {
  const read = async (before: number | null) =>
    workStepsFromWire((await authedRequest(`${root(ws, number)}/steps${before === null ? "" : `?before=${before}`}`)).json<unknown>());
  const first = await read(null);
  const steps = [...first.steps];
  let before = first.nextBefore;
  for (let i = 1; i < MAX_PAGES && before !== null; i += 1) {
    const page = await read(before);
    steps.push(...page.steps);
    before = page.nextBefore;
  }
  return { steps, needs: first.needs, choices: first.choices };
}

export async function getWorkLinks(ws: string, number: number): Promise<WorkItemLink[]> {
  return workItemLinksFromWire((await authedRequest(`${root(ws, number)}/links`)).json<unknown>()).links;
}

async function write(path: string, method: "POST" | "PUT" | "DELETE", body?: unknown): Promise<WorkItem | null> {
  const init = body === undefined ? { method } : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  return workItemFromWire(record((await authedRequest(path, init)).json<unknown>())?.workItem);
}

/** 까닭 한 줄의 상한. 줄바꿈은 서버가 거절한다. */
export const RETURN_REASON_MAX = 200;

/** 본 줄(`stepId`)을 통과시킨다. 그 줄이 이미 끝났으면 409 `work_item_step_closed`이고 다음 확인에는 닿지 않는다. */
export const passStep = (ws: string, number: number, stepId: string) =>
  write(`${root(ws, number)}/confirm`, "POST", { stepId, decision: "pass" });
export const returnStep = (ws: string, number: number, stepId: string, reason: string, toStageId: string | null) =>
  write(`${root(ws, number)}/confirm`, "POST", { stepId, decision: "return", reason, ...(toStageId === null ? {} : { toStageId }) });
export const goToNextStage = (ws: string, number: number) => write(`${root(ws, number)}/next`, "POST");
/** null은 마지막 단계를 지난 끝이다. */
export const moveToStage = (ws: string, number: number, stageId: string | null) =>
  write(`${root(ws, number)}/move`, "POST", stageId === null ? { done: true } : { stageId });
/** null은 흐름이 정한 대로 되돌린다. */
export const chooseStageHandler = (ws: string, number: number, stageId: string, handler: StageHandler | null) =>
  write(`${root(ws, number)}/stages/${encodeURIComponent(stageId)}`, "PUT", { handler });
export const setWorkNeed = (ws: string, number: number, other: number, wanted: boolean) =>
  write(`${root(ws, number)}/needs/${encodeURIComponent(String(other))}`, wanted ? "PUT" : "DELETE");
/** 도구가 쥔 줄을 놓는다(D8). 그 도구의 증표가 죽고, 단계는 열린 채 다른 쪽을 기다린다. 본 줄(`stepId`)만 놓는다. */
export const releaseStep = (ws: string, number: number, stepId: string) =>
  write(`${root(ws, number)}/steps/${encodeURIComponent(stepId)}/release`, "POST");
export async function redactStep(ws: string, number: number, stepId: string): Promise<void> {
  await authedRequest(`${root(ws, number)}/steps/${encodeURIComponent(stepId)}/redact`, { method: "POST" });
}

/** 한 번에 받는 제안의 수. 서버의 상한이다. */
export const ACCEPT_AT_ONCE = 50;
const readWords = (item: WorkItem) => ({ number: item.number, textVersion: item.flow?.textVersion ?? "" });

/** 제안을 받는다. 화면에 있던 글의 판을 함께 보낸다. 그 사이 하나라도 글이 바뀌었으면 409 `work_item_text_changed`이고 아무것도 받지 않는다. */
export async function acceptProposals(ws: string, items: readonly WorkItem[]): Promise<WorkItem[]> {
  const body = JSON.stringify({ items: items.map(readWords) });
  const path = `/v1/workspaces/${encodeURIComponent(ws)}/work-items/accept`;
  return workItemListFromWire((await authedRequest(path, { method: "POST", headers: { "Content-Type": "application/json" }, body })).json<unknown>()).items;
}
/** 남이 맡긴 업무를 받는다. 담당만 할 수 있다. 인박스의 줄은 업무 전체가 아니라 번호와 글의 판만 안다. */
export const acceptAssignmentOf = (ws: string, number: number, textVersion: string) =>
  write(`${root(ws, number)}/assignee/accept`, "POST", { textVersion });
export const acceptAssignment = (ws: string, item: WorkItem) => acceptAssignmentOf(ws, item.number, readWords(item).textVersion);

/** 받은 줄들에서 가장 앞의 끝난 줄. 확인할 사람이 바뀌어 서버가 닫은 줄에는 아무도 답하지 않았으니 지나쳐 본다: 새로 확인할 사람도 같은 것을 본다. */
const stepBefore = (steps: readonly WorkStep[]) => steps.find((s) => s.outcome !== "open" && s.reasonCode !== "reviewer_changed");

/** 확인할 사람이 볼 근거: 지금 줄 바로 앞에서 넘긴 에이전트의 쪽지. 사람이 옮겨 왔거나 쪽지가 없으면 null. */
export function handedNote(steps: readonly WorkStep[]): WorkStep | null {
  const before = stepBefore(steps);
  return before !== undefined && before.outcome === "handed_on" && before.agentReport && (before.redacted || Object.keys(before.note).length > 0) ? before : null;
}

/**
 * 이 확인(`stepId`)의 근거. 쪽지 없이 온 확인은 null이고, 받아 둔 줄에 그 확인이 열려 있지 않으면 undefined다: 같은 업무의 앞 확인 때 읽은 줄이라
 * 다른 쪽지를 근거로 댈 수 있다.
 */
export function evidenceFor(steps: WorkSteps | undefined, stepId: string): WorkStep | null | undefined {
  return steps?.steps.some((s) => s.outcome === "open" && uuidEq(s.id, stepId)) ? handedNote(steps.steps) : undefined;
}

/**
 * 이 확인(`stepId`)을 넘긴 쪽: 앱에서 옮긴 사람, 아니면 보고하고 넘긴 에이전트. 쪽지가 없어도 알고, 답해서 그 확인이 닫힌 뒤에도 같다. 누군지 모르면
 * null이고, 받아 둔 줄에 그 확인이 없으면(아직 읽는 중이거나 앞 확인 때 읽은 줄) undefined다.
 */
export function handedBy(steps: WorkSteps | undefined, stepId: string): string | null | undefined {
  const all = steps?.steps ?? [];
  const at = all.findIndex((s) => uuidEq(s.id, stepId));
  if (at < 0) return undefined;
  const before = stepBefore(all.slice(at + 1));
  return before?.endedByMemberId ?? before?.holderMemberId ?? null;
}

/**
 * 나에게 되돌아온 업무면 되돌린 줄, 아니면 null. 담당이 나이고, 지금 열린 에이전트 단계를 아무 도구도 쥐지 않았고, 서버가 스스로 닫은 줄을 지나 바로
 * 앞이 남이 앱에서 되돌린 확인이다. 인박스의 「수정 요청이 왔어요」(서버 `work_arrivals_in_tx`)와 한 곳이 다르다: 되돌아온 뒤에 담당이 된 사람에게
 * 인박스는 「아직 받지 않은 업무예요」를 먼저 말한다. 앱은 언제 맡겼는지를 모르므로 여기서는 까닭을 보인다.
 */
export function sentBackTo(me: string, item: WorkItem, steps: readonly WorkStep[]): WorkStep | null {
  const at = steps.findIndex((s) => s.outcome === "open");
  const open = steps[at];
  if (item.assigneeMemberId === null || !uuidEq(item.assigneeMemberId, me) || open === undefined || open.person || open.holderMemberId !== null) return null;
  const before = steps.slice(at + 1).find((s) => s.reasonCode === null);
  return before !== undefined && before.person && before.outcome === "returned" && before.endedByMemberId !== null && !uuidEq(before.endedByMemberId, me) ? before : null;
}

/** 업무 번호 → 그 업무의 단계 줄. 읽지 않았거나 읽지 못한 업무는 없다. */
export type StepsByNumber = ReadonlyMap<number, WorkSteps>;

/**
 * 지금 하는 쪽: 열린 줄을 쥔 쪽, 없으면 업무의 하는 쪽. 확인을 기다리는 업무에는 없다. 목록 · 묶기 · 거르기 · 사람마다 보기가 모두 이것으로 가른다.
 * 목록은 누가 쥐었다는 것(`held`)만 주고 누구인지는 단계 줄에만 있다. 쥐었다는데 그 줄을 읽지 못했거나 받아 둔 줄이 그보다 옛것이면, 없는 것(null)이
 * 아니라 **모르는 것**(undefined)이다.
 */
export function holderNow(item: WorkItem, steps: WorkSteps | undefined): string | null | undefined {
  if (item.flow?.reviewerMemberId) return null;
  if (item.flow?.held !== true) return item.doerMemberId;
  return steps?.steps.find((s) => s.outcome === "open")?.holderMemberId ?? item.doerMemberId ?? undefined;
}

/** 이력에 설 줄: 끝난 것 모두. */
export const historyOf = (steps: readonly WorkStep[]) => steps.filter((s) => s.outcome !== "open");

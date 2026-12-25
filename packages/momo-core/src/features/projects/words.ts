import type { PlainMessageKey } from "../../i18n/keys";
import { ApiError, uuidEq } from "../../lib/api";
import { LOCAL_TOOL_NAME } from "../hostedAgents/detect";
import type { WorkItem, WorkItemLink, WorkItemLinkState } from "../workItems/model";
import type { ProjectDetail, ProjectStage } from "./model";
import type { NoteField, StepOutcome, WorkNeed, WorkStep } from "./steps";
import { assigneeGone, awaitsTaking, confirmsNow, untakenByOther, workStateOf } from "./work";

// =============================================================================
// 업무가 지금 어떤지의 말과, 누가 무엇을 할 수 있나 (#8202, ADR-0236 D5 ~ D8 · D13). 웹과 폰이 같은 말을 쓴다. 이름과 그림은 화면이 붙인다.
// 서버가 준 사실만 말한다: 에이전트가 무엇을 하는 중인지, 얼마나 걸렸는지는 오지 않아 쓰지 않는다.
// =============================================================================

/** 「지금」 칸의 말. 사람의 이름이 드는 말은 그 사람을, 앞 업무의 말은 그 제목들을 함께 준다. */
export type NowSays =
  | { key: "workItems.flow.waitsFor" | "workItems.flow.askOther" | "workItems.flow.notTakenBy" | "workItems.flow.assigneeGone"; memberId: string | null }
  | { key: "workItems.flow.after"; titles: string[] }
  | {
      key:
        | "workItems.project.nobodyConfirms" | "workItems.flow.yourTurn" | "workItems.flow.askYou" | "workItems.flow.flowChanged"
        | "workItems.flow.returnsStopped" | "workItems.row.awaitingApproval" | "workItems.flow.waitsWork" | "workItems.flow.notTaken"
        | "workItems.project.nowDoing" | "workItems.project.nowReady";
    };

/**
 * `quiet`면 상태의 이름만으로 뜻이 다 선 말(하고 있어요 · 맡길 수 있어요)은 하지 않는다. `plain`은 상태 이름을 따로 세우지 않는 자리라, 받기가
 * 이미 서 있는 업무에 같은 말을 되풀이하지 않는다.
 */
export function nowSays(item: WorkItem, me: string, { quiet = false, plain = false, needs = [] }: { quiet?: boolean; plain?: boolean; needs?: readonly WorkNeed[] } = {}): NowSays | null {
  const state = workStateOf(item, me);
  const { flow } = item;
  if (flow?.reviewerMemberId) {
    if (!flow.reviewerAvailable) return { key: "workItems.project.nobodyConfirms" };
    return confirmsNow(item, me) ? { key: "workItems.flow.yourTurn" } : { key: "workItems.flow.waitsFor", memberId: flow.reviewerMemberId };
  }
  if (flow?.halt === "ask") return state === "needsReply" ? { key: "workItems.flow.askYou" } : { key: "workItems.flow.askOther", memberId: item.assigneeMemberId };
  if (flow?.halt === "flow") return { key: "workItems.flow.flowChanged" };
  if (flow?.halt === "returns") return { key: "workItems.flow.returnsStopped" };
  if (item.dots.approvalRequested) return { key: "workItems.row.awaitingApproval" };
  // 프로젝트에 없는 사람은 받지도 못한다. 「아직 받지 않았어요」보다 먼저다. 담당을 바꾸면 풀리므로 그 사람을 말한다.
  if (state === "blocked" && assigneeGone(item)) return { key: "workItems.flow.assigneeGone", memberId: item.assigneeMemberId };
  // 앞 업무보다 먼저다: 맡긴 사람이 이것을 아는 자리는 여기뿐이고, 앞 업무의 이름은 판에 따로 선다.
  if (untakenByOther(item, me)) return { key: "workItems.flow.notTakenBy", memberId: item.assigneeMemberId };
  if (state === "waiting" && flow?.blocked) {
    const titles = needs.filter((n) => n.state !== "done").map((n) => n.title);
    return titles.length === 0 ? { key: "workItems.flow.waitsWork" } : { key: "workItems.flow.after", titles };
  }
  if (!plain && awaitsTaking(item, me)) return { key: "workItems.flow.notTaken" };
  if (quiet) return null;
  if (state === "doing") return { key: "workItems.project.nowDoing" };
  return state === "ready" ? { key: "workItems.project.nowReady" } : null;
}

export const stageOf = (detail: ProjectDetail | undefined, id: string | null | undefined): ProjectStage | undefined =>
  id ? detail?.stages.find((s) => uuidEq(s.id, id)) : undefined;
export const isPersonStage = (stage: ProjectStage) => stage.handler.kind === "person";

/** 연결의 도구 이름. 상표라 옮기지 않고 정본 표에서 읽는다. 모르는 값은 서버가 준 그대로 보인다. */
const CONNECTION_TOOL: Record<string, string> = {
  claude_code: LOCAL_TOOL_NAME.claude, codex: LOCAL_TOOL_NAME.codex, grok_build: LOCAL_TOOL_NAME.grok, antigravity: LOCAL_TOOL_NAME.antigravity, cli: "CLI",
};
export const connectionToolName = (tool: string): string => CONNECTION_TOOL[tool] ?? tool;

const isMine = (item: WorkItem, me: string) => item.assigneeMemberId !== null && uuidEq(item.assigneeMemberId, me);

/** 담당은 지금 담당과 이끄는 사람이 바꾼다. 담당이 확인할 차례면 그것은 확인할 사람을 바꾸는 일이라 이끄는 사람만 한다(ADR-0236 D5). */
export function mayAssign(item: WorkItem, me: string, lead: boolean): boolean {
  const reviewing = item.flow?.reviewerMemberId ?? null;
  return lead || (isMine(item, me) && !(reviewing !== null && uuidEq(reviewing, me)));
}
/** 단계를 옮길 수 있나. 기다리는 확인은 확인으로만 움직이고, 흐름이 바뀌어 멈춘 것은 이끄는 사람이 정한다(D7 · D13). */
export function moveLock(item: WorkItem, me: string, lead: boolean): "workItems.flow.confirmDecides" | "workItems.project.leadOnly" | "workItems.flow.steersOnly" | null {
  if (item.flow?.reviewerMemberId) return "workItems.flow.confirmDecides";
  if (item.flow?.halt === "flow") return lead ? null : "workItems.project.leadOnly";
  return lead || isMine(item, me) ? null : "workItems.flow.steersOnly";
}

export const STEP_OUTCOME_KEY = {
  open: "workItems.project.nowDoing",
  handed_on: "workItems.flow.outHanded",
  returned: "workItems.flow.outReturned",
  skipped: "workItems.flow.outSkipped",
  moved: "workItems.flow.outMoved",
  cancelled: "workItems.state.cancelled",
} as const satisfies Record<StepOutcome, PlainMessageKey>;

/** 그 줄에서 실제로 한 쪽. 사람 단계는 답한 사람, 에이전트 단계는 쥔 에이전트나 도구의 주인, 사람이 옮겼으면 그 사람. */
export const actorOf = (step: WorkStep) => (step.person ? step.endedByMemberId ?? step.reviewerMemberId : step.holderMemberId ?? step.endedByMemberId);

export const NOTE_KEY = {
  done: "workItems.flow.noteDone",
  results: "workItems.flow.noteResults",
  left: "workItems.flow.noteLeft",
  caution: "workItems.flow.noteCaution",
} as const satisfies Record<NoteField, PlainMessageKey>;

export const LINK_STATE_KEY = {
  open: "workItems.linkStatus.open",
  awaiting_review: "workItems.linkStatus.reviewWaiting",
  ci_passed: "workItems.linkStatus.ciPassed",
  ci_failed: "workItems.linkStatus.ciFailed",
  merged: "workItems.linkStatus.merged",
  closed: "workItems.linkStatus.closed",
  deployed: "workItems.linkStatus.deployed",
} as const satisfies Record<WorkItemLinkState, PlainMessageKey>;

/** 주소에서 읽은 이름: GitHub는 `저장소#번호`, Linear는 업무의 열쇠. 모르는 꼴이면 주소 그대로다. 제목은 서버가 모른다. */
export function linkName(link: WorkItemLink, href: string): string {
  const parts = href.split(/[?#]/)[0]!.split("/").slice(3);
  if (link.system === "github" && (link.kind === "pr" || link.kind === "issue") && parts.length >= 4) return [parts[1], parts[3]].join("#");
  if (link.system === "linear" && link.kind === "issue" && parts.length >= 3) return parts[2]!;
  return href.replace("https://", "");
}

/** 무엇을 했나. 답한 줄이 제자리에서 이 말을 한다. `already`는 남이 먼저 정했거나, 앞의 내 답이 이미 닿은 것이다. */
export type Settled = "approved" | "returned" | "wentOn" | "already" | "taken";
export const SETTLED_KEY = {
  approved: "workItems.flow.approved",
  returned: "workItems.flow.returned",
  wentOn: "workItems.flow.wentOn",
  already: "workItems.flow.already",
  taken: "workItems.flow.taken",
} as const satisfies Record<Settled, PlainMessageKey>;

/** 단계를 움직이는 일. `accept`는 제안 받기, `take`는 남이 맡긴 업무 받기다. */
export type MoveKind = "approve" | "return" | "next" | "move" | "handler" | "need" | "accept" | "take" | "release" | "words";
/** 답하면 정해진 것으로 서는 일. */
export const MOVE_SETTLES: Partial<Record<MoveKind, Settled>> = { approve: "approved", return: "returned", next: "wentOn", accept: "taken", take: "taken" };
/** 늦게 닿은 답: 그 줄은 이미 끝났다. 실패가 아니라 정해진 것이다. */
export const cameLate = (error: unknown): boolean =>
  error instanceof ApiError && (error.code === "work_item_step_closed" || error.code === "work_item_not_waiting");

/** 거절의 까닭. 연결이 없어 보내지 않은 것은 부르는 쪽이 먼저 가린다. */
export function moveFailureKey(error: unknown, kind: MoveKind): PlainMessageKey {
  if (error instanceof ApiError) {
    if (error.code === "project_archived") return "workItems.project.archivedNow";
    if (error.code === "work_item_need_cycle") return "workItems.flow.cycle";
    if (error.code === "work_item_need_limit") return "workItems.flow.needLimit";
    if (error.code === "work_item_text_changed") return "workItems.flow.textChanged";
    if (error.code === "work_item_need_proposal") return "workItems.flow.needFirst";
    if (error.status === 403) return kind === "approve" || kind === "return" ? "workItems.flow.notReviewer" : "workItems.flow.notAllowed";
    if (error.status >= 400 && error.status < 500 && error.status !== 429) return "workItems.flow.notAllowed";
  }
  return "workItems.flow.sendFailed";
}

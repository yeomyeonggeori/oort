import type { ReactNode } from "react";
import { CornerDownRight } from "lucide-react";
import { LOCAL_TOOL_NAME } from "@momo/core/features/hostedAgents/detect";
import type { ProjectDetail, ProjectStage, StageHandler } from "@momo/core/features/projects/model";
import type { WorkNeed } from "@momo/core/features/projects/steps";
import { awaitsTaking, confirmsNow, untakenByOther, workStateOf } from "@momo/core/features/projects/work";
import type { WorkItem } from "@momo/core/features/workItems/model";
import { WORK_STATE_KEY } from "@momo/core/features/workItems/workState";
import { memberFor, type Directory } from "@momo/core/features/workspace/directory";
import { uuidEq } from "@momo/core/lib/api";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// 업무가 지금 어떤지의 말과, 누가 무엇을 할 수 있나 (#8202, ADR-0236 D5 ~ D7 · D13). 목록 · 흐름 · 사람 · 판이 같은 말을 쓴다.
// 서버가 준 사실만 말한다: 에이전트가 무엇을 하는 중인지, 얼마나 걸렸는지는 오지 않아 쓰지 않는다.

export function useNames(directory: Directory) {
  const formatMessage = useFormatMessage();
  return (id: string | null | undefined) => (id ? memberFor(directory, id)?.displayName : undefined) ?? formatMessage("workItems.person.unknown");
}

/** 「지금」 칸의 말. `quiet`면 상태의 이름만으로 뜻이 다 선 말(하고 있어요 · 맡길 수 있어요)은 하지 않는다. */
export function useNowWords({ me, directory }: { me: string; directory: Directory }) {
  const formatMessage = useFormatMessage();
  const nameOf = useNames(directory);
  return (item: WorkItem, { quiet = false, plain = false, needs }: { quiet?: boolean; /** 앞에 상태 이름을 세우지 않는다. */ plain?: boolean; needs?: readonly WorkNeed[] } = {}): ReactNode => {
    const state = workStateOf(item, me);
    const { flow } = item;
    const waits = (needs ?? []).filter((n) => n.state !== "done").map((n) => n.title);
    const words = (() => {
      if (flow?.reviewerMemberId) {
        if (!flow.reviewerAvailable) return formatMessage("workItems.project.nobodyConfirms");
        return confirmsNow(item, me) ? formatMessage("workItems.flow.yourTurn") : formatMessage("workItems.flow.waitsFor", { name: nameOf(flow.reviewerMemberId) });
      }
      if (flow?.halt === "ask") return state === "needsReply" ? formatMessage("workItems.flow.askYou") : formatMessage("workItems.flow.askOther", { name: nameOf(item.assigneeMemberId) });
      if (flow?.halt === "flow") return formatMessage("workItems.flow.flowChanged");
      if (flow?.halt === "returns") return formatMessage("workItems.flow.returnsStopped");
      if (item.dots.approvalRequested) return formatMessage("workItems.row.awaitingApproval");
      // 앞 업무보다 먼저다: 맡긴 사람이 이것을 아는 자리는 여기뿐이고, 앞 업무의 이름은 판에 따로 선다.
      if (untakenByOther(item, me)) return formatMessage("workItems.flow.notTakenBy", { name: nameOf(item.assigneeMemberId) });
      if (state === "waiting" && flow?.blocked) {
        return waits.length === 0 ? formatMessage("workItems.flow.waitsWork")
          : <><CornerDownRight aria-hidden="true" className="work-now-after" />{formatMessage("workItems.flow.after", { names: waits.join(", ") })}</>;
      }
      if (!plain && awaitsTaking(item, me)) return formatMessage("workItems.flow.notTaken");
      if (quiet) return null;
      if (state === "doing") return formatMessage("workItems.project.nowDoing");
      return state === "ready" ? formatMessage("workItems.project.nowReady") : null;
    })();
    if (words === null) return null;
    return !quiet && !plain && (state === "needsReply" || state === "blocked") ? <><b data-work-state={state}>{formatMessage(WORK_STATE_KEY[state])}</b>{words}</> : words;
  };
}

/** 쥔 쪽의 이름. 연결이 쥐었으면 그 주인이 한 일이 아니라 「○○ 님의 도구」다(ADR-0236 D8). */
export function useHolderName(directory: Directory) {
  const formatMessage = useFormatMessage();
  const nameOf = useNames(directory);
  return (id: string): string => (memberFor(directory, id)?.kind === "human" ? formatMessage("workItems.flow.toolOwner", { name: nameOf(id) }) : nameOf(id));
}

/** 프로젝트를 넘나드는 판에 세울 쥔 쪽. 남의 도구가 지금 무엇을 쥐었는지는 그 사람의 활동이라, 에이전트와 내 도구만 선다(ADR-0236 D10). */
export const holderAcross = (id: string | null | undefined, me: string, directory: Directory): string | null =>
  id != null && (uuidEq(id, me) || memberFor(directory, id)?.kind === "agent") ? id : null;

/** 제안한 쪽. 연결이 올렸으면 그 주인이 쓴 글이 아니라 「○○ 님의 도구」의 글이다. */
export function useProposer(directory: Directory) {
  const nameOf = useNames(directory);
  const holderName = useHolderName(directory);
  return (item: WorkItem): string => (item.createdVia === "dev" ? holderName : nameOf)(item.requestedByMemberId);
}

export const stageOf = (detail: ProjectDetail | undefined, id: string | null | undefined): ProjectStage | undefined =>
  id ? detail?.stages.find((s) => uuidEq(s.id, id)) : undefined;
export const isPersonStage = (stage: ProjectStage) => stage.handler.kind === "person";

/** 연결의 도구 이름. 상표라 옮기지 않고 정본 표에서 읽는다. 모르는 값은 서버가 준 그대로 보인다. */
const CONNECTION_TOOL: Record<string, string> = {
  claude_code: LOCAL_TOOL_NAME.claude, codex: LOCAL_TOOL_NAME.codex, grok_build: LOCAL_TOOL_NAME.grok, antigravity: LOCAL_TOOL_NAME.antigravity, cli: "CLI",
};
export const connectionToolName = (tool: string): string => CONNECTION_TOOL[tool] ?? tool;

/** 맡는 쪽의 이름. `short`는 단계가 열인 좁은 머리의 말이다: 앞의 한 낱말만 보여도 뜻이 선다. */
export function useHandlerName(directory: Directory) {
  const formatMessage = useFormatMessage();
  const nameOf = useNames(directory);
  return (handler: StageHandler, short = false): string => {
    if (handler.kind === "any") return formatMessage(short ? "workItems.flow.anyShort" : "workItems.project.anySide");
    if (handler.kind === "connection") {
      const names = { name: nameOf(handler.ownerMemberId), tool: connectionToolName(handler.tool) };
      return short ? [names.tool, names.name].join(", ") : formatMessage("workItems.project.toolOf", names);
    }
    return handler.memberId !== null ? nameOf(handler.memberId) : formatMessage(short ? "workItems.field.assignee" : "workItems.project.itsAssignee");
  };
}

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

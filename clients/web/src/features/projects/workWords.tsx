import type { ReactNode } from "react";
import { CornerDownRight } from "lucide-react";
import type { StageHandler } from "@momo/core/features/projects/model";
import type { WorkNeed } from "@momo/core/features/projects/steps";
import { connectionToolName, nowSays } from "@momo/core/features/projects/words";
import { workStateOf } from "@momo/core/features/projects/work";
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
    const says = nowSays(item, me, { quiet, plain, needs });
    const words = says === null ? null
      : "memberId" in says ? formatMessage(says.key, { name: nameOf(says.memberId) })
        : "titles" in says ? <><CornerDownRight aria-hidden="true" className="work-now-after" />{formatMessage(says.key, { names: says.titles.join(", ") })}</>
          : formatMessage(says.key);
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

export { connectionToolName, isPersonStage, mayAssign, moveLock, stageOf } from "@momo/core/features/projects/words";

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

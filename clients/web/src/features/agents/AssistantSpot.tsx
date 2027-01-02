import { useEffect, useState } from "react";
import { uuidEq, type AgentRunProgress, type RosterMember } from "@momo/core/lib/api";
import type { RailAgent } from "@momo/core/features/agents/activityRail";
import type { AgentBrand } from "@momo/core/features/workspace/avatar";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { AssistantMotion, assistantMoves, type AssistantMood } from "./AssistantMotion";
import { endedRunResult, useEndedRuns } from "./endedRuns";

interface Last {
  member: RosterMember;
  brand: AgentBrand;
  runId: string;
}

/** 줄이 사라진 것만으로 답을 지어내지 않는다. 이 자리에서 본 바로 그 실행의 성공을 기다린다. */
export function AssistantSpot({ agent, member, brand, coming, runs, visible }: {
  agent?: RailAgent;
  member?: RosterMember | null;
  brand: AgentBrand | null;
  /** 부르는 중인 비서(#8092). 보이지 않게 그림만 먼저 푼다. 받으면 같은 그림이 그대로 드러나서 빈 자리도 작은 얼굴도 거치지 않는다. */
  coming?: { member: RosterMember; brand: AgentBrand; runId?: string };
  runs: readonly AgentRunProgress[];
  visible: boolean;
}) {
  const t = useFormatMessage();
  const [last, remember] = useState<Last | null>(null);
  const runId = agent?.runId;
  const ended = useEndedRuns();
  useEffect(() => {
    if (!visible) remember(null);
    else if (member && brand && runId) remember({ member, brand, runId });
  }, [visible, member, brand, runId]);
  const done = !agent && last && (ended.has(last.runId.toLowerCase()) && endedRunResult(last.runId) === "succeeded"
    || runs.some(run => uuidEq(run.id, last.runId) && run.phase === "succeeded"));
  // 재생기를 받지 못하거나 동작을 줄인 자리도 마지막 얼굴을 거둔다.
  useEffect(() => {
    if (!done) return;
    const timer = setTimeout(() => remember(null), 3600);
    return () => clearTimeout(timer);
  }, [done]);
  const standing = done ? last : member && brand && agent ? { member, brand, runId } : null;
  const shown = standing ?? coming;
  if (!visible || !shown || (!standing && !assistantMoves(shown.brand))) return null;
  const mood: AssistantMood = done ? "done" : !standing ? "working" : !agent?.active ? "calling"
    : agent.stage === t("timeline.agentRail.making") ? "making" : "working";
  const face = <MemberAvatar member={shown.member} size="sm" />;
  return (
    <span aria-hidden="true" className={standing ? "cometto-spot mr-2" : "invisible absolute"} data-cometto-spot="talk" data-on="" data-coming={standing ? undefined : ""} data-assistant-mood={mood}>
      {assistantMoves(shown.brand) ? (
        <span className="cometto-at-work grid place-items-center" data-cometto-at-work="talk">
          <AssistantMotion key={shown.runId} brand={shown.brand} mood={mood} size={48}
            fallback={face} onDone={done ? () => remember(null) : undefined} />
        </span>
      ) : face}
    </span>
  );
}

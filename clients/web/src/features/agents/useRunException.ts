import { useEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { uuidEq, type AgentLiveness, type AgentRunProgress } from "@momo/core/lib/api";
import { runException, type RunException } from "@momo/core/features/agents/runException";
import { isUncollected } from "@momo/core/features/agents/runWaiting";
import { serverFactsOf } from "@momo/core/features/agents/runPhase";
import { doorbellFactOf } from "@momo/core/features/agents/runStatusLine";
import { useSession } from "@/app/session";
import { memberFor, type Directory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { nudgeRunProgress } from "./agentRunProgressStore";
import { useAgentLiveness } from "./useAgentLiveness";
import { runLedgerQueryOptions, useRunLedgerFrames } from "./useRunLedger";

// 부른 글 아래 두 자리(대화의 한 장 `RequestCards` · 에이전트 DM과 스레드의 예외 줄 `MessageRunStatus`)가 같이 읽는 것.

/** 내가 방금 보낸 메시지로 보는 시간. 이 안이면 진행을 한 번 당겨 읽는다. */
const FRESH_SEND_MS = 15_000;

/**
 * 방금 보낸 메시지인데 아직 run이 없으면 진행을 한 번 당겨 읽는다. 프레임이 늦어도 1초 안에 상태가 서게 하려는 것이다. 에이전트를
 * 부르지 않은 메시지면 그 채널 읽기가 빈 답을 줄 뿐이다. (타임라인은 이 슬롯을 **내가 보낸** 메시지에만 빈 채로 세운다.)
 */
export function useNudgeFreshSend(messageId: string, channelId: string, createdAtMs: number, empty: boolean): void {
  const fresh = Date.now() - createdAtMs < FRESH_SEND_MS;
  useEffect(() => {
    if (!fresh || !empty) return;
    nudgeRunProgress(channelId);
    // 메시지 id가 바뀌지 않는 한 한 번이다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messageId]);
}

/** 행동 단추를 낼 수 있는 사람: 요청자 본인, 또는 워크스페이스 owner/admin. */
export function useMayActOnRequest(requesterId: string | undefined, directory: Directory): boolean {
  const { session } = useSession();
  const me = session?.member?.id;
  if (me === undefined) return false;
  const role = memberFor(directory, me)?.role;
  return (requesterId !== undefined && uuidEq(requesterId, me)) || role === "owner" || role === "admin";
}

/** 이 run의 예외(없으면 null)와 에이전트의 생존 판정. 원장은 아직 아무도 가져가지 않은 요청에만 읽는다. */
export function useRunException(
  run: AgentRunProgress,
  nowMs: number
): { exception: RunException | null; liveness: AgentLiveness | null | undefined } {
  const { workspaceId } = useSession();
  const formatMessage = useFormatMessage();
  // 우리 워커의 줄에서 기다리는 요청에는 깨울 바깥 에이전트도 원장도 없다(ADR-0245 CQ7).
  const queued = run.phase === "queued" && run.ours === undefined;
  const key = run.id.toLowerCase();
  // 깨우는 신호는 아직 아무도 가져가지 않은 요청에만 읽는다. 작업 패널과 같은 캐시 키다.
  const ledger = useQuery({ ...runLedgerQueryOptions(workspaceId, key), enabled: queued });
  useRunLedgerFrames(queued ? key : null, ledger.refetch);
  const doorbell = useMemo(() => doorbellFactOf(ledger.data?.events), [ledger.data]);
  // 서버의 생존 판정은 줄이 설 수 있는 요청의 에이전트만 읽는다: 줄이 서기 전에는 쓸 데가 없다.
  const candidate = queued && (isUncollected(serverFactsOf(run), nowMs) || doorbell?.failed === true);
  const { liveness } = useAgentLiveness(candidate ? run.agentMemberId : null, candidate);
  return { exception: runException(formatMessage, run, nowMs, { liveness, doorbell }), liveness };
}

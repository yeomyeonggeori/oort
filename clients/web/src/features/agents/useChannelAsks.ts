import { useMemo, useSyncExternalStore } from "react";
import type { AgentRunProgress, Approval } from "@momo/core/lib/api";
import { channelAsks, type ChannelAsk } from "@momo/core/features/approvals/channelAsks";
import { useSession } from "@/app/session";
import { usePendingApprovals } from "@/features/inbox/useInbox";
import { useHiddenText } from "@/features/moderation/useHiddenText";
import { settledApprovalFor, useSettledApprovalsVersion } from "@/features/timeline/settledApprovals";
import { useExpiryNow } from "@/features/timeline/useExpiryNow";
import { runProgressSnapshot, subscribeRunProgress } from "./agentRunProgressStore";

// 에이전트의 물음을 읽는 웹의 두 자리(#8066): 입력창 위 줄(한 대화)과 사이드바 채널 줄의 점(대화들). 판정은 코어 `channelAsks` 하나다.

const settled = (approvalId: string) => settledApprovalFor(approvalId) !== null;
const NO_RUNS: readonly AgentRunProgress[] = [];

function useAskSources() {
  const { session } = useSession();
  const approvals = usePendingApprovals();
  const progress = useSyncExternalStore(subscribeRunProgress, runProgressSnapshot, runProgressSnapshot);
  const version = useSettledApprovalsVersion();
  // 가장 가까운 기한에 다시 그린다: 지난 물음은 줄에서도 점에서도 빠진다.
  const rendered = Date.now();
  const deadlines = approvals.flatMap((a) => (a.expiresAtMs !== undefined && a.expiresAtMs > rendered ? [a.expiresAtMs] : []));
  const nearest = deadlines.length > 0 ? Math.min(...deadlines) : undefined;
  useExpiryNow(nearest, true);
  const id = session.member?.id;
  const kind = session.member?.kind;
  const hiddenText = useHiddenText();
  return { approvals, progress, version, nearest, id, kind, hiddenText };
}

type Sources = Pick<ReturnType<typeof useAskSources>, "approvals" | "progress" | "id" | "kind" | "hiddenText">;

function asksIn(channelId: string, { approvals, progress, id, kind, hiddenText }: Sources): ChannelAsk[] {
  if (id === undefined) return [];
  const asks = channelAsks({
    channelId,
    approvals,
    runs: progress.get(channelId.toLowerCase()) ?? NO_RUNS,
    // 사람임을 확인할 수 없는 세션에는 답할 물음이 없다(단추를 세우지 않는다).
    viewer: { id, kind: kind === "human" ? "human" : "agent" },
    nowMs: Date.now(),
    settled,
  });
  // 물음은 카드 글의 말이다. 그 글이 가린 글이면(ADR-0241 D5) 「가린 글」만 서고, 이 자리에서 정하지 않는다: 카드로 가서 펼친 다음에 정한다.
  return asks.map((ask) => {
    const question = hiddenText(ask.messageId, ask.question);
    return question === ask.question ? ask : { ...ask, question, inline: false };
  });
}

/** 이 대화에서 답을 기다리는 물음들, 오래된 순. */
export function useChannelAsks(channelId: string): readonly ChannelAsk[] {
  const { approvals, progress, version, nearest, id, kind, hiddenText } = useAskSources();
  return useMemo(
    () => asksIn(channelId, { approvals, progress, id, kind, hiddenText }),
    // version · nearest: 결정한 승인과 지난 기한은 같은 원장에서도 답을 바꾼다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [channelId, approvals, progress, id, kind, hiddenText, version, nearest]
  );
}

/** 내가 답할 물음이 있는 대화들(소문자 id). */
export function useAskingChannels(): ReadonlySet<string> {
  const { approvals, progress, version, nearest, id, kind, hiddenText } = useAskSources();
  return useMemo(() => {
    const channels = new Set(approvals.map((a: Approval) => a.channelId.toLowerCase()));
    return new Set(
      [...channels].filter((channelId) => asksIn(channelId, { approvals, progress, id, kind, hiddenText }).some((ask) => ask.mine))
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [approvals, progress, id, kind, hiddenText, version, nearest]);
}

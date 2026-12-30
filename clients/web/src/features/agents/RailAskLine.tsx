import { useId, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type { ChannelAsk } from "@momo/core/features/approvals/channelAsks";
import type { DecisionOutcome } from "@momo/core/features/timeline/approvalDecision";
import { Button } from "@/design/ui/button";
import { cn } from "@/design/lib/cn";
import { useArrivalGuard } from "@/features/common/arrivalGuard";
import { useApprovalBlockedLine } from "@/features/common/blockedLines";
import { NeedsReply } from "@/features/common/NeedsReply";
import { useOffline } from "@/features/common/useOffline";
import { answerPath, inboxTargetPath } from "@/features/inbox/anchor";
import { InboxApprovalActions } from "@/features/inbox/InboxApprovalActions";
import { APPROVAL_VERB_KEYS } from "@/features/timeline/ApprovalActions";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useFits } from "./useFits";

// =============================================================================
// 입력창 위에서 묻고 바로 답하는 한 줄 (#8066, 시안 W1).
//
//   [얼굴] Hermes  응답 필요  스테이징에 배포해서 확인할까요?          [승인] [거부]
//
// 레일 칸(`RAIL_SHELL_CLASS`) 안에 선다: 칸 높이는 늘 같아서 이 줄이 서고 져도 대화는 움직이지 않는다. 결정은 인박스 · 대화 카드와
// 같은 부품(`InboxApprovalActions` → `ApprovalActions`)이고 같은 길 · 같은 영수증이다.
//
// 단추는 물음이 **한 줄에 다 보일 때만** 선다(근거를 못 읽은 채 누르게 하지 않는다). 안 들어가거나 카드를 봐야 하는 물음은 「열어서
// 결정」이다. 끊겼으면 단추 대신 까닭이 선다.
//
// 답이 대화에 바로 서는 곳에서는(`viewOnly`, #8126 · #8097) 승인 카드가 같은 대화에 있다: 카드가 화면 밖일 때만 이 줄이 서고, 「보기」가 카드로 데려간다.
// 결정은 카드에서 한다. 스레드에 선 카드(옛 서버 · 스레드 안에서 부른 일)도 있으므로, 「보기」는 카드가 정말 서 있는 자리를 찾아 간다(`answerPath`).
// =============================================================================

function AskActions({
  ask,
  question,
  onSettled,
  onBusyChange,
}: {
  ask: ChannelAsk;
  question: string;
  onSettled: (outcome: DecisionOutcome) => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const guard = useArrivalGuard();
  return (
    <div
      className="absolute inset-0 flex items-center data-arrival-guard:[&_[data-decision]]:cursor-not-allowed data-arrival-guard:[&_[data-decision]]:opacity-50"
      data-testid="composer-ask-actions"
      data-arrival-guard={guard.guarded ? "" : undefined}
      onPointerDownCapture={guard.onPointerDownCapture}
      onClickCapture={guard.onClickCapture}
    >
      <InboxApprovalActions
        approvalId={ask.approvalId}
        lead=""
        className="rail-ask-actions w-full p-0"
        testIdPrefix="composer-approval"
        decisionLabel={question}
        errorBeside
        onBusyChange={onBusyChange}
        onSettled={onSettled}
      />
    </div>
  );
}

export function RailAskLine({
  ask,
  more,
  viewOnly = false,
  agent,
  onSettled,
  onBusyChange,
}: {
  ask: ChannelAsk;
  /** 이 물음 말고 내가 답할 물음의 수. */
  more: number;
  /** 카드로 데려가기만 한다(1:1). 카드 글을 모르는 물음은 그대로 이 줄에서 답한다. */
  viewOnly?: boolean;
  /** 줄 머리의 에이전트(얼굴과 이름). 일하는 에이전트가 있으면 누르면 목록이 열린다. */
  agent: ReactNode;
  onSettled: (outcome: DecisionOutcome) => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const formatMessage = useFormatMessage();
  const questionId = useId();
  const viewId = useId();
  const offline = useOffline();
  const blockedLine = useApprovalBlockedLine();
  const question = ask.question ?? formatMessage("timeline.requestBundle.approvalRequest");
  const { ref, fits } = useFits(question);
  // 보내는 동안에는 폭이 바뀌어도 눌린 단추를 거두지 않는다.
  const [busy, setBusy] = useState(false);
  const toCard = viewOnly && ask.messageId !== undefined;
  const reserve = ask.inline && !offline && !toCard;
  const decideHere = reserve && (fits || busy);

  return (
    <div className="flex h-full min-w-0 flex-1 items-center gap-2" data-testid="composer-ask" data-approval-id={ask.approvalId}>
      {agent}
      {offline ? (
        <>
          <span className="min-w-0 flex-1 truncate text-body text-ink-muted @max-2xl:hidden" title={question}>
            {question}
          </span>
          <span
            className="line-clamp-2 min-w-0 break-keep text-timestamp text-ink-muted"
            title={blockedLine}
            data-testid="composer-ask-blocked"
          >
            {blockedLine}
          </span>
        </>
      ) : (
        <>
          <NeedsReply className="@max-md:hidden" testId="composer-ask-state" />
          <div className="group relative flex h-full min-w-0 flex-1 items-center gap-2">
            {/* 실패 문장이 서면 물음은 자리를 내준다(`rail-ask-actions`): 한 줄에 둘이 겹치지 않는다. */}
            <span
              ref={ref}
              className="min-w-0 flex-1 truncate text-body text-ink group-has-[[data-tone]]:invisible"
              title={question}
              id={questionId}
              data-testid="composer-ask-question"
            >
              {question}
            </span>
            {more > 0 && (
              <span className="shrink-0 text-meta text-ink-muted" data-numeric data-testid="composer-ask-more">
                {formatMessage("timeline.ask.more", { count: more })}
              </span>
            )}
            {reserve && (
              // 단추의 폭을 먼저 잡아 두고(둘 다와 「열어서 결정」 가운데 넓은 쪽) 물음이 들어가는지 잰다: 무엇이 서도 물음의 폭이 같다.
              <span aria-hidden="true" className="invisible grid shrink-0 text-meta font-bold">
                <span className="col-start-1 row-start-1 flex gap-2">
                  <span className="px-3">{formatMessage(APPROVAL_VERB_KEYS.approve)}</span>
                  <span className="px-3">{formatMessage(APPROVAL_VERB_KEYS.reject)}</span>
                </span>
                <span className="col-start-1 row-start-1 px-3">{formatMessage("timeline.requestBundle.openDecision")}</span>
              </span>
            )}
            {decideHere ? (
              <AskActions
                key={ask.approvalId}
                ask={ask}
                question={question}
                onSettled={onSettled}
                onBusyChange={(next) => {
                  setBusy(next);
                  onBusyChange(next);
                }}
              />
            ) : (
              <span className={cn("flex shrink-0", reserve && "absolute right-0")}>
                <Button asChild size="sm" variant="secondary" className="rail-ask-target">
                  <Link
                    to={toCard ? answerPath(ask.channelId, ask.messageId!) : inboxTargetPath(ask)}
                    id={viewId}
                    // 「보기」만으로는 무엇을 보는지 모른다: 물음까지 이름으로 읽힌다.
                    aria-labelledby={toCard ? `${questionId} ${viewId}` : undefined}
                    data-testid="composer-ask-open"
                  >
                    {formatMessage(toCard ? "timeline.ask.view" : "timeline.requestBundle.openDecision")}
                  </Link>
                </Button>
              </span>
            )}
          </div>
        </>
      )}
    </div>
  );
}

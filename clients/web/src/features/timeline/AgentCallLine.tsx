import { useRef, useState } from "react";
import { Ban, Check, Clock } from "lucide-react";
import { askDmAgentAgain } from "@momo/core/lib/api";
import type { Message } from "@momo/core/lib/api";
import { agentCallAgainFailure, agentCallDeadline, agentCallView, type AgentCall, type AgentCallState } from "@momo/core/features/timeline/agentCall";
import { roleRequiredCopy } from "@momo/core/features/approvals/actionRole";
import { cn } from "@/design/lib/cn";
import { useSession } from "@/app/session";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { useApprovalBlockedLine } from "@/features/common/blockedLines";
import { useOffline } from "@/features/common/useOffline";
import type { Directory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { ApprovalActions } from "./ApprovalActions";
import { rememberSettledApproval, settledApprovalFor, useSettledApprovalsVersion } from "./settledApprovals";
import { SystemLineFrame } from "./SystemLine";
import type { SystemLineBeside } from "./systemLineRows";
import { useExpiryNow } from "./useExpiryNow";

// =============================================================================
// 에이전트를 부르는 요청의 줄 (#8126, ADR-0217). 상자를 만들지 않는다: 누가 들어오고 나갈 때의 줄과 같은 자리에서, 부른 사람에게는 기다린다고만
// 말하고 허락할 사람에게만 물음과 두 단추를 준다. 끝나면 그 자리에서 한 줄로 바뀐다. 무엇을 누구에게 말하는지는 코어(`agentCallView`)가 정한다.
//
// 결정은 다른 승인 카드와 같은 부품(`ApprovalActions`)이 한다. 같은 원장 · 같은 멱등 키 · 같은 실패 문장이다.
// =============================================================================

const MARKS = { joined: [Check, "text-ok"], rejected: [Ban, "text-icon"], cancelled: [Ban, "text-icon"], expired: [Clock, "text-icon"] } as const satisfies Partial<
  Record<AgentCallState, readonly [typeof Check, string]>
>;

export function AgentCallLine({ message, call, directory, beside }: {
  message: Pick<Message, "id" | "seq">;
  call: AgentCall;
  directory: Directory;
  beside?: SystemLineBeside;
}) {
  const formatMessage = useFormatMessage();
  const { session, workspaceId } = useSession();
  const offline = useOffline();
  const blockedLine = useApprovalBlockedLine();
  const lineRef = useRef<HTMLDivElement | null>(null);
  const [again, setAgain] = useState<{ busy: boolean; done: boolean; failure: string | null }>({ busy: false, done: false, failure: null });
  useSettledApprovalsVersion();
  const nowMs = useExpiryNow(agentCallDeadline(call), true);
  const view = agentCallView(call, {
    formatMessage, directory, nowMs,
    viewerId: session.member.id,
    decided: (approvalId) => settledApprovalFor(approvalId)?.status,
  });
  const [Mark, tone] = view.state === "asking" || view.state === "waiting" ? [null, ""] : MARKS[view.state];

  async function askAgain(admissionId: string) {
    if (again.busy) return;
    setAgain({ busy: true, done: false, failure: null });
    try {
      await askDmAgentAgain(workspaceId, call.channelId, admissionId);
      setAgain({ busy: false, done: true, failure: null });
      lineRef.current?.focus();
    } catch (error) {
      const failure = agentCallAgainFailure(error, formatMessage);
      setAgain({ busy: false, done: failure === null, failure });
    }
  }

  return (
    <SystemLineFrame message={message} clearsToolbarBand beside={beside}>
      <div
        ref={lineRef}
        data-testid="agent-call-line"
        data-call-state={view.state}
        tabIndex={-1}
        role={view.question === undefined ? undefined : "group"}
        aria-label={view.question}
        className="flex min-w-0 flex-col items-center gap-1 rounded-sm text-center text-meta text-ink-muted focus-visible:focus-ring"
      >
        <div className="flex max-w-full items-center justify-center gap-2">
          {Mark ? <Mark aria-hidden="true" className={cn("size-4 shrink-0", tone)} /> : <MemberAvatar member={view.agent} size="xs" />}
          <p className="line-clamp-2 min-w-0 break-keep break-words text-balance" data-testid="agent-call-text">
            {view.text.map(({ text, strong }, i) => (strong && view.state !== "joined" ? <b key={i} className="font-semibold text-ink">{text}</b> : text))}
          </p>
          {view.again !== undefined && !again.done && (
            <button
              type="button"
              aria-disabled={again.busy || offline || undefined}
              aria-label={formatMessage("timeline.agentCall.againLabel", { agent: view.agentName })}
              data-testid="agent-call-again"
              onClick={() => !offline && void askAgain(view.again!)}
              className="press tap-target min-h-control-sm shrink-0 rounded-sm px-1 font-semibold text-ink underline decoration-line-strong underline-offset-2 focus-visible:focus-ring aria-disabled:text-ink-muted"
            >
              {formatMessage(again.busy ? "timeline.approval.sending" : "timeline.agentCall.again")}
            </button>
          )}
        </div>
        {view.scope !== undefined && <p className="break-keep text-balance text-timestamp" data-testid="agent-call-scope">{view.scope}</p>}
        {view.approvalId !== undefined &&
          (offline ? (
            <p className="break-keep text-balance text-timestamp" data-testid="agent-call-offline">{blockedLine}</p>
          ) : (
            <ApprovalActions
              approvalId={view.approvalId}
              lead=""
              decisionLabel={view.question}
              forbiddenCopy={roleRequiredCopy("dm_participant", formatMessage)}
              testIdPrefix="agent-call"
              className="decision-pills agent-call-actions px-0 py-1"
              onSettled={(outcome, accountKey) => {
                lineRef.current?.focus();
                rememberSettledApproval(view.approvalId, { status: outcome.status ?? "pending" }, accountKey);
              }}
            />
          ))}
        {again.failure !== null && <p role="alert" className="break-keep text-balance text-timestamp text-danger" data-testid="agent-call-again-error">{again.failure}</p>}
      </div>
    </SystemLineFrame>
  );
}

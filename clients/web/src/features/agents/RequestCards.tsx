import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Ban, Check, CircleAlert, CircleX, Clock, Settings } from "lucide-react";
import type { AgentRunProgress } from "@momo/core/lib/api";
import { cancelFailureOutcomeWith, type CancelWording } from "@momo/core/features/agents/runCancel";
import { nextUncollectedDeadlineMs } from "@momo/core/features/agents/runException";
import {
  nextElapsedAtMs,
  requestCardAsk,
  requestCardModel,
  requestCardTitle,
  requestCardWaitingLine,
  type RequestCardAsk,
  type RequestCardModel,
  type RequestCardState,
} from "@momo/core/features/agents/requestCard";
import { agentLabel, unknownAgentName } from "@momo/core/features/agents/turnCopy";
import type { DecisionOutcome } from "@momo/core/features/timeline/approvalDecision";
import { useSession } from "@/app/session";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { StatusChip } from "@/design/ui/status-chip";
import { Tooltip } from "@/design/ui/tooltip";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { NeedsReply } from "@/features/common/NeedsReply";
import { useArrivalGuard } from "@/features/common/arrivalGuard";
import { useApprovalBlockedLine } from "@/features/common/blockedLines";
import { useOffline } from "@/features/common/useOffline";
import { decisionNote } from "@/features/inbox/approvalsPanel";
import { InboxApprovalActions } from "@/features/inbox/InboxApprovalActions";
import { useInvalidateApprovals } from "@/features/inbox/useInbox";
import { OpenAgentProfileContext } from "@/features/routing/useAgentProfile";
import { useSettledApproval } from "@/features/timeline/settledApprovals";
import { closestToolbarScrollContainer } from "@/features/timeline/hoverToolbarModel";
import { readTalkInsets, talkSpaces } from "@/features/timeline/talkInsets";
import { useExpiryNow } from "@/features/timeline/useExpiryNow";
import { memberFor, memberNameParts, type Directory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { nudgeRunProgress } from "./agentRunProgressStore";
import { RequestCardAsks, setRequestCardVisible, standRequestCard } from "./requestCardStore";
import { RespondingDots } from "./RespondingIndicator";
import { StopRunControl } from "./StopRunControl";
import { useChannelAsks } from "./useChannelAsks";
import { useFits } from "./useFits";
import { useRerenderAt } from "./useRerenderAt";
import { useMayActOnRequest, useNudgeFreshSend, useRunException } from "./useRunException";
import { WakeAgentButton } from "./WakeAgentButton";
import { openWorkPanel } from "./workLogStore";

// =============================================================================
// 부른 글 아래 한 장 (#8075, 시안 W2).
//
//   [얼굴] 502 원인 찾아서 고치기                      ••• 진행 중
//   재시작 로그를 읽는 중  [에이전트 보고]               2/4 · 12분
//   담당 한지후 · Hermes                                [□ 그만하기]
//
// 상태 칩 · 예외 줄 · 승인 요약 줄이 하던 말이 이 한 장에 있다. 언제 서고 무엇을 말하는지는 코어 `requestCard`가 정한다.
//
// **높이는 상태와 무관하다**(`request-card`의 줄 높이가 CSS로 정해져 있다): 단계가 바뀌고, 물음이 오고, 결정되고, 멈추고, 끝나도 위아래
// 글이 움직이지 않는다. 답글 줄도 장이 선 글에서는 이 장의 셋째 줄에 선다 — 답이 스레드에 달리는 순간 새 줄이 생기지 않게.
//
// 새로 읽는 것이 없다: run은 채널 진행 읽기 하나에서, 물음은 이미 읽고 있는 승인 원장에서 온다. 원장(깨우는 신호)은 예전 예외 줄처럼
// 아직 아무도 가져가지 않은 요청에만 읽는다.
// =============================================================================

/** 결정 · 멈춤의 결과 한 줄이 머무는 시간(입력창 위 줄과 같다). */
const RECEIPT_MS = 4000;

const MARK: Partial<Record<RequestCardState, typeof Check>> = {
  uncollected: CircleAlert,
  wake_failed: CircleAlert,
  failed: CircleX,
  timed_out: Clock,
  expired: Clock,
  declined: Ban,
  done: Check,
};

function stopWording(formatMessage: ReturnType<typeof useFormatMessage>): CancelWording {
  const other = formatMessage("timeline.requestCard.stopFailed");
  const words = {
    forbidden: formatMessage("timeline.requestCard.stopForbidden"),
    gone: other, tooMany: other, server: other, network: () => other, other,
  };
  const action = formatMessage("timeline.requestCard.stop");
  const confirm = formatMessage("timeline.requestCard.stopConfirm");
  const keep = formatMessage("timeline.requestCard.stopKeep");
  return {
    action,
    commit: action,
    busy: formatMessage("timeline.requestCard.stopBusy"),
    armName: formatMessage("timeline.requestCard.stopAsk"),
    armHint: confirm,
    dismissName: keep,
    keep,
    announce: (consequence) => consequence,
    consequence: () => confirm,
    // 이어진 작업 세션은 멈추지 않는다: 그 사실은 줄이지 않는다.
    receipt: (result, name) =>
      result.linkedWorkSessionIds.length === 0 || result.workSessionsTerminated
        ? formatMessage("timeline.requestCard.stopReceipt", { name })
        : formatMessage("timeline.requestCard.stopReceiptLinked", { name, count: result.linkedWorkSessionIds.length }),
    failure: (format, error) => {
      const outcome = cancelFailureOutcomeWith(format, error, words);
      return outcome.kind === "alreadyOver" ? { ...outcome, sentence: formatMessage("timeline.requestCard.stopOver") } : outcome;
    },
    regionName: action,
  };
}

/** 이 장이 화면에 다 보이는 동안 입력창 위 줄이 비켜 준다. */
function useReportVisible(runId: string) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = ref.current;
    if (node === null || typeof IntersectionObserver === "undefined") return;
    const scroller = closestToolbarScrollContainer(node);
    let observer: IntersectionObserver | null = null;
    let seen = "";
    // 떠 있는 머리와 입력칸 뒤에 걸친 장은 다 보이는 것이 아니다. 덮인 높이가 바뀌면 다시 건다(`talkInsets.ts`).
    const watch = () => {
      const { top, bottom } = scroller === null ? { top: 0, bottom: 0 } : readTalkInsets(scroller);
      const rootMargin = `-${top}px 0px -${bottom}px 0px`;
      if (rootMargin === seen) return;
      seen = rootMargin;
      observer?.disconnect();
      observer = new IntersectionObserver(
        (entries) => {
          const last = entries[entries.length - 1];
          if (last !== undefined) setRequestCardVisible(runId, last.intersectionRatio >= 0.99);
        },
        { root: scroller, rootMargin, threshold: [0, 0.99, 1] }
      );
      observer.observe(node);
    };
    watch();
    const sizes = scroller === null || typeof ResizeObserver === "undefined" ? null : new ResizeObserver(watch);
    if (scroller !== null) for (const space of talkSpaces(scroller)) sizes?.observe(space);
    return () => {
      sizes?.disconnect();
      observer?.disconnect();
      setRequestCardVisible(runId, false);
    };
  }, [runId]);
  return ref;
}

function CardAskActions({
  ask,
  onSettled,
  onBusyChange,
}: {
  ask: RequestCardAsk;
  onSettled: (outcome: DecisionOutcome) => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const guard = useArrivalGuard();
  return (
    <div
      className="min-w-0 shrink-0 data-arrival-guard:[&_[data-decision]]:cursor-not-allowed data-arrival-guard:[&_[data-decision]]:opacity-50"
      data-testid="request-card-actions"
      data-arrival-guard={guard.guarded ? "" : undefined}
      onPointerDownCapture={guard.onPointerDownCapture}
      onClickCapture={guard.onClickCapture}
    >
      <InboxApprovalActions
        approvalId={ask.approvalId}
        lead=""
        className="request-card-actions p-0"
        testIdPrefix="request-card-approval"
        decisionLabel={ask.question}
        errorBeside
        onBusyChange={onBusyChange}
        onSettled={onSettled}
      />
    </div>
  );
}

/** 오른쪽의 「2/4 · 12분」. 모르는 조각은 비운다. */
function Progress({ model }: { model: RequestCardModel }) {
  const formatMessage = useFormatMessage();
  const { plan, elapsed } = model;
  if (plan === undefined && elapsed === undefined) return null;
  return (
    <span className="shrink-0 text-meta text-ink-muted" data-numeric data-testid="request-card-progress">
      {plan !== undefined && (
        <>
          <span aria-hidden="true">{plan.done}/{plan.total}</span>
          <span className="sr-only">{formatMessage("timeline.requestCard.plan", { done: plan.done, total: plan.total })}</span>
        </>
      )}
      {plan !== undefined && elapsed !== undefined && " · "}
      {elapsed}
    </span>
  );
}

function RequestCard({
  run,
  model,
  ask,
  title,
  requesterName,
  mayAct,
  wake,
  settingsOffered,
  directory,
  thread,
  onOpenDecision,
}: {
  run: AgentRunProgress;
  model: RequestCardModel;
  ask: RequestCardAsk | null;
  title: string | undefined;
  requesterName: string | undefined;
  mayAct: boolean;
  wake: ReactNode;
  settingsOffered: boolean;
  directory: Directory;
  thread: ReactNode;
  onOpenDecision: (opener: HTMLElement | null, runId: string) => void;
}) {
  const formatMessage = useFormatMessage();
  const { connStatus } = useSession();
  const live = connStatus === "connected";
  const offline = useOffline();
  const blockedLine = useApprovalBlockedLine();
  const openAgentProfile = useContext(OpenAgentProfileContext);
  const invalidateApprovals = useInvalidateApprovals();
  const rootRef = useReportVisible(run.id);
  const openRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [stopReceipt, setStopReceipt] = useState(false);
  const { ref: questionRef, fits } = useFits(ask?.question ?? null);
  const name = agentLabel(memberNameParts(directory, run.agentMemberId, unknownAgentName(formatMessage)));

  // 결과 한 줄은 잠깐 머물고 비킨다. 그 안에 초점이 있었으면 장의 이름으로 돌려준다.
  useEffect(() => {
    if (note === null && !stopReceipt) return;
    const timer = setTimeout(() => {
      if (rootRef.current?.contains(document.activeElement)) openRef.current?.focus();
      setNote(null);
      setStopReceipt(false);
    }, RECEIPT_MS);
    return () => clearTimeout(timer);
  }, [note, stopReceipt, rootRef]);

  function onSettled(outcome: DecisionOutcome) {
    if (rootRef.current?.contains(document.activeElement)) openRef.current?.focus();
    setNote(decisionNote(outcome, formatMessage).text);
    invalidateApprovals();
    nudgeRunProgress(run.channelId);
  }

  const asksMe = ask !== null && ask.mine;
  const decideHere = asksMe && ask.inline && !offline && (fits || busy);
  const working = model.state === "working";
  const Mark = MARK[model.state];
  const shownTitle = title ?? name;
  const word = asksMe && offline ? formatMessage("sidebar.now.stepWaiting") : model.word;
  const tone = asksMe && offline ? "neutral" : model.tone;
  // 끊긴 동안의 「진행 중」은 마지막으로 확인된 상태일 뿐이다: 입력창 위 줄이 비켜 있으므로 장이 그 말을 한다.
  const stale = model.open && !live && !offline && !asksMe;
  const aside = asksMe
    ? offline ? blockedLine : null
    : model.open && (stale || offline)
      ? formatMessage("sidebar.now.stale")
      : ask !== null
        ? requestCardWaitingLine(formatMessage, ask, (id) => memberFor(directory, id)?.displayName)
        : null;
  const line = note ?? model.line;

  return (
    <div
      ref={rootRef}
      role="group"
      aria-label={shownTitle}
      className="request-card"
      data-testid="request-card"
      data-state={model.state}
      data-run-id={run.id}
    >
      <div className="flex min-w-0 items-center gap-2">
        <MemberAvatar member={memberFor(directory, run.agentMemberId) ?? null} size="sm" />
        <Button
          ref={openRef}
          type="button"
          variant="ghost"
          size="sm"
          // 누르는 면은 장 전체다(`after`). 오른쪽 단추들은 그 위에 선다(`relative`).
          className="request-card-open min-w-0 flex-1 justify-start px-0 hover:bg-transparent text-body font-semibold text-ink"
          aria-label={formatMessage("timeline.workSummary.openPanel", { name: shownTitle, summary: word })}
          data-testid="request-card-open"
          onClick={(event) =>
            openWorkPanel(
              {
                runId: run.id,
                memberId: run.agentMemberId,
                channelId: run.channelId,
                origin: "message",
                ...(run.startedAtMs !== undefined ? { startedAtMs: run.startedAtMs } : {}),
              },
              event.currentTarget
            )
          }
        >
          <span className="min-w-0 truncate" title={shownTitle} data-testid="request-card-title">{shownTitle}</span>
        </Button>
        {model.state === "ask" && !offline ? (
          <NeedsReply testId="request-card-state" />
        ) : (
          <StatusChip tone={tone} testId="request-card-state" icon={Mark !== undefined ? <Mark aria-hidden="true" className="size-3" /> : undefined}>
            {working && live && <RespondingDots human />}
            {word}
          </StatusChip>
        )}
      </div>
      <div className="flex min-w-0 items-center gap-2">
        <span
          ref={questionRef}
          className={cn("min-w-0 truncate text-body text-ink", (ask !== null || note !== null) && "flex-1")}
          title={line}
          data-testid="request-card-line"
        >
          {line}
        </span>
        {note === null && model.reported && line !== undefined && (
          <StatusChip tone="agent" testId="request-card-reported">{formatMessage("timeline.workSummary.agentReported")}</StatusChip>
        )}
        {ask === null && note === null && (
          <span className="ms-auto flex shrink-0"><Progress model={model} /></span>
        )}
      </div>
      <div className="request-card-foot flex min-w-0 items-center gap-2">
        {/* 끊긴 까닭은 길다: 그동안 「담당」이 자리를 내준다. */}
        {!(aside !== null && (stale || offline)) && (
          <span className="request-card-who min-w-0 flex-1 truncate text-meta text-ink-muted" data-testid="request-card-who">
            {requesterName !== undefined && (
              <>
                {formatMessage("timeline.requestCard.assignee", { name: requesterName })}
                <span aria-hidden="true">{" · "}</span>
              </>
            )}
            {name}
          </span>
        )}
        {thread !== null && <span className="relative flex shrink-0">{thread}</span>}
        {aside !== null && (
          <span className={cn("request-card-aside", stale ? "text-warn" : "text-ink-muted")} title={aside} data-testid="request-card-aside">
            {aside}
          </span>
        )}
        {asksMe && !offline && (
          <span className="request-card-decide relative flex min-w-0 shrink-0">
            {decideHere ? (
              <CardAskActions key={ask.approvalId} ask={ask} onSettled={onSettled} onBusyChange={setBusy} />
            ) : (
              // 카드를 봐야 하거나 물음이 한 줄에 다 안 들어가면 여기서 결정하지 않는다.
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="tap-target"
                data-testid="request-card-open-decision"
                onClick={(event) => onOpenDecision(event.currentTarget, run.id)}
              >
                {formatMessage("timeline.requestBundle.openDecision")}
              </Button>
            )}
          </span>
        )}
        {!asksMe && live && !offline && (
          <>
            {wake}
            {settingsOffered && openAgentProfile !== null && (
              <Tooltip label={formatMessage("timeline.requestCard.agentSettings")}>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="tap-target relative px-2"
                  aria-label={formatMessage("timeline.requestCard.agentSettings")}
                  data-testid="request-card-settings"
                  onClick={() => openAgentProfile(run.agentMemberId)}
                >
                  <Settings aria-hidden="true" />
                </Button>
              </Tooltip>
            )}
          </>
        )}
        {mayAct && !asksMe && (model.open || stopReceipt) && (
          <StopRunControl
            runId={run.id}
            agentName={name}
            open={model.open}
            live={live && !offline}
            wording={stopWording(formatMessage)}
            variant="card"
            onSettled={() => {
              setStopReceipt(true);
              nudgeRunProgress(run.channelId);
            }}
          />
        )}
      </div>
      {/* 물음이 걷히고 결과가 선 것을 한 번 읽어 준다. */}
      <span role="status" className="sr-only">{note ?? ""}</span>
    </div>
  );
}

function RequestCardSlot({
  run,
  stands,
  requesterId,
  title,
  directory,
  thread,
  onOpenDecision,
}: {
  run: AgentRunProgress;
  stands: boolean;
  requesterId?: string;
  title: string | undefined;
  directory: Directory;
  thread: ReactNode;
  onOpenDecision: (opener: HTMLElement | null, runId: string) => void;
}) {
  const formatMessage = useFormatMessage();
  const { session } = useSession();
  const asks = useContext(RequestCardAsks);
  const rendered = Date.now();
  const wakeAt = [nextUncollectedDeadlineMs([run], rendered), stands ? nextElapsedAtMs(run, rendered) : null].filter((at) => at !== null);
  const tickMs = useRerenderAt(wakeAt.length > 0 ? Math.min(...wakeAt) : null);
  const expiryMs = useExpiryNow(run.approvalExpiresAtMs, run.phase === "awaiting_approval");
  const nowMs = Math.max(tickMs, expiryMs);
  const { exception, liveness } = useRunException(run, nowMs);
  const mayAct = useMayActOnRequest(requesterId, directory);
  const viewer = session?.member === undefined ? null : { id: session.member.id, kind: session.member.kind === "human" ? "human" as const : "agent" as const };
  const pending = requestCardAsk(run, asks, viewer, nowMs, formatMessage);
  const receipt = useSettledApproval(pending?.approvalId ?? null);

  // 깨우는 신호가 닿지 않은 것은 원장을 읽어야 안다. 그때부터 장이 선다.
  const excepted = exception !== null;
  useEffect(() => {
    if (excepted) standRequestCard(run.id);
  }, [excepted, run.id]);

  if (!stands) return null;
  const ask = receipt === null ? pending : null;
  const settled = receipt?.status === "approved" ? "approved" : receipt?.status === "rejected" ? "rejected" : undefined;
  const model = requestCardModel(run, { nowMs, formatMessage, ask, exception, ...(settled !== undefined ? { settled } : {}) });
  const offers = (action: "wake" | "settings") => mayAct && exception !== null && exception.actions.includes(action);
  return (
    <RequestCard
      run={run}
      model={model}
      ask={ask}
      title={title}
      requesterName={requesterId === undefined ? undefined : memberFor(directory, requesterId)?.displayName}
      mayAct={mayAct}
      wake={
        offers("wake") && liveness !== null && liveness !== undefined ? (
          <WakeAgentButton agentId={run.agentMemberId} state={liveness.state} className="request-card-wake" />
        ) : null
      }
      settingsOffered={offers("settings")}
      directory={directory}
      thread={thread}
      onOpenDecision={onOpenDecision}
    />
  );
}

/** 이 대화의 물음을 한 번 읽어 장마다 나눠 준다: 장마다 읽으면 장이 설 때마다 승인 원장을 다시 묻는다. */
export function RequestCardAsksProvider({ channelId, children }: { channelId: string; children: ReactNode }) {
  return <RequestCardAsks.Provider value={useChannelAsks(channelId)}>{children}</RequestCardAsks.Provider>;
}

export function RequestCards({
  messageId,
  channelId,
  createdAtMs,
  requesterId,
  body,
  runs,
  standing,
  directory,
  thread = null,
  onOpenDecision,
}: {
  messageId: string;
  channelId: string;
  createdAtMs: number;
  /** 이 글을 쓴(에이전트를 부른) 사람. 「담당」이고, 행동 단추는 이 사람과 owner/admin에게만 선다. */
  requesterId?: string;
  /** 부른 글의 본문. 지워진 글이면 넘기지 않는다: 지운 말이 장의 이름으로 남지 않는다. */
  body?: string | null;
  runs: readonly AgentRunProgress[];
  standing: ReadonlySet<string>;
  directory: Directory;
  /** 이 글의 답글 줄. 첫 장의 셋째 줄에 선다. */
  thread?: ReactNode;
  onOpenDecision: (opener: HTMLElement | null, runId: string) => void;
}) {
  useNudgeFreshSend(messageId, channelId, createdAtMs, runs.length === 0);
  const first = runs.find((run) => standing.has(run.id.toLowerCase()));
  const title = requestCardTitle(body);
  return (
    <>
      {runs.map((run) => (
        <RequestCardSlot
          key={run.id}
          run={run}
          stands={standing.has(run.id.toLowerCase())}
          {...(requesterId !== undefined ? { requesterId } : {})}
          title={title}
          directory={directory}
          thread={run === first ? thread : null}
          onOpenDecision={onOpenDecision}
        />
      ))}
    </>
  );
}

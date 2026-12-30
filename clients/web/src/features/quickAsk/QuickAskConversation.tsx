import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Message, RosterMember } from "@momo/core/lib/api";
import { startsAuthorGroup, unsettledPending } from "@momo/core/features/timeline/model";
import { presentableRows } from "@momo/core/features/timeline/toolCallSettle";
import { turnsAheadWord } from "@momo/core/features/agents/runPhase";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import { idKey, type Directory } from "@momo/core/features/workspace/directory";
import { useSession } from "@/app/session";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { LoadFailureLine } from "@/features/common/LoadFailureBox";
import { ComettoSpot, wearsCometto, type ComettoTurn } from "@/features/agents/ComettoSpot";
import { RespondingDots } from "@/features/agents/RespondingIndicator";
import { agentTurnsInChannel, useAgentWorkingSignals } from "@/features/agents/agentWorkingSignal";
import { advertiseReadState } from "@/features/chat/advertiseReadState";
import { ExternalConnectSuggestion } from "@/features/chat/ExternalConnectCard";
import { CommandSuggestion } from "@/features/chat/SettingsOpenCard";
import { useDocumentForeground } from "@/features/chat/useChannelViewingBeat";
import { viewChannel } from "@/features/notifications/viewedChannel";
import { CascadeProvider } from "@/features/timeline/cascadeRail";
import { CommandSuggestSlot, ExternalConnectSlot } from "@/features/timeline/commandSuggestSlot";
import { Avatar, MessageRow } from "@/features/timeline/MessageRow";
import { PendingRow } from "@/features/timeline/PendingRow";
import { TimelineLiveRegionProvider } from "@/features/timeline/timelineLiveRegion";
import { useTimeline } from "@/features/timeline/useTimeline";
import { useInvalidateReadStates } from "@/features/workspace/useWorkspace";
import type { AskSession } from "./useQuickAsk";

// =============================================================================
// 시킨 일과 답 (#8125). 메인 에이전트와의 1:1 대화를 옮기지 않고 그 자리에서 보여 준다.
//
// 대화와 같은 것을 읽고(`useTimeline`) 같은 줄을 그린다(`MessageRow`). 그래서 확인이 필요한 일의 승인 카드 · 제안 카드는
// 대화에 서는 그 카드이고, 누르면 같은 규칙으로 정해진다. 여기에는 이번에 시킨 뒤의 글만 선다: 옛 대화와 옛 카드는 대화에 있다.
// =============================================================================

/** 이만큼 답이 없으면 닫아도 된다고 말한다. */
const SLOW_ANSWER_MS = 20_000;

/** 바닥에서 이만큼 안이면 새 글을 따라 내려간다. */
const NEAR_BOTTOM_PX = 24;

function Ask({ text }: { text: string }) {
  return (
    <p className="whitespace-pre-wrap break-words px-4 pb-1 pt-3 text-body text-ink-muted" data-testid="quick-ask-said">
      {text}
    </p>
  );
}

/** 아직 턴이 보이지 않는다: 방금 시켰다. */
const ASKED: ComettoTurn = { state: "working" };

/** 기다리는 줄. 차례가 와도 얼굴은 같은 자리에 그대로 서 있고 글만 바뀐다. */
function WaitingRow({ agent, turn, children }: { agent: RosterMember; turn: ComettoTurn; children: ReactNode }) {
  const face = <Avatar member={agent} />;
  return (
    <p className="flex items-center gap-2 px-4 py-3 text-label text-ink-muted" data-testid="quick-ask-waiting">
      {/* 코메토는 온몸으로 답한다(#8097): 앞에 남은 일이 있으면 쉬고, 말이 「닫아도 돼요」로 바뀌는 20초에 별을 굴리기 시작한다. */}
      {wearsCometto(agent) ? <ComettoSpot place="ask" turn={turn} face={face} /> : face}
      {children}
    </p>
  );
}

function Answering() {
  const formatMessage = useFormatMessage();
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), SLOW_ANSWER_MS);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <>
      <span>{formatMessage(slow ? "quickAsk.turn.slow" : "quickAsk.turn.waiting")}</span>
      <RespondingDots />
    </>
  );
}

export function QuickAskConversation({
  ask,
  directory,
  onNewest,
}: {
  ask: AskSession;
  directory: Directory;
  onNewest: (seq: number) => void;
}) {
  const { session, workspaceId, realtime } = useSession();
  const selfId = session.member.id;
  const formatMessage = useFormatMessage();
  const { agent, channelId, floorSeq, hadUnread, sendIds } = ask;
  const timeline = useTimeline(realtime, workspaceId, channelId, selfId, { oneToOneAgentOf: () => agent.id });
  const ready = channelId !== null && timeline.status === "ready";

  // 접기 판정은 이웃을 읽으므로 받은 글 전부로 하고, 그다음 이번 것만 남긴다.
  const rows = ready ? presentableRows(timeline.state.messages).filter((message) => message.seq > floorSeq) : [];
  // 이 대화에 남아 있던 옛 못 보낸 글을 먼저 뺀다: 같은 말이면 그 글이 방금 보낸 글의 확정을 가져간다.
  const pending = ready
    ? unsettledPending(timeline.state.messages, timeline.pending.filter((row) => sendIds.includes(row.clientMsgId)))
    : [];
  const mine = (message: Pick<Message, "authorMemberId" | "type">) =>
    idKey(message.authorMemberId) === idKey(selfId) && message.type === "text";
  const lastPending = pending[pending.length - 1];
  const lastRow = rows[rows.length - 1];
  const lastIsMine =
    lastPending !== undefined ? lastPending.status !== "failed" : lastRow !== undefined ? mine(lastRow) : timeline.status !== "error";
  // 이 에이전트가 이 대화에서 하는 일. 앞의 수는 입력창 레일과 같은 신호에서 읽어 두 자리가 다른 수를 말하지 않는다(ADR-0245 CQ7).
  const signals = useAgentWorkingSignals();
  const turn =
    channelId === null
      ? undefined
      : agentTurnsInChannel(signals, channelId, Date.now()).find((each) => idKey(each.memberId) === idKey(agent.id));
  const ahead = turnsAheadWord(turn?.server, formatMessage);
  // 기다리는 줄이 설 자리인가: 마지막 말이 내 것이거나(보내지 못한 글은 아니다), 이 에이전트가 아직 일하는 중이거나 내 일이 줄에 있다.
  const answering =
    (lastIsMine || channelId === null || turn?.state === "working" || ahead !== null) &&
    timeline.status !== "error" &&
    lastPending?.status !== "failed";

  const newestSeq = timeline.state.messages.reduce((top, message) => Math.max(top, message.seq), 0);
  useEffect(() => {
    if (ready) onNewest(newestSeq);
  }, [ready, newestSeq, onNewest]);

  // 여기서 본 답은 읽은 것이고 알림을 띄울 까닭이 없다. 시키기 전에 안 읽은 글이 있었으면 읽음은 옮기지 않는다:
  // 그 글은 이 칸에 보이지 않는다.
  useEffect(() => (channelId === null ? undefined : viewChannel(channelId)), [channelId]);
  const foreground = useDocumentForeground();
  const invalidateReads = useInvalidateReadStates(workspaceId);
  const invalidateReadsRef = useRef(invalidateReads);
  invalidateReadsRef.current = invalidateReads;
  const newestShown = rows[rows.length - 1]?.seq ?? 0;
  const toldRef = useRef(0);
  useEffect(() => {
    if (channelId === null || hadUnread || !foreground || newestShown <= toldRef.current) return;
    toldRef.current = newestShown;
    advertiseReadState(workspaceId, channelId, newestShown, "arrival_flush")
      .then(() => invalidateReadsRef.current())
      .catch(() => {
        // 못 옮겼으면 대화에 안 읽음으로 남는다. 다음 글이 다시 옮긴다.
        toldRef.current = 0;
      });
  }, [workspaceId, channelId, hadUnread, foreground, newestShown]);

  // 맨 아래를 보고 있으면 새 글 · 자라는 답을 따라 내려간다. 위로 올려 읽는 중이면 그대로 둔다.
  const boxRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  useLayoutEffect(() => {
    followRef.current = true;
    if (boxRef.current) boxRef.current.scrollTop = boxRef.current.scrollHeight;
  }, [ask.asks.length]);
  useEffect(() => {
    const box = boxRef.current;
    const content = contentRef.current;
    if (box === null || content === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (followRef.current) box.scrollTop = box.scrollHeight;
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, []);

  return (
    <CascadeProvider realtime={realtime} workspaceId={workspaceId} channelId={channelId}>
      <CommandSuggestSlot.Provider value={CommandSuggestion}>
        <ExternalConnectSlot.Provider value={ExternalConnectSuggestion}>
          <div
            ref={boxRef}
            role="log"
            tabIndex={0}
            aria-label={formatMessage("quickAsk.turn.label", { name: agent.displayName })}
            aria-busy={answering || undefined}
            className="quick-ask-scroll overflow-y-auto pb-3 focus-visible:focus-ring"
            data-testid="quick-ask-conversation"
            data-message-scroll-container=""
            onScroll={(event) => {
              const box = event.currentTarget;
              followRef.current = box.scrollHeight - box.scrollTop - box.clientHeight <= NEAR_BOTTOM_PX;
            }}
          >
            <div ref={contentRef}>
              <TimelineLiveRegionProvider>
                {!ready && ask.asks.map((text, index) => <Ask key={index} text={text} />)}
                {timeline.status === "error" && channelId !== null && (
                  <LoadFailureLine
                    titleKey={CONNECTION_KEYS.loadConversationTitle}
                    onRetry={timeline.reload}
                    testId="quick-ask-load-failed"
                  />
                )}
                {rows.map((message, index) => (
                  <Fragment key={message.id}>
                    {mine(message) ? (
                      <Ask text={message.body ?? ""} />
                    ) : (
                      <MessageRow
                        message={message}
                        startsGroup={startsAuthorGroup(rows[index - 1], message)}
                        directory={directory}
                        viewerMemberId={selfId}
                        channelKind="dm"
                        showRollup={false}
                        aboveMessageId={rows[index - 1]?.id}
                      />
                    )}
                  </Fragment>
                ))}
                {pending.map((row) =>
                  row.status === "failed" ? (
                    <PendingRow
                      key={row.clientMsgId}
                      pending={row}
                      startsGroup
                      directory={directory}
                      onResend={timeline.resend}
                      onDiscard={(id) => void timeline.discard(id)}
                      failureKind={timeline.failureKinds.get(row.clientMsgId) ?? null}
                      sendEntry={timeline.sendEntries.get(row.clientMsgId)}
                    />
                  ) : (
                    <Ask key={row.clientMsgId} text={row.body} />
                  )
                )}
                {answering && (
                  <WaitingRow key={ask.asks.length} agent={agent} turn={turn ?? ASKED}>
                    {/* 줄에서 기다린 시간은 답이 늦는 시간이 아니다: 「답하는 중」의 시계는 차례가 온 때부터 잰다. */}
                    {ahead === null ? <Answering /> : <span data-numeric>{ahead}</span>}
                  </WaitingRow>
                )}
              </TimelineLiveRegionProvider>
            </div>
          </div>
        </ExternalConnectSlot.Provider>
      </CommandSuggestSlot.Provider>
    </CascadeProvider>
  );
}

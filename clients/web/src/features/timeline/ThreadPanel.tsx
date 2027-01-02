import { FloatingDay } from "./FloatingDay";
import { useTypingTail } from "./useTypingTail";
import { TypingFaces, TypingSlot } from "./TypingSlot";
import { UnreadPill, UnreadPillDock, jumpLatestAriaLabel } from "./UnreadPill";
import { AT_BOTTOM_SLACK_PX } from "./navigation";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AnimatePresence, usePresence, useReducedMotion } from "motion/react";
import { X } from "lucide-react";
import {
  fetchSentPlaces,
  fetchThreadReplies,
  markThreadRead,
  type Channel,
  type Message,
  type ThreadReadState,
} from "@momo/core/lib/api";
import { memberFor, type Directory } from "@/features/workspace/useWorkspace";
import { useVisibleOriginRefs } from "./OriginRefLine";
import type { OpenWorkSession } from "@/features/work/openWorkSession";
import { EmptyInvite, InlineBanner, Skeleton } from "@/features/common/States";
import { LoadFailureBox, LoadFailureLine } from "@/features/common/LoadFailureBox";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import { causeOfFailure } from "@momo/core/features/connection/failure";
import { deviceOnlineNow } from "@/lib/deviceOnline";
import { dayKey, startsAuthorGroup } from "@momo/core/features/timeline/model";
import { createThreadReadSender } from "@momo/core/features/timeline/threadRead";
import { readSignalSeq } from "@momo/core/features/timeline/threadSummary";
import { DayDivider, MessageRow, TypingRow, type MessageRowActions } from "./MessageRow";
import type { HostSignalHandlers, SignalRowHandlers } from "./SignalMessageParts";
import { lookupMessageSignalState, type SignalStateSnapshot } from "@momo/core/features/timeline/signal";
import { mapSentPlacesToReplies, SentPlacesCards } from "./SentPlacesCards";
import { TimelineLiveRegionProvider } from "./timelineLiveRegion";
import { ThreadSurfaceRoot } from "./commandSuggestSlot";
import { ThreadComposer } from "./ThreadComposer";
import { chipsFor, type ReactionMap } from "@momo/core/features/timeline/reactions";
import { isPinned, type PinMap } from "@momo/core/features/timeline/pins";
import { isComposingEvent } from "@momo/core/features/chat/composerKeys";
import { overlayOwnsEscape } from "@/design/ui/escapeLayer";
import { PANEL_MOTION } from "@/design/motion";
import { cn } from "@/design/lib/cn";
import { IconButton } from "@/design/ui/icon-button";
import { TryOnHeadSlot } from "@/features/settings/appearance/TryOnHeadSlot";
import { usePaneOverlaysRoute } from "@/features/settings/appearance/tryOnSlot";
import { channelHeaderControlClass } from "@/features/chat/channelHeaderControl";
import { useDocumentForeground } from "@/features/chat/useChannelViewingBeat";
import { THREAD_REPLIES_LEAD_CLASS } from "./spacing";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { presentableRows } from "@momo/core/features/timeline/toolCallSettle";
import { runsByTriggerMessage } from "@momo/core/features/agents/runStatusLine";
import { useChannelRuns } from "@/features/agents/agentRunProgressStore";
import { runStatusForMessage } from "./runStatus";
import type { RequestThreadLanding } from "./useRequestThreadLanding";
import { messageIdSelector, watchForMessageId } from "@/features/inbox/anchor";
import { ConversationFindBar } from "@/features/search/ConversationFindBar";
import { FIND_THREAD_MAX_PAGES } from "@/features/search/conversationFindModel";
import { FindHighlightContext, revealFindMatch } from "@/features/search/findHighlight";
import { isFindKey, useFindShortcut } from "@/features/search/useFindShortcut";
import { foldHiddenRuns } from "@momo/core/features/moderation/hiddenRuns";
import { useHidden, useHiddenVerdict, useReveal } from "@/features/moderation/hiddenContext";
import { useThreadFind } from "@/features/search/useThreadFind";
import { viewThread } from "@/features/notifications/viewedThread";
import type { RealtimeHandle } from "@/lib/realtime";
import { followOnReplyHint } from "@momo/core/features/timeline/threadFollow";
import { ThreadFollowButton } from "./ThreadFollowButton";
import { useThreadFollow } from "./useThreadFollow";
import { holdScrollPosition, plainListHold, type ScrollHold } from "./scrollHold";
import { useTalkChrome } from "./talkInsets";
import { PendingRow } from "./PendingRow";
import { stacksOnFailedAbove } from "./sendMark";
import { useThreadSendRows } from "./useThreadSendRows";
import { hasFreshSelfSend } from "./navigation";
import type { SendLine } from "./sendLine";
import { returnRejectedReplyToThreadComposer } from "./rejectedToComposer";
import { useRoomDoor } from "@/features/chat/roomDoor";
import { isFailedRow } from "@momo/core/features/connection/sendFailure";
import { getCurrentSlot } from "@/lib/session";

const NO_REPLIES: Message[] = [];

/** 내가 단 답글을 기다려 맨 아래로 가는 시간 (#5603). 보낸 뒤 목록 다시 읽기는 보통 수백 ms다. 이 안에 맨 끝 답글이 바뀌지 않으면 접는다. */
const OWN_REPLY_FOLLOW_MS = 5_000;

// =============================================================================
// Thread panel (R-1 §3 "스레드 진입 자리", P12: replies live outside the channel
// so the main view stays readable). A right-hand panel rather than an inline
// expansion, sharing the exact MessageRow anatomy of the channel timeline.
// =============================================================================

type ThreadPanelProps = {
  workspaceId: string;
  channelId: string;
  /**
   * Parent-owned presence. `null` plays the visual exit; a new root reuses
   * the presence slot (`key="thread-panel"`) and **interrupts** that exit.
   * `onClose` runs on user intent, immediately — the exit must not own the
   * parent's `thread` state (#1997 B-1).
   */
  root: Message | null;
  directory: Directory;
  /** 답글 컴포저의 `#` 후보 (#1930). 채널 컴포저와 같은 목록을 내려 준다. */
  channels: Channel[];
  /** 출처 줄 풀이 채널 목록(서버가 내준 범위, 보관 채널·DM 포함, #7841). */
  originChannels?: readonly Channel[];
  /**
   * B11 — the same actions the channel row offers, so a reply is edited,
   * deleted and reacted to exactly where it is read. Omitted by the work
   * session panel, whose rows are an event log.
   */
  actions?: Omit<MessageRowActions, "chips" | "pinned">;
  reactions?: ReactionMap;
  /** 이슈 #1112 — a reply is pinned from where it is read, like every other action. */
  pins?: PinMap;
  onOpenWorkSession?: OpenWorkSession;
  onJumpToMessage?: (messageId: string, seq: number | null) => void;
  /** Host-verified active membership in this channel (ADR-0235 D3, #7468). */
  isChannelActiveMember?: boolean;
  /** Host-verified active participation in the current conversation (channels and DMs) for origin-ref resolution (ADR-0226 D5, #7841). */
  canResolveOriginRefs?: boolean;
  /** Optional host-verified signal control/raw callbacks (closed when absent, ADR-0235 D5). */
  signalHandlers?: HostSignalHandlers;
  /** Optional external server `signal_state` snapshots keyed by signalId or messageId (ADR-0235 D1). */
  signalStates?: ReadonlyMap<string, SignalStateSnapshot>;
  /** 보관된 채널의 스레드(#8100): 답글 칸이 서지 않고 줄은 읽기만 한다. */
  readOnly?: boolean;
  offline?: boolean;
  onClose: () => void;
  isPlayEntrance?: (messageId: string) => boolean;
  onEntranceConsumed?: (messageId: string) => void;
  requestLanding?: RequestThreadLanding | null;
  realtime?: RealtimeHandle | null;
  /**
   * 「여기까지 읽었어요」 신호의 응답(#4878, #4889 2단계). 패널은 신호를 보내고(`createThreadReadSender`) 응답을 여기로
   * 넘긴다 — 채널 목록의 루트 요약(「새 답글 M」 칩)이 **타임라인 상태의 루트**에서 그려지므로 그 상태를 고치는 것은 호스트의
   * 일이다. 없으면(작업 세션 패널) 신호도 보내지 않는다.
   */
  onThreadRead?: (rootId: string, state: ThreadReadState) => void;
  /**
   * 머리에 「따라가기」를 둘 수 있는 곳인가(#4890). DM 채널의 스레드는 따라가지 않는다(모든 메시지가 이미 알림이다 — 서버도
   * 400 `thread_follow_not_applicable`). 호스트가 채널 종류를 안다. 생략하면 둘 수 있다. 대화 표면(`actions` 가 있는 곳)만
   * 서고, 작업 세션 패널은 사건 기록이라 따라갈 대화가 아니다.
   */
  followable?: boolean;
  /**
   * 이 판을 받는 동안 같은 자리에 뼈대가 먼저 섰다(#8029, `LazyThreadPanel`). 그때 적어 둔 연 자리를 건네받고, 이미 선 판이 다시 미끄러져
   * 들어오지 않는다.
   */
  placeheld?: { rootId: string; opener: HTMLElement | null };
};

const CLOSE_LABEL_KEY = "timeline.thread.close" as const;

export function ThreadPanel(props: ThreadPanelProps) {
  const { root, onClose, placeheld } = props;
  const openerRef = useRef<HTMLElement | null>(null);
  const capturedForRoot = useRef<string | null>(null);

  // Capture the opener at open time (root change), not first render, so a
  // close during a later thread returns the caret to that later anchor.
  if (root && capturedForRoot.current !== root.id) {
    capturedForRoot.current = root.id;
    if (typeof document !== "undefined") {
      const active = placeheld?.rootId === root.id ? placeheld.opener : document.activeElement;
      openerRef.current = active instanceof HTMLElement ? active : null;
    }
  }
  if (!root) {
    capturedForRoot.current = null;
  }

  const closePanel = useCallback(() => {
    const opener = openerRef.current;
    onClose();
    if (opener?.isConnected) opener.focus();
  }, [onClose]);

  return (
    <AnimatePresence>
      {root ? (
        <ThreadPanelFrame
          key="thread-panel"
          {...props}
          root={root}
          onClose={closePanel}
        />
      ) : null}
    </AnimatePresence>
  );
}

function ThreadPanelFrame({
  workspaceId,
  channelId,
  root,
  directory,
  channels,
  originChannels,
  actions,
  reactions,
  pins,
  onOpenWorkSession,
  onJumpToMessage,
  isChannelActiveMember,
  canResolveOriginRefs,
  signalHandlers,
  signalStates,
  onClose: closePanel,
  isPlayEntrance,
  onEntranceConsumed,
  requestLanding,
  realtime,
  onThreadRead,
  followable = true,
  readOnly = false,
  offline = false,
  placeheld,
}: ThreadPanelProps & { root: Message }) {
  const formatMessage = useFormatMessage();
  const closeLabel = formatMessage(CLOSE_LABEL_KEY);
  const [isPresent, safeToRemove] = usePresence();
  const reduceMotion = useReducedMotion();
  const asideRef = useRef<HTMLElement>(null);
  const slideRef = useRef<HTMLDivElement>(null);
  useTalkChrome(slideRef);

  useEffect(() => {
    if (isPresent) return;
    if (reduceMotion) {
      safeToRemove();
      return;
    }
    const node = slideRef.current;
    if (!node) {
      safeToRemove();
      return;
    }
    const durationMs = Number.parseFloat(getComputedStyle(node).animationDuration);
    const duration =
      Number.isFinite(durationMs) && durationMs > 0
        ? getComputedStyle(node).animationDuration.includes("ms")
          ? durationMs
          : durationMs * 1000
        : 0;
    const onEnd = (event: AnimationEvent) => {
      if (event.target !== node) return;
      safeToRemove();
    };
    node.addEventListener("animationend", onEnd);
    const fallback = window.setTimeout(() => safeToRemove(), duration);
    return () => {
      node.removeEventListener("animationend", onEnd);
      window.clearTimeout(fallback);
    };
  }, [isPresent, reduceMotion, safeToRemove]);
  const queryClient = useQueryClient();
  const queryKey = useMemo(() => ["thread", workspaceId, channelId, root.id], [workspaceId, channelId, root.id]);
  // 이 루트에서 찾기(#6676)를 열었으면 그 뒤의 읽기는 답글을 끝까지 걷는다: 새 답글로 목록을 다시 읽어도 찾던 답글이 빠지지 않는다.
  const readAllForRoot = useRef<string | null>(null);
  const query = useQuery({
    queryKey,
    queryFn: async () => {
      let page = await fetchThreadReplies(workspaceId, channelId, root.id);
      const readAll = readAllForRoot.current === root.id;
      const landingId = requestLanding?.rootId.toLowerCase() === root.id.toLowerCase() ? requestLanding.messageId.toLowerCase() : null;
      if (!readAll && landingId === null) return page;
      const messages = [...page.messages];
      const cursors = new Set<number>();
      for (let index = 1; index < (readAll ? FIND_THREAD_MAX_PAGES : 8) && (readAll || !messages.some((message) => message.id.toLowerCase() === landingId)); index += 1) {
        if (page.nextCursor === undefined || cursors.has(page.nextCursor)) break;
        cursors.add(page.nextCursor);
        page = await fetchThreadReplies(workspaceId, channelId, root.id, page.nextCursor, 200);
        for (const message of page.messages) if (!messages.some((known) => known.id === message.id)) messages.push(message);
      }
      return { ...page, messages };
    },
  });
  // 따라가기(#4890): 스레드 열기 응답의 `following` 이 처음 값이고, 누르면 낙관적으로 바뀐다(코어 `threadFollow` 가 규칙).
  const follow = useThreadFollow({
    workspaceId,
    channelId,
    rootId: root.id,
    queryKey,
    serverFollowing: query.data === undefined ? undefined : query.data.following === true,
  });
  const refetchReplies = query.refetch;
  const refreshQueue = useMemo(() => ({ key: queryKey, active: true, running: false, dirty: false }), [queryKey]);
  useEffect(() => { refreshQueue.active = true; return () => { refreshQueue.active = false; }; }, [refreshQueue]);
  const refreshReplies = useCallback(() => {
    refreshQueue.dirty = true;
    if (refreshQueue.running) return;
    refreshQueue.running = true;
    void (async () => {
      try {
        // 진행 중 GET의 옛 snapshot에 뒤늦은 프레임이 흡수되지 않게 해요.
        if (queryClient.getQueryState(refreshQueue.key)?.fetchStatus === "fetching") await refetchReplies({ cancelRefetch: false });
        while (refreshQueue.active && refreshQueue.dirty) {
          refreshQueue.dirty = false;
          await refetchReplies({ cancelRefetch: false });
        }
      } finally { refreshQueue.running = false; }
    })();
  }, [refreshQueue, queryClient, refetchReplies]);
  const channelRuns = useChannelRuns(actions ? channelId : null);
  const runsByMessage = useMemo(() => runsByTriggerMessage(channelRuns), [channelRuns]);
  const runStatusFor = (message: Message) => runStatusForMessage({ message, directory, myMemberId: actions?.myMemberId, runsByMessage });

  // 신고한 글의 목록을 모르면 답글을 받지 않은 것으로 친다(`Timeline`과 같다): 뼈대가 서고 루트도 가려져 있다.
  const waiting = useHidden().book === null;
  const verdictOf = useHiddenVerdict();
  const reveal = useReveal(root.id);
  const allReplies = (waiting ? undefined : query.data?.messages) ?? NO_REPLIES;

  // 답글 목록의 자리 지키기 (#5649). 가상화 없는 평범한 스크롤 상자이고 브라우저 스크롤 앵커링을 끈다(`timeline-scroller`) — 앵커링이
  // 없는 엔진(문서상 macOS 14~26 의 WebKit)에서도 같게 움직이도록 타임라인과 같은 손(`scrollHold`)이 지킨다: 위를 읽는 중이면 보던
  // 답글이 제자리(스크롤하는 중에도), 스크롤해 내려와 바닥에 닿아 있으면 새 답글 · 늦게 뜨는 그림에도 바닥이다. 맨 위에 선 채로는
  // 바닥이 아니다(`plainListHold`) — 스레드는 루트가 보이는 맨 위에서 열린다.
  //
  // 열 때 답글이 채워지며(뼈대가 걷히고 답글이 펴지는 몇 프레임) 바닥으로 끌려가지 않는 것도 그 「맨 위는 바닥이 아니다」가 지킨다.
  //
  // 루트가 바뀌면 새로 건다: 앞 스레드에서 적어 둔 「바닥이었다」 · 「보던 답글」이 새 스레드로 넘어가지 않는다. 그리기 전에 걸고 걷으려고
  // 레이아웃 효과다(걷기가 늦으면 앞 스레드의 관찰자가 새 스레드의 첫 그림을 옮긴다).
  const repliesScrollRef = useRef<HTMLDivElement>(null);
  const holdRef = useRef<ScrollHold | null>(null);
  useLayoutEffect(() => {
    const node = repliesScrollRef.current;
    if (node === null) return;
    // 스크롤 상자(와 그 scrollTop)는 패널이 `key` 로 고정이라 스레드를 바꿔도 이어진다: 새 스레드는 처음(루트가 보이는 맨 위)에서 연다.
    // 앞 스레드의 scrollTop 이 남으면 「스크롤해 내려와 바닥」 판정이 새 스레드의 뼈대(짧은 순간의 최대 scrollTop)에서 참이 되어 맨 아래 ·
    // 어중간한 자리에서 열린다(#5649 검수 H2). 손을 걸기 전에 놓는다.
    node.scrollTop = 0;
    const hold = holdScrollPosition(node, plainListHold("data-message-id"));
    holdRef.current = hold;
    return () => {
      hold.stop();
      if (holdRef.current === hold) holdRef.current = null;
    };
  }, [root.id]);

  // 내가 단 답글은 맨 아래로 (#5603, owner 11-09). 위로 올려 읽던 중에 답글을 달면 그 답글이 아래 밖에 섰다. 보낸 뒤 목록을 다시 읽어
  // **맨 끝 답글이 바뀌면** 그 커밋에서 맨 아래로 간다(그리기 전). 옮기는 손은 위 자리 지키기의 `expectBottom` 이다: 따로 scrollTop 을
  // 놓으면 같은 프레임에 「보던 답글」을 지키는 바로잡기가 그것을 되돌린다. 남의 답글은 위를 읽던 중이면 따라가지 않는다. 다시 읽기가
  // 늦거나 실패하면 기다림은 `OWN_REPLY_FOLLOW_MS` 뒤에 접는다 — 그 뒤 온 남의 답글로 끌려가지 않게.
  const newestReplyId = allReplies[allReplies.length - 1]?.id ?? null;
  const newestReplyRef = useRef(newestReplyId);
  newestReplyRef.current = newestReplyId;
  const ownReplyRef = useRef<{ newestAtSend: string | null; untilMs: number } | null>(null);
  const onReplySent = useCallback(() => {
    ownReplyRef.current = { newestAtSend: newestReplyRef.current, untilMs: Date.now() + OWN_REPLY_FOLLOW_MS };
    void refetchReplies();
  }, [refetchReplies]);

  // 보낸 답글의 대기 · 실패 줄(#6910 W-10): 대화와 같은 보내기 줄 · 같은 부품(`PendingRow`). 확정되면 줄이 행을 빼는 같은 순간에 확정본을
  // 목록에 들이고(다시 읽기를 기다리는 빈 틈 없이) 내 답글을 따라 맨 아래로 간다. 대화 표면(`actions`가 있는 곳)만이다.
  const sendRows = useThreadSendRows({
    workspaceId,
    memberId: actions?.myMemberId,
    channelId,
    rootId: root.id,
    onConfirmed: (message) => {
      queryClient.setQueryData<{ messages: Message[] }>(queryKey, (page) =>
        page === undefined || page.messages.some((known) => known.id === message.id) ? page : { ...page, messages: [...page.messages, message] }
      );
      onReplySent();
    },
  });
  const threadLine = sendRows.line;
  const pendingReplies = actions === undefined ? [] : sendRows.rows;
  // 보낸 순간 맨 아래로 (#6923): 대화(`Timeline.tsx`)와 같은 규칙이다. 입력창은 보내는 순간 비는데 확정 때만 내려가면, 위를 읽던 중 보낸 답글의
  // 대기 줄이 화면 밖에 서고 거절 · 실패면 아무 표시 없이 사라진 것처럼 보인다. 신호는 **처음 나타난 내 메아리**다(`hasFreshSelfSend`).
  // 스레드가 바뀌었거나 줄을 막 잡은 첫 그림의 행(패널을 다시 열 때 되살린 행)은 보낸 것이 아니라 바탕으로만 적는다. 다시 보내기는 같은 열쇠라
  // 새 메아리가 아니다. 옮기는 손은 확정 때와 같은 `expectBottom`이다(아래 레이아웃 효과).
  const seenRepliesRef = useRef<{ rootId: string; line: SendLine | null; ids: ReadonlySet<string> } | null>(null);
  const selfSendTickRef = useRef(0);
  {
    const seen = seenRepliesRef.current;
    if (seen === null || seen.rootId !== root.id || seen.line !== threadLine) {
      seenRepliesRef.current = { rootId: root.id, line: threadLine, ids: new Set(pendingReplies.map((row) => row.clientMsgId)) };
    } else if (pendingReplies.some((row) => !seen.ids.has(row.clientMsgId))) {
      if (hasFreshSelfSend(seen.ids, pendingReplies, Date.now())) selfSendTickRef.current += 1;
      seenRepliesRef.current = { rootId: root.id, line: threadLine, ids: new Set(pendingReplies.map((row) => row.clientMsgId)) };
    }
  }
  const handledSelfSendRef = useRef(0);
  useLayoutEffect(() => {
    if (selfSendTickRef.current === handledSelfSendRef.current) return;
    handledSelfSendRef.current = selfSendTickRef.current;
    holdRef.current?.expectBottom();
  }, [sendRows.rows, root.id]);
  const [composerOccupied, setComposerOccupied] = useState(false);
  const [accountSlot] = useState(getCurrentSlot);
  const onPencilReply = (clientMsgId: string) => {
    const row = pendingReplies.find((one) => one.clientMsgId === clientMsgId);
    if (row === undefined || threadLine === null) return;
    returnRejectedReplyToThreadComposer(row, {
      workspaceId,
      rootId: root.id,
      slot: accountSlot,
      occupied: composerOccupied,
      discard: (id) => threadLine.discard(id),
    });
  };
  // 대화와 같다(`ChatShell`): 새 말을 받지 않는 1:1이라 거절된 답글은 이 스레드의 쓰던 글로 돌아온다(ADR-0241 D6).
  const { locked } = useRoomDoor();
  const refused = locked && !composerOccupied ? pendingReplies.find((row) => threadLine?.stateOf(row.clientMsgId) === "rejected") : undefined;
  useEffect(() => {
    if (refused !== undefined) onPencilReply(refused.clientMsgId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refused]);
  useLayoutEffect(() => {
    const armed = ownReplyRef.current;
    if (armed === null) return;
    if (Date.now() > armed.untilMs) {
      ownReplyRef.current = null;
      return;
    }
    if (newestReplyId === armed.newestAtSend) return;
    ownReplyRef.current = null;
    holdRef.current?.expectBottom();
  }, [newestReplyId]);

  // 읽음 신호 (#4878, #4889 2단계): 스레드를 열어 둔 동안 화면에 든 답글의 최대 seq가 오르면 한 번 보낸다(열 때 첫 읽기,
  // 새 답글이 그려질 때마다). 사람이 이 창을 보고 있을 때만이다 — 창이 뒤에 있는 동안 온 답글을 읽은 것으로 치지 않는다.
  // 대화 표면(`actions`가 있는 곳)만: 작업 세션 패널의 행은 사건 기록이고 읽는 대화가 아니다. 보내는 이는 이 프레임이
  // 사는 동안 하나이고(루트가 바뀌어도 루트별로 센다), 호출 인자는 ref로 읽어 호스트가 바뀌어도 새로 만들지 않는다.
  const readTarget = useRef({ workspaceId, channelId, onThreadRead });
  readTarget.current = { workspaceId, channelId, onThreadRead };
  const readSender = useMemo(
    () =>
      createThreadReadSender({
        send: (rootId, seq) =>
          markThreadRead(readTarget.current.workspaceId, readTarget.current.channelId, rootId, seq),
        onState: (rootId, state) => readTarget.current.onThreadRead?.(rootId, state),
      }),
    []
  );
  // 사람이 이 창을 보고 있는가 — 채널 목록의 열린 스레드 요약(`viewingThreadId`)과 같은 값이다.
  const foreground = useDocumentForeground();
  const readsThread = actions !== undefined;
  useEffect(() => {
    if (!readsThread || !foreground) return;
    readSender.note(root.id, readSignalSeq(allReplies));
  }, [readsThread, foreground, readSender, root.id, allReplies]);
  // 이 패널이 열려 있는 동안 어느 스레드를 보여 주는지 데스크탑 알림 판정에 알린다(#4890: 「그 스레드를 보고 있으면 안 띄움」).
  // 닫히는 중(`isPresent` 가 거짓)은 이미 닫은 것이다. 읽음 신호와 같은 이유로 대화 표면만이다.
  useEffect(() => {
    if (!readsThread || !isPresent) return;
    return viewThread(channelId, root.id);
  }, [readsThread, isPresent, channelId, root.id]);
  const showFollow = readsThread && followable && query.data !== undefined && !follow.view.unavailable;
  // 처음 답할 때 입력창 곁의 한 줄(#5017): 답하면 이 스레드를 따라간다. 말이 틀릴 수 있는 때는 서지 않는다(코어 규칙).
  const followHint = followOnReplyHint({
    available: showFollow,
    serverFollowing: query.data?.following,
    touched: follow.view.touched,
    selfMemberId: actions?.myMemberId,
    rootAuthorId: root.authorMemberId,
    replies: allReplies,
    complete: query.data?.nextCursor === undefined,
  })
    ? follow.copy.replyHint
    : undefined;

  const replyIds = useRef(new Set<string>());
  replyIds.current = new Set(allReplies.map((message) => message.id.toLowerCase()));
  const replies = presentableRows(allReplies);
  const rows = foldHiddenRuns(
    replies.map((message, index) => ({ message, startsGroup: startsAuthorGroup(replies[index - 1], message) })),
    ({ message }) => message,
    verdictOf,
    reveal.isOpen
  );
  const typing = useTypingTail(readOnly || offline || waiting || query.isLoading ? null : channelId, actions?.myMemberId, directory, allReplies,
    pendingReplies.at(-1) ?? replies.at(-1), root.id);
  // 밤을 넘긴 실패한 답글은 새 글 밑에 남을 수 있다. 본문 메아리와 같이 날짜는 앞으로만 간다.
  let latestMs = root.createdAtMs;
  const dayBefore = (at: number) => {
    if (at <= latestMs) return null;
    const nextDay = dayKey(latestMs) !== dayKey(at);
    latestMs = at;
    return nextDay ? <DayDivider key={`day-${dayKey(at)}`} atMs={at} nowMs={Date.now()} /> : null;
  };
  const [readingAbove, setReadingAbove] = useState(false);
  useLayoutEffect(() => {
    const node = repliesScrollRef.current;
    if (!node || !typing.tail.length) return;
    const check = () => setReadingAbove(node.scrollHeight - node.scrollTop - node.clientHeight > AT_BOTTOM_SLACK_PX);
    check();
    node.addEventListener("scroll", check);
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(check);
    sizes?.observe(node);
    const group = node.querySelector('[data-testid="thread-replies"]');
    if (group) sizes?.observe(group);
    return () => {
      sizes?.disconnect();
      node.removeEventListener("scroll", check);
    };
  }, [typing.tail.length, root.id]);
  const visibleOriginMessages = useMemo(() => [root, ...replies.filter((r, i) => startsAuthorGroup(replies[i - 1], r))], [root, replies]);
  const resolvedOriginChannels = originChannels ?? channels;
  const originRefs = useVisibleOriginRefs({ workspaceId, messages: visibleOriginMessages, viewerMemberId: actions?.myMemberId ?? null, viewerRole: actions?.myMemberId ? memberFor(directory, actions.myMemberId)?.role : undefined, channels: resolvedOriginChannels, active: (canResolveOriginRefs ?? isChannelActiveMember) !== false });
  const askedIds = useMemo(
    () =>
      replies.some((r) => directory.byId.get(r.authorMemberId)?.kind === "agent")
        ? [root, ...replies].filter((m) => directory.byId.get(m.authorMemberId)?.kind !== "agent").map((m) => m.id).slice(-50)
        : [],
    [root, replies, directory]
  );
  const sentPlacesQuery = useQuery({
    queryKey: ["threadSentPlaces", workspaceId, root.id, allReplies.length, newestReplyId],
    queryFn: () => fetchSentPlaces(workspaceId, askedIds),
    enabled: askedIds.length > 0,
    refetchInterval: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
    placeholderData: (previous, previousQuery) => (previousQuery?.queryKey[2] === root.id ? previous : undefined),
  });
  const sentByReplyId = useMemo(
    () => mapSentPlacesToReplies(root, replies, directory, sentPlacesQuery.data?.sent),
    [root, replies, directory, sentPlacesQuery.data]
  );
  // 생각 줄(#4761)의 24px 자리는 **이 스레드에 run이 하나라도 있을 때만** 선다. run이 없는 평범한 스레드에서도 자리가 늘
  // 서면 내 루트 아래에 불필요한 빈 공간이 생긴다(#4878). 요청 스레드·에이전트가 답한
  // 스레드는 run이 있으므로 예전과 같다. 스레드에서 처음 에이전트를 부르는 답글은 run이 생기는 순간 줄이 서고 그때
  // 자리가 한 번 생긴다(예약은 두 번째 요청부터). 한 번 선 자리는 이 스레드를 보는 동안 남는다: 「앞에 n건」은 시작하는 순간
  // 걷히므로(ADR-0245 CQ7) 자리까지 걷으면 아래 답글이 그때마다 밀린다.
  const slotRootId = useRef<string | null>(null);
  if ([root, ...replies].some((message) => (runStatusFor(message)?.length ?? 0) > 0)) slotRootId.current = root.id;
  const threadHasRuns = slotRootId.current === root.id;
  const [landingMissed, setLandingMissed] = useState(false);
  const landedTarget = useRef<number | null>(null);
  useEffect(() => {
    if (!requestLanding || requestLanding.rootId.toLowerCase() !== root.id.toLowerCase()) return;
    if (landedTarget.current === requestLanding.token) return;
    setLandingMissed(false);
    refreshReplies();
  }, [requestLanding, root.id, refreshReplies]);
  useEffect(() => {
    if (!realtime) return;
    const refresh = refreshReplies;
    return realtime.subscribeChannel(workspaceId, channelId, {
      onSubscribed: refresh,
      onMessage: (event) => {
        if (event.payload.root_id?.toLowerCase() === root.id.toLowerCase() || replyIds.current.has(event.payload.id.toLowerCase())) refresh();
      },
      onMessageDeleted: refresh,
    });
  }, [realtime, workspaceId, channelId, root.id, refreshReplies]);
  useEffect(() => {
    if (!requestLanding || requestLanding.rootId.toLowerCase() !== root.id.toLowerCase()) return;
    if (landedTarget.current === requestLanding.token) return;
    if (!allReplies.some((message) => message.id.toLowerCase() === requestLanding.messageId.toLowerCase())) return;
    const row = Array.from(asideRef.current?.querySelectorAll<HTMLElement>("[data-message-id]") ?? []).find((node) => node.dataset.messageId?.toLowerCase() === requestLanding.messageId.toLowerCase());
    return watchForMessageId(requestLanding.messageId, {
      nudge: () => row?.scrollIntoView({ block: "center" }),
      onLand: () => { landedTarget.current = requestLanding.token; },
      onExpire: () => setLandingMissed(true),
      tint: false,
    });
  }, [requestLanding, root.id, allReplies]);
  const targetMissing = requestLanding?.rootId.toLowerCase() === root.id.toLowerCase() && !query.isLoading && !query.isFetching && !query.error && !allReplies.some((message) => message.id.toLowerCase() === requestLanding.messageId.toLowerCase());
  const overlaysRoute = usePaneOverlaysRoute();

  // 스레드 안에서 찾기(#6676). 판 안에서 누른 ⌘F는 이 스레드의 것이고(아래 `onKeyDown`), 판이 대화를 덮고 있으면 어디서 눌러도 그렇다.
  const partial = query.data === undefined || query.data.nextCursor !== undefined;
  const readAllReplies = useCallback(() => {
    if (readAllForRoot.current === root.id && !partial) return;
    readAllForRoot.current = root.id;
    if (partial) void refetchReplies();
  }, [root.id, partial, refetchReplies]);
  const find = useThreadFind({
    root,
    replies,
    loading: query.isFetching && partial,
    partial,
    failed: query.error !== null,
    onOpen: readAllReplies,
    onRetry: () => void refetchReplies(),
    onJump: (messageId) => {
      const row = asideRef.current?.querySelector<HTMLElement>(messageIdSelector(messageId));
      if (!row) return;
      row.scrollIntoView({ block: "center" });
      revealFindMatch(row);
    },
    onClosed: () => {
      const aside = asideRef.current;
      (aside?.querySelector<HTMLElement>("[data-testid='thread-composer-input']") ??
        aside?.querySelector<HTMLElement>("[data-testid='thread-close']"))?.focus();
    },
  });
  useFindShortcut(isPresent && overlaysRoute, find.open);

  /**
   * Per-row actions, with this row's chips and pin state folded in.
   *
   * 고치기만 한 겹 감싼다(#5191): `actions.onEditMessage` 는 **채널 타임라인**의 상태를 고치고, 스레드 답글은 거기 없다(본류가
   * 거르는 행이다). 그래서 저장한 사람의 이 패널은 응답을 받고도 옛 글을 그대로 그렸고, 다른 기기·다른 사람에게서 오는
   * `message.edited` 에코(위 구독이 목록을 다시 읽는다)가 도착해야 바뀌었다 — 에코가 늦거나 끊기면 「저장이 안 됐다」로 읽혔다.
   * 저장이 끝나면 에코를 기다리지 않고 이 목록을 다시 읽는다. 목록은 첨부·롤업·풀린 인용을 싣는 읽기라 편집 투영의 구멍도 없다.
   */
  const rowActions = (message: Message): MessageRowActions | undefined =>
    actions && {
      ...actions,
      onEditMessage: async (target, body) => {
        await actions.onEditMessage(target, body);
        refreshReplies();
      },
      chips: chipsFor(reactions ?? {}, message.id, actions.myMemberId),
      pinned: isPinned(pins ?? {}, message.id),
    };

  return (
    // `thread-pane` (goal B6): 900px 위에서는 그대로 320px 열이고, 그 아래에서는
    // 채널 표면 전체를 덮는 서랍이 된다 (tokens.css). 320px 패널이 390px 화면에서
    // 채널에 70px만 남기던 자리이고, 그 문턱이 폰(600px)이 아니라 900px인 이유는
    // 같은 산술이 700px 창에서도 참이기 때문이다 — 채널에 140px, 컴포저에 36px가
    // 남았다 (#1421 실측).
    //
    // `shrink-0`은 `thread-pane`이 flex 기준선을 갖게 되면서 빠졌다 (#1418):
    // 이 pane과 작업 세션 pane은 채널 열과 같은 행을 나눠 갖고, 그 행의 바닥은
    // 채널 열이 든다(`chat-region`). 한쪽만 양보하지 못하면 바닥이 넘침이 된다.
    //
    // The layout box (this aside) keeps the 320px column and clips; the inner
    // surface is what slides. Transform on the layout box itself left a bare
    // strip between the timeline and the arriving paint (#1997 N-1).
    <aside
      ref={asideRef}
      aria-label={formatMessage("timeline.thread.title")}
      data-testid="thread-panel"
      data-state={isPresent ? "open" : "closed"}
      data-root-id={root.id}
      onKeyDown={(event) => {
        // 작업 서랍과 동형: Escape로 서랍을 닫는다 (#1431 · WorkPanel.tsx:839-852).
        // 이 서랍은 작업 서랍의 상세/엿보기 같은 중간 단계가 없어 한 단계뿐이므로,
        // stopPropagation 없이 곧장 닫는 WorkPanel의 마지막 분기(`closePanel()`)와
        // 같다. 답글 컴포저의 멘션 목록은 공용 useEscapeLayer가 먼저 한 단계만
        // 물러나며 전파를 막는다. 목록이 닫힌 뒤의 Escape만 여기로 올라온다.
        //
        // 이모지 피커는 Radix 포탈이라 DOM 경로에는 이 aside가 없지만, React는
        // 포탈을 트리 부모로 버블시킨다. 같은 Escape가 피커를 닫은 뒤 이
        // 리스너에 닿으면 overlayOwnsEscape(event)가 그 키를 삼킨다. Presence
        // 닫힘 동안의 *다음* Escape는 새 이벤트라 서랍이 받는다 (#1996 M-1).
        if (isFindKey(event.nativeEvent)) {
          event.preventDefault();
          find.open();
          return;
        }
        if (event.key !== "Escape") return;
        if (event.defaultPrevented) return;
        if (isComposingEvent(event.nativeEvent)) return;
        if (overlayOwnsEscape(undefined, event.nativeEvent)) return;
        closePanel();
      }}
      className="thread-pane flex h-full flex-col overflow-hidden border-l border-line bg-pane data-[state=closed]:pointer-events-none"
    >
      <div
        ref={slideRef}
        className={cn("relative flex h-full min-h-0 min-w-0 flex-1 flex-col", !(placeheld && isPresent) && PANEL_MOTION)}
        data-state={isPresent ? "open" : "closed"}
      >
      {/* 머리의 닫기는 채널 머리의 아이콘 단추와 같은 문법이다(#4878: 24px 맨 아이콘이던 것을 `.a-ibtn` 34px 둥근 사각 +
          아주 연한 선으로, 툴팁은 아래 — 머리 단추는 전부 공유 `Tooltip`을 입는다). */}
      {/* 대화 머리와 같은 머리다(`channel-head`, #8126): 넓은 창에서는 제목 알약과 유리 단추가 답글 위에 떠 있다. */}
      <header className="channel-head flex items-center justify-between gap-2 py-2">
        <h2 className="channel-head-pill text-body font-semibold">{formatMessage("timeline.thread.title")}</h2>
        <div className="flex items-center gap-2">
          {overlaysRoute ? <TryOnHeadSlot layer="pane-overlay" /> : null}
          {showFollow && (
            <ThreadFollowButton view={follow.view} copy={follow.copy} onToggle={follow.toggle} />
          )}
          <IconButton
            size="default"
            onClick={closePanel}
            label={closeLabel}
            tooltipSide="bottom"
            data-testid="thread-close"
            className={channelHeaderControlClass()}
          >
            <X className="size-4" aria-hidden="true" />
          </IconButton>
        </div>
      </header>
      {showFollow && follow.view.failed && (
        <InlineBanner
          message={follow.copy.failed}
          actionLabel={follow.copy.dismiss}
          onAction={follow.dismissError}
          testId="thread-follow-failed"
        />
      )}
      {find.isOpen && <ConversationFindBar scope="thread" find={find} />}

      <div
        ref={repliesScrollRef}
        // `timeline-scroller` (#5649): 브라우저 스크롤 앵커링을 끈다. 자리는 위 `scrollHold` 가 지킨다.
        // `talk-bleed`: 넓은 창에서는 답글이 떠 있는 머리와 입력칸 뒤로 지나간다(대화 목록과 같은 규칙).
        className="talk-bleed timeline-scroller min-h-0 flex-1 overflow-y-auto"
        data-message-scroll-container=""
      >
        <TimelineLiveRegionProvider>
        <ThreadSurfaceRoot.Provider value={root.id}>
        <FindHighlightContext.Provider value={find.highlight}>
        {/* 루트에 「답글 N개」를 적지 않는다 (goal RN-U2).

            답글 개수는 채널 본류 목록에서 요약으로 보여 줄 때 자연스럽고, 이미 스레드
            안으로 들어온 화면의 루트 아래에 다시 개수를 반복해 띄울 필요가 없다.

            같은 제품 판단이므로 웹도 같이 고친다. 롤업은 **채널 목록에서 "여기
            스레드가 있다"를 알리는 장치**이고, 이미 그 스레드를 열어 둔 사람에게는
            자기가 서 있는 곳의 이름을 다시 읽어 주는 것에 불과하다 — 게다가 답글을
            달 때마다 숫자가 오른다.

            goal P3 1-1 이 이 자리를 <button>에서 <span>으로 내린 것이 절반이었고
            (죽은 컨트롤을 없앴다), 나머지 절반이 이것이다: 글이어도 여기서는 할 말이
            없다. */}
        <MessageRow
          key={root.id}
          message={root}
          reveal={reveal}
          startsGroup
          directory={directory}
          actions={rowActions(root)}
          channelArchived={readOnly}
          onOpenWorkSession={onOpenWorkSession}
          onJumpToMessage={onJumpToMessage}
          signalHandlers={(() => {
            const signalState = lookupMessageSignalState(root, signalStates);
            if (
              isChannelActiveMember === undefined &&
              signalHandlers === undefined &&
              signalState === undefined
            ) {
              return undefined;
            }
            const merged: SignalRowHandlers = {
              ...(signalHandlers ?? {}),
              ...(isChannelActiveMember !== undefined ? { isChannelActiveMember } : {}),
              ...(signalState !== undefined ? { signalState } : {}),
            };
            return merged;
          })()}
          showRollup={false}
          channels={resolvedOriginChannels}
          resolvedOriginRefs={originRefs.resolved}
          originRefFailed={originRefs.failed.has(root.id.toLowerCase())}
          runStatus={runStatusFor(root)}
          showThought={threadHasRuns}
          playEntrance={isPlayEntrance?.(root.id) ?? false}
          onEntranceConsumed={
            onEntranceConsumed
              ? () => onEntranceConsumed(root.id)
              : undefined
          }
        />
        {/* 루트와 답글 사이에는 선을 긋지 않는다 (#1753). 빈 상태일 때만 그 상태 자체의 조용한 점선 상자가 영역을
            말한다. 이 칸은 **뒤집힌 루트 툴바가 걸치는 띠**다: 높이와 이유는 `THREAD_REPLIES_LEAD_CLASS`(spacing.ts)가
            적고, 실제 엔진에서 잰다(`threadSurface.browser.test.ts`). */}
        <div className={THREAD_REPLIES_LEAD_CLASS} data-testid="thread-replies">
          {(landingMissed || targetMissing) && <InlineBanner message={formatMessage("timeline.thread.landingMissing")} actionLabel={formatMessage("timeline.thread.reload")} onAction={() => void query.refetch()} testId="thread-landing-missing" />}
          <Skeleton ready={!waiting && !query.isLoading} rows={3} className="p-4">
            {!waiting && query.error &&
              (replies.length === 0 ? (
                <LoadFailureBox
                  titleKey={CONNECTION_KEYS.loadThreadTitle}
                  cause={causeOfFailure(query.error, deviceOnlineNow())}
                  onRetry={() => void query.refetch()}
                  testId="thread-error"
                />
              ) : (
                // 받아 둔 답글이 있으면 상자로 덮지 않고 한 줄만 건다(#5221).
                <LoadFailureLine
                  titleKey={CONNECTION_KEYS.loadThreadTitle}
                  onRetry={() => void query.refetch()}
                  testId="thread-error"
                />
              ))}
            {!waiting && !query.isLoading && !query.error && replies.length === 0 && pendingReplies.length === 0 && typing.tail.length === 0 && (
              <EmptyInvite
                headline={formatMessage("timeline.thread.empty")}
                className="mx-4 rounded-md border border-dashed border-line"
                testId="thread-empty"
              />
            )}
          </Skeleton>
          {[
            ...rows.flatMap(({ message: reply, startsGroup, hidden, deletedFoldedIds }, index) => {
              const sentEntry = sentByReplyId.get(reply.id);
              const key = typing.landed.get(reply.id);
              const row = (
              <>
              <MessageRow
                message={reply}
                hidden={hidden}
                reveal={reveal}
                deletedFoldedIds={deletedFoldedIds}
                startsGroup={startsGroup}
                // 스레드 목록은 루트 다음에 답글이 줄줄이 이어지고(구분선도 사이의 벽도 없다) 바로 위는 앞 답글이거나 첫 답글의 루트다. 에이전트의 답이
                // 이 메시지를 가리키면 인용을 그리지 않는다(#5357 — 판정은 본류와 같은 코어 `isQuoteRedundant`, 행이 한다).
                aboveMessageId={(index === 0 ? root : rows[index - 1]!.message).id}
                directory={directory}
                actions={rowActions(reply)}
                channelArchived={readOnly}
                onOpenWorkSession={onOpenWorkSession}
                onJumpToMessage={onJumpToMessage}
                signalHandlers={(() => {
                  const signalState = lookupMessageSignalState(reply, signalStates);
                  if (
                    isChannelActiveMember === undefined &&
                    signalHandlers === undefined &&
                    signalState === undefined
                  ) {
                    return undefined;
                  }
                  const merged: SignalRowHandlers = {
                    ...(signalHandlers ?? {}),
                    ...(isChannelActiveMember !== undefined ? { isChannelActiveMember } : {}),
                    ...(signalState !== undefined ? { signalState } : {}),
                  };
                  return merged;
                })()}
                // 답글은 애초에 롤업을 갖지 않는다(서버 투영이 `root_id IS NULL` 로
                // 거른다 — 스레드는 한 단계다). 명시해 두는 것은 그 불변식이 깨져
                // 답글에 `thread` 가 실려 오는 날에도 이 화면이 답글 밑에 답글이 있다고
                // 말하지 않게 하기 위해서다.
                showRollup={false}
                channels={resolvedOriginChannels}
                resolvedOriginRefs={originRefs.resolved}
                originRefFailed={originRefs.failed.has(reply.id.toLowerCase())}
                runStatus={runStatusFor(reply)}
                showThought={threadHasRuns}
                playEntrance={isPlayEntrance?.(reply.id) ?? false}
                onEntranceConsumed={
                  onEntranceConsumed
                    ? () => onEntranceConsumed(reply.id)
                    : undefined
                }
              />
              {sentEntry && (
                <SentPlacesCards
                  entry={sentEntry}
                  channels={channels}
                  directory={directory}
                  selfMemberId={actions?.myMemberId}
                />
              )}
              </>
              );
              return [
                dayBefore(reply.createdAtMs),
                key ? <TypingSlot key={key} waiting={false}>{row}</TypingSlot> : <Fragment key={reply.seq}>{row}</Fragment>,
              ];
            }),
          ...pendingReplies.flatMap((row, index) => {
            const previous = index === 0 ? replies[replies.length - 1] : pendingReplies[index - 1];
            const startsGroup = startsAuthorGroup(previous, row);
            const above = index === 0 ? undefined : pendingReplies[index - 1];
            return [
              dayBefore(row.createdAtMs),
              // 대화와 같은 부품 · 같은 표시 · 같은 자리 규칙(글의 오른쪽, 자리가 모자라면 글 아래). 여러 글 알약은 스레드에 없다(시안 W-10).
              <PendingRow
                key={`p-${row.clientMsgId}`}
                pending={row}
                startsGroup={startsGroup}
                directory={directory}
                onResend={threadLine === null ? undefined : (id) => threadLine.resend(id)}
                onDiscard={threadLine === null ? undefined : (id) => void threadLine.discard(id)}
                failureKind={threadLine?.failureKinds().get(row.clientMsgId) ?? null}
                sendEntry={threadLine?.entryFor(row.clientMsgId)}
                onPencil={onPencilReply}
                pencilBlocked={composerOccupied}
                stacked={stacksOnFailedAbove(above !== undefined && isFailedRow(above), { failed: isFailedRow(row), startsGroup })}
              />
            ];
          }),
          ...typing.tail.flatMap(item => [
            dayBefore(item.createdAtMs),
            <TypingSlot key={item.key} waiting><TypingRow item={item} directory={directory} /></TypingSlot>,
          ]),
          ]}
        </div>
        {readingAbove && typing.seats.length > 0 && (
          <div className="sticky bottom-0 h-0">
            <UnreadPillDock side="bottom" start>
              <UnreadPill direction="down" testId="thread-jump-latest"
                label={<TypingFaces writers={typing.seats} directory={directory} />}
                accessibleLabel={jumpLatestAriaLabel(formatMessage, 0)}
                onClick={() => holdRef.current?.expectBottom()} />
            </UnreadPillDock>
          </div>
        )}
        </FindHighlightContext.Provider>
        </ThreadSurfaceRoot.Provider>
        </TimelineLiveRegionProvider>
      </div>

      {/* B11 — the half that was missing. Reading a thread and not being able
          to answer in it made 답글 a link to a transcript. Offered only where
          the surface is a conversation: the work session panel passes no
          `actions`, and its event log stays read-only. */}
      {actions && !readOnly && (
        <ThreadComposer
          workspaceId={workspaceId}
          channelId={channelId}
          rootId={root.id}
          directory={directory}
          channels={channels}
          onSent={onReplySent}
          followHint={followHint}
          rowsShown
          onOccupiedChange={setComposerOccupied}
        />
      )}
      {!find.isOpen && !(showFollow && follow.view.failed) && (
        <FloatingDay key={root.id} thread={repliesScrollRef} rootAt={root.createdAtMs} />
      )}
      </div>
    </aside>
  );
}

import { assistantOnRail } from "@/features/agents/railSpeaks";
import { isProjectNews, type ProjectNews } from "@momo/core/features/projects/news";
import { ProjectNewsCard } from "./ProjectNewsCard";
import { FloatingDay } from "./FloatingDay";
import { useTypingTail, type TypingItem } from "./useTypingTail";
import { TypingAnnouncement, TypingFaces, TypingSlot } from "./TypingSlot";
import { agentCardModel } from "@momo/core/features/timeline/agentCardModel";
import { settledApprovalFor, useSettledApprovalsVersion } from "./settledApprovals";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { Virtuoso, type SizeFunction, type VirtuosoHandle } from "react-virtuoso";

/**
 * 타임라인 꼬리 행 (#2944 GC-3, brief §3.2 · Q1).
 *
 * 채팅의 로컬 연결 카드처럼 **메시지가 아닌** 것이 타임라인 맨 아래(컴포저 바로
 * 위)에 붙는 자리다. 목록 데이터(`items`)에 들어가지 않으므로 seq·안읽음·폴딩을
 * 건드리지 않고, virtuoso의 Footer라 스크롤과 함께 움직이며 새 메시지가 와도 늘
 * 가장 아래에 남는다. `components`는 모듈 상수여야 한다(바뀌면 virtuoso가 목록을
 * 다시 세운다), 그래서 내용은 컨텍스트로 건넨다.
 */
const TimelineTailContext = createContext<ReactNode>(null);

/** 떠 있는 머리 높이만큼 비운 칸(`talkInsets.ts`). 맨 위까지 올리면 첫 줄이 머리 아래에 선다. */
function TimelineHeadSpace() {
  return <div className="talk-head-space" data-talk-space="" aria-hidden="true" />;
}

function TimelineTail() {
  const tail = useContext(TimelineTailContext);
  return (
    <>
      {tail === null || tail === undefined || tail === false ? null : <div data-testid="timeline-tail">{tail}</div>}
      <div className="talk-foot-space" data-talk-space="" aria-hidden="true" />
    </>
  );
}

const TIMELINE_COMPONENTS = { Header: TimelineHeadSpace, Footer: TimelineTail };

/**
 * 줄 높이를 **소수 그대로** 잰다 (#5681). 가상 목록의 기본 잣대는 `Math.round(getBoundingClientRect().height)` 인데, 본문 줄 높이가 24.375px
 * (15px × `leading-relaxed`) 라 줄은 거의 다 소수 높이다. 가상 목록은 반올림한 값(64)으로 위쪽 여백을 쌓고 실제 줄(64.375)과 어긋나, 바닥에
 * 붙은 목록이 한 줄 자라 맨 위 줄이 그려진 줄에서 빠지는 프레임에 위쪽 보정(`scrollBy({ top: -1 })`)을 한 번 더 한다 — scrollTop 이 정수인 WebKit 에서
 * 그 1px 이 마지막 줄을 움직인다(반응을 더하거나 뺄 때 1.63 · 2px).
 */
const measureItem: SizeFunction = (el, field) => el.getBoundingClientRect()[field === "offsetHeight" ? "height" : "width"];
import {
  type AgentRunProgress,
  type Channel,
  type Message,
  type RosterMember,
} from "@momo/core/lib/api";
import { prefersReducedMotion } from "@/app/sidebarPane";
import type { Directory } from "@/features/workspace/useWorkspace";
import type { DmGroupFacts } from "@momo/core/features/workspace/directory";
import type { OpenWorkSession } from "@/features/work/openWorkSession";
import { cn } from "@/design/lib/cn";
import { Skeleton } from "@/features/common/States";
import {
  buildTimelineItems,
  dayKey,
  type EchoPins,
  type PendingMessage,
  type RecoveryMarker,
  type TimelineItem,
} from "@momo/core/features/timeline/model";
import {
  CHANNEL_INTRO_ITEM,
  buildChannelIntro,
  shouldShowChannelIntro,
  type ChannelIntroItem,
} from "./channelIntro";
import { ChannelIntroBlock } from "./ChannelIntroBlock";
import type { WelcomeKickoffPhase } from "@/features/welcome/welcomeKickoff";
import {
  foldDeletedRuns,
  type DeletedFoldFields,
} from "@momo/core/features/timeline/deletedFold";
import { foldHiddenRuns, type HiddenRunFields } from "@momo/core/features/moderation/hiddenRuns";
import { useHidden, useHiddenVerdict, useReveal } from "@/features/moderation/hiddenContext";
import { HideAgain } from "@/features/moderation/hiddenParts";
import { useShownRollup } from "@/features/moderation/useShownRollup";
import { isStreamRunEnded } from "@momo/core/features/timeline/streamStop";
import { groupRepliesByRoot, liveThreadRollup } from "@momo/core/features/timeline/threadSummary";
import { mainFlowMessages } from "@momo/core/features/timeline/threadHome";
import { messageAboveIds } from "@momo/core/features/timeline/quote";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useEndedRuns } from "@/features/agents/endedRuns";
import { useChannelRuns } from "@/features/agents/agentRunProgressStore";
import { runsByTriggerMessage } from "@momo/core/features/agents/runStatusLine";
import { presentableRows } from "@momo/core/features/timeline/toolCallSettle";
import { answeredRuns, NO_ANSWERS, runStatusForMessage } from "./runStatus";
import { useStandingRequestCards } from "@/features/agents/requestCardStore";

import {
  DayDivider,
  TypingRow,
  MessageRow,
  RecoveryDivider,
  UnreadDivider,
  type MessageRowActions,
  type MessageRowRemindRequest,
} from "./MessageRow";
import type { HostSignalHandlers, SignalRowHandlers } from "./SignalMessageParts";
import { lookupMessageSignalState, type SignalStateSnapshot } from "@momo/core/features/timeline/signal";
import { useOptionalSession, useSession } from "@/app/session";
import { useVisibleOriginRefs } from "./OriginRefLine";
import { RemindDialog } from "@/features/reminders/LazyRemindDialog";
import { useReminderMutations } from "@/features/reminders/useReminders";
import { reminderFailureKey } from "@momo/core/features/reminders/model";
import { TimelineLiveRegionProvider } from "./timelineLiveRegion";
import { PendingRow } from "./PendingRow";
import { bubbleViews, type MessageLayout } from "./bubbleRows";
import { memberFor } from "@/features/workspace/useWorkspace";
import { stackedFailedIds } from "./sendMark";
import { isFailedRow, type SendFailureKind } from "@momo/core/features/connection/sendFailure";
import type { SendEntry } from "@momo/core/features/connection/sendQueue";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import type { ConnectionCause } from "@momo/core/features/connection/model";
import { LoadFailureBox, LoadFailureLine } from "@/features/common/LoadFailureBox";
import { agentCallAbove, foldAgentCalls, type AgentCall } from "@momo/core/features/timeline/agentCall";
import { AgentCallLine } from "./AgentCallLine";
import { SystemLine } from "./SystemLine";
import { HuddleRecordRow } from "@/features/huddles/HuddleRecordRow";
import { huddleRecordOf } from "@momo/core/features/huddles/huddleModel";
import { hostedSeatRequestCard } from "@momo/core/features/hostedAgents/seatRequestCard";
import { SeatRequestCard } from "@/features/hostedAgents/SeatRequestCard";
import {
  dedupeChannelNoticeTimelineItems,
  isSystemLineMessage,
  startGroupAfterSystemLine,
  systemLinesBeside,
} from "./systemLineRows";
import { holdScrollPosition, virtualListHold, type ScrollHold } from "./scrollHold";
import { centreOffset, readTalkInsets, talkSpaces } from "./talkInsets";
import { PLACED_ATTRIBUTE, revealWhenPlaced, type EntryReveal } from "./entryReveal";
import { JUMP_LATEST_SHOW_DELAY_MS } from "@/design/motion";
import { usePrefersReducedMotion } from "@/design/hooks/usePrefersReducedMotion";
import { timeLabel } from "./timeLabel";
import { AGENT_STATUS_EYE } from "@momo/core/features/timeline/reactionMotion";
import { chipsFor, type ReactionMap } from "@momo/core/features/timeline/reactions";
import { isPinned, type PinMap } from "@momo/core/features/timeline/pins";
import {
  unfurlsFor,
  type UnfurlMap,
} from "@momo/core/features/timeline/unfurl";
import {
  AT_BOTTOM_SLACK_PX,
  countNewerThan,
  countUnreadJump,
  dataIndexFromVirtuoso,
  firstUnreadMessageSeq,
  hasFreshSelfSend,
  reconcileDividerRelation,
  dividerCoveredFromAbove,
  relationFromIntersection,
  shouldLatchUnreadJump,
  shouldShowJumpUnread,
  timelineScrollBehavior,
  unreadDividerIndexOf,
  newestSeqOf,
  type DividerSight,
  type DividerViewportRelation,
} from "./navigation";
import { scheduleFocusRowStationBySeq } from "./rowFocus";
import {
  UnreadPill,
  UnreadPillDock,
  jumpLatestAriaLabel,
  jumpLatestLabel,
  jumpUnreadAriaLabel,
  jumpUnreadLabel,
  useUnreadPillPresence,
} from "./UnreadPill";

// =============================================================================
// Timeline (R-1 §3). Virtualised by react-virtuoso, ordered by seq only, with
// the derived render stream (day / unread / recovery markers) folded in by
// buildTimelineItems. The four states live here so the surface is never a bare
// blank area; offline is one banner above, owned by the shell.
// =============================================================================

// ---- virtualisation contract (R-1 §3: "firstItemIndex 조정으로 스크롤 점프 없이
// prepend") -------------------------------------------------------------------
//
// react-virtuoso only holds the row under the reader when `firstItemIndex`
// DECREASES by exactly the number of items inserted at the head, in the SAME
// commit that hands it the longer `data` array. Without that it treats the
// prepend as new content and the viewport jumps forward by a page.
//
// The shift cannot be "page size": `items` is the derived stream, so a 50
// message page can insert 51 items (a day separator moves in with it). So the
// shift is measured against the anchor row itself, the oldest message that was
// already on screen, by how far it moved.
const START_INDEX = 1_000_000;
/** 맨 위 닿음 확인을 미루는 시간(#5662). 가상 목록의 `startReached` 조절(200ms)과 같아 진입 수렴의 첫 몇 프레임을 맨 위로 읽지 않는다. */
const TOP_REACH_SETTLE_MS = 200;
/** 어느 글로 보낸 뒤 옛 쪽을 읽지 않는 시간. 목록이 줄이 바뀔 때 다시 가는 창(150ms)보다 길다. */
const JUMP_QUIET_MS = 250;
/** 부드럽게 갈 때는 멎은 뒤에 다시 간다. 목록이 그 이동을 붙드는 끝(1,200ms)보다 길다. */
const SMOOTH_JUMP_QUIET_MS = 1_300;

/** 답글이 없는 루트가 부르는 빈 배열 — 렌더마다 새 배열을 만들지 않는다. */
const NO_REPLIES: readonly Message[] = [];
const NO_MESSAGES: Message[] = [];

/**
 * 이 목록이 그리는 항목. 코어 스트림에 삭제 접기의 두 필드가 얹힌 것이다
 * (`deletedFold.ts`) — 접기는 그리는 순간에만 일어나고 메시지 배열도 seq도
 * 커서도 그것을 모른다.
 */
type FoldedItem =
  | (TimelineItem & DeletedFoldFields & HiddenRunFields)
  | (ChannelIntroItem & { hidden?: undefined });

/** Oldest message currently in the stream, with its position. */
function anchorOf(
  items: FoldedItem[]
): { seq: number; index: number } | null {
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.kind === "message") return { seq: item.message.seq, index: i };
  }
  return null;
}

/** 목록 첨자 `start..end` 에 든 메시지 줄의 seq 범위(#5885). 메시지 줄이 없으면 `null`. */
function seqRangeOf(
  items: FoldedItem[],
  start: number,
  end: number
): { firstSeq: number; lastSeq: number } | null {
  let firstSeq: number | null = null;
  let lastSeq: number | null = null;
  for (let i = Math.max(0, start); i <= Math.min(end, items.length - 1); i++) {
    const item = items[i];
    if (item.kind !== "message") continue;
    const seq = item.message.seq;
    if (firstSeq === null || seq < firstSeq) firstSeq = seq;
    if (lastSeq === null || seq > lastSeq) lastSeq = seq;
  }
  return firstSeq === null || lastSeq === null ? null : { firstSeq, lastSeq };
}

/** 겹쳐 둔 가린 글이면 그 글을 대신해 서 있는 자리다(`moderation/hiddenRuns.ts`). */
function indexOfSeq(items: FoldedItem[], seq: number): number {
  return items.findIndex(
    (item) => item.kind === "message" && (item.message.seq === seq || (item.hidden?.open === false && item.hidden.seqs.includes(seq)))
  );
}

/**
 * 이 목록에게 **한 줄을 존재하게 하라**고 시키는 손잡이 (리뷰 B1, #1193).
 *
 * ## 왜 DOM 워처만으로는 안 되는가 (실측)
 *
 * `inbox/anchor.watchForRow` 는 `document.querySelector` 를 폴링한다. 그 계약은
 * 「행은 곧 마운트된다」에 기대는데, 가상 목록에서 그 말은 **창 안에 있을 때만**
 * 참이다. 리뷰가 잰 표: 20·30줄 방에서는 찾았고 45줄부터는 창이 36줄로 잘려
 * 목표가 DOM 에 아예 없었다. 그러면 화면은 「위로 올려 이전 대화를 더
 * 불러오세요」라고 말하는데 그 메시지는 **이미 로드돼 있다**. 작업 세션의 발원
 * 메시지는 정의상 그 스레드에서 가장 오래된 줄이라, 이것은 가장자리가 아니라
 * 이 컨트롤의 상시 경로였다.
 *
 * 폰에는 이 결함이 없다 — 그쪽 `Timeline` 은 **데이터 배열**에서 찾아
 * (`items.findIndex`) 리스트에 스크롤을 명령한다. 그래서 이 손잡이는 새 기계가
 * 아니라 이미 있던 계약의 웹 쪽 짝이다.
 *
 * ## 답이 두 갈래인 것이 이 손잡이의 값이다
 *
 * `false` 는 「이 목록이 그것을 들고 있지 않다」이고, **그때만** 「더
 * 불러오세요」가 참이다. `true` 는 「들고 있고, 지금 그리로 옮겨 놓았다」다.
 * 워처는 그 뒤에 마운트된 행을 찾아 표식을 건다 — 두 층이 각자 아는 것만 한다.
 */
export interface TimelineJump {
  bringIntoView(target: { messageId?: string; seq?: number }): boolean;
}

/**
 * 목록에서 이 메시지의 자리. 자기 행이 먼저이고, 없으면 **그것을 대신해 서 있는
 * 행**(연속 묘비 접기)이다 — `watchForMessageId` 가 선택자 둘을 그 순서로 보는
 * 것과 같은 규칙이고, 근거도 그쪽 주석에 있다.
 */
function indexOfMessageId(items: FoldedItem[], messageId: string): number {
  const wanted = messageId.toLowerCase();
  const own = items.findIndex(
    (item) => item.kind === "message" && item.message.id.toLowerCase() === wanted
  );
  if (own >= 0) return own;
  return items.findIndex(
    (item) =>
      item.kind === "message" &&
      (item.deletedFoldedIds ?? []).some((id) => id.toLowerCase() === wanted)
  );
}

/** 메시지 하나를 가리킨다. 둘 다 있으면 id 가 먼저다. */
export interface EntryAnchor {
  messageId?: string;
  seq?: number;
}

function indexOfAnchor(items: FoldedItem[], target: EntryAnchor): number {
  if (target.messageId !== undefined) return indexOfMessageId(items, target.messageId);
  return target.seq !== undefined ? indexOfSeq(items, target.seq) : -1;
}

/** 내 답을 기다리는 부름(#8126)이 다른 글에 밀려 올라가 있으면 그 줄로 들어간다. */
function askingAnchor(items: FoldedItem[], calls: ReadonlyMap<string, AgentCall>, viewerId: string | undefined): EntryAnchor | null {
  const above = agentCallAbove(items, calls, viewerId, Date.now());
  return above === undefined ? null : { messageId: above.id };
}

interface AnchorState {
  /** Identity of the stream this index was computed for. */
  items: FoldedItem[];
  firstItemIndex: number;
  /** Bumped when the stream is replaced, to remount instead of shifting. */
  epoch: number;
}

// ---- 항법 (U4-j · 진단 M-9 · BF-A2) -----------------------------------------
//
// 진단이 실측한 것: `ref`는 선언되고 전달만 될 뿐 **한 번도 역참조되지 않았다**.
// 위로 올라가 읽다가 현재로 돌아오려면 손으로 끝까지 밀어야 했다.
//
// 아래 필은 **한 컨트롤의 두 문장**이다. 자리도 같고 하는 일도 같다 (맨 아래로
// 간다). 다른 것은 그 사이에 새 메시지가 왔는가뿐이고, 그것을 아는 사람에게 두
// 개의 버튼을 세우면 같은 자리에서 두 번 고르게 만드는 일이 된다.
//
// 위 필은 다른 목적지다: 읽음 구분선(가장 오래된 안읽음). 오래 비운 뒤 바닥에
// 떨어진 사람에게 그 줄로 되돌아가는 문이다. 아래 필과 동시에 떠도 역할이
// 갈라진다 (위=과거, 아래=최신).
//
// `followOutput`와의 계약: 바닥에 있으면 virtuoso가 스스로 따라가므로
// 아래 컨트롤은 아예 뜨지 않는다. 같은 틱 대량 추가는 배치 *전* 바닥 여부를
// 쓴다 — virtuoso가 append 중에 잠깐 "바닥이 아님"을 보고해도 따라간다.
// 읽던 중(바닥이 아닌 상태)에는 화면이
// **움직이지 않아야** 하고 — 읽던 줄이 밀려나는 것은 새 메시지가 저지를 수 있는
// 가장 나쁜 일이다 — 대신 아래에 몇 개가 쌓였는지를 이 줄이 말한다. 그 산수는
// 조용히 틀릴 수 있어서 따로 산다: `navigation.ts`.

export function Timeline({
  messages: received,
  typingChannelId = received[0]?.channelId ?? null,
  directory,
  status: loadStatus,
  channelKind,
  projectNews,
  channelArchived,
  messageLayout = "bubble",
  viewingThreadId,
  peer,
  introFace = peer,
  peerOnlyMine = false,
  peerSilent = false,
  dmGroup,
  answersInTalk = false,
  agentSide = false,
  onReadingUp,
  lastReadSeq,
  unreadCount,
  recoveryMarkers,
  pending,
  echoPins,
  serverOffsetMs,
  actions,
  reactions: receivedReactions,
  pins,
  unfurls,
  onStartReached,
  olderFailed = false,
  onRetryOlder,
  onRetry,
  onOpenThread,
  onQuoteMessage,
  onJumpToMessage,
  jumpHandleRef,
  entryAnchor = null,
  onOpenWorkSession,
  onResend,
  onResendPending,
  onDiscardPending,
  failureKinds,
  onResendAllPending,
  sendEntries,
  onPencilPending,
  pencilBlocked = false,
  onDiscardAllPending,
  discardablePendingCount,
  loadCause = null,
  onAddMember,
  canConnectAgent = false,
  onConnectAgent,
  onStartWriting,
  isPlayEntrance,
  onEntranceConsumed,
  capUnmountedArrivals,
  welcomePhase = "hidden",
  welcomeHoldWriteAction = false,
  tail = null,
  reachedStart = false,
  canAddMember = false,
  channelName,
  channelTopic,
  isChannelActiveMember,
  canResolveOriginRefs,
  signalHandlers,
  signalStates,
  onVisibleSeqRange,
  channels,
}: {
  messages: Message[];
  typingChannelId?: string | null;
  directory: Directory;
  /**
   * 그려진 메시지 줄의 seq 범위(가장 옛 줄 · 가장 새 줄, 가상 목록의 여유분 포함)를 알린다(#5885). 재연결 뒤 다시 읽기가 이 구간을 읽는다.
   * 메시지 줄이 없으면 `null`.
   */
  onVisibleSeqRange?: (range: { firstSeq: number; lastSeq: number } | null) => void;
  status: "loading" | "ready" | "error";
  /** Decides what "empty" means here: a channel gains members, a DM cannot. */
  channelKind?: Channel["kind"];
  projectNews?: ProjectNews;
  channelArchived?: boolean;
  /** 글의 배치(ADR-0189 증보 8 D-2 · D-3b): 말풍선이 기본이고, 개인 설정의 줄 보기(`appearance.bubble.layout = "row"`)면 줄 꼴이다. */
  messageLayout?: MessageLayout;
  /**
   * 지금 이 화면이 **보고 있는** 스레드의 루트 id — 스레드 패널이 열려 있고 창이 앞일 때만 준다(아니면 `null`/생략). 그 루트의 요약
   * 줄은 남의 새 답글에도 안 읽은 수를 0으로 읽는다: 사람이 그 답글들을 지금 읽고 있고, 읽음 신호(`PUT …/read`)가 왕복하는 동안
   * 칩이 깜빡 +1 되지 않게 한다(코어 `liveThreadRollup`의 `viewing`, #5032). 패널이 읽음 신호를 보내는 조건과 같은 값이어야 한다
   * (`useDocumentForeground`).
   */
  viewingThreadId?: string | null;
  /** Visible channel / DM name. The intro titles itself from this. */
  channelName?: string;
  /** Channel topic, quoted as the intro body when present. */
  channelTopic?: string;
  /** Host-verified active membership in this channel (ADR-0235 D3, #7468). */
  isChannelActiveMember?: boolean;
  /** Host-verified active participation in the current conversation (channels and DMs) for origin-ref resolution (ADR-0226 D5, #7841). */
  canResolveOriginRefs?: boolean;
  /** Optional host-verified signal control/raw callbacks (closed when absent, ADR-0235 D5). */
  signalHandlers?: HostSignalHandlers;
  /** Optional external server `signal_state` snapshots keyed by signalId or messageId (ADR-0235 D1). */
  signalStates?: ReadonlyMap<string, SignalStateSnapshot>;
  /** 서버가 내준 채널 목록(보관 채널·DM 포함, ADR-0226 D5·D7 #7841). */
  channels?: readonly Channel[];
  /**
   * Older history is exhausted. The intro is a leading row only at the start
   * of the channel, never mid-window while a previous page is still loading.
   */
  reachedStart?: boolean;
  /** Owner/admin (same helper as channel create). Hidden for everyone else. */
  canAddMember?: boolean;
  /** The other participant, for a DM. */
  peer?: RosterMember | null;
  /** 소개에 서는 얼굴. 에이전트가 함께 있는 대화는 `peer`가 없고 얼굴은 그 사람이다(#8126). 비우면 `peer`다. */
  introFace?: RosterMember | null;
  /** 상대가 내 개인 에이전트다(#8124). 소개 문구가 「나만 부를 수 있어요」를 말한다. */
  peerOnlyMine?: boolean;
  /** 상대 에이전트가 이 대화에는 답하지 않는가(`useDmDeliveryHint`). */
  peerSilent?: boolean;
  /** 셋 이상 DM의 참여자 사실(ADR-0217). 소개 문구가 「둘만 봅니다」라 말하지 않게 한다. 1:1이면 비운다. */
  dmGroup?: DmGroupFacts | null;
  /** 에이전트의 답이 대화에 바로 서는 곳이다(코어 `dmAnswersInTalk`, #8097). 입력칸 위 줄(`ComposerActivityRail`의 `alone`)도 같은 값을 받아야 한다. */
  answersInTalk?: boolean;
  agentSide?: boolean;
  onReadingUp?: (reading: boolean) => void;
  lastReadSeq?: number | null;
  unreadCount?: number;
  recoveryMarkers?: RecoveryMarker[];
  /** Local echoes awaiting their seq; folded in at the tail (M10). */
  pending?: PendingMessage[];
  /**
   * #5624 — 에코였던 확정본이 이 화면에서 이어 쓰는 에코의 시각(`useTimeline`의 `echoPins`). 있으면 에코가 확정본으로 바뀌어도
   * 머리/이어짐이 그대로다. 없는 표면(작업 기록 등)은 서버 시각으로 묶는다.
   */
  echoPins?: EchoPins;
  /** #5624 — 서버 시계와 이 기기 시계의 차이(ms, `useTimeline`의 `serverOffsetMs`). 에코의 묶음과 시각 글자가 쓴다. */
  serverOffsetMs?: number;
  /**
   * B11 — what a row may do to its message. Omitted where the surface is a
   * transcript rather than a conversation (the work session event log), and the
   * rows there then render exactly as before.
   *
   * `chips` is filled per row from `reactions` below, so the caller hands over
   * the map once instead of deriving a list for every message in the channel.
   */
  actions?: Omit<MessageRowActions, "chips" | "pinned">;
  reactions?: ReactionMap;
  /**
   * 이슈 #1112 — the channel's pins, handed over once. `pinned` is derived per
   * row here for the same reason `chips` is: a row that held the whole map
   * would re-render every time anything anywhere in the channel was pinned.
   */
  pins?: PinMap;
  /** ADR-0170 server projection, keyed by case-folded message id. */
  unfurls?: UnfurlMap;
  onStartReached?: () => void;
  /** 마지막 옛 쪽 읽기가 실패했다(#5662). 목록 위에 한 줄과 「다시 시도」를 건다. */
  olderFailed?: boolean;
  /** 그 줄의 「다시 시도」. */
  onRetryOlder?: () => void;
  onRetry?: () => void;
  onOpenThread?: (message: Message) => void;
  /** ADR-0148 - pin a row to the composer as a quote. */
  onQuoteMessage?: (message: Message) => void;
  /** Jump to a quoted original (the channel surface's existing anchor watcher). */
  onJumpToMessage?: (messageId: string, seq: number | null) => void;
  /**
   * 채널 표면이 「이 줄을 존재하게 하라」고 부를 손잡이 (리뷰 B1). 목록만 아는
   * 것을 목록에게 묻는다 — 무엇이 로드돼 있고 그중 무엇이 지금 창 밖인지.
   */
  jumpHandleRef?: MutableRefObject<TimelineJump | null>;
  /** 이 대화에 들어온 까닭인 글(메시지 링크 · 검색 결과 · 알림, #8183). 첫 쪽에 있으면 바닥이 아니라 처음부터 그 글로 들어간다. */
  entryAnchor?: EntryAnchor | null;
  onOpenWorkSession?: OpenWorkSession;
  onResend?: (message: Message) => Promise<void> | void;
  onResendPending?: (clientMsgId: string) => Promise<void> | void;
  /** 보내지 못한 echo 행을 이 기기에서 지운다(#5210). 없으면 행이 X 를 그리지 않는다. */
  onDiscardPending?: (clientMsgId: string) => void;
  /** 실패한 행마다 원인 한 줄의 종류(#5221). 항목이 없으면 원인 없이 「전송 실패」만 말한다. */
  failureKinds?: ReadonlyMap<string, SendFailureKind>;
  /** 실패한 행이 둘 이상일 때 마지막 실패 행 아래 「모두 다시 보내기」가 부른다(#5221). 없으면 단추를 그리지 않는다. */
  onResendAllPending?: () => Promise<void> | void;
  /** 행마다 보내기 줄의 기록(#6852). 글 옆의 시계 · 점 · 실패 아이콘 · 연필이 읽는다. */
  sendEntries?: ReadonlyMap<string, SendEntry>;
  /** 거절된 글의 연필(#6852 W-7): 글 · 인용 · 첨부를 입력창으로 돌리고 줄을 지운다. 없으면 거절된 글도 다시 보내기 아이콘이다. */
  onPencilPending?: (clientMsgId: string) => void;
  /** 입력창에 쓰던 글이 있어 연필이 흐리게 막힌다(W-7 ②). */
  pencilBlocked?: boolean;
  /** 알약의 「모두 지우기」(#6852 W-9 ②) — 확인은 행이 한 번 받는다. 없으면 단추를 그리지 않는다. */
  onDiscardAllPending?: () => void;
  /** 「모두 지우기」가 지금 지울 글의 수(#6920). 다른 창이 보내는 중인 글은 빠진다. 확인 창이 이 수를 말한다. */
  discardablePendingCount?: number;
  /** `status` 가 `error` 일 때 그 실패가 말하는 원인(#5221). 연결 쪽 원인이 아니면 `null`. */
  loadCause?: ConnectionCause | null;
  /**
   * 이 채널에 워크스페이스 멤버를 넣는다. 빈 채널의 보조 행동 (#1536). 이름이
   * 초대가 아니라 추가인 이유는 코어 라벨 상수의 머리말 (#1573): 이 손잡이가
   * 여는 것은 「멤버 추가」 다이얼로그이고, 초대는 워크스페이스의 낱말이다.
   */
  onAddMember?: () => void;
  /**
   * 에이전트가 한 명도 없는 워크스페이스의 관리자에게만 true(#3697). 빈 채널에
   * 「에이전트 연결」을 세운다. 누르면 AI 연결 화면(재진입)이 열린다.
   */
  canConnectAgent?: boolean;
  onConnectAgent?: () => void;
  /**
   * Put the caret in the composer. 빈 채널·빈 DM 양쪽의 **첫** 행동이다 —
   * 두 표면이 다른 이유로 비어 있어도 다음에 하는 일은 같다 (#1536).
   */
  onStartWriting?: () => void;
  /**
   * ADR-0179 D3. Live-arrival ids that have not yet mounted. The hook owns
   * the set; this surface only reads it at render.
   */
  isPlayEntrance?: (messageId: string) => boolean;
  onEntranceConsumed?: (messageId: string) => void;
  /**
   * Sweep grants whose rows were never offered a mount (reader scrolled
   * up). Live batches use at-bottom captured before the batch is applied
   * so a transient during append is not a scroll-up.
   */
  capUnmountedArrivals?: () => void;
  /**
   * Welcome kickoff phase. The band itself lives above the composer (#2817,
   * `WelcomeKickoffStage` in ChatShell); the list only reads the phase to keep
   * the empty-channel write CTA down while the band speaks.
   */
  welcomePhase?: WelcomeKickoffPhase;
  /** Hide the empty-channel write CTA while the band is up or the mount is pending. */
  welcomeHoldWriteAction?: boolean;
  /** 타임라인 꼬리 행(메시지가 아닌 로컬 카드, #2944). */
  tail?: ReactNode;
}) {
  const ref = useRef<VirtuosoHandle>(null);
  const calm = agentSide && messageLayout === "bubble";
  const reactions = useMemo(() => {
    if (!calm || !peer || !receivedReactions) return receivedReactions;
    // 부른 사람의 👀와 다른 반응은 남긴다. 묶음 간격과 반응 알약이 같은 지도를 읽는다.
    const peerId = peer.id.toLowerCase();
    const shown = { ...receivedReactions };
    for (const [id, bucket] of Object.entries(receivedReactions)) {
      const eyes = bucket[AGENT_STATUS_EYE];
      if (!eyes?.includes(peerId)) continue;
      const others = eyes.filter(member => member !== peerId);
      const next = { ...bucket };
      if (others.length) next[AGENT_STATUS_EYE] = others;
      else delete next[AGENT_STATUS_EYE];
      shown[id] = next;
    }
    return shown;
  }, [calm, peer, receivedReactions]);

  // ADR-0148 - 라이브로 도착한 인용 답글의 원본을 화면에 이미 있는 행에서 푼다.
  //
  // Map을 한 번 만들고 행들이 공유한다: 행마다 `messages.find`를 돌면 화면에 50개
  // 행이 있을 때 조회가 2500번이 되고, 그 값은 스크롤마다 다시 계산된다. 키는
  // 소문자 id다 - 와이어가 대소문자를 섞어 보낸다(Swift `uuidString`은 대문자,
  // 페이지 행은 소문자).
  // 신고한 글의 목록을 한 번도 못 읽은 기기는 답을 1초까지 기다렸다가 글을 그린다(ADR-0241 D5). 그동안은 글을 받지 않은 것으로 친다: 뼈대와 들어온
  // 자리 잡기가 첫 쪽을 기다릴 때와 같은 길로 돈다.
  const waiting = useHidden().book === null;
  const messages = waiting ? NO_MESSAGES : received;
  const status = waiting ? "loading" : loadStatus;
  const verdictOf = useHiddenVerdict();
  const reveal = useReveal(received[0]?.channelId ?? null);
  const byId = useMemo(() => {
    const index = new Map<string, Message>();
    for (const message of messages) index.set(message.id.toLowerCase(), message);
    return index;
  }, [messages]);
  const quoteLookup = useMemo(
    () => (messageId: string) => byId.get(messageId.toLowerCase()),
    [byId]
  );

  // 접기 판정이 `actions` 객체 전체가 아니라 이 문자열 하나에만 매달리게 한다:
  // 부모가 매 렌더 새 객체를 넘기므로(ChatShell의 인라인 리터럴) `actions`를
  // 의존성에 넣으면 스트림이 매 렌더 새로 만들어지고, 그 동일성은 이 목록의
  // 앵커 보정이 기대는 것이다.
  const myMemberIdForFold = actions?.myMemberId;
  // 본류에는 root 없는 메시지만 서요(ADR-0148 증보 2026-11-05 — 코어 `isMainFlowRow` 한 곳, 폰과 같은 규칙). 서버가 소속 root를 준 답글은 모두
  // 스레드에만 보여요: 옛날에 「대화에도 보내기」로 보낸 답글(서버 필드 `alsoInChannel`)도 본류의 행이나 한 줄 요약 없이 스레드에서만 읽혀요.
  // root 없는 카드는 그대로예요.
  const mainMessages = useMemo(() => mainFlowMessages(messages), [messages]);

  // 루트 아래 요약 줄(#5008): 서버가 페이지에서 준 요약은 읽은 때의 스냅샷이라, 그 뒤 실시간으로 온 답글의 수·얼굴·안 읽은 수는
  // 이 목록이 이미 든 답글(`messages`에는 답글 프레임도 들어 있다 — 본류에서만 `mainMessages`가 뺀다)로 그 위에 얹는다.
  // 규칙은 코어 `liveThreadRollup` 한 곳이다. 든 배열에서 파생하므로 되쏘기에도 같은 답이다.
  const repliesByRoot = useMemo(() => groupRepliesByRoot(messages), [messages]);
  // `viewing`은 그리는 쪽만 켠다(아래 행 렌더): 열린 스레드가 바뀌어도 이 함수의 동일성은 그대로여야 삭제 접기(`items`)의 스트림이
  // 다시 지어지지 않는다 — 접기가 묻는 것은 「요약이 있는가」뿐이고 그것은 `viewing`과 상관없다.
  const viewingKey = viewingThreadId == null ? null : viewingThreadId.toLowerCase();
  const shownRollup = useShownRollup(byId);
  const rollupFor = useCallback(
    (message: Message, viewing = false) => {
      const replies = repliesByRoot.get(message.id.toLowerCase()) ?? NO_REPLIES;
      return shownRollup(message, liveThreadRollup(message, replies, myMemberIdForFold, viewing), replies);
    },
    [repliesByRoot, myMemberIdForFold, shownRollup]
  );

  // 연달아 지워진 메시지는 한 줄로 접힌다 (감사 M-1). 폰이 먼저 고쳤고, 코어 승격과
  // 함께 실측한 결과 **웹도 같은 결함을 갖고 있었다**: 이 스트림은
  // `buildTimelineItems` 하나로 끝났고 그 안에 삭제 접기가 없다 — 연속 묘비 네 개는
  // 네 줄로 섰다(게이트 `gate-composer.mjs`의 `[deleted]` 절이 그 수를 인쇄한다).
  //
  // 접기가 아래 앵커 산수보다 **먼저** 도는 것이 load-bearing이다. `firstItemIndex`
  // 보정은 「머리에 삽입된 항목 수」를 세는데 그 수는 화면에 실제로 서는 항목의
  // 수여야 하고, 접기가 뒤에 오면 세는 배열과 그리는 배열이 달라진다.
  //
  // `factsFor`가 여기 있는 이유: 접지 않을 조건(답글·반응)은 **목록만 안다.**
  // 롤업은 메시지가 들고 있고, 반응은 이 컴포넌트가 받은 표에서 온다.
  const showIntro = shouldShowChannelIntro({
    status,
    reachedStart,
    messageCount: mainMessages.length,
  });
  // A local echo counts as content: it must appear under the intro the moment
  // it is sent, not after the server round trip, and it must not remount the
  // list (that remount was the empty-state layout shift).
  const empty =
    mainMessages.length === 0 && (pending === undefined || pending.length === 0);
  const showWelcome =
    welcomePhase === "stage" ||
    welcomePhase === "exiting" ||
    welcomePhase === "backstop";
  // 값(수)으로 의존한다: 부모가 렌더마다 새 객체를 줘도 소개 행이 다시 만들어지지 않는다.
  const groupCount = dmGroup?.count;
  const groupAgents = dmGroup?.agentCount;
  const formatMessage = useFormatMessage();
  const intro = useMemo(
    () =>
      buildChannelIntro({
        formatMessage,
        kind: channelKind,
        name: channelName ?? "",
        topic: channelTopic,
        peer: peer ?? null,
        peerOnlyMine,
        peerSilent,
        dmGroup:
          groupCount === undefined
            ? null
            : { count: groupCount, agentCount: groupAgents ?? 0 },
        canAddMember: Boolean(canAddMember) && channelKind !== "dm",
        canConnectAgent: Boolean(canConnectAgent) && channelKind !== "dm",
        empty,
        archived: channelArchived,
      }),
    [
      formatMessage,
      channelKind,
      channelName,
      channelTopic,
      peer,
      peerOnlyMine,
      peerSilent,
      groupCount,
      groupAgents,
      canAddMember,
      canConnectAgent,
      empty,
      channelArchived,
    ]
  );

  // 「모두 다시 보내기」는 실패한 행이 둘 이상일 때 **마지막** 실패 행 아래에 한 번만 선다(#5221). 알약은 실패한 줄 모두(N)를 말하고,
  // 다시 보내는 수(M)는 거절이 아닌 줄만이다(#6852 W-9 ③ — 거절된 글은 다시 보내도 같은 답이라 `resendAll`이 세우지 않는다).
  const failedPendingIds = useMemo(
    () => (pending ?? []).filter(isFailedRow).map((p) => p.clientMsgId),
    [pending]
  );
  const resendablePendingCount = useMemo(
    () => failedPendingIds.filter((id) => sendEntries?.get(id)?.stage !== "rejected").length,
    [failedPendingIds, sendEntries]
  );
  const { items, calls } = useMemo(() => {
    const folded = foldDeletedRuns(
      // 가린 글을 먼저 겹친다: 지워진 글도 신고했으면 이름 없이 가려져 있어야 한다.
      foldHiddenRuns(
        buildTimelineItems(presentableRows(mainMessages), {
          lastReadSeq,
          unreadCount,
          recoveryMarkers,
          pending,
          echoPins,
          serverOffsetMs,
        }),
        (item) => (item.kind === "message" ? item.message : null),
        verdictOf,
        reveal.isOpen
      ),
      (item) => ({
        hasRollup: rollupFor(item.message) !== null,
        hasReactions:
          chipsFor(reactions ?? {}, item.message.id, myMemberIdForFold)
            .length > 0,
      })
    );
    // 중단 시스템 줄(`SystemLine`) 바로 다음 행은 작성자가 같아도 새 묶음이다(#5079) — 이유는 `startGroupAfterSystemLine`.
    // 접기 뒤에 건다: 시스템 줄은 살아 있는 메시지라 묘비 접기가 줄을 건너 이어 접는 일이 없어서, 줄 바로 다음 행은 접기 앞뒤로 같은 행이다.
    // 비공개 알림 · 신호 설정 변경 서버 안내는 다시 읽어도 1줄만 남긴다(#7471).
    const deduped = dedupeChannelNoticeTimelineItems(folded);
    // 에이전트를 부르는 요청은 사람마다의 카드와 「들어왔어요」 줄을 한 줄로 접는다(#8126).
    const called = foldAgentCalls(deduped, directory, myMemberIdForFold);
    const grouped = startGroupAfterSystemLine(called.items);
    return { items: showIntro ? [CHANNEL_INTRO_ITEM, ...grouped] : grouped, calls: called.calls };
  }, [
    mainMessages,
    lastReadSeq,
    unreadCount,
    recoveryMarkers,
    pending,
    echoPins,
    serverOffsetMs,
    reactions,
    myMemberIdForFold,
    directory,
    rollupFor,
    showIntro,
    verdictOf,
    reveal,
  ]);

  // 같은 대화에 연달아 온 물음만 묶는다. 가상 목록 밖의 첫째도 포함하고, 결정 영수증이 오면 다음 줄을 편다.
  const [pickedAsk, setPickedAsk] = useState<string>();
  const receiptVersion = useSettledApprovalsVersion();
  const foldedAsks = useMemo(() => {
    void receiptVersion; // settledApprovalFor는 영수증 저장소의 현재 버전을 읽는다.
    const folded = new Set<string>();
    let first: string | undefined;
    for (const item of items) {
      if (item.kind !== "message" || item.hidden?.open === false || item.message.type !== "approval_request" ||
          calls.has(item.message.id.toLowerCase())) {
        first = undefined;
        continue;
      }
      const card = agentCardModel(item.message);
      if (card?.kind !== "approval" || !card.approvalId || card.isResumeOffer || card.action?.id.startsWith("expression.")) {
        first = undefined;
        continue;
      }
      if (card.status !== "pending" || settledApprovalFor(card.approvalId) ||
          (card.expiresAtMs !== undefined && card.expiresAtMs <= Date.now())) continue;
      if (!first) first = item.key;
      else if (pickedAsk === item.key) folded.add(first);
      else folded.add(item.key);
    }
    return folded;
  }, [items, calls, pickedAsk, receiptVersion]);

  // 각 메시지 바로 위에 **그려진** 메시지(#5357). 접기를 다 거친 `items` 에서 한 번 센다 — 메시지 배열에서 세면 화면이 가린 행과 접은 묘비를
  // 잘못 센다. 가상 목록의 인덱스에서 이웃을 읽지 않는 까닭은 `firstItemIndex` 가 앞에 쌓인 행에 따라 움직이기 때문이다. 에이전트의 답이 이 표의
  // 이웃을 가리키면 그 행은 인용을 그리지 않는다(코어 `isQuoteRedundant`, 폰과 같은 함수).
  const aboveIds = useMemo(() => messageAboveIds(items), [items]);
  const linesBeside = useMemo(() => systemLinesBeside(items), [items]);

  // #3824 — 내가 보낸 메시지 아래 상태 줄. 이 채널의 run을 여기서 한 번 구독하고, 행에는
  // 그 메시지가 일으킨 run만 내려 보낸다(같은 이유: 가상 리스트 전체 재렌더 방지).
  const timelineChannelId = messages[0]?.channelId ?? null;
  const everyRun = useChannelRuns(timelineChannelId);
  // 허락을 기다리는 부름의 실행은 가운데의 줄이 말한다: 부른 글 아래에 상태나 장을 또 세우지 않는다(#8126).
  const channelRuns = useMemo(() => {
    const held = new Set([...calls.values()].flatMap(({ runId }) => (runId === undefined ? [] : [runId.toLowerCase()])));
    return held.size === 0 ? everyRun : everyRun.filter((run) => !held.has(run.id.toLowerCase()));
  }, [everyRun, calls]);
  const runsByMessage = useMemo(() => runsByTriggerMessage(channelRuns), [channelRuns]);
  const runStatusFor = (message: Message): readonly AgentRunProgress[] | undefined =>
    runStatusForMessage({ message, myMemberId: myMemberIdForFold, directory, runsByMessage });
  // 부른 글 아래 한 장(#8075). 답이 대화에 바로 서는 곳(에이전트와의 1:1, 두 사람과 에이전트)은 입력칸 위 줄과 승인 카드가 제자리에 서는 작업실이라 장이 서지
  // 않는다. 그래도 스레드에 선 답(옛 서버 · 스레드 안에서 부른 일)은 부른 글 아래의 스레드 줄이 이어 준다: 장이 없으면 행이 그 줄을 그대로 그린다.
  const cardsHere = channelKind !== undefined && !answersInTalk;
  const answered = useMemo(() => (answersInTalk ? answeredRuns(messages, directory) : NO_ANSWERS), [answersInTalk, messages, directory]);
  // 사람들의 대화에 바로 선 답들. 스레드에 선 답은 여기 없다: 그 일의 끝은 부른 글 아래가 계속 말한다.
  const peopleTalk = answersInTalk && peer?.kind !== "agent";
  const saidHere = useMemo(() => (peopleTalk ? answeredRuns(messages.filter((message) => message.rootId == null), directory) : NO_ANSWERS), [peopleTalk, messages, directory]);
  const standingCards = useStandingRequestCards(channelRuns.filter(run => !assistantOnRail(run, directory)), cardsHere);

  // 가상 목록과 말풍선 배치만 마지막 칸을 본다. 읽음·접기·앞쪽 고정은 실제 글만 센다.
  const last = items.at(-1);
  const previous = last?.kind === "message" && !isSystemLineMessage(last.message) && !last.hidden
    ? last.message : undefined;
  const typing = useTypingTail(typingChannelId, myMemberIdForFold, directory, mainMessages, previous, timelineChannelId ?? typingChannelId);
  const displayItems = useMemo(() => {
    const first = typing.tail[0];
    if (!first) return items;
    // 어제 이후 처음 쓰는 글도 날짜를 미리 잡는다. 메아리가 이미 세운 날짜는 다시 넣지 않는다.
    const key = `day-${dayKey(first.createdAtMs)}`;
    if (items.some(item => item.key === key)) return [...items, ...typing.tail];
    const day = { kind: "day" as const, key, atMs: first.createdAtMs };
    return [...items, day, ...typing.tail];
  }, [items, typing.tail]);

  // 말풍선 꼴(ADR-0189 증보 8 D-2 · D-3b). DM과 채널 모두, 줄 보기를 고른 사람만 줄 꼴. 보이는 목록 전체를 한 번에 코어 판정에 넘기고 행은 열쇠로 찾는다.
  const timeBreaks = useMemo(() => {
    const gaps = new Set<string>();
    if (!calm) return gaps;
    let last: number | undefined;
    for (const item of displayItems) {
      if (item.kind === "day") last = undefined;
      if (item.kind !== "message" || isSystemLineMessage(item.message)) continue;
      const at = item.message.createdAtMs;
      if (last !== undefined && at - last >= 30 * 60_000) gaps.add(item.key);
      last = at;
    }
    return gaps;
  }, [calm, displayItems]);
  const bubbles = useMemo(() => {
    if (messageLayout === "row" || channelKind === undefined || !myMemberIdForFold) return null;
    return bubbleViews(displayItems, {
      viewerMemberId: myMemberIdForFold,
      conversation: channelKind !== "dm" ? "channel" : dmGroup ? "groupDm" : "dm",
      serverOffsetMs,
      authorKindOf: (message) => memberFor(directory, message.authorMemberId)?.kind,
      hasReactions: (message) => chipsFor(reactions ?? {}, message.id, myMemberIdForFold).length > 0,
      hasThreadRow: (message) => rollupFor(message) !== null,
      hasCard: (message) => runsByMessage.get(message.id.toLowerCase())?.some((run) => standingCards.has(run.id.toLowerCase())) ?? false,
    });
  }, [messageLayout, displayItems, channelKind, dmGroup, myMemberIdForFold, serverOffsetMs, directory, reactions, rollupFor, runsByMessage, standingCards]);
  // 말풍선 꼴이면 날짜 · 안 읽음 · 복구 · 시스템 줄도 말풍선과 같은 칸(판 전체)에 선다. 꺼지면 DOM이 그대로다.
  const inLane = (row: ReactNode) => (bubbles ? <div className="bubble-lane">{row}</div> : row);

  // ADR-0155 — 끝난 것을 **본** run 들. 여기서 한 번 구독하고 행에는 boolean 하나만
  // 내려 보낸다. 행마다 구독하면 아무 run 이나 끝날 때 화면의 모든 줄이 다시 그려지고,
  // 이 목록은 가상화되어 있어서 그 비용이 바로 스크롤로 나온다.
  const endedRuns = useEndedRuns();
  // Derived during render, not in an effect: virtuoso has to receive the new
  // `data` and the lowered `firstItemIndex` together or the correction lands a
  // frame late, which is exactly the jump it is meant to prevent. Keyed on the
  // `items` reference so a double render (StrictMode) cannot apply it twice.
  const anchorRef = useRef<AnchorState>({
    items: [],
    firstItemIndex: START_INDEX,
    epoch: 0,
  });
  // 들어온 까닭인 글(#8183). 첫 쪽이 붙는 그 렌더에서 한 번만 정한다: 받은 쪽에 있으면 처음부터 그 글로 가고 바닥을 따라가지 않는다. 없으면(더
  // 옛 글 · 지워짐) 지금 길 그대로 바닥이다.
  const entryTargetRef = useRef<EntryAnchor | null>(null);
  /** 어느 글로 가서 아직 바닥에 닿은 적이 없다: 새 글이 와도 따라가지 않는다. */
  const enteredAwayRef = useRef(false);
  // 목록에게 줄로 가라고 시키면 그 뒤 150ms 안에 줄이 바뀔 때마다 **시킬 때의 번호로** 다시 간다(4.18.11). 그 사이 옛 쪽이 앞에 붙으면 번호가
  // 밀려 엉뚱한 글에 선다(WebKit 실측 9번 중 3번). 그래서 이때까지는 옛 쪽을 읽지 않는다.
  const jumpQuietUntilRef = useRef(0);
  // 바닥에 닿아 따라가기를 다시 켤 때 그 값을 목록에 건넬 렌더를 부른다.
  const [, renderFollow] = useReducer((n: number) => n + 1, 0);
  const followAgain = useCallback(() => {
    if (!enteredAwayRef.current) return;
    enteredAwayRef.current = false;
    renderFollow();
  }, []);
  // 다른 글로 보냈다: 들어온 직후면 목록이 줄이 자랐다며 바닥으로 데려가지 않게 따라가기를 끈다. 옮긴 뒤에도 바닥이면(가장 새 글 가까이로 감) 도로 켠다.
  const leaveTimerRef = useRef(0);
  const leaveBottom = useCallback((quietMs: number = JUMP_QUIET_MS) => {
    if (!enteredAwayRef.current) {
      enteredAwayRef.current = true;
      renderFollow();
    }
    window.clearTimeout(leaveTimerRef.current);
    leaveTimerRef.current = window.setTimeout(() => {
      const scroller = scrollerElRef.current;
      if (scroller && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= AT_BOTTOM_SLACK_PX) followAgain();
    }, quietMs);
  }, [followAgain]);
  useEffect(() => () => window.clearTimeout(leaveTimerRef.current), []);
  const usedEntryRef = useRef<string | null>(null);
  // 상태(`scrollerEl`)는 다음 렌더에야 보인다. 그 사이에 온 맨 위 닿음이 상자를 모른다고 문을 건너뛰지 않게 손잡이에는 바로 적는다(#8183).
  const scrollerElRef = useRef<HTMLElement | null>(null);
  const entryKey = entryAnchor ? `${entryAnchor.messageId ?? ""}|${entryAnchor.seq ?? ""}` : null;
  if (entryKey === null) usedEntryRef.current = null;
  if (anchorRef.current.items !== items) {
    const previous = anchorRef.current;
    const anchor = anchorOf(previous.items);
    const moved = anchor === null ? -1 : indexOfSeq(items, anchor.seq);
    if (anchor === null) {
      // Nothing was on screen to hold (first fill, or an empty channel).
      anchorRef.current = { ...previous, items };
    } else if (moved < 0) {
      // The stream was replaced (channel switch / reload). A RISING
      // firstItemIndex means "rows fell off the head" to virtuoso, so remount
      // instead and start the next channel from a clean index.
      anchorRef.current = {
        items,
        firstItemIndex: START_INDEX,
        epoch: previous.epoch + 1,
      };
    } else {
      const prepended = Math.max(0, moved - anchor.index);
      anchorRef.current = {
        items,
        firstItemIndex: previous.firstItemIndex - prepended,
        epoch: previous.epoch,
      };
    }
    if (moved < 0 && anchorOf(items) !== null) {
      const linked = entryAnchor && usedEntryRef.current !== entryKey && indexOfAnchor(items, entryAnchor) >= 0 ? entryAnchor : null;
      const wanted = linked ?? (entryAnchor === null ? askingAnchor(items, calls, myMemberIdForFold) : null);
      usedEntryRef.current = entryKey;
      enteredAwayRef.current = wanted !== null;
      // 앞 대화의 목록을 그대로 물려받으면(빈 대화 뒤 첫 쪽이 한 프레임 안에 옴) 상자가 그대로라 `entryReveal` 이 새로 서지 않는다: 옮기는 것은
      // 부르는 쪽(`bringIntoView`)이 한다. 여기서 갈 글을 적어 두면 걷을 손이 없어 그 대화 내내 「들어가는 중」으로 남는다.
      const inherited = anchorRef.current.epoch === previous.epoch && scrollerElRef.current !== null;
      entryTargetRef.current = inherited ? null : wanted;
    }
  }
  const { firstItemIndex, epoch } = anchorRef.current;

  // 바닥이 아닌 곳으로 간다(메시지로 이동 · 안 읽은 곳으로 이동): 진입 첫 그림을 기다리지 않고 지금 그리고(#5678 — 메시지 링크로 들어온
  // 대화), 진입이 목록을 바닥으로 데려가지 않게 한다(#8183). 새 스크롤 상자를 아직 못 받았으면 이 대화(`epoch`)의 뜻으로 적어 두고, 상자가
  // 오면 그때 지킨다.
  const epochRef = useRef(epoch);
  epochRef.current = epoch;
  const revealRef = useRef<EntryReveal | null>(null);
  const elsewhereEpochRef = useRef<number | null>(null);
  const revealElsewhere = useCallback(() => {
    elsewhereEpochRef.current = epochRef.current;
    revealRef.current?.reveal("jump");
  }, []);

  // ---- 「이 줄을 존재하게 하라」 (리뷰 B1) -----------------------------------
  //
  // 손잡이는 **렌더 시점의** 목록을 봐야 하므로 거울을 하나 둔다. 클로저로 잡으면
  // 채널을 옮긴 직후 옛 배열을 뒤지게 되고, 그 답은 「없다」라서 화면은 로드된
  // 줄을 두고 「더 불러오세요」라고 말한다 — 이 수리가 없애려는 그 문장이다.
  const itemsRef = useRef<FoldedItem[]>(items);
  itemsRef.current = items;
  useEffect(() => {
    if (jumpHandleRef === undefined) return undefined;
    jumpHandleRef.current = {
      bringIntoView: (target) => {
        const list = itemsRef.current;
        const index = indexOfAnchor(list, target);
        if (index < 0) return false;
        // 들어가며 이미 그 글로 가는 중이다: 두 손이 다투지 않게 맡긴다.
        const entering = entryTargetRef.current;
        if (entering !== null && indexOfAnchor(list, entering) === index) return true;
        // `firstItemIndex` 를 더하지 않는다 (실측 — react-virtuoso `jn()`):
        // `scrollToIndex` 의 index 는 `totalCount` 로 클램프되는 **배열 첨자**이고,
        // `firstItemIndex` 는 `itemContent` 가 받는 번호에만 얹힌다.
        //
        // `behavior` 를 부드럽게 두지 않는 이유: 바로 뒤에 워처가 마운트된 행에
        // `scrollIntoView` 를 한 번 더 건다. 애니메이션이 도는 중에 그 호출이
        // 끼면 목록이 두 목적지 사이에서 튄다.
        // 스크립트가 옮기는 스크롤이다: 휠 직후여도 사람의 손으로 치지 않게 자리 지키기에 알린다(#5649 검수 H1).
        holdRef.current?.expectScripted();
        revealElsewhere();
        jumpQuietUntilRef.current = performance.now() + JUMP_QUIET_MS;
        leaveBottom();
        ref.current?.scrollToIndex({ index, align: "center", offset: centreOffset(scrollerElRef.current) });
        return true;
      },
    };
    return () => {
      jumpHandleRef.current = null;
    };
  }, [jumpHandleRef, revealElsewhere, leaveBottom]);

  // ---- 항법 상태 (U4-j) -----------------------------------------------------
  //
  // 바닥에 있는지는 virtuoso만 안다(스크롤 위치는 이 컴포넌트가 재지 않는다).
  // 기준선은 **바닥을 떠난 순간의 가장 새 seq**다: 그때 화면에 없던 것이 곧
  // 「아래에 쌓인 것」이다. 상태가 아니라 ref인 이유는 그 값이 바뀌어도 다시
  // 그릴 것이 없기 때문이다 — 그릴 것은 아래 개수뿐이다.
  const [atBottom, setAtBottom] = useState(true);
  useEffect(() => { onReadingUp?.(!atBottom); }, [atBottom, onReadingUp]);
  const [newCount, setNewCount] = useState(0);
  const baselineRef = useRef<number | null>(null);
  const newestSeqRef = useRef<number | null>(null);
  const messagesRef = useRef(messages);
  // Seeded `true`. Refreshed only on renders where `messages` did not
  // change, so there is a one-render lag between "the reader is away"
  // and "the sweep knows it". Measured (R5 SW): in the 0–16 ms window
  // after `jump-latest` becomes visible, a scrolled-up reader can get 1
  // play at mount (virtuoso itself followed to the bottom in both
  // builds; 1 ≤ ADR-0179 D3's 최대 3). From 50 ms the scroll-up rule
  // holds (0 plays, grant 1, position held). No behaviour change —
  // recorded number.
  const atBottomBeforeBatchRef = useRef(true);
  const pendingBottomBatchRef = useRef(false);
  const atBottomRef = useRef(atBottom);
  atBottomRef.current = atBottom;
  newestSeqRef.current = newestSeqOf(messages);

  // 내 확정 전송은 「새 메시지」가 아니다 (design-review M-3) — 그 낱말은 안읽음
  // 구분선에서 **남의 말**을 뜻한다. 이유는 `navigation.ts`에.
  const myMemberId = actions?.myMemberId;
  useEffect(() => {
    const baseline = baselineRef.current;
    setNewCount(
      baseline === null ? 0 : countNewerThan(messages, baseline, myMemberId)
    );
  }, [messages, myMemberId]);

  // ---- 내가 보낸 글은 맨 아래로 (#5603, owner 11-09) -----------------------------
  //
  // 위로 올려 읽던 중이어도 **내가 보내면** 맨 아래로 가서 보낸 줄이 보인다(폰 `selfSendToken` 과 같은 규칙). 남의 말은 지금처럼
  // 따라가지 않고 「최신 메시지로 이동」이 센다. 수리 전에는 바닥이 아닐 때 새 줄을 따라가지 않는 규칙이 내 메아리에도 걸려,
  // 보낸 줄이 화면 아래 밖에 섰다.
  //
  // 신호는 **처음 나타난 내 메아리**다(`hasFreshSelfSend`). 대화를 갈아탄 첫 렌더의 메아리(다른 대화의 것·되살린 실패 행)는 보낸
  // 것이 아니라 바탕으로만 적는다. 옮기는 손은 아래 `holdScrollPosition` 의 `expectBottom` 하나다 — 가상 목록의 따라가기
  // (`followOutput`)를 억지로 켜지 않는다: 게이트 실측(#5603)에서 그 따라가기는 마지막 줄의 아래 몇 px 위에 앉았고, 바닥 붙이기는
  // 줄 높이가 바뀔 때마다 진짜 바닥(거리 0)에 다시 붙인다. 바닥에서 보낸 글은 예전 길 그대로다(`expectBottom` 이 손대지 않는다).
  const seenPendingRef = useRef<{ epoch: number; ids: ReadonlySet<string> } | null>(null);
  const selfSendTickRef = useRef(0);
  {
    const rows = pending ?? [];
    const seen = seenPendingRef.current;
    if (seen === null || seen.epoch !== epoch) {
      seenPendingRef.current = { epoch, ids: new Set(rows.map((row) => row.clientMsgId)) };
    } else if (rows.some((row) => !seen.ids.has(row.clientMsgId))) {
      if (hasFreshSelfSend(seen.ids, rows, Date.now())) selfSendTickRef.current += 1;
      seenPendingRef.current = { epoch, ids: new Set(rows.map((row) => row.clientMsgId)) };
    }
  }

  const followOutput = useCallback(() => {
    // Same pre-batch at-bottom as the leftover sweep (#2050 R5 M-1).
    // `followOutput="auto"` would otherwise stop following while virtuoso
    // reports a transient "not at bottom" on a large same-tick append,
    // unmounting the newest granted rows before they play.
    return atBottomBeforeBatchRef.current || pendingBottomBatchRef.current
      ? "auto"
      : false;
  }, []);

  useEffect(() => {
    // Live-batch leftover sweep reads at-bottom from *before* this
    // messages commit (#2050 R5 M-1). Virtuoso can report a transient
    // "not at bottom" while a large same-tick append lands — often in a
    // follow-up render of the same batch. That is not a reader scroll-up.
    // Bottom same-tick still plays 3 at any batch size. A genuine
    // scroll-up (atBottom-only, no pending at-bottom batch) still sweeps.
    const messagesChanged = messagesRef.current !== messages;
    messagesRef.current = messages;
    const hasGrants = messages.some((message) => isPlayEntrance?.(message.id));
    if (messagesChanged) {
      if (atBottomBeforeBatchRef.current || pendingBottomBatchRef.current) {
        if (hasGrants) pendingBottomBatchRef.current = true;
        return;
      }
      capUnmountedArrivals?.();
      return;
    }
    if (atBottom) {
      atBottomBeforeBatchRef.current = true;
      pendingBottomBatchRef.current = false;
      return;
    }
    if (pendingBottomBatchRef.current) {
      pendingBottomBatchRef.current = false;
      requestAnimationFrame(() => {
        if (!atBottomRef.current) {
          atBottomBeforeBatchRef.current = false;
        }
      });
      return;
    }
    atBottomBeforeBatchRef.current = false;
    capUnmountedArrivals?.();
  }, [messages, atBottom, capUnmountedArrivals, isPlayEntrance]);

  // 상단 N은 연 순간의 동결 스냅샷 — 구분선과 같은 수 (M-1(a)). 라이브 꼬리는
  // 하단 필이 센다. 사유는 `navigation.ts` (a)/(b).
  const unreadJumpCount = countUnreadJump(unreadCount);
  const unreadDividerIndex = unreadDividerIndexOf(items);
  // 좁은 창에서 실패한 이어지는 줄이 잇달아 있으면 둘째 줄부터 위 여백 +10(#6852 예외 ②): 판정은 `sendMark.ts`의 `stackedFailedIds` 하나다.
  const stackedPendingIds = useMemo(
    () =>
      stackedFailedIds(
        items.map((item) =>
          item.kind === "pending"
            ? { id: item.pending.clientMsgId, failed: isFailedRow(item.pending), startsGroup: item.startsGroup }
            : { id: null, failed: false, startsGroup: false }
        )
      ),
    [items]
  );
  const firstItemIndexRef = useRef(firstItemIndex);
  firstItemIndexRef.current = firstItemIndex;
  const unreadIndexRef = useRef(unreadDividerIndex);
  unreadIndexRef.current = unreadDividerIndex;

  const [renderedRange, setRenderedRange] = useState<{
    start: number;
    end: number;
  } | null>(null);
  const [observedRelation, setObservedRelation] =
    useState<DividerViewportRelation | null>(null);
  const [dividerEl, setDividerEl] = useState<HTMLElement | null>(null);
  const [scrollerEl, setScrollerEl] = useState<HTMLElement | null>(null);
  const [unreadJumpLatched, setUnreadJumpLatched] = useState(false);
  const sessionCtx = useOptionalSession();
  const visibleOriginMessages = useMemo(
    () => (renderedRange !== null ? items.slice(Math.max(0, renderedRange.start), renderedRange.end + 1) : items.slice(-24))
      .flatMap((it) => (it.kind === "message" && it.startsGroup ? [it.message] : [])),
    [items, renderedRange]
  );
  const originViewerId = actions?.myMemberId ?? sessionCtx?.session.member.id ?? null;
  const originRefs = useVisibleOriginRefs({ workspaceId: sessionCtx?.workspaceId, messages: visibleOriginMessages, viewerMemberId: originViewerId, viewerRole: originViewerId ? memberFor(directory, originViewerId)?.role : undefined, channels, active: (canResolveOriginRefs ?? isChannelActiveMember) !== false });

  const dividerRelation = reconcileDividerRelation({
    dividerIndex: unreadDividerIndex,
    visibleStart: renderedRange?.start ?? null,
    visibleEnd: renderedRange?.end ?? null,
    observed: observedRelation,
  });
  const showJumpUnread = shouldShowJumpUnread(
    dividerRelation,
    unreadJumpCount,
    unreadJumpLatched
  );

  // 채널을 갈아타면 기준선도, 위 필이 기대는 창 위치도, 래치도 버린다.
  // `epoch`가 바뀌는 것이 곧 「다른 대화」다.
  useEffect(() => {
    baselineRef.current = null;
    setNewCount(0);
    setAtBottom(true);
    setRenderedRange(null);
    setObservedRelation(null);
    setUnreadJumpLatched(false);
  }, [epoch]);

  // 화면 밖에 미리 그려 두는 600. 머리와 입력칸 뒤로 이어진 만큼은 거기서 뺀다: 붙어 있는 줄이 상자가 커진 만큼 늘지 않는다(#8126).
  const overscan = useMemo(() => {
    const covered = scrollerEl === null ? { top: 0, bottom: 0 } : readTalkInsets(scrollerEl);
    return { top: 600 - covered.top, bottom: 600 - covered.bottom };
  }, [scrollerEl]);

  // 래치 무장은 IO가 실측한 「in」만. range 폴백 「in」은 오버스캔에 마운트만
  // 된 구분선도 창 안이라고 보고한다 — 그 거짓으로 무장하면 위로 읽는 동안
  // 필이 영구 소멸한다 (H-1 오발).
  //
  // 들어가는 중에 잰 「in」도 무장하지 않는다(#8126): 목록은 가려진 채 맨 위를 한 프레임 지나 바닥으로 가고, 짧은 대화에서는 그 프레임에 구분선이 창
  // 안이다. 사람은 본 적이 없는데 필이 그 대화 내내 서지 않았다(Chromium 1100×760, 안 읽은 글 8~10). 자리를 잡으면 그때 한 번 다시 잰다.
  const recheckDividerRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (dividerEl === null || scrollerEl === null) {
      setObservedRelation(null);
      return undefined;
    }
    let io: IntersectionObserver | null = null;
    let seen = "";
    let sight: DividerSight | null = null;
    // 머리와 입력칸 뒤에 있는 구분선은 보이는 것이 아니다. 덮인 높이가 바뀌면 다시 건다(`rootMargin`은 고칠 수 없다).
    const watch = () => {
      const { top, bottom } = readTalkInsets(scrollerEl);
      const rootMargin = `-${top}px 0px -${bottom}px 0px`;
      if (rootMargin === seen) return;
      seen = rootMargin;
      io?.disconnect();
      io = new IntersectionObserver(
        (entries) => {
          const entry = entries[entries.length - 1];
          if (entry === undefined) return;
          const relation = relationFromIntersection(entry);
          if (relation === null) return;
          const before = sight;
          sight = { relation, openTop: entry.rootBounds?.top ?? 0 };
          setObservedRelation(relation);
          if (enteringRef.current !== null) return;
          if (shouldLatchUnreadJump(relation)) setUnreadJumpLatched(true);
          else if (dividerCoveredFromAbove(before, sight)) setUnreadJumpLatched(false);
        },
        { root: scrollerEl, rootMargin, threshold: 0 }
      );
      io.observe(dividerEl);
    };
    watch();
    recheckDividerRef.current = () => {
      seen = "";
      watch();
    };
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(watch);
    for (const space of talkSpaces(scrollerEl)) sizes?.observe(space);
    return () => {
      recheckDividerRef.current = null;
      sizes?.disconnect();
      io?.disconnect();
    };
  }, [dividerEl, scrollerEl]);

  const jumpToLatest = useCallback(() => {
    const seq = newestSeqRef.current;
    holdRef.current?.expectScripted();
    revealRef.current?.reveal("jump");
    ref.current?.scrollToIndex({
      index: "LAST",
      align: "end",
      behavior: timelineScrollBehavior(prefersReducedMotion()),
    });
    // 목적지가 바닥이다: 그 스크롤이 못 미쳐 멈추면(WebKit — 이동 중 ⋯ 단추로 넘어가는 초점이 부드러운 스크롤을 끊는다) 조용해진 뒤
    // 바닥으로 마무리한다(#5649 검수 3회차). 위 알림과 따로 두는 것은 목적지를 덧붙이는 것이라서다.
    holdRef.current?.expectScripted("bottom");
    if (seq !== null) scheduleFocusRowStationBySeq(seq);
  }, []);

  const jumpToUnread = useCallback(() => {
    const index = unreadIndexRef.current;
    if (index === null) return;
    const behavior = timelineScrollBehavior(prefersReducedMotion());
    const quietMs = behavior === "smooth" ? SMOOTH_JUMP_QUIET_MS : JUMP_QUIET_MS;
    const seq = firstUnreadMessageSeq(itemsRef.current, index);
    // 실행 자체가 진입이다. IO가 늦어도 이 epoch에서 필을 다시 세우지 않는다.
    setUnreadJumpLatched(true);
    holdRef.current?.expectScripted();
    revealElsewhere();
    jumpQuietUntilRef.current = performance.now() + quietMs;
    leaveBottom(quietMs);
    // 떠 있는 머리에 가리지 않는 첫 자리다(`talkInsets.ts`).
    const covered = scrollerElRef.current === null ? 0 : readTalkInsets(scrollerElRef.current).top;
    ref.current?.scrollToIndex({ index, align: "start", offset: -covered, behavior });
    if (seq !== null) scheduleFocusRowStationBySeq(seq);
  }, [revealElsewhere, leaveBottom]);

  // 창의 높이가 줄어도(DS2-6 #2718), 줄 높이가 바뀌어도(#5575) 바닥은 바닥이고, 위를 읽던 사람의 줄은
  // 제자리다. 이 목록 안에서는 브라우저 스크롤 앵커링이 돌지 않아(`timeline-scroller`) 그림 줄이 자라면 목록이 밀린다.
  // 판정·바로잡기의 규칙은 `scrollHold.ts`(스레드 답글 목록과 같은 모듈, 가상 목록용 규칙은 `virtualListHold`).
  // 들어가는 중에는 지키지 않는다(#5717): 붙을 때의 맨 위 줄을 「보던 줄」로 적어 가상 목록이 바닥으로 간 것을 맨 위로 되돌렸다.
  const holdRef = useRef<ScrollHold | null>(null);
  /**
   * 아직 들어가는 중인 상자: `entryReveal` 이 앉히고 손을 뗄 때까지. 보이기 시작한 것(`data-placed`)은 끝이 아니다(#8126). 느린 기계에서는 앉은 바로 그
   * 프레임에 자리 지키기가 뒤이어 돌아 방금 앉은 목록을 맨 위로 되돌렸고, 사람은 옛 글을 0.5초쯤 보다가 바닥으로 튀었다.
   */
  const enteringRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!scrollerEl) return;
    const hold = holdScrollPosition(scrollerEl, virtualListHold(() => firstItemIndexRef.current, () => enteringRef.current === scrollerEl));
    holdRef.current = hold;
    return () => {
      hold.stop();
      if (holdRef.current === hold) holdRef.current = null;
    };
  }, [scrollerEl]);

  // 옛 쪽이 앞에 붙는 커밋을 위 바로잡기에 알린다(#5641). 목록은 받은 값을 제 레이아웃 효과에서 퍼뜨리고 줄은 이 커밋이 끝난 뒤에 다시 그리므로, 여기서
  // 재는 줄은 아직 붙기 전의 자리다. 붙은 뒤에도 같은 글인 것은 지금까지 가장 옛 글과 그 아래의 줄뿐이다(위의 날짜 · 안 읽음 줄은 옮겨 간다).
  const shownRef = useRef<{ epoch: number; firstItemIndex: number; oldest: number } | null>(null);
  useLayoutEffect(() => {
    const before = shownRef.current;
    shownRef.current = { epoch, firstItemIndex, oldest: firstItemIndex + (anchorOf(items)?.index ?? Number.POSITIVE_INFINITY) };
    if (before?.epoch !== epoch || firstItemIndex >= before.firstItemIndex) return;
    holdRef.current?.prepended((row) => Number(row) >= before.oldest);
  }, [items, epoch, firstItemIndex]);

  // 진입 첫 그림(#5678): 새로 선 스크롤 상자는 가장 새 줄이 바닥에 붙을 때까지 그리지 않는다(`entryReveal.ts`). 상자가 바뀌면(대화를
  // 바꿔 목록이 다시 섬) 새 상자는 `data-placed` 없이 태어나 저절로 가려지고 여기서 다시 지켜본다.
  useEffect(() => {
    if (!scrollerEl) return;
    const target = entryTargetRef.current;
    // 들어가는 사이에 그 글이 사라졌으면(지워짐) 가장 새 줄이다.
    const landingRow = () => {
      const list = itemsRef.current;
      const index = target === null ? -1 : indexOfAnchor(list, target);
      return index >= 0 ? index : list.length - 1;
    };
    const settled = () => {
      enteringRef.current = null;
      recheckDividerRef.current?.();
      if (entryTargetRef.current === target) entryTargetRef.current = null;
      if (target !== null) jumpQuietUntilRef.current = performance.now() + JUMP_QUIET_MS;
      // 가장 새 글 가까이로 들어왔으면 이미 바닥이다: 여느 때처럼 새 글을 따라간다.
      if (scrollerEl.scrollHeight - scrollerEl.scrollTop - scrollerEl.clientHeight <= AT_BOTTOM_SLACK_PX) followAgain();
    };
    enteringRef.current = scrollerEl;
    const reveal = revealWhenPlaced(
      scrollerEl,
      target !== null
        ? {
            kind: "target",
            row: () => (itemsRef.current.length === 0 ? null : landingRow()),
            go: () => ref.current?.scrollToIndex({ index: landingRow(), align: "center", offset: centreOffset(scrollerEl) }),
          }
        : {
            kind: "bottom",
            row: () => (itemsRef.current.length === 0 ? null : itemsRef.current.length - 1),
            go: () => ref.current?.scrollToIndex({ index: "LAST", align: "end" }),
          },
      { onSettled: settled }
    );
    if (elsewhereEpochRef.current === epochRef.current) reveal.reveal("jump");
    revealRef.current = reveal;
    return () => {
      reveal.stop();
      enteringRef.current = null;
      if (revealRef.current === reveal) revealRef.current = null;
    };
  }, [scrollerEl, followAgain]);

  // 내 메아리가 들어온 커밋에서 위 바로잡기에게 「이제 바닥」이라고 알린다(#5603): 위를 읽던 중이면 그 자리에서 맨 아래로 옮기고,
  // 이어지는 줄 높이 변화(메아리 → 확정본)에도 바닥에 붙인다. 보던 줄을 지키는 바로잡기(WebKit 수동 앵커, #5583)와 같은 모듈이
  // 하므로 둘이 다투지 않는다. 그리기 전에 옮기려고 레이아웃 효과다.
  const handledSelfSendRef = useRef(0);
  useLayoutEffect(() => {
    if (selfSendTickRef.current === handledSelfSendRef.current) return;
    handledSelfSendRef.current = selfSendTickRef.current;
    holdRef.current?.expectBottom();
  }, [pending, epoch]);

  // 「최신 메시지로 이동」의 늦춤 (#5575): 바닥을 떠난 상태가 잠깐 이어져야 선다. 바닥에 닿으면 바로 걷는다.
  // 목록이 한 프레임 밀렸다 돌아오는 동안 필이 섰다 사라지며 깜빡이지 않게 한다. `atBottom` 자체(기준선 ·
  // 따라가기)는 늦추지 않는다 — 늦추는 것은 그리기뿐이다.
  // 어느 대화(`epoch`)에 섰는지를 적는다: 대화를 바꾸면 새 목록이 곧바로 「바닥이 아니다」를 알려 `atBottom` 은 바뀐 적이 없고, 앞 대화에 선 필과 시계가
  // 그대로 새 대화로 넘어왔다(#8126 — 리눅스 WebKit 의 진입 160번 가운데 45번).
  const [jumpLatestEpoch, setJumpLatestEpoch] = useState<number | null>(null);
  useEffect(() => {
    if (atBottom) {
      setJumpLatestEpoch(null);
      return undefined;
    }
    let timer = 0;
    const wait = () => {
      timer = window.setTimeout(() => {
        const scroller = scrollerElRef.current;
        const entering = scroller === null || !scroller.hasAttribute(PLACED_ATTRIBUTE) || enteringRef.current !== null;
        // 내려갈 곳이 없으면 누를 까닭이 없다: 이미 바닥이거나(목록은 바닥에 닿은 것을 50ms 넘게 늦게 알린다, 4.18.11) 한 화면에 다 들어온다. 높이 0은 아직 그려지지 않은 상자다.
        const nowhere = scroller !== null && scroller.clientHeight > 0 && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= AT_BOTTOM_SLACK_PX;
        if (entering || nowhere) wait();
        else setJumpLatestEpoch(epoch);
      }, JUMP_LATEST_SHOW_DELAY_MS);
    };
    wait();
    return () => window.clearTimeout(timer);
  }, [atBottom, epoch]);

  const reducedMotion = usePrefersReducedMotion();
  const topPill = useUnreadPillPresence(showJumpUnread, unreadJumpCount, reducedMotion, epoch);
  const bottomPill = useUnreadPillPresence(!atBottom && jumpLatestEpoch === epoch, newCount, reducedMotion, epoch);

  const onScrollerRef = useCallback((node: HTMLElement | Window | null) => {
    scrollerElRef.current = node instanceof HTMLElement ? node : null;
    if (node instanceof HTMLElement && !node.hasAttribute("tabindex")) {
      node.tabIndex = -1;
    }
    setScrollerEl(node instanceof HTMLElement ? node : null);
  }, []);

  const [remindState, setRemindState] = useState<{
    open: boolean;
    request: MessageRowRemindRequest;
  } | null>(null);
  const handleOpenRemind = useCallback((request: MessageRowRemindRequest) => {
    setRemindState({ open: true, request });
  }, []);
  const handleRemindOpenChange = useCallback((open: boolean) => {
    setRemindState((prev) => (prev === null ? null : { ...prev, open }));
  }, []);

  // 맨 위 닿음(#5662). 가상 목록의 `startReached` 는 첫 줄 번호가 바뀔 때만 다시 나간다(같은 번호는 한 번만 — react-virtuoso 4.18).
  // 그래서 (가) 옛 쪽 읽기가 실패해 번호가 그대로면 다시 맨 위에 닿아도 나가지 않았고, (나) 머리말 한 줄뿐인 빈 대화에서 이미 나간
  // 번호를 다음 대화가 같은 목록 인스턴스에서 물려받으면(첫 쪽이 한 프레임 안에 와 로딩 뼈대가 서지 않을 때 — 앞 대화에 메시지 줄이
  // 없어 다시 붙지 않는다) 그 대화에서는 나가지 않았다. 그래서 `startReached` 옆에 닿음 확인을 하나 더 둔다: 위 상태가 참이 될
  // 때마다, 그리고 보이는 대화가 바뀔 때 이미 맨 위면, 가상 목록과 같은 시간 뒤 스크롤러가 아직 맨 위인지 보고 부른다. 진입 수렴(바닥으로
  // 가는 첫 몇 프레임의 맨 위)은 그 안에 끝나 부르지 않는다. 두 길이 겹쳐도 훅이 읽는 중이면 하나 더 내지 않는다(`useTimeline.loadOlder`).
  const atTopRef = useRef(false);
  const onStartReachedRef = useRef(onStartReached);
  onStartReachedRef.current = onStartReached;
  const topCheckRef = useRef<number | null>(null);
  /** 들어가며 자리를 잡는 중이거나, 방금 어느 글로 보냈다. */
  const landing = useCallback(
    (scroller: HTMLElement | null) =>
      scroller === null ||
      !scroller.hasAttribute(PLACED_ATTRIBUTE) ||
      entryTargetRef.current !== null ||
      performance.now() < jumpQuietUntilRef.current,
    []
  );
  const checkTopSoon = useCallback(() => {
    if (topCheckRef.current !== null) window.clearTimeout(topCheckRef.current);
    const arm = () => {
      topCheckRef.current = window.setTimeout(() => {
        topCheckRef.current = null;
        const scroller = scrollerElRef.current;
        if (!atTopRef.current) return;
        // 진입 자리 잡기(`data-placed`, `entryReveal.ts`) 전의 맨 위는 바닥으로 가는 길의 맨 위다 — 느린 기계에서 200ms 가 먼저 지나면 거기서
        // 옛 쪽을 읽어 버렸다(#7347). 자리 잡을 때까지 다시 본다(`entryReveal` 의 안전판이 반드시 `data-placed` 를 세운다).
        if (landing(scroller)) {
          arm();
          return;
        }
        if (scroller !== null && scroller.scrollTop <= 0) onStartReachedRef.current?.();
      }, TOP_REACH_SETTLE_MS);
    };
    arm();
  }, [landing]);
  useEffect(
    () => () => {
      if (topCheckRef.current !== null) window.clearTimeout(topCheckRef.current);
    },
    []
  );
  // 가장 옛 줄(답글 포함)이 바뀌어도 다시 본다: 옛 쪽이 본류에 줄을 하나도 더하지 않으면(스레드 답글뿐) 목록 번호도 위 상태도 그대로라
  // 두 신호 모두 다시 나가지 않는다.
  const oldestLoadedSeq = messages[0]?.seq ?? null;
  useEffect(() => {
    if (atTopRef.current) checkTopSoon();
  }, [timelineChannelId, oldestLoadedSeq, checkTopSoon]);
  const onAtTopChange = useCallback(
    (top: boolean) => {
      atTopRef.current = top;
      if (top) checkTopSoon();
    },
    [checkTopSoon]
  );
  // 가상 목록의 `startReached`(200ms 조절)도 같은 문을 지난다(#7347): 진입 자리 잡기 전에 나가면 바닥으로 가는 길의 맨 위에서 옛 쪽을 읽으므로,
  // 아직 `data-placed` 가 없으면 바로 부르지 않고 닿음 확인에 넘긴다(자리 잡은 뒤에도 맨 위면 거기서 읽는다). 상자를 아직 모를 때도 진입
  // 중이다(#8183): WebKit 이 바쁘면 가상 목록의 닿음이 상자보다 먼저 와서, 그대로 읽으면 앞에 붙은 옛 쪽이 바닥으로 가는 길을 밀어냈다.
  const onVirtuosoStartReached = useCallback(() => {
    const scroller = scrollerElRef.current;
    if (landing(scroller)) {
      atTopRef.current = true;
      checkTopSoon();
      return;
    }
    onStartReachedRef.current?.();
  }, [checkTopSoon, landing]);

  // 불러오기가 실패했다(#5221). 받아 둔 글이 **없으면** 제목 + 이유 한 줄 + 다시 시도 상자, **있으면** 상자로 덮지 않고
  // 목록은 그대로 두고 위에 한 줄만 건다(읽을 것이 있는데 화면을 비우면 정보를 버리는 일이다). 이유는 실패가 말하는
  // 원인의 닫힌 분류 문장이고 상태 코드·서버 원문은 없다.
  if (status === "error" && empty) {
    return (
      <LoadFailureBox
        titleKey={CONNECTION_KEYS.loadConversationTitle}
        cause={loadCause}
        onRetry={() => onRetry?.()}
        testId="timeline-error"
      />
    );
  }

  if (status === "loading" && empty) {
    // Virtuoso owns a height:100% scroller. Overlaying a fixed-height bar
    // block in the same grid cell fights that ownership (and would floor
    // the pane the way B-1 did on shorter surfaces). Keep the old pop.
    // 말풍선 꼴이면 뼈대도 글이 설 칸(판 전체)에 선다: 글이 오는 순간 옆으로 옮겨 가지 않는다.
    return <Skeleton ready={false} rows={6} className={cn("p-4", messageLayout === "bubble" && "bubble-lane")} />;
  }

  return (
    // `relative`는 아래 항법 컨트롤이 붙을 자리다. 컨트롤이 타임라인 **안**에
    // 사는 이유: 그 줄이 가리키는 곳도, 눌렀을 때 움직이는 것도 이 스크롤러다.
    <div className="relative talk-fill">
      {status === "error" && (
        <LoadFailureLine
          titleKey={CONNECTION_KEYS.loadNewerTitle}
          onRetry={() => onRetry?.()}
          testId="timeline-error-line"
          className="layer-content-float absolute inset-x-0 talk-line-top bg-pane"
        />
      )}
      {/* 옛 쪽 읽기 실패(#5662): 같은 자리에 떠 있는 한 줄이라 뜨고 질 때 목록이 밀리지 않는다. 새 쪽 실패 줄이 서 있으면 그것이 먼저다. */}
      {status !== "error" && olderFailed && (
        <LoadFailureLine
          titleKey={CONNECTION_KEYS.loadOlderTitle}
          onRetry={() => onRetryOlder?.()}
          testId="timeline-older-error"
          className="layer-content-float absolute inset-x-0 talk-line-top bg-pane"
        />
      )}
      <TypingAnnouncement names={typing.names} />
      {!topPill.mounted && !olderFailed && status === "ready" && <FloatingDay key={epoch} scroller={scrollerEl} items={items} />}
      <TimelineLiveRegionProvider>
      <TimelineTailContext.Provider value={tail && bubbles ? inLane(tail) : tail}>
      <Virtuoso
        key={epoch}
        ref={ref}
        // `overscroll-contain` (goal B9): 목록 끝에 닿은 뒤 한 번 더 미는 손가락이
        // 브라우저에게 넘어가지 않는다. 넘어가면 안드로이드 크롬은 pull-to-refresh로
        // 페이지를 다시 읽고 iOS는 화면 전체를 고무줄처럼 끌어당긴다 — 타임라인 맨
        // 위에서 더 당기는 몸짓의 뜻은 언제나 "더 옛날 것"이지 "앱을 다시 열기"가
        // 아니다. `none`이 아닌 이유는 고무줄 자체는 남겨야 화면이 살아 있게
        // 느껴지기 때문이다.
        // `timeline-scroller` (#5638): 브라우저 스크롤 앵커링을 끈다. 스크롤 위치는 가상 목록과
        // `scrollHold` 한 길로만 움직이고, 앵커링이 있는 엔진(Chromium · macOS 27 WebKit)과 없는
        // 엔진(문서상 macOS 14~26 WebKit)이 같은 길을 탄다.
        // `data-placed` 가 없으면 보이지 않는다(#5678): 새로 선 목록은 가장 새 줄이 바닥에 붙은 뒤에 처음 그린다 — `entryReveal.ts`.
        className="overscroll-contain h-full timeline-scroller focus:outline-none focus-visible:focus-ring [&:not([data-placed])]:invisible"
        data={displayItems}
        itemSize={measureItem}
        components={TIMELINE_COMPONENTS}
        data-testid="timeline-virtuoso"
        alignToBottom
        // 함수가 `false` 를 돌려주는 것으로는 모자란다(#8183): 라이브러리는 첫 100ms 의 「줄이 자라 바닥을 벗어났다」 길을 **값이** `false` 일
        // 때만 끈다(4.18.11). 함수면 마지막 줄로 데려가 버린다.
        followOutput={enteredAwayRef.current ? false : followOutput}
        startReached={onStartReached ? onVirtuosoStartReached : undefined}
        atTopStateChange={onAtTopChange}
        scrollerRef={onScrollerRef}
        rangeChanged={({ startIndex, endIndex }) => {
          const first = firstItemIndexRef.current;
          const start = dataIndexFromVirtuoso(startIndex, first);
          const end = dataIndexFromVirtuoso(endIndex, first);
          setRenderedRange((prev) =>
            prev !== null && prev.start === start && prev.end === end
              ? prev
              : { start, end }
          );
          onVisibleSeqRange?.(seqRangeOf(items, start, end));
        }}
        // 바닥의 여유 (U4-j). 0이면 마지막 행의 자기 여백 몇 픽셀만으로도 「바닥이
        // 아님」이 되어, 아무도 스크롤하지 않았는데 항법 컨트롤이 떴다 사라진다.
        atBottomThreshold={AT_BOTTOM_SLACK_PX}
        atBottomStateChange={(bottom) => {
          setAtBottom(bottom);
          if (bottom && entryTargetRef.current === null) followAgain();
          if (bottom) {
            // 바닥에 닿으면 아래에 쌓인 것은 0이다. 「읽음」의 정본은 서버가
            // 가지므로(안읽음 구분선) 여기서는 아무것도 주장하지 않는다.
            baselineRef.current = null;
            setNewCount(0);
            return;
          }
          baselineRef.current = newestSeqRef.current;
          setNewCount(0);
        }}
        firstItemIndex={firstItemIndex}
        // initialItemCount forces a first paint of rows independent of the
        // ResizeObserver measurement pass (in an embedded webview the scroller
        // height can resolve a tick after mount, leaving the list empty).
        initialItemCount={Math.min(items.length, 24)}
        defaultItemHeight={48}
        increaseViewportBy={overscan}
        // 줄이 비어 올 수 있다: 칸을 재기 전에 줄이 줄면 목록이 한 번 없는 줄을 묻는다(4.18.11). 던지면 대화가 통째로 내려간다(#8126). 재고 나면 바로잡는다.
        computeItemKey={(index, item: FoldedItem | TypingItem | undefined) =>
          item?.kind === "message" ? typing.landed.get(item.message.id) ?? item.key : item?.key ?? index}
        itemContent={(_index, item: FoldedItem | TypingItem | undefined) => {
          if (item === undefined) return <div className="h-px" aria-hidden="true" />;
          if (item.kind === "typing") {
            return <TypingSlot waiting><TypingRow item={item} directory={directory} bubble={bubbles?.get(item.key)} /></TypingSlot>;
          }
          if (item.kind === "intro") {
            return inLane(
              <ChannelIntroBlock
                companion={!!onReadingUp}
                intro={intro}
                empty={empty}
                peer={introFace}
                hideWriteAction={showWelcome || welcomeHoldWriteAction || channelArchived === true}
                onWrite={onStartWriting}
                onAddMember={onAddMember}
                onConnectAgent={onConnectAgent}
              />
            );
          }
          // 「오늘/어제」는 지금이 언제인지를 알아야 나온다 (H-4). 렌더 시각을 그대로
          // 쓰는 것은 `Sidebar`가 이미 하는 것과 같다. 1Hz 시계를 붙이지 않는 이유는
          // 그 시계가 가상 리스트 전체를 초당 한 번 다시 그리기 때문이다 — 하루에 한
          // 번 바뀌는 낱말에 치를 값이 아니다. 자정을 넘겨 열어 둔 채널은 다음
          // 렌더(새 메시지·스크롤·포커스)에 스스로 맞는다.
          if (item.kind === "day") {
            return inLane(<DayDivider atMs={item.atMs} nowMs={Date.now()} withTime={calm} />);
          }
          if (item.kind === "unread") {
            return (
              <div ref={setDividerEl} data-unread-anchor="" className={bubbles ? "bubble-lane" : undefined}>
                <UnreadDivider count={item.count} />
              </div>
            );
          }
          if (item.kind === "recovery") {
            return inLane(<RecoveryDivider seq={item.seq} source={item.source} />);
          }
          if (item.kind === "pending") {
            return (
              <PendingRow
                pending={item.pending}
                startsGroup={item.startsGroup}
                serverOffsetMs={serverOffsetMs}
                directory={directory}
                quoteLookup={quoteLookup}
                onResend={onResendPending}
                onDiscard={onDiscardPending}
                failureKind={failureKinds?.get(item.pending.clientMsgId) ?? null}
                sendEntry={sendEntries?.get(item.pending.clientMsgId)}
                onPencil={onPencilPending}
                pencilBlocked={pencilBlocked}
                stacked={stackedPendingIds.has(item.pending.clientMsgId)}
                failedCount={
                  failedPendingIds.length >= 2 &&
                  failedPendingIds[failedPendingIds.length - 1] === item.pending.clientMsgId
                    ? failedPendingIds.length
                    : undefined
                }
                resendableCount={resendablePendingCount}
                discardableCount={discardablePendingCount}
                onResendAll={onResendAllPending}
                onDiscardAll={onDiscardAllPending}
                bubble={bubbles?.get(item.key)}
              />
            );
          }
          // 서버가 방에 알리는 중단 줄(#5079)은 누가 한 말이 아니다 — 말풍선이 아니라 가운데의 시스템 줄이고, 반응·답글·행 동작이
          // 하나도 붙지 않는다. 판정은 코어 `isSystemLine` 하나(폰과 같다, #8126).
          // 허들 기록 글(#2766): 통화 중에는 카드, 끝나면 같은 글이 한 줄이다. 「편집됨」이 붙는 일반 행으로 가지 않는다.
          // 이 화면이 모르는 payload는 위와 같은 시스템 줄로 떨어진다.
          // 가린 글은 어떤 종류든 아래 갈래에 닿지 않는다: 허들 기록 · 추가 요청 카드 · 시스템 줄도 신고할 수 있다.
          const { hidden } = item;
          if (hidden?.open === false) {
            return <MessageRow message={item.message} startsGroup hidden={hidden} reveal={reveal} bubble={bubbles?.get(item.key)} directory={directory} />;
          }
          // 이름이 없는 줄은 펼친 뒤 「다시 가리기」만 옆에 선다.
          const line = (row: ReactNode) => inLane(hidden?.last ? <div className="flex items-center gap-2"><div className="min-w-0 flex-1">{row}</div><HideAgain run={hidden} reveal={reveal} /></div> : row);
          const huddleRecord = huddleRecordOf(item.message);
          if (huddleRecord !== null) {
            return line(<HuddleRecordRow message={item.message} record={huddleRecord} directory={directory} />);
          }
          // 「채널에 추가 요청」 카드 글(#7204): 판정이 맞으면 카드, 아니면 아래 길 그대로.
          const seatCard = hostedSeatRequestCard(item.message);
          if (seatCard !== null) {
            return line(<SeatRequestCard message={item.message} card={seatCard} directory={directory} />);
          }
          const call = calls.get(item.message.id.toLowerCase());
          if (call !== undefined) {
            return line(<AgentCallLine message={item.message} call={call} directory={directory} beside={linesBeside.get(item.key)} />);
          }
          if (projectNews && isProjectNews(item.message)) {
            return line(<ProjectNewsCard news={projectNews} message={item.message} beside={linesBeside.get(item.key)} />);
          }
          if (isSystemLineMessage(item.message)) {
            return line(<SystemLine message={item.message} directory={directory} clearsToolbarBand beside={linesBeside.get(item.key)} />);
          }
          const runs = runStatusFor(item.message);
          const fromDots = typing.landed.has(item.message.id);
          const row = (
            <MessageRow
              message={item.message}
              onExpandAsk={foldedAsks.has(item.key) ? () => setPickedAsk(item.key) : undefined}
              hidden={hidden}
              reveal={reveal}
              startsGroup={item.startsGroup}
              bubble={bubbles?.get(item.key)}
              directory={directory}
              unfurls={unfurlsFor(unfurls ?? {}, item.message.id)}
              playEntrance={isPlayEntrance?.(item.message.id) ?? false}
              sendArriveKey={echoPins?.get(item.message.id.toLowerCase())?.clientMsgId}
              onEntranceConsumed={
                onEntranceConsumed
                  ? () => onEntranceConsumed(item.message.id)
                  : undefined
              }
              actions={
                actions && {
                  ...actions,
                  chips: chipsFor(
                    reactions ?? {},
                    item.message.id,
                    actions.myMemberId
                  ),
                  pinned: isPinned(pins ?? {}, item.message.id),
                }
              }
              pausedRepeat={item.pausedRepeat}
              deletedRepeat={item.deletedRepeat}
              deletedFoldedIds={item.deletedFoldedIds}
              rollup={rollupFor(item.message, viewingKey !== null && item.message.id.toLowerCase() === viewingKey)}
              onOpenThread={onOpenThread}
              onQuoteMessage={onQuoteMessage}
              onJumpToMessage={onJumpToMessage}
              quoteLookup={quoteLookup}
              aboveMessageId={aboveIds.get(item.message.id.toLowerCase())}
              onOpenWorkSession={onOpenWorkSession}
              onResend={onResend}
              runEnded={isStreamRunEnded(item.message, endedRuns)}
              runStatus={runs}
              standingCards={cardsHere ? standingCards : undefined}
              showThought={answersInTalk}
              railSpeaks={answersInTalk}
              agentSide={agentSide}
              answered={runs?.some((run) => answered.has(run.id.toLowerCase()))}
              saidHere={runs?.filter((run) => saidHere.has(run.id.toLowerCase())).map((run) => run.id).join(" ")}
              channelKind={channelKind}
              channelArchived={channelArchived}
              onOpenRemind={handleOpenRemind}
              channels={channels}
              resolvedOriginRefs={originRefs.resolved}
              originRefFailed={originRefs.failed.has(item.message.id.toLowerCase())}
              signalHandlers={(() => {
                const signalState = lookupMessageSignalState(item.message, signalStates);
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
            />
          );
          const content = fromDots ? <TypingSlot waiting={false}>{row}</TypingSlot> : row;
          return timeBreaks.has(item.key) ? <>
            <div className="pt-4 text-center text-meta text-ink-muted" data-numeric data-testid="dm-time-break">{timeLabel(item.message.createdAtMs)}</div>
            {content}
          </> : content;
        }}
      />
      </TimelineTailContext.Provider>
      {topPill.mounted && (
        <UnreadPillDock side="top">
          <UnreadPill
            direction="up"
            testId="jump-unread"
            count={topPill.count}
            label={jumpUnreadLabel(formatMessage, topPill.count)}
            accessibleLabel={jumpUnreadAriaLabel(formatMessage, topPill.count)}
            leaving={topPill.leaving}
            onExited={topPill.onExited}
            onClick={jumpToUnread}
          />
        </UnreadPillDock>
      )}
      {bottomPill.mounted && (
        // 컨트롤은 떠 있고 그 아래 타임라인은 계속 눌린다: 감싼 상자는 클릭을
        // 통과시키고 버튼만 받는다. 그러지 않으면 이 줄이 덮은 폭만큼 마지막
        // 메시지가 눌리지 않는 띠가 된다.
        <UnreadPillDock side="bottom" start={typing.seats.length > 0}>
          <UnreadPill
            direction="down"
            testId="jump-latest"
            count={bottomPill.count}
            label={typing.seats.length ? (
              <span className="flex min-w-0 items-center gap-2">
                <TypingFaces writers={typing.seats} directory={directory} />
                {bottomPill.count > 0 && <span className="shrink-0">{jumpLatestLabel(formatMessage, bottomPill.count)}</span>}
              </span>
            ) : jumpLatestLabel(formatMessage, bottomPill.count)}
            accessibleLabel={jumpLatestAriaLabel(formatMessage, bottomPill.count)}
            leaving={bottomPill.leaving}
            onExited={bottomPill.onExited}
            onClick={jumpToLatest}
          />
        </UnreadPillDock>
      )}
      </TimelineLiveRegionProvider>
      {remindState !== null && (
        <TimelineRemindDialogHost
          open={remindState.open}
          request={remindState.request}
          onOpenChange={handleRemindOpenChange}
        />
      )}
    </div>
  );
}

/**
 * 가상 목록 바깥에서 알림 다시 받기 상자를 소유한다(#6587).
 * 상자가 열린 사이 새 글이 들어와 연 줄이 가상 목록에서 그려지지 않게 되어도
 * 상자가 함께 내려가지 않고, 닫힐 때 그 줄(다시 그려졌으면) 또는 대화 목록으로 초점이 돌아간다.
 */
function TimelineRemindDialogHost({
  open,
  request,
  onOpenChange,
}: {
  open: boolean;
  request: MessageRowRemindRequest;
  onOpenChange: (open: boolean) => void;
}) {
  const formatMessage = useFormatMessage();
  const { workspaceId } = useSession();
  const reminderMutations = useReminderMutations(workspaceId);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
  }, [request.message.id, open]);

  return (
    <RemindDialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) setError(null);
      }}
      mode="create"
      opener={request.opener}
      preview={request.preview}
      pending={reminderMutations.create.isPending}
      error={error}
      onCommit={(dueAtMs, note) => {
        setError(null);
        reminderMutations.create.mutate(
          {
            channelId: request.message.channelId,
            messageId: request.message.id,
            dueAtMs,
            note,
            messagePreview: request.preview,
          },
          {
            onSuccess: () => onOpenChange(false),
            onError: (err: unknown) => {
              setError(formatMessage(reminderFailureKey(err, "create")));
            },
          }
        );
      }}
    />
  );
}

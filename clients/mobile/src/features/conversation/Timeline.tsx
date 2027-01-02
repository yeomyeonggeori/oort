import {isProjectNews, type ProjectNews} from '@momo/core/features/projects/news';
import {ProjectNewsCard} from './ProjectNewsCard';
import {dmRowVisible, type DmSight} from './agentDmSight';
import {haptics} from '../../lib/haptics';
import {uuidEq, type Channel, type Message, type RosterMember} from '@momo/core/lib/api';
import {
  buildTimelineItems,
  echoAtMs,
  emptyChannelCopy,
  withTurnPlaceholders,
  type EchoPins,
  type PendingMessage,
  type TimelineStreamItem,
} from '@momo/core/features/timeline/model';
import {chipsFor, type ReactionMap} from '@momo/core/features/timeline/reactions';
import {isPinned, type PinMap} from '@momo/core/features/timeline/pins';
import type {UnfurlMap} from '@momo/core/features/timeline/unfurl';
import type {ResolvedMessageRef} from '@momo/core/features/timeline/originRef';
import {
  lookupMessageSignalState,
  signalGroupingKey,
  type SignalStateSnapshot,
} from '@momo/core/features/timeline/signal';
import type {Directory, DmGroupFacts} from '@momo/core/features/workspace/directory';
import React, {useCallback, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore} from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  Animated,
  FlatList,
  Keyboard,
  ScrollView,
  StyleSheet,
  Text,
  View,
  findNodeHandle,
  type CellRendererProps,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewProps,
  type ViewToken,
} from 'react-native';
import {SEND_BUBBLE_TONE_MS} from '../../design/motion';
import {useReduceMotionRef} from '../../lib/useReduceMotion';
import {WAIT_SIZE} from '@momo/core/features/waiting/roller';
import {EntryWait, OlderWait, useCutOff, useEntryRise} from './EntryWait';
import {keyboardPaneLift} from './ConversationLayout';
import {DockFollowContext} from './dockFollow';
import {DRAG_REST_FOLLOW_HOLD_MS, joinTouchHandlers, useDragRest} from './dragRest';
import {useTapDismiss} from './tapDismiss';
import {JumpLatestDock, JumpPill, JumpPillDock} from './JumpPill';
import {SummaryAway, SummaryPill, type TimelineSummary} from './SummaryPill';
import {LANDED_HOLD_MS, landedApprovalOf} from './landedHighlight';
import {ReduceMotionRefContext} from './LandedTintFade';
import {ReadingAbove, TypingMini, TypingSlot} from './TypingBar';
import {useTypingTail, type TypingItem} from './TypingLiveBar';
import {ListScrollingRefContext} from './reactionChipMotion';
import {
  createRowViewability,
  RowViewabilityContext,
  type RowViewability,
} from './rowViewability';
import {NO_UNFURL_MAP, unfurlRowsFor} from './useMessageUnfurls';
import {AnchoredScrollView, createNeutralAnchorStore} from './neutralAnchor';
import {
  ARRIVAL_SURFACE_CHANNEL,
  arrivalsInFlight,
  carriesInlinePhoto,
  ECHO_LINGER_MS,
  holdSettledArrivals,
  isStandbyItem,
  sameEchoes,
  settledEchoes,
  subscribeArrivals,
  swapLingeringEchoes,
  type EchoItem,
} from './sendArrival';
import {
  countNewerThan,
  countUnreadJump,
  dividerRelation,
  jumpLatestAccessibilityLabel,
  jumpLatestSegments,
  jumpUnreadAccessibilityLabel,
  jumpUnreadSegments,
  shouldShowJumpUnread,
  type DividerViewportRelation,
} from './jumpPills';
import {EmptyState, ErrorState, LoadingState} from '../../design/atoms';
import {font, SAFE_GUTTER, space, type Palette} from '../../design/tokens';
import {usePullFoot} from '../../design/pullFoot';
import {PULL_FILL, usePullRefresh, withPullScroll} from '../../design/refresh';
import {bubbleLayout, type BubbleLayoutRow, type BubbleRow} from '@momo/core/features/timeline/bubbleLayout';
import {rowPresentation} from '@momo/core/features/timeline/rowModel';
import {isPlainText, parseMarkdown} from '@momo/core/features/timeline/markdown';
import {expressionMessageModel} from '@momo/core/features/expressions/message';
import {useExpressionItems} from '../expressions/ExpressionProvider';
import {bubbleFor} from './bubble';
import {useBubbleChoice, usePalette, useStyles} from '../../design/theme';
import {
  DayDivider,
  FloatingDayPill,
  MessageRow,
  PendingRow,
  UnreadDivider,
  WorkingRow,
  type MessageRowActions,
} from './MessageRow';
import {ResendAllBar} from './ResendAllBar';
import type {SendFailureKind} from '@momo/core/features/connection/sendFailure';
import {resendAllOffer} from './resendAllOffer';
import type {SendFailure} from './sendMark';
import {AgentCallLine} from './AgentCallLine';
import {SystemLine} from './SystemLine';
import {SeatRequestCard} from './SeatRequestCard';
import {hostedSeatRequestCard} from '@momo/core/features/hostedAgents/seatRequestCard';
import {systemLineFaceMemberId, systemLineText} from '@momo/core/features/timeline/systemLine';
import {
  dedupeChannelNoticeTimelineItems,
  isSystemLineMessage,
  startGroupAfterSystemLine,
} from './systemLineRows';
import {HuddleRecordRow} from '../huddle/HuddleRecordRow';
import {huddleRecordOf} from '@momo/core/features/huddles/huddleModel';
import {bodyHasBubble, holdsSideChunk, withGroupEnds, type GroupEndCache, type WithGroupEnd} from './groupEnds';
import {isQuoteRedundant, messageAboveIds, resolveQuote} from '@momo/core/features/timeline/quote';
import {isStreamRunEnded} from '@momo/core/features/timeline/streamStop';
import {useEndedRuns} from '../agents/endedRuns';
import {useChannelRuns} from '../agents/agentRunProgressStore';
import {runsByTriggerMessage} from '@momo/core/features/agents/runStatusLine';
import {isOpenRunPhase} from '@momo/core/features/agents/runPhase';
import {runAsleep} from '@momo/core/features/agents/asleep';
import {callingSentence, triggerChip, type TriggerChip} from '@momo/core/features/agents/triggerChip';
import type {RunWithBundleSnapshot} from '@momo/core/features/timeline/requestBundle';
import {presentableRows} from '@momo/core/features/timeline/toolCallSettle';
import {dmAnswersInTalk, memberFor, memberNameParts} from '@momo/core/features/workspace/directory';
import {chipRepeats, hasRequestBundle, requestLoopIndex} from './requestLoop';
import {agentCardModel} from '@momo/core/features/timeline/agentCardModel';
import {wearsCometto} from '../agents/ComettoSpot';
import {ComettoWorkingRow} from './ComettoWorkingRow';
import {TalkWorkingRow} from './TalkWorkingRow';
import {RequestThinkingLine} from '../agents/RequestThinkingLine';
import {useRequestQuiet, WaitingSightContext, type WaitingSight, type WorkBelow} from '../agents/workBelow';
import type {AgentRunProgress} from '@momo/core/lib/api';

const noRefresh = async (): Promise<void> => {};

const NO_RUNS: readonly AgentRunProgress[] = [];
import type {ReactionChip} from '@momo/core/features/timeline/reactions';

type SeenItem = FoldedTimelineItem & HiddenRunFields;
type DisplayItem = WithGroupEnd<SeenItem | TypingItem> & {slotKey?: string};

/** 본류면 코어 판정(스레드로만 간 답글은 빠지고, 서버가 이 값을 모르면 오늘처럼 전부), 스레드 화면이면 든 행 전부 (#4888). */
function drawnRows(rows: Message[], mainFlow: boolean): Message[] {
  return mainFlow ? phoneMainFlowMessages(rows) : rows;
}
import type {DecisionOutcome} from '@momo/core/features/timeline/approvalDecision';
import type {ApprovalGate, ApprovalReceipt} from './approvalGate';
import {buildThreadContext, parentOf, rollupFor} from './threadContext';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {ListScrollLockContext} from './rowContexts';
import {leadFirst, ThreadLead, useLeadRoom} from './ThreadLead';
import {foldHiddenRuns, type HiddenRunFields} from '@momo/core/features/moderation/hiddenRuns';
import {foldAgentCalls} from '@momo/core/features/timeline/agentCall';
import {useHidden, useHiddenVerdict, useReveal} from '../moderation/hiddenContext';
import {HideAgain} from '../moderation/HiddenRow';
import {useShownRollup} from '../moderation/useShownRollup';
import {BubbleFlowCell, BubbleFlowField, useBubbleFlowField} from './bubbleFlow';
import {frameWithin, spreadContentHeight, spreadCovered, spreadFrame, spreadKeyOf, spreadMeasurable, useSpreadStage, type SpreadStage} from './searchSpread';
import {phoneMainFlowMessages} from '@momo/core/features/timeline/threadHome';
// 접기는 이제 **코어 정본**이다 (U4-6, #1102). 이 파일이 부르던 폰 로컬 판은
// 자기 머리말에 「정본 자리는 코어다」라고 적어 두고 폰에 있는 이유가 설계가
// 아니라 동시 작업임을 밝혀 두었다(#1100 이탈 1). 그 배치가 끝나면서 규칙·문구·
// **대리 착지 계약**이 그대로 올라갔고, 여기서는 임포트 경로만 바뀐다 — 규칙이
// 한 글자도 다르지 않다는 것은 `conversationHygiene.test.tsx` 가 단정한다.
import {
  foldDeletedRuns,
  foldedStandInIndex,
  type FoldedTimelineItem,
} from '@momo/core/features/timeline/deletedFold';

// =============================================================================
// The message list. **Forward — newest at the bottom.**
//
// ## The list runs forward, and that is a measured decision (spike #837 gate 5)
//
// On a physical iPhone 17, a reversed list moved a scrolled-back reader's
// position by 46–91px every time a message arrived, on all three libraries
// tried (FlatList, FlashList v2, @legendapp/list). The same data drawn forward
// measured 0px. The jump was never React Native's virtualisation — it was the
// reversal, inherited from other chat clients rather than chosen here.
// Mattermost patches React Native's own Fabric scroll view to live with it;
// this product does not have to. `__tests__/projectShape.test.ts` fails the
// build if that word reappears anywhere under `src/`.
//
// Forward buys the harder half for free: new messages land at the BOTTOM, so
// content only ever grows below the reader and the anchor cannot move. It costs
// the other half, which is the whole subject of the next section.
//
// ## Prepending older messages needs an explicit correction
//
// Loading history inserts rows ABOVE the reader. Without a correction the
// viewport keeps its offset while the content underneath it slides down, and
// the line being read jumps by a page. The web client solves this with
// react-virtuoso's `firstItemIndex`, lowered by exactly the number of inserted
// items in the same commit as the longer array.
//
// `maintainVisibleContentPosition` is the same idea, and — this is why it is
// the right answer rather than merely an available one — it corrects by KEY
// IDENTITY, not by count. `VirtualizedList.getDerivedStateFromProps` remembers
// the key at `minIndexForVisible`, finds that same key's new index in the next
// data array, and shifts by the difference; the native scroll view pins the
// matching subview and moves `contentOffset` by its frame delta.
//
// That distinction is exactly the trap `Timeline.tsx` warns about on web: the
// shift **cannot** be the page size. `items` is the DERIVED stream, so a 50
// message page can insert 51 rows when a day separator moves in with it, and a
// correction computed from the page size would be off by one row every time a
// page happened to cross midnight. Nothing here counts anything — the key does
// the work, so the derived rows are free.
//
// ### 어느 줄의 키로 아는가 (#5641, 실측)
//
// 여기에는 오래 「`minIndexForVisible: 0` 이고 그 0 이 요점이다. 가장 오래된 줄이라 그 키가 바뀌어야 앞에 붙은 것이다」라고 적혀 있었다. 틀렸다.
// 맨 앞 줄은 늘 날짜 줄(`day-<날짜>`)이라 **같은 날**의 쪽이 붙으면 키가 그대로이고, 목록은 붙은 줄을 모른 채 앞의 줄만 그려 둔다. 시뮬레이터로
// 잰 값(아이폰 17): 맨 위에서 4,000 ~ 6,100pt 아래로 밀리며 다음 쪽을 또 불렀고, 320pt 에서는 목록이 맨 아래로 날아갔다. 그래서 붙어도 남는 글
// 줄의 키로 안다(`KEEP_FROM_ROW`). 네이티브가 화면에서 실제로 붙드는 줄은 따로 정한다(`neutralAnchor.tsx` 「옛 쪽이 앞에 붙을 때」).
// `__tests__/timelineOlderHold.test.tsx` 와 `measure/older-hold.mjs` 가 지킨다.
//
// ## Why FlatList and not FlashList v2 / @legendapp/list
//
// All three render fine (the spike mounted 1,000 rows on each). FlatList wins
// on the one axis that matters here: it is the only one whose prepend
// correction is a documented contract with the native scroll view rather than a
// library's own emulation, it adds no dependency, and its behaviour is the one
// `maintainVisibleContentPosition` was built for. The spike's forward numbers
// also put Legend at 25px on prepend — the only non-zero forward reading anyone
// took — while FlatList's forward run failed to measure at all for a harness
// reason (`scrollToIndex` without `getItemLayout`), which is a gap in that
// harness and not evidence against the list. So this batch measures it
// properly instead of inheriting either result: see `measure/`.
// =============================================================================

// ## Following the tail is TWO rules, not one (iOS)
//
// Newly sent messages must stay visible above the composer without manual scrolling.
//
// The first rule was here and is right: **someone else talking must not move the
// reader.** Anyone scrolled back is READING, and yanking them to the bottom
// because a colleague typed is the same lost-place complaint the reversed list
// caused, arriving by a different route.
//
// The second rule was missing: **my own message always comes to me.** Sending is
// not something that happens to a reader, it is something they did, and the one
// thing they expect to see afterwards is the thing they just wrote. Treating the
// two the same is what produced the defect — opening the keyboard shrinks the
// list, `following` stops being true, and from then on the sender's own messages
// landed below the fold with no sign they had been sent at all.
//
// So a send scrolls unconditionally (`selfSendToken`), and it does so at the
// OPTIMISTIC insert rather than after the round trip: the echo is on screen
// immediately, and that is the moment it has to be visible.
//
// A third, quieter case belongs to the same rule: when the list itself gets
// shorter (the keyboard rising), a reader who WAS at the bottom must stay there.
// `onContentSizeChange` cannot see that — the content did not change, the
// viewport did — so the layout pass carries it.
//
// ## …and one `scrollToEnd` is not enough to honour it (goal RN-P3)
//
// owner kept seeing the defect from MID-history while it behaved near the tail.
// That split is the clue, and the reason is in `VirtualizedList` rather than
// here. Two facts, read out of `@react-native/virtualized-lists@0.86.2`:
//
//   `VirtualizedList.js:135` — `scrollToEnd` asks
//   `ListMetricsAggregator.getCellMetricsApprox(veryLast)` where the end IS, and
//   the row just sent has never been laid out. `ListMetricsAggregator.js:164`
//   answers such an index with `offset = highestMeasuredFrame.offset + length +
//   averageCellLength * gap` and `length = averageCellLength`. A GUESS, and the
//   further back the reader is, the wider the gap it is multiplied over.
//
//   `VirtualizedList.js:1010` — "Without getItemLayout, we limit our tail spacer
//   to the _highestMeasuredFrameIndex to prevent the user for hyperscrolling
//   into un-measured area". So the content is not merely mis-measured, it is
//   deliberately SHORTER than the data: the native scroll view clamps the jump
//   to a content end that does not include the message just sent. That is the
//   "접힌 아래" exactly — the row is below a floor the list is holding down.
//
// The list resolves this by itself given a second chance: landing there mounts
// the cells, measuring them extends the spacer, and the resulting content-size
// change is the signal to scroll again. `onContentSizeChange` above is already
// that second chance — and `onScroll` was destroying it. **Every intermediate
// position of a scroll TO the end is far FROM the end**, so the handler read
// this component's own travel as "the reader chose to read history" and cleared
// `following` before the correction could run.
//
// So a send takes the wheel for a bounded window (`CONVERGE_IDLE_MS`): while it
// holds, `onScroll` records geometry but does not revoke `following`. The reader
// takes it back the only way that means anything — `onScrollBeginDrag`, a finger
// on the glass. Neither a timer nor a finger is a guess about intent.
//
// A far send additionally corrects INSTANTLY rather than gliding, and that is
// arithmetic, not taste: each round trip through the clamp advances by about one
// viewport, so an animated round costs UIScrollView's fixed ~300ms and a hundred
// rows would take five seconds of smear. Instant rounds cost a frame each. Near
// the tail there is no clamp to climb, so the glide that shipped stays.
//
// ## What this is NOT (checked, because the ticket suspected it)
//
// The keyboard shrinking the list. It no longer can: RN-P2 moved
// `ConversationLayout` from an animated `paddingBottom` to a `translateY`, so a
// raised keyboard SLIDES this list at constant height. `__tests__/timelineFollow`
// pins that the resize path still behaves, but it is not the road to this
// defect — the defect reproduces with the keyboard down, from mid-history, and
// the reproduction is `__tests__/timelineFollow`'s 「따라가다 만다」 case.

// ## A conversation shorter than the screen has to sit at the BOTTOM (goal RN-U1)
//
// In short threads with the keyboard open, newly sent messages must not be
// pushed above the header out of view until the keyboard closes.
//
// The ticket read this as the RN-P3 defect reaching a surface the fix had missed,
// and that is not what it is — RN-P3's correction is in THIS component, and
// `ThreadPanel` has passed `selfSendToken` since the day it was written
// (`__tests__/threadSelfSend.test.tsx` holds that). The arithmetic says something
// else, and it says it about any short conversation rather than about threads:
//
//   A `FlatList` whose content is shorter than its viewport draws that content at
//   the TOP and has nothing to scroll — `scrollToEnd` is a no-op, correctly.
//   `ConversationLayout` meanwhile lifts the whole pane by the keyboard's height
//   under an `overflow: 'hidden'` clip, so the top of the list travels up under
//   the header and is cut off. On an iPhone 17 that lift is 302pt (336 keyboard −
//   34 home indicator), the list's top edge sits at ~103pt (safe area + header),
//   and a thread holding a root and one reply is ~120pt of content. Every one of
//   those points ends up at a negative window y. The conversation is not below
//   the fold, it is ABOVE the screen — which is exactly the sentence, and exactly
//   why closing the keyboard brought it back.
//
// A thread is where it bites first because a thread is nearly always short, but
// nothing here is about threads: a channel with three messages does the same, and
// that is the one a person meets on their first day.
//
// So the content container grows to the viewport and packs to the end. When the
// content is TALLER than the viewport — every established channel — `flexGrow`
// has no free space to hand out and this changes nothing at all, which is why it
// can be turned on for both surfaces without re-earning RN-P3's numbers. When it
// is shorter, the rows sit on top of the composer where a lift cannot reach them.
// It is also what every messenger does with a new conversation, for this reason
// rather than for a stylistic one.
const CONTENT_ALIGNMENT = {...PULL_FILL, justifyContent: 'flex-end'} as const;

// RN 0.86의 FlatList는 scroll/refresh props만 바뀌어도 renderItem을 새 함수로 감싼다.
// 당김 컨트롤의 연결 상태·로더·고지는 셀 데이터가 아니다. RN의 renderer memo를 켜서
// renderItem/extraData가 바뀔 때만 셀로 전달한다. legacy TS 표에는 없는 RN 정식 prop이다.
const MEMOIZED_ITEM_RENDERER = {strictMode: true};

/** How near the bottom still counts as "following", in points. */
const FOLLOW_THRESHOLD_PX = 120;

/**
 * How long a send may keep the scroll position WITHOUT getting closer, in ms.
 *
 * This was a flat 1,200ms deadline until the simulator measured it. From 155
 * rows back the correction was still climbing when the clock ran out, and
 * `measure/` read 2,385px of conversation still below the fold — a fix that
 * worked everywhere except the case it was written for.
 *
 * The rounds are not the slow part; each is one frame. The limit is that a round
 * can only advance as far as the list has MEASURED, and `VirtualizedList`
 * measures on its own schedule — `maxToRenderPerBatch` 10 rows every
 * `updateCellsBatchingPeriod` 50ms. 155 rows is therefore a second and a half of
 * batches no matter how often it is asked to scroll.
 *
 * So the bound is behavioural instead of a constant: keep going while the
 * distance to the end is shrinking, stop when it stops. A send from two rows
 * back finishes in two frames and never reaches this; a send from the far end
 * takes as long as the list needs and not a frame longer; a send that is getting
 * nowhere gives up in 400ms rather than holding the list to a number someone
 * once guessed.
 */
const CONVERGE_IDLE_MS = 400;

/**
 * The backstop, in ms. Nothing should reach it — arriving ends the correction
 * and so does making no progress. It is here because a scroll position that
 * cannot be got back is a worse defect than the one being fixed, and
 * `onScrollBeginDrag` (a finger) must not be the only way out.
 */
const CONVERGE_MAX_MS = 4000;

/** Close enough to the end that another correction would move nothing. */
const ARRIVED_PX = 1;

/** How far the scroll has to advance to count as getting somewhere. */
const PROGRESS_PX = 1;

/**
 * How long the content must hold still before an entry may call itself
 * arrived, in ms (#2604).
 *
 * An entry that stands on the end of what the list has measured so far is not
 * at the end of the room: `VirtualizedList` keeps rendering the rest in batches
 * (`maxToRenderPerBatch` 10 rows per `updateCellsBatchingPeriod` 50ms), and each
 * batch moves the end. The loop used to declare arrival in the gap between two
 * batches, release, and leave the next batch to the follow path — a glide whose
 * first report is still far from the end reads as "the reader left" and
 * revokes `following`. Measured (Release, a 120-row room): released at 3425.3
 * of a content that went on growing to 9600.7 for another 402ms, and stopped at
 * 4986.7.
 *
 * The batches in that entry arrived 57–68ms apart once the list sat on the end
 * (content reports at +160, +226, +294, +361, +428, +490ms). 150ms is more than
 * two of those gaps, so a quiet window this long means the batches have
 * stopped rather than paused. Growth is read from EVERY report that carries a
 * content length (`noteGeometry`), not only `onContentSizeChange`: a scroll
 * event can carry a length the content report has not announced yet (the same
 * entry: scroll reports at 1606.3 while the last content report said 1543), and
 * a window that listened to one of them would miss what the other saw first.
 *
 * A device slower than that — batches more than this apart — can still release
 * between two of them. `holdLanding` covers the entry after it arrives for
 * that reason (see there).
 */
const ENTRY_QUIET_MS = 150;

/** 방금 부른 글 아래에 줄이 설 자리를 비워 두는 시간. 실행 소식의 첫 읽기가 이 안에 온다. */
const REQUEST_SLOT_WAIT_MS = 15_000;

/**
 * 진입 베일이 목록을 가리는 시간의 상한 (#5403). 진입이 앉기(`settleEntry`)를 기다리다 이 시간이 지나면 어떤 이유로든 목록을 보인다 - 앉음의 신호가
 * 오지 않는 길(진입이 앉기 전에 끊긴 수렴, 짧아서 움직일 것이 없는 목록)이 있어도 베일이 목록을 영영 가리지 않는다. 시뮬레이터 실측(`DM-STEADY-ENTER`, 영상):
 * 목록이 마운트해 베일이 걷힐 때까지 약 0.27초(진입 수렴 `chasingTail` 이 켜져 있는 동안은 약 0.2초)이고, 느린 기기의 수렴은 0.5초 안쪽이다.
 */
const ENTRY_VEIL_MAX_MS = 500;

/** 베일이 서 있는 동안 목록의 스타일: 그리지 않는다(자리·크기·네이티브 보고는 그대로 - 진입 수렴은 보이지 않는 채로 한다). */
const ENTRY_VEILED_STYLE = {opacity: 0} as const;
/**
 * 목록이 입력창 밑으로 들어가는 길이(#8126). 지나간 줄이 알약 뒤로 비치게 목록을 이만큼 길게 깔고, 꼬리 칸에도 같은 만큼을 더한다 — 창과 내용이 함께
 * 늘어나므로 끝까지의 거리 · 따라가기 · 「최신으로」 · 마지막 줄의 자리는 그대로다. 입력창이 자라도 이 값은 변하지 않는다(그 뒤는 옅은 바닥이 덮는다,
 * `ConversationLayout` 의 `composer-fade`). `overflow: 'visible'` 은 쓸 수 없다: 레이아웃 엔진이 내용의 길이를 창 높이로 눌러 목록이 밀리지 않는다.
 */
export const UNDER_DOCK = 96;
/** 접힌 대화에서 고른 말풍선을 앉히는 데 쓰는 가장 긴 시간(#8126). 넘으면 선 자리에서 펼친다. */
const LANDING_MAX_MS = 1200;
/** 이만큼 안이면 제자리다. */
const LANDING_SLACK_PX = 0.75;

const UNDER_DOCK_STYLE = {marginBottom: -UNDER_DOCK} as const;
const UNDER_DOCK_ROOM = {height: UNDER_DOCK} as const;
const UNDER_DOCK_INDICATOR = {bottom: UNDER_DOCK} as const;

/** 대화를 불러오는 중이라는 말. 불러오는 화면과 진입 베일이 같은 한 줄을 쓴다(베일이 서는 동안 사람은 불러오는 화면이 이어진다고 본다). */
const LOADING_KEY = 'chat.timeline.loading' as const;

/**
 * 「앞에 붙었다」를 알아보는 줄의 번호(`minIndexForVisible`, 위 머리말의 「어느 줄의 키로 아는가」).
 *
 * 목록 부품은 이 번호의 줄 키를 기억했다가, 줄 수가 바뀌면 그 키를 새 목록에서 찾아 옮겨 간 만큼 그려 둘 범위를 옮긴다. 앞의 셋(날짜 줄 · 안 읽은 곳 ·
 * 첫 글)은 쪽이 붙을 때 제자리에 남거나(같은 날의 날짜 줄) 자리를 옮기거나(구분선) 없어진다(앞 쪽의 승인 카드가 품는 결과 줄 · 묶이는 지운 글).
 *
 * **한 목록에서 번호는 늘 같아야 한다.** 줄 수가 바뀌는 렌더에 번호가 다르면 부품은 그 차이만큼 범위를 잘못 옮기고, 오지 않을 스크롤 보고를 기다리느라 새
 * 글을 그리지 않는다. 그래서 먼 전송 · 진입이 가는 동안에도 부품에게서는 떼지 않고 네이티브에게서만 뗀다(`AnchoredScrollView` 의 `released`).
 */
const KEEP_FROM_ROW = 3;

/** 든 내용이 이만큼의 화면이 안 되는 방에 옛 쪽이 붙으면, 줄이 이만큼 안인 동안 모두 그려 둔다(`drawWhole`). 한 쪽은 글 50개다. */
const SHORT_ROOM_SCREENS = 2;
const WHOLE_PAGE_ROWS = 80;

/**
 * 같은 보정에 **짧은 대화**가 더하는 것 (#8126). 내용이 창을 못 채우는 동안(`fits`)만 쓴다.
 *
 * 짧은 대화는 아래로 몰려 앉는다(`CONTENT_ALIGNMENT`). 새 줄이 서면 앞 줄들이 그 높이만큼 위로 옮겨 가고, 위 보정은 그것을 「읽던 줄이
 * 밀렸다」로 읽어 `contentOffset` 에 그만큼을 clamp 없이 더한다(−55 · −61). 내용의 길이는 그대로라(창과 같다) `onContentSizeChange` 가
 * 오지 않고, 따라가기도 안착 확인도 돌지 않는다: 새 글이 입력창 뒤에 숨은 채 남는다. 글 두 개짜리 1:1 에 상대가 다섯 번 쓰면
 * 55 · 96 · 137 · 178 · 219pt 로 쌓여 다섯 개가 모두 안 보였다.
 *
 * 짧은 대화가 쉴 자리는 0 하나뿐이다. 그래서 보정 바로 뒤에 네이티브가 0 으로 활강하게 한다: 줄이 선 그 커밋에서 바로 시작하므로 새 줄이
 * 아래에서 밀려 올라오는 것으로 보인다(긴 대화의 `followGlide` 와 같은 모습). 문턱은 「지금 자리가 이보다 위면」이라 짧은 대화의 어떤 자리도
 * 넘지 않는 큰 값이다.
 *
 * prop 을 떼는 길(`undefined`)로는 풀지 않는다: 짧던 대화가 길어지는 바로 그 커밋에서 뗐다 붙이게 되고, 그것이 #2586 · #4689 의 낡은
 * 앵커다. 더하든 빼든 prop 은 서 있으므로 오가도 앵커가 이어진다.
 */
const SHORT_RESTS_AT_TOP = {autoscrollToTopThreshold: 100_000} as const;

// =============================================================================
// ## 셀은 prop 이 빠져도 제 네이티브 뷰를 지킨다 (#2586, 실측)
//
// 증상: 화면보다 긴 첫 페이지에 스레드·승인 행이 섞인 방을 열면 목록 자리가 통째로
// 빈다. iPhone 13 mini(375pt)·Release·목 서버의 이슈 9행(#배포)에서 잰 값:
//
//     진입 수렴 도착 422.7(= 콘텐츠 952 − 창 529.3) → 풀림 → 2ms 뒤 스크롤 보고 1336.3
//
// 끝을 913.7pt 넘었고, 렌더 범위는 0–9 전부인데 창에 걸린 행은 0개였다. 이분 탐색의
// 방 여덟 개가 모두 **꼬리의 y − 첫 셀의 y** 만큼 밀렸다(배포 944 − 30.3, 잡담 2행
// 521.3 − 371.3 = 150, 승인 카드 둘 521.3 − 90 = 431.3 …) — 행의 종류가 아니라 첫
// 페이지가 한 배치(10행) 안에 드는가가 갈랐다. 평범한 글 14행만 반대로 24.3pt 모자랐다.
//
// 기전 — lldb 로 네이티브 앵커를 직접 읽어서 가렸다:
//
//   1. 먼 이동은 `maintainVisibleContentPosition` 을 뗐다 붙인다(`chasingTail`).
//   2. RN 의 `ScrollView.js:1732` 는 **같은 prop 의 유무로** 콘텐츠 자식의 납작화를
//      정한다: `collapsableChildren={!preserveChildren}`, `preserveChildren =
//      maintainVisibleContentPosition != null`. 떼는 커밋에서 `VirtualizedList` 의 셀
//      래퍼가 전부 납작해져 네이티브 뷰가 Fabric 의 재활용 풀로 가고, 붙이는 커밋에서
//      그 풀에서 **다른 자리로** 다시 나온다.
//   3. 네이티브 MVCP(`RCTScrollViewComponentView.mm`)는 앵커를 뷰의 약한 포인터와
//      그때의 frame 으로 들고 있다. 다시 붙는 트랜잭션은 앵커를 새로 기록하지 않고
//      (`willMount` 는 아직 빠진 prop 을 본다) 「그 뷰의 지금 frame − 기록한 frame」을
//      contentOffset 에 clamp 없이 더한다. 그 뷰가 다른 행의 것이 됐는지 보는 tag
//      검사(:1086)는 `enableViewCulling` 일 때만 돈다 — 기본값은 꺼짐이다.
//
//   잰 사슬(잡담 2행): 앵커 = 오늘 구분선의 뷰(tag 740, y 371.33) → 뗀 뒤 그 뷰가 풀에
//   있다(tag 0, 콘텐츠 밖) → 붙인 트랜잭션에서 **꼬리의 뷰로** 돌아왔다(tag 804, y
//   521.33) → 오프셋 0 → 150. 9행 방에서는 같은 식으로 944 − 30.3 = 913.7.
//
// 그래서 셀 래퍼가 prop 과 무관하게 **언제나 제 뷰를 지킨다**. 쉬는 동안(prop 이 붙어
// 있는 동안) 래퍼는 원래 뷰였으므로 쉬는 목록은 한 픽셀도 달라지지 않고, 달라지는 것은
// 이동 동안 래퍼가 풀로 가지 않는다는 것 하나다 — 앵커가 가리키는 뷰가 붙는 순간에도
// 같은 행이다. 잰 결과: 방 여덟 개 모두 끝에 픽셀 단위로 앉았고, 14행의 −24.3 도 0이
// 됐다.
//
// **토글은 그대로 둔다.** prop 을 아예 떼지 않는 판(실험 A)도 방 여덟 개를 고쳤지만,
// 그것은 RN-P3 가 잰 먼 이동의 설계를 바꾸는 일이다. 그 판에서는 먼 홉 한 번이
// 4,808pt 되밀렸다가 다음 홉에 돌아왔고, 전송 뒤 끝에 앉은 목록의 콘텐츠가 ±9.3pt 로
// 2분 가까이 되풀이 흔들렸다(둘 다 원인 미규명).
//
// ## 다시 붙을 때 무엇이 남고, 모드마다 무엇이 막는가 (#2586 R1 H-1·M-1, 실측)
//
// 다시 붙는 트랜잭션은 여전히 **뗄 때 기록한 앵커**의 이동량을 더한다. 이제 그 앵커는
// 같은 행이지만, 그 행이 이동 동안 실제로 움직인 만큼은 그대로 더해진다.
//
//   - **진입**(`entry`): 앵커는 0번 셀이다(목록이 오프셋 0 에서 서고 첫 트랜잭션이
//     기록한다). `VirtualizedList` 는 첫 `initialNumToRender` 개 셀을 렌더 마스크에서
//     빼지 않으므로(`_createRenderMask`, VirtualizedList.js:531-536) 그 뷰는 재활용되지
//     않고, 그 위에는 머리뿐이다 — 이동량 0. 그 0 을 깨던 것은 진입 수렴 중에 붙는 옛
//     페이지였다(오프셋 0 에서 서는 순간 `onStartReached` 가 곧바로 불렀다): 0번 셀이
//     61번으로 밀려 렌더 창 밖에서 언마운트되고, 머리는 16→36→30.3pt 로 바뀌었다. 잰
//     값: 120행 방(첫 페이지 50)에서 다시 붙을 때 +849.7pt, 그때의 끝을 36pt 넘었다.
//     **이제 옛 페이지는 진입이 앉은 뒤에만 부른다**(`olderReady`, #2604) — 진입 동안
//     0번 셀이 다른 행이 되지 않고 머리도 그대로다. 남는 이동량은 작다: 잰 값(120행·
//     200행 방, 7/7)으로 0번 셀이 이동 동안 9.3pt 내려가(표본 17.7 → 25.3) 다시 붙을
//     때 +9.3pt, 끝을 9.3pt 넘었다. 그래서 도착 뒤에는 먼 전송과 같은 `holdLanding` 이
//     선다 — 첫 틱(+50–67ms)이 끝으로 되돌렸다. 배치가 `ENTRY_QUIET_MS` 보다 뜸한 느린
//     기기에서 도착 뒤에 자라는 끝도 같은 유지가 받는다.
//   - **먼 전송**(`send`)·**먼 「최신으로」**(`latest`): 앵커는 이동이 시작될 때 창 맨
//     위의 행이다. 이동 동안 렌더 창이 끝으로 내려가면 그 행 위의 스페이서가 셀별
//     기록으로 다시 셈해지고 그 아래 행이 함께 움직인다. 잰 값: 다시 붙을 때 밀린 양
//     −30.6pt(120행)·−78.3pt(200행). 120행 실행에서 16ms 표집으로 잡은 앵커 행 자체의
//     이동은 −20.6pt 였다 — 표집 사이의 변화까지 더해진 것이 −30.6 이다.
//     도착한 목록이 그만큼 끝에서 밀려나므로 `holdLanding` 이 도착 뒤
//     `LANDING_HOLD_MS` 동안 손가락 없는 이동을 끝으로 되돌린다. 전송이 이 보호를 받는
//     것은 R1 H-1 부터다 — 「내 메시지는 나에게 온다」.
//   - **가까운 전송·「최신으로」**: prop 을 떼지 않으므로 낡은 앵커가 없다.
//   - `converge` 의 넘침 되돌림은 **수렴 라운드 안에서만** 돈다. 다시 붙는 것은 풀린
//     뒤라서 그 밀림을 보지 못한다.
//
// 완전한 수리는 네이티브(앵커의 tag·superview 검사를 컬링과 무관하게)이고, 이 앱의 RN
// 코어는 prebuilt(`React-Core-prebuilt`)다.
// =============================================================================
/** 보이는 행 가운데 메시지 줄의 seq 범위(#5885). 메시지 줄이 없으면 `null`. */
function seqRangeOfTokens(
  tokens: readonly ViewToken<DisplayItem>[],
): {firstSeq: number; lastSeq: number} | null {
  let firstSeq: number | null = null;
  let lastSeq: number | null = null;
  for (const token of tokens) {
    const item = token.item;
    if (item === null || item === undefined || item.kind !== 'message') continue;
    const seq = item.message.seq;
    if (firstSeq === null || seq < firstSeq) firstSeq = seq;
    if (lastSeq === null || seq > lastSeq) lastSeq = seq;
  }
  return firstSeq === null || lastSeq === null ? null : {firstSeq, lastSeq};
}

function TimelineCell({
  // `VirtualizedList` 가 식별용으로 넘기는 값들 — 네이티브 뷰의 prop 이 아니다.
  cellKey: _cellKey,
  index: _index,
  item,
  ...cell
}: CellRendererProps<DisplayItem>): React.JSX.Element {
  return <BubbleFlowCell {...cell} spreadKey={item.kind === 'message' ? spreadKeyOf(item.message.id) : item.key} />;
}

/**
 * 반응이 하나도 없는 표면이 매번 새로 만들던 빈 맵.
 *
 * `reactions ?? {}` 를 `renderItem` 안에서 쓰면 호출마다 새 객체가 생기고, 그
 * 객체는 `chipsFor` 를 거쳐 새 배열이 된다. 상수 하나면 그 사슬이 끊긴다.
 */
const NO_REACTIONS: ReactionMap = {};
const NO_CHIPS: ReactionChip[] = [];
const NO_MESSAGES: Message[] = [];
/** 같은 이유의 상수 (이슈 #1112). */
const NO_PINS: PinMap = {};
/** 남는 메아리가 없는 상태 — 매번 새 빈 배열이면 효과가 매 렌더 다시 걸린다. */
type LingeringEcho = EchoItem & {settling: boolean};
const NO_ECHOES: readonly LingeringEcho[] = [];

/**
 * 측정 seam 이 남기는 스크롤 기록 한 줄 (#4613). 앱에서는 아무도 읽지 않는다 — 하네스가 `scrollLogRef` 에 배열을 꽂을 때만 쌓인다.
 *
 * `s` = 목록이 스크롤 보고를 한 번 받았다. `user` 는 그 보고가 **손가락의 것인가**(손가락이 목록을 잡은 동안이거나 손가락이 끈 뒤의
 * 관성 자격이 서 있는 동안 — 날짜 알약이 서는 조건과 같은 판정)이고, 아니면 이 목록이 스스로 낸 이동(진입 수렴·바닥 맞춤·따라가기)이다.
 * `pin` 은 이 목록이 낸 이동이 지금 쥐고 있는 창(`scrollPinUntilRef`)이다.
 * `c` = `maintainVisibleContentPosition` 을 뗐다(`on`) 붙였다(`!on`)(`chasingTail`).
 * `n` = 중립 앵커(`neutralAnchor.tsx`)가 섰다(`on`) 평상으로 돌아왔다(`!on`) — 먼 「최신으로」는 prop 을 떼지 않고 이것을 켠다(#4689).
 */
export type ScrollLogEntry =
  | {k: 's'; t: number; y: number; content: number; view: number; user: boolean; pin: boolean}
  | {k: 'c'; t: number; on: boolean}
  | {k: 'n'; t: number; on: boolean};

/** 측정 seam 이 읽는 필 판정 (#1892). 앱에서는 아무도 읽지 않는다. */
export interface PillState {
  /**
   * 목록이 위 필을 세우기로 했다. 키보드가 판을 들어 올린 동안에는 그 자리가
   * 스스로 물러나고(`JumpPillDock`, R1 M-4) 이 값은 그것을 모른다 — 하네스의 두
   * 앵커 판독은 키보드가 내려간 판에서 읽는다.
   */
  unread: boolean;
  latest: boolean;
  relation: 'above' | 'in' | 'below' | 'absent' | null;
  latched: boolean;
  /** `seen@<offset>` = 창 안에서 봤다 · `pressed` = 위 필을 눌렀다. */
  latchNote: string | null;
  settled: boolean;
  /** 떠 있는 날짜가 지금 서 있다 (#4331 — 프로그램이 낸 스크롤에는 서지 않는지 재는 seam). */
  day: boolean;
}

/** 아직 아무 행도 보고되지 않았다. 빈 배열 하나를 모두가 나눠 쓴다. */
const NO_KEYS: readonly string[] = [];

/**
 * 같은 방인가 (#1892 R1 H-1). 호출자가 방을 알려 주지 않는 표면(스레드 패널·측정
 * 하네스)은 방이 하나뿐이므로 `undefined` 끼리는 같다. 와이어가 id 의 대소문자를
 * 섞어 보내므로 문자열 비교가 아니라 `uuidEq` 다.
 */
function sameChannel(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return uuidEq(a, b);
}

/**
 * 점프가 데려간 행을 찾지 못하면 얼마 동안 다시 볼지, ms (#1892 R1 M-3).
 *
 * 행은 목록이 그 자리에 도착해 셀을 붙여야 생긴다. `scrollToIndex` 가 한 번 실패해
 * 회복 경로를 타면 두 프레임이 더 든다. 1초면 그 둘을 넉넉히 덮고, 그보다 늦게
 * 초점이 옮겨 가면 사람이 이미 다른 곳을 만지고 있을 때다.
 */
const FOCUS_WAIT_MS = 1000;

/** 목록의 가장 아래 메시지 행 — 「최신으로」가 착지하는 행. */
function lastMessageId(items: readonly FoldedTimelineItem[]): string | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind === 'message') return item.message.id;
  }
  return null;
}

/** 구분선 바로 아래의 첫 메시지 행 — 「안읽음으로」가 초점을 두는 행(웹과 같다). */
function firstMessageIdAfter(
  items: readonly FoldedTimelineItem[],
  from: number,
): string | null {
  for (let index = from + 1; index < items.length; index += 1) {
    const item = items[index];
    if (item.kind === 'message') return item.message.id;
  }
  return null;
}

/**
 * 「보인다」의 문턱 (#1892). 한 픽셀이라도 창에 걸리면 보인다 — 웹이 구분선에
 * 거는 IntersectionObserver 의 `threshold: 0` 과 같은 판정이다(「한 픽셀이어도
 * 소멸」). `FlatList` 는 이 객체가 도중에 바뀌는 것도 허락하지 않으므로 상수다.
 */
const PILL_VIEWABILITY = {itemVisiblePercentThreshold: 0} as const;

/**
 * 떠 있는 날짜가 가리킬 날 (DS2-4 #2716 규격).
 *
 * 창의 **맨 위 행**이 속한 날 — 그 행에서 위로 가장 가까운 날짜 구분선이다. 그
 * 구분선이 이미 창 안에 보이면 `null`: 같은 날이 목록 안과 위에
 * 두 번 서지 않는다(Buzz 도 목록 안 날짜가 올라가 사라진 뒤에야 위에 뜬다).
 *
 * 필 판정과 같은 규율로 **키**로 센다(`relationFromKeys` 머리말) — 옛 페이지가 위에
 * 붙어 첨자가 밀려도 보이는 행 집합은 그대로다.
 */
export function floatingDayFor(
  items: readonly FoldedTimelineItem[],
  viewableKeys: readonly string[],
): {key: string; atMs: number} | null {
  if (viewableKeys.length === 0) return null;
  const visible = new Set(viewableKeys);
  const top = items.findIndex(item => visible.has(item.key));
  if (top < 0) return null;
  for (let index = top; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind === 'day') {
      return visible.has(item.key) ? null : {key: item.key, atMs: item.atMs};
    }
  }
  return null;
}

/**
 * 떠 있는 날짜가 손을 뗀 뒤 머무는 시간, ms (DS2-4 검수 B-1).
 *
 * DS2-4 규격은 스크롤 **중** 상단 고정이다. 첫 판은 맨 위 구분선이 창 밖이면
 * 쉬는 화면에서도 늘 떠 있어서, 창 맨 위 줄의 글자를 영구히 덮었다. 이제 날짜는
 * 손가락이 목록을 잡는 순간 서고, 관성까지 멈춘 뒤 이만큼 머물다 물러난다 — 방금
 * 어디까지 왔는지 읽을 틈이다.
 */
export const DAY_PILL_LINGER_MS = 1200;

/**
 * 손가락이 뗀 뒤 관성이 시작하기를 기다리는 시간(ms, #4331). UIKit 은 `scrollViewDidEndDragging` 직후 같은 호출 안에서
 * `scrollViewWillBeginDecelerating` 을 보내므로 두 이벤트는 사실상 붙어 온다 — 이 시간은 JS 가 바쁜 순간의 여유일 뿐이다.
 */
export const DRAG_MOMENTUM_GRACE_MS = 150;

function sameFloatingDay(
  a: {key: string} | null,
  b: {key: string} | null,
): boolean {
  return a === b || (a !== null && b !== null && a.key === b.key);
}

/**
 * 목록이 보인다고 한 **키**들로 구분선의 자리를 판정한다.
 *
 * 첨자가 아니라 키인 이유: 옛 페이지가 위에 붙으면(prepend) 같은 행들의 첨자가
 * 통째로 밀리는데, 보이는 행 집합은 그대로라 목록은 새 보고를 하지 않는다. 첨자를
 * 들고 있으면 그 순간부터 판정이 페이지 크기만큼 어긋난다 — 이 파일 머리말이
 * 「세지 말고 키로」라고 적어 둔 바로 그 함정이다.
 */
function relationFromKeys(
  items: readonly FoldedTimelineItem[],
  keys: readonly string[],
): DividerViewportRelation | null {
  const dividerAt = items.findIndex(item => item.kind === 'unread');
  if (dividerAt < 0) return 'absent';
  if (keys.length === 0) return null;
  const wanted = new Set(keys);
  const visible: number[] = [];
  items.forEach((item, index) => {
    if (wanted.has(item.key)) visible.push(index);
  });
  return dividerRelation(dividerAt, visible);
}

// =============================================================================
// 셀 계측 seam (goal RN-P2a / #997)
//
// `MessageRow` 의 계수기가 재는 것은 **행 본문**이고, 그것은 memo 아래층이다. 이
// 계수기는 그 위층을 잰다: `renderItem` 이 몇 번 불렸는가 = 몇 개의 셀이 bail-out 을
// 잃었는가. 둘이 따로 있어야 수리가 **어느 층**을 산 것인지 말할 수 있다 — 행 memo
// 하나만 있어도 행 렌더 수는 0으로 떨어지지만, 그 위에서는 여전히 셀마다 엘리먼트가
// 만들어지고 비교가 돈다.
// =============================================================================

let renderItemCalls = 0;

/** `renderItem` 이 불린 총 횟수 = 다시 그려진 셀의 수. */
export function timelineRenderItemCount(): number {
  return renderItemCalls;
}

/** 계측 구간의 시작점. */
export function resetTimelineRenderItemCount(): void {
  renderItemCalls = 0;
}


// ## …and keeping the position fights a long scroll (goal RN-P3, measured)
//
// The correction above still could not finish from far back, and two guesses at
// why were both wrong before the harness was asked. Sampling the list's own
// geometry every 100ms through a send from 134 rows back gave the answer in one
// line:
//
//     오프셋 13589→15450(최대 15452) · 콘텐츠 13968→19677(최대 19681)
//
// The scroll advances. The content it is chasing is real and already reported by
// the scroll view. And the scroll stops 3,847px short of content that exists —
// so nothing is missing and nothing is mis-estimated; something is holding the
// offset back. The only thing that holds a `contentOffset` back in this list is
// `maintainVisibleContentPosition`, which is doing exactly its job: it pins the
// first visible subview, and a long programmatic scroll changes what is above
// the viewport on every round, so every round is met with a compensating
// adjustment.
//
// The two features are both right and they want opposite things. They do not
// have to want them at the same time: the correction is bounded, runs toward the
// END, and cannot overlap a prepend (`onStartReached` needs the reader at the
// TOP). So the pin comes off for the length of the correction and goes straight
// back on. `__tests__/timelineRender.test.tsx` still holds the resting value,
// because that is the one every other moment of this list's life uses.
//
// **Taking it off has a side effect this note did not know about** (#2586,
// measured). The same prop decides whether the content view's children are
// flattened (`ScrollView.js:1732`), so every toggle rebuilt every cell's native
// view, and the anchor MVCP replayed on the way back belonged to another row —
// on the nine-row room that scrolled the list 913.7pt past its end, a blank
// screen. `TimelineCell` keeps each cell's view through the toggle; the note
// above it has the numbers, the reason the toggle itself stays, and what the
// re-attach still does per travel (a far send is now held at the end for it —
// `holdLanding`).

/**
 * How long to leave between correction rounds, in ms.
 *
 * Matched to `VirtualizedList`'s own `updateCellsBatchingPeriod` (50ms), because
 * that is the rate at which new content can appear: a round can only advance as
 * far as the list has measured, so asking more often than it measures buys
 * nothing. It also costs something — every correction emits a scroll event, and
 * a list kept permanently in motion is a list whose batched render keeps being
 * rescheduled. One round per batch is the fastest cadence that is not fighting
 * the thing it is waiting for.
 */
const CONVERGE_ROUND_MS = 50;


/**
 * What the list last said about itself. Kept because the two questions a send
 * has to answer — "how far am I from the end" and "have I arrived" — are
 * answerable only from the scroll view, and asking React for them re-renders a
 * list in the middle of scrolling it.
 */
export interface TimelineGeometry {
  offsetY: number;
  contentHeight: number;
  viewportHeight: number;
}

/**
 * `null` when the list has not reported both halves yet, which is NOT the same
 * as zero — a zero distance reads as "already at the end" and would skip the
 * correction the caller asked for.
 */
function distanceToEnd(geometry: TimelineGeometry): number | null {
  if (geometry.contentHeight <= 0 || geometry.viewportHeight <= 0) return null;
  return geometry.contentHeight - (geometry.offsetY + geometry.viewportHeight);
}

/** 내용이 창을 못 채운다(또는 딱 맞는다) — 짧은 대화. 재지 못했으면 거짓이다. */
function contentFits(geometry: TimelineGeometry): boolean {
  return (
    geometry.contentHeight > 0 &&
    geometry.viewportHeight > 0 &&
    geometry.contentHeight <= geometry.viewportHeight + ARRIVED_PX
  );
}

/**
 * 끝을 따라가는 자리인가. 끝에서 `FOLLOW_THRESHOLD_PX` 안이거나, 내용이 창을 못 채운다 — 짧은 대화에는 떠날 곳이 없으므로 새 줄을
 * 밀어 올리는 동안의 거리(`SHORT_RESTS_AT_TOP`)는 사람이 떠난 것이 아니다(#8126).
 */
function followsEnd(geometry: TimelineGeometry, left: number): boolean {
  return left <= FOLLOW_THRESHOLD_PX || contentFits(geometry);
}

/** The offset at which the window's last pixel is the content's last pixel. */
function contentEnd(geometry: TimelineGeometry): number {
  return Math.max(0, geometry.contentHeight - geometry.viewportHeight);
}

/**
 * How long a travel that took the prop off keeps the list on the end after
 * arriving, in ms — 「최신으로」 (#1892), a far send (#2586 R1 H-1) and an entry
 * (#2604). Long enough to outlast the adjustment measured in `holdLanding` (it
 * came one round after release) and the batches an entry releases between on a
 * slow device; short enough that nobody could have meant to scroll in it — and
 * a finger ends it at once anyway (`onScrollBeginDrag`).
 */
const LANDING_HOLD_MS = 600;

/** UIKit's animated `setContentOffset` is ~300ms; wait for it to be down. */
const GLIDE_SETTLE_MS = 350;

/**
 * 따라가기가 낸 명령이 끝에 **앉았는지** 다시 묻는 시계 (#5310, `armSettle`).
 *
 * 창·콘텐츠·도크가 바뀐 **마지막** 사건 뒤 이만큼(ms) 조용하면 한 번 묻는다. 길게 잡을 까닭이 없다 — 묻는 일은 가볍고(끝에 있으면 명령이 안 나간다), 짧을수록 모자란 채 서 있는
 * 시간이 짧다. 활강(`GLIDE_SETTLE_MS`)·핀이 아직 돌면 그동안은 미룬다.
 */
const SETTLE_CHECK_MS = 120;
/** 아직 움직이는 중이라 미룬 횟수의 상한 — 끝나지 않는 움직임이 확인을 영원히 붙잡지 않는다(12 × `SETTLE_CHECK_MS` ≈ 1.4초). */
const SETTLE_MAX_DEFERS = 12;
/** 확인이 끝에 다시 붙인 횟수의 상한 — 붙여도 안 앉는 목록을 끝없이 두드리지 않는다. 새 사건(창·콘텐츠·도크)이 오면 다시 센다. */
const SETTLE_MAX_FIXES = 3;
/** 스크롤 보고가 이 안에 있었으면 목록은 아직 움직이는 중이다(관성·활강·되튐) — 그때는 확인하지 않는다. */
const SETTLE_REST_MS = 100;

// =============================================================================
// ## 먼 「최신으로」가 가는 동안만 목록이 한 판에 그리는 양 (#4689 원인 B)
//
// 증상: 앱처럼 50행씩 붙인 방(`paged`)에서 중간·맨 위에서 누르면 마지막 메시지가 보이기까지 0.4~1.9초가 걸린다(16 Pro·Debug·300행, 홉 14~30회).
//
// 뿌리: `getItemLayout` 이 없는 `VirtualizedList` 는 꼬리 스페이서를 **잰 데까지만**(`getHighestMeasuredCellIndex`) 자른다. 누를 때 콘텐츠는
// 11~17k 로 잘려 있고, 첫 홉은 그 잘린 끝에 닿는다. 거기서 다음 배치(`maxToRenderPerBatch` 기본 10행 ≈ 1,000pt)가 마운트돼야 끝이 조금 더 멀어지고,
// 그러면 다음 홉이 또 한 배치를 기어간다 — 배치 사이 50ms 를 두고 24~30k 까지.
//
// 창이 마지막 행을 품는 순간 마지막 구역이 스페이서가 아니라 셀이 되어 잘림이 사라진다. 그래서 가는 동안만 한 판의 행 수와 창을 넓혀, 잘린 끝에
// 닿자마자 꼬리를 몇 판(꼬리 행 수 ÷ 한 판)에 마운트하게 한다. 50ms 씩의 빈틈과 한 판당 10행의 사슬은 사라지지만, **꼬리 행을 마운트하는 비용
// 자체는 그대로다** — 그 행들이 안 마운트되고는 잘린 끝이 늘지 않는다. 끝나면 기본값으로 돌아가 창 밖 행이 내려가지만 잰 높이는 목록의 기록에
// 남아 콘텐츠 높이는 그대로다.
//
// `latest && !near` 에만 건다 — 전송·진입은 기본값 그대로다(#2586·#2604 의 수치를 그 값으로 얻었다). 값은 16 Pro 실측으로 정했다(PR 본문의 표).
//
// **누르는 순간이 아니라 꼬리가 잘린 것을 본 뒤에 넓힌다.** 처음부터 다 잰 방은 첫 홉이 진짜 끝에 닿아 한 판(보이는 행 + 10행)이면 끝나는데, 누르는 순간 넓히면
// 그 첫 판이 보이는 행 + 40행이 되어 마지막 행이 늦게 선다(16 Pro·Debug·300행 방: 보임 half 48→111ms · top 40→103ms). 잘린 방은 누른 뒤 콘텐츠가 크게 자란다
// (`FAR_LATEST_GROWTH_PX`) — 그 신호를 본 틱부터 넓힌다. 기본 판 하나(≈60ms)가 더 드는 대신 잘리지 않은 방은 그대로 빠르다.
// =============================================================================

/**
 * 먼 「최신으로」 동안 한 판에 마운트할 행 수의 상한(기본 10). 한 판의 JS 렌더 시간이 이 수에 거의 비례한다(16 Pro·Debug 시뮬: 80행 한 판이
 * 170~270ms, 행당 ≈ 3~4.5ms 네이티브 마운트 포함). 40 은 한 판이 150ms 안에 드는 크기다 — 더 크게 잡아도 총 시간은 같고 JS 만 오래 막힌다.
 */
const FAR_LATEST_BATCH = 40;

/** 먼 「최신으로」 동안의 창(뷰포트 배수, 기본 21). 새 행이 그려지는 범위는 보이는 곳 아래로 `0.5 × (창 − 1)` 화면이다. */
const FAR_LATEST_WINDOW = 41;

/**
 * 누른 뒤 콘텐츠가 이만큼(pt) 넘게 자라면 꼬리가 잘려 있던 방이다 — 그때부터 판·창을 넓힌다. 잘린 방은 첫 판(기본 10행 ≈ 1,000pt)에서 곧 이만큼 자라고,
 * 잘리지 않은 방은 가는 동안 거의 안 자란다(16 Pro 300행: 누름→착지 +0~1pt). 새 글 한두 통(≈100pt)이 도착해도 넘지 않는다.
 */
const FAR_LATEST_GROWTH_PX = 300;

/** 먼 「최신으로」 동안의 수렴·착지 유지 틱 간격, ms. 배치가 붙는 즉시 끝으로 다시 가려고 한 프레임으로 줄인다(기본은 `CONVERGE_ROUND_MS`). */
const FAR_LATEST_ROUND_MS = 16;

/**
 * A jump's travel is over once the list has not moved for this long, in ms
 * (#1892 R2 H-A). The travel itself — why a jump owns the scroll while it moves,
 * and why it must look again when it stops — is the note above
 * `beginJumpTravel`.
 *
 * Every scroll event of a moving list is one frame apart (`scrollEventThrottle`
 * 16), and the first one follows the request by a frame or two. 250ms is several
 * of those gaps wide, so a list that is still moving is never taken for one
 * that stopped; a list that never moved at all — the landing whose target is
 * where it already stands, which sends no event — is judged 250ms after the
 * request.
 */
const JUMP_SETTLE_MS = 250;

/**
 * The backstop, in ms: a travel that never goes still (a recovery that keeps
 * failing) ends here and is judged where it stands. Nothing should reach it.
 */
const JUMP_TRAVEL_MAX_MS = 1500;

/**
 * A `scrollToIndex` that bypassed the travel door (#2608 N-E). Loud in a dev
 * build — a jump that silently does nothing is exactly what the door exists to
 * prevent, and `console.error` would not turn a test red — and a dropped request
 * in a release build. See `scrollToIndexInTravel`.
 */
function failWithoutTravel(what: string): void {
  if (__DEV__) {
    throw new Error(`[Timeline] ${what}: go through travelToIndex (#2608 N-E)`);
  }
}

/** A jump on its way to its row (#1892 R1 M-1 · R2 H-A). See `beginJumpTravel`. */
interface JumpTravel {
  startedAt: number;
  /** When the list last moved — the request itself, until it first does. */
  lastMotionAt: number;
  /** A failed `scrollToIndex` is being asked again a frame from now. */
  recovering: boolean;
  /**
   * The newest seq when the reader left the bottom — where the 「최신으로」 count
   * starts. A jump that takes over an unfinished one keeps that one's (#2618 N-1).
   */
  leftAtSeq: number | null;
  /**
   * What the landing is for, once it is over (the unread pill's focus move).
   * `delayMs` is how long the list will still be moving — the glide that closes
   * the gap (#2618 N-2) — and 0 when it has stopped.
   */
  onLanded?: (delayMs: number) => void;
}

// =============================================================================
// ## 이 목록이 다시 그려지는 값 (goal RN-P2a / #997)
//
// iOS 릴리스 빌드 스크롤 버벅임의 원인은 스크롤 자체가 아니라 **그
// 옆에서 도는 렌더**였고, RN 0.86.2 의 목록 3층이 전부 `PureComponent` 인데도
// 그 셋이 모두 무력화돼 있었다:
//
//   `FlatList`(`FlatList.js:307`) · `VirtualizedList`(`VirtualizedList.js:128`,
//   StateSafePureComponent) · `CellRenderer`
//   (`VirtualizedListCellRenderer.js:63`)
//
// 무력화된 자리는 셋이다.
//
//   1. `ConversationScreen` 이 `onResend`/`onResendPending` 을 **JSX 안의 인라인
//      화살표**로 넘기고 있었다. 그 둘은 아래 `renderItem` 의 의존성이므로,
//      화면이 무슨 이유로든 다시 그려지면 `renderItem` 이 새 함수가 되고
//      `CellRenderer` 의 얕은 비교가 거기서 실패한다 → **붙어 있는 모든 셀**이
//      `renderItem` 을 다시 부른다. 계측: 신호 갱신 2회 = 행 렌더 **16회**
//      (마운트된 행 8 × 2). 턴이 열려 있으면 여기에 1Hz 시계가 더 얹힌다.
//   2. `ListHeaderComponent`/`ListFooterComponent` 를 매 렌더 **새 엘리먼트**로
//      넘기고 있었다. 둘 다 평범한 prop 이므로 `FlatList` 의 얕은 비교가 언제나
//      실패하고, 이 목록은 "아무것도 바뀌지 않았다"를 말할 방법이 없었다.
//   3. `MessageRow` 에 memo 가 없었다. 1·2를 고쳐도 **데이터가 진짜 바뀔 때**는
//      갈리지 않는다: `buildTimelineItems` 가 항목 객체를 전부 새로 만들므로
//      메시지 하나가 도착하면 모든 셀이 다시 그려진다. 계측: 도착 1건에 행 렌더
//      **9회**(있어야 할 값은 1).
//
// 셋을 다 고쳐야 사슬이 끊긴다. `__tests__/conversationRenders.test.tsx` 가 그
// 사슬을 행 렌더 **수**로 잠근다 — 위 두 숫자가 그 파일에서 나온 것이다.
// =============================================================================

/** 이동 한 번. `token` 은 같은 곳을 두 번 가리키는 것을 두 번의 요청으로 만든다. */
export interface TimelineJump {
  messageId: string;
  seq: number | null;
  token: number;
  /** 검색이나 알림으로 찾아간 글인가. 이런 이동만 그 글의 말풍선을 한 번 물들인다(#8092). */
  sought?: boolean;
  /** 대화 안 찾기가 건 이동(#8126): 말풍선에 고리가 서므로 줄을 물들이지 않고, 머리와 넘기기 알약 사이의 가운데에 앉는다. */
  search?: boolean;
  /**
   * 가려진 채로 앉힐 높이(목록 칸 기준). 앉은 것을 확인한 뒤에야 `onJumpLanded` 를 부른다. `'end'` 는 대화의 끝이다. `focus` 는 앉은 줄로 낭독 초점을
   * 옮긴다.
   */
  landing?: {top: number; focus?: boolean} | 'end';
}

export interface TimelineSearchHighlight {
  query: string;
  currentId: string | null;
  /** 이 글도 결과인가. */
  shows: (message: Message) => boolean;
}

function TimelineInner({
  messages: given,
  directory,
  status: givenStatus,
  channelId,
  channelKind,
  projectNews,
  onOpenWorkItem,
  channelArchived,
  viewingThreadId,
  peer,
  peerOnlyMine = false,
  peerSilent = false,
  dmGroup,
  lastReadSeq,
  unreadCount,
  pending,
  echoPins,
  serverOffsetMs,
  working,
  dockedRuns,
  workBelow,
  onOpenWork,
  workOpensAgents = false,
  reactions,
  pins,
  unfurls,
  channels,
  originRefs,
  onVisibleMessages,
  signalStates,
  approvalGates,
  asking,
  approvalReceipts,
  approvalOffline,
  approvalsProvided,
  onApprovalSettled,
  myMemberId,
  loadingOlder,
  reachedStart,
  realtimeConnected = true,
  nowMs,
  onStartReached,
  onRefresh,
  onRetry,
  onResend,
  onResendPending,
  onResendAll,
  onDiscardPending,
  failureKinds,
  failures,
  onDiscardAll,
  onDiscardWaiting,
  onPencil,
  pencilBlocked = false,
  actions,
  emptyOverride,
  selfSendToken,
  markReplies = true,
  mainFlow = true,
  threadRootId,
  showRollup = true,
  requestThoughts = false,
  requestRootId,
  arrivalSurface = ARRIVAL_SURFACE_CHANNEL,
  anchorSeq,
  anchorRef,
  jumpTarget: givenTarget,
  searchHighlight,
  onJumpMissed,
  onJumpLanded,
  detachedWindow = false,
  hideJumpLatest = false,
  onReturnToLatest,
  onReaderTookList,
  jumpPills = false,
  onVisibleSeqRange,
  pillsRef,
  tailRef,
  tailGap,
  headerContent,
  bottomOverlay,
  contentTopInset = 0,
  above,
  bottomInset = 0,
  waitingSight,
  dmSight,
  topPillInset = 0,
  summary,
  metricsRef,
  scrollLogRef,
  listRef: externalListRef,
}: {
  messages: Message[];
  directory: Directory;
  status: 'loading' | 'ready' | 'error';
  /**
   * 이 목록이 지금 그리는 방 (#1892 R1 H-1).
   *
   * 대화 화면은 방을 옮길 때 이 컴포넌트를 언마운트하지 않는다 — 셸이 `channelId`
   * 만 갈아 끼운다. 그래서 「다른 대화가 됐다」를 이 목록이 스스로 알아야 하고, 그
   * 판정을 **방의 정체성**에 묶는 것이 이 prop 이다. 첫 판은 「목록이 비었는가」로
   * 판정했는데, 에이전트가 일하는 방은 메시지를 비우는 동안에도 「작업 중」 자리가
   * 서 있어 목록이 한 번도 비지 않았다(design-review 2594 R1 H-1). 웹이 `epoch` 로
   * 버리는 것과 같은 자리다.
   *
   * 바뀌면 필의 판정(래치·기준선·바닥·구분선 자리)과 진입 앵커를 전부 새로 한다.
   * 진입 앵커(#1025)는 **이 방의 메시지가 도착한 뒤에** 탄다 — 방이 바뀐 첫
   * 렌더에는 아직 앞 방의 행이 들려 있기 때문이다(`useTimeline` 은 효과에서 비운다).
   *
   * 방이 하나뿐인 표면(스레드 패널·측정 하네스)은 주지 않는다.
   */
  channelId?: string;
  channelKind?: Channel['kind'];
  projectNews?: ProjectNews;
  onOpenWorkItem?: (number: number) => void;
  channelArchived?: boolean;
  /**
   * 지금 이 화면이 **보고 있는** 스레드의 루트 id — 스레드 화면이 열려 있고 앱이 앞일 때만 준다(둘 중 하나라도 아니면
   * `null`/생략). 그 루트의 요약 줄은 남의 새 답글에도 안 읽은 수를 0으로 읽는다: 사람이 그 답글들을 지금 읽고 있고, 읽음
   * 신호(`PUT …/read`)가 왕복하는 동안 칩이 깜빡 +1 되지 않게 한다(코어 `liveThreadRollup`의 `viewing`, #5032). 호스트가
   * 읽음 신호를 보내는 조건과 같은 값이어야 한다(`ThreadPanel`의 `useAppForeground`).
   */
  viewingThreadId?: string | null;
  peer?: RosterMember | null;
  /** 상대가 내 개인 에이전트다(#8124). 빈 대화가 「나만 부를 수 있어요」를 말한다. */
  peerOnlyMine?: boolean;
  /** 상대 에이전트가 이 대화에는 답하지 않는가(`useDmDeliveryHint`). */
  peerSilent?: boolean;
  /** 셋 이상 DM 의 참여자 사실(ADR-0217). 빈 그룹이 「둘만 봅니다」라 말하지 않게 한다 — 웹 `Timeline` 과 같은 코어 문구. 1:1 이면 비운다. */
  dmGroup?: DmGroupFacts | null;
  lastReadSeq?: number | null;
  unreadCount?: number;
  pending?: PendingMessage[];
  /** #5624 — 에코였던 확정본이 이어 쓰는 에코의 시각(`useTimeline`의 `echoPins`). 있으면 에코가 확정본으로 바뀌어도 머리/이어짐이 그대로다. */
  echoPins?: EchoPins;
  /** #5624 — 서버 시계와 이 기기 시계의 차이(ms, `useTimeline`의 `serverOffsetMs`). 에코의 묶음과 시각 글자가 쓴다. */
  serverOffsetMs?: number;
  /**
   * 지금 이 채널에서 열린 턴을 가진 에이전트들 (#999). 스트림의 맨 끝에 「작업 중」
   * 한 칸씩을 얻는다 — 답이 나타날 바로 그 자리다.
   *
   * 이미 `turnPlaceholderKey` 가 `working` 만 남긴 뒤의 목록이고(승인 대기는 여기
   * 들어오지 않는다), 값이 같으면 **동일성도 같아야 한다**: 이 배열이 렌더마다
   * 새로 만들어지면 `items` 가 그때마다 다시 빌드되고, goal RN-P2a 가 막아 둔
   * 전파가 그대로 돌아온다. 그래서 호출자는 키로 memo 한다.
   */
  working?: readonly {memberId: string; runId?: string}[];
  dockedRuns?: ReadonlySet<string>;
  /** 에이전트와 1:1에서 하는 일을 이름 알약만 말한다(#8126, `workBelow.ts`). 그동안 부른 글 곁의 칩과 그 아래 줄이 비켜선다. 값이 같으면 같은 객체다. */
  workBelow?: WorkBelow | null;
  /** 그 줄을 누르면 하던 일을 연다. 없으면 줄은 눌리지 않는다. */
  onOpenWork?: (memberId: string) => void;
  /** 그 문이 작업 기록이 아니라 「일하는 에이전트」를 연다(채널, `OpenWork`). */
  workOpensAgents?: boolean;
  /** 지금 사람의 답을 기다리는 승인들(`approvalAsking.ts`). 막 선 카드까지 든다. */
  asking?: ReadonlySet<string>;
  reactions?: ReactionMap;
  /**
   * 이슈 #1112 — 채널의 고정들. 행마다의 `pinned` 는 여기서 유도한다: 행이 지도를
   * 통째로 들면 어디서 무엇이 고정되든 붙어 있는 행이 전부 다시 그려진다.
   */
  pins?: PinMap;
  /**
   * 링크 카드(ADR-0170 D5, #4883) — `message id -> 서버 투영`. 행마다의 카드는 여기서 유도한다(`unfurlRowsFor`): 행이
   * 지도를 통째로 들면 어디서 카드가 바뀌든 붙어 있는 행이 전부 다시 그려진다. 없으면 카드는 그려지지 않는다.
   */
  unfurls?: UnfurlMap;
  channels?: readonly Channel[];
  originRefs?: ReadonlyMap<string, readonly ResolvedMessageRef[]>;
  onVisibleMessages?: (visible: readonly Message[]) => void;
  /**
   * 결정 가능한 대기 승인, `approvalId` 로.
   *
   * 화면이 **한 번** 구독해서 내려보낸다. 행마다 물으면 스크롤 한 번이 요청
   * 폭풍이 되고, 승인 카드가 셋 있는 화면에서 그 셋이 같은 목록을 각자 부른다.
   * 왜 카드 대신 원장을 봐야 하는지는 `approvalGate.ts` 머리말에 있다.
   */
  approvalGates?: ReadonlyMap<string, ApprovalGate>;
  requestThoughts?: boolean;
  requestRootId?: string;
  /** 결정이 끝난 카드가 말할 영수증, `approvalId` 로. 컨트롤과 자리를 바꾼다. */
  approvalReceipts?: ReadonlyMap<string, ApprovalReceipt>;
  /** 연결이 끊겼는가 — 끊겼으면 컨트롤 대신 인박스와 같은 문장. */
  approvalOffline?: boolean;
  /** 서버가 승인 경로를 실었는가. 행이 코어 판정에 그대로 넘긴다. */
  approvalsProvided?: boolean;
  onApprovalSettled?: (approvalId: string, outcome: DecisionOutcome) => void;
  myMemberId: string;
  loadingOlder?: boolean;
  reachedStart?: boolean;
  /** 연결 복구 중에는 이전 이력이 남아 있어도 당겨서 다시 맞출 수 있다. */
  realtimeConnected?: boolean;
  nowMs: number;
  onStartReached?: () => void;
  onRefresh?: () => Promise<void>;
  onRetry?: () => void;
  onResend?: (message: Message) => void;
  onResendPending?: (clientMsgId: string) => void;
  /** 실패한 글 전부를 같은 멱등 키로 한 번씩 다시 보낸다(#5222). 없으면 「모두 다시 보내기」가 서지 않는다. */
  onResendAll?: () => void;
  /** 보내지 못한 메아리를 이 기기에서 지운다(#5210). 없으면 행이 X 를 그리지 않는다. */
  onDiscardPending?: (clientMsgId: string) => void;
  /** 못 보낸 행마다 원인 한 줄의 종류(#5222). 키가 없는 행은 「전송 실패」만 말한다. */
  failureKinds?: ReadonlyMap<string, SendFailureKind>;
  /** 못 보낸 행마다 줄의 사실(#6838): 이유 여덟 가운데 하나와 거절 판정(연필은 거절된 글에만). */
  failures?: ReadonlyMap<string, SendFailure>;
  /** 실패한 글을 모두 지운다(#6838 알약의 「모두 지우기」, 확인 시트 뒤). 없으면 알약에 「모두 지우기」가 서지 않는다. */
  onDiscardAll?: () => void;
  /** 10초가 지난 기다리는 글을 지운다(#6838, 길게 누르면 뜨는 메뉴). */
  onDiscardWaiting?: (clientMsgId: string) => void;
  /** 거절된 글을 입력창으로 돌린다(#6838). 없으면 거절된 글도 다시 보내기다. */
  onPencil?: (clientMsgId: string) => void;
  /** 입력창에 쓰던 글이 있어 연필이 흐리게 막혔다. */
  pencilBlocked?: boolean;
  /**
   * What each row may do. Absent on read-only mounts — the measurement harness
   * renders this component with no session behind it, and a row that offered
   * 지우기 there would be offering a request nothing could answer.
   */
  actions?: MessageRowActions;
  /** A surface-specific empty state (a thread's is not a channel's). */
  emptyOverride?: {headline: string; detail?: string};
  /**
   * Bumped by the surface every time THIS person sends. Any change scrolls to
   * the end regardless of where they were — see the two-rule note above. It is a
   * counter rather than a boolean because two sends in a row must each scroll,
   * and it carries no other meaning.
   */
  selfSendToken?: number;
  /**
   * Whether a reply row says that it is one.
   *
   * True on a channel, where a reply otherwise looks exactly like every other
   * message and the person who wrote it cannot find it. False inside a thread,
   * where it is already true of every row on screen.
   */
  markReplies?: boolean;
  /**
   * 이 목록이 **채널 본류**인가(기본 참, #4888). 본류는 스레드 답글을 그리지 않는다 — 요약 줄(#4878)만 남는다(옛날에 「대화에도 보내기」로 보낸
   * 답글도 스레드에만 보인다, ADR-0148 증보 2026-11-05. 코어 `phoneMainFlowMessages`, 서버가 스레드 요약을 모르는 옛 서버에서는 오늘처럼 답글 전부). 스레드 화면은 `false`다: 거기 든
   * 행은 루트와 그 답글 전부이고 하나도 가리면 안 된다. `showRollup`·`markReplies`와 다른 축이다(그 둘은 줄을 그릴지고, 이것은 행을 그릴지다).
   */
  mainFlow?: boolean;
  /**
   * 이 목록이 **스레드 화면**이면 그 스레드의 루트 id (#5381). 그 안의 답이 루트를 가리키는 인용은 그리지 않는다 — 루트는 맨 위 행으로 이미 서 있다(요청 고리
   * §4.2, 코어 `isQuoteRedundant`: 웹 `ThreadSurfaceRoot` 와 같은 값). 본류 목록은 넘기지 않는다. `mainFlow` 와 다른 축이다(그것은 어느 행을 그릴지, 이것은
   * 인용을 그릴지).
   */
  threadRootId?: string;
  /**
   * 루트 행이 「답글 N개 · 마지막 …」을 그리는가 (goal RN-U2).
   *
   * 채널에서는 참이다. 그 줄은 **"여기 스레드가 있다"를 알리는 유일한 장치**이고,
   * 그것이 없으면 답글이 달렸다는 사실이 목록 어디에도 남지 않는다.
   *
   * 스레드 패널에서는 거짓이다: 이미 스레드 안에 들어온 상태에서는 답글이 달릴 때마다
   * 「답글 N개」 개수가 갱신되는 것이 중복 정보이자 시각적 잡음이다. 이미 그 스레드 안에 있는 사람에게 그 줄이
   * 나르는 정보는 0이고, 답글을 달 때마다 숫자가 오르는 것은 산만하다.
   *
   * **핸들러 유무와는 다른 축이다.** 패널은 `onOpenThread` 를 주지 않으므로 롤업이
   * 이미 버튼이 아니라 글로 그려지고 있었지만, 글이어도 그려지기는 했다 — 조건이
   * `rollup` 하나였기 때문이다. 여기서 끊는 것은 그 조건이다.
   */
  showRollup?: boolean;
  /**
   * 이 목록이 메아리(`PendingRow`)를 그리는 **표면**의 이름 (#4455 design-review r2 M4). 채널 목록은 안 줘도 된다(기본 `'channel'`).
   * 스레드 패널은 루트마다 `threadArrivalSurface(root.id)` 를 준다.
   *
   * 보낸 메시지의 등장 보류(`sendArrival.ts`)는 모듈 전역 장부에 **메아리를 그린 표면**을 적고, 목록은 자기 표면의 항목만 읽는다.
   * 이름이 없으면 채널 목록 아래 깔린 채 서 있는 목록이 스레드 답글의 메아리를 확정 뒤 약 360ms 동안 한 번 더 그린다.
   */
  arrivalSurface?: string;
  /**
   * Measurement seam (`measure/ScrollMeasure.tsx`), inert in the app.
   *
   * When set, the row carrying this seq is wrapped in a non-collapsable View
   * bound to `anchorRef`, so a harness can read its absolute window position
   * with `measureInWindow` before and after an insertion. It is here rather
   * than in a copy of this component because a measurement of a replica proves
   * nothing about what ships — the spike's own gate 5 note says the same.
   */
  anchorSeq?: number;
  anchorRef?: React.MutableRefObject<View | null>;
  /**
   * 이 메시지로 이동하라 (ADR-0148 인용 점프).
   *
   * `token` 이 함께 오는 이유: 같은 인용을 두 번 누르는 것은 두 번의 요청이고,
   * id 만 보면 두 번째 누름은 아무 일도 안 일어난다. 값이 아니라 **사건**이므로
   * 사건마다 다른 값이 필요하다.
   */
  jumpTarget?: TimelineJump;
  /**
   * 대화 안 검색에서 펼친 대화의 표시(#5384 · #8126). 찾은 말이 든 결과마다 글자가 칠해지고(`MessageRow.searchMatch`) 지금 보는 결과 하나에 고리가 선다
   * (`searchCurrent`). 착지 틴트(`landed`, 1.5초)와 달리 펼쳐 둔 동안 남는다. 호출부는 값이 바뀔 때만 새 객체를 건넨다 — 이 값은 `renderItem` 의 의존성이라
   * 매 렌더 새 객체면 붙어 있는 행이 전부 다시 그려진다.
   */
  searchHighlight?: TimelineSearchHighlight | null;
  /**
   * 그 행이 이 화면에 없다. 「더 위쪽이라 아직 안 불러왔다」와 「모르겠다」를
   * 가른 채로 돌려준다 — 인용은 원본의 `seq` 를 들고 오므로 그 구별이 추측이
   * 아니라 사실이다. 라이브 프레임으로 온 인용에는 seq 가 없어서 `null` 이 온다.
   */
  onJumpMissed?: (reason: 'older' | 'unknown') => void;
  /** 점프가 실제로 착지했다. 앞선 「못 찾았습니다」 고지를 거두고 검색 선택을 확정하는 신호. */
  onJumpLanded?: () => void;
  /** 오래된 검색 결과 주변 창만 띄운 상태인가(#6028) — 참이면 「최신으로」 필을 항상 보인다. */
  detachedWindow?: boolean;
  /** 「최신으로」를 세우지 않는다 — 같은 자리에 넘기기 알약이 서 있는 동안(#8126). */
  hideJumpLatest?: boolean;
  /** 주변 창에서 「최신으로」를 눌러 라이브 타임라인으로 돌아갈 때 부른다. */
  onReturnToLatest?: () => void;
  /**
   * 사람이 목록을 잡았다 — 손가락의 `scrollBeginDrag` (#2632 N-1). 대화 화면이
   * 아직 판정을 기다리는 알림 착지를 접는 신호다: 늦게 온 답이 잡은 목록을 옮기면
   * 안 된다.
   */
  onReaderTookList?: () => void;
  /**
   * 위 「안읽음으로」·아래 「최신으로」 점프 필을 띄우는가 (#1892).
   *
   * 채널 대화만 켠다 — 웹도 채널 타임라인에만 둔다. 스레드 패널은 짧고 안읽음
   * 경계가 없으며, 측정 하네스는 자기가 재는 것에 맞춰 고른다.
   *
   * **마운트 동안 바뀌지 않아야 한다.** 이 값이 `onViewableItemsChanged` 를 걸고
   * 떼는데, `FlatList` 는 그 콜백이 도중에 바뀌는 것을 허락하지 않는다.
   */
  jumpPills?: boolean;
  /**
   * 보이는 메시지 줄의 seq 범위(가장 옛 줄 · 가장 새 줄)를 알린다(#5885). 재연결 뒤 다시 읽기가 이 구간을 읽는다. 보이는 행 보고는 점프 필이
   * 켜진 표면(`jumpPills`)에서만 오므로 그때만 부른다 — 아니면 다시 읽기는 가장 새 쪽을 읽는다.
   */
  onVisibleSeqRange?: (range: {firstSeq: number; lastSeq: number} | null) => void;
  /**
   * Measurement seam (`measure/harness.tsx`), inert in the app (#1892).
   *
   * Which pills are on screen right now, written on every render. The anchor
   * claims are only a statement about the pills if the harness can say a pill
   * was actually standing over the list while the anchor was read — otherwise
   * "0px with the pills on" is a claim about a frame nobody looked at.
   */
  pillsRef?: React.MutableRefObject<PillState | null>;
  /**
   * The seam that had to exist before this batch could measure anything, and the
   * reason the last one reported 「미측정」 instead of a number.
   *
   * `anchorRef` above can only answer about a row the virtualiser decided to
   * mount, so the exact failure being hunted — the just-sent row is BELOW the
   * fold — is also the case in which it answers `null`. "Could not measure" and
   * "measured, and it was hidden" then arrive as the same reading, and a harness
   * that cannot tell them apart cannot fail.
   *
   * The list footer can. `VirtualizedList` renders `ListFooterComponent`
   * outside the render mask, so it is mounted at every scroll position, and its
   * window position IS the end of the content. So this always answers, and the
   * answer is a distance in points rather than a word.
   */
  tailRef?: React.MutableRefObject<View | null>;
  /**
   * 목록 꼬리(마지막 행 바로 아래 이음매)의 높이 (#4264 · #6149). 기본은 `space.sm`(8) — 스레드 패널과 계측
   * 표면의 값이다. 대화 화면은 `CONV.conversationTail`(12)을 준다: 「작성 중」 줄이 도크에서 빠져 목록 칸
   * 아래 끝에 겹쳐 뜨므로, 꼬리 12 + 컴포저 위 여백 8 = 20pt(에이전트 대화 + 레일 16 = 36pt)를 지키면서
   * 아무도 치지 않을 때 목록이 알약 위 8pt 까지 그려진다.
   *
   * 이음매 노드는 높이가 0 이어도 **그대로 서 있다** — `tailRef` 가 답하는 것은 높이가 아니라 위치다.
   */
  tailGap?: number;
  /**
   * 위쪽 떠 있는 표지(날짜 · 「안 읽은 곳으로」)를 목록 위 가장자리에서 얼마나 내려 세우는가(pt, #4292).
   *
   * 대화 머리의 연결 띠는 목록 위에 **뜬다**(흐름에 끼면 띠가 설 때마다 목록의 보이는 높이가 바뀐다). 띠와 이 필들은
   * 같은 자리(목록 위 가운데)를 쓰므로, 띠가 서 있는 동안 필은 그 밑에 쌓인다 — 아니면 필이 띠 뒤에 숨은 채 눌리는
   * 컨트롤이 된다. 대화 화면은 머리의 실제 높이 + 안전 영역 + 띠 높이를 준다. 이 값 자체는 목록의 배치를 바꾸지 않는다.
   */
  topPillInset?: number;
  /** 안 읽은 동안의 요약(#8097). 위 새 글 알약이 서 있는 동안 그 알약이 함께 든다. 없으면 알약은 그대로다. 부르는 쪽이 같은 값이면 같은 객체를 준다. */
  summary?: TimelineSummary;
  /** 실제 그려지는 고지·요약. null 인 카드는 목록 안에서 높이를 차지하지 않는다. */
  headerContent?: React.ReactNode;
  /** 목록 칸 아래 끝의 레일 그라데이션 등. */
  bottomOverlay?: React.ReactNode;
  /** 떠 있는 머리의 실제 높이 + 위 안전 영역. 스크롤 안쪽 여백이라 목록은 머리 뒤로 흐른다. */
  contentTopInset?: number;
  /**
   * `headerContent` 가 첫 줄 **위 바깥**에 세운 것(스레드의 「안 읽은 동안」, #8126)의 높이와, 목록의 스크롤 자리를 받을 값. 글의 배치에는 끼지 않으므로
   * 언제 서도 읽던 글이 움직이지 않고, 맨 위에서 더 당기면 `high` 만큼 내려와 보인다.
   */
  above?: {high: number; scrollY: Animated.Value};
  /** 화면 아래 안전 영역. 스레드 화면(`useLeadRoom`)과 `waitingSight`를 주는 화면이 준다. */
  bottomInset?: number;
  /** 글 아래 「앞에 N건」 줄이 보이는지 화면이 듣는 자리(#8126, `workBelow.ts`). */
  waitingSight?: WaitingSight;
  dmSight?: DmSight;
  /**
   * Same seam, for the geometry: the list's own last scroll report, written
   * without a re-render. What a harness wants to know after a send is how far
   * from the end it ended up, and that number exists nowhere else.
   */
  metricsRef?: React.MutableRefObject<TimelineGeometry | null>;
  /**
   * 같은 seam: 스크롤 보고마다 한 줄(누가 낸 이동인가 포함)과 `chasingTail` 전이를 이 배열에 쌓는다(#4613). 하네스가 배열을 꽂지 않으면
   * (앱 전부) 아무것도 쌓지 않고 아무도 읽지 않는다.
   */
  scrollLogRef?: React.MutableRefObject<ScrollLogEntry[] | null>;
  /** Optional external server `signal_state` snapshots keyed by signalId or messageId (ADR-0235 D1, #7468). */
  signalStates?: ReadonlyMap<string, SignalStateSnapshot>;
  /** Same seam: lets the harness put the reader mid-history before measuring. */
  listRef?: React.MutableRefObject<FlatList<TimelineStreamItem> | null>;
}): React.JSX.Element {
  // 신고한 글의 목록을 아직 모르는 동안(기기에 둔 것이 없을 때, 길어도 1초 — ADR-0241 D5)에는 글을 받지 않은 것으로 친다. 불러오는 모습 ·
  // 들어온 자리 잡기 · 누른 알림으로 가기가 모두 첫 쪽을 기다릴 때와 같은 길로 돈다.
  const notYet = useHidden().book === null;
  const messages = notYet ? NO_MESSAGES : given;
  const status = notYet ? 'loading' : givenStatus;
  const jumpTarget = notYet ? undefined : givenTarget;
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const ownListRef = useRef<FlatList<TimelineStreamItem> | null>(null);
  const listRef = externalListRef ?? ownListRef;
  /** Is the reader at the bottom? Decides whether new content is followed. */
  const followingRef = useRef(true);
  const didInitialScrollRef = useRef(false);
  /**
   * Until when a send owns the scroll position. `0` means nobody does.
   *
   * Read by `onScroll`, which must not mistake this component's own travel for
   * the reader choosing to read history — see the header note.
   */
  const scrollPinUntilRef = useRef(0);
  /**
   * A jump travelling to its row, or `null` (#1892 R1 M-1 · R2 H-A). While one
   * is, a scroll event is its motion rather than the reader's choice — see
   * `beginJumpTravel`.
   */
  const jumpTravelRef = useRef<JumpTravel | null>(null);
  /**
   * A travel's verdict that waits for the next report that makes one possible:
   * the travel ended before the list had ever reported its geometry (#2608 M-C),
   * or a finger took the list while it was still on its way (#2618). Holds the
   * seq the jump left at, for the 「최신으로」 count. See `endJumpTravel` and
   * `onScrollBeginDrag`.
   */
  const pendingVerdictRef = useRef<{leftAtSeq: number | null} | null>(null);
  /** Is that pin being served by instant corrections rather than one glide? */
  const convergingRef = useRef(false);
  /**
   * A finger is on the glass — from `onScrollBeginDrag` to `onScrollEndDrag` (#2686).
   * While it is, a follow glide claims nothing: the finger's own reports decide
   * (`followGlide`).
   */
  const fingerOnListRef = useRef(false);
  /** 마지막 스크롤 보고의 시각 — 안착 확인은 목록이 가만히 서 있을 때만 한다(`armSettle`, #5310). */
  const lastScrollAtRef = useRef(0);
  /** 안착 확인의 시계와, 미룬·붙인 횟수(`armSettle`, #5310). */
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** 정해 준 높이에 앉히는 중인 다음 프레임(`settleAt`, #8126). */
  const landingFrameRef = useRef<number | undefined>(undefined);
  const settleDefersRef = useRef(0);
  const settleFixesRef = useRef(0);
  /** When a follow glide's pin lapses, its verdict is taken again (`followGlide`). */
  const followSettleTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  /**
   * Is a correction currently travelling to the end?
   *
   * State rather than a ref because it has to reach the scroll view: while it is
   * true the native half of the prepend correction is off — a long scroll and
   * the correction fight over the same offset (note above `TimelineCell`).
   * Exactly two renders per far send.
   */
  const [chasingTail, setChasingTail] = useState(false);
  // 측정 seam (#4613): `maintainVisibleContentPosition` 을 뗐다 붙이는 전이를 남긴다. 마운트의 첫 `false` 가 「진입 시작」 표식이다.
  // 하네스가 배열을 꽂지 않으면(앱 전부) 아무 일도 하지 않는다.
  useEffect(() => {
    scrollLogRef?.current?.push({k: 'c', t: Date.now(), on: chasingTail});
  }, [chasingTail, scrollLogRef]);
  /**
   * 먼 「최신으로」가 prop 을 떼는 대신 켜는 중립 앵커 (#4689, `neutralAnchor.tsx`). 켜고 끄는 문은 이 저장소 하나다
   * (`convergeToEnd` 가 켜고, `holdLanding` 의 끝·`release(false)`·`cancelConvergence` 가 끈다). React state 가 아니라 저장소인 이유와
   * 전이가 보초 View 하나만 다시 그리는 이유는 그 파일 머리말에 있다. 렌더 함수가 변하지 않으므로 목록은 다시 그려지지 않는다.
   */
  const anchorStore = useMemo(createNeutralAnchorStore, []);
  /**
   * 먼 「최신으로」가 가는 동안 목록의 한 판·창을 넓힌다 (#4689 원인 B, `FAR_LATEST_BATCH` 의 주석). 중립 앵커와 같은 문으로 켜고 끈다 —
   * `convergeToEnd` 가 켜고 `endFarLatest` 가 둘을 함께 놓는다. 이쪽은 FlatList 의 prop 이라 다시 그려져야 닿으므로 저장소가 아니라 state 다
   * (누를 때 한 번, 끝날 때 한 번 — 앞서 `chasingTail` 을 뗐다 붙이던 두 번의 렌더와 같은 수다).
   */
  const [widenTail, setWidenTail] = useState(false);
  const endFarLatest = useCallback(() => {
    anchorStore.set('rest');
    setWidenTail(false);
  }, [anchorStore]);
  const renderScrollComponent = useCallback(
    (props: ScrollViewProps) => (
      <AnchoredScrollView {...props} anchorStore={anchorStore} released={chasingTail} loadingOlder={loadingOlder === true} geometry={geometryRef} />
    ),
    [anchorStore, chasingTail, loadingOlder],
  );
  // 측정 seam: 중립 앵커의 전이도 같은 기록에 남긴다(앱에서는 하네스가 배열을 꽂지 않아 아무 일도 하지 않는다).
  useEffect(() => {
    if (scrollLogRef === undefined) return undefined;
    return anchorStore.subscribe(() => {
      scrollLogRef.current?.push({
        k: 'n',
        t: Date.now(),
        on: anchorStore.get() === 'neutral',
      });
    });
  }, [anchorStore, scrollLogRef]);
  /**
   * 방금 점프해서 도착한 행 (#1076 · #3921). 없으면 `null`.
   *
   * 상태인 이유: 이 값은 **화면에 닿아야** 한다. 한 번에 한 행만 참이어야 하므로
   * 목록이 들고(행은 자기가 목적지였는지 모른다), 점프 한 번에 두 번 바뀐다 — 세울 때와
   * 거둘 때. 거두는 길이 셋이다(`landedHighlight.ts` 머리말): 승인이 결정됐을 때,
   * 이동이 끝난 뒤 시한이 지났을 때, 사람이 화면을 다시 가져갈 때.
   *
   * `holdMs` 는 **시계가 켜졌다**는 뜻이다. `null` 이면 이동이 아직 안 끝났다 — 시계는
   * 없다. 이동이 끝나면(`endJumpTravel` → `onLanded`) 값이 서고, 그 순간부터 아래 효과가
   * 그만큼 뒤에 거둔다. 둘을 한 상태로 묶는 이유는 「이 시계가 어느 점프의 것인가」가
   * 어긋날 틈을 없애려는 것이다 — 새 점프는 객체째 갈아 끼우므로 앞 점프의 시계가 새
   * 행을 거둘 수 없다.
   */
  const [landed, setLanded] = useState<{
    id: string;
    holdMs: number | null;
  } | null>(null);
  const landedId = landed === null ? null : landed.id;
  const landedHoldMs = landed === null ? null : landed.holdMs;
  const geometryRef = useRef<TimelineGeometry>({
    offsetY: 0,
    contentHeight: 0,
    viewportHeight: 0,
  });
  /**
   * 짧은 대화인가(`contentFits`) — 목록의 보정에 무엇을 더할지 정한다(`SHORT_RESTS_AT_TOP`, #8126).
   *
   * **내용의 길이가 실린 보고에서만** 고친다(`onContentSizeChange` · `onScroll`). 창만 바뀐 보고(`onLayout`)에서 고치면 입력창이 자라는
   * 프레임마다 창이 먼저 줄고 내용이 뒤따라 값이 두 번 뒤집히며 목록을 다시 그린다.
   */
  const [fits, setFits] = useState(false);
  const fitsRef = useRef(false);
  /** When the content height last changed, in ms — see `ENTRY_QUIET_MS` (#2604). */
  const lastGrowthAtRef = useRef(0);

  const noteGeometry = useCallback(
    (next: Partial<TimelineGeometry>, readingUp = false) => {
      const before = geometryRef.current.contentHeight;
      geometryRef.current = {...geometryRef.current, ...next};
      // Whichever report carries a new content length first — a scroll event
      // or `onContentSizeChange` — is when it grew (`ENTRY_QUIET_MS`, #2604).
      if (
        next.contentHeight !== undefined &&
        Math.abs(next.contentHeight - before) > PROGRESS_PX
      ) {
        lastGrowthAtRef.current = Date.now();
      }
      if (metricsRef) metricsRef.current = geometryRef.current;
      waitingSight?.look();
      if (readingUp) dmSight?.scrollUp();
      else dmSight?.look();
      if (next.contentHeight === undefined) return;
      const nowFits = contentFits(geometryRef.current);
      if (nowFits === fitsRef.current) return;
      fitsRef.current = nowFits;
      setFits(nowFits);
    },
    [metricsRef, waitingSight, dmSight],
  );

  // 행으로 그릴 메시지는 코어 한 함수가 정한다(#4995): 끝난 도구 호출을 같은 `call_id` 의 결과로 닫고
  // (서버는 호출 행을 다시 고치지 않아서 카드가 「생각 중」으로 계속 돈다) 종결 카드가 설명하는 옛 줄을
  // 접는다. 두 판정은 **접기 전** 목록을 함께 봐야 하므로 여기서 짝짓기를 다시 구현하지 않는다.
  // 웹의 본류·스레드와 같은 함수다. 요청 스레드도 이 목록을 그대로 쓴다(`ThreadPanel` → `Timeline`).
  const built = useMemo(
    () =>
      // 중단 시스템 줄(`SystemLine`) 바로 다음 행은 작성자가 같아도 새 묶음이다(#5067) — 이유는 `startGroupAfterSystemLine`.
      // 비공개 알림 · 신호 설정 변경 서버 안내는 다시 읽어도 1줄만 남긴다(#7471).
      startGroupAfterSystemLine(dedupeChannelNoticeTimelineItems(buildTimelineItems(drawnRows(presentableRows(messages), mainFlow).filter(message => {
        if (showRollup && channelKind !== 'dm' && message.rootId !== undefined &&
          messages.some(root => root.id.toLowerCase() === message.rootId?.toLowerCase())) {
          const card = agentCardModel(message);
          if (card?.kind === 'approval' && hasRequestBundle(card)) return false;
        }
        return true;
      }), {
        lastReadSeq,
        unreadCount,
        pending,
        echoPins,
        serverOffsetMs,
        // 그리지 않는 답글(스레드로만 간 것)의 확정본도 에코를 정착시킨다 — 보내지 못해 남은 에코의 확정본이 나중에 도착하는 경우.
        settleAgainst: messages,
      }))),
    [messages, lastReadSeq, unreadCount, pending, echoPins, serverOffsetMs, showRollup, channelKind, mainFlow],
  );
  // 확정본이 등장 도중에 와도 오름이 도는 메아리를 그 자리에 둔다(#4455, design-review r1 H1). 폴드가 메아리를 걷고
  // 확정본(`m-<seq>`)으로 바꾼 자리를, 같은 키(`p-<clientMsgId>`)의 메아리로 되돌려 세운다 — 같은 컴포넌트가 이어져
  // 오름이 끊기지 않는다. 바꿀 것이 없으면 `built` 그대로다. 자세한 까닭은 `sendArrival.ts`.
  const arrivals = useSyncExternalStore(subscribeArrivals, arrivalsInFlight, arrivalsInFlight);
  const afterHold = useMemo(
    () => holdSettledArrivals(built, arrivals, arrivalSurface),
    [built, arrivals, arrivalSurface],
  );
  // 사진 메아리가 서버 사본에 자리를 내줄 때 타일이 한 프레임 빈 면으로 번쩍이지 않게 한다(#4455 design-review r3 H3). 서버 사본은
  // 새 마운트라 사진의 `<Image>` 도 새로 서고, 새 네이티브 이미지 뷰는 첫 프레임에 안 그려진다(8~23ms). 그래서 메아리를 확정본의
  // 자리에 그대로 `ECHO_LINGER_MS` 더 남기고 서버 사본은 **스트림 맨 끝에 눈에 안 보이는 채 미리 마운트**한다(`sendArrival.ts` 「사진은
  // 서버 사본을 먼저 마운트해 두고」). 창이 끝나는 한 커밋에서 메아리가 걷히며 서버 사본이 제 자리로 드러난다.
  //
  // **렌더 중 파생 상태**다: 서 있던 사진 메아리가 사라졌고 그 확정본이 이미 목록에 있다는 것을 **같은 렌더에서** 알아야 서버 사본이
  // 마운트되는 그 커밋에 메아리가 함께 남는다(효과로 정하면 한 프레임 늦는다). 비교는 지난 렌더의 목록과 하므로 조건이 참일 때만 상태를
  // 바꾸고(React 가 이 렌더를 버리고 곧바로 다시 그린다) 무한 루프가 없다.
  // 시계가 실제로 선 행도 사진과 같은 키로 잠시 남긴다. 표시는 행 안에서만 바뀌며 목록을 깨우지 않는다.
  const [marked] = useState(() => new Set<string>());
  const activeEchoes = useMemo(
    () => afterHold.filter((item): item is EchoItem => item.kind === 'pending' && item.pending.status !== 'failed'),
    [afterHold],
  );
  const [seenEchoes, setSeenEchoes] = useState<readonly EchoItem[]>(activeEchoes);
  const [lingering, setLingering] = useState(NO_ECHOES);
  if (!sameEchoes(seenEchoes, activeEchoes)) {
    setSeenEchoes(activeEchoes);
    const present = new Set(afterHold.filter(item => item.kind === 'pending').map(item => item.key));
    const departed = seenEchoes.filter(echo =>
      !present.has(echo.key) && (marked.has(echo.pending.clientMsgId) || carriesInlinePhoto(echo.pending)),
    );
    const settled = settledEchoes(departed, afterHold).map(echo => ({...echo, settling: marked.has(echo.pending.clientMsgId)}));
    if (settled.length > 0) setLingering(current => [...current, ...settled]);
  }
  useEffect(() => {
    if (lingering.length === 0) return undefined;
    const delay = lingering.some(echo => echo.settling) ? SEND_BUBBLE_TONE_MS : ECHO_LINGER_MS;
    const timer = setTimeout(() => setLingering(NO_ECHOES), delay);
    return () => clearTimeout(timer);
  }, [lingering]);
  const stream = useMemo(() => {
    const split = swapLingeringEchoes(afterHold, lingering);
    const placed = dmSight ? split.items : withTurnPlaceholders(split.items, working);
    // 대기 서버 사본은 **맨 끝**(자리표시 뒤)이다 — 기존 행의 인덱스가 하나도 안 바뀌어서 `VirtualizedList` 가 꼬리 행을 재마운트하지 않는다
    // (design-review r4 H4, `sendArrival.ts` 「왜 맨 끝인가」).
    return split.standby.length === 0 ? placed : [...placed, ...split.standby];
  }, [afterHold, lingering, working, dmSight]);

  // One pass over the array this list is already rendering, so that a row can
  // answer two questions it cannot answer alone: "what does this reply answer"
  // and "how many replies are under this root, INCLUDING the ones I have that
  // the server's rollup predates". See `threadContext.ts` for why the second one
  // is the difference between replying and replying visibly.
  const threads = useMemo(() => buildThreadContext(messages), [messages]);
  const shownRollup = useShownRollup(threads);

  // 내가 신고한 글(ADR-0241 D5). 이어진 것은 하나로 겹치고, 펼친 것은 이 방을 떠나면 다시 가려진다. 지워진 글을 접기 **전**이다: 지워진 글도
  // 신고했으면 이름 없이 가려져 있어야 한다. 스레드의 원글은 답글과 겹치지 않는다: 누구의 스레드인지 말하는 자리라 늘 따로 선다.
  const verdictOf = useHiddenVerdict();
  const reveal = useReveal(threadRootId ?? channelId ?? '');
  const unveiled = useMemo(() => {
    const fold = (part: typeof stream) =>
      foldHiddenRuns(part, item => (item.kind === 'message' ? item.message : null), verdictOf, reveal.isOpen);
    const lead = threadRootId === undefined ? -1 : stream.findIndex(item => item.kind === 'message' && uuidEq(item.message.id, threadRootId));
    return [...fold(stream.slice(0, lead + 1)), ...fold(stream.slice(lead + 1))];
  }, [stream, verdictOf, reveal, threadRootId]);
  // 에이전트를 부르는 요청은 사람마다의 카드와 「들어왔어요」 줄을 한 줄로 접는다(#8126, 웹과 같은 코어 함수).
  const {items: seen, calls} = useMemo(() => foldAgentCalls(unveiled, directory, myMemberId), [unveiled, directory, myMemberId]);

  // 연달아 지워진 메시지는 한 줄로 접힌다 (감사 M-1). 무엇을 접지 **않는지**와
  // 그 이유는 코어 `features/timeline/deletedFold.ts` 머리말에 있다.
  //
  // `threads`·`reactions` 뒤에 서는 이유가 그 규칙이다: 답글이 달렸거나 반응이
  // 붙은 묘비는 접지 않으므로, 접기는 그 둘을 **아는 상태에서만** 판정할 수 있다.
  // 묶음의 마지막 줄(#6187): 내 글은 그 줄에만 시각이 선다. 값이 그대로인 항목은 같은 객체로 돌려받는다(`groupEnds.ts`).
  // 남의 글은 묶음에서 덩어리를 가진 맨 아래 줄 — 없으면 머리 줄의 이름 줄 끝(#6188, `sideTime`).
  const groupEndCache = useRef<GroupEndCache>(new WeakMap());
  const folds = useMemo(
    () =>
      foldDeletedRuns(seen, item => ({
        // `showRollup` 이 거짓인 표면(스레드 패널)은 롤업을 아예 안 그리므로,
        // 그 표면에서 롤업은 접기를 막을 이유가 되지 못한다 — 없는 문은 문이
        // 아니다.
        hasRollup: showRollup && rollupFor(item.message, threads, myMemberId) !== null,
        hasReactions:
          chipsFor(reactions ?? NO_REACTIONS, item.message.id, myMemberId)
            .length > 0,
      })),
    [seen, threads, reactions, myMemberId, showRollup],
  );
  const folded = useMemo(() => (threadRootId === undefined ? folds : leadFirst(folds, threadRootId)), [folds, threadRootId]);

  // 각 메시지 바로 위에 **그려진** 메시지(#5357). 접기를 다 거친 목록에서 한 번 센다 — 메시지 배열에서 세면 화면이 가린 행과 접은 묘비를
  // 잘못 센다. 에이전트의 답이 이 표의 이웃을 가리키면 그 행은 인용을 그리지 않는다(코어 `isQuoteRedundant`, 웹과 같은 함수).
  // 묶음 표시(`withGroupEnds`)는 항목의 종류 · 차례를 바꾸지 않으므로 그 앞의 목록에서 세어도 같은 표다.
  const aboveIds = useMemo(() => messageAboveIds(folded), [folded]);

  // ---- 라이브로 온 인용을 화면에 있는 행에서 푼다 (ADR-0148) ----------------
  //
  // `message.new` 프레임에는 `reply_to` 가 없다 — outbox 행은 한 번 쓰이고 영원히
  // 재생되므로 본문을 실으면 그것이 곧 규칙 3 이 금지한 스냅샷이다. 그래서 코어의
  // `resolveQuote` 는 두 재료만 쓴다: 페이지가 동봉한 것, 아니면 **이미 여기 있는
  // 행**. 어느 쪽도 요청이 아니다.
  //
  // Map 을 한 번 만들고 행들이 공유한다: 행마다 `messages.find` 를 돌면 화면에
  // 50개 행이 있을 때 조회가 2500번이 되고, 그 값은 스크롤마다 다시 계산된다.
  // 키는 소문자 id 다 — 와이어가 대소문자를 섞어 보낸다(Swift `uuidString` 은
  // 대문자, 페이지 행은 소문자).
  const quoteLookup = useMemo(() => {
    const index = new Map<string, Message>();
    for (const message of messages) index.set(message.id.toLowerCase(), message);
    return (messageId: string) => index.get(messageId.toLowerCase());
  }, [messages]);

  // 이 행의 인용과 「그리지 않는가」(#5357 · #5381). 행에 내려 보내는 값과 묶음 계산이 보는 값이 **같은 함수**에서 나온다(#6188 수리 1) —
  // 단독 인용 머리가 덩어리인지가 여기에 달려 있다.
  const quoteFor = useCallback(
    (message: Message) => {
      // 걸러지기 전의 블록은 그대로 내려 보낸다(위임 줄이 원문을 읽는다). 그릴지는 행이 `quoteRedundant` 로 정한다.
      const quote = resolveQuote(formatMessage, message, quoteLookup);
      const quoteRedundant = isQuoteRedundant(quote, {
        directory,
        authorMemberId: message.authorMemberId,
        aboveMessageId: aboveIds.get(message.id.toLowerCase()),
        // 스레드 화면이면 루트를 가리키는 인용도 거른다(#5381, 웹 `MessageRow` 와 같은 함수·같은 값).
        ...(threadRootId !== undefined ? {threadRootId} : {}),
      });
      // 에이전트의 답이 부탁한 글 바로 다음이면 답글 줄도 같은 까닭으로 접는다(#8126). 사람의 답글은 그대로다: 스레드에 한 말이라는 것을 그 줄이 말한다.
      const above = aboveIds.get(message.id.toLowerCase());
      const replyHomeRedundant = above !== undefined && uuidEq(message.rootId, above) && memberFor(directory, message.authorMemberId)?.kind === 'agent';
      return {quote, quoteRedundant, replyHomeRedundant};
    },
    [formatMessage, quoteLookup, directory, aboveIds, threadRootId],
  );

  // 묶음의 마지막 줄 · 남의 글의 시각 줄(위 주석). 덩어리 판정은 행과 같은 `holdsSideChunk` 이고, 인용을 그리는지는 위 `quoteFor` 다.
  const choice = useBubbleChoice();
  const expressions = useExpressionItems();
  // 점프와 쓰기 멈춤은 그 순간의 설정을 읽는다.
  const reduceMotionRef = useReduceMotionRef();
  // #3824 — 내가 보낸 메시지 아래 상태 줄. 이 채널의 run을 여기서 한 번 구독하고 행에는
  // 그 메시지가 일으킨 run만 내려 보낸다(같은 이유: 행마다 구독하면 모든 행이 다시 그려진다).
  const timelineChannelId = channelId ?? messages[0]?.channelId ?? null;
  const everyRun = useChannelRuns(timelineChannelId);
  const {tail, landed: typingKeys} = useTypingTail(threadRootId ?? channelId ?? '', messages, reduceMotionRef,
    dmSight ? working?.[0] ?? null : undefined, dmSight ? everyRun : undefined);
  const {items, typing} = useMemo(() => {
    const chunk = (message: Message) => {
      const {quote, quoteRedundant} = quoteFor(message);
      return holdsSideChunk(message, memberFor(directory, message.authorMemberId)?.kind, quote !== null && !quoteRedundant);
    };
    if (choice?.layout === 'row') return {items: withGroupEnds(folded, groupEndCache.current, chunk), typing: tail};

    function bubbleContent(body: string, fullCard = false): BubbleRow['content'] {
      if (fullCard) return 'fullCard';
      if (body.includes(':') && expressionMessageModel(body, expressions).size !== 'inline') return 'largeEmoji';
      if (!isPlainText(body) && parseMarkdown(body).some(block => block.kind === 'code')) return 'codeBlock';
      return undefined;
    }
    const rows = folded.filter(item => !isStandbyItem(item)).map((item): BubbleLayoutRow => {
      const {kind} = item;
      if (kind === 'pending') {
        const {pending: echo, startsGroup} = item;
        return {kind, startsGroup, authorMemberId: echo.authorMemberId,
          createdAtMs: echoAtMs(echo, serverOffsetMs), content: bubbleContent(echo.body)};
      }
      if (kind !== 'message') return {kind};
      const {message, startsGroup} = item;
      if (isSystemLineMessage(message)) return {kind: 'system'};
      // 스레드의 원글은 말풍선이 아니라서 답글의 묶음 모양에 끼지 않는다(#8126).
      if (threadRootId !== undefined && uuidEq(message.id, threadRootId)) return {kind: 'system'};
      const {authorMemberId, createdAtMs, id} = message;
      // 가린 글은 아무도 아닌 사람의 한 줄이다: 앞뒤 글의 이름 · 얼굴 · 모서리가 이어지지 않는다(쓴 사람이 같아도).
      if (item.hidden?.open === false) return {kind, startsGroup: true, authorMemberId: '', createdAtMs};
      const {card, artifact} = rowPresentation(message, memberFor(directory, authorMemberId)?.kind);
      return {
        kind, startsGroup, authorMemberId, createdAtMs,
        signalGroupKey: signalGroupingKey(message),
        content: bubbleContent(message.body ?? '', !!card || !!artifact),
        hasReactions: chipsFor(reactions ?? NO_REACTIONS, id, myMemberId).length > 0,
        hasThreadRow: showRollup && rollupFor(message, threads, myMemberId,
          viewingThreadId != null && uuidEq(id, viewingThreadId)) !== null,
      };
    });
    const conversation: Parameters<typeof bubbleLayout>[0]['conversation'] = channelKind !== 'dm' ? 'channel' : dmGroup ? 'groupDm' : 'dm';
    // 점까지 같은 묶음 판정에 넣되 시각과 읽음의 기준은 계속 실제 글이다.
    const extra = tail.map(({memberId, atMs}): BubbleLayoutRow => memberId
      ? {kind: 'message', authorMemberId: memberId, createdAtMs: atMs, startsGroup: true}
      : {kind: 'system'});
    const shapes = bubbleLayout({
      rows: extra.length ? [...rows, ...extra] : rows, viewerMemberId: myMemberId, conversation,
      screen: 'phone', radius: bubbleFor(palette, choice).radius,
    });
    const typing = tail.map((item, index) => {
      const shape = shapes[rows.length + index];
      return shape ? {...item, shape: {...shape, conversation, mine: false}} : item;
    });
    const items = withGroupEnds(folded, groupEndCache.current, chunk, {rows, shapes, conversation, myMemberId});
    return {items, typing};
  }, [folded, directory, quoteFor, choice, expressions, serverOffsetMs, reactions, myMemberId,
    showRollup, threads, viewingThreadId, channelKind, dmGroup, palette, threadRootId, tail]);

  // 가상 목록 밖의 첫 질문도 센다. 결과가 된 줄은 묶음을 끊지 않는다.
  const [pickedAsk, pickAsk] = useState<string>();
  const foldedAsks = useMemo(() => {
    const foldedKeys = new Set<string>();
    let first: string | undefined;
    // 타이핑 꼬리만 바뀔 때 접힌 카드와 renderItem은 그대로 둔다.
    for (const item of folded) {
      if (item.kind !== 'message' || item.hidden?.open === false || item.message.type !== 'approval_request' ||
          calls.has(item.message.id.toLowerCase())) {
        first = undefined;
        continue;
      }
      const card = agentCardModel(item.message);
      if (card?.kind !== 'approval' || !card.approvalId || card.isResumeOffer || card.action?.id.startsWith('expression.')) {
        first = undefined;
        continue;
      }
      const expires = approvalGates?.get(card.approvalId)?.expiresAtMs ?? card.expiresAtMs;
      if (card.status !== 'pending' || approvalReceipts?.has(card.approvalId) || (expires !== undefined && expires <= nowMs)) continue;
      if (!first) first = item.key;
      else foldedKeys.add(pickedAsk === item.key ? first : item.key);
    }
    return foldedKeys;
  }, [folded, calls, approvalGates, approvalReceipts, nowMs, pickedAsk]);

  // 키를 바꾸는 것은 가상 목록뿐이다. 읽음 · 검색 · 날짜 · 링크에는 원래 메시지 키를 알린다.
  const data = useMemo<DisplayItem[]>(() => {
    if (!typingKeys.size && !typing.length) return items;
    const rows = items.map(item => {
      const slotKey = item.kind === 'message' && typingKeys.get(item.message.id);
      return slotKey ? {...item, slotKey} : item;
    });
    return [...rows, ...typing];
  }, [items, typing, typingKeys]);

  // ===========================================================================
  // 점프 필의 상태 (#1892 — 웹 `Timeline.tsx` 「항법 상태」의 폰판)
  //
  // 셋이다.
  //
  //   **아래에 있는가** (`atBottom`) — 이 목록이 이미 들고 있던 「따라가기」 판정의
  //     거울이다. 따로 재면 아래 필이 떠 있는데 목록은 꼬리를 따라가는, 서로 모순인
  //     두 말이 동시에 선다. 그래서 `followingRef` 에 쓰는 문을 `noteFollowing` 하나로
  //     모았다.
  //   **기준선** (`baselineSeq`) — 바닥을 떠난 순간의 가장 새 seq. 아래 필의 N 은 그
  //     뒤에 붙은 **남의 말**이다(`countNewerThan`).
  //   **래치** (`unreadLatched`) — 이 방문에서 구분선을 봤거나 위 필을 눌렀다. 서면
  //     위 필은 다시 서지 않는다. 방이 바뀌면(`channelId`) 풀린다.
  //
  // 위 필의 N 은 여기서 세지 않는다. 호출자가 방을 연 순간 얼린 `unreadCount` —
  // 구분선에 적힌 바로 그 수다(동결 N).
  // ===========================================================================
  const [atBottom, setAtBottom] = useState(true);
  /**
   * The pill's half of the following verdict, read without a render — see
   * `noteFollowing`, and `beginJumpTravel` for the one moment the two halves may
   * differ.
   */
  const atBottomRef = useRef(true);
  const [baselineSeq, setBaselineSeq] = useState<number | null>(null);
  /**
   * 구분선이 창의 어디에 있는가 — **바뀔 때만** 상태가 된다.
   *
   * 보이는 행의 목록 자체를 상태로 두면 스크롤 중 행 하나가 창을 드나들 때마다 이
   * 목록이 다시 그려진다. 필에 필요한 것은 네 값(위·안·아래·없음) 중 하나뿐이고,
   * 같은 값이면 React 가 렌더를 건너뛴다. 끝으로 가는 수렴처럼 행이 수십 개씩 창을
   * 지나가는 순간에 JS 스레드를 비워 두는 것이 이 모양의 이유다.
   */
  const [relationState, setRelationState] =
    useState<DividerViewportRelation | null>(null);
  const [unreadLatched, setUnreadLatched] = useState(false);
  /** 떠 있는 날짜가 지금 서는가 — 스크롤 중(과 멈춘 뒤 잠깐)만 참이다. */
  const [dayPillLive, setDayPillLive] = useState(false);
  const dayPillTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdDayPill = useCallback(() => {
    if (dayPillTimerRef.current !== null) clearTimeout(dayPillTimerRef.current);
    dayPillTimerRef.current = null;
    setDayPillLive(true);
  }, []);
  const releaseDayPill = useCallback(() => {
    if (dayPillTimerRef.current !== null) clearTimeout(dayPillTimerRef.current);
    dayPillTimerRef.current = setTimeout(() => {
      dayPillTimerRef.current = null;
      setDayPillLive(false);
    }, DAY_PILL_LINGER_MS);
  }, []);
  // ## 알약은 **손가락이 끈 스크롤**에만 선다 (#4331)
  //
  // `onMomentumScrollBegin` 은 UIKit 이 **감속을 시작할 때마다** 온다. 손가락이 끈 뒤의 관성이 그 대부분이지만, 이 목록이 스스로 낸 이동
  // (입력창이 자라고 줄어 창이 변할 때의 바닥 맞춤 · 새 줄을 따라가는 활강 · 보낸 뒤의 끝 쫓기)이 낳은 감속도 같은 신호를 낸다.
  // 그 신호로 알약을 세우면 입력 중 목록 위치 보정 때문에 날짜 알약이 깜빡이며 대화가
  // 출렁인다. 그래서 관성은 **직전에 손가락이 끈 것일 때만** 알약을 세운다:
  //
  //   `onScrollBeginDrag`(손가락이 잡음) → 자격이 선다.
  //   `onScrollEndDrag`(손가락이 뗌) → 관성이 이어지면 곧바로 `onMomentumScrollBegin` 이 온다. `DRAG_MOMENTUM_GRACE_MS` 안에
  //     안 오면 관성 없이 멈춘 것이라 자격을 거둔다(그 뒤의 감속은 손가락의 것이 아니다).
  //   `onMomentumScrollEnd` → 자격을 거둔다.
  const dragOwnsScrollRef = useRef(false);
  const momentumAfterDragRef = useRef(false);
  const dragGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearDragGrace = useCallback(() => {
    if (dragGraceTimerRef.current !== null) clearTimeout(dragGraceTimerRef.current);
    dragGraceTimerRef.current = null;
  }, []);
  const grabDayPill = useCallback(() => {
    clearDragGrace();
    dragOwnsScrollRef.current = true;
    momentumAfterDragRef.current = false;
    holdDayPill();
  }, [clearDragGrace, holdDayPill]);
  const letGoDayPill = useCallback(() => {
    releaseDayPill();
    clearDragGrace();
    dragGraceTimerRef.current = setTimeout(() => {
      dragGraceTimerRef.current = null;
      if (!momentumAfterDragRef.current) dragOwnsScrollRef.current = false;
    }, DRAG_MOMENTUM_GRACE_MS);
  }, [clearDragGrace, releaseDayPill]);
  const onMomentumScrollBegin = useCallback(() => {
    if (!dragOwnsScrollRef.current) return;
    momentumAfterDragRef.current = true;
    holdDayPill();
  }, [holdDayPill]);
  const onMomentumScrollEnd = useCallback(() => {
    clearDragGrace();
    dragOwnsScrollRef.current = false;
    momentumAfterDragRef.current = false;
    releaseDayPill();
  }, [clearDragGrace, releaseDayPill]);
  useEffect(
    () => () => {
      if (dayPillTimerRef.current !== null) clearTimeout(dayPillTimerRef.current);
      if (dragGraceTimerRef.current !== null) clearTimeout(dragGraceTimerRef.current);
    },
    [],
  );
  /** 위에 머무는 날(`floatingDayFor`). 같은 날이면 상태를 바꾸지 않는다. */
  const [floatingDay, setFloatingDay] = useState<{key: string; atMs: number} | null>(
    null,
  );
  /** 지금 가장 새 확정 메시지. 바닥을 떠나는 순간 기준선이 된다. */
  const newestSeqRef = useRef<number | null>(null);
  newestSeqRef.current =
    messages.length === 0 ? null : messages[messages.length - 1].seq;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  /** 목록이 마지막으로 「보인다」고 한 행들. 콜백이 렌더보다 먼저 읽는다. */
  const viewableKeysRef = useRef<readonly string[]>(NO_KEYS);
  /**
   * 「이 줄이 한 번이라도 보였는가」(#4883)의 저장소 — 방마다 하나다(`listKey` 아래에서 만든다). 줄 키가 `m-<seq>` 라
   * 두 방이 같은 키를 갖는다: 방을 옮기고도 저장소가 남으면 새 방의 줄이 보이기 전에 「보였다」가 된다.
   */
  const rowViewabilityRef = useRef<{room: string; store: RowViewability} | null>(null);
  /**
   * 목록이 **자기 출발점에 앉았는가** — 진입 수렴이 끝났거나, 사람이 목록을
   * 잡았거나, 끝 근처에서 쉬고 있는 것이 관측됐다.
   *
   * 래치를 무장하는 조건이다. 마운트 순간의 목록은 오프셋 0 에 서 있고, 그 첫
   * 보고에서는 맨 위 행들이 「보인다」 — 구분선이 거기 있으면 사람이 한 번도 못 본
   * 경계로 래치가 걸려 이 방문 내내 위 필이 서지 않는다. 웹이 겪은 「채널 오픈 스윕」
   * (design-review H-1 오발)과 같은 모양이고, 폰에서 그 스윕은 진입 수렴이다.
   */
  const entrySettledRef = useRef(false);
  /**
   * 옛 페이지를 불러도 되는가 — 진입이 출발점에 앉은 뒤에만 (#2604).
   *
   * 마운트한 목록은 오프셋 0 에 서고, `VirtualizedList` 는 그 자리를 「맨 위에 닿았다」로
   * 읽어 첫 보고에서 곧바로 `onStartReached` 를 부른다(`distanceFromStart` 0). 그 순간은
   * 진입 수렴이 끝으로 가기 직전의 한 프레임일 뿐 사람이 위로 올라간 것이 아니다. 그
   * 부름이 가져온 옛 페이지는 진입 수렴 한가운데서 0번 셀 위에 붙는다 — 진입의 MVCP
   * 앵커가 바로 그 0번 셀이므로, 다시 붙을 때 앵커는 렌더 창 밖으로 밀려 재활용된 뷰가
   * 되고 목록이 임의의 양만큼 밀린다. 옛 페이지를 부르는 동안 머리 높이도
   * 16→36→30.3pt 로 흔들린다. 잰 값(Release, 첫 페이지 50행 + 옛 페이지 두 장인
   * 120행 방): 다시 붙을 때 +849.7pt, 그때의 끝을 36pt 넘었다.
   *
   * 그래서 옛 페이지는 목록이 출발점에 앉은 뒤(`settleEntry` — 진입 도착, 손가락,
   * 점프 착지)에만 부른다. 끝에 앉은 목록은 맨 위에서 멀어 `VirtualizedList` 가 부르지
   * 않고, 사람이 위로 올라가 맨 위에 가까워지면 그때 부른다. 그 붙음은 MVCP 가 켜진
   * 채 새로 기록한 앵커로 보정된다 — 이 목록이 처음부터 의도한 앞붙이기 보정이다.
   */
  const [olderReady, setOlderReady] = useState(false);

  /** 구분선이 **지금** 창의 어디에 있는가. 렌더를 기다리지 않고 ref 로 판정한다. */
  const relationNow = useCallback(
    (): DividerViewportRelation | null =>
      relationFromKeys(itemsRef.current, viewableKeysRef.current),
    [],
  );

  /** 래치가 **왜** 걸렸는가 — 측정 seam 이 사진에 적는다(`pillsRef`). */
  const latchNoteRef = useRef<string | null>(null);

  // ---- 방이 바뀌면 이 목록의 판정을 전부 새로 한다 (#1892 R1 H-1) -------------
  //
  // 판정은 **방의 정체성**에 묶는다(`channelId`). 첫 판은 「목록이 비었는가」에
  // 묶었고, 에이전트가 일하는 방으로 옮기면 「작업 중」 자리 때문에 목록이 한 번도
  // 비지 않아 앞 방의 래치·기준선·바닥 판정이 새 방으로 넘어왔다. 앞 방에서 구분선을
  // 봤으면 새 방의 「안읽음으로」가 그 방문 내내 서지 않았고, 앞 방에서 위로 올라가
  // 있었으면 아래 필의 N 이 앞 방의 seq 를 기준선으로 새 방의 메시지를 셌다 — seq 는
  // 방마다 따로 매기므로 그 수는 거짓이다.
  //
  // 렌더 중에 바로잡는다(React 의 「이전 prop 과 비교해 상태를 고친다」 모양). 효과로
  // 미루면 새 방의 첫 프레임이 앞 방의 필을 한 번 그린다. 여기서 비우는 ref 들은
  // 이 렌더 직후 도착하는 네이티브 보고가 곧바로 읽는 것들이다. 타이머를 거두는 일은
  // 부수 효과라 아래 `convergeToEnd` 옆의 효과가 한다.
  const [judgedChannel, setJudgedChannel] = useState(channelId);
  if (!sameChannel(judgedChannel, channelId)) {
    setJudgedChannel(channelId);
    setAtBottom(true);
    setBaselineSeq(null);
    setRelationState(null);
    setUnreadLatched(false);
    setLanded(null);
    followingRef.current = true;
    atBottomRef.current = true;
    pendingVerdictRef.current = null;
    // 진입 앵커(#1025)를 다시 태운다. 새 목록은 앞 방의 오프셋에 서 있거나(자리
    // 표시가 목록을 붙잡은 경우) 오프셋 0 에서 다시 선다. 어느 쪽이든 새 방의 바닥이
    // 아니다.
    didInitialScrollRef.current = false;
    entrySettledRef.current = false;
    setOlderReady(false);
    viewableKeysRef.current = NO_KEYS;
    latchNoteRef.current = null;
  }

  /**
   * 진입 앵커가 기다리는 것 — **이 방의 메시지**가 목록에 왔다 (#1892 R1 H-1).
   *
   * `items` 의 길이로 보면 안 된다. 「작업 중」 자리와 보내는 중인 메아리는 메시지가
   * 하나도 없어도 행이 되고, 방이 바뀐 첫 렌더에는 `messages` 가 아직 앞 방의 것이다.
   * 둘 중 어느 것에 진입 앵커를 태워도 새 방의 첫 페이지는 앵커 없이 도착한다.
   */
  const holdsChannelContent =
    messages.length > 0 &&
    (channelId === undefined || uuidEq(messages[0].channelId, channelId));
  const holdsChannelContentRef = useRef(holdsChannelContent);
  holdsChannelContentRef.current = holdsChannelContent;

  /**
   * 목록(스크롤뷰) **자체의** 정체성 — 지금 든 행들의 방이다 (#1892 R1 H-1, 시뮬레이터 실측).
   *
   * 판정만 새로 해서는 모자랐다. 「작업 중」 자리가 목록을 붙잡으면 앞 방의 스크롤뷰가
   * 그대로 새 방을 받는다. 그 스크롤뷰의 `maintainVisibleContentPosition` 은 앞 판에서
   * 기록한 앵커를 들고 있고, 새 방의 진입 수렴이 끝나 그 prop 이 다시 켜지는 순간
   * 그 낡은 앵커를 clamp 없이 적용한다(리뷰 M-2 의 원인). 잰 기록
   * (`JUMP-PILLS-ROOMS`): 진입이 `2192→2396/3008` 로 끝을 오르다가 101ms 뒤
   * **`357`** 로 밀려났고, 목록은 구분선이 보이는 그 자리에 서서 래치가 걸렸다 —
   * 새 방의 「안읽음으로」는 서지 않았다. 자리표시가 없던 길은 로딩 표시가 목록을
   * 언마운트하므로 늘 새 스크롤뷰였고, 그래서 멀쩡했다.
   *
   * #2586 이 그 「낡은 앵커」를 쟀다 — prop 이 빠진 동안 셀이 납작해져 뷰가 재활용 풀을
   * 거쳐 다른 행의 것이 된다. `TimelineCell` 이 남아 있는 행의 뷰는 지키지만, 방이
   * 바뀌면 행이 통째로 바뀌므로 앵커 행 자체가 사라진다. 새 스크롤뷰가 여전히 맞다.
   *
   * 그래서 새 방의 행이 도착하면 **새 스크롤뷰**에서 받는다(`key`). 모든 방 진입이
   * 첫 마운트와 같은 길을 탄다. 행이 빈 동안은 앞 방의 이름을 그대로 들고 있다 —
   * 방이 바뀐 첫 렌더(앞 방의 행)나 빈 목록에서 다시 마운트하면, 새 목록은 앞 방의
   * 행이나 자리표시로 앵커를 기록하고 같은 일이 다시 난다.
   */
  const listRoomRef = useRef<string | null>(null);
  /** 이 목록의 줄을 모두 그려 두는가(아래 `drawWhole`, #5641). */
  const drawsWholeRef = useRef(false);
  const contentRoom =
    messages.length > 0
      ? messages[0].channelId.toLowerCase()
      : listRoomRef.current;
  if (contentRoom !== listRoomRef.current) {
    listRoomRef.current = contentRoom;
    drawsWholeRef.current = false;
    // 새 스크롤뷰는 맨 위에서, 아무것도 재지 않은 채 선다. 앞 스크롤뷰의 기하를
    // 들고 있으면 새 방의 수렴이 첫 라운드를 앞 방의 오프셋으로 판정한다.
    geometryRef.current = {offsetY: 0, contentHeight: 0, viewportHeight: 0};
    if (metricsRef) metricsRef.current = geometryRef.current;
  }
  const listKey = contentRoom ?? 'empty';
  // 링크 카드의 사이트 아이콘을 보인 줄에만 켜는 데 쓴다 — 가상화 목록의 마운트됨은 보임이 아니다(`rowViewability.ts`). 상태가
  // 아니라 외부 저장소라 이 목록은 다시 그려지지 않는다. 새 방(= 새 스크롤뷰, `listKey`)은 빈 저장소에서 시작한다.
  if (rowViewabilityRef.current === null || rowViewabilityRef.current.room !== listKey) {
    rowViewabilityRef.current = {room: listKey, store: createRowViewability()};
  }
  const rowViewability = rowViewabilityRef.current.store;

  // ---- 진입 베일 (#5403) ------------------------------------------------------
  // 마운트한 목록은 오프셋 0(대화의 맨 위)에 서고 곧 끝으로 간다(진입 수렴, 위 `olderReady` 의 설명). 시뮬레이터 녹화로 잰 그 몇 프레임 -
  // 「대화의 시작입니다」·옛 날짜가 4프레임(약 70ms), 중간 자리 한 프레임, 바닥 — 진입 직후 위에서 아래로 훑는 움직임으로 보인다.
  // 그래서 진입이 앉을 때까지(`settleEntry`) 목록을 그리지 않고 그 자리에 「불러오는 중」을 이어 둔다: 사람은 바닥에 앉은 첫 프레임만
  // 본다. 상한(`ENTRY_VEIL_MAX_MS`)이 지나면 무슨 일이 있어도 보인다. 필이 있는 대화 화면(`jumpPills`)만 쓴다 - 스레드 패널과 하네스는 목록이
  // 부모의 직접 자식인 채다. 목록의 정체성(`listKey`)마다 한 번이다: 새 스크롤뷰(방 진입)는 다시 베일을 쓰고, 같은 목록에 메시지가 붙는 것은 건드리지 않는다.
  const [unveiledKey, setUnveiledKey] = useState<string | null>(null);
  const listKeyRef = useRef(listKey);
  listKeyRef.current = listKey;
  const entryVeiled = jumpPills && holdsChannelContent && unveiledKey !== listKey;
  useEffect(() => {
    if (!entryVeiled) return undefined;
    const timer = setTimeout(() => setUnveiledKey(listKey), ENTRY_VEIL_MAX_MS);
    return () => clearTimeout(timer);
  }, [entryVeiled, listKey]);

  /** 출발점에 앉은 뒤 구분선이 창 안에 있으면 — 봤다. 래치를 건다. */
  const armLatchIfDividerSeen = useCallback(() => {
    if (!entrySettledRef.current) return;
    if (relationNow() !== 'in') return;
    latchNoteRef.current = `seen@${Math.round(geometryRef.current.offsetY)}`;
    setUnreadLatched(true);
  }, [relationNow]);

  /**
   * 「앉았다」를 여는 **하나뿐인 문** (#2680 R1 H-1).
   *
   * `entrySettledRef` 를 참으로 쓰는 곳은 여기뿐이다. 이 순간에 함께 서야 하는 것이
   * 셋 — 래치의 무장, 측정 seam, 옛 페이지 문(`olderReady`) — 이고, 문을 비껴 ref
   * 만 쓰는 길이 하나라도 있으면 그 뒤의 모든 `settleEntry()` 가 첫 줄에서 돌아가
   * 나머지가 방문 내내 닫힌 채 남는다. 실제로 그랬다: 진입이 앉기 전에 「안읽음」
   * 필을 누르면 `jumpToUnread` 가 ref 를 직접 썼고, 착지·손가락·풀림의 `settleEntry()`
   * 가 모두 헛돌아 `onStartReached` 가 끝내 붙지 않았다(리뷰 재현: 필 → 착지 → 손가락
   * 으로 맨 위 → 옛 페이지 부름 0).
   */
  const settleEntry = useCallback(() => {
    // 앉았다: 진입 베일을 걷는다(#5403). 이미 앉은 뒤의 호출은 값이 같아 아무 일도 하지 않는다.
    setUnveiledKey(listKeyRef.current);
    if (entrySettledRef.current) return;
    entrySettledRef.current = true;
    // 이제부터 맨 위에 닿는 것은 사람이 올라간 것이다 — 옛 페이지를 불러도 된다(#2604).
    setOlderReady(true);
    // 측정 seam 은 렌더마다 쓰인다. 앉는 순간 화면이 바뀌지 않으면(착지가 필을 그대로
    // 두면) 다시 그려지지 않아 사진이 옛 값을 읽으므로, 여기서도 적는다(R2 N-B 캡처).
    if (pillsRef?.current) pillsRef.current = {...pillsRef.current, settled: true};
    // 앉은 자리에서 이미 보이는 구분선은 본 것이다. 뒤에 새 메시지가 그것을 위로
    // 밀어내도 위 필이 「안 본 경계」처럼 서지 않는다(웹 IO 의 첫 보고와 같은 판정).
    armLatchIfDividerSeen();
  }, [armLatchIfDividerSeen, pillsRef]);

  /**
   * 따라가기 판정을 내리는 문 — `followingRef` 와 필(`atBottom`)을 한 번에 맞춘다.
   *
   * 필이 바뀔 때만 상태를 건드린다 — 스크롤 이벤트는 초당 60번 오고, 그때마다
   * 렌더를 부르면 목록 옆에서 도는 렌더가 곧 goal RN-P2a 의 버벅임이다.
   *
   * 판정을 내리지 않고 따라가기만 **붙드는** 자리가 하나 있다 — 점프가 가는 동안
   * (`beginJumpTravel`). 그때 필은 판정이 날 때까지 그대로 두고, 판정은 이 문으로
   * 온다. 비교를 `followingRef` 가 아니라 필 쪽(`atBottomRef`)과 하는 이유가 그것이다:
   * 붙들린 `false` 와 같은 값이라고 필을 건너뛰면 착지 판정이 필에 닿지 못한다.
   */
  const noteFollowing = useCallback(
    (next: boolean, leftAtSeq?: number | null) => {
      followingRef.current = next;
      if (atBottomRef.current === next) return;
      atBottomRef.current = next;
      setAtBottom(next);
      // 떠나는 순간의 가장 새 seq 가 기준선이다. 바닥에 닿으면 아래에 쌓인 것은 0이다.
      // 점프는 떠난 순간을 들고 온다 — 판정이 착지 뒤로 미뤄지기 때문이다.
      setBaselineSeq(
        next ? null : leftAtSeq !== undefined ? leftAtSeq : newestSeqRef.current,
      );
    },
    [],
  );

  /**
   * 미뤄 둔 착지 판정을 첫 기하 보고에서 내린다 (#2608 M-C). 기하를 적는 세 자리
   * (`onScroll`·`onContentSizeChange`·`onLayout`)가 적은 **직후** 부른다 — 그 뒤의
   * 보통 동작(따라가면 끝으로)이 방금 내린 판정을 그대로 탄다.
   */
  const resolvePendingVerdict = useCallback(() => {
    const waiting = pendingVerdictRef.current;
    if (waiting === null) return;
    const left = distanceToEnd(geometryRef.current);
    if (left === null) return;
    pendingVerdictRef.current = null;
    noteFollowing(followsEnd(geometryRef.current, left), waiting.leftAtSeq);
  }, [noteFollowing]);

  /**
   * `onViewableItemsChanged` 는 **처음 받은 함수 하나**여야 한다 — `FlatList` 는
   * 그것이 도중에 바뀌는 것을 허락하지 않는다. 그래서 ref 에 한 번 만들고, 읽는
   * 것은 전부 ref 다.
   */
  const onVisibleSeqRangeRef = useRef(onVisibleSeqRange);
  onVisibleSeqRangeRef.current = onVisibleSeqRange;
  const onVisibleMessagesRef = useRef(onVisibleMessages);
  onVisibleMessagesRef.current = onVisibleMessages;
  const onViewableItemsChanged = useRef(
    ({viewableItems}: {viewableItems: ViewToken<DisplayItem>[]}) => {
      const keys = viewableItems.map(token => token.item?.key ?? token.key);
      onVisibleSeqRangeRef.current?.(seqRangeOfTokens(viewableItems));
      onVisibleMessagesRef.current?.(viewableItems.flatMap(t => (t.item.kind === 'message' ? [t.item.message] : [])));
      // 링크 카드의 사이트 아이콘이 「한 번 보인 줄」을 알 수 있게 알린다(#4883). 이 콜백은 필이 있는 표면에만 걸린다 —
      // 필이 없는 표면(스레드 패널·하네스)은 아래 `value` 가 `null` 이라 줄이 늘 보인 것으로 친다.
      rowViewabilityRef.current?.store.update(keys);
      viewableKeysRef.current = keys;
      setRelationState(relationFromKeys(itemsRef.current, viewableKeysRef.current));
      const day = floatingDayFor(itemsRef.current, viewableKeysRef.current);
      setFloatingDay(current => (sameFloatingDay(current, day) ? current : day));
      armLatchIfDividerSeen();
    },
  ).current;

  // 목록이 바뀌어도 자리는 다시 판정한다 — 방을 연 뒤에야 읽음 스냅샷이 도착해
  // 구분선이 새로 서는 경우, 보이는 행 보고는 새로 오지 않는다.
  useEffect(() => {
    if (!jumpPills) { onVisibleMessagesRef.current?.(messages); return; }
    // 같은 칸에서 점이 글이 되면 FlatList가 가시성 변경을 따로 알리지 않을 수 있다.
    if (typingKeys.size && viewableKeysRef.current.some(key => key.startsWith('typing:'))) {
      const real = new Map(data.flatMap(item => item.slotKey ? [[item.slotKey, item.key] as const] : []));
      viewableKeysRef.current = viewableKeysRef.current.map(key => real.get(key) ?? key);
      rowViewabilityRef.current?.store.update(viewableKeysRef.current);
    }
    setRelationState(relationFromKeys(items, viewableKeysRef.current));
    const day = floatingDayFor(items, viewableKeysRef.current);
    setFloatingDay(current => (sameFloatingDay(current, day) ? current : day));
    if (viewableKeysRef.current.length > 0) {
      const keys = new Set(viewableKeysRef.current), visible = items.flatMap(it => (it.kind === 'message' && keys.has(it.key) ? [it.message] : []));
      if (visible.length > 0) onVisibleMessagesRef.current?.(visible);
    }
  }, [jumpPills, items, messages, data, typingKeys]);

  const unreadJumpCount = countUnreadJump(unreadCount);
  const relation: DividerViewportRelation | null = jumpPills
    ? relationState
    : 'absent';
  const showJumpUnread =
    jumpPills && shouldShowJumpUnread(relation, unreadJumpCount, unreadLatched);
  // 펼친 요약은 방문에 묶는다. 알약이 물러나거나 요약이 바뀌면 접힌 채로 다시 시작한다.
  const [openSummary, setOpenSummary] = useState<string | null>(null);
  const foldSummary = useCallback(() => setOpenSummary(null), []);
  // 요약의 한 줄을 눌러 근거로 떠난 방문. 도착한 자리에서 구분선이 보여 새 글 알약이 물러나도 요약은 접힌 채 남는다 — 나머지 줄도 다시 볼 수 있다.
  const [keptSummary, setKeptSummary] = useState<string | null>(null);
  const showSummary = jumpPills && summary !== undefined && (showJumpUnread || keptSummary === summary.visitId);
  if (openSummary !== null && (!showSummary || summary?.visitId !== openSummary)) setOpenSummary(null);
  const newCount = useMemo(
    () =>
      baselineSeq === null
        ? 0
        // 대화에 그려지는 행만 센다(#4888): 스레드로만 간 답글은 대화에 서지 않으므로 「새 메시지 N」을 올리면 안 된다.
        : countNewerThan(drawnRows(messages, mainFlow), baselineSeq, myMemberId),
    [messages, baselineSeq, myMemberId, mainFlow],
  );
  const showJumpLatest = jumpPills && !hideJumpLatest && (!atBottom || detachedWindow);
  if (pillsRef) {
    pillsRef.current = {
      unread: showJumpUnread,
      latest: showJumpLatest,
      relation,
      latched: unreadLatched,
      latchNote: unreadLatched ? latchNoteRef.current : null,
      settled: entrySettledRef.current,
      day: dayPillLive && floatingDay !== null && !showJumpUnread && !showSummary,
    };
  }

  /**
   * 다음 `scrollToIndex` 가 목적지를 창의 어디에 놓는가. 인용은 가운데(앞뒤가
   * 함께 읽혀야 뜻이 산다), 안읽음 필은 위(경계 아래부터 읽어 내려간다).
   * `onScrollToIndexFailed` 의 회복이 같은 자리에 다시 놓으려면 이 값을 알아야 한다.
   */
  const scrollViewPositionRef = useRef(0.5);
  const scrollViewOffsetRef = useRef(0);

  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const {contentOffset, contentSize, layoutMeasurement} = event.nativeEvent;
      const previous = geometryRef.current;
      lastScrollAtRef.current = Date.now();
      scrollLogRef?.current?.push({
        k: 's',
        t: Date.now(),
        y: contentOffset.y,
        content: contentSize.height,
        view: layoutMeasurement.height,
        user: fingerOnListRef.current || dragOwnsScrollRef.current,
        pin: Date.now() < scrollPinUntilRef.current,
      });
      // A taller list is not a gesture. UIKit can also report momentum for our
      // own glide, so require actual upward travel owned by a preceding drag.
      const readingUp = (fingerOnListRef.current || momentumAfterDragRef.current)
        && contentOffset.y < previous.offsetY && jumpTravelRef.current === null
        && Date.now() >= scrollPinUntilRef.current;
      noteGeometry({
        offsetY: contentOffset.y,
        contentHeight: contentSize.height,
        viewportHeight: layoutMeasurement.height,
      }, readingUp);
      // A travel that ended before any geometry was reported is judged by the
      // first report that has it (#2608 M-C) — this may be that report.
      resolvePendingVerdict();
      // A jump is still on its way (#1892 R2 H-A): this event is its motion, and
      // the verdict waits for the list to stop (`beginJumpTravel`). The geometry
      // above is kept either way — it is exactly what that verdict reads.
      const travel = jumpTravelRef.current;
      if (travel !== null) {
        travel.lastMotionAt = Date.now();
        return;
      }
      // A scroll this component STARTED is not the reader going anywhere. Every
      // intermediate position of a travel to the end is far from the end, so
      // answering them would revoke `following` mid-flight and cancel the very
      // correction that gets the sender to their own message. See the header.
      if (Date.now() < scrollPinUntilRef.current) return;
      // ## 창이 좁아진 것도 사람이 움직인 것이 아니다 (goal RN-P2b / #998)
      //
      // 입력 중 컴포저가 커지면서 최근 메시지가 입력창 뒤에 가려지는 회귀를 막는다.
      //
      // 컴포저는 고정 높이가 아니다 — 두 줄째로 넘어가는 글자, `@` 가 여는 멘션
      // 목록(최대 180pt), 턴이 열리며 서는 활동 줄. 전부 아래에서 위로 자라고,
      // 리스트는 `flex: 1` 이라 그만큼 짧아진다.
      //
      // 그때 `contentOffset` 은 그대로인데 `layoutMeasurement.height` 만 ΔH 작아지고,
      // 아래 식은 ΔH 만큼 커진다. 그 값을 실은 스크롤 이벤트가 `onLayout` 보다 먼저
      // 도착하면 이 줄은 그것을 「읽던 사람이 위로 올라갔다」로 읽어 버린다 — 멘션
      // 목록 하나면 임계값 120pt 를 이미 넘는다. 그러고 나면 뒤따라온 `onLayout` 은
      // `following` 이 거짓이라 아무것도 하지 않고, 방금 쓴 메시지는 컴포저 뒤에
      // 남는다. 손가락은 유리에 닿은 적이 없다.
      //
      // 그래서 **줄어든 만큼은 거리에서 뺀다.** 창의 변화는 창의 것이지 사람의 것이
      // 아니다. 보정은 전환이 실린 그 한 이벤트에만 걸린다(다음 이벤트부터는
      // `previous.viewportHeight` 가 이미 새 값이라 `shrankBy` 가 0이다), 그리고
      // 진짜로 과거를 읽고 있던 사람은 그대로 남는다 — 500pt 떨어져 있었으면 보정
      // 뒤에도 500pt 이고, 임계값을 넘는다.
      const shrankBy = Math.max(
        0,
        previous.viewportHeight - layoutMeasurement.height,
      );
      const distanceFromEnd =
        contentSize.height -
        (contentOffset.y + layoutMeasurement.height) -
        shrankBy;
      // 출발점에 앉았는지는 여기서 판정하지 않는다 (#1892). 마운트 직후의 목록은
      // 첫 배치만 든 짧은 콘텐츠라 오프셋 0 에서도 「끝 근처」로 읽히고, 그 순간
      // 보이는 맨 위 행들 사이에 구분선이 있으면 사람이 본 적 없는 경계로 래치가
      // 걸린다(시뮬레이터에서 실제로 그렇게 위 필이 끝내 안 섰다). 앉았다는 것은
      // 진입 수렴이 끝났거나(`release`) 손가락이 목록을 잡았을 때(`onScrollBeginDrag`)
      // 뿐이다.
      noteFollowing(followsEnd(geometryRef.current, distanceFromEnd));
    },
    [noteGeometry, noteFollowing, resolvePendingVerdict, scrollLogRef],
  );

  // ---- 점프가 데려간 행에 초점을 둔다 (#1892 R1 M-3) --------------------------
  //
  // 필은 누르는 순간 사라진다. VoiceOver 초점이 그 필에 있었으면 초점은 갈 곳을
  // 잃고, 화면을 보지 않는 사람은 목록이 어디에 섰는지 모른다. 웹은 두 점프 모두
  // 착지한 행으로 초점을 옮긴다(`scheduleFocusRowStationBySeq`). 폰도 같은 행으로
  // 옮긴다 — 「최신으로」는 가장 아래 메시지, 「안읽음으로」는 구분선 아래 첫 메시지.
  //
  // 행의 노드는 행이 스스로 알린다(`MessageRow` 의 `registerRowNode`). 행을 새 틀로
  // 감싸 ref 를 달면 감싸고 벗기는 순간마다 행이 다시 마운트되고, 초점을 줄 노드가
  // 바로 그 순간 바뀐다. 알리는 함수는 하나를 모든 행이 나눠 쓰므로 행의 memo 는
  // 그대로 맞는다.
  const rowNodesRef = useRef(new Map<string, View>());
  const registerRowNode = useCallback((id: string, node: View) => {
    const key = id.toLowerCase();
    rowNodesRef.current.set(key, node);
    dmSight?.look();
    // 떼는 쪽이 자기 노드를 이름으로 지목한다 — 같은 행이 다시 붙은 뒤에 앞 노드의
    // 정리가 도착해도 새 노드를 지우지 않는다(`anchorRef` 래퍼와 같은 이유).
    return () => {
      if (rowNodesRef.current.get(key) === node) {
        rowNodesRef.current.delete(key);
        dmSight?.look();
      }
    };
  }, [dmSight]);
  const focusTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const cancelFocus = useCallback(() => {
    if (focusTimerRef.current !== undefined) {
      clearTimeout(focusTimerRef.current);
      focusTimerRef.current = undefined;
    }
  }, []);
  /**
   * `delayMs` 뒤에 그 행으로 초점을 옮긴다. 행이 아직 안 붙었으면 라운드마다 다시
   * 보고, `FOCUS_WAIT_MS` 를 넘기면 조용히 그만둔다. 새 이동·손가락·방 전환이
   * 걸린 것을 거둔다 — 초점은 사람이 **방금** 한 동작의 결과여야 한다.
   */
  const focusRow = useCallback(
    (id: string | null, delayMs: number) => {
      cancelFocus();
      if (id === null) return;
      const key = id.toLowerCase();
      const giveUpAt = Date.now() + delayMs + FOCUS_WAIT_MS;
      const attempt = () => {
        focusTimerRef.current = undefined;
        const node = rowNodesRef.current.get(key);
        if (node === undefined) {
          if (Date.now() < giveUpAt) {
            focusTimerRef.current = setTimeout(attempt, CONVERGE_ROUND_MS);
          }
          return;
        }
        // `WorkConsoleScreen` 과 같은 두 줄이다(노드 → 손잡이 → 초점). 그쪽이 감싼
        // `InteractionManager` 는 RN 0.86 에서 폐기 경고를 내므로 새로 쓰지 않는다 —
        // 기다림은 이미 위의 `delayMs` 가 착지 시각으로 한다.
        const handle = findNodeHandle(node);
        if (handle !== null) AccessibilityInfo.setAccessibilityFocus(handle);
      };
      focusTimerRef.current = setTimeout(attempt, delayMs);
    },
    [cancelFocus],
  );

  /** 지금 창에 보이는 가장 아래 메시지 행 — 보고가 없으면 `null`. */
  const lastVisibleMessageId = useCallback((): string | null => {
    const visible = new Set(viewableKeysRef.current);
    const all = itemsRef.current;
    for (let index = all.length - 1; index >= 0; index -= 1) {
      const item = all[index];
      if (item.kind === 'message' && visible.has(item.key)) return item.message.id;
    }
    return null;
  }, []);

  // ---- 점프의 이동 — 멈추면 끝나고, 끝나면 다시 판정한다 (#1892 R1 M-1 · R2 H-A) ----
  //
  // 인용·고정·검색·세션 앵커·알림 착지, 그리고 「안읽음으로」는 전부 `scrollToIndex`
  // 로 한 줄에 간다. 가는 동안의 스크롤 보고는 **이 목록이 움직인 것**이지 사람이 고른
  // 자리가 아니다. R1 이 시뮬레이터에서 잰 대로, 아직 안 잰 줄로 가는 점프는
  // `onScrollToIndexFailed` 가 목록을 대략의 자리에 세우는데 새 목록에서는 그 자리가
  // 잰 데까지의 끝(788/1399)으로 clamp 되고, 그 보고를 「바닥에 있다」로 읽으면
  // 따라가기가 켜져 착지 대신 꼬리로 끌려갔다. 그래서 점프는 가는 동안 판정을 쥔다.
  //
  // R2 는 그것을 시계(800ms)로 쥐었고, **놓을 때 다시 보지 않았다**(design-review 2594
  // R2 H-A). 끝난 프로그램 스크롤이 보내는 마지막 보고(RN `_handleFinishedScrolling`)는
  // 그 800ms 안에 와서 버려졌고, 목표가 지금 자리로 clamp 되면(끝 근처 착지·짧은
  // 대화) 보고는 아예 오지 않는다(`scrollToOffset:animated:` 의 같은 점 반환). 가장 새
  // 메시지 위에 서서 「최신 메시지로 이동」을 보았고, 다음 메시지는 따라가지 않았다.
  // base 는 마지막 보고로 다시 판정했으므로, 오프셋이 움직인 절반은 R2 가 만든 회귀다.
  //
  // 이제 쥐는 것은 **이동과 함께 끝난다**:
  //
  //   - 가는 동안의 보고는 움직임으로만 센다(`onScroll`). 기하는 그대로 적는다.
  //   - `JUMP_SETTLE_MS` 동안 움직임이 없으면 이동이 끝난 것이다. 움직이지 않은
  //     착지도 요청 시각부터 같은 규칙으로 끝난다 — 보고가 오지 않는 절반이 그것이다.
  //   - 끝나면 **멈춘 자리에서**(`geometryRef`) 바닥을 다시 판정한다. 회복이 걸려 있는
  //     동안(다음 프레임에 다시 묻는 중)에는 끝나지 않는다 — 대략의 자리는 착지가 아니다.
  //   - 전송·「최신으로」·방 전환은 걸린 이동을 판정 없이 거둔다. 그 요청이 스스로
  //     판정한다. 다른 점프는 앞 이동의 판정을 **떠난 순간째로** 물려받고(#2618 N-1),
  //     손가락은 그 판정을 자기 첫 보고에 넘긴다(#2618). 어느 쪽이든 필 쪽은 앞
  //     점프가 떠난 뒤로 아직 판정된 적이 없다.
  //
  // **필은 판정이 날 때까지 그대로 둔다.** 점프는 따라가기만 붙든다 — 가는 동안 도착한
  // 메시지가 목록을 끌어내리면 안 되기 때문이다. 떠나자마자 「최신으로」를 세우면, 제자리
  // 착지는 그 필을 한 번 번쩍이고 거둔다. 멀리 가는 점프의 필은 착지하며 선다.
  const jumpTravelTimerRef = useRef<ReturnType<typeof setInterval> | undefined>(
    undefined,
  );
  const recoveryFrameRef = useRef<number | undefined>(undefined);

  /** 걸린 이동을 판정 없이 거둔다. 다음 보고나 새 요청이 판정한다. */
  const cancelJumpTravel = useCallback(() => {
    if (jumpTravelTimerRef.current !== undefined) {
      clearInterval(jumpTravelTimerRef.current);
      jumpTravelTimerRef.current = undefined;
    }
    if (recoveryFrameRef.current !== undefined) {
      cancelAnimationFrame(recoveryFrameRef.current);
      recoveryFrameRef.current = undefined;
    }
    jumpTravelRef.current = null;
  }, []);
  // 앉히기는 이동과 따로 거둔다: 이동은 목록이 잠깐 멎기만 해도 끝나지만, 줄이 더 그려지며 자리가 다시 밀릴 수 있다.
  const cancelLanding = useCallback(() => {
    if (landingFrameRef.current !== undefined) cancelAnimationFrame(landingFrameRef.current);
    landingFrameRef.current = undefined;
  }, []);
  useEffect(() => cancelLanding, [cancelLanding]);

  /**
   * 이동이 끝났다 — 멈춘 자리에서 판정한다.
   *
   * **판정이 「따라가기」면 이동 동안 벌어진 틈을 메운다** (#2608 M-B). 가는 동안에는
   * 따라가기를 붙들었으므로 그사이 붙은 말은 따라가지 않았다(`onContentSizeChange`).
   * 판정만 내리고 끝내면 그 말이 접힌 아래에 숨고, 목록은 스스로 따라가는 중이라고
   * 믿으니 필도 서지 않는다 — 가장 흔한 알림 탭 길 위의 약 0.45초 창이었다. 이동 밖에서
   * 붙었다면 따라갔을 말이므로 미뤄 둔 따라가기를 지금 한다(도착이 부르는 것과 같은
   * `scrollToEnd` 활강). **가는 동안 말이 붙었을 때만** 메운다 — 붙은 것 없이 끝 근처에
   * 앉은 착지는 사람이 간 그 자리에 둔다. 다른 길 — 떠난 뒤 새 말이 있으면 필을 세운다 — 을 고르지
   * 않은 이유: 그러면 같은 착지가 0.45초 창 안에 말이 붙었느냐는 **우연**으로 필을
   * 세우거나 말거나 한다. 판정은 목록이 선 자리의 사실이어야 한다.
   *
   * **기하를 모르면**(목록이 아직 한 번도 보고하지 않았다) 판정을 **첫 기하 보고로
   * 미룬다** (#2608 M-C). 첫 판은 판정하지 않고 붙든 채로 놓았는데, 목표가 지금 자리인
   * 착지는 스크롤 보고를 보내지 않고 `onLayout`·`onContentSizeChange` 는 따라가는 중일
   * 때만 움직이니, 아무도 판정하지 않았다. 필 쪽 판정으로 되돌리는 길도 있었지만, 새
   * 목록은 맨 위에서 서므로 「바닥이다」가 거짓일 수 있다 — 첫 보고가 사실을 말한다.
   *
   * **메우기를 걸었으면 `onLanded` 는 그 활강이 끝난 뒤다** (#2618 N-2). 「안읽음으로」의
   * 초점 이동이 그것이다. 움직이는 행에 초점을 주면 VoiceOver 가 그 행을 보이게 한 번
   * 더 스크롤하고, 메우기는 창을 최대 `FOLLOW_THRESHOLD_PX` 올린다 — viewPosition 0 이
   * 구분선과 첫 안읽음 행을 놓은 바로 그 띠다. 그러면 붙은 말이 다시 접힌 아래로
   * 가고, VoiceOver 사용자에게만 M-B 가 돌아온다. 「최신으로」가 `GLIDE_SETTLE_MS` 를
   * 기다리는 것과 같은 모양이다.
   *
   * **착지는 출발점이다**(R2 N-B). 점프가 진입의 몫을 가져간 방문은 진입 수렴이 없어
   * 드래그·필·전송 없이는 「앉음」이 오지 않았고, 드래그하지 않는 VoiceOver 사용자는
   * 구분선을 보고도 래치가 안 걸려 위 필이 다시 섰다. R1 이 점프 순간에 앉히지 않은
   * 이유 — 애니메이션 중 지나가는 구분선 보고가 래치를 건다 — 는 이동이 끝난 지금은
   * 없다. 창에 남은 행이 사람이 보는 것이다(`release` 와 같은 판단).
   */
  const endJumpTravel = useCallback(() => {
    const travel = jumpTravelRef.current;
    if (travel === null) return;
    cancelJumpTravel();
    let glide = false;
    const left = distanceToEnd(geometryRef.current);
    if (left === null) {
      pendingVerdictRef.current = {leftAtSeq: travel.leftAtSeq};
    } else {
      const following = followsEnd(geometryRef.current, left);
      noteFollowing(following, travel.leftAtSeq);
      // 메우는 것은 **가는 동안 남의 말이 붙었을 때**뿐이다. 붙은 것이 없는데 끝에서
      // 1–120pt 앞에 앉은 착지 — 「안읽음으로」가 구분선을 창 맨 위에 놓은 자리 — 를
      // 끝으로 더 밀면, 사람이 방금 간 줄이 창 밖으로 나간다.
      const arrivedDuringTravel = newestSeqRef.current !== travel.leftAtSeq;
      if (following && left > ARRIVED_PX && arrivedDuringTravel) {
        listRef.current?.scrollToEnd({animated: true});
        glide = true;
      }
    }
    settleEntry();
    travel.onLanded?.(glide ? GLIDE_SETTLE_MS : 0);
  }, [cancelJumpTravel, listRef, noteFollowing, settleEntry]);

  /**
   * 점프 하나가 떠난다. 앞선 이동은 거둔다 — 새 요청이 이긴다.
   *
   * **거두되 떠난 순간은 물려받는다** (#2618 N-1). 끝나지 않은 이동 — 가는 중이거나
   * 기하를 기다리는 판정(#2608 M-C) — 은 판정 없이 사라지고, 필 쪽은 그 점프가 떠나기
   * 전 그대로다. 그러니 사람이 바닥을 떠난 것은 **앞 점프가 떠난 순간**이다. 새 점프가
   * 그 순간을 다시 잡으면 앞 이동 동안 붙은 말이 어디에도 잡히지 않는다: 끝 근처
   * 착지는 그 말을 메우지 않고(`arrivedDuringTravel`), 먼 착지의 필은 그 말을 세지
   * 않는다(「최신 메시지로 이동」).
   */
  const beginJumpTravel = useCallback(
    (onLanded?: (delayMs: number) => void) => {
      const unjudged = jumpTravelRef.current ?? pendingVerdictRef.current;
      cancelJumpTravel();
      pendingVerdictRef.current = null;
      const now = Date.now();
      jumpTravelRef.current = {
        startedAt: now,
        lastMotionAt: now,
        recovering: false,
        leftAtSeq:
          unjudged !== null ? unjudged.leftAtSeq : newestSeqRef.current,
        onLanded,
      };
      // 따라가기만 붙든다 — 필은 판정이 날 때까지 그대로다(위 머리말).
      followingRef.current = false;
      jumpTravelTimerRef.current = setInterval(() => {
        const travel = jumpTravelRef.current;
        if (travel === null) return;
        const at = Date.now();
        if (at - travel.startedAt >= JUMP_TRAVEL_MAX_MS) {
          endJumpTravel();
          return;
        }
        if (travel.recovering) return;
        if (at - travel.lastMotionAt >= JUMP_SETTLE_MS) endJumpTravel();
      }, CONVERGE_ROUND_MS);
    },
    [cancelJumpTravel, endJumpTravel],
  );

  // ---- `scrollToIndex` 의 문 (#2608 N-E) ---------------------------------------
  //
  // 이 파일에서 `scrollToIndex` 를 부르는 자리는 아래 하나뿐이다
  // (`__tests__/conversationHygiene.test.tsx` 가 `src/` 전체에서 개수로 센다).
  //
  // 이유는 `VirtualizedList` 가 아직 안 잰 목표를 `onScrollToIndexFailed` 로 **그 자리에서
  // (동기로)** 알리고, 그 회복이 걸린 점프 이동의 일부라는 데 있다 — 회복은 이동이 없으면
  // 아무것도 하지 않는다(손가락이 거둔 이동을 다시 쥐지 않게, R2 N-A). 그러니 이동을
  // 걸지 않고 부른 `scrollToIndex` 는 실패를 조용히 삼킨다: 「눌렀는데 아무 일도 안
  // 일어남」. 날짜로 가기·스레드 루트로 가기 같은 새 이동은 `travelToIndex` 를 탄다.
  //
  // 어기면 개발 빌드에서 크게 실패한다. 배포 빌드에서는 그 요청 하나를 버린다.

  /** 걸린 이동 안에서만 `scrollToIndex` 를 부른다. 이 파일의 유일한 호출이다. */
  const scrollToIndexInTravel = useCallback(
    (index: number, viewPosition: number, animated: boolean, viewOffset = 0) => {
      if (jumpTravelRef.current === null) {
        failWithoutTravel('scrollToIndex was asked for outside a jump travel');
        return;
      }
      // `onScrollToIndexFailed` 의 회복이 같은 자리에 다시 놓으려면 이 값을 안다.
      scrollViewPositionRef.current = viewPosition;
      scrollViewOffsetRef.current = viewOffset;
      // 입력창 밑으로 들어간 몫은 창으로 치지 않는다: 「가운데」는 보이는 칸의 가운데다.
      listRef.current?.scrollToIndex({index, viewPosition, viewOffset: viewOffset - viewPosition * UNDER_DOCK, animated});
    },
    [listRef],
  );

  /**
   * 점프 하나 — 이동을 걸고, 그 줄로 간다. `onLanded` 는 이동이 끝나며 부르고, 착지가
   * 건 활강이 아직 남았으면 그 시간을 넘긴다(`endJumpTravel`).
   */
  const travelToIndex = useCallback(
    (
      index: number,
      viewPosition: number,
      animated: boolean,
      onLanded?: (delayMs: number) => void,
      viewOffset = 0,
    ) => {
      beginJumpTravel(onLanded);
      scrollToIndexInTravel(index, viewPosition, animated, viewOffset);
    },
    [beginJumpTravel, scrollToIndexInTravel],
  );

  // ===========================================================================
  // 끝까지 데려가는 일 하나 (goal RN-P3 · RN-B4a/#1025)
  //
  // 아래 루프는 원래 **전송**만을 위한 것이었다. #1025 가 밝힌 것은 **진입**이 같은
  // 물리에 걸려 있다는 사실이다 — 긴 채널 진입 시 최하단이 아니라 상단 어중간한 위치에서
  // 멈추던 회귀의 근본 원인이다.
  //
  // 진입 시점의 리스트는 첫 배치(기본 10행)만 측정돼 있고, 헤더에 적어 둔 대로
  // `VirtualizedList` 는 tail spacer 를 측정된 데까지로 **자른다**. 그래서 최초
  // `scrollToEnd` 는 「지금까지 측정된 끝」에 착지하고, 그 자리는 긴 대화의 위쪽
  // 어딘가다 — 어중간한 그 자리. 리스트는 착지한 자리에서 다음 배치를 재고 콘텐츠가
  // 자란다. 그 `onContentSizeChange` 가 두 번째 기회이고, 두 가지가 그것을 죽이고
  // 있었다:
  //
  //   1. 두 번째 호출은 `animated: !converging` = **활강**이었다. 활강의 중간 지점은
  //      새 끝에서 한 배치(≈600pt)만큼 떨어져 있고 임계값은 120pt 다. 그 스크롤
  //      이벤트 하나가 `following` 을 끄고, 그 뒤로는 아무도 데려가지 않는다.
  //   2. 자란 콘텐츠를 실은 스크롤 이벤트도 똑같이 읽힌다 — 오프셋은 그대로인데
  //      `contentSize` 만 커졌으니 「끝에서 멀어졌다」가 되고, 사람은 손도 대지 않았다.
  //
  // 전송이 이미 답을 갖고 있었다: 보정이 도는 동안 스크롤에 **핀**을 걸고, 즉시
  // (비애니메이션) 라운드를 도착할 때까지 돌리고, 그동안만
  // `maintainVisibleContentPosition` 을 뗀다. 그래서 그 기계를 이름 있는 함수로 꺼내
  // 진입도 같이 쓴다. 진입은 언제나 `near=false` 로 들어간다 — 진입 시점의
  // 「가깝다」는 잘린 콘텐츠 높이가 하는 거짓말이고(뷰포트를 아직 못 재었으면 거리는
  // 아예 `null` 이라 「가깝다」로 접힌다), 그 거짓말을 믿은 것이 결함 그 자체였다.
  //
  // **읽던 위치 복원 정책은 이 코드에 없다**(#1025 진단 결과): `lastReadSeq` 는 안 읽은
  // 구분선을 그리는 데만 쓰이고, 진입 앵커는 처음부터 「최신(하단)」 하나였다. 그러니
  // 이 수리는 정책 충돌이 아니라 **원래의 의도가 물리에 져 있던 것**의 복구다.
  // ===========================================================================
  const convergeFrameRef = useRef<number | undefined>(undefined);
  const convergeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  const cancelConvergence = useCallback(() => {
    if (convergeFrameRef.current !== undefined) {
      cancelAnimationFrame(convergeFrameRef.current);
      convergeFrameRef.current = undefined;
    }
    if (convergeTimerRef.current !== undefined) {
      clearTimeout(convergeTimerRef.current);
      convergeTimerRef.current = undefined;
    }
    // A follow glide's claim ends with every other one (#2686): whoever cancels
    // here — a travel, a finger, a jump, a room change — judges for itself.
    if (followSettleTimerRef.current !== undefined) {
      clearTimeout(followSettleTimerRef.current);
      followSettleTimerRef.current = undefined;
    }
    // 안착 확인(`armSettle`, #5310)도 같다: 새 이동·손가락·방 전환이 거두고, 그 이동이 스스로 끝을 묻는다.
    if (settleTimerRef.current !== undefined) {
      clearTimeout(settleTimerRef.current);
      settleTimerRef.current = undefined;
    }
    convergingRef.current = false;
    // 중립 앵커와 넓힘은 이동의 것이다 — 이동을 거두는 모든 길(손가락·방 전환·다른 이동·언마운트)이 함께 끈다(#4689). 앵커가 끄는 것은 보초의
    // 높이뿐이라 y 가 안 변하고, 그래서 어느 커밋에서 꺼도 보정이 생기지 않는다(`neutralAnchor.tsx`).
    endFarLatest();
  }, [endFarLatest]);

  const convergeToEnd = useCallback(
    (mode: 'entry' | 'send' | 'latest') => {
      cancelConvergence();
      // A new travel supersedes a focus still waiting for an earlier landing, and
      // a jump still on its way — without a verdict: this travel sets its own.
      cancelFocus();
      cancelJumpTravel();
      pendingVerdictRef.current = null;
      // Following again, because they are now at the bottom on purpose — the next
      // arrival from anyone else should keep them there. Through the one door, so
      // the 「최신으로」 pill steps down in the same moment (#1892).
      noteFollowing(true);
      const startedAt = Date.now();
      const hardStop = startedAt + CONVERGE_MAX_MS;
      /** Extended on every round that gets somewhere; see `CONVERGE_IDLE_MS`. */
      let idleStop = startedAt + CONVERGE_IDLE_MS;
      /**
       * The furthest down this correction has reached, as a scroll OFFSET.
       *
       * Offset, and not distance-to-the-end, and the measurement is what settled
       * it. Distance was the obvious choice and it reads backwards during exactly
       * the case that needs it: every round teaches the list about rows it had
       * only estimated, so `contentHeight` grows FASTER than the scroll advances
       * and the gap to the end gets bigger while the reader is visibly getting
       * closer. Judged on that, the correction declared itself stuck almost at
       * once — `measure/` read 4,007px left below the fold, worse than the flat
       * deadline it replaced. The offset only ever grows while this loop runs, so
       * it says what "getting somewhere" means without lying about it.
       */
      let furthest = Number.NEGATIVE_INFINITY;
      scrollPinUntilRef.current = idleStop;

      // Near the tail there is no clamp to climb and the glide that shipped is
      // right. `null` — a list that has never scrolled or been laid out — counts
      // as near: it has no history to be lost in. **Entry is never near**, for the
      // reason in the note above.
      //
      // `latest` is the 「최신으로」 pill (#1892): the same travel as a send, and
      // the one of the three a person asked for by pressing something.
      //
      // **It never glides** (#4689 — jumping to the latest message from scrolled-up history
      // must land immediately without a glide). The glide is UIKit's `setContentOffset(animated:)`,
      // whose duration is fixed whatever the distance — measured (16 Pro, Debug, a
      // 0.6-screen distance, 6 presses): 300–383ms from the press to the last row
      // standing, 17–18 frames, against 15–25ms for the instant hop the same press
      // takes from three screens away. A person who pressed it to get to the newest
      // message was being made to watch the list slide for a third of a second.
      // 「동작 줄이기」 therefore no longer decides anything here: the answer is
      // already instant. A send stays gliding — the reader's own message eases in,
      // and nobody pressed anything for it.
      const distance = distanceToEnd(geometryRef.current);
      const near =
        mode !== 'entry' &&
        (distance === null || distance <= geometryRef.current.viewportHeight);
      const glide = near && mode !== 'latest';
      convergingRef.current = !near;
      // **A far 「최신으로」 never takes the prop off** (#4689). Off for the
      // correction and back on at release is how the stale anchor came back: the
      // re-attach applied `−y` of a row that had been unmounted on the way (16
      // Pro, 300 rows: −14,854pt from the middle, −2,631pt from near the top),
      // which showed the old content again and sent the hold ticks back down
      // for 200–415ms. So the prop stays on and the anchor is made neutral
      // instead — an always-mounted sentinel that is the native anchor for the
      // length of the travel and never moves (`neutralAnchor.tsx`). Entry and
      // send keep the toggle, as before: their numbers (#2586, #2604) were
      // earned with it.
      const neutral = mode === 'latest' && !near;
      /** 가는 동안 수렴·착지 유지 틱의 간격 — 넓힌 판이 붙는 즉시 끝으로 다시 가도록 먼 「최신으로」만 한 프레임이다. */
      const roundMs = neutral ? FAR_LATEST_ROUND_MS : CONVERGE_ROUND_MS;
      const contentAtPress = geometryRef.current.contentHeight;
      let widened = false;
      /**
       * 꼬리가 잘려 있던 방이면(누른 뒤 콘텐츠가 `FAR_LATEST_GROWTH_PX` 넘게 자랐다) 한 판·창을 넓힌다 — 잘린 꼬리를 배치 사슬이 아니라 몇 판에
       * 마운트한다(#4689 원인 B, `FAR_LATEST_BATCH`). 수렴 틱과 착지 유지 틱이 매번 묻는다: 도착이 잘린 끝에서 일찍 선언돼도(첫 판이 붙기 전) 유지 틱이 이어 묻는다.
       */
      const widenIfTruncated = () => {
        if (!neutral || widened) return;
        if (geometryRef.current.contentHeight - contentAtPress <= FAR_LATEST_GROWTH_PX) return;
        widened = true;
        setWidenTail(true);
      };
      /**
       * 가장 아래 메시지 행이 마운트됐는가 — 잘린 꼬리가 다 이어졌는가. 안 됐으면 이동은 끝나지 않았다: 판이 렌더되는 동안(Debug 시뮬 SE: 한 판 수백 ms)
       * 콘텐츠는 자라지 않아 「조용」해 보이기 때문에 자람만 보고 착지 유지를 놓으면 마지막 판 앞에서 낡은 앵커를 다시 만난다.
       */
      const tailMounted = () => {
        const newest = lastMessageId(itemsRef.current);
        return newest === null || rowNodesRef.current.has(newest.toLowerCase());
      };
      if (neutral) {
        // A far send cancelled by this press may have left the prop off; it comes
        // back first, so the travel starts from the prop the sentinel can govern.
        setChasingTail(false);
        anchorStore.set('neutral');
      } else if (!near) {
        // Off for the correction, back on the moment it ends.
        setChasingTail(true);
      }

      /**
       * One hop toward the end.
       *
       * `latest` aims at the content the scroll view actually holds, not at the
       * list's estimate of where the data ends (#1892, measured below). The
       * other two keep `scrollToEnd`, for the reason in the round's comment —
       * this change is scoped to the travel that had to be made to land.
       */
      const hop = (animated: boolean) => {
        const geometry = geometryRef.current;
        if (
          mode === 'latest' &&
          geometry.contentHeight > 0 &&
          geometry.viewportHeight > 0
        ) {
          listRef.current?.scrollToOffset({offset: contentEnd(geometry), animated});
          return;
        }
        listRef.current?.scrollToEnd({animated});
      };

      /**
       * 「최신으로」 lands and STAYS landed (#1892).
       *
       * Measured on the simulator (iOS 26.5, `measure/` JUMP-PILLS, the offset
       * trace printed on the capture): the hop landed exactly on the end
       * (2463 over content 3062 in a 599 window) and 50ms later — after this
       * loop had already released — the offset moved to 2878, 415pt past the
       * end, and stayed there: a blank list. From the unread line the same
       * travel came to rest 1412pt past the end. Nothing in this file scrolled
       * it; the only thing that changes the offset without being asked is
       * `maintainVisibleContentPosition` coming back on at release and applying
       * an anchor recorded before the jump. The pill is a thing a person
       * presses and then looks at, so for a short while after arriving any
       * movement off the end that no finger made is put back.
       *
       * #2586 measured why that anchor was wrong: its view had been rebuilt
       * for another row while the prop was off. `TimelineCell` keeps every
       * mounted row's view, so the anchor is now the right row — and the
       * re-attach still moves the list by however far THAT row moved while
       * the prop was off (#2586 R1 H-1, measured below).
       *
       * **A far send is held the same way**, for the rule at the top of this
       * file: my own message always comes to me. Measured on the simulator
       * (Release, a send from three screens back): the loop arrived exactly on
       * the end and released, and the re-attach then moved the list −78.3pt
       * with nothing after it (200 rows), or −30.6pt followed by a follow that
       * stopped 10.7pt short (120 rows) — the message just sent was cut at the
       * bottom of the list. The anchor row had moved
       * because, as the window slid toward the end, `VirtualizedList`
       * re-derived its top spacer from per-cell records taken under different
       * layouts (the header is 16, 36 or 30.3pt as older pages load), and
       * every row below that spacer moved with it — in the 120-row run the
       * sampled anchor row `m-101` went 8005.3 → 7984.7 (−20.6) while the
       * anchor was off, and the re-attach applied −30.6 (the samples are 16ms
       * apart, so they bound the movement rather than catch all of it).
       * Nothing in JavaScript can make the scroll
       * view forget that anchor (the only guard is native — the tag check
       * behind `enableViewCulling`), so the list is put back instead: at
       * `contentEnd` from the scroll view's own report, which also corrects a
       * follow that `scrollToEnd` aims from those same stale records.
       *
       * What it gives and costs, measured (Release, 10 far sends): 9 sat
       * within 1pt of the end (7 of 7 in the 120-row room, 2 of 3 in the
       * 200-row room). The moved position is on screen from the re-attach
       * (+3–11ms) to the first tick (+50–67ms). In the tenth, the put-back
       * landed on an offset where `VirtualizedList`'s window flips one cell in
       * and out of its spacer (content 28384.7 ↔ 28379 every ~130ms); the flip
       * outlived the hold and the send ended 5.7pt short. Answering the shove
       * inside the scroll report that carries it, instead of at the tick, was
       * tried and measured worse: the instant put-back met that flip in 2 of 6
       * sends (content 9823 ↔ 9813.7) and they ended 9.4–10pt short. A finger
       * ends the hold at once (`onScrollBeginDrag` → `cancelConvergence`).
       *
       * **An entry is held too** (#2604). No older page lands while it travels
       * any more (`olderReady`), so its anchor is still cell 0 — but cell 0
       * still drifts while the prop is off: measured (Release, 120- and 200-row
       * rooms, 7 of 7 entries) it went down 9.3pt (samples 17.7 → 25.3), and the
       * re-attach put the list 9.3pt past the end. Without the hold it rested
       * there; held, the first tick put it back (+50–67ms). The end can also
       * still move: the loop arrives once the content has held still for
       * `ENTRY_QUIET_MS`, and on a device whose batches come further apart than
       * that it arrives in a gap. The next batch would meet the follow path,
       * whose glide reads as the reader leaving on its first report (711pt from
       * the end, measured) and gives up `following`; held, it is met by an
       * instant tick under the pin instead.
       */
      const holdLanding = (firstTickAt: number) => {
        let until = firstTickAt + LANDING_HOLD_MS;
        scrollPinUntilRef.current = until;
        const tick = () => {
          widenIfTruncated();
          const geometry = geometryRef.current;
          const left = distanceToEnd(geometry);
          if (left !== null && Math.abs(left) > ARRIVED_PX) {
            listRef.current?.scrollToOffset({
              offset: contentEnd(geometry),
              animated: false,
            });
          }
          const now = Date.now();
          if (now >= until) {
            // A far 「최신으로」 holds on while the tail is still being joined (#4689
            // cause B) — the content is growing, or the newest row is not mounted
            // yet (a batch in flight does not grow anything until it lands): the
            // batches that follow the first arrival are the rest of the same travel,
            // and the hold's end is what puts the anchor back — let go in the middle
            // of them and the list is met by a stale one again. Bounded by the
            // travel's own backstop.
            if (
              neutral &&
              now < hardStop &&
              (now - lastGrowthAtRef.current < ENTRY_QUIET_MS || !tailMounted())
            ) {
              until = now + roundMs;
              scrollPinUntilRef.current = until;
            } else {
              scrollPinUntilRef.current = 0;
              // The neutral anchor lasts as long as the hold (#4689): the first
              // arrival is not the end of the movement — the batches that follow it
              // are met by the sentinel, not by a re-attached stale anchor.
              if (neutral) endFarLatest();
              return;
            }
          }
          convergeTimerRef.current = setTimeout(tick, roundMs);
        };
        convergeTimerRef.current = setTimeout(
          tick,
          Math.max(0, firstTickAt - Date.now()),
        );
      };

      const release = (arrived: boolean) => {
        convergingRef.current = false;
        // The prop was never taken off for a neutral travel — nothing to put back.
        if (!neutral) setChasingTail(false);
        // No hold follows a travel that did not arrive, so its anchor and window are
        // let go here; one that arrived lets go when `holdLanding` ends.
        if (neutral && !arrived) endFarLatest();
        // Hand the scroll back at once rather than at the deadline: the list is
        // where the correction wanted it, so the ordinary rule ("far from the end
        // means the reader is reading") is true again and should apply again.
        scrollPinUntilRef.current = 0;
        // And the list is where it was going to rest, so what is on screen now is
        // what the reader sees (#1892 — the latch waits for exactly this).
        settleEntry();
        // All three travels took the prop off and came to the end. A far send and
        // a far 「최신으로」 are met by the stale anchor the moment `setChasingTail`
        // above puts it back; an entry by an end that can still grow — see
        // `holdLanding` for both, and `TimelineCell`'s note for the table.
        //
        // **An entry is held even when it ran out of road** (#8126). The deadline is
        // wall-clock, and one long commit (a room whose rows are slow to mount) can
        // spend all of `CONVERGE_IDLE_MS` before the first round has run. The hop
        // still lands on the end, and then the prop coming back shoves the list by
        // however far the anchor row moved while it was off: where the first batch
        // was shorter than the window it had been resting on the floor, so that is
        // the whole gap above it (measured: a room of 26 short lines, −122pt). With
        // nobody holding, the newest message stayed behind the composer. Entry has
        // one destination, and a finger still ends the hold at once. Its reports from
        // under the expired pin may have read as the reader leaving (−272pt on the way
        // down); nobody left, so it follows again.
        if (!arrived && mode === 'entry') noteFollowing(true);
        if (arrived || mode === 'entry') holdLanding(Date.now() + roundMs);
        if (mode !== 'latest') return;
        // The pill that had VoiceOver's focus is gone; the row it brought the
        // reader to takes it (#1892 R1 M-3). When the travel could not finish
        // (R2 N-C) that row is still where the reader asked to go, and focusing
        // it has VoiceOver scroll the rest of the way — if it is mounted. When it
        // is not, the lowest row on screen takes the focus rather than nothing.
        const newest = lastMessageId(itemsRef.current);
        const mounted =
          newest !== null && rowNodesRef.current.has(newest.toLowerCase());
        focusRow(
          arrived || mounted ? newest : lastVisibleMessageId() ?? newest,
          0,
        );
      };

      const converge = () => {
        widenIfTruncated();
        const now = Date.now();
        const geometry = geometryRef.current;
        const left = distanceToEnd(geometry);
        // **Past the end is never a resting place** (#1892). The round below
        // used to read any `left <= 1` as arrival, including a negative one,
        // and "arrived" at 415pt past the content is a blank list. So an
        // overshoot is brought back to the content the scroll view holds, and
        // the loop goes on to judge from there.
        //
        // **This is an after-the-fact correction, not the cause** (design-review
        // 2594 R1 M-2). A JS `scrollTo` IS clamped natively
        // (`RCTScrollViewComponentView.mm` `scrollTo:y:animated:`). What writes
        // an offset past the end without clamping is `maintainVisibleContentPosition`
        // coming back on: while the prop is off the scroll view records no new
        // anchor, and the first transaction after it returns applies the anchor
        // recorded BEFORE the travel straight to `contentOffset`
        // (`_adjustForMaintainVisibleContentPosition`). That is where the blank
        // list came from. #2586 measured the source — while the prop is off
        // every cell is flattened and the anchor's view comes back as another
        // row's — and `TimelineCell` removes that for every row still mounted.
        //
        // **This branch only runs inside the rounds**, i.e. before release. The
        // re-attach that moves a list happens AFTER release, so it is never this
        // branch that answers it: `holdLanding` does, for all three modes (the
        // per-mode table is in `TimelineCell`'s note). What can still reach this
        // branch is content that shrinks under a list already sitting at its end
        // while the rounds run — the prop is off then, so nothing native moves
        // the offset, and `scrollTo` itself is clamped.
        const overshot = left !== null && left < -ARRIVED_PX;
        if (overshot) {
          listRef.current?.scrollToOffset({
            offset: contentEnd(geometry),
            animated: false,
          });
        }
        if (now >= idleStop || now >= hardStop) {
          // Out of road. `following` is NOT forced here — whatever the next
          // scroll event says about where the reader ended up is now the truth,
          // including "still far from the end", which is the honest reading of a
          // correction that could not finish.
          release(false);
          return;
        }
        // An entry standing on the end of a list that is still measuring is
        // standing on the end of the rows measured SO FAR — the next batch moves
        // it. So entry arrives only once the content has held still for
        // `ENTRY_QUIET_MS` (#2604), and until then growth counts as progress:
        // the loop is not stuck, it is waiting for the list to finish.
        const settling =
          mode === 'entry' && now - lastGrowthAtRef.current < ENTRY_QUIET_MS;
        if (geometry.offsetY > furthest + PROGRESS_PX || settling) {
          furthest = Math.max(furthest, geometry.offsetY);
          idleStop = Math.min(now + CONVERGE_IDLE_MS, hardStop);
          scrollPinUntilRef.current = idleStop;
        }
        if (!overshot && !settling && left !== null && left <= ARRIVED_PX) {
          release(true);
          return;
        }
        // `scrollToEnd` rather than an offset computed from `geometryRef`: the
        // list's own metrics are live, ours are one scroll event behind, and a
        // stale content height would ask the list to scroll BACKWARDS. Its
        // estimate overshoots the clamped content end (it estimates the DATA
        // end) — and when the scroll view does not clamp it, the branch above
        // brings it back. (`latest` aims at the held content instead; `hop`.)
        if (!overshot) hop(false);
        convergeTimerRef.current = setTimeout(converge, roundMs);
      };

      // The first hop still waits a frame. For a send: the token and the echo row
      // arrive in the same commit, and an offset computed before that row has a
      // height is computed against the list as it was. For entry: the caller has
      // already asked once, synchronously — a channel must never be seen
      // travelling to its own bottom — and this is the round after that one.
      convergeFrameRef.current = requestAnimationFrame(() => {
        convergeFrameRef.current = undefined;
        hop(glide);
        if (near) {
          settleEntry();
          // A glide takes UIKit's ~300ms; the hold starts once it is down, and
          // so does the focus move (#1892 R1 M-3) — VoiceOver focusing a row
          // that is still gliding would scroll it a second time.
          if (mode === 'latest') {
            const landedAfter = glide ? GLIDE_SETTLE_MS : CONVERGE_ROUND_MS;
            holdLanding(Date.now() + landedAfter);
            focusRow(lastMessageId(itemsRef.current), landedAfter);
          }
          return;
        }
        converge();
      });
    },
    [
      anchorStore,
      cancelConvergence,
      cancelFocus,
      cancelJumpTravel,
      endFarLatest,
      focusRow,
      lastVisibleMessageId,
      listRef,
      noteFollowing,
      settleEntry,
    ],
  );

  // A correction still running when this list goes away is a timer holding a ref
  // to a scroll view that no longer exists. Same for a focus move still waiting.
  useEffect(
    () => () => {
      cancelConvergence();
      cancelFocus();
      cancelJumpTravel();
    },
    [cancelConvergence, cancelFocus, cancelJumpTravel],
  );

  // 방이 바뀌면 앞 방의 이동도 이 방의 일이 아니다 (#1892 R1 H-1). 전송의 끝 쫓기나
  // 「최신으로」의 착지 유지가 돌고 있으면 새 방의 목록을 바닥으로 끌고, 걸린 초점은
  // 앞 방의 행을 찾는다. 판정 자체는 렌더 중에 이미 새로 했다(`judgedChannel`).
  // 방이 하나뿐인 표면에서는 마운트 때 한 번 돌고 거둘 것이 없다.
  //
  // 걸린 이동을 여기서 거두므로 새 방의 점프는 앞 방의 떠난 순간을 물려받지 않는다
  // (#2618 N-1, `beginJumpTravel`) — seq 는 방마다 따로 매긴다. 방 전환과 새 방의
  // 점프가 한 커밋에 와도 같다: 이 효과가 아래 `jumpTarget` 효과보다 먼저 선언돼
  // 먼저 돈다.
  useEffect(() => {
    cancelConvergence();
    cancelFocus();
    cancelJumpTravel();
    scrollPinUntilRef.current = 0;
    // 새 방의 행은 새 스크롤뷰가 받는다(`listKey`) — 앞 스크롤뷰 위의 손가락은
    // 떨어짐을 알리지 못한다 (#2686).
    fingerOnListRef.current = false;
    setChasingTail(false);
  }, [channelId, cancelConvergence, cancelFocus, cancelJumpTravel]);

  /**
   * A finger on the glass ends the correction's claim immediately.
   *
   * The pin has a deadline so that a stuck correction cannot hold the list
   * forever, but a deadline is a guess about intent and this is not: someone
   * dragging the list is telling us where they want to be, and neither a send
   * from a second ago nor a channel opened a moment ago gets to argue.
   */
  const onScrollBeginDrag = useCallback(() => {
    fingerOnListRef.current = true;
    onReaderTookList?.();
    cancelConvergence();
    // The reader has taken the list; a focus move queued by a jump would pull
    // VoiceOver back to where they are leaving (#1892 R1 M-3).
    cancelFocus();
    // And a jump still on its way is theirs to end — including the recovery's
    // next round, which would otherwise move the list under the finger and take
    // the verdict back for itself (R2 N-A).
    //
    // The verdict itself is theirs too, but not the moment they left (#2618): the
    // pill still stands where it stood when the jump left, and the list has been
    // away from the bottom since. So the jump's verdict — or one still waiting
    // for geometry (#2608 M-C) — waits for their own first report and keeps the
    // seq the jump left at. Cleared here, that report would count from now, and
    // whatever arrived while the jump was on its way would never be counted — the
    // same hole a chained jump had (#2618 N-1).
    const travel = jumpTravelRef.current;
    cancelJumpTravel();
    if (travel !== null) pendingVerdictRef.current = {leftAtSeq: travel.leftAtSeq};
    scrollPinUntilRef.current = 0;
    convergingRef.current = false;
    // The reader has the list now. Whatever it shows from here on, they are
    // looking at (#1892 latch).
    settleEntry();
    // 착지 표시도 여기서 물러난다 (#1076). 사람이 화면을 다시 가져갔으니 「방금 여기로
    // 왔다」는 더는 사실이 아니다. 시한(#3921)이 있어도 이 길은 남는다 — 시계가 돌고
    // 있든(이동이 끝난 뒤) 아직 안 켜졌든(이동 중) 손가락이 먼저다. 시계는 `landed` 가
    // 비면 아래 효과의 정리 함수가 거둔다.
    setLanded(null);
    // And the prepend correction comes straight back: the reader taking the list
    // is the likeliest prelude to them scrolling UP into history, which is the
    // one thing that must never move under them.
    setChasingTail(false);
    // 떠 있는 날짜는 손가락이 목록을 잡는 순간 선다(DS2-4 B-1). 관성이 이어져도 그 손가락의 것이다(#4331).
    grabDayPill();
  }, [
    cancelConvergence,
    cancelFocus,
    cancelJumpTravel,
    settleEntry,
    onReaderTookList,
    grabDayPill,
  ]);

  /** 손가락이 떨어졌다 — 그 뒤의 따라가기 활강은 다시 제 핀을 건다 (#2686). */
  const onScrollEndDrag = useCallback(() => {
    fingerOnListRef.current = false;
    // 관성이 이어지면 `onMomentumScrollBegin` 이 다시 붙잡는다(곧바로 오지 않으면 관성 없이 멈춘 것이다).
    letGoDayPill();
  }, [letGoDayPill]);

  // 끌기로 입력창이 쉬기 시작한 시각 + `DRAG_REST_FOLLOW_HOLD_MS` (#4665). `restFromDrag` 가 건다. 시한이 있는 막이라 따로 풀 곳이 없다.
  const dragRestHoldUntilRef = useRef(0);
  // 읽는 사람이 목록을 쥐고 있다 — 손가락이 목록을 끌고 있거나, 끌기로 입력창이 쉬기 시작한 지 얼마 안 됐다. 이 동안은 입력창이 줄어드는 프레임에도 바닥으로 끌어가지 않는다(아래 두 자리).
  const readerHoldsList = useCallback(() => fingerOnListRef.current || Date.now() < dragRestHoldUntilRef.current, []);
  /**
   * 목록을 **네이티브** `scrollToEnd` 로 끝에 붙인다. 그 순간의 창과 콘텐츠 길이로 끝을 셈하므로 마지막 셀이 재졌는지와 무관하다 — `VirtualizedList.scrollToEnd` 는 끝을
   * 셀 기록으로 **어림**하고, 안 잰 마지막 셀(방금 키가 바뀐 행)은 평균 높이로 센다(머리·위 여백은 어림에 없다) (#5284). 네이티브 응답자에 `scrollToEnd` 가 없으면(시험·하네스)
   * 거짓을 돌려준다 — 부르는 쪽이 정한다.
   */
  const scrollToNativeEnd = useCallback((): boolean => {
    // `getScrollResponder()` 는 ScrollView 인스턴스를 준다(타입은 `Element` 라 좁혀서 읽는다). 그 `scrollToEnd` 는 네이티브 명령이다.
    const scroller = listRef.current?.getScrollResponder() as unknown as
      | {scrollToEnd?: (options?: {animated?: boolean}) => void}
      | null
      | undefined;
    if (!scroller?.scrollToEnd) return false;
    scroller.scrollToEnd({animated: false});
    return true;
  }, [listRef]);

  // ===========================================================================
  // ## 따라가기가 낸 명령이 끝에 **앉았는지** 아무도 다시 묻지 않았다 (#5310, 검증 5a·5b)
  //
  // 증상(검증 5a·5b, 같은 모양 셋): 못 보낸 글이 저절로 다시 나가 서버 사본으로 바뀐 뒤, 마지막 행이 입력창 위 목록 끝에서 **17~20pt 못 미쳐** 잘린 채 서 있었다. 55초 뒤에도, 작은 쓸기 뒤에도
  // 그대로였고 「최신으로」 필도 없었다. 입력창 위의 빈 띠 108px(36pt)는 결함이 아니라 설계다: 에이전트 대화는 목록 → 알약 간격이 `listPillGap`(20) + 레일 칸(16) = 36 이다
  // (`CONV.agentRailSlot`) — 기기에서 정상 상태도 같은 36pt 를 두고 목록 끝(창 아래 끝)이 선다. 결함은 **그 창 아래 끝에서 마지막 행이 잘린 것**이다.
  //
  // 이 목록은 창·콘텐츠·도크가 바뀔 때마다 끝으로 붙는 명령을 **한 번** 낸다(`onLayout` 의 네이티브 끝 · 도크 처리기 · `followGlide`). 낸 명령의 **결과는 아무도 확인하지 않는다**: 끝에
  // 못 미쳐 앉아도 거리가 `FOLLOW_THRESHOLD_PX`(120pt) 안이면 「따라가는 중」이 켜진 채 남고(필도 안 선다), 다음 사건이 올 때까지 고쳐 줄 길이 없다. 사건이 더는 안 오는 일(같은 높이의
  // 교체 — 실패 행 → 서버 사본)이면 그 상태가 끝까지 간다. 명령이 못 미쳐 앉는 길은 하나가 아니다(네이티브 `scrollToEnd`·활강이 읽는 창·콘텐츠 값이 한 칸 늦은 값이면 늦은 만큼 모자라다 —
  // #5284 가 어림 길 하나를 막았지만 검증 5b 에서 같은 높이가 남았다). 그래서 길을 하나씩 막는 대신 **끝을 한 번 더 묻는다.**
  //
  // 시계: 따라가기 사건(창·콘텐츠·도크)마다 `armSettle` 이 `SETTLE_CHECK_MS` 짜리 시계를 다시 건다. 시계가 울릴 때 목록이
  //   · 사람이 쥐었거나(손가락·끌기 쉼) 따라가는 중이 아니면 — 읽는 사람이다. 아무것도 안 한다.
  //   · 다른 이동(끝 쫓기·점프)이 도는 중이면 — 그 이동이 스스로 끝을 묻는다. 아무것도 안 한다.
  //   · 핀·최근 스크롤 보고(`SETTLE_REST_MS`)가 있으면 — 아직 움직이는 중(활강·관성)이다. 조금 뒤에 다시 본다(`SETTLE_MAX_DEFERS` 까지).
  //   · 가만히 서 있고 끝까지의 거리가 `ARRIVED_PX` 를 넘으면(**모자라도, 넘쳐도**) 네이티브 `scrollToEnd` 를 한 번 더 내고 결과를 다시 본다(`SETTLE_MAX_FIXES` 까지).
  // 끝에 앉아 있으면 명령이 아예 안 나가고, 네이티브 응답자가 없는 곳(시험·하네스)에서는 아무 일도 안 한다.
  //
  // 한계: 이 확인은 **오프셋이 모자란** 목록을 끝에 앉힌다. 5b 의 상태를 자연 순서로는 이 환경에서 못 잡았다(`maestro/5310-resend-tail-live.yaml` 로 HEAD 에서 여러 판) — 같은 끝 상태를 활강 목표를
  // 20pt 낮춰 만들고, 이 확인이 앉히는 것을 시뮬레이터에서 쟀다. 5b 의 작은 쓸기가 목록을 안 움직였다면 그 상태는 오프셋 모자람이 아니라 마지막 행의 프레임이 그린 모양보다 작은 쪽일 수 있고, 그러면
  // 이 확인으로는 안 고쳐진다 — `scripts/lane-tail-check.mjs` 가 프레임으로 잘린 양을 재서 가린다.
  // ===========================================================================
  const settleCheck = useCallback(() => {
    settleTimerRef.current = undefined;
    // 읽는 사람 · 다른 이동: 이 시계의 일이 아니다.
    if (!followingRef.current || readerHoldsList()) return;
    if (convergingRef.current || jumpTravelRef.current !== null) return;
    const now = Date.now();
    // 아직 움직이는 중(핀이 걸렸거나 스크롤 보고가 방금 있었다): 가라앉은 뒤에 본다. 끝나지 않는 움직임이 시계를 붙들지 않게 상한이 있다.
    if (now < scrollPinUntilRef.current || now - lastScrollAtRef.current < SETTLE_REST_MS) {
      if (settleDefersRef.current < SETTLE_MAX_DEFERS) {
        settleDefersRef.current += 1;
        settleTimerRef.current = setTimeout(settleCheck, SETTLE_CHECK_MS);
      }
      return;
    }
    const left = distanceToEnd(geometryRef.current);
    if (left === null || Math.abs(left) <= ARRIVED_PX) return; // 끝에 앉아 있다.
    if (settleFixesRef.current >= SETTLE_MAX_FIXES) return;
    // 네이티브 끝은 그 순간의 창·콘텐츠로 센다 — 앞 명령이 쓴 값이 늦은 값이었어도 지금 값으로 다시 센다. 응답자가 없으면 아무 일도 안 한다.
    if (!scrollToNativeEnd()) return;
    settleFixesRef.current += 1;
    settleDefersRef.current = 0;
    settleTimerRef.current = setTimeout(settleCheck, SETTLE_CHECK_MS);
  }, [readerHoldsList, scrollToNativeEnd]);
  /** 따라가기 사건(창·콘텐츠·도크)이 있었다 — 가라앉은 뒤 끝에 앉았는지 한 번 묻도록 시계를 다시 건다. 센 횟수는 새 사건마다 0 에서 다시 센다. */
  const armSettle = useCallback(() => {
    if (settleTimerRef.current !== undefined) clearTimeout(settleTimerRef.current);
    settleDefersRef.current = 0;
    settleFixesRef.current = 0;
    settleTimerRef.current = setTimeout(settleCheck, SETTLE_CHECK_MS);
  }, [settleCheck]);
  // 언마운트: 걸린 시계를 거둔다.
  useEffect(
    () => () => {
      if (settleTimerRef.current !== undefined) clearTimeout(settleTimerRef.current);
    },
    [],
  );

  // ===========================================================================
  // ## 따라가기 활강도 이 목록이 낸 이동이다 (#2686, 실측)
  //
  // 바닥에서 읽는 사람에게 새 행이 오면 목록은 끝으로 미끄러진다. 그 활강에 두 결함이
  // 있었다(iPhone 13 mini · Release · 목 서버, 12줄 답 ≈298pt 가 2.5초마다):
  //
  //   t=2490 콘텐츠 +298 → 활강. t=2492 첫 보고는 오프셋 그대로라 끝까지 298.3
  //   → `onScroll` 이 「사람이 떠났다」로 읽어 따라가기를 풀었다(120pt 문턱). 활강은
  //   3569 에 서서 끝까지 217, 「최신 메시지로 이동」이 섰고, 다음 12줄 답(t=4996)은
  //   따라가지 않아 **516pt** 모자랐다.
  //
  //   1. **핀이 없었다.** 전송·진입·「최신으로」는 제 이동 동안 `scrollPinUntilRef` 를
  //      걸어 두지만(머리말 RN-P3), 따라가기 활강은 걸지 않았다. 120pt 를 넘는 행
  //      하나 — 4줄 넘는 에이전트 답, 이 제품에서 흔한 것 — 면 활강의 첫 보고가 문턱을
  //      넘는다. 그래서 활강 동안(`GLIDE_SETTLE_MS`) 핀을 건다.
  //   2. **목표가 어림이었다.** `scrollToEnd` 는 목록의 셀 기록으로 끝을 셈한다
  //      (`VirtualizedList.js:135`). 콘텐츠 보고는 새 셀의 레이아웃 보고보다 먼저 오므로
  //      (Fabric 은 부모의 레이아웃 이벤트를 먼저 낸다) 그 순간 새 행은 아직 재지 않았고,
  //      평균 높이(81.3)로 어림한 목표는 298 − 81.3 = 217 모자랐다. 3줄 행(101)이면
  //      22.4pt — 마지막 줄이 가려진다. 그래서 목표는 방금 보고된 콘텐츠의 끝이다
  //      (`contentEnd`) — 「최신으로」(#1892)와 착지 유지가 이미 쓰는 그 끝이다.
  //
  // 잰 결과(같은 기기·빌드, 바닥에서 읽는 중에 답 여섯이 250·500ms 간격): 수리 전은 12줄
  // 1712.3pt 모자람·필, 4줄 41.3pt, 3줄 21.0pt(셋째 줄 가림). 수리 뒤는 12·4·3줄 18회
  // 모두 끝(0.0)에 앉았고 따라가기가 한 번도 풀리지 않았으며 필 0, 빈 표본 0 이다.
  //
  // **손가락은 즉시 이긴다.** 손가락이 목록 위에 있는 동안 온 행은 핀을 걸지 않는다 —
  // 걸면 손가락의 보고가 핀 안에서 버려지고, 따라가기가 켜진 채 남아 다음 행이 목록을
  // 손가락 밑에서 끌어간다. 손가락이 먼저 있던 핀은 `onScrollBeginDrag` 가 거둔다.
  // 손가락이 떨어진 뒤의 관성(`onMomentumScroll…`)은 손가락으로 치지 않는다: 바닥에서
  // 튕기는 목록에 새 행이 오면 따라가는 것이 맞고, 위로 던진 목록은 120pt 안에서 이미
  // 따라가기를 놓는다. 둘 사이의 좁은 틈 — 던지자마자 행이 오면 활강이 던짐을
  // 끊는다 — 은 수리 전에도 같았다(활강 자체는 그대로다).
  //
  // **핀이 풀릴 때 다시 판정한다** (#2680 R2 N-2 의 이 경로 몫). 핀 안의 보고는 판정을
  // 내리지 않으므로, 손가락 없는 이동(VoiceOver 가 초점 행을 보이게 옮김·상태 막대 탭)이
  // 핀 안에서 시작해 끝나면 그 판정이 핀과 함께 사라진다. 풀리는 순간 선 자리에서 다시
  // 판정하므로, 그런 이동을 되돌리는 것은 **같은 핀 창(350ms) 안에 다음 행이 올 때뿐**
  // 이다. 착지 유지(`holdLanding`)와 달리 이 핀은 목록을 스스로 되돌리지 않는다.
  // ===========================================================================
  const followGlide = useCallback(() => {
    const geometry = geometryRef.current;
    if (geometry.contentHeight > 0 && geometry.viewportHeight > 0) {
      listRef.current?.scrollToOffset({
        offset: contentEnd(geometry),
        animated: true,
      });
    } else {
      listRef.current?.scrollToEnd({animated: true});
    }
    if (fingerOnListRef.current) return;
    const until = Date.now() + GLIDE_SETTLE_MS;
    // Never shorter than a claim already holding the scroll (a landing hold).
    scrollPinUntilRef.current = Math.max(scrollPinUntilRef.current, until);
    if (followSettleTimerRef.current !== undefined) {
      clearTimeout(followSettleTimerRef.current);
    }
    followSettleTimerRef.current = setTimeout(() => {
      followSettleTimerRef.current = undefined;
      // A longer claim still holds the scroll, or someone ended this one — a
      // finger, a travel, a jump (they come through `cancelConvergence`, which
      // drops this timer too). Their verdict stands.
      if (scrollPinUntilRef.current !== until) return;
      scrollPinUntilRef.current = 0;
      const left = distanceToEnd(geometryRef.current);
      if (left !== null) noteFollowing(followsEnd(geometryRef.current, left));
    }, GLIDE_SETTLE_MS);
  }, [listRef, noteFollowing]);

  const keepFromRef = useRef({list: '', row: KEEP_FROM_ROW});
  /** 마지막으로 그린 목록의 맨 앞 글. 이번 렌더의 맨 앞이 더 오래됐으면 옛 쪽이 붙는 렌더다(`drawWhole`). */
  const firstSeqRef = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    firstSeqRef.current = messages[0]?.seq;
  }, [messages]);

  // Follow the tail only when the reader is already there. Anyone scrolled back
  // is READING, and yanking them to the bottom because someone else typed is
  // the same lost-place complaint the reversed list caused, arriving by a
  // different route.
  const onContentSizeChange = useCallback(
    (_width: number, height: number) => {
      // The one place the true content length is announced, and therefore the
      // signal that the tail spacer has grown past the clamp described in the
      // header. A send in flight is waiting for exactly this — and an entry waits
      // for it to STOP (`ENTRY_QUIET_MS`, #2604; `noteGeometry` notes the growth).
      noteGeometry({contentHeight: height});
      resolvePendingVerdict();
      if (!didInitialScrollRef.current) {
        // Not the length of `items`: a working placeholder or a pending echo is a
        // row with no message behind it, and on the render where the room
        // changes `messages` is still the previous room's (#1892 R1 H-1). The
        // anchor waits for THIS room's messages.
        if (!holdsChannelContentRef.current) return;
        didInitialScrollRef.current = true;
        // Instant and now, so the channel is simply AT its newest message rather
        // than seen arriving there…
        listRef.current?.scrollToEnd({animated: false});
        // …and then kept asking, because this one call lands on a content end the
        // list is holding short of the data. See the note above `convergeToEnd`:
        // this is the whole of #1025.
        convergeToEnd('entry');
        return;
      }
      if (followingRef.current) {
        // Instant while a far send is climbing the clamp — a glide there is a
        // 300ms round trip per viewport, and there are as many rounds as there
        // are viewports between the reader and the end.
        if (convergingRef.current) listRef.current?.scrollToEnd({animated: false});
        // Otherwise a glide, pinned and aimed at the content just reported (#2686) — and a second look at whether it landed (#5310).
        else {
          followGlide();
          armSettle();
        }
      }
      // `listRef` is listed because it can be the caller's ref object rather than
      // this component's own — a prop, so the linter is right that it is not
      // guaranteed stable. Ref objects are compared by identity and the harness
      // passes one fixed object, so this costs nothing at runtime.
    },
    [armSettle, convergeToEnd, followGlide, listRef, noteGeometry, resolvePendingVerdict],
  );

  // My own send: always, and from wherever they were. Skipped on the first
  // render so that merely opening a channel does not count as a send.
  //
  // **Two paths, because one of them loses a race.** The echo row and the token
  // arrive in the SAME commit, and `onContentSizeChange` is a native callback
  // that can fire either side of this effect. Measured on the simulator: a
  // single `scrollToEnd()` here left the reader in mid-history — the content
  // callback had already run while `following` was still false, and the call
  // below then computed its offset from a list whose new row had not been laid
  // out yet, so it scrolled to where the end USED to be.
  //
  // So: raise the flag first (any content-size change from here on follows), and
  // scroll on the next frame, once the inserted row has a height.
  //
  // **And one call does not arrive**, which is goal RN-P3 and the header note
  // above `CONVERGE_IDLE_MS`. From mid-history the offset `scrollToEnd` computes
  // is a guess over unmeasured rows AND the scroll view is holding a content
  // floor short of the real end, so the single call lands somewhere above the
  // message that was just written. The correction is to keep asking until the
  // list agrees it has arrived, for a bounded window, with the reader able to
  // end it by touching the list.
  const didMountRef = useRef(false);
  useEffect(() => {
    if (!didMountRef.current) {
      didMountRef.current = true;
      return;
    }
    if (selfSendToken === undefined) return;
    convergeToEnd('send');
  }, [selfSendToken, convergeToEnd]);


  // 입력창(도크)이 자라는 프레임에 같이 바닥을 따라간다 (#4518, `dockFollow.ts`). 입력창을 누르는 순간 펼치기 시작하면 펼침이 키보드 준비(메인 스레드가 막히는 구간)와 겹쳐서,
  // 아래 `onLayout` 의 따라가기(네이티브 → JS → 네이티브 한 바퀴)가 2~3프레임 늦고 그 사이 마지막 말풍선의 아랫줄이 도크에 가려졌다 돌아왔다. 컴포저가 자라는 프레임마다 이 처리기를
  // 부른다: JS 가 아는 길이(`VirtualizedList.scrollToEnd` 는 어림이다)가 아니라 **네이티브 `scrollToEnd`** — 그 순간의 창과 콘텐츠 길이로 끝을 셈한다. 바닥을 따라가는 중이 아니면(과거를 읽는 중,
  // 점프가 가는 중 — `beginJumpTravel` 이 따라가기를 붙든다) 아무것도 안 한다.
  const dockFollow = useContext(DockFollowContext);
  useEffect(() => {
    if (dockFollow === null) return undefined;
    return dockFollow.register(() => {
      if (!followingRef.current) return;
      // 읽는 사람이 목록을 쥔 동안은 바닥으로 끌어가지 않는다(#4665). 아래로 끌다가 입력창이 쉬면(`dragRest.ts`) 목록은 아직 바닥에서 120pt 안이라 「따라가는 중」으로 남아 있는데,
      // 그때 네이티브 `scrollToEnd` 를 부르면 손가락 밑에서 목록이 끝으로 튀고 입력창이 줄어드는 프레임마다 다시 튄다. 손가락이 먼저다(`followGlide` 와 같은 원칙). 손을 뗀 직후의
      // 접힘 꼬리(몇 프레임)도 같다 — 그 몇 프레임이 방금 위로 읽으러 간 목록을 끝으로 되돌린다(`DRAG_REST_FOLLOW_HOLD_MS`).
      if (readerHoldsList()) return;
      scrollToNativeEnd();
      // 도크가 자라는 프레임마다 시계를 다시 건다 — 스프링이 끝난 뒤 한 번, 앉았는지 묻는다(#5310).
      armSettle();
    });
  }, [armSettle, dockFollow, readerHoldsList, scrollToNativeEnd]);

  // 목록이 입력창에게 쉬라고 한다. 자판은 여기서 직접 내리고(`Keyboard.dismiss` — 입력창이 안 쥔 자판은 없다), 글이 남은 입력창을 접는 것은 다리(`dockFollow.rest`)가 맡는다.
  // 탭(#4614)과 끌기(#4665)가 **같은 함수**를 부른다 — 「쉬기」가 둘로 갈라지지 않는다.
  const restDock = useCallback(() => {
    Keyboard.dismiss();
    dockFollow?.rest();
  }, [dockFollow]);
  // 목록의 탭 = 쉬기 (#4614, `tapDismiss.ts`). 터치를 **관찰만** 한다 — 응답자를 잡지 않으므로 링크·칩·길게 누르기·행 탭의 스레드 열기는 그대로이고, 어느 요소의
  // 탭이든(자기 동작이 있어도) 손을 뗀 뒤에 이 처리기가 나머지를 거둔다.
  const tapTouch = useTapDismiss(restDock);
  // 끌기로 쉴 때만 목록이 잠시 바닥을 따라가지 않는다 — 손을 뗀 뒤 접힘 스프링의 꼬리가 방금 위로 읽으러 간 목록을 끝으로 되돌리지 않게(`DRAG_REST_FOLLOW_HOLD_MS`). 탭은 손가락이 없어서 이 막이 없다.
  const restFromDrag = useCallback(() => {
    dragRestHoldUntilRef.current = Date.now() + DRAG_REST_FOLLOW_HOLD_MS;
    restDock();
  }, [restDock]);
  // 목록을 손가락으로 아래로 끌어 48pt 누적 = 같은 쉬기 (#4665, `dragRest.ts`). 같은 터치 이벤트를 읽는 탭 판정과 한 벌로 묶고, 목록이 손가락에 끌리는 동안(`onScrollBeginDrag` ~
  // `onScrollEndDrag`)만 센다 — 손을 뗀 뒤의 관성·프로그램 이동은 손가락이 아니다. 그래서 아래 `keyboardDismissMode` 는 `none` 이다(`on-drag` 는 문턱보다 먼저 첫 1px 에 자판을 걷는다).
  const dragRest = useDragRest(restFromDrag);
  const listTouch = useMemo(() => joinTouchHandlers(tapTouch, dragRest), [tapTouch, dragRest]);
  const onListDragBegin = useCallback(() => {
    onScrollBeginDrag();
    dmSight?.drag();
    dragRest.onScrollBeginDrag();
  }, [onScrollBeginDrag, dragRest, dmSight]);
  const onListDragEnd = useCallback(() => {
    onScrollEndDrag();
    dragRest.onScrollEndDrag();
  }, [onScrollEndDrag, dragRest]);

  // The viewport changed size rather than the content growing. A reader who was
  // at the bottom stays at the bottom; one who was reading history is left
  // exactly where they were.
  //
  // The keyboard no longer reaches this handler and no longer needs to:
  // `ConversationLayout` moved from an animated `paddingBottom` to a transform,
  // so a raised keyboard SLIDES this list instead of shrinking it and the tail
  // keeps its distance to the composer with nothing to correct. What is left
  // here is the case that still resizes a list — rotation, a banner
  // appearing above it, and (#5222) the one-line cause note that stands over the
  // composer while a send cannot go out and goes away when the connection is back
  // (+37pt of window) — which is why it stays.
  //
  // ## 창이 커지는 순간의 끝은 어림이 아니라 네이티브가 센다 (#5284)
  //
  // 연결이 돌아오면 저절로 다시 보낸 글의 실패 행(`p-…`)이 서버 사본(`m-…`)으로 바뀌고, 같은 때 원인 문장이 걷혀 창이 커진다. 키가 바뀐 마지막 셀은 레이아웃 보고가 오기
  // 전까지 `VirtualizedList` 에게 안 잰 셀이고, 목록의 `scrollToEnd` 는 그런 셀을 평균 높이로 어림한다 — 어림에는 머리(16)·위 여백이 없다. 창 보고가 셀 보고보다 먼저 오면
  // 그 어림으로 앉고, 두 행의 높이가 같아 콘텐츠 보고는 다시 오지 않으니 고칠 기회가 없다: 검증 5a 에서 마지막 행이 끝에서 17pt 못 미친 채(따라가는 중은 켜진 채라 필도
  // 없이) 55초 뒤에도 그대로였고, 강제 순서 시험에서는 140pt 못 미쳐 따라가기가 꺼지고 필이 섰다. 그래서 목록이 앉은 뒤(진입이 끝난 뒤)의 창 변화는 도크 처리기(#4518)와
  // 같은 **네이티브 `scrollToEnd`** 로 간다 — 그 순간의 창과 콘텐츠 길이로 끝을 센다. 진입·끝 쫓기 중에는 그 기계가 스스로 끝을 묻고 있으므로 그대로 두고, 네이티브 응답자가
  // 없으면(시험·하네스) 예전처럼 목록의 어림으로 물러난다.
  const onLayout = useCallback(
    (event: LayoutChangeEvent) => {
      noteGeometry({viewportHeight: event.nativeEvent.layout.height});
      resolvePendingVerdict();
      // 읽는 사람이 목록을 쥔 동안은 끌어가지 않는다(#4665) — 아래로 끌다가 입력창이 쉬어 창이 늘어나는 프레임에 `scrollToEnd` 가 손가락 밑 목록을 끝으로 되돌리면 안 된다(위 도크 처리기와 같은 이유).
      if (!followingRef.current || readerHoldsList()) return;
      if (didInitialScrollRef.current && !convergingRef.current && scrollToNativeEnd()) {
        // 한 번 낸 명령이 끝에 앉았는지 가라앉은 뒤 한 번 더 묻는다(#5310). 어림 길(진입·끝 쫓기·응답자 없음)은 그 기계가 스스로 끝을 묻는다.
        armSettle();
        return;
      }
      listRef.current?.scrollToEnd({animated: false});
    },
    [armSettle, listRef, noteGeometry, readerHoldsList, resolvePendingVerdict, scrollToNativeEnd],
  );

  // ---- 두 필이 데려가는 곳 (#1892) ------------------------------------------
  //
  // 위 필은 **구분선을 창 맨 위에** 놓는다(웹 `align: "start"`). 경계 아래부터 읽어
  // 내려가는 동작이라, 가운데에 놓으면 이미 읽은 줄이 화면의 절반을 먹는다.
  //
  // 누르는 것 자체가 진입이다 — 목록이 도착해 구분선이 보고되기를 기다리지 않고 그
  // 자리에서 래치를 건다(웹과 같다). 걸려 있던 수렴은 거둔다: 진입이나 전송의 끝
  // 쫓기가 남아 있으면 방금 올려 보낸 목록을 다시 바닥으로 끌어내린다.
  //
  // 화면을 보지 않는 사람에게는 **도착한 행으로 초점을 옮긴다** — 구분선 아래 첫
  // 메시지, 웹 `jumpToUnread` 와 같은 행이다(R1 M-3). 첫 판은 구분선의 문장을
  // 낭독했는데, 그 낭독은 초점을 쥔 필이 사라지는 바로 그 순간에 나가 VoiceOver 가
  // 초점을 다시 잡으며 끊을 수 있었고, 「최신으로」는 아무것도 하지 않아 두 필이
  // 스크린리더 사용자를 다르게 대했다. 이제 둘 다 같은 한 가지를 한다.
  const jumpToUnread = useCallback(() => {
    const index = itemsRef.current.findIndex(item => item.kind === 'unread');
    if (index < 0) return;
    // 누르는 것이 곧 앉음이다 — 진입이 아직 끝을 쫓고 있었어도. 문은 `settleEntry`
    // 하나다(#2680 R1 H-1): ref 만 쓰면 옛 페이지 문이 이 방문 내내 닫힌다. 래치는
    // 그 뒤에 건다 — 필이 서 있었다는 것은 구분선이 창 위에 있었다는 것이라 문의
    // 「봤다」 판정은 아무것도 하지 않지만, 이 누름의 기록(`pressed`)이 마지막 말이다.
    settleEntry();
    latchNoteRef.current = 'pressed';
    setUnreadLatched(true);
    cancelConvergence();
    cancelFocus();
    scrollPinUntilRef.current = 0;
    setChasingTail(false);
    // 가는 동안의 자리는 사람의 것이 아니다 — 인용 점프와 같은 이동이다(R1 M-1).
    // 멈추면 착지한 자리에서 바닥을 다시 판정하고(R2 H-A — 안읽음 묶음이 한 화면보다
    // 조금 길면 끝 근처에 앉는다), 그때 초점을 옮긴다: 움직이는 행에 초점을 주면
    // VoiceOver 가 한 번 더 스크롤한다. 착지가 틈을 메우는 활강을 걸었으면 그 활강이
    // 끝난 뒤다(#2618 N-2).
    const focusTarget = firstMessageIdAfter(itemsRef.current, index);
    travelToIndex(
      index, 0, !reduceMotionRef.current,
      delayMs => focusRow(focusTarget, delayMs),
      Math.max(contentTopInset, topPillInset),
    );
  }, [
    cancelConvergence,
    cancelFocus,
    contentTopInset,
    focusRow,
    reduceMotionRef,
    settleEntry,
    topPillInset,
    travelToIndex,
  ]);

  // 아래 필은 전송과 같은 여정이다 — 먼 과거에서 끝까지 가는 길은 RN-P3 가 이미
  // 닦았고(측정된 클램프를 오르는 즉시 라운드), 두 번째 길을 내면 그 수리를 다시
  // 벌어야 한다.
  const jumpToLatest = useCallback(() => {
    haptics.event('jumpToLatest');
    onReturnToLatest?.();
    convergeToEnd('latest');
  }, [onReturnToLatest, convergeToEnd]);

  // ---- 라이브로 온 인용을 화면에 있는 행에서 푼다 (ADR-0148) ----------------
  //
  // `message.new` 프레임에는 `reply_to` 가 없다 — outbox 행은 한 번 쓰이고 영원히
  // 재생되므로 본문을 실으면 그것이 곧 규칙 3 이 금지한 스냅샷이다. 그래서 코어의
  // `resolveQuote` 는 두 재료만 쓴다: 페이지가 동봉한 것, 아니면 **이미 여기 있는
  // 행**. 어느 쪽도 요청이 아니다.
  //
  // Map 을 한 번 만들고 행들이 공유한다: 행마다 `messages.find` 를 돌면 화면에
  // 50개 행이 있을 때 조회가 2500번이 되고, 그 값은 스크롤마다 다시 계산된다.
  // 키는 소문자 id 다 — 와이어가 대소문자를 섞어 보낸다(Swift `uuidString` 은
  // 대문자, 페이지 행은 소문자).
  // (`quoteLookup` 은 묶음 계산이 인용을 그리는지 알아야 해서 위 `items` 앞으로 옮겼다 — #6188 수리 1.)

  // ADR-0155 — 끝난 것을 **본** run 들. 여기서 한 번 구독하고 행에는 boolean 하나만
  // 내려 보낸다. 행마다 구독하면 아무 run 이나 끝날 때 붙어 있는 모든 줄이 다시
  // 그려진다.
  const endedRuns = useEndedRuns();
  // 허락을 기다리는 부름의 실행은 가운데의 줄이 말한다: 부른 글 아래에 상태를 또 세우지 않는다(#8126).
  const channelRuns = useMemo(() => {
    const held = new Set([...calls.values()].flatMap(({runId}) => (runId === undefined ? [] : [runId.toLowerCase()])));
    return held.size === 0 ? everyRun : everyRun.filter(run => !held.has(run.id.toLowerCase()));
  }, [everyRun, calls]);
  const requests = useMemo(() => requestLoopIndex(messages, channelRuns, asking), [messages, channelRuns, asking]);
  const runsByMessage = useMemo(() => runsByTriggerMessage(requests.runs), [requests]);
  // 답이 대화에 바로 서는 곳인가(#8097 · #8126). 웹과 같은 코어 함수다. 1:1과 여럿의 대화 모두 승인 카드가 선 동안은 칩을 세우지 않는다.
  const answersInTalk = useMemo(
    () => threadRootId === undefined && dmAnswersInTalk(channels?.find(each => uuidEq(each.id, timelineChannelId ?? undefined)), directory),
    [threadRootId, channels, timelineChannelId, directory],
  );
  // 하는 일을 맨 아래의 줄이 말하는 목록인가(#8126): 1:1이 아닌 모든 대화다. 스레드 화면에는 그 줄이 없다.
  const saysBelow = threadRootId === undefined && workBelow == null;
  const {quietOf, isOver} = useRequestQuiet(workBelow, messages, directory, endedRuns, saysBelow);
  // 성공으로 끝난 일은 칩이 없다(#5382): `triggerChip`이 null을 돌려주면 그 메시지는 지도에 들지 않는다.
  const requestChips = useMemo(() => {
    const chips = new Map<string, TriggerChip>();
    for (const [messageId, runs] of runsByMessage) {
      // 글 아래 줄이 「앞에 n건」을 말하는 run은 같은 글의 칩으로 되풀이하지 않는다(ADR-0245 CQ7). 줄은 첫 run을 말한다.
      // 맨 아래 줄이 말하는 일도 칩으로 되풀이하지 않는다(#8126). 답이 대화에 바로 서는 곳에서는 승인도 대화의 카드가 말한다(#8097). 채널의 승인은 칩이 말한다.
      // 바깥 비서의 일도 같다(#8092): 글 아래 줄이 「부르는 중」을 말하는 동안 글 옆에 한 번 더 세우지 않는다.
      const lineSays = (run: AgentRunProgress) => run.ours !== undefined ||
        (isOpenRunPhase(run.phase) && quietOf({...run, bundleSnapshot: requests.bundleFor(run)} as RunWithBundleSnapshot) === undefined);
      const unsaid = (requestThoughts && runs[0] && lineSays(runs[0]) ? runs.slice(1) : runs).filter(run => {
        if (dockedRuns?.has(run.id.toLowerCase()) &&
          (run.phase === 'queued' || chipRepeats(run, requests.runs, [{memberId: run.agentMemberId}]))) return false;
        const known = {...run, bundleSnapshot: requests.bundleFor(run)} as RunWithBundleSnapshot;
        return quietOf(known) === undefined && !(saysBelow && chipRepeats(known, requests.runs, working)) && !(answersInTalk && requests.asksFor(run));
      });
      const chip = triggerChip(unsaid, id => memberNameParts(directory, id, formatMessage('chat.timeline.agentFallback')), nowMs, {...requests, formatMessage});
      if (chip) chips.set(messageId, chip);
    }
    return chips;
  }, [runsByMessage, directory, nowMs, requests, formatMessage, requestThoughts, quietOf, saysBelow, answersInTalk, working, dockedRuns]);
  // 아직 아무도 받지 않은 부름은 글 옆에 서지 않는다(#8092). 화면을 못 보는 사람에게는 그 글의 낭독 문장이 말한다.
  const callings = useMemo(() => {
    const said = new Map<string, string>();
    for (const [messageId, runs] of runsByMessage) {
      const sentence = callingSentence(runs, id => memberNameParts(directory, id, formatMessage('chat.timeline.agentFallback')), formatMessage);
      if (sentence !== undefined) said.set(messageId, sentence);
    }
    return said;
  }, [runsByMessage, directory, formatMessage]);
  const thoughtProgress = useMemo(() => {
    const byMessage = new Map<string, AgentRunProgress>();
    for (const [messageId, runs] of runsByMessage) {
      const run = runs[0];
      if (run) {
        const bundle = requests.bundleFor(run);
        const progress: RunWithBundleSnapshot =
          bundle === undefined ? run : {...run, bundleSnapshot: bundle};
        byMessage.set(messageId, progress);
      }
    }
    return byMessage;
  }, [runsByMessage, requests]);
  // 에코가 확정본으로 바뀌어도 run 첫 읽기 전에 예약한 칸은 그대로 남아요. 한 번 줄이 선 칸도 남아요: 「앞에 n건」은 시작하는 순간 걷히므로
  // (ADR-0245 CQ7) 칸까지 걷으면 아래 글이 그때마다 밀려요. 1:1에서만 맨 아래 줄이 이어 말하는 동안 접혀요(`quietOf`, #8126).
  const reservedRequests = useRef(new Set<string>());
  /** 스레드의 원글 아래에 에이전트의 글이 이미 섰는가. */
  const rootAnswered = useMemo(
    () => requestRootId !== undefined && messages.some(message => message.id !== requestRootId && memberFor(directory, message.authorMemberId)?.kind === 'agent'),
    [requestRootId, messages, directory],
  );

  // 보내지 못한 글이 여럿일 때의 알약(#5222 → #6838 P-8): 실패한 글이 둘 이상이면 **마지막 실패 줄 아래에** 한 번만 선다. 알약이 줄에 붙은 것이 아니라
  // 줄 **아래**의 형제라 줄의 모양(아이콘 둘)과 서로 건드리지 않는다. 거절된 글은 「모두 다시 보내기」에 세지 않는다.
  const resendAll = useMemo(
    () => (onResendAll === undefined ? null : resendAllOffer(pending, id => failures?.get(id)?.rejected === true)),
    [onResendAll, pending, failures],
  );

  const replyCount = threadRootId === undefined ? 0 : messages.filter(m => !uuidEq(m.id, threadRootId) && m.state !== 'deleted').length + (pending?.length ?? 0);
  const renderItem = useCallback(
    ({item, index}: {item: DisplayItem; index: number}) => {
      renderItemCalls += 1;
      if (item.kind === 'typing') return <TypingSlot item={item} directory={directory} />;
      if (item.kind === 'day') return <DayDivider first={index === 0} atMs={item.atMs} nowMs={nowMs} />;
      if (item.kind === 'unread') return <UnreadDivider count={item.count} />;
      if (item.kind === 'working') {
        const worker = memberFor(directory, item.memberId);
        // 코메토는 온몸으로 앉아 일한다(#8097). 다른 에이전트는 지금 모습 그대로다.
        if (timelineChannelId !== null && worker !== null && wearsCometto(worker)) {
          return <ComettoWorkingRow channelId={timelineChannelId} memberId={item.memberId} name={worker.displayName} nowMs={nowMs} onOpen={onOpenWork} opensAgents={workOpensAgents} />;
        }
        if (timelineChannelId !== null && onOpenWork !== undefined) {
          return <TalkWorkingRow channelId={timelineChannelId} memberId={item.memberId} directory={directory} nowMs={nowMs} isOver={isOver} onOpen={onOpenWork} opensAgents={workOpensAgents} />;
        }
        return <WorkingRow memberId={item.memberId} directory={directory} />;
      }
      if (item.kind === 'pending') {
        const pendingRow = (
          <PendingRow
            pending={item.pending}
            marked={marked}
            settling={'settling' in item && item.settling === true}
            startsGroup={item.startsGroup}
            shape={item.shape}
            endsGroup={item.endsGroup}
            serverOffsetMs={serverOffsetMs}
            directory={directory}
            quote={resolveQuote(
              formatMessage,
              {replyToId: item.pending.replyToId},
              quoteLookup,
            )}
            quoteAttachmentCount={
              item.pending.replyToId
                ? quoteLookup(item.pending.replyToId)?.attachments?.length ?? 0
                : 0
            }
            // 대화 목록의 에코만 어느 스레드의 것인지 말한다. 스레드 화면(`markReplies` 꺼짐)의 행은 전부 그 스레드의 답글이라 줄이 소음이다.
            replyHome={
              !markReplies || item.pending.rootId === undefined
                ? undefined
                : {
                    rootId: item.pending.rootId,
                    root: threads.byId.get(item.pending.rootId.toLowerCase()) ?? null,
                  }
            }
            onResend={onResendPending}
            onDiscard={onDiscardPending}
            failureKind={failureKinds?.get(item.pending.clientMsgId) ?? null}
            failure={failures?.get(item.pending.clientMsgId) ?? null}
            onPencil={onPencil}
            pencilBlocked={pencilBlocked}
            onDiscardWaiting={onDiscardWaiting}
            arrivalSurface={arrivalSurface}
          />
        );
        const withThoughts =
          requestThoughts && channelKind === 'dm' && threadRootId !== undefined ? <View>{pendingRow}<RequestThinkingLine directory={directory} nowMs={nowMs} quiet={quietOf(undefined, item.pending)} /></View> : pendingRow;
        return resendAll !== null && onResendAll !== undefined && item.pending.clientMsgId === resendAll.anchorId ? (
          <View>
            {withThoughts}
            <ResendAllBar
              count={resendAll.count}
              resendable={resendAll.resendable}
              onPress={onResendAll}
              onDiscardAll={onDiscardAll}
            />
          </View>
        ) : (
          withThoughts
        );
      }
      // 앵커 행이면 측정 상자로 감싼다. 시스템 줄도 앵커가 될 수 있어서(첫 안 읽음·점프 대상) 두 길이 같은 래퍼를 쓴다.
      const anchored = (seq: number, row: React.JSX.Element): React.JSX.Element => {
        if (anchorSeq !== undefined && seq === anchorSeq) {
          return (
            <View
              // The cleanup form, and it is the difference between a seam and a
              // coin toss. Moving `anchorSeq` to another row mounts a new wrapper
              // and unmounts the old one, and React does not promise which order
              // those land in; the plain `ref={node => ref.current = node}` form
              // is therefore free to attach the new node and THEN null it out on
              // the old one's behalf. That is a measurement that reports 「미측정」
              // for a row which is on screen — the exact reading the last batch
              // was left holding. Returning a cleanup makes the detach name the
              // node it is detaching, so it can only clear its own.
              ref={node => {
                if (!anchorRef) return undefined;
                anchorRef.current = node;
                return () => {
                  if (anchorRef.current === node) anchorRef.current = null;
                };
              }}
              collapsable={false}>
              {row}
            </View>
          );
        }
        return row;
      };
      const {hidden} = item;
      // 원글은 말풍선 모양을 읽지 않는다. 아래 원래의 줄도 같다.
      const isLead = threadRootId !== undefined && uuidEq(item.message.id, threadRootId);
      const isLanded = landedId !== null && uuidEq(item.message.id, landedId);
      const lead = (row: React.JSX.Element) => (
        <ThreadLead message={item.message} hidden={hidden} directory={directory} nowMs={nowMs} replyCount={replyCount} hasChips={chipsFor(reactions ?? NO_REACTIONS, item.message.id, myMemberId).length > 0} actions={actions}>{row}</ThreadLead>
      );
      // 가린 글은 어떤 종류든 아래 갈래에 닿지 않는다: 허들 기록 · 추가 요청 카드 · 시스템 줄도 신고할 수 있다.
      if (hidden?.open === false) {
        const veiled = (
          <MessageRow
            message={item.message}
            hidden={hidden}
            reveal={reveal}
            startsGroup
            shape={isLead ? undefined : item.shape}
            directory={directory}
            chips={NO_CHIPS}
            nowMs={nowMs}
            landed={isLanded}
            registerRowNode={jumpPills ? registerRowNode : undefined}
          />
        );
        return anchored(item.message.seq, isLead ? lead(veiled) : veiled);
      }
      // 말풍선이 아닌 줄은 이름이 없어서, 펼친 뒤에 「다시 가리기」만 옆에 선다.
      const line = (row: React.JSX.Element) =>
        anchored(item.message.seq, hidden?.last ? <View style={styles.openedLine}><View style={styles.openedLineBody}>{row}</View><HideAgain run={hidden} reveal={reveal} /></View> : row);
      // 서버가 방에 알리는 중단 줄(#5067)은 누가 한 말이 아니다 — 말풍선이 아니라 가운데의 시스템 줄이고, 요청 칸·생각 줄·행 동작이 하나도 붙지 않는다.
      // (작성자가 멈춘 사람이라 아래 「내 요청」 예약에 걸리면 이 줄 밑에 생각 줄이 설 수 있어서, 예약 앞에서 가른다.)
      // 허들 기록 글(#2768)은 통화 중엔 카드, 끝나면 한 줄이다 — 시스템 줄과 같은 이유로 말풍선도 행 동작도 없다.
      const huddleRecord = huddleRecordOf(item.message);
      if (huddleRecord !== null) {
        return line(<HuddleRecordRow record={huddleRecord} channelId={item.message.channelId} directory={directory} />);
      }
      // 「추가 요청」 카드(E-5a4) — 서버가 요청마다 채널에 올리는 글이다. 같은 이유로 말풍선도 행 동작도 없다.
      const seatCard = hostedSeatRequestCard(item.message);
      if (seatCard !== null) {
        return line(<SeatRequestCard card={seatCard} directory={directory} viewerMemberId={myMemberId} />);
      }
      const call = calls.get(item.message.id.toLowerCase());
      if (call !== undefined) {
        return line(<AgentCallLine call={call} directory={directory} viewerId={myMemberId} nowMs={nowMs} receipts={approvalReceipts} offline={approvalOffline} onSettled={onApprovalSettled} />);
      }
      if (projectNews && isProjectNews(item.message)) {
        return line(<ProjectNewsCard news={projectNews} messageId={item.message.id} onOpen={onOpenWorkItem} />);
      }
      if (isSystemLineMessage(item.message)) {
        const faceId = systemLineFaceMemberId(item.message);
        const face = faceId !== null && memberFor(directory, faceId) !== null ? faceId : null;
        return line(
          <SystemLine
            text={systemLineText(item.message, formatMessage, memberId => memberFor(directory, memberId)?.displayName)}
            face={face === null ? undefined : {directory, memberId: face}}
          />,
        );
      }
      const requestKey = item.message.id.toLowerCase();
      // 인용과 「그리지 않는가」는 묶음 계산과 같은 `quoteFor` 다(#6188 수리 1).
      const {quote, quoteRedundant, replyHomeRedundant} = quoteFor(item.message);
      const requestRuns = runsByMessage.get(requestKey) ?? NO_RUNS;
      const leadingRun = requestRuns.find(run => run.id === requestChips.get(requestKey)?.runIds[0]) ?? requestRuns[0];
      if (requestRuns.length > 0 || (channelKind === 'dm' && uuidEq(item.message.authorMemberId, myMemberId) &&
        Date.now() - item.message.createdAtMs < REQUEST_SLOT_WAIT_MS)) reservedRequests.current.add(requestKey);
      const thinking = requestThoughts && (requestRootId === item.message.id || reservedRequests.current.has(requestKey));
      const requestRun = requests.runForCard.get(requestKey) ?? thoughtProgress.get(requestKey);
      // 대화에서는 할 말이 없는 칸을 비워 두지 않는다(#8092): 일을 받으면 입력창 위에 서므로, 보낸 글이 빈칸 위로 올라갔다 내려오지 않고 여느 대화처럼 앉는다.
      // 스레드의 원글(#8126)은 막 보내 곧 줄이 설 때만 자리를 남기고, 답이 서면 그 커밋에 접는다.
      const slotSettled = requestRun === undefined && (threadRootId === undefined || (requestRootId === item.message.id &&
        (rootAnswered || Date.now() - item.message.createdAtMs >= REQUEST_SLOT_WAIT_MS)));
      const rowSignalState = lookupMessageSignalState(item.message, signalStates);
      const row = (
        <MessageRow
          message={item.message}
          // null은 대화에서 펼친 카드, undefined는 대화 밖의 독립 행이다.
          onExpandAsk={item.message.type !== 'approval_request' ? undefined : foldedAsks.has(item.key) ? () => pickAsk(item.key) : null}
          hidden={hidden}
          reveal={hidden && reveal}
          signalState={rowSignalState}
          startsGroup={isLead ? false : item.startsGroup}
          shape={isLead ? undefined : item.shape}
          endsGroup={item.endsGroup}
          sideTime={isLead ? null : item.sideTime}
          directory={directory}
          chips={chipsFor(reactions ?? NO_REACTIONS, item.message.id, myMemberId)}
          pinned={isPinned(pins ?? NO_PINS, item.message.id)}
          unfurls={unfurlRowsFor(unfurls ?? NO_UNFURL_MAP, item.message.id)}
          channels={channels}
          resolvedOriginRefs={originRefs}
          pausedRepeat={item.pausedRepeat}
          deletedRepeat={item.deletedRepeat}
          landed={isLanded}
          // 찾은 말이 든 결과의 행에만 건넨다(#5384 · #8126) — 선택을 옮길 때 다시 그려지는 것은 앞 행과 새 행 둘뿐이다.
          searchMatch={searchHighlight != null && searchHighlight.query !== '' && searchHighlight.shows(item.message) ? searchHighlight.query : undefined}
          searchCurrent={searchHighlight != null && searchHighlight.currentId !== null && uuidEq(item.message.id, searchHighlight.currentId) ? true : undefined}
          nowMs={nowMs}
          onResend={onResend}
          actions={actions}
          channelKind={channelKind}
          channelArchived={channelArchived}
          // `null` 은 "이 표면에는 롤업이 없다"이고 `undefined` 였다면 행이 서버의
          // 롤업으로 되돌아간다 — 끄려는 자리에서 정확히 반대가 된다.
          rollup={
            showRollup
              ? shownRollup(
                  item.message,
                  rollupFor(
                    item.message,
                    threads,
                    myMemberId,
                    viewingThreadId != null && uuidEq(item.message.id, viewingThreadId),
                  ),
                )
              : null
          }
          // `undefined` turns the marker off for the whole surface. A thread
          // panel passes `markReplies={false}`: every row in there is a reply,
          // and a 답글 line on each would be noise wearing the shape of
          // information.
          replyParent={
            markReplies ? parentOf(item.message, threads) : undefined
          }
          replyHomeRedundant={replyHomeRedundant}
          quote={quote}
          quoteRedundant={quoteRedundant}
          quoteAttachmentCount={
            item.message.replyToId
              ? quoteLookup(item.message.replyToId)?.attachments?.length ?? 0
              : 0
          }
          approvalGates={approvalGates}
          approvalReceipts={approvalReceipts}
          approvalOffline={approvalOffline}
          approvalsProvided={approvalsProvided}
          onApprovalSettled={onApprovalSettled}
          runEnded={isStreamRunEnded(item.message, endedRuns)}
          runStatus={
            uuidEq(item.message.authorMemberId, myMemberId) || thinking || requestRuns.length > 0
              ? dockedRuns && requestRuns.some(run => run.phase === 'queued')
                ? requestRuns.filter(run => run.phase !== 'queued' || runAsleep(run) || !dockedRuns.has(run.id.toLowerCase()))
                : requestRuns
              : undefined
          }
          asleepAlone={workBelow != null}
          requestChip={requestChips.get(requestKey)}
          calling={callings.get(requestKey)}
          requestCardTarget={leadingRun ? requests.cardFor(leadingRun) : undefined}
          requestRun={requestRun}
          requestThinking={thinking}
          requestQuiet={
            thinking
              ? slotSettled || (requestRun?.phase === 'queued' && dockedRuns?.has(requestRun.id.toLowerCase())) || (workBelow != null && requestRun !== undefined && requests.asksFor(requestRun))
                ? 'folded'
                : quietOf(requestRun, item.message)
              : undefined
          }
          // 필이 착지한 행에 초점을 줄 때만 읽는다(R1 M-3). 필이 없는 표면에서는
          // 모을 이유가 없다.
          registerRowNode={jumpPills ? registerRowNode : undefined}
          // 사진 메아리가 서버 사본에 자리를 내줄 때 서버 사본을 눈에 안 보이는 채 미리 마운트한다(#4455 r3 H3). 아닌 행은 `undefined`.
          standby={isStandbyItem(item) ? true : undefined}
        />
      );
      const content = anchored(item.message.seq, isLead ? lead(row) : row);
      return item.slotKey ? <TypingSlot directory={directory}>{content}</TypingSlot> : content;
    },
    [
      reveal,
      shownRollup,
      styles,
      directory,
      formatMessage,
      serverOffsetMs,
      reactions,
      pins,
      unfurls,
      channels,
      originRefs,
      signalStates,
      myMemberId,
      nowMs,
      onResend,
      onResendPending,
      onResendAll,
      resendAll,
      onDiscardPending,
      failureKinds,
      failures,
      onDiscardAll,
      onDiscardWaiting,
      onPencil,
      pencilBlocked,
      actions,
      anchorSeq,
      anchorRef,
      landedId,
      searchHighlight,
      threads,
      markReplies,
      showRollup,
      marked,
      arrivalSurface,
      quoteLookup,
      quoteFor,
      // 승인 표가 바뀌면 `renderItem` 의 동일성도 바뀌어야 한다 — 안 그러면
      // 결정한 뒤에도 목록이 옛 표를 든 클로저를 계속 쓴다. 붙어 있는 행이
      // 전부 다시 그려지는 값이지만 승인은 드물고, 대안은 결정이 화면에
      // 반영되지 않는 것이다.
      approvalGates,
      approvalReceipts,
      approvalOffline,
      approvalsProvided,
      onApprovalSettled,
      calls,
      foldedAsks,
      endedRuns,
      // #3824. 채널 run이 바뀔 때만 새 표다.
      runsByMessage,
      dockedRuns,
      requests,
      thoughtProgress,
      requestChips,
      callings,
      requestThoughts,
      requestRootId,
      rootAnswered,
      workBelow,
      quietOf,
      isOver,
      onOpenWork,
      workOpensAgents,
      channelKind,
      projectNews,
      onOpenWorkItem,
      channelArchived,
      viewingThreadId,
      // 둘 다 마운트 동안 바뀌지 않는다(`jumpPills` 는 규약, 등록 함수는 빈 의존성).
      jumpPills,
      registerRowNode,
      threadRootId,
      replyCount,
      timelineChannelId,
    ],
  );

  // ---- 인용이 가리키는 줄로 이동 (ADR-0148) ---------------------------------
  //
  // 새 앵커 기계를 만들지 않는다: 목적지는 **이 목록이 이미 들고 있는 항목**이고,
  // 없으면 없다고 말한다. 웹은 행이 나타나기를 기다리는 워처를 두지만, 그것이
  // 성립하는 이유는 웹이 위로 자동으로 더 불러오기 때문이다. 이 목록은 사람이
  // 끌어올려야 더 불러오므로, 기다리는 워처는 영영 안 오는 행을 기다린다 —
  // 그래서 이 목록은 **놓쳤다고 말하기만** 한다(`onJumpMissed`). 그 뒤는 대화 화면의 일이다:
  // 목적지 seq 를 알면 화면이 그 자리까지 거슬러 읽어 같은 문으로 다시 쏘고(`seekOlder`,
  // #5383), 읽을 수 없거나 읽어도 없으면 「더 위쪽에 있습니다」라고 말해 사람이 해야 할
  // 동작(위로 끌어올리기)을 알려 준다.
  const jumpToken = jumpTarget?.token;
  const spreadStage = useSpreadStage();
  /**
   * 정해 준 높이에 앉을 때까지 지켜본다(#8126, 접힌 대화에서 고른 말풍선). 목록은 가려져 있으므로 움직임 없이 자리만 맞춘다: 줄이 그려지며 어림값이 진짜
   * 높이로 바뀔 때마다 목표가 옮겨 가므로, 두 프레임 이어 제자리이고 창이 줄로 다 찼을 때 「앉았다」고 알린다.
   */
  const settleAt = (stage: SpreadStage, want: () => number | null, seated: () => void) => {
    const giveUpAt = Date.now() + LANDING_MAX_MS;
    let steady = 0;
    const look = () => {
      landingFrameRef.current = undefined;
      const late = Date.now() >= giveUpAt;
      const goal = jumpTravelRef.current?.recovering ? null : want();
      if (goal !== null) {
        const end = Math.max(0, (spreadContentHeight(stage) ?? geometryRef.current.contentHeight) - geometryRef.current.viewportHeight);
        const offset = Math.min(end, Math.max(0, goal));
        if (Math.abs(offset - geometryRef.current.offsetY) > LANDING_SLACK_PX) {
          steady = 0;
          listRef.current?.scrollToOffset({offset, animated: false});
        } else if (spreadCovered(stage, contentTopInset)) {
          steady += 1;
        }
      }
      if (steady >= 2 || late) {
        seated();
        return;
      }
      landingFrameRef.current = requestAnimationFrame(look);
    };
    landingFrameRef.current = requestAnimationFrame(look);
  };
  useEffect(() => {
    if (jumpTarget === undefined) return;
    cancelLanding();
    if (jumpTarget.landing === 'end') {
      convergeToEnd('latest');
      if (spreadStage !== null && spreadMeasurable(spreadStage)) settleAt(spreadStage, () => Number.MAX_SAFE_INTEGER, () => onJumpLanded?.());
      else onJumpLanded?.();
      return;
    }
    let index = items.findIndex(
      item =>
        item.kind === 'message' && uuidEq(item.message.id, jumpTarget.messageId),
    );
    // ## 접힌 묘비는 자기 행이 없다 (design-review H-1)
    //
    // 삭제 원본을 가리키는 인용은 문이다(`QuoteBlock` 의 `jumpable` 은 `deleted` 를
    // 배제하지 않는다 — 지워진 것도 **어디서** 지워졌는지는 볼 수 있어야 한다).
    // 그런데 그 원본이 연속 묘비 묶음 안에 있으면 `foldDeletedRuns` 가 앞선 행으로
    // 접어 넣으므로 위의 `findIndex` 는 빈손으로 돌아온다. 그 자리에서 아래 고지가
    // 뜨면 화면은 「위로 올려 이전 대화를 더 불러오세요」라고 **거짓 지시**를 한다 —
    // 그 메시지는 이미 로드돼 있고 접혀 있을 뿐이다.
    //
    // 그래서 접기가 적어 둔 것을 한 번 더 본다. 착지 지점은 그 묘비를 **대신해 서
    // 있는 행**이고, 그 행은 「삭제된 메시지 N개」라고 자기가 무엇을 포함하는지
    // 말한다. 왜 이쪽이고 「인용된 묘비는 접지 않는다」가 아닌지는 코어
    // `features/timeline/deletedFold.ts` 머리말에 적혀 있다 — **승격이 되돌려서는
    // 안 되는 자리**로 거기에 다시 못박혀 있고(#1105 인계), 이 줄이 그 계약의
    // 폰 쪽 소비처다.
    if (index < 0) index = foldedStandInIndex(items, jumpTarget.messageId);
    if (index < 0) {
      // 로드된 범위의 가장 오래된 seq 보다 위면 그것은 **사실**이다.
      const oldest = items.reduce(
        (min, item) =>
          item.kind === 'message' ? Math.min(min, item.message.seq) : min,
        Number.POSITIVE_INFINITY,
      );
      onJumpMissed?.(
        jumpTarget.seq !== null && jumpTarget.seq < oldest ? 'older' : 'unknown',
      );
      return;
    }
    // 이동은 **따라가기를 끈다**. 안 끄면 다음 메시지 한 통에 맨 아래로 되돌아가고,
    // 사람은 자기가 방금 연 자리를 잃는다.
    //
    // 걸려 있던 끝 쫓기도 거둔다 (#1892). 방금 보낸 전송의 수렴이나 「최신으로」의
    // 착지 유지가 아직 돌고 있으면, 사람이 방금 가리킨 줄에서 목록을 도로 바닥으로
    // 끌어내린다 — 새 요청이 앞선 요청을 이긴다.
    cancelConvergence();
    cancelFocus();
    scrollPinUntilRef.current = 0;
    setChasingTail(false);
    // 가는 동안은 이 점프가 판정을 쥐고, 멈추면 착지한 자리에서 다시 판정한다 — 아래
    // `travelToIndex` 가 이동을 걸고 간다. 끝 근처에 앉으면 따라가기로 돌아오고(R2 H-A),
    // 멀리 앉으면 그때 「최신으로」가 선다.
    //
    // **이 점프가 방의 진입이다** (#1892 R1 M-1). 다른 방으로 가는 착지(ADE
    // 「대화로」·알림 탭)는 새 방의 목록이 도착한 뒤 걸리고, 그 순간이 새 목록의 첫
    // `onContentSizeChange` 보다 앞설 수 있다 — 네이티브 레이아웃 보고와 효과의 순서는
    // 약속되지 않는다. 앞서면, 뒤따라온 그 보고가 진입 앵커를 태워 방금 데려간 줄에서
    // 목록을 바닥으로 끌어내리고, 착지 틴트는 화면 밖 행에 걸린다. 그래서 착지하는
    // 점프가 진입의 몫을 가져간다. 늦게 온 보고는 따라가기가 꺼져 있어 아무것도 하지
    // 않는다. 반대 순서(진입이 먼저 달리는 중)는 바로 위의 `cancelConvergence` 가
    // 거둔다.
    //
    // 출발점에 **앉혔다고** 하지는 않는다(`settleEntry`). 애니메이션 이동 중의 보이는
    // 행 보고는 지나가는 구분선을 「창 안」이라고 한 번 말할 수 있고, 그 한 번에
    // 래치가 걸리면 새 방의 위 필이 끝내 서지 않는다 — 진입 스윕과 같은 모양이다.
    didInitialScrollRef.current = true;
    const landingAt = jumpTarget.landing;
    if (landingAt !== undefined && spreadStage !== null && spreadMeasurable(spreadStage)) {
      const item = items[index]!;
      const key = item.kind === 'message' ? spreadKeyOf(item.message.id) : item.key;
      setLanded(null);
      travelToIndex(index, 0, false);
      settleAt(
        spreadStage,
        () => {
          const frame = spreadFrame(spreadStage, key);
          return frame === null ? null : frame.top - landingAt.top;
        },
        () => {
          onJumpLanded?.();
          if (landingAt.focus && item.kind === 'message') focusRow(item.message.id, 0);
        },
      );
      return;
    }
    // 도착했으므로 「못 찾았습니다」 고지는 물러난다 (design-review H-5).
    onJumpLanded?.();
    // 「방금 여기로 왔다」 (#1076). 가운데로 옮겨 놓는 것만으로는 **어느 줄이
    // 원본인지**를 사람이 다시 찾아야 한다 — 밀집한 타임라인에서 가운데는
    // 좌표이지 표시가 아니다. 언제 물러나는지는 `landedHighlight.ts` 머리말에 있다.
    //
    // 표시를 **먼저** 세우고 스크롤한다. 반대로 두면 이동이 실패해
    // (`onScrollToIndexFailed` 회복 경로) 두 프레임 뒤에 앉는 동안 표시가 없는
    // 창이 생기고, 그 창에서 사람이 보는 것은 표시 없이 움직이는 화면이다.
    //
    // 표시는 **착지한 행**의 것이다. 목적지 id 를 그대로 쓰면 접힌 묘비로 간 경우
    // (H-1) 화면에 없는 id 에 틴트를 걸게 되고, 사람은 움직이기만 하고 아무것도
    // 켜지지 않는 화면을 본다.
    const landing = items[index];
    const landingMessage = landing?.kind === 'message' ? landing.message : null;
    const landingId =
      landingMessage !== null ? landingMessage.id : jumpTarget.messageId;
    // 도착했을 때 **이미 결정된** 승인 카드는 틴트를 입지 않는다 (#3921). 틴트는 앰버,
    // 이 폰에서 「사람이 할 일이 남아 있다」를 맡는 색이다 — 「승인됨」 칩 옆에서 그 색이
    // 서면 끝난 일이 안 끝난 것처럼 읽힌다(owner가 본 그 모순). 세웠다가 곧바로 거두는 길
    // (아래 결정 효과)도 있지만 그러면 한 커밋 동안 틴트가 켜졌다 녹는다. 처음부터 세우지
    // 않는다. 카드가 어디서 결정됐는지는 묻지 않는다 — 이 기기든 다른 기기든 같은 말이다.
    const alreadyDecided =
      landingMessage !== null &&
      landedApprovalOf(landingMessage, {
        gates: approvalGates,
        receipts: approvalReceipts,
      })?.decided === true;
    // 찾기가 건 이동은 말풍선에 고리가 서므로 물들이지 않는다(#8126). 말풍선이 없는 글(사진 · 카드)만 면으로 말한다.
    const ringed = jumpTarget.search === true && landingMessage !== null && bodyHasBubble(landingMessage.body ?? '');
    // 검색이나 알림으로 **옛 글을 찾아간 때만** 물든다(#8092): 마지막 글, 한 화면에 다 들어오는 대화에서는 칠하지 않는다. 들어오고 나간 줄은 이 표시를 받지 않는다.
    const sought = (jumpTarget.sought === true || jumpTarget.search === true) && landingMessage !== null &&
      !uuidEq(landingMessage.id, lastMessageId(items) ?? '') && !alreadyDecided && !ringed;
    // 막 연 대화는 아직 길이를 모른다. 자리에 앉은 뒤에 정한다.
    const measured = () => geometryRef.current.contentHeight > 0 && geometryRef.current.viewportHeight > 0;
    const early = measured();
    const overflows = () => measured() && !contentFits(geometryRef.current);
    setLanded(sought && overflows() ? {id: landingId, holdMs: null} : null);
    // 화면 가운데에 놓는다: 인용의 원본은 그 앞뒤가 함께 읽혀야 뜻이 산다.
    // 「동작 줄이기」면 즉시다 — 두 필과 같은 규율이다(R1 N-4). 이 클라에서 점프가
    // 움직임을 거르는 자리가 둘이면 같은 설정이 버튼마다 다르게 듣는다.
    //
    // 세 번째 인자 뒤의 콜백이 **「보였다」의 확인**이다 (#3921). 이동이 끝났다는 말은
    // 애니메이션이 멎었고(`JUMP_SETTLE_MS` 동안 움직임 없음), `onScrollToIndexFailed` 의
    // 회복이 끝났고(`recovering` 동안은 안 끝난다), 메우는 활강이 있었다면 그것까지
    // 지났다는 뜻이다(`delayMs`). 시계를 그보다 일찍 켜면 틴트가 이동과 경주한다 —
    // 그래서 한때 시한이 없었다. 이 확인은 `jumpPills` 와 무관하게
    // 모든 표면에 있다(스레드 패널은 보이는 행 보고를 달지 않는다).
    travelToIndex(index, 0.5, !reduceMotionRef.current, delayMs => {
      if (sought && !early && overflows()) setLanded({id: landingId, holdMs: LANDED_HOLD_MS + delayMs});
      else setLanded(current =>
        current !== null && uuidEq(current.id, landingId)
          ? {id: current.id, holdMs: LANDED_HOLD_MS + delayMs}
          : current,
      );
      // 넘기기는 머리 밑에서 넘기기 알약 위까지의 가운데에 앉힌다.
    }, jumpTarget.search === true ? contentTopInset / 2 : 0);
  }, [jumpToken]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- 착지 틴트가 물러나는 두 길 (#3921) ---------------------------------------
  //
  // 손가락으로 거두는 셋째 길은 `onScrollBeginDrag` 에 있다. 이 둘은 효과인 이유가 다르다:
  // 시계는 **정리 함수가 거두는** 것이 본질이고(점프가 갈아 끼워지든 방이 바뀌든 손가락이
  // 거두든 `landed` 가 바뀌면 앞 시계는 저절로 사라진다), 결정은 이 목록이 소유하지 않는
  // 입력(영수증·원장·카드 상태)이 바뀔 때 도착한다.

  // 시계. `holdMs` 가 서야 켜지고(이동이 끝났다), 같은 점프의 것일 때만 거둔다.
  //
  // **이동이 끝나지 않고 거둬지는 길이 하나 있다.** 전송·「최신으로」·「안읽음으로」 같은 새
  // 요청은 걸린 이동을 판정 없이 거두고(`cancelJumpTravel`), 거둔 이동은 `onLanded` 를 부르지
  // 않는다. 그 착지는 시계가 영영 안 켜져 다시 손가락만 기다린다(#3921 이전의 결함 그대로).
  // 이동은 백스톱(`JUMP_TRAVEL_MAX_MS`) 안에 반드시 끝나거나 거둬지므로, 그 뒤에도 `holdMs`
  // 가 비어 있으면 이동이 거둬진 것이다 — 그때 시계를 켠다. 이동이 자연히 끝났다면 그 전에
  // `holdMs` 가 서서 이 효과가 정리되므로 아무 일도 하지 않는다.
  useEffect(() => {
    if (landedId === null) return undefined;
    if (landedHoldMs === null) {
      const backstop = setTimeout(() => {
        setLanded(current =>
          current !== null &&
          current.id === landedId &&
          current.holdMs === null
            ? {id: current.id, holdMs: LANDED_HOLD_MS}
            : current,
        );
      }, JUMP_TRAVEL_MAX_MS + 2 * CONVERGE_ROUND_MS);
      return () => clearTimeout(backstop);
    }
    const timer = setTimeout(() => {
      setLanded(current =>
        current !== null && current.id === landedId ? null : current,
      );
    }, landedHoldMs);
    return () => clearTimeout(timer);
  }, [landedId, landedHoldMs]);

  // 결정. 착지한 행이 승인 요청이고 그 승인이 결정되면 곧바로 거둔다 — 이 기기의 결정
  // (영수증)도, 다른 기기·알림 버튼의 결정(서버가 카드 행을 `message.edited` 로 알려
  // 레일로 들어온다, #3771 `announce_card_edit`)도, 다시 읽기로 바뀐 카드 상태도, 대기
  // 원장에서 사라진 것도. 만료·취소는 카드 행을 알리지 않는다 — 서버는 `approval` 행만 갱신하고
  // 새 줄을 올린다(`approval_sweep.rs` · `cancel_pending_approvals_for_run_in_tx`, 카드 props 를
  // 바꾸거나 `message.edited` 를 내보내는 호출은 두 길 모두 찾지 못했다). 그 길은 원장 전이와
  // 시한이 받친다.
  //
  // **「원장에 없다」만으로는 결정이 아니다.** 원장은 첫 읽기가 오기 전에는 비어 있고,
  // 알림 탭은 캐시를 무효화만 하므로(`useNotificationTapRouting`) 착지하는 순간 원장에
  // 그 승인이 없는 것이 정상이다. 그것을 결정으로 읽으면 알림으로 도착하자마자 틴트가
  // 꺼진다 — 옛 주석이 시한을 버린 이유(약속하고 안 주는 표시)를 다른 길로 되풀이하는
  // 셈이다. 읽을 수 있는 것은 **같은 착지 동안 있었다가 사라지는** 전이뿐이다.
  const landedMessage = useMemo(() => {
    if (landedId === null) return null;
    for (const item of items) {
      if (item.kind === 'message' && uuidEq(item.message.id, landedId)) {
        return item.message;
      }
    }
    return null;
  }, [landedId, items]);
  const landedApproval = useMemo(
    () =>
      landedMessage === null
        ? null
        : landedApprovalOf(landedMessage, {
            gates: approvalGates,
            receipts: approvalReceipts,
          }),
    [landedMessage, approvalGates, approvalReceipts],
  );
  /** 이 착지 동안 원장이 그 승인을 대기로 든 적이 있는가. 착지가 바뀌면 낡은 값이 된다. */
  const ledgerHeldRef = useRef<{landedId: string; approvalId: string} | null>(
    null,
  );
  useEffect(() => {
    if (landedId === null || landedApproval === null) {
      ledgerHeldRef.current = null;
      return;
    }
    const release = () =>
      setLanded(current =>
        current !== null && current.id === landedId ? null : current,
      );
    if (landedApproval.decided) {
      release();
      return;
    }
    if (landedApproval.pendingInLedger) {
      ledgerHeldRef.current = {landedId, approvalId: landedApproval.approvalId};
      return;
    }
    const held = ledgerHeldRef.current;
    if (
      held !== null &&
      held.landedId === landedId &&
      held.approvalId === landedApproval.approvalId
    ) {
      release();
    }
  }, [landedId, landedApproval]);

  const onScrollToIndexFailed = useCallback(
    (info: {index: number; averageItemLength: number}) => {
      // `getItemLayout` 이 없는 목록에서 아직 측정되지 않은 행을 겨누면 여기로
      // 온다. RN 이 권하는 회복 그대로: 대략의 자리로 한 번 밀어 두면 그 행이
      // 마운트되고, 다음 프레임에 정확히 앉는다. 실패를 삼키지 않는 이유는
      // 삼키면 「눌렀는데 아무 일도 안 일어남」이 되기 때문이다.
      //
      // 회복은 **걸린 이동의 일부**다(`beginJumpTravel`). 대략의 자리는 새 목록에서 흔히
      // 재어 둔 행들의 끝으로 clamp 되고 — 그 자리는 착지가 아니다 — 그래서 다시 묻는
      // 동안 이동은 끝나지 않는다. 걸린 이동이 없으면(손가락이나 새 요청이 거뒀다)
      // 아무것도 하지 않는다: 회복의 다음 라운드가 사람 손 밑에서 목록을 옮기면 안
      // 된다(R2 N-A).
      const travel = jumpTravelRef.current;
      if (travel === null) {
        // 문(`travelToIndex`)을 거치지 않은 `scrollToIndex` 다 (#2608 N-E).
        failWithoutTravel('scrollToIndex failed with no jump travel to recover it');
        return;
      }
      travel.recovering = true;
      travel.lastMotionAt = Date.now();
      listRef.current?.scrollToOffset({
        offset: Math.max(0, info.averageItemLength * info.index - scrollViewOffsetRef.current),
        animated: false,
      });
      if (recoveryFrameRef.current !== undefined) {
        cancelAnimationFrame(recoveryFrameRef.current);
      }
      recoveryFrameRef.current = requestAnimationFrame(() => {
        recoveryFrameRef.current = undefined;
        if (jumpTravelRef.current !== travel) return;
        travel.recovering = false;
        travel.lastMotionAt = Date.now();
        // 실패하기 전 그 요청이 원한 자리 — 인용은 가운데, 안읽음 필은 위 (#1892).
        scrollToIndexInTravel(info.index, scrollViewPositionRef.current, false, scrollViewOffsetRef.current);
      });
    },
    [listRef, scrollToIndexInTravel],
  );

  const keyExtractor = useCallback((item: DisplayItem) => item.slotKey ?? item.key, []);

  /**
   * `renderItem` 이 닫아 잡은 값들 중 **셀이 다시 그려져야 하는 것**.
   *
   * `anchorSeq` 하나였을 때의 이유는 아래 `extraData` 주석에 있다. `landedId` 가
   * 같은 종류로 하나 더 붙는다 — 착지 표시를 세우고 거두는 두 순간에 붙어 있는
   * 셀들이 새 클로저를 봐야 한다. `useMemo` 로 감싸는 이유는 `VirtualizedList` 가
   * 이 값을 **동일성**으로 비교하기 때문이다: 인라인 객체는 매 렌더 새것이 되고,
   * 그러면 이 목록은 「아무것도 안 바뀌었다」를 말할 방법을 잃는다.
   */
  const extraData = useMemo(
    () => ({anchorSeq, landedId, searchHighlight}),
    [anchorSeq, landedId, searchHighlight],
  );

  // ---- 목록의 머리와 꼬리는 **엘리먼트**이므로 동일성이 값이다 ----------------
  //
  // 이 둘을 JSX 안에 인라인으로 두면 `Timeline` 이 다시 그려질 때마다 새 엘리먼트가
  // 되고, `FlatList` 의 `PureComponent` 비교는 거기서 언제나 실패한다. 즉 이 목록은
  // "무엇 하나 바뀌지 않았다"를 말할 방법이 없었다. 머리는 자기가 그리는 세 값에만,
  // 꼬리는 아무것에도 매이지 않는다.
  const contentStyle = useMemo(() => {
    // 스레드는 원글이 위에서 시작한다(#8126). 자판이 오를 때의 자리는 `useLeadRoom` 이 지킨다.
    const alignment = threadRootId === undefined ? CONTENT_ALIGNMENT : null;
    return contentTopInset > 0 ? [alignment, {paddingTop: contentTopInset}] : alignment;
  }, [contentTopInset, threadRootId]);
  const leadRoom = useLeadRoom(threadRootId !== undefined, bottomInset, geometryRef, () => {
    // 목록의 `scrollToEnd` 는 안 잰 칸을 어림해 모자라게 앉는다 — 위 창 보고와 같은 네이티브 길로 간다.
    if (followingRef.current && !readerHoldsList() && scrollToNativeEnd()) armSettle();
  });
  const aboveHigh = above?.high ?? 0;
  const scrollY = above?.scrollY;
  const [opened, setOpened] = useState(0);
  useEffect(() => {
    if (aboveHigh > 0 || geometryRef.current.offsetY >= 0) {
      setOpened(aboveHigh);
      return undefined;
    }
    // 당겨 보던 것이 걷혔다(닫기). 자리부터 닫으면 글이 한 번에 튀어 오르므로, 제자리로 활강한 뒤에 닫는다.
    listRef.current?.scrollToOffset({offset: 0, animated: true});
    const closing = setTimeout(() => setOpened(0), GLIDE_SETTLE_MS);
    return () => clearTimeout(closing);
  }, [aboveHigh, listRef]);
  // 목록 머리 칸을 그만큼 위로 넓힌다. 흐름에서는 0 이라 글은 그대로이고, 세운 것이 제 칸 안에 든다 — 높이 0 인 칸 안의 것은 VoiceOver 가 찾지 못한다.
  const roomAbove = useMemo(
    () => (opened > 0 ? {inset: {top: opened}, header: {marginTop: -opened, paddingTop: opened}} : undefined),
    [opened],
  );
  // 글이 짧아도 창을 채워 둔다: iOS 는 창보다 짧은 내용을 위 여백만큼 내려 앉히므로, 채워 두지 않으면 위를 여는 순간 원글이 내려간다.
  const listStyle = useMemo(() => (scrollY === undefined ? contentStyle : [contentStyle, PULL_FILL]), [contentStyle, scrollY]);
  const lockScroll = useCallback((locked: boolean) => listRef.current?.setNativeProps?.({scrollEnabled: !locked}), [listRef]);

  // #4783: 연결 복구 중에는 언제든 당겨서 다시 맞춘다. 연결됐으면 이전 이력을 다 읽은 뒤에만 켠다.
  const pullEnabled = onRefresh !== undefined &&
    (!realtimeConnected || (reachedStart === true && !loadingOlder));
  // **당김을 끄고 켜는 것은 `enabled` 로만 한다** (#4949 · #8126). `refreshControl` prop 을 `undefined` 나 다른 요소로 바꿔 끼우면
  // 스크롤뷰의 자식 모양이 바뀐다. RN 0.86 iOS 의 `ScrollView` 는 컨트롤이 있으면 `{refreshControl}{contentContainer}`, 없으면
  // `{contentContainer}` 를 그려서(`ScrollView.js` 1838~1858) 내용 컨테이너가 통째로 다시 서고, 바닥을 따라가던 목록은 새 컨테이너의 첫
  // `onContentSizeChange` 에서 끝으로 활강한다: 앱에 돌아올 때마다 위에서 아래로 훑던 현상이다(owner 10-31, v0.1.41). `pullEnabled` 는
  // 연결 상태를 따라 뒤집힌다(#4783). 자리를 비우지 않고 다른 뷰로 바꿔 끼워도 안 된다: iOS 가 내용 컨테이너를 잃는다
  // (`refresh.tsx` 의 `PullHeaderSlot`).
  const {refreshControl, scrollProps, notice, refreshing: pulledFrom, begin: beginRefresh, pull, pulling} = usePullRefresh(
    onRefresh ?? noRefresh, 'timeline-refresh', {resetKey: channelId, enabled: pullEnabled, inset: contentTopInset, place: 'talkPull'},
  );
  // 맨 아래에서 끌어올려 새로고침(#8097). `onRefresh` 가 있으면 **늘** 받는다: 위 당김(`pullEnabled`)은 연결돼 있으면 이전 글을 끝까지 읽은 뒤에야 켜지는데,
  // 맨 아래는 이전 글과 무관하다. 요청 · 햅틱 · 상한 · 실패 안내는 위 당김과 한 벌이다.
  const framed = jumpPills || bottomOverlay !== undefined;
  const {lift, attach: attachFoot, onScroll: onFootScroll, onDragBegin: onFootDragBegin, onDragEnd: onFootDragEnd, loader: footLoader} = usePullFoot({
    enabled: framed && onRefresh !== undefined,
    refreshing: pulledFrom === 'bottom',
    onRefresh: useCallback(() => beginRefresh('bottom'), [beginRefresh]),
  });
  /** 어느 끝에서든 당기는 중이거나 그 새로고침이 도는 중이다. */
  const pulled = pulledFrom !== null || footLoader !== null || (pullEnabled && pulling);

  const listHeader = useMemo(
    () => (
      <>
        {headerContent}
        <View
          accessible={loadingOlder && threadRootId === undefined ? true : undefined}
          accessibilityLabel={loadingOlder && threadRootId === undefined ? formatMessage(LOADING_KEY) : undefined}
          style={threadRootId === undefined ? styles.header : null}
          testID="timeline-header">
          {loadingOlder ? (
            threadRootId === undefined ? <OlderWait resting={pulled} /> : <ActivityIndicator color={palette.accentText} />
          ) : reachedStart && items.length > 0 && threadRootId === undefined ? (
            <Text style={styles.headerLabel}>{formatMessage('chat.timeline.start')}</Text>
          ) : null}
        </View>
      </>
    ),
    // 스킴이 바뀌면 `styles` 는 **다른 객체**가 되고, 그때 이 메모도 다시 계산되어야
    // 한다 (U2). `useStyles` 의 캐시가 (팩토리 × 스킴) 당 하나이므로 같은 스킴이
    // 이어지는 동안 이 참조는 변하지 않고, 메모는 스킴이 실제로 바뀔 때만 깨진다.
    [headerContent, loadingOlder, pulled, reachedStart, items.length, palette, styles, formatMessage, threadRootId],
  );

  // 목록이 설 때 한 번 정하고 바꾸지 않는다(`KEEP_FROM_ROW`). 그때 넷이 안 되면 마지막 줄이다: 없는 번호를 주면 부품이 붙은 줄을 모르고, 네이티브의 보고가 오기
  // 전에 옛 자리(맨 위)로 셈해 다음 쪽을 또 부른다.
  if (keepFromRef.current.list !== listKey && items.length > 0) keepFromRef.current = {list: listKey, row: Math.min(KEEP_FROM_ROW, items.length - 1)};
  const keepFrom = keepFromRef.current.row;
  const keepPosition = useMemo(() => ({minIndexForVisible: keepFrom, ...(fits ? SHORT_RESTS_AT_TOP : null)}), [keepFrom, fits]);

  // 새로고침의 실패 안내(#3992). 떠 있는 머리가 목록을 덮는 화면에서는 안내도 머리 밑에 떠서 선다(#8097): 목록 위에 끼우면 머리와 다이나믹 아일랜드 뒤에 가려
  // 읽히지 않고, 맨 아래에서 부른 때에는 목록이 그만큼 짧아져 마지막 글이 입력칸 뒤로 들어간다. 그 자리는 위에서 당기는 코메토의 자리이기도 해서, 다시 당기면
  // 코메토가 짙어지기 전에 안내가 옅어진다. 손을 놓으면 돌아온다.
  const noticeFloats = framed && contentTopInset > 0;
  const [noticeHigh, setNoticeHigh] = useState(0);
  const noticeInk = useMemo(() => pull.interpolate({inputRange: [0, 0.15], outputRange: [1, 0], extrapolate: 'clamp'}), [pull]);
  const noticeAfloat = noticeFloats && notice !== null ? (
    <Animated.View
      onLayout={({nativeEvent}) => setNoticeHigh(high => Math.max(high, nativeEvent.layout.height))}
      pointerEvents="none"
      style={[styles.noticeAfloat, {top: topPillInset, opacity: noticeInk}]}
      testID="timeline-notice">
      {notice}
    </Animated.View>
  ) : null;
  const onDragBegin = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      onListDragBegin();
      onFootDragBegin();
      if (pullEnabled) scrollProps.onScrollBeginDrag?.(event);
    },
    [onListDragBegin, onFootDragBegin, pullEnabled, scrollProps],
  );
  const onDragEnd = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      onListDragEnd();
      onFootDragEnd();
      if (pullEnabled) scrollProps.onScrollEndDrag?.(event);
    },
    [onListDragEnd, onFootDragEnd, pullEnabled, scrollProps],
  );

  // 내 말풍선의 색 흐름(#8126). 목록이 새로 설 때마다(방을 옮김 · 빈 상태에서 채워짐) 새 스크롤 뷰의 민 양을 네이티브로 잇고, 커밋마다 말풍선의
  // 자리를 다시 잰다 — 옛 글이 위에 붙는 커밋에서 자리와 민 양이 같은 화면에 바뀌어야 색이 번쩍이지 않는다.
  const flow = useBubbleFlowField();
  const listShown = status !== 'error' && (messages.length > 0 || data.length > 0);
  const {attach: attachFlow, remeasure: remeasureFlow, noteOffset: noteFlowOffset} = flow;
  useLayoutEffect(() => {
    if (!listShown) return undefined;
    const list = listRef.current;
    const inner = () => (list?.getScrollResponder?.() as {getInnerViewRef?: () => View | null} | null | undefined)?.getInnerViewRef?.() ?? null;
    if (spreadStage !== null) {
      spreadStage.list.current = {
        content: inner,
        offset: () => geometryRef.current.offsetY,
        height: () => Math.max(0, geometryRef.current.viewportHeight - UNDER_DOCK),
      };
    }
    const scroller = list?.getNativeScrollRef?.() ?? null;
    const detach = [attachFlow(scroller, inner), attachFoot(scroller)];
    return () => detach.forEach(each => each?.());
  }, [attachFlow, attachFoot, listKey, listRef, listShown, spreadStage]);
  useLayoutEffect(remeasureFlow);

  // 기다리는 줄의 가운데가 머리와 도크 사이에 있는가 (#8126). 선 줄이 없으면 재지 않는다. 못 재면 안 보이는 것으로 친다: 아무도 말하지 않는 것보다 둘이 말하는 편이 낫다.
  const {content: listContent} = flow.field;
  useLayoutEffect(() => {
    if (!dmSight) return undefined;
    const detach = dmSight.attach(() => {
      const {contentHeight, viewportHeight, offsetY} = geometryRef.current;
      return {
        distance: viewportHeight > 0 ? contentHeight - viewportHeight - offsetY : 0,
        visible(id) {
          const frame = frameWithin(rowNodesRef.current.get(id.toLowerCase()), listContent());
          if (!frame) return false;
          const raised = Keyboard.isVisible() ? keyboardPaneLift(Keyboard.metrics()?.height ?? 0, bottomInset) : 0;
          return dmRowVisible(frame.top - offsetY, frame.height, topPillInset + raised, viewportHeight - UNDER_DOCK);
        },
      };
    });
    const moved = [Keyboard.addListener('keyboardDidShow', dmSight.look), Keyboard.addListener('keyboardDidHide', dmSight.look)];
    return () => {
      detach();
      moved.forEach(each => each.remove());
    };
  }, [dmSight, listContent, topPillInset, bottomInset]);

  useLayoutEffect(() => {
    if (waitingSight === undefined) return undefined;
    const forget = waitingSight.judge(line => {
      const at = frameWithin(line, listContent());
      if (at === null) return false;
      const {offsetY, viewportHeight} = geometryRef.current;
      const middle = at.top + at.height / 2 - offsetY;
      const raised = Keyboard.isVisible() ? keyboardPaneLift(Keyboard.metrics()?.height ?? 0, bottomInset) : 0;
      return middle > contentTopInset + raised && middle < viewportHeight - UNDER_DOCK;
    });
    const moved = [Keyboard.addListener('keyboardDidShow', waitingSight.look), Keyboard.addListener('keyboardDidHide', waitingSight.look)];
    return () => {
      forget();
      moved.forEach(each => each.remove());
    };
  }, [waitingSight, listContent, contentTopInset, bottomInset]);

  // 정리(cleanup) 형식의 ref — `renderItem` 안의 앵커 래퍼와 같은 이유다: 떼어내는
  // 쪽이 자기가 붙인 노드를 이름으로 지목해야 남의 것을 지우지 않는다.
  const tailNodeRef = useCallback(
    (node: View | null) => {
      if (!tailRef) return undefined;
      tailRef.current = node;
      return () => {
        if (tailRef.current === node) tailRef.current = null;
      };
    },
    [tailRef],
  );

  const listFooter = useMemo(
    () => (
      // The always-answerable seam. `collapsable={false}` unconditionally, and
      // the harness measures the SAME node the app renders: a footer that only
      // becomes measurable when someone is measuring is a footer whose position
      // was never the app's.
      <>
        <View
          ref={tailNodeRef}
          collapsable={false}
          style={tailGap === undefined ? styles.footer : [styles.footer, {height: tailGap}]}
          testID="timeline-tail"
        />
        {/* 내용의 여백(`paddingBottom`)이 아니라 꼬리 칸이다: 목록이 끝을 어림할 때(`VirtualizedList.scrollToEnd`) 여백은 세지 않는다. */}
        <View style={UNDER_DOCK_ROOM} testID="timeline-under-dock" />
      </>
    ),
    [tailNodeRef, styles, tailGap],
  );

  // 위로 넘침은 **손에서 시작했을 때만** 당김이다 (#8126). 짧은 대화는 새 줄을 밀어 올리며 손 없이도 잠깐 위로 넘친다
  // (`SHORT_RESTS_AT_TOP`) — 그때마다 로더가 비치면 새 글이 올 때마다 새로고침하는 것처럼 보인다.
  const pullStartedRef = useRef(false);
  const pullScroll = useMemo(
    () =>
      withPullScroll((event: NativeSyntheticEvent<NativeScrollEvent>) => {
        noteFlowOffset(event.nativeEvent.contentOffset.y);
        scrollY?.setValue(event.nativeEvent.contentOffset.y);
        onScroll(event);
        onFootScroll(event);
      }, pullEnabled ? {
        ...scrollProps,
        onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => {
          const over = event.nativeEvent.contentOffset.y < 0;
          if (over && !pullStartedRef.current && !fingerOnListRef.current && !dragOwnsScrollRef.current) return;
          pullStartedRef.current = over;
          scrollProps.onScroll?.(event);
        },
      } : undefined),
    [noteFlowOffset, onScroll, onFootScroll, pullEnabled, scrollProps, scrollY],
  );
  // A local echo counts as content: the first message in an empty channel must
  // appear the moment it is sent, not after the round trip finishes.
  const empty = messages.length === 0 && items.length === 0 && (status !== 'ready' || !typing.length);
  // 여는 기다림. 이 화면이 방을 옮기면 새로 기다린다.
  const cutOff = useCutOff(jumpPills && status === 'error', onRetry);
  const loading = empty && (status === 'loading' || cutOff);
  const entryWait = jumpPills ? <EntryWait key={`wait-${channelId ?? ''}`} waiting={loading || entryVeiled} /> : null;
  const {opacity: entryInk, rise: entryRise} = useEntryRise(entryVeiled);
  const lifted = useMemo(() => ({transform: [{translateY: Animated.multiply(lift, -1)}]}), [lift]);
  const risen = useMemo(() => ({opacity: entryInk, transform: [{translateY: Animated.subtract(entryRise, lift)}]}), [entryInk, entryRise, lift]);
  // 빈 목록·로딩·오류에서도 원래 제공하던 고지의 닫기·근거 동작을 유지한다.
  const withNotices = (state: React.ReactElement) => headerContent ? (
    <ScrollView contentContainerStyle={contentStyle}>
      {headerContent}
      {state}
    </ScrollView>
  ) : state;

  // 대화 화면의 모든 모습은 한 틀(`pillFrame`) 안에 선다: 기다리는 코메토가 「받는 중 → 앉는 중 → 다 됨」을 건너며 한 번만 서고, 다 된 글 위에서 물러난다(#8097).
  const inFrame = (body: React.ReactElement) =>
    jumpPills ? (
      <View style={styles.pillFrame}>
        {body}
        {entryWait}
      </View>
    ) : body;

  if (status === 'error' && !loading) {
    return inFrame(withNotices(
      <ErrorState
        headline={formatMessage('chat.timeline.loadFailed')}
        detail={formatMessage('chat.timeline.loadFailedDetail')}
        onRetry={onRetry}
        testID="timeline-error"
      />
    ));
  }

  if (loading) {
    // 대화 화면에서는 코메토가 기다린다. 여기는 화면을 읽어 주는 이름만 둔다. 스레드 패널은 코메토가 서는 자리가 아니다(ADR-0179 증보의 닫힌 목록).
    return jumpPills
      ? inFrame(withNotices(<View accessible accessibilityLabel={formatMessage(LOADING_KEY)} style={styles.pillFrame} testID="timeline-loading" />))
      : withNotices(<LoadingState label={formatMessage(LOADING_KEY)} testID="timeline-loading" />);
  }

  if (status === 'ready' && empty) {
    const copy = emptyOverride ?? emptyChannelCopy(formatMessage, channelKind, peer ?? null, dmGroup, peerOnlyMine, peerSilent);
    // 고지(머리 내용)가 있으면 바깥 스크롤이 당김을 받는다 — 안쪽 빈 상태의 스크롤은 내용 높이로 늘어나 당김을 못 받는다.
    // 빈 대화도 두 끝에서 새로 받는다. 당기지 못하는 자리(`onRefresh` 없음)는 스크롤도 없다.
    const pulls = {
      ...withPullScroll(onFootScroll, pullEnabled ? scrollProps : undefined),
      ref: attachFoot,
      onScrollBeginDrag: (event: NativeSyntheticEvent<NativeScrollEvent>) => {
        onFootDragBegin();
        if (pullEnabled) scrollProps.onScrollBeginDrag?.(event);
      },
      onScrollEndDrag: (event: NativeSyntheticEvent<NativeScrollEvent>) => {
        onFootDragEnd();
        if (pullEnabled) scrollProps.onScrollEndDrag?.(event);
      },
    };
    const control = onRefresh === undefined ? undefined : refreshControl;
    const emptyState = (
      <EmptyState
        headline={copy.headline}
        detail={copy.detail}
        refreshControl={headerContent ? undefined : control}
        scrollProps={control === undefined || headerContent ? undefined : pulls}
        testID="timeline-empty"
      />
    );
    const emptyRoom = headerContent ? (
      <ScrollView
        testID="timeline-empty-scroll"
        contentContainerStyle={contentStyle}
        refreshControl={control}
        {...(control === undefined ? undefined : pulls)}
      >
        {headerContent}
        {emptyState}
      </ScrollView>
    ) : emptyState;
    return inFrame(
      <>
        {noticeFloats ? null : notice}
        {framed ? (
          <View style={styles.pillFrame}>
            {footLoader}
            <Animated.View style={[styles.pillFrame, lifted]}>{emptyRoom}</Animated.View>
          </View>
        ) : emptyRoom}
        {noticeAfloat}
      </>,
    );
  }

  // 짧은 방(첫 쪽이 스레드 답글 위주이거나, 첫 쪽보다 새 글이 먼저 온 방)에 옛 쪽이 붙으면 그때부터 줄을 모두 그려 둔다 (#5641). 열 줄씩 그리면 안 그린 줄의 어림값이
  // 줄어들 때마다 맨 아래가 당겨지는데, 끝 가까이에 앉은 목록은 iOS 가 먼저 끝으로 당기고 자리 보정이 같은 만큼을 또 뺀다(잰 값: 229pt). 붙는 렌더에서만 그려도 모자란다:
  // 다음 렌더에 걷힌 빈칸 위로 끝까지 미끄러지다가, 붙들던 빈칸이 다른 줄로 바뀌며 3,262pt 되밀려 중간에 섰다. 긴 방에서 불러 놓고 끝으로 돌아와 있을 때 붙어도 53pt
  // 흔들렸다 제자리로 오지만, 한 번에 그리는 값(화면이 멈춘 시간 17 → 52ms)이 있어 거기까지는 넓히지 않는다.
  if (
    messages.length > 0 &&
    firstSeqRef.current !== undefined &&
    messages[0].seq < firstSeqRef.current &&
    geometryRef.current.contentHeight < SHORT_ROOM_SCREENS * geometryRef.current.viewportHeight
  ) drawsWholeRef.current = true;
  const drawWhole = drawsWholeRef.current && items.length <= WHOLE_PAGE_ROWS;

  const list = (
    <FlatList<DisplayItem>
      // 새 방의 행은 새 스크롤뷰가 받는다 — `listRoomRef` 주석(R1 H-1 실측).
      key={listKey}
      ref={listRef as React.RefObject<FlatList<DisplayItem> | null>}
      testID="timeline-list"
      data={data}
      renderItem={renderItem}
      {...MEMOIZED_ITEM_RENDERER}
      keyExtractor={keyExtractor}
      onScrollToIndexFailed={onScrollToIndexFailed}
      // See `CONTENT_ALIGNMENT`: a conversation shorter than the screen packs to
      // the bottom, because the keyboard lifts this list's top edge out of sight.
      contentContainerStyle={listStyle}
      contentInset={roomAbove?.inset}
      // 진입이 앉기 전의 목록은 그리지 않는다(진입 베일, 위 `entryVeiled`).
      style={
        leadRoom > 0
          ? [UNDER_DOCK_STYLE, {marginTop: leadRoom}]
          : entryVeiled
            ? [UNDER_DOCK_STYLE, ENTRY_VEILED_STYLE]
            : UNDER_DOCK_STYLE
      }
      scrollIndicatorInsets={UNDER_DOCK_INDICATOR}
      // `renderItem` closes over these, and a `FlatList` cell will happily keep
      // rendering with a stale closure otherwise. The measurement seam found
      // this the hard way: moving `anchorSeq` to another row left the wrapper on
      // the old one, so the harness measured nothing and reported it as a
      // failure of the thing it was measuring.
      extraData={extraData}
      // The correction. See the header note: key-identity based, so the derived
      // stream's extra dividers cost nothing. 먼 전송 · 진입 동안 네이티브에게서 떼는 것은 `renderScrollComponent` 다.
      maintainVisibleContentPosition={keepPosition}
      // …and the reason taking it off above no longer empties the list: every
      // cell keeps its native view while it is off, so the anchor it comes back
      // to is still the same row (#2586 — `TimelineCell`).
      CellRendererComponent={TimelineCell}
      // 먼 「최신으로」는 위 prop 을 떼지 않는다 — 대신 헤더 바로 뒤의 보초가 네이티브 앵커가 된다(#4689, `neutralAnchor.tsx`).
      renderScrollComponent={renderScrollComponent}
      initialNumToRender={drawWhole ? data.length : undefined}
      // 먼 「최신으로」가 가는 동안만 한 판·창을 넓힌다(#4689 원인 B, `FAR_LATEST_BATCH`). `undefined` 는 목록의 기본값(10·21)이다.
      maxToRenderPerBatch={widenTail ? FAR_LATEST_BATCH : undefined}
      windowSize={widenTail ? FAR_LATEST_WINDOW : undefined}
      // 당김이 꺼져도 요소는 그대로다(위 `usePullRefresh` 의 `enabled`). `onRefresh` 가 없는 표면(스레드 패널)은 처음부터 없다.
      refreshControl={
        onRefresh === undefined ? undefined : refreshControl
      }
      onScroll={pullScroll.onScroll}
      // 탭 판정(#4614)과 끌기 판정(#4665): 읽기만 하는 터치 처리기 넷(둘을 한 벌로 묶었다). 아래 `keyboardShouldPersistTaps` 주석이 왜 이것이 필요한지 말한다.
      onTouchStart={listTouch.onTouchStart}
      onTouchMove={listTouch.onTouchMove}
      onTouchEnd={listTouch.onTouchEnd}
      onTouchCancel={listTouch.onTouchCancel}
      onScrollBeginDrag={onDragBegin}
      onScrollEndDrag={onDragEnd}
      // 떠 있는 날짜만 관성을 본다(DS2-4 B-1) — 따라가기 판정은 여기 없다.
      onMomentumScrollBegin={jumpPills ? onMomentumScrollBegin : undefined}
      onMomentumScrollEnd={jumpPills ? onMomentumScrollEnd : undefined}
      scrollEventThrottle={16}
      onContentSizeChange={onContentSizeChange}
      onLayout={onLayout}
      // #1892: where the unread line is, measured by the list itself. Both are
      // fixed for the life of the mount — `FlatList` refuses a callback that
      // changes on the fly, which is why `jumpPills` may not change either.
      onViewableItemsChanged={jumpPills ? onViewableItemsChanged : undefined}
      viewabilityConfig={jumpPills ? PILL_VIEWABILITY : undefined}
      // 옛 페이지는 목록이 출발점에 앉은 뒤에만 부른다 — `olderReady` (#2604).
      onStartReached={reachedStart || !olderReady ? undefined : onStartReached}
      onStartReachedThreshold={0.5}
      ListHeaderComponent={listHeader}
      ListHeaderComponentStyle={roomAbove?.header}
      ListFooterComponent={listFooter}
      // ## Putting the keyboard away (goal RN-U1 결함 1)
      //
      // Once the keyboard is open, dismissing it from the message list must be obvious and direct.
      //
      // This was `interactive`, and `interactive` cannot work in THIS layout. It
      // dismisses when a drag reaches the keyboard and drags it down — but since
      // RN-P2 the pane slides, so the list's bottom edge stops at the composer,
      // which stops above the keyboard. The finger never arrives at the thing the
      // mode is about, and the mode therefore does nothing. It was not a weak
      // affordance; it was an affordance with no surface to act on.
      //
      // `on-drag` asks nothing of where the drag ends: moving the conversation at
      // all puts the keyboard away, which is the gesture people already make when
      // they want to read instead of type.
      //
      // **#4665 (owner 10-27): 첫 1px 에 걷지 않고 손가락이 아래로 48pt 누적될 때 걷는다.** `on-drag` 는 읽으려고 살짝 밀어도 자판을 걷었고, 그때 글이 남은 입력창은 펼친 채라(#4456)
      // 「스크롤하면 입력창이 접힌다」가 안 됐다. 이제 끌기도 탭과 같은 쉬기(`restDock` — 자판 내림 + 글이 남은 입력창은 한 줄 알약)로 가고 **언제**는 `dragRest.ts` 가 정한다. 모드를
      // `none` 으로 두는 이유: `on-drag` 로 두면 UIKit 이 그 문턱보다 먼저 첫 1px 에 자판을 걷는다. 위로 끌기는 더는 자판을 걷지 않는다(누적 0 — Buzz 와 같다).
      keyboardDismissMode="none"
      // The other half of the rule is `handled`, and it is deliberately NOT
      // `never`. Both dismiss on a tap; they disagree about what else that tap
      // does, and `never` makes the scroll view swallow it — so while the
      // keyboard is up a long press would open no action sheet and a reaction
      // chip would refuse. `handled` leaves the row's own gesture intact and lets
      // `MessageRow` decide, which is where the tap rule is written down and
      // where `__tests__/messageTap.test.tsx` can reach it. A tap landing on
      // nothing (the gap under a short conversation) still dismisses here, which
      // is the case a row cannot answer for.
      //
      // **`handled` 는 자기 동작이 있는 요소의 탭을 「처리된 탭」으로 세어 자판을 안 내린다** (#4614 실측: 링크·아바타·작성자 줄·답글 표식·반응 칩·스레드 롤업). 그 요소들은 응답자를 쥐고
      // 자기 일만 하므로 위의 두 길(행 `onRowPress`·`ScrollView` 의 손 뗌)에 닿지 않는다. 그 몫은 위 `tapTouch` 가 거둔다 — `never` 로 바꾸면 이 요소들의 동작이 첫 탭에서 사라진다.
      keyboardShouldPersistTaps="handled"
      // The list is the only thing that scrolls, and only up and down: a row
      // that could drag sideways is how a horizontal scroll gets into an app
      // that has no horizontal content.
      showsHorizontalScrollIndicator={false}
      removeClippedSubviews={false}
    />
  );

  // 내 말풍선의 색 흐름(#8126): 목록이 다시 서면(방을 옮김 · 빈 상태에서 채워짐) 새 스크롤 뷰에 다시 잇는다.
  // 「동작 줄이기」는 목록이 한 번 들고 행들이 읽는다 — 물러나는 틴트의 전환이 즉시여야
  // 하는지 (`LandedTintFade`). 컨텍스트는 호스트 뷰를 만들지 않으므로 아래 약속(목록이
  // 부모의 직접 자식)은 그대로다.
  const motionScope = (
    <ReduceMotionRefContext.Provider value={reduceMotionRef}>
      {/* 보이는 줄을 아는 표면(필이 있는 대화)만 줄이 제공자를 만난다. 스레드 패널·하네스는 `null` 이라 카드의 아이콘이
          마운트 때 켜진다 — 짧은 목록이라 마운트됨이 곧 보임에 가깝다(`rowViewability.ts`). */}
      <RowViewabilityContext.Provider value={jumpPills ? rowViewability : null}>
        {/* 실시간으로 온 반응은 손가락이 끈 스크롤 중에 움직이지 않는다(#8030). ref 라 스크롤이 줄을 다시 그리지 않는다. */}
        <ListScrollingRefContext.Provider value={dragOwnsScrollRef}>
          <ListScrollLockContext.Provider value={lockScroll}>
            {noticeFloats ? null : notice}
            <WaitingSightContext.Provider value={waitingSight ?? null}>
              <ReadingAbove.Provider value={!atBottom}>
                <BubbleFlowField field={flow.field}>{list}</BubbleFlowField>
              </ReadingAbove.Provider>
            </WaitingSightContext.Provider>
          </ListScrollLockContext.Provider>
        </ListScrollingRefContext.Provider>
      </RowViewabilityContext.Provider>
    </ReduceMotionRefContext.Provider>
  );

  // Surfaces without the pills or bottom overlay keep the list as the direct child they always had
  // — threads also host the small indicator while reading above the tail.
  if (!jumpPills && !bottomOverlay && !threadRootId) return motionScope;

  return (
    // 필과 아래 겹침 띠는 목록 **안에** 산다(웹 `relative h-full` 과 같은 자리). 그 줄이 가리키는
    // 곳도, 눌렀을 때 움직이는 것도 이 스크롤러다. 떠 있으므로 목록의 배치는 한
    // 픽셀도 바뀌지 않는다 — `measure/` 의 앵커 이동 두 줄이 그것을 잰다.
    <View style={styles.pillFrame}>
      {/* 맨 아래에서 끌어올린 로더. 목록 뒤에 서서, 목록이 들린 틈으로 보인다(#8097). */}
      {footLoader}
      {/* 목록을 통째로 드는 뷰. 늘 서 있다: 끌어올릴 때 세우면 목록이 새로 선다. 연 대화의 글이 떠오르는 것도 이 뷰다. */}
      <Animated.View style={[styles.pillFrame, risen]}>{motionScope}</Animated.View>
      {noticeAfloat}
      {openSummary !== null ? <SummaryAway onFold={foldSummary} /> : null}
      {/* 위쪽 필 둘의 자리. 연결 띠가 목록 위에 뜨면 `topPillInset` 만큼 내려 띠 밑에 쌓인다(#4292). 실패 안내가 떠 있으면 그 밑이다. 필 둘은 이
          틀의 위 가장자리에서 각자 `top` 을 지므로, 틀을 내리면 둘이 함께 내려간다. 틀은 손을 받지 않는다. */}
      {jumpPills ? (
        <View pointerEvents="box-none" style={[styles.topPills, {top: topPillInset + (noticeAfloat === null ? 0 : noticeHigh)}]} testID="timeline-top-pills">
          {/* 떠 있는 날짜(DS2-4). 위 필(「안 읽은 곳으로」)과 같은 자리라, 그 필이
              서 있는 동안은 물러난다 — 할 일이 있는 필이 날짜보다 앞선다. */}
          {dayPillLive && floatingDay !== null && !showJumpUnread && !showSummary ? (
            <FloatingDayPill inset={topPillInset + (noticeAfloat === null ? 0 : noticeHigh)} atMs={floatingDay.atMs} nowMs={nowMs} />
          ) : null}
          {showJumpUnread || showSummary ? (
            <JumpPillDock>
              {showSummary ? (
                <SummaryPill
                  key={summary.visitId}
                  count={unreadJumpCount}
                  summary={summary}
                  open={openSummary !== null}
                  messages={messages}
                  directory={directory}
                  onJump={() => {
                    setKeptSummary(null);
                    jumpToUnread();
                  }}
                  onOpen={() => setOpenSummary(summary.visitId)}
                  onFold={foldSummary}
                  onLeave={() => {
                    foldSummary();
                    setKeptSummary(summary.visitId);
                  }}
                />
              ) : (
                <JumpPill
                  direction="up"
                  testID="jump-unread"
                  segments={jumpUnreadSegments(unreadJumpCount, formatMessage)}
                  accessibilityLabel={jumpUnreadAccessibilityLabel(unreadJumpCount, formatMessage)}
                  onPress={jumpToUnread}
                />
              )}
            </JumpPillDock>
          ) : null}
        </View>
      ) : null}
      {showJumpLatest ? (
        <JumpLatestDock>
          <JumpPill
            direction="down"
            newCount={newCount}
            testID="jump-latest"
            segments={jumpLatestSegments(newCount, formatMessage)}
            accessibilityLabel={jumpLatestAccessibilityLabel(newCount, formatMessage)}
            onPress={jumpToLatest}
          />
        </JumpLatestDock>
      ) : null}
      {bottomOverlay}
      {!dmSight && !atBottom && typing.length > 0 ? <TypingMini tail={typing} directory={directory} /> : null}
      {/* 진입 베일이 서 있는 동안 목록 자리에 불러오는 중을 잇는다(#5403) - 같은 문장 · 같은 코메토라 사람에게는 불러오는 중이 끝나고 목록이 바닥에 앉은 채 나타난다.
          필 · 아래 겹침 띠보다 뒤에 둬서 진입 로딩 동안 모든 겹침 층을 덮는다. */}
      {entryVeiled ? (
        <View accessible accessibilityLabel={formatMessage(LOADING_KEY)} style={styles.entryCover} testID="timeline-entry-veil" />
      ) : null}
      {entryWait}
    </View>
  );
}

/**
 * 얕은 비교 하나로 충분한 이유.
 *
 * 이 컴포넌트의 prop 은 전부 **호출자가 이미 안정화해 들고 있는 값**이다 — 메시지
 * 배열과 반응 맵은 상태, 디렉터리·피어·대기행은 `useMemo`, 핸들러 넷은
 * `useCallback`. 그래서 값 비교를 따로 쓸 자리가 없고, 대신 이 memo 는 **턴이 열려
 * 있는 동안 초당 한 번 도는 `ConversationScreen` 의 렌더가 목록에 닿지 않게** 한다.
 * 그 시계는 활동 줄의 경과 숫자를 위한 것이고, 목록은 그 숫자와 아무 관계가 없다.
 *
 * 호출자가 인라인 화살표를 다시 넣으면 이 memo 는 조용히 아무것도 하지 않게 되므로,
 * 그것을 잠그는 것은 이 파일이 아니라 `__tests__/conversationRenders.test.tsx` 다.
 */
// `TimelineInner` 는 그리는 것이 아니라 부른다: 컴포넌트를 하나 더 끼우면 같은 prop 을 든 노드가 둘이 되고 위의 얕은 비교도 둘로 갈린다.
export const Timeline = React.memo((given: TimelineProps) => TimelineInner(useOlderPageAlone(given)));
Timeline.displayName = 'Timeline';

type TimelineProps = React.ComponentProps<typeof TimelineInner>;

/** 밀린 계산을 비우는 커밋의 수. 한 번으로는 모자란다: 빈칸 위에 떠 있는 목록은 커밋 끝에 창을 곧바로 한 번 더 셈한다(`VirtualizedList` 의 `hiPri`). */
const QUEUE_PASSES = 2;

/**
 * 옛 쪽이 앞에 붙는 렌더에는 **목록 부품의 밀린 계산이 섞이지 않게** 한다 (#5641).
 *
 * `VirtualizedList` 는 스크롤마다 그려 둘 범위를 다시 셈해 state 로 넣어 둔다(`_updateCellsToRender`). 그것이 아직 안 그려진 채로 앞이 길어진 `data` 와 한
 * 렌더에 만나면, 그 셈이 **새 줄 수로** 옛 자리의 범위를 먼저 만들고 `getDerivedStateFromProps` 는 「줄 수가 그대로다」며 앞에 붙은 만큼 옮기는 일을 통째로
 * 건너뛴다. 보던 줄이 화면에서 내려가고 다음 쪽을 또 부른다. 쓸어 올리는 중에 붙으면 네 번에 한 번꼴이었다(시뮬레이터, 진짜 손가락).
 *
 * 그래서 옛 쪽이 오면 앞의 값 그대로 두 번 더 커밋해 밀린 계산을 비운 뒤에 준다. 레이아웃 효과로 이어지는 커밋이라 셋이 한 JS 작업 안에서 끝난다: 사이에 스크롤
 * 보고도 화면도 끼지 못한다. 앞의 두 커밋은 값이 같아 목록에 새 prop 이 가지 않는다.
 */
function useOlderPageAlone(given: TimelineProps): TimelineProps {
  const drawn = useRef(given);
  const passes = useRef(0);
  const [, again] = useReducer((count: number) => count + 1, 0);
  const [first] = given.messages;
  const [firstDrawn] = drawn.current.messages;
  // 방을 옮긴 것은 기다리지 않는다: 새 방의 이름 아래 앞 방의 글이 서는 커밋이 생긴다.
  const older = first !== undefined && firstDrawn !== undefined && first.channelId === firstDrawn.channelId && first.seq < firstDrawn.seq;
  const waits = older && passes.current < QUEUE_PASSES;
  useLayoutEffect(() => {
    passes.current = waits ? passes.current + 1 : 0;
    if (waits) again();
    else drawn.current = given;
  });
  return waits ? drawn.current : given;
}

/** 머리 칸의 높이: 지난 글을 받는 동안 작은 코메토(38)가 선다. */
const HEADER_SLOT = WAIT_SIZE.small + 6;

const buildStyles = (color: Palette) => StyleSheet.create({
  header: {
    // 로더가 서도, 서지 않아도, 첫 글에 닿아도 같은 높이 — 읽는 동안만 목록이 늘었다 줄면 맨 아래 따라가기가 계속 끊긴다(#5757).
    minHeight: HEADER_SLOT,
    paddingHorizontal: SAFE_GUTTER,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerLabel: {fontSize: font.meta, color: color.textFaint},
  footer: {height: space.sm},
  openedLine: {flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingRight: SAFE_GUTTER},
  openedLineBody: {flex: 1, minWidth: 0},
  /** 필이 떠 있을 틀. 목록과 같은 자리·같은 크기다. */
  pillFrame: {flex: 1},
  /** 진입 베일이 서 있는 동안 목록을 덮는 불러오는 화면(#5403). 목록과 같은 자리·같은 크기이고, 손을 받는다: 보이지 않는 목록의 행이 눌리지 않게 한다. */
  entryCover: {...StyleSheet.absoluteFill},
  /** 위쪽 필 둘의 틀. 틀의 `top` 이 연결 띠 밑으로 내려가는 양이고(#4292), 필은 이 틀 안에서 자기 `top` 을 진다. */
  topPills: {position: 'absolute', left: 0, right: 0, bottom: 0},
  noticeAfloat: {position: 'absolute', left: 0, right: 0},
});

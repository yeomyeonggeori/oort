import {newsRoom} from '@momo/core/features/projects/news';
import {haptics} from '../lib/haptics';
import {replyTo} from '../features/conversation/agentDmState';
import {AgentDmHeader, dmListInset} from '../features/conversation/AgentDmHeader';
import {createDmSight} from '../features/conversation/agentDmSight';
import {nudgeRunProgress, useChannelRuns} from '../features/agents/agentRunProgressStore';
import {
  dmMembershipRevision,
  removableDmAgents,
} from '@momo/core/features/agents/dmAdmission';
import {canAddChannelAgent, channelAgents} from '@momo/core/features/agents/channelAgents';
import {canAddDmAgent} from '@momo/core/features/agents/dmAgents';
import {removeDmAgent} from '@momo/core/lib/api';
import {
  uuidEq,
  type Channel,
  type Message,
  type RosterMember,
} from '@momo/core/lib/api';
import {agentCallRunId} from '@momo/core/features/timeline/agentCall';
import {runBundleCanDecide, runBundleSnapshot} from '@momo/core/features/timeline/requestBundle';
import {
  quoteDraftFor,
  quoteDraftStillValid,
  type QuoteDraft,
} from '@momo/core/features/timeline/quote';
import {
  channelLabel,
  channelLabelParts,
  labelName,
  labelRecipientKind,
  labelSpoken,
  memberFor,
  memberNameParts,
  missingMemberLabelKey,
} from '@momo/core/features/workspace/directory';
import {unknownAgentName} from '@momo/core/features/agents/turnCopy';
import {isSurfaceProvided} from '@momo/core/features/capabilities/serverSurfaces';
import type {ChannelActionKey} from '@momo/core/features/channels/actionModel';
import type {QuietChoice} from '@momo/core/features/channels/quiet';
import {normalizeChannelTopic} from '@momo/core/features/channels/model';
import {dmCloseOffered} from '@momo/core/features/sidebar/dmVisibility';
import {
  dmLeaveMode,
  dmLeaveOffered,
  higherHistoryFloor,
} from '@momo/core/features/channels/dmLeave';
import {readProjectionPhase, rosterLoaded} from '@momo/core/features/sidebar/goneDm';
import {composedUnreadCount} from '@momo/core/features/readState/model';
import {
  dmAnswersInTalk,
  dmAutoReplyAgent,
  dmCounterpart,
  dmGroupFacts,
  groupDmFaces,
  isGroupDm,
  showGroupCount,
  dmFace,
  dmPeer,
  unreadFor,
} from '@momo/core/features/workspace/directory';
import type {
  CancelOutcome,
  CancelWording,
} from '@momo/core/features/agents/runCancel';
import React, {useCallback, useEffect, useMemo, useRef, useState,} from 'react';
import {
  AccessibilityInfo,
  AppState,
  findNodeHandle,
  Keyboard,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type GestureResponderEvent,
  type LayoutChangeEvent,
  type AppStateStatus,
  type TextInput,
} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {NoticeBlock, Screen} from '../design/atoms';
import {useReportHeaderHeightValue, useTopBandClearance} from '../design/topBandInset';
import {AppBackground} from '../design/background/AppBackground';
import type {
  AiConnectLine,
  Command,
  CommandContext,
  LocalCardArgs,
} from '@momo/core/features/commands/registry';
import {personalAgentRows} from '../features/ai/aiSheetModel';
import {AiConnectCard} from '../features/aiConnect/AiConnectCard';
import {ds2Radius, font, SAFE_GUTTER, space, type Palette} from '../design/tokens';
import {usePalette, useStyles} from '../design/theme';
import {AdeControlPanel, UNRESOLVED_CHANNEL,} from '../features/ade/AdeControlPanel';
import {AdeSummaryLine} from '../features/ade/AdeSummaryLine';
import {StopTurnControl} from '../features/agents/StopTurnControl';
import {AvatarViewer} from '../features/directory/AvatarViewer';
import type {FaceOrigin} from '../features/directory/faceOrigin';
import type {ProfilePhoto} from '../features/directory/profileHero';
import {AssistantRail} from '../features/agents/AssistantRail';
import {useComettoFinale} from '../features/conversation/ComettoWorkingRow';
import {PersonLayer, type PersonView} from '../features/conversation/PersonLayer';
import {ConversationActivityRail, type OpenWork} from '../features/agents/ActivityRail';
import {railRepeats, useWorkBelow} from '../features/agents/workBelow';
import {RunLedgerSheet} from '../features/agents/RunLedgerSheet';
import {nextRailDeadlineMs, useFireAt,} from '../features/agents/railClock';
import {activityRail, composerRail} from '@momo/core/features/agents/activityRail';
import {
  agentTurnsInChannel,
  useAgentWorkingSignals,
} from '../features/agents/workingSignal';
import {
  applyApprovalWaits,
  parseTurnPlaceholderKey,
  turnPlaceholderKey,
} from '@momo/core/features/agents/workingSignal';
import type {DecisionOutcome} from '@momo/core/features/timeline/approvalDecision';
import {LINK_ONCE_LEAD} from '@momo/core/features/approvals/secretOnce';
import {decisionReceiptCopy} from '../features/inbox/ApprovalDecision';
import {useInvalidateApprovals} from '../features/inbox/useInbox';
import {
  linkOnceFrom,
  type ApprovalReceipt,
} from '../features/conversation/approvalGate';
import {useOnline} from '../features/inbox/useOnline';
import {useConnectionBand} from '../features/connection/useConnectionBand';
import {useConnectionGates} from '../features/connection/useConnectionGates';
import type { LocaleService } from '@momo/core/i18n';
import {useFormatMessage} from '../i18n/useFormatMessage';
import {useLocaleService} from '../i18n/useLocaleService';
import {JumpSeekLine} from '../features/conversation/JumpSeekLine';
import {useClearMobileRenotifyNoticesForChannel} from '../features/conversation/useMentionRenotify';
import {planSeek, SeekOutcome, SeekPlan,} from '../features/conversation/jumpSeek';
import {DecisionStageScope} from '../features/decisionStage/DecisionStageScope';
import {useAskingIds, useFreshAsks} from '../features/conversation/approvalAsking';
import {usePendingApprovals} from '../features/conversation/usePendingApprovals';
import {
  jumpMissedNotice,
  jumpNoticeSpeech,
  type JumpSubject,
} from '../features/conversation/jumpNotice';
import {
  Composer,
  type ComposerSendOptions,
} from '../features/conversation/Composer';
import {
  channelDraftKey,
  readDraft,
  seedDraft,
  useDraftFilled,
} from '../features/conversation/drafts';
import {LockedDock} from '../features/conversation/LockedDock';
import {RoomDoorScope, useRoomDoor} from '../features/conversation/roomDoor';
import {adoptSentAttachments, attachmentSurfaceKey} from '../features/attachments/draftStore';
import {ChannelMediaPage} from '../features/attachments/ChannelMediaPage';
import {
  canOfferChannelMedia,
  useChannelMediaSurfaceEnabled,
} from '../features/attachments/channelMediaSurface';
import {conversationFloor, conversationGround} from '../features/conversation/bubble';
import {CONV} from '../features/conversation/convDesign';
import {conversationTailHeight} from '../features/conversation/TypingBar';
import {RailFade} from '../features/conversation/RailFade';
import {TypingLiveBar} from '../features/conversation/TypingLiveBar';
import {
  markTyping,
  resetTyping,
} from '../features/conversation/typingSignals';
import {useTypingSender} from '../features/conversation/useTypingSender';
import {ConversationLayout, keyboardPaneLift} from '../features/conversation/ConversationLayout';
import {ConversationHeader} from '../features/conversation/ConversationHeader';
import {ConversationMoreMenu} from '../features/conversation/ConversationMoreMenu';
import {headerMenuOrigin} from '../features/conversation/headerMenuOrigin';
import type {MenuOrigin} from '../features/conversation/MoreMenu';
import {COMPOSER_HIDDEN, ConversationSearchBar, ConversationSearchNotePill} from '../features/conversation/ConversationSearchBar';
import {ConversationSearchFold} from '../features/conversation/ConversationSearchFold';
import {
  ConversationSearchDateSheet,
  ConversationSearchPersonSheet,
  datePresetLabelKey,
} from '../features/conversation/ConversationSearchFilterSheets';
import {ConversationSearchRow} from '../features/conversation/ConversationSearchRow';
import {
  conversationMemberIds,
  dateFilterToEpochMs,
  foundIn,
  isDirectConversation,
} from '../features/conversation/conversationSearchModel';
import {SpreadPane, useSpreadSwap} from '../features/conversation/searchSpread';
import {useConversationSearch} from '../features/conversation/useConversationSearch';
import {useSearchUnfold, type SearchPlace, type SearchUnfold} from '../features/conversation/useSearchUnfold';
import {
  conversationInfoActionItems,
  conversationMenuActionItems,
} from '../features/conversation/conversationMenu';
import {DirectNameMenu} from '../features/conversation/GroupDmInfo';
import {NewConversationPage} from '../features/conversation/NewConversationPage';
import {ConversationInfoPage} from '../features/conversation/ConversationInfoPage';
import {AgentAddDrop} from '../features/conversation/AgentAddDrop';
import {DmAgentsPanel} from '../features/conversation/DmAgentsPanel';
import {useDmAgentCalls, useDmAnswerSwitch} from '../features/conversation/useDmAgents';
import {
  LongPressHint,
  useLongPressHint,
} from '../features/conversation/LongPressHint';
import type {MessageRowActions} from '../features/conversation/MessageRow';
import type {WorkRequestOpen} from '@momo/core/features/timeline/commandSuggest';
import {findAnswer} from '@momo/core/features/timeline/findAnswer';
import {agentCallAbove, foldAgentCalls} from '@momo/core/features/timeline/agentCall';
import {HoldDimLayer} from '../features/conversation/holdDim';
import {ThreadPanel} from '../features/conversation/ThreadPanel';
import {useLayerClose} from '../nav/EdgeSwipeBack';
import {
  MakeLandingContext,
  useLandOnMadeDm,
} from '../features/conversation/makeLanding';
import {useReplyDraft} from '../features/conversation/useReplyDraft';
import {threadsAreFollowable} from '@momo/core/features/timeline/threadFollow';
import {PinListPanel} from '../features/conversation/PinListPanel';
import {Timeline, type TimelineJump} from '../features/conversation/Timeline';
import {usePersonalAgentCall} from '../features/conversation/usePersonalAgentCall';
import {useFirstSend, type FirstSend} from '../features/conversation/useFirstSend';
import {useTimeline} from '../features/conversation/useTimeline';
import {useMarkRead} from '../features/inbox/useInbox';
import type {RecentSearch} from '../features/search/searchRecents';
import {dmClosureMode} from '../features/sidebar/dmVerdicts';
import type {ChannelRowTarget, DmLeaveHeld,} from '../features/sidebar/channelRowActions';
import {muteFor, useChannelRowActions} from '../features/sidebar/useChannelRowActions';
import {visitFlushReason} from '../features/readState/advertise';
import {useAppForeground, useViewingBeat,} from '../features/readState/useViewingBeat';
import {useReportViewedConversation} from '../push/viewedConversation';
import {
  foldVisitBoundary,
  type VisitBoundary,
} from '../features/readState/visit';
import {
  useChannels,
  useDirectory,
  useReadStates,
  useRoleLabels,
} from '../features/workspace/queries';
import {mayActOnLiveness} from '@momo/core/features/agents/liveness';
import {dmPeerStatusDot} from '@momo/core/features/presence/statusDot';
import {useKeyboardHeight} from '../lib/useKeyboardHeight';
import {useNow} from '../lib/useNow';
import {useReduceMotionRef} from '../lib/useReduceMotion';
import {
  notificationTargetHeld,
  planNotificationLanding,
  type NotificationLanding,
} from '../push/tapArrival';
import type {ConversationAnchor, OpenLiveActivityRun} from '../nav/state';
import type {AgentRunProgress} from '@momo/core/lib/api';
import {useRealtime} from '../realtime/RealtimeProvider';
import {useAgentLivenessLookup} from '../features/agents/useAgentLiveness';
import {useAssistantStatus} from '../features/agents/useAssistantStatus';
import {ChannelAudienceContext} from '../features/conversation/appsTail';
import {useSession} from '../session/useSession';
import {useDmDeliveryHint} from '../features/conversation/useDmDeliveryHint';
import type {MemoryEvidenceLink} from '@momo/core/features/memory/model';
import {canOpenChannelAgentInvite} from '@momo/core/features/hostedAgents/quickAdd';
import {useMissedDigest} from '../features/memory/useMissedDigest';
import type {ChannelMemberAddTarget} from '../shell/ChannelMemberAddSheet';

const NO_RECENTS: readonly RecentSearch[] = [];
/** 비어 있는 영수증 표. 첫 값이자 채널이 바뀔 때 돌아가는 자리다. */
const NO_RECEIPTS: ReadonlyMap<string, ApprovalReceipt> = new Map();

// =============================================================================
// The conversation: read it, receive it, write into it.
//
// Replaces goal RN-C3's placeholder in full. The seam that file asked the next
// batch to keep — `channelId` plus an already-resolved `title` — is kept
// exactly: the title is still the caller's, resolved through the core's
// directory at the moment the row was tapped, so this header cannot flicker
// from a placeholder to a name when the roster refetches.
//
// ## The unread divider is frozen at open, the cursor is not
//
// `lastReadSeq` and `unreadCount` are captured ONCE, when the channel opens,
// and the divider is drawn from that snapshot for as long as the screen is up.
// The server cursor meanwhile advances as messages arrive, because they are on
// screen and P7 says the client reports a position while the server owns the
// count.
//
// Reading those two from the same live query would erase the divider a moment
// after it appeared — the person would see "새 메시지 12개" flash and vanish,
// which is worse than never drawing it: the one thing they wanted was the line
// showing where they had stopped.
//
// ## …and both are the COMPOSED values (ADR-0178 D3 / D6, #1964)
//
// "Where they had stopped" is no longer only the cursor. A person can mark a
// channel 「여기부터 안 읽음」 on the desktop, and the server keeps that mark
// beside the cursor instead of folding it into `unreadCount`. So the snapshot is
// taken through the core's single point — `unreadDividerCursorSeq` for where
// the line goes, `composedUnreadCount` for the number on it — and this file
// never does arithmetic on the mark itself.
//
// Freezing matters twice over now. The first cursor PUT of a visit carries
// `read_intent: "explicit_open"`, which is what finally lets the phone clear a
// mark (D4: opening the channel IS the clearing gesture). The server deletes it
// in that same transaction, so the next read-state poll comes back unmarked.
// A live read would take the divider down under the reader at that moment;
// the snapshot is what keeps it where it was for the rest of the visit.
//
// ## …but a mark that arrives after the freeze replaces it, and it is drawn
// ## before it is cleared (#1964 R1 H-1)
//
// The first version froze once and never looked again, and claimed that was the
// web's rule. It was half of it. The phone caches the read state for 30 seconds
// and does not refetch on focus, so a person resuming the app, or tapping a push
// in an open app, opened the room holding a projection older than the mark the
// desktop had just set. The mount refetch then brought the mark, the snapshot
// did not take it, and the explicit_open cleared it: a mark erased without ever
// being drawn, which is the bug ADR-0178 D6 names.
//
// Three rules now, stated in `features/readState/visit.ts`:
//   - freeze from what the phone holds at open (or the first row, if none);
//   - a live row that carries a mark replaces the boundary, whether this visit
//     set it or another device did (the web's `foldInVisitMark` direction; the
//     phone swaps the row's composed pair rather than the mark alone, and that
//     file says what that changes);
//   - a live row without one never erases it (the open's own clear).
// And one on the wire: the visit's first explicit_open waits for a read-state
// answer received DURING this visit, so the boundary it clears has been drawn
// from the server's present state (`freshBoundary`, below). The visit asks for
// that answer the moment it starts instead of waiting out the cache.
//
// ## Keyboard
//
// `ConversationLayout` does the avoiding, and it is a named component precisely
// so that `measure/` can render the tree that ships. `KeyboardAvoidingView` was
// tried first and measured wrong; the reasons, and why the movement is a
// native-driven transform rather than an animated padding, are recorded there
// and in `src/lib/useKeyboard.ts`. Measured rather than asserted: `measure/`
// reports the composer's bottom edge against the keyboard's top edge, and the
// travel between the two.
// =============================================================================

/**
 * 머리 부제 — 방이 **무엇인지** (시안 A `.a-hd .ttl span` 「6명 · 김인턴 참여 중」).
 *
 * 연결 상태는 여기 없다(DS2-4, owner 표: 연결 문제는 부제가 아니라 배너). 모르는
 * 것은 말하지 않는다: 멤버 목록이 안 왔으면 수를 짓지 않는다. DM 은 부제가 없다
 * (얼굴 + 이름 한 줄, #4016).
 *
 * 이 긴 문장은 이제 머리가 아니라 **정보 페이지**(#4319)의 것이다 — 머리 알약에는 짧은 멤버 수
 * (`channelMemberCountLabel`)만 서서 머리가 한 줄로 남는다.
 */
function channelMemberCountLabel(
  formatMessage: LocaleService['formatMessage'],channel: {memberIds?: string[]} | null,): string | undefined {
  const ids = channel?.memberIds;
  return ids && ids.length > 0 ? formatMessage('chat.conversation.memberCount', { count:ids.length}) : undefined;
}

export function conversationSubtitle(
  formatMessage: LocaleService['formatMessage'],
  channel: {kind: string; memberIds?: string[]} | null,
  peer: {kind: string} | null,
  directory: Parameters<typeof memberFor>[0],
): string | undefined {
  if (channel === null) return undefined;
  // DM 머리는 얼굴 + 이름 한 줄로 유지한다(#4016 — 두 줄 배치로 인한 답답함을 방지). 상대가 에이전트라는 말은
  // 얼굴 모양(둥근 사각)과 상태 점이 한다.
  if (channel.kind === 'dm') return undefined;
  const ids = channel.memberIds;
  if (!ids || ids.length === 0) return undefined;
  const agents = ids
    .map(id => memberFor(directory, id))
    .filter(found => found?.kind === 'agent');
  const count = channelMemberCountLabel(formatMessage,channel) as string;
  if (agents.length === 0) return count;
  const first = agents[0]!.displayName;
  return agents.length === 1
    ? formatMessage('chat.conversation.agentParticipation', {count,
        name:first,
      })
    : formatMessage('chat.conversation.agentsParticipation', {count,
        name:first,
        agentCount:agents.length - 1,
      });
}

/**
 * 읽음 커서를 몰아 보내는 지연, ms (goal RN-P2a).
 *
 * 사람이 알아채지 못할 만큼 짧고(채널을 열고 배지가 사라지기까지), 한 턴 동안
 * 쏟아지는 프레임을 한 번의 PUT + 한 번의 무효화로 접을 만큼은 길다.
 */
const NO_MEMBERS: readonly RosterMember[] = [];
const NO_MESSAGES: readonly Message[] = [];

const READ_CURSOR_COALESCE_MS = 600;

/**
 * 걸어 둔 발원 앵커의 수명, ms (#1193 리뷰 M2).
 *
 * 「대화로」를 누르고 목적지 방이 뜨기까지 넉넉한 시간이되, 사람이 그 행동을
 * 잊을 만큼 길지는 않다. 이 시한이 지나면 앵커는 조용히 사라지고, 나중에 그
 * 방에 들어가도 아무 일도 일어나지 않는다 — 몇 분 전에 누른 것의 결과가 지금
 * 튀어나오는 것은 사람에게 원인 없는 사건이다.
 */
const PENDING_ANCHOR_TTL_MS = 30_000;

/**
 * 덮인 대화 틀을 Android 화면 낭독(TalkBack)에서 빼는 속성 (#5544). iOS 짝은 `accessibilityElementsHidden` 이다 — 둘이 한 쌍인 것은
 * `ShellChrome` 의 `coveredProps` 와 같다. 덮이지 않았을 때는 아무것도 펼치지 않는다(기본값 `auto`).
 */
const HIDE_DESCENDANTS_ANDROID = {importantForAccessibility: 'no-hide-descendants',} as const;

/**
 * 한 방문 — 이 화면이 한 채널을 연 한 번 (#1964). 객체의 동일성으로 센다.
 * `cachedAt` 은 방문이 시작될 때 손에 든 읽음 상태가 언제 도착한 것이었는가다
 * (`dataUpdatedAt`, 없으면 0). 명시 열람의 문턱이 이 값과 견준다.
 */
interface Visit {
  channelId: string;
  cachedAt: number;
}

interface ConversationScreenProps {
  channelId: string;
  title: string;
  /**
   * A message this conversation was opened to show (a search result).
   *
   * Both halves travel, and the second one is why this is not just an id: if the
   * row is not on screen, `seq` is what turns "we could not find it" into a fact
   * rather than a guess. Below the oldest seq we hold, it is *older than what we
   * loaded* and we can say so; otherwise we only know we did not find it. Web
   * shipped this surface without it and a search result silently dropped people
   * at the bottom of a channel (B12 R2 High-3) — 모르면 모른다고 말한다.
   */
  anchor?: ConversationAnchor;
  /**
   * 알림 본문 탭이 가리킨 자리 (#2569). 답글이면 스레드를 열고 그 안에서,
   * 아니면 채널에서 그 메시지에 착지한다. `token` 이 바뀔 때마다 한 번이다.
   */
  notification?: NotificationLanding;
  /** Live Activity 탭으로 열릴 때 함께 여는 작업 기록 시트(#7524, LA-P2 AC3). */
  liveActivityRun?: OpenLiveActivityRun;
  onBack: () => void;
  /**
   * 다른 방을 연다 (이슈 1137).
   *
   * 이 화면이 이 프롭을 갖게 된 이유는 하나다: ADE 관제 목록의 카드가 **자기
   * 채널로 확대**되고, 그 목록은 워크스페이스 전역이라 도착지가 지금 열려 있는
   * 방이 아닐 수 있다. 셸의 `openConversation` 은 열려 있던 대화를 대체하므로
   * 뒤로가기는 여전히 한 겹이다(`navReducer`).
   */
  onOpenWorkItem?: (number: number) => void;
  onOpenConversation?: (channelId: string, title: string) => void;
  /** 셸이 대화 위에 연 시트가 있으면 코메토와 상태 낭독을 멈춘다. */
  groupDmEnabled?: boolean;
  shellCovered?: boolean;
  /**
   * 이 DM의 에이전트에게 「작업 맡기기」 시트를 연다 (#3588). 에이전트와 이 DM 채널이 정해진
   * 채로 열린다. 서버가 DM 채널의 `agent-runs`를 구조상 받아 주므로(채널 종류를 거르지
   * 않는다) 문은 서 있고, 호스티드 에이전트의 DM이 승인 전이면 409 문장으로 답한다.
   */
  onDelegateWork?: (prefill: {agentMemberId: string; channelId: string;}) => void;
  /**
   * 도우미의 「작업 요청 열기」 카드(`work.request.open`, #4972)를 누르면 「내 맥에 보내기」 시트를
   * **작업 요청 모드로, 글과 하네스를 미리 채워** 연다. 보내는 것은 사람이다. 셸이 시트를 쥐고 있어서
   * 없으면(시트를 열 곳이 없는 표면) 카드는 한 줄로만 선다 — 누르면 아무 일도 없는 단추를 세우지 않는다.
   */
  onAskMac?: (prefill: WorkRequestOpen) => void;
  /**
   * 내 개인 에이전트를 부른 호출이 맥에 닿으면 만들어진 세션의 N3 대화로 간다 (#3638).
   * 못 찾으면 작업 목록으로 간다. 둘 다 셸의 같은 액션이다.
   */
  onOpenWorkSession?: (sessionId: string) => void;
  onOpenWorkList?: () => void;
  /** 에이전트 프로필의 기존 상세 표면. 사람은 이 콜백을 쓰지 않는다. */
  onOpenAgent?: (agent: {
    memberId: string;
    displayName: string;
    handle: string;
  }) => void;
  /**
   * 자기 자신의 프로필 시트가 「설정 열기」로 부른다(#4319). 설정은 셸의 층이고 이 화면 **밑**에 그려지므로 셸이 이 대화를 걷으며 연다 —
   * 없으면 자기 프로필에 그 타일이 서지 않는다(측정 하네스처럼 셸이 아닌 곳에서 쓰는 호출자).
   */
  onOpenSettings?: () => void;
  /**
   * 대화 안 검색 결과의 「모든 대화에서 ›」가 부른다(#5384): 같은 검색어로 홈 검색 탭을 연다. 셸의 `openSearch` 라서 탭이 검색으로 옮겨 가고 이 대화는 걷힌다
   * (뒤로가기는 검색 탭에서 홈 탭으로 돌아가는 X 와 같은 길). 없으면(셸이 아닌 곳에서 쓰는 호출자) 문이 서지 않는다.
   */
  onOpenSearch?: (initialQuery: string) => void;
  /** 1:1 대화에서 나간 뒤(204) 그 한 줄 알림을 셸의 영수증 자리에 세운다(ADR-0177 증보 2026-11-14 D21). */
  onDmLeftReceipt?: (message: string) => void;
  /** 시안 I1-a · I1-b: 대화 정보 「멤버 추가」와 멘션 「에이전트 추가」가 같은 멤버 추가 시트를 연다. */
  onOpenMemberAdd?: (target: ChannelMemberAddTarget) => void;
}

/** 대화 화면은 1:1의 문(`roomDoor.tsx`) 안에 선다: 입력칸 · 스레드 · 글의 메뉴 · 허들이 한 답을 읽는다. */
export default function ConversationScreen(conversation: ConversationScreenProps): React.JSX.Element {
  return (
    <RoomDoorScope channelId={conversation.channelId}>
      <Conversation {...conversation} />
    </RoomDoorScope>
  );
}

function Conversation({
  channelId,
  title: openedTitle,
  anchor,
  notification,
  liveActivityRun,
  onBack,
  onOpenWorkItem,
  onOpenConversation,
  onOpenAgent,
  onDelegateWork,
  groupDmEnabled = false,
  shellCovered = false,
  onAskMac,
  onOpenWorkSession,
  onOpenWorkList,
  onOpenSettings,
  onOpenSearch,
  onDmLeftReceipt,
  onOpenMemberAdd,
}: ConversationScreenProps): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  // 머리의 ‹ 는 층을 닫는 공용 길을 탄다(#6150): 대화 층이 오른쪽으로 물러난 **뒤에** `onBack` 이 한 번 불린다. 셸 밖(하네스·시험)에서는 제 `onBack`.
  // 나간 대화를 걷는 길(`onMenuChannelLeft`)은 사람이 누른 뒤로가 아니라서 그대로 바로 걷는다.
  const backFromHeader = useLayerClose() ?? onBack;
  const [liveActivityLedger, setLiveActivityLedger] =
    useState<AgentRunProgress | null>(null);
  const seenLiveActivityRunTokenRef = useRef<number | null>(null);
  const closeLiveActivityLedger = useCallback(
    () => setLiveActivityLedger(null),
    [],
  );
  useEffect(() => {
    setLiveActivityLedger(null);
  }, [channelId]);
  useEffect(() => {
    if (!liveActivityRun) return;
    if (seenLiveActivityRunTokenRef.current === liveActivityRun.token) return;
    seenLiveActivityRunTokenRef.current = liveActivityRun.token;
    setLiveActivityLedger(liveActivityRun.progress);
  }, [liveActivityRun]);
  const {member, workspaceId} = useSession();
  // 소켓이 살아 있는가를 묻는 자리(`railLive`)는 `status` 를 읽는다. 사람에게 **말하는** 것(첫 1초 침묵 #4949 · 「연결 중」 ·
  // 끊김의 원인 · 「다시 연결됐어요」)은 코어 연결 상태 모델이 정하고 아래 `band` 로 온다(#5222).
  const {rail, status: railStatus, reconnect} = useRealtime();
  const {band, recovering} = useConnectionBand();
  // 연결 띠는 머리 아래에 뜨고 목록의 viewport·첫 여백을 바꾸지 않는다.
  // 날짜·안 읽음 필만 띠의 실제 높이만큼 더 내려간다(#4292).
  const [bannerInset, setBannerInset] = useState(0);
  const insets = useSafeAreaInsets();
  const [measuredHeaderHeight, setHeaderHeight] = useState<number>(CONV.headHeight,);
  useReportHeaderHeightValue(measuredHeaderHeight);
  const topBandClearance = useTopBandClearance();
  const headerInset = insets.top + measuredHeaderHeight;
  const onHeaderLayout = useCallback((event: LayoutChangeEvent) => {
    setHeaderHeight(event.nativeEvent.layout.height - insets.top);
  }, [insets.top],);
  // 떠 있는 날짜와 새 글 알약의 위끝: 머리 · 허들 띠 · 연결 띠 다음이다.
  const floatTop = headerInset + bannerInset + topBandClearance;
  const nowMs = useNow();

  const directoryQuery = useDirectory(workspaceId);
  const {directory, data: rosterMembers, refetch: refetchDirectory} = directoryQuery;
  const {groups, data: allChannels, refetch: refetchChannels} = useChannels(workspaceId);
  const readStates = useReadStates(workspaceId);
  const roleLabels = useRoleLabels(workspaceId);
  const markRead = useMarkRead();

  // 하한 아래 실시간 발행물(다시 보내기로 온 나가기 전 글과 그 반응·고정·카드·지움)을 그리지 않는다 - ADR-0177 증보 2026-11-14 D22 한계 3 의
  // 클라이언트 몫. 하한은 읽음 투영 행에서만 온다(코어 `higherHistoryFloor`).
  const historyFloor = higherHistoryFloor(
    unreadFor(readStates.byChannel, channelId)?.historyFromSeq,
    null,
  );
  const timeline = useTimeline(rail, workspaceId, channelId, member.id, historyFloor,);
  const door = useRoomDoor();
  const {noteNewest} = door;
  /**
   * 타임라인이 **이 방의** 첫 페이지를 들고 있다 (#2569).
   *
   * `timeline.status` 로는 모른다: 이 화면은 방을 옮길 때 다시 마운트되지 않고
   * `channelId` 만 갈아 끼우므로, 바뀐 첫 렌더의 `status` 는 앞 방의 'ready' 이고
   * `state` 에는 앞 방의 행이 있다. 다른 방으로 가는 두 착지 — 알림 탭(아래)과 ADE
   * 카드의 「대화로」 — 가 이 문을 함께 쓴다.
   */
  const timelineHoldsThisChannel =
    timeline.loadedChannelId !== null &&
    uuidEq(timeline.loadedChannelId, channelId);
  const lastSeq = timeline.state.newestSeq;
  useEffect(() => {
    if (timelineHoldsThisChannel) noteNewest(channelId, lastSeq);
  }, [timelineHoldsThisChannel, noteNewest, channelId, lastSeq]);
  // 누른 한 사람(#8126): 얼굴 카드 → 1:1 프로필 → 첫 글.
  const [person, setPerson] = useState<PersonView | null>(null);
  // 프로필 사진 크게 보기(#4319). 시트가 먼저 내려간 뒤 이 화면이 연다 — Modal 위에 Modal 을 쌓지 않는다(`phone-sheets.md` §1 규칙 2).
  const [avatarViewer, setAvatarViewer] = useState<ProfilePhoto | null>(null);
  const closeAvatarViewer = useCallback(() => setAvatarViewer(null), []);

  const formatMessage = useFormatMessage();
  const locale = useLocaleService();
  const showMemberProfile = useCallback((memberId: string, from?: FaceOrigin) => {
    haptics.event('profileOpened');
    setPerson({memberId, view: 'card', from});
  }, []);
  const closeMemberProfile = useCallback(() => setPerson(null), []);

  const channel = useMemo(
    () =>
      [...groups.channels, ...groups.dms].find(candidate =>
        uuidEq(candidate.id, channelId),
      ) ?? null,
    [groups, channelId],
  );

  // 이름은 목록과 명부의 지금 값이다 — 채널 이름을 바꾸면(#5835), 사람과 에이전트가 들고 나면(#8126) 열려 있는 대화의 머리가 바로 따라간다. 아직 모르는 동안에만
  // 연 순간의 이름이 선다.
  const rosterReady = rosterLoaded(directoryQuery);
  const label = useMemo(
    () => (channel === null || (channel.kind === 'dm' && !rosterReady) ? null : channelLabelParts(formatMessage, channel, directory, member.id)),
    [formatMessage, channel, directory, member.id, rosterReady],
  );
  const title = label === null || (channel?.kind !== 'dm' && !channel?.name) ? openedTitle : labelName(label);

  // 옛 응답의 1:1 + 에이전트는 기존 모습이다. 서버가 표시한 그룹은 만들기 스위치와 무관하다.
  const groupRoom = channel && isGroupDm(channel) && channel.isGroup === true ? channel : null;
  const calledName = groupRoom ? label?.group?.names ?? title : title;
  const groupCount = groupRoom && label?.group && showGroupCount(groupRoom, label.group.count)
    ? formatMessage('common.members.count', {count: label.group.count}) : undefined;
  const groupFaces = groupRoom ? groupDmFaces(groupRoom, directory, member.id).map(face => face.id) : undefined;
  const peer = useMemo(
    () => (channel ? dmPeer(channel, directory, member.id) : null),
    [channel, directory, member.id],
  );
  // 이 대화를 부르는 이름의 주인(#8126, ADR-0217 증보 4): 1:1 의 상대, 또는 에이전트들과 함께 쓰는 그 사람. 얼굴 · 점 · 프로필과 「○○ 님과의 대화」 같은 문장에 쓴다.
  // 무엇을 할 수 있는지(나가기 · 맡기기)는 `peer` 가 말한다.
  const counterpart = useMemo(
    () => (channel ? dmCounterpart(channel, directory, member.id) : null),
    [channel, directory, member.id],
  );
  const together = label?.agents ?? [];
  const headAgents = label && together.length ? {agents: together, spoken: labelSpoken(formatMessage, label, directory, groupRoom ? label.group?.names : undefined)} : undefined;
  // 스레드 머리의 장소. 거기에는 에이전트 단추가 없어서 채널의 수도 장소의 낭독이 말한다.
  const threadPlace =
    channel?.kind !== 'dm' ? `#${title}` : label === null || counterpart === null ? title : formatMessage('chat.thread.inDm', {name: title});
  const threadAgents = headAgents && label
    ? {
        ...headAgents,
        spoken: label.kind === 'channel'
          ? formatMessage('chat.thread.placeWithAgents', {place: threadPlace, count: together.length})
          : labelSpoken(formatMessage, label, directory, threadPlace),
      }
    : undefined;
  // 상대가 내 개인 에이전트인가(#8124). 홈 줄은 말하지 않고, 연 빈 대화가 「나만 부를 수 있어요」를 말한다.
  const peerOnlyMine = useMemo(
    () => peer !== null && personalAgentRows([peer], member.id).length > 0,
    [peer, member.id],
  );
  // 셋 이상 DM 의 참여자 사실(ADR-0217). `peer` 가 null 인 까닭이 「그룹」이라는 것을 빈 방 문구에 알린다 — 웹 ChatShell 과 같은 판정.
  const dmGroup = useMemo(
    () => (channel ? dmGroupFacts(channel, directory) : null),
    [channel, directory],
  );

  // DM 머리의 상대 상태 점 (#4016). 홈 DM 줄과 같은 core 판정(`dmPeerStatusDot`)이고 같은 쿼리 키
  // (`useAgentLiveness`)라 요청을 나눠 쓴다. 사람은 스스로 정한 상태가 먼저이고 그 밖에는 명부의 접속 여부(#4692), 모르면 점이 없다.
  const peerAgentId = peer?.kind === 'agent' ? peer.id : null;
  const dmSight = useMemo(() => peerAgentId === null ? undefined : createDmSight(), [peerAgentId]);
  const [workOpen, setWorkOpen] = useState(false);
  const peerState = useAssistantStatus(peerAgentId, channelId);
  const peerStatus = peerAgentId ? peerState : dmPeerStatusDot({
    formatMessage,
    member: counterpart,
    liveness: undefined,
    mayAct: mayActOnLiveness(memberFor(directory, member.id)?.role),
    nowMs: Date.now(),
  });

  const recipientKind = label === null ? 'place' : label.group && !channel?.name ? 'person' : labelRecipientKind(label);

  const dmAgent = useMemo(
    () => (channel ? dmAutoReplyAgent(channel, directory, member.id) : null),
    [channel, directory, member.id],
  );
  // 답이 대화에 바로 서는 두 사람과 에이전트의 대화인가(#8097). 웹과 같은 코어 함수다.
  const answersInTalk = useMemo(() => dmAgent === null && dmAnswersInTalk(channel, directory), [dmAgent, channel, directory]);
  // #3638 — 내 개인 에이전트를 부르는 글(`@별칭`·별칭 DM)은 코어 `callPersonalAgent`가 보낸다.
  const personalCall = usePersonalAgentCall({
    workspaceId,
    selfId: member.id,
    channel,
    directory,
    members: rosterMembers ?? NO_MEMBERS,
    sendPlain: (body, clientMsgId, flags) =>
      void timeline.send(body, undefined, undefined, clientMsgId, flags),
    ingest: timeline.ingest,
    onOpenWorkSession,
    onOpenWorkList,
  });
  // #2891 — the DM hint follows the server's delivery state for this DM.
  const dmHint = useDmDeliveryHint({workspaceId, channelId, directory, dmAgent,});

  // ---- 이 채널에서 지금 열려 있는 턴 (goal RN-T2) ---------------------------
  // **초 단위로 다시 그리지 않는다**(#4620). 예전에는 열린 턴이 있는 동안 1초 시계를 이 화면에 마운트했다(`useTickingNow`) — 「3초째」
  // 글자를 보이려는 것이었고, 그 글자가 줄 수를 뒤집어 입력창 위의 대화를 흔들었다(#4613). 레일의 글자에는 시간이 없다. 시간이
  // 사실을 바꾸는 순간은 셋뿐이라(`nextRailDeadlineMs`: 라이브 신호의 90초 만료 · 아무도 가져가지 않은 요청의 유예 마감 · 대기 승인의 기한)
  // 그 순간에 **한 번만** 다시 그린다. 그 밖의 변화는 스토어의 사실이 바뀌는 것이고 그때는 스토어가 이미 렌더를 일으킨다.
  //
  // 판정 시각(`evalNowMs`)은 **하나**다: 만료·유예·승인 기한을 가르는 모든 판정(`turns` · 레일)과 마감 계산이 같은 시각을 읽는다. 마감 계산이 더
  // 늦은 시각을 읽으면 방금 지난 마감이 「없음」으로 계산돼 타이머가 걸리지 않고, 낡은 판정이 다음 사건까지 남는다. 얼어붙은 시각은 만료를 영영
  // 못 찾으므로(`useTickingNow` 머리말) 사실이 바뀔 때마다(`signals`·승인 표·마감 신호) 새로 읽는다.
  //
  // 마감 시계는 **소켓이 끊겨도 건다**: 마감은 서버가 알려 준 사실(요청 시각·기한)과 신호의 나이에서 오는 것이지 소켓의 상태가 아니다. 끊긴 레일은
  // 신호가 낡아 가는 때이고(90초), 아래 메시지의 예외 줄은 소켓과 무관하게 유예 마감에 선다 — 레일만 멈춰 있으면 같은 run을 두 자리가 다르게 말한다.
  const signals = useAgentWorkingSignals();
  const railLive = railStatus === 'connected';
  const [clockTick, setClockTick] = useState(0);
  // 승인 원장이 레일보다 이긴다(#3738, 웹 `ComposerActivityRail` 과 같은 덮어쓰기). 서버는 승인에 걸린 run 을 DB 에서는
  // 승인 대기로 세우지만 레일 프레임으로는 알리지 않아서(중간 프레임은 늘 `running`) 레일만 보면 그 에이전트는 계속 「일하는
  // 중」이다. 사람을 기다리는 카드가 이 채널에 있으면 그 에이전트의 턴은 승인 대기이고, 자리표시(`turnPlaceholderKey`)와
  // 레일(`isRespondingLine`)이 둘 다 이 목록을 읽어서 「작업 중…」·「답하는 중」을 세우지 않는다(#5066, 검증 줄 H2).
  const {
    approvals: pendingApprovals,
    gates: approvalGates,
    waits: approvalWaitList,
    callRunIds: approvalCallRunIds,
    provided: approvalsProvided,
    readAtMs: approvalsReadAtMs,
  } = usePendingApprovals(channelId);
  const hiddenCallRunIds = useMemo(() => {
    const ids = new Set(approvalCallRunIds);
    for (const msg of timeline.state.messages) {
      const runId = agentCallRunId(msg);
      if (runId !== null) ids.add(runId);
    }
    return ids;
  }, [approvalCallRunIds, timeline.state.messages]);
  const [approvalReceipts, setApprovalReceipts] = useState<ReadonlyMap<string, ApprovalReceipt>>(NO_RECEIPTS);
  // 막 선 카드는 원장을 다시 읽기 전에도 기다림이다: 카드가 선 그 장에 맨 아래 줄이 걷히고 부른 글의 「승인 필요」가 선다(#8126, `approvalAsking.ts`).
  const freshAsks = useFreshAsks(channelId, timeline.state.messages, approvalsReadAtMs);
  const allWaits = useMemo(() => (freshAsks.length === 0 ? approvalWaitList : [...approvalWaitList, ...freshAsks]), [approvalWaitList, freshAsks]);
  const evalNowMs = useMemo(
    () => Date.now(),
    // `clockTick`: 마감이 지났다는 신호다 — 값은 읽지 않고 새로 읽게만 한다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [signals, channelId, allWaits, clockTick],
  );
  const asking = useAskingIds(approvalGates, freshAsks, approvalReceipts, evalNowMs);
  const turns = useMemo(
    () =>
      applyApprovalWaits(
        agentTurnsInChannel(signals, channelId, evalNowMs),
        channelId,
        allWaits,
        evalNowMs,
        {keepNewerRuns: peerAgentId !== null},
      ).filter(turn => turn.state !== 'awaiting_approval' || turn.runId === undefined || !hiddenCallRunIds.has(turn.runId.toLowerCase())),
    [signals, channelId, allWaits, evalNowMs, hiddenCallRunIds, peerAgentId],
  );
  const fireClock = useCallback(() => setClockTick(tick => tick + 1), []);
  useFireAt(nextRailDeadlineMs(turns, evalNowMs, undefined, allWaits), fireClock,);

  // 아직 아무도 받지 않은 부름이 있는 대화는 들어올 때와 남의 글이 새로 설 때 다시 읽는다(#8092): 끝났다는 글이 선 뒤에도 「부르는 중」이 남지 않게.
  const openCalls = turns.some(turn => turn.server?.phase === 'queued');
  const newestOther = timeline.state.messages.at(-1);
  const newestOtherId = newestOther && !uuidEq(newestOther.authorMemberId, member.id) ? newestOther.id : undefined;
  const openCallsRef = useRef(openCalls);
  openCallsRef.current = openCalls;
  useEffect(() => {
    if (openCallsRef.current) nudgeRunProgress(channelId);
  }, [channelId, newestOtherId]);

  // 짧은 답의 점 셋(#8565)은 목록에, 맡긴 일(#8092)은 입력창 위에 한 번만 선다.
  const docked = railLive && turns.some(turn => turn.server !== undefined && turn.state !== 'awaiting_approval');
  const workingKey = useComettoFinale(channelId, railLive && !dmSight && !docked ? turnPlaceholderKey(turns) : '', turns, directory);
  const writing = railLive && peerAgentId && !docked ? turns.find(turn => uuidEq(turn.memberId, peerAgentId)
    && turn.state === 'working' && turn.server?.leaseState !== 'stale') : undefined;
  const writerId = writing?.memberId;
  const writerRun = writing?.runId;
  const working = useMemo(
    () => writerId ? [{memberId: writerId, runId: writerRun}] : parseTurnPlaceholderKey(workingKey),
    [workingKey, writerId, writerRun],
  );
  const workBelow = useWorkBelow(channelId, dmAgent?.id ?? null, turns, railLive, timeline.state.messages.at(-1)?.seq ?? null);
  const openWork = useRef<OpenWork | null>(null);
  const onOpenWork = useCallback((memberId: string) => openWork.current?.(memberId), []);
  const workOpensAgents = dmAgent === null && !answersInTalk;

  // ---- 중단의 결과 한 문장 (goal RN-C1, 2R M2) -----------------------------
  // 영수증은 **어느 실행에 대한 말인지**를 들고 다닌다. 문장 자체도 에이전트를
  // 부르지만(`cancelReceipt`), 물러나는 조건도 그 실행에 묶여 있어야 한다.
  //
  // 처음 판은 `turns.length === 0`에서만 물러났다. 두 에이전트가 동시에 일하는
  // 대화에서 그것은 A에 대한 영수증이 B의 살아 있는 줄 아래 계속 앉아 있는다는
  // 뜻이고, 붙어 있는 곳이 곧 무엇에 대한 말인지가 된다.
  const [stopOutcome, setStopOutcome] = useState<{
    runId: string;
    memberId: string;
    outcome: CancelOutcome;
  } | null>(null);
  useEffect(() => setStopOutcome(null), [channelId]);

  // 물러나는 조건: **그 에이전트에게 다른 실행의 턴이 열렸을 때**.
  //
  // "그 run의 턴이 사라지면"이 아니다 — 성공한 중단에서는 그 소멸이 바로 성공의
  // 증거이고, 서버가 종료 프레임을 즉시 밀어 주므로 영수증은 읽히기도 전에
  // 깜빡이고 사라진다. 사람이 방금 요청한 확인을 지우는 것은 이 줄이 존재하는
  // 이유를 지우는 것이다.
  //
  // 오독의 원인은 소멸이 아니라 **다른 턴에 붙어 보이는 것**이므로, 그것을 정확히
  // 겨냥한다: 같은 에이전트에게 다른 실행이 열리면 이 문장은 그 새 실행에 대한
  // 말로 읽히기 시작하고, 그때 물러난다.
  const supersededByNewRun =
    stopOutcome !== null &&
    turns.some(
      turn =>
        uuidEq(turn.memberId, stopOutcome.memberId) &&
        turn.runId !== undefined &&
        !uuidEq(turn.runId, stopOutcome.runId),
    );
  useEffect(() => {
    if (supersededByNewRun) setStopOutcome(null);
  }, [supersededByNewRun]);

  // ---- the visit's unread boundary -----------------------------------------
  // Captured on the first render that has a read state for this channel. `null`
  // until then, which renders no divider rather than a divider at seq 0 — a line
  // claiming "you stopped here" at the top of the channel is a lie that costs the
  // reader a scroll.
  //
  // Both numbers come out of the core's D3 composition (see the header): the
  // row's own `lastReadSeq`/`unreadCount` are blind to a mark set elsewhere.
  // After the freeze, a live row that carries a mark replaces the boundary and a
  // row without one leaves it alone — the open's own `explicit_open` clears the
  // server mark, and this is the boundary that outlives that. The rules, and the
  // one way they differ from the web's, are in `features/readState/visit.ts`.
  const boundaryRef = useRef<VisitBoundary | null>(null);
  boundaryRef.current = foldVisitBoundary(
    boundaryRef.current,
    channelId,
    unreadFor(readStates.byChannel, channelId),
  );
  const boundary = boundaryRef.current;

  // ---- 팀 기억 요약 카드의 자격과 머리 seq (#3166) ----------------------------
  // 사람끼리의 DM은 서버가 기본으로 요약하지 않는다(ADR-0196 D9). 「아직 요약 전」이라고
  // 영영 말하게 되므로 아예 세우지 않는다. 에이전트와의 DM은 그 사람의 개인 공간이라 선다.
  const memoryEligible =
    channel !== null && (channel.kind !== 'dm' || dmAgent !== null);
  // 채널 머리: 서버 읽기 상태의 `latestSeq`와 화면에 든 최대 seq 중 큰 쪽. 워커가 여기까지
  // 따라왔는지로 「요약 전」과 「요약할 게 없음」을 가른다.
  const loadedHeadSeq = useMemo(
    () => timeline.state.messages.reduce((top, m) => Math.max(top, m.seq), 0),
    [timeline.state.messages],
  );
  const memoryHeadSeq = Math.max(
    loadedHeadSeq,
    unreadFor(readStates.byChannel, channelId)?.latestSeq ?? 0,
  );
  // 안 읽은 동안 요약 (#3166, plan.md §5 V1). 경계는 구분선과 같은 얼린 스냅샷이다. 새 글 알약이 함께 든다(`SummaryPill`, #8097).
  const missedDigest = useMissedDigest({
    workspaceId,
    channelId,
    sinceSeq: boundary?.lastReadSeq ?? 0,
    unreadCount: boundary?.unreadCount ?? 0,
    headSeq: memoryHeadSeq,
    eligible: boundary !== null && memoryEligible,
  });

  // ---- 방문, 그리고 그 방문의 명시 열람 (ADR-0178 D6, #1964) -----------------
  //
  // 방문 = 이 화면이 한 채널을 연 한 번. 채널 id 가 바뀔 때마다 **새 객체**다 —
  // 같은 방으로 돌아와도(A→B→A) 두 번째 A 는 새로 연 것이고, 그래서 id 가 아니라
  // 객체의 동일성으로 센다. 셸은 뒤로가기에서 이 화면을 언마운트하므로 사이드바에서
  // 같은 방을 다시 여는 것도 새 방문이다.
  //
  // 방문은 시작할 때 캐시가 언제 받은 것이었는지(`dataUpdatedAt`)를 함께 든다.
  // 아래 「이 방문 동안 받은 응답」 판정의 기준선이다.
  const visitRef = useRef<Visit | null>(null);
  if (visitRef.current === null || visitRef.current.channelId !== channelId) {
    visitRef.current = {channelId, cachedAt: readStates.dataUpdatedAt};
  }
  /** 명시 열람 광고가 **성공한** 방문. 실패하면 다음 광고가 다시 싣는다. */
  const explicitOpenVisitRef = useRef<Visit | null>(null);
  /**
   * 이 방문 동안 받은 읽음 상태 응답으로 경계를 그렸는가 (#1964 R1 H-1).
   *
   * 명시 열람은 서버에서 마크를 지운다. 그러니 그 광고는 **화면이 서버의 지금 마크를
   * 그린 뒤에만** 나가야 한다. 첫 판의 문턱은 「응답을 한 번이라도 받았다」
   * (`data !== undefined`)였고, 그것은 캐시도 「봤다」로 쳤다. 폰의 캐시는 30초까지
   * 신선하고 포커스로 재조회하지 않으므로, 앱을 되살려 방을 열면 데스크탑이 방금 건
   * 마크를 모르는 캐시로 명시 열람이 나갔다.
   *
   * 그래서 문턱은 **데이터가 이 방문이 시작된 뒤에 도착했는가**다. 이 렌더의 경계는
   * 같은 렌더의 데이터로 접혔으므로(위 `foldVisitBoundary`), 이 값이 참이 된 커밋에서
   * 구분선은 이미 화면에 있다. 광고는 그 커밋 뒤의 효과가 예약한다 — 먼저 그리고
   * 그다음 지운다. 응답이 늦거나 실패하면 background 로 커서만 보낸다. 마크는 산다.
   */
  const freshBoundary = readStates.dataUpdatedAt > visitRef.current.cachedAt;
  const freshBoundaryRef = useRef(freshBoundary);
  freshBoundaryRef.current = freshBoundary;
  /**
   * 그 응답을 **방문이 시작될 때 청한다.** 캐시가 30초보다 젊으면 react-query 는 마운트
   * 재조회를 하지 않는다. 기다리면 첫 광고는 background 로 나가고, 명시 열람은 그
   * 광고의 무효화 재조회를 거쳐 한 박자 늦게 나간다. 그 사이 방을 떠나면 마크는 지워지지
   * 않는다(안전하지만 사람이 다 읽은 방이 안 읽음으로 남는다).
   *
   * `cancelRefetch: false` 는 이미 날아가는 조회(오래된 캐시의 마운트 재조회, 콜드
   * 스타트의 첫 조회)를 **이어받는다.** 기본값 `true` 는 그것을 끊고 새로 보낸다.
   */
  const refetchReadStates = readStates.refetch;
  useEffect(() => {
    void refetchReadStates({cancelRefetch: false});
  }, [channelId, refetchReadStates]);

  // ---- advance the server cursor -------------------------------------------
  // Fire and forget: the badge is the server's projection, and a failed PUT
  // means it stays where it was — which is the safe direction. The server
  // clamps and never regresses, so a stale request landing late cannot pull
  // the cursor backwards.
  //
  // ## …but not once per message (goal RN-P2a / #997, 후보 ③)
  //
  // 이 효과는 `newestSeq` 가 바뀔 때마다 돈다 — 즉 **메시지가 도착할 때마다**.
  // 그리고 `markRead` 는 PUT 하나로 끝나지 않는다: `read-state` 와 워크스페이스의
  // 모든 `inbox-mentions` 질의를 무효화한다(`useInbox.ts`). 그 무효화는 언제나
  // 마운트돼 있는 사이드바·인박스·탭바까지 닿으므로, 에이전트가 답을 흘리는 동안
  // 프레임마다 요청 한 벌과 목록 재조정 한 벌이 따라붙는다. 화면을 여는 순간에는
  // 그것이 밀어넣기 애니메이션과 정확히 겹친다.
  //
  // 커서는 **위치 보고**이지 사건이 아니므로 몰아서 보내도 뜻이 상하지 않는다:
  // 서버가 클램프하고 뒤로 가지 않으므로 마지막 값 하나면 충분하다.
  //
  // ## 떠날 때는 버리지 않고 **지금 보낸다** (1R M1)
  //
  // 첫 판은 예약을 `clearTimeout` 으로 버렸고, 그것이 P7 위반이었다. 600ms 창
  // 안에 채널을 떠나면(빠른 A→B 전환, 뒤로가기) 그 채널의 커서가 통째로 사라져
  // 안 읽음 배지가 남는다 — 사람은 이미 읽었는데.
  //
  // 방향의 안전성은 위 문단이 이미 증명한다: 서버가 클램프하고 뒤로 가지 않으므로
  // **일찍 보내는 것은 언제나 안전**하다. 위험한 것은 안 보내는 쪽뿐이다.
  //
  // 그런데 "cleanup 에서 무조건 발사"는 코얼레싱을 통째로 되돌린다 — 이 효과는
  // `newestSeq` 가 오를 때마다 다시 도므로, 그 cleanup 도 메시지마다 돈다. 그래서
  // 두 경우를 갈라야 한다:
  //
  //   **밀려남**(같은 채널에서 더 큰 seq 가 왔다) → 버린다. 곧 도착할 더 큰 값이
  //     이 값을 포함하므로 잃는 것이 없다. 코얼레싱은 여기서 산다.
  //   **떠남**(채널이 바뀌었다 / 화면이 사라졌다) → 지금 보낸다. 다음 기회가
  //     없을지도 모르는 유일한 경우다.
  //
  // 그 구분은 **의존성 배열**로 표현된다: 예약 효과는 `newestSeq` 에도 매이고,
  // 비우는 효과는 `channelId` 에만 매인다. React 는 한 커밋에서 모든 cleanup 을
  // 먼저 돌리므로, 채널이 바뀌는 순간 ref 에는 아직 **떠나는 채널**의 값이 있다.
  //
  // ## 그리고 방문의 첫 광고는 명시 열람이다 (ADR-0178 D6, #1964)
  //
  // 보류된 값은 **어느 방문의 것인지**를 함께 든다. 떠나는 채널의 값이 cleanup 에서
  // 나갈 때도 그 채널의 방문으로 판정돼야 하기 때문이다 — 600ms 안에 떠난 방도
  // 사람이 연 방이다. 판정 자체는 `visitFlushReason` 한 곳이 한다.
  const cursorRef = useRef<{
    channelId: string;
    seq: number;
    visit: Visit;
  } | null>(null);
  const markReadRef = useRef(markRead);
  useEffect(() => {
    markReadRef.current = markRead;
  }, [markRead]);

  const flushReadCursor = useCallback(() => {
    const pending = cursorRef.current;
    if (pending === null) return;
    // 먼저 비운다: 이 값은 한 번만 보내면 되고, 떠나기와 타이머가 같은 값을 두 번
    // 보내는 것은 무효화 폭풍을 그만큼 두 번 부르는 일이다.
    cursorRef.current = null;
    const reason = visitFlushReason({
      explicitOpenSent: explicitOpenVisitRef.current === pending.visit,
      freshBoundary: freshBoundaryRef.current,
    });
    void markReadRef.current(pending.channelId, pending.seq, reason).then(
      () => {
        // 성공한 뒤에만 적는다. 실패한 명시 열람을 「보냈다」로 치면 이 방문은
        // 끝내 마크를 못 지우고, 사람이 다 읽은 방이 계속 안 읽음으로 남는다.
        if (reason === 'channel_open') {
          explicitOpenVisitRef.current = pending.visit;
        }
      },
      () => {
        /* the cursor stays put; the next flush (or the next open) tries again */
      },
    );
  }, []);

  const newestSeq = timeline.state.newestSeq;
  // 접힌 대화가 서 있는 동안 온 글은 화면에 없다(#8126). 펼치거나 검색을 끝내면 이 값이 풀리며 아래 효과가 한 번 더 돈다.
  const [readHeld, setReadHeld] = useState(false);
  useEffect(() => {
    if (newestSeq === null) {
      // 채널이 막 바뀌어 타임라인이 아직 비었다. 떠나는 효과가 이미 옛 채널의
      // 값을 보냈으므로, 여기 남은 것이 있다면 그것은 **새 채널 id 에 옛 seq** 를
      // 붙인 한 프레임짜리 유령이다.
      cursorRef.current = null;
      return;
    }
    if (readHeld) return;
    const visit = visitRef.current;
    if (visit === null) return;
    cursorRef.current = {channelId, seq: newestSeq, visit};
    const timer = setTimeout(flushReadCursor, READ_CURSOR_COALESCE_MS);
    return () => clearTimeout(timer);
    // `freshBoundary` 가 여기 있는 이유: 이 방문의 응답보다 먼저 나간 광고는
    // background 였다(위 `freshBoundary` 주석). 응답이 도착해 경계가 그려진 커밋
    // 뒤에 이 효과가 한 번 더 돌아 같은 seq 를 다시 예약하고, 그 광고가 이 방문의
    // 명시 열람이 된다. 서버가 클램프하므로 같은 값을 두 번 보내는 것은 무해하다.
  }, [channelId, newestSeq, freshBoundary, readHeld, flushReadCursor]);

  useEffect(() => () => flushReadCursor(), [channelId, flushReadCursor]);

  // ## 세 번째 갈래: **앱이 앞에서 사라진다** (goal RN-B4e / #1011)
  //
  // #997(PR #1003)의 알려진 잔여다. 위의 두 갈래는 **React 가 도는 동안**에만
  // 성립한다 — 밀려남도 떠남도 커밋과 cleanup 이 있어야 일어나는 일이고, 홈 버튼을
  // 누르거나 앱 스위처로 넘어가는 것은 이 트리에 아무 커밋도 일으키지 않는다.
  // 예약된 `setTimeout` 은 iOS 가 앱을 재우는 순간 함께 멈추고, 마지막 600ms 창의
  // 커서는 그대로 남는다. 사람은 읽었는데 배지는 남아 있다.
  //
  // 방향의 안전성은 위 문단이 이미 증명해 두었다: 서버가 클램프하고 뒤로 가지
  // 않으므로 **일찍 보내는 것은 언제나 안전**하고, 위험한 것은 안 보내는 쪽뿐이다.
  //
  // `active` 가 아닌 **모든** 전이에서 보낸다 — `background` 뿐 아니라 `inactive`
  // 도. iOS 는 알림 센터를 내리거나 전화가 오는 것 같은 짧은 방해에서 `inactive`
  // 만 주고 곧 `active` 로 돌아오지만, 앱을 정말 재울 때도 `inactive` 를 먼저
  // 주고 그 다음에야 `background` 를 준다. 둘을 구별하려 들면 「어느 쪽인지 알게
  // 되는 시점」이 이미 늦은 뒤다. 잘못 보낸 쪽의 대가는 왕복 하나이고, 안 보낸
  // 쪽의 대가는 잘못된 배지다.
  //
  // 그리고 대부분의 전이에서는 **아무 일도 일어나지 않는다**: `flushReadCursor` 는
  // 보류 중인 값이 없으면 즉시 돌아오고, 보류는 마지막 메시지로부터 600ms 안에만
  // 존재한다. 이 구독이 요청을 만드는 것은 정확히 그 창 안에서 앱이 사라질 때뿐이다.
  useEffect(() => {
    const subscription = AppState.addEventListener(
      'change',
      (next: AppStateStatus) => {
        if (next === 'active') return;
        flushReadCursor();
      },
    );
    return () => subscription.remove();
  }, [flushReadCursor]);

  // 「보고 있음」 존재 신호 (ADR-0204 증보 3, #4063): 앞에 있는 동안만 15초 주기.
  useViewingBeat(workspaceId, channelId);

  // ---- 「작성 중」 (ADR-0149) ------------------------------------------------
  //
  // 수신: 기존 레일에 채널 하나를 더 건다. **보이는 채널만** — 사이드바의 모든
  // 방을 구독하면 읽지도 않을 프레임이 방 수 × 타이피스트 수만큼 들어오고, 그것은
  // 폰에서 배터리다. 이 화면이 살아 있는 동안만, 이 채널만.
  //
  // 레일이 끊기거나 채널을 옮기면 **명부를 비운다.** 남은 신호는 6초 뒤에 어차피
  // 만료되지만 그 6초가 거짓말이다 — 끊긴 동안 그 사람이 아직 치고 있는지 우리는
  // 모르고, 다른 방의 「작성 중」은 이 방에 대해 아무 말도 아니다. 이 화면이
  // 명부의 유일한 공급자이므로(구독은 보이는 채널 하나뿐) 통째로 비우는 것이 곧
  // 이 채널을 비우는 것이다.
  useEffect(() => {
    if (!rail || !railLive) {
      resetTyping();
      return undefined;
    }
    const detach = rail.subscribeTyping(workspaceId, channelId, {
      onTyping: markTyping,
    });
    return () => {
      detach();
      resetTyping();
    };
  }, [rail, railLive, workspaceId, channelId]);

  // 「작성 중」 줄의 만료는 `TypingLiveBar` 가 제 1초 시계로 훑는다(#5756). 이 화면의 `nowMs` 는
  // 분 눈금이라 줄 만료를 맡기면 다음 분 눈금까지 줄이 서 있고, 1초로 돌리면 대화 전체가 다시 그려진다.

  // 송신: 타이머 없이 키스트로크에 매단다. 자세한 이유는 `useTypingSender` 머리말.
  const onTyping = useTypingSender(workspaceId, channelId, railLive);

  // ---- the action surface ---------------------------------------------------
  const [threadRequest, setThread] = useState<{
    root: Message | Pick<Message, 'id'>;
    pencilClientMsgId?: string;
  } | null>(null);
  const thread = threadRequest?.root ?? null;
  // 열린 스레드를 **보고 있는가**(스레드 화면이 떠 있고 앱이 앞이다): 채널 목록의 그 루트 요약 줄은 남의 새 답글에도 안 읽은
  // 수를 0으로 읽는다. 스레드 화면이 읽음 신호를 보내는 조건(`ThreadPanel`)과 같은 앱 앞 판정이다(#5032). 스레드가 열려 있을
  // 때만 구독한다 — 열려 있지 않으면 이 화면은 앱 앞뒤 전환에 다시 그려지지 않는다.
  const appForeground = useAppForeground(thread !== null);
  // 앞에 떠 있는 동안 온 푸시가 「지금 보는 대화」를 읽는 자리 (#4310). 방과, 열려 있는 스레드가
  // 있으면 그 루트를 올린다 — 알림 처리기(`push/foregroundPresentation.ts`)가 같은 방·같은
  // 스레드의 알림만 숨기려면 둘 다 필요하다.
  useReportViewedConversation(workspaceId, channelId, thread?.id ?? null);
  /**
   * 알림이 연 스레드 안에서 착지할 답글 (#2569). 사람이 스레드를 직접 열거나
   * 닫으면 비운다 — 그때는 알림이 가리킨 자리로 끌려갈 이유가 없다.
   */
  const [threadLanding, setThreadLanding] = useState<{
    messageId: string;
    token: number;
  } | null>(null);
  /**
   * 알림 착지가 무엇에 내려앉았는지의 한 문장 (#2569). `inThread` 면 스레드 판 **안**에
   * 선다(#2584 리뷰 N-2) — 채널 쪽 자리는 스레드 판이 덮는다. 그래서 스레드를 닫거나
   * 다른 스레드를 열면 그 문장도 함께 물러난다: 그 스레드에 대한 말이었기 때문이다.
   */
  const [notificationNotice, setNotificationNotice] = useState<{
    text: string;
    inThread: boolean;
  } | null>(null);
  const hint = useLongPressHint();
  const newestAtMs = Math.max((timeline.state.messages.at(-1)?.createdAtMs ?? 0) - timeline.serverOffsetMs, timeline.pending.at(-1)?.createdAtMs ?? 0);

  // ---- ADE 관제 (이슈 1137, ADR-0154 D2) ------------------------------------
  //
  // 요약 줄은 헤더 아래에, 목록은 이 화면을 덮는 층에. 자리와 형식의 근거는 각
  // 컴포넌트의 머리말에 있다.
  //
  // 채널이 바뀌면 닫는다. 이 화면은 `channelId` 프롭만 갈아 끼우고 언마운트되지
  // 않으므로(셸이 위치로 렌더한다), 카드를 눌러 다른 방으로 간 다음 목록이 그대로
  // 떠 있으면 사람은 자기가 이동했다는 사실을 못 본다. 이 화면의 다른 per-channel
  // 초기화들(`quote`·`jumpTarget`·`stopOutcome`)과 같은 자리, 같은 이유다.
  const [adeOpen, setAdeOpen] = useState(false);
  useEffect(() => setAdeOpen(false), [channelId]);
  const closeAde = useCallback(() => setAdeOpen(false), []);
  const openAde = useCallback(() => setAdeOpen(true), []);

  // 고정 목록 (이슈 #1112). 작업 목록과 같은 자리, 같은 이유로 채널이 바뀌면
  // 닫힌다 — 이 화면은 `channelId` 만 갈아 끼우므로, 남겨 두면 A 채널의 고정
  // 목록이 B 채널 위에 떠 있게 된다.
  const [pinsOpen, setPinsOpen] = useState(false);
  useEffect(() => setPinsOpen(false), [channelId]);

  // AI 계정 카드 (#2945 GC-4, brief §3.2·Q1). **메시지가 아니다**: 이 기기·이 채널
  // 화면에만 있고 서버에 아무것도 보내지 않는다. 채널당 한 장이고 닫기·채널 이동·
  // 앱 재시작에 사라진다. 방 id를 함께 들고 지금 방과 같을 때만 그리므로, 방을
  // 옮긴 첫 프레임에도 앞 방의 카드가 보이지 않는다(효과로 지우면 한 프레임 늦다).
  const [aiCard, setAiCard] = useState<{
    channelId: string;
    line: AiConnectLine | null;
  } | null>(null);
  useEffect(() => setAiCard(null), [channelId]);
  const closeAiCard = useCallback(() => setAiCard(null), []);
  // 입력창의 키 붙여넣기 안내가 선 동안 카드를 접는다(design-review #2945 R3-B1).
  const [composerKeyBlocked, setComposerKeyBlocked] = useState(false);
  const onSlashCommand = useCallback(
    (command: Command, args: LocalCardArgs) => {
      // 코어 레지스트리의 `run`을 그대로 부른다 — 슬래시·⌘K·제안 카드가 한 경로를
      // 탄다(brief §3.1). 폰에서 명령이 닿는 바깥은 「카드를 연다」 하나다: 이
      // 컴포저는 언제나 채널 안에 있으므로 자리는 늘 있고, 설정 폴백(`navigate`)은
      // 불리지 않는다. 폰에는 웹 주소 체계가 없으므로 그 셋은 아무것도 하지 않는다.
      const ctx: CommandContext = {
        navigate: () => {},
        openCreateChannel: () => {},
        openAgentProfile: () => {},
        session: {memberId: member.id},
        workspaceId,
        openLocalCard: (card, cardArgs) => {
          if (card !== 'ai.connect') return false;
          setAiCard({channelId, line: cardArgs.line ?? null});
          // 카드를 읽을 자리를 연다. 자판이 올라와 있으면 카드가 대화를 다 덮는다.
          Keyboard.dismiss();
          return true;
        },
      };
      command.run(ctx, args);
    },
    [channelId, member.id, workspaceId],
  );
  // 앱 결과가 이 채널에서 읽히는 사람 수(ADR-0113 증보 2 E10, #3950). 에이전트는 읽는 사람이
  // 아니라서 센 사람만 센다. DM 이거나 멤버 목록을 모르면 null — 수를 짐작해 말하지 않는다.
  const channelAudience = useMemo(() => {
    if (channel === null || channel.kind === 'dm') {
      return null;
    }
    const humans = (channel.memberIds ?? []).filter(id => {
      const found = memberFor(directory, id);
      return found?.kind === 'human' && found.status === 'active';
    }).length;
    return humans > 0 ? humans : null;
  }, [channel, directory]);
  const closePins = useCallback(() => setPinsOpen(false), []);
  const openPins = useCallback(() => setPinsOpen(true), []);
  // 헤더의 낱말이 개수를 말한다. 0이면 「고정한 메시지」이고 숫자를 말하지
  // 않는다 — 「고정 0개」는 아무것도 알리지 않으면서 헤더의 폭만 가져간다.
  const pinCount = Object.keys(timeline.pins).length;
  // 그리고 **셀 자격이 있을 때만** 센다 (#1146 M2): 목록을 못 불러온 채로
  // 「고정 3개」라고 적으면, 목록 안에서 고친 거짓말이 헤더로 옮겨 갈 뿐이다.

  // ---- 머리 ⋮ 시트 (#4319) -----------------------------------------------------
  //
  // 옛 ⋮ 는 시스템 액션 시트(제목 + 「취소」 + 항목)였다. 이제는 누른 ⋮ 에서 자라는 메뉴(`ConversationMoreMenu`, #8126)다 — 대화 정보(문이 생기면) ·
  // 고정한 메시지 · 작업 맡기기, 알림 끄기, 대화 닫기(DM) / 채널 나가기(채널).
  //
  // 알림 · 닫기 · 나가기는 사이드바 행 시트(#4229)와 **같은 훅**이 실행한다(다시 짓지 않는다): 낱말과 「내밀지 말지」는 코어 표가, 서버 왕복은
  // 훅이 맡는다. 시트의 열림도 그 훅의 `active` 다 — 알림이 성공하면 훅이 시트를 걷고 낭독하고, 실패하면 시트가 열린 채 그 자리에서 이유를
  // 말한다(`failed` 가 `active` 를 다시 세운다). 자체 열림 상태를 따로 두면 「성공하면 닫힌다」를 효과로 다시 알아내야 한다.
  const channelIdRef = useRef(channelId);
  channelIdRef.current = channelId;
  const onMenuChannelLeft = useCallback(
    (leftChannelId: string) => {
      // 열려 있던 대화를 걷는다(DM 을 닫았거나 채널을 나갔다). 요청이 도는 사이 셸이 다른 대화로 바꿔 놨으면 건드리지 않는다 — 셸의
      // `channelLeft` 와 같은 규칙(지금 열린 채널일 때만 걷는다). 그냥 뒤로가기를 부르면 새로 열린 대화를 걷게 된다.
      if (uuidEq(leftChannelId, channelIdRef.current)) onBack();
    },
    [onBack],
  );
  const rowActions = useChannelRowActions(
    workspaceId,
    member.id,
    onMenuChannelLeft,
    onDmLeftReceipt,
  );
  const {
    open: openRowActions,
    close: closeMenu,
    run: runRowAction,
    isPending: isRowActionPending,
  } = rowActions;
  // 채널이 바뀌면 열린 시트를 걷는다 — 고정 목록(`pinsOpen`)과 같은 이유다: 이 화면은 `channelId` 만 갈아 끼우므로 앞 방의 시트가 이 방 위에 남는다.
  useEffect(() => closeMenu(), [channelId, closeMenu]);

  // ---- 대화·채널 정보 페이지 (#4319) ------------------------------------------------
  //
  // 머리 가운데 알약과 ⋮ 시트의 「정보」 행이 같은 페이지를 연다. 고정 목록(`pinsOpen`)처럼 이 화면의 지역 상태이고 채널이 바뀌면 닫힌다.
  //
  // 페이지의 알림·복사·닫기·나가기는 같은 훅의 **둘째 인스턴스**가 실행한다 — 첫째(`rowActions`)의 `active` 가 ⋮ 시트의 열림이라, 정보 페이지의 복사
  // 영수증·알림 실패·나가기 확인이 같은 인스턴스를 쓰면 ⋮ 시트가 페이지 위에 뜬다(`flashCopied`·`failed`·`run(leave)` 가 모두 `active` 를 세운다). 둘째는
  // `active` 를 그리는 데 쓰지 않으므로 그럴 일이 없고, 훅이 영수증 뒤 `close()` 를 불러도 페이지는 안 사라진다(페이지의 열림은 `infoOpen` 이다).
  const infoActions = useChannelRowActions(
    workspaceId,
    member.id,
    onMenuChannelLeft,
    onDmLeftReceipt,
  );
  const {
    close: closeInfoActions,
    run: runInfoAction,
    isPending: isInfoActionPending,
  } = infoActions;
  const [infoOpen, setInfoOpen] = useState(false);
  const [nameMenu, setNameMenu] = useState(false);
  const [picking, setPicking] = useState(false);
  const canStartGroup = groupDmEnabled && !!onOpenConversation && channel?.archivedAtMs === undefined;
  useEffect(() => {
    if (!canStartGroup) {
      setPicking(false);
      setNameMenu(false);
    }
  }, [canStartGroup]);
  const addPeople = () => {
    setNameMenu(false);
    setPicking(true);
  };
  const openInfo = useCallback(() => {
    // 머리 알약은 모달이 아니라서(⋮ 시트와 달리 iOS 가 자판을 접어 주지 않는다) 자판이 올라온 채 누르면 페이지 위로 자판이 남는다 — 먼저 접는다.
    Keyboard.dismiss();
    setNameMenu(false);
    if (channel?.kind === 'dm' && !groupDmEnabled && !groupRoom) haptics.event('profileOpened');
    setInfoOpen(true);
  }, [channel?.kind, groupDmEnabled, groupRoom]);
  const openName = canStartGroup && peer ? () => {
    Keyboard.dismiss();
    setNameMenu(true);
  } : openInfo;
  // 페이지를 걷으면 훅의 상태(복사 영수증·실패 문장·나가기 확인)도 비운다 — 다시 열었을 때 지난 영수증이 남아 있지 않게.
  const closeInfo = useCallback(() => {
    setInfoOpen(false);
    closeInfoActions();
  }, [closeInfoActions]);
  useEffect(() => {
    setPicking(false);
    setNameMenu(false);
    closeInfo();
  }, [channelId, closeInfo]);
  // 앞 방에서 누른 사람의 카드 · 프로필도 이 방 위에 남지 않는다.
  useEffect(() => closeMemberProfile(), [channelId, closeMemberProfile]);

  // 대화의 「사진 · 동영상」 페이지(#7678). 보관된 대화나 꺼진 서버에서는 문 두 곳을 모두 숨긴다.
  const mediaSurfaceEnabled = useChannelMediaSurfaceEnabled(workspaceId);
  const mediaAvailable = canOfferChannelMedia(channel, mediaSurfaceEnabled);
  const [mediaOpen, setMediaOpen] = useState(false);
  const openMedia = useCallback(() => {
    Keyboard.dismiss();
    setMediaOpen(true);
  }, []);
  const closeMedia = useCallback(() => {
    setMediaOpen(false);
  }, []);
  useEffect(() => {
    setMediaOpen(false);
  }, [channelId]);
  useEffect(() => {
    if (!mediaAvailable) setMediaOpen(false);
  }, [mediaAvailable]);

  const readPhase = readProjectionPhase(readStates);
  const closureMode = dmClosureMode(readStates.data);
  const selfRole = memberFor(directory, member.id)?.role;
  // 이 채널의 **지금** 읽음 투영 행이다. 방문 때 얼려 둔 구분선 기준(`boundary`)이 아니다 — 닫기 판정은 서버가 지금 말하는 안 읽음을 본다.
  const liveReadState = unreadFor(readStates.byChannel, channelId);
  // 「대화 나가기」를 내미는가(D21): 투영 키 + 경로 접기(모듈 상태라 렌더마다 다시 읽는다 - 실패 답이 서는 렌더에서 항목이 같이 빠진다).
  const leaveMode = dmLeaveMode({workspaceId, rows: readStates.data});
  const formatMenuMessage = useFormatMessage();
  // 확인 단계가 설 때 한 번 읽는다(D16 `seenSeq` 의 관측 쪽 · 스레드 초안을 찾을 메시지 id). 이 방의 첫 쪽을 아직 안 들었으면 비어 있다.
  const timelineRef = useRef(timeline);
  timelineRef.current = timeline;
  const heldInConversation = useCallback((): DmLeaveHeld => {
    const current = timelineRef.current;
    if (!uuidEq(current.loadedChannelId ?? undefined, channelIdRef.current)) {
      return {maxSeq: null, messageIds: []};
    }
    return {
      maxSeq: current.state.newestSeq,
      messageIds: current.state.messages.map(message => message.id),
    };
  }, []);
  const menuTarget = useMemo<ChannelRowTarget>(
    () => ({
      // 채널 목록이 오기 전에도 ⋮ 는 열린다(고정 목록은 채널 없이 열린다). 훅은 id 만 읽고, 알림·닫기·나가기 행은 채널을 알 때만 선다(`menuItems`).
      channel: channel ?? {id: channelId, kind: 'public', topic: ''},
      title,
      muted: channel?.muted ?? false,
      mutedUntilMs: channel?.mutedUntilMs,
      selfRole,
      readState: liveReadState,
      // 「목록에서 숨기기」: 코어 `dmCloseOffered` 한 함수(웹 호버 X · 사이드바 행 시트와 같다) + 서버가 닫기를 싣는 동안만 + 닫을 때 적을 투영 행이
      // 있을 때만(메시지가 한 번도 없는 DM 에는 행이 없어 훅이 아무 일도 하지 않는다 — 눌러도 반응 없는 행을 내밀지 않는다).
      closeOffered:
        channel?.kind === 'dm' &&
        closureMode === 'server' &&
        liveReadState !== null &&
        dmCloseOffered({
          phase: readPhase,
          unreadCount: composedUnreadCount(liveReadState),
          mentionCount: liveReadState.mentionCount,
          starredOrSectioned: false,
        }),
      // 「대화 나가기」: 코어 `dmLeaveOffered` 한 함수(사이드바 행 시트·웹 머리 메뉴와 같다). 채널 목록을 모르면 서지 않는다.
      leaveOffered:
        channel !== null &&
        dmLeaveOffered({
          mode: leaveMode,
          phase: readPhase,
          channel,
          directory,
          selfMemberId: member.id,
        }),
      held: heldInConversation,
    }),
    [
      channel,
      channelId,
      title,
      selfRole,
      liveReadState,
      closureMode,
      readPhase,
      leaveMode,
      directory,
      member.id,
      heldInConversation,
    ],
  );
  const menuItems = useMemo(
    () => channel === null ? [] : conversationMenuActionItems(menuTarget, formatMenuMessage, rowActions.copied),
    [channel, menuTarget, formatMenuMessage, rowActions.copied],
  );
  const infoItems = useMemo(
    () =>
      channel === null
        ? []
        : conversationInfoActionItems(menuTarget, infoActions.copied, formatMenuMessage,),
    [channel, menuTarget, infoActions.copied, formatMenuMessage],
  );
  const runInfo = useCallback(
    (key: ChannelActionKey) => {
      // 같은 행동이 도는 중이면 다시 보내지 않는다(⋮ 시트와 같은 규칙).
      if (isInfoActionPending(key)) return;
      runInfoAction(menuTarget, key);
    },
    [isInfoActionPending, runInfoAction, menuTarget],
  );
  // ⋮ 를 **누르는** 손짓이다 — 행을 길게 눌러 여는 진동(`medium`)이 아니라 + 메뉴처럼 가벼운 한 번(`light`).
  const [menuOrigin, setMenuOrigin] = useState<MenuOrigin | null>(null);
  const openMenu = useCallback(
    (event?: GestureResponderEvent) => {
      // 메뉴는 누른 ⋮ 에서 자란다(#8126). 재기는 바로 답한다 — 답하지 않으면 메뉴만 선다.
      setMenuOrigin(null);
      (event?.currentTarget as View | undefined)?.measureInWindow?.((x, y, width, height) => {
        if (height > 0) setMenuOrigin(headerMenuOrigin({x, y, width, height}, formatMenuMessage));
      });
      openRowActions(menuTarget, 'tap');
    },
    [openRowActions, menuTarget, formatMenuMessage],
  );
  const runMenuAction = useCallback(
    (key: ChannelActionKey, choice?: QuietChoice) => {
      // 같은 행동이 도는 중이면 다시 보내지 않는다 — 두 번 누른 「목록에서 숨기기」가 요청과 뒤로가기를 두 번 내지 않게.
      if (isRowActionPending(key)) return;
      runRowAction(menuTarget, key, undefined, muteFor(choice));
    },
    [isRowActionPending, runRowAction, menuTarget],
  );
  // 일대일 DM의 상대가 활성 에이전트일 때만 — 그룹 DM·사람 DM에는 맡길 대상이 없다.
  const delegateWork =
    dmAgent !== null && onDelegateWork !== undefined
      ? () => onDelegateWork({agentMemberId: dmAgent.id, channelId})
      : undefined;
  const headerSubtitle = useMemo(
    () => conversationSubtitle(formatMessage,channel, peer, directory),
    [channel, peer, directory, formatMessage],
  );

  // ---- 걸어 둔 인용 (ADR-0148) ----------------------------------------------
  //
  // `thread` 와 같은 자리에 산다: 둘 다 「이 표면이 지금 무엇을 가리키고 있나」이고,
  // 둘 다 채널을 옮기면 뜻을 잃는다. 컴포저 **안**에 두지 않는 이유는 컴포저가
  // 마운트/언마운트되기 때문이다 — 스레드를 열었다 닫는 사이에 걸어 둔 인용이
  // 사라지면 사람은 자기가 무엇을 눌렀는지 의심하게 된다.
  const [quote, setQuote] = useState<QuoteDraft | null>(null);
  useEffect(() => setQuote(null), [channelId]);
  const composerInputRef = useRef<TextInput | null>(null);
  // 대화 안 검색이 열려 있는 동안 사람이 글쓰기를 시작하면(인용·답글 대상을 걸면) 검색을 끝낸다(#5364): 컴포저가 숨어 있어서 그대로 두면 자판만 뜨고 입력칸이 안 보인다.
  // 검색 훅은 아래에서 만들어지므로 닫는 문을 ref 로 받는다(`jumpTargetRef` 와 같은 거울).
  const endSearchForWriting = useRef<() => void>(() => {});
  const focusComposer = useCallback(() => {
    composerInputRef.current?.focus();
    endSearchForWriting.current();
  }, []);

  const messages = timeline.state.messages;
  const membershipRevision = dmMembershipRevision(messages);
  const refetchRoom = useCallback(() => Promise.all([refetchChannels(), refetchDirectory()]), [refetchChannels, refetchDirectory]);
  useEffect(() => {
    if (membershipRevision === '') return;
    void refetchRoom();
  }, [membershipRevision, refetchRoom]);

  // ---- 함께 있는 에이전트 (#8126, ADR-0217 증보 3) ---------------------------------
  const roomMessages = timelineHoldsThisChannel ? messages : NO_MESSAGES;
  const agentCalls = useDmAgentCalls({workspaceId, channel, directory, selfMemberId: member.id, messages: roomMessages, onJoined: refetchRoom});
  const agentAnswers = useDmAnswerSwitch({workspaceId, channelId, enabled: channel?.kind === 'dm' && together.length > 0, revision: membershipRevision});
  const evictAgent = useCallback(
    async (agentId: string) => {
      await removeDmAgent(workspaceId, channelId, agentId);
      await refetchRoom();
    },
    [workspaceId, channelId, refetchRoom],
  );
  const [agentsPanel, setAgentsPanel] = useState<{pill: MenuOrigin['anchor'] | null} | null>(null);
  const openAgents = useCallback((pill: MenuOrigin['anchor'] | null) => setAgentsPanel({pill}), []);
  const closeAgents = useCallback(() => setAgentsPanel(null), []);
  // 방을 옮기거나 마지막 에이전트가 나가면 판도 없다. 다시 들어왔을 때 저절로 서지 않는다.
  const noneTogether = together.length === 0;
  useEffect(() => closeAgents(), [channelId, noneTogether, closeAgents]);
  // 이름 옆의 ＋는 에이전트가 없고 더할 수 있는 대화와 채널에서 바로 고르는 목록을 편다. 설 자리는 코어가 정한다.
  const [adding, setAdding] = useState<{head: MenuOrigin['anchor'] | null} | null>(null);
  const addAgentRef = useRef<View>(null);
  const openAdding = useCallback((head: MenuOrigin['anchor'] | null) => setAdding({head}), []);
  const closeAdding = useCallback(() => {
    setAdding(null);
    const node = addAgentRef.current === null ? null : findNodeHandle(addAgentRef.current);
    if (node !== null) AccessibilityInfo.setAccessibilityFocus(node);
  }, []);
  useEffect(() => setAdding(null), [channelId]);
  const canAddAgent = useMemo(
    // 막힌 1:1에서는 서버가 부르기를 늘 거절한다(ADR-0241). 더하는 문을 세우지 않는다.
    () => (channel?.kind === 'dm' ? !door.locked && canAddDmAgent(agentCalls.picks) : canAddChannelAgent(channelAgents(channel, directory, member.id))),
    [channel, directory, member.id, agentCalls.picks, door.locked],
  );

  // ---- 걸어 둔 답글 대상 (#4869) ---------------------------------------------
  //
  // 오른쪽→왼쪽 밀기와 행동 시트의 「답글 달기」가 **같은 길**(`startReply`)로 대상을 건다. 보내면 스레드(`rootId`)에 달리고
  // 이 화면에 머문다 — 스레드 화면(`openThread`)은 열리지 않는다. 인용과는 함께 걸 수 없어(스레드 쓰기 길에 `replyToId` 가
  // 없다) 대상이 걸리면 인용을 떼고(아래 `onReplyStarted`), 인용이 걸리면 대상을 뗀다(`onQuoteMessage`).
  const onReplyStarted = useCallback(() => {
    setQuote(null);
    // 답글을 건 사람의 다음 동작도 100% 글쓰기다 — 인용과 같다.
    focusComposer();
  }, [focusComposer]);
  const {replyTarget, startReply, cancelReply, restoreReply, sendReply: sendReplyDraft,} =
    useReplyDraft({
      channelId,
      messages,
      myMemberId: member.id,
      sendThreadReply: timeline.sendReply,
      onStarted: onReplyStarted,
    });

  // 걸어 둔 원본이 지워졌다. 서버는 받아 주지만(같은 채널이면 묘비도 유효한
  // 대상이다) 그렇게 보낸 글은 태어날 때부터 「삭제된 메시지」를 가리킨다. 조용히
  // 떼는 것이 맞다 — 걸어 둔 사람은 그 삭제를 이미 화면에서 봤다.
  useEffect(() => {
    if (quote === null) return;
    const lookup = (messageId: string) =>
      messages.find(message => uuidEq(message.id, messageId));
    if (!quoteDraftStillValid(quote, lookup)) setQuote(null);
  }, [quote, messages]);

  const onQuoteMessage = useCallback((message: Message) => {
    setQuote(quoteDraftFor(formatMenuMessage, message));
    // 한 입력칸에는 한 가지 머리말이다: 인용을 걸면 걸려 있던 답글 대상은 떨어진다(#4869).
    cancelReply();
    // 인용을 건 사람의 다음 동작은 100% 글쓰기다. 캐럿을 옮겨 주지 않으면 줄은
    // 떴는데 손은 아직 타임라인에 있다.
    focusComposer();
  }, [cancelReply, focusComposer, formatMenuMessage],);
  const onCancelQuote = useCallback(() => setQuote(null), []);

  // ---- 인용이 가리키는 줄로 이동 --------------------------------------------
  //
  // 토큰을 함께 올리는 이유: 같은 인용을 두 번 누르는 것은 **두 번의 요청**이고,
  // id 만 내려보내면 두 번째 누름에는 아무 일도 일어나지 않는다.
  const [jumpTarget, setJumpTarget] = useState<TimelineJump | null>(null);
  const jumpTargetRef = useRef<typeof jumpTarget>(null);
  jumpTargetRef.current = jumpTarget;
  // `NoticeBlock` 은 제목과 설명을 나눠 받는다 — 한 덩이 문장보다 이쪽이 낫다:
  // 첫 줄이 **무슨 일인지**, 둘째 줄이 **무엇을 하면 되는지**다.
  const [jumpMissed, setJumpMissed] = useState<{
    headline: string;
    detail: string;
  } | null>(null);
  /**
   * 지금 걸린 점프가 **무엇을 찾고 있는가** (#1193).
   *
   * 고지의 주어를 고른다. 상태가 아니라 ref 인 이유는 이 값이 화면을 그리지
   * 않기 때문이다 — 읽는 것은 `onJumpMissed` 한 곳뿐이고, 상태로 두면 그
   * 콜백의 동일성이 바뀌어 `Timeline` 의 `renderItem` 을 타고 목록 전체가 다시
   * 그려진다(이 화면이 `quoteRef` 에서 이미 고른 모양이다).
   */
  const jumpSubjectRef = useRef<JumpSubject>('quote');

  /**
   * 빈손으로 돌아온 점프가 **무엇을 기다리는가** (#1209 리뷰 High).
   *
   * 첫 판은 이 감시를 검색 진입에만 달았다. 그래서 같은 상자가 넷에게 같은 말을
   * 하는데 — 「위로 올려 이전 대화를 더 불러오세요」 — 그 말이 약속하는 결말은
   * **하나에서만** 일어났다. 고정·인용에서는 사람이 시킨 대로 위로 올려 그 줄이
   * 화면에 도착해도 아무 일이 없었고, 상자는 그 자리에 서서 이미 거짓이 된
   * 문장을 계속 말했다. 그 화면에서 거짓인 문장을 없애려고 시작한 배치가
   * 새 거짓 문장을 셋 만든 셈이다.
   *
   * 그래서 감시는 **주어의 성질이 아니라 점프의 성질**이다. 「무엇을 눌렀는가」가
   * 아니라 「목적지가 지금 목록에 있는가」만 본다 — 네 갈래가 이미 같은 기계를
   * 타고 있었으므로 붙일 자리도 하나다.
   *
   * 무장은 **놓친 순간**에만 일어난다(`onJumpMissed`). 놓쳤다는 것은 `Timeline`
   * 이 `items` 에서 그 줄도, 그것을 대신해 선 접힌 행도 못 찾았다는 뜻이고,
   * `items` 는 `messages` 에서 파생되므로 그 순간 목적지는 `messages` 에도 없다.
   * 즉 무장 시점의 답은 언제나 「없다」이고, 그래서 도착은 **변화**로만 온다.
   */
  const [awaitingJump, setAwaitingJump] = useState<{
    messageId: string;
    seq: number | null;
  } | null>(null);
  /**
   * 한 번의 기다림은 **한 번만** 다시 쏜다.
   *
   * 두 번째 발이 또 빈손이면(위 논증이 닫지 못하는 경로가 언젠가 생긴다면)
   * 무장 → 도착 → 발사 → 무장이 스스로를 물어 렌더 루프가 된다. 새 요청이
   * 들어오면(`requestJump`) 이 기억은 지워지므로, 막는 것은 **같은 기다림 안의**
   * 반복뿐이다.
   */
  const refiredRef = useRef<string | null>(null);

  // ---- 불러온 범위 밖의 목적지는 그 자리까지 거슬러 읽는다 (#5383) --------------------------------
  //
  // 점프가 빈손으로 돌아오면(`onJumpMissed`) 목적지 `seq` 를 아는 경우에 한해 「위로 올려 이전 대화를 더 불러오세요」를 사람에게
  // 시키는 대신 화면이 그 일을 한다: `timeline.seekOlder` 가 `before` 쪽 넘김을 목적지 seq 에 닿을 때까지 이어 읽고, 합친 뒤
  // 같은 문으로 **한 번 더** 쏜다. 읽는 동안은 입력창 위 한 줄(`JumpSeekLine`)이 「찾는 중 · 취소」를, 실패하면 「다시 시도 · 닫기」를 말한다.
  // 그 줄이 곧 이 기다림의 컨트롤이다 - 보이지 않는 의도는 두지 않는다(`cancelJump` 머리말과 같은 규율).
  //
  // 한 번의 이동은 **한 번만** 읽는다(`seekTriedRef`). 읽고 다시 쐈는데도 없으면(상한·채널의 처음·목록에 그려지지 않는 줄) 아래의
  // 사실 진술 고지로 간다 - 새 요청(`requestJump`)이 들어오면 이 기억은 지워진다. 상한(쪽 수·거리)과 그 이유는 `jumpSeek.ts`.
  const [seek, setSeek] = useState<{
    messageId: string;
    seq: number;
    failed: boolean;
  } | null>(null);
  /** 읽기마다 하나 오르는 번호. 접거나(`cancelSeek`) 새 요청이 오면 오르고, 늦게 온 답은 번호가 달라 버려진다. */
  const seekRunRef = useRef(0);
  /** 이 요청(`requestJump` 한 번)은 이미 위로 읽어 보았다. */
  const seekTriedRef = useRef(false);
  /** 이 요청의 읽기가 채널 처음까지 닿았다(목적지 미발견). */
  const seekHitStartRef = useRef(false);
  /** 읽기를 접는다 - 이미 나간 쪽 요청의 답은 번호가 달라 버려지고, 아직 안 읽은 쪽은 읽지 않는다. */
  const cancelSeek = useCallback(() => {
    seekRunRef.current += 1;
    setSeek(null);
  }, []);
  // 화면이 사라지면 읽기도 끝난다 - 늦게 온 답이 없는 화면에 상태를 쓰지 않는다.
  useEffect(
    () => () => {
      seekRunRef.current += 1;
    },
    [],
  );

  // 방을 옮기면 앞선 방의 점프도, 그 방에서 기다리던 줄도 이 화면의 사실이 아니다.
  //
  // **아래의 세션 앵커 효과보다 먼저** 선언돼 있는 것이 load-bearing 이다: 같은
  // 커밋에서 둘 다 돌면 순서는 선언 순서이고, 반대로 두면 이 초기화가 방금 건
  // 점프를 지운다(#1193 이 그 자리에 이미 적어 둔 계약).
  useEffect(() => {
    setJumpTarget(null);
    setJumpMissed(null);
    setAwaitingJump(null);
    refiredRef.current = null;
    cancelSeek();
    seekTriedRef.current = false;
    seekHitStartRef.current = false;
  }, [channelId, cancelSeek]);

  /**
   * 점프 한 번을 건다 — **네 갈래가 전부 이 문을 통과한다** (#1209 리뷰 High).
   *
   * 토큰을 올리는 이유: 같은 곳을 두 번 가리키는 것은 **두 번의 요청**이고, id 만
   * 내려보내면 두 번째 누름에 아무 일도 일어나지 않는다(웹이 `?msg=` 에서 만난
   * 그 벽과 같은 것이고, 그쪽도 같은 답을 든다).
   *
   * 새 요청은 앞선 기다림을 **접는다**: 사람이 다른 곳을 가리켰으면 앞의 목적지는
   * 더 이상 그가 원하는 곳이 아니다.
   */
  const requestJump = useCallback(
    // `found` 는 대화 안 찾기에서 고른 결과로 가는 이동이다(#8126). 홈 검색에서 들어온 이동도 `subject` 는 'search' 지만 고리가 서지 않으므로 싣지 않는다.
    (subject: JumpSubject, messageId: string, seq: number | null, found?: {landing: TimelineJump['landing']}) => {
      jumpSubjectRef.current = subject;
      restoringRef.current = false;
      setJumpMissed(null);
      setAwaitingJump(null);
      refiredRef.current = null;
      // 새 요청은 앞선 읽기를 접고, 이 요청이 위로 읽어 볼 기회를 새로 준다(#5383).
      cancelSeek();
      seekTriedRef.current = false;
      seekHitStartRef.current = false;
      setJumpTarget(current => ({
        messageId,
        seq,
        token: (current?.token ?? 0) + 1,
        ...(found === undefined ? {sought: subject === 'search' || subject === 'notification'} : {search: true, landing: found.landing}),
      }));
    },
    [cancelSeek],
  );

  const onJumpToQuoted = useCallback(
    (message: Message) => {
      const targetId = message.replyToId;
      if (targetId === undefined) return;
      // 서버가 인용에 원본의 seq 를 실어 준다. 라이브 프레임으로 온 인용에는
      // 없으므로 `null` 이고, 그때는 「모르겠다」라고 말하게 된다.
      requestJump('quote', targetId, message.replyTo?.seq ?? null);
    },
    [requestJump],
  );

  // 점프가 **성공하면** 고지는 스스로 물러나고, 대화 안 검색 점프면 선택 번호를 확정한다(#6028).
  const convSearchConfirmJumpRef = useRef<(messageId: string) => void>(() => {});
  const convSearchFailJumpRef = useRef<(messageId: string | null) => void>(() => {});
  /** 지금 걸린 이동이 검색 전 자리로 되돌리는 것인가(#8126). 결과로 가는 이동이 아니므로 고지도 선택도 없다. */
  const restoringRef = useRef(false);
  const convSearchRestoredRef = useRef<() => void>(() => {});
  const finishRestore = useCallback((): boolean => {
    if (!restoringRef.current) return false;
    restoringRef.current = false;
    setJumpTarget(null);
    convSearchRestoredRef.current();
    return true;
  }, []);
  const clearJumpNotice = useCallback(() => {
    setJumpMissed(null);
    if (finishRestore()) return;
    const landedId = jumpTargetRef.current?.messageId;
    if (jumpSubjectRef.current === 'search' && landedId !== undefined) {
      convSearchConfirmJumpRef.current(landedId);
    }
  }, [finishRestore]);

  /**
   * 사람이 상자를 물렸다 — 그러면 **뒤에 걸린 의도도 함께 접는다** (#1209 리뷰 Medium).
   *
   * 이 커밋이 이 고지에 처음으로 「기다렸다가 데려간다」를 달았고, 그 순간
   * 「닫기」의 뜻이 하나 늘었다. 닫기만 하고 기다림을 남기면, 상자를 물리고 자기
   * 이유로 옛 대화를 읽으러 올라간 사람을 그 줄이 도착하는 순간 읽던 자리에서
   * **끌어간다** — 사람이 방금 물린 바로 그 의도의 결과로.
   *
   * 세션 앵커가 30초 시계를 단 것과 같은 규율이되 **수단이 다르다**. 그쪽의
   * 대기는 화면에 아무 자국도 남기지 않으므로(방이 열릴 때까지 보이지 않는다)
   * 사람이 취소할 길이 없고, 그래서 시계가 필요했다. 이쪽의 대기는 **상자 그
   * 자체**다 — 서 있는 동안 화면에 보이고, 그것을 닫는 것이 곧 취소다. 보이지
   * 않는 의도에는 시계를, 보이는 의도에는 컨트롤을 준다.
   */
  const cancelJump = useCallback(() => {
    setJumpMissed(null);
    setAwaitingJump(null);
  }, []);

  // ---- 대화 안 검색 (#5364 · #6028 · #8126) --------------------------------------
  //
  // 머리의 돋보기 → 머리가 찾는 칸으로 바뀌고, 좁히기 알약(사람 · 날짜)이 컴포저 자리에 선다. 조건이 서면 대화가 접혀 찾은 말풍선만 남고, 하나를 누르면
  // 그 자리에서 앞뒤가 펼쳐지며 넘기기 알약(4 / 11)이 선다. 언제 접고 펼치는지는 `useSearchUnfold`, 움직임은 `searchSpread` 가 맡는다.
  const timelineWindowedRef = useRef(timeline.windowState !== null);
  timelineWindowedRef.current = timeline.windowState !== null;
  const liveMessagesRef = useRef(timeline.state.messages);
  liveMessagesRef.current = timeline.state.messages;
  const shownMessagesRef = useRef(timeline.windowState?.messages ?? timeline.state.messages);
  shownMessagesRef.current = timeline.windowState?.messages ?? timeline.state.messages;
  const exitWindowRef = useRef(timeline.exitWindow);
  exitWindowRef.current = timeline.exitWindow;
  const searchLandingRef = useRef<SearchUnfold['landingFor']>(() => undefined);
  const onSearchJump = useCallback(
    (hit: {messageId: string; seq: number}) => {
      const landing = searchLandingRef.current(hit.messageId);
      // 오래된 검색 결과 주변 창을 보다가 라이브 타임라인에 이미 있는 결과로 돌아갈 때는 창을 닫고 바로 앉힌다.
      if (
        timelineWindowedRef.current &&
        liveMessagesRef.current.some(msg => uuidEq(msg.id, hit.messageId))
      ) {
        exitWindowRef.current();
      }
      requestJump('search', hit.messageId, hit.seq, {landing});
    },
    [requestJump],
  );
  const cancelSearchJump = useCallback(() => {
    if (jumpSubjectRef.current !== 'search') return;
    cancelSeek();
    setJumpMissed(null);
    setAwaitingJump(null);
  }, [cancelSeek]);
  const networkOnline = useOnline();
  const convSearch = useConversationSearch({
    workspaceId,
    memberId: member.id,
    channelId,
    messages: timeline.state.messages,
    oldestSeq: timeline.state.oldestSeq,
    reachedStart: timeline.reachedStart,
    nowMs,
    online: networkOnline,
    onJump: onSearchJump,
    onCancelJump: cancelSearchJump,
  });
  const convSearchActiveRef = useRef(convSearch.active);
  convSearchActiveRef.current = convSearch.active;
  convSearchConfirmJumpRef.current = convSearch.confirmJump;
  convSearchFailJumpRef.current = convSearch.failJump;
  convSearchRestoredRef.current = convSearch.restored;
  useEffect(() => setReadHeld(convSearch.view === 'list'), [convSearch.view]);
  const restoreSearchPlace = useCallback((place: SearchPlace) => {
    const holds = (held: readonly Message[]) => place !== 'end' && held.some(message => uuidEq(message.id, place.messageId));
    const inWindow = timelineWindowedRef.current && holds(shownMessagesRef.current);
    if (timelineWindowedRef.current && !inWindow) exitWindowRef.current();
    const known = inWindow || holds(liveMessagesRef.current);
    cancelSeek();
    setJumpMissed(null);
    setAwaitingJump(null);
    restoringRef.current = true;
    setJumpTarget(current => ({
      messageId: known && place !== 'end' ? place.messageId : '',
      seq: null,
      token: (current?.token ?? 0) + 1,
      landing: known && place !== 'end' ? {top: place.top} : 'end',
    }));
  }, [cancelSeek]);
  const searchSpread = useSpreadSwap(useReduceMotionRef());
  const keyboardHeight = useKeyboardHeight();
  const unfold = useSearchUnfold({
    search: convSearch,
    spread: searchSpread,
    conversationKey: channelId,
    lift: keyboardHeight === 0 ? 0 : keyboardPaneLift(keyboardHeight, insets.bottom),
    topInset: headerInset + topBandClearance,
    onRestore: restoreSearchPlace,
  });
  searchLandingRef.current = unfold.landingFor;
  const [searchSheet, setSearchSheet] = useState<'person' | 'date' | null>(null);
  useEffect(() => {
    if (!convSearch.active) setSearchSheet(null);
  }, [convSearch.active, channelId]);
  const searchPersonIds = useMemo(
    () =>
      conversationMemberIds(
        channel?.memberIds,
        member.id,
        timeline.state.messages.map(msg => msg.authorMemberId),
      ),
    [channel?.memberIds, timeline.state.messages, member.id],
  );
  const searchAuthorLabel = useMemo(() => {
    if (convSearch.authorMemberId === null) return null;
    if (uuidEq(convSearch.authorMemberId, member.id)) {
      return formatMessage('mobile.convSearch.authorSelf');
    }
    return memberNameParts(
      directory,
      convSearch.authorMemberId,
      formatMessage(missingMemberLabelKey(directory)),
    ).name;
  }, [convSearch.authorMemberId, member.id, directory, formatMessage]);
  const searchDateLabel = useMemo(() => {
    const filter = convSearch.dateFilter;
    if (filter === null) return null;
    if (filter.kind === 'preset') {
      return formatMessage(datePresetLabelKey(filter.preset));
    }
    if (filter.kind === 'day') {
      return locale.formatDate(dateFilterToEpochMs(filter.day), {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      });
    }
    const startText = locale.formatDate(dateFilterToEpochMs(filter.start), {
      month: 'short',
      day: 'numeric',
    });
    const endText = locale.formatDate(dateFilterToEpochMs(filter.end), {
      month: 'short',
      day: 'numeric',
    });
    return `${startText} ~ ${endText}`;
  }, [convSearch.dateFilter, formatMessage, locale]);
  const searchPeople = useMemo(
    () =>
      searchPersonIds.map(memberId => {
        const isSelf = uuidEq(memberId, member.id);
        return {
          memberId,
          isSelf,
          name: isSelf
            ? formatMessage('mobile.convSearch.authorSelf')
            : memberNameParts(directory, memberId, formatMessage(missingMemberLabelKey(directory))).name,
        };
      }),
    [searchPersonIds, member.id, directory, formatMessage],
  );
  // 펼친 대화의 표시(#5384 · #6028 · #8126): 결과마다 찾은 글자가 칠해지고 지금 보는 하나에 고리가 선다.
  const {view: searchView, currentId: searchCurrentId, settledQuery: searchTerm, authorMemberId: searchAuthor, dateFilter: searchDate} = convSearch;
  const searchHighlight = useMemo(
    () =>
      searchView !== 'hit'
        ? null
        : {
            query: searchTerm,
            currentId: searchCurrentId,
            shows: foundIn({query: searchTerm, authorMemberId: searchAuthor, date: searchDate, nowMs: Date.now()}),
          },
    [searchView, searchCurrentId, searchTerm, searchAuthor, searchDate],
  );
  endSearchForWriting.current = () => {
    if (!convSearch.active) return;
    convSearch.close();
    // 컴포저가 돌아온 **다음 프레임**에 캐럿을 옮긴다 — 걸 때의 `focus()` 는 숨어 있던 입력칸이라 닿지 않았다.
    requestAnimationFrame(() => composerInputRef.current?.focus());
  };

  /**
   * 고정 목록에서 원본으로 (이슈 #1112).
   *
   * `onJumpToQuoted` 와 **같은 기계**를 탄다. 고정 목록은 자기 항법을 만들지
   * 않는다 — 못 찾았을 때의 문장도 이미 저 아래(`jump-missed`)에 있고, 두
   * 번째를 그리면 같은 사실을 두 군데서 말하게 된다. 다만 그 문장의 **주어**는
   * 자기 것이다(#1196, 아래).
   *
   * `seq` 는 **항상** 있다: 서버의 고정 목록 항목이 메시지의 seq 를 나른다(인용
   * 라이브 프레임과 달리). 그래서 못 찾았을 때 「더 위에 있다」를 추측이 아니라
   * 사실로 말할 수 있다.
   */
  const onJumpToPinned = useCallback(
    (messageId: string, seq: number) => {
      // 고정을 누른 사람은 인용을 누른 적이 없다 (#1196). #1193 이 주어 갈래를 열고
      // 이 호출만 옛 기본값에 남겨 두어, 고정 목록에서 못 찾은 점프가 「인용한
      // 원본을 이 화면에서 찾지 못했습니다」라고 말했다 — 그 화면에서 거짓인 문장을
      // 없애려고 만든 바로 그 갈래에서.
      requestJump('pin', messageId, seq);
    },
    [requestJump],
  );

  /**
   * 요약 카드·「기억 n개 참고」 시트의 근거 → 그 메시지 (#3166).
   *
   * 여섯 번째 호출자이고 **같은 기계**를 탄다. 근거는 채널의 seq를 나르므로 못 찾았을
   * 때 「더 위쪽에 있다」를 단정한다. 스레드가 열려 있으면 그 판이 채널을 덮고 있으니
   * 판을 접고 채널에서 찾는다(스레드 안 답글이면 판 자신이 먼저 잡는다: `ThreadPanel`).
   */
  const openMemoryEvidence = useCallback(
    (link: MemoryEvidenceLink) => {
      setThread(null);
      setThreadLanding(null);
      requestJump('memory', link.messageId, link.seq);
    },
    [requestJump],
  );

  // ---- ADE 카드의 「대화로」 (#1193) -----------------------------------------
  //
  // 세 번째 호출자이고, **같은 기계**를 탄다(위 둘과 같은 규율). 다른 점은 하나
  // 뿐이다: 목적지가 다른 방일 수 있다. 서랍 목록은 워크스페이스 전역이라
  // 「대화로」의 절반은 지금 열려 있지 않은 방으로 간다.
  //
  // 그래서 앵커를 **한 박자 들고 있는다**. 방을 여는 것은 셸의 일이고(이 화면은
  // `channelId` 프롭만 갈아 끼운다), 새 방의 타임라인이 도착하기 전에 점프를
  // 걸면 목록이 비어 있어 그 즉시 「찾지 못했습니다」가 뜬다 — 사실은 아직
  // 오는 중인데.
  //
  // 채널이 바뀔 때 도는 초기화(`setJumpTarget(null)`)보다 **뒤에** 선언돼 있는
  // 것이 load-bearing 이다: 같은 커밋에서 둘 다 돌면 순서는 선언 순서이고,
  // 반대로 두면 초기화가 방금 건 점프를 지운다.
  // **어느 방의 앵커인지 함께 든다** (리뷰 M2). 1차 판은 id 하나만 들고 「타임라인이
  // 준비되면 쏜다」였다. 목적지 방이 끝내 준비되지 않고(오프라인·조회 실패) 사람이
  // 다른 방을 열면 그 방에서 발사돼 「이 작업을 시작한 메시지를 이 화면에서 찾지
  // 못했습니다」를 띄운다 — 그 방이 한 번도 들고 있던 적 없는 메시지에 대해서.
  // 이 배치가 없애려고 나온 바로 그 종류의 거짓 문장이다.
  //
  // 그리고 **늙는다.** 방이 영영 안 열리면 앵커는 조용히 사라져야 한다: 몇 분 뒤
  // 우연히 그 방에 들어갔을 때 튀어나오는 점프는 사람이 방금 한 행동의 결과가 아니다.
  const [pendingAnchor, setPendingAnchor] = useState<{
    channelId: string;
    messageId: string;
    /** 못 찾았을 때 고지가 누구의 낱말로 말하는가(`jumpNotice`). ADE 는 `session`, 고정 카드는 `approval`. */
    subject: JumpSubject;
  } | null>(null);
  useEffect(() => {
    if (pendingAnchor === null) return undefined;
    const timer = setTimeout(() => setPendingAnchor(null), PENDING_ANCHOR_TTL_MS,);
    return () => clearTimeout(timer);
  }, [pendingAnchor]);
  useEffect(() => {
    if (pendingAnchor === null) return;
    // 아직 그 방이 아니다. 다른 방에서는 **절대** 쏘지 않는다.
    if (!uuidEq(pendingAnchor.channelId, channelId)) return;
    // 그리고 **그 방의** 첫 페이지가 온 뒤에 쏜다(#2584 R2 관찰 1). `status` 가
    // 'ready' 인지로 물으면, 방이 바뀐 첫 렌더의 'ready' 는 앞 방의 것이라 비어 가는
    // 목록에서 점프가 빗나가 「찾지 못했습니다」가 한 번 번쩍인다 — 이 앵커가 한 박자
    // 들고 있는 이유 그 자체다.
    if (!timelineHoldsThisChannel) return;
    setPendingAnchor(null);
    // 세션 원장은 순서값을 나르지 않는다. 없는 seq 를 지어내지 않고, 그 대가로
    // 못 찾았을 때의 문장은 「더 위에 있다」로 정밀해지지 못한다. 고정 카드의 대상 메시지도
    // 같다: 카드는 메시지·채널 id 만 나른다.
    requestJump(pendingAnchor.subject, pendingAnchor.messageId, null);
  }, [pendingAnchor, channelId, timelineHoldsThisChannel, requestJump]);

  const openAnchorIn = useCallback(
    (
      targetChannelId: string,
      targetTitle: string,
      messageId: string,
      subject: JumpSubject,
    ) => {
      setPendingAnchor({channelId: targetChannelId, messageId, subject});
      // 이미 그 방이면 방을 다시 열지 않는다. 셸에 같은 대화를 한 번 더 밀어도
      // 화면은 그대로지만, 그 왕복은 「눌렀는데 아무 일도 안 일어난 것 같은」
      // 한 프레임을 만든다.
      if (uuidEq(targetChannelId, channelId)) return;
      onOpenConversation?.(targetChannelId, targetTitle);
    },
    [channelId, onOpenConversation],
  );
  const onOpenAdeAnchor = useCallback(
    (targetChannelId: string, targetTitle: string, messageId: string) =>
      openAnchorIn(targetChannelId, targetTitle, messageId, 'session'),
    [openAnchorIn],
  );

  // ---- 고정·고정 풀기 카드의 「전문 보기」 (#4705) ------------------------------
  //
  // ADE 카드의 「대화로」와 **같은 앵커 열기**를 탄다(새 길을 만들지 않는다). 다른 점은 둘이다:
  // 방 이름을 이 화면이 푼다(`AdeControlPanel` 이 같은 명부로 푸는 것과 같은 규칙), 그리고 못 찾았을
  // 때 고지가 `approval` 주어로 말한다 — 카드의 대상 메시지를 누른 사람은 「이 작업을 시작한
  // 메시지」를 찾은 적이 없다.
  //
  // 방 이름을 푸는 명부는 **ref 로** 든다: 이 콜백은 행의 `actions` 에 실리고 `sameMessageRowProps` 가
  // `actions` 를 동일성으로 보므로, 채널 목록이 갱신될 때마다 콜백이 새로 만들어지면 붙어 있는 행이
  // 전부 다시 그려진다(`jumpTargetRef` 와 같은 모양).
  const channelNamesRef = useRef({groups, directory, selfId: member.id, formatMessage});
  channelNamesRef.current = {groups, directory, selfId: member.id, formatMessage};
  const openApprovalMessage = useCallback(
    (targetChannelId: string, messageId: string) => {
      const known = channelNamesRef.current;
      const target = [...known.groups.channels, ...known.groups.dms].find(candidate =>
        uuidEq(candidate.id, targetChannelId),
      );
      openAnchorIn(
        targetChannelId,
        target === undefined
          ? UNRESOLVED_CHANNEL
          : channelLabel(known.formatMessage, target, known.directory, known.selfId),
        messageId,
        'approval',
      );
    },
    [openAnchorIn],
  );

  // ===========================================================================
  // 타임라인 승인 (감사 H-1 / goal U4-g)
  //
  // 카드는 메시지의 스냅샷이고 「지금 결정할 수 있는가」는 승인 원장만 안다 —
  // 왜 그런지는 `approvalGate.ts` 머리말에 있다. 여기서 **한 번** 구독해서
  // 목록에 나눠 준다: 행마다 물으면 승인 카드가 셋 있는 화면에서 셋이 같은
  // 목록을 각자 부른다.
  //
  // 영수증도 여기 있다. 결정한 순간 그 승인은 대기 목록에서 빠지므로 컨트롤과
  // 영수증은 **같은 순간에 서로 반대로** 움직인다 — 영수증을 행의 상태로 두면
  // 방금 누른 사람이 영수증 대신 예전 안내 문장을 보게 된다.
  // ===========================================================================
  // (구독은 위 「이 채널에서 지금 열려 있는 턴」 곁에서 한다: 같은 목록이 자리표시와 레일에도 쓰인다. #5066)
  // **레일 상태(`railStatus`)가 아니다.** 레일은 웹소켓이고 결정은 REST 로
  // 나간다 — 레일이 재연결 중이어도 그 POST 는 멀쩡히 성공한다. 승인에는
  // 기한이 있으므로, 할 수 있는 결정을 막는 쪽이 더 비싸다.
  //
  // 이름이 `approvalOnline` 이 아닌 이유(goal U4-6M): 소비자가 둘이 됐다.
  // **전송도 REST POST** 이므로 컴포저가 물어야 하는 것도 정확히 같은 질문이고,
  // 컴포저는 그동안 레일을 읽고 있었다. 한 화면이 같은 사실에 두 신호를 들면
  // 그 둘은 반드시 갈라진다 — 이 파일이 「연결 중…」 하나로 두 상태를 덮던 옛
  // 결함(M3)에서 이미 배운 것이다.
  // 기기 온라인(NetInfo): AI 연결 카드·프로필 시트 같은 읽기·REST 화면이 읽는다.
  // 보내기·올리기·승인을 막는 질문은 코어 연결 상태 모델이 답한다(#5222, 결정 ③): 기기 오프라인이거나 서버에 닿지 못함이 확정일 때만
  // 막고, 실시간(소켓)만 끊기면 열어 둔다. 모델이 없으면 NetInfo 만으로 같은 질문에 답한다.
  const gates = useConnectionGates();
  void onOpenSearch;
  const composerNote =
    gates.composerNote === null ? undefined : formatMessage(gates.composerNote);
  const invalidateApprovals = useInvalidateApprovals();
  // ## 채널이 바뀌면 영수증 표(`approvalReceipts`)를 비운다 (ADR-0186 D4 · #2513)
  //
  // 이 표는 1회 값(`secretOnce`)이 사는 유일한 자리다. 대화를 닫으면 이 화면이
  // 언마운트되며 함께 사라지지만, 셸은 대화를 **닫지 않고 바꾸기도 한다**
  // (`onOpenConversation` — 프로필 시트의 DM 열기, ADE 카드의 채널 확대). 그 길에서
  // 표가 살아남으면 A 에서 받은 링크가 B 를 거쳐 A 로 돌아왔을 때 다시 선다 —
  // 「재진입하면 사라진다」가 경로에 따라 참이기도 거짓이기도 한 것이다. 멈춤
  // 영수증(`stopOutcome`)이 같은 이유로 같은 자리에서 비워진다. 처음 마운트에서는
  // 같은 빈 표라 다시 그리지 않는다.
  useEffect(() => setApprovalReceipts(NO_RECEIPTS), [channelId]);
  const onApprovalSettled = useCallback(
    (approvalId: string, outcome: DecisionOutcome) => {
      const note = decisionReceiptCopy(outcome, formatMenuMessage);
      // 1회 값은 **결정 응답에서만** 온다(부록 C). 판정은 `linkOnceFrom` 한
      // 곳이고, 값은 이 표 — React 상태 — 에만 든다. 어디에도 적지 않는다.
      const secretOnce = linkOnceFrom(outcome);
      // 문장과 **상태**를 함께 든다. 상태가 없으면 칩은 스냅샷을 그대로 둔다 —
      // 원장이 알아볼 수 없는 상태를 답했을 때 우리가 지어내지 않는다.
      setApprovalReceipts(previous =>
        new Map(previous).set(approvalId, {
          note,
          status: outcome.status,
          // 누가 결정했는지(#5171): 「다시 요청」이 방금 거부한 사람에게 서지 않게 한다.
          ...(outcome.decidedByMemberId === undefined
            ? {}
            : {decidedByMemberId: outcome.decidedByMemberId}),
          ...(secretOnce === undefined ? {} : {secretOnce}),
        }),
      );
      // 결과도 말해 준다. 무장은 알리고 결과는 알리지 않으면, 화면을 보지 않는
      // 사람에게 되돌릴 수 없는 행동이 소리 없이 끝난 것이 된다(인박스 2R H3).
      //
      // 링크가 섰으면 그 사실을 **같은 한 번**에 말한다. 두 번 나눠 알리면 iOS 는
      // 앞의 것을 끊고 뒤의 것만 읽는다. 값 자체는 읽지 않는다 — 긴 URL 을 소리로
      // 흘리는 것은 전달이 아니고, 전달하는 길은 바로 아래 복사 버튼이다.
      AccessibilityInfo.announceForAccessibility(
        secretOnce === undefined ? note : `${note} ${LINK_ONCE_LEAD}`,
      );
      invalidateApprovals();
    },
    [formatMenuMessage, invalidateApprovals],
  );

  // 문장은 `jumpNotice.ts` 가 든다 — **측정 하네스가 같은 상수를 읽어 사진을
  // 찍기 때문**이다(H-5 는 「코드 확인 / 시각 SKIPPED」로 남아 있었다). 하네스가
  // 베껴 적으면 배송되는 문장이 바뀌어도 사진은 옛말을 계속 한다.
  //
  // 그리고 **무엇을 찾다 놓쳤는지 붙들어 둔다** (#1209 리뷰 High). 상자가 시키는
  // 일을 사람이 해내면 그때 데려가야 하고, 그러려면 목적지를 기억하고 있어야
  // 한다. 목적지는 지금 걸린 점프 그 자체이므로 거울(`jumpTargetRef`)에서 읽는다 —
  // 상태로 받으면 이 콜백의 동일성이 바뀌고, 그것은 `Timeline` 의 `renderItem` 을
  // 타고 「붙어 있는 모든 행을 다시 그려라」가 된다(`jumpSubjectRef` 와 같은 이유).
  const displayedMessages = timeline.windowState?.messages ?? timeline.state.messages;
  const displayedReachedStart =
    timeline.windowState !== null ? timeline.windowReachedStart : timeline.reachedStart;

  /** 접힌 대화가 온전한 본문과 사진을 찾는 곳. 먼 결과의 주변 창에만 있는 글도 든다. */
  const foldMessages = useMemo(
    () => (timeline.windowState === null ? timeline.state.messages : [...timeline.state.messages, ...timeline.windowState.messages]),
    [timeline.state.messages, timeline.windowState],
  );

  const dismissSeek = useCallback(() => {
    cancelSeek();
    if (jumpSubjectRef.current === 'search') {
      convSearchFailJumpRef.current(null);
    }
  }, [cancelSeek]);

  // 위로 읽기를 시작하는 함수는 매 렌더 새로 쓴다(최신 `timeline` 을 닫고 있다) - `onJumpMissed` 의 동일성은 위 이유로 고정이라
  // 거울(ref)로 부른다. 읽기를 **시작했으면** 참이다.
  const startSeekRef = useRef<(target: {messageId: string; seq: number}) => boolean>(
    () => false
  );
  startSeekRef.current = target => {
    const allowAround = jumpSubjectRef.current === 'search' && convSearchActiveRef.current;
    const activeOldestSeq =
      timeline.windowState !== null ? timeline.windowState.oldestSeq : timeline.state.oldestSeq;
    const activeReachedStart =
      timeline.windowState !== null ? timeline.windowReachedStart : timeline.reachedStart;
    // 읽을 만한가는 훅이 든 범위로 묻는다(`planSeek`) - 목록(`items`)의 최솟값이 아니다.
    // 대화 안 검색은 300줄 경계 밖이거나 이미 주변 창을 보는 중이면 목적지 주변 한 창(`seekAround`)을 띄워 실제 말풍선까지 닿는다(#6028).
    const useAround =
      allowAround &&
      (timeline.windowState !== null ||
        planSeek({
          heldOldestSeq: timeline.state.oldestSeq,
          targetSeq: target.seq,
          reachedStart: timeline.reachedStart,
        }) === SeekPlan.TooFar);
    if (!useAround) {
      const plan = planSeek({
        heldOldestSeq: activeOldestSeq,
        targetSeq: target.seq,
        reachedStart: activeReachedStart,
      });
      if (plan !== SeekPlan.Read) return false;
    }
    seekRunRef.current += 1;
    const run = seekRunRef.current;
    const isCancelled = () => seekRunRef.current !== run;
    setSeek({...target, failed: false});
    AccessibilityInfo.announceForAccessibility(formatMessage('mobile.jumpSeek.reading'));
    const runSeek = async (): Promise<SeekOutcome> => {
      if (useAround) return timeline.seekAround(target.seq, isCancelled);
      const outcome = await timeline.seekOlder(target.seq, isCancelled);
      if (outcome === SeekOutcome.Capped && allowAround && !isCancelled()) {
        return timeline.seekAround(target.seq, isCancelled);
      }
      return outcome;
    };
    void runSeek().then(outcome => {
      if (seekRunRef.current !== run || outcome === SeekOutcome.Cancelled) return;
      if (outcome === SeekOutcome.Failed) {
        // 합친 것이 없다 - 화면은 읽기 전 그대로이고, 줄이 다시 시도를 말한다.
        setSeek({...target, failed: true});
        if (jumpSubjectRef.current === 'search') {
          convSearchFailJumpRef.current(target.messageId);
        }
        AccessibilityInfo.announceForAccessibility(formatMessage('mobile.jumpSeek.failed'));
        return;
      }
      // 닿았거나(합쳤다), 처음까지 갔거나(합쳤다), 상한에 닿았다(합치지 않았다). 어느 쪽이든 목록이 판정한다 -
      // 있으면 착지하고, 없으면 `seekTriedRef` 때문에 읽지 않고 사실 진술 고지로 간다.
      if (outcome === SeekOutcome.Start) seekHitStartRef.current = true;
      setSeek(null);
      setJumpTarget(current => ({
        ...current,
        messageId: target.messageId,
        seq: target.seq,
        token: (current?.token ?? 0) + 1,
      }));
    });
    return true;
  };
  const onSeekRetry = useCallback(() => {
    if (seek === null) return;
    const target = {messageId: seek.messageId, seq: seek.seq};
    if (startSeekRef.current(target)) return;
    // 그 사이 사람이 손으로 올려 범위가 목적지를 덮었다 - 읽을 것이 없으니 목록이 판정하게 한다.
    cancelSeek();
    setJumpTarget(current => ({
      ...current,
      ...target,
      token: (current?.token ?? 0) + 1,
    }));
  }, [seek, cancelSeek]);
  const seekView = useRef({reachedStart: displayedReachedStart});
  seekView.current = {reachedStart: displayedReachedStart};
  const onJumpMissed = useCallback((missed: 'older' | 'unknown') => {
    if (finishRestore()) return;
    const target = jumpTargetRef.current;
    const olderMiss = missed === 'older';
    const allowWindowSeek =
      jumpSubjectRef.current === 'search' &&
      convSearchActiveRef.current &&
      timelineWindowedRef.current;
    if (
      (olderMiss || allowWindowSeek) &&
      target !== null &&
      target.seq !== null &&
      !seekTriedRef.current
    ) {
      if (startSeekRef.current({messageId: target.messageId, seq: target.seq})) {
        seekTriedRef.current = true;
        return;
      }
    }
    if (jumpSubjectRef.current === 'search') {
      convSearchFailJumpRef.current(target?.messageId ?? null);
    }
    // 채널의 처음까지 읽은 목록에 「더 위쪽」은 없다 - 그때의 빈손은 위가 아니라 **모르겠다**다.
    const reason =
      olderMiss && (seekView.current.reachedStart || seekHitStartRef.current)
        ? 'unknown'
        : missed;
    const notice = jumpMissedNotice(reason, jumpSubjectRef.current,
      formatMessage,);
    setJumpMissed(notice);
    // 알림으로 온 점프만 소리를 낸다 (#2584 리뷰 M-2). 다른 넷(인용·고정·검색·세션)은
    // 사람이 **이 화면에서** 누른 것의 답이라 상자가 누른 자리 곁에 선다. 알림은 잠금
    // 화면에서 눌렀고 문장은 앱 안에 선다 — 화면을 보지 않는 사람에게는 알림을
    // 눌렀는데 아무 일도 없었던 것과 같다. 셸의 다른 알림 문장(`fail`)과 같은 규율이다.
    if (jumpSubjectRef.current === 'notification') {
      AccessibilityInfo.announceForAccessibility(jumpNoticeSpeech(notice));
    }
    if (target === null) return;
    setAwaitingJump({messageId: target.messageId, seq: target.seq});
  }, [formatMessage, finishRestore]);

  // Bumped the moment a send is issued — before the round trip, because the
  // optimistic echo is already on screen and that is when it has to be visible.
  const [selfSendToken, setSelfSendToken] = useState(0);
  const {send, sendReply: sendPreparedReply} = timeline;
  const tryPersonalCall = personalCall.tryCall;
  // 거울. `onSend` 가 `quote` 를 **의존성으로** 들면 인용을 걸고 무를 때마다 이
  // 핸들러의 동일성이 바뀌고, 그것은 `Timeline` 의 `renderItem` 을 타고 내려가
  // 「붙어 있는 모든 행을 다시 그려라」가 된다(goal RN-P2a 가 산 것). 사람의
  // 동작이라 초당 한 번은 아니지만, 값을 읽기만 하면 되는 자리에서 목록 전체를
  // 지불할 이유가 없다 — 이 화면이 `markReadRef` 에서 이미 고른 모양이다.
  const quoteRef = useRef<QuoteDraft | null>(null);
  quoteRef.current = quote;
  const onSend = useCallback(
    (body: string, options?: ComposerSendOptions, resend = false) => {
      setSelfSendToken(token => token + 1);
      // 답글 머리말이 걸려 있으면 그 스레드(`rootId`)에 달고 **이 화면에 머문다**(#4869). 전화 호출 길과 인용은 스레드 쓰기에
      // 실리지 않으므로 이 길이 먼저고, 호출 길을 지나지 않는다(`@별칭`도 스레드의 평범한 답글이다). **다시 보내기는 이 길을
      // 지나지 않는다**: 실패한 채널 글을 다시 보내는 손가락이 지금 걸려 있는 답글 대상을 가로채 남의 스레드로 보내면 안 된다.
      if (options?.preparedRows) {
        const first = options.preparedRows[0];
        if (first.rootId) {
          cancelReply();
          void sendPreparedReply(first.rootId, body, options.attachments, options);
        } else {
          setQuote(null);
          if (!first.replyToId && !options.attachments?.length && !options.expression) tryPersonalCall(body, options);
          void send(body, first.replyToId, options.attachments, undefined, options);
        }
        return;
      }
      if (!resend && sendReplyDraft(body, options)) return;
      // 인용은 **보낸 순간** 떨어진다. 남겨 두면 다음 줄까지 같은 원본을 가리키게
      // 되는데, 그것을 원한 사람은 거의 없고 알아채는 사람은 더 적다. 컴포저가
      // 자기 글을 먼저 비우는 것과 같은 규율이다.
      const replyToId = quoteRef.current?.targetId;
      setQuote(null);
      // 인용·첨부가 없는 글만 호출로 간다 — 코어 호출 경로는 둘을 싣지 않는다. 그 밖의
      // `@별칭`은 평범한 메시지다(서버도 거기서 작업을 만들지 않는다).
      //
      // 입력칸 ✕로 미리보기를 끈 글(#5016)은 호출 길에도 같은 표시를 싣는다(#5037): 코어 `callPersonalAgent` 가
      // 메시지를 직접 보내므로 표시가 이 길로 넘어가지 않으면 사람이 끈 카드가 `@별칭` 메시지에만 되살아난다.
      // 켠 때만 있다 — 켜지 않은 전송은 예전과 같은 호출이다.
      const flags = options?.suppressUnfurl === true ? {suppressUnfurl: true} : undefined;
      // 미리 보기에 올린 이모티콘·GIF 가 있으면(#5452) 호출 길을 지나지 않는다: 호출은 글 하나를 직접 보내는 길이라 큰 표현 메시지가 앞서 나갈 수 없다.
      const expression = options?.expression;
      if (
        expression === undefined &&
        replyToId === undefined &&
        (options?.attachments?.length ?? 0) === 0 &&
        tryPersonalCall(body, flags)
      ) {
        return;
      }
      void send(
        body,
        replyToId,
        options?.attachments,
        undefined,
        options?.editorDraft ? options : expression === undefined ? flags : {...flags, expression},
      );
    },
    [send, tryPersonalCall, sendReplyDraft, cancelReply, sendPreparedReply],
  );

  // 앞 방에 걸려 있던 답글 머리말을 지나지 않게 다시 보내기와 같은 길로 보낸다.
  const sendFirst = useCallback((body: string, options?: ComposerSendOptions) => onSend(body, options, true), [onSend]);

  // ---- 리스트에 내려가는 핸들러는 전부 고정된 동일성이어야 한다 (goal RN-P2a) --
  //
  // 이 넷은 JSX 안의 인라인 화살표였다. 그 자리에서 그것은 스타일이 아니라 **성능
  // 계약의 파기**다: `Timeline` 의 `renderItem` 이 `onResend`/`onResendPending` 을
  // 의존성으로 들고 있으므로, 인라인 화살표 하나가 이 화면의 모든 렌더를
  // "붙어 있는 모든 메시지 행을 다시 그려라"로 번역한다
  // (`CellRenderer` 는 `PureComponent` 이고, 비교하는 것이 바로 그 함수다).
  //
  // 턴이 열려 있으면 이 화면은 초당 한 번 다시 그려지므로, 그 번역은 초당 한 번
  // 일어나고 있었다.
  const {
    toggleReaction,
    togglePin,
    editBody,
    removeMessage,
    removeUnfurls,
    loadOlder,
    resend,
    resendAll,
    failureKinds,
    failures,
    discard,
    discardAll,
    discardWaiting,
    reload,
  } = timeline;
  const openThread = useCallback((message: Message | Pick<Message, 'id'>, pencilClientMsgId?: string) => {
    setThreadLanding(null);
    setNotificationNotice(current => (current?.inThread ? null : current));
    setThread({root: message, pencilClientMsgId});
  }, []);
  const onStartReached = useCallback(() => void loadOlder(), [loadOlder]);
  const onResend = useCallback(
    (message: Message) =>
      onSend(
        message.body ?? '',
        message.attachments === undefined
          ? undefined
          : {attachments: message.attachments},
        true,
      ),
    [onSend],
  );
  const onResendPending = useCallback(
    (clientMsgId: string) => void resend(clientMsgId),
    [resend],
  );
  // 「N개 모두 다시 보내기」(#5222): 실패한 글 전부를 보낸 순서대로 같은 멱등 키로 한 번씩.
  const onResendAll = useCallback(() => void resendAll(), [resendAll]);
  // 같은 이유로 고정된 동일성이다(위 머리말). 지운 행을 돌려받는 호출자는 아직 없다(「지우고 고쳐 쓰기」는 후속).
  const onDiscardPending = useCallback(
    (clientMsgId: string) => void discard(clientMsgId),
    [discard],
  );
  // 보내지 못한 글이 여럿일 때 알약의 「모두 지우기」(#6838, 확인 시트는 알약이 받는다)와 10초가 지난 기다리는 글의 지우기(길게 누르면 뜨는 메뉴).
  const onDiscardAll = useCallback(() => void discardAll(), [discardAll]);
  const onDiscardWaiting = useCallback(
    (clientMsgId: string) => void discardWaiting(clientMsgId),
    [discardWaiting],
  );
  // 서버가 거절한 글의 연필(「입력창으로」, #6838 P-7): 글 · 인용 · 첨부를 입력창으로 돌리고 줄을 지운다. 입력창에 쓰던 글이 있으면 덮지 않는다 —
  // 연필이 흐려지고(`pencilBlocked`), 그래도 눌리면(사이에 글을 썼다) 입력창이 거절해 줄도 그대로 둔다. 순서가 뒤집히면 글을 잃는다: 줄은 입력창이
  // 받은 **뒤에만** 지운다.
  const composerFilled = useDraftFilled(channelDraftKey(channelId));
  const pencilRowsRef = useRef(timeline.pending);
  pencilRowsRef.current = timeline.pending;
  const pencilMessagesRef = useRef(messages);
  pencilMessagesRef.current = messages;
  const onPencil = useCallback(
    (clientMsgId: string) => {
      const row = pencilRowsRef.current.find(p => p.clientMsgId === clientMsgId);
      if (row === undefined) return;
      if (row.rootId !== undefined) {
        // 읽기가 거절되거나 도중에 닫혀도 실패 줄이 남도록 스레드가 읽은 뒤에 옮긴다.
        const root = pencilMessagesRef.current.find(message => uuidEq(message.id, row.rootId)) ?? {id: row.rootId};
        openThread(root, clientMsgId);
        return;
      }
      const key = channelDraftKey(channelId);
      if (row.body.trim() !== '') {
        if (!seedDraft(key, row.body, Date.now(), channelId)) return;
      } else if (readDraft(key).trim() !== '') {
        return;
      }
      if (row.replyToId !== undefined) {
        const target = pencilMessagesRef.current.find(message => uuidEq(message.id, row.replyToId));
        if (target !== undefined) {
          setQuote(quoteDraftFor(formatMenuMessage, target));
          cancelReply();
        }
      }
      if (row.attachments !== undefined && row.attachments.length > 0) {
        adoptSentAttachments(
          attachmentSurfaceKey({workspaceId, channelId}),
          row.attachments,
        );
      }
      discard(clientMsgId);
      focusComposer();
    },
    [channelId, workspaceId, discard, cancelReply, focusComposer, formatMenuMessage, openThread],
  );
  // 보내다가 「새 말을 받지 않는다」는 답을 받은 글은 줄로 남지 않고 쓰던 글로 돌아온다: 잠긴 칸 위에 「보내지 못한 글」로 선다(ADR-0241 D6).
  // 이 화면에서 단 답글도 사람이 쓴 칸은 여기라 여기로 온다. 스레드가 열려 있으면 그 답글은 스레드의 것이다(`ThreadPanel`).
  const {pending: unsentRows, failures: sendFailures} = timeline;
  const threadOpen = thread !== null;
  useEffect(() => {
    if (!door.locked || composerFilled) return;
    const refused = unsentRows.find(row => sendFailures.get(row.clientMsgId)?.rejected === true && !(threadOpen && row.rootId !== undefined));
    if (refused === undefined) return;
    if (refused.rootId === undefined) onPencil(refused.clientMsgId);
    else if (seedDraft(channelDraftKey(channelId), refused.body, Date.now(), channelId)) discard(refused.clientMsgId);
  }, [door.locked, composerFilled, unsentRows, sendFailures, threadOpen, onPencil, channelId, discard]);
  const closeThread = useCallback(() => {
    setThread(null);
    setThreadLanding(null);
    setNotificationNotice(current => (current?.inThread ? null : current));
  }, []);
  // 「AI와 만들기」 요청을 보낸 뒤 그 에이전트 DM 으로 (#4962). 입력창·스레드 입력창·행 시트의 고르개가 컨텍스트로 받는다 —
  // 이 값은 `actions` 에 싣지 않는다(행 리렌더 없이 호스트 네 곳에 닿는 길은 컨텍스트다, `makeLanding.ts` 머리말).
  const landOnMadeDm = useLandOnMadeDm({
    workspaceId,
    selfMemberId: member.id,
    directory,
    onOpenConversation,
    closeThread,
  });
  // 얼굴 카드 · 프로필에서 그 사람과의 1:1 로 건너간다(#8126). 첫 글이 있으면 그 대화가 선 뒤 이 화면의 보내기로 나간다.
  const holdFirstSend = useFirstSend({
    workspaceId,
    selfMemberId: member.id,
    channelId,
    ready: channel !== null && (timelineHoldsThisChannel || timeline.status === 'error'),
    send: sendFirst,
  });
  const enterPersonDm = useCallback(
    (opened: Channel, first?: FirstSend) => {
      if (landOnMadeDm === undefined) return;
      if (first !== undefined) holdFirstSend(first);
      landOnMadeDm(opened);
    },
    [holdFirstSend, landOnMadeDm],
  );
  // 같은 이유로 고정된다. 이 화면은 턴이 열려 있는 동안 초당 한 번 다시 그려지고,
  // 인라인이면 그때마다 `StopTurnControl`(자체 상태 셋을 든 컴포넌트)이 새 엘리먼트가
  // 된다 — 사람이 「중단」을 겨누고 있는 바로 그 컨트롤을.
  const renderStop = useCallback(
    (turn: {
      runId: string;
      memberId: string;
      name: string;
      runCount?: number;
      wording: CancelWording;
    }) => (
      <StopTurnControl
        runId={turn.runId}
        agentName={turn.name}
        runCount={turn.runCount}
        wording={turn.wording}
        onOutcome={outcome =>
          setStopOutcome({
            runId: turn.runId,
            memberId: turn.memberId,
            outcome,
          })
        }
        testIDPrefix={`turn-stop-${turn.memberId}`}
      />
    ),
    [],
  );
  const bumpSelfSend = useCallback(
    () => setSelfSendToken(token => token + 1),
    [],
  );
  const actions = useMemo<MessageRowActions>(
    () => ({
      myMemberId: member.id,
      onToggleReaction: toggleReaction,
      onTogglePin: togglePin,
      onEdit: editBody,
      onDelete: removeMessage,
      // 작성자가 링크 미리보기를 모두에게서 지운다(#4883). 시트가 작성자에게만 행을 세운다.
      onRemoveUnfurls: removeUnfurls,
      onOpenThread: openThread,
      onReplyInline: startReply,
      onQuote: onQuoteMessage,
      onJumpToQuoted,
      onLongPressUsed: hint.markUsed,
      onOpenProfile: showMemberProfile,
      workspaceId,
      onOpenMemoryEvidence: openMemoryEvidence,
      // 다른 방으로 건너갈 셸이 없으면 열 곳이 없다 — 그때 「전문 보기」는 서지 않는다(#4705).
      ...(onOpenConversation !== undefined ? {onOpenMessage: openApprovalMessage} : {}),
      // 닫힌 승인 카드의 「다시 요청」이 **이 화면의** 입력창에 초안을 넣는다(#5171). 쓰던 글이 있으면 덮지 않고 거절한다.
      onRepropose: (draft: string) => seedDraft(channelDraftKey(channelId), draft),
      // 시트를 열 셸이 없으면 도우미의 「작업 요청 열기」 카드에 누를 단추가 서지 않는다(#4972).
      ...(onAskMac !== undefined ? {onOpenWorkRequest: onAskMac} : {}),
    }),
    [
      workspaceId,
      channelId,
      openMemoryEvidence,
      onAskMac,
      onOpenConversation,
      openApprovalMessage,
      member.id,
      toggleReaction,
      togglePin,
      editBody,
      removeMessage,
      removeUnfurls,
      openThread,
      startReply,
      onQuoteMessage,
      onJumpToQuoted,
      hint.markUsed,
      showMemberProfile,
    ],
  );

  // ---- 검색 결과로 들어온 자리에 **내려앉는다** (#1196) -----------------------
  //
  // 여태 이 화면은 그 자리를 **말하기만 했다**: 앵커가 로드된 목록에 없으면
  // 「찾지 못했습니다」를 세우고, 있으면 아무것도 하지 않았다 — 있어도 데려가지
  // 않았다는 뜻이다. 검색 결과를 누른 사람은 채널 바닥에 도착해 자기가 방금 읽은
  // 문장을 눈으로 다시 찾아야 했다. 웹은 같은 경로에서 **착지한다**(`?msg=` +
  // `bringIntoView`), 그래서 같은 제품의 두 클라이언트가 같은 동작에 다른 규율을
  // 갖고 있었다 (#1195 가 「하지 않은 것」으로 남긴 그 자리).
  //
  // 새 기계를 만들지 않는다. 착지 문법은 이 화면에 **이미 있고**(`jumpTarget` —
  // 인용·고정·세션 앵커 셋이 함께 타는 그것), #1195 가 웹에 이식할 때 베낀 원본이
  // 정확히 이것이다. 네 번째 호출자가 된다.
  //
  // 한 번만 쏜다. 놓치면 그 다음은 **모든 점프가 함께 쓰는** 기다림이 맡는다
  // (`awaitingJump`) — 이 경로에만 달려 있던 두 번째 발을 점프 자체의 성질로
  // 올린 것이 #1209 리뷰 High 의 수리다.
  const firedEntryAnchorRef = useRef<string | null>(null);
  useClearMobileRenotifyNoticesForChannel(workspaceId, member.id, channelId);
  useEffect(() => {
    if (!anchor || timeline.status !== 'ready' || !timelineHoldsThisChannel) return;
    if (firedEntryAnchorRef.current === anchor.messageId) return;
    firedEntryAnchorRef.current = anchor.messageId;
    if (anchor.origin === 'renotify') {
      const matched = timeline.state.messages.find(m => uuidEq(m.id, anchor.messageId));
      if (matched !== undefined && matched.state === 'deleted') {
        const notice = jumpMissedNotice('unknown', 'renotify', formatMessage);
        setJumpMissed(notice);
        AccessibilityInfo.announceForAccessibility(jumpNoticeSpeech(notice));
        return;
      }
    }
    if (anchor.origin === 'answer') {
      // 업무의 답과 홈의 부름은 글의 id만 안다. 이미 받은 글은 바로 열고, 없으면 답글과 뿌리를 함께 찾는다.
      const {messageId} = anchor;
      const messages = timeline.state.messages;
      const target = messages.find(message => uuidEq(message.id, messageId));
      if (target && !target.rootId) {
        requestJump('search', messageId, target.seq);
        return;
      }
      const root = target?.rootId && messages.find(message => uuidEq(message.id, target.rootId));
      if (root) {
        setThread({root});
        setThreadLanding({messageId, token: Date.now()});
        return;
      }
      const stale = () => firedEntryAnchorRef.current !== messageId;
      void findAnswer(workspaceId, channelId, messageId).then(
        found => {
          if (stale()) return;
          if (found === null || found.root === null) {
            requestJump('search', messageId, found?.message.seq ?? null);
            return;
          }
          setThread({root: found.root});
          setThreadLanding({messageId, token: Date.now()});
        },
        () => {
          if (!stale()) requestJump('search', messageId, null);
        },
      );
      return;
    }
    requestJump(anchor.origin ?? 'search', anchor.messageId, anchor.seq ?? null);
  }, [anchor, workspaceId, channelId, timelineHoldsThisChannel, timeline.status, timeline.state.messages, requestJump, formatMessage]);
  // 내 답을 기다리는 부름(#8126)이 다른 글에 밀려 올라가 있으면, 갈 곳을 들고 온 것이 아닐 때 그 줄로 들어간다. 대화마다 한 번이다.
  const askedChannelRef = useRef<string | null>(null);
  useEffect(() => {
    if (timeline.status !== 'ready' || askedChannelRef.current === channelId) return;
    askedChannelRef.current = channelId;
    if (anchor) return;
    const rows = timeline.state.messages.flatMap(message => (message.rootId === undefined ? [{kind: 'message', message}] : []));
    const {items, calls} = foldAgentCalls(rows, directory, member.id);
    const above = agentCallAbove(items, calls, member.id, Date.now());
    if (above !== undefined) requestJump('approval', above.id, above.seq);
  }, [anchor, channelId, timeline.status, timeline.state.messages, directory, member.id, requestJump]);
  // 떠난 화면에 늦게 온 답은 아무것도 열지 않는다.
  useEffect(() => () => {
    firedEntryAnchorRef.current = null;
  }, []);

  // ---- 알림이 가리킨 자리에 **내려앉는다** (#2569) --------------------------
  //
  // 다섯 번째 호출자이고 같은 기계를 탄다(`requestJump` → `jumpTarget`). 새로 든
  // 것은 둘이다.
  //
  // **어느 방의 첫 페이지인가를 묻는다.** 이 화면은 `channelId` 만 갈아 끼우므로,
  // 다른 대화가 열려 있던 중에 알림을 누르면 바뀐 첫 렌더의 `timeline.status` 는
  // 앞 방의 'ready' 이고 `state` 에는 앞 방의 행이 있다. 그 순간 쏘면 앞 방에서
  // 스레드 루트를 찾고, 빈 목록에서 점프가 빗나가 「찾지 못했습니다」가 한 번
  // 번쩍인다. `loadedChannelId` 가 이 방을 가리킬 때까지 기다린다.
  //
  // **답글이면 스레드를 연다.** 루트가 로드돼 있을 때만이다 — 없는 루트를 지어낼
  // 수 없으므로, 그때는 채널에서 그 답글(채널의 행이다)에 착지하고 이유를 말한다.
  // 판정은 `planNotificationLanding` 이 하고 여기서는 실행만 한다.
  //
  // 착지하는 동안 이 화면을 덮고 있던 층은 걷는다. 같은 방에서 알림을 눌렀을 때
  // 고정 목록이나 관제 목록, 다른 스레드가 떠 있으면 착지가 그 뒤에서 일어난다.
  // 방을 옮기면 그 문장은 이 화면의 사실이 아니다. 착지 효과보다 **먼저**
  // 선언한다 — 같은 커밋에서 둘 다 돌면 나중 것이 이긴다.
  useEffect(() => setNotificationNotice(null), [channelId]);
  const landedNotificationRef = useRef<number | null>(null);
  const timelineMessages = timeline.state.messages;

  // ---- 「있다」는 언제든, 「없다」는 탭 **뒤의** 읽기로만 (#2584 R2 H-1 · #2632) --------
  //
  // 같은 방을 열어 둔 채 앱이 뒤로 갔다. 15초 뒤 소켓이 끊기고(ADR-0137 D4) 상대의
  // 새 메시지는 알림으로만 왔다. 그 알림을 누르면 이 화면은 다시 마운트되지 않고
  // `channelId` 도 그대로라, 타임라인은 **탭 앞에 읽은** 이 방의 행을 들고 있다
  // (`timelineHoldsThisChannel` 은 「어느 방인가」만 묻는다). 그 행으로 「없다」를
  // 판정하면 점프가 빗나가 「찾지 못했습니다 / 위로 올려 이전 대화를 더
  // 불러오세요」를 세우고 낭독한다 — 메시지는 더 새것이고 아래에서 오는데(R2 H-1).
  //
  // 셸이 M-1 에서 지키는 규율을 여기에도 건다. 두 판정은 무게가 다르다:
  //
  //   「있다」  대상 메시지나 그 스레드 루트를 **들고 있으면** 언제든 곧바로 착지한다
  //            (`notificationTargetHeld`). 들고 있는 행은 읽기가 늦거나 실패해도
  //            여기 있다 — 기다리게 하면 실패한 망에서 탭이 아무 일도 안 한다
  //            (R3 M-2). 레일이 가져온 행(발행·재생·역채움)도 도착하는 대로 센다.
  //   「없다」  탭 **뒤에** 나간 REST 읽기가 답한 다음에만(`'fresh'`). 알림은 커밋
  //            뒤에 나가므로(relay 가 outbox 를 읽는다) 탭 뒤의 읽기는 그 메시지를
  //            반드시 본다 — 소켓이 끊겨 있어도. 레일의 복구 표지는 판정하지 않는다:
  //            relay 가 밀리면 재생에 그 행이 아직 없다(R3 M-1).
  //
  // 탭을 처음 본 순간:
  //   다른 방·첫 마운트        그 방의 첫 페이지는 방이 바뀐 뒤(= 탭 뒤)에 나간다 →
  //                            그 답이 곧 탭 뒤의 읽기다.
  //   같은 방·첫 페이지 오는 중 그 읽기는 탭 **앞에** 떠났다 → 첫 페이지가 온 뒤
  //                            꼬리를 다시 읽는다(R3 N-3, `'awaiting-head'`).
  //   같은 방·들고 있음        꼬리를 다시 읽고(`catchUp`) 그 답으로 「없다」를 판정한다.
  //   그 읽기가 실패           말하지 않는다. 레일이 다시 붙으면(재구독) 탭 뒤에
  //                            **다시 읽는다** — 판정은 그 답이 한다. 보이지 않는
  //                            기다림이라 세션 앵커와 같은 30초 시계를 달고, 다 되면
  //                            조용히 접는다.
  //
  // 기다리는 동안 사람이 목록을 잡으면(`onReaderTookList`) 기다림을 접는다(R3 N-1) —
  // 늦게 온 답이 잡은 목록을 옮기면 안 된다. `cancelJump` 의 「닫기가 곧 취소」와 같은
  // 규율이고, 이 기다림에는 상자가 없으니 손가락이 그 닫기다.
  const catchUpTimeline = timeline.catchUp;
  const refreshTimeline = useCallback(async () => {
    await reconnect?.();
    await catchUpTimeline();
  }, [reconnect, catchUpTimeline]);
  // 끊김 띠의 「지금 다시 연결」(#4895) — 전송의 `resume` 과 같은 길이다. 레일이 다시 붙으면 재구독이 놓친 글을 메우므로(복구 또는
  // 지금 읽기) 여기서 `catchUp` 을 따로 부르지 않는다. 실패는 띠 자신이 이미 말하고 있다(10초 뒤 다시 「끊겼습니다」).
  const reconnectNow = useCallback(() => {
    void reconnect?.().catch(() => undefined);
  }, [reconnect]);
  // 「레일이 다시 붙었다」를 세는 값. **복구 표지의 개수가 아니다**(#4292): 표지는 「메운 것이 있을 때만」 서므로 아무것도
  // 놓치지 않은 재연결에는 서지 않고, 서 있던 표지도 새 메시지가 오면 걷힌다 — 개수는 재연결을 세는 값이 아니다. 재구독 횟수는
  // 재연결이 일어날 때마다 곧바로 하나 는다.
  const railRejoinCount = timeline.resume.resubscribeCount;
  const [landingRead, setLandingRead] = useState<{
    token: number;
    state: 'awaiting-head' | 'reading' | 'waiting-rail' | 'fresh';
  } | null>(null);
  const landingReadRef = useRef(landingRead);
  landingReadRef.current = landingRead;
  /** 탭을 처음 본 순간의 재구독 횟수 — 그 뒤에 늘면 레일이 다시 붙은 것이다. */
  const landingSightRef = useRef<{token: number; rejoins: number} | null>(null,);
  /** 앞 커밋까지 이 화면이 보이던 방 — 탭과 함께 방이 바뀌었는가(N-3). */
  const shownChannelRef = useRef<string | null>(null);
  const openThreadRootId = thread?.id ?? null;
  const landingHeld = useMemo(
    () =>
      notification !== undefined &&
      timelineHoldsThisChannel &&
      notificationTargetHeld(timelineMessages, notification, openThreadRootId),
    [notification, timelineHoldsThisChannel, timelineMessages, openThreadRootId,],
  );
  /** 탭 **뒤에** 꼬리를 읽는다. 답하면 「없다」를 판정해도 된다. */
  const readAfterTap = useCallback(
    (token: number) => {
      setLandingRead({token, state: 'reading'});
      catchUpTimeline().then(
        () =>
          setLandingRead(current =>
            current?.token === token ? {token, state: 'fresh'} : current,
          ),
        () =>
          setLandingRead(current =>
            current?.token === token && current.state === 'reading'
              ? {token, state: 'waiting-rail'}
              : current,
          ),
      );
    },
    [catchUpTimeline],
  );
  useEffect(() => {
    if (!notification) return;
    if (landingSightRef.current?.token === notification.token) return;
    const {token} = notification;
    landingSightRef.current = {token, rejoins: railRejoinCount};
    const roomChanged =
      shownChannelRef.current === null ||
      !uuidEq(shownChannelRef.current, channelId);
    if (!timelineHoldsThisChannel) {
      setLandingRead({token, state: roomChanged ? 'fresh' : 'awaiting-head'});
      return;
    }
    // 들고 있으면 읽지 않는다 — 아래 착지 효과가 이 커밋에서 곧바로 내려앉는다.
    if (landingHeld) return;
    readAfterTap(token);
  }, [
    notification,
    channelId,
    timelineHoldsThisChannel,
    landingHeld,
    railRejoinCount,
    readAfterTap,
  ]);
  // 위 효과 **뒤에** 선언한다 — 같은 커밋에서 위 효과는 앞 커밋의 방을 읽어야 한다.
  useEffect(() => {
    shownChannelRef.current = channelId;
  }, [channelId]);
  // 같은 방의 첫 페이지가 왔다 — 탭 앞에 떠난 그 답으로는 「없다」를 말하지 않는다(N-3).
  useEffect(() => {
    if (landingRead?.state !== 'awaiting-head') return;
    if (landedNotificationRef.current === landingRead.token) return;
    if (!timelineHoldsThisChannel || landingHeld) return;
    readAfterTap(landingRead.token);
  }, [landingRead, timelineHoldsThisChannel, landingHeld, readAfterTap]);
  // 읽기가 실패한 뒤 레일이 다시 붙었다(재구독이 늘었다) → 탭 뒤에 다시 읽는다.
  // 재연결 자체로는 판정하지 않는다: 재생에는 그 행이 아직 없을 수 있다(R3 M-1).
  // 읽는 중에 온 재연결은 셀 필요가 없다 — 그 읽기가 답한다.
  useEffect(() => {
    const sight = landingSightRef.current;
    if (sight === null || landingRead?.token !== sight.token) return;
    if (landingRead.state !== 'waiting-rail') return;
    if (railRejoinCount <= sight.rejoins) return;
    sight.rejoins = railRejoinCount;
    readAfterTap(sight.token);
  }, [railRejoinCount, landingRead, readAfterTap]);
  // 보이지 않는 기다림의 시계.
  useEffect(() => {
    if (landingRead?.state !== 'waiting-rail') return undefined;
    const {token} = landingRead;
    const timer = setTimeout(() => {
      landedNotificationRef.current = token;
      setLandingRead(current => (current?.token === token ? null : current));
    }, PENDING_ANCHOR_TTL_MS);
    return () => clearTimeout(timer);
  }, [landingRead]);
  // 사람이 목록을 잡았다 — 아직 판정을 기다리는 착지는 접는다(R3 N-1). 읽기는 그대로
  // 둔다: 그 행은 목록에 들어와야 하고, 다만 목록을 옮기지 않는다.
  const onReaderTookList = useCallback(() => {
    const pending = landingReadRef.current;
    if (pending === null) return;
    if (landedNotificationRef.current === pending.token) return;
    landedNotificationRef.current = pending.token;
    setLandingRead(null);
  }, []);

  useEffect(() => {
    if (!notification || !timelineHoldsThisChannel) return;
    if (landedNotificationRef.current === notification.token) return;
    const fresh =
      landingRead?.token === notification.token && landingRead.state === 'fresh';
    if (!landingHeld && !fresh) return;
    landedNotificationRef.current = notification.token;
    const plan = planNotificationLanding(timelineMessages, notification);
    setPinsOpen(false);
    closeInfo();
    closeMedia();
    setAdeOpen(false);
    closeMemberProfile();
    closeAvatarViewer();
    setThread(plan.thread ? {root: plan.thread} : null);
    setThreadLanding(
      plan.thread
        ? {messageId: notification.messageId, token: notification.token}
        : null,
    );
    if (plan.jumpInChannel) {
      requestJump('notification', notification.messageId, null);
    }
    setNotificationNotice(
      plan.notice === null
        ? null
        : {text: plan.notice, inThread: plan.thread !== null},
    );
    if (plan.notice !== null) {
      AccessibilityInfo.announceForAccessibility(plan.notice);
    }
  }, [
    notification,
    timelineHoldsThisChannel,
    landingRead,
    landingHeld,
    timelineMessages,
    requestJump,
    closeInfo,
    closeMedia,
    closeMemberProfile,
    closeAvatarViewer,
  ]);
  const dismissNotificationNotice = useCallback(
    () => setNotificationNotice(null),
    [],
  );

  /**
   * 기다리던 줄이 도착했다 → **그때 데려간다** (#1209 리뷰 High).
   *
   * 「위로 올려 이전 대화를 더 불러오세요」를 따른 사람에게 화면이 지키는 약속이
   * 이 효과다. 없으면 그 문장은 따르고 나면 거짓이 되고, 사람은 자기가 지시를
   * 완수했다는 사실조차 화면에서 못 읽는다.
   *
   * 주어는 그대로 둔다(`jumpSubjectRef`) — 두 번째 발은 같은 사람이 누른 같은
   * 요청의 계속이지 새 요청이 아니다. 착지하면 `clearJumpNotice` 가 상자를 거두고,
   * 그 사라짐이 곧 「도착했다」의 유일한 신호다.
   */
  const awaitingArrived = useMemo(() => {
    if (awaitingJump === null || timeline.status !== 'ready') return false;
    return displayedMessages.some(message =>
      uuidEq(message.id, awaitingJump.messageId),
    );
  }, [awaitingJump, timeline.status, displayedMessages]);
  useEffect(() => {
    if (awaitingJump === null || !awaitingArrived) return;
    if (refiredRef.current === awaitingJump.messageId) return;
    refiredRef.current = awaitingJump.messageId;
    setAwaitingJump(null);
    setJumpTarget(current => ({
      ...current,
      messageId: awaitingJump.messageId,
      seq: awaitingJump.seq,
      token: (current?.token ?? 0) + 1,
    }));
  }, [awaitingJump, awaitingArrived]);

  // 고지는 스크롤 안에 둔다. 고지가 null 이거나 닫히면 별도 머리 여백이 남지 않는다. 안 읽은 동안 요약은 스크롤 안이 아니라 새 글 알약에 함께 선다(#8097).
  const topNotice = useMemo(() => (
    <>
      {/* 점프가 빈손으로 돌아온 고지(「더 위쪽에 있습니다」 등)는 **여기 서지 않는다** (#5384). 이 자리는 목록의 맨 위라 스크롤 안에 있고, 점프를 건 사람은
          거의 언제나 바닥에 있다 — 300줄을 넘어 읽기에서 물러난 점프가 「눌렀는데 아무 일도 없다」가 되는 길이었다. 고지는 입력창 바로 위 도크에 선다(아래
          `jump-missed-dock`, 읽는 줄 `JumpSeekLine` 과 같은 자리). 같은 사실을 두 군데서 말하지 않는다(#1196)는 규율은 그대로이고 자리만 하나로 모였다. 닫기·기다림을
          접는 규율(`cancelJump`)과 문장은 그대로다(`NoticeBlock` 의 `onDismiss` 독스트링, #1209 리뷰 High). */}
      {/* 알림이 가리킨 것이 사라졌거나 스레드를 못 열었을 때의 한 문장
          (#2569). 착지는 이미 일어났고 이것은 그 착지가 **무엇에** 내려앉았는지를
          말하는 영수증이라, 점프 고지와 같은 자리·같은 상자를 쓴다. */}
      {notificationNotice && !notificationNotice.inThread ? (
        <View style={styles.notice}>
          <NoticeBlock
            headline={notificationNotice.text}
            onDismiss={dismissNotificationNotice}
            testID="notification-landing-notice"
          />
        </View>
      ) : null}
    </>
  ), [notificationNotice, dismissNotificationNotice, styles.notice],);

  // 찾는 동안에는 결과를 가리지 않게 요약을 내린다. 닫은 기억은 `missedDigest` 가 지킨다.
  const summary = useMemo(
    () => (missedDigest === null || convSearch.active ? undefined : {...missedDigest, onOpenEvidence: openMemoryEvidence}),
    [missedDigest, convSearch.active, openMemoryEvidence],
  );

  const requestRuns = useChannelRuns(channelId);
  const requesterIdByRunId = useMemo(() => {
    const authorByMessageId = new Map<string, string>();
    for (const msg of timeline.state.messages) {
      authorByMessageId.set(msg.id.toLowerCase(), msg.authorMemberId);
    }
    const map = new Map<string, string>();
    for (const run of requestRuns) {
      const triggerId = run.triggerMessageId?.toLowerCase();
      if (triggerId === undefined) continue;
      const author = authorByMessageId.get(triggerId);
      if (author !== undefined) {
        map.set(run.id.toLowerCase(), author);
      }
    }
    return map;
  }, [requestRuns, timeline.state.messages]);
  const railTurns = useMemo(() => {
    // 결정할 수 없는 승인(서버 canDecide === false)은 입력창 위에 「승인 필요」로 세우지 않는다(#8126).
    const undecidableRuns = new Set<string>();
    for (const run of requestRuns) {
      const approvalId = runBundleSnapshot(run)?.approvalId ?? run.approvalId;
      if (approvalId === undefined) continue;
      const gate = approvalGates.get(approvalId);
      if (gate?.canDecide === false || runBundleCanDecide(run, approvalId) === false) {
        undecidableRuns.add(run.id.toLowerCase());
      }
    }
    const visibleTurns =
      undecidableRuns.size === 0
        ? turns
        : turns.filter(
            turn =>
              turn.state !== 'awaiting_approval' ||
              turn.runId === undefined ||
              !undecidableRuns.has(turn.runId.toLowerCase()),
          );
    return peerAgentId === null ? visibleTurns : visibleTurns.filter(turn => uuidEq(turn.memberId, peerAgentId));
  }, [peerAgentId, turns, requestRuns, approvalGates]);
  // 입력창 레일(#4620): 코어 `activityRail`이 한 줄을 정한다(낱말·합치기·유예). 칸은 에이전트가 있는 대화에서만 미리 잡는다.
  const livenessFor = useAgentLivenessLookup(railTurns.map(turn => turn.memberId));
  const workRail = useMemo(
    () =>
      activityRail(
        railTurns,
        memberId => memberNameParts(directory, memberId, unknownAgentName(formatMessage)),
        evalNowMs,
        {formatMessage, livenessFor},
      ),
    [railTurns, directory, evalNowMs, formatMessage, livenessFor],
  );
  // 답이 종료 프레임보다 먼저 도착해도 입력창의 진행과 글 곁의 칩을 되살리지 않는다.
  const dockedIds = docked ? railTurns.flatMap(turn => turn.runId?.toLowerCase() ?? []).join(',') : '';
  const dockedRuns = useMemo(() => dockedIds ? new Set(dockedIds.split(',')) : undefined, [dockedIds]);
  const assistantRail = useMemo(() => {
    if (!docked) return null;
    const remaining = railTurns.filter(turn => !turn.runId || !replyTo(turn.runId, turn.memberId, messages));
    return remaining.length === railTurns.length ? workRail : activityRail(remaining,
      id => memberNameParts(directory, id, unknownAgentName(formatMessage)), evalNowMs, {formatMessage, livenessFor});
  }, [docked, railTurns, messages, workRail, directory, formatMessage, evalNowMs, livenessFor]);
  const railQuiet = docked || dmSight !== undefined || (railLive && railRepeats(railTurns, working));
  const floor = palette.backdrop === 'canvas' && !convSearch.active ? conversationFloor(palette) : undefined;
  // 비서의 줄(docked)도 입력창 위에 글자로 선다: 지나가는 글을 똑같이 지운다(#8092).
  const activeRail = useMemo(() => composerRail(docked ? assistantRail : workRail, formatMessage), [docked, assistantRail, workRail, formatMessage]);
  const railStands = activeRail !== null && (docked || !railQuiet);
  const railFloor = railStands ? floor : undefined;
  // 대화 틀(목록·컴포저) 위에 불투명한 면이 덮고 있는가 — 스레드 판(#5544). 대화 안 검색(#6028)은 대화를 덮지 않는다.
  const layoutCovered = thread !== null;
  const talkCovered = shellCovered || layoutCovered || avatarViewer !== null || infoOpen || picking || nameMenu || mediaOpen || pinsOpen || adeOpen || person !== null || workOpen ||
    liveActivityLedger !== null || rowActions.active !== null || agentsPanel !== null || adding !== null;
  const {fontScale} = useWindowDimensions();
  const tailGap = conversationTailHeight(fontScale);
  const railOverlay = useMemo(() => railFloor === undefined ? null : <RailFade floor={railFloor} reach={tailGap} />, [railFloor, tailGap]);

  return (
    <TypingLiveBar channelId={channelId} myMemberId={member.id} directory={directory} hidden={convSearch.active}>
    <ChannelAudienceContext.Provider value={channelAudience}>
    <MakeLandingContext.Provider value={landOnMadeDm}>
    <DecisionStageScope talkCovered={dmSight ? talkCovered : undefined} key={`${workspaceId}:${channelId}`} messages={messages} runs={requestRuns} directory={directory} viewerMemberId={member.id}
      gates={approvalGates} receipts={approvalReceipts} nowMs={nowMs} offline={!gates.canDecide} onSettled={onApprovalSettled}>
    <Screen style={styles.screen}>
      {/* 사용자 배경(ADR-0189 증보 2) — 꺼져 있으면 아무것도 그리지 않는다. */}
      <AppBackground />
      {/* 시안 A `.a-hd` + owner 표(DS2-4 #2716). 고정 목록의 문(이슈 #1112)은 머리
          오른쪽 글자 링크에서 ⋮ 메뉴로 옮겼다 — 고정이 하나도 없어도 메뉴 항목은
          남는다(처음 고정하는 사람이 목록이 어디 있는지 배울 자리, 그때 열리는
          화면이 빈 상태로 그것을 말한다). 연결 상태는 부제가 아니라 머리 밑 띠다. */}
      {/* 머리 · 요약 줄 · 목록을 **한 틀**에 담는다(#4292). 머리 뿌리는 연결 띠를 목록 위에 띄우려고 `zIndex` 를 가지는데(`ConversationHeader`
          의 `root`), RN 새 아키텍처에서 `zIndex` 는 형제의 그리기·누르기 순서를 트리 순서보다 앞세운다(`ShellChrome` 의 「시안의 z-index 는 옮기지
          않는다」, design-review B1). 머리가 `Screen` 직속이면 그 `zIndex` 가 아래 전면 덮개(스레드 · 고정 목록 · 작업 목록)와 겨뤄 열린 덮개
          **위에** 머리가 그려지고 눌린다. 틀 안에 두면 겨루는 형제가 목록뿐이고, 덮개는 틀 **뒤** 형제(`zIndex` 없음)로 남아 층은 여전히 JSX
          순서다. `collapsable={false}` 가 필수다: 스태킹 컨텍스트를 만들지 않는 뷰는(시각 속성이 없어 평탄화되는 틀은 물론, `testID` 만 있는 틀도) 후손이 부모의 정렬
          목록으로 올라와 자식(머리, `zIndex` 1)이 `Screen` 직속 형제와 함께 정렬되고, 그러면 틀이 아무것도 가두지 못한다(시뮬레이터 캡처로 확인:
          `measure/captures/steady4292-panel-*`). 안쪽 들여쓰기는 더하지 않았다 — 이 구간을 만지는 형제 이슈(#4305·#4300)와의 병합 충돌을 줄이려는 것이다. */}
      <View collapsable={false} style={styles.column} testID="conversation-column">
      <View pointerEvents="box-none" style={styles.headerOverlay} onLayout={onHeaderLayout} testID="conversation-header-overlay">
      <ConversationHeader
        title={calledName}
        groupFaceIds={groupFaces}
        agentDm={dmSight && peer ? (
          <AgentDmHeader key={channelId} peer={peer} title={title} channelId={channelId} directory={directory}
            sight={dmSight} peerStatus={peerState ?? undefined} turn={railTurns[0]} lead={workRail?.lead} messages={messages} runs={requestRuns}
            approvals={pendingApprovals} asking={asking} nowMs={nowMs} live={railLive} keyboardHeight={keyboardHeight}
            covered={talkCovered}
            onInfo={openName} onRecord={setLiveActivityLedger}
            onJump={(id, answer) => requestJump(answer ? 'quote' : 'approval', id, messages.find(m => uuidEq(m.id, id))?.seq ?? null)}
            onOutcome={(runId, outcome) => {
              setStopOutcome({runId, memberId: peer.id, outcome});
              nudgeRunProgress(channelId);
            }}
          />
        ) : undefined}
        memberCount={groupRoom ? groupCount : channelMemberCountLabel(formatMessage,channel)}
        kind={channel?.kind}
        peerId={channel === null ? null : dmFace(channel, directory, member.id)?.id ?? null}
        peerStatusTone={peerStatus?.tone ?? null}
        peerStatusLabel={peerStatus?.label}
        agents={headAgents}
        onOpenAgents={noneTogether ? undefined : openAgents}
        agentsOpen={agentsPanel !== null}
        // 넣는 동안 명부가 먼저 바뀌어 더할 것이 없어져도, 펴진 목록의 문은 그대로 있다.
        onAddAgent={canAddAgent || adding !== null ? openAdding : undefined}
        addingAgent={adding !== null}
        addAgentRef={addAgentRef}
        directory={directory}
        onBack={backFromHeader}
        onOpenMenu={openMenu}
        // 정보 페이지는 종류를 알 때만 연다 — 채널 목록이 오기 전에는 무엇의 정보인지 모른다(알약은 단추가 아니라 이름만 선다).
        onOpenInfo={channel !== null ? openName : undefined}
        // 돋보기는 종류를 알 때만 선다 — 안내문이 「이 채널에서」인지 「이 대화에서」인지 모른다(⋮ 시트의 정보 행과 같은 규칙).
        onOpenSearch={channel !== null ? convSearch.open : undefined}
        searchRow={
          convSearch.active ? (
            <ConversationSearchRow
              query={convSearch.query}
              onChangeQuery={convSearch.setQuery}
              onSubmit={convSearch.submit}
              onFocus={convSearch.refold}
              onClose={convSearch.close}
              onWipe={convSearch.wipe}
              isDm={isDirectConversation(channel?.kind)}
              directory={directory}
              personId={convSearch.authorMemberId}
              personLabel={searchAuthorLabel}
              dateLabel={searchDateLabel}
              onClearPerson={() => convSearch.setAuthorMemberId(null)}
              onClearDate={() => convSearch.setDateFilter(null)}
              searching={convSearch.searching}
              tooShort={convSearch.tooShort}
              count={convSearch.view === 'list' ? convSearch.count : null}
            />
          ) : undefined
        }
        band={band}
        onReconnect={reconnect ? reconnectNow : undefined}
        onBannerInset={setBannerInset}
      >
      {/* 워크스페이스 전역 집계 한 줄. 살아 있는 작업이 없으면 **아무것도 그리지
          않는다** — 빈 띠도 남기지 않는 것이 이 줄의 계약이고, 그래서 이 자리는
          컴포저 액세서리 스택이 아니다(`AdeSummaryLine` 머리말의 세 근거). */}
      {isSurfaceProvided('ade') ? ( <AdeSummaryLine onPress={openAde} />
                  ) : null}
      </ConversationHeader>
      </View>
      {/* 결과 목록 면이 대화를 덮는 동안 대화(목록·컴포저)는 화면 낭독에서 뺀다(#5364): 불투명한 면 뒤의 보이지 않는 행에 낭독 초점이 닿지 않게. 머리(검색 줄)는 이 틀 **밖**
          형제라 그대로 닿는다 — 그래서 면에 `accessibilityViewIsModal` 을 걸지 않는다(그러면 형제인 검색 줄까지 낭독에서 빠진다). 레이아웃에는 영향이 없다(`flex: 1`).
          스레드 판이 열려 있는 동안에도 같은 조건으로 뺀다(#5544): 판은 이 틀 위에 겹쳐 그려지는 불투명한 면(`ThreadPanel` 의 `overlay`)인데, 안 빼면 판 뒤의 보이지 않는 채널 입력창·보내기 단추에
          낭독 초점이 닿는다 — 스레드에 답한다고 믿고 채널에 보낼 수 있다(채널 컴포저의 `composer-input`·`composer-send` 가 스레드 컴포저와 같은 id 로 접근성 계층에 함께 섰다). 한 조건이 목록과 채널
          입력창을 함께 뺀다. iOS 는 `accessibilityElementsHidden`, Android 는 `importantForAccessibility="no-hide-descendants"` 다(`ShellChrome` 의 `coveredProps` 와 같은 쌍). */}
      <View
        style={styles.layoutFill}
        accessibilityElementsHidden={layoutCovered}
        {...(layoutCovered ? HIDE_DESCENDANTS_ANDROID : null)}
        testID="conversation-layout-wrap">
      <ConversationLayout
        resetPanel={convSearch.active}
        holdDown={unfold.holdDown}
        // 찾는 동안 아래에는 유리 알약만 선다 — 뒤의 대화가 그대로 비친다.
        floor={floor}
        list={
          <>
            <SpreadPane side="timeline" spread={searchSpread} testID="conversation-timeline-pane">
            <Timeline
              projectNews={newsRoom(channel) && timelineHoldsThisChannel ? timeline.projectNews : undefined}
              onOpenWorkItem={onOpenWorkItem}
              approvalGates={approvalGates}
              approvalReceipts={approvalReceipts}
              approvalOffline={!gates.canDecide}
              // 원장 표면이 없는 서버에서는 「다시 연결되면 여기서」가 거짓말이
              // 된다 — 코어가 그 갈래를 오프라인보다 앞에 두는 이유이고, 이
              // 사실은 이 훅만 안다.
              approvalsProvided={approvalsProvided}
              onApprovalSettled={onApprovalSettled}
              messages={displayedMessages}
              directory={directory}
              status={timeline.status}
              channelKind={channel?.kind}
              channelArchived={channel?.archivedAtMs !== undefined}
              viewingThreadId={thread !== null && appForeground ? thread.id : null}
              requestThoughts={dmAgent !== null}
              peer={peer}
              peerOnlyMine={peerOnlyMine}
              peerSilent={dmHint !== null}
              dmGroup={dmGroup}
              lastReadSeq={boundary?.lastReadSeq ?? null}
              unreadCount={boundary?.unreadCount ?? 0}
              pending={timeline.pending}
              echoPins={timeline.echoPins}
              serverOffsetMs={timeline.serverOffsetMs}
              working={working}
              dockedRuns={dockedRuns}
              workBelow={workBelow}
              onOpenWork={onOpenWork}
              workOpensAgents={workOpensAgents}
              asking={asking}
              reactions={timeline.reactions}
              pins={timeline.pins}
              onVisibleSeqRange={timeline.noteVisibleRange}
              // 링크 카드(#4883) — 목록이 줄마다 자기 메시지의 카드를 유도한다.
              unfurls={timeline.unfurls}
              channels={allChannels}
              originRefs={timeline.originRefs}
              onVisibleMessages={timeline.resolveVisibleOrigins}
              myMemberId={member.id}
              loadingOlder={timeline.loadingOlder}
              reachedStart={displayedReachedStart}
              // 「연결 복구 중」은 사람이 보는 띠가 선 동안이다 — 끊긴 첫 1초(띠가 조용한 동안)에는 당김 문이 바뀌지 않는다(#4949).
              realtimeConnected={!recovering}
              nowMs={nowMs}
              actions={actions}
              selfSendToken={selfSendToken}
              onStartReached={onStartReached}
              onRefresh={refreshTimeline}
              onRetry={reload}
              onResend={onResend}
              onResendPending={onResendPending}
              onResendAll={onResendAll}
              onDiscardPending={onDiscardPending}
              failureKinds={failureKinds}
              failures={failures}
              onDiscardAll={onDiscardAll}
              onDiscardWaiting={onDiscardWaiting}
              onPencil={onPencil}
              pencilBlocked={composerFilled}
              jumpTarget={jumpTarget ?? undefined}
              searchHighlight={searchHighlight}
              onJumpMissed={onJumpMissed}
              onJumpLanded={clearJumpNotice}
              detachedWindow={timeline.windowState !== null}
              hideJumpLatest={convSearch.view === 'hit' || convSearch.view === 'list'}
              onReturnToLatest={timeline.exitWindow}
              onReaderTookList={onReaderTookList}
              // 목록 꼬리는 모든 대화 · 모든 글자 크기에서 12pt 다(#6149 · #8126). 컴포저 위 여백 8pt 와 합쳐 20pt 를 지킨다.
              tailGap={tailGap}
              headerContent={topNotice}
              bottomOverlay={railOverlay}
              contentTopInset={(dmSight && !convSearch.active ? dmListInset(insets.top, fontScale) : headerInset) + topBandClearance}
              bottomInset={insets.bottom}
              dmSight={dmSight}
              topPillInset={floatTop}
              summary={summary}
              // 위 「안읽음으로」·아래 「최신으로」 (#1892). 위 필의 N 은 위의
              // 동결 스냅샷(`unreadCount`) 그대로다 — 구분선과 같은 수.
              jumpPills
              // 이 화면은 방을 옮길 때 목록을 언마운트하지 않는다. 필의 판정과
              // 진입 앵커를 방의 정체성에 묶는 값이다(#1892 R1 H-1).
              channelId={channelId}
            />
            </SpreadPane>
            {unfold.mounted ? (
              <SpreadPane side="fold" spread={searchSpread} over testID="conversation-search-pane">
                <ConversationSearchFold
                  hits={unfold.hits}
                  query={unfold.query}
                  messages={foldMessages}
                  directory={directory}
                  myMemberId={member.id}
                  channelKind={channel?.kind}
                  dmGroup={dmGroup !== null}
                  nowMs={nowMs}
                  topInset={headerInset + topBandClearance}
                  tailGap={tailGap}
                  currentId={convSearch.currentId}
                  shown={searchSpread.shown === 'fold'}
                  hasMore={convSearch.hasMore}
                  loadingMore={convSearch.loadingMore}
                  moreFailed={convSearch.moreFailed}
                  onLoadMore={convSearch.loadMore}
                  onRetryMore={convSearch.retry}
                  onPick={convSearch.pick}
                  onReflow={searchSpread.reflow}
                />
              </SpreadPane>
            ) : null}
          </>
        }
        composer={
          <>
            {/* 찾는 동안 컴포저 **자리**에 좁히기 · 넘기기 알약이 선다(#5364 · #8126). 컴포저는 걷지 않고 **숨긴다**(`display: 'none'`) — 마운트가 유지돼서 쓰던
                글·첨부·답글 머리말이 그대로고, 검색을 끝내면 그 자리에서 돌아온다. 아래의 고지와 읽는 줄은 찾는 동안 알약 위에 떠서 선다 — 흐름에 끼면 접고 펼치는
                사이에 목록 칸의 높이가 바뀐다. */}
            <View pointerEvents="box-none" style={convSearch.active ? styles.searchNotice : undefined}>
            {/* 점프가 빈손으로 돌아온 자리. **하나뿐이다** (#1196). 인용·고정·세션 앵커·검색 진입 넷이 같은 고지를 쓴다 — 같은 사실("이 화면에 그 줄이 없다")을
                두 가지 모양으로 말할 이유가 없고, 두 벌을 그릴 수도 없다(같은 한 번에 같은 문장이 **두 줄** 선다).

                ## 자리는 입력창 바로 위다 (#5384)
                이 고지는 목록의 **맨 위**(스크롤 안)에 서 있었다. 그런데 점프를 건 사람은 거의 언제나 **바닥**에 있다 — 홈 검색 결과를 눌러 대화가 바닥에서 열렸거나, 대화 안
                검색 목록에서 돌아왔다. 읽기 상한(300줄, `jumpSeek.ts`)을 넘어 물러난 점프의 끝 고지가 안 보이면 「오래된 결과를 눌렀는데 아무 일도 없다」가 된다. 그래서 읽는
                줄(`JumpSeekLine`)과 **같은 자리**, 곧 입력창 바로 위 도크다. 이 자리는 컴포저 묶음을 숨기는 틀 **밖**이라(`COMPOSER_HIDDEN`) 대화 안 검색 중에도 이동 막대 바로
                위에 보인다. 읽는 줄과 동시에 서지 않는다(읽는 동안은 고지가 없고, 끝난 뒤에는 줄이 없다).

                ## 실패가 아니라 **사실 진술**이다 (design-review H-5)
                사람이 인용을 눌렀고, 원본은 존재하며, 아직 안 불러왔을 뿐이다. 빨간 상자(`FailureBanner` = dangerSurface + dangerBorder)는 「내가 뭔가 잘못했다」를 말한다.
                `atoms` 에 이 경우를 위한 컴포넌트가 이미 있었다 — `NoticeBlock`, 독스트링 그대로 *"A statement of fact that is not a failure … Deliberately has no retry and no
                danger colour."*

                닫는 길도 준다. `NoticeBlock` 의 `onDismiss` 독스트링이 「영수증인 알림에만」이라고 못박아 두었는데, 이 줄은 정확히 그것이다: 사람이 방금 한 동작(결과·인용 탭)에
                대한 답이고, 한 번 읽으면 영영 붙어 있을 이유가 없다. 점프가 성공하면 스스로도 물러난다(`clearJumpNotice`). 닫기는 **뒤에 걸린 기다림도 접는다**(`cancelJump`,
                #1209 리뷰 Medium): 이 상자는 「그 줄이 오면 데려간다」는 의도를 함께 들고 있으므로, 상자를 물리는 것이 곧 그 의도를 무르는 것이다. */}
            {jumpMissed ? (
              <View style={styles.notice} testID="jump-missed-dock">
                <NoticeBlock
                  headline={jumpMissed.headline}
                  detail={jumpMissed.detail}
                  onDismiss={cancelJump}
                  testID="jump-missed"
                />
              </View>
            ) : null}
            {/* 불러온 범위 밖 점프가 그 자리까지 읽는 동안의 한 줄(#5383): 「찾는 중 · 취소」/「다시 시도 · 닫기」. **숨기는 틀 밖**에 둔다 - 대화 안 검색에서
                결과(또는 ↑ ↓)를 눌러 읽는 동안에도 보여야 하고, 컴포저 묶음은 그때 숨는다. 위의 `jump-missed` 와 동시에 서지 않는다(읽는 동안은 고지가 없고,
                끝난 뒤에는 줄이 없다). 검색 중이 아니면 컴포저 묶음 맨 위, 곧 입력창 바로 위다. */}
            {seek !== null ? (
              <JumpSeekLine
                failed={seek.failed}
                onCancel={dismissSeek}
                onRetry={onSeekRetry}
                onDismiss={dismissSeek}
              />
            ) : null}
            </View>
            {convSearch.active ? (
              <ConversationSearchBar
                open={convSearch.view === 'hit'}
                position={convSearch.position}
                canOlder={convSearch.canOlder}
                canNewer={convSearch.canNewer}
                loadingMore={convSearch.loadingMore}
                onOlder={convSearch.older}
                onNewer={convSearch.newer}
                onRefold={convSearch.refold}
                directory={directory}
                people={searchPeople}
                personId={convSearch.authorMemberId}
                personLabel={searchAuthorLabel}
                dateLabel={searchDateLabel}
                onPickPerson={convSearch.setAuthorMemberId}
                onPickDate={convSearch.setDateFilter}
                onOpenSheet={setSearchSheet}
                recents={convSearch.query === '' && !convSearch.hasFilter ? convSearch.recent : NO_RECENTS}
                onPickRecent={convSearch.pickRecent}
              />
            ) : null}
            <View pointerEvents="box-none" style={convSearch.active ? COMPOSER_HIDDEN : undefined} testID="conversation-composer-stack">
            {/* 입력창 위, 모든 줄의 맨 위 (#2945, Q1 「입력창 위 채널당 한 장」).
                타임라인 꼬리가 아니라 여기인 이유는 PR 「시안과의 차이」 표. */}
            {aiCard !== null && aiCard.channelId === channelId ? (
              <AiConnectCard
                line={aiCard.line}
                mine={{workspaceId, memberId: member.id}}
                offline={!networkOnline}
                onClose={closeAiCard}
                foldForKey={composerKeyBlocked}
              />
            ) : null}
            {/* 승인 대기와 연결 안내. */}
            <ConversationActivityRail
              rail={docked ? null : activeRail}
              turns={railTurns}
              runs={requestRuns}
              requesterIdByRunId={requesterIdByRunId}
              live={railLive}
              hushed={railQuiet}
              onSheetChange={dmSight ? setWorkOpen : undefined}
              openRef={openWork}
              opensAgents={workOpensAgents}
              directory={directory}
              renderStop={renderStop}
              stopOutcome={stopOutcome}
              onOpenActivity={isSurfaceProvided('ade') ? openAde : undefined}
            />
            {/* 결과는 컨트롤 밖에서, 줄보다 넓은 자리에 말한다. 「이미 끝났습니다」는
                실패가 아니라 답이므로 배너가 아니라 영수증과 같은 자리에 선다 —
                빨간 글씨와 재시도는 이미 이긴 경주를 다시 뛰라는 뜻이 된다. */}
            {stopOutcome ? (
              <Text
                style={[
                  styles.stopOutcome,
                  stopOutcome.outcome.kind === 'error' && styles.stopOutcomeError,
                ]}
                testID={`turn-stop-outcome-${stopOutcome.outcome.kind}`}>
                {stopOutcome.outcome.sentence}
              </Text>
            ) : null}
            {personalCall.notice ? (
              <Text
                style={[
                  styles.stopOutcome,
                  personalCall.notice.tone === 'error' && styles.stopOutcomeError,
                ]}
                accessibilityLiveRegion="polite"
                testID={`personal-call-notice-${personalCall.notice.tone}`}>
                {personalCall.notice.text}
              </Text>
            ) : null}
            <LongPressHint visible={hint.visible} onDismiss={hint.dismiss} newestAtMs={newestAtMs} />
            <AssistantRail key={channelId} rail={assistantRail} directory={directory} direct={!!dmSight}
              runs={requestRuns} requesterIdByRunId={requesterIdByRunId}
              covered={talkCovered || convSearch.active || !railLive}
              onOutcome={(runId, memberId, outcome) => {
                setStopOutcome({runId, memberId, outcome});
                nudgeRunProgress(channelId);
              }}
            />
            {door.locked ? (
              <LockedDock surface="composer" directory={directory} draftKey={channelDraftKey(channelId)} blockedPeerId={door.blockedPeerId} releasing={door.releasing} />
            ) : (
            <Composer
              hold={door.waiting}
              channel={channel}
              channelLabel={calledName}
              // 조사를 정하는 사실 (#1384): DM 의 title 은 방 이름이 아니라 상대
              // 이름이라 「hermes에」가 아니라 「hermes에게」여야 한다. 상대가 명부에 없어
              // 「나간 멤버」여도 사람이다. 명부를 받는 중의 「불러오는 중」만 사람 이름이
              // 아니라서 에가 맞다(`channelLabelParts.kind`).
              recipient={recipientKind}
              directory={directory}
              viewerHumanId={member.id}
              dmAgent={dmAgent}
              dmHint={dmHint}
              // 승인 컨트롤과 **같은 신호**다. 전송도 REST POST 이므로 레일이
              // 재연결 중이라는 사실은 「보낼 수 있는가」에 답하지 않는다 —
              // 옛 배선(`railStatus === 'disconnected'`)이 답한다고 주장했을
              // 뿐이다. 근거는 `useOnline.ts` 머리말, 판정은 `Composer` 의
              // `offline` prop 주석에 있다.
              offline={!gates.canSend}
              offlineNote={composerNote}
              draftKey={channelDraftKey(channelId)}
              attachmentTarget={{workspaceId, channelId}}
              quote={quote}
              onRestoreQuote={setQuote}
              onRestoreReply={restoreReply}
              onCancelQuote={onCancelQuote}
              replyTarget={replyTarget}
              onCancelReply={cancelReply}
              inputRef={composerInputRef}
              onTyping={onTyping}
              onSend={onSend}
              onSlashCommand={onSlashCommand}
              onKeyBlockedChange={setComposerKeyBlocked}
              // 이모티콘·GIF 는 입력창 위 미리 보기에 올려 글과 함께 보낸다(#5452). 답글 머리말이 걸려 있어도 같고(#5490), 스레드 입력창(`ThreadPanel`)도 켠다.
              expressionBundle
              onOpenAgentInvite={
                onOpenMemberAdd &&
                channel &&
                canOpenChannelAgentInvite(
                  memberFor(directory, member.id)?.role,
                  channel.kind,
                  channel.archivedAtMs !== undefined,
                )
                  ? ({onAfterClose}) =>
                      onOpenMemberAdd({
                        id: channel.id,
                        name: channel.name ?? title,
                        kind: channel.kind === 'private' ? 'private' : 'public',
                        afterCreate: false,
                        initialTab: 'agents',
                        onAfterClose,
                      })
                  : undefined
              }
            />
            )}
            </View>
          </>
        }
      />
      {convSearch.note !== null ? (
        <ConversationSearchNotePill
          note={convSearch.note}
          filtered={convSearch.hasFilter}
          onClearFilters={convSearch.clearFilters}
          onContinue={convSearch.continueSearch}
          onRetry={convSearch.retry}
        />
      ) : null}
      </View>
      </View>

      {convSearch.active && searchSheet === 'person' ? (
        <ConversationSearchPersonSheet
          memberIds={searchPersonIds}
          directory={directory}
          selfMemberId={member.id}
          selectedMemberId={convSearch.authorMemberId}
          onPick={convSearch.setAuthorMemberId}
          onClose={() => setSearchSheet(null)}
        />
      ) : null}

      {convSearch.active && searchSheet === 'date' ? (
        <ConversationSearchDateSheet
          selectedDate={convSearch.dateFilter}
          nowMs={nowMs}
          onPick={convSearch.setDateFilter}
          onClose={() => setSearchSheet(null)}
        />
      ) : null}

      {thread ? (
        <ThreadPanel
          dmAgent={dmAgent}
          channelKind={channel?.kind}
          dmGroup={dmGroup}
          root={thread}
          pencilClientMsgId={threadRequest?.pencilClientMsgId}
          workspaceId={workspaceId}
          channelId={channelId}
          landOn={threadLanding ?? undefined}
          agents={threadAgents}
          place={threadPlace}
          notice={
            notificationNotice?.inThread
              ? {
                  text: notificationNotice.text,
                  onDismiss: dismissNotificationNotice,
                }
              : undefined
          }
          timeline={timeline}
          directory={directory}
          channels={allChannels}
          myMemberId={member.id}
          approvalGates={approvalGates}
          asking={asking}
          approvalReceipts={approvalReceipts}
          approvalsProvided={approvalsProvided}
          onApprovalSettled={onApprovalSettled}
          onOpenMessage={openApprovalMessage}
          onOpenWorkRequest={onAskMac}
          nowMs={nowMs}
          onClose={closeThread}
          followable={threadsAreFollowable(channel?.kind)}
          onReplySent={bumpSelfSend}
          onOpenProfile={showMemberProfile}
          covered={person !== null && person.view !== 'card'}
          onReaderTookList={onReaderTookList}
          memory={
            boundary !== null && memoryEligible
              ? {
                  sinceSeq: boundary.lastReadSeq,
                  headSeq: memoryHeadSeq,
                  onOpenEvidenceOutside: openMemoryEvidence,
                }
              : undefined
          }
        />
      ) : null}

      {/* 스레드보다 **뒤에** 선다. 둘이 동시에 열릴 수 있는 경로는 없지만(스레드가
          열려 있으면 요약 줄은 그 밑에 있다) DOM 순서가 곧 층이므로, 나중에 어느
          쪽이 위인지 묻게 되는 날 답은 「방금 연 것」이어야 한다.

          `onOpenConversation` 이 없으면 목록을 아예 세우지 않는다. 확대할 곳이
          없는 카드 목록은 훑을 수만 있는 목록이고, 그것은 이 층이 존재하는 이유가
          아니다 — 셸이 아닌 곳에서 이 화면을 쓰는 호출자(측정 하네스)에게 목록만
          떠 있는 상태를 만들어 주지 않는다. */}
      {/* 고정 목록. 스레드보다 뒤, 작업 목록보다 앞 — 층은 JSX 순서다.
          누르면 이 화면은 물러나고 `jumpTarget` 이 그 줄로 데려간다. */}
      {pinsOpen ? (
        <PinListPanel
          pins={timeline.pins}
          status={timeline.pinsStatus}
          directory={directory}
          nowMs={nowMs}
          onJump={onJumpToPinned}
          onClose={closePins}
          onRetry={timeline.reloadPins}
        />
      ) : null}

      {/* 정보 페이지. 고정 목록 뒤 — 층은 JSX 순서다. 사진 뷰어는 아래 맨 끝이라 페이지 **위에** 선다(닫으면 이 페이지로 돌아온다). */}
      {nameMenu && canStartGroup && peer && (
        <DirectNameMenu peer={peer} directory={directory} onProfile={openInfo} onAdd={addPeople} onClose={() => setNameMenu(false)} />
      )}
      {infoOpen && channel !== null ? (
        <ConversationInfoPage
          group={groupRoom ? {
            channel: groupRoom, selfId: member.id, name: label?.group?.names ?? title,
            onAdd: canStartGroup && rosterReady ? addPeople : undefined,
          } : undefined}
          dmAgents={removableDmAgents(channel, directory)}
          onRemoveDmAgent={evictAgent}
          kind={channel.kind}
          title={title}
          agents={headAgents}
          directory={directory}
          items={infoItems}
          confirmingLeave={infoActions.confirmingLeave}
          isPending={isInfoActionPending}
          error={infoActions.error}
          leave={infoActions.leave}
          onRun={runInfo}
          onConfirmLeave={infoActions.confirmLeave}
          onCancelLeave={infoActions.cancelLeave}
          dmLeave={infoActions.dmLeave}
          onConfirmDmLeave={infoActions.confirmDmLeave}
          onCancelDmLeave={infoActions.cancelDmLeave}
          onClose={closeInfo}
          peer={counterpart}
          peerOnlyMine={peerOnlyMine}
          status={peerStatus}
          nowMs={nowMs}
          roleLabels={roleLabels}
          subtitle={headerSubtitle}
          topic={normalizeChannelTopic(channel.topic ?? '')}
          onOpenAgent={
            peer?.kind === 'agent' && onOpenAgent
              ? () =>
                  onOpenAgent({
                    memberId: peer.id,
                    displayName: peer.displayName,
                    handle: peer.handle,
                  })
              : undefined
          }
          onEnlargeAvatar={setAvatarViewer}
          editor={{workspaceId, memberId: member.id}}
          // 프로필의 빠른 동작과 줄(#8126). 고정 목록 · 검색은 이 페이지 **밑**의 층이라 페이지를 걷고 연다.
          huddle={{channelId, selfMemberId: member.id}}
          onOpenSearch={() => {
            closeInfo();
            convSearch.open();
          }}
          pins={{
            count: timeline.pinsStatus === 'ready' ? pinCount : null,
            onOpen: () => {
              closeInfo();
              openPins();
            },
          }}
          dmAgentAdd={door.locked ? undefined : {
            calls: agentCalls,
            onWritten: () => {
              closeInfo();
              focusComposer();
            },
          }}
          onAddMember={
            onOpenMemberAdd &&
            canOpenChannelAgentInvite(
              memberFor(directory, member.id)?.role,
              channel.kind,
              channel.archivedAtMs !== undefined,
            )
              ? () => {
                  closeInfo();
                  onOpenMemberAdd({
                    id: channel.id,
                    name: channel.name ?? title,
                    kind: channel.kind === 'private' ? 'private' : 'public',
                    afterCreate: false,
                    initialTab: 'people',
                  });
                }
              : undefined
          }
          covered={picking || (mediaOpen && mediaAvailable)}
          media={
            mediaAvailable
              ? {workspaceId, channelId, onOpen: openMedia}
              : undefined
          }
        />
      ) : null}

      {picking && canStartGroup && channel && onOpenConversation && (
        <NewConversationPage from={channel} onClose={() => setPicking(false)}
          onOpenConversation={(id, name) => {
            closeInfo();
            onOpenConversation(id, name);
          }} />
      )}

      {/* 「사진 · 동영상」 페이지(#7678). 정보 페이지 뒤 — 대화 정보에서 열면 그 위에 쌓이고 닫으면 정보 페이지로 돌아온다. */}
      {mediaOpen && mediaAvailable ? (
        <ChannelMediaPage
          workspaceId={workspaceId}
          channelId={channelId}
          directory={directory}
          nowMs={nowMs}
          archived={channel?.archivedAtMs !== undefined}
          onClose={closeMedia}
        />
      ) : null}

      {adeOpen && onOpenConversation && isSurfaceProvided('ade') ? (
        <AdeControlPanel
          onClose={closeAde}
          onOpenChannel={onOpenConversation}
          onOpenAnchor={onOpenAdeAnchor}
        />
      ) : null}

      <ConversationMoreMenu
        open={rowActions.active !== null}
        origin={menuOrigin}
        title={title}
        kind={channel?.kind}
        pinCount={timeline.pinsStatus === 'ready' ? pinCount : null}
        onOpenPins={openPins}
        onOpenInfo={channel !== null ? openInfo : undefined}
        onDelegateWork={delegateWork}
        items={menuItems}
        confirmingLeave={rowActions.confirmingLeave}
        isPending={rowActions.isPending}
        error={rowActions.error}
        leave={rowActions.leave}
        onRun={runMenuAction}
        onConfirmLeave={rowActions.confirmLeave}
        onCancelLeave={rowActions.cancelLeave}
        dmLeave={rowActions.dmLeave}
        onConfirmDmLeave={rowActions.confirmDmLeave}
        onCancelDmLeave={rowActions.cancelDmLeave}
        rename={rowActions.rename}
        onConfirmRename={rowActions.confirmRename}
        onClearRenameFailure={rowActions.clearRenameFailure}
        onClose={closeMenu}
      />

      {agentsPanel !== null && channel !== null && !noneTogether ? (
        <DmAgentsPanel
          workspaceId={workspaceId}
          channel={channel}
          directory={directory}
          agents={together}
          selfMemberId={member.id}
          canAdd={canAddAgent}
          onSeated={() => void refetchRoom()}
          calls={agentCalls}
          answers={agentAnswers}
          pill={agentsPanel.pill}
          onRemove={evictAgent}
          onEnterDm={enterPersonDm}
          onWritten={focusComposer}
          onClose={closeAgents}
        />
      ) : null}
      {adding !== null && channel !== null ? (
        <AgentAddDrop
          workspaceId={workspaceId}
          channel={channel}
          directory={directory}
          selfMemberId={member.id}
          calls={agentCalls}
          head={adding.head}
          onSeated={() => void refetchRoom()}
          onWritten={focusComposer}
          onClose={closeAdding}
        />
      ) : null}

      {person !== null ? (
        <PersonLayer
          key={person.memberId}
          person={person}
          onChange={setPerson}
          workspaceId={workspaceId}
          channelId={channelId}
          selfMemberId={member.id}
          peerId={peer?.id ?? null}
          dms={groups.dms}
          directory={directory}
          online={networkOnline}
          nowMs={nowMs}
          roleLabels={roleLabels}
          onOpenInfo={openInfo}
          onEnter={enterPersonDm}
          onDelegateWork={onDelegateWork}
          onOpenAgent={onOpenAgent}
          onOpenSettings={onOpenSettings}
          onEnlargeAvatar={setAvatarViewer}
        />
      ) : null}

      {avatarViewer !== null ? (
        <AvatarViewer
          uri={avatarViewer.uri}
          label={avatarViewer.label}
          onClose={closeAvatarViewer}
        />
      ) : null}

      {liveActivityLedger !== null ? (
        <RunLedgerSheet
          progress={liveActivityLedger}
          directory={directory}
          onClose={closeLiveActivityLedger}
        />
      ) : null}
      <HoldDimLayer />
    </Screen>
    </DecisionStageScope>
    </MakeLandingContext.Provider>
    </ChannelAudienceContext.Provider>
    </TypingLiveBar>
  );
}

const buildStyles = (color: Palette) => StyleSheet.create({
  notice: {padding: space.md},
  searchNotice: {position: 'absolute', left: space.md, right: space.md, bottom: '100%', borderRadius: ds2Radius.card, backgroundColor: color.surface},
  /** 머리 · 요약 줄 · 목록의 틀(#4292). `Screen` 의 남은 높이를 다 쓴다 — 이 틀 안에서만 머리의 `zIndex` 가 겨룬다. */
  column: {flex: 1},
  /** 대화 틀(목록 + 컴포저)을 낭독에서 뺄 수 있게 감싼 한 겹 — 레이아웃은 그대로다(#5364). */
  layoutFill: {flex: 1},
  headerOverlay: {position: 'absolute', top: 0, left: 0, right: 0, zIndex: 1,},
  /**
   * 시안 A `.a-conv{background:linear-gradient(180deg,var(--bgTop) 0,var(--surface) 210px)}`
   * (다크는 `var(--bgMid) 220px`). 머리 유리가 비치는 바닥이다. 210/844 ≈ 25%.
   * `Screen` 의 위 안전 영역 여백은 머리가 자기 유리 안에서 진다.
   */
  screen: {
    paddingTop: 0,
    ...conversationGround(color),
  },
  /**
   * 중단의 결과 한 줄. 활동 줄과 입력창 사이, 방금 누른 버튼 바로 아래다 —
   * 토스트가 아니라 제자리 문장인 이유는 그것이 판단의 근거 옆이기 때문이다.
   */
  stopOutcome: {
    paddingHorizontal: SAFE_GUTTER,
    paddingTop: space.xs,
    paddingBottom: space.xs,
    fontSize: font.meta,
    color: color.textMuted,
    lineHeight: 18,
  },
  // 「이미 끝났습니다」는 이 색을 쓰지 않는다. 실패가 아니라 답이다.
  stopOutcomeError: {color: color.danger},
});

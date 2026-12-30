import {
  expressionAltText,
  expressionMessageModel,
  tokenizeExpressionReaction,
} from '@momo/core/features/expressions/message';
import {useExpressionItems} from '../expressions/ExpressionProvider';
import {ExpressionImage} from '../expressions/ExpressionImage';
import {hasProfileAvatarPreview} from '@momo/core/features/approvals/avatarPreview';
import {messageEditDraftKey} from '../../lib/entryDrafts';
import {haptics, hapticScope, type HapticEvent} from '../../lib/haptics';
import {presentShareSheet} from '../../lib/shareSheet';
import {missingMemberLabelKey} from '@momo/core/features/workspace/directory';
import {ThreadSummaryContent, useThreadSummaryView} from './ThreadSummary';
import {
  threadRollup,
  uuidEq,
  type AgentRunProgress,
  type Channel,
  type Message,
  type ThreadRollup,
} from '@momo/core/lib/api';
import {originRefStub, resolvedOriginRef, type ResolvedMessageRef} from '@momo/core/features/timeline/originRef';
import {messageMayHaveUnfurls, type MessageUnfurl} from '@momo/core/features/timeline/unfurl';
import {
  applySignalControlResult,
  formatSignalSummary,
  parseSignalMessage,
  resolveSignalState,
  resolveSignalStatusLine,
  resolveSignalViewerMembership,
  signalAvailableActions,
  type SignalControlAction,
  type SignalStateSnapshot,
} from '@momo/core/features/timeline/signal';
import {
  dayDividerLabel,
  dayDividerSegments,
  recoveryDividerLabel,
  recoveryDividerSegments,
  unreadDividerSegments,
  DIVIDER_SPACE,
  DIVIDER_TONE,
  type DividerSegment,
  type DividerTone,
  type RecoverySource,
} from '@momo/core/features/timeline/divider';
import {
  memberFor,
  memberNameParts,
  type Directory,
} from '@momo/core/features/workspace/directory';
import {
  formatCount,
  formatMicroUsd,
  formatPayloadRow,
  formatToolVerb,
  frameSentence,
  TURN_STATUS_KEYS,
  APPROVAL_STATUS_KEYS,
  type AgentApprovalAction,
  type AgentApprovalCard,
  type AgentCardModel,
} from '@momo/core/features/timeline/agentCardModel';
import {
  ACTION_RESULT_SECRET_ONCE_KEY,
  actionResultStatusLabel,
  actionResultStatusNote,
  actionResultTitle,
  type ActionResultStatus,
  type AgentActionResultCard,
} from '@momo/core/features/timeline/actionResultCard';
import {
  approvalRoleCopy,
  roleRequiredCopy,
} from '@momo/core/features/approvals/actionRole';
import {actionDestination} from '@momo/core/features/commands/serverActions';
import {
  artifactNote,
  isProvisional,
  rowPresentation,
  type ArtifactState,
} from '@momo/core/features/timeline/rowModel';
// 살릴 본문이 실제로 있는가. 웹이 #1465 에서 세운 판정을 #1478 이 코어로 올렸다.
// 이 행이 쓰던 `body !== ''` 는 그보다 한 칸 좁았다 — 공백만 있는 본문이 칸을 얻어
// 빈 줄을 그렸다. 왜 `trim()` 인지는 그 파일 머리말에.
import {hasRenderableBody} from '@momo/core/features/timeline/bodySlot';
import {artifactTitleText, diffFilePathText, isTruncated, omittedFileCount} from '@momo/core/features/timeline/artifacts';
import type {ArtifactPresentation} from '@momo/core/features/timeline/artifacts';
import {attachmentMetaLine, attachmentPreviewLine, showsInlinePreview} from '@momo/core/features/attachments/model';
import {deletedFoldRef} from '@momo/core/features/timeline/deletedFold';
import {canQuoteMessage} from '@momo/core/features/timeline/quote';
import type {QuoteBlock as QuoteBlockModel} from '@momo/core/features/timeline/quote';
import {
  canDeleteMessage,
  canEditMessage,
  canPinMessage,
  canReactToMessage,
  canReplyToMessage,
  canReportMessage,
  echoAtMs,
  hasAnyAction,
  type MessageActionAvailability,
  type PendingMessage,
} from '@momo/core/features/timeline/model';
import {
  PIN_ROW_MARK_KEY,
  pinActionLabelKey,
} from '@momo/core/features/timeline/pins';
import {streamStopMarkKey} from '@momo/core/features/timeline/streamStop';
import {
  deleteFailureKey,
  editFailureKey,
  pinFailureKey,
  reactionFailureKey,
} from '@momo/core/features/timeline/actionCopy';
import {reactionLayout, reactionPillMetrics} from '@momo/core/features/timeline/reactionLayout';
import type {ReactionChip} from '@momo/core/features/timeline/reactions';
import type {MemoryEvidenceLink} from '@momo/core/features/memory/model';
import React, {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AccessibilityInfo,
  ActionSheetIOS,
  ActivityIndicator,
  Animated,
  Image,
  Keyboard,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type StyleProp,
  type TextStyle,
} from 'react-native';
import {GlassSurface} from '../../design/glass';
import {font, line, PRESSED_OPACITY, radius, reactionPill, SAFE_GUTTER, slopTo, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {landedFace, pressFace, ROW_FACE} from './rowFace';
import {bubbleFor, conversationFloor} from './bubble';
import {useBubbleChoice, usePalette, useStyles, useTheme} from '../../design/theme';
import {CONV_ICONS, CONV_ICON_SIZE} from '../../design/icons';
import {COPY_RECEIPT_MS, copyText} from './copy';
import {threadDraftKey, useDraftFilled} from './drafts';
import {makeRequestLine} from '@momo/core/features/expressions/makeRequestLine';
import {BubblePress, MessageBody, QuoteHeadBubble, bodyAffordances, openLink, type BubbleEdge, type QuoteHeadSpec} from './MessageBody';
import {bodyHasBubble, holdsSideChunk, mineTimeHost, standaloneQuoteHead, samePhoneShape, type PhoneShape, type SideTimeSpot} from './groupEnds';
import {BubbleSideMeta, otherChunkMaxWidth} from './BubbleSideMeta';
import {MessageActionSheet, timeLabel} from './MessageActionSheet';
import {holdDim} from './holdDim';
import {ApprovalsCheckingContext, DecisionFlightContext, HELD_HIDDEN, LeadReactContext, ListScrollLockContext, ThreadLeadContext, useHeldMessage} from './rowContexts';
import {LinkActionSheet} from './LinkActionSheet';
import {
  cardModelsFor,
  linkCardTarget,
  unfurlSpokenParts,
  UnfurlCards,
  useUnfurlShows,
  type LinkCardTarget,
} from './UnfurlCards';
import {useLinkPreviewPreference} from './linkPreviewPreference';
import {messageRowKey} from './rowViewability';
import {useReactionChipsMotion, type ReactionChipEntry, type ReactionChipPlay} from './reactionChipMotion';
import {
  ReactionChipLeaving,
  ReactionChipSlot,
  ReactionCountRoll,
  ReactionEmojiBump,
} from './ReactionChipMotionParts';
import {NO_UNFURLS} from './useMessageUnfurls';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import type {LocaleService} from '@momo/core/i18n';
import {useLocaleService} from '../../i18n/useLocaleService';
import {editedMark} from '@momo/core/features/timeline/editedLabel';
import {MessageEditorSheet} from './MessageEditorSheet';
import {SendFailureActions} from './SendFailureActions';
import {
  sendFailureReasonKey,
  type SendFailureKind,
} from '@momo/core/features/connection/sendFailure';
import {ReplyHomeLine} from './ReplyHomeLine';
import {OriginLine, originLineCopy} from './OriginLine';
import {replyHomeCopy} from '@momo/core/features/timeline/replyHomeCopy';
import {replyHomeLineOf} from '@momo/core/features/timeline/threadHome';
import {appNote} from './appVoice';
import {Avatar} from './Avatar';
import {withFaceOrigin, type FaceOrigin} from '../directory/faceOrigin';
import {ApprovalAvatarPreview} from './ApprovalAvatarPreview';
import {LINK_CARD} from './linkCardDesign';
import {bubbleColumn, bubbleStack, CONV, joinBody} from './convDesign';
import {AiConnectSuggestion} from './AiConnectSuggestion';
import {ExternalConnectSuggestion} from './ExternalConnectSuggestion';
import {SettingsOpenSuggestion} from './SettingsOpenSuggestion';
import {WorkRequestSuggestion} from './WorkRequestSuggestion';
import {
  TEAM_AI_DELEGATE_ACTION_PREFIX,
  TeamAiDelegateStrip,
  teamAiDelegateSpoken,
  useTeamAiDelegateSend,
} from './TeamAiDelegateStrip';
import {
  APP_NOTICE_ACTION_NAME,
  AppNoticeLine,
  TEAM_AI_CITATION_ACTION_PREFIX,
  TeamAiReplyMeta,
  appNoticeSpoken,
  teamAiCitationActions,
  teamAiReplySpoken,
} from './TeamAiReplyMeta';
import {appsOnWebUrl, useAppNotice, useAppsTailContext} from './appsTail';
import {
  GITHUB_NOTICE_ACTION_NAME,
  GITHUB_NOTICE_OPEN_KEY,
  GithubNoticeLine,
  githubNoticeFor,
  githubNoticeLabel,
} from './GithubNoticeLine';
import {teamAiReplyMetaFor} from '@momo/core/features/timeline/teamAiReply';
import {
  delegateButtonLabel,
  teamAiDelegateFor,
  type TeamAiDelegate,
  TEAM_AI_PROPOSAL_AUTHORITY_KEY,
  TEAM_AI_PROPOSAL_LABEL_KEY,
  teamAiCallNames,
  teamAiProposalLine,
} from '@momo/core/features/timeline/teamAi';
// 「먼저 제안」(ADR-0186 증보 v5 U-c, #4705): 아무도 부르지 않았는데 에이전트가 올린 카드의 표시는
// 카드 머리 제목 끝의 꼬리표(`approvalHeadTitle`)와 사유 줄의 이름표(`rationaleTag`: 팀 AI · 먼저
// 제안 · 평문의 세 갈래) 둘뿐이다. 웹과 같은 함수를 코어에서 읽는다.
import {
  approvalHeadTitle,
  resolveApprovalCard,
  rationaleTag,
} from '@momo/core/features/timeline/agentInitiative';
import {teamAiNameOf} from '@momo/core/features/settings/teamAiName';
import {MESSAGE_PREVIEW_LINK_LABEL} from '@momo/core/features/approvals/messagePreview';
import {
  ApprovalMessagePreview,
  MESSAGE_PREVIEW_ACTION_NAME,
  openableMessagePreview,
} from './ApprovalMessagePreview';
import {
  isWorkspaceWideAction,
  WORKSPACE_WIDE_LABEL,
  WORKSPACE_WIDE_NOTE,
  WORKSPACE_WIDE_VALUE,
} from '@momo/core/features/approvals/actionRows';

/** 팀 AI 줄이 아닐 때 넘기는 빈 이름 목록. 렌더마다 새 배열을 만들지 않는다. */
const NO_NAMES: readonly string[] = [];
import {
  commandSuggestCard,
  externalConnectSuggestion,
  type WorkRequestOpen,
} from '@momo/core/features/timeline/commandSuggest';
import {
  deadlinePassed,
  gateFor,
  type ApprovalGate,
  type ApprovalReceipt,
} from './approvalGate';
import {LandedTintFade, ReduceMotionRefContext} from './LandedTintFade';
import {canReplyBySwipe} from './replyTarget';
import {ReplySwipeContainer, ReplySwipeGuardContext} from './ReplySwipeContainer';
import {
  PRESS_VISUAL_DELAY_MS,
  REACTION_SPRING,
  REACTION_SPRING_REST,
  SEND_BUBBLE_START_SCALE,
  SEND_ARRIVE_EASE,
  SEND_ARRIVE_MS,
  SEND_ARRIVE_RISE_FACTOR,
  SEND_ARRIVE_RISE_FACTOR_HEAD,
  SEND_ARRIVE_UNMEASURED_HEIGHT,
} from '../../design/motion';
import {
  ARRIVAL_SURFACE_CHANNEL,
  hasArrived,
  holdArrival,
  markArrived,
  withinArrivalWindow,
} from './sendArrival';
import {useSlowSend} from './sendSlow';
import {SpreadBubbleKey} from './searchSpread';
import {lastLineCenterFromBottom, SEND_ACTIONS_ROOM, SEND_REASON_KEYS, type SendFailure} from './sendMark';
import {SendFailBelow, SendFailOver, SendFailSide, SendPendingMark, useSendMark, useSendTransition} from './SendMarks';
import {useReduceMotion} from '../../lib/useReduceMotion';

/** 표가 없는 표면(측정 하네스·검색 미리보기)에서 매번 새 Map 을 짓지 않으려고. */
const EMPTY_GATES: ReadonlyMap<string, ApprovalGate> = new Map();
import type {DecisionOutcome} from '@momo/core/features/timeline/approvalDecision';
import {
  ApprovalDecision,
  DEFAULT_DECISION_LEAD,
  type ApprovalDecisionHandle,
} from '../inbox/ApprovalDecision';
import {spawnHostGate} from '@momo/core/features/timeline/spawnHostChoice';
import {LinkOnce} from './LinkOnce';
import {BAR_CONTROL_MAX_SCALE, OutlineButton, Sentence} from '../../design/atoms';
import {AttachmentList} from '../attachments/AttachmentList';
import {notDeliveredNoticeKey} from '@momo/core/features/timeline/agentCall';
import {
  approvalCardNote,
  waitsForParticipant,
  type ApprovalNoteTone,
} from '@momo/core/features/timeline/approvalNote';
import {
  LOGIN_HANDOFF_ELSEWHERE_KEY,
  LOGIN_HANDOFF_IN_CONTROL_LEAD_KEY,
  loginHandoffOutcomeDetailKey,
  loginHandoffStatusKey,
  loginHandoffStoppedKey,
  loginHandoffTitle,
  loginHandoffWaitingKey,
  type LoginHandoffCard,
} from '@momo/core/features/timeline/loginHandoffCard';
import {
  COMPLETION_CHECK_OUTCOME_LABEL_KEY,
  COMPLETION_CHECK_TONE,
  COMPLETION_OUTCOME_LABEL_KEY,
  completionReportTitle,
  COMPLETION_OUTCOME_TONE,
  completionCheckCounts,
  completionRowChecks,
  formatElapsed,

  type CompletionCheckOutcome,
  type CompletionReportCard,
  type CompletionTone,
} from '@momo/core/features/timeline/completionReportCard';
import {quoteAccessibilityPhrase} from './Quote';
import {hiddenOpenLabel} from '@momo/core/features/moderation/hiddenLook';
import type {HiddenRun} from '@momo/core/features/moderation/hiddenRuns';
import {SHUT, soleRun, useHidden, useHiddenVerdict, useReveal, type Reveal} from '../moderation/hiddenContext';
import {focusOn, HiddenBubble, HiddenFace, HiddenNameMark, HideAgain, Settle, stackDrop} from '../moderation/HiddenRow';
import {useHiddenText} from '../moderation/useHiddenText';
import {useMaskCard} from '../moderation/maskCard';
import {useLongPress, type PressDragSink} from './useLongPress';
import {turnRecordRunId} from '@momo/core/features/timeline/cascadeModel';
import {MemoryProposalCards} from '../memory/MemoryProposalCard';
import {MemoryReceiptChip} from '../memory/MemoryReceiptChip';
import {MessageRunStatus, mayHaveException} from '../agents/MessageRunStatus';
import {agentOwnerName} from '@momo/core/features/agents/agentOwner';
import type {TriggerChip} from '@momo/core/features/agents/triggerChip';
import {useOpenDecisionStage} from '../decisionStage/openDecisionStage';
import {RequestStatusChip} from '../agents/RequestStatusChip';
import {RequestThinkingLine} from '../agents/RequestThinkingLine';
import type {RequestQuiet} from '../agents/workBelow';
import {RequestBundleCard} from './RequestBundleCard';
import {
  EXPRESSION_SET_ACTION_ID,
  type ExpressionSetApproval,
  type ExpressionSetPlanCard,
  type ExpressionSetResult,
} from '@momo/core/features/expressions/set';
import {
  EXPRESSION_SET_PLAN_ACTION_ID,
  expressionSetOfMessage,
  expressionSetPlanOfMessage,
  expressionSetResultOfMessage,
} from '@momo/core/features/expressions/setWire';
import {ExpressionPlanCard} from '../expressions/ExpressionPlanCard';
import {ExpressionSetApprovalCard} from '../expressions/ExpressionSetApprovalCard';
import {hasRequestBundle, phoneRequestBundle} from './requestLoop';
import {useApprovalBlockedLine} from '../connection/useApprovalBlockedLine';
import {
  buildMentionRenotifyInlineCopy,
  buildMentionRenotifyMenuItem,
  evaluateMentionRenotify,
} from '@momo/core/features/timeline/mentionRenotify';
import {useMobileMentionRenotifyForMessage} from './useMentionRenotify';

// =============================================================================
// One row of the conversation.
//
// Everything this file decides about MEANING it asks the core for: which card a
// message renders (`rowPresentation` — the approval > artifact > card
// precedence chain, which used to live inline in the web row and got the most
// important case backwards), what a turn's status is called
// (`TURN_STATUS_KEYS`), whether an artifact's numbers are final
// (`isProvisional`), what to say about it (`artifactNote`), how to write a
// count or a cost (`formatCount` / `formatMicroUsd`), and whether there is a
// thread under it (`threadRollup`). This file decides only how those answers
// look on a phone.
//
// ## 본문은 이 파일의 것이 아니다 (goal U4-a / #1048)
//
// 본문 렌더는 `MessageBody.tsx` 로 나갔다. 그 전까지 이 자리에는 이런 분기가
// 있었다:
//
//   body.includes('```') ? <CodeBlock text={body} /> : <Text>{body}</Text>
//
// 그리고 이 머리말에는 그것을 정당화하는 문단이 있었다 — *"전체 트리를 RN 에서
// 걷는 것은 이 배치가 함께 측정할 수 없고, 반쯤 걷다 모르는 부분을 버리는 트리는
// 메시지 내용을 조용히 지운다. 완전한 텍스트가 부분적인 마크업을 이긴다."*
//
// **그 판단이 실측으로 틀렸다.** U1 감사가 실기기에서 찍은 것(`md-01`)은
// 「마크업이 좀 덜 예쁘다」가 아니었다: 기술 답변에는 코드 펜스가 거의 항상 있고
// 분기 조건이 `includes('```')` 였으므로, **에이전트의 답 전체가 하나의 모노스페이스
// 상자**로 들어갔다 — 한국어 산문이 12px Menlo 로 조판되고, 셸 명령은 가로로
// 잘리고, `#` 와 별표와 펜스 마커가 글자로 남았다. 즉 옛 분기가 지키려던 바로 그
// 것(내용을 잃지 않는 것)을 옛 분기가 깨고 있었다.
//
// 부분적으로 걷는다는 걱정도 근거가 없었다: 코어 파서의 `Block`·`Inline` 은 닫힌
// 합집합이라 렌더러가 **모든** 갈래를 다루는지 컴파일러가 센다.
//
// ## Reactions are shown, not offered
//
// The chips render counts and whether I am in them, and they are NOT pressable
// in this batch: 메시지 액션 is the next one. A chip that looks like a button
// and does nothing is worse than a chip that looks like a label, so they are
// drawn as labels — no press feedback, no button role, nothing for a thumb to
// aim at and be refused by.
// =============================================================================


/**
 * **내 글은 이 규칙 밖이다 (#6187 — 시안 6 B1, owner 2026-11-30 확정, ADR-0189 증보 4).** 말풍선 배치의 내 글은 얼굴 · 이름 줄 없이
 * 오른쪽 끝에 서고, 시각은 묶음의 **마지막 줄** 말풍선 왼쪽 아래 칸(`BubbleSideMeta`)에 선다 — 느린 전송의 시계와 상태 칩도 그 칸이다.
 * 남의 글의 시각도 같은 결정으로 말풍선 오른쪽 아래로 옮겨 가지만 그것은 다음 이슈이고, 아래 규칙은 그때까지 남의 글과 「줄로 보기」 배치의 것이다.
 *
 * 시각이 서는 자리는 **묶음 머리 한 곳**이다 (#3386 — owner 2026-10-03, Buzz 기준).
 *
 * 이력: 감사 H-3 은 시각을 오른쪽 한 칸에, DS2-4(#2716)는 연속 행의 시각을 비어 있는
 * 아바타 칸에 세웠다. #3386에서 Buzz 기준 그룹화에 맞춰 좌측 개별 시각 표시를
 * 없애고 묶음 머리 한 곳으로 통일했다.
 *
 *   * **묶음 머리**: 이름 바로 뒤, 같은 줄(`Author` 의 `time`).
 *   * **연속 행**: 시각 없음. 본문이 이름 칸과 같은 x 에서 문단처럼 이어진다.
 *   * 개별 시각은 길게 누르기 시트 머리(`sheet-time`)와 접근성 라벨에 있다.
 *
 * 간격은 `CONTINUATION_GAP` 이 진다(아래).
 */

/**
 * 같은 작성자 묶음 안 두 행 사이의 실제 거리(pt). 코어 `ROW_SPACE.withinGroup`(12)은
 * 웹과 공유하는 값이라 건드리지 않고, 폰만 Buzz 처럼 문단 간격으로 줄인다. 위·아래
 * 패딩이 절반씩 문다. 시험이 상한(8)을 지킨다 — 다시 벌어지면 빨개진다.
 */
const CONTINUATION_GAP = 6;

// 묶음 바깥과 목록 끝은 기존 여백을 지키고 맞닿는 두 행만 간격을 나눠 갖는다.
function startsShape(startsGroup: boolean, shape?: PhoneShape) {
  return shape ? shape.shapePosition === 'first' || shape.shapePosition === 'single' : startsGroup;
}

/** `opens`: 모양은 윗글에 이어지지만 이름이 새로 서는 줄이다(펼친 묶음의 첫 줄, #8126). 위쪽은 붙이지 않는다. */
function joinedPadding(shape?: PhoneShape, opens = false) {
  if (!shape || shape.shapePosition === 'single') return undefined;
  const half = CONV.bubbleGap / 2;
  if (opens) return shape.shapePosition === 'last' ? undefined : {paddingBottom: half};
  if (shape.shapePosition === 'first') return {paddingBottom: half};
  if (shape.shapePosition === 'last') return {paddingTop: half};
  return {paddingVertical: half};
}

/**
 * 이어지는 행의 느린 전송 시계가 아바타 칸에서 서는 높이(#4455): 말풍선 첫 줄의 가운데. 본문 줄 높이는 글자 배율
 * (Dynamic Type — 메시지 본문은 상한이 없다, `atoms.tsx`)을 곱해서 자라므로 배율을 받는다. 배율 없이 `line.body` 로
 * 잡으면 배율 2 에서 시계가 첫 줄 가운데보다 ≈ 11pt 위에 선다(design-review r1 M3).
 */
export function slowMarkGutterTop(fontScale: number): number {
  return (
    CONTINUATION_GAP / 2 +
    CONV.bubblePadY +
    (line.body * fontScale - CONV_ICON_SIZE.clock) / 2
  );
}

/** 줄 보기 칩만 두 축 44다. 말풍선 알약은 가로를 이웃과 나눠 쓴다(ADR-0189 증보 8). */
const CHIP_SIZE = 32;

/** 칩을 44pt 로 만드는 슬롭 — 네 변 모두 같다(`CHIP_SIZE` 가 정사각 바닥이므로). */
const CHIP_SLOP = slopTo(CHIP_SIZE);
const CHIP_HIT_SLOP = {
  top: CHIP_SLOP,
  bottom: CHIP_SLOP,
  left: CHIP_SLOP,
  right: CHIP_SLOP,
} as const;

/**
 * `font.meta` 한 줄짜리 누를 것을 44pt 로 만드는 슬롭 (감사 M-14).
 *
 * 답글 표식 · 스레드 롤업 · 아티팩트 주소 · 행 오류 「닫기」가 전부 이 모양이다 —
 * 12pt 글자 한 줄(`line.meta`)이고, 높이를 44 로 올리면 그만큼 세로가 사라진다.
 * 슬롭 값을 손으로 적어 두었던 것이 결함이었으므로(6·6 → 29pt) 여기서 도출한다.
 *
 * ## 겹침은 여기서 해가 되지 않는다
 *
 * 14pt 씩 넓히면 답글 표식은 위로 작성자 줄에, 스레드 롤업은 위로 본문에 닿는다.
 * 그런데 그 자리들의 탭은 **같은 곳으로 간다**: 행 탭은 `threadTarget` 을 열고,
 * 두 표식이 여는 것도 같은 스레드다(`ReplyHomeLine` 머리말·아래 롤업 참조).
 * 그리고 아래로 겹치는 반응 칩은 JSX 에서 **뒤에** 그려지므로 RN 의 히트 테스트가
 * 칩을 먼저 집는다 — 형제는 쓰인 순서대로 칠해지고 역순으로 눌린다.
 */
const META_SLOP = slopTo(line.meta);
const META_HIT_SLOP = {
  top: META_SLOP,
  bottom: META_SLOP,
  left: META_SLOP,
  right: META_SLOP,
} as const;

/**
 * `#rrggbb` 에 알파 두 자리를 붙인다. 팔레트 값은 전부 여섯 자리 hex 이고, 이미
 * 알파가 있는 값(여덟 자리)은 그대로 둔다 — 겹친 투명도를 지어내지 않는다.
 */
function withAlpha(hex: string, alpha: string): string {
  return /^#[0-9a-f]{6}$/i.test(hex) ? `${hex}${alpha}` : hex;
}

/** 40 얼굴을 44 로 만드는 슬롭 — 도출한다(감사 M-14). */
const AVATAR_SLOP = slopTo(CONV.avatar);
const AVATAR_HIT_SLOP = {
  top: AVATAR_SLOP,
  bottom: AVATAR_SLOP,
  left: AVATAR_SLOP,
  right: AVATAR_SLOP,
} as const;

// ---- dividers ---------------------------------------------------------------

/**
 * 라벨 조각을 그린다. `figure` 만 자릿폭을 고정한다 (코어의 `DividerSegment`).
 *
 * 「3개」의 `3` 은 figure 이고 `개` 는 prose 다 — 조사와 단위는 한글이라, 같은
 * 표지를 함께 받으면 음절 사이가 벌어진다. 판정은 코어가 하고 여기서는 칠한다.
 */
function DividerLabel({
  segments,
  tone = 'quiet',
  strong = false,
}: {
  /** 날짜 알약 글자 — 시안 `.a-day span{font-weight:600}`. */
  strong?: boolean;
  segments: readonly DividerSegment[];
  /**
   * 코어가 정한 **역할** (design-review U4-4 D-2). 옛 이름은 `'warn'` 이라 폰
   * 토큰을 그대로 가리켰고, 그래서 「이 줄이 무슨 색인가」와 「이 줄이 무슨
   * 일을 하는가」가 한 낱말에 겹쳐 있었다. 역할은 코어의 것이고 토큰은 이
   * 파일의 것이다 — 그 대응이 `DIVIDER_TONE_COLOR` 한 자리에 있다.
   */
  tone?: DividerTone;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <Text
      // 날짜 알약은 도형이다 — 최대 글씨에서 끝없이 자라면 떠 있는 알약이 창 위쪽
      // 줄들을 덮는다(AX 캡처). 바의 컨트롤과 같은 1.6 배에서 멈춘다.
      maxFontSizeMultiplier={strong ? BAR_CONTROL_MAX_SCALE : undefined}
      style={[
        styles.dividerLabel,
        strong && styles.dividerLabelStrong,
        tone === 'boundary' && styles.dividerLabelBoundary,
      ]}>
      {segments.map((segment, index) =>
        segment.kind === 'figure' ? (
          <Text key={index} style={styles.dividerFigure}>
            {segment.text}
          </Text>
        ) : (
          segment.text
        ),
      )}
    </Text>
  );
}

/**
 * 하루가 바뀌는 자리.
 *
 * ## 문구도 배치도 코어가 정한다 (감사 H-4·M-2)
 *
 * 첫 판은 `${y}년 ${m}월 ${d}일` 절대 표기 **고정**이었다. 오늘 대화를 보면서
 * 「2026년 8월 5일」을 읽고 그게 오늘인지 계산해야 했고, 아픈 것은 상대 표기
 * 함수가 **같은 파일에 이미 있었다**는 점이다(`relativeLabel` — 스레드 롤업만
 * 그걸 썼고, 요약 줄에서 시간 문구가 빠지며 #4878이 지웠다).
 *
 * 그리고 배치가 웹과 달랐다(폰=가운데 라벨+양쪽 rule, 웹=좌측 라벨+우측 rule).
 * 통일값은 **`leading`** 이고 그 판정은 `divider.ts` 가 든다 — 가운데 라벨은
 * 글자 수(「오늘」 두 글자 ↔ 「2025년 12월 31일」 열두 글자)에 따라 좌우로
 * 움직여서, 같은 자리에 반복해 나타나야 할 표지가 매번 다른 x 에 선다.
 *
 * 보이는 글자와 **읽히는 글자가 다르다**: 라벨은 언제나 절대 날짜를 함께 말한다
 * (`dayDividerLabel`). 「오늘」은 눈에는 가장 값싼 낱말이지만 귀에는 어느 날인지
 * 알려주지 않는다.
 */
export function DayDivider({
  atMs,
  nowMs,
}: {
  atMs: number;
  nowMs: number;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  return (
    <View
      accessibilityRole="text"
      accessibilityLabel={dayDividerLabel(formatMessage, atMs, nowMs)}
      style={[styles.dayRow, styles.dividerDay]}
      testID="day-divider">
      {/* 시안 A `.a-day` — 가운데 유리 알약(DS2-4 #2716). 위 「앞 라벨 + rule 하나」
          (`DIVIDER_LABEL_SIDE`)는 **맨 글자** 라벨이 글자 수만큼 좌우로 움직이는
          문제의 답이었다. 알약은 자기 폭을 가진 도형이라 가운데에 서도 그 문제가
          없다 — 날짜가 바뀌는 자리는 늘 화면 가운데의 같은 모양이다. 안 읽음·복구
          표지는 여전히 앞 라벨 + rule 이다(웹과 같은 문법). */}
      <View style={styles.dayPill}>
        <DividerLabel
          segments={dayDividerSegments(formatMessage, atMs, nowMs)}
          tone={DIVIDER_TONE.day}
          strong
        />
      </View>
    </View>
  );
}

/**
 * 떠 있는 날짜 알약 — 목록 위쪽에 머무는 `.a-day` (DS2-4 규격: 스크롤 중 상단 고정되는 떠 있는 날짜
 * 알약). 어느 날인지는 `Timeline` 의 `floatingDayFor` 가 정한다.
 *
 * 보조기술에는 숨긴다: 목록 안 날짜 구분선이 이미 같은 날을 절대 날짜로 말하고,
 * 스크롤할 때마다 바뀌는 떠 있는 표지를 로터에 두면 같은 사실이 두 번, 움직이는
 * 자리에서 읽힌다. 누를 것도 아니다(`pointerEvents="none"`) — 행을 가리지 않는다.
 */
export function FloatingDayPill({
  atMs,
  nowMs,
}: {
  atMs: number;
  nowMs: number;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={styles.dayFloat}
      testID="floating-day">
      <GlassSurface radius={radius.pill} style={styles.dayPillFloat} testID="floating-day-glass">
        <Text style={styles.dayFloatLabel} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}>
          {dayDividerSegments(formatMessage, atMs, nowMs).map(segment => segment.text).join('')}
        </Text>
      </GlassSurface>
    </View>
  );
}

/**
 * 안 읽은 경계.
 *
 * ## 색이 「경고」가 아니라 **역할**이다 (design-review U4-4 D-2)
 *
 * 리뷰가 실측한 것: 웹은 이 경계를 `--accent`(호박)로, 폰은 `color.warn`
 * (그때 `#d9a441`)으로 그린다. 두 값이 그때도 닮아 보였지만 **계약이 아니었다** — 폰의
 * `accent` 는 그 시점에 파랑이라 이름으로는 대응조차 되지 않았고, 어느 한쪽
 * 팔레트를 손대는 날 경계가 조용히 갈라질 자리였다.
 *
 * 그리고 실제로 두 번 손댔다: #1155 가 폰 다크의 accent 가족을 웹 다크 항(#f0a850)
 * 으로, #1164 가 `warn` 을 웹 다크 항(#d4a72c)으로 정렬했다. 이름으로 대응했더라면
 * 이 줄이 그날 파랑에서 호박으로 **뜻 없이** 옮겨갔을 것이다. 역할로 대응했으므로
 * 이 줄은 두 번 다 자기 역할을 지킨 채 값만 따라갔다.
 *
 * 코어가 올린 것은 값이 아니라 역할이다(`DIVIDER_TONE.unread === 'boundary'`,
 * *"여기서부터 아직 읽지 않았다 — 경계를 그리는 색"*). 이 파일이 답하는 것은
 * 「그 역할을 이 팔레트에서 누가 지는가」 하나뿐이고, 답은 `warn` 그대로다 —
 * **값은 바뀌지 않는다.** 바뀌는 것은 그 값이 우연이 아니게 됐다는 사실이고,
 * `conversationVisual.test.tsx` 가 `mustDifferFrom`(quiet·agent·danger)을
 * 그려진 트리에서 하나씩 잰다(U4-4R W-2: 가드는 실표를 봐야 한다).
 *
 * 그리고 이 톤만 rule 까지 칠한다 — `DIVIDER_TONE_SPEC.boundary.paintsRule`.
 * 한 경계는 한 색이다.
 */
export function UnreadDivider({count}: {count: number}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  return (
    <View style={styles.divider} testID="unread-divider">
      <DividerLabel
        segments={unreadDividerSegments(formatMessage, count)}
        tone={DIVIDER_TONE.unread}
      />
      <View style={[styles.dividerLine, styles.dividerLineBoundary]} />
    </View>
  );
}

/**
 * 재연결 표지.
 *
 * ## 「(다시 읽음)」이 여기서 사라진 이유 (design-review D-1)
 *
 * 이 낱말은 **이 파일 안에서** 이어 붙던 것이었다. 그동안 웹은 같은 사실을
 * `data-source` 속성으로만 내보내 화면에는 한 글자도 없었고, 그래서 두 클라가
 * 복구 구분선에서 다른 문장을 말했다 — `divider.ts` 가 생긴 그 커밋이 어휘 판정
 * 하나를 로컬에 남긴 것이다.
 *
 * 이제 `source` 는 코어 `recoveryDividerSegments` 의 **필수 인자**다. 이 함수는
 * 조각 배열을 받아 칠하기만 하고, 붙일지 말지는 판정하지 않는다.
 *
 * ## 「seq N까지」가 사라졌다 (design-review U4-4 C-1 — 코어 승격분 소비)
 *
 * 이 화면은 그 숫자에 자릿폭 고정까지 걸어 **강조**하고 있었다(`u44-dividers.png`).
 * SKILL §4 가 이름 대어 금지하는 자리이고, 무엇보다 읽는 사람에게 대조할 대상이
 * 화면에 하나도 없었다 — 어느 행도 자기 seq 를 그리지 않는다. 문장은 코어가
 * 바꿨고 이 파일은 그것을 그리기만 한다.
 *
 * **낭독 라벨이 새로 붙는다.** 「여기까지」는 이 줄이 서 있는 **자리**가 답을
 * 마저 하기 때문에 성립하는 말인데, 소리로 듣는 사람에게 「여기」는 가리킬 곳이
 * 없다. 코어 `recoveryDividerLabel` 이 그 자리를 말로 되돌려 준다 — `DayDivider`
 * 가 「오늘」에 대해 이미 하고 있는 것과 같은 판단이고, 이 표지만 그 짝이 없었다.
 */
export function RecoveryDivider({
  seq,
  source,
}: {
  /**
   * 어디까지 복구됐는지의 서버 발급값.
   *
   * **문장에는 더 이상 들어가지 않는다**(위 C-1). prop 으로 남는 이유는 코어
   * 시그니처가 아직 받기 때문이고, 그 인자를 걷어내는 것은 코어 쪽 정리다 —
   * `recoveryDividerSegments` 의 `_seq` 주석이 같은 말을 한다.
   */
  seq: number;
  /** Which rail healed the gap. Stated, because they are not equally strong. */
  source: RecoverySource;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  return (
    <View
      accessibilityRole="text"
      accessibilityLabel={recoveryDividerLabel(formatMessage, source)}
      style={styles.divider}
      testID="recovery-divider">
      <DividerLabel
        segments={recoveryDividerSegments(formatMessage, seq, source)}
        tone={DIVIDER_TONE.recovery}
      />
      <View style={styles.dividerLine} />
    </View>
  );
}

// ---- shared bits ------------------------------------------------------------

/**
 * 폭 상한이 오면 그 안에 묶는다(#6188 — 남의 글 덩어리는 시각 칸을 비운 상한 안). 안 오면 자식을 그대로 둔다(나무 모양이 예전과 같다).
 * 상한이 오는 줄(남의 글)은 늘 `[덩어리][시각 칸]` 줄로 그리고 시각 칸만 나타났다 사라진다 — 시각이 떠나도 덩어리가 다시 만들어지지 않는다(#6188 수리 1).
 */
function Capped({
  maxWidth,
  trailing,
  side = 'end',
  bleed = 0,
  children,
}: {
  maxWidth: number | undefined;
  trailing?: React.ReactNode;
  /** `'start'` 는 내 글(#6365)의 거울이다 — 머리가 줄의 오른쪽 끝에 서고 시각 칸은 그 왼쪽, 줄은 본문 칸 왼쪽 밖 `bleed` 까지 쓴다. */
  side?: 'start' | 'end';
  bleed?: number;
  children: React.ReactNode;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  if (maxWidth === undefined) return <>{children}</>;
  if (side === 'start') {
    return (
      <View style={[styles.cappedLine, styles.cappedLineStart, {marginLeft: -bleed}]} testID="quote-head-line">
        {trailing}
        <View style={[styles.cappedChunk, {maxWidth}]}>{children}</View>
      </View>
    );
  }
  return (
    <View style={styles.cappedLine} testID="quote-head-line">
      <View style={[styles.cappedChunk, {maxWidth}]}>{children}</View>
      {trailing}
    </View>
  );
}

/**
 * 작성자 줄. **시각은 여기 없다** — 행이 오른쪽 한 칸으로 가져갔다(감사 H-3).
 *
 * 연속 행에 시각을 세우고 나니 같은 정보가 두 자리에 있었고, 그러면 눈이 매 줄
 * 어느 쪽을 볼지 다시 정해야 한다. 한 칸에 모으면 그 칸을 **안 보기로** 정할 수
 * 있다 — 그것이 이 배치가 산 것이다.
 */
function Author({
  directory,
  memberId,
  overrideName,
  mark,
  time,
  pendingMark,
  requestChip,
  chipHead = requestChip != null,
  timeAtEnd = false,
  compact = false,
  holdTime = false,
}: {
  directory: Directory;
  memberId: string;
  /** 신호 글의 주소 이름(한 번만 표시, 에이전트/핸들 꼬리 없음). */
  overrideName?: string;
  /** 이름 바로 뒤의 작은 표시(신고한 글을 펼쳤다, ADR-0241 D5). */
  mark?: React.ReactNode;
  /**
   * 이름 뒤 같은 줄의 시각 (DS2-4 규격: 이름 굵게 + 시간 회색 한 줄).
   *
   * 서버 사본은 서버가 찍은 시각을 준다. 보내는 중인 메아리(`PendingRow`)는 **기기 시계의 보낸
   * 시각**을 준다(#4455 — planner 결정, #1083 「지어내지 않는다」를 메아리 **머리 행에 한해** 뒤집음).
   * 이유: 이슈가 문제 삼은 것이 「보낼 때 잠깐 생겼다 사라지는 글자」인데, 교체 때 시각 글자가 새로
   * 생기는 것도 같은 종류의 깜빡임이다(Buzz·Telegram 도 보내는 즉시 시각을 보인다). 같은 분이면
   * 서버 사본으로 바뀔 때 글자 변화가 0 이다. **위험**: 보낸 순간이 분 경계에 걸리거나 기기 시계가
   * 서버와 다르면 교체 때 한 번 서버 시각으로 바뀐다(순서·정렬은 이 글자와 무관하다 — `message.seq`).
   * 연속 행은 시각을 그리지 않으므로(행 시각 칸) 이 규칙의 대상이 아니다.
   *
   * 폰 말풍선 배치에서는 내 글에 이름 줄이 없고(#6187), 남의 글은 시각이 말풍선 옆으로 갔다(#6188) — 남의 글의 이름 줄은 덩어리가 없는
   * 묶음(카드 · 코드 블록만)에서만 시각을 받고 그때는 오른쪽 끝에 세운다(`timeAtEnd`). 이 문단의 「이름 뒤 한 줄」은 「줄로 보기」 배치의 것이다.
   */
  time?: string;
  /**
   * 오래 걸리는 전송의 표지 (#4455). **시각 바로 오른쪽**(이름 줄 끝)에 선다 — 시각(`time`)은
   * 메아리도 그리므로 서버 사본이 오면 시계만 사라지고 시각은 그 자리에 그대로 있다. 폭·높이 0 상자에
   * 절대 배치로 매달려 있어서 나타나고 사라질 때 줄이 넘어가거나 줄 높이가 바뀌지 않는다.
   */
  pendingMark?: React.ReactNode;
  requestChip?: React.ReactNode;
  /**
   * 머리 줄이 칩이 서는 줄의 모양(줄바꿈 없음·가운데 정렬)인가. 칩이 지금 서 있는지가 아니라 **이 메시지가 에이전트를 불렀는지**가 정한다
   * (#5382): 성공으로 끝나 칩이 비어도 줄이 다시 흐르지 않아서 높이와 정렬이 그대로다(웹 `hasRunChip`과 같은 몫). 기본은 칩이 있느냐다.
   */
  chipHead?: boolean;
  /**
   * 시각을 이름 줄의 **오른쪽 끝**에 세운다(#6188, 시안 6 덧물음 ㄱ — 폰 말풍선 배치의 남의 글). 남의 글은 시각이 말풍선 옆으로 갔고, 이름 줄이
   * 시각을 지는 것은 덩어리가 하나도 없는 묶음뿐이다 — 그때 시각은 이름 · 칩 뒤가 아니라 카드의 오른쪽 끝과 같은 선에 선다. 줄은 접히지 않는다
   * (긴 이름이 줄어든다) — 줄 높이가 그대로다.
   */
  timeAtEnd?: boolean;
  /**
   * 시각을 내려놓은 이름 줄의 높이를 지킨다(#6188). 이름 줄은 이름(본문 글자)과 시각(작은 글자)을 글자 기준선으로 맞춰 왔고, 작은 글자가
   * 기준선을 맞추려 내려앉으면서 줄이 선언한 20보다 조금 높았다(393 @3x 실측 21.33). 남의 글의 시각이 말풍선 옆으로 가도 그 높이가 그대로이게,
   * 같은 글자 · 같은 줄 상자의 보이지 않는 글자를 폭 0으로 줄 끝에 둔다 — 읽히지 않고, 예전 시각보다 좁아 줄을 새로 접지 않는다.
   */
  compact?: boolean;
  holdTime?: boolean;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const held = useHeldMessage();
  const formatMessage = useFormatMessage();
  const member = memberFor(directory, memberId);
  const parts = memberNameParts(
    directory,
    memberId,
    formatMessage(missingMemberLabelKey(directory)),
  );
  const isAgent = overrideName === undefined && member?.kind === 'agent';
  // 팀이 함께 쓰는 에이전트에는 주인이 뜻이 없다. 사람이 데려온 비서만 주인의 이름을 단다(#8126, 웹과 같은 판정).
  const owner = isAgent && member ? agentOwnerName(member, directory) : null;
  const content = (
    <>
      <Text
        style={[
          styles.authorName,
          compact && styles.bubbleAuthor,
          isAgent && styles.authorNameAgent,
          // 칩이 서는 머리 줄은 줄바꿈이 없다(웹 planner 결정 6): 긴 이름이 줄어들고 칩·시각은 줄지 않는다 — 칩이 혼자 다음 줄로 내려가
          // 머리 줄 높이가 바뀌는 일이 없다.
          chipHead || (timeAtEnd && time !== undefined) ? styles.authorNameShrink : null,
        ]}
        numberOfLines={1}
        testID={overrideName !== undefined ? 'signal-author-name' : undefined}>
        {overrideName ?? parts.name}
      </Text>
      {mark}
      {overrideName === undefined && !isAgent && parts.handle ? (
        <Text style={styles.authorHandle} numberOfLines={1}>
          {parts.handle}
        </Text>
      ) : null}
      {owner ? (
        <Text style={styles.authorMeta} numberOfLines={1}>
          {formatMessage('timeline.message.managedBy', {name: owner})}
        </Text>
      ) : null}
      {/* 시각이 여기로 돌아왔다 (DS2-4, owner 표). H-3 은 오른쪽 한 칸이었다 —
          위 시각 머리말. 보조기술에는 숨긴다: 행 라벨이 이미 말한다. */}
      {time !== undefined && !timeAtEnd ? (
        <Text
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={styles.authorTime}
          numberOfLines={1}
          testID="row-time">
          {time}
        </Text>
      ) : null}
      {requestChip}
      {time !== undefined && timeAtEnd ? (
        <Text
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={[styles.authorTime, styles.authorTimeEnd]}
          numberOfLines={1}
          testID="row-time">
          {time}
        </Text>
      ) : null}
      {time === undefined && holdTime ? (
        <Text
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={[styles.authorTime, styles.authorTimeHold]}
          numberOfLines={1}
          testID="row-time-hold">
          00:00
        </Text>
      ) : null}
      {pendingMark ? (
        <View pointerEvents="none" style={styles.authorMarkHost}>
          {pendingMark}
        </View>
      ) : null}
    </>
  );
  // **이름은 누르는 것이 아니다**(#4666 — 프로필은 아바타 탭으로만 연다). 작성자 줄은 행 전체
  // 폭이라 답글(행 탭 = 스레드)을 달려던 손이 이름을 짚어 프로필이 뜨는 오탭이 났다. 프로필 문은 얼굴
  // (`profile-avatar-target`)과 멘션뿐이고, 이 줄을 누르면 행 탭이 받는다(스레드·키보드 닫기·길게 누르기 시트).
  return (
    <View
      style={[
        styles.authorRow,
        compact && styles.bubbleAuthorRow,
        chipHead ? styles.authorRowChip : null,
        timeAtEnd && time !== undefined ? styles.authorRowNoWrap : null,
        held && HELD_HIDDEN,
      ]}>
      {content}
    </View>
  );
}

/**
 * 알약이 글자를 따라 자라는 배수(#8126 25번). 면이 20 으로 멈춰 있으면 접근성 글자에서 이모지가 반쯤 잘린다. 다른 알약과 같은 끝에서 멈추고,
 * 기본보다 작은 글자에서는 지금 크기 그대로다.
 */
const reactionPillScale = (fontScale: number) => Math.min(Math.max(fontScale, 1), BAR_CONTROL_MAX_SCALE);

function pillRows(chips: readonly ReactionChip[], shape: PhoneShape, bubbleWidth: number, emojiOnly: boolean, expanded: boolean, hasTail: boolean, scale: number, collapseWidth?: number) {
  const faceHeight = reactionPill.faceHeight * scale;
  const faceWidths = chips.map(chip => reactionPillMetrics(chip.count).faceWidth * scale);
  const plan = (open: boolean) => reactionLayout({
    bubbleWidth, emojiOnly, faceWidths, controlFaceWidth: open ? collapseWidth : undefined,
    mine: shape.mine, screen: 'phone', expanded: open, scale,
  });
  const folded = plan(false);
  const layout = expanded && folded.hiddenCount ? plan(true) : folded;
  const joined = shape.shapePosition === 'first' || shape.shapePosition === 'middle';
  const normalGap = joined ? CONV.bubbleGap : CONV.groupGap;
  const height = faceHeight + reactionPill.rim * 2;
  const extra = slopTo(height);
  // 펼친 줄은 중심 사이가 44보다 좁다. 이웃 줄 사이의 슬롭은 중간선에서 나눈다.
  const step = layout.rows.length > 1 ? layout.rows[1].y - layout.rows[0].y : TOUCH_TARGET;
  const rows = layout.rows.map((row, i) => {
    const first = row.pills[0];
    const inset = shape.mine ? bubbleWidth - first.x - row.width : first.x;
    const gap = first.hitWidth - first.width;
    const paddingTop = i ? 0 : slopTo(step);
    const paddingBottom = i === layout.rows.length - 1 ? slopTo(step) : 0;
    const slot = {height: step + paddingTop + paddingBottom, paddingTop, paddingBottom};
    const bottom = hasTail ? reactionPill.tailGap - bubbleStack.gap : layout.nextGap - row.y - height - normalGap;
    return {pills: row.pills, slot, rimTop: paddingTop + (step - height) / 2, style: {
      ...(shape.mine ? {paddingRight: inset} : {paddingLeft: inset}),
      columnGap: gap, marginHorizontal: -gap / 2,
      marginTop: (i ? 0 : row.y - extra) - bubbleStack.gap,
      marginBottom: i === layout.rows.length - 1 ? bottom - extra : 0,
    }};
  });
  return {...layout, rows, faceHeight, canFold: folded.hiddenCount > 0};
}

/**
 * The reaction chips.
 *
 * Pressable now (RN-C4 drew them as labels and said why: a chip that looks like
 * a button and does nothing is worse than one that looks like a label). They are
 * also the row's one ALWAYS-VISIBLE action affordance, which matters on a phone
 * where the other entry point is an invisible gesture.
 *
 * 줄 보기 칩은 두 축 44, 말풍선 알약은 세로 44와 면 사이까지의 가로 폭을 쓴다.
 *
 * 움직임(#8030): 무엇이 언제 움직이는지는 `reactionChipMotion.ts` 가, 움직이는 상자는 `ReactionChipMotionParts.tsx` 가 진다.
 * `entries` 에는 사라지는 칩도 제자리에 들어 있다.
 */
function Chips({
  entries,
  pills,
  onFold, onCollapseWidth,
  onToggle,
  end = false,
}: {
  entries: readonly ReactionChipEntry[];
  pills?: ReturnType<typeof pillRows> | undefined;
  onFold?: () => void;
  onCollapseWidth?: (width: number) => void;
  onToggle?: (emoji: string) => void;
  /** 내 글 아래(#6365): 칩이 말풍선의 오른쪽 끝에 서고, 넘치면 아래 줄도 오른쪽부터 선다. 알약은 세로만 44다. */
  end?: boolean;
}): React.JSX.Element | null {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const expressions = useExpressionItems();
  const {palette, bubble, signal} = useTheme();
  const leadReact = useContext(LeadReactContext);
  // 알약의 글자는 면과 같은 끝에서 멈춘다(`reactionPillScale`). 줄 보기의 칩은 바닥 높이만 있어 글자를 따라 자란다.
  const capped = pills !== undefined;
  const label = (value: string) => {
    const token = tokenizeExpressionReaction(value, expressions);
    return token.type === 'expression' ? expressionAltText(token.expression) : value;
  };
  const renderEmoji = (value: string, play?: ReactionChipPlay) => {
    const token = tokenizeExpressionReaction(value, expressions);
    const style = pills ? styles.pillEmoji : styles.chipEmoji;
    return token.type === 'expression'
      ? ( <ExpressionImage expression={token.expression} size="reaction" />
    )
      : play?.bump ? ( <ReactionEmojiBump key={`bump:${play.token}`} play={play} style={style} capped={capped}>{value}</ReactionEmojiBump>
    )
      : ( <Text style={style} maxFontSizeMultiplier={capped ? BAR_CONTROL_MAX_SCALE : undefined}>{value}</Text>
    );
  };
  const shows = (count: number) => !pills || reactionPillMetrics(count).showCount;
  const renderCount = (chip: ReactionChip, play?: ReactionChipPlay) => {
    if (!shows(chip.count)) return null;
    const style = [styles.chipCount, pills && styles.pillCount, chip.mine && styles.chipCountMine];
    // 보이지 않던 1이 굴러 나가지 않는다: 숫자 칸이 새로 서는 1 → 2(알약)는 바로 바뀐다.
    return play?.roll && shows(play.roll.from)
      ? <ReactionCountRoll key={`roll:${play.token}`} play={play} from={play.roll.from} dir={play.roll.dir} count={chip.count} style={style} capped={capped} />
      : <Text style={style} maxFontSizeMultiplier={capped ? BAR_CONTROL_MAX_SCALE : undefined}>{chip.count}</Text>;
  };
  if (entries.length === 0) return null;
  const fill = bubbleFor(palette, bubble, signal).other.bg;
  const faceStyle = (chip: ReactionChip | undefined, width?: number) => [
    pills ? styles.pill : styles.chip,
    pills ? {width, height: pills.faceHeight, backgroundColor: chip?.mine ? palette.accentSurface : fill} : chip?.mine && styles.chipMine,
  ];
  /** 사라지는 칩의 얼굴. 칩과 같은 상자라 이웃이 밀리지 않는다. */
  const renderFace = (chip: ReactionChip, width?: number) => (
    <View style={faceStyle(chip, width)}>
      {renderEmoji(chip.emoji)}
      {renderCount(chip)}
    </View>
  );
  const renderChip = (chip: ReactionChip | undefined, width?: number, hitSlop = CHIP_HIT_SLOP, play?: ReactionChipPlay) => {
    const count = pills?.hiddenCount ?? 0;
    const name = chip
      ? formatMessage(chip.mine ? 'chat.row.reactionActionMine' : 'chat.row.reactionAction',
          {emoji: label(chip.emoji), count: chip.count})
      : count ? formatMessage('chat.row.reactionMoreLabel', {count}) : formatMessage('chat.row.reactionCollapseLabel');
    return (
      <Pressable
        key={chip?.emoji}
        accessibilityRole="button"
        accessibilityState={chip ? {selected: chip.mine} : {expanded: !count}}
        accessibilityLabel={name}
        disabled={chip ? onToggle === undefined : false}
        hitSlop={hitSlop}
        onPress={chip ? () => onToggle?.(chip.emoji) : onFold}
        unstable_pressDelay={PRESS_VISUAL_DELAY_MS}
        style={({pressed}) => [...faceStyle(chip, width), pressed && styles.chipPressed]}
        testID={chip ? `reaction-chip-${chip.emoji}` : 'reaction-fold'}>
        {chip ? <>
          {renderEmoji(chip.emoji, play)}
          {renderCount(chip, play)}
        </> : (
          <Text numberOfLines={1} adjustsFontSizeToFit={!!count} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
            style={[styles.chipCount, styles.pillCount]}>
            {count ? formatMessage('chat.row.reactionMore', {count}) : formatMessage('chat.row.reactionCollapse')}
          </Text>
        )}
      </Pressable>
    );
  };
  if (!pills) return (
    <View style={[styles.chipRow, end && styles.chipRowEnd]} testID="reaction-chips">
      {entries.map(({chip, play, leaving}) => leaving !== undefined ? (
        <ReactionChipLeaving key={`leaving:${chip.emoji}:${leaving}`}>{renderFace(chip)}</ReactionChipLeaving>
      ) : (
        <ReactionChipSlot key={chip.emoji} bare play={play}>{renderChip(chip, undefined, undefined, play)}</ReactionChipSlot>
      ))}
      {leadReact}
    </View>
  );
  let index = 0;
  const vertical = slopTo(pills.faceHeight);
  return <>{pills.rows.map((row, lineIndex) => (
    <View key={lineIndex} style={[styles.pillRow, row.style, end && styles.chipRowEnd]} testID="reaction-chips">
      {/* 단추 폭에 갇히지 않게 펼치기 전부터 줄 안에서 번역의 폭을 잰다. */}
      {pills.canFold && lineIndex === 0 && (
        <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
          style={styles.collapseProbe}>
          <Text testID="reaction-collapse-width" numberOfLines={1} maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE} style={[styles.chipCount, styles.pillCount]}
            onLayout={event => onCollapseWidth?.(Math.ceil(event.nativeEvent.layout.width) + reactionPill.controlPadX * 2)}>
            {formatMessage('chat.row.reactionCollapse')}
          </Text>
        </View>
      )}
      {row.pills.map((pill, i) => {
        const width = pill.width - reactionPill.rim * 2;
        const side = (pill.hitWidth - width) / 2;
        const hitSlop = {left: side, right: side, top: vertical, bottom: vertical};
        const entry = pill.kind === 'reaction' ? entries[index++] : undefined;
        const chip = entry?.chip;
        const marginRight = i === row.pills.length - 1 ? 0 : -row.style.columnGap;
        const slot = [styles.pillSlot, row.slot, {width: pill.hitWidth, marginRight}];
        const originY = row.rimTop + pills.faceHeight / 2 + reactionPill.rim;
        const rim = <View pointerEvents="none" style={[styles.pillRim, {width: pill.width, height: pills.faceHeight + reactionPill.rim * 2, top: row.rimTop}]} testID="reaction-rim" />;
        if (chip && entry?.leaving !== undefined) return (
          <ReactionChipLeaving key={`leaving:${chip.emoji}:${entry.leaving}`} style={slot} originY={originY}>
            {rim}
            {renderFace(chip, width)}
          </ReactionChipLeaving>
        );
        return (
          <ReactionChipSlot key={chip?.emoji ?? pill.kind} play={entry?.play} style={slot} originY={originY} testID="reaction-slot">
            {rim}
            {renderChip(chip, width, hitSlop, entry?.play)}
          </ReactionChipSlot>
        );
      })}
    </View>
  ))}</>;
}

// ---- agent + artifact cards -------------------------------------------------

/**
 * 에이전트 답 카드의 틀 — 시안 A `.a-card` (DS2-4 #2716).
 *
 *   background: linear-gradient(surface, surface) padding-box,
 *               linear-gradient(140deg, agent 55%, accent 35% 70%, line) border-box;
 *   border: 1.5px solid transparent; border-radius: 20px; box-shadow: sh1
 *
 * RN 에는 `padding-box`/`border-box` 로 가르는 배경이 없어서 **두 겹**으로 옮긴다:
 * 바깥 겹이 그라데이션을 칠하고 1.5 만큼 안쪽을 비우면, 안쪽 겹(surface)이 그 위를
 * 덮어 테두리만 남는다. 그라데이션은 ShellChrome 이 이미 쓰는
 * `experimental_backgroundImage` 다 — 새 의존이 없다.
 *
 * 흰 카드 + 사람 쪽 신호색으로 번지는 가장자리가 「에이전트가 쓴 것」의 표지다. 사람
 * 메시지는 카드가 아니다(시안 `.a-m p`).
 */
function AgentCardFrame({
  testID,
  children,
}: {
  testID: string;
  children: React.ReactNode;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View style={styles.cardFrame} testID={testID}>
      <View style={styles.card}>{children}</View>
    </View>
  );
}

/** 단계의 네 상태 — 완료·진행·실패, 그리고 결과가 없는(건너뜀·모름) 칸. */
type StepState = 'ok' | 'run' | 'fail' | 'idle';

/** 에이전트 턴 상태 → 단계 표지. 멈춤·취소는 실패가 아니다(ADR-0132). */
export function stepStateForTurn(status: string): StepState {
  if (status === 'done') return 'ok';
  if (status === 'error') return 'fail';
  if (status === 'queued' || status === 'thinking' || status === 'streaming') return 'run';
  return 'idle';
}

/** 완료 리포트 게이트 결과 → 단계 표지. 안 돌린 것을 붉게 칠하지 않는다(ADR-0132). */
export function stepStateForCheck(outcome: CompletionCheckOutcome): StepState {
  if (outcome === 'pass') return 'ok';
  if (outcome === 'fail') return 'fail';
  if (outcome === 'pending') return 'run';
  return 'idle';
}

/**
 * 단계 한 줄의 표지 — 시안 `.a-step .st{width:20px;height:20px;border-radius:50%}`.
 * 완료 = ok-soft 원 + ✓(`.st.ok`), 진행 = 에이전트색 돌기(`.st.run .spin`),
 * 실패 = danger-soft 원 + ✕, 결과 없음 = 선 원. 모양이 색과 **함께** 상태를 나른다.
 */
function StepMark({state}: {state: StepState}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  if (state === 'run') {
    return (
      <View style={styles.stepMark} testID="step-mark-run">
        <ActivityIndicator size="small" color={palette.agent} style={styles.stepSpin} />
      </View>
    );
  }
  return (
    <View
      style={[
        styles.stepMark,
        state === 'ok' && styles.stepMarkOk,
        state === 'fail' && styles.stepMarkFail,
        state === 'idle' && styles.stepMarkIdle,
      ]}
      testID={`step-mark-${state}`}>
      {state === 'idle' ? null : (
        <Image
          source={state === 'ok' ? CONV_ICONS.check : CONV_ICONS.cross}
          style={[
            styles.stepGlyph,
            {tintColor: state === 'ok' ? palette.ok : palette.danger},
          ]}
        />
      )}
    </View>
  );
}

/** 시안 `.a-step` — 표지 · 이름 · 오른쪽 메타. 진행 중인 줄은 굵고 에이전트색이다. */
function StepRow({
  state,
  label,
  meta,
  metaStyle,
  metaAccessibilityLabel,
  testID,
}: {
  state: StepState;
  label: string;
  meta?: string;
  metaStyle?: StyleProp<TextStyle>;
  metaAccessibilityLabel?: string;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View style={styles.step} testID={testID ?? `step-${state}`}>
      <StepMark state={state} />
      <Text
        style={[styles.stepLabel, state === 'run' && styles.stepLabelRun]}
        lineBreakStrategyIOS="hangul-word"
        numberOfLines={2}>
        {label}
      </Text>
      {meta !== undefined ? (
        <Text
          style={[styles.stepMeta, metaStyle]}
          numberOfLines={1}
          accessibilityLabel={metaAccessibilityLabel}>
          {meta}
        </Text>
      ) : null}
    </View>
  );
}

function StatusChip({label, tone}: {label: string; tone: 'ok' | 'warn' | 'danger' | 'muted';}) {
  const styles = useStyles(buildStyles);
  return (
    <View testID="agent-status-chip" style={[styles.statusChip, styles[`statusChip_${tone}`]]}>
      <Text style={[styles.statusChipText, styles[`statusChipText_${tone}`]]}>
        {label}
      </Text>
    </View>
  );
}

function toneForTurn(status: string): 'ok' | 'warn' | 'danger' | 'muted' {
  if (status === 'done') return 'ok';
  if (status === 'error') return 'danger';
  if (status === 'awaiting-approval' || status === 'stalled') return 'warn';
  return 'muted';
}

/**
 * 승인 카드가 컨트롤 대신 말하는 줄의 **격** (design-review U4-4 M-3).
 *
 * 영수증·안내·오프라인 세 문장이 모두 `cardNote` 한 벌이면 가장 중요한
 * 영수증이 가장 약한 차림으로 묻히므로, 문장 성격에 따라 시각 격을 나눈다.
 * 격의 순서는 코어가 정한다(`APPROVAL_NOTE_TONE_ORDER`:
 * receipt > blocked > guidance). 이 표는 그 순서를 **이 팔레트로** 옮긴 것뿐이다.
 *
 * ## 축이 잉크와 무게 둘뿐인 이유
 *
 * 크기는 안 쓴다 — 위계는 무게와 이차 색으로 내고 크기 팽창으로 내지 않는다
 * (design-taste §Typography). 그리고 **차단에 앰버를 주지 않는다.**
 *
 * 이유는 앰버가 이미 쓰였다는 것이 아니라 **무슨 뜻으로 쓰였는가**다 (#1429 에서
 * 다시 확인). 이 팔레트의 앰버는 「사람이 할 일이 남아 있다 · 여기를 보라」이고
 * (`tokens.ts` 의 `warn`: *"Something needs a person: unread counts, pending
 * approvals"*), 미읽 경계(D-2)·대기 승인 칩·ADE 차단 개수가 전부 그 한 뜻의
 * 사례다. `blocked` 은 그 반대말이다 — 부르는 말이 아니라 **지금은 아무것도 못
 * 한다**는 말이라, 여기에 앰버를 주면 이 카드가 「너를 기다린다」와 「지금 너는 못
 * 한다」를 같은 색으로 말한다.
 *
 * 그래서 **웹이 같은 톤을 `text-warn` 으로 그리는 것도 옳다.** 그 팔레트에서
 * 「여기를 보라」를 지는 것은 `--accent` 이므로(`StatusChip.tsx`: *"사람이 할 일이
 * 남아 있다는 뜻의 색은 이 제품에서 하나여야 한다"*) `--warn` 이 「지금은 정상이
 * 아니다」로 비어 있고, 차단이 그 뜻이다. 두 답은 취향 갈림이 아니라 한 규칙
 * (차단은 부름이 아니다)을 두 팔레트가 각자의 토큰으로 만족시킨 것이다. 판정과
 * 그 근거는 코어 `approvalNote.ts` §색 계약에 있고, 두 클라의 계약 테스트가 각자
 * 자기 팔레트에 대고 잰다(`approvalCard.test.tsx` · `approvalNoteTone.test.ts`).
 *
 * 남는 것은 이미 있는 회색 3단 중 둘과 무게 하나이고, 그것으로 세 단이 나온다:
 *
 *   receipt   `text` + 600   방금 내가 한, 되돌릴 수 없는 행동의 기록
 *   blocked   `text`         지금은 못 한다 (사고가 아니라 **때**의 문제)
 *   guidance  `textMuted`    길 안내 — 읽으면 좋고 안 읽어도 잃는 것이 없다
 *
 * 한 컴포넌트에 무게는 둘(400·600)이다.
 */
const buildApprovalNoteStyle = (
  color: Palette,
): Record<ApprovalNoteTone, {color: string; fontWeight: '400' | '600'}> => ({
  receipt: {color: color.text, fontWeight: '600'},
  blocked: {color: color.text, fontWeight: '400'},
  guidance: {color: color.textMuted, fontWeight: '400'},
});

/**
 * 완료 리포트 게이트 셀이 입는 색 (UXC-A). 역할은 코어가 정하고
 * (`COMPLETION_CHECK_TONE`) 이 표가 폰 팔레트로 옮긴다 — 웹의
 * `COMPLETION_TONE_CLASS` 와 짝이고, `buildApprovalNoteStyle` 이 승인 노트에 대해
 * 하는 것과 같은 계약이다. `fail` 만 `danger` 이고 `skip`·`pending` 은 아니다:
 * 안 돌린 게이트를 붉게 칠하면 침묵이 실패로 승격된다(ADR-0132).
 */
const buildCompletionToneStyle = (
  color: Palette,
): Record<CompletionTone, {color: string}> => ({
  ok: {color: color.ok},
  danger: {color: color.danger},
  warn: {color: color.warn},
  muted: {color: color.textMuted},
});

/** 시각 한 자리. 폰의 다른 시각 표기와 같은 24시간 두 자리다. */
function handoffClock(atMs: number): string {
  const at = new Date(atMs);
  return `${String(at.getHours()).padStart(2, '0')}:${String(
    at.getMinutes(),
  ).padStart(2, '0')}`;
}

/**
 * 로그인 핸드오프 카드 — **폰 판** (LIVE-4).
 *
 * 웹과 같은 카드를 그리되 결정 컨트롤이 없다. 이유는 이 배치의 계약이고
 * (핸드오프 패킷 §1-1: 폰은 카드 표시 + 안내), 그 계약의 근거는 이 카드가
 * 사람에게 시키는 일이 **화면을 직접 조작하는 것**이라는 데 있다. 폰에는 그
 * 화면이 없고, 앞으로도 여기서 열지 않는다 — attach 내부(capability·endpoint·
 * RTCPeerConnection)는 폰에 들이지 않는다는 가드가 이미 서 있고
 * (`__tests__/workConsole.test.tsx`), 그 가드가 지키는 것이 정확히 이 자리다.
 *
 * 그래서 여기 없는 것이 셋이다: 재개·중단 버튼, 화면 여는 문, 그리고 그 셋을
 * 흉내 내는 비활성 컨트롤. 대신 **어디서 할 수 있는지 한 문장**이 선다. 이
 * 레포의 규율 그대로다 — 없는 방으로 가는 문은 버튼이 아니라 문장이다.
 *
 * 진행 상황은 전부 그린다. 폰에서 결정할 수 없다는 것이 폰에서 **알 수 없다**는
 * 뜻은 아니고, 알림을 받고 잠금화면에서 열어 본 사람이 가장 먼저 묻는 것이
 * 「지금 무슨 상태인가」이기 때문이다.
 */
function LoginHandoffCardView({
  card,
  styles,
  noteStyle,
}: {
  card: LoginHandoffCard;
  styles: ReturnType<typeof buildStyles>;
  noteStyle: ReturnType<typeof buildApprovalNoteStyle>;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const settled = card.phase !== 'waiting';
  const underControl = card.control !== null && card.control.endedAtMs === null;
  const outcomeDetailKey = loginHandoffOutcomeDetailKey(card);
  return (
    <AgentCardFrame testID="agent-card">
      <View style={styles.cardHead}>
        <Text style={styles.cardTitle} numberOfLines={2}>
          {loginHandoffTitle(formatMessage, card)}
        </Text>
        {/* 칩 색이 국면이 아니라 결과를 따르는 것은 웹과 같다. 폰의 팔레트에는
            `ok`·`warn`·`muted` 셋뿐이라 그 셋으로 옮긴다: 개입 완료는 `ok`,
            완료 불확실은 `warn`(사고가 아니라 불확실이므로 danger 가 아니다),
            세션 종료와 중단은 조용한 종결이라 `muted`. */}
        <StatusChip
          label={formatMessage(loginHandoffStatusKey(card))}
          tone={
            card.outcome === 'returned'
              ? 'ok'
              : card.outcome === 'expired' || card.phase === 'waiting'
                ? 'warn'
                : 'muted'
          }
        />
      </View>
      {card.reason ?
        <Text style={styles.cardBody}>{card.reason}</Text>
       : null}
      {!settled ? (
        // 창이 닫혔는데 아직 대기인 갈래에서 한 문장이 더 붙는다 (freeze M1).
        // 폰은 결정 동선이 없으므로 이 줄이 이 화면에서 창의 상태를 말하는
        // 유일한 자리다 — 조건도 문장도 코어가 답한다.
        <Text style={styles.cardBody}>{formatMessage(loginHandoffWaitingKey(card))}</Text>
      ) : null}
      {card.control !== null ? (
        <Text style={styles.cardMeta} testID="card-handoff-boundary">
          {card.control.endedAtMs === null
            ? formatMessage('chat.handoff.boundary', {
                start:handoffClock(card.control.startedAtMs)})
            : formatMessage('chat.handoff.boundaryEnded', {
                start: handoffClock(
            card.control.startedAtMs),
                end:handoffClock(card.control.endedAtMs)})}
        </Text>
      ) : null}
      {underControl ? (
        // 코어의 **사실 한 문장**만 든다. 전문의 둘째 문장(「여기서 재개하거나
        // 중단할 수 있습니다」)은 결정 동선이 있는 표면에서만 참이라 이 화면에서
        // 거짓이고, 그렇다고 손으로 베끼면 같은 낱말이 두 곳에서 늙는다 —
        // 자를 곳을 코어가 정한다 (design-review M1).
        <Text
          style={[styles.cardNote, noteStyle.blocked]}
          testID="card-handoff-in-control">
          {formatMessage(LOGIN_HANDOFF_IN_CONTROL_LEAD_KEY)}
        </Text>
      ) : null}
      {outcomeDetailKey !== null ? (
        // 표를 그대로 인덱싱하지 않는다 (freeze M2). 창 없이 `returned` 인
        // 카드에서 「화면을 돌려주었습니다」는 실행기가 모델에게 하는 말과
        // 어긋난다.
        <Text style={styles.cardNote} testID="card-handoff-outcome">
          {formatMessage(outcomeDetailKey)}
        </Text>
      ) : null}
      {card.phase === 'stopped' ? (
        // 문장도 조건도 코어가 답한다 (design-review H2·M1). 창이 있었던
        // stopped 카드에서 「개입은 시작되지 않았습니다」는 바로 윗줄의 경계 행
        // (정지 시각)과 모순된다.
        <Text style={styles.cardNote} testID="card-handoff-stopped">
          {formatMessage(loginHandoffStoppedKey(card))}
        </Text>
      ) : null}
      {/* 안내는 **대기 중일 때만** 선다. 끝난 카드에 「데스크톱에서 하세요」를
          붙이면 할 일이 없는데 가라고 하는 셈이고, 그것이 `approvalNote` 가
          settled 를 먼저 거르는 이유와 정확히 같은 거짓말이다. */}
      {!settled ? (
        <Text
          style={[styles.cardNote, noteStyle.guidance]}
          testID="card-handoff-elsewhere">
          {formatMessage(LOGIN_HANDOFF_ELSEWHERE_KEY)}
        </Text>
      ) : null}
    </AgentCardFrame>
  );
}

/**
 * 작업 완료 리포트 카드 — **폰 판** (UXC-A / 커서 웹 ADE 벤치마크 §3-A).
 *
 * 웹과 같은 리포트를 그린다. 이 카드는 결정 컨트롤이 애초에 없으므로(끝난 일의
 * 기록) 웹과 폰이 하는 일이 같다 — 로그인 핸드오프처럼 「폰은 안내만」의 비대칭이
 * 없다. 읽는 순서도 같다: 요약 → 작업 시간 → 한 일 → 표면별 게이트.
 *
 * 표는 폰에서 매트릭스 대신 **표면별 묶음**으로 그린다. 좁은 화면에서 표면×게이트
 * 매트릭스는 가로로 넘치고, 넘친 표는 아무도 읽지 않는다. 대신 각 표면 아래에 그
 * 게이트들을 이 클라가 이미 쓰는 라벨·값 문법(`detailRow`)으로 세운다.
 */
function CompletionReportCardView({
  card,
  styles,
  toneStyle,
}: {
  card: CompletionReportCard;
  styles: ReturnType<typeof buildStyles>;
  toneStyle: ReturnType<typeof buildCompletionToneStyle>;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const elapsed =
    card.elapsedMs !== undefined ? formatElapsed(formatMessage, card.elapsedMs) : '';
  const counts = completionCheckCounts(card.gates);
  const tally = (
    ['pass', 'fail', 'skip', 'pending', 'unknown'] as CompletionCheckOutcome[]
  )
    .filter(outcome => counts[outcome] > 0)
    .map(outcome =>
      formatMessage('timeline.completion.tallyItem', {
        label: formatMessage(COMPLETION_CHECK_OUTCOME_LABEL_KEY[outcome]),
        count: counts[outcome],
      }),
    )
    .join(' · ');
  // 상한에 걸려 그리지 않은 것들(M3). 조용히 자르지 않고 개수를 말한다 — 웹과 같은
  // 「N개 더」.
  const omittedParts: string[] = [];
  if (card.omitted.gates > 0) omittedParts.push(formatMessage('chat.completion.omittedSurfaces', {
        count:card.omitted.gates}));
  if (card.omitted.checks > 0)
    omittedParts.push(formatMessage('chat.completion.omittedGates', {
        count:card.omitted.checks}));
  const omitted = omittedParts.join(' · ');
  return (
    <AgentCardFrame testID="agent-card">
      <View style={styles.cardHead}>
        <Text style={styles.cardTitle} numberOfLines={2}>
          {completionReportTitle(formatMessage, card)}
        </Text>
        {/* 국면이 아니라 결과가 색을 정한다 — 실패가 있으면 `warn`(사람을 부르는
            색), 없으면 `ok`. 웹과 같은 규칙, 폰 팔레트로. */}
        <StatusChip
          label={formatMessage(COMPLETION_OUTCOME_LABEL_KEY[card.outcome])}
          tone={COMPLETION_OUTCOME_TONE[card.outcome]}
        />
      </View>
      {card.summary ? ( <Text style={styles.cardBody}>{card.summary}</Text>
      ) : null}
      {elapsed !== '' ? (
        // 성과의 단위(벤치마크 차용 C). "작업 시간 24분 28초" — 라벨:값 쌍이므로
        // 낱말은 코어가 준다(`WORKED_ELAPSED_LABEL`, #1468). 폰이 리터럴을 들고
        // 있으면 웹 카드·작업 세션 정보와 언젠가 갈라진다 — 갈라진 결과가 정확히
        // 그 티켓이 온 이유(「실행 시간」)다. 여기서 낱말과 값을 잇는 것은 폰의
        // 배치일 뿐이다: 웹은 `LabeledRow` 두 칸으로, 폰은 한 줄로 세운다.
        <Text style={styles.cardMeta} testID="completion-elapsed">
          {formatMessage('timeline.completion.workedWithElapsed', {elapsed})}
        </Text>
      ) : null}
      {card.actions.length > 0 ? (
        <View style={styles.detailRows} testID="completion-actions">
          {card.actions.map((action, index) => (
            <View key={index}>
              <Text style={styles.cardBody}>{`· ${action.text}`}</Text>
              {action.note ? (
                // 왜. 커서의 「pinned 1.83 couldn't build it」 자리 — 가장 조용한 격.
                <Text style={styles.cardMeta}>{action.note}</Text>
              ) : null}
            </View>
          ))}
          {card.omitted.actions > 0 ? (
            // 상한에 걸려 그리지 않은 불릿(M3).
            <Text style={styles.cardMeta}>{formatMessage('chat.completion.omittedActions', {
                count:card.omitted.actions})}</Text>
          ) : null}
        </View>
      ) : null}
      {card.gates.map((row, rowIndex) => (
        // 표면 이름이 겹쳐도 key 가 충돌하지 않게 index 를 함께 짠다(H1 폰 패리티).
        <View
          key={`${row.surface}::${rowIndex}`}
          style={styles.gateGroup}
          testID="completion-gate-row">
          <Text style={styles.gateSurface}>{row.surface}</Text>
          {/* 시안 `.a-steps` — 게이트 하나가 단계 한 줄이다(DS2-4). 표지가 결과를
              모양과 색으로 함께 말하고(완료 ✓ · 진행 돌기 · 실패 ✕ · 건너뜀 빈 원),
              오른쪽 `.mt` 가 세부 또는 결과 낱말이다. 겹친 라벨의 실패가 통과 아래로
              밀리지 않게 코어가 순서를 준다(폰 패리티). */}
          <View style={styles.steps}>
            {completionRowChecks(row).map((check, index) => (
              // 세부가 있으면 그것이, 없으면 결과 낱말이 선다. 색은 결과가 진다.
              // 세부가 낱말을 대신할 때는 보조기술을 위해 결과 낱말을 함께 읽힌다
              // (L3) — 「896 통과」만 소리로는 통과인지 실패인지 모른다.
              <StepRow
                key={index}
                state={stepStateForCheck(check.outcome)}
                label={check.label}
                meta={check.detail ?? formatMessage(COMPLETION_CHECK_OUTCOME_LABEL_KEY[check.outcome])}
                metaStyle={toneStyle[COMPLETION_CHECK_TONE[check.outcome]]}
                metaAccessibilityLabel={
                  check.detail !== undefined
                    ? formatMessage('timeline.completion.checkDetailSpoken', {
                        detail: check.detail,
                        label: formatMessage(COMPLETION_CHECK_OUTCOME_LABEL_KEY[check.outcome]),
                      })
                    : undefined
                }
              />
            ))}
          </View>
        </View>
      ))}
      {tally !== '' ? (
        <Text style={styles.cardMeta} testID="completion-tally">
          {tally}
        </Text>
      ) : null}
      {omitted !== '' ? (
        // 상한에 걸려 그리지 않은 표면·게이트(M3).
        <Text style={styles.cardMeta} testID="completion-omitted">
          {omitted}
        </Text>
      ) : null}
    </AgentCardFrame>
  );
}

/**
 * 워크스페이스 행동 결과 카드 (ADR-0186 부록 B) — **폰 판** (AX-7 #2513).
 *
 * 승인 카드 가족의 **끝난 쪽**이다. 웹 `ActionResultBody` 와 같은 것을 같은 순서로
 * 그린다: 제목·상태 칩 → 행 → 결정한 사람 → 상태 문장 → 1회 고지 → 다음 길.
 * 결정 컨트롤은 없다 — 이미 끝난 일에 승인·거부할 것이 없다.
 *
 * 모델은 코어가 전부 읽어 준다(`actionResultCard`). 이 함수에는 props 를 읽는
 * 코드가 한 줄도 없고, 있어서도 안 된다 — 폰이 부록 B 를 스스로 파싱하는 순간
 * 웹과 폰은 같은 메시지를 두 규칙으로 읽는다(`actionApprovalCard.test.tsx` 의
 * 단일점 시험이 그것을 잰다).
 *
 * ## 링크 값은 이 카드에 없다 (D4)
 *
 * 1회 값은 결정 응답에만 있었고, 결정한 사람의 화면에서 한 번 보였다
 * (`LinkOnce`). 이 카드가 아는 것은 **그 일이 있었다**는 사실뿐이다.
 *
 * ## 「설정 › 멤버와 초대에서 보기」는 문이 아니라 문장이다 (이탈 기록)
 *
 * 웹은 이 자리에 설정으로 가는 버튼을 세운다. **폰에는 그 설정 화면이 없다**
 * (`src/screens/` — 멤버·초대 관리 화면 부재). 없는 방으로 가는 문은 버튼이 아니라
 * 문장이다(`LoginHandoffCardView` 머리말과 같은 규율). 문장은 이 앱의 다른 「여기서는
 * 못 한다」 문장과 같은 모양이다 — **할 일을 이름으로** 말하고 「데스크톱에서 할 수
 * 있습니다」로 끝난다(`SidebarScreen` 의 「채널 만들기와 멤버 추가는 …」). 앞 판은
 * 서버의 버튼 캡션을 콜론 뒤에 옮겨 붙였고, 무엇을 이어 가는지 말하지 않았다
 * (design-review M-4).
 *
 * 그 문장은 **목적지를 아는 경우에만** 선다. 판정은 웹과 방식이 다르다 — 웹은 설정
 * 섹션 목록(`isReachableHref`)을, 폰은 코어의 행동→목적지 표(`actionDestination`,
 * 팔레트가 같은 질문에 쓰는 표)를 묻는다. 오늘 `invite.create` 에서 두 답은 같고,
 * 부록 B 원문의 `?section=invites` 처럼 실물 화면이 없는 주소에는 둘 다 아무것도
 * 세우지 않는다(웹 R1 H1 의 fail-closed).
 *
 * 색은 웹과 같은 규칙이다. `role_required` 가 `warn` 인 것은 실패가 아니라 **때**의
 * 문제이기 때문이고(웹 `ACTION_RESULT_CHIP_CLASS` 독스트링), 폰에서는 그 역할을
 * `warn` 한 토큰이 진다(`momo-design-taste` §2: 폰은 두 역할이 겹친다).
 */
const ACTION_RESULT_TONE: Readonly<
  Record<ActionResultStatus, 'ok' | 'warn' | 'danger' | 'muted'>
> = {
  executed: 'ok',
  rejected: 'danger',
  expired: 'muted',
  role_required: 'warn',
};

/**
 * 행동마다 「그다음 할 일」과 그 일을 하는 곳. 이 빌드가 문장을 아는 행동만.
 *
 * 문장이 할 일을 이름으로 말하므로 행동마다 따로 적는다. 모르는 행동에는 문장이
 * 없다 — 무엇을 이어 갈지 모르면서 「데스크톱에서 하세요」라고 말하지 않는다.
 * 섹션 이름은 넣지 않는다: 데스크톱·웹에서는 **이 카드 자신이** 그 섹션으로 가는
 * 문을 든다(`ActionResultBody` 의 `next`).
 *
 * 낱말은 바로 위 줄(`ACTION_RESULT_SECRET_ONCE_NOTE` — 「링크는 … 다시 필요하면 새로
 * 만드세요」)의 「링크」를 잇는다. 「초대」는 이 앱의 `src/` 에서 워크스페이스 참여
 * 화면 하나에 예약된 낱말이다(#1584 — `conversationHygiene.test.tsx`).
 */
const ACTION_RESULT_ELSEWHERE: Readonly<Record<string, 'chat.actionResult.inviteElsewhere'>> = {
  // 「관리」가 아니다(design-review 2R N-A): 웹의 설정 › 멤버와 초대에는 발급된
  // 목록(읽기 전용)과 만들기 폼뿐이고 취소·재발급이 없다. 할 수 있는 것만 이름 댄다.
  'invite.create': 'chat.actionResult.inviteElsewhere',
};

/**
 * 결과 카드의 「다음 길」 문장. 목적지를 모르거나 문장을 모르면 `null`.
 */
function actionResultElsewhereCopy(
  card: AgentActionResultCard,
  formatMessage: LocaleService['formatMessage'],
): string | null {
  if (card.next === null) return null;
  if (actionDestination(card.actionId) !== card.next.href) return null;
  return Object.prototype.hasOwnProperty.call(
    ACTION_RESULT_ELSEWHERE,
    card.actionId,
  )
    ? formatMessage( ACTION_RESULT_ELSEWHERE[card.actionId])
    : null;
}

/**
 * 사람이 판단할 사실 한 줄 (라벨 · 값).
 *
 * 원본 데이터 접힘의 `detailRow` 보다 한 단 앞으로 나온다: 그쪽은 「무엇이 더
 * 실렸나」이고 이쪽은 **결정의 근거**다. 웹이 두 카드에서 같은 `LabeledRow`
 * (값 = 본문 잉크)를 쓰는 것과 같은 격이다.
 */
function FactRow({
  label,
  value,
  note,
  styles,
  testID,
}: {
  label: string;
  value: string;
  /** 값 아래 작은 한 줄(도우미 카드의 「AI가 쓴 글」 등). 없으면 지금과 같다. */
  note?: string;
  styles: ReturnType<typeof buildStyles>;
  testID: string;
}): React.JSX.Element {
  return (
    <View style={styles.factRow} testID={testID}>
      <Text style={styles.factLabel}>{label}</Text>
      {/* 값은 서버·에이전트가 쓴 한국어 문장일 수 있다(사유·결정 권한). 접히면
          어절에서 접는다 — `Sentence` 머리말의 규칙. */}
      {note === undefined ? (
        <Sentence style={styles.factValue}>{value}</Sentence>
      ) : (
        <View style={styles.factValueStack}>
          {/* 세로 상자 안에서는 `flex: 1` 이 높이 0 으로 접힌다(가로 줄의 폭 규칙). 그래서
              값은 자기 높이로 선다(#3836 시뮬레이터 캡처에서 값이 사라졌던 결함). */}
          <Sentence style={[styles.factValue, styles.factValueInStack]} testID={`${testID}-value`}>
            {value}
          </Sentence>
          <Sentence style={styles.factNote} testID={`${testID}-note`}>
            {note}
          </Sentence>
        </View>
      )}
    </View>
  );
}

function ActionResultCardView({
  card,
  directory,
  styles,
  noteStyle,
}: {
  card: AgentActionResultCard;
  directory: Directory;
  styles: ReturnType<typeof buildStyles>;
  noteStyle: ReturnType<typeof buildApprovalNoteStyle>;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const decidedBy =
    card.decidedByMemberId !== null
      ? memberFor(directory, card.decidedByMemberId)
      : null;
  const elsewhere = actionResultElsewhereCopy(card, formatMessage);
  return (
    <AgentCardFrame testID="agent-card">
      <View style={styles.cardHead}>
        <Text style={styles.cardTitle} numberOfLines={2}>
          {actionResultTitle(formatMessage, card)}
        </Text>
        <StatusChip
          label={actionResultStatusLabel(formatMessage, card.status)}
          tone={ACTION_RESULT_TONE[card.status]}
        />
      </View>
      {card.rows.length > 0 ||
      card.omittedRows > 0 ||
      decidedBy !== null ? (
        <View style={styles.factRows} testID="action-result-rows">
          {card.rows.map(row => (
            <FactRow
              key={`action-result-${row.label}`}
              label={row.label}
              value={row.value}
              styles={styles}
              testID="action-result-row"
            />
          ))}
          {card.omittedRows > 0 ? (
            <FactRow
              label={formatMessage('chat.card.other')}
              value={formatMessage('chat.card.omitted', {
                count:formatCount(card.omittedRows)})}
              styles={styles}
              testID="action-result-omitted"
            />
          ) : null}
          {decidedBy !== null ? (
            <FactRow
              label={formatMessage('chat.card.decision')}
              value={decidedBy.displayName}
              styles={styles}
              testID="action-result-decided-by"
            />
          ) : null}
        </View>
      ) : null}
      <Sentence style={styles.cardBody} testID="action-result-note">
        {actionResultStatusNote(formatMessage, card.status, card.actionId)}
      </Sentence>
      {card.secretShownOnce ? (
        <Sentence
          style={[styles.cardNote, noteStyle.guidance]}
          testID="action-result-secret-once">
          {formatMessage(ACTION_RESULT_SECRET_ONCE_KEY)}
        </Sentence>
      ) : null}
      {elsewhere !== null ? (
        <Sentence
          style={[styles.cardNote, noteStyle.guidance]}
          testID="action-result-elsewhere">
          {elsewhere}
        </Sentence>
      ) : null}
    </AgentCardFrame>
  );
}

/**
 * 승인 카드의 아래쪽 — 컨트롤, 또는 그 자리에 선 영수증·1회 링크.
 *
 * **행동 승인에서만** 사실 표와 선 하나로 가른다 (#2513 design-review H-1·M-1).
 * 행동 승인 카드는 사실 행이 다섯까지 서고, 그 바로 아래에 같은 간격으로 영수증이나
 * 버튼이 오면 「무엇이 기록됐고 지금 무엇을 하는가」가 여섯째 사실 행처럼 읽힌다.
 * 웹이 같은 자리를 `border-t border-line` 으로 가르는 것과 같은 선이다(`--line`
 * 은 폰 `border` — 선이지 컨트롤이 아니다).
 *
 * 도구 호출 승인은 **한 픽셀도 바꾸지 않는다**. 거기는 사실 표가 없어 가를 것이
 * 없고, 바꾸면 그 카드의 기존 캡처들이 낡은 증언이 된다(`measure/surfaces.tsx`
 * 머리말의 규율). 할 말이 없으면(`children` 이 비면) 선도 서지 않는다.
 */
function ApprovalFooter({
  isAction,
  styles,
  children,
}: {
  isAction: boolean;
  styles: ReturnType<typeof buildStyles>;
  children: React.ReactNode;
}): React.JSX.Element | null {
  if (children === null || children === undefined || children === false) {
    return null;
  }
  if (!isAction) return <>{children}</>;
  return (
    <View style={styles.actionFooter} testID="approval-action-footer">
      {children}
    </View>
  );
}

/**
 * 행동 승인의 판단 근거 (ADR-0186 부록 A) — 행 · 사유 · 결정 권한.
 *
 * 승인 카드는 두 얼굴을 갖되 컴포넌트는 하나다(ADR-0186 §6). 이 블록이 **있으면**
 * 행동 승인이고, 없으면 지금까지의 도구 호출 승인이 한 글자도 다르지 않게 선다.
 *
 * 결정 권한 줄은 **결정하기 전에** 누가 결정할 수 있는지 말한다. 이 줄이 없으면
 * 권한 없는 사람은 누르고 나서야 403 을 만나고, 그 실패는 화면이 미리 알 수 있었던
 * 것이다(웹 `approval-action-role` 과 같은 이유).
 */
function ApprovalActionRows({
  action,
  agentName,
  origin,
  styles,
}: {
  action: AgentApprovalAction;
  /** 카드를 올린 에이전트의 지금 이름. 팀 AI 카드의 사유 이름표가 부른다(#8097). */
  agentName: string;
  /**
   * 사유가 누구의 글인지 가르는 카드의 두 사실(ADR-0201 D6-3 팀 AI · ADR-0186 v5 먼저 제안).
   * 꼬리표는 코어 `rationaleTag` 가 웹과 같은 갈래로 고른다.
   */
  origin: Pick<AgentApprovalCard, 'proposedVia' | 'agentInitiated'>;
  styles: ReturnType<typeof buildStyles>;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const tag = rationaleTag(formatMessage, origin, agentName);
  return (
    <View style={styles.factRows} testID="approval-action-rows">
      {action.rows.map(row => (
        <FactRow
          key={`action-${row.label}`}
          label={row.label}
          value={row.value}
          styles={styles}
          testID="approval-action-row"
        />
      ))}
      {isWorkspaceWideAction(action.id) ? (
        // 「누구에게 닿는가」(ADR-0201 v2 H6-1). 웹 `approval-workspace-wide` 와 같은 줄.
        <FactRow
          label={WORKSPACE_WIDE_LABEL}
          value={WORKSPACE_WIDE_VALUE}
          note={WORKSPACE_WIDE_NOTE}
          styles={styles}
          testID="approval-workspace-wide"
        />
      ) : null}
      {action.omittedRows > 0 ? (
        <FactRow
          label={formatMessage('chat.card.other')}
          value={formatMessage('chat.card.omitted', {
            count:formatCount(action.omittedRows)})}
          styles={styles}
          testID="approval-action-omitted"
        />
      ) : null}
      {action.rationale !== null ? (
        <FactRow
          label={tag.label}
          value={action.rationale}
          {...(tag.note !== null ? {note: tag.note} : {})}
          styles={styles}
          testID="approval-action-rationale"
        />
      ) : null}
      {action.requiredRole !== null ? (
        <FactRow
          label={formatMessage('chat.card.decisionRole')}
          value={approvalRoleCopy(action.requiredRole, formatMessage)}
          styles={styles}
          testID="approval-action-role"
        />
      ) : null}
    </View>
  );
}

/**
 * 승인 카드가 지금 무엇을 말하는가 — 카드 본체와 행의 로터(#2595)가 같이 읽는다.
 *
 * `note === null` 이면 결정 컨트롤이 선다(문장이 아니라 버튼). 로터의 「승인」·
 * 「거부」는 정확히 그때만 선다.
 */
export function readApprovalCard(
  card: Extract<AgentCardModel, {kind: 'approval'}>,
  {
    formatMessage,
    approvalGates,
    approvalReceipts,
    approvalOffline,
    approvalOfflineText,
    approvalsProvided,
    viewerMemberId,
    nameFor,
  }: {
    /** 문장을 그리는 지금 언어의 사전. */
    formatMessage: LocaleService['formatMessage'];
    approvalGates?: ReadonlyMap<string, ApprovalGate>;
    approvalReceipts?: ReadonlyMap<string, ApprovalReceipt>;
    approvalOffline?: boolean;
    /**
     * `approvalOffline` 일 때 줄이 말할 문장 - 막은 **원인**(기기 오프라인 · 서버에 닿지 못함)을 가린 것(#5262, `useApprovalBlockedLine`). 없으면
     * 원인을 가리지 않는 코어 문장이다.
     */
    approvalOfflineText?: string;
    approvalsProvided?: boolean;
    viewerMemberId?: string;
    /** 참여자 동의 카드의 결정자 이름을 푼다. 문장을 그리는 카드만 넘기면 돼요. */
    nameFor?: (memberId: string) => string | undefined;
  },
) {
  // 카드가 이미 파싱돼 있으므로 여기서 맞춰 본다 — 목록 쪽에서 하려면 이
  // 파싱을 한 번 더 해야 하고, 그것은 코어 규칙의 두 번째 구현이 된다.
  const approval = gateFor(card, approvalGates ?? EMPTY_GATES);
  const receipt =
    card.approvalId === null
      ? undefined
      : approvalReceipts?.get(card.approvalId);
  const settledStatus = receipt?.status ?? card.status;
  const note = approvalCardNote({
    receiptNote: receipt?.note ?? null,
    // 참여자 동의 카드(ADR-0217)의 결정자가 아닌 사람. 판정과 문장은 코어 한 곳이 지고, 묶음 카드의
    // 대기 줄(`model.waitingFor`)도 같은 문장을 읽는다.
    waitingForParticipant: waitsForParticipant(card.action, viewerMemberId),
    participantName:
      card.action?.targetMemberId === undefined
        ? undefined
        : nameFor?.(card.action.targetMemberId),
    isResumeOffer: card.isResumeOffer,
    // 폰에는 재개 제안에 할 말이 아직 없다. 웹의 문장은 **작업 세션 패널**로
    // 가라는 안내인데(`AgentCard.tsx` — 「내 세션에서 온라인 호스트를
    // 선택하세요」) 이 클라에는 그 화면이 없다. 없는 문을 가리키느니 아무
    // 말도 하지 않는다. 그리고 이것이 옛 판을 고친다: 예전에는 재개 제안
    // 카드가 `approval === null` 이라는 이유로 「이 결정은 인박스나 데스크톱
    // 앱에서」를 입었다 — 승인이 아닌 것에 승인 문장을 붙인 것이다.
    resumeOfferText: null,
    // ## 세 값이 하나였을 때 이 자리가 무엇을 잃었나 (U4-6 리뷰 B-1)
    //
    // 앞 판은 `decidable: approval !== null` 하나를 넘겼다. 그 불리언이 세 가지
    // **서로 다른 사실**을 접고 있었다 — 「끝났는가」·「결정할 대상이 있는가」·
    // 「이 표면에서 지금 대기인가」. 코어가 그것을 가른 뒤(`approvalNote.ts`)
    // 이 호출부만 옛 이름으로 남았고, 그 결과가 **오프라인인데 승인·거부 버튼이
    // 되살아나는** 화면이었다: 넘기지 않은 `settled`·`hasTarget` 이 `undefined`
    // 라 `settled || !hasTarget` 이 참이 되고, 영수증 말고는 전부 `null` —
    // 그리고 이 파일에서 `null` 은 「할 말이 없다」가 아니라 **「컨트롤이
    // 선다」**이다. 끊긴 채로 누르면 나가지 않는 버튼이 서 있었다.
    //
    // 세 값의 출처가 각각 다르다는 것이 이 자리의 요점이다:
    //
    //   settled     원장이 답했으면 그 상태, 아니면 카드 스냅샷 — 위에서 칩이
    //               읽는 그 값(`settledStatus`)과 **같은 값**이다. 다른 값을
    //               쓰면 한 카드가 한 줄에서 두 가지를 말한다.
    //   hasTarget   카드에 결정할 대상이 있는가. 재개 제안에는 없다.
    //   pendingHere 대기 승인 **목록**이 지금도 대기라고 말하는가. 폰만 아는
    //               사실이고(웹의 타임라인 카드는 이 목록을 구독하지 않는다),
    //               다른 기기에서 결정된 건이 여기서 사라지는 근거다.
    settled: settledStatus !== 'pending',
    hasTarget: card.approvalId !== null,
    pendingHere: approval !== null,
    offline: approvalOffline === true,
    offlineText: approvalOfflineText,
    approvalsProvided,
  }, formatMessage);
  return {approval, receipt, settledStatus, note};
}

/**
 * 이모티콘 세트 카드 둘(ADR-0218 §12, #5463)이 읽는 메시지의 몫. 코어가 메시지에서 읽어 준 값만 든다 - 이 파일은 props 를 읽지 않는다
 * (`actionApprovalCard.test.tsx` 의 단일점 시험). 행동 id 가 다르면 셋 다 `null` 이다.
 */
interface ExpressionSetCards {
  set: ExpressionSetApproval | null;
  plan: ExpressionSetPlanCard | null;
  result: ExpressionSetResult | null;
}

function AgentCard({
  card,
  directory,
  viewerMemberId,
  expressionCards,
  approvalGates,
  approvalReceipts,
  approvalOffline,
  approvalsProvided,
  nowMs,
  onApprovalSettled,
  onOpenMessage,
  decisionRef,
  requestRun,
  onOpenDecision,
  onRepropose,
}: {
  card: AgentCardModel;
  viewerMemberId?: string;
  /** 세트 카드·계획 카드의 재료(메시지에서 코어가 읽은 것). 없으면 그 두 행동은 읽지 못한 카드로 선다. */
  expressionCards?: ExpressionSetCards;
  requestRun?: AgentRunProgress;
  onOpenDecision?: (approvalId: string) => void;
  /** 닫힌 묶음 카드의 「다시 요청」이 이 화면의 입력창에 초안을 넣는다 (`MessageRowActions.onRepropose`). */
  onRepropose?: (draft: string) => boolean;
  /** 행의 로터가 같은 결정을 부르는 손잡이 (#2595). */
  decisionRef?: React.Ref<ApprovalDecisionHandle>;
  /** 결과 카드의 「결정」 줄이 사람 이름을 푸는 데 쓴다. */
  directory: Directory;
  approvalGates?: ReadonlyMap<string, ApprovalGate>;
  approvalReceipts?: ReadonlyMap<string, ApprovalReceipt>;
  approvalOffline?: boolean;
  /** 서버가 승인 경로를 실었는가 (`usePendingApprovals` 의 `provided`). */
  approvalsProvided?: boolean;
  nowMs: number;
  onApprovalSettled?: (approvalId: string, outcome: DecisionOutcome) => void;
  /**
   * 고정·고정 풀기 카드의 「전문 보기」가 여는 곳 (#4705). 없으면(열 곳을 모르는 표면) 링크도
   * 서지 않는다.
   */
  onOpenMessage?: (channelId: string, messageId: string) => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const approvalNoteStyle = useStyles(buildApprovalNoteStyle);
  // 「시키기」 층(#8126): 원장을 아직 못 읽었으면 다른 데서 정하라고 하지 않고, 카드가 먼저 끝나도 결정의 답이 오는 중이면 그렇게 말한다.
  const checkingApprovals = useContext(ApprovalsCheckingContext);
  const receiving = useContext(DecisionFlightContext)?.ids.has(card.kind === 'approval' ? card.approvalId ?? '' : '') === true;
  const completionToneStyle = useStyles(buildCompletionToneStyle);
  // 승인을 막은 원인의 문장(#5262): 막을지는 화면이 `approvalOffline` 으로 정했고, 무슨 말을 할지는 연결 모델이 고른 사전 키가 정한다.
  const approvalOfflineText = useApprovalBlockedLine();
  const avatarKey = card.kind === 'approval' && hasProfileAvatarPreview(card.action)
    ? `${card.approvalId}:${card.action?.preview?.sha256}` : null;
  const [avatarReady, setAvatarReady] = useState<{key: string | null; ready: boolean;} | null>(null);
  const onAvatarReady = useCallback((ready: boolean) => {
    setAvatarReady({key: avatarKey, ready});
  }, [avatarKey]);
  if (card.kind === 'approval') {
    // 카드가 무엇을 말하는지(문장 / 컨트롤 / 둘 다 아님)는 `readApprovalCard` 한
    // 곳에서 읽는다. 행의 로터(#2595)도 같은 답을 보고 「승인」·「거부」를 세운다 —
    // 두 자리가 따로 읽으면 버튼은 없는데 로터만 남는 날이 온다.
    const {approval, receipt, settledStatus, note} = readApprovalCard(card, {
      formatMessage,
      approvalGates,
      approvalReceipts,
      approvalOffline,
      approvalOfflineText,
      approvalsProvided,
      viewerMemberId,
      nameFor: id => memberFor(directory, id)?.displayName,
    });
    // 카드를 올린 에이전트의 지금 이름(#8097).
    const agentName = teamAiNameOf(formatMessage, memberFor(directory, card.requestedByMemberId));
    // 이모티콘 세트의 두 카드(ADR-0218 §12, #5463): 같은 행동 승인 카드의 길 위에서 자기 모양으로 선다. 일반 승인·거부 단추는 세우지 않는다
    // (계획 카드는 썸네일·고지를 본 채로, 세트 카드는 칸을 고른 채로만 결정된다).
    if (card.action?.id === EXPRESSION_SET_PLAN_ACTION_ID) {
      return (
        <AgentCardFrame testID="agent-card">
          <ExpressionPlanCard
            agentName={agentName}
            card={resolveApprovalCard(formatMessage, card)}
            plan={expressionCards?.plan ?? null}
            settledStatus={settledStatus}
            note={note}
            nowMs={nowMs}
            onSettled={onApprovalSettled}
          />
        </AgentCardFrame>
      );
    }
    if (card.action?.id === EXPRESSION_SET_ACTION_ID) {
      return (
        <AgentCardFrame testID="agent-card">
          <ExpressionSetApprovalCard
            agentName={agentName}
            card={resolveApprovalCard(formatMessage, card)}
            set={expressionCards?.set ?? null}
            result={expressionCards?.result ?? null}
            settledStatus={settledStatus}
            note={note}
            nowMs={nowMs}
            onSettled={onApprovalSettled}
          />
        </AgentCardFrame>
      );
    }
    if (hasRequestBundle(card)) {
      return ( <RequestBundleCard card={card} directory={directory} viewerMemberId={viewerMemberId}
        gate={approval} receipt={receipt} nowMs={nowMs} offline={approvalOffline} run={requestRun}
        decisionRef={decisionRef} onSettled={onApprovalSettled} onOpenMessage={onOpenMessage} onOpenDecision={onOpenDecision}
        onRepropose={onRepropose} />
      );
    }
    // 「전문 보기」를 세울 카드인가. 행의 로터(`MessageRowInner`)가 같은 함수로 같은 답을 읽는다.
    const messagePreview = openableMessagePreview(
      card,
      settledStatus,
      onOpenMessage !== undefined,
    );
    return (
      <AgentCardFrame testID="agent-card">
        <View style={styles.cardHead}>
          {/* 먼저 제안 카드(#4705)는 제목 끝에 「 · 먼저 제안」 꼬리표 하나가 붙는다. 새 행도 배지도
              없다 — 제안자는 메시지 줄이 이미 말한다. */}
          <Text style={styles.cardTitle} numberOfLines={2} testID="approval-card-title">
            {approvalHeadTitle(formatMessage, card)}
          </Text>
          {/* 원장이 방금 답해 준 상태가 있으면 그것이 이긴다. 없으면 스냅샷.
              둘을 섞지 않는 이유는 사진이 잡아냈다 — 영수증이 「승인을
              기록했습니다」인데 칩이 「승인 대기」였다. */}
          <StatusChip
            label={formatMessage(APPROVAL_STATUS_KEYS[settledStatus])}
            tone={
              settledStatus === 'pending'
                ? 'warn'
                : settledStatus === 'approved'
                  ? 'ok'
                  : 'muted'
            }
          />
        </View>
        {/* 서버가 쓴 한국어 문장이다. 접히면 어절에서 접는다 — 기본 줄바꿈은
            「초 / 대 링크」처럼 낱말 가운데를 자른다(#2513 캡처 실측). */}
        {/* 팀 AI가 올린 카드 (ADR-0201 D6-3). 누가 부탁했고 누구 권한으로 실행되는지를
            결정 **전에** 말한다. 이름은 디렉터리가 먼저, 없으면 서버가 박은 이름. */}
        {card.proposedVia !== undefined && !card.proposedVia.hidden ? (
          <View style={styles.factRows}>
            <FactRow
              label={formatMessage(TEAM_AI_PROPOSAL_LABEL_KEY)}
              value={teamAiProposalLine(
                formatMessage,
                agentName,
                memberFor(directory, card.proposedVia.requesterId ?? undefined)
                  ?.displayName ?? card.proposedVia.requesterName,
              )}
              note={formatMessage(TEAM_AI_PROPOSAL_AUTHORITY_KEY)}
              styles={styles}
              testID="approval-team-ai"
            />
          </View>
        ) : null}
        {card.summary ? (
          <Sentence style={styles.cardBody}>{card.summary}</Sentence>
        ) : null}
        {/* 워크스페이스 행동의 판단 근거 (ADR-0186 부록 A · #2513). 코어가 읽어 준
            `card.action` 만 그린다 — 블록이 없으면 아래는 전부 지금까지의 도구
            호출 승인 그대로다. */}
        {card.action !== null ? (
          <ApprovalActionRows
            agentName={agentName}
            action={card.action}
            origin={card}
            styles={styles}
          />
        ) : null}
        {/* 「내 프로필 사진 바꾸기」(#4394): 한 문장과 제안된 사진은 서버 행 아래, 버튼 위에
            선다. 결정이 난 카드에는 서지 않는다 — 결과는 결과 카드가 말한다. */}
        {settledStatus === 'pending' && hasProfileAvatarPreview(card.action) ? (
          <ApprovalAvatarPreview
            key={avatarKey}
            card={card}
            agentName={memberFor(directory, card.requestedByMemberId)?.displayName ?? null}
            onReadyChange={onAvatarReady}
          />
        ) : null}
        {/* 고정·고정 풀기 카드(#4705): 앞 120자만 보고 누르지 않게 전문으로 가는 문 하나가
            결정 버튼 바로 위에 선다. 결정이 난 카드와 열 곳을 모르는 표면에는 서지 않는다. */}
        {messagePreview !== null && onOpenMessage !== undefined ? (
          <ApprovalMessagePreview preview={messagePreview} onOpen={onOpenMessage} />
        ) : null}
        {/* =====================================================================
            여기 있던 문장은 이랬다 (감사 H-1):

              // 승인/거부 버튼은 이 배치가 아니다 — 결정은 데스크톱이나 인박스에서.
              <Text>이 결정은 인박스나 데스크톱 앱에서 처리할 수 있습니다.</Text>

            승인을 기다리는 에이전트가 **지금 이 화면에 있는데** 폰은 다른 앱으로
            가라고만 했다. 감사 캡처(`m-07`)에는 같은 카드 셋이 연달아 그 한 문장만
            반복한다. 컨트롤은 새로 만들지 않는다 — 잠금화면 알림과 인박스가 이미
            쓰는 것을 그대로 부른다(세 번째 호출자).

            ## 그리고 **판정이 여기서 코어로 나갔다** (U4-4 M-3 · #1102)

            이 자리는 삼항 사슬이었고, 그 사슬의 순서 자체가 폰이 실측으로 얻은
            지식이었다 — 「영수증이 컨트롤보다 먼저」(결정한 순간 그 승인은 대기
            목록에서 빠지므로, 뒤에 두면 방금 누른 사람이 영수증 대신 예전 안내를
            읽는다). 그 지식이 이 파일 안의 `?:` 로만 있으면 웹은 그것을 다시
            짓는다. 이제 순서는 `approvalCardNote` 가 들고, 여기서는 **그 답을
            칠하기만** 한다.

            `null` 은 「할 말이 없다」가 아니라 **「컨트롤이 선다」**이다. 그래서
            아래 갈래가 셋이다: 문장 / 컨트롤 / (둘 다 아님 — 재개 제안).
            ===================================================================== */}
        <ApprovalFooter isAction={card.action !== null} styles={styles}>
        {note !== null ? (
          <>
            <Text
              style={[styles.cardNote, approvalNoteStyle[note.tone]]}
              testID={`card-approval-${note.kind}`}>
              {note.kind !== 'elsewhere'
                ? note.text
                : receiving
                  ? formatMessage('timeline.card.receiving')
                  : checkingApprovals
                    ? formatMessage('common.state.checking')
                    : note.text}
            </Text>
            {/* 버튼이 있던 자리에 링크가 선다 (ADR-0182 ① · ADR-0186 D4). 영수증
                **아래**인 것은 웹과 같은 읽는 순서다: 방금 무엇이 기록됐는지가
                먼저이고, 그 결과로 받은 값이 그다음이다. 값은 화면의 영수증 표 —
                메모리 — 에서만 온다(`ApprovalReceipt.secretOnce`). */}
            {note.kind === 'receipt' && receipt?.secretOnce !== undefined ? (
              <LinkOnce secret={receipt.secretOnce} onCopied={receipt.onSecretCopied} />
            ) : null}
          </>
        ) : approval !== null && approval.canDecide !== false ? (
          <ApprovalDecision
            approvalId={approval.approvalId}
            approveDisabled={avatarKey !== null && !(avatarReady?.key === avatarKey && avatarReady.ready)}
            deadlinePassed={deadlinePassed(approval, nowMs)}
            forbiddenCopy={
              card.action?.requiredRole
                ? roleRequiredCopy(card.action.requiredRole, formatMessage)
                : null
            }
            // 누가 결정할 수 있는지는 행동 승인에서 사실 행(「결정 권한」)이
            // 이미 말한다. 컨트롤이 「회원님의 허가」를 다시 단정하면 그 행과
            // 부딪친다(design-review H-1) — 행동 승인은 머리 문장을 세우지 않는다.
            lead={card.action !== null ? null : DEFAULT_DECISION_LEAD}
            /* 호스트 후보는 **카드 스냅샷**에서 온다(이슈 1114). 위 주석의 규율과
               어긋나 보이지만 아니다: 그 규율은 시계가 움직이면 바뀌는 사실
               (만료·이미 결정됨)을 원장에서 읽으라는 것이고, 후보 목록은 승인이
               만들어질 때 한 번 계산돼 payload와 props에 **같은 값으로** 저장된
               얼어붙은 사실이다(`work_controls.rs`가 두 칸을 한 변수에서 쓴다).
               서버가 그것을 props에도 실은 이유가 바로 이것이다 — 클라이언트가
               브로드캐스트된 메시지 하나로 라디오를 그릴 수 있도록. */
            execution={card.execution}
            onSettled={outcome =>
              onApprovalSettled?.(approval.approvalId, outcome)
            }
            testIDPrefix={`card-approval-${approval.approvalId}`}
            // 시안 `.a-acts` 알약 행동(주 = 잉크, 보조 = surface2).
            shape="pill"
            decisionRef={decisionRef}
          />
        ) : receiving ? (
          <Text style={[styles.cardNote, approvalNoteStyle.guidance]} testID="card-approval-receiving">
            {formatMessage('timeline.card.receiving')}
          </Text>
        ) : null}
        </ApprovalFooter>
      </AgentCardFrame>
    );
  }

  if (card.kind === 'login_handoff') {
    return (
      <LoginHandoffCardView
        card={card}
        styles={styles}
        noteStyle={approvalNoteStyle}
      />
    );
  }

  if (card.kind === 'completion_report') {
    return (
      <CompletionReportCardView
        card={card}
        styles={styles}
        toneStyle={completionToneStyle}
      />
    );
  }

  if (card.kind === 'action_result') {
    return (
      <ActionResultCardView
        card={card}
        directory={directory}
        styles={styles}
        noteStyle={approvalNoteStyle}
      />
    );
  }

  const cost = card.kind === 'turn' ? card.cost : null;
  // 도구 카드의 단계 줄이 이미 말한 값(도구 이름·대상)은 아래 줄에서 다시 세우지
  // 않는다(DS2-4 검수 M-6). 단계 줄에 없는 값만 남는다 — 버리는 것이 아니라 중복을
  // 걷는다. 턴 카드는 그대로다.
  // 비교는 **같음**이다(부분 문자열이 아니다 — 검수 R2 L-8): 짧은 값이 단계 문장에
  // 우연히 들어 있다고 다른 정보의 줄을 지우지 않는다.
  const frame = card.kind === 'tool' ? card.frame : null;
  const toolTitle = frame === null ? null : formatToolVerb(formatMessage, frame.verb);
  const detailRows = card.detail.rows.map(row => formatPayloadRow(formatMessage, row));
  const visibleDetailRows = frame === null
    ? detailRows
    : detailRows.filter(
        row => row.value !== frame.object && formatMessage('chat.agent.execution', { value:row.value}) !== toolTitle,
      );
  const failure = card.kind === 'turn' ? card.failure : undefined;
  const failureLabel = failure ? formatMessage(failure.labelKey) : null;
  const failureDetail = failure ? formatMessage(failure.detailKey) : null;
  return (
    <AgentCardFrame testID="agent-card">
      {card.kind === 'tool' ? (
        // 도구 실행은 에이전트 일의 **한 단계**다 — 시안 `.a-steps` 한 줄로 선다:
        // 표지(완료·진행·실패) · 무엇을 했나 · 상태 낱말(`.mt`). 한 턴의 여러 도구를
        // 한 카드로 모으는 것은 타임라인 묶음의 일이라 이 PR 밖이다(남은 일).
        <View style={styles.steps} testID="agent-card-steps">
          {card.approvalExpired === true ? (
            // 서버 만료 스윕이 승인 카드 아래에 남긴 줄(#4705, 검수 L4)은 실패가 아니라 소식이
            // 없는 것이다(ADR-0132): 결과 문장 하나, 중립의 「만료됨」, 빈 표지(`idle`).
            // 「동사 → 결과」로 잇지 않는다(이 줄에는 동사가 없다). 표지를 모델의 상태에서
            // 읽지 않고 못 박는 이유는 이 줄이 어떤 경우에도 실패의 얼굴을 입지 않게 하려는 것이다.
            <StepRow
              state="idle"
              label={typeof card.frame.outcome === 'object' && card.frame.outcome !== null
                ? formatMessage(card.frame.outcome.key)
                : card.frame.outcome ?? toolTitle ?? ''}
              meta={formatMessage(APPROVAL_STATUS_KEYS.expired)}
            />
          ) : (
            <StepRow
              state={stepStateForTurn(card.status)}
              label={frameSentence(card.frame, formatMessage)}
              meta={formatMessage(TURN_STATUS_KEYS[card.status])}
            />
          )}
        </View>
      ) : (
        <View style={styles.cardHead}>
          <Text style={styles.cardTitle} numberOfLines={2}>
            {formatMessage(card.titleKey)}
          </Text>
          <StatusChip label={formatMessage(TURN_STATUS_KEYS[card.status])} tone={toneForTurn(card.status)} />
        </View>
      )}
      {card.errorNote ? (
        <Text style={[styles.cardNote, styles.cardNoteDanger]}>{card.errorNote}</Text>
      ) : null}
      {failure ? (
        // 두 조각을 **공백**으로 잇는다 (u45 리뷰 M-2). 옛 판은 em-dash 였고,
        // 이 제품의 사용자 문장에서 그 글자는 금지다. 다른 기호로 바꾸지 않은
        // 이유: 코어가 주는 두 값은 이미 **각각 완결된 문장**이다
        // (`agentCardModel.ts` — 「연결된 계정 인증이 만료되었습니다.」 +
        // 「AI에서 …」). 완결된 두 문장 사이에 필요한 것은 공백뿐이고,
        // 콜론이나 괄호를 끼우면 없던 종속 관계를 지어내게 된다.
        <Text style={styles.cardNote}>
          {`${failureLabel} ${failureDetail}`}
        </Text>
      ) : null}
      {cost ? (
        <Text style={styles.cardMeta}>
          {[
            cost.model,
            cost.promptTokens !== undefined
              ? formatMessage('chat.agent.input', {
                  count:formatCount(cost.promptTokens)})
              : null,
            cost.completionTokens !== undefined
              ? formatMessage('chat.agent.output', {
                  count:formatCount(cost.completionTokens)})
              : null,
            cost.costMicroUsd !== undefined
              ? cost.estimated
                ? formatMessage('chat.agent.estimated', {
                    value:formatMicroUsd(cost.costMicroUsd, formatMessage)})
                : formatMicroUsd(cost.costMicroUsd, formatMessage)
              : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        </Text>
      ) : null}
      {visibleDetailRows.length > 0 || card.detail.withheld > 0 ? (
        <View style={styles.detailRows}>
          {visibleDetailRows.map(row => (
            <View key={row.label} style={styles.detailRow}>
              <Text style={styles.detailLabel}>{row.label}</Text>
              <Text style={styles.detailValue} numberOfLines={3}>
                {row.value}
              </Text>
            </View>
          ))}
          {card.detail.withheld > 0 ? (
            <Text style={styles.cardMeta} testID="agent-card-withheld">
              {formatMessage('chat.agent.withheld', {
                count:card.detail.withheld})}
            </Text>
          ) : null}
        </View>
      ) : null}
    </AgentCardFrame>
  );
}

function ArtifactCard({
  artifact,
  state,
}: {
  artifact: ArtifactPresentation;
  state: ArtifactState | null;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const note = state ? artifactNote(formatMessage, state) : null;
  const provisional = isProvisional(state);
  return (
    <View style={styles.card} testID="artifact-card">
      <View style={styles.cardHead}>
        <Text style={styles.cardTitle} numberOfLines={2}>
          {artifactTitleText(formatMessage, artifact.title)}
        </Text>
        {state ? (
          <StatusChip label={formatMessage(TURN_STATUS_KEYS[state.status])} tone={toneForTurn(state.status)} />
        ) : null}
      </View>

      {note ? (
        <Text style={[styles.cardNote, note.tone === 'danger' && styles.cardNoteDanger]}>
          {note.live ? `${note.text} …` : note.text}
        </Text>
      ) : null}

      {artifact.kind === 'diff' ? (
        <>
          <Text style={styles.cardMeta}>
            {/* The counts are labelled as not-final whenever the turn that
                produced them had not finished — a bare `+12 −3` under a
                streaming turn is a confident number about an incomplete patch. */}
            {formatMessage(
              provisional
                ? 'chat.artifact.diffSummaryProvisional'
                : 'chat.artifact.diffSummary',
              {
                files:artifact.files.length,
                additions:formatCount(artifact.additions),
                deletions:formatCount(
              artifact.deletions,
            )},
            )}
          </Text>
          {artifact.files.slice(0, 6).map(file => (
            <View key={file.id} style={styles.fileRow}>
              <Text style={styles.filePath} numberOfLines={1} ellipsizeMode="head">
                {diffFilePathText(formatMessage, file)}
              </Text>
              <Text style={styles.fileCounts}>
                {`+${file.additions} −${file.deletions}`}
              </Text>
            </View>
          ))}
          {omittedFileCount(artifact) > 0 ? (
            <Text style={styles.cardMeta}>
              {formatMessage('chat.artifact.moreFiles', {
                count:omittedFileCount(artifact)})}
            </Text>
          ) : null}
          {isTruncated(artifact) ? (
            <Text style={styles.cardMeta}>
              {formatMessage('chat.artifact.truncated', {
                shown:formatCount(artifact.displayedLineCount),
                total:formatCount(
                artifact.totalLineCount,
              )}
              )}
            </Text>
          ) : null}
        </>
      ) : null}

      {artifact.kind === 'oversized' ? (
        // em-dash 를 뺀 자리에 다른 기호를 넣지 않고 **바로 위 형제의 목소리**를
        // 따랐다 (u45 리뷰 M-2): 잘린 diff 는 이미 「너무 길어 N줄만
        // 표시했습니다. 전체는 M줄입니다.」라고 말한다. 같은 종류의 사실(다 못
        // 보여 준다 + 전체 크기 + 어디서 보면 되는가)이므로 같은 모양으로 말한다.
        <Text style={styles.cardMeta}>
          {formatMessage('chat.artifact.oversized', {
            total:formatCount(
            artifact.totalLineCount,
          )}
          )}
        </Text>
      ) : null}

      {artifact.kind === 'commit' || artifact.kind === 'pr' ? (
        <View>
          {artifact.repository ? (
            <Text style={styles.cardMeta}>{artifact.repository}</Text>
          ) : null}
          {artifact.branch ? (
            <Text style={styles.cardMeta}>{artifact.branch}</Text>
          ) : null}
          {artifact.url ? (
            // BL-3 의 나머지 절반. 이 줄은 강조색만 링크이고 **동작이 없었다** —
            // 링크처럼 생긴 것이 링크가 아닌 것은 아무것도 없는 것보다 나쁘다.
            // 본문 링크와 같은 문을 쓴다(`openLink` — 코어 `safeHref` 재확인).
            <Pressable
              accessibilityRole="link"
              accessibilityLabel={formatMessage('chat.artifact.open', {
                url:artifact.url})}
              hitSlop={META_HIT_SLOP}
              onPress={() => openLink(artifact.url as string)}
              testID="artifact-link">
              <Text style={styles.cardLink} numberOfLines={1}>
                {artifact.url}
              </Text>
            </Pressable>
          ) : null}
          {artifact.urlRejected ? (
            <Text style={[styles.cardNote, styles.cardNoteDanger]}>
              {
                artifact.rejectedHost ? formatMessage('chat.artifact.rejectedHost', {
                    host:artifact.rejectedHost}) : formatMessage('chat.artifact.rejected')}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

// ---- the message row --------------------------------------------------------

// =============================================================================
// 리렌더 계측 seam (goal RN-P2a / #997)
//
// 성능 주장은 **셀 수 있어야** 주장이다. 이 배치가 고치는 결함은 "화면이 다시
// 그려질 때마다 붙어 있는 모든 메시지 행이 통째로 다시 그려진다"이고, 그 수리를
// 잠그는 단정은 「신호가 한 번 갱신되면 메시지 행 리렌더 0회」다. 그 0을 밖에서
// 셀 방법은 없다 — `React.memo` 의 bail-out 은 정의상 부모에게 보이지 않고,
// 컴포넌트를 감싸서 세면 감싼 자리가 memo 바깥이라 언제나 호출된다.
//
// 그래서 계측은 안에 있다. 정수 하나 증가이므로 릴리스에서 잰 값은 0에 가깝고,
// 이 파일이 이미 들고 있는 다른 seam들(`anchorRef`·`metricsRef`·
// `agentWorkingSnapshot`)과 같은 종류의 것이다: 앱이 실제로 그리는 그 나무를
// 재는 자리.
// =============================================================================

let rowRenders = 0;

/** 이 프로세스가 시작된 뒤 그려진 `MessageRow` 본문의 수. */
export function messageRowRenderCount(): number {
  return rowRenders;
}

/** 계측 구간의 시작점. 테스트가 델타를 재기 위해 부른다. */
export function resetMessageRowRenderCount(): void {
  rowRenders = 0;
}

/** What a row can do, supplied by the surface that owns the state. */
export interface MessageRowActions {
  myMemberId: string;
  onOpenDecision?: (approvalId: string) => void;
  /**
   * 도우미의 「작업 요청 열기」 카드(`work.request.open`, #4972)를 눌렀다: 「내 맥에 보내기」 시트를
   * 작업 요청 모드로, 카드가 가진 글·도구로 미리 채워 연다. 보내는 것은 사람이다. 시트를 열 곳이 없는
   * 표면은 이 줄을 주지 않고, 그때 카드는 누를 단추 없이 한 줄로 선다.
   */
  onOpenWorkRequest?: (prefill: WorkRequestOpen) => void;
  /** Optimistic in the hook; rejects with the error the row turns into a line. */
  onToggleReaction: (message: Message, emoji: string) => Promise<void>;
  onEdit: (message: Message, body: string) => Promise<void>;
  onDelete: (message: Message) => Promise<void>;
  /**
   * 이슈 #1112 — 고정하거나 고정을 푼다. 방향은 `pinned` 가 지므로 한 콜백이다.
   * Optimistic only in the unpin direction (the hook explains why); rejects with
   * the error the row turns into a line.
   *
   * Absent on a surface with no channel behind it (the measurement harness),
   * exactly as `onQuote` is.
   */
  onTogglePin?: (message: Message) => Promise<void>;
  /**
   * Open this message's thread. Absent when there is nowhere to open — inside a
   * thread already, or on a surface with no thread panel. A rollup with no
   * handler renders as a LABEL rather than a dead button (QA P3 1-1).
   */
  onOpenThread?: (message: Message) => void;
  /**
   * 이 메시지에 **그 자리에서** 스레드 답글을 단다 (#4869) — 입력칸 머리에 답글 대상을 걸고 초점을 준다. 대화 화면에 머물고
   * 스레드 화면(`onOpenThread`)으로 옮겨 가지 않는다. 오른쪽→왼쪽 밀기와 행동 시트의 「답글 달기」(VoiceOver 의 길)가 **같은
   * 이 핸들러**를 부른다. 없으면(스레드 안·계측 하네스) 밀기는 서지 않고 시트의 「답글 달기」는 예전처럼 스레드를 연다.
   *
   * `onOpenThread` 와 다른 장치다 — 하나는 대화를 옆으로 치우고 하나는 여기 남는다. 한 핸들러에 플래그를 달아 접으면
   * 표면이 둘을 하나로 다루기 시작한다(`onQuote` 가 같은 이유로 따로 있다).
   */
  onReplyInline?: (message: Message) => void;
  /**
   * Quote this message: bind it to the composer as 인용, in the MAIN channel.
   *
   * Deliberately NOT `onOpenThread` with a flag. The two are different devices
   * (ADR-0148) and they go to different places — a thread is another screen, a
   * quote stays here — so folding them into one handler would be the first step
   * toward the surface treating them as one thing.
   */
  onQuote?: (message: Message) => void;
  /**
   * Scroll to the message this row quotes. ONE identity for the whole list (see
   * `quoteReachable`); the row hands back its own message and the surface reads
   * the target off it, because the row does not know what the page holds.
   */
  onJumpToQuoted?: (message: Message) => void;
  /** The gesture was used at least once, so the hint can retire itself. */
  onLongPressUsed?: () => void;
  /** 작성자 신원을 연다. 사람은 프로필 시트, 에이전트는 기존 상세 표면으로 간다. */
  /** `from` 은 누른 얼굴의 자리다 — 카드가 거기서 자란다(#8126). */
  onOpenProfile?: (memberId: string, from?: FaceOrigin) => void;
  /**
   * 이 메시지의 링크 미리보기를 **모두에게서** 지운다(#4883, 작성자 전용 — 서버가 403 으로 같은 규칙을 지킨다). 없으면
   * 링크 시트에 지우기 행이 서지 않는다(채널이 없는 표면). 실패하면 던지고, 시트가 확인 단계 안에서 문장으로 말한다.
   */
  onRemoveUnfurls?: (message: Message) => Promise<void>;
  /**
   * 에이전트 답 밑의 「기억 n개 참고」 칩이 영수증을 읽을 워크스페이스 (#3166).
   * 없으면 칩을 세우지 않는다(측정 하네스처럼 서버가 없는 표면). 행 props가 아니라
   * `actions`에 실은 이유: `actions`는 이미 동일성으로 비교되므로 memo 비교자를 건드리지
   * 않는다.
   */
  workspaceId?: string;
  /** 칩 시트의 근거를 누르면 그 메시지로 데려간다. */
  onOpenMemoryEvidence?: (link: MemoryEvidenceLink) => void;
  /**
   * 고정·고정 풀기 승인 카드의 「전문 보기」가 그 메시지(다른 채널일 수 있다)로 데려간다 (#4705).
   * 화면의 앵커 열기를 그대로 쓴다(ADE 카드의 「대화로」와 같은 기계). 없으면 링크도 로터 행동도
   * 서지 않는다: 열 곳을 모르는 표면에 눌러도 아무 일 없는 버튼을 두지 않는다.
   */
  onOpenMessage?: (channelId: string, messageId: string) => void;
  /**
   * 닫힌 승인 카드(만료·거부·실패)의 「다시 요청」이 **이 화면의** 입력창에 초안을 넣는다 (#5171). 넣었으면 `true`, 입력창이 쓰던
   * 글을 들고 있어서 거절했으면 `false`다(웹 `seedComposerText` 와 같은 규칙). 없으면(입력창이 없는 표면) 단추가 서지 않는다 —
   * 눌러도 아무 일 없는 버튼을 두지 않는다.
   */
  onRepropose?: (draft: string) => boolean;
  /** 신호 글 조작 핸들러 (ADR-0235 D5, #7468). */
  onPauseSignal?: (signalId: string) => Promise<SignalStateSnapshot | void> | SignalStateSnapshot | void;
  onTakeOverSignal?: (signalId: string) => Promise<SignalStateSnapshot | void> | SignalStateSnapshot | void;
  onRevertSignalDecision?: (signalId: string) => Promise<SignalStateSnapshot | void> | SignalStateSnapshot | void;
}

export interface MessageRowProps {
  message: Message;
  startsGroup: boolean;
  shape?: PhoneShape;
  /**
   * 이 행이 묶음(같은 사람 · 같은 분)의 **마지막 줄**인가 (#6187). 내 글은 이 줄에만 시각이 선다(말풍선 왼쪽 아래 칸). 목록이 다음 줄을 보고
   * 정한다(`groupEnds.ts`). 안 주면(단독 행을 세우는 표면) 마지막 줄로 읽는다 — 시각을 지어 빼지 않는다.
   */
  endsGroup?: boolean;
  /**
   * 남의 글 줄에서 시각이 서는 자리(#6188, 시안 6 B1 · 덧물음 ㄱ · ㄴ): `'chunk'` 는 이 줄의 맨 아래 덩어리 옆, `'head'` 는 이름 줄 오른쪽 끝,
   * `null` 은 이 줄에 시각이 없다. 목록이 묶음 전체를 보고 정한다(`groupEnds.ts`). 안 주면(단독 행을 세우는 표면) 이 줄 혼자를 한 묶음으로 읽는다.
   * 내 글 · 「줄로 보기」 배치는 읽지 않는다.
   */
  sideTime?: SideTimeSpot | null;
  directory: Directory;
  chips: ReactionChip[];
  /**
   * 이슈 #1112 — 이 메시지가 지금 고정돼 있는가. 목록이 든다.
   *
   * 행이 채널의 고정 지도를 통째로 들지 않는 이유는 `chips` 와 같다: 어딘가에서
   * 아무거나 고정될 때마다 붙어 있는 행이 전부 다시 그려진다.
   */
  pinned?: boolean;
  channelKind?: Channel['kind'];
  channelArchived?: boolean;
  /** This paused-agent notice stands in for N of them (core folded the rest). */
  pausedRepeat?: number;
  /**
   * 이 행에 적용할 서버 확인 `signal_state` 스냅샷 (ADR-0235 D1, #7468).
   * 원글은 불변이므로 바뀐 상태가 별도로 전달될 때 행의 상태 한 줄·조작 자격만 갱신한다.
   */
  signalState?: SignalStateSnapshot;
  /**
   * 이 묘비가 자기를 포함해 **몇 개의 삭제된 메시지를 대신하는가** (2 이상, 감사 M-1).
   *
   * 그 외의 행에는 없다. 접기 판정은 목록이 하고(`foldDeletedRuns`), 이 행은
   * 자기가 몇을 대신하는지만 듣는다 — `pausedRepeat` 이 이미 쓰는 모양 그대로다.
   */
  deletedRepeat?: number;
  /**
   * 방금 점프해서 도착한 행인가 (#1076).
   *
   * 목록이 든다. 행이 스스로 알 수 없는 사실이기도 하지만, 무엇보다 **한 번에 한
   * 행만** 참이어야 하고 그것을 아는 것은 목록뿐이다. 표시가 언제 물러나는지는
   * `styles.rowLanded` 주석과 `landedHighlight.ts` 머리말에 있고, 물러나는 **모양**은
   * `LandedTintFade` 가 든다 — 이 prop 이 참에서 거짓이 되는 순간에만 일한다.
   */
  landed?: boolean;
  /**
   * 대화 안 검색으로 착지한 메시지라면 **찾은 말**(#5384). 목록이 선택한 결과의 행에만 건넨다. 본문 말풍선 안에서 이 말과 같은 글자가 칠해진다(`MessageBody.searchMatch`) —
   * 착지 틴트(`landed`, 1.5초)와 달리 검색 막대가 서 있는 동안 남는다. 문자열 하나라 동일성 비교로 충분하다.
   */
  searchMatch?: string;
  /** 지금 보고 있는 결과의 줄인가(#8126, 시안 4판 A) — 말풍선에 고리가 서고 시각이 비켜선다. 한 번에 한 줄만 참이다. */
  searchCurrent?: boolean;
  nowMs: number;
  /** A server-stored `failed` row offers a fresh send, not a replay. */
  onResend?: (message: Message) => void;
  /** Absent on read-only surfaces (the measurement harness, search previews). */
  actions?: MessageRowActions;
  /**
   * 보는 사람. 행동(`actions`)을 싣지 않지만 카드에 답하는 자리(「바로 시키기」 시트, #8125)가 넣는다: 승인 · 제안 카드가 「나에게 온
   * 것」인지는 이 값으로 정한다. `actions` 가 있으면 그쪽이 이긴다.
   */
  viewerMemberId?: string;
  /** 내가 신고한 글이면 그 묶음(ADR-0241 D5). 목록이 접어서 건넨다. 목록이 없는 자리에서는 줄의 문이 스스로 짓는다. */
  hidden?: HiddenRun;
  /** 이 방에서 펼친 글. `hidden`이 있는 줄에만 건넨다: 펼치고 가릴 때마다 새 값이라, 모든 줄에 주면 목록이 통째로 다시 그려진다. */
  reveal?: Reveal;
  /**
   * The reply rollup to draw, folded from the server's and this client's own
   * (`threadContext.rollupFor`). Absent on a surface that has no list around it
   * — then the server's is all there is, which is what this row used to use
   * unconditionally and why replying looked like it did nothing.
   */
  rollup?: ThreadRollup | null;
  /**
   * The message this one answers. `undefined` on a surface that does not mark
   * replies (inside a thread every row is one, so saying so on each is noise);
   * `null` when this IS a reply whose root is not loaded — the row then says
   * 답글 without claiming to know to whom.
   */
  replyParent?: Message | null;
  /**
   * 바로 위에 선 글이 이 답의 원글이다(#8126). 답글 줄은 방금 읽은 글을 한 번 더 보여 줄 뿐이라 그리지도 읽지도 않는다. 스레드로 가는 문(행을 누름)은 그대로다:
   * `replyParent` 를 비우면 그 문까지 닫힌다.
   */
  replyHomeRedundant?: boolean;
  /**
   * The message this one QUOTES (ADR-0148 `reply_to_id`), already resolved.
   *
   * A different device from `replyParent` and never a substitute for it — see
   * `ReplyHomeLine`'s header. `null`/`undefined` means this row quotes nothing.
   *
   * **The value rides the page.** The server LEFT JOINs the quoted row onto
   * every history page (`momo-messaging/src/message.rs:1062`), so the caller
   * unpacks what it already holds and this row never asks for anything. A row
   * that fetched its own quote would turn one scroll into a request storm,
   * hardest exactly when the conversation is busy.
   */
  quote?: QuoteBlockModel | null;
  /**
   * 위 `quote` 를 **그리지 않는다** — 에이전트의 답이 같은 목록의 바로 위 메시지를 가리킨다(#5357, 코어 `isQuoteRedundant`).
   *
   * `quote` 를 `null` 로 비우지 않고 이 플래그를 따로 두는 까닭: 걸러지기 전의 블록이 아직 일을 한다. 도우미가 넘기는 줄은 실시간으로 온 행이면
   * 원래 요청의 본문을 이 블록에서 읽는다(`delegateSourceBody`) — 요청이 바로 위에 있는 때가 정확히 이 플래그가 켜지는 때다. 그리는 자리(블록)와
   * 말하는 자리(화면 낭독의 「인용」 문장·「인용한 원본으로 이동」 동작)만 이 플래그를 따른다. 없으면 `false` 다.
   */
  quoteRedundant?: boolean;
  /** 로드된 인용 원본의 첨부 수. 인용 안에서는 바이트 대신 최소 표지만 그린다. */
  quoteAttachmentCount?: number;
  /**
   * 이 메시지의 링크 카드 투영(ADR-0170 D5, #4883). 목록이 `unfurlRowsFor` 로 건넨다 — 카드가 없는 모든 줄이 **같은 빈
   * 배열**을 받아야 아래 비교자의 동일성 비교가 맞는다. 없으면(측정 하네스·검색 미리보기) 카드는 그려지지 않는다.
   */
  unfurls?: readonly MessageUnfurl[];
  /**
   * 이 행의 승인 카드를 **지금 결정할 수 있는가** (감사 H-1 / goal U4-g).
   *
   * `null`/`undefined` 면 컨트롤을 안 세운다. 왜 그 넷인지는 `approvalGate.ts`
   * 머리말이 든다 — 요약하면 카드는 메시지의 스냅샷이고 「지금 무엇이 참인가」는
   * 승인 원장만 안다.
   *
   * **값이 페이지를 타지 않는다.** 인용(`quote`)과 다른 점이 여기다: 인용은 서버가
   * 히스토리 페이지에 LEFT JOIN 해 주지만 승인의 기한·가역성은 그 페이지에 없다.
   * 그래서 화면이 대기 목록을 **한 번** 구독하고 행마다 나눠 준다 — 행이 스스로
   * 물으면 스크롤 한 번이 요청 폭풍이 된다.
   */
  approvalGates?: ReadonlyMap<string, ApprovalGate>;
  /**
   * 결정이 끝난 뒤 이 행이 말할 영수증. 화면이 든다.
   *
   * 행이 들 수 없는 이유: 결정하면 그 승인은 대기 목록에서 빠지고 `approval` 이
   * `null` 이 된다 — 즉 **컨트롤과 영수증은 같은 순간에 서로 반대로 움직인다**.
   * 영수증을 행의 상태로 두면 그 행이 목록에서 사라질 때 영수증도 함께 사라져,
   * 사람은 자기가 무엇을 했는지 못 본 채 카드가 조용히 바뀐 것만 본다.
   * (인박스가 이미 같은 이유로 화면에 둔다.)
   */
  approvalReceipts?: ReadonlyMap<string, ApprovalReceipt>;
  /**
   * 연결이 끊겼는가. 끊겼으면 컨트롤 대신 **인박스와 같은 문장**이 선다.
   *
   * 같은 결정 컨트롤이 화면마다 다른 오프라인 결을 가지면 어휘 분열이다. 판정은
   * 화면이 하고(`useOnline`), 문장은 두 화면이 같은 상수를 든다.
   */
  approvalOffline?: boolean;
  /**
   * 서버가 승인 경로를 실었는가 (`usePendingApprovals` 의 `provided`).
   *
   * 이 사실이 코어 판정에 들어가는 이유: 원장이 없는 서버에서는 온라인이 되어도
   * 아무 일도 일어나지 않으므로 「다시 연결되면 여기서」가 거짓말이 된다
   * (`approvalCardNote` 가 오프라인보다 이 갈래를 앞에 두는 이유).
   */
  approvalsProvided?: boolean;
  /** 결정을 원장에 보낸 뒤. 화면이 영수증을 만들고 목록을 무효화한다. */
  onApprovalSettled?: (approvalId: string, outcome: DecisionOutcome) => void;
  /**
   * ADR-0155 — 이 메시지를 쓴 run 이 **끝난 것을 보았는가**.
   *
   * 목록이 넣는다(`Timeline`). 행이 직접 스토어를 구독하면 아무 run 이나 끝날 때
   * 화면의 모든 줄이 다시 그려지고, 이 목록은 가상화되어 있어서 그 비용이 바로
   * 스크롤로 나온다. 기본값 `undefined` 는 「모른다」이고, 모를 때 아무 말도 하지
   * 않는 것이 이 판정의 보수적인 쪽이다.
   */
  runEnded?: boolean;
  /**
   * #3824 — 내가 보낸 이 메시지가 일으킨 run들(서버 진행 읽기). 목록이 넣는다: 행이
   * 스토어를 구독하면 아무 run이나 바뀔 때 모든 행이 다시 그려진다. 넣지 않으면(남의
   * 메시지) 줄이 없다. 빈 배열은 「아직 없음」이다.
   */
  runStatus?: readonly AgentRunProgress[];
  requestChip?: TriggerChip | null;
  requestCardTarget?: Message;
  requestRun?: AgentRunProgress;
  requestThinking?: boolean;
  /** 하는 일을 맨 아래 줄이 말하는 동안 그 줄이 비켜선 모습(#8126). */
  requestQuiet?: RequestQuiet;
  /**
   * 이 행의 접근성 요소(아래 `accessible` 뿌리)를 목록에 알린다 (#1892 R1 M-3).
   *
   * 점프 필은 누르는 순간 사라지고, 목록은 착지한 행으로 VoiceOver 초점을 옮겨야
   * 한다. 초점을 받을 것은 **이 뿌리**다 — 행을 새 틀로 감싸 ref 를 달면 감싸는
   * 순간 행이 다시 마운트되고, 틀은 접근성 요소도 아니다. 돌려받는 함수가 떼는
   * 일이다. 목록이 한 함수를 모든 행에 나눠 주므로 동일성으로 비교해도 memo 가
   * 맞는다.
   */
  registerRowNode?: (id: string, node: View) => () => void;
  /**
   * **대기 중인 서버 사본**이다(#4455 design-review r3 H3, `sendArrival.ts` 「사진은 서버 사본을 먼저 마운트해 두고」). 사진 메아리가
   * 서버 사본에 자리를 내줄 때 새 `<Image>` 가 첫 프레임에 안 그려져 타일이 한 프레임 빈 면으로 번쩍이므로, 서버 사본을 **눈에 안 보이는
   * 채 미리 마운트**해 이미지를 그려 두고 메아리가 걷히는 커밋에 드러낸다. 대기 중에는 높이 0 · 투명 · 위 여백 없음 · 눌림·낭독 없음 —
   * 레이아웃에 자리를 안 차지하고(자식은 넘쳐 그려지지만 투명하다) 메아리가 아직 그 자리를 지킨다. **구조는 그대로 둔다**: 같은
   * 인스턴스가 대기에서 드러남으로 이어져야 하므로 스타일·접근성 속성만 바꾼다.
   */
  standby?: boolean;
  channels?: readonly Channel[];
  resolvedOriginRefs?: ReadonlyMap<string, readonly ResolvedMessageRef[]>;
}

/**
 * 링크 카드의 로터 행동 이름(#4883). 행이 접근성 원소 하나라 카드 안의 `Pressable` 에 VoiceOver 가 닿지 않으므로,
 * 카드마다 「열기」 하나(이름 = 카드의 낭독 문장)와 첫 카드의 시트(복사·공유·지우기) 하나를 올린다. 카드는 최대 셋이다.
 */
const UNFURL_OPEN_ACTION_PREFIX = 'momoUnfurlOpen:';
/** 길게 눌러 시트를 여는 손맛 — 메시지 시트와 링크 시트가 같은 이벤트를 쓴다. */
const MESSAGE_MENU_HAPTIC: HapticEvent = 'messageMenu';
const UNFURL_MENU_ACTION_NAME = 'momoUnfurlMenu';
/** 가린 글의 로터 행동: 인용을 이 자리에서 펴고 접기, 펼친 묶음을 다시 가리기(ADR-0241 D5). */
const QUOTE_VEIL_ACTION_NAME = 'momoQuoteVeil';
const HIDE_AGAIN_ACTION_NAME = 'momoHideAgain';
const NO_CARD_MODELS: ReturnType<typeof cardModelsFor> = [];

/**
 * 로터가 읽을 링크 라벨.
 *
 * 여럿이면 **첫 개만** 올린다 — 스무 개짜리 답에 액션 스무 개를 얹으면 로터가
 * 그 자체로 못 쓸 물건이 되고, 그것은 「하나의 원소」 규칙을 다른 방식으로
 * 깨는 것이다. 대신 라벨이 **총 개수와 목적지**를 말한다: 첫 개만 준다는 사실도,
 * 어디로 가는지도 숨기지 않는다.
 *
 * 둘째 링크부터는 지금 닿을 길이 없다 — 알려진 한계이고 #1071 에 적었다.
 * (시트에 링크 절을 만드는 것이 후속 후보이지만 이 배치의 범위가 아니다.)
 */
function linkActionLabel(
  formatMessage: LocaleService['formatMessage'],href: string, count: number): string {
  let host = '';
  try {
    host = new URL(href).host;
  } catch {
    host = '';
  }
  const where = host === '' ? formatMessage('chat.link.open') : formatMessage('chat.link.openHost', {host});
  return count > 1 ? formatMessage('chat.link.openFirst', {where,count}) : where;
}

/**
 * 맡길 원래 요청의 본문 (ADR-0201 D5). 페이지에 동봉된 인용이 먼저, 없으면 화면이 그린
 * 인용 블록(잘리지 않은 것만). 둘 다 없으면 null 이고, 그때 본문은 지어내지 않는다.
 */
function delegateSourceBody(
  delegate: TeamAiDelegate,
  message: Message,
  quote: QuoteBlockModel | null | undefined,
): string | null {
  const id = delegate.sourceMessageId;
  if (id === null) return null;
  if (
    message.replyTo !== undefined &&
    message.replyTo.id.toLowerCase() === id.toLowerCase()
  ) {
    return message.replyTo.body ?? null;
  }
  if (
    quote?.kind === 'ready' &&
    !quote.truncated &&
    quote.targetId.toLowerCase() === id.toLowerCase()
  ) {
    return quote.lines.join('\n');
  }
  return null;
}

function MessageRowInner(rowProps: MessageRowProps): React.JSX.Element {
  const {
  message,
  startsGroup,
  shape,
  endsGroup = true,
  sideTime: sideTimeSpot,
  directory,
  chips,
  pinned,
  channelKind,
  channelArchived = false,
  pausedRepeat,
  deletedRepeat,
  landed,
  searchMatch,
  searchCurrent,
  nowMs,
  onResend,
  actions,
  rollup: rollupOverride,
  replyParent,
  replyHomeRedundant = false,
  quote,
  quoteRedundant = false,
  quoteAttachmentCount,
  unfurls = NO_UNFURLS,
  approvalGates,
  approvalReceipts,
  approvalOffline,
  approvalsProvided,
  onApprovalSettled,
  runEnded,
  runStatus,
  requestChip,
  requestCardTarget,
  requestRun,
  requestThinking,
  requestQuiet,
  registerRowNode,
  standby,
  signalState,
  channels,
  resolvedOriginRefs,
  viewerMemberId,
  hidden,
  reveal,
  } = rowProps;
  const readerId = actions?.myMemberId ?? viewerMemberId;
  const styles = useStyles(buildStyles);
  /** 꾹 눌러 떠 있는 사본인가(#8126) · 스레드 화면의 원글인가. */
  const isHeld = useHeldMessage(), isLead = useContext(ThreadLeadContext);
  // 좌우 배치(#6187)는 말풍선 배치에서만이다 — 줄 보기 배치(`layout: 'row'`)에서는 모든 글이 예전처럼 왼쪽이다.
  const bubbleChoice = useBubbleChoice();
  const rowLayout = isLead || bubbleChoice?.layout === 'row';
  const {width: windowWidth, fontScale} = useWindowDimensions();
  const expressions = useExpressionItems();
  const spokenExpression = (value: string) => expressionMessageModel(value, expressions).tokens
    .map(token => token.type === 'expression' ? expressionAltText(token.expression) : token.text)
    .join('');
  rowRenders += 1;
  const openDecisionStage = useOpenDecisionStage();
  // 정리(cleanup) 형식의 ref — 떼는 쪽이 자기가 붙인 노드를 지목한다(R1 M-3).
  const messageId = message.id;
  const hostRef = useRef<View | null>(null);
  const rowNodeRef = useCallback(
    (node: View | null) => {
      if (node !== null) hostRef.current = node;
      return node !== null && registerRowNode !== undefined
        ? registerRowNode(messageId, node)
        : undefined;
    },
    [registerRowNode, messageId],
  );
  // 이 행이 **그리고 말하는** 인용. 걸러지기 전의 `quote` 는 위임 줄의 원문 읽기(`delegateSourceBody`)만 쓴다 — 이유는 `quoteRedundant` 의 prop 주석.
  const drawnQuote = quoteRedundant ? null : quote;
  // #5577 — 서버 결과 카드·칩(턴 기록·도우미 꼬리)은 작성자가 에이전트일 때만 선다: 종류는 멤버 목록에서 온다.
  const authorKind = memberFor(directory, message.authorMemberId)?.kind;
  // 신고한 글을 가리키는 카드는 그 말을 비운다(ADR-0241 D5). 낭독 문장도 같은 카드에서 온다.
  const maskCard = useMaskCard();
  const presentation = useMemo(() => {
    const own = rowPresentation(message, authorKind);
    return own.card ? {...own, card: maskCard(own.card)} : own;
  }, [message, authorKind, maskCard]);
  const reports = useHidden();
  const verdictOf = useHiddenVerdict();
  const hiddenText = useHiddenText();
  // 이 줄이 가리키는 가린 글을 이 자리에서 펼쳤는가(ADR-0241 D5).
  const [quoteOpen, setQuoteOpen] = useState(false);
  const quoteVeiled = drawnQuote != null && verdictOf(drawnQuote.targetId) !== null;
  // 신고한 글을 막 펼쳤다: 누른 무늬가 사라져서, 화면 읽기의 초점은 그 자리에 선 첫 글이 받는다.
  useEffect(() => {
    if (hidden?.ids[0] === messageId && reveal?.isFresh(messageId)) focusOn(hostRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // 이 줄에 링크 카드 묶음이 서는가(#6188): 남의 글의 시각은 맨 아래 덩어리 옆이라 카드가 서면 카드 옆이다. 훅이라 늘 부른다.
  const unfurlMay = message.state !== 'deleted' && messageMayHaveUnfurls(message.body);
  const unfurlShows = useUnfurlShows(unfurls, message.id, unfurlMay) && message.state !== 'deleted' && (unfurls.length > 0 || unfurlMay);
  // 이모티콘 세트의 두 카드가 읽는 메시지의 몫(ADR-0218 §12, #5463). 코어가 행동 id 로 먼저 거르므로 다른 행은 셋 다 `null` 이고 값이 싸다.
  const expressionCards = useMemo<ExpressionSetCards>(
    () => ({
      set: expressionSetOfMessage(message),
      plan: expressionSetPlanOfMessage(message),
      result: expressionSetResultOfMessage(message),
    }),
    [message],
  );
  const formatMessage = useFormatMessage();
  const requestSentence = useMemo(() => {
    if (!requestCardTarget) return undefined;
    const target = rowPresentation(requestCardTarget).card;
    return target?.kind === 'approval'
      ? hiddenText(requestCardTarget.id, phoneRequestBundle(formatMessage, maskCard(target), directory, undefined, null, undefined, nowMs, false, requestRun).sentence)
      : undefined;
  }, [requestCardTarget, directory, formatMessage, nowMs, requestRun, hiddenText, maskCard]);
  const suggestion = useMemo(
    () => commandSuggestCard(message, directory),
    [message, directory],
  );
  // 코메토의 「바깥 에이전트 연결」 카드(E-5e). 위 판독기는 이 명령을 모르니(본문 폴백) 둘이 함께 서지 않는다.
  const externalConnect = useMemo(
    () => externalConnectSuggestion(message, directory),
    [message, directory],
  );
  // 도우미의 「작업 요청 열기」 카드(#4972)는 시트를 미리 채워 여는 자기 컴포넌트를 쓴다.
  const isWorkRequestCard = suggestion?.commandId === 'work.request.open';
  // 도우미가 넘기는 줄(ADR-0201 D5). 이 키를 보내지 않는 서버에서는 늘 null 이다.
  const teamAiDelegate = useMemo(() => teamAiDelegateFor(message), [message]);
  // 도우미 답의 꼬리(ADR-0201 v2): 찾아본 것 · 출처. 칸이 없으면 null.
  // 같은 꼬리에 「쓴 앱」 줄(E8·E10, #3950)이 붙는다: 보고가 있는 에이전트 답에만.
  const appsTail = useAppsTailContext(message, directory, actions?.workspaceId);
  const teamAiReply = useMemo(
    () => teamAiReplyMetaFor(formatMessage, message, appsTail, authorKind),
    [formatMessage, message, appsTail, authorKind],
  );
  // 앱을 쓰다 막혔을 때의 한 문장(+ 행동 하나). 칸이 없으면 null.
  const appNotice = useAppNotice(message, actions?.workspaceId, nowMs, formatMessage);
  // 폰의 행동은 「웹에서 열기」 하나다. 열 곳(서버 주소)을 모르면 세우지 않는다.
  const appNoticeWebUrl = appNotice?.action ? appsOnWebUrl() : null;
  // 서버가 GitHub 앱으로 보낸 알림이면 아랫줄이 「GitHub 알림」이라고 말한다(ADR-0205, #3955).
  // 작성자 id가 서버가 적은 `github_author_member_id` 와 같지 않으면 null 이다(이름은 증거가 아니다).
  const githubNotice = useMemo(() => githubNoticeFor(message), [message]);
  const githubNoticeUrl = githubNotice?.url ?? null;
  // 손가락(띠의 버튼)과 로터(아래 `accessibilityActions`)가 같은 보내기와 상태를 쓴다
  // (#3844 design-review H-1). 행이 접근성 원소 하나라 띠의 버튼에 VoiceOver 가 닿지 않는다.
  const delegatingMember =
    teamAiDelegate === null
      ? undefined
      : memberFor(directory, teamAiDelegate.teamAiMemberId ?? message.authorMemberId);
  const delegatingName = teamAiNameOf(formatMessage, delegatingMember);
  const teamAiSend = useTeamAiDelegateSend({
    delegate: teamAiDelegate,
    workspaceId: actions?.workspaceId,
    channelId: message.channelId,
    viewerMemberId: readerId,
    sourceBody:
      // 맡길 원래 글을 내가 신고했으면 그 말을 옮기지 않는다(ADR-0241 D5).
      teamAiDelegate === null || verdictOf(teamAiDelegate.sourceMessageId) !== null
        ? null
        : delegateSourceBody(teamAiDelegate, message, quote),
    teamAiNames: teamAiDelegate === null ? NO_NAMES : teamAiCallNames(delegatingMember),
    offline: approvalOffline === true,
  });
  // 1회 링크 (#2513). 행은 접근성 요소 **하나**라(아래 `accessible`) 카드 안의
  // 복사 버튼에 VoiceOver 가 닿지 못한다 — 코드 상자의 복사가 로터로 나온 것과
  // 같은 이유로 여기서 로터에 세운다. 값은 영수증 표(화면의 메모리)에서만 읽고,
  // 그 표가 링크를 그리는 조건(`LinkOnce`)과 같은 값을 본다.
  const linkReceipt =
    presentation.card?.kind === 'approval' &&
    presentation.card.approvalId !== null
      ? approvalReceipts?.get(presentation.card.approvalId)
      : undefined;
  const linkOnce = linkReceipt?.secretOnce;
  // 승인 카드의 결정 버튼 (#2595). 같은 이유로 — 행이 요소 하나라 카드 안의 승인·
  // 거부에 VoiceOver 가 닿지 못한다 — 로터에 「승인」·「거부」를 세운다. 서는 조건은
  // 카드가 버튼을 세우는 조건과 **같은 함수**(`readApprovalCard`)의 답이고, 로터가
  // 부르는 것은 버튼이 부르는 그 `commit` 이다(`ApprovalDecisionHandle`).
  const decisionRef = useRef<ApprovalDecisionHandle | null>(null);
  const decisionRotor = useMemo(() => {
    const card = presentation.card;
    if (card?.kind !== 'approval') return null;
    // 이모티콘 세트의 두 카드는 자기 단추(칸을 고른 채·썸네일과 고지를 본 채)로만 결정한다. 마운트된 일반 결정 컨트롤이 없으니 로터에도 「승인」·「거부」를
    // 세우지 않는다(세우면 아무것도 하지 않는 동작을 읽어 준다, #5463).
    if (
      card.action?.id === EXPRESSION_SET_ACTION_ID ||
      card.action?.id === EXPRESSION_SET_PLAN_ACTION_ID
    ) {
      return null;
    }
    const read = readApprovalCard(card, {
      formatMessage,
      viewerMemberId: readerId,
      approvalGates,
      approvalReceipts,
      approvalOffline,
      approvalsProvided,
    });
    if (read.note !== null || read.approval === null || read.approval.canDecide === false) return null;
    if (hasRequestBundle(card)) {
      const bundle = phoneRequestBundle(formatMessage, card, directory, readerId, read.approval, read.receipt, nowMs, approvalOffline, requestRun);
      if (!bundle.canDecide || (bundle.decisionMode === 'open' && actions?.onOpenDecision)) return null;
    }
    // 실행할 호스트가 하나도 없는 스폰 승인은 버튼도 꺼져 있다. 로터에도 세우지 않는다.
    return {canApprove: spawnHostGate(card.execution).canApprove};
  }, [
    presentation.card,
    readerId,
    approvalGates,
    approvalReceipts,
    approvalOffline,
    approvalsProvided,
    directory,
    actions,
    formatMessage,
    nowMs,
    requestRun,
  ]);
  // 고정·고정 풀기 카드의 「전문 보기」 (#4705). 같은 이유로 — 행이 요소 하나라 카드 안의 링크에
  // VoiceOver 가 닿지 못한다 — 로터에 세운다. 서는 조건은 카드가 링크를 세우는 조건과 **같은
  // 함수**(`openableMessagePreview`)의 답이다: 결정이 나지 않았고, 대상 메시지를 알고, 열 곳을 안다.
  const onOpenMessage = actions?.onOpenMessage;
  const messageRotor = useMemo(() => {
    const card = presentation.card;
    if (card?.kind !== 'approval') return null;
    const read = readApprovalCard(card, {
      formatMessage,
      viewerMemberId: readerId,
      approvalGates,
      approvalReceipts,
      approvalOffline,
      approvalsProvided,
    });
    return openableMessagePreview(card, read.settledStatus, onOpenMessage !== undefined);
  }, [
    presentation.card,
    readerId,
    approvalGates,
    approvalReceipts,
    approvalOffline,
    approvalsProvided,
    formatMessage,
    onOpenMessage,
  ]);
  const deleted = message.state === 'deleted';
  const rollup =
    rollupOverride === undefined ? threadRollup(message) : rollupOverride;
  // 요약 줄의 값과 문구(얼굴·「답글 N개」·「새 답글 M」)는 코어가 정한다 (#4878). 훅이라 롤업이 없어도 부른다.
  const threadView = useThreadSummaryView(rollup);
  // 스레드 요약 줄의 「작업 중」 칩(#4620 E): 루트 메시지가 일으킨 일이 지금 **진행 중**(가져감·작업 중)일 때만, 요청 묶음 카드가 아닐 때만 선다.
  // 같은 모델·같은 칩이고 누르는 것이 아니며 폭은 예약하지 않는다(줄 맨 끝). 루트가 아닌 답글이 일으킨 run은 루트를 알 길이 없어 닿지 못한다.
  const threadWorkChip =
    threadView !== null &&
    !requestCardTarget &&
    requestChip &&
    (requestChip.kind === 'working' || requestChip.kind === 'claimed') ? (
      <RequestStatusChip chip={requestChip} reserve={false} testID="thread-work-chip" />
    ) : undefined;
  // 화면에 서는 글(#8136): 양식으로 부탁한 이모티콘은 사람에게 한 줄이다(웹과 같은 코어 함수). 낭독 · 복사도 보이는 그 글이다.
  const body = makeRequestLine(formatMessage, message) ?? message.body ?? '';
  // 살릴 본문이 실제로 있는가 (#1465 → #1478). 자격(`presentation.keepsBody`)과
  // 다른 물음이고, 웹의 같은 이름과 **같은 함수**다 — 이 행이 답을 세 곳에서 쓰기
  // 때문에(본문 칸 · 「내용 없는 메시지」 · 시트의 복사) 이름을 한 번만 짓는다.
  const hasBody = hasRenderableBody(body);
  // 글 없이 사진·파일만 보낸 메시지는 본문이 비어도 **비어 있지 않다** — 첨부 목록이 그 메시지의
  // 내용이다(#4294). 아래 「내용 없는 메시지」 줄은 이 물음이 아니오일 때만 선다.
  const hasAttachments = (message.attachments?.length ?? 0) > 0;
  // A reply, on a surface that marks them. The parent may still be unknown.
  const isMarkedReply =
    replyParent !== undefined && message.rootId !== undefined;

  const [sheetOpen, setSheetOpen] = useState(false);
  const [pressAt, setPressAt] = useState<React.ComponentProps<typeof MessageActionSheet>['anchor']>(null);
  /** 떠 있는 사본이 서서 목록의 줄은 비켜 있다. */
  const [lifted, setLifted] = useState(false);
  /** 방금 여기서 신고했다(ADR-0241 D11): 떠 있는 사본은 이미 무늬이고, 닫는 순간 목록의 줄도 가려진다. */
  const [reported, setReported] = useState(false);
  const releaseHeld = reports.hold;
  const pressDrag = useRef<PressDragSink | null>(null);
  const lockScroll = useContext(ListScrollLockContext);
  // 꼬리의 「수정됨」을 눌러 고친 시각 문장을 펼쳤는가(#5326). 행이 가진 화면 상태 하나이고 서버에는 가지 않는다.
  const [anchor, setAnchor] = useState<{width: number; emojiOnly: boolean}>();
  const [expanded, setExpanded] = useState(false);
  const [collapseWidth, setCollapseWidth] = useState<number>();
  // 그려지는 칩(#8030): 방금 사라진 칩은 움직임이 끝날 때까지 제자리에 남는다. 낭독 · 시트는 서버 사실인 `chips` 를 읽는다.
  const chipEntries = useReactionChipsMotion(message.id, messageRowKey(message.seq), chips);
  const [statusRows, setStatusRows] = useState(0);
  const trackStatus = useCallback(() => {
    setStatusRows(n => n + 1);
    return () => setStatusRows(n => n - 1);
  }, []);
  const [editedOpen, setEditedOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editPending, setEditPending] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [deletePending, setDeletePending] = useState(false);
  // One slot for the failures with nowhere else to sit (a reaction, a delete).
  // A Korean sentence, never the wire string, and never a toast — the reason
  // belongs beside the message it is about (B8 + B11).
  const [rowError, setRowError] = useState<string | null>(null);
  // 「복사됨」 영수증 (design-review M-3). 실패 슬롯(`rowError`)과 나누는 이유는
  // 색과 뜻이 다르기 때문이다 — 이건 성공이고, 빨간 상자를 쓰면 안 된다.
  const [rowReceipt, setRowReceipt] = useState<string | null>(null);
  const receiptRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (receiptRef.current !== null) clearTimeout(receiptRef.current);
    },
    [],
  );
  const showReceipt = useCallback((text: string) => {
    setRowReceipt(text);
    if (receiptRef.current !== null) clearTimeout(receiptRef.current);
    receiptRef.current = setTimeout(() => setRowReceipt(null), COPY_RECEIPT_MS);
  }, []);

  // 「답글 달기」가 어디로 가는가는 둘이다(#4869). 그 자리에서 입력칸을 여는 길(`onReplyInline` — 밀기와 **같은** 길, 이미 스레드
  // 답글인 행도 그 스레드의 루트로 단다)이 먼저고, 그 길이 닫힌 행(승인 카드 등)이나 표면(핸들러 없음)에서는 예전처럼 스레드
  // 화면을 연다(코어 `canReplyToMessage`: 답글에는 답글을 못 단다).
  const onReplyInline = actions?.onReplyInline;
  const replyInline = useMemo(
    () => onReplyInline !== undefined && canReplyBySwipe(message),
    [onReplyInline, message],
  );
  const replyThread =
    actions?.onOpenThread !== undefined && canReplyToMessage(message);
  // ===========================================================================
  // 링크 카드 (ADR-0170 D5, #4883)
  //
  // 카드를 그리는 것은 `UnfurlCards` 이고 무엇을 그릴지는 코어 모델이 정한다. 이 행이 하는 일은 셋이다:
  //   ① 카드가 서 있을 자리를 준다(본문 · 첨부 아래).
  //   ② 카드의 낭독 문장(「링크 미리보기: 제목, 도메인」)을 **행의 문장**에 싣고 로터에 올린다 — 행이 접근성 원소 하나라
  //      안쪽 `Pressable` 의 라벨은 VoiceOver 에 닿지 않는다(아래 `accessibilityLabel`·`accessibilityActions`).
  //   ③ 카드를 길게 누르면 **링크 시트**를 연다(복사 · 공유 · 작성자만 「미리보기 지우기」). 행 전체의 길게 누르기(메시지
  //      액션 시트)와 다른 문이고, 카드가 제 손가락을 먼저 받으므로 둘이 다투지 않는다.
  // 묘비에는 카드가 없다: 지워진 본문에 달린 미리보기를 보이는 것은 지워진 것이 무엇인지 말을 어긋나게 한다.
  // ===========================================================================
  // 시각을 문장으로 짓는 화면은 언어 서비스를 통째로 읽는다(`useFormatMessage` 는 `formatMessage` 만 준다, #5026).
  const locale = useLocaleService();
  const renotifyState = useMobileMentionRenotifyForMessage(
    actions?.workspaceId,
    readerId,
    message.channelId,
    message.id,
  );
  const renotifyEval = actions
    ? evaluateMentionRenotify({
        message,
        selfMemberId: actions.myMemberId,
        channelKind,
        channelArchived,
        directory,
        nowMs,
        alreadyRequested: renotifyState.alreadyRequested,
        rateLimitUntilMs: renotifyState.rateLimitUntilMs,
      })
    : ({status: 'hidden'} as const);
  const renotifyMenuItem = buildMentionRenotifyMenuItem(
    renotifyEval,
    locale,
    nowMs,
    {
      pending: renotifyState.notice?.phase === 'pending',
      unsupported: renotifyState.unsupported,
    },
  );
  const renotifyInline =
    renotifyState.notice !== null
      ? buildMentionRenotifyInlineCopy(renotifyState.notice, locale, nowMs)
      : null;
  const lastAnnouncedRenotify = useRef<string | null>(null);
  useEffect(() => {
    if (isHeld || renotifyInline === null || renotifyState.notice === null) {
      lastAnnouncedRenotify.current = null;
      return;
    }
    const key = `${renotifyState.notice.phase}:${renotifyInline.text}`;
    if (lastAnnouncedRenotify.current === key) return;
    lastAnnouncedRenotify.current = key;
    AccessibilityInfo.announceForAccessibility(renotifyInline.text);
  }, [isHeld, renotifyInline, renotifyState.notice]);
  // 한 접근성 원소가 읽는 답글 머리(「○○님 스레드에 답글」) — 줄(`ReplyHomeLine`)과 **같은 코어 문장**이고 화살표는 읽지 않는다(#4888).
  const replyToSpoken =
    isMarkedReply && !deleted && !replyHomeRedundant && message.rootId !== undefined
      ? verdictOf(message.rootId) !== null ? formatMessage('moderation.hidden.replied') : replyHomeCopy(replyHomeLineOf(formatMessage, message.rootId, replyParent ?? undefined), {
          directory,
          myMemberId: readerId,
          formatMessage,
        }).header
      : null;
  const linkPreview = useLinkPreviewPreference();
  const cardModels = useMemo(
    () => (deleted ? NO_CARD_MODELS : cardModelsFor(unfurls, linkPreview)),
    [deleted, unfurls, linkPreview],
  );
  const unfurlSpoken = useMemo(
    () => cardModels.map(model => unfurlSpokenParts(model, formatMessage)),
    [cardModels, formatMessage],
  );
  const [linkSheet, setLinkSheet] = useState<{
    target: LinkCardTarget;
    confirmRemove: boolean;
  } | null>(null);
  // 지우기는 작성자만 한다 — 서버가 403 으로 같은 규칙을 지키고, 화면은 처음부터 행을 세우지 않는다.
  const canRemoveUnfurls =
    !deleted &&
    actions?.onRemoveUnfurls !== undefined &&
    uuidEq(actions.myMemberId, message.authorMemberId);
  const openLinkSheet = useCallback(
    (target: LinkCardTarget) => {
      setRowError(null);
      haptics.event(MESSAGE_MENU_HAPTIC);
      setLinkSheet({target, confirmRemove: false});
      actions?.onLongPressUsed?.();
    },
    [actions],
  );
  const copyLink = useCallback(
    (url: string) => {
      setRowError(null);
      void copyText(url).then(ok => {
        if (ok) showReceipt(formatMessage('mobile.linkCard.copied'));
        else setRowError(formatMessage('mobile.linkCard.copyFailed'));
      });
    },
    [showReceipt, formatMessage],
  );
  const shareLink = useCallback((url: string) => {
    // iOS 공유 시트가 결과를 맡는다. 시트를 못 띄우는 기기는 이 행이 할 말이 없다(사람이 누른 것은 공유이고, 실패한 것은 기기의 사정이다).
    void presentShareSheet({url}).catch(() => undefined);
  }, []);
  const removeUnfurls = useCallback(
    () => actions?.onRemoveUnfurls?.(message) ?? Promise.resolve(),
    [actions, message],
  );

  // The five answers come from the core, which is also where the server's rules
  // are mirrored: only the author may edit or delete, nobody acts on a tombstone,
  // and a reply is never offered a reply of its own (momo threads are one level).
  const available = useMemo<MessageActionAvailability>(
    () => ({
      reply: replyInline || replyThread,
      // 인용은 답글과 **다른 축**이다(core `model.ts`): 이미 답글인 행은 답글을
      // 더 달 수 없지만 인용은 할 수 있다. 두 답을 하나로 접으면 ADR-0148 이
      // 나눈 두 장치가 UI 에서 다시 합쳐진다.
      quote: actions?.onQuote !== undefined && canQuoteMessage(message),
      react: actions !== undefined && canReactToMessage(message),
      // 고정에는 작성자 관문이 없다 — 채널의 사실이라 누구나 걸고 누구나 푼다
      // (서버가 같은 규칙을 강제한다). 핸들러 유무를 함께 보는 모양은 `quote` 와
      // 같다: 고정할 채널이 없는 표면에서는 내놓지 않는다.
      pin:
        actions?.onTogglePin !== undefined && canPinMessage(message),
      edit: actions !== undefined && canEditMessage(message, actions.myMemberId),
      delete:
        actions !== undefined && canDeleteMessage(message, actions.myMemberId),
      // 이 서버에 신고가 있고 남이 쓴 글일 때만이다(ADR-0241 D1). 이미 신고해서 펼친 글에도 있다: 끝난 신고 뒤에 다시 하면 새 신고다.
      report: actions !== undefined && reports.canReport && canReportMessage(message, actions.myMemberId),
    }),
    [actions, message, replyInline, replyThread, reports.canReport],
  );
  const actionable = actions !== undefined && hasAnyAction(available);

  // ===========================================================================
  // 행 안의 컨트롤을 로터에 올린다 (design-review H-1)
  //
  // 이 행은 접근성 원소 **하나**다 — 웹에서 6→1 로 줄인 그 규칙이고, 그것을
  // 되돌리지 않는다. 그런데 이번 배치가 행 안에 누를 것을 넷 더 넣었고
  // (인용 점프·코드 복사·본문 링크·아티팩트 주소) 그중 셋은 **본문 안**에 있다.
  // 손가락은 닿는데 VoiceOver 는 못 닿았다.
  //
  // 답은 원소를 늘리는 것이 아니라 **행동을 등재**하는 것이다: 원소는 하나로
  // 두고 로터가 그 넷을 부른다.
  //
  // 파싱은 `bodyAffordances` 가 한 번 더 돈다. 그 비용이 감당되는 이유는 이 행이
  // `React.memo` 아래 있고 `body` 가 안 바뀌면 이 `useMemo` 도 안 돌기 때문이다 —
  // **프레임당이 아니라 메시지당 한 번**이다.
  // ===========================================================================
  const affordances = useMemo(() => bodyAffordances(body), [body]);

  // 길게 눌러 시트를 연 손가락은 그 뒤에 움직여도 밀지 않는다 — 밀기 컨테이너가 새 터치 시작에서 이 표지를 거둔다(#4869).
  const swipeGuard = useContext(ReplySwipeGuardContext);
  const openSheet = useCallback(() => {
    setRowError(null);
    if (!sheetOpen) haptics.event(MESSAGE_MENU_HAPTIC);
    if (swipeGuard !== null) swipeGuard.current = true;
    // 메뉴는 이 줄이 선 자리 곁에 선다(#8126). 재기는 바로 답한다 — 답하지 않으면 메뉴만 선다.
    setPressAt(null);
    hostRef.current?.measureInWindow?.((x, y, width, height) => {
      if (height > 0) setPressAt({x, y, width, height});
    });
    lockScroll?.(true);
    setSheetOpen(true);
    actions?.onLongPressUsed?.();
  }, [actions, sheetOpen, swipeGuard, lockScroll]);
  const closeSheet = useCallback(() => {
    lockScroll?.(false);
    setLifted(false);
    setSheetOpen(false);
    if (!reported) return;
    // 같은 그림에서 가린다: 메뉴가 걷히고 나서 원래 글이 한 번이라도 다시 비치지 않게. 펼쳐 두었던 가린 글도 다시 가린다.
    setReported(false);
    releaseHeld(null);
    if (hidden) reveal?.set(hidden.ids, false);
  }, [lockScroll, reported, releaseHeld, hidden, reveal]);
  // 메뉴가 선 채 줄이 사라져도 목록은 다시 밀린다.
  useEffect(() => (sheetOpen ? () => lockScroll?.(false) : undefined), [sheetOpen, lockScroll]);

  const longPress = useLongPress({enabled: actionable, onFire: openSheet, onHold: holdDim, dragRef: pressDrag});
  const attachmentGesture = useMemo(
    () => ({
      onLongPress: longPress.onLongPress,
      pressTiming: longPress.pressTiming,
      consumeTap: longPress.consumeTap,
    }),
    [longPress.onLongPress, longPress.pressTiming, longPress.consumeTap],
  );
  // 멘션을 누르면 프로필이다(#4319). 얼굴과 같은 문이라 `onOpenProfile` 이 없으면 멘션은 글자 스타일뿐이다. 링크는 어느 화면에서나 열리고,
  // 둘 다 길게 누르기는 이 행의 메뉴다.
  const openProfile = actions?.onOpenProfile;
  const wordTap = useMemo(
    () => ({onOpen: openProfile, onLongPress: longPress.onLongPress, consumeTap: longPress.consumeTap}),
    [openProfile, longPress.onLongPress, longPress.consumeTap],
  );

  // ===========================================================================
  // 탭 = 이 행이 이미 열어 주는 문 (goal RN-U1 결함 2)
  //
  // 메시지를 탭하면 해당 메시지의 스레드를 바로 열어 답글을 달 수 있어야 한다.
  //
  // 스레드로 가는 길은 롤업 버튼 하나뿐이었고, **답글이 없는 메시지에는 그 버튼이
  // 없다** — 즉 새 스레드를 시작하는 길이 길게 누르기 하나뿐이었다. 그것은 눈에
  // 보이지 않는 제스처이므로, 실제로는 길이 없었던 것에 가깝다.
  //
  // 목적지는 새로 만들지 않는다. 이 행이 **이미 그리고 있는 문**과 같은 곳으로
  // 간다: 루트는 자기 스레드로, 답글은 자기가 달린 스레드로(↳ 표식이 가는 곳과
  // 같다). 그래서 한 단계 규칙은 그대로다 — 답글을 탭해도 답글의 스레드가 생기지
  // 않고, 코어의 `canReplyToMessage` 가 거절하는 것을 화면이 제안하는 일도 없다.
  // 문이 없는 행(묘비, 루트를 못 불러온 답글)은 탭해도 아무 데도 가지 않는다.
  // ===========================================================================
  const threadTarget = useMemo<Message | null>(() => {
    if (!actions?.onOpenThread) return null;
    if (isMarkedReply) return deleted ? null : replyParent ?? null;
    // 롤업만 있고 답글을 새로 달 수 없는 루트(묘비)도 문은 문이다 — 그 행은
    // 「답글 N개」를 이미 눌리는 것으로 그리고 있다.
    return replyThread || rollup !== null ? message : null;
  }, [actions, isMarkedReply, deleted, replyParent, replyThread, rollup, message]);

  // ===========================================================================
  // 그리고 그 탭은 키보드와 다툰다 (결함 1 × 결함 2)
  //
  // 결함 1은 "메시지 영역을 탭하면 키보드가 내려가야 한다"고 하고, 결함 2는 같은
  // 탭에 스레드를 준다. 애매하게 두면 둘 다 안 된다: 닫으려고 누른 탭이 화면을
  // 하나 열어 버리면, 그것은 어포던스가 없는 것보다 나쁘다 — 실수의 대가가
  // 「아무 일도 안 일어남」에서 「길을 잃음」으로 커진다.
  //
  // **규칙: 키보드가 올라와 있으면 첫 탭은 닫기이고, 그 이상 아무것도 아니다.**
  // 내려가 있으면 탭은 스레드를 연다. 모드를 고르는 것은 숨은 상태가 아니라 화면의
  // 절반을 차지하고 있는 키보드 자체이므로, 사람은 자기가 어느 규칙 안에 있는지
  // 보면서 누른다. iOS 전체가 쓰는 관습이기도 하다.
  //
  // 시트의 「답글 달기」에는 이 판정이 없다. 메뉴에서 고른 것은 탭이 아니라 선택이고,
  // 고른 것을 "키보드를 닫으라는 뜻이었겠지"로 다시 해석하는 화면은 거짓말을 한다.
  //
  // `Keyboard.isVisible()` 은 `keyboardDidShow`/`DidHide` 로 유지되는 값이라
  // (RN `Keyboard.js`: `!!this._currentlyShowing`), 올라오는 250ms 동안에는 아직
  // false 다. 그 창에 들어온 탭은 스레드를 연다. 그것을 좁히려면 `willShow` 를
  // 따로 듣고 상태를 하나 더 들고 있어야 하는데, 그 상태는 모든 행이 지게 된다 —
  // 컴포저를 누른 손가락이 250ms 안에 메시지로 옮겨 가는 경우를 위해 타임라인
  // 전체의 렌더 비용을 올리는 것은 잘못된 거래다. 재현되면 그때 값을 치른다.
  // ===========================================================================
  const onRowPress = useCallback(() => {
    // 길게 눌러 시트를 연 손가락을 떼면 따라 울리는 탭. 그것은 이 제스처의 것이다.
    if (longPress.consumeTap()) return;
    if (Keyboard.isVisible()) {
      Keyboard.dismiss();
      return;
    }
    if (threadTarget) actions?.onOpenThread?.(threadTarget);
  }, [longPress, threadTarget, actions]);

  const reactionEpochRef = useRef(0);
  useEffect(() => () => {
    reactionEpochRef.current += 1;
  }, [message.id, message.channelId, actions?.workspaceId]);

  const toggleReaction = useCallback(
    (emoji: string) => {
      if (!actions) return;
      setRowError(null);
      haptics.event('reactionChanged');
      const epoch = reactionEpochRef.current;
      const feedback = hapticScope(() => reactionEpochRef.current === epoch);
      void actions.onToggleReaction(message, emoji).catch((error: unknown) => {
        setRowError(formatMessage(reactionFailureKey(error)));
        feedback('actionFailed');
      });
    },
    [actions, message, formatMessage],
  );

  const togglePin = useCallback(() => {
    if (!actions?.onTogglePin) return;
    setRowError(null);
    void actions.onTogglePin(message).catch((error: unknown) => {
      setRowError(formatMessage(pinFailureKey(error)));
    });
  }, [actions, message, formatMessage]);

  const onChipPress = useCallback(
    (emoji: string) => {
      // The tap that follows a long press belongs to the gesture that opened the
      // sheet, not to the chip underneath the finger.
      if (longPress.consumeTap()) return;
      toggleReaction(emoji);
    },
    [longPress, toggleReaction],
  );

  const onAccessibilityAction = useCallback(
    (event: {nativeEvent: {actionName: string}}) => {
      switch (event.nativeEvent.actionName) {
        case 'activate':
          // VoiceOver 의 두 번 탭은 손가락의 탭과 같은 뜻이어야 한다. 문이 있으면
          // 그리로 가고, 없으면 예전처럼 시트를 연다.
          if (threadTarget) actions?.onOpenThread?.(threadTarget);
          else if (actionable) openSheet();
          return;
        case 'momoActions':
          if (actionable) openSheet();
          return;
        case 'momoThread':
          if (threadTarget) actions?.onOpenThread?.(threadTarget);
          return;
        case 'momoQuoteJump':
          actions?.onJumpToQuoted?.(message);
          return;
        case QUOTE_VEIL_ACTION_NAME:
          setQuoteOpen(open => !open);
          return;
        case HIDE_AGAIN_ACTION_NAME:
          if (hidden) reveal?.set(hidden.ids, false);
          return;
        case 'momoPin':
          togglePin();
          return;
        case 'momoLink':
          if (affordances.firstLink) openLink(affordances.firstLink);
          return;
        case 'momoCopyCode':
          if (affordances.firstCode) void copyText(affordances.firstCode);
          return;
        case MESSAGE_PREVIEW_ACTION_NAME:
          if (messageRotor !== null) {
            onOpenMessage?.(messageRotor.channelId, messageRotor.messageId);
          }
          return;
        case 'momoApprove':
          decisionRef.current?.decide('approve');
          return;
        case 'momoReject':
          decisionRef.current?.decide('reject');
          return;
        case 'momoCopyLinkOnce':
          // 버튼의 라벨 교체(ADR-0182 ①)를 로터에서는 들을 수 없으므로, 같은
          // 낱말을 소리로 한 번 말한다. 값 자체는 읽지 않는다.
          if (linkOnce) {
            void copyText(linkOnce.value).then(ok => {
              if (!ok) return;
              linkReceipt?.onSecretCopied?.();
              AccessibilityInfo.announceForAccessibility(formatMessage('chat.copy.linkCopied'));
            });
          }
          return;
        case 'momoArtifactLink':
          if (presentation.artifact && 'url' in presentation.artifact) {
            const url = presentation.artifact.url;
            if (url) openLink(url);
          }
          return;
        case UNFURL_MENU_ACTION_NAME:
          if (cardModels[0] !== undefined) openLinkSheet(linkCardTarget(cardModels[0]));
          return;
        case 'momoProfile':
          actions?.onOpenProfile?.(message.authorMemberId);
          return;
        case APP_NOTICE_ACTION_NAME:
          if (appNoticeWebUrl !== null) openLink(appNoticeWebUrl);
          return;
        case GITHUB_NOTICE_ACTION_NAME:
          if (githubNoticeUrl !== null) openLink(githubNoticeUrl);
          return;
        default:
          if (event.nativeEvent.actionName.startsWith(UNFURL_OPEN_ACTION_PREFIX)) {
            const model =
              cardModels[
                Number(event.nativeEvent.actionName.slice(UNFURL_OPEN_ACTION_PREFIX.length))
              ];
            if (model !== undefined) openLink(model.url);
            return;
          }
          if (event.nativeEvent.actionName.startsWith(TEAM_AI_CITATION_ACTION_PREFIX)) {
            const index = Number(
              event.nativeEvent.actionName.slice(TEAM_AI_CITATION_ACTION_PREFIX.length),
            );
            const item = teamAiReply?.citations[index];
            if (item !== undefined) openLink(item.url);
            return;
          }
          if (event.nativeEvent.actionName.startsWith(TEAM_AI_DELEGATE_ACTION_PREFIX)) {
            const index = Number(
              event.nativeEvent.actionName.slice(TEAM_AI_DELEGATE_ACTION_PREFIX.length),
            );
            const candidate = teamAiSend.pressable[index];
            if (candidate !== undefined) teamAiSend.press(candidate);
          }
      }
    },
    [
      actionable,
      openSheet,
      threadTarget,
      actions,
      message,
      affordances,
      presentation.artifact,
      togglePin,
      linkOnce,
      linkReceipt,
      messageRotor,
      onOpenMessage,
      teamAiSend,
      teamAiReply,
      appNoticeWebUrl,
      githubNoticeUrl,
      cardModels,
      openLinkSheet,
      formatMessage,
      hidden,
      reveal,
    ],
  );

  // VoiceOver reaches the actions through the rotor rather than through a row
  // full of buttons — the iOS answer to "one tab stop per row" (web R2 H1).
  const accessibilityActions = useMemo(() => {
    const list: {name: string; label: string}[] = [];
    // 맨 앞이다: 「지금 전달하세요」라고 말한 값이고, 이 화면을 떠나면 다시 없다.
    if (linkOnce) list.push({name: 'momoCopyLinkOnce', label: formatMessage('chat.copy.link')});
    // 결정 **앞**이다: 고정할 글은 승인하기 전에 전문을 읽는 것이 이 링크의 일이다(눈에서도
    // 링크가 결정 버튼 위에 선다). 낱말은 링크와 같다.
    if (messageRotor !== null && !deleted) {
      list.push({name: MESSAGE_PREVIEW_ACTION_NAME, label: MESSAGE_PREVIEW_LINK_LABEL});
    }
    // 그다음이 기다리는 결정이다. 낱말은 버튼과 같다(「승인」·「거부」).
    if (decisionRotor !== null && !deleted) {
      if (decisionRotor.canApprove) list.push({name: 'momoApprove', label: formatMessage('chat.request.approve')});
      list.push({name: 'momoReject', label: formatMessage('chat.request.reject')});
    }
    // 팀 AI가 넘긴 줄의 「○○에게 맡기기」 (ADR-0201 D5). 요청자 본인에게만, 지금 누를 수
    // 있을 때만 선다 — 띠의 버튼과 같은 조건이다(`useTeamAiDelegateSend`).
    teamAiSend.pressable.forEach((candidate, index) => {
      list.push({
        name: `${TEAM_AI_DELEGATE_ACTION_PREFIX}${index}`,
        label: delegateButtonLabel(formatMessage, candidate),
      });
    });
    // 도우미 답의 웹 출처(ADR-0201 v2 H5). 꼬리의 링크와 같은 `openLink` 로 연다.
    if (!deleted) list.push(...teamAiCitationActions(formatMessage, teamAiReply));
    // 막힘 문장의 행동(웹에서 열기). 손가락은 문장 옆 링크를 누른다.
    if (!deleted && appNotice?.action && appNoticeWebUrl !== null) {
      list.push({name: APP_NOTICE_ACTION_NAME, label: appNotice.action.label});
    }
    // GitHub 알림의 열기. 손가락은 아랫줄 링크를 누르고, VoiceOver 는 로터로 닿는다.
    if (!deleted && githubNoticeUrl !== null) {
      list.push({name: GITHUB_NOTICE_ACTION_NAME, label: formatMessage(GITHUB_NOTICE_OPEN_KEY)});
    }
    if (actionable) list.push({name: 'momoActions', label: formatMessage('chat.actionSheet.title')});
    if (actions?.onOpenProfile && memberFor(directory, message.authorMemberId)) {
      list.push({name: 'momoProfile', label: formatMessage('chat.rotor.profile')});
    }
    if (threadTarget) list.push({name: 'momoThread', label: formatMessage('chat.rotor.thread')});
    // 이슈 #1112 — 시트를 열지 않고도 로터에서 바로 고정할 수 있다. 낱말은
    // 시트의 항목과 같은 코어 상수에서 오므로 둘이 갈라질 수 없다.
    if (available.pin) {
      list.push({name: 'momoPin', label: formatMessage(pinActionLabelKey(pinned === true))});
    }
    // 아래 넷이 H-1 이 더한 것이다. 묘비에는 하나도 붙지 않는다 — 지워진
    // 메시지에는 열 링크도 복사할 코드도 없다.
    if (!deleted) {
      if (quoteVeiled) {
        const open = hiddenOpenLabel(1);
        list.push({name: QUOTE_VEIL_ACTION_NAME, label: quoteOpen ? formatMessage('moderation.hidden.close') : formatMessage(open.key, open.values)});
      }
      if (drawnQuote && (!quoteVeiled || quoteOpen) && drawnQuote.kind !== 'unresolved' && actions?.onJumpToQuoted) {
        list.push({name: 'momoQuoteJump', label: formatMessage('chat.rotor.quote')});
      }
      if (affordances.firstLink) {
        list.push({
          name: 'momoLink',
          label: linkActionLabel(
            formatMessage,affordances.firstLink, affordances.linkCount),
        });
      }
      if (affordances.firstCode) {
        list.push({
          name: 'momoCopyCode',
          label:
            affordances.codeCount > 1
              ? formatMessage('chat.rotor.firstCode', {
                  count:affordances.codeCount})
              : formatMessage('chat.code.copy'),
        });
      }
      if (presentation.artifact && 'url' in presentation.artifact
          && presentation.artifact.url) {
        list.push({name: 'momoArtifactLink', label: formatMessage('chat.rotor.artifact')});
      }
      // 링크 카드(#4883): 카드마다 열기 하나(이름이 곧 카드의 낭독 문장), 첫 카드의 시트 하나. 묘비에는 카드가 없다.
      cardModels.forEach((_, index) => {
        list.push({
          name: `${UNFURL_OPEN_ACTION_PREFIX}${index}`,
          label: unfurlSpoken[index],
        });
      });
      if (cardModels.length > 0) {
        list.push({
          name: UNFURL_MENU_ACTION_NAME,
          label: formatMessage('mobile.linkCard.sheetTitle'),
        });
      }
    }
    if (hidden?.last && reveal) list.push({name: HIDE_AGAIN_ACTION_NAME, label: formatMessage('moderation.hidden.close')});
    return list.length > 0 ? list : undefined;
  }, [
    actionable,
    threadTarget,
    deleted,
    drawnQuote,
    quoteVeiled,
    quoteOpen,
    hidden,
    reveal,
    actions,
    affordances,
    presentation.artifact,
    available.pin,
    pinned,
    directory,
    message.authorMemberId,
    linkOnce,
    messageRotor,
    decisionRotor,
    teamAiSend.pressable,
    teamAiReply,
    appNotice,
    appNoticeWebUrl,
    githubNoticeUrl,
    cardModels,
    unfurlSpoken,
    formatMessage,
  ]);

  const signal = useMemo(() => parseSignalMessage(message), [message]);
  const signalScopeKey = `${actions?.workspaceId ?? ''}|${message.channelId}|${message.id}|${signal?.id ?? ''}|${readerId ?? ''}`;
  const signalScopeRef = useRef(signalScopeKey);
  signalScopeRef.current = signalScopeKey;
  const [signalStateOverride, setSignalStateOverride] = useState<{
    scope: string;
    state: SignalStateSnapshot;
  } | null>(null);
  useEffect(() => {
    setSignalStateOverride(null);
  }, [signalScopeKey, signalState]);
  const effectiveSignalState = useMemo(
    () =>
      signal === null
        ? null
        : resolveSignalState(
            signal.state,
            (signalStateOverride !== null && signalStateOverride.scope === signalScopeKey
              ? signalStateOverride.state
              : null) ?? signalState,
          ),
    [signal, signalStateOverride, signalScopeKey, signalState],
  );
  const signalSummary = useMemo(
    () => (signal === null ? null : formatSignalSummary(formatMessage, message.body, signal.addressLabel)),
    [signal, formatMessage, message.body],
  );
  const signalStatusLine = useMemo(() => {
    if (signal === null || effectiveSignalState === null) return null;
    const agentMember = effectiveSignalState.agentMemberId
      ? memberFor(directory, effectiveSignalState.agentMemberId)
      : null;
    const assigneeMember = effectiveSignalState.assigneeMemberId
      ? memberFor(directory, effectiveSignalState.assigneeMemberId)
      : null;
    return resolveSignalStatusLine(formatMessage, effectiveSignalState, {
      agentName: agentMember?.displayName ?? effectiveSignalState.agentName,
      assigneeName: assigneeMember?.displayName ?? effectiveSignalState.assigneeName,
    });
  }, [signal, effectiveSignalState, directory, formatMessage]);

  const authorLabel =
    signal !== null
      ? signal.addressLabel
      : memberNameParts(
          directory,
          message.authorMemberId,
          formatMessage(missingMemberLabelKey(directory)),
        ).name;

  // 접힌 묘비의 문장. 접히지 않았으면 한 낱말이다 — 「삭제된 메시지 1개」라고
  // 세는 화면은 아무도 묻지 않은 것을 센다.
  //
  // **문장을 여기서 짓지 않는다** (U4-6 코어 승격). 폰이 자기 파일에서 조사를
  // 붙이고 웹이 자기 파일에서 다른 조사를 붙이는 순간 같은 접기가 두 얼굴을
  // 갖는다 — U1 M-2 가 구분선에서 이미 겪은 실패 양식이다.
  const tombstoneRef = deletedFoldRef(deletedRepeat);
  const tombstoneText = formatMessage(tombstoneRef.key, tombstoneRef.values as never);

  // 이슈 #1146 M3 — 이 행이 고정돼 있다는 흔적. 왜 그리는지·왜 이 줄인지·왜
  // accent 가 아닌지는 코어의 `PIN_ROW_MARK` 독스트링에 있다.
  //
  // 지워진 행에는 그리지 않는다: 서버가 삭제와 함께 pin 행을 쓸어내므로 묘비가
  // 「고정됨」을 다는 창은 프레임이 도착하기까지의 몇 밀리초뿐이고, 그 몇 밀리초에
  // 하는 말은 이미 참이 아니다.
  const showsPinMark = pinned === true && !deleted;
  const memoryRunId = turnRecordRunId(message, authorKind);
  // ADR-0155 — 멈춘 답. 왜 이 낱말인지·왜 accent 가 아닌지는 코어의
  // `streamStop.ts` 헤더에 있다. 묘비에는 그리지 않는다: 저자가 지운 메시지에
  // 대고 「중단됨」이라고 말하는 것은 이미 없는 본문을 서술하는 것이다.
  const stopMarkKey = deleted ? null : streamStopMarkKey(message, runEnded === true);
  const stopMark = stopMarkKey === null ? null : formatMessage(stopMarkKey);

  // 「명령줄에서」 표식 (ADR-0216 D8 · S7, #7454). 개발자 토큰(`sentVia === 'dev'`)으로 보낸 글의 본문 아래, 「수정됨」 앞에
  // 터미널 아이콘(12)과 함께 선다. 앱 글·누락·모르는 값·지워진 글에는 없으며, 폰에서는 누르는 동작이 0개다.
  const devMarkLabel = !deleted && message.sentVia === 'dev' ? formatMessage('timeline.sentVia.dev') : null;

  // 「수정됨」과 고친 시각 (#5326). 낱말은 사전, 시각 문장은 웹과 같은 코어 함수다. 지워진 행에는 없다.
  const editedTail = deleted ? null : editedMark(locale, message, nowMs);

  const signalOriginSpoken =
    !deleted && signal !== null
      ? [
          formatMessage('timeline.signal.externalBadge'),
          ...(signal.isTest ? [formatMessage('timeline.signal.testBadge')] : []),
        ]
      : undefined;
  const signalSummarySpoken =
    !deleted && signal !== null && signalSummary !== null
      ? [signalSummary.headline, ...(signalSummary.detail !== null ? [signalSummary.detail] : [])].join(', ')
      : null;

  const tail = [
    // 신호 글(ADR-0235 D1 · D5, #7468): 상태 한 줄과 에이전트 보고 표식을 요약 뒤에 읽는다.
    signalStatusLine !== null ? signalStatusLine.text : null,
    signalStatusLine !== null && signalStatusLine.includesAgentReport
      ? formatMessage('timeline.signal.agentReportTag')
      : null,
    // 「수정됨」보다 **앞**이다. 안쪽에서 바깥쪽 규칙에서 이보다 안쪽인 서술은
    // 없다 — 이 낱말은 본문이 여기서 끝났다고 말하고, 나머지는 그 본문에
    // **대해** 말한다. 이 배열이 낭독 라벨의 재료이므로 순서는 귀에도 그대로 간다.
    stopMark,
    devMarkLabel,
    // 낭독은 낱말이 아니라 시각 문장이다: 행이 접근성 원소 하나라 안쪽 `Pressable` 의 누르기는 VoiceOver 에 닿지 않으므로,
    // 시각은 행의 문장에 실려야 귀에 닿는다(시각을 모르는 줄은 낱말만).
    editedTail === null ? null : editedTail.full,
    // 「수정됨」 다음, 「답글 N개」 앞 — 본문에 대한 서술 다음이고 바깥 스레드로
    // 나가는 문 앞이다. 안쪽에서 바깥쪽으로. 이 배열은 낭독 라벨의 재료이기도
    // 하므로(`rowAccessibilityLabel`), 여기 끼우는 것만으로 귀에도 닿는다.
    showsPinMark ? formatMessage(PIN_ROW_MARK_KEY) : null,
    threadView ? threadView.copy.spoken : null,
  ].filter((part): part is string => part !== null);

  // 인용 머리의 재료 (#5381 Q4). 머리는 말풍선 **안** 윗칸이라 `MessageBody` 가 그린다 — 본문이 없는 행만 아래에서 단독 말풍선으로 세운다.
  // 묘비에는 붙이지 않는다: 지워진 메시지가 무엇을 인용했었는지는 그 메시지에 대한 사실이지 묘비에 대한 사실이 아니다.
  const quoteHeadSpec: QuoteHeadSpec | undefined =
    drawnQuote && !deleted
      ? {
          block: drawnQuote,
          directory,
          attachmentCount: quoteAttachmentCount,
          // 목적지를 **아는** 인용에는 언제나 문을 준다 — 그 행이 지금 로드된
          // 범위 안에 있든 없든.
          //
          // 처음 판은 로드된 것만 눌리게 했고, 그것이 이 레포의 「없는 방으로
          // 가는 문은 짓지 않는다」를 잘못 적용한 것이었다. 여기서 **방은
          // 있다.** 아직 거기까지 안 걸어갔을 뿐이다. 그 경우에 아무 반응도 안
          // 주면 사람은 이유를 모른 채 막히고, 목록은 「더 위쪽에 있어 아직
          // 불러오지 않았습니다. 위로 올려 이어서 불러오세요」라고 말할 수
          // 있었는데 말하지 못한다 — 검색 앵커가 이미 같은 말을 하는 자리다.
          //
          // 정말로 목적지를 모르는 경우(`unresolved`)에만 문이 없고, 그 판정은
          // `QuoteBlock` 이 자기 갈래로 직접 한다.
          onJump: actions?.onJumpToQuoted
            ? () => {
                if (longPress.consumeTap()) return;
                actions.onJumpToQuoted?.(message);
              }
            : undefined,
          veil: quoteVeiled ? {open: quoteOpen, set: setQuoteOpen} : undefined,
        }
      : undefined;
  // 인용 머리가 단독 말풍선으로 서는 자리(#6188 수리 1) — 목록이 덩어리를 셀 때와 같은 함수(`standaloneQuoteHead`)다.
  const quoteSpot = standaloneQuoteHead(message, authorKind, quoteHeadSpec !== undefined);
  // 이 행의 말풍선 종류. 본문 말풍선과 단독 머리 말풍선이 같은 색을 읽는다.
  // 내 글 판정은 목록과 같은 `uuidEq` 다(와이어가 대소문자를 섞어 보낸다). 이 판정이 이제 말풍선의 **자리**도 정하므로, 메아리(언제나 내 글)가
  // 서버 사본으로 바뀔 때 판정이 갈리면 말풍선이 왼쪽으로 건너뛴다.
  const rowBubble =
    signal === null &&
    (shape?.mine ?? (standby || (readerId !== undefined && uuidEq(message.authorMemberId, readerId))))
      ? 'mine'
      : 'other';
  // 내 글은 오른쪽(#6187, 시안 6 B1): 얼굴 · 이름 줄이 없고, 시각 · 상태 칩은 말풍선 왼쪽 아래 칸(`BubbleSideMeta`)에 선다.
  const sideMine = rowBubble === 'mine' && !rowLayout;
  // 내 글에 딸린 것(#6365, 시안 6 B4 — owner 2026-11-30 확정): 반응 칩 · 꼬리 · 답글 표식 · 예외 줄 · 단독 인용 머리 · 링크 카드 · 첨부 · 큰 이모티콘이 말풍선과 같은 오른쪽 끝에 서고
  // 폭은 말풍선과 같은 상한(`CONV.mineMaxRatio`) 안이다. 시각 칸은 맨 아래 덩어리의 왼쪽 아래다(`mineTimeHost` — 남의 글 `otherHost` 의 거울). 폭 전체를 쓰는 카드 · 코드 블록은 그대로다.
  const mineMax = windowWidth * CONV.mineMaxRatio;
  const mineBleed = CONV.avatar + CONV.avatarGap;
  const mineHost = !sideMine
    ? null
    : mineTimeHost({
        deleted,
        unfurl: unfurlShows,
        attachments: hasAttachments,
        bubbleBody: presentation.keepsBody && hasBody && !deleted && bodyHasBubble(body),
        quoteRow: quoteSpot === 'row',
      });
  // 맨 아래 덩어리가 본문 말풍선(이모티콘)이거나, 시각을 세울 덩어리가 없으면 시각 칸은 본문 줄이 든다(예전 그대로).
  const mineInBody = mineHost === null || mineHost === 'body';
  const requestChipNode = requestChip ? (
    <RequestStatusChip
      chip={requestChip}
      sentence={requestSentence}
      // 머리 줄의 칩은 이름 곁(「줄로 보기」 배치에서는 시각 곁)이라 폭을 예약한다. 내 글의 칸에서는 칩이 시각 **위**에 서고 칸 안의 것들이 말풍선 쪽 끝에 붙어서,
      // 낱말이 바뀌어도 시각과 말풍선이 움직이지 않는다 — 예약하지 않는다(가장 긴 낱말 폭이 칸을 먼저 먹지 않게).
      reserve={!sideMine}
      // 내 글의 칸에서는 칸 전용 짧은 낱말, 그래도 안 들어가면 아이콘만(owner 2026-12-03 결정 2).
      inSlot={sideMine}
      onOpen={requestCardTarget && requestChip.kind === 'approval' && openDecisionStage ? source => { const card = rowPresentation(requestCardTarget).card; if (card?.kind === 'approval' && card.approvalId) openDecisionStage(card.approvalId, source); } : requestCardTarget && actions?.onOpenMessage ? () => actions.onOpenMessage?.(requestCardTarget.channelId, requestCardTarget.id) : actions?.onOpenThread ? () => actions.onOpenThread?.(message) : undefined}
    />
  ) : null;
  // 행이 낭독 원소 하나로 합쳐지는가. 칩이 **실제로 서는** 행(머리 줄이 있는 행, 또는 칩이 어느 줄에나 서는 내 글)과 예외 줄이 설 수 있는 행(줄 안에
  // 설정·취소 단추가 선다)은 합치지 않는다 — 합치면 그 단추가 보조기술에서 사라진다. 이어지는 남의 글의 칩은 그려지지 않으므로(#4620) 칩만으로는 합침을 풀지 않는다.
  const bubbleShape = rowLayout ? undefined : shape;
  const statusFirst = !tail.length && message.state !== 'failed' && !requestThinking;
  const hasTail = !statusFirst || statusRows > 0;
  const sideOther = rowBubble === 'other' && !rowLayout;
  const grouped = sideOther && shape !== undefined && shape.conversation !== 'dm';
  const avatarColumn = grouped ? bubbleColumn : 0;
  const otherMax = sideOther ? otherChunkMaxWidth(windowWidth, fontScale, shape && avatarColumn) : undefined;
  const linkWidth = unfurlShows
    ? Math.min(LINK_CARD.maxWidth, sideMine ? attachmentMaxWidth(windowWidth, mineMax) : otherMax ?? mineMax)
    : undefined;
  const pills = bubbleShape && chipEntries.length ? pillRows(chipEntries.map(entry => entry.chip), bubbleShape, linkWidth ?? anchor?.width ?? mineMax,
    !unfurlShows && (anchor?.emojiOnly ?? false), expanded, hasTail, reactionPillScale(fontScale), collapseWidth) : undefined;
  const measurePills = pills && !unfurlShows ? (width: number, emojiOnly: boolean) => {
    if (width > 0 && (width !== anchor?.width || emojiOnly !== anchor.emojiOnly)) setAnchor({width, emojiOnly});
  } : undefined;
  const attachmentShape = !hasBody && !unfurlShows ? bubbleShape : undefined;
  const onPillAnchor = hasAttachments ? undefined : measurePills;
  // 신고한 글을 펼치면 1:1에서도 이름이 선다: 그 옆이 작은 표시의 자리다(ADR-0241 D5).
  const opensHidden = hidden !== undefined && startsGroup;
  const showName = !sideMine && ((bubbleShape?.showName ?? startsGroup) || opensHidden);
  const rowGrouped = !pills?.canFold && !(((showName || sideMine) && requestChip) || (runStatus !== undefined && runStatus.some(mayHaveException)) || requestThinking || (presentation.card?.kind === 'approval' && hasRequestBundle(presentation.card)));
  // 묶음의 마지막 줄만 시각을 진다. 칩은 어느 줄에도 선다(이름 줄이 없으니 묶음의 첫 줄일 까닭이 없다).
  const sideTime = endsGroup ? timeLabel(message.createdAtMs) : undefined;
  // 본문 말풍선이 없는 내 글(코드 블록은 `MessageBody` 가 든다 — 여기는 묘비 · 「내용 없는 메시지」 · 사진 · 파일 · 카드만): 시각 칸은 그 덩어리 아래 오른쪽 한 줄이다.
  const bodyless = !(presentation.keepsBody && hasBody && !deleted);
  // 합치지 않는 내 글 줄의 낭독(#6187 코드 High 3): 본문 말풍선이 있으면 그 말풍선이 행의 낭독 문장을 말한다(아래 `bodyEdge.label`).
  // 말풍선이 없는 줄만 시각 글자가 글쓴이 · 시각을 말한다.
  const sideMetaFor = (holdTime: boolean): React.JSX.Element => (
    <BubbleSideMeta
      side="start"
      lift={holdTime ? undefined : pills?.metadataLift}
      nudge={searchCurrent}
      time={sideTime}
      chip={requestChipNode ?? undefined}
      spoken={!rowGrouped && bodyless && sideTime !== undefined ? `${authorLabel}, ${sideTime}` : undefined}
      holdTime={holdTime}
    />
  );
  const sideMeta = sideMine && (endsGroup || requestChipNode !== null) ? sideMetaFor(false) : null;
  // 칸이 덩어리 **아래** 한 줄로 서는 줄은 시각을 내려놓아도 그 줄의 높이를 지킨다(#6187 코드 High 5).
  const sideMetaHeld = sideMine ? sideMetaFor(true) : null;
  const sideMetaBelow = sideMetaHeld !== null && bodyless && mineHost === null;
  // 행의 낭독 문장(합친 행은 행이 말한다). 합치지 않는 내 글 줄은 이 문장을 본문 말풍선이 말한다(#6187 코드 High 3) — 칩 · 재시도 단추는 따로 읽힌다.
  const originFirst = startsShape(startsGroup, shape), hasOriginStub = !deleted && originRefStub(message) !== null;
  const originAnswer = originFirst && hasOriginStub
    ? resolvedOriginRef(message, resolvedOriginRefs, {ignoreInline: resolvedOriginRefs !== undefined})
    : null;
  const originSpoken = originAnswer ? originLineCopy(originAnswer, {directory, channels, myMemberId: readerId, formatMessage, hidden: verdictOf(originAnswer.messageId) !== null}).spoken : null;
  const authorMember = signal === null ? memberFor(directory, message.authorMemberId) : null;
  const authorIsAgent = authorMember?.kind === 'agent';
  const authorOwner = authorIsAgent && authorMember ? agentOwnerName(authorMember, directory) : null;
  const rowLabel = [
      ...(hidden ? [formatMessage('moderation.hidden.mark')] : []),
      rowAccessibilityLabel({
      formatMessage,
      message: {
        ...message,
        // 가린 글을 가리키는 카드의 글에도 그 말이 섞여 있다.
        body: signalSummarySpoken ?? hiddenText(presentation.card?.kind === 'approval' ? presentation.card.action?.messagePreview?.messageId : undefined, spokenExpression(body)),
      },
      authorLabel,
      authorIsAgent,
      authorOwner,
      signalOrigin: signalOriginSpoken,
      origin: originSpoken,
      chips: chips.map(chip => ({...chip, emoji: spokenExpression(chip.emoji)})),
      tail,
      deleted,
      tombstoneText,
      replyTo: replyToSpoken,
      quoted:
        drawnQuote && !deleted
          ? quoteVeiled && !quoteOpen
            ? formatMessage('chat.quote.spoken', {head: formatMessage('moderation.hidden.quote'), excerpt: formatMessage('moderation.hidden.text')})
            : quoteAccessibilityPhrase(drawnQuote, directory, formatMessage, quoteAttachmentCount)
          : null,
      }),
      // 팀 AI가 넘긴 줄의 띠(넘긴 이유·맡겼어요). 행이 원소 하나라 따로 읽히지 않는다.
      ...teamAiDelegateSpoken(
        formatMessage,
        teamAiDelegate,
        delegatingName,
        teamAiSend,
        approvalOffline === true,
      ),
      // 앱을 쓰다 막힌 문장, 그리고 도우미 답의 꼬리(쓴 앱 · 찾아본 것 · 출처 수).
      ...appNoticeSpoken(appNotice),
      ...(githubNotice !== null && !deleted ? [githubNoticeLabel(githubNotice)] : []),
      ...teamAiReplySpoken(formatMessage, teamAiReply),
      // 링크 카드(#4883): 「링크 미리보기: 제목, 도메인」(동영상이면 「, 동영상」). 행이 원소 하나라 귀에는 여기로만 닿는다.
      ...unfurlSpoken,
  ].join(', ');
  const bodyEdge: BubbleEdge | undefined = sideMine
    ? {
        onPillAnchor,
        maxWidth: mineMax,
        beside: mineInBody ? sideMeta : null,
        below: mineInBody ? sideMetaHeld : null,
        bleed: mineBleed,
        label: rowGrouped ? undefined : rowLabel,
      }
    : undefined;

  // 남의 글(#6188, 시안 6 B1 · 덧물음 ㄱ · ㄴ · ㄷ · B4 — owner 2026-11-30 확정). 얼굴 · 이름 줄 · 상태 칩은 지금 자리 그대로이고 바뀌는 것은 둘이다:
  //   ① 말풍선 · 사진 · 링크 카드 · 파일 · 큰 이모티콘은 본문 칸에서 시각 칸(틈 + 38)을 **늘 비운** 상한 안에 선다(`otherChunkMaxWidth`, 393에서 1:1은 약 295, 여럿은 283).
  //   ② 시각은 묶음에서 덩어리를 가진 맨 아래 줄의 맨 아래 덩어리(링크 카드 → 첨부 → 본문) 오른쪽 아래에 한 번 선다. 덩어리가 없는 묶음은
  //      머리 줄의 이름 줄 오른쪽 끝이다. 어느 줄이 지는지는 목록이 묶음을 보고 정한다(`sideTime`).
  // 폭 전체를 쓰는 카드 · 코드 블록 · 표는 자리와 폭이 그대로다. 「줄로 보기」 배치는 예전 그대로(이름 옆 시각)다.
  const otherSpot: SideTimeSpot | null = !sideOther
    ? null
    : sideTimeSpot !== undefined
    ? sideTimeSpot
    : holdsSideChunk(message, authorKind, quoteHeadSpec !== undefined)
    ? 'chunk'
    : startsGroup
    ? 'head'
    : null;
  const join = joinBody(bubbleShape, (hasAttachments || unfurlShows) && presentation.keepsBody && hasBody && bodyHasBubble(body));
  const wrapGroup = (children: React.ReactNode) => grouped
    ? <View style={styles.bubbleColumn}>{children}</View> : children;
  const avatarSize = bubbleShape?.avatarSize ?? (startsGroup && !sideMine ? CONV.avatar : 0);
  const otherHost =
    otherSpot !== 'chunk'
      ? null
      : unfurlShows
      ? 'unfurl'
      : hasAttachments
      ? 'attachments'
      : presentation.keepsBody && hasBody && !deleted && (bodyHasBubble(body) || quoteSpot === 'body')
      ? 'body'
      : quoteSpot === 'row'
      ? 'quote'
      : null;
  // 펼친 묶음의 끝 줄: 「다시 가리기」는 시각 다음이고, 시각을 질 덩어리가 없는 글(카드 · 「줄로 보기」)이면 아래 한 줄이다.
  const hideAgain = hidden?.last && reveal ? <HideAgain run={hidden} reveal={reveal} /> : null;
  const otherTime =
    otherHost === null ? null : <BubbleSideMeta side="end" lift={pills?.metadataLift} nudge={searchCurrent} time={timeLabel(message.createdAtMs)} mark={hideAgain} />;
  // 이름 줄이 시각을 지는가: 덩어리가 없는 묶음의 머리 줄(덧물음 ㄱ). 덩어리를 찾지 못한 줄도 머리 줄이면 이름 줄에 둔다 — 시각을 잃지 않는다.
  const otherHeadTime = otherSpot === 'head' || (otherSpot === 'chunk' && otherHost === null && startsGroup);
  const otherEdge: BubbleEdge | undefined =
    otherMax === undefined
      ? undefined
      : {onPillAnchor, side: 'end', maxWidth: otherMax, beside: otherHost === 'body' ? otherTime : null, bleed: 0};

  return (
    <View
      ref={rowNodeRef}
      // ONE accessibility element per row. Grouping is what keeps the chips, the
      // thread anchor and the resend button from each becoming their own stop —
      // the same count the web client cut from 6 to 1. Touch is unaffected:
      // grouping changes the accessibility tree, not the responder tree.
      // 합칠지는 위 `rowGrouped`(#4620 · #6187).
      accessible={rowGrouped}
      accessibilityLabel={rowLabel}
      accessibilityActions={accessibilityActions}
      onAccessibilityAction={onAccessibilityAction}
      style={[
        styles.row,
        // 대기 중인 서버 사본은 위 여백도 지지 않는다 — 레이아웃에 0 을 낸다(메아리가 아직 그 자리를 지킨다).
        // 펼친 묶음의 첫 줄은 이름이 서므로 새 사람과 같은 간격이다. 가린 줄(`HiddenMessageRow`)과도 같아서 펼치고 가려도 윗글이 그대로다.
        !standby && !isHeld && (opensHidden || startsShape(startsGroup, shape)) && styles.rowStartsGroup,
        standby && styles.rowStandby,
        sheetOpen && lifted && HELD_HIDDEN,
        // 착지 틴트는 **그릇**이 입는다. 그릇 상자가 곧 강조 면이다 — 화면 끝에서
        // `ROW_FACE.outer` 떨어지고 모서리가 둥글다(눌림 면·물러나는 덮개와 같은 상자,
        // `rowFace.ts`). 옛 근거(「안쪽에 걸면 좌우가 안 물든다」)는 전체 폭 사각형 강조의
        // 각진 외양을 개선하기 위해 #4300에서 대체됐다.
        landed && styles.rowLanded,
      ]}
      pointerEvents={standby ? 'none' : undefined}
      accessibilityElementsHidden={standby ? true : undefined}
      importantForAccessibility={standby ? 'no-hide-descendants' : undefined}
      testID={standby ? 'message-row-standby' : 'message-row'}
      {...longPress.handlers}>
      {/* 틴트가 **물러나는 순간**의 덮개 (#3921). 서 있는 동안은 아무것도 그리지 않는다 —
          위 그릇이 배경으로 입는다. 첫 자식이라 내용 뒤에 깔린다. */}
      <LandedTintFade landed={landed === true} />
      <Pressable
        // The tap rule is above. The row stays pressable even when it has no
        // door and no actions (a tombstone), because with the keyboard up every
        // tap on the conversation means the same thing — put it away — and a row
        // that opted out of that would be a dead patch in the middle of it.
        onPress={actions ? onRowPress : undefined}
        onLongPress={longPress.onLongPress}
        {...longPress.pressTiming}
        disabled={actions === undefined}
        style={({pressed}) => [
          styles.rowInner,
          joinedPadding(shape, opensHidden),
          // 칸의 예약은 **여기 한 곳**이다 (design-review M-1) — 아래
          // `rowAvatarReserve` 주석이 왜 자식이 아니라 그릇인지 든다. DS2-4 에서
          // 오른쪽 시각 칸이 사라지고 아바타 칸 하나가 남았다(연속 행 시각은 #3386 에서 접었다).
          sideOther && shape ? {paddingLeft: avatarColumn + ROW_FACE.inner} : isLead ? null : styles.rowAvatarReserve,
          pressed && actions !== undefined && styles.rowPressed,
        ]}
        testID="message-press">
        {/* 반응·답글은 사진을 아래로 밀지 않는다. 사진과 본문의 아래 끝을 같은 그릇에서 잰다. */}
        {wrapGroup(<>
        {avatarSize ? (
          <View style={[grouped ? styles.bubbleFace : styles.rowAvatar, isHeld && HELD_HIDDEN]} testID="message-avatar-slot">
            {actions?.onOpenProfile ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={formatMessage('chat.row.profile', {
                  name:authorLabel})}
                {...longPress.pressTiming}
                hitSlop={grouped ? slopTo(avatarSize) : AVATAR_HIT_SLOP}
                onLongPress={longPress.onLongPress}
                onPress={event => {
                  event?.stopPropagation();
                  if (longPress.consumeTap()) return;
                  withFaceOrigin(event, from =>
                    from ? actions.onOpenProfile?.(message.authorMemberId, from) : actions.onOpenProfile?.(message.authorMemberId));
                }}
                style={({pressed}) => [pressed && styles.pressed]}
                testID="profile-avatar-target">
                <Avatar
                  directory={directory}
                  memberId={message.authorMemberId}
                  size={avatarSize}
                  ground="muted"
                />
              </Pressable>
            ) : (
              <Avatar
                directory={directory}
                memberId={message.authorMemberId}
                size={avatarSize}
                ground="muted"
              />
            )}
          </View>
        ) : null}
        {/* 칩은 머리 줄이 **이미 있는** 행에만 선다(#4620 B): 이어지는 행에 칩 때문에 머리 줄을 새로 세우면 run 이 생기는 순간 행이 자라 맨 아래 행이
            움직인다. 이어지는 행의 상태는 입력창 레일과 예외 줄이 말한다(웹도 터치 기기에서는 같다). */}
        {showName ? (
          <Author
            compact={grouped}
            directory={directory}
            memberId={message.authorMemberId}
            overrideName={signal?.addressLabel}
            mark={hidden ? <HiddenNameMark /> : undefined}
            // 남의 글(#6188)은 시각이 말풍선 옆으로 갔다 — 이름 줄은 덩어리가 없는 묶음에서만 시각을 오른쪽 끝에 진다.
            time={!sideOther || otherHeadTime ? timeLabel(message.createdAtMs) : undefined}
            timeAtEnd={sideOther}
            holdTime={sideOther && !bubbleShape}
            chipHead={requestChip != null || (runStatus?.length ?? 0) > 0}
            requestChip={requestChipNode}
          />
        ) : otherHeadTime ? (
          <Text style={[styles.authorTime, styles.authorTimeEnd, isHeld && HELD_HIDDEN]} testID="row-time" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
            {timeLabel(message.createdAtMs)}
          </Text>
        ) : null}

        {originFirst && hasOriginStub && originAnswer !== null ? (
          <OriginLine originRef={originAnswer} directory={directory} channels={channels} myMemberId={readerId} end={sideMine} />
        ) : null}

        {/* 답글 표식 — 답글 아이콘과 함께 본문과 구분되어 바로 읽히도록 별도 줄로 둔다.
            본문 **위**에 온다 — 맥락은 내용보다 먼저 읽혀야 이 줄이 무엇에 대한
            답인지 알고 본문을 읽는다. 삭제된 행에는 붙이지 않는다: 묘비는
            메시지에 대한 서술이지 메시지가 아니다. */}
        {isMarkedReply && !deleted && !replyHomeRedundant && message.rootId !== undefined ? (
          <ReplyHomeLine
            rootId={message.rootId}
            root={replyParent ?? null}
            directory={directory}
            myMemberId={readerId}
            end={sideMine}
            onOpen={
              replyParent && actions?.onOpenThread
                ? () => {
                    if (longPress.consumeTap()) return;
                    actions.onOpenThread?.(replyParent);
                  }
                : undefined
            }
          />
        ) : null}

        {/* 인용 머리 (ADR-0148 · #5381 Q4). 말풍선 **안** 윗칸이다 — 아래 `MessageBody` 가 `quoteHead` 로 받아 자기 첫 말풍선에
            그린다. 표식 **아래**, 본문 **위**: 한 행이 둘 다 가질 수 있고(규칙 1), 그때 읽히는 순서는 「어느 대화에 속하는가」 →
            「무엇을 가리키는가」 → 「무슨 말인가」다. 보일 본문이 없는 행(카드·첨부만 보낸 답장)만 여기서 머리를 **자기 말풍선**으로 세운다 —
            본문이 있는 행에서 여기까지 그리면 머리가 두 번 선다. */}
        {quoteHeadSpec && quoteSpot === 'row' ? (
          // 남의 글(#6188): 단독 머리 말풍선도 시각 칸을 비운 상한 안이고, 이 줄의 맨 아래 덩어리면 그 옆에 시각이 선다(수리 1).
          <Capped
            maxWidth={sideMine ? mineMax : otherMax}
            side={sideMine ? 'start' : 'end'}
            bleed={sideMine ? mineBleed : 0}
            trailing={sideMine ? (mineHost === 'quote' ? sideMeta : null) : otherHost === 'quote' ? otherTime : null}>
            <QuoteHeadBubble corners={shape?.corners} quoteHead={quoteHeadSpec} bubble={rowBubble} />
          </Capped>
        ) : null}

        {/* 신호 글 출처 표식 (ADR-0235 D1, #7468): 폰에서는 말풍선 위에 선다. */}
        {!deleted && signal !== null ? (
          <View style={styles.signalAboveBubble} testID="signal-above-bubble">
            <Text style={styles.signalBadgeText} testID="signal-external-badge">
              {formatMessage('timeline.signal.externalBadge')}
            </Text>
            {signal.isTest ? (
              <Text style={styles.signalBadgeText} testID="signal-test-badge">
                {formatMessage('timeline.signal.testBadge')}
              </Text>
            ) : null}
          </View>
        ) : null}

        {deleted ? (
          // Meta size, not body size, and never through a body renderer: a
          // tombstone is a statement ABOUT a message, not a message. Web R2 M5
          // set this in body size and leading, and at a glance it read as
          // content — it keeps its place and gives up its weight.
          // 연달아 지워진 메시지들은 **한 줄**로 접힌다 (감사 M-1: 캡처 `m-09` 에
          // 「삭제된 메시지」가 두 줄 연속으로 서 있다 — 지워진 것들이 지워지지
          // 않은 것들만큼 자리를 차지한다). 접기 규칙은 `foldDeletedRuns` 에 있다.
          <Text style={[styles.tombstone, sideMine && styles.tombstoneMine]} testID="tombstone">
            {appNote(tombstoneText)}
          </Text>
        ) : (
          <>
            {signal !== null && signalSummary !== null ? (
              <View style={styles.signalPlainBubble} testID="signal-plain-body">
                <Text style={styles.signalHeadline} testID="signal-summary-headline">
                  {signalSummary.headline}
                </Text>
                {signalSummary.detail !== null ? (
                  <Text style={styles.signalDetail} testID="signal-summary-detail">
                    {signalSummary.detail}
                  </Text>
                ) : null}
              </View>
            ) : presentation.keepsBody && hasBody ? (
              // 시각 칸의 여백은 여기 없다. 그릇(`rowTimeReserve`)이 진다 —
              // 본문에 걸어 두었더니 본문이 첫 자식이 아닌 행마다 구멍이었다
              // (design-review M-1).
              <SpreadBubbleKey messageId={message.id}>
              <MessageBody
                corners={join?.body ?? shape?.corners}
                body={body}
                directory={directory}
                selfMemberId={readerId}
                wordTap={wordTap}
                // ===================================================
                // 규칙: **모든 행에 텍스트를 꺼내는 길이 정확히 하나** (goal U4-b)
                //
                // iOS 의 텍스트 선택은 그 자체가 길게 누르기라, 시트가 있는 행에서
                // 둘은 같은 제스처를 다툰다 — 이기는 쪽을 OS 가 정하고, 지면 시트
                // 위로 돋보기가 올라온다. 그래서 예전 판은 시트가 있는 행의 선택을
                // 껐고, 시트에 복사도 없었으므로 **꺼낼 길이 0이 됐다**(BL-2).
                //
                // 이제 시트에 「메시지 복사」가 있다. 그러므로 이 행의 답은
                // 「선택을 켜서 둘이 다투게 한다」가 아니라 **「길이 시트에 있으므로
                // 선택은 끈다」** 이다. 시트가 없는 행(낙관적 메아리)만 선택을 갖고,
                // 그것은 비일관이 아니라 같은 규칙의 다른 답이다 — 감사가 지적한
                // 「보내는 중엔 선택되고 확인되면 꺼진다」가 이제 뜻을 갖는다.
                // ===================================================
                selectable={!actionable}
                // 말풍선 (#4300): 내 글은 신호색, 남·에이전트 글은 표면. 카드·첨부는 아래에서
                // 말풍선 밖 전체 폭으로 선다.
                bubble={rowBubble}
                // 인용 머리(#5381): 이 본문의 첫 말풍선 안 윗칸.
                quoteHead={quoteHeadSpec}
                // 대화 안 검색으로 착지한 행이면 찾은 글자(#5384). 본문 글자 조각에서만 칠해지고 인용 머리는 칠하지 않는다.
                searchMatch={searchMatch}
                searchCurrent={searchCurrent}
                // 내 글(#6187): 오른쪽 끝 · 폭 75% · 마지막 말풍선 옆의 시각 칸. 남의 글(#6188): 왼쪽 · 시각 칸을 비운 폭 · 오른쪽 아래 시각.
                edge={bodyEdge ?? otherEdge}
              />
              </SpreadBubbleKey>
            ) : null}

            {presentation.artifact ? (
              <ArtifactCard
                artifact={presentation.artifact}
                state={presentation.artifactState}
              />
            ) : presentation.card ? (
              <AgentCard
                viewerMemberId={readerId}
                expressionCards={expressionCards}
                card={presentation.card}
                directory={directory}
                approvalGates={approvalGates}
                approvalReceipts={approvalReceipts}
                approvalOffline={approvalOffline}
                approvalsProvided={approvalsProvided}
                nowMs={nowMs}
                onApprovalSettled={onApprovalSettled}
                onOpenMessage={actions?.onOpenMessage}
                decisionRef={decisionRef}
                requestRun={requestRun}
                onOpenDecision={actions?.onOpenDecision}
                onRepropose={actions?.onRepropose}
              />
            ) : null}

            {/* 에이전트가 제안한 연결 카드(#2948 GC-7). 본문 아래, 보는 사람별로. */}
            {suggestion?.commandId === 'settings.open' ? (
              <SettingsOpenSuggestion
                card={suggestion}
                viewerMemberId={readerId}
              />
            ) : isWorkRequestCard ? (
              <WorkRequestSuggestion
                card={suggestion}
                viewerMemberId={readerId}
                onOpen={actions?.onOpenWorkRequest}
              />
            ) : suggestion ? (
              <AiConnectSuggestion
                card={suggestion}
                viewerMemberId={readerId}
                offline={approvalOffline === true}
              />
            ) : null}

            {externalConnect ? (
              <ExternalConnectSuggestion
                suggestion={externalConnect}
                directory={directory}
                authorMemberId={message.authorMemberId}
                viewerMemberId={readerId}
              />
            ) : null}

            {appNotice ? (
              <AppNoticeLine
                notice={appNotice}
                onAction={
                  appNoticeWebUrl === null
                    ? null
                    : () => openLink(appNoticeWebUrl)
                }
              />
            ) : null}

            {githubNotice !== null && !deleted ? (
              <GithubNoticeLine notice={githubNotice} />
            ) : null}

            {teamAiReply ? <TeamAiReplyMeta meta={teamAiReply} /> : null}

            {teamAiDelegate ? (
              <TeamAiDelegateStrip
                delegate={teamAiDelegate}
                agentName={delegatingName}
                send={teamAiSend}
                offline={approvalOffline === true}
              />
            ) : null}

            {message.attachments && message.attachments.length > 0 ? (
              <AttachmentList
                channelId={message.channelId}
                join={join}
                shape={join ? shape : attachmentShape}
                onPillAnchor={measurePills}
                muted={!!attachmentShape && message.state === 'failed'}
                followed={unfurlShows}
                attachments={message.attachments}
                gesture={attachmentGesture}
                // 사진을 열면 뷰어 위쪽에 보낸 사람·시각이 선다(#4297).
                senderName={authorLabel}
                sentAtMs={message.createdAtMs}
                // 남의 글(#6188): 시각 칸을 비운 폭, 맨 아래 칸이면 그 오른쪽 아래에 시각.
                maxWidth={sideMine ? attachmentMaxWidth(windowWidth, mineMax) : otherMax}
                // 남의 글은 시각이 있든 없든 같은 줄 모양(`null` = 빈 칸)이라 시각이 떠나도 카드가 다시 만들어지지 않는다(수리 1). 내 글(#6365)도 같다 — 오른쪽 끝 줄이고 시각 칸은 왼쪽.
                trailing={
                  sideMine
                    ? mineHost === 'attachments' ? sideMeta : null
                    : otherMax === undefined ? undefined : otherHost === 'attachments' ? otherTime : null
                }
                side={sideMine ? 'start' : undefined}
                bleed={sideMine ? mineBleed : undefined}
                // 사람이 올린 세팅 파일은 세팅 카드(보기만)로 선다(#6244). 쓴 이의 종류를 모르면 파일 카드다.
                themeCard={{
                  authorKind: authorKind ?? null,
                  messageType: message.type ?? null,
                  authorName: authorLabel,
                  mine: actions !== undefined && uuidEq(actions.myMemberId, message.authorMemberId),
                }}
              />
            ) : null}

            {/* 링크 카드(#4883)는 첨부 **아래**다 — 파일은 작성자가 이 메시지에 직접 붙인 것이고, 카드는 그 메시지에
                **대해** 서버가 말하는 것이다(웹과 같은 순서, ADR-0151 D2). 끄면(`off`) 카드는 아무것도 그리지 않는다. */}
            {signal === null && (unfurls.length > 0 || (!deleted && messageMayHaveUnfurls(message.body))) ? (
              <UnfurlCards
                join={join}
                unfurls={unfurls}
                rowKey={messageRowKey(message.seq)}
                messageId={message.id}
                mayHaveCard={!deleted && messageMayHaveUnfurls(message.body)}
                onLongPressCard={openLinkSheet}
                // 내 글(#6898 검수 M3): 사진 · 파일과 같은 상한 — 상한이 걸리는 폭(320 · 375)에서 한 글 안의 사진과 카드의 폭이 같다. 메아리에는 카드가 없다.
                maxWidth={sideMine ? attachmentMaxWidth(windowWidth, mineMax) : otherMax}
                trailing={
                  sideMine
                    ? mineHost === 'unfurl' ? sideMeta : null
                    : otherMax === undefined ? undefined : otherHost === 'unfurl' ? otherTime : null
                }
                side={sideMine ? 'start' : undefined}
                bleed={sideMine ? mineBleed : undefined}
              />
            ) : null}

            {/* 위 갈래와 **같은 판정의 반대쪽**이다 (#1478). 여기만 `body === ''`
                로 남겨 두면 공백만 있는 본문이 어느 쪽에도 안 걸려 행이 통째로
                말이 없어진다 — 빈 본문에는 「내용 없는 메시지」라고 말해 놓고
                공백 본문에는 아무 말도 안 하는 것은 같은 사실에 두 답을 주는
                것이다. */}
            {presentation.keepsBody &&
            !hasBody &&
            !presentation.card &&
            !presentation.artifact &&
            !hasAttachments ? (
              <Text style={styles.tombstone}>{appNote(formatMessage('chat.row.empty'))}</Text>
            ) : null}
          </>
        )}

        </>)}
        {pills && <Chips pills={pills} onCollapseWidth={setCollapseWidth} entries={chipEntries} onToggle={actions ? onChipPress : undefined} end={sideMine}
          onFold={() => { if (!longPress.consumeTap()) setExpanded(open => !open); }} />}

        {/* 말풍선 없이 선 내 글의 시각 칸(#6187 — 시안 6 덧물음 ㄱ의 「코드 블록 · 표만 보낸 글」 칸): 그 덩어리 아래 오른쪽 한 줄. */}
        {sideMetaBelow ? (
          <View style={styles.sideMetaBelow} testID="row-side-meta-below">
            {sideMetaHeld}
          </View>
        ) : null}

        {!deleted && signalStatusLine !== null ? (
          <View style={styles.signalStatusRow} testID="signal-status-strip">
            <Text style={styles.signalStatusText} testID="signal-status-line">
              {signalStatusLine.text}
            </Text>
            {signalStatusLine.includesAgentReport ? (
              <Text style={styles.signalBadgeText} testID="signal-agent-report-tag">
                {formatMessage('timeline.signal.agentReportTag')}
              </Text>
            ) : null}
          </View>
        ) : null}

        {hideAgain !== null && otherHost === null && !isHeld ? <View style={styles.tailRow}>{hideAgain}</View> : null}

        {pausedRepeat !== undefined && pausedRepeat > 1 ? (
          <Text style={styles.cardMeta}>
            {formatMessage('chat.row.pausedRepeat', { count:pausedRepeat})}
          </Text>
        ) : null}

        {/* The tail is ONE line (web R2 M6). R1 gave 「수정됨」 and 「답글 N개」 a
            band each, so a one-line message wore a taller tail than itself. The
            chips keep their own line because they are pressed; these two are
            read, so they sit together. */}
        {tail.length > 0 ? (
          <View style={[styles.tailRow, pills && styles.afterPills, sideMine && styles.tailRowEnd]}>
            {stopMark ? (
              <Text style={styles.tailMark} testID="stream-stop-mark">
                {stopMark}
              </Text>
            ) : null}
            {devMarkLabel ? (
              <View style={styles.sentViaMark} testID="sent-via-mark">
                <Image
                  source={CONV_ICONS.terminal}
                  style={styles.sentViaIcon}
                  accessibilityElementsHidden
                  importantForAccessibility="no"
                  testID="sent-via-icon"
                />
                <Text style={[styles.tailMark, styles.sentViaLabel]}>{devMarkLabel}</Text>
              </View>
            ) : null}
            {editedTail === null ? null : editedTail.hasTime ? (
              // 누르면 고친 시각 문장으로 펼쳐지고 다시 누르면 낱말로 접힌다(#5326). 길게 누르기 시트 머리도 같은 문장을 말한다.
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={editedTail.full}
                accessibilityHint={formatMessage('timeline.edited.pressHint')}
                accessibilityState={{expanded: editedOpen}}
                hitSlop={META_HIT_SLOP}
                onPress={() => {
                  if (longPress.consumeTap()) return;
                  setEditedOpen(open => !open);
                }}
                unstable_pressDelay={PRESS_VISUAL_DELAY_MS}
                style={({pressed}) => [pressed && styles.pressed]}
                testID="edited-mark">
                <Text style={styles.tailMark}>
                  {editedOpen ? editedTail.full : editedTail.mark}
                </Text>
              </Pressable>
            ) : (
              <Text style={styles.tailMark} testID="edited-mark">
                {editedTail.mark}
              </Text>
            )}
            {showsPinMark ? (
              <Text style={styles.tailMark} testID="pin-mark">
                {formatMessage(PIN_ROW_MARK_KEY)}
              </Text>
            ) : null}
            {rollup && threadView ? (
              actions?.onOpenThread ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={threadView.copy.open}
                  hitSlop={META_HIT_SLOP}
                  onPress={() => {
                    if (longPress.consumeTap()) return;
                    if (requestCardTarget && actions.onOpenMessage) actions.onOpenMessage(requestCardTarget.channelId, requestCardTarget.id);
                    else actions.onOpenThread?.(message);
                  }}
                  unstable_pressDelay={PRESS_VISUAL_DELAY_MS}
                  style={({pressed}) => [pressed && styles.pressed]}
                  testID="thread-rollup">
                  <ThreadSummaryContent
                    view={threadView}
                    directory={directory}
                    suffix={requestCardTarget && (requestSentence ?? requestChip?.word) ? ` · ${requestSentence ?? requestChip?.word}` : undefined}
                    workChip={threadWorkChip}
                  />
                </Pressable>
              ) : (
                // A label, not a button: a door to a room that does not exist is
                // worse than a sentence saying the room is there.
                <View testID="thread-rollup">
                  <ThreadSummaryContent view={threadView} directory={directory} workChip={threadWorkChip} />
                </View>
              )
            ) : null}
          </View>
        ) : null}

        {message.state === 'failed' ? (
          <View style={[styles.failedRow, pills && !tail.length && styles.afterPills, sideMine && styles.failedRowMine]}>
            <Text style={styles.failedText}>{formatMessage('chat.row.sendFailed')}</Text>
            {onResend ? (
              <OutlineButton
                size="small"
                label={formatMessage('chat.row.resend')}
                onPress={() => onResend(message)}
                testID="message-resend"
              />
            ) : null}
          </View>
        ) : null}

        {/* 에이전트 부르기 허락을 기다리는 사이 보낸 @ 글: 보낸 사람에게만 미전달 안내 한 줄(#8126). */}
        {(() => {
          const notDeliveredKey = notDeliveredNoticeKey(message, readerId);
          return notDeliveredKey === null ? null : (
            <Text
              style={[styles.rowReceipt, sideMine && styles.notDeliveredMine]}
              testID="message-not-delivered">
              {formatMessage(notDeliveredKey)}
            </Text>
          );
        })()}

        {/* 상태 줄은 말풍선 보기에서 알약 아래, 줄 보기에서 칩 위에 선다. */}
        {requestThinking ? (
          <RequestThinkingLine
            progress={requestRun ?? runStatus?.[0]}
            directory={directory}
            nowMs={nowMs}
            end={sideMine ? mineMax : undefined}
            requesterId={message.authorMemberId}
            quiet={requestQuiet}
          />
        ) :
        // 예외 줄(#4620 D): 서는지는 코어 `runException`이 정한다(없으면 아무것도 그리지 않는다). 칩이 「받음」인데 깨우는 신호가
        // 닿지 않은 run 도 줄이 서므로 칩의 종류로 미리 거르지 않는다.
        runStatus !== undefined ? (
          <MessageRunStatus
            afterPills={pills && statusFirst ? trackStatus : undefined}
            messageId={message.id}
            channelId={message.channelId}
            createdAtMs={message.createdAtMs}
            runs={runStatus}
            directory={directory}
            requesterId={message.authorMemberId}
            viewerId={readerId}
            onOpenProfile={actions?.onOpenProfile}
            end={sideMine}
          />
        ) : null}

        {!bubbleShape && <Chips entries={chipEntries} onToggle={actions ? onChipPress : undefined} end={sideMine} />}

        {/* 이 답이 참고한 기억 (#3166). 정착한 에이전트 턴 기록에만 서고, 참고한 것이
            없으면 칩 자신이 아무것도 그리지 않는다. */}
        {!deleted && actions?.workspaceId && memoryRunId !== null ? (
          <MemoryReceiptChip
            workspaceId={actions.workspaceId}
            runId={memoryRunId}
            onOpenEvidence={actions.onOpenMemoryEvidence}
            end={sideMine ? mineMax : undefined}
          />
        ) : null}

        {/* 이 답이 낸 「기억해 둘게요」 제안 (#3171). 제안이 없거나 못 읽으면 카드 자신이
            아무것도 그리지 않는다. 게스트 여부는 로스터의 워크스페이스 역할로 안다. */}
        {!deleted && actions?.workspaceId && memoryRunId !== null ? (
          <MemoryProposalCards
            workspaceId={actions.workspaceId}
            channelId={message.channelId}
            runId={memoryRunId}
            directory={directory}
            role={memberFor(directory, actions.myMemberId)?.role}
            onOpenEvidence={actions.onOpenMemoryEvidence}
            end={sideMine ? mineMax : undefined}
          />
        ) : null}

        {renotifyInline && renotifyState.notice ? (
          <View
            style={[
              styles.renotifyRow,
              sideMine && {...MINE_END, maxWidth: mineMax},
            ]}
            testID="message-renotify-notice">
            <Text
              style={[
                styles.renotifyText,
                renotifyInline.tone === 'warn' && styles.renotifyTextWarn,
              ]}>
              {renotifyInline.text}
            </Text>
            {renotifyInline.retryable ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={formatMessage('timeline.renotify.retry')}
                hitSlop={META_HIT_SLOP}
                onPress={() => void renotifyState.submit()}
                testID="message-renotify-retry">
                <Text style={styles.renotifyRetry}>
                  {formatMessage('timeline.renotify.retry')}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {rowReceipt ? (
          // 성공의 자리. 실패와 같은 상자를 쓰지 않는다 — 테두리도 danger 색도
          // 없고, 스스로 물러난다.
          <Text style={[styles.rowReceipt, sideMine && {...MINE_END, maxWidth: mineMax}]} testID="message-copy-receipt">
            {rowReceipt}
          </Text>
        ) : null}

        {rowError ? (
          // The optimistic change has already gone back to where it was; this is
          // the reason, on the row it belongs to.
          <View
            style={[styles.rowFailure, sideMine && {...MINE_END, maxWidth: mineMax}]}
            testID="message-action-error">
            <Text style={[styles.rowFailureText, sideMine && styles.rowFailureTextMine]}>{rowError}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={formatMessage('chat.row.dismissError')}
              hitSlop={META_HIT_SLOP}
              onPress={() => setRowError(null)}
              testID="message-action-error-dismiss">
              <Text style={styles.rowFailureDismiss}>{formatMessage('chat.row.dismiss')}</Text>
            </Pressable>
          </View>
        ) : null}

        {
          // ===================================================================
          // 연속 행에는 시각이 없다 (#3386, Buzz 기준)
          //
          // 좌측 아바타 칸에 행마다 개별 시각을 세우던 방식을 없애고, Buzz 방식의
          // 메시지 그룹화에 맞춰 묶음당 한 곳에만 시각을 표시한다.
          //
          // 이 자리는 감사 H-3 → DS2-4(#2716)에서 「모든 행이 눈으로 자기 시각을
          // 말한다」는 이유로 **비어 있는 아바타 칸에 연속 행의 시각을 세웠다**.
          // 그 판단(5분 창 안 개별 발화의 시각이 화면 어디에도 없다)은 접근성
          // 라벨엔 시각이 있다는 점과 함께 당시엔 합리적이었으나, owner 결정이
          // 그것을 **대체한다**: 같은 작성자의 연속 발화(묶음 — #5603부터 같은 로컬 분,
          // 코어 `startsAuthorGroup`)는 머리(아바타·이름·시각) 한 번 + 본문만 문단처럼 이어진다.
          // 왼쪽 칸의 시각은 묶음을 개별 메시지 더미로 쪼개 보이게 했다.
          //
          // 개별 시각은 사라지지 않는다:
          //   * 길게 눌러 여는 액션 시트 머리(`MessageActionSheet` 의 `sheet-time`)
          //   * 접근성 라벨(`rowAccessibilityLabel`) — 로터는 늘 알고 있었다
          // 웹은 hover 로 주므로 그대로다. 묶음은 같은 분까지라 머리의 시각이 곧 그 묶음의 시각이다.
          //
          // 되돌리지 말 것: 연속 행에 시각 `Text` 를 다시 세우면 `row-time` 시험이
          // 빨개진다(묶음마다 한 곳에만 있어야 한다).
          //
          // 폰 말풍선 배치에서 그 「한 곳」이 바뀌었다(시안 6, 2026-11-30 확정 — 기존 이름 굵게 + 시간
          // 회색 한 줄 규칙을 폰 대화에 한해 대체): 내 글은 묶음의 마지막 줄 말풍선 왼쪽 아래(#6187),
          // 남의 글은 묶음에서 덩어리를 가진 맨 아래 줄의 그 덩어리 오른쪽 아래(#6188 — 덩어리가 없는
          // 묶음은 이름 줄 오른쪽 끝). 「줄로 보기」 배치는 여전히 묶음 머리의 이름 옆 한 곳이다.
          // 어느 배치든 묶음마다 시각 노드는 하나다 — `phoneSideLayout` 시험이 센다.
          // ===================================================================
        }
      </Pressable>

      {linkSheet !== null ? (
        <LinkActionSheet
          target={linkSheet.target}
          canRemove={canRemoveUnfurls}
          startInRemoveConfirm={linkSheet.confirmRemove}
          onClose={() => setLinkSheet(null)}
          onCopy={() => copyLink(linkSheet.target.url)}
          onShare={() => shareLink(linkSheet.target.url)}
          onRemove={canRemoveUnfurls ? removeUnfurls : undefined}
        />
      ) : null}

      {sheetOpen && actions ? (
        <MessageActionSheet
          message={message}
          chips={chips}
          availability={available}
          pinned={pinned}
          authorLabel={authorLabel}
          deletePending={deletePending}
          nowMs={nowMs}
          anchor={pressAt}
          end={sideMine}
          start={sideOther && shape ? avatarColumn + ROW_FACE.inner : isLead ? ROW_FACE.inner : ROW_FACE.inner + CONV.avatar + CONV.avatarGap}
          held={
            reported ? (
              <View style={[styles.heldVeil, {minHeight: pressAt?.height}]}>
                <Settle fresh melt>
                  <HiddenMessageRow message={message} shape={shape} hidden={soleRun(message, SHUT)} reveal={SHUT} />
                </Settle>
              </View>
            ) : (
              <MessageRowInner {...rowProps} landed={false} registerRowNode={undefined} />
            )
          }
          dragRef={pressDrag}
          // 신고한 뒤에 닫을 때는 목록의 줄이 먼저 돌아오지 않는다. 가려진 채로 `closeSheet`에서 선다.
          onLifted={on => (on || !reported ? setLifted(on) : undefined)}
          onReported={() => setReported(true)}
          onClose={closeSheet}
          onToggleReaction={emoji => {
            closeSheet();
            toggleReaction(emoji);
          }}
          onReply={() => {
            closeSheet();
            // 「스레드」는 그 글의 스레드로 간다(#8126, 확정 시안). 그 자리에서 답글을 거는 길은 밀기다. 이미 답글인 줄은 제 스레드를 열 수
            // 없어 예전처럼 그 자리에서 건다.
            if (replyThread) actions.onOpenThread?.(message);
            else actions.onReplyInline?.(message);
          }}
          onCopy={
            // 묘비에는 꺼낼 내용이 없다. `body` 가 비었을 때도 마찬가지 —
            // 빈 문자열을 클립보드에 넣는 것은 「복사했다」는 거짓말이다. 공백만
            // 있는 본문도 같은 거짓말이라 같은 판정을 쓴다 (#1478).
            !deleted && hasBody
              ? () => {
                  closeSheet();
                  setRowError(null);
                  void copyText(body).then(ok => {
                    if (ok) showReceipt(formatMessage('chat.copy.copied'));
                    else setRowError(formatMessage('chat.row.copyFailed'));
                  });
                }
              : undefined
          }
          onQuote={
            available.quote
              ? () => {
                  closeSheet();
                  actions.onQuote?.(message);
                }
              : undefined
          }
          onPin={
            available.pin
              ? () => {
                  closeSheet();
                  togglePin();
                }
              : undefined
          }
          renotify={renotifyMenuItem}
          onRenotify={
            renotifyMenuItem && !renotifyMenuItem.disabled
              ? () => {
                  closeSheet();
                  void renotifyState.submit();
                }
              : undefined
          }
          onEdit={() => {
            // 이 행동은 행동 시트의 Modal 이 iOS 에서 **다 내려간 뒤에** 불린다(`MessageActionSheet` 의 `usePageSheetHandoff`, #5417). 그래서 같은 화면 갱신에서
            // 편집 시트(다른 Modal)를 세워도 겹치지 않는다. 시간을 늦춰 여는 길(`setTimeout`)로 되돌리지 말 것 - 기기·부하에 따라 다시 깨진다.
            closeSheet();
            setEditError(null);
            setEditing(true);
          }}
          signalSheetActions={
            signal !== null && effectiveSignalState !== null && !deleted
              ? (() => {
                  const viewer = memberFor(directory, actions.myMemberId);
                  const membership = resolveSignalViewerMembership({
                    workspaceId: actions.workspaceId,
                    channelId: message.channelId,
                    viewerMember: viewer,
                  });
                  const sigActions = signalAvailableActions(effectiveSignalState, {
                    viewerMemberId: membership.viewerMemberId,
                    viewerRole: membership.viewerRole,
                    viewerIsAgent: membership.viewerIsAgent,
                    viewerIsHuman: membership.viewerIsHuman,
                    viewerStatus: membership.viewerStatus,
                    workspaceId: actions.workspaceId,
                    viewerWorkspaceId: membership.viewerWorkspaceId,
                    isChannelActiveMember: membership.isChannelActiveMember,
                    assignedHumanId: effectiveSignalState.assigneeMemberId,
                  });
                  const runMobileSignalAction = (
                    kind: SignalControlAction,
                    fn: (signalId: string) => Promise<SignalStateSnapshot | void> | SignalStateSnapshot | void,
                  ) => {
                    const scopeAtStart = signalScopeKey;
                    const stateAtStart = effectiveSignalState;
                    closeSheet();
                    setRowError(null);
                    void Promise.resolve()
                      .then(() => fn(signal.id))
                      .then((returned) => {
                        if (signalScopeRef.current !== scopeAtStart) return;
                        const outcome = applySignalControlResult(stateAtStart, kind, returned);
                        if (!outcome.ok) {
                          setRowError(formatMessage('timeline.signal.actionFailed'));
                          return;
                        }
                        if (returned !== undefined) {
                          setSignalStateOverride({scope: scopeAtStart, state: outcome.state});
                        }
                      })
                      .catch(() => {
                        if (signalScopeRef.current === scopeAtStart) {
                          setRowError(formatMessage('timeline.signal.actionFailed'));
                        }
                      });
                  };
                  const canPause = sigActions.canPause && actions.onPauseSignal !== undefined;
                  const canTakeOver = sigActions.canTakeOver && actions.onTakeOverSignal !== undefined;
                  const canRevertDecision =
                    sigActions.canRevertDecision && actions.onRevertSignalDecision !== undefined;
                  return {
                    canPause,
                    canTakeOver,
                    canRevertDecision,
                    earlierSignalMessageId: sigActions.earlierSignalMessageId,
                    onPause: canPause
                      ? () => runMobileSignalAction('pause', actions.onPauseSignal!)
                      : undefined,
                    onTakeOver: canTakeOver
                      ? () => runMobileSignalAction('takeOver', actions.onTakeOverSignal!)
                      : undefined,
                    onRevertDecision: canRevertDecision
                      ? () => runMobileSignalAction('revert', actions.onRevertSignalDecision!)
                      : undefined,
                    onJumpToEarlierSignal:
                      sigActions.earlierSignalMessageId !== null && actions.onOpenMessage
                        ? (earlierId: string) => {
                            closeSheet();
                            actions.onOpenMessage?.(message.channelId, earlierId);
                          }
                        : undefined,
                  };
                })()
              : undefined
          }
          onDelete={() => {
            haptics.event('deleteConfirmed');
            setDeletePending(true);
            setRowError(null);
            void actions
              .onDelete(message)
              .then(() => closeSheet())
              .catch((error: unknown) => {
                setRowError(formatMessage(deleteFailureKey(error)));
                closeSheet();
              })
              .finally(() => setDeletePending(false));
          }}
        />
      ) : null}

      {editing && actions ? (
        <MessageEditorSheet
          initialBody={body}
          draftKey={messageEditDraftKey(message.id)}
          pending={editPending}
          error={editError}
          onCancel={() => setEditing(false)}
          onSave={next => {
            setEditPending(true);
            setEditError(null);
            void actions
              .onEdit(message, next)
              .then(() => setEditing(false))
              .catch((error: unknown) => setEditError(formatMessage(editFailureKey(error))))
              .finally(() => setEditPending(false));
          }}
        />
      ) : null}
    </View>
  );
}

// =============================================================================
// 왜 이 행은 memo 되어야 하는가 (goal RN-P2a / #997, 측정으로 좁힌 결함)
//
// `FlatList` 은 이미 셀 단위로 bail-out 을 한다 — `CellRenderer` 는
// `React.PureComponent` 다(`@react-native/virtualized-lists/Lists/
// VirtualizedListCellRenderer.js:63`). 그런데 그 bail-out 은 `renderItem` 의
// **동일성**에 걸려 있고, 이 앱에서 그것이 매 렌더 바뀌고 있었다. 그래서 화면이
// 어떤 이유로든 다시 그려지면 붙어 있는 모든 셀이 `renderItem` 을 다시 부르고,
// memo 가 없는 이 함수는 본문 전체를 다시 실행했다. 턴이 열려 있는 동안에는 그
// 일이 **초당 한 번** 일어났다.
//
// `Timeline`/`ConversationScreen` 쪽에서 `renderItem` 동일성을 되찾는 것이 첫
// 수리이고, 이 memo 는 두 번째다. 둘 다 필요한 이유는 데이터가 진짜로 바뀔 때
// 갈리기 때문이다: 메시지가 하나 도착하면 `buildTimelineItems` 가 **모든** 항목
// 객체를 새로 만들므로 셀은 전부 다시 그려진다. 그때 실제로 달라진 행은 하나뿐인데,
// 이 비교가 없으면 화면에 있는 행 전부가 자기 하위 트리를 다시 조정한다.
//
// ## 비교가 얕지 않은 두 자리
//
// `chips` 와 `rollup` 은 렌더할 때마다 **새로 만들어지는** 값이다
// (`chipsFor` 는 새 배열을, `rollupFor` 는 새 객체를 돌려준다). 얕은 비교는 그
// 둘에서 언제나 실패하므로 `React.memo` 를 그냥 씌우면 아무것도 막지 못한다.
// 그래서 그 둘만 값으로 본다 — 필드 수가 고정이고(3개·3개) 개수가 한 자리라서,
// 이 비교는 행 하나를 다시 그리는 것보다 압도적으로 싸다.
//
// 나머지는 전부 동일성 비교다. 그것이 성립하려면 호출자가 핸들러를 안정적으로
// 넘겨야 하고(`actions`·`onResend`), 그것이 첫 수리의 내용이다.
// =============================================================================

function sameChips(a: ReactionChip[], b: ReactionChip[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].emoji !== b[i].emoji ||
      a[i].count !== b[i].count ||
      a[i].mine !== b[i].mine
    ) {
      return false;
    }
  }
  return true;
}

function sameRollup(
  a: ThreadRollup | null | undefined,
  b: ThreadRollup | null | undefined,
): boolean {
  if (a === b) return true;
  // `null`(이 표면에는 롤업이 없다)과 `undefined`(서버의 것을 쓰라)는 다른 뜻이다.
  if (a == null || b == null) return a === b;
  return (
    a.replyCount === b.replyCount &&
    a.lastReplySeq === b.lastReplySeq &&
    a.lastReplyAtMs === b.lastReplyAtMs &&
    // 요약 줄이 그리는 나머지 값(#4878): 얼굴·안 읽은 수가 바뀌면 행이 다시 그려져야 한다. 비교자가 이것을 못 보면
    // 칩이 사라지지 않고 옛 얼굴이 남는다 — memo는 틀려도 조용하다. 그리지 않는 `participantCount`는 보지 않는다.
    a.unreadReplyCount === b.unreadReplyCount &&
    sameIds(a.participantIds, b.participantIds)
  );
}

function sameIds(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a.length !== b.length) return false;
  return a.every((id, index) => id === b[index]);
}

/**
 * 비교자가 **본** prop 의 전수 목록 — 컴파일 타임 망라성 가드 (1R M2).
 *
 * 아래 비교자는 필드를 손으로 열거한다. 빠르고 읽히지만, 그 형태에는 조용한
 * 결함이 하나 붙어 있다: `MessageRowProps` 에 열한 번째 prop 이 생겨도 비교자는
 * **컴파일된다.** 그리고 그 순간 이 행은 그 prop 이 바뀌어도 다시 그려지지 않는
 * 행이 된다 — 성능 결함이 아니라 **정확성 결함**이고, 화면에는 옛 값이 남는다.
 * memo 의 무서운 점이 그것이다. 틀려도 조용하다.
 *
 * 그래서 목록을 따로 적는다. `Record<keyof MessageRowProps, true>` 는 prop 이
 * 하나 늘면 "속성이 없습니다"로 **빌드를 멈춘다.** 그때 이 파일을 열게 되고,
 * 이 주석이 다음 질문을 준다: 그 prop 은 동일성으로 충분한가, 아니면 `chips`·
 * `rollup` 처럼 값으로 봐야 하는가.
 *
 * 그리고 목록만으로는 "인지했다"까지밖에 못 잠근다. 비교자가 실제로 그 prop 을
 * **보는지**는 `__tests__/messageRowMemo.test.tsx` 가 이 목록을 순회하며 묻는다.
 */
export const MESSAGE_ROW_COMPARED_PROPS: Record<keyof MessageRowProps, true> = {
  message: true,
  startsGroup: true,
  shape: true,
  endsGroup: true,
  sideTime: true,
  directory: true,
  chips: true,
  pinned: true,
  pausedRepeat: true,
  deletedRepeat: true,
  landed: true,
  searchMatch: true,
  searchCurrent: true,
  nowMs: true,
  onResend: true,
  actions: true,
  rollup: true,
  replyParent: true,
  replyHomeRedundant: true,
  quote: true,
  quoteRedundant: true,
  quoteAttachmentCount: true,
  unfurls: true,
  approvalGates: true,
  approvalReceipts: true,
  approvalOffline: true,
  approvalsProvided: true,
  onApprovalSettled: true,
  runEnded: true,
  runStatus: true,
  requestChip: true,
  requestCardTarget: true,
  requestRun: true,
  requestThinking: true,
  requestQuiet: true,
  registerRowNode: true,
  channelKind: true,
  channelArchived: true,
  standby: true,
  signalState: true,
  channels: true,
  resolvedOriginRefs: true,
  viewerMemberId: true,
  hidden: true,
  reveal: true,
};

/** 가린 글의 묶음은 목록이 접을 때마다 새 객체라 값으로 본다. */
function sameHiddenRun(a: HiddenRun | undefined, b: HiddenRun | undefined): boolean {
  if (a === b) return true;
  return a !== undefined && b !== undefined && a.mark === b.mark && a.open === b.open && a.last === b.last && sameIds(a.ids, b.ids);
}

/**
 * `chips`·`rollup` 과 같은 이유로 **값**으로 본다.
 *
 * 인용 미리보기는 호출부가 페이지의 `replyTo` 를 풀어 만드는 객체이므로 렌더마다
 * 새 동일성을 얻는다. 동일성으로 비교하면 이 행은 화면에 붙어 있는 동안 memo 가
 * 절대 적중하지 못하고, 그것은 goal RN-P2a 가 산 것을 조용히 되돌리는 일이다.
 * 필드는 네 개이고 전부 스칼라라, 이 비교는 행 하나를 다시 그리는 것보다
 * 압도적으로 싸다.
 */
function sameQuote(
  a: QuoteBlockModel | null | undefined,
  b: QuoteBlockModel | null | undefined,
): boolean {
  if (a === b) return true;
  // `sameRollup` 과 달리 `null` 과 `undefined` 는 여기서 같은 뜻이다 — 둘 다
  // 「이 행은 아무것도 인용하지 않는다」이고, 구별할 세 번째 상태가 없다.
  if (a == null || b == null) return a == null && b == null;
  // 갈래가 바뀐 것은 언제나 보여야 하는 변화다: 못 푼 인용이 풀리는 것도,
  // 원본이 지워지는 것도 여기로 온다.
  if (a.kind !== b.kind) return false;
  if (a.targetId !== b.targetId) return false;
  if (a.kind === 'unresolved' || b.kind === 'unresolved') return true;
  if (a.authorMemberId !== b.authorMemberId) return false;
  if (a.kind !== 'ready' || b.kind !== 'ready') return true;
  return (
    a.truncated === b.truncated &&
    a.quotesAnother === b.quotesAnother &&
    a.edited === b.edited &&
    a.lines.length === b.lines.length &&
    a.lines.every((text, index) => text === b.lines[index])
  );
}

export function sameMessageRowProps(
  a: MessageRowProps,
  b: MessageRowProps,
): boolean {
  return (
    a.message === b.message &&
    a.startsGroup === b.startsGroup &&
    samePhoneShape(a.shape, b.shape) &&
    // 넷째 글이 같은 분에 붙으면 셋째 줄의 시각이 그 줄로 옮겨 간다 — 이 값이 바뀐 행은 다시 그려져야 한다(#6187).
    a.endsGroup === b.endsGroup &&
    // 남의 글도 같은 분에 새 글이 붙으면 시각이 그 줄로 옮겨 간다(#6188).
    a.sideTime === b.sideTime &&
    a.directory === b.directory &&
    a.pausedRepeat === b.pausedRepeat &&
    // 둘 다 스칼라라 동일성 비교로 충분하다. `landed` 는 점프 한 번에 두 번
    // 바뀌고(세우기·거두기 — 거두는 길은 결정·시한·손가락 셋, #3921) 그때 붙어 있는
    // 행이 전부 비교를 한 번씩 지나는데, 다시 그려지는 것은 참이 된 행과 거짓이 된
    // 행 둘뿐이다.
    a.deletedRepeat === b.deletedRepeat &&
    // 이슈 #1112. 스칼라라 동일성으로 충분하고, 한 행의 고정 여부가 바뀔 때만
    // 그 행이 다시 그려진다 — 채널의 다른 고정은 이 행을 건드리지 않는다.
    a.pinned === b.pinned &&
    a.landed === b.landed &&
    // #5384. 문자열(없음 포함)이라 동일성으로 충분하다. 선택한 결과가 바뀔 때 그 행과 앞 행 둘만 다시 그려진다.
    a.searchMatch === b.searchMatch &&
    a.searchCurrent === b.searchCurrent &&
    a.nowMs === b.nowMs &&
    a.onResend === b.onResend &&
    a.actions === b.actions &&
    a.viewerMemberId === b.viewerMemberId &&
    sameHiddenRun(a.hidden, b.hidden) &&
    a.reveal === b.reveal &&
    a.replyParent === b.replyParent &&
    (a.replyHomeRedundant ?? false) === (b.replyHomeRedundant ?? false) &&
    sameChips(a.chips, b.chips) &&
    sameRollup(a.rollup, b.rollup) &&
    sameQuote(a.quote, b.quote) &&
    // #5357. 스칼라다. 없음과 거짓은 같은 말이다(그린다). 빠지면 질문 바로 아래로 옮겨 온 행이 인용을 든 채 서 있다.
    (a.quoteRedundant ?? false) === (b.quoteRedundant ?? false) &&
    a.quoteAttachmentCount === b.quoteAttachmentCount &&
    // #4883. 목록이 줄마다 코어 투영 배열을 그대로(없으면 같은 빈 배열을) 건네므로 동일성으로 충분하다. 한 메시지의 카드가
    // 바뀔 때(서버가 만들었다·작성자가 지웠다)만 그 줄이 다시 그려진다 — 채널의 다른 카드는 이 줄을 건드리지 않는다.
    a.unfurls === b.unfurls &&
    // 두 표는 **동일성**으로 본다(`directory` 와 같은 취급). 화면이 `useMemo`
    // 로 붙잡고 있으므로 승인이 실제로 바뀔 때만 새 표가 되고, 그때는 붙어 있는
    // 행이 전부 다시 그려진다 — 승인은 드물어 감당할 수 있는 값이고, 대안은
    // 행마다 카드를 다시 파싱하는 것(코어 규칙의 두 번째 구현)이다.
    a.approvalGates === b.approvalGates &&
    a.approvalReceipts === b.approvalReceipts &&
    a.approvalOffline === b.approvalOffline &&
    a.approvalsProvided === b.approvalsProvided &&
    a.onApprovalSettled === b.onApprovalSettled &&
    // ADR-0155. 스칼라라 동일성으로 충분하고, 한 행의 run 이 끝날 때만 그 행이
    // 다시 그려진다. 이것이 빠지면 취소 직후 붙어 있는 행은 옛 값을 든 채 서 있고
    // 「응답이 끊김」은 다음에 무언가가 그 행을 흔들 때까지 나타나지 않는다.
    a.runEnded === b.runEnded &&
    // #3824. 목록이 채널 run이 바뀔 때만 새 배열을 만들고, run이 없는 행에는 같은
    // 빈 배열을 넘기므로 동일성으로 충분하다.
    a.runStatus === b.runStatus &&
    a.requestChip === b.requestChip &&
    a.requestCardTarget === b.requestCardTarget &&
    a.requestRun === b.requestRun &&
    a.requestThinking === b.requestThinking &&
    a.requestQuiet === b.requestQuiet &&
    // #1892 R1 M-3. 목록이 한 함수를 모든 행에 나눠 주므로 동일성으로 충분하다.
    // 빠지면 필이 켜진 표면으로 옮겨 온 행이 노드를 알리지 않아 초점이 그 행에
    // 가지 못한다.
    a.registerRowNode === b.registerRowNode &&
    a.channelKind === b.channelKind &&
    a.channelArchived === b.channelArchived &&
    // #4455 r3 H3. 대기에서 드러남으로 바뀔 때 이 행이 다시 그려져야 한다 — 빠지면 서버 사본이 투명한 채 남는다.
    a.standby === b.standby &&
    // #7468 (ADR-0235 D1). 원글은 불변이고 서버 신호 상태만 바뀔 때 해당 행을 다시 그린다.
    a.signalState === b.signalState && a.channels === b.channels &&
    (a.resolvedOriginRefs !== undefined) === (b.resolvedOriginRefs !== undefined) &&
    a.resolvedOriginRefs?.get(a.message.id.toLowerCase()) === b.resolvedOriginRefs?.get(b.message.id.toLowerCase())
  );
}

/**
 * 행을 오른쪽→왼쪽 밀기 컨테이너로 감싼다 (#4869).
 *
 * 컨테이너는 행 **바깥**이다: 행의 루트 `View`(접근성 원소 하나·`registerRowNode` 가 가리키는 노드·착지 틴트의 그릇)는
 * 한 글자도 바뀌지 않고, 그 위에 항상 서 있는 층 하나가 더해질 뿐이다(조건부로 감싸면 그 순간 행이 다시 마운트된다).
 * 컨테이너는 상태가 없으므로(위치는 `Animated.Value`) 드래그 중에 행이 다시 그려지지 않는다.
 *
 * 밀 수 있는 행: 이 표면이 `onReplyInline` 을 주었고(스레드 안·계측 하네스는 주지 않는다) 대기 중인 서버 사본이 아니며
 * 시스템 줄·삭제된 메시지·승인 카드가 아니다(`canReplyBySwipe`). 아니면 컨테이너는 어떤 이동도 잡지 않는다.
 */
function MessageRowSwipeable(props: MessageRowProps): React.JSX.Element {
  const {message, actions, standby} = props;
  const onReplyInline = actions?.onReplyInline;
  const swipeable = useMemo(
    () =>
      onReplyInline !== undefined && standby !== true && canReplyBySwipe(message),
    [onReplyInline, standby, message],
  );
  const commit = useCallback(
    () => onReplyInline?.(message),
    [onReplyInline, message],
  );
  return (
    <ReplySwipeContainer enabled={swipeable} onCommit={commit}>
      <MessageRowInner {...props} />
    </ReplySwipeContainer>
  );
}

/**
 * **가릴지 정하는 문**이다(ADR-0241 D5). 가린 글은 `HiddenMessageRow`(본문 · 이름 · 첨부를 받지 않는다), 그 밖은 원래의 줄이다. 밀기 컨테이너보다
 * 바깥에 있어서, 가린 글을 밀어 이름과 말이 답글 머리에 뜨는 길도 없다. 이 줄을 빌려 쓰는 자리(대화 · 스레드 · 찾은 글 · 바로 시키기)는 저절로
 * 가려진다.
 */
function MessageRowGate(row: MessageRowProps): React.JSX.Element {
  const {message} = row;
  const verdict = useHiddenVerdict()(message.id);
  const alone = useReveal(message.id);
  if (verdict === null) return <MessageRowSwipeable {...row} hidden={undefined} reveal={undefined} />;
  const reveal = row.reveal ?? alone;
  const run = verdict === 'unknown' ? undefined : row.hidden ?? soleRun(message, reveal);
  if (run?.open !== true) return <HiddenMessageRow {...row} hidden={run} reveal={reveal} />;
  return (
    <Settle fresh={reveal.isFresh(message.id)}>
      <MessageRowSwipeable {...row} hidden={run} reveal={reveal} />
    </Settle>
  );
}

/** 가린 글 한 줄. 자리(그릇 · 여백 · 착지 틴트)는 원래의 줄과 같고, 안에는 무늬만 있다. 글에서 읽는 것은 번호뿐이다. */
export function HiddenMessageRow({message, shape, landed, standby, registerRowNode, hidden, reveal}: Pick<
  MessageRowProps,
  'shape' | 'landed' | 'standby' | 'registerRowNode' | 'hidden'
> & {message: Pick<Message, 'id'>; reveal: Reveal}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const isLead = useContext(ThreadLeadContext);
  const choice = useBubbleChoice();
  const bubble = !isLead && choice?.layout !== 'row' ? shape : undefined;
  const face = isLead || bubble?.conversation === 'dm' ? 0 : bubble ? CONV.bubbleAvatar : CONV.avatar;
  // 얼굴의 자리. 글은 그만큼 들여 선다(원래의 줄과 같다).
  const column = face === 0 ? 0 : bubble ? bubbleColumn : CONV.avatar + CONV.avatarGap;
  const paddingLeft = ROW_FACE.inner + column;
  const {id} = message;
  const nodeRef = useCallback(
    (node: View | null) => (node !== null && registerRowNode !== undefined ? registerRowNode(id, node) : undefined),
    [registerRowNode, id],
  );
  return (
    <View
      ref={nodeRef}
      style={[styles.row, !standby && styles.rowStartsGroup, standby && styles.rowStandby, landed && styles.rowLanded]}
      pointerEvents={standby ? 'none' : undefined}
      accessibilityElementsHidden={standby ? true : undefined}
      importantForAccessibility={standby ? 'no-hide-descendants' : undefined}
      testID={standby ? 'message-row-standby' : 'hidden-row'}>
      <LandedTintFade landed={landed === true} />
      <View style={[styles.rowInner, {paddingLeft}]} testID="hidden-row-inner">
        <View>
          {face ? (
            <View style={[styles.hiddenFace, {left: -column, bottom: stackDrop(hidden?.ids.length ?? 1)}]}>
              <HiddenFace size={face} flagged={hidden !== undefined} />
            </View>
          ) : null}
          <HiddenBubble messageId={id} run={hidden} tail={bubble !== undefined} reveal={reveal} />
        </View>
      </View>
    </View>
  );
}

export const MessageRow = React.memo(MessageRowGate, sameMessageRowProps);
// `React.memo` 는 이름을 지우므로 다시 붙인다 — 리액트 개발자 도구와 테스트
// 실패 메시지가 「Memo」 대신 이 이름을 말하게 하려고.
MessageRow.displayName = 'MessageRow';

/**
 * The whole row as one sentence, because the row is one accessibility element.
 *
 * Exported for the test that counts what VoiceOver would say — a label assembled
 * inline is a label nobody checks.
 */
/**
 * 행이 눌려 있는 동안의 채움.
 *
 * 이름을 붙여 내보내는 이유는 **측정 하네스가 이 값을 읽어 눌린 행을 세우기
 * 때문**이다(design-review M-2 는 「도출 — 눌린 상태 캡처 없음」으로 남았다).
 * 시뮬레이터는 손가락을 대고 있을 수 없으므로 그 상태는 찍히지 않는데, 하네스가
 * 색을 **베껴 적으면** 그 사진은 증거가 아니게 된다. 같은 심볼을 들면 이 값이
 * 바뀌는 순간 사진도 함께 틀린 것이 된다.
 *
 * 값은 **강조색 10%**(Buzz `highlightColor: primary 10%`, #4300)이고, 그 면이 바닥에서 안
 * 보이는 테마만 `surface` 로 물러난다(`rowFace.ts` `pressFace`). 예전 값(`surface`)은 코드
 * 상자의 채움과 같아 눌리는 동안 상자의 고도가 사라졌다(M-2, 1.000:1) — 틴트는 그 일치를
 * 깬다. 알파 hex 라 아래 바닥이 비치므로 상자 채움과 같은 값이 될 일이 없다.
 */
export function rowPressedBackground(color: Palette): string {
  return pressFace(color).color;
}

export function rowAccessibilityLabel({
  formatMessage,
  message,
  authorLabel,
  authorIsAgent = false,
  authorOwner = null,
  chips,
  tail,
  deleted,
  tombstoneText,
  replyTo,
  quoted,
  signalOrigin,
  origin,
}: {
  /** 첨부 한 줄(`attachmentMetaLine`)을 지금 언어로 말하는 서비스(#6058). */
  formatMessage: LocaleService['formatMessage'];
  message: Message;
  authorLabel: string;
  /**
   * 작성자가 에이전트인가. 이름 옆 「에이전트」 배지는 눈에서 뺐다(#4065) —
   * 에이전트임은 눈에는 이름 색·아바타가 나르고, 귀에는 이 낱말이 나른다.
   * 행이 한 접근성 원소라 배지 글자는 어차피 읽히지 않았으므로, 낭독의 정본은
   * 이 라벨 한 곳이다.
   */
  authorIsAgent?: boolean;
  /** 개인 비서 에이전트를 관리하는 사람 이름(#8126). 눈의 「· 이름 님이 관리」와 같이 낭독한다. */
  authorOwner?: string | null;
  chips: ReactionChip[];
  tail: string[];
  deleted: boolean;
  /**
   * 묘비가 화면에서 말하는 그 문장. 접혀 있으면 「삭제된 메시지 3개」다.
   *
   * 눈이 읽는 것과 로터가 듣는 것이 갈리면 안 된다: 접기는 **몇 개가 지워졌는지**를
   * 나르는 장치이고, 그 수를 화면에만 주면 눈으로 못 읽는 사람에게는 세 줄이
   * 조용히 한 줄이 된 것이 된다. 기본값은 낱말 그대로라 호출부가 안 넘기면
   * 예전과 같다.
   */
  tombstoneText?: string;
  /**
   * What the 답글 marker says, when the row is drawing one. It comes FIRST,
   * before the body, for the same reason it is drawn above the body: a reader
   * who hears the answer before the question has to go back for the context.
   */
  replyTo?: string | null;
  /**
   * What the 인용 block says, when the row is drawing one. Between the 답글
   * marker and the body, in the same order the eye reads them — and the block
   * does NOT get its own accessibility element, because the row is one element
   * (the count this client cut from 6 to 1 on the web side).
   */
  quoted?: string | null;
  /** External/test signal provenance badges spoken BEFORE the summary body. */
  signalOrigin?: readonly string[];
  origin?: string | null;
}): string {
  const photos = !deleted && message.attachments?.every(showsInlinePreview) && message.attachments.length > 1;
  const parts = [
    authorIsAgent ? formatMessage('chat.row.agentAuthor', { author:authorLabel}) : authorLabel,
    authorOwner ? formatMessage('chat.row.owner', {name: authorOwner}) : '',
    timeLabel(message.createdAtMs),
    ...(signalOrigin ?? []),
    origin ?? '',
    replyTo ?? '',
    quoted ?? '',
    deleted ? tombstoneText ?? formatMessage('chat.row.deleted') : (message.body ?? '').trim(),
    photos && message.attachments
      ? attachmentPreviewLine(formatMessage, message.attachments) : '',
    ...(!deleted && !photos
      ? (message.attachments ?? []).map(
          attachment =>
            formatMessage('chat.row.attachment', {
            name:attachment.name,
            meta:attachmentMetaLine(formatMessage, attachment)}),
        )
      : []),
    ...tail,
    ...chips.map(
      chip => formatMessage(chip.mine ? 'chat.row.reactionMine' : 'chat.row.reaction', {emoji:chip.emoji,count:chip.count,
      }),
    ),
  ];
  return parts.filter(part => part !== '').join(', ');
}

// =============================================================================
// 답이 나타날 자리 (#999)
//
// 에이전트가 응답을 생성 중일 때 대화 타임라인 끝에서 작업 상태를 즉시 인지할 수 있어야 한다.
//
// 배선은 #994 에 이미 있었다. 없던 것은 인지다 — 짧은 턴은 수 초 만에 끝나고,
// 활동 줄도 배지도 시선 밖이다. 멘션을 막 친 사람의 눈이 가 있는 곳은 대화의
// 맨 아래, 자기가 쓴 줄 다음 칸이다. 그래서 「작업 중」을 거기서 말한다.
//
// ## 메시지처럼 생겼지만 메시지가 아니다
//
// 이름줄은 진짜 행과 같은 모양이다(에이전트 색, 책임자) — 그것이
// 이 칸이 **누구의 답을 기다리는 자리**인지 말하는 방법이기 때문이다. 대신 본문
// 자리는 비어 있고, 그 비어 있음을 한 낱말로 적는다. 시각도, 반응도, 길게 누르기도
// 없다: 아직 아무것도 일어나지 않았으므로 할 수 있는 일도 없다.
//
// ## 시계도 헤드라인도 없다 — 그리고 그것은 절약이 아니라 계약이다
//
// 둘 다 초 단위로 바뀐다. 이 행에 실으면 그 박자로 `items` 가 새로 만들어지고
// 목록 전체가 다시 그려진다 — goal RN-P2a(#997)가 방금 산 것이 정확히 그것이다.
// 둘은 컴포저 바로 위 활동 줄에 이미 있고, 거기가 그 둘이 있어야 할 자리다.
// `__tests__/conversationRenders.test.tsx` 가 이 계약을 숫자로 지킨다.
// =============================================================================

export function WorkingRow({
  memberId,
  directory,
  body,
}: {
  memberId: string;
  directory: Directory;
  /** 에이전트와 1:1의 줄이 스스로 하는 말(#8126). 이름표와 누르는 일은 감싼 `TalkWorkingRow` 가 든다. */
  body?: React.ReactNode;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const parts = memberNameParts(
    directory,
    memberId,
    formatMessage(missingMemberLabelKey(directory)),
  );
  const member = memberFor(directory, memberId);
  const owner = member ? agentOwnerName(member, directory) : null;
  return (
    <View
      // 한 행 = 한 접근성 원소, 메시지 행과 같은 규칙. 문장 하나로 읽힌다.
      accessible={body === undefined}
      accessibilityLabel={[
        formatMessage('chat.working.spoken', {name: parts.name}),
        owner ? formatMessage('chat.row.owner', {name: owner}) : '',
      ]
        .filter(Boolean)
        .join(', ')}
      style={[styles.row, styles.rowStartsGroup]}
      testID={body === undefined ? `working-row-${memberId}` : undefined}>
      <View style={[styles.rowInner, styles.rowAvatarReserve]}>
        <View style={styles.rowAvatar}>
          <Avatar directory={directory} memberId={memberId} size={CONV.avatar} ground="muted" />
        </View>
        <View style={styles.authorRow}>
          <Text
            style={[styles.authorName, styles.authorNameAgent]}
            numberOfLines={1}>
            {parts.name}
          </Text>
          {owner ? (
            <Text style={styles.authorMeta} numberOfLines={1}>
              {formatMessage('timeline.message.managedBy', {name: owner})}
            </Text>
          ) : null}
        </View>
        {/* 코어의 낱말 그대로다. 「작업 중」은 열린 턴 하나를 뜻하고, 승인 대기는
            애초에 이 행을 얻지 못한다(`turnPlaceholderKey`). */}
        {body ?? <Text style={styles.workingBody}>{formatMessage('chat.working.body')}</Text>}
      </View>
    </View>
  );
}

// 첨부는 본문 여백이 없다. 좁은 폭에서도 옆 단추가 사진을 덮거나 아래로 떨어지지 않게 두 사본의 상한을 맞춘다.
function attachmentMaxWidth(width: number, mineMax: number): number {
  return Math.min(mineMax, width - 2 * ROW_FACE.outer - ROW_FACE.inner - SEND_ACTIONS_ROOM);
}

/**
 * A local echo: on screen the instant it is sent, with no seq and no clock.
 *
 * ## 이 행만 화면 가장자리에 붙어 있었다 (감사 M-12 / #1093 관찰)
 *
 * 확정된 행의 좌우 여백은 `styles.rowInner` 가 지고, 바깥 `styles.row` 는 비어
 * 있다(`row: {}` — 여백을 안쪽 `Pressable` 에 둔 이유는 눌림 채움이 행 전체를
 * 덮게 하려는 것이었다). 이 행은 누를 것이 없어서 그 `Pressable` 도 없었고, 그
 * 결과 **자식들이 빈 그릇에 직결**돼 좌우 여백이 0 이 됐다.
 *
 * 보이는 결과: 내가 방금 보낸 메시지만 왼쪽으로 튀어나왔다가, 서버 사본이 이 행을
 * 대체하는 순간 제자리를 찾는다. 이 행이 존재하는 이유가 「서버 사본이 도착해도
 * 글이 다시 흐르지 않게 한다」인데(아래 `quote` 주석·`MessageBody` 의 같은 규율),
 * 정작 행 자신이 가장 큰 흐름을 만들고 있었다.
 *
 * `WorkingRow` 가 이미 답을 들고 있다: 누를 것이 없는 행도 **여백은 진다**. 같은
 * `rowInner` 를 쓰되 `rowTimeReserve` 는 안 쓴다 — 이 행에는 시각이 없고, 없는
 * 것을 위해 자리를 비우면 그것은 예약이 아니라 그냥 여백이다.
 *
 * ## 정상 전송에는 아무것도 깜빡이지 않는다 (#4455)
 *
 * 이 행은 실패가 아니면 언제나 「전송 중」 줄을 그렸고 본문을 흐리게(`muted`) 그렸다. 정상 전송은
 * 수백 ms 안에 서버 사본으로 바뀌므로 그 줄은 잠깐 서고 사라지는 글자였고, 사라질 때 행이 14.7pt
 * 줄었으며(#4331 Maestro 실측 content 1509→1494.3) 본문은 불투명도 0.6(말풍선)·0.7(첨부)에서
 * 1.0 으로 한 번 튀었다. 키가 `p-<clientMsgId>` → `m-<seq>` 로 달라 교체는 언제나 **다른 컴포넌트의
 * 새 마운트**이므로, 두 행은 **같은 모양으로 서야** 이어진다.
 *
 *   - 정상 전송: 서버 사본과 같은 해부·같은 색. 글자 한 줄도 더하지 않는다.
 *   - 오래 걸리는 전송(`SEND_SLOW_MS` 이상): 작은 시계 하나만. 흐름에 자리를 차지하지 않는다 —
 *     머리 행은 시각 바로 오른쪽(이름 줄 끝)에, 이어지는 행은 아바타 칸에 절대 배치로 앉는다.
 *   - 실패: 흐린 본문 + 짧은 「전송 실패」 + 아이콘 둘(#5210): 새로고침(다시 보내기, 같은 멱등키 재전송)과
 *     빨간 X(지우기, 이 기기의 대기분만 — 코어 `discardPending`, 서버 호출 없음). 웹 `PendingRow` 와 같은 문법이다.
 *   - 글 없이 사진·파일만 보낸 메시지(#4294)는 서버 사본이 본문 칸을 접으므로(`hasRenderableBody`)
 *     메아리도 접는다. 빈 말풍선이 서 있다가 교체 때 사라지면 그것이 곧 높이 변화다.
 *   - **머리 행은 기기 시계의 보낸 시각을 그린다**(planner 결정 — #1083 「지어내지 않는다」를 메아리
 *     머리 행에 한해 뒤집음. 근거·위험은 `Author` 의 `time`). 서버 사본이 오면 서버 시각으로 바뀌고,
 *     같은 분이면 글자 변화 0 이다. 이어지는 행에는 시각이 없다(서버 사본도 같다).
 */
export function PendingRow({
  pending,
  marked,
  settling = false,
  startsGroup,
  shape,
  endsGroup = true,
  directory,
  quote,
  quoteAttachmentCount,
  replyHome,
  onResend,
  onDiscard,
  failureKind = null,
  failure = null,
  onPencil,
  pencilBlocked = false,
  onDiscardWaiting,
  arrivalSurface = ARRIVAL_SURFACE_CHANNEL,
  serverOffsetMs = 0,
}: {
  pending: PendingMessage;
  marked?: Set<string>;
  settling?: boolean;
  startsGroup: boolean;
  shape?: PhoneShape;
  /** 묶음의 마지막 줄인가(#6187) — 서버 사본(`MessageRow` 의 같은 이름)과 같은 규칙으로 이 줄에만 시각이 선다. */
  endsGroup?: boolean;
  directory: Directory;
  /**
   * 이 메아리를 그리는 `Timeline` 의 표면(`sendArrival.ts`). 오름이 도는 동안 확정본 자리를 지키는 보류가 **같은 표면의 목록에서만**
   * 읽히도록 장부에 함께 적는다(#4455 design-review r2 M4). 채널 목록은 기본값이다.
   */
  arrivalSurface?: string;
  /**
   * 이 전송이 인용을 걸고 나갔다면 그 블록 (ADR-0148).
   *
   * 메아리가 자기 인용을 **먼저** 그려야 한다. 없으면 낙관적 행에는 인용이 없다가
   * seq 가 도착하는 순간 블록이 자라나고, 읽던 사람 눈 밑에서 본문이 밀린다 —
   * 이 파일이 `bodyPending` 에서 이미 한 번 고른 규율이다(서버 사본이 이 행을
   * 대체할 때 글이 다시 흐르면 안 된다).
   */
  quote?: QuoteBlockModel | null;
  quoteAttachmentCount?: number;
  /**
   * 이 전송이 스레드 답글이면 그 스레드(#4888): 대화에 서는 답글의 에코 — 보내지 못해 실패를 여기서 알려야
   * 하는 것(밀어서 보낸 답글) — 가 확정본과 같은 「↳ ○○님 스레드에 답글」 줄을 먼저 그린다. 없으면(`undefined`) 채널 글이다. 루트를 못 불러왔으면 `root` 가 `null`이다.
   */
  replyHome?: {rootId: string; root: Message | null};
  onResend?: (clientMsgId: string) => void;
  /** 보내지 못한 이 행을 이 기기에서 지운다(#5210). 없으면 X 를 그리지 않는다. */
  onDiscard?: (clientMsgId: string) => void;
  /**
   * 못 보낸 이유의 종류(#5222, 코어 `sendFailureKind`): 오프라인 · 서버에 닿지 못함 · 서버가 거절. 그 종류의 완결된 문장을 말한다. 종류를 모르면
   * (`null`) 지금까지처럼 「전송 실패」만 말한다. 상태 코드·서버 원문은 어디에도 없다.
   */
  failureKind?: SendFailureKind | null;
  /**
   * 실패한 글의 사실(#6838, 줄의 기록 — `sendLineFailure`): 이유 여덟 가운데 하나와 거절 판정. 말풍선 배치에서 이유 문장은 이것을 먼저 읽고(없으면
   * `failureKind`), 거절된 글(`rejected`)은 다시 보내기 자리에 연필이 선다(`onPencil` 을 줄 때).
   */
  failure?: SendFailure | null;
  /** 거절된 글을 입력창으로 돌린다(#6838 「입력창으로」). 입력창이 받으면 줄은 지워진다. */
  onPencil?: (clientMsgId: string) => void;
  /** 입력창에 쓰던 글이 있어 연필이 흐리게 막혔다(덮지 않는다). */
  pencilBlocked?: boolean;
  /** 10초가 지난 기다리는 글을 지운다(#6838, 길게 누르면 뜨는 메뉴). 요청이 날아가 있는 동안은 메뉴의 지우기가 막힌다. */
  onDiscardWaiting?: (clientMsgId: string) => void;
  /**
   * #5624 — 서버 시계와 이 기기 시계의 차이(ms). 시각 글자에 더해 확정본(서버 시각)과 같은 시계를 말하게 한다. 묶음 판정과 같은 값이다.
   */
  serverOffsetMs?: number;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const failed = pending.status === 'failed';
  const shownAtMs = echoAtMs(pending, serverOffsetMs);
  // 인용 머리의 재료(#5381 Q4). 점프는 주지 않는다: 아직 보내지지도 않은 글에서 원본으로 떠나는 길은, 돌아왔을 때 그 글이 어디 있는지 아무도
  // 보장하지 못한다(웹 `PendingRow` 와 같은 규칙).
  const echoQuoteHead: QuoteHeadSpec | undefined = quote
    ? {block: quote, directory, attachmentCount: quoteAttachmentCount}
    : undefined;

  // 오래 걸리는 전송만 시계 하나로 알린다(#4455). 시작 시각은 보낸 시각이다(`sendSlow.ts`). 줄 보기 배치는 이 시계 그대로다(#6838 범위 밖).
  const slow = useSlowSend(pending.createdAtMs, pending.status);
  // 메아리는 언제나 내 글이다 — 말풍선 배치면 오른쪽(#6187), 줄 보기 배치면 예전 그대로 왼쪽.
  const sideMine = useBubbleChoice()?.layout !== 'row';
  const {width: windowWidth, fontScale} = useWindowDimensions();
  // 말풍선 배치의 보내기 표시(#6838, 시안 3판 P-1 ~ P-9): 1.5초 시계 · 10초 점(코어가 「다시 보내는 중」이라 한 글만) · 오프라인 시계만.
  const {mark: currentMark, discard: waitingDiscard} = useSendMark(pending);
  const reduceMotion = useReduceMotion();
  const {shown: sendMark, leaving, finish, tone} = useSendTransition(currentMark, failed, settling, reduceMotion || !sideMine);
  const showFailure = failed && !leaving;
  useLayoutEffect(() => {
    if (!marked || !sideMine || reduceMotion || currentMark === 'none' || settling) return undefined;
    const id = pending.clientMsgId;
    marked.add(id);
    return () => { marked.delete(id); };
  }, [marked, sideMine, reduceMotion, currentMark, settling, pending.clientMsgId]);
  // 마지막 글줄의 가운데(말풍선 아래 끝에서) — 실패 아이콘과 시각 없는 줄의 시계가 선다. 큰 글씨에서는 줄 높이가 배율만큼 커진다.
  const lineCenter = lastLineCenterFromBottom(CONV.bubblePadY, line.body, fontScale);
  // 폭 320의 가장 긴 말풍선: 실패 아이콘이 말풍선 아래로 내려간다(옆 칸이 재서 알린다).
  const [failBelow, setFailBelow] = useState(false);
  // 이유는 눌러 펼친다(옅은 말풍선을 누르면 한 줄). 펼친 동안만 줄이 그 한 줄만큼 는다.
  const [reasonOpen, setReasonOpen] = useState(false);

  // 등장 (#4383 → #4455): 입력창 밑에서 올라와 자리에 앉는다 — **이 메아리가 마운트되는 한 번**,
  // 그리고 **보낸 지 자격 창 안에 그려졌을 때만**. 서버 사본(`MessageRow`)이 대체할 때는 움직이지
  // 않고, 가상화로 다시 마운트돼도 장부가 막는다. 「동작 줄이기」·이미 실패한 행은 처음부터 자리에
  // 선다. 햅틱은 더하지 않는다(보내기 햅틱은 컴포저의 것이다).
  //
  // 시작 거리는 **자기 높이의 배수**다. 높이는 첫 레이아웃 이벤트에서 알므로(`onArriveLayout`) 그
  // 전 한두 프레임은 가정 높이(`SEND_ARRIVE_UNMEASURED_HEIGHT`)로 목록 가장자리 밑에 숨어 있다.
  // 움직이는 것은 transform 하나다 — 높이·여백·불투명도는 건드리지 않는다(바닥 추적의 측정 대상이고,
  // 목록이 가장자리에서 행을 자르므로 페이드가 필요 없다).
  const reduceMotionRef = useContext(ReduceMotionRefContext);
  const [arrival] = useState(() => {
    if (
      pending.status === 'failed' ||
      reduceMotionRef?.current === true ||
      hasArrived(pending.clientMsgId) ||
      !withinArrivalWindow(pending.createdAtMs)
    ) {
      return null;
    }
    // 내 글 줄에는 얼굴 · 이름 줄이 없어(#6187) 시작 거리는 언제나 높이의 1.5배다. 머리 배수(2.5)는 줄 보기 배치의 머리 행에만 남는다.
    const factor = startsGroup && !sideMine ? SEND_ARRIVE_RISE_FACTOR_HEAD : SEND_ARRIVE_RISE_FACTOR;
    // 1 → 0. 남은 오름의 비율이고, 곱하는 쪽(`offset`)이 자리보다 아래인 거리(pt)다.
    const remaining = new Animated.Value(1);
    const offset = new Animated.Value(factor * SEND_ARRIVE_UNMEASURED_HEIGHT);
    const pop = sideMine && bodyHasBubble(pending.body) ? new Animated.Value(0) : undefined;
    const scale = pop?.interpolate({inputRange: [0, 1], outputRange: [SEND_BUBBLE_START_SCALE, 1]});
    return {pop, scale, factor, remaining, offset, translateY: Animated.multiply(remaining, offset)};
  });
  const [popped, setPopped] = useState(false);
  // 마운트 때의 모습. 확정본이 등장 도중에 와도 이 메아리를 자리에 두려고 장부에 적는 사본이다(아래 효과).
  const [mounted] = useState(() => ({pending, startsGroup, surface: arrivalSurface}));
  useLayoutEffect(() => {
    markArrived(pending.clientMsgId);
    if (arrival === null) return undefined;
    // 오름이 도는 동안은 확정본이 와도 이 메아리를 그 자리에 둔다 — 키가 갈려 transform 이 한 번에 사라지는 것을
    // 막는다(`sendArrival.ts`, design-review r1 H1). 오름이 없는 행(동작 줄이기·자격 창 밖·실패)은 적지 않는다.
    holdArrival(mounted.pending, mounted.startsGroup, undefined, mounted.surface);
    const run = Animated.timing(arrival.remaining, {
      toValue: 0,
      duration: SEND_ARRIVE_MS,
      easing: SEND_ARRIVE_EASE,
      useNativeDriver: true,
    });
    const pop = arrival.pop && Animated.spring(arrival.pop, {
      ...REACTION_SPRING, ...REACTION_SPRING_REST, toValue: 1, useNativeDriver: true,
    });
    run.start();
    pop?.start(({finished}) => { if (finished) setPopped(true); });
    return () => { run.stop(); pop?.stop(); };
  }, [arrival, mounted, pending.clientMsgId]);
  const onArriveLayout = useCallback(
    (event: LayoutChangeEvent) => {
      arrival?.offset.setValue(arrival.factor * event.nativeEvent.layout.height);
    },
    [arrival],
  );

  // VoiceOver (planner 결정 3): 정상 전송에는 낭독이 없다(곧 서버 사본으로 교체된다). 기준 시간을
  // 넘긴 전송에서만 이 시계가 「전송 중」으로 읽힌다. 실패는 기존 줄(「전송 실패」·「다시 보내기」)이다.
  const slowMark = slow && !sideMine ? (
    <Image
      accessible
      accessibilityLabel={formatMessage('chat.pending.sending')}
      source={CONV_ICONS.clock}
      style={[styles.slowMark, startsGroup && !sideMine && styles.slowMarkInline]}
      testID="pending-slow"
    />
  ) : null;
  // 내 글의 칸(#6187): 서버 사본과 같은 자리에 같은 시각 — 바뀌는 순간 말풍선도 시각도 움직이지 않는다. 시계는 시각 앞에 선다.
  // 실패한 글은 칸이 없다(시안 6 B3 — 옅은 말풍선 아래 오른쪽 줄이 그 자리를 말한다).
  const shownTime = Number.isFinite(shownAtMs) ? timeLabel(shownAtMs) : undefined;
  const echoAuthor = memberNameParts(
    directory,
    pending.authorMemberId,
    formatMessage(missingMemberLabelKey(directory)),
  ).name;
  const timeShown = endsGroup && shownTime !== undefined;
  // 내 글의 시계 · 점(#6838). 시각이 있는 줄은 시각 왼쪽 6, 시각이 없는 줄은 다시 보내기 아이콘이 설 바로 그 자리.
  const sideMark = (holdTime: boolean) =>
    sideMine && sendMark !== 'none' ? (
      <SendPendingMark
        leave={leaving ? finish : undefined}
        mark={sendMark}
        reduceMotion={reduceMotion}
        float={timeShown || holdTime ? undefined : lineCenter}
      />
    ) : null;
  const echoSideMeta = (holdTime: boolean): React.JSX.Element => (
    <BubbleSideMeta
      side="start"
      time={endsGroup ? shownTime : undefined}
      // 덩어리 아래 한 줄(코드 블록 · 큰 이모티콘으로 끝나는 글)에는 기댈 글줄이 없어 시계를 띄우지 않고 그 줄에 세운다.
      mark={sideMark(holdTime) ?? undefined}
      // 메아리 줄은 낭독 원소로 합치지 않는다 — 이름 줄이 없으니 시각 글자가 글쓴이 · 시각을 말한다.
      spoken={endsGroup && shownTime !== undefined ? `${echoAuthor}, ${shownTime}` : undefined}
      holdTime={holdTime}
    />
  );
  // 실패한 글(#6838, 시안 3판 P-6 · P-7): 시각 · 시계가 있던 칸에 아이콘 둘(다시 보내기 — 거절된 글은 연필 — 가 말풍선 쪽, 지우기가 바깥쪽).
  const rejectedPencil = failure?.rejected === true && onPencil !== undefined;
  const threadFilled = useDraftFilled(
    rejectedPencil && replyHome ? threadDraftKey(replyHome.root?.id ?? replyHome.rootId) : undefined,
  );
  const rootAuthor = replyHome?.root?.authorMemberId;
  const rootName = rootAuthor && !uuidEq(rootAuthor, pending.authorMemberId)
    ? memberNameParts(directory, rootAuthor, '').name
    : '';
  const failActions = {
    onResend: onResend !== undefined && !rejectedPencil ? () => onResend(pending.clientMsgId) : undefined,
    onPencil: rejectedPencil ? () => onPencil(pending.clientMsgId) : undefined,
    pencilLabel: !rejectedPencil || !replyHome
      ? undefined
      : rootName
      ? formatMessage('timeline.send.toThreadComposerNamed', {name: rootName})
      : formatMessage('timeline.send.toThreadComposer'),
    pencilBlocked: replyHome ? threadFilled : pencilBlocked,
    onDiscard: onDiscard ? () => onDiscard(pending.clientMsgId) : undefined,
    reduceMotion,
  };
  const failSide =
    sideMine && showFailure ? (
      <SendFailSide
        {...failActions}
        center={lineCenter}
        bubblePadX={CONV.bubblePadX}
        onPlacement={placement => setFailBelow(placement.below)}
      />
    ) : null;
  const failBelowNode = sideMine && showFailure ? <SendFailBelow {...failActions} /> : null;
  const reasonText =
    failure?.reason != null
      ? formatMessage(SEND_REASON_KEYS[failure.reason])
      : failureKind === null
      ? formatMessage('timeline.send.failed')
      : formatMessage(sendFailureReasonKey(failureKind));
  // 실패로 바뀌는 그때 이유 한 줄을 한 번 읽는다(처음부터 실패로 선 줄 · 되살린 줄은 읽지 않는다).
  const wasFailed = useRef(failed);
  useEffect(() => {
    if (failed && !wasFailed.current && sideMine) AccessibilityInfo.announceForAccessibility(reasonText);
    wasFailed.current = failed;
  }, [failed, sideMine, reasonText]);
  // 10초가 지난 기다리는 글: 길게 누르면 지우기 메뉴(요청이 날아가 있는 동안은 막힌다 — 같은 열쇠의 요청을 서버가 받았을 수 있다).
  const openWaitingMenu =
    sideMine && !failed && !settling && waitingDiscard.offered && onDiscardWaiting !== undefined
      ? () =>
          ActionSheetIOS.showActionSheetWithOptions(
            {
              options: [formatMessage('timeline.send.discard'), formatMessage('timeline.send.cancel')],
              destructiveButtonIndex: 0,
              cancelButtonIndex: 1,
              ...(waitingDiscard.enabled ? {} : {disabledButtonIndices: [0]}),
            },
            index => {
              if (index === 0 && waitingDiscard.enabled) onDiscardWaiting(pending.clientMsgId);
            },
          )
      : undefined;
  const sideMeta =
    sideMine && !showFailure && (timeShown || sendMark !== 'none') ? echoSideMeta(false) : failSide;
  // 덩어리 아래 한 줄로 서는 칸은 시각을 내려놓아도 줄 높이를 지킨다(#6187 코드 High 5 — 서버 사본과 같은 규칙). 실패한 글은 시각을 내려놓은
  // 같은 줄 위에 아이콘 둘을 겹쳐 세운다(#6898 — 시계 → 점 → 실패 → 확정본 높이 변화 0).
  const sideMetaHeld = sideMine
    ? showFailure
      ? <SendFailOver {...failActions} line={<BubbleSideMeta side="start" holdTime />} />
      : echoSideMeta(true)
    : null;
  // 내 글에 딸린 것(#6365): 서버 사본(`MessageRow`)과 같은 함수 · 같은 값으로 시각 칸의 덩어리를 고른다 — 보내는 중인 글이 서버 사본으로 바뀔 때 아무것도 옮겨 가지 않는다.
  // 메아리에는 링크 카드가 없다(카드는 서버가 읽은 뒤 온다).
  const mineMax = windowWidth * CONV.mineMaxRatio;
  const mineBleed = CONV.avatar + CONV.avatarGap;
  const echoHasBody = hasRenderableBody(pending.body);
  const echoHasAttachments = (pending.attachments?.length ?? 0) > 0;
  const join = joinBody(sideMine ? shape : undefined, echoHasAttachments && echoHasBody && bodyHasBubble(pending.body));
  const mineHost = !sideMine
    ? null
    : mineTimeHost({
        deleted: false,
        unfurl: false,
        attachments: echoHasAttachments,
        bubbleBody: echoHasBody && bodyHasBubble(pending.body),
        quoteRow: echoQuoteHead !== undefined && !echoHasBody,
      });
  const mineInBody = mineHost === null || mineHost === 'body';
  const bodyEdge: BubbleEdge | undefined = sideMine
    ? {
        maxWidth: mineMax,
        beside: mineInBody ? sideMeta : null,
        below: mineInBody ? sideMetaHeld : null,
        bleed: mineBleed,
        sendTone: tone,
        onPress: failed ? () => setReasonOpen(open => !open) : undefined,
        onLongPress: openWaitingMenu,
        pressHint: failed ? formatMessage('timeline.send.showReason') : undefined,
        expanded: failed ? reasonOpen : undefined,
        // 실패한 메아리는 칸이 없다(시안 6 B3) — 글쓴이 · 시각은 옅은 말풍선이 본문과 함께 말한다(#6187 코드 High 3). 재시도 단추는 따로 읽힌다.
        label:
          failed
            ? [echoAuthor, ...(shownTime !== undefined ? [shownTime] : []), pending.body].join(', ')
            : undefined,
      }
    : undefined;

  return (
    <Animated.View
      style={[
        styles.row,
        startsShape(startsGroup, shape) && styles.rowStartsGroup,
        arrival !== null && {transform: [{translateY: arrival.translateY}]},
      ]}
      onLayout={arrival !== null ? onArriveLayout : undefined}
      testID="pending-row">
      {/* 시각 칸은 안 쓰고(이 행에는 시각이 없다) **아바타 칸은 쓴다** — 이
          행의 존재 이유가 「서버 사본이 대체할 때 글이 다시 흐르지 않게」이고,
          왼쪽 들여쓰기가 다르면 그 흐름이 정확히 여기서 일어난다 (감사 M-12 가
          좌우 여백에 대해 잡은 것과 같은 결함이다). */}
      <View style={[styles.rowInner, joinedPadding(shape), styles.rowAvatarReserve]}>
        {startsGroup && !sideMine ? (
          <View style={styles.rowAvatar}>
            <Avatar directory={directory} memberId={pending.authorMemberId} size={CONV.avatar} ground="muted" />
          </View>
        ) : null}
        {startsGroup && !sideMine ? (
          <Author
            directory={directory}
            memberId={pending.authorMemberId}
            // 기기 시계의 보낸 시각(`Author` 의 `time` 설명). 서버 사본이 오기 전에도 시각 글자가 서 있어서
            // 교체 때 글자가 새로 생기지 않는다. 시각을 알 수 없으면(유한한 수가 아니면) 지어내지 않는다.
            time={Number.isFinite(shownAtMs) ? timeLabel(shownAtMs) : undefined}
            pendingMark={slowMark}
          />
        ) : null}
        {replyHome ? (
          <ReplyHomeLine
            rootId={replyHome.rootId}
            root={replyHome.root}
            directory={directory}
            myMemberId={pending.authorMemberId}
            end={sideMine}
          />
        ) : null}
        {/* 인용 머리(#5381 Q4): 확정된 행과 같은 말풍선 안 윗칸이다 — 아래 `MessageBody` 가 그린다. 보낼 본문이 없는 메아리(사진만 보낸 답장)만 여기서
            머리를 자기 말풍선으로 세운다. 에코가 머리를 안 그렸다가 서버 사본이 오는 순간 모양이 바뀌면 글이 움직인다. */}
        {echoQuoteHead && !hasRenderableBody(pending.body) ? (
          <Capped
            maxWidth={sideMine ? mineMax : undefined}
            side="start"
            bleed={mineBleed}
            trailing={mineHost === 'quote' ? sideMeta : null}>
            <QuoteHeadBubble corners={shape?.corners} quoteHead={echoQuoteHead} bubble="mine" muted={failed} />
          </Capped>
        ) : null}
        {/* Same anatomy as a confirmed row: the text must not re-flow when the
            server's copy replaces this one — which is exactly why the echo goes
            through the SAME renderer. Before this, a pending row printed
            markdown raw and then rearranged itself the instant its seq landed.
            Same COLOUR too (#4455): only a FAILED echo is dimmed, because a
            dimmed body that brightens on every successful send is a flash.
            And the same body slot: the server's copy folds it away when there is
            nothing to read (`hasRenderableBody`, a photo-only send #4294). */}
        {hasRenderableBody(pending.body) ? (
          <MessageBody
            corners={join?.body ?? shape?.corners}
            sendScale={popped ? undefined : arrival?.scale}
            body={pending.body}
            directory={directory}
            muted={failed}
            // 말풍선이 단추가 된 줄(실패한 글의 이유 펼치기 · 기다리는 글의 메뉴, #6838)은 글자 고르기와 길게 누르기를 다투지 않는다.
            selectable={!(sideMine && (failed || openWaitingMenu !== undefined))}
            selfMemberId={pending.authorMemberId}
            // 낙관적 메아리는 언제나 내 글이다 — 서버 사본이 대체할 때 모양이 안 바뀌어야 한다.
            bubble="mine"
            quoteHead={echoQuoteHead}
            edge={bodyEdge}
          />
        ) : null}
        {pending.attachments && pending.attachments.length > 0 ? (
          <AttachmentList
            channelId={pending.channelId}
            join={join}
            shape={sideMine && (!echoHasBody || join) ? shape : undefined}
            attachments={pending.attachments}
            muted={failed}
            renderContent={!echoHasBody && bodyEdge?.onPress ? content => (
              <BubblePress edge={bodyEdge} label={pending.attachments?.map(file => file.name).join(', ')}>
                <View pointerEvents="none">{content}</View>
              </BubblePress>
            ) : undefined}
            // 메아리는 언제나 내 글이다 — 서버 사본이 대체해도 뷰어 위쪽 띠가 바뀌지 않는다(#4297).
            senderName={
              memberNameParts(
                directory,
                pending.authorMemberId,
                formatMessage(missingMemberLabelKey(directory)),
              ).name
            }
            sentAtMs={pending.createdAtMs}
            // 내 글(#6365): 서버 사본과 같은 폭 상한 · 오른쪽 끝 줄 · 맨 아래 칸의 왼쪽에 시각 칸.
            maxWidth={sideMine ? attachmentMaxWidth(windowWidth, mineMax) : undefined}
            trailing={sideMine ? (mineHost === 'attachments' ? sideMeta : null) : undefined}
            side={sideMine ? 'start' : undefined}
            bleed={sideMine ? mineBleed : undefined}
          />
        ) : null}
        {/* 본문 없이 사진 · 파일만 보낸 메아리의 칸(#6187): 서버 사본과 같은 자리(그 덩어리 아래 오른쪽 한 줄). */}
        {sideMetaHeld !== null && !hasRenderableBody(pending.body) && mineHost === null ? (
          <View style={styles.sideMetaBelow} testID="row-side-meta-below">
            {sideMetaHeld}
          </View>
        ) : null}
        {/* 폭 320의 가장 긴 말풍선: 실패 아이콘이 말풍선 아래 오른쪽으로(말풍선과의 틈 2). */}
        {failBelow && failBelowNode !== null ? failBelowNode : null}
        {/* 이유 한 줄(#6838): 옅은 말풍선을 누른 동안만. 완성된 문장이라 `Sentence` 다. */}
        {sideMine && failed && reasonOpen ? (
          <View style={[styles.failedRow, styles.failedRowMine]}>
            <Sentence style={styles.failedText} testID="pending-failed-reason">
              {reasonText}
            </Sentence>
          </View>
        ) : null}
        {failed && !sideMine ? (
          <View style={styles.failedRow}>
            {/* 완성된 문장이라 `Sentence` 다 — 어절 가운데서 꺾이지 않는다(5a M1, #5288). */}
            <Sentence style={styles.failedText} testID="pending-failed-reason">
              {failureKind === null
                ? formatMessage('timeline.send.failed')
                : formatMessage(sendFailureReasonKey(failureKind))}
            </Sentence>
            <SendFailureActions
              onResend={onResend ? () => onResend(pending.clientMsgId) : undefined}
              onDiscard={onDiscard ? () => onDiscard(pending.clientMsgId) : undefined}
            />
          </View>
        ) : null}
        {/* 이어지는 행에는 시각이 없다 — 시계는 아바타 칸에 절대 배치로 앉는다(레이아웃 비용 0). */}
        {!startsGroup && !sideMine && slowMark !== null ? (
          <View
            pointerEvents="none"
            style={[styles.slowMarkGutter, {top: slowMarkGutterTop(fontScale)}]}>
            {slowMark}
          </View>
        ) : null}
      </View>
    </Animated.View>
  );
}

/** 내 글에 딸린 것(#6413)이 말풍선과 같은 오른쪽 끝에 서는 자리. 폭 상한(`maxWidth: mineMax`)은 부르는 곳이 얹는다. */
const MINE_END = {alignSelf: 'flex-end'} as const;

/** 이름 줄에서 핸들 · 「○○님이 관리」가 이름보다 먼저 줄어드는 비율. 이름(`flexShrink: 1`)은 이들이 다 줄어든 뒤에야 줄어든다. */
const AUTHOR_NOTE_SHRINK = 1000;

const buildStyles = (color: Palette) => StyleSheet.create({
  // 행 그릇 = 강조 면의 상자 (`rowFace.ts`). 화면 끝에서 `outer` 띄우고 모서리를 둥글게
  // 한다 — 서 있는 착지 틴트(`rowLanded`)와 물러나는 덮개가 이 상자를 입는다. 눌림 면은
  // 안쪽 Pressable(`rowInner`)이 같은 상자를 꽉 채워 입는다. (옛 주석 「눌림 면이 행 전체를
  // 덮는다 — 안에 뜬 상자가 아니라」는 owner 2026-10-24 로 대체됐다.)
  row: {marginHorizontal: ROW_FACE.outer, borderRadius: ROW_FACE.radius},
  // 남의 글의 단독 인용 머리 줄(#6188 수리 1): [머리][시각 칸], 왼쪽 맞춤 · 아래 맞춤 — 말풍선 줄(`MessageBody` `edgeLine`)과 같은 모양. 머리는 줄지 않는다.
  cappedLine: {flexDirection: 'row', alignItems: 'flex-end', gap: space.xs},
  cappedChunk: {flexShrink: 0},
  // 내 글의 단독 인용 머리 줄(#6365): [시각 칸][머리], 오른쪽 맞춤 · 아래 맞춤.
  cappedLineStart: {justifyContent: 'flex-end', alignSelf: 'stretch'},
  rowInner: {
    borderRadius: ROW_FACE.radius,
    paddingHorizontal: ROW_FACE.inner,
    // 3pt 였다 — 한 사람이 연달아 쓴 다섯 줄이 한 덩이 문단으로 읽혔다(감사
    // H-7). 값은 **코어가 정한다**: 두 행 사이에 실제로 남는 거리가
    // `CONTINUATION_GAP` 이 되도록 절반씩 나눠 문다. 웹은 같은 값을
    // 위아래 패딩의 합으로 만든다.
    //
    // 첫 판은 `space.xs`(4 → 사이 8pt)로 잡았는데 코어 랜딩이 그것을 12 로
    // 정정했다. 「둘의 비를 지키면서 안쪽을 넓힌다」가 그 판정이다.
    paddingVertical: CONTINUATION_GAP / 2,
    ...bubbleStack,
  },
  /**
   * 아바타 칸의 예약 (감사 H-11 / goal U4-6M). DS2-4 부터 연속 행의 시각도 이 칸에 선다.
   *
   * ## 왜 예약인가 (아바타는 머리 행에만 있는데)
   *
   * 아바타가 흐름 안에 있으면 그것을 가진 행만 오른쪽으로 밀리고, 한 사람이
   * 연달아 쓴 다섯 줄의 왼쪽 끝이 두 x 에 선다. 칸을 **모든 행이** 비워 두면
   * 묶음 전체의 본문이 한 줄에 서고, 그제야 아바타가 그 묶음 전부를 가리키는
   * 표지가 된다 — 훑는 눈이 사는 것이 정확히 그것이다.
   *
   * 규율: 예약은 자식이 아니라 **그릇**이
   * 지고(design-review M-1), 아바타 자신은 절대 배치라 세로 비용이 0 이다.
   *
   * ## 값
   *
   * `ROW_FACE.inner`(면 안쪽 여백; 바깥 6 은 그릇 마진 — 합이 옛 `SAFE_GUTTER`) + `CONV.avatar`(40, owner 표) + `CONV.avatarGap`
   * (10, 시안 `.a-m{gap:10px}`). 아바타는 화면 왼쪽에서 `SAFE_GUTTER` 만큼 떨어져
   * 서므로(`rowAvatar.left`), 아바타의 오른쪽 끝과 내용의 왼쪽 끝 사이에 정확히
   * `avatarGap` 이 남는다.
   *
   * ## 값이 사는 비용
   *
   * 본문이 40pt 더 좁아진다. 세로가 아니라 **가로**를 내는 거래이고, 폰에서 가로는
   * 비싼 쪽이다. 그래도 이쪽인 이유는 대안이 더 비싸기 때문이다: 작성자 줄 안에
   * 넣으면 감사 M-3 이 이미 「5조각 과적재」로 센 줄에 여섯 번째가 붙고, 32pt 가
   * 13pt 글자 옆 흐름에 들어가 머리 행이 한 줄만큼 자란다(묶음마다 반복된다).
   */
  rowAvatarReserve: {paddingLeft: ROW_FACE.inner + CONV.avatar + CONV.avatarGap},
  /**
   * 아바타가 앉는 자리. 규칙: **이 메시지의
   * 맨 위 왼쪽**이고, 그 y 는 그릇의 위쪽 패딩과 **같은 곳**에서 온다.
   */
  bubbleColumn: {...bubbleStack, marginLeft: -bubbleColumn, paddingLeft: bubbleColumn},
  bubbleFace: {position: 'absolute', left: 0, bottom: 0},
  // 가린 글의 얼굴 자리. 뒤에 겹친 장이 아니라 앞 장의 아래 끝에 맞춘다.
  hiddenFace: {position: 'absolute'},
  heldVeil: {justifyContent: 'flex-end'},
  rowAvatar: {
    position: 'absolute',
    left: ROW_FACE.inner,
    top: CONTINUATION_GAP / 2,
  },
  // Feedback that the row is interactive at all. On a phone this is one of the
  // few honest signals that a gesture exists, and it costs no vertical space.
  rowPressed: {backgroundColor: rowPressedBackground(color)},
  /**
   * 「방금 여기로 왔다」 — 인용·검색 점프의 착지 표시 (#1076).
   *
   * ## 왜 `accentSurface` 가 아닌가 (색 선택 근거)
   *
   * 웹의 대응물은 `bg-accent-soft` 이고, 그래서 첫 번째 유혹은 폰의
   * `accentSurface` 를 쓰는 것이다. **그것은 이름을 옮긴 것이지 뜻을 옮긴 것이
   * 아니다.**
   *
   * 웹의 accent 는 호박(앰버)이고 그 색이 이미 맡고 있는 뜻이 셋이다 — 멘션 ·
   * 미읽 경계 · 앵커 착지(`gates/gate-quote.mjs` 가 그 셋을 로그에 함께 찍어
   * 「인용이 저것들과 같은 색인가」를 사람이 눈이 아니라 숫자로 보게 한다).
   * 셋의 공통점은 **「여기를 보라」** 다. 착지는 그 가족의 셋째다.
   *
   * 폰의 accent 가 맡고 있는 뜻은 **다른 가족**이다 — 보내기 버튼과 **내 반응 칩**,
   * 즉 **「내가 한 것」**. `conversationVisual` H-2 가 단정하듯 폰의 accent 는
   * 보내기 버튼과 내 반응 칩의 뜻으로 고정하고 세 번째 뜻을 덧붙이지 않는다. 착지 틴트에
   * `accentSurface` 를 쓰면 방금 점프해 온 행이 **내가 반응한 행**의 옷을 입는다.
   *
   * 이 판정이 처음 쓰였을 때 그 논거는 두 겹이었다 — 뜻이 다르고, 색도 달랐다
   * (폰 accent 는 파랑 #3b6fd4). #1155 가 폰 다크의 accent 를 웹의 호박(#f0a850)
   * 으로 정렬하면서 **둘째 겹은 사라졌다**: `accentSurface`(#33261a)와
   * `warnSurface` 는 그때 OKLab 거리 0.047 · 색상각 20도 차이의 이웃이 됐다
   * (정렬 전 0.086 · 179도). #1164 가 `warn` 가족까지 웹으로 옮기면서 둘은 **더**
   * 가까워졌다 — 거리 0.023 · 색상각 27.8도(`warnSurface` #292415). 남은 논거는
   * 첫째 겹 하나이고, 그것으로 충분하다 — 이 자리의 질문은 「무슨 색인가」가 아니라
   * 「누구의 뜻인가」였다. 두 값이 갈라져 있는지는 `conversationHygiene.test.tsx` 가
   * 계속 잰다.
   *
   * 폰에서 「여기를 보라」를 맡고 있는 색은 앰버다: 미읽 구분선이 `warn` 으로
   * 그려진다(`dividerLineBoundary`) — 웹에서 그 경계가 accent 로 그려지는 것과 같은
   * 자리다. 그래서 대응은 **accent→accent 가 아니라 「미읽 경계를 그리는 색」→
   * 「미읽 경계를 그리는 색」**(`warn`)이고, 면으로는 그 색의 옅은 알파다(아래 「값」).
   *
   * ## 값 — 경고색 10% 이하의 알파 면, 테두리 없음 (owner 2026-10-31, #4949)
   *
   * 옛 값은 `warnSurface`(`warn-soft`) 면 + `warnBorder` 1px 였다. 알림 진입 시 진한 테두리가
   * 어색하고 지나치게 오래 남던 문제를 해소했다(v0.1.41). 색의 **가족**은 그대로다 —
   * 위 판정(「누구의 뜻인가」: 「여기를 보라」는 `warn`, `accent` 는 「내가 한 것」)은 지금도 서고,
   * 바뀐 것은 세기와 모양이다.
   *
   *   - 면: `landedFace` = `warn` 위 알파 25/255(≈9.8%, 「10% 이하」). `warnSurface` 는 칩들의 채움이라
   *     여기서 물러났다 — 다크에서 바닥 대비 1.30~1.46:1 로 진했고 라이트에서는 1.02~1.04:1 로 안 보여서 테두리가
   *     필요했던 것이 그 값이다. 알파 면은 87개 테마 조합(내장 3 테마 × 2 모드 × (기본+프리셋) + 카탈로그)에서
   *     바닥 대비 1.10~1.29:1 이라 **면만으로 선다**.
   *   - 테두리: 없다. 서 있는 면과 물러나는 덮개(`LandedTintFade`) 모두 같은 색이고 테두리를 들지 않는다.
   *   - 강조색 말풍선과의 분리: 내 글의 말풍선(accent 채움)이 이 면 위에 앉아도 최악 조합(`noeul/light/default`)에서
   *     2.91:1 이다(옛 면 3.05:1). 면이 옅어질수록 분리는 늘고(8% 2.99 · 6% 3.08), 가시성은 줄어(8% 1.08 · 6% 1.06)
   *     둘이 맞바뀐다 — 가시성 1.10 을 지키는 쪽을 골랐다.
   *
   * ## 언제 사라지는가 — 결정이 먼저, 보인 뒤 1.5초, 손가락은 언제나 (#3921 · #4949)
   *
   * 이 절의 옛 제목은 「시간이 아니라 손가락」이었다. 시한을 버린 이유는 정당했다 — 웹의
   * 1,600ms 를 베끼면 타이머가 **이동 애니메이션과 경주한다**: 점프는
   * `scrollToIndex({animated: true})` 이고, 목표 행이 아직 측정되지 않았으면
   * `onScrollToIndexFailed` 가 한 번 더 돈다. 그 사이에 표시가 꺼지면 사람은 도착한 자리에서
   * 아무 표시도 못 본다 — 표시가 없는 것보다 나쁘다(있다고 약속하고 안 준 것이므로).
   *
   * 그러나 손가락 하나만 남기자 반대편 결함이 났다. 스크롤하지 않는 사람에게 표시는
   * 영영 남았고, 승인 카드에서는 그것이 「아직 처리할 것」으로 읽혔다. 그래서 경주를 없애는
   * 쪽으로 규칙을 고쳤다 — 시한을 버리는 것이 아니라 **시한이 시작되는 순간을 고른다**.
   *
   * 승인 카드도 이 규칙을 그대로 따른다(#4949 판단): 「결정할 때까지 남는」 강조로 되돌리지 않는다.
   * 아직 결정되지 않았다는 사실은 카드의 칩(「승인 대기」)과 버튼이 말하고, 틴트는 **도착 신호**
   * 하나만 맡는다 — 한 카드가 「끝났다」와 「남았다」를 함께 말하던 결함(#3921)이 바로 그 겸직에서
   * 났다. 결정은 여전히 시한보다 먼저 거둔다(①).
   *
   *   1. 승인이 결정되면 곧바로. 착지한 행이 승인 요청이고 그 승인이 결정됐다(영수증 ·
   *      카드 상태 · 대기 원장에서 사라짐)는 것은 이 행의 틴트가 약속한 「아직 할 일이
   *      있다」가 거짓이 됐다는 뜻이다. 판정은 `landedHighlight.ts`.
   *   2. 이동이 **끝난 뒤** 1.5초(`LANDED_HOLD_MS`). 시계는 점프의 이동이 멎은 순간(`Timeline` 의
   *      `endJumpTravel` → `onLanded`)에 켜진다 — 애니메이션과 `onScrollToIndexFailed`
   *      회복이 모두 지난 뒤다. 시계가 켜지기 전에는 경주할 시계가 없다.
   *   3. 손가락(`onScrollBeginDrag`). 사람이 화면을 다시 가져가면 「방금 여기로 왔다」는
   *      더는 사실이 아니다. #1076 부터의 규칙이고 시계의 앞이든 뒤든 먼저 온다.
   *
   * 물러나는 모양은 `LandedTintFade` 가 든다: 그릇이 배경을 벗는 그 커밋에 같은 색의
   * 덮개가 불투명도 1 에서 0 으로 녹는다(0.24초). 「동작 줄이기」면 덮개 없이 즉시다.
   */
  // 모서리는 그릇(`row`)이 이미 든다 — 서 있는 착지는 그 상자에 색만 입힌다. 테두리는 없다(#4949).
  rowLanded: {backgroundColor: landedFace(color)},
  // 그룹 사이는 `CONV.groupGap`. 안쪽이 이미 절반씩 물고 있으므로 차이만 더한다.
  /**
   * 작성자가 바뀌는 자리의 틈. 시안 `.a-m{margin-bottom:16px}` — 두 행의 안쪽 패딩
   * 합(`CONTINUATION_GAP`)에 이만큼을 더해 16 이 된다. 코어 `betweenGroups`(18)보다
   * 2 좁다: 아바타가 40 으로 커져 묶음 경계가 얼굴로 먼저 읽힌다.
   */
  rowStartsGroup: {marginTop: CONV.groupGap - CONTINUATION_GAP},
  /**
   * 대기 중인 서버 사본(#4455 r3 H3): 레이아웃에 자리를 차지하지 않고(높이 0 — 자식은 넘쳐 그려진다, RN 의 `flexShrink` 기본은 0 이라
   * 자식 높이가 줄지 않는다) 보이지 않는다. 투명한 채로도 이미지 뷰는 마운트되어 그려진다.
   */
  rowStandby: {height: 0, opacity: 0},
  // 시각 칸의 여백은 여기 없다 — 그릇(`rowTimeReserve`)이 진다. 이 줄에만
  // 걸어 두었던 것이 M-1 이 말한 구멍의 절반이었다: 예약이 자식에 붙어 있으면
  // **그 자식이 없는 행**은 예약도 없다.
  authorRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    columnGap: CONV.whoGap,
    flexWrap: 'wrap',
  },
  /** 칩이 서는 머리 줄: 줄바꿈 없음(칩 폭·높이는 고정이고 이름이 줄어든다, #4620 B). */
  authorRowChip: {flexWrap: 'nowrap', alignItems: 'center'},
  authorNameShrink: {flexShrink: 1},
  // 시각이 이름 줄 오른쪽 끝에 서는 줄(#6188): 접히지 않는다(긴 이름이 줄어든다) — 시각이 다음 줄로 내려가 줄 높이가 바뀌는 일이 없다.
  authorRowNoWrap: {flexWrap: 'nowrap'},
  authorTimeEnd: {marginLeft: 'auto'},
  // 시각을 내려놓은 이름 줄의 자리 지킴이: 폭 0 · 보이지 않음 — 기준선 맞춤에만 참여한다(`Author` 의 `holdTime`). 줄 끝이라 앞의 간격(7)이
  // 붙어도 예전 시각(간격 + 글자 34)보다 좁다 — 줄이 새로 접히지 않는다.
  authorTimeHold: {width: 0, opacity: 0},
  // 줄 상자를 **선언한다**: 행 시각이 이 줄 옆에 서므로(`rowTimeGroupHead`),
  // 이 값이 암묵적인 서체 자연값이면 그 정렬은 아무도 적어 둘 수 없는 값에
  // 기대게 된다 (u44 리뷰 M-2).
  /**
   * 시안 `.a-m .who{font-size:15px;font-weight:700;letter-spacing:-.01em;line-height:1.3}`.
   * 이름과 시각이 **같은 선언된 줄 상자**(`CONV.whoLine`)를 든다 — 폰에는 컨테이너를
   * 건너뛰는 baseline 정렬이 없어서 그것이 한 줄로 읽히는 근거다(u44 M-2).
   */
  authorName: {
    fontSize: font.body,
    lineHeight: CONV.whoLine,
    letterSpacing: CONV.whoTracking,
    fontWeight: '700',
    color: color.text,
  },
  /** 시안 `.a-m .who time{font-size:12px;font-weight:500;color:var(--ink2)}`. */
  authorTime: {
    fontSize: font.meta,
    lineHeight: CONV.whoLine,
    fontWeight: '500',
    color: color.textMuted,
  },
  bubbleAuthorRow: {paddingLeft: space.md, alignItems: 'center', flexWrap: 'nowrap'},
  bubbleAuthor: {fontWeight: '600', fontSize: font.label, lineHeight: line.label, color: color.textMuted, flexShrink: 1},
  authorNameAgent: {color: color.agent},
  // 자리가 모자라면 이름보다 먼저 줄어든다: 접히지 않는 줄(`authorRowNoWrap`)에서 큰 글자로 보면 이름이 0이 되고 「○○님이 관리」만 남았다.
  authorHandle: {fontSize: font.meta, color: color.textFaint, flexShrink: AUTHOR_NOTE_SHRINK},
  authorMeta: {fontSize: font.meta, color: color.textFaint, flexShrink: AUTHOR_NOTE_SHRINK},
  // 앱이 말하는 문장이다 — 구분축은 `appVoice.ts` 의 `※` 가 든다. 인용 안의
  // 묘비와 **같은 낱말이므로 같은 모양이어야 한다**: 한 화면에 두 모양으로 나오면
  // 사람은 둘이 다른 것을 뜻한다고 읽는다.
  tombstone: {fontSize: font.label, color: color.textMuted, lineHeight: line.label},
  // 지운 내 글은 웹처럼 쓴 사람 쪽(오른쪽)에 세운다.
  tombstoneMine: {alignSelf: 'flex-end', textAlign: 'right'},
  // 꼬리 한 줄에 앉는 **표지**들 — 「수정됨」과 「고정됨」(과 중단 표지).
  // 같은 격이므로 같은 상자를 쓴다: meta 글자, 강조 없음. 잉크는 `textMuted`(AA 4.5:1)다 - 「수정됨」은 눌러서 고친 시각 문장으로 펼치는 단추의 이름이자
  // 시각 정보라 `textFaint`(3:1, 읽기만 하는 힌트의 잉크)로는 모자랐다(6a 디자인 검수 H1: 밝음 3.24·어두움 3.89:1). 웹 꼬리는 `text-meta text-ink-muted`.
  tailMark: {fontSize: font.meta, color: color.textMuted},
  sentViaMark: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.xs,
    flexShrink: 1,
    maxWidth: '100%',
  },
  sentViaLabel: {
    flexShrink: 1,
  },
  sentViaIcon: {
    width: CONV_ICON_SIZE.terminal,
    height: CONV_ICON_SIZE.terminal,
    tintColor: color.textMuted,
    flexShrink: 0,
  },
  signalAboveBubble: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space.xs,
    marginBottom: 4,
  },
  signalBadgeText: {
    fontSize: font.meta,
    lineHeight: line.meta,
    color: color.textMuted,
    backgroundColor: color.surfaceMuted,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: radius.badge,
    flexShrink: 1,
  },
  signalPlainBubble: {
    backgroundColor: color.surfaceMuted,
    borderRadius: radius.row,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    gap: 4,
    maxWidth: '100%',
  },
  signalHeadline: {
    fontSize: font.body,
    lineHeight: line.body,
    color: color.text,
    fontWeight: '600',
    flexShrink: 1,
  },
  signalDetail: {
    fontSize: font.body,
    lineHeight: line.body,
    color: color.textMuted,
    flexShrink: 1,
  },
  signalStatusRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space.xs,
    marginTop: 4,
  },
  signalStatusText: {
    fontSize: font.meta,
    lineHeight: line.meta,
    color: color.textMuted,
    flexShrink: 1,
  },
  tailRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    flexWrap: 'wrap',
    paddingTop: 2,
  },
  // 내 글의 꼬리 줄(#6365): 말풍선의 오른쪽 끝에 선다. 누르는 자리(44)는 그대로다.
  tailRowEnd: {justifyContent: 'flex-end'},
  // 아래 둘은 **누를 것의 라벨**이므로 줄 상자를 선언한다: 44pt 슬롭
  // (`META_SLOP`)이 그 줄 높이에서 도출되고, 선언하지 않으면 그 산수가 서체
  // 자연값이라는 아무도 못 적는 숫자 위에 서게 된다 (감사 M-14). 스레드 롤업의 같은 선언은
  // `ThreadSummary.tsx`의 `count`(`line.meta`)가 진다.
  // Meta size, like the tail: this is a statement ABOUT the message, and it must
  // not compete with the message for the eye.
  rowFailure: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    marginTop: space.xs,
    paddingHorizontal: space.sm,
    paddingVertical: space.xs,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: color.dangerBorder,
    backgroundColor: color.dangerSurface,
  },
  rowFailureText: {
    flex: 1,
    fontSize: font.meta,
    color: color.dangerText,
    lineHeight: line.meta,
  },
  // 내 글의 실패 상자는 내용 폭 상자(`alignSelf: flex-end` + 폭 상한)라 `flex: 1`(basis 0)이면 자연 폭이 0이 되어 문장이 사라진다(#6413) — `flex` 를 걷고 줄어들기만 한다(`flexBasis: auto` 만으로는 `flex > 0` 이 basis 0 을 되살린다).
  rowFailureTextMine: {flex: undefined, flexGrow: 0, flexShrink: 1},
  rowReceipt: {fontSize: font.meta, color: color.textMuted, paddingTop: space.xs},
  notDeliveredMine: {alignSelf: 'flex-end', textAlign: 'right'},
  renotifyRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space.xs,
    paddingTop: space.xs,
  },
  renotifyText: {
    fontSize: font.meta,
    lineHeight: line.meta,
    color: color.textMuted,
    flexShrink: 1,
  },
  renotifyTextWarn: {
    color: color.warn,
  },
  renotifyRetry: {
    fontSize: font.meta,
    lineHeight: line.meta,
    color: color.text,
    fontWeight: '600',
    textDecorationLine: 'underline',
  },
  rowFailureDismiss: {
    fontSize: font.meta,
    lineHeight: line.meta,
    color: color.textMuted,
    fontWeight: '600',
    // 「닫기」 두 글자여도 슬롭과 더해 44 가 되도록 (감사 M-14 — 33pt 였다).
    minWidth: TOUCH_TARGET - 2 * META_SLOP,
    textAlign: 'right',
  },
  // 오래 걸리는 전송의 시계 (#4455). 크기는 `CONV_ICON_SIZE.clock`(= 시각 글자 12), 색은 시각 글자와
  // 같은 `textMuted`(`authorTime`) — 시각이 설 자리에 서므로 서버 사본이 오면 시각이 이어받는다.
  slowMark: {
    width: CONV_ICON_SIZE.clock,
    height: CONV_ICON_SIZE.clock,
    tintColor: color.textMuted,
  },
  // 머리 행: 이름 줄의 폭·높이 0 상자(`authorMarkHost`) 안에서 절대 배치 — 줄 가운데에 세운다.
  // `left` 는 상자가 시각 오른쪽 끝에 붙는 대신(아래 `authorMarkHost` 의 음수 마진) 시계가 그 간격만큼 띄워 서게 한다.
  slowMarkInline: {position: 'absolute', left: CONV.whoGap, top: -CONV_ICON_SIZE.clock / 2},
  // 이어지는 행: 아바타 칸(폭 `CONV.avatar`)의 오른쪽 끝, 말풍선 첫 줄 가운데. 칸은 이 행들에서
  // 비어 있다. 절대 배치라 세로 비용이 0 이다. 말풍선 위쪽 안쪽 여백(`CONV.bubblePadY`)과 본문 줄
  // 높이로 첫 줄의 가운데를 잡는다(줄 보기 레이아웃은 안쪽 여백이 없어 그만큼 아래다).
  slowMarkGutter: {
    position: 'absolute',
    left: ROW_FACE.inner,
    width: CONV.avatar,
    top: slowMarkGutterTop(1),
    alignItems: 'flex-end',
  },
  // 머리 행 이름 줄에서 표지를 매다는 상자. 폭 0·높이 0 이라 흐름에 자리가 없고(줄 높이 불변),
  // `alignSelf: 'center'` 로 줄 상자의 가운데에 선다.
  //
  // **줄바꿈도 막는다**(design-review r1 M2): 이 줄은 `flexWrap: 'wrap'` + `columnGap` 이라 Yoga 가 항목을 줄에 넣을지를
  // `이미 쓴 폭 + 항목 폭 + 항목 마진 + 앞 간격 > 줄 폭` 으로 가른다(`FlexLine.cpp`). 폭 0 이어도 앞 간격(`whoGap`)이
  // 더해져서, 이름·핸들·시각이 줄을 그만큼 안쪽까지 채우면 상자만 높이 0 의 새 줄로 넘어가 시계가 이름 밑·말풍선
  // 모서리에 걸린다. 음수 마진이 그 간격을 되돌려 항목의 몫이 0 이 되므로 시각이 들어간 줄에는 언제나 들어간다.
  authorMarkHost: {
    width: 0,
    height: 0,
    alignSelf: 'center',
    overflow: 'visible',
    marginLeft: -CONV.whoGap,
  },
  // 본문 크기의 자리를 차지하되 본문의 무게는 갖지 않는다 — 이것은 메시지에
  // **대한** 서술이지 메시지가 아니다(묘비와 같은 규칙).
  //
  // 다만 `※` 는 **안 붙인다**. 이 줄은 *부재* 서술이 아니라 *진행* 서술이고
  // (「작업 중」은 지금 일어나는 일이다), 이미 말줄임표라는 자기 표시를 달고
  // 있다. 죽은 `fontStyle:'italic'` 만 걷어내고 AA 로 올렸다 — 무동작인 채로
  // 남겨 두면 다음 사람이 그 축이 서 있다고 믿는다.
  workingBody: {
    fontSize: font.body,
    lineHeight: line.body,
    color: color.textMuted,
  },
  failedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    // 작게 그린 단추의 누르는 자리(44)가 줄 안에 든다.
    minHeight: TOUCH_TARGET,
    paddingTop: 2,
    flexWrap: 'wrap',
  },
  // 내 글의 실패 줄(#6187, 시안 6 B3): 옅은 말풍선 아래에 오른쪽 맞춘 한 줄. 문장 · 단추는 그대로다.
  failedRowMine: {justifyContent: 'flex-end'},
  // 말풍선 없이 선 내 글의 시각 칸 — 그 덩어리 아래 오른쪽 한 줄(`MessageBody` 의 `edgeBelow` 와 같은 모양).
  // 칸은 줄 폭을 다 받고(칩이 쓸 폭을 재려고 — `SideMetaRoom`) 안의 것들이 오른쪽 끝에 붙는다.
  sideMetaBelow: {alignItems: 'stretch'},
  failedText: {fontSize: font.meta, color: color.danger},
  pressed: {opacity: PRESSED_OPACITY},

  // 라벨이 **앞**에 선다(`DIVIDER_LABEL_SIDE`). 여백·두께도 코어 값이다.
  divider: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: DIVIDER_SPACE.labelGap,
    paddingHorizontal: SAFE_GUTTER,
    paddingTop: DIVIDER_SPACE.marker.blockStart,
    paddingBottom: DIVIDER_SPACE.marker.blockEnd,
  },
  // 날짜는 **가장 큰 경계**라 더 연다. 셋이 같은 여백이면 위계가 사라진다.
  dividerDay: {
    paddingTop: DIVIDER_SPACE.day.blockStart,
    paddingBottom: DIVIDER_SPACE.day.blockEnd,
  },
  dividerLine: {
    flex: 1,
    height: DIVIDER_SPACE.ruleThickness,
    backgroundColor: color.border,
  },
  /** `boundary` 역할이 이 팔레트에서 지는 값 (D-2). 이 톤만 rule 까지 칠한다. */
  dividerLineBoundary: {backgroundColor: color.warn},
  // `textFaint` 는 배경 대비 3.562:1 로 본문 AA 미달이다(U4-2 M-6 실측).
  dividerLabel: {fontSize: font.meta, color: color.textMuted},
  dividerLabelStrong: {fontWeight: '600'},
  /** 날짜 줄 — 알약을 가운데에 세운다. 위아래 여백은 코어 `DIVIDER_SPACE.day`. */
  dayRow: {alignItems: 'center', paddingHorizontal: SAFE_GUTTER},
  /**
   * 시안 `.a-day span{background:var(--glass);border:1px solid var(--glassLine);
   * border-radius:999px;padding:3px 11px}`. 목록 안 알약은 흐림 없이 틴트만 —
   * 바닥이 이미 평평해 흐릴 것이 없다. 선은 `line` 이다: 라이트의 `glassLine`(흰 70%)은
   * 흰 바닥 위에서 사라져 알약이 맨 글자로 보였다(실데이터 캡처).
   */
  dayPill: {
    paddingVertical: CONV.dayPadY,
    paddingHorizontal: CONV.dayPadX,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: color.border,
    backgroundColor: color.glass,
  },
  /** 떠 있는 알약의 자리 — 목록 틀 위쪽 가운데. */
  dayFloat: {
    position: 'absolute',
    top: CONV.dayFloatTop,
    left: 0,
    right: 0,
    alignItems: 'center',
  },
  /** 떠 있는 유리 알약. 공용 재료가 투명도 줄이기에서는 불투명 surface로 물러난다. */
  dayPillFloat: {
    paddingVertical: space.sm,
    paddingHorizontal: space.lg,
    borderRadius: radius.pill,
    boxShadow: color.elevationRest,
  },
  dayFloatLabel: {fontSize: font.heading, lineHeight: line.heading, fontWeight: '600', color: color.text},
  /** 숫자만 자릿폭 고정 — 조사·단위가 함께 받으면 음절 사이가 벌어진다. */
  dividerFigure: {fontVariant: ['tabular-nums']},
  dividerLabelBoundary: {color: color.warn, fontWeight: '600'},

  afterPills: {paddingTop: 0},
  collapseProbe: {position: 'absolute', opacity: 0},
  pillRow: {flexDirection: 'row'},
  pillSlot: {alignItems: 'center', justifyContent: 'center'},
  // 높이는 글자 배율이 정한다(`pillRows`의 `faceHeight`).
  pillRim: {position: 'absolute', padding: reactionPill.rim, borderRadius: radius.pill, backgroundColor: conversationFloor(color)},
  pill: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    borderRadius: radius.pill, gap: reactionPill.countGap,
  },
  pillEmoji: reactionPill.emoji,
  pillCount: {fontSize: font.caption, fontVariant: ['tabular-nums']},

  /**
   * 줄 보기 반응 칩 — 시안 `.a-react span{font-size:12.5px;font-weight:600;border-radius:999px;
   * padding:3px 9px;background:var(--surface2);color:var(--ink2);border:1px solid var(--line)}`,
   * 내 반응 `.me{background:var(--accentSoft);color:var(--accentText);border-color:transparent}`.
   * 높이 바닥 32(`CHIP_SIZE`)는 그대로다 — 시안의 25 로 줄이면 슬롭이 한 변 10 이 되어
   * 이웃 칩과 누르는 상자가 겹친다(PR 「시안과의 차이」).
   *
   * **테두리 규칙은 시안과 반대로 뒤집었다**(owner 2026-10-31, #4879 — 웹과 같은 말, Buzz 기준):
   * 내 칩은 1px 강조(`accent`) 테두리, 남의 칩은 테두리 없음. 「없음」은 폭 1 을 투명으로 두는 것이라
   * 두 상태의 상자가 같다(눌러 바뀌어도 이웃이 밀리지 않는다). 시안 쪽으로 되돌리지 않는다.
   */
  chipRow: {flexDirection: 'row', flexWrap: 'wrap', gap: CONV.reactGap, paddingTop: space.xs},
  // 내 글의 칩 줄(#6365): 오른쪽 끝에 서고, 넘친 줄도 오른쪽부터 선다(시안 `.rx.r{justify-content:flex-end}`).
  chipRowEnd: {justifyContent: 'flex-end'},
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: CHIP_SIZE,
    minWidth: CHIP_SIZE,
    gap: 4,
    paddingHorizontal: CONV.reactPadX,
    paddingVertical: 3,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: 'transparent',
    backgroundColor: color.surfaceMuted,
  },
  chipMine: {borderColor: color.accent, backgroundColor: color.accentSurface},
  chipPressed: {backgroundColor: color.surfacePressed},
  chipEmoji: {fontSize: font.label},
  chipCount: {fontSize: font.meta, color: color.textMuted, fontWeight: '600'},
  chipCountMine: {color: color.accentText},

  /**
   * `.a-card` 의 바깥 겹 — 그라데이션 테두리와 sh1 (`AgentCardFrame` 머리말).
   * `color-mix(in srgb, agent 55%, transparent)` → 알파 0x8C, accent 35% → 0x59.
   */
  cardFrame: {
    marginTop: space.sm,
    padding: CONV.cardBorder,
    borderRadius: CONV.cardRadius,
    experimental_backgroundImage: `linear-gradient(140deg, ${withAlpha(color.agent, '8C')} 0%, ${withAlpha(
      color.accent,
      '59',
    )} 70%, ${color.border} 100%)`,
    boxShadow: color.elevationRest,
  },
  /** `.a-card{padding:14px;background:var(--surface)}` — 안쪽 겹. */
  card: {
    padding: CONV.cardPad,
    borderRadius: CONV.cardRadius - CONV.cardBorder,
    backgroundColor: color.surface,
    gap: space.xs,
  },
  /** `.a-steps{margin:12px 0;display:flex;flex-direction:column;gap:9px;padding:11px 12px;background:var(--surface2);border-radius:14px}`. */
  steps: {
    marginVertical: CONV.stepsGapY - space.xs,
    gap: CONV.stepsGap,
    paddingVertical: CONV.stepsPadY,
    paddingHorizontal: CONV.stepsPadX,
    borderRadius: CONV.stepsRadius,
    backgroundColor: color.surfaceMuted,
  },
  /** `.a-step{display:flex;align-items:center;gap:9px;font-size:13.5px}`. */
  step: {flexDirection: 'row', alignItems: 'center', gap: CONV.stepsGap},
  stepLabel: {flexShrink: 1, fontSize: font.label, color: color.text},
  /** `.a-step.run{font-weight:600;color:var(--agent)}`. */
  stepLabelRun: {fontWeight: '600', color: color.agent},
  /** `.a-step .mt{margin-left:auto;font-size:12px;color:var(--ink2)}`. */
  // 오른쪽 메타는 짧은 낱말(상태·세부)이라 줄지 않는다 — 줄면 「생각 / 중」처럼 음절이
  // 갈린다(실데이터 캡처). 긴 세부는 폭 상한 안에서 말줄임한다.
  stepMeta: {
    marginLeft: 'auto',
    flexShrink: 0,
    maxWidth: '40%',
    fontSize: font.meta,
    color: color.textMuted,
    textAlign: 'right',
  },
  stepMark: {
    width: CONV.stepMark,
    height: CONV.stepMark,
    borderRadius: CONV.stepMark / 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /** `.a-step .st.ok{background:var(--okSoft);color:var(--ok)}`. */
  stepMarkOk: {backgroundColor: color.okSurface},
  stepMarkFail: {backgroundColor: color.dangerSurface},
  stepMarkIdle: {borderWidth: 1.5, borderColor: color.textFaint},
  stepGlyph: {width: CONV_ICON_SIZE.check, height: CONV_ICON_SIZE.check},
  stepSpin: {transform: [{scale: 0.8}]},
  cardHead: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: space.sm,
  },
  cardTitle: {flex: 1, fontSize: font.label, fontWeight: '700', color: color.text},
  /** `.a-card .sum{font-size:15px;line-height:1.5}`. */
  cardBody: {fontSize: font.body, color: color.text, lineHeight: CONV.cardSumLine},
  cardNote: {fontSize: font.meta, color: color.textMuted, lineHeight: line.meta},
  cardNoteDanger: {color: color.danger},
  cardMeta: {fontSize: font.meta, color: color.textFaint},
  cardLink: {fontSize: font.meta, lineHeight: line.meta, color: color.accentText},
  detailRows: {gap: 2, paddingTop: space.xs},
  detailRow: {flexDirection: 'row', gap: space.sm},
  detailLabel: {fontSize: font.meta, color: color.textFaint, minWidth: 72},
  detailValue: {flex: 1, fontSize: font.meta, color: color.textMuted},
  // 결정의 근거 행 (ADR-0186 부록 A·B). 두 조각이 **같은 줄 상자**(`line.label`)를
  // 선언해야 한 줄로 읽힌다 — RN 은 줄 상자 가운데에 글자를 놓고 컨테이너를
  // 건너뛰는 기준선 정렬이 없다(`tokens.ts` 의 `line` 머리말).
  factRows: {gap: space.xs, paddingTop: space.xs},
  actionFooter: {
    marginTop: space.xs,
    paddingTop: space.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: color.border,
  },
  factRow: {flexDirection: 'row', gap: space.sm},
  factLabel: {
    fontSize: font.meta,
    lineHeight: line.label,
    color: color.textMuted,
    minWidth: 72,
    // 이름표가 에이전트의 이름을 부르기도 한다(#8097). 이름이 길면 이름표가 접히고, 값의 자리는 절반보다 좁아지지 않는다.
    maxWidth: '50%',
  },
  factValue: {
    flex: 1,
    fontSize: font.label,
    lineHeight: line.label,
    color: color.text,
  },
  factValueStack: {flex: 1, gap: space.xs},
  factValueInStack: {flex: 0},
  factNote: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
  gateGroup: {marginTop: space.xs},
  gateSurface: {fontSize: font.label, fontWeight: '600', color: color.text},
  fileRow: {flexDirection: 'row', alignItems: 'center', gap: space.sm},
  filePath: {flex: 1, fontSize: font.meta, color: color.textMuted},
  fileCounts: {fontSize: font.meta, color: color.textFaint},

  statusChip: {
    paddingHorizontal: space.sm,
    paddingVertical: 2,
    borderRadius: radius.pill,
  },
  statusChip_ok: {backgroundColor: color.okSurface},
  statusChip_warn: {backgroundColor: color.warnSurface},
  statusChip_danger: {backgroundColor: color.dangerSurface},
  statusChip_muted: {backgroundColor: color.surfacePressed},
  statusChipText: {fontSize: font.caption, fontWeight: '600'},
  statusChipText_ok: {color: color.ok},
  statusChipText_warn: {color: color.warn},
  statusChipText_danger: {color: color.danger},
  statusChipText_muted: {color: color.textMuted},

});

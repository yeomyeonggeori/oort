import { WordDraftContext } from "../moderation/wordDrafts";
import { blockedWords } from "@momo/core/features/moderation/wordFilter";
import { ConsentNote } from "@/features/aiConsent/ConsentNote";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import { missingMemberLabelKey } from "@momo/core/features/workspace/directory";
import { useContext, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject } from "react";
import { threadRollup, uuidEq, type Channel, type Message, type RosterMember, type ThreadRollup } from "@momo/core/lib/api";
import { AlertCircle, Check, Loader2, WifiOff } from "lucide-react";
import {
  buildMentionRenotifyInlineCopy,
  buildMentionRenotifyMenuItem,
  evaluateMentionRenotify,
} from "@momo/core/features/timeline/mentionRenotify";
import { originRefStub, resolvedOriginRef, type ResolvedMessageRef } from "@momo/core/features/timeline/originRef";
import { notDeliveredNoticeKey } from "@momo/core/features/timeline/agentCall";
import { useLocaleService } from "@/i18n/useLocaleService";
import { OriginRefLine } from "./OriginRefLine";
import { useMentionRenotifyForMessage } from "./useMentionRenotify";
import { memberFor, type Directory } from "@/features/workspace/useWorkspace";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { InlineBanner } from "@/features/common/States";
import { openRunDecisionStage } from "@/features/decisionStage/stageEntry";
import { AgentCard, ArtifactCard, AttachmentList, MemoryReceiptChip, RunProposalCards, UnfurlCards } from "./lazyRowCards";
import { ThreadSummaryLine } from "./ThreadSummary";
import { runException } from "@momo/core/features/agents/runException";
import { agentOwnerName } from "@momo/core/features/agents/agentOwner";
import { assistantOnRail, railSpeaksFor } from "@/features/agents/railSpeaks";
import { RequestThoughtLine } from "@/features/agents/RequestThoughtLine";
import { runBundleSnapshot } from "@momo/core/features/timeline/requestBundle";
import { TeamAiDelegateStrip } from "./TeamAiDelegateStrip";
import { teamAiDelegateFor } from "@momo/core/features/timeline/teamAi";
import { teamAiReplyMetaFor } from "@momo/core/features/timeline/teamAiReply";
import { AppNoticeLine, TeamAiReplyMeta } from "./TeamAiReplyMeta";
import { TeamAiDelegationTail } from "./TeamAiDelegationTail";
import { teamAiDelegatedAnswerOf } from "@momo/core/features/timeline/teamAiDelegationView";
import { githubNoticeFor } from "@momo/core/features/github/model";
import { GithubNoticeStrip } from "@/features/github/GithubNoticeStrip";
import { useAppNotice, useAppsTailContext } from "./appsTail";
import { AppIconAnswer } from "./AppIconAnswer";
import { myAppIconPicturesOf } from "@momo/core/features/appIcon/card";
import { isMacDesktop } from "@/lib/tauri";
import { makeRequestLine } from "@momo/core/features/expressions/makeRequestLine";
import { MessageBody, MESSAGE_BODY_CLASS } from "./MessageBody";
import { RespondingDots } from "@/features/agents/RespondingIndicator";
import { typingLineParts } from "@/features/chat/typingLineParts";
import type { TypingItem } from "./useTypingTail";
import { FindHighlightContext } from "@/features/search/findHighlight";
// 살릴 본문이 있는지의 판정은 코어가 갖는다 — 폰이 같은 답을 소비한다 (#1478).
import { hasRenderableBody } from "@momo/core/features/timeline/bodySlot";
import { CascadeNotice } from "./CascadeNotice";
import { ModelSwapLine } from "./ModelSwapLine";
import { modelSwapText } from "@momo/core/features/timeline/modelSwap";
import { NoticeActionLink } from "./NoticeActionLink";
import { turnRecordRunId } from "@momo/core/features/timeline/cascadeModel";
import { isSurfaceProvided } from "@momo/core/features/capabilities/serverSurfaces";
import { receiptRunIdFor } from "@/features/memory/receiptGate";
import { rowPresentation } from "@momo/core/features/timeline/rowModel";
import { streamMarker, streamStopMarkKey } from "@momo/core/features/timeline/streamStop";
// 구분선의 판정은 코어가 갖는다 — 폰이 같은 값을 소비한다 (U1 M-2).
import {
  dayDividerLabel,
  dayDividerSegments,
  unreadDividerLabel,
  unreadDividerSegments,
  DIVIDER_LABEL_SIDE,
  DIVIDER_TONE,
  type DividerSegment,
  type DividerTone,
} from "@momo/core/features/timeline/divider";
// 코어의 **역할**을 이 팔레트의 토큰으로 옮긴 다리 (D-2). 값이 갈라지면
// `dividerTone.test.ts`가 `tokens.css`를 읽어 붉게 만든다.
import { DIVIDER_TONE_CLASS } from "./dividerTone";
// 접기의 문구도 코어가 갖는다 — 폰이 자기 파일에서 조사를 붙이기 시작하면 같은
// 접기가 두 얼굴을 갖는다(U1 M-2가 구분선에서 겪은 실패 양식).
import { deletedFoldSegments } from "@momo/core/features/timeline/deletedFold";
// 글 없이 사진·파일만 보낸 메시지를 가리키는 한 줄의 문구도 코어가 갖는다 (#4294).
import { attachmentPreviewLine } from "@momo/core/features/attachments/model";
// 아바타의 계약도 코어가 갖는다 (진단 H-11): 어떤 주소를 이미지로 믿는가,
// 무엇을 이니셜로 삼는가, 사람과 에이전트를 무엇으로 가르는가.
import { AVATAR_SIZE, agentBrandFace, avatarIdentity, defaultIdentityFace } from "@momo/core/features/workspace/avatar";
import { useMessageAvatarSize } from "@/design/appearance/useMessageAvatarSize";
import { AGENT_BRAND_SURFACE, AgentBrandFace } from "@/features/common/AgentBrandFace";
import { DefaultIdentityFace } from "@/features/common/DefaultIdentityFace";
import { avatarSurfaceClass } from "@/features/common/avatarTone";
import { useMemberAvatar } from "@/features/sidebar/useMemberAvatar";
// 코어의 간격 숫자를 클래스로 옮긴 다리. CSP가 인라인 스타일을 막아서 생긴 두 벌이고,
// 갈라지지 않게 `spacing.test.ts`가 둘을 묶는다.
import {
  DAY_DIVIDER_PAD_CLASS,
  DIVIDER_GAP_CLASS,
  DIVIDER_RULE_CLASS,
  MARKER_DIVIDER_PAD_CLASS,
  MESSAGE_AVATAR_GUTTER_CLASS,
  MESSAGE_AVATAR_SIZE_CLASS,
  MESSAGE_HEAD_CHIP_CLASS,
  MESSAGE_HEAD_CHIP_TIME_CLASS,
  MESSAGE_HEAD_CLASS,
  ROW_BANNER_STRADDLE_PAD_CLASS,
  ROW_CONTINUATION_PAD_CLASS,
  ROW_GROUP_START_PAD_CLASS,
} from "./spacing";
import { timeLabel } from "./timeLabel";
import {
  canDeleteMessage,
  canEditMessage,
  canReportMessage,
  canMarkUnreadMessage,
  canPinMessage,
  canReactToMessage,
  canRemindMessage,
  canReplyToMessage,
  hasAnyAction,
} from "@momo/core/features/timeline/model";
import {
  PIN_EMPTY_BODY_KEY,
  PIN_ROW_MARK_KEY,
} from "@momo/core/features/timeline/pins";
import {
  canQuoteMessage,
  isQuoteRedundant,
  resolveQuote,
} from "@momo/core/features/timeline/quote";
import { QuoteCard, QuoteCardAround } from "./QuoteBlock";
import {
  DeleteMessageDialog,
  MessageActionContextMenu,
  MessageActionSheet,
  MessageHoverToolbar,
  type MessageActionCallbacks,
} from "./MessageActions";
import { EmojiPickerDialog } from "@/features/emoji/LazyEmojiPickerDialog";
import { useHoverNone } from "@/features/emoji/useHoverNone";
import {
  isKeyboardFocusTarget,
  previousMessageRowHasOpenBanner,
  shouldShowHoverToolbar,
} from "./hoverToolbarModel";
import { useClipboardCopy } from "@/design/hooks/useClipboardCopy";
import { messageShareUrl } from "@/features/inbox/anchor";
import { absoluteApiBase } from "@/lib/serverBase";
import { useOpenMemberProfile } from "@/features/directory/memberProfileContext";
import {
  createRowDialogFocusTarget,
  useHoverToolbarFocusHandoff,
  useRowRovingFocus,
} from "./rowFocus";
import { useRowClockPlacement } from "./rowClockPlacement";
import { attachmentBlock, type BubbleView } from "./bubbleRows";
import { MessageEditor } from "./MessageEditor";
import { EditedMark } from "./EditedMark";
import { SentViaMark } from "./SentViaMark";
import {
  parseSignalMessage,
  resolveSignalViewerMembership,
} from "@momo/core/features/timeline/signal";
import {
  SignalOriginBadges,
  SignalPlainBody,
  SignalStatusStrip,
  type SignalRowHandlers,
} from "./SignalMessageParts";
import { EditRequestContext } from "./editRequest";
import { onNextPointerMove } from "@/features/sidebar/pointerTrail";
import { ReactionChips } from "./ReactionChips";
import type { ReactionChip } from "@momo/core/features/timeline/reactions";
import {
  deleteFailureKey,
  editFailureKey,
  pinFailureKey,
  reactionFailureKey,
} from "@momo/core/features/timeline/actionCopy";
import { useLongPress } from "./useLongPress";
import { rememberLongPressLearned } from "./LongPressHint";
import { WorkSessionIdleCard } from "@/features/work/WorkSessionIdleCard";
import type { OpenWorkSession } from "@/features/work/openWorkSession";
import { workSessionIdleNotice } from "@momo/core/features/work/workSessionModel";
import { selectionIsWithinRow } from "./messageContextMenuModel";
import { useContextMenuYield } from "./useContextMenuYield";
import type { MessageUnfurl } from "@momo/core/features/timeline/unfurl";
import { useSession } from "@/app/session";
import { reminderFailureKey } from "@momo/core/features/reminders/model";
import {
  MARK_UNREAD_SUCCESS_KEY,
  markUnreadFailureKey,
} from "@momo/core/features/readState/copy";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import type { DialogFocusTarget } from "@/design/ui/dialog";
import { RemindDialog } from "@/features/reminders/LazyRemindDialog";
import { useReminderMutations } from "@/features/reminders/useReminders";
import { useMarkUnread } from "./useMarkUnread";
import { useTimelineLive } from "./timelineLiveContext";
import { useConversationEntrance } from "./conversationEntrance";
import { useSendArrive } from "./sendArrive";
import { appearanceSuggestionEnvelope, commandSuggestCard, externalConnectSuggestion } from "@momo/core/features/timeline/commandSuggest";
import { CommandSuggestSlot, ExternalConnectSlot, ThreadSurfaceRoot } from "./commandSuggestSlot";
import { AsleepLines } from "@/features/agents/AsleepLine";
import { MessageRunStatus } from "@/features/agents/MessageRunStatus";
import { RequestCards } from "@/features/agents/RequestCards";
import { useReportVisible } from "@/features/agents/useReportVisible";
import { GutterTriggerChip, MessageCallingNote, MessageTriggerChip, ThreadWorkChip } from "@/features/agents/TriggerChip";
import type { AgentRunProgress } from "@momo/core/lib/api";
import { canBlockMember } from "@momo/core/features/moderation/blocks";
import type { HiddenRun } from "@momo/core/features/moderation/hiddenRuns";
import { useRoomDoor } from "@/features/chat/roomDoor";
import { soleRun, useHidden, useHiddenVerdict, useReveal, type Reveal } from "@/features/moderation/hiddenContext";
import { HiddenNameMark, HiddenRow, HideAgain } from "@/features/moderation/hiddenParts";

// =============================================================================
// One message row (R-1 §3). Humans and agents share the SAME grid and the same
// typography: agent identity is carried only by the --agent token (predawn
// slate-blue) on the avatar and name, plus the "{owner} 님이 관리"
// attribution of an agent somebody brought (`agentHasOwner`). No bubble shape, no row background tint (design-taste-web §9).
//
// --agent is a measured token (MOMO-597): >= 90 degrees of OKLab hue away from
// the human --accent, so the two identities can never converge by a tweak.
// =============================================================================

const AGENT_TEXT = "text-agent";

/**
 * A selected message belongs to the browser's native context menu.
 *
 * Radix's trigger is disabled before the contextmenu event reaches it, so it
 * never calls preventDefault in this branch. That preserves the browser's own
 * selection copy commands instead of replacing them with whole-message actions.
 *
 * "Selected" means the person's own selection. A selection the engine makes
 * by itself for the right-click (macOS WebKit selects the clicked word before
 * `contextmenu`) must not count: `useContextMenuYield` tells them apart, and
 * clears the engine's (#5192).
 */
function useSelectionWithinRow(ref: RefObject<HTMLElement | null>): boolean {
  const [selected, setSelected] = useState(false);
  useEffect(() => {
    const update = () =>
      setSelected(selectionIsWithinRow(ref.current, document.getSelection()));
    update();
    document.addEventListener("selectionchange", update);
    return () => document.removeEventListener("selectionchange", update);
  }, [ref]);
  return selected;
}



/**
 * 발화자의 얼굴 (진단 H-11). Shared with the pending row so an optimistic echo
 * sits on the same grid.
 *
 * 진단이 실측한 결함 셋이 여기서 닫힌다:
 *
 *  1. **24px 정사각 이니셜은 아바타로 읽히지 않았다.** 캡처에서 워크스페이스
 *     스위처의 「곽」과 메시지 아바타의 「곽」이 같은 크기·같은 모양으로 충돌했다.
 *     이제 `AVATAR_SIZE`(32)이고, 그 값과 근거는 코어에 있다.
 *  2. **이니셜이 uuid 첫 글자가 될 수 있었다** — `name.slice(0, 1)` 에 명부에서
 *     못 찾은 작성자의 uuid 앞 8자가 들어왔다. 이제 이니셜 판정은 코어가 하고,
 *     글자로 시작하지 않으면 이니셜을 **그리지 않는다**: 모르는 것을 아는 척하지
 *     않는 자리다.
 *  3. **`avatarUrl` 경로가 아예 없었다** — 타입에만 있고 소비처도 `<img>` 도 0.
 *     이제 실을 수 있는 주소면 그린다. 「실을 수 있는가」를 코어가 먼저 판정하는
 *     이유는 배포 CSP(`img-src 'self' data:`)가 다른 오리진을 **조용히** 거절해
 *     깨진 상자만 남기기 때문이다.
 *
 * 정체는 색과 **모양** 둘로 나른다(`AVATAR_SHAPE`): 사람은 원, 에이전트는 둥근
 * 사각. 색만으로 가르면 색각 이상이 있는 사람에게 구분이 없다. 모르는 작성자는
 * 사람 쪽 모양을 빌리되 정체 색을 쓰지 않는다 — 모양은 색보다 약한 주장이다.
 *
 * `aria-hidden`은 그대로다. 이름은 바로 옆 작성자 줄이 글자로 말하고, 아바타가
 * 그것을 한 번 더 읽으면 보조기술은 모든 행에서 이름을 두 번 듣는다.
 */
export function Avatar({
  member,
  className,
  testId = "row-avatar",
  faceSize = AVATAR_SIZE,
}: {
  member: RosterMember | null;
  /**
   * 그려지는 한 변(px). `className`으로 크기를 바꾸는 호출처는 **같은 값**을 여기에 넘긴다 — 기본 신원(코메토)의
   * 그림 종류가 이 값으로 갈린다(32 이상 배지, 미만 작은 마크, #6826). 넘기지 않으면 기본 `size-8`(32)이다.
   */
  faceSize?: number;
  /** 같은 얼굴을 다른 자리(스레드 요약 줄의 겹친 얼굴)에서 세는 시험이 행 아바타와 섞이지 않게 한다. */
  testId?: string;
  /**
   * 크기를 바꾸는 호출처용(타임라인 행이 대화 밀도의 아바타 크기를 넘긴다, AP-2a #4189).
   * 기본은 `size-8`(32)이고 같은 `size` 그룹의 클래스가 오면 `cn`이 나중 것을 남긴다.
   */
  className?: string;
}) {
  const identity = avatarIdentity(
    member,
    typeof location === "undefined" ? null : location.origin
  );
  // 업로드된 사진은 베어러가 있어야 읽힌다. 받는 동안과 실패 때는 이니셜이 서 있고,
  // 상자(size-8)가 고정이라 이미지가 들어와도 자리는 움직이지 않는다.
  const uploaded = useMemberAvatar(identity.contentPath ?? undefined);
  const imageSrc = identity.imageUrl ?? uploaded;
  const brandFace = defaultIdentityFace(member, identity, faceSize);
  const officialMark = agentBrandFace(member, identity);
  const initial = identity.fallback.kind === "initial" ? identity.fallback.text : null;
  return (
    <span
      aria-hidden="true"
      data-testid={testId}
      data-avatar-kind={identity.kind}
      data-face-size={faceSize}
      data-brand-face={brandFace ?? officialMark ?? undefined}
      className={cn(
        // size-8 = AVATAR_SIZE(32). 두 값이 갈라지면 `avatarSize.test.ts`가 붉다.
        "flex size-8 items-center justify-center overflow-hidden text-meta font-semibold",
        className,
        identity.kind === "agent" ? "rounded-agent-face" : "rounded-full",
        // 모르는 작성자(unknown)는 점선 테두리 + 흐린 글자: 이름도 이니셜도 주장하지 않는다 (#4148).
        officialMark !== null
          ? AGENT_BRAND_SURFACE[officialMark]
          : avatarSurfaceClass(identity.kind, member?.id, imageSrc !== null, brandFace !== null)
      )}
    >
      {brandFace !== null ? (
        // 기본 신원(코메토)의 얼굴 — 틀 · 채움은 이 상자 그대로, 안쪽만 그림이다(#6826).
        <DefaultIdentityFace face={brandFace} fallback={initial} />
      ) : officialMark !== null ? (
        <AgentBrandFace brand={officialMark} fallback={initial} />
      ) : imageSrc !== null ? (
        <img
          src={imageSrc}
          alt=""
          // 옛 `avatarUrl`(외부 주소일 수 있다)이 우리 주소를 Referer 로 새기지 않게.
          referrerPolicy="no-referrer"
          // 상자를 채우되 비율은 지킨다. 정사각이 아닌 사진이 늘어나면 그 얼굴은
          // 그 사람이 아니다.
          className="size-full object-cover"
        />
      ) : identity.fallback.kind === "initial" ? (
        identity.fallback.text
      ) : (
        // 모른다. 글자를 그리지 않고 자리만 지킨다 — 이 자리에 들어갈 「?」는
        // 물음이 아니라 잡음이고, 옆 줄이 이미 uuid 앞자리를 이름 자리에 쓰고
        // 있으므로 같은 사실을 두 번 말하게 된다.
        <span className="size-2 rounded-full bg-line-strong" />
      )}
    </span>
  );
}

/**
 * Everything the row needs to act on its message (B11). Optional as a whole:
 * the work-session panel reuses `MessageRow` to render an event log, and an
 * event card is not something anyone reacts to or edits.
 */
export interface MessageRowActions {
  /** Whose "mine" this is — drives both the chips and the author-only actions. */
  myMemberId: string;
  /** Chips for THIS message, already derived (see `chipsFor`). */
  chips: ReactionChip[];
  /** Toggle one emoji. Optimistic upstream; a failure is reported back here. */
  onToggleReaction: (message: Message, emoji: string) => Promise<void> | void;
  /**
   * 이슈 #1112 — whether THIS message is pinned, already derived (see
   * `isPinned`). Passed in rather than looked up here for the same reason
   * `chips` is: the row must not hold the channel's whole pin map, or every pin
   * anywhere re-renders every row.
   */
  pinned: boolean;
  /** Pin or unpin. The direction is `pinned`'s; a failure is reported here. */
  onTogglePin: (message: Message) => Promise<void> | void;
  onEditMessage: (message: Message, body: string) => Promise<void>;
  onDeleteMessage: (message: Message) => Promise<void>;
  onRemoveUnfurls?: (message: Message) => Promise<void>;
}

type AuthorProfile = { label: string; onOpen: (anchor: HTMLElement) => void };

/** 사진 누름 = 글쓴이 프로필 열기. 줄 꼴 거터와 말풍선 사진이 같은 단추다(툴팁 없음 #5965, 이름은 `aria-label`). */
function AvatarProfileButton({ testId, agent, profile, children }: { testId: string; agent: boolean; profile: AuthorProfile; children: ReactNode }) {
  return (
    <button type="button" data-testid={testId} data-row-action="" aria-label={profile.label} onClick={(event) => profile.onOpen(event.currentTarget)} className={cn("press focus-visible:focus-ring", agent ? "rounded-sm" : "rounded-full")}>
      {children}
    </button>
  );
}

/** 말풍선 꼴의 한 줄(ADR-0189 증보 8 D-2): 상대 사진 칸 · 말풍선 · 시각. 줄 꼴과 넓은 카드는 감싸지 않는다. */
export function BubbleLine({ view, plain, author, atMs, aside, bar, rx, bare, openProfile, end, children }: { view?: BubbleView; plain: boolean; author: RosterMember | null; atMs: number | null; aside?: ReactNode; bar?: ReactNode; rx?: ReactNode; bare?: boolean; openProfile?: AuthorProfile; /** 시각 다음, 줄의 맨 끝. */ end?: ReactNode; children: ReactNode }) {
  // `plain`: 본문이 없는 글(첨부만 · 쉬는 카드)에 빈 말풍선을 세우지 않고, 고치는 중인 편집 칸은 내 말풍선의 색 다시 묶기 밖에 둔다.
  if (!view || plain || view.content === "fullCard") return <>{children}</>;
  return (
    <div className="bubble-line" data-testid="bubble-line">
      {view.side === "other" && (
        <span className="bubble-avatar">
          {/* 사진 누름은 줄 꼴의 거터 사진과 같은 프로필 열기다(#6966). 따로 선 단추는 두지 않는다. */}
          {view.avatarSize > 0 &&
            (openProfile ? (
              <AvatarProfileButton testId="bubble-avatar-profile" agent={author?.kind === "agent"} profile={openProfile}>
                <Avatar member={author} className="size-bubble-avatar" faceSize={view.avatarSize} testId="bubble-avatar" />
              </AvatarProfileButton>
            ) : (
              <Avatar member={author} className="size-bubble-avatar" faceSize={view.avatarSize} testId="bubble-avatar" />
            ))}
        </span>
      )}
      {/* 올렸을 때의 막대(D-3b)는 말풍선 위 모서리에 걸쳐 화면 가운데 쪽으로 뻗는다: 말풍선을 싼 닻에 서고, 색 다시 묶기(`.bubble-shape`) 밖이다. */}
      <div className="bubble-anchor" data-bubble-anchor="">
        <div className="bubble-shape" data-testid={bare ? "bubble-bare" : "bubble-shape"} data-bubble-bare={bare ? "" : undefined} data-bubble-join={view.joins.join(" ") || undefined} data-bubble-content={view.content}>
          {children}
        </div>
        {bar}
        {/* 반응 알약(R-1)은 닻의 아래 모서리에 걸린다. 막대 다음이라 행 로빙 차례(사진 → 막대 → 알약)는 줄 꼴과 같은 「막대 → 칩」이다. */}
        {rx}
      </div>
      {/* 보내는 중 줄의 시계 · 점 · 실패 아이콘(#6966): 내 말풍선 바로 옆(폰 규칙, 보내기 3판), 시각은 그 바깥. */}
      {aside !== undefined && <span className="bubble-send-slot">{aside}</span>}
      {/* 시각은 DOM에 늘 있고 같은 분의 마지막 글에서만 보인다(줄 꼴의 거터 시계와 같은 원칙, 숨김은 opacity). */}
      {atMs !== null && (
        <time dateTime={new Date(atMs).toISOString()} data-numeric data-testid="bubble-time" data-shown={view.showTime ? "" : undefined} className="bubble-time text-meta font-medium text-ink-muted">
          {timeLabel(atMs)}
        </time>
      )}
      {end}
    </div>
  );
}

export function TypingRow({ item, bubble, directory }: { item: TypingItem; bubble?: BubbleView; directory: Directory }) {
  const messageAvatarSize = useMessageAvatarSize();
  const author = memberFor(directory, item.authorMemberId);
  const [name] = item.names;
  const many = item.names.length > 2;
  const parts = typingLineParts(useFormatMessage(), item.names);
  const head = !many && (bubble ? bubble.showName : item.startsGroup);
  return (
    <div
      aria-hidden="true"
      data-testid="typing-row"
      data-typing-closing={item.closing || undefined}
      data-bubble-side={bubble?.side}
      data-bubble-shape={bubble?.shape}
      data-bubble-flush={bubble?.flush ? "" : undefined}
      data-bubble-after-thread={bubble?.afterThread ? "" : undefined}
      data-bubble-after-reactions={bubble?.afterReactions ? "" : undefined}
      className={bubble ? "bubble-row" : cn("flex gap-2 mx-1 px-3", item.startsGroup ? ROW_GROUP_START_PAD_CLASS : ROW_CONTINUATION_PAD_CLASS)}
    >
      {!bubble && (
        <div className={cn("shrink-0", MESSAGE_AVATAR_GUTTER_CLASS)}>
          {head && <Avatar member={author} className={MESSAGE_AVATAR_SIZE_CLASS} faceSize={messageAvatarSize} />}
        </div>
      )}
      <div data-row-body="" className="min-w-0 flex-1">
        {head && (
          <div className={bubble ? "bubble-name flex min-w-0 font-semibold text-ink-muted" : MESSAGE_HEAD_CLASS}>
            <span className={bubble ? "truncate" : "truncate text-body font-semibold"}>{name}</span>
          </div>
        )}
        <BubbleLine view={bubble} plain={false} author={author} atMs={null}>
          <p className={cn(MESSAGE_BODY_CLASS, "typing-dots flex items-center text-ink-muted")}>
            {many && parts ? (
              <>
                <span className="min-w-0 truncate">{parts.lead.map(p => p.text).join("")}</span>
                <span className="whitespace-pre" data-numeric>{parts.tail}</span>
              </>
            ) : <RespondingDots human />}
          </p>
        </BubbleLine>
      </div>
    </div>
  );
}

export interface MessageRowRemindRequest {
  readonly message: Message;
  readonly preview: string;
  readonly opener: DialogFocusTarget;
}

/**
 * 한 줄. 여기는 **가릴지 정하는 문**이고 그리는 것은 아래 둘이다(ADR-0241 D5): 가린 글은 `HiddenRow`(본문 · 이름 · 첨부를 받지 않는다),
 * 그 밖은 `OpenMessageRow`. 이 문이 줄의 안쪽이 아니라 바깥에 있어서, 이 줄을 빌려 쓰는 자리(대화 · 스레드 · 바로 시키기)는 저절로 가려진다.
 */
export function MessageRow(props: Omit<Parameters<typeof OpenMessageRow>[0], "reveal"> & {
  /** 이 방에서 펼친 글(목록이 든다). 없으면 이 줄이 스스로 든다. */
  reveal?: Reveal;
}) {
  const { message } = props;
  const verdict = useHiddenVerdict()(message.id, message);
  const alone = useReveal(message.id);
  const reveal = props.reveal ?? alone;
  // 보이던 글이 이 자리에서 가려졌으면 글이 무늬로 녹는다. 목록이 새로 세운 줄은 처음부터 무늬다.
  const wasShown = useRef(false);
  const run = props.hidden ?? (verdict === null || verdict === "unknown" ? undefined : soleRun(message, reveal, verdict));
  if (verdict !== null && run?.open !== true) {
    return <HiddenRow message={message} run={run} bubble={props.bubble} fresh={wasShown.current} reveal={reveal} />;
  }
  wasShown.current = true;
  return <OpenMessageRow {...props} hidden={run} reveal={reveal} />;
}

function OpenMessageRow({
  message,
  hidden,
  reveal,
  startsGroup,
  bubble,
  directory,
  actions,
  pausedRepeat,
  deletedRepeat,
  deletedFoldedIds,
  unfurls = [],
  runEnded = false,
  onOpenThread,
  onQuoteMessage,
  onJumpToMessage,
  quoteLookup,
  aboveMessageId,
  onOpenWorkSession,
  onResend,
  showRollup = true,
  rollup: listRollup,
  playEntrance = false,
  onEntranceConsumed,
  sendArriveKey,
  runStatus,
  onExpandAsk,
  standingCards,
  showThought = false,
  railSpeaks = false,
  oneToOne = false,
  agentSide = false,
  answered = false,
  saidHere,
  channelKind,
  channelArchived = false,
  onOpenRemind,
  signalHandlers,
  channels,
  resolvedOriginRefs,
  originRefFailed,
  viewerMemberId,
}: {
  message: Message;
  /** 가린 글을 펼친 줄이면 그 묶음. 이름 옆에 표시(깃발 · 금지)가, 끝 줄에 「다시 가리기」가 선다. */
  hidden?: HiddenRun;
  reveal: Reveal;
  startsGroup: boolean;
  /** 말풍선 꼴의 자리(목록이 코어 `bubbleLayout`으로 정해 넣는다, 줄 보기면 없음). 없으면 줄 꼴 그대로다. */
  bubble?: BubbleView;
  directory: Directory;
  actions?: MessageRowActions;
  /**
   * 보는 사람. 행동(`actions`)을 싣지 않지만 카드에 답하는 자리(「바로 시키기」 칸, #8125)가 넣는다: 승인 · 제안 카드가 「나에게 온
   * 것」인지는 이 값으로 정한다. `actions`가 있으면 그쪽이 이긴다.
   */
  viewerMemberId?: string;
  channelKind?: Channel["kind"];
  channelArchived?: boolean;
  /**
   * 이 「일시정지」 알림이 대신하는 알림 수 (goal P3 1-2, model.ts
   * `foldPausedNotices`). 앞선 반복은 그려지지 않고 이 줄 하나만 남으므로, 몇 번이
   * 응답 없이 지나갔는지는 이 줄이 말해야 한다.
   */
  pausedRepeat?: number;
  /**
   * 이 묘비가 자기를 포함해 대신하는 삭제 메시지 수 (감사 M-1, 코어
   * `deletedFold.ts`). 접기 판정은 목록이 하고 이 행은 그 결과를 말하기만 한다.
   */
  deletedRepeat?: number;
  /**
   * 이 행 **안으로** 접혀 들어간 메시지들의 id.
   *
   * 화면에는 나가지 않는다. DOM에 나가는 이유는 **항법** 하나다: 삭제 원본을
   * 가리킨 인용 점프가 그 원본의 행을 못 찾았을 때, 「그 메시지를 대신해 서 있는
   * 행」을 이 속성으로 찾는다(`inbox/anchor.ts`의 대리 착지 — 폰이 U4-5 H-1에서
   * 고친 거짓 지시가 웹에서 재현되지 않게 하는 자리다).
   */
  deletedFoldedIds?: readonly string[];
  /** ADR-0170 projection for this row; failed/blocked are kept for quiet render. */
  unfurls?: readonly MessageUnfurl[];
  /**
   * ADR-0155 — 이 메시지를 쓴 run 이 **끝난 것을 보았는가**.
   *
   * 목록이 넣는다(`Timeline`). 행이 직접 스토어를 구독하면 아무 run 이나 끝날 때
   * 화면의 모든 줄이 다시 그려진다. 기본값 `false` 는 「모른다」이고, 모를 때
   * 아무 말도 하지 않는 것이 이 판정의 보수적인 쪽이다 — 스레드 패널이나 작업
   * 패널처럼 레일을 읽지 않는 표면은 이 값을 넣지 않는다.
   */
  runEnded?: boolean;
  onOpenThread?: (message: Message) => void;
  /**
   * ADR-0148 - pin this row to the composer as a quote. Absent on surfaces with
   * no composer to pin to (the work-session event log), and the action is then
   * not offered at all rather than offered and dead.
   */
  onQuoteMessage?: (message: Message) => void;
  /**
   * 인용 블록을 눌러 원본으로 점프한다. 채널 표면이 이미 가진 앵커 기계를 그대로
   * 쓴다(`features/inbox/anchor.ts`), 그래서 못 찾았을 때의 문장도 이미 있는
   * 그것이다.
   */
  onJumpToMessage?: (messageId: string, seq: number | null) => void;
  /**
   * 실시간으로 도착한 인용 답글의 원본을 **화면에 이미 있는 행**에서 찾는다.
   *
   * `message.new`에는 원문이 실리지 않는다(ADR-0148 규칙 3: outbox 행에 본문을
   * 실으면 그게 곧 금지된 스냅샷이다). 그래서 라이브 인용은 이 조회로 풀리고,
   * 조회가 없거나 못 찾으면 블록은 「이 화면에 없습니다」라고 말한다 - 어느 경로도
   * 네트워크를 다시 때리지 않는다.
   */
  quoteLookup?: (messageId: string) => Message | undefined;
  /**
   * 같은 목록에서 이 행 **바로 위에 그려진** 메시지의 id (#5357, 코어 `messageAboveIds`).
   *
   * 에이전트의 답이 이 메시지를 가리키면 인용 블록은 바로 위의 말을 한 번 더 보여 줄 뿐이라 그리지 않는다(코어 `isQuoteRedundant`가
   * 판정하고 폰이 같은 함수를 쓴다). 목록이 넣는다 — 이웃은 접기·가리기를 다 거친 목록에서 세야 맞아서 행이 혼자 알 수 없다. 넣지 않으면
   * (갤러리·받은 편지함·작업 로그) 「모른다」이고 인용은 늘 그린다.
   */
  aboveMessageId?: string;
  onOpenWorkSession?: OpenWorkSession;
  /** Re-send a row the server marked `failed` (the composer's send path). */
  onResend?: (message: Message) => Promise<void> | void;
  /**
   * 이 행이 「답글 N개 · 마지막 …」을 그리는가 (goal RN-U2).
   *
   * 채널 타임라인에서는 참이다. 그 줄은 목록을 훑는 사람에게 **"여기 스레드가
   * 있다"** 를 알리는 유일한 장치이고, 없으면 답글이 달렸다는 사실이 목록 어디에도
   * 남지 않는다.
   *
   * 스레드 패널에서는 거짓이다 (RN-U2와 같은 제품 규칙을 웹에도 적용): 이미 스레드를
   * 열어 둔 상태에서는 답글이 달릴 때마다 개수 표시가 갱신되는 것이 중복 정보이자
   * 시각적 잡음이다. 이미 그 스레드 안에 있는 사람에게 그 줄이 나르는 정보는 0이다.
   *
   * **`onOpenThread` 와는 다른 축이다.** goal P3 1-1 이 그 핸들러가 없을 때 이 줄을
   * 버튼에서 글로 내린 것은 옳았지만(죽은 컨트롤을 없앴다), 그리는 조건 자체는
   * `rollup` 하나였으므로 글이 되어서도 계속 그려졌다. 문제는 눌리느냐가 아니라
   * **그 줄이 여기서 할 말이 없다**는 것이었고, 여기서 끊는 것이 그 조건이다.
   */
  showRollup?: boolean;
  /**
   * 목록이 이미 든 새 답글을 서버 요약 위에 얹어 만든 요약 줄의 값(#5008, 코어 `liveThreadRollup`).
   * 서버 요약(`message.thread`)은 페이지를 읽은 때의 스냅샷이라, 그 뒤 실시간으로 온 답글은 이 값으로만 줄에 닿는다.
   * 생략하면(`undefined`) 서버 요약을 그대로 읽는다 — 목록 밖의 마운트(받은 편지함 등)는 지금 그대로이고, `null`은
   * 「이 루트에는 요약이 없다」로 읽는다. 그릴지는 여전히 `showRollup`이 정한다.
   */
  rollup?: ThreadRollup | null;
  /**
   * ADR-0179 D3. True only when this row entered as a live other-user
   * arrival. Default false: REST, work log, fixtures.
   */
  playEntrance?: boolean;
  /** Parent consumes the grant on the first painted frame (flash-unmount keeps it). */
  onEntranceConsumed?: () => void;
  /** 이 글이 이 화면의 메아리였으면 그 `clientMsgId`(목록이 `echoPins`로 넣는다). 메아리의 등장(S-3)이 도는 중이면 남은 만큼을 이어 받는다. */
  sendArriveKey?: string;
  /**
   * #3824 — 내가 보낸 이 메시지가 일으킨 run들(서버 진행 읽기). 목록이 넣는다(`Timeline`):
   * 행이 직접 스토어를 구독하면 아무 run이나 바뀔 때 모든 줄이 다시 그려진다. 넣지 않으면
   * (남의 메시지·스레드 패널·작업 로그) 줄이 없다. 빈 배열은 「아직 없음」이다.
   */
  runStatus?: readonly AgentRunProgress[];
  /**
   * 부른 글 아래 한 장이 서는 run들(소문자 id, #8075). 타임라인이 정한다. 없으면(에이전트 DM · 스레드 패널) 장이 서지 않는 자리라
   * 칩과 예외 줄이 예전대로 말한다.
   */
  standingCards?: ReadonlySet<string>;
  onExpandAsk?: () => void;
  /** 요청 스레드 또는 답이 대화에 바로 서는 곳(`dmAnswersInTalk`)에서만 생각 줄을 세워요. */
  showThought?: boolean;
  /**
   * 답이 대화에 바로 서는 곳이다(에이전트와의 1:1 #8126, 두 사람과 에이전트 #8097): 일하는 동안의 말은 입력창 위 줄 하나가 하고, 승인은 승인 카드가 묻고,
   * 이 글 아래에는 끝난 한 줄만 선다. 미리 비워 두는 자리도 없어서 글 사이가 사람과의 1:1과 같다. 스레드에 선 답이 있으면 스레드 줄은 여기서도 그대로 선다.
   */
  railSpeaks?: boolean;
  /** 이 글을 받는 에이전트와 둘만의 대화다. 자고 있다는 줄이 이름을 되풀이하지 않는다(#8092). */
  oneToOne?: boolean;
  agentSide?: boolean;
  /** 이 글이 시킨 일의 답이 이미 섰다(`answeredRuns`). 끝난 한 줄이 설 자리를 답과 함께 연다. */
  answered?: boolean;
  /** 사람들의 대화에 답이 바로 선 run들의 id(빈칸으로 이음). 그 답이 끝을 말하므로 끝난 한 줄도 그 자리도 없다. 답이 아직이거나 멈춤 · 실패면 남는다. */
  saidHere?: string;
  /** 가상 목록 바깥에서 알림 다시 받기 상자를 소유할 때 넘긴다(#6587). */
  onOpenRemind?: (request: MessageRowRemindRequest) => void;
  /** 신호 글(ADR-0235, #7468) 조작·원문 보기 핸들러와 멤버십 문맥. */
  signalHandlers?: SignalRowHandlers;
  channels?: readonly Channel[];
  resolvedOriginRefs?: ReadonlyMap<string, readonly ResolvedMessageRef[]>;
  originRefFailed?: boolean;
}) {
  // 대화 밀도의 아바타 한 변(28 · 32 · 36) — `size-message-avatar`와 같은 값을 코어 표에서 읽어 얼굴 판정에 넘긴다(#6826).
  const messageAvatarSize = useMessageAvatarSize();
  const entrance = useConversationEntrance(playEntrance, onEntranceConsumed);
  const [resending, setResending] = useState(false);
  const wordDrafts = useContext(WordDraftContext);
  const [editing, setEditing] = useState(false);
  const [editPending, setEditPending] = useState(false);
  const [editError, setEditError] = useState<string | readonly string[] | null>(null);
  // #5191 — 밖(입력칸의 ↑ 키)에서 온 「고쳐 줘」 요청: 이 행을 가리키면 이 행이 받아 자기 편집기를 연다(`editRequest.ts`).
  const editRequests = useContext(EditRequestContext);
  const reports = useHidden();
  const { locked } = useRoomDoor();
  const handledEditNonce = useRef<number | null>(null);
  // 지금 열린 편집기를 연 요청. 끝날 때(저장·취소) 요청한 쪽에 알려 초점을 돌려주게 한다. 메뉴로 연 편집기는 null이다.
  const editOpenedBy = useRef<number | null>(null);
  const [deletePending, setDeletePending] = useState(false);
  // One slot for the failures that have nowhere else to sit (a reaction, a
  // delete). B8: a Korean sentence, never the wire string, and never a toast —
  // the message lives where the problem is.
  const [rowError, setRowError] = useState<string | null>(null);
  const [rowAnnouncement, setRowAnnouncement] = useState("");
  const timelineLive = useTimelineLive();
  const [neighborBannerOpen, setNeighborBannerOpen] = useState(false);
  // The three overlays a row can raise. Local because they are per-row and
  // transient: hoisting them would make the timeline re-render every message
  // when one of them opens a sheet.
  const [sheetOpen, setSheetOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerOpener, setPickerOpener] = useState<HTMLElement | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [remindOpen, setRemindOpen] = useState(false);
  const [remindError, setRemindError] = useState<string | null>(null);
  const { workspaceId, session } = useSession();
  const reminderMutations = useReminderMutations(workspaceId);
  const markUnread = useMarkUnread(workspaceId);
  const formatMessage = useFormatMessage();
  // 대화 안 찾기(#6676)가 지금 서 있는 글. 찾은 말의 강조가 이 표시를 읽는다. 찾아간 순간 한 번 물드는 것은 `inbox/anchor`가 한다(#8092).
  const foundId = useContext(FindHighlightContext)?.activeMessageId;
  const foundHere = foundId != null && uuidEq(message.id, foundId);
  const [actionMenuOpen, setActionMenuOpen] = useState(false);
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [rowHovered, setRowHovered] = useState(false);
  const [rowFocused, setRowFocused] = useState(false);
  const openMemberProfile = useOpenMemberProfile();
  const author = memberFor(directory, message.authorMemberId);
  const signal = useMemo(() => parseSignalMessage(message), [message]);
  const isAgent = signal === null && author?.kind === "agent";
  const name = signal?.addressLabel ?? author?.displayName ?? formatMessage(missingMemberLabelKey(directory));
  // 팀이 함께 쓰는 에이전트에는 주인이 뜻이 없다. 사람이 데려온 비서만 주인의 이름을 단다(#8126).
  const owner = isAgent && author ? agentOwnerName(author, directory) : null;
  const viewerId = signalHandlers?.viewerMemberId ?? actions?.myMemberId ?? session?.member.id ?? null;
  const viewerMember = viewerId ? memberFor(directory, viewerId) : null;
  const viewerIsGuest = (signalHandlers?.viewerRole ?? viewerMember?.role) === "guest";
  const originStub = startsGroup ? originRefStub(message) : null;
  const originResolved = originStub !== null ? resolvedOriginRef(message, resolvedOriginRefs) : null;
  const resolvedViewer =
    signal === null
      ? null
      : resolveSignalViewerMembership({
          workspaceId,
          channelId: message.channelId,
          viewerMember,
          sessionMember: session?.member ?? null,
          viewerIdOverridden: signalHandlers?.viewerMemberId !== undefined,
          hostChannelActive: signalHandlers?.isChannelActiveMember,
        });
  const effectiveSignalHandlers: SignalRowHandlers | undefined =
    signal === null || resolvedViewer === null
      ? undefined
      : {
          workspaceId,
          viewerMemberId: resolvedViewer.viewerMemberId,
          viewerRole: signalHandlers?.viewerRole ?? resolvedViewer.viewerRole,
          viewerIsAgent: signalHandlers?.viewerIsAgent ?? resolvedViewer.viewerIsAgent,
          viewerIsHuman: signalHandlers?.viewerIsHuman ?? resolvedViewer.viewerIsHuman,
          viewerStatus: signalHandlers?.viewerStatus ?? resolvedViewer.viewerStatus,
          viewerWorkspaceId: signalHandlers?.viewerWorkspaceId ?? resolvedViewer.viewerWorkspaceId,
          isChannelActiveMember: resolvedViewer.isChannelActiveMember,
          signalState: signalHandlers?.signalState,
          onJumpToMessage:
            signalHandlers?.onJumpToMessage ??
            (onJumpToMessage ? (id) => onJumpToMessage(id, null) : undefined),
          onPauseSignal: signalHandlers?.onPauseSignal,
          onTakeOverSignal: signalHandlers?.onTakeOverSignal,
          onRevertSignalDecision: signalHandlers?.onRevertSignalDecision,
          onLoadSignalRaw: signalHandlers?.onLoadSignalRaw,
        };
  const deleted = message.state === "deleted";
  // 에이전트를 부른 메시지(누가 불렀든, #4619): 칩이 서는 행이다. 칩이 있는 머리 줄은 줄바꿈이 없고, 머리 줄이 없는
  // 이어지는 행에서는 시각이 서는 거터 칸에 아이콘 칩이 선다.
  const hasRunChip = runStatus !== undefined && runStatus.length > 0;
  const hasRequestBundle = runStatus?.some((run) => runBundleSnapshot(run) !== undefined) ?? false;
  // 장이 선 run은 칩 · 작업 중 칩으로 한 번 더 말하지 않는다. 글 아래 줄이 「앞에 n건」을 말하는 run(ADR-0245 CQ7)과, 1:1에서 입력창 위 줄이
  // 말하는 run(#8126)도 같다. 머리 줄의 모양은 run이 있느냐가 정하므로 칩이 져도 그대로다.
  const carded = (run: AgentRunProgress) => standingCards?.has(run.id.toLowerCase()) === true;
  const railed = (run: AgentRunProgress) => (railSpeaks && railSpeaksFor(run)) || assistantOnRail(run, directory, railSpeaks || standingCards !== undefined);
  const said = (run: AgentRunProgress) => saidHere?.split(" ").includes(run.id) === true;
  // 1:1에서 실패 · 시간 초과로 끝난 일은 예외 줄 하나가 말한다(걸린 시간까지): 끝난 한 줄을 또 세우면 이름이 두 번 선다.
  const excepted = (run: AgentRunProgress) => railSpeaks && runException(formatMessage, run, Date.now()) !== null;
  // 답과 함께 비워 둔 칸(아래 `request-thought-reserved`). 일이 끝나 그 자리를 줄이 물려받을 때, 한 일이 없어 줄이 서지 않아도 칸을 접지 않는다: 접으면 답이 선 뒤에 글이 한 번 더 움직인다.
  const keptSlots = useRef(new Set<string>());
  const keepsSlot = (run: AgentRunProgress) => railed(run) && answered && !said(run) && run.ours === undefined;
  runStatus?.filter(keepsSlot).forEach((run) => keptSlots.current.add(run.id));
  const chipRuns = runStatus?.filter((run) => !carded(run) && !railed(run) && !(showThought && run.ours !== undefined));
  const hasCard = runStatus?.some(carded) === true;
  const receiptRunId = receiptRunIdFor({
    message,
    isAgent,
    deleted,
    provided: isSurfaceProvided("teamMemory"),
  });
  const failed = message.state === "failed";
  // 살릴 본문이 실제로 있는가 (이슈 #1465 → #1478). 자격(`keepsBody`)과 다른
  // 물음이고, 왜 `trim()`인지와 부재·빈 문자열·공백이 각각 몇 픽셀이었는지는
  // 코어의 `features/timeline/bodySlot.ts`에. 폰이 같은 함수를 부른다.
  const hasBody = hasRenderableBody(message.body);
  // 화면에 서는 글(#8136). 양식으로 부탁한 이모티콘은 사람에게 한 줄이고, 복사와 액션 시트도 보이는 그 글이다. 고치기는 보낸 원문을 연다.
  const shownBody = makeRequestLine(formatMessage, message) ?? message.body ?? "";
  // Same meaning as the phone action sheet: only the author's raw markdown,
  // and never an empty string or a tombstone. The shared hook is also what the
  // settings CopyButton uses; the hook owns the 「복사됨」 clock
  // (`COPY_FEEDBACK_MS` = `INLINE_CONFIRM_MS`).
  const canCopy = Boolean(actions) && !deleted && hasBody;
  const { copied, copy: copyMessage } = useClipboardCopy(shownBody);
  // UX-D3: a persisted row already has a HashRouter landing (`?msg=`+`seq=`).
  // Failed local sends and tombstones do not. Those URLs would open a hole.
  const canCopyLink =
    Boolean(actions) && !deleted && message.state !== "failed";
  const { copied: copiedLink, copy: copyMessageLink } = useClipboardCopy(
    messageShareUrl(message.channelId, message.id, message.seq, {
      origin: absoluteApiBase(),
      pathname: window.location.pathname,
    })
  );
  const locale = useLocaleService();
  const renotifyState = useMentionRenotifyForMessage(message.channelId, message.id);
  const renotifyNowMs = Date.now();
  const renotifyEval = actions
    ? evaluateMentionRenotify({
        message,
        selfMemberId: actions.myMemberId,
        channelKind,
        channelArchived,
        directory,
        nowMs: renotifyNowMs,
        alreadyRequested: renotifyState.alreadyRequested,
        rateLimitUntilMs: renotifyState.rateLimitUntilMs,
      })
    : ({ status: "hidden" } as const);
  const renotifyMenuItem = buildMentionRenotifyMenuItem(
    renotifyEval,
    locale,
    renotifyNowMs,
    {
      pending: renotifyState.notice?.phase === "pending",
      unsupported: renotifyState.unsupported,
    }
  );
  const renotifyInline =
    renotifyState.notice !== null
      ? buildMentionRenotifyInlineCopy(renotifyState.notice, locale, renotifyNowMs)
      : null;

  const copyState = {
    canCopy,
    copied,
    canCopyLink,
    copiedLink,
    pinned: Boolean(actions?.pinned),
    renotify: renotifyMenuItem,
  };
  // ADR-0151 — 서버가 완료된 것만 실어 준다. 없으면 빈 배열이고, 빈 배열은
  // `AttachmentList`가 아무것도 그리지 않는다.
  // 내가 부탁한 앱 아이콘 후보(#8158)는 맥 앱에서만 카드다. 그때 그림 넷은 카드 안에 선다.
  const iconPictures = isMacDesktop() ? myAppIconPicturesOf(message, author?.kind, session?.member.id) : null;
  const attachments = iconPictures === null ? message.attachments ?? [] : [];
  // 액션 시트·리마인더가 이 메시지를 가리킬 한 줄. 글이 없고 사진·파일만 있으면 개수로 말한다 (#4294):
  // 「내용 없는 메시지」는 사진이 달린 메시지에게 하는 말이 아니다. 리마인더는 이 줄을 저장해 두고
  // 목록에서 다시 보이므로 한 번 잘못 말하면 그 말이 남는다.
  const previewText =
    shownBody.trim() || attachmentPreviewLine((key, values) => formatMessage(key, values as never), attachments) || formatMessage(PIN_EMPTY_BODY_KEY);
  const threadRow = showRollup ? (listRollup === undefined ? threadRollup(message) : listRollup) : null;
  // 장이 선 글의 답글 줄은 장 안에 선다: 답이 달리는 순간 새 줄이 생겨 대화가 밀리지 않는다.
  const rollup = hasCard ? null : threadRow;
  const showsDevMark = !deleted && message.sentVia === "dev";
  const showsEditedMark = message.state === "edited" && !editing;
  // 이슈 #1146 M3 — 이 행이 고정돼 있다는 흔적. 왜 그리는지·왜 이 줄인지·왜
  // accent가 아닌지는 코어의 `PIN_ROW_MARK` 독스트링에 있다.
  //
  // 지워진 행에는 그리지 않는다: 서버가 삭제와 함께 pin 행을 쓸어내므로 묘비가
  // 「고정됨」을 다는 창은 프레임이 도착하기까지의 몇 밀리초뿐이고, 그 몇 밀리초에
  // 하는 말은 이미 참이 아니다.
  const showsPinMark = Boolean(actions?.pinned) && !deleted;
  // ADR-0155 — 멈춘 답. 왜 이 낱말인지·왜 accent 가 아닌지는 코어의
  // `streamStop.ts` 헤더에 있다. 묘비에는 그리지 않는다: 저자가 지운 메시지에
  // 대고 「중단됨」이라고 말하는 것은 이미 없는 본문을 서술하는 것이다.
  const stopMarkKey = deleted ? null : streamStopMarkKey(message, runEnded);
  const stopMark = stopMarkKey === null ? null : formatMessage(stopMarkKey);
  // 하나로 접힌 반복 (goal P3 1-2). 한 번뿐이면 셀 것이 없으므로 아무 말도 하지
  // 않는다 — "1개"는 개수가 아니라 잡음이다.
  const repeatLabel =
    pausedRepeat !== undefined && pausedRepeat > 1
      ? formatMessage("timeline.message.pausedRepeat", { count: String(pausedRepeat) })
      : null;
  // Agent events render their structured body as a card in the SAME row (R-1
  // §4): tool runs, approvals, settled turn cost, and the ADR-0126 D2 code
  // artifacts. Which of those takes the slot, and what the winner has to carry
  // over from the loser, is decided by `rowPresentation` — a pure function with
  // its own tests, because this row got that precedence wrong once and turned
  // failing turns into clean diffs (rowModel.ts).
  //
  // Memoised because it is the one derivation in this row that is not O(1):
  // parsing a 700 line patch on every scroll-driven re-render is work the
  // virtualiser would pay for over and over. The message object is replaced
  // only when the server row changes, so it is the right key.
  // #5577 — 서버 결과 카드(턴 기록)는 작성자가 에이전트일 때만 선다: 종류는 멤버 목록에서 온다.
  const authorKind = author?.kind;
  const { card, artifact, artifactState, keepsBody } = useMemo(
    () => rowPresentation(message, authorKind),
    [message, authorKind]
  );
  const idleNotice = useMemo(() => workSessionIdleNotice(message), [message]);
  // 도우미가 넘기는 줄(ADR-0201 D5). 이 키를 보내지 않는 서버에서는 늘 null 이다.
  const teamAiDelegate = useMemo(() => teamAiDelegateFor(message), [message]);
  // 도우미 답의 꼬리(ADR-0201 v2): 찾아본 것 · 출처. 칸이 없으면 null.
  // 같은 꼬리에 「쓴 앱」 줄(E8·E10, #3950)이 붙는다: 보고가 있는 에이전트 답에만.
  const appsTail = useAppsTailContext(message, directory);
  const teamAiReply = useMemo(
    () => teamAiReplyMetaFor(formatMessage, message, appsTail, authorKind),
    [formatMessage, message, appsTail, authorKind]
  );
  // Hermes에 맡겨 끝낸 답(서버 소유 칩 칸, ADR-0201 v4 P8 · #5375): 칩·쓴 양 줄·그림 자리. 칸이 없으면 null.
  const delegatedAnswer = useMemo(() => teamAiDelegatedAnswerOf(message, authorKind), [message, authorKind]);
  const modelSwap = authorKind === undefined ? null : modelSwapText(formatMessage, message, authorKind);
  // 앱을 쓰다 막혔을 때의 한 문장(+ 행동 하나). 칸이 없으면 null.
  const appNotice = useAppNotice(message);
  // 서버가 GitHub 앱으로 보낸 알림이면 아랫줄이 「GitHub 알림」이라고 말한다(ADR-0205, #3955).
  // 작성자 id가 서버가 적은 `github_author_member_id` 와 같지 않으면 null이다(이름은 증거가 아니다).
  const githubNotice = useMemo(() => githubNoticeFor(message), [message]);
  // 맡길 원래 요청의 본문: 화면에 든 행이 먼저, 없으면 페이지에 동봉된 인용.
  const delegateSourceId = teamAiDelegate?.sourceMessageId ?? null;
  const delegateSourceBody =
    delegateSourceId === null
      ? null
      : (quoteLookup?.(delegateSourceId)?.body ??
        (message.replyTo !== undefined &&
        message.replyTo.id.toLowerCase() === delegateSourceId.toLowerCase()
          ? (message.replyTo.body ?? null)
          : null));
  // 에이전트가 제안한 연결 카드(#2948 GC-7, ADR-0186 G4). 본문은 그대로 두고 그
  // 아래에 선다. 모르는 모양은 null(본문만)이다.
  const SuggestionCard = useContext(CommandSuggestSlot);
  const threadSurfaceRoot = useContext(ThreadSurfaceRoot);
  const suggestion = useMemo(
    () => (SuggestionCard ? commandSuggestCard(message, directory) ?? appearanceSuggestionEnvelope(message, directory) : null),
    [SuggestionCard, message, directory]
  );
  // 코메토 카드 「바깥 에이전트 연결」(시안 E-4a). 위 판독기가 모르는 명령이라 전용 판독기가 따로 읽는다.
  const ExternalConnectCard = useContext(ExternalConnectSlot);
  const externalSuggestion = useMemo(
    () => (ExternalConnectCard && suggestion === null ? externalConnectSuggestion(message, directory) : null),
    [ExternalConnectCard, suggestion, message, directory]
  );
  // ADR-0148. 인용은 **받은 것으로** 그린다: 서버가 페이지에 동봉한 `replyTo`가
  // 있으면 그것, 없으면(라이브 프레임) 이미 로드된 같은 채널의 행. 어느 쪽도
  // 재조회가 아니고, 이 행에 fetch 씨앗이 아예 없다.
  const quote = resolveQuote(formatMessage, message, quoteLookup);
  // #5357 — 에이전트의 답이 바로 위 메시지를 가리키면 그 인용은 정보를 더하지 못한다. 그리는 마지막 걸음에서만 거르고 데이터는 건드리지 않는다.
  // #5381 — 스레드 화면(`ThreadSurfaceRoot`)에서 인용 대상이 그 스레드의 root면 그것도 같은 함수가 거른다: root는 맨 위 행으로 이미 서 있다(요청 고리 §4.2).
  const quoteRedundant = isQuoteRedundant(quote, {
    directory,
    authorMemberId: message.authorMemberId,
    aboveMessageId,
    ...(threadSurfaceRoot !== null ? { threadRootId: threadSurfaceRoot } : {}),
  });
  // 그려야 하는 인용(없으면 null). 답장 한 덩어리 카드의 머리다(#5381 Q4).
  const drawnQuote = quote !== null && !quoteRedundant ? quote : null;
  // 카드가 **본문을 싼다**: 보일 본문(묘비·글)이 있고 편집기·작업 중 안내가 자리를 차지하지 않을 때. 아니면 머리만 선 카드를 그린다
  // (첨부만 보낸 답장, 편집 중인 행). 본문이 없는 행에 구분선만 긋지 않는다.
  const quoteCardHoldsBody =
    drawnQuote !== null &&
    keepsBody &&
    idleNotice === null &&
    (deleted || (hasBody && !(editing && actions)));

  // What this row is allowed to offer. The server decides for real (403/400);
  // these only decide what to draw, and `onOpenThread` gates 답글 because a
  // reply with nowhere to open is a dead end.
  const available = {
    // 보관된 채널에서는 읽기 · 복사 · 고정 · 지우기만 남는다(서버가 나머지를 409로 거절한다, ADR-0229 R22).
    // 새 말을 할 수 없는 1:1에서는 답장 · 반응 · 고치기 · 고정하기가 빠지고 지우기 · 복사 · 고정 풀기는 남는다(ADR-0241 D11).
    reply: Boolean(actions && onOpenThread) && !channelArchived && !locked && canReplyToMessage(message),
    // 답글과 **다른 축**이다: 이미 답글인 행도 인용할 수 있다(규칙 1). 컴포저에
    // 걸 곳이 없는 표면에서는 내놓지 않는다.
    quote: Boolean(actions && onQuoteMessage) && !locked && canQuoteMessage(message),
    react: Boolean(actions) && !channelArchived && !locked && canReactToMessage(message),
    // 이슈 #1112. 작성자 관문이 없다 — 고정은 채널의 사실이고, 푸는 것도 누구나
    // 할 수 있다(서버가 같은 규칙을 강제한다).
    pin: Boolean(actions) && (!locked || Boolean(actions?.pinned)) && canPinMessage(message),
    remind: Boolean(actions) && canRemindMessage(message),
    markUnread: Boolean(actions) && canMarkUnreadMessage(message),
    edit: Boolean(actions) && !channelArchived && !locked && canEditMessage(message, actions?.myMemberId),
    delete: Boolean(actions) && canDeleteMessage(message, actions?.myMemberId),
    report: Boolean(actions) && reports.canReport && canReportMessage(message, actions?.myMemberId),
    block: Boolean(actions) && reports.canBlock && !deleted && canBlockMember(author, actions?.myMemberId) && !reports.blocks.some((one) => uuidEq(one.memberId, author?.id)),
  };
  const actionable =
    Boolean(actions) &&
    (hasAnyAction(available) || canCopy || canCopyLink);

  // #5191 — 요청이 이 행을 가리키면 편집기를 연다. 요청은 받는 즉시 비운다(같은 요청이 두 번 열리지 않게). 그 사이 이 행이
  // 지워졌거나 고칠 수 없게 됐다면 열지 않고 요청만 비운다 — 편집기가 열릴 자격은 메뉴의 「고치기」와 같은 판정이다.
  useEffect(() => {
    const request = editRequests?.request;
    if (!request || !actions) return;
    if (!uuidEq(request.messageId, message.id)) return;
    if (handledEditNonce.current === request.nonce) return;
    handledEditNonce.current = request.nonce;
    editRequests.consume(request.nonce);
    if (!canEditMessage(message, actions.myMemberId)) return;
    editOpenedBy.current = request.nonce;
    setEditError(wordDrafts?.get(message.id)?.words ?? null);
    setEditing(true);
  }, [editRequests, actions, message, wordDrafts]);

  /** 편집기를 닫는 문은 하나다: 저장 성공과 취소가 같이 지난다. 요청으로 열린 편집기였다면 요청한 쪽에 끝났다고 알린다. */
  const finishEdit = () => {
    wordDrafts?.delete(message.id);
    setEditing(false);
    setEditError(null);
    const nonce = editOpenedBy.current;
    editOpenedBy.current = null;
    if (nonce !== null) editRequests?.finished(nonce);
  };

  /** 닫힌 창이 초점을 돌려줄 때 그 줄이 없으면 갈 목록. */
  const rememberList = () =>
    (listContainerRef.current =
      rowRef.current?.closest<HTMLElement>("[data-message-scroll-container], [data-testid='timeline-virtuoso']") ?? null);

  const callbacks: MessageActionCallbacks = {
    onReply: () => onOpenThread?.(message),
    onQuote: () => onQuoteMessage?.(message),
    onCopy: () => {
      setRowError(null);
      void copyMessage().then((ok) => {
        if (!ok) {
          setRowError(formatMessage("timeline.message.copyFailed"));
        }
      });
    },
    onCopyLink: () => {
      setRowError(null);
      // 클립보드 API가 없으면 다시 눌러도 같다. 형제 `onCopy`가 그 경우
      // 「텍스트를 선택해 복사하세요」로 출구를 주는 것과 같은 자리.
      if (typeof navigator.clipboard?.writeText !== "function") {
        setRowError(formatMessage("timeline.message.copyLinkUnavailable"));
        return;
      }
      void copyMessageLink().then((ok) => {
        if (!ok) {
          setRowError(formatMessage("timeline.message.copyLinkFailed"));
        }
      });
    },
    onReact: (emoji) => {
      if (!actions) return;
      setRowError(null);
      void Promise.resolve(actions.onToggleReaction(message, emoji)).catch(
        (error: unknown) => setRowError(formatMessage(reactionFailureKey(error)))
      );
    },
    onPin: () => {
      if (!actions) return;
      setRowError(null);
      void Promise.resolve(actions.onTogglePin(message)).catch(
        (error: unknown) => setRowError(formatMessage(pinFailureKey(error)))
      );
    },
    onRemind: () => {
      rememberList();
      if (onOpenRemind) {
        onOpenRemind({
          message,
          preview: previewText,
          opener: rowOpener,
        });
        return;
      }
      setRemindError(null);
      setRemindOpen(true);
    },
    onRenotify: () => {
      void renotifyState.submit();
    },
    onMarkUnread: () => {
      setRowError(null);
      setRowAnnouncement("");
      timelineLive.announce("");
      void markUnread
        .run({
          channelId: message.channelId,
          lastReadSeq: message.seq,
          seq: message.seq,
        })
        .then(() => {
          const done = formatMessage(MARK_UNREAD_SUCCESS_KEY);
          setRowAnnouncement(done);
          timelineLive.announce(done);
        })
        .catch((error: unknown) =>
          // 행 오류 칸은 다른 실패(고정 · 알림)의 문장과 함께 쓰므로 지금은 푼 문장을 담는다(#6020 README 「상태」).
          setRowError(formatMessage(markUnreadFailureKey(error)))
        );
    },
    onEdit: () => {
      setEditError(wordDrafts?.get(message.id)?.words ?? null);
      setEditing(true);
    },
    onDelete: () => setConfirmOpen(true),
    onReport: () => reports.report({ message, list: rememberList(), opener: rowOpener }),
    onBlock: () => reports.report({ message, list: rememberList(), opener: rowOpener, step: "block" }),
  };

  // The phone's summons. Armed only when there is something to summon, so a
  // long press on a tombstone does nothing rather than opening an empty sheet.
  const longPress = useLongPress(
    () => {
      // 이 기기는 제스처를 배웠다. 컴포저 위의 안내 한 줄은 스스로 사라진다.
      rememberLongPressLearned();
      setSheetOpen(true);
    },
    { enabled: actionable && !editing }
  );

  // Every control this row owns is one roving group, so the whole row costs the
  // keyboard a single tab stop no matter how many reactions it carries
  // (rowFocus.ts). The editor is deliberately outside the group: its textarea
  // and its 저장/취소 belong to a focused editing context and are reached by Tab
  // like any form.
  const rowRef = useRef<HTMLElement | null>(null);
  // 1:1에서는 승인 카드가 다 보이는 동안 입력창 위 줄이 같은 물음을 하지 않는다(#8126).
  useReportVisible(rowRef, railSpeaks && (card?.kind === "approval" || card?.kind === "login_handoff") ? card.approvalId : null);
  const openRunStage = (opener: HTMLElement | null, runIds?: readonly string[]) => {
    openRunDecisionStage({ formatMessage, runs: (runStatus ?? []).filter((run) => !runIds || runIds.includes(run.id)),
      member: session.member, directory, workspaceId, channelId: message.channelId,
      triggerSeq: message.seq, opener, fallback: () => onOpenThread?.(message) });
  };
  const actionTriggerRef = useRef<HTMLButtonElement | null>(null);
  const listContainerRef = useRef<HTMLElement | null>(null);
  // 닫히는 순간에 살아 있는 자리(연 ⋯ 단추 → 그 메시지 줄 → 다시 그려진 그 줄 → 대화 목록)를 고른다(#6587).
  const rowOpener = useMemo(
    () =>
      createRowDialogFocusTarget(actionTriggerRef, rowRef, {
        seq: message.seq,
        listContainer: listContainerRef,
      }),
    [message.seq]
  );
  const onRowKeyDown = useRowRovingFocus(rowRef);
  const selectionWithinRow = useSelectionWithinRow(rowRef);
  const contextMenuYield = useContextMenuYield(rowRef);
  // 편집이 끝나면 호버 툴바를 붙들던 두 상태를 **실제 값**으로 되돌린다(실측 #5191, Chromium·WebKit 공통: 저장 뒤 포인터를 치워도
  // 그 행의 툴바가 남았다). ① 지워진 입력칸은 `blur` 를 내지 않아 「초점 있음」이 남는다. ② 「고치기」는 포털 메뉴에서 눌렀고, 그 항목(또는
  // 편집기)이 포인터 밑에서 사라지면 이 행은 `mouseleave` 를 받지 못해 「호버 중」이 남는다.
  // ①은 DOM 이 아는 사실(`contains(activeElement)`)을 바로 읽는다. ②는 `:hover` 자체가 낡을 수 있어(WebKit 은 포인터 밑 요소가 사라지면 다음
  // 포인터 이동의 hit-test 때까지 옛 값을 쥔다) **다음 포인터 이동 뒤 한 번** 읽는다 — 포인터가 아직 행 위면 호버는 그대로 두므로 맞는 값은
  // 건드리지 않고, 한 번이면 된다: 그 뒤의 `mouseenter`·`mouseleave` 는 다시 이 행에 정상으로 닿는다. 편집이 막 끝났을 때만 건다(행마다
  // 마운트 때 거는 리스너가 아니다).
  const wasEditing = useRef(false);
  useEffect(() => {
    if (editing) {
      wasEditing.current = true;
      return undefined;
    }
    if (!wasEditing.current) return undefined;
    wasEditing.current = false;
    const node = rowRef.current;
    if (!node) return undefined;
    if (!node.contains(document.activeElement)) setRowFocused(false);
    let frame = 0;
    const release = onNextPointerMove(() => {
      frame = requestAnimationFrame(() => {
        if (!node.matches(":hover")) setRowHovered(false);
      });
    });
    return () => {
      release();
      cancelAnimationFrame(frame);
    };
  }, [editing]);
  const openReactionPicker = (opener?: HTMLElement | null) => {
    // 메뉴 항목은 다이얼로그가 열릴 때 포털과 함께 사라진다. 그 항목을 opener로
    // 잡으면 Esc 뒤 포커스가 body로 떨어지므로, 살아 남은 트리거를 쓴다.
    // 칩의 + 는 그 버튼, 툴바 React/⋯ 는 그 버튼. 행 전체에 앵커하면
    // 트리거와 팝오버가 996px 벌어진다 (design-review #1746 H-4).
    setPickerOpener(opener ?? actionTriggerRef.current ?? rowRef.current);
    setPickerOpen(true);
    setActionMenuOpen(false);
    setContextMenuOpen(false);
  };
  const touchSurface = useHoverNone();
  const mineEmojis = useMemo(() => {
    const next = new Set<string>();
    if (!actions) return next;
    for (const chip of actions.chips) {
      if (chip.mine) next.add(chip.emoji);
    }
    return next;
  }, [actions]);
  const showHoverToolbar = shouldShowHoverToolbar({
    pointerCanHover: !touchSurface,
    editing,
    rowHovered,
    rowFocused,
    overlayOpen: pickerOpen || actionMenuOpen || contextMenuOpen,
    selecting: selectionWithinRow,
    neighborBannerOpen,
  });
  useHoverToolbarFocusHandoff(rowRef, showHoverToolbar, rowFocused);
  // 이어지는 행의 시각은 올림 · 키보드 초점에서 줄 오른쪽 빈자리로 옮겨 선다(#6026, `rowClockPlacement.ts`). hover가 없는 기기는
  // 시각을 세우지 않으므로(#5624 M2) 재지 않는다.
  const clockRef = useRef<HTMLTimeElement | null>(null);
  useRowClockPlacement(
    rowRef,
    clockRef,
    !startsGroup && !touchSurface && !editing && !selectionWithinRow && (rowHovered || rowFocused),
    editing || selectionWithinRow
  );

  // 호버는 **DOM 이 아는 사실**로 센다(#5328, SidebarRow #3963 과 같은 문제). React 의 `onMouseEnter`/`onMouseLeave` 는 포털 자손을 행 안으로
  // 친다: 포인터가 행에서 ⋮ 메뉴(포털, DOM 으로는 행 밖)로 건너가도 leave 가 오지 않고, 행동을 고르면 메뉴 항목이 포인터 밑에서 사라져(사라진
  // 노드는 `mouseout` 을 못 쏜다) 그 leave 가 영영 오지 않아 「호버 중」이 남았다. 막대는 그 행에 남고, 포인터가 선 행의 막대와 함께 두 메시지에
  // 동시에 떴다. 그래서 버블링하는 `onMouseOver`/`onMouseOut` 에서 **DOM 포함 관계**를 직접 본다: 행 DOM 안의 요소를 가리키면 호버, 나가는 곳
  // (`relatedTarget`)이 행 DOM 밖이면(포털 메뉴·다른 행·창 밖) 호버가 아니다. 열린 메뉴·선택기는 `overlayOpen` 이 막대를 붙들고, 닫히면 포인터의
  // 실제 자리가 정한다.
  const onRowPointerOver = (event: ReactMouseEvent<HTMLElement>) => {
    if (event.target instanceof Node && event.currentTarget.contains(event.target)) setRowHovered(true);
  };
  const onRowPointerOut = (event: ReactMouseEvent<HTMLElement>) => {
    const next = event.relatedTarget;
    if (!(next instanceof Node) || !event.currentTarget.contains(next)) setRowHovered(false);
  };
  // 메뉴가 닫혀 내용이 사라진 **뒤** 행의 「키보드 초점 있음」을 DOM 의 사실로 다시 읽는다(#5328). 초점을 쥔 채 사라진 노드는 `blur` 를 못
  // 쏘므로(키보드로 연 메뉴를 마우스 바깥 누름으로 닫으면 Radix 는 초점을 ⋮ 로 돌려주지 않는다) 「초점 있음」이 낡은 채 남았다. 키보드로 고르면
  // Radix 가 ⋮ 로 돌려준 초점이 키보드 초점이라 그대로 남는다. 호출은 Radix 가 초점을 돌려준 **뒤**(마이크로태스크)다.
  const settleRowFocus = () => {
    const row = rowRef.current;
    const active = document.activeElement;
    setRowFocused(row !== null && active !== null && row.contains(active) && isKeyboardFocusTarget(active));
  };

  useEffect(() => {
    if (!rowHovered && !rowFocused) return undefined;
    const node = rowRef.current;
    if (!node) return undefined;
    const sample = () => {
      setNeighborBannerOpen(previousMessageRowHasOpenBanner(node));
    };
    sample();
    const root =
      node.closest("[data-testid='timeline-virtuoso']") ??
      node.closest("[data-virtuoso-scroller]") ??
      node.closest("[data-message-scroll-container]") ??
      node.parentElement;
    if (!root) return undefined;
    const observer = new MutationObserver(sample);
    observer.observe(root, {
      subtree: true,
      attributes: true,
      attributeFilter: ["data-row-banner"],
    });
    return () => observer.disconnect();
  }, [rowHovered, rowFocused]);

  // 말풍선 꼴에서 말풍선이 서는 행이면 올렸을 때의 막대는 말풍선 닻에 선다(D-3b). 본문 없는 글 · 고치는 중 · 넓은 카드는 줄 자리 그대로다.
  const bubblePlain = (editing && actions !== undefined) || (drawnQuote === null && !(keepsBody && idleNotice === null && (deleted || hasBody)));
  const bubbleShaped = bubble !== undefined && !bubblePlain && bubble.content !== "fullCard";
  // 내 글 등장(S-3, #7006): 확정된 줄은 스스로 시작하지 않고, 메아리가 오름 도중에 바뀌었을 때만 이어 받는다(`sendArrive.ts`).
  useSendArrive(rowRef, bubbleShaped && bubble?.side === "mine" && bubble.content !== "largeEmoji" ? sendArriveKey : undefined, undefined, bubble?.showName);
  // 첨부만 있는 글(#6949 검수 M-2): 말풍선 바탕 없이 첨부 덩어리 옆에 사진 36(폰 폭 28) · 시각이 선다(덩어리 모양은 아래 `attBlock`).
  const bubbleBare = bubble !== undefined && bubblePlain && !editing && !deleted && attachments.length > 0;
  // 첨부 덩어리(A-1 ~ A-4): 글이 있으면 글 말풍선 아래 따로 선 덩어리(사이 2 · 맞닿는 보낸 쪽 4), 없으면 바탕 없는 첨부만.
  // 반응 알약 · 시각 · 사진은 글에 한 번, 맨 아래 덩어리에 선다.
  const attBlock = bubble !== undefined && bubble.content !== "fullCard" && !deleted && attachments.length > 0 && (bubbleBare || bubbleShaped);
  const pillRow = bubbleShaped || attBlock;
  const blocks = bubble && attBlock ? attachmentBlock(bubble, bubbleShaped) : undefined;
  const textView = blocks && bubbleShaped ? blocks.textView : bubble;
  const attBubble = blocks?.attachment;
  // 반응 칩: 말풍선이 서는 행이면 닻 안의 알약(R-1), 그 밖(줄 꼴 · 본문 없는 글 · 넓은 카드)은 꼬리 아래 칩 줄(R-4).
  const reactionChips = (inBubble: boolean) => actions && (
    <ReactionChips
      messageId={message.id}
      chips={actions.chips}
      directory={directory}
      myMemberId={actions.myMemberId}
      disabled={deleted || channelArchived || locked}
      onToggle={(emoji) => callbacks.onReact(emoji)}
      onOpenPicker={available.react ? openReactionPicker : undefined}
      bubble={inBubble && bubble ? { side: bubble.side, emojiOnly: bubble.content === "largeEmoji" && !attBlock } : undefined}
    />
  );
  const nameMark = hidden && <HiddenNameMark mark={hidden.mark} />;
  const hideAgain = hidden?.last && <HideAgain run={hidden} reveal={reveal} />;
  const authorProfile = author ? { label: formatMessage("timeline.message.openProfile", { name: `${author.displayName} @${author.handle}` }), onOpen: (anchor: HTMLElement) => openMemberProfile(author.id, anchor) } : undefined;
  const hoverToolbar = actions && showHoverToolbar && (
    <MessageHoverToolbar
      available={available}
      copyState={copyState}
      callbacks={callbacks}
      onOpenPicker={(el) =>
        openReactionPicker(el ?? actionTriggerRef.current)
      }
      menuOpen={actionMenuOpen}
      onMenuOpenChange={setActionMenuOpen}
      onMenuSettled={settleRowFocus}
      triggerRef={actionTriggerRef}
      mineEmojis={mineEmojis}
    />
  );

  // `data-message-id` is the row's second published identity (MOMO-677).
  // `seq` orders the channel and is what the inbox jumps by; a projection
  // that knows a message only by id (the workstream anchor thread) has no
  // seq to derive, so it addresses the row the way it actually knows it.
  // Lower-cased at the source: Swift sends UUIDs upper-cased and a CSS
  // attribute selector does not fold case.
  return (
    <MessageActionContextMenu
      enabled={
        actionable && !touchSurface && !selectionWithinRow && !editing
      }
      available={available}
      copyState={copyState}
      callbacks={callbacks}
      onOpenPicker={() => openReactionPicker(actionTriggerRef.current)}
      onOpenChange={setContextMenuOpen}
    >
      <article
      ref={rowRef}
      data-testid="timeline-message"
      onClick={agentSide && bubble ? event => {
        if (event.target instanceof Element && event.target.closest(".bubble-shape") && !event.target.closest("a, button, input, textarea")) {
          event.currentTarget.focus({ preventScroll: true });
        }
      } : undefined}
      data-seq={message.seq}
      data-message-id={message.id.toLowerCase()}
      // 대리 착지의 열쇠 (U4-5 H-1). 공백으로 이은 목록이라 CSS `~=`가 낱개를
      // 고를 수 있고, 그래서 항법이 상태를 새로 만들지 않고 이미 있는 감시자를
      // 그대로 쓴다. 접힌 것이 없으면 속성 자체가 없다.
      data-deleted-folded-ids={
        deletedFoldedIds && deletedFoldedIds.length > 0
          ? deletedFoldedIds.map((id) => id.toLowerCase()).join(" ")
          : undefined
      }
      data-author-kind={author?.kind ?? "unknown"}
      data-actionable={actionable ? "true" : undefined}
      data-row-banner={rowError ? "open" : undefined}
      data-find-active={foundHere ? "" : undefined}
      data-entrance-play={entrance.playing ? "1" : undefined}
      data-bubble-side={bubble?.side}
      data-bubble-shape={bubble?.shape}
      data-bubble-flush={bubble?.flush ? "" : undefined}
      data-bubble-after-thread={bubble?.afterThread ? "" : undefined}
      data-bubble-after-reactions={bubble?.afterReactions ? "" : undefined}
      data-bubble-rx={pillRow && (actions?.chips.length ?? 0) > 0 ? "" : undefined}
      data-bubble-content={bubble?.content}
      onAnimationEnd={entrance.onAnimationEnd}
      onKeyDown={(event) => {
        onRowKeyDown(event);
        // 캐럿을 옮기는 키가 입력 방식 스탬프를 keyboard 로 올린 **뒤** 행 안의 초점을 다시 읽는다(#5328): 스크립트가 먼저 옮긴 초점(받은
        // 편지함에서 이 행으로 착지)도 그때부터 키보드 초점이다. 포털 메뉴 안의 키(행 DOM 밖)는 읽지 않는다 — 메뉴가 열려 있는 동안은 막대가 닻이다.
        if (event.target instanceof Node && event.currentTarget.contains(event.target)) settleRowFocus();
      }}
      // 호버는 DOM 포함 관계로 듣고(위 `onRowPointerOver`·`onRowPointerOut`), 초점은 **키보드 초점만** 센다(#5328, `isKeyboardFocusTarget`).
      onMouseOver={onRowPointerOver}
      onMouseOut={onRowPointerOut}
      onFocusCapture={(event) => setRowFocused(isKeyboardFocusTarget(event.target))}
      onBlurCapture={(event) => {
        const next = event.relatedTarget;
        if (next instanceof Node && event.currentTarget.contains(next)) return;
        setRowFocused(false);
      }}
      // State disables the Radix trigger before a normal right-click on the
      // person's own selection. The capture guard covers the same gesture
      // synchronously if React has not committed the immediately preceding
      // selectionchange yet, and keeps the engine's own right-click word
      // selection from yielding the app menu (macOS WebKit, #5192).
      {...contextMenuYield}
      {...(actionable ? longPress : {})}
      className={bubble ? cn("group relative bubble-row rounded-lg row-hover focus-visible:focus-ring", actionable && "no-touch-callout", entrance.className) : cn(
        // `group` lets the gutter clock react to a hover anywhere on the row.
        // The hover toolbar is JS-mounted (not group-hover opacity) so a
        // non-hovered row contributes zero toolbar tab stops.
        // `press` scales on :active and empties a body drag-select (#1743 B-4).
        // Active fill is `--surface-pressed`, one step from hover, not a transform.
        // #4324: 바깥 4 + 안쪽 12 = 글자 들임 16(이전 `px-4`와 같다), 모서리 `--radius-lg`(14),
        // 호버·키보드 초점은 `row-hover`(--surface-hover 50%). 눌림은 `active:`가 이긴다.
        "group relative flex gap-2 mx-1 rounded-lg px-3 row-hover active:bg-surface-pressed",
        // actionable 행의 rest 정거장은 행 자신이다 (rowFocus.ts, 리뷰 W-4,
        // #1743 B-2). 정거장에는 보이는 링이 있어야 하고, 링은 **안쪽**에
        // 그린다 — 행은 스크롤 컨테이너 안에 있어서 바깥으로 2px 나간 링은
        // 잘린다 (ArtifactCard가 diff 본문 안에서 같은 이유로 같은 선택을 한다).
        "focus-visible:focus-ring",
        actionable && "no-touch-callout",
        // 행 사이 간격은 코어가 정한다 (H-7 · `ROW_SPACE`). 진단이 실측한 값은 연속
        // 행 8px이고, 거기서 한 사람이 연달아 쓴 다섯 발화가 한 문단으로 뭉쳤다.
        // 클래스가 그 숫자와 어긋나면 `spacing.test.ts`가 붉다.
        startsGroup ? ROW_GROUP_START_PAD_CLASS : ROW_CONTINUATION_PAD_CLASS,
        hidden && reveal.isFresh(message.id) && "hidden-clear",
        entrance.className
      )}
    >
      {!timelineLive.hasRegion && (
        <span
          className="sr-only"
          aria-live="polite"
          data-testid="message-row-live"
        >
          {rowAnnouncement}
        </span>
      )}
      {!bubbleShaped && hoverToolbar}
      {/* 거터. 그룹 머리 행에는 아바타가, 이어지는 행에는 **시각**이 온다 (H-3).
          `relative`인 이유는 그 시각이 24px 상자보다 넓기 때문이다 — 절대 배치로
          거터 오른끝에 붙이면 남는 글자는 행의 `px-4` 여백 쪽으로 흘러나가고, 그래서
          레이아웃을 한 픽셀도 밀지 않는다(H-2에서 배운 것과 같은 규칙). */}
      {!bubble && (
      <div className={cn("relative shrink-0", MESSAGE_AVATAR_GUTTER_CLASS)}>
        {startsGroup ? (
          authorProfile ? (
            // 툴팁을 두지 않는다(#5965): 이름과 핸들이 바로 옆 머리 줄에 보이는 자리라 같은 글을 다시 띄울 이유가 없고, 맨 아래 글에서는
            // 스크롤 칸에 잘리고 읽는 글을 덮는다. 이름은 `aria-label`이 진다(`title`도 되살리지 않는다).
            <AvatarProfileButton testId="row-avatar-profile" agent={isAgent} profile={authorProfile}>
              <Avatar member={author} className={MESSAGE_AVATAR_SIZE_CLASS} faceSize={messageAvatarSize} />
            </AvatarProfileButton>
          ) : (
            <Avatar member={author} className={MESSAGE_AVATAR_SIZE_CLASS} faceSize={messageAvatarSize} />
          )
        ) : (
          <>
          <time
            ref={clockRef}
            dateTime={new Date(message.createdAtMs).toISOString()}
            data-numeric
            data-testid="row-time"
            // 이 시각이 **거터의 시계**라는 표시 (리뷰 W-4). hover가 없는 기기에서
            // 정지 상태로 서는 규칙이 이 속성에 걸려 있다 — tokens.css.
            data-row-clock=""
            // **DOM에는 언제나 있고 눈에만 조건부다.** 보조기술은 폰이 이미 모든 행의
            // 시각을 라벨에 넣고 있었고(진단 H-3의 아이러니: "VoiceOver는 아는 것을
            // 눈은 모른다"), 웹에서 그 값을 hover에만 두면 같은 비대칭을 반대로
            // 되풀이하는 것이다. 그래서 숨기는 것은 `opacity`이고 `hidden`이 아니다.
            //
            // 키보드에도 길을 준다: 행 안 어디에 포커스가 있어도 보이게 `focus-within`을
            // 함께 건다 — hover만 걸면 마우스 없는 사람에게는 없는 기능이 된다.
            //
            // 자리 (#6026): 올림 · 키보드 초점에서 줄 오른쪽 빈자리로 옮겨 선다(`useRowClockPlacement`가 잰 자리를 CSS 변수로
            // 건네고 `tokens.css`가 놓는다 — 기준은 이 거터 칸이다). 빈자리가 없는 드문 행은 이 거터 자리 그대로다. `pointer-events-none`: 쉬는 동안(투명) 본문
            // 위에 남은 상자가 글 클릭 · 고르기를 먹지 않는다.
            className={cn(
              "pointer-events-none absolute right-0 top-0 whitespace-nowrap text-timestamp text-ink-muted",
              "opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100",
              // 움직임을 줄여 달라고 한 사람에게는 페이드도 움직임이다.
              "motion-reduce:transition-none"
            )}
          >
            {timeLabel(message.createdAtMs)}
          </time>
          {/* 이어지는 행의 상태 칩 (#4619 planner 결정 2). 이 행에는 머리 줄이 없어 칩이 설 자리가 시각이 서는
              이 거터 칸뿐이다. `absolute`라서 행 높이도 본문 자리도 움직이지 않는다. */}
          {hasRunChip && <GutterTriggerChip runs={chipRuns ?? runStatus} directory={directory} />}
          </>
        )}
      </div>
      )}
      {/* `data-row-body` is the box whose text Range the capture gate measures
          against the hover toolbar: intersection with this row's glyphs and
          the immediate neighbour rows must be 0 (B11 R2 Blocker / #1743 B-3
          · N-2). */}
      <div data-row-body className="min-w-0 flex-1">
        {bubble?.showName && (
          <div className={cn("bubble-name flex min-w-0 flex-wrap items-center gap-1 font-semibold", isAgent ? AGENT_TEXT : "text-ink-muted")} data-testid="bubble-name">
            <span className="truncate">{name}</span>
            {nameMark}
            {signal !== null && <SignalOriginBadges signal={signal} />}
            {/* 머리 줄의 에이전트 표지 → 이름 줄(시안 D-3b). 눈에는 이름 색, 귀에는 이 낱말(#4065와 같은 처리). 관리자 병기도 함께 옮긴다. */}
            {isAgent && <span className="sr-only">{formatMessage("timeline.message.agentSuffix")}</span>}
            {owner && <span className="ms-1 font-normal text-ink-muted">{formatMessage("timeline.message.managedBy", { name: owner })}</span>}
          </div>
        )}
        {startsGroup && !bubble && (
          <div className={hasRunChip ? MESSAGE_HEAD_CHIP_CLASS : MESSAGE_HEAD_CLASS}>
            {/* 이름은 이름이다 (R1 M8). 프로필 진입점은 옆의 아바타다. 그 버튼은
                `data-row-action` 로 이 행의 기존 로빙 그룹에 합류하므로 메시지마다
                탭 정거장을 하나씩 늘리지 않는다. 행 액션은 호버 툴바·우클릭
                ContextMenu·⋯ 메뉴가 같은 목록을 공유하고, 이름 자체는 계속 읽는 글이다. */}
            {/* 「누가」는 한 덩어리, 「언제」는 다른 덩어리 — 작성자 줄이 읽어야 할
                섬을 **둘**로 줄인다 (M-3 「작성자 줄이 과적재」).

                1차는 이름 · 관리자 · 시각이 `gap-2`로 나란히 선 세 개의 섬이었고,
                누가 말했는지 알려면 그 셋을 차례로 훑어야 했다. 관리자 병기는
                지울 수 없다 — 에이전트를 누가 책임지는지가 빠지면 1급 멤버 결정의
                회계가 사라진다(skill §9, 디렉터리·워크스트림이 쓰는 같은 문장).
                지우는 대신 **이름에 묶는다**: 가운뎃점이 둘을 한 신원 블록으로
                읽히게 하고, 시각만 따로 남는다. */}
            <span className="flex min-w-0 flex-wrap items-baseline gap-1">
              <span
                className={cn(
                  "truncate text-body font-semibold",
                  isAgent ? AGENT_TEXT : "text-ink"
                )}
                data-testid={signal !== null ? "signal-author-name" : undefined}
              >
                {name}
              </span>
              {nameMark}
              {signal !== null && <SignalOriginBadges signal={signal} />}
              {/* 「에이전트」 배지는 눈에서 뺐다(#4065): 눈에는 이름 색(--agent)과 둥근
                  사각 아바타가 에이전트임을 나르고, 귀에는 이 낱말이 나른다. 색은
                  보조기술에 닿지 않으므로 글자 없이 두면 정보가 사라진다. */}
              {isAgent && (
                <span className="sr-only" data-testid="row-agent-sr">
                  {formatMessage("timeline.message.agentSuffix")}
                </span>
              )}
              {owner && (
                <span className="truncate text-meta text-ink-muted">
                  {formatMessage("timeline.message.managedBy", { name: owner })}
                </span>
              )}
            </span>
            <time
              dateTime={new Date(message.createdAtMs).toISOString()}
              data-numeric
              data-testid="row-time"
              className={cn("text-timestamp text-ink-muted", hasRunChip && MESSAGE_HEAD_CHIP_TIME_CLASS)}
            >
              {timeLabel(message.createdAtMs)}
            </time>
            {/* 에이전트를 부른 일의 상태 칩 (#4619 B, 누가 불렀든). 시각 **옆**에 서는 크기 고정 칩이라 칩이 서고
                바뀌어도 이 줄의 높이가 변하지 않는다(칩이 있는 줄은 줄바꿈이 없다: `MESSAGE_HEAD_CHIP_CLASS`).
                머리 줄이 없는 이어지는 행의 칩은 위 거터의 `GutterTriggerChip`이다. */}
            {runStatus !== undefined && runStatus.length > 0 && (
              <MessageTriggerChip
                runs={chipRuns ?? runStatus}
                directory={directory}
                onOpenBundle={onOpenThread || runStatus.some((run) => run.phase === "awaiting_approval" || run.phase === "paused") ? (opener, runIds) => {
                  const awaiting = runStatus.some((run) => runIds.includes(run.id) && (run.phase === "awaiting_approval" || run.phase === "paused"));
                  if (awaiting) openRunStage(opener, runIds);
                  else onOpenThread?.(message);
                } : undefined}
              />
            )}
          </div>
        )}
        {signal !== null && !bubble?.showName && !(startsGroup && !bubble) && (
          <div className="mb-px flex min-w-0 flex-wrap items-center gap-1" data-testid="signal-continuation-origin">
            <SignalOriginBadges signal={signal} />
          </div>
        )}
        {originStub !== null && <OriginRefLine resolved={originResolved} failed={originRefFailed} channels={channels} directory={directory} selfMemberId={viewerId} viewerIsGuest={viewerIsGuest} bubble={bubble !== undefined} />}
        {/* 본문 **위**: 본문을 싸는 카드의 윗칸이다(#5381 Q4). 스레드 롤업이 본문 아래 꼬리에
            있는 것과 대칭이고, 그 대칭이 ADR-0148의 두 장치를 화면에서 갈라 놓는 첫 번째 축이다.
            tombstone에도 그린다: 지워진 메시지도 무언가를 가리켰다는 사실은
            지워지지 않는다. 본문이 없거나 편집기가 서는 행은 머리만 선 카드다. */}
        <BubbleLine
          view={textView}
          plain={bubblePlain}
          author={author}
          atMs={attBlock ? null : message.createdAtMs}
          bar={bubbleShaped ? hoverToolbar : undefined}
          rx={bubbleShaped && !attBlock ? reactionChips(true) : undefined}
          openProfile={authorProfile}
          end={!attBlock && hideAgain}
        >
        {drawnQuote && !quoteCardHoldsBody && (
          <QuoteCard
            block={drawnQuote}
            directory={directory}
            {...(onJumpToMessage ? { onJump: onJumpToMessage } : {})}
          />
        )}
        <QuoteCardAround
          quote={quoteCardHoldsBody ? drawnQuote : null}
          directory={directory}
          {...(onJumpToMessage ? { onJump: onJumpToMessage } : {})}
        >
        {keepsBody &&
          idleNotice === null &&
          // A tombstone is our sentence, not the author's, so it never goes
          // through the markdown path: "**삭제된 메시지**" is not a thing a
          // deleted row can say.
          (deleted ? (
            // Keeping the row is right: a hole in `seq` is indistinguishable
            // from one the client failed to receive. But R1 set this sentence in
            // body size and body leading, so the only thing separating "삭제된
            // 메시지" from a message someone actually wrote was its colour, and
            // at a glance the tombstone read as content (R2 M5). It keeps its
            // place and gives up its weight.
            // 연달아 지워진 것들은 **한 줄**로 접힌다 (감사 M-1: 지워진 것들이
            // 지워지지 않은 것들만큼 자리를 차지한다). 문구도 접기 규칙도 코어에
            // 있으므로 폰과 같은 문장이 나온다.
            <p
              className="break-words text-meta text-ink-muted"
              data-testid="tombstone"
              data-deleted-repeat={deletedRepeat}
            >
              <DividerLabel segments={deletedFoldSegments(formatMessage, deletedRepeat)} />
            </p>
          ) : editing && actions ? (
            <MessageEditor
              initialBody={message.body ?? ""}
              restoredBody={wordDrafts?.get(message.id)?.text}
              pending={editPending}
              error={typeof editError === "string" ? editError : null}
              words={typeof editError === "string" ? undefined : editError ?? undefined}
              onEditText={text => {
                if (wordDrafts?.has(message.id)) wordDrafts.set(message.id, {text});
                if (Array.isArray(editError)) setEditError(null);
              }}
              onCancel={finishEdit}
              onSave={(body) => {
                setEditPending(true);
                setEditError(null);
                void actions
                  .onEditMessage(message, body)
                  .then(finishEdit)
                  .catch((error: unknown) => {
                    const words = blockedWords(error);
                    if (words) wordDrafts?.set(message.id, {text: body, words});
                    setEditError(words ?? formatMessage(editFailureKey(error)));
                  })
                  .finally(() => setEditPending(false));
              }}
            />
          ) : signal !== null ? (
            <SignalPlainBody signal={signal} body={message.body} />
          ) : hasBody ? (
            // `foldKey`가 메시지 id인 이유는 접힘 상태가 이 행보다 오래 살아야
            // 하기 때문이다: 긴 답을 펴 놓고 위 대화를 확인하러 갔다 오면
            // virtuoso는 그 사이에 이 행을 언마운트한다 (fold.ts).
            <MessageBody body={shownBody}
              directory={directory}
              foldKey={message.id}
              selfMemberId={actions?.myMemberId ?? viewerMemberId}
              // 큰 이모지(R-9, #6768): 확정된 글 본문만. 에이전트의 글이 흘러나오는 동안은 보통 크기이고(고치는 중에는 이 가지가 아니라
              // 편집기가 선다), 인용 카드가 싼 본문도 보통 크기다. 튐은 이 글 id 로 허락받은 때만(`bigEmojiPop.ts`).
              bigEmoji={drawnQuote === null && message.type === "text" && streamMarker(message)?.streaming !== true}
              bigEmojiPopId={message.id}
            />
          ) : (
            // 살릴 본문이 없으면 칸을 만들지 않는다 (이슈 #1465 · 코어
            // `bodySlot.ts`). `keepsBody`는 「본문을 살릴 자격」이지 「살릴 본문이
            // 있다」가 아니다 — 요약 없는 완료 리포트가 그 둘이 갈라지는 유일한
            // 자리이고, 거기서 웹은 글자 없는 문단을 하나 세우고 폰은 세우지 않았다.
            null
          ))}
        </QuoteCardAround>
        </BubbleLine>
        {/* 신호 글 상태 한 줄 · 조작 · 가려진 원문 보기 (ADR-0235 D3 · D5, #7468). */}
        {!deleted && signal !== null && (
          <SignalStatusStrip
            key={`${workspaceId}:${message.channelId}:${message.id}:${signal.id}:${viewerId ?? ""}`}
            messageId={message.id}
            channelId={message.channelId}
            messageCreatedAtMs={message.createdAtMs}
            signal={signal}
            directory={directory}
            handlers={effectiveSignalHandlers}
          />
        )}
        {/* 서버 안내 줄의 문 (#2871): 본문 문장이 말한 곳으로 바로 간다. */}
        {!deleted && <NoticeActionLink message={message} />}
        {appNotice && <AppNoticeLine notice={appNotice} />}
        {!deleted && githubNotice && <GithubNoticeStrip notice={githubNotice} />}
        {teamAiReply && delegatedAnswer === null && <TeamAiReplyMeta meta={teamAiReply} />}
        {delegatedAnswer && iconPictures === null && <TeamAiDelegationTail meta={teamAiReply} answer={delegatedAnswer} directory={directory} />}
        {teamAiDelegate && (
          <TeamAiDelegateStrip
            delegate={teamAiDelegate}
            workspaceId={workspaceId}
            channelId={message.channelId}
            authorMemberId={message.authorMemberId}
            viewerMemberId={actions?.myMemberId ?? viewerMemberId}
            sourceBody={delegateSourceBody}
            directory={directory}
          />
        )}
        {/* 첨부는 본문 **바로 아래**다 (ADR-0151 D2). 카드·아티팩트보다 앞인
            이유는 순서가 안쪽에서 바깥쪽이기 때문이다: 파일은 작성자가 이 메시지에
            직접 붙인 것이고, 그 아래 카드들은 그 메시지에 **대해** 서버가 말하는
            것이다. 삭제된 행에는 그리지 않는다 — 묘비는 본문을 지운 자리이고,
            거기 파일 카드가 남아 있으면 지워진 것이 무엇인지 말이 어긋난다. */}
        {!deleted && attachments.length > 0 && (
          <BubbleLine view={bubble} plain={!attBlock} bare author={author} atMs={message.createdAtMs} rx={attBlock ? reactionChips(true) : undefined} openProfile={authorProfile} end={hideAgain}>
          <AttachmentList
            bubble={attBubble}
            channelId={message.channelId}
            attachments={attachments}
            senderName={name}
            sentAtMs={message.createdAtMs}
            pictureFrame={delegatedAnswer?.picture === true}
            themeCard={{
              authorKind: author?.kind ?? null,
              messageType: message.type ?? null,
              authorName: name,
              mine: session?.member.id.toLowerCase() === message.authorMemberId.toLowerCase(),
              exportBlocked: false,
            }}
          />
          </BubbleLine>
        )}
        {iconPictures !== null && (
          <AppIconAnswer
            message={message}
            pictures={iconPictures}
            directory={directory}
            fallback={<AttachmentList channelId={message.channelId} attachments={iconPictures} senderName={name} sentAtMs={message.createdAtMs} />}
          />
        )}
        {!deleted && signal === null && unfurls.length > 0 && (
          <UnfurlCards
            unfurls={unfurls}
            canRemove={
              Boolean(actions?.onRemoveUnfurls) &&
              actions?.myMemberId.toLowerCase() ===
                message.authorMemberId.toLowerCase()
            }
            {...(actions?.onRemoveUnfurls
              ? { onRemove: () => actions.onRemoveUnfurls?.(message) ?? Promise.resolve() }
              : {})}
          />
        )}
        {idleNotice && (
          <WorkSessionIdleCard
            notice={idleNotice}
            onOpen={onOpenWorkSession}
          />
        )}
        {artifact ? (
          <ArtifactCard
            artifact={artifact}
            state={artifactState}
            storageKey={message.id}
          />
        ) : (
          card && (
            <AgentCard
              onExpandAsk={onExpandAsk}
              askFace={!(agentSide && bubble) && author && <Avatar member={author} testId="ask-face" />}
              viewerMemberId={actions?.myMemberId ?? viewerMemberId}
              card={card}
              expressionProps={message.props}
              directory={directory}
              {...(onOpenWorkSession !== undefined
                ? { onOpenWorkSession }
                : {})}
            />
          )
        )}
        {/* 제안 카드는 에이전트의 텍스트 답 **아래**다(시안 ③ `.cwrap.prop`): 답이
            말하고 카드가 그 말을 행동으로 옮긴다. 보는 사람별 분기는 안에서 한다. */}
        {!deleted && suggestion && SuggestionCard && (
          <SuggestionCard
            card={suggestion}
            messageId={message.id}
            viewerMemberId={actions?.myMemberId ?? viewerMemberId}
            directory={directory}
            channelId={message.channelId}
            rootId={message.rootId ?? threadSurfaceRoot ?? undefined}
            authorMemberId={message.authorMemberId}
          />
        )}
        {!deleted && externalSuggestion && ExternalConnectCard && (
          <ExternalConnectCard
            suggestion={externalSuggestion}
            viewerMemberId={actions?.myMemberId ?? viewerMemberId}
            directory={directory}
            channelId={message.channelId}
            authorMemberId={message.authorMemberId}
          />
        )}
        {/* Provider cascade (ADR-0135 D1). Outside the card/artifact branch on
            purpose: whichever of the two took the slot, a turn served by the
            second provider says so. Renders nothing for every other row. */}
        {modelSwap === null ? <CascadeNotice runId={turnRecordRunId(message, authorKind)} /> : <ModelSwapLine text={modelSwap} />}
        {/* 「기억 n개 참고」(ADR-0196 D12 V2, #3165). 정착한 턴 기록 한 줄에만 단다:
            한 run이 쓴 행은 여럿이라 `run_id`만 보면 같은 칩이 세 번 나온다(위
            CascadeNotice와 같은 좁힘). 영수증이 없으면 칩도 없다. */}
        {receiptRunId !== null && (
          <MemoryReceiptChip
            workspaceId={workspaceId}
            runId={receiptRunId}
            channelId={message.channelId}
            onJump={onJumpToMessage}
          />
        )}
        {/* 「기억해 둘게요」 제안 카드(ADR-0196 D12 V3, #3170). 칩과 같은 좁힘(정착한
            턴 기록 한 줄)에 단다: run 하나의 제안이 세 번 나오지 않게. 제안이 없으면
            아무것도 그리지 않는다. */}
        {receiptRunId !== null && (
          <RunProposalCards
            workspaceId={workspaceId}
            channelId={message.channelId}
            runId={receiptRunId}
            onJump={onJumpToMessage}
          />
        )}
        {/* 꼬리는 한 줄이고, **그 한 줄은 칩 위에 있다** (R2 M6 + U1 H-6).
            R1은 「수정됨」과 「답글 N개」와 칩을 각각 자기 띠에 올려서, 한 줄짜리
            메시지 아래에 그 메시지보다 높은 세 겹의 꼬리가 쌓였다 — 본문이 자기
            부속물에 지는 그림이다. 칩은 누르는 것이라 자기 줄을 갖고, 읽기만 하는
            두 조각은 한 줄에 함께 앉는다.

            **순서는 그때 고치지 못했다.** 겹수는 줄었는데 칩이 여전히 위였고, 그래서
            「수정됨」이 반응 칩 **아래**로 밀려 본문과 떨어져 있었다(진단 H-6, 캡처
            `chat-light.png`: 본문 → 👍 2 → 수정됨). 「수정됨」은 **본문에 대한 서술**
            이므로 본문 바로 밑에 있어야 어느 메시지 것인지 되짚지 않는다. 칩은
            그 메시지에 대한 **남들의 반응**이라 한 겹 바깥이 맞다. */}
        {(stopMark || showsDevMark || showsEditedMark || showsPinMark || rollup || repeatLabel || (hideAgain && !pillRow)) && (
          <div
            className={cn("mt-1 flex flex-wrap items-center gap-2 text-meta text-ink-muted", bubble && "bubble-tail")}
            data-testid="message-meta"
          >
            {/* 「수정됨」보다 **앞**이다. 순서 규칙은 안쪽에서 바깥쪽이고, 이보다
                안쪽인 서술은 없다 — 이 낱말은 본문이 여기서 끝났다고 말한다.
                꼬리의 다른 조각들은 그 본문에 **대해** 말한다. */}
            {!pillRow && hideAgain}
            {stopMark && <span data-testid="stream-stop-mark">{stopMark}</span>}
            {showsDevMark && <SentViaMark message={message} />}
            {showsEditedMark && <EditedMark message={message} />}
            {/* 「수정됨」 다음, 「답글 N개」 앞 — 본문에 대한 서술 다음이고 바깥
                스레드로 나가는 문 앞이다. 안쪽에서 바깥쪽으로. */}
            {showsPinMark && (
              <span data-testid="pin-mark">{formatMessage(PIN_ROW_MARK_KEY)}</span>
            )}
            {/* 접힌 반복의 개수 (goal P3 1-2). 알림 문장은 서버가 쓴 그대로 본문에
                남고, 이 조각은 그 문장이 몇 번 반복될 뻔했는지만 덧붙인다 —
                사라진 것은 같은 문장이지 사실이 아니다. */}
            {repeatLabel && (
              <span data-testid="paused-notice-repeat">{repeatLabel}</span>
            )}
            {rollup && (
              // 요약 줄은 얼굴·「답글 N개」·「새 답글 M」 칩이고, 무엇을 보일지는 코어(`threadSummary`)가 정한다 (#4878).
              // 죽은 컨트롤을 만들지 않는다 (goal P3 1-1): 열 곳이 없으면(`onOpenThread` 없음 — 읽기 전용 마운트) 같은
              // 모양의 글이고, 스레드 패널은 이 줄을 아예 그리지 않는다(`showRollup`, goal RN-U2: 위 `rollup`이 그 자리에서
              // `null`이다). 행이 이미 쓰는 규칙과 같다: 위의 `available.reply`도 핸들러가 없으면 답글 액션을 내놓지 않는다.
              <ThreadSummaryLine
                rollup={rollup}
                directory={directory}
                onOpen={onOpenThread ? () => onOpenThread(message) : undefined}
              />
            )}
            {/* 스레드 요약 줄의 「작업 중」 칩 (#4619 E). 답글이 달리는 루트를 **누가 불렀든** 그 일이 지금
                진행 중이면 요약 줄에 같은 칩이 선다. 루트가 아닌 답글이 일으킨 run은 루트를 알 길이 없어
                (진행 읽기에 rootId가 없다) 여기 서지 않는다. */}
            {rollup && !hasRequestBundle && chipRuns !== undefined && chipRuns.length > 0 && (
              <ThreadWorkChip runs={chipRuns} directory={directory} />
            )}
          </div>
        )}
        {/* 에이전트 부르기 허락을 기다리는 사이 보낸 @ 글: 보낸 사람에게만 미전달 안내 한 줄(#8126). */}
        {(() => {
          const notDeliveredKey = notDeliveredNoticeKey(message, viewerId ?? undefined);
          return notDeliveredKey === null ? null : (
            <p
              className={cn("mt-1 break-keep text-meta text-ink-muted", bubble && "bubble-tail")}
              data-testid="message-not-delivered"
            >
              {formatMessage(notDeliveredKey)}
            </p>
          );
        })()}
        {/* 에이전트를 부른 메시지(누가 불렀든)의 자리. 채널과 그룹 대화에서는 한 장(#8075)이 누가 · 지금 · 정할 것을 말하고, 에이전트 DM에서는
            입력창 위 줄이(#8126), 스레드 패널에서는 생각 줄이 진행을 말하므로 예외 줄(#3824 → #4619)만 선다. 행동 단추는 요청자와 owner/admin에게만. */}
        {hasRunChip && <MessageCallingNote runs={runStatus} directory={directory} />}
        {hasRunChip && <AsleepLines runs={runStatus} directory={directory} alone={oneToOne && runStatus.length === 1} bubble={bubble !== undefined} />}
        {runStatus !== undefined && (
          <div className="flex min-w-0 flex-col empty:hidden" data-testid="message-run-status-slot">
            {standingCards !== undefined ? (
              <RequestCards
                messageId={message.id}
                channelId={message.channelId}
                createdAtMs={message.createdAtMs}
                requesterId={message.authorMemberId}
                body={deleted ? null : shownBody}
                runs={runStatus}
                standing={standingCards}
                directory={directory}
                thread={
                  threadRow === null ? null : (
                    <ThreadSummaryLine rollup={threadRow} directory={directory} onOpen={onOpenThread ? () => onOpenThread(message) : undefined} />
                  )
                }
                onOpenDecision={(opener, runId) => openRunStage(opener, [runId])}
              />
            ) : (
              <MessageRunStatus
                messageId={message.id}
                channelId={message.channelId}
                createdAtMs={message.createdAtMs}
                requesterId={message.authorMemberId}
                runs={runStatus}
                directory={directory}
                alone={railSpeaks}
              />
            )}
          </div>
        )}
        {!agentSide && showThought && runStatus !== undefined && (runStatus.length === 0 && !railSpeaks
          ? <div className="h-6 shrink-0" data-testid="request-thought-reserved" />
          : runStatus.map((run) => !railed(run)
            ? !excepted(run) && !(said(run) && run.phase === "succeeded") && <RequestThoughtLine key={run.id} run={run} directory={directory} hushed={railSpeaks} held={keptSlots.current.has(run.id)} />
            : keepsSlot(run) && <div key={run.id} className="h-6 shrink-0" data-testid="request-thought-reserved" />))}
        {renotifyInline && renotifyState.notice && (
          <div
            role="status"
            aria-live="polite"
            data-testid="message-renotify-notice"
            data-phase={renotifyState.notice.phase}
            className={cn(
              "mt-1 flex flex-wrap items-start gap-1 text-meta leading-snug",
              renotifyInline.tone === "warn" ? "text-warn" : "text-ink-muted"
            )}
          >
            {renotifyState.notice.phase === "pending" ? (
              <Loader2 className="mt-px size-3 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            ) : renotifyState.notice.phase === "accepted" ? (
              <Check className="mt-px size-3 shrink-0" aria-hidden="true" />
            ) : renotifyState.notice.phase === "network_error" ? (
              <WifiOff className="mt-px size-3 shrink-0" aria-hidden="true" />
            ) : (
              <AlertCircle className="mt-px size-3 shrink-0" aria-hidden="true" />
            )}
            <span>{renotifyInline.text}</span>
            {renotifyInline.retryable && (
              <>
                <span aria-hidden="true">·</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="message-renotify-retry"
                  data-row-action=""
                  onClick={() => void renotifyState.submit()}
                  className="h-auto px-1 text-meta font-semibold text-ink underline underline-offset-2"
                >
                  {formatMessage("timeline.renotify.retry")}
                </Button>
              </>
            )}
          </div>
        )}
        {!deleted && !hidden && <ConsentNote message={message} isAgent={isAgent} />}
        {!pillRow && reactionChips(false)}
        {rowError && (
          <div
            data-testid="message-action-error-slot"
            className={cn("relative layer-content-float", ROW_BANNER_STRADDLE_PAD_CLASS)}
          >
            <InlineBanner
              message={rowError}
              separator={false}
              actionLabel={formatMessage("timeline.message.dismiss")}
              onAction={() => setRowError(null)}
              testId="message-action-error"
            />
          </div>
        )}
        {failed && (
          // The retry lives on the row, not in a banner far from it (R-1 §3
          // "전송 실패 [재시도]"). It runs the composer's send path, so a
          // resend is a new send with a fresh idempotency key, not a replay.
          <span
            className="flex flex-wrap items-center gap-2 text-meta text-danger"
            data-testid="message-failed"
          >
            {formatMessage(CONNECTION_KEYS.sendFailed)}
            {message.body && onResend && (
              <button
                type="button"
                disabled={resending}
                data-testid="message-resend"
                data-row-action=""
                onClick={() => {
                  setResending(true);
                  void Promise.resolve(onResend(message)).finally(() =>
                    setResending(false)
                  );
                }}
                className="rounded-sm underline underline-offset-2 hover:text-ink focus-visible:focus-ring disabled:opacity-50"
              >
                {formatMessage(resending ? "timeline.message.resending" : CONNECTION_KEYS.resend)}
              </button>
            )}
          </span>
        )}
      </div>
      {actions && actionable && (
        <>
          <MessageActionSheet
            open={sheetOpen}
            onOpenChange={setSheetOpen}
            preview={previewText}
            available={available}
            copyState={copyState}
            callbacks={callbacks}
            onOpenPicker={() => openReactionPicker(actionTriggerRef.current)}
          />
          <EmojiPickerDialog
            open={pickerOpen}
            onOpenChange={setPickerOpen}
            onPick={(emoji) => callbacks.onReact(emoji)}
            opener={pickerOpener}
            anchor={pickerOpener}
            purpose="reaction"
            testId="reaction-picker"
          />
          <DeleteMessageDialog
            open={confirmOpen}
            onOpenChange={setConfirmOpen}
            pending={deletePending}
            onConfirm={() => {
              if (!actions) return;
              setDeletePending(true);
              setRowError(null);
              void actions
                .onDeleteMessage(message)
                .then(() => setConfirmOpen(false))
                .catch((error: unknown) => {
                  setRowError(formatMessage(deleteFailureKey(error)));
                  setConfirmOpen(false);
                })
                .finally(() => setDeletePending(false));
            }}
          />
          {!onOpenRemind && (
            <RemindDialog
              open={remindOpen}
              onOpenChange={(open) => {
                setRemindOpen(open);
                if (!open) setRemindError(null);
              }}
              mode="create"
              opener={rowOpener}
              preview={previewText}
              pending={reminderMutations.create.isPending}
              error={remindError}
              onCommit={(dueAtMs, note) => {
                setRemindError(null);
                reminderMutations.create.mutate(
                  {
                    channelId: message.channelId,
                    messageId: message.id,
                    dueAtMs,
                    note,
                    messagePreview: previewText,
                  },
                  {
                    onSuccess: () => setRemindOpen(false),
                    onError: (error: unknown) => {
                      // 오류 줄은 이 행의 상태라 지금 언어로 문장을 지어 쥔다(알림 칸이 상태를 키로 쥐는 길은 이 행이 옮겨질 때, #6058).
                      setRemindError(formatMessage(reminderFailureKey(error, "create")));
                    },
                  }
                );
              }}
            />
          )}
        </>
      )}
      </article>
    </MessageActionContextMenu>
  );
}

// ---- 구분선 -----------------------------------------------------------------
//
// 셋 다 **판정을 갖지 않는다.** 무슨 낱말인지·어느 쪽에 서는지·얼마나 띄우는지는
// 코어 `timeline/divider.ts`가 정하고 폰이 같은 값을 소비한다 (U1 M-2: 「같은
// 제품인데 폰과 웹이 다른 얼굴을 한다」 — 각자 짓는 한 고쳐도 다시 벌어진다).

/**
 * 라벨 조각들. **`figure`에만 `data-numeric`이 붙는다.**
 *
 * 1차는 그 표지를 라벨 전체에 걸어 한글 음절까지 자릿폭 고정에 밀어 넣었다 — 같은
 * 레포가 이미 실측으로 적어 둔 결함이다(`workstreams/model.ts`의 `RunClock`
 * 독스트링: 「7월  29일」처럼 음절 사이가 벌어진다). 숫자만 고정하고 산문은 놓아 준다.
 */
function DividerLabel({ segments }: { segments: readonly DividerSegment[] }) {
  return (
    <>
      {segments.map((segment, index) =>
        segment.kind === "figure" ? (
          <span key={index} data-numeric>
            {segment.text}
          </span>
        ) : (
          <span key={index}>{segment.text}</span>
        )
      )}
    </>
  );
}

/**
 * 구분선의 뼈대. 라벨이 먼저, rule이 나중 — 그것이 `DIVIDER_LABEL_SIDE`가
 * `"leading"`이라는 말이다.
 *
 * **N-1 정정:** 이 자리의 앞 독스트링은 여백을 「`style`로 건다」고 적고 있었는데
 * 구현은 `padClass`를 받는다. 1차의 잔해였고, `spacing.ts` 머리말이 정반대
 * 결정(CSP가 인라인 스타일을 막아 길은 클래스뿐이다)을 이미 설명하고 있었다.
 * 지금 참인 것만 남긴다: 간격의 정본은 코어이고 이 파일은 그 번역을 받는다.
 *
 * **색도 같은 구조가 됐다 (D-2).** `tone`은 이제 토큰 이름이 아니라 코어가 정한
 * **역할**(`DividerTone`)이고, 그 역할이 이 팔레트의 어느 토큰인지는
 * `dividerTone.ts` 한 자리가 답한다. 「accent인가」를 여기서 묻던 앞 판은 어느
 * 토큰인지만 말하고 왜 그 토큰인지는 말하지 않았다 — 팔레트를 손대는 사람에게
 * 안읽음 경계가 걸려 있다는 사실이 어디에도 없었다.
 */
function DividerRow({
  testId,
  segments,
  tone,
  padClass,
  extra,
}: {
  testId: string;
  segments: readonly DividerSegment[];
  /** 코어의 역할. 토큰은 `dividerTone.ts`가, 계약은 그 테스트가 잠근다. */
  tone: DividerTone;
  /** 코어의 간격을 옮긴 클래스. 둘이 갈라지면 `spacing.test.ts`가 붉다. */
  padClass: string;
  extra?: Record<string, string | number>;
}) {
  const paint = DIVIDER_TONE_CLASS[tone];
  return (
    <div
      className={cn(
        "flex items-center px-4 text-meta",
        padClass,
        DIVIDER_GAP_CLASS,
        paint.label
      )}
      data-testid={testId}
      data-label-side={DIVIDER_LABEL_SIDE}
      // 게이트가 이 줄의 색을 잴 때 「무엇이어야 하는가」를 함께 읽는다. 값이
      // 아니라 역할이므로 이 속성은 팔레트가 바뀌어도 같은 말을 한다.
      data-tone={tone}
      {...extra}
    >
      <span className="shrink-0 whitespace-pre">
        <DividerLabel segments={segments} />
      </span>
      <span
        aria-hidden="true"
        data-divider-rule=""
        className={cn("flex-1", DIVIDER_RULE_CLASS, paint.rule)}
      />
    </div>
  );
}

/**
 * 두 자리에서 같은 날짜와 시각의 옷을 쓴다.
 *
 * **`nowMs`를 받는 것이 H-4의 수리다.** 「오늘」인지 아는 데는 그 행의 시각만으로
 * 부족하고, 그것이 1차가 절대 표기만 그린 이유였다 — 오늘 대화를 보면서 「2026년 8월
 * 5일」을 읽고 그게 오늘인지 스스로 계산해야 했다. 상대 표기 함수는 이 파일에 이미
 * 있었다(`relativeLabel`, 스레드 롤업이 쓰던 것 — 요약 줄에서 시간 문구가 빠지며 #4878이 지웠다).
 */
export function DayDivider({ atMs, nowMs, floating = false, withTime = false }: { atMs: number; nowMs: number; floating?: boolean; withTime?: boolean }) {
  const formatMessage = useFormatMessage();
  return (
    <div
      className={cn("text-center text-meta font-medium text-ink-muted", !floating && DAY_DIVIDER_PAD_CLASS)}
      data-testid={floating ? "floating-day" : "day-divider"}
      data-day-at={floating ? undefined : atMs}
      role={floating ? undefined : "separator"}
      aria-hidden={floating || undefined}
      aria-label={floating ? undefined : dayDividerLabel(formatMessage, atMs, nowMs) + (withTime ? " " + timeLabel(atMs) : "")}
    >
      <DividerLabel segments={dayDividerSegments(formatMessage, atMs, nowMs)} />
      {withTime && <span data-numeric> {timeLabel(atMs)}</span>}
    </div>
  );
}

/**
 * Unread boundary. Count is server truth (P7), never a local tally.
 *
 * 세 구분선 중 **경계를 그리는 색을 지는 것은 이 줄 하나**다 (D-2). 그 판정은
 * 코어에 있고 여기서는 이름으로 받는다 — 이 파일이 「accent」라고 적고 있던 동안
 * 그 선택은 팔레트를 손대는 사람에게 보이지 않았다.
 */
export function UnreadDivider({ count }: { count: number }) {
  const formatMessage = useFormatMessage();
  return (
    <DividerRow
      testId="unread-divider"
      segments={unreadDividerSegments(formatMessage, count)}
      tone={DIVIDER_TONE.unread}
      padClass={MARKER_DIVIDER_PAD_CLASS}
      extra={{
        "aria-label": unreadDividerLabel(formatMessage, count),
        role: "separator",
      }}
    />
  );
}

import { ComposerExpressionPreview } from "@/features/expressions/ComposerExpressionPreview";
import { ComposerExpressionSuggest, type ExpressionSuggestHandle } from "@/features/expressions/ComposerExpressionSuggest";
import { useExpressions } from "@/features/expressions/context";
import { useExpressionSuggest } from "@/features/expressions/useExpressionSuggest";
import { isKeywordOnlyInput } from "@momo/core/features/expressions/suggest";
import type { Expression } from "@momo/core/features/expressions/types";
import { dmAdmissionCandidates, dmAdmissionHint } from "@momo/core/features/agents/dmAdmission";
import {
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { useNavigate } from "react-router-dom";
import type {
  Channel,
  MessageAttachment,
  RequestRouting,
  RosterMember,
} from "@momo/core/lib/api";
import { cn } from "@/design/lib/cn";
import { applyKeyboardModality } from "@/design/focusModality";
import { useSession } from "@/app/session";
import { useIsMobileShell } from "@/app/shellNav";
import type { Directory } from "@/features/workspace/useWorkspace";
import {
  composerKeyIntent,
  isComposingEvent,
  isWithinJustComposedWindow,
  keyKeepsCompositionGuard,
} from "@momo/core/features/chat/composerKeys";
import type { RecipientKind } from "@momo/core/lib/koreanParticle";
import {
  COMPOSER_KEYS_HINT_KEY,
  HINT_SEPARATOR,
  composerFieldLabel,
} from "@momo/core/features/chat/composerCopy";
import { useFittedComposerPlaceholder } from "@/features/chat/placeholderFit";
import { ComposerActivityRail } from "@/features/agents/ActivityRail";
import { isRailReserved } from "@/features/agents/railReservation";
import { memberFor } from "@/features/workspace/useWorkspace";
import {
  MENTION_ROUTING_ROW_CLASS,
  MentionRoutingBar,
} from "@/features/routing/MentionRoutingBar";
import { composerRoutingSlot } from "@/features/chat/composerRoutingSlot";
import { useMentionRouting } from "@/features/routing/useMentionRouting";
import { mentionRoutingTarget, type MentionRoutingTarget } from "@momo/core/features/routing/mentionTargets";
import { routingPayload } from "@momo/core/features/routing/routingModel";
import { calledAgents } from "@momo/core/features/routing/mentionTargets";
import { agentWillNotAnswer, answeringMentionTarget, composerAgentNotice } from "@momo/core/features/ai/aiMention";
import type { QuoteDraft } from "@momo/core/features/timeline/quote";
import { QuoteChip } from "@/features/timeline/QuoteBlock";
import { TypingLine } from "@/features/chat/TypingLine";
import {
  composerMetaMode,
  keepPhoneDmHint,
} from "@/features/chat/composerMeta";
import { useTypingSend } from "@/features/chat/useTyping";
import { useTypists } from "@/features/chat/typingStore";
import {
  COMPOSER_SEED_EVENT,
  clearDraft,
  holdOpenDraftChannel,
  readDraft,
  writeDraft,
} from "@/features/chat/draftStore";
import { BEFORE_RELAUNCH_EVENT } from "@/features/updates/relaunchFlush";
import { rememberSendLearned, useSendHintNeeded } from "@/features/chat/sendHint";
import { COMPOSER_MAX_ROWS, useAutoGrow } from "@/features/timeline/useAutoGrow";
import { useDmDeliveryHint } from "@/features/chat/useDmDeliveryHint";
import { useOffline } from "@/features/common/useOffline";
import { useComposerBlockedLine } from "@/features/common/blockedLines";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import { AttachmentTray } from "@/features/attachments/AttachmentTray";
import {
  acknowledgeNotices,
  addFiles,
  clearSurface,
  dropDraft,
  retryDraft,
  surfaceKey,
  takeSent,
  useAttachmentSurface,
} from "@/features/attachments/draftStore";
import {
  sendBlockKey,
  sendBlockReason,
} from "@momo/core/features/attachments/model";
import { useComposerDropZone } from "@/features/attachments/useComposerDropZone";
import { ComposerAutocompleteList } from "@/features/chat/ComposerAutocompleteList";
import { useComposerAutocomplete } from "@/features/chat/useComposerAutocomplete";
import type { ComposerCandidate } from "@/features/chat/composerAutocomplete";
import { hasLocalCardHost, openLocalCardIn } from "@/features/chat/localCards";
import { caretOnFirstVisualLine } from "@/features/chat/caretLine";
import { rememberSettingsOpener } from "@/features/settings/settingsFocus";
import { isDesktop } from "@/lib/tauri";
import { getCurrentSlot } from "@/lib/session";
import type {
  Command as RegistryCommand,
  CommandContext,
  LocalCardArgs,
} from "@momo/core/features/commands/registry";
import {
  parseSlashCommand,
  slashCommandById,
} from "@momo/core/features/commands/slash";
import { containsSecretKey } from "@momo/core/features/chat/secretKey";
import { SecretKeyBlockNotice } from "@/features/chat/SecretKeyBlockNotice";
import { SCHEDULED_COPY } from "@momo/core/features/scheduled/copy";
import { ScheduleDialog } from "@/features/scheduled/ScheduleDialog";
import { ComposerContextBand, ComposerHostChip } from "@/features/chat/ComposerContextBand";
import {
  COMPOSER_TEXTAREA_CLASS,
  ComposerCard,
  ComposerSend,
  ComposerTools,
} from "@/features/chat/ComposerCard";
import { ComposerLinkPreview } from "@/features/chat/ComposerLinkPreview";
import { useComposerLinkPreview } from "@/features/chat/useComposerLinkPreview";
import { composerContextBandShows, composerContextHost } from "@/features/chat/composerContext";
import { ScheduledBanner } from "@/features/scheduled/ScheduledBanner";
import { useComposerSchedule } from "@/features/scheduled/useComposerSchedule";
import { PersonalCallNotice, PersonalCallPreview } from "@/features/chat/PersonalCallLine";
import type { PersonalCallController } from "@/features/chat/usePersonalCall";
import type { PersonalCallSpec } from "@/features/work/personalAgentCalling";
import { useComposerEmoji } from "@/features/chat/useComposerEmoji";
import { useComposerFormat } from "@/features/chat/useComposerFormat";
import { ComposerFormatTray } from "@/features/chat/ComposerFormatTray";
import {
  COMPOSER_FORMAT_LINK_HINT_KEY,
  COMPOSER_FORMAT_LINK_HREF_KEY,
  composerFormatHasPendingLink,
} from "@/features/chat/composerFormat";
import { EmojiPickerDialog } from "@/features/emoji/EmojiPickerDialog";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { canOpenChannelAgentInvite } from "@momo/core/features/hostedAgents/quickAdd";
import { AddChannelMemberOpenContext } from "@/features/channels/useAddChannelMember";

// =============================================================================
// Composer (R-1 §3). Send plus the @mention skeleton. ↵ sends, ⇧↵ is a line
// break, ⌘↵ still sends, Esc dismisses the mention list.
//
// ↵ was the line break until goal B8: every messenger a reader has used sends
// on it, so "왜 안 보내지" was the single most repeated moment of the QA sweep.
// The exception that makes the swap safe is the IME one, and it is big enough
// to live in its own tested file (composerKeys.ts): a 한글 sentence is composed
// before it is committed, and the Enter that commits it is the IME's keystroke,
// not a send.
//
// The mention list is hand-rolled rather than cmdk/Command: a Command popover
// owns its own input and would pull focus out of the textarea mid-sentence.
// This keeps the caret in the textarea and exposes a listbox for a11y.
//
// Sending is NOT owned here (M10): `onSend` is useTimeline's one send path, so
// the local echo, the seq reconcile and the failure state all live next to the
// timeline that renders them. The composer's job ends at clearing the input,
// which it does immediately: the message is already on screen as a pending row,
// and a composer that stays full while its message is visible below reads as if
// nothing happened.
//
// ## U4-f — 미완성이던 세 자리 (진단 H-10 / M-7)
//
// 1. **초안이 채널 전환에 살아남는다.** 본문이 `useState`에만 있어서, 반쯤 쓴
//    문단이 탭 한 번에 없어졌다. 저장 위치와 수명 정책은 `draftStore.ts`에.
// 2. **오프라인에서는 보내지 않는다.** `connStatus`를 읽고는 있었지만 활동바
//    표시에만 썼고, 전송 버튼의 유일한 비활성 조건은 빈 텍스트였다. 끊긴 채로
//    누른 전송은 실패 행 하나를 만들고 끝난다. 다만 **입력창은 잠그지 않는다** —
//    연결이 끊겼다고 글을 쓰지 못할 이유가 없고, 그동안 쓴 것은 초안이 지킨다.
// 3. **자라는 방식을 고친다.** 앞 판은 `text.split("\n").length`로 **하드 개행만**
//    셌다. 한국어 메시지는 줄바꿈 없이 한 문단으로 오고 창 폭에서 접히는 쪽이
//    흔하므로, 길게 감긴 한 줄 문단에서는 상자가 자라지 않았다. `scrollHeight`를
//    재는 `useAutoGrow`가 같은 레포에 있었고 스레드 컴포저와 수정 입력창은 이미
//    그것을 쓰고 있었다 — 컴포저만 안 썼다.
// =============================================================================

const MIN_ROWS = 1;
const MAX_ROWS = COMPOSER_MAX_ROWS;

/**
 * 컴포저 힌트 판. 데스크톱에서는 U-8 공유 액션 슬롯이고, 폰 DM에서는 기존처럼
 * 그릇 바로 위의 상시 안내다. `sharedRow`가 두 배치의 경계를 DOM에도 남긴다.
 */
function ComposerHint({
  dmHint,
  keysHintNeeded,
  pendingLink,
  sharedRow,
}: {
  /** `useDmDeliveryHint`: the sentence the server's delivery state makes true (#2891). */
  dmHint: string | null;
  keysHintNeeded: boolean;
  pendingLink: boolean;
  sharedRow: boolean;
}) {
  const formatMessage = useFormatMessage();
  const lead = pendingLink || dmHint !== null;
  return (
    <p
      id="composer-hint"
      // 공유 판은 액션 아이콘과 보내기 사이에서 이미 예약된 가로폭만 쓴다. 별도
      // 26px 행을 두면 ↵를 배운 뒤에도 타임라인과 그릇 사이에 죽은 밴드가 남는다.
      // 폰 DM 판만 그릇 위에 서므로 기존 텍스트 기둥 인셋(px-6)을 유지한다.
      className={cn(
        sharedRow
          ? "min-w-0 flex-1 truncate text-right text-meta text-ink-muted"
          : "px-6 pb-2 text-meta text-ink-muted",
        dmHint === null && !pendingLink && "wide-only"
      )}
      data-testid="composer-hint"
      title={typeof dmHint === "string" ? dmHint : undefined}
      data-composer-meta-slot={sharedRow ? "" : undefined}
    >
      {pendingLink && (
        <span data-testid="composer-link-hint">
          {formatMessage(COMPOSER_FORMAT_LINK_HINT_KEY)}
        </span>
      )}
      {dmHint !== null && (
        <span data-testid="composer-dm-hint">
          {pendingLink ? HINT_SEPARATOR : ""}
          {dmHint}
        </span>
      )}
      {keysHintNeeded && (
        <span className="wide-only @max-md:hidden" data-testid="composer-keys-hint">
          {lead ? HINT_SEPARATOR : ""}
          {formatMessage(COMPOSER_KEYS_HINT_KEY)}
        </span>
      )}
    </p>
  );
}

function withoutAgent(target: MentionRoutingTarget, memberId: string | undefined): MentionRoutingTarget {
  if (memberId === undefined || target.kind === "none") return target;
  const agents = (target.kind === "one" ? [target.agent] : target.agents).filter((agent) => agent.id !== memberId);
  if (agents.length === 0) return { kind: "none" };
  if (agents.length === 1) return { kind: "one", agent: agents[0]! };
  return { kind: "many", agents };
}

export function Composer({
  workspaceId,
  channelId,
  channel,
  directory,
  channels,
  channelLabel,
  recipient,
  dmAgent,
  quote,
  onCancelQuote,
  onSend,
  personalCall,
  onEditLast,
}: {
  /** ADR-0149 - 「작성 중」 발행은 워크스페이스로 스코프된 라우트다. */
  workspaceId: string;
  /** Scopes the agent working signal to this channel; sending goes via onSend. */
  channelId: string;
  channel?: Channel | null;
  directory: Directory;
  /**
   * `#` 자동완성의 후보 (#1930). 이미 받아 둔 채널 스토어를 그대로 받는다 —
   * 컴포저가 자기 질의를 서버에 다시 묻지 않는다.
   */
  channels: Channel[];
  channelLabel: string;
  /**
   * 이 label 이 **방 이름인가 사람 이름인가** (#1384). DM 의 label 은 상대의
   * displayName 이므로(`channelLabelParts`) 조사가 갈린다: 방은 에, 사람은
   * 에게. 기본값을 두지 않는 것은 의도다 — 모르는 채로 그린 화면이 「hermes에
   * 메시지 보내기」였고, 조사는 한국어 독자에게 렌더링 디테일이 아니다.
   */
  recipient: RecipientKind;
  /**
   * The agent this channel answers without an @mention
   * (`dmAutoReplyAgent`), or null. Present only to decide one sentence of
   * hint copy: the routing decision is the server's and is never taken here.
   */
  dmAgent: RosterMember | null;
  /**
   * ADR-0148 - 이 글이 가리키는 메시지, 또는 null. 채널 표면이 들고 있는 이유는
   * 인용을 거는 행위가 **타임라인에서** 일어나고 컴포저는 마운트/언마운트되기
   * 때문이다: 여기 두면 스레드를 열었다 닫는 사이에 걸어 둔 인용이 사라진다.
   */
  quote: QuoteDraft | null;
  onCancelQuote: () => void;
  /**
   * useTimeline's send: inserts the local echo, then reconciles by seq.
   * `routing` is ADR-0134 D1's per-request override and is undefined for every
   * send that inherits, which is every send this ticket did not change.
   * `replyToId` is the quote binding and travels the same one write path.
   */
  onSend: (
    body: string,
    options?: {
      routing?: RequestRouting;
      replyToId?: string;
      attachments?: MessageAttachment[];
      /** 내 개인 에이전트를 불렀다(#3653): 메시지를 보낸 뒤 서명해 내 맥을 부른다. */
      personalCall?: PersonalCallSpec;
      /**
       * #5005 - 입력칸 위 링크 미리보기의 ✕(「이번 메시지는 미리보기 없이 보내기」). 켠 때(`true`)만 키가 간다.
       * 이 메시지에는 링크 카드가 하나도 생기지 않는다(ADR-0170 증보 2026-11-01 D21).
       */
      suppressUnfurl?: boolean;
      /**
       * #5453 - 입력창 위에서 미리 본 이모티콘·GIF. 있으면 보내기 한 번이 표현 메시지 → 글 메시지 둘을 나간다(순서와 멱등은 `useTimeline`이 코어
       * `sendBundle`로 지킨다). 글이 비어도 표현만 나간다.
       */
      expression?: Expression;
    }
  ) => Promise<void> | void;
  /**
   * 소유자가 `@<내 개인 에이전트>`를 부르면(또는 별칭 DM이면) 도착지 한 줄을 보이고 전송에 호출을
   * 싣는다. 없으면 이 컴포저는 예전 그대로 메시지만 보낸다. 판정은 안내용이고 문은 서버다.
   */
  personalCall?: PersonalCallController;
  /**
   * #5191 - 빈 입력칸에서 ↑: 이 대화에서 내 마지막 글 있는 메시지를 고치게 한다(Slack식). 열었으면 `true`, 고칠 메시지가
   * 없어 아무것도 안 했으면 `false`(그때 ↑ 는 원래 키로 남는다). 없으면 이 컴포저는 예전 그대로다 — 이 prop 을 적지 않는
   * 호출부는 코어에 `textEmpty` 도 보내지 않아, ↑ 의 동작이 한 글자도 다르지 않다. (스레드 입력칸은 별도 컴포넌트라 이 길이 없다.)
   */
  onEditLast?: () => boolean;
}) {
  // 이 입력창이 마운트된 계정 칸. 계정 전환으로 내려갈 때 정리 함수가 새 칸에 쓰지 않게 잡아 둔다(ADR-0227 I-4, #6368).
  const [accountSlot] = useState(getCurrentSlot);
  // 초안은 이 채널의 것이다. 첫 렌더에서 바로 읽는 이유는 한 프레임의 빈 입력창이
  // 「초안이 없다」로 읽히기 때문이다 — 그 프레임에 사람이 타이핑을 시작하면 복원이
  // 그 글자를 덮어쓴다.
  const [text, setText] = useState(() => readDraft(workspaceId, channelId, Date.now(), accountSlot));
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // 키 모양을 보고 전송을 막은 횟수 (#2942 GC-1). 0이면 경고가 없고, 막은 뒤
  // 글을 고치면 0으로 내려간다. 횟수인 이유: 경고가 떠 있는 채 다시 ↵하면 줄을
  // 새로 세워(key) 화면 낭독기가 다시 읽게 한다(design-review N-4).
  const [secretBlocks, setSecretBlocks] = useState(0);
  const secretBlocked = secretBlocks > 0;
  // 키 차단 줄의 첫 문장은 막은 길이 정한다: 보내기는 「보내지 않았어요」, 예약은 「예약하지 않았어요」(예약 UI 명세 0.4).
  const [secretVia, setSecretVia] = useState<"send" | "schedule">("send");
  const formatMessage = useFormatMessage();
  const cardAvailable = hasLocalCardHost(channelId);
  const { session, connStatus } = useSession();
  const autocomplete = useComposerAutocomplete({
    value: text,
    members: dmAdmissionCandidates(channel, directory.members, session.member.id),
    viewerHumanId: session.member.id,
    channels,
    inputRef,
    onValueChange: (next) => {
      setText(next);
      setSecretBlocks(0);
      // 키 모양이 든 글은 저장소가 스스로 두지 않는다(`draftStore.writeDraft`).
      writeDraft(workspaceId, channelId, next, Date.now(), accountSlot);
    },
    onRunCommand: (candidate) => runCommandCandidate(candidate),
    commandCardAvailable: cardAvailable,
  });
  const setAutocompleteCaret = autocomplete.setCaret;
  const closeAutocomplete = autocomplete.close;
  const emoji = useComposerEmoji({
    value: text,
    inputRef,
    onValueChange: autocomplete.replaceValue,
  });
  // 이모티콘 창에서 고른 큰 그림(이모티콘·GIF)은 글에 `:이름:`으로 들어가지 않고 입력창 위에 미리 서 있다(#5453). 보내기 한 번이 그림 → 글 순서로 둘을
  // 보낸다. 고른 뒤 그 표현이 숨겨졌거나 지워졌으면(`expressionGone`) 보내지 않고 미리 보기가 한 문장으로 말한다 - 몰래 그림만 빼고 보내지 않는다.
  const { cache: expressionCache } = useExpressions();
  const [pendingExpression, setPendingExpression] = useState<Expression | null>(null);
  // 고를 때 활성이었으므로, 지금도 같은 상태인 등록이 보관함에 있으면 살아 있는 것이다(숨김·삭제로 바뀌었으면 없다). 최신 객체를 보낸다.
  const livePending =
    pendingExpression === null
      ? null
      : (expressionCache.items.find((entry) => entry.id === pendingExpression.id && entry.status === pendingExpression.status) ?? null);
  const expressionGone = pendingExpression !== null && livePending === null;
  const format = useComposerFormat({
    value: text,
    inputRef,
    autocompleteVisible: autocomplete.visible,
    onValueChange: autocomplete.replaceValue,
    surfaceKey: `${workspaceId}:${channelId}`,
  });
  // Stamped on `compositionend`, cleared on `keyup`/`blur` or after
  // `JUST_COMPOSED_WINDOW_MS` (composerKeys.ts, #6474).
  // In WebKit, which is the Tauri shell's engine, `compositionend` is dispatched
  // BEFORE the keydown of the Enter that committed the composition, so by the
  // time we see that keydown `isComposing` is already false. This ref is the
  // only thing standing between a 한글 sentence and being posted half-written.
  const compositionEndedAtRef = useRef<number | null>(null);

  // The clock is mounted for THIS channel's turns, not the workspace's: the
  // store is workspace-wide, and gating on its size alone re-rendered the
  // composer once a second because an agent was busy in a channel nobody here
  // is looking at. The membership test is clock-free, so it can decide whether
  // to start the clock before there is one.
  //
  // `useTickingNow` returns the render's own clock whatever the argument says;
  // the argument only buys the 1Hz re-render. That is what makes the same
  // `nowMs` safe to hand to the staleness filter. Handing it a value the tick
  // captured meant that with the rail down (no tick) the clock froze at the
  // moment the socket died, `isStaleSignal` compared two fixed numbers, and the
  // 90s TTL could never fire on this surface at all. Now every render, from
  // whatever cause, re-reads the wall clock and drops what has gone quiet.
  const navigate = useNavigate();
  // 폰에서는 Enter가 계속 줄바꿈이다 (goal B8 H4). 소프트 키보드에는 Shift+Enter가
  // 없어서, Enter를 전송으로 바꾸면 여러 줄 쓰기를 통째로 없애게 된다. 힌트 줄도
  // 같은 중단점에서 접히므로 화면과 키가 어긋나지 않는다.
  const isMobile = useIsMobileShell();
  const railLive = connStatus === "connected";
  // 레일 상태와 **다른 질문**이다. `railLive`는 웹소켓이 붙어 있는가이고, 전송은
  // REST POST로 나간다 — 레일이 끊겨 있어도 그 POST는 멀쩡히 성공한다. 여기서
  // 필요한 것은 「이 요청이 나갈 수 있는가」이고, 그 답은 연결 상태 모델의 게이트
  // (`useOffline`, #5220)가 한다: 기기 오프라인이거나 서버에 닿지 못함이 확정일 때만
  // 막고, 실시간(소켓)만 끊긴 것은 막지 않는다. 승인 경로가 같은 판단을 한다.
  const offline = useOffline();
  // 막았을 때 위 한 줄과 보내기 단추의 설명이 말하는 문장(U4-6 리뷰 H-1, #5239). 문장은 이 파일에 없다: 막은 원인(기기 오프라인 ·
  // 서버에 닿지 못함)에 따라 연결 상태 모델이 사전 키를 고르고(`connection.composer.*`), 이 파일은 읽기만 한다. 한 줄과 단추 `title`이
  // 같은 값을 쓴다.
  const blockedLine = useComposerBlockedLine();
  // 링크를 넣고 멈추면 입력칸 위에 카드가 뜬다(#5005). 오프라인에서는 묻지 않고, 풀리면 이어서 묻는다.
  const linkPreview = useComposerLinkPreview({
    workspaceId,
    channelId,
    text,
    paused: offline,
  });
  // 글을 치다 0.3초 멈추면 입력창 위에 맞는 이모티콘·GIF 추천이 뜬다(#5476). 맞추기는 기기 안에서만 한다(네트워크 없음). 이미 미리 본 그림이 있거나(큰 그림은 하나),
  // 오프라인이거나(그림을 받을 수 없다), 멘션·채널·`:` 후보나 `/` 명령을 치는 중이면(`autocomplete.kind`) 줄이 서지 않는다.
  const suggestRef = useRef<ExpressionSuggestHandle>(null);
  // 줄은 **방금 친 낱말**(캐럿 바로 앞 낱말)이 키워드일 때만 선다(#5602 M1): 캐럿은 0.3초 쉼이 끝나는 순간 입력칸에서 읽는다.
  const suggest = useExpressionSuggest({
    workspaceId,
    channelId,
    text,
    readCaret: () => inputRef.current?.selectionStart ?? null,
    enabled: !offline && pendingExpression === null && autocomplete.kind === null && parseSlashCommand(text) === null,
  });
  // 키 배치 설명이 아직 필요한가 (감사 M-7). 이 기기에서 ↵로 한 번 보내면 꺼진다.
  const keysHintNeeded = useSendHintNeeded();

  // ── 첨부 (ADR-0151 D2) ────────────────────────────────────────────────────
  //
  // 트레이는 이 컴포넌트 밖에 산다(`draftStore.ts`). 30 MB 를 60% 올려 둔 상태에서
  // 스레드를 열었다 닫는 것이 그 60% 를 버릴 이유가 아니고, 이 컴포넌트는 채널
  // 전환에 언마운트되지 않으므로 상태가 여기 있으면 채널마다 갈라지지도 않는다.
  const trayKey = surfaceKey(workspaceId, channelId, undefined, accountSlot);
  const tray = useAttachmentSurface(trayKey);
  const attachTarget = useMemo(
    () => ({ workspaceId, channelId }),
    [workspaceId, channelId]
  );
  const onFiles = (files: File[], batch?: { folders?: number }) =>
    addFiles(trayKey, attachTarget, files, batch);
  const [pasteOfflineNotice, setPasteOfflineNotice] = useState(false);
  useEffect(() => {
    setPasteOfflineNotice(false);
  }, [offline, trayKey]);
  // 오프라인에서는 새 파일을 받지 않는다. 전송과 같은 이유이고 더 직접적이다:
  // 업로드는 네트워크 세 왕복이라, 끊긴 채로 시작하면 세 번 다 실패한다.
  const drop = useComposerDropZone(onFiles, !offline, () =>
    setPasteOfflineNotice(true)
  );
  const attachBlock = sendBlockReason(tray.drafts);
  // 발치의 문장과 버튼의 툴팁이 **한 곳**에서 난다. 갈라 두면 하나만 고쳐지고,
  // 리뷰 M-1 이 잡은 "없는 버튼을 가리키는 안내"가 툴팁에만 남는다.
  const attachBlockKey = sendBlockKey(tray.drafts);
  const attachBlockCopy = attachBlockKey === null ? null : formatMessage(attachBlockKey);

  // ── 「작성 중」 (ADR-0149) ────────────────────────────────────────────────
  //
  // 송신은 레일이 살아 있을 때만 한다. 소켓이 죽어 있으면 발행은 REST로 나가지만
  // 아무도 그것을 구독하고 있지 않으므로, 그 요청은 서버 rate limit만 먹는다.
  const me = session.member.id;
  const openAddMember = useContext(AddChannelMemberOpenContext);
  const viewerMember = memberFor(directory, me);
  const viewerRole =
    viewerMember?.kind === "human" && viewerMember.status === "active"
      ? viewerMember.role
      : undefined;
  const canMentionInviteAgent =
    openAddMember !== null &&
    channel !== null &&
    channel !== undefined &&
    canOpenChannelAgentInvite(viewerRole, channel.kind, channel.archivedAtMs !== undefined);
  const typing = useTypingSend(workspaceId, channelId, { enabled: railLive });
  const typists = useTypists({
    channelId,
    myMemberId: me,
    // 에이전트를 화면에서 떨군다. 서버가 403으로 막지만 이것은 화면의 방어다:
    // 그려지는 순간 「사람은 작성 중, 에이전트는 작업 중」이 화면에서 깨진다.
    // 명부에 없는 id도 떨군다 - 이름 없는 「누군가 작성 중」은 정보가 0이다.
    isEligible: (memberId) => memberFor(directory, memberId)?.kind === "human",
  });
  // 에이전트가 있는 채널은 입력창 위에 레일 칸을 **미리** 잡는다(#4619): 줄이 서고 사라져도 타임라인이
  // 밀리지 않으려면 칸이 먼저 있어야 한다. 칸이 폼의 윗 여백을 대신하므로 폼에 `data-rail`을 달아 `pt-0`이 되게 한다.
  const railReserved = isRailReserved({ dmAgent, directory, channelId });

  /**
   * 공유 액션 슬롯을 힌트가 차지하는가 (U-8 · #1749).
   *
   * 폰에서 키 힌트는 원래 보이지 않는다. 남의 「작성 중」은 이 슬롯이 아니라 카드 아래 늘 잡아 둔 줄(`TypingLine`)에
   * 서므로(#5567) 누가 치기 시작해도 힌트와 컴포저가 그대로다. DM 힌트는 폭과 무관한 방의 성질이므로 기존처럼 폰에도 남는다.
   */
  const deliveryHint = useDmDeliveryHint({ workspaceId, channelId, directory, dmAgent });
  const dmHint = dmAdmissionHint(text, channel, directory, session.member.id) ?? deliveryHint;
  const pendingLink = composerFormatHasPendingLink(
    text,
    formatMessage(COMPOSER_FORMAT_LINK_HREF_KEY)
  );
  const metaMode = composerMetaMode({
    hasDmHint: dmHint !== null,
    keysHintNeeded,
    isMobile,
    hasPendingLink: pendingLink,
  });
  const persistentPhoneDmHint = keepPhoneDmHint({
    hasDmHint: dmHint !== null,
    isMobile,
  });
  const showComposerHint = persistentPhoneDmHint || metaMode === "hint";

  // 실제로 차지한 높이를 재서 자란다 (진단 H-10 / 감사 M-7). 앞 판의 `\n` 세기는
  // **접힌 줄을 못 봤다** — 한국어 메시지는 줄바꿈 없이 한 문단으로 오고 창 폭에서
  // 세 줄로 접히는 쪽이 흔하다. 같은 함수를 스레드 컴포저와 수정 입력창이 이미
  // 쓰고 있었고, 여기만 자기 산수를 갖고 있었다.
  useAutoGrow(inputRef, text, { minRows: MIN_ROWS, maxRows: MAX_ROWS });

  // 사람이 친 글은 상자가 자라서 받고(위), 빈 상자의 문장은 **줄어들어서** 받는다
  // (#1422). 상자가 좁으면 코어가 이름 붙인 절을 통째로 버린다 — 어느 절을 언제
  // 버리는지는 코어의 규칙이고, 여기 있는 것은 이 상자에서 무엇이 드는지를 답할
  // 수 있는 자뿐이다(`placeholderFit.ts`).
  const placeholder = useFittedComposerPlaceholder(
    inputRef,
    channelLabel,
    recipient
  );

  // 1회 오버라이드는 지금 이 글이 부르는 에이전트에 붙는다(ADR-0134 D1). 대상은
  // 확정된 멘션이 아니라 **텍스트에 남아 있는 멘션**에서 다시 계산한다: 사람이
  // 고른 뒤 그 핸들을 지웠다면 붙일 요청 자체가 없어졌기 때문이다.
  const callPlan = useMemo(
    () => (personalCall ? personalCall.planFor(text) : null),
    [personalCall, text]
  );
  // 내 개인 에이전트는 서버의 응답 라우팅(모델·강도 「이번만 바꾸기」)이 아니라 내 맥의 하네스가
  // 일한다. 그 줄을 세우면 이 글에 적용되지 않는 값을 고르게 하는 거짓 약속이라 대상에서 뺀다.
  const routingTarget = useMemo(
    () => withoutAgent(mentionRoutingTarget(text, directory.members), callPlan?.agent.memberId),
    [text, directory.members, callPlan]
  );
  // 라우팅 줄·「이번만 바꾸기」 범위는 **답할 에이전트만** 센다(#3444). 답하지 않는 에이전트는
  // 아래 한 줄이 말한다: 같은 에이전트가 두 줄에 서로 다른 말로 서 있으면 모순이다.
  const answeringTarget = useMemo(
    () => answeringMentionTarget(routingTarget, session.member.id),
    [routingTarget, session.member.id]
  );
  const routing = useMentionRouting(answeringTarget);
  // 못 부르는(남의 구독·개인 키) 또는 쉬는(Claude 문의 중) 에이전트를 부르는 글이면 한 줄 (AIH-9).
  const calledNow = calledAgents(routingTarget);
  const agentNotice = composerAgentNotice(formatMessage, calledNow, session.member.id);
  // 부른 에이전트가 전부 답하지 않으면 「이번만 바꾸기」 줄은 거짓 약속이다: 한 줄이 그 자리를 대신한다.
  const noneAnswer =
    calledNow.length > 0 && calledNow.every((agent) => agentWillNotAnswer(agent, session.member.id));

  // 줄이 한 번 생기면 이 글을 다 쓸 때까지 자리를 비워 둔다.
  //
  // 멘션을 확정했다 지웠다 하는 동안 줄이 붙었다 떨어지면 입력창이 캐럿 아래에서
  // 세로로 튄다(R1 M11). 한 번의 작성에서 이동은 한 번이면 충분하고, 그 한 번은
  // 사람이 에이전트를 부른 순간이다. 비어 있는 자리는 구분선 하나이고 아무것도
  // 주장하지 않는다. 글을 비우거나 보내면 자리도 함께 사라진다.
  const [rowReserved, setRowReserved] = useState(false);
  const hasTarget = routingTarget.kind !== "none";
  useEffect(() => {
    if (hasTarget) setRowReserved(true);
    else if (text.trim() === "") setRowReserved(false);
  }, [hasTarget, text]);
  const routingSlot = composerRoutingSlot({ hasTarget, noneAnswer, rowReserved, hasNotice: agentNotice !== null });

  // ── 초안 (U4-f · 진단 H-10) ────────────────────────────────────────────────
  //
  // 이 컴포넌트는 채널을 옮겨도 **언마운트되지 않는다**(ChatShell이 key를 걸지
  // 않는다). 그래서 「떠나기」와 「들어오기」를 이 효과 하나가 진다: 정리 함수가
  // 떠나는 채널에 지금 글을 남기고, 본문이 들어오는 채널의 글을 꺼낸다. 두 일을
  // 한 효과에 두는 이유는 순서가 load-bearing이기 때문이다 — 갈라 두면 복원된
  // 글이 떠나는 채널의 열쇠로 저장되는 순서가 만들어질 수 있다.
  //
  // 의존성에 `text`가 없는 것도 의도다. 넣으면 이 효과가 타이핑마다 돌면서 매
  // 글자에 채널을 새로 여는 셈이 된다. 지금 글은 `textRef`가 나르고, 저장은
  // 아래 `onChange`가 매 입력마다 이미 한다 — 여기 정리 함수는 **마지막 한 번**을
  // 보장하는 자리다(마지막 입력과 전환 사이에 아무 일도 없어야 한다는 가정을
  // 두지 않는다).
  //
  // `pagehide`가 함께 있는 이유: 창을 닫거나 탭을 치우는 손은 정리 함수를 부르지
  // 않는다. `beforeunload`가 아닌 이유는 모바일 사파리가 bfcache로 들어갈 때
  // 그것을 부르지 않기 때문이고, 그 차이만큼 글이 사라진다.
  const textRef = useRef(text);
  textRef.current = text;
  useEffect(() => {
    const restored = readDraft(workspaceId, channelId, Date.now(), accountSlot);
    setText(restored);
    setAutocompleteCaret(restored.length);
    closeAutocomplete();
    setSecretBlocks(0);
    // 미리 보기는 이 대화에서 고른 것이다: 대화를 옮기면 따라가지 않는다(글 초안은 대화마다 따로 남지만 고른 그림은 저장하지 않는다).
    setPendingExpression(null);
    const save = () => writeDraft(workspaceId, channelId, textRef.current, Date.now(), accountSlot);
    window.addEventListener("pagehide", save);
    // 업데이트로 앱이 스스로 다시 실행하기 직전(#3904)에도 같은 마지막 저장을 한다.
    window.addEventListener(BEFORE_RELAUNCH_EVENT, save);
    const onSeed = (event: Event) => {
      const detail = (event as CustomEvent<{
        workspaceId: string;
        channelId: string;
        text: string;
        slot?: number;
        extends?: string;
      }>).detail;
      if (!detail) return;
      if (detail.slot !== undefined && detail.slot !== accountSlot) return;
      if (detail.workspaceId !== workspaceId || detail.channelId !== channelId) {
        return;
      }
      // 쓰던 글은 덮지 않는다. 지금 글 뒤에 이은 것(`extends`)만 받는다.
      if (textRef.current.trim() !== "" && textRef.current !== detail.extends) return;
      setText(detail.text);
      setAutocompleteCaret(detail.text.length);
      closeAutocomplete();
    };
    window.addEventListener(COMPOSER_SEED_EVENT, onSeed);
    return () => {
      window.removeEventListener("pagehide", save);
      window.removeEventListener(BEFORE_RELAUNCH_EVENT, save);
      window.removeEventListener(COMPOSER_SEED_EVENT, onSeed);
      save();
    };
  }, [workspaceId, channelId, accountSlot, setAutocompleteCaret, closeAutocomplete]);
  // 열어 둔 동안 이 대화의 초안으로는 사이드바 「초안」 줄을 세우지 않는다(#6030 — 첫 글자에 목록이 밀렸다). 떠나면 푼다.
  useEffect(() => holdOpenDraftChannel(workspaceId, channelId, accountSlot), [workspaceId, channelId, accountSlot]);

  /**
   * 지금 이 전송이 나갈 수 있는가.
   *
   * 본문이 비어도 첨부가 있으면 보낼 수 있다(파일만 보내는 메시지). 반대로,
   * 올라가는 중이거나 실패한 첨부가 하나라도 있으면 본문이 있어도 못 보낸다 —
   * 서버가 첨부 한 건의 거절에 메시지째 롤백하므로, 그 롤백을 만나기 전에
   * 화면이 먼저 말하는 쪽이 낫다.
   */
  const hasReadyAttachments =
    tray.drafts.length > 0 && attachBlock === null;
  const canSend =
    !offline &&
    attachBlock === null &&
    !expressionGone &&
    (text.trim().length > 0 || hasReadyAttachments || livePending !== null);

  // ── 예약해서 보내기 (ADR-0208, #4215) ────────────────────────────────────────
  //
  // 보내기 옆 ▾와 그 흐름 한 벌은 `useComposerSchedule`이 진다(스레드 입력창과 같은 훅). 여기 있는 것은 이 입력창이
  // 비워야 할 것과 자리뿐이다. 예약은 **서버가 201을 준 뒤에만** 비운다: 글·초안은 요청 중에 고치지 않았을 때만
  // (`textUnchanged`) 비우고, 스냅샷의 첨부는 훅이 항상 뺐다.
  const schedule = useComposerSchedule({
    surface: "channel",
    workspaceId,
    channelId,
    text,
    readText: () => textRef.current,
    trayKey,
    drafts: tray.drafts,
    offline,
    commandDraft: autocomplete.kind === "command" || parseSlashCommand(text) !== null,
    personalCall: callPlan !== null,
    quoting: quote !== null,
    routingSet: routingPayload(routing.draft) !== undefined,
    focusInput: () => inputRef.current?.focus(),
    onScheduled: ({ textUnchanged }) => {
      if (!textUnchanged) return;
      // 참조부터 비운다: 이 컴포저의 정리 함수가 `textRef`의 옛 글을 초안으로 되쓰지 않게(`runCommand`와 같은 이유).
      textRef.current = "";
      setText("");
      autocomplete.close();
      format.dismiss();
      routing.reset();
      clearDraft(workspaceId, channelId, accountSlot);
    },
    onSecretKey: () => {
      setSecretVia("schedule");
      setSecretBlocks((count) => count + 1);
    },
  });
  const contextHost = composerContextHost(
    dmAgent,
    undefined,
    formatMessage("chat.composer.hostOffline")
  );
  const bandShows = composerContextBandShows({
    quoting: quote !== null,
    host: contextHost,
  });
  const phoneStatusLine = isMobile && schedule.statusText !== null;
  const showsSchedule = schedule.gate.entry === "shown";

  function submit(body: string) {
    // 오버라이드는 이 전송분과 함께 떠난다. 값을 먼저 읽어 두고 상태를 비우는
    // 순서인 이유는 "1회"라는 라벨이 지켜져야 하기 때문이다: 보낸 뒤에도 줄이
    // 켜져 있으면 다음 메시지가 고른 적 없는 강도로 나간다.
    const payload = routingPayload(routing.draft);
    // 인용도 같은 성질이다: 이 전송분과 함께 떠난다. 한 번 인용했다고 다음 글도
    // 같은 메시지를 가리키면, 사람이 고르지 않은 주장을 대화에 넣는 것이다.
    const replyToId = quote?.targetId;
    // Clear first, send second. The echo row carries the message from here on,
    // including its failure state and its retry, so there is nothing left for
    // the composer to hold on to.
    setText("");
    setPendingExpression(null);
    autocomplete.close();
    format.dismiss();
    routing.reset();
    onCancelQuote();
    // 화면에서 사라진 글은 저장소에서도 사라진다. 여기서 지우지 않으면 이 채널을
    // 다시 열 때 방금 보낸 문장이 입력창에 복원돼 두 번 보내진다.
    clearDraft(workspaceId, channelId, accountSlot);
    // 첨부도 이 전송분과 함께 떠난다. 꺼내는 것과 트레이를 비우는 것이 한
    // 함수인 이유는 그 사이에 렌더가 끼면 이미 보낸 파일이 한 프레임 동안 트레이에
    // 남고, 그 프레임에 전송을 한 번 더 누를 수 있기 때문이다.
    const sent = takeSent(trayKey);
    const callSpec = personalCall ? personalCall.planFor(body) : null;
    if (callSpec) personalCall?.clear();
    void onSend(body, {
      ...(callSpec ? { personalCall: callSpec } : {}),
      ...(payload ? { routing: payload } : {}),
      ...(replyToId === undefined ? {} : { replyToId }),
      // ✕로 끈 채 보낸다. 값은 지금 렌더의 것이고(글을 비우기 전에 읽는다), 보낸 뒤에는 글이 비어 풀린다.
      ...(linkPreview.suppressed ? { suppressUnfurl: true } : {}),
      // 미리 본 그림이 있으면 표현 메시지가 먼저 나가고 글이 이어진다. 살아 있는 최신 표현을 보낸다(`canSend`가 사라진 표현은 이미 막았다).
      ...(livePending === null ? {} : { expression: livePending }),
      ...(sent.attachments.length === 0
        ? {}
        : { attachments: sent.attachments }),
    });
  }

  // ── `/` 명령 (#2942 GC-1 · #2943 GC-2) ──────────────────────────────────
  //
  // 슬래시로 연 명령은 **전송되지 않는다**(brief §3.1). 본문과 초안을 비우고
  // 레지스트리의 `run`을 부른다. 카드 자리는 이 채널의 것이고, 없으면(GC-3 전)
  // 명령이 AI로 폴백한다 — 그 이동은 팔레트와 같은 규율로 돌아올
  // 자리(이 입력창)를 기억한다.
  //
  // 채널 만들기·에이전트 프로필은 슬래시 목록에 없다(`slashCommands()`는 `client`
  // 명령만 싣는다). 두 자리는 계약을 채우는 빈 손이다.
  const commandContext: CommandContext = {
    navigate: (path) => {
      if (path === "/settings" || path.startsWith("/settings?")) {
        rememberSettingsOpener(inputRef.current);
      }
      navigate(path);
    },
    openCreateChannel: () => undefined,
    openAgentProfile: () => undefined,
    openLocalCard: (card, args) => openLocalCardIn(channelId, card, args),
    session: { memberId: session.member.id },
    workspaceId,
    desktop: isDesktop(),
  };

  function runCommand(command: RegistryCommand, args: LocalCardArgs) {
    // 명령이 화면을 옮기면(설정 폴백) 이 컴포저는 다음 렌더 전에 내려가고, 그
    // 정리 함수가 `textRef`의 **옛 글**을 초안으로 되쓴다. 그래서 참조부터 비운다
    // — 게이트 1번이 실측으로 잡은 자리다(`/연`이 초안에 남았다).
    textRef.current = "";
    setText("");
    setSecretBlocks(0);
    clearDraft(workspaceId, channelId, accountSlot);
    autocomplete.close();
    format.dismiss();
    command.run(commandContext, args);
  }

  function runCommandCandidate(candidate: ComposerCandidate) {
    const payload = candidate.command;
    if (payload === undefined) return;
    const command = slashCommandById(payload.commandId);
    if (command !== null) runCommand(command, payload.args);
  }

  /**
   * 보내기의 문 하나. ↵와 보내기 버튼이 함께 지난다.
   *
   * 1. 키 모양이 있으면 보내지 않고 입력창 위에서 이유를 말한다. 글은 남긴다 —
   *    사람이 키만 지우고 나머지를 보낼 수 있어야 한다.
   * 2. 본문이 정확히 명령이면(목록을 Esc로 닫고 ↵) 보내지 않고 실행한다.
   * 3. 그 밖은 메시지다. 알 수 없는 `/무엇`도 여기로 온다(평문).
   */
  function trySend(): "sent" | "command" | "blocked" {
    if (containsSecretKey(text)) {
      setSecretVia("send");
      setSecretBlocks((count) => count + 1);
      return "blocked";
    }
    const parsed = parseSlashCommand(text);
    if (parsed !== null) {
      runCommand(parsed.command, parsed.args);
      return "command";
    }
    submit(text.trim());
    return "sent";
  }

  /** ✕·Esc: 이번 메시지는 미리보기 없이 보낸다. 눌린 버튼이 사라지므로 포커스는 입력칸이 받는다. */
  function dismissLinkPreview() {
    linkPreview.dismiss();
    inputRef.current?.focus();
  }

  /** 미리 본 이모티콘을 치운다(✕·Esc). 눌린 ✕가 사라지므로 포커스는 입력칸이 받는다. */
  function dismissExpressionPreview() {
    setPendingExpression(null);
    inputRef.current?.focus();
  }

  /**
   * 추천 줄의 그림을 눌렀다: 입력창 위 미리 보기에 올린다. **보내지 않는다** - 보내는 것은 보내기 한 번이다. 눌린 그림이 사라지므로 포커스는 입력칸이 받는다.
   * 글이 그 낱말뿐이면(「ㅋㅋㅋㅋ!!」, 코어 `isKeywordOnlyInput`) 글을 지워 그림으로 **바꾼다**: 보내면 글 없이 그림만 간다(#5588). 낱말이 문구 안에 있으면 글은 그대로 두고
   * 그림을 **더한다**(보내기 한 번이 그림 → 글). 지우는 길은 멘션을 고를 때와 같은 `replaceValue`(글·캐럿·초안을 함께 비운다)다.
   */
  function pickSuggestion(item: Expression) {
    if (isKeywordOnlyInput(text, item)) autocomplete.replaceValue("", 0);
    setPendingExpression(item);
    suggest.close();
    inputRef.current?.focus();
  }

  /** 추천 줄의 ✕: 줄을 띄운 낱말 하나를 이 대화에서 끈다(#5602 M2). */
  function muteSuggestion() {
    suggest.mute();
    inputRef.current?.focus();
  }

  /** 추천 줄의 Esc: 줄을 닫고 다음 키워드까지 닫아 둔다(#5602 M1). 쓴 글도 끈 낱말도 그대로다. */
  function dismissSuggestion() {
    suggest.close();
    inputRef.current?.focus();
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    // 예약 요청이 나는 동안은 보내기도 잠긴다: 같은 글이 일반 메시지와 예약으로 둘 다 나가면 안 된다.
    if (!canSend || schedule.busy) return;
    trySend();
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Self-healing: only Enter and Tab can be the key that commits a
    // composition, so any other key proves we are past one. Without this a
    // composition ended by something other than a keystroke (clicking send
    // mid-syllable) could leave the guard raised, and the next deliberate Enter
    // would be swallowed. `justComposed` is not read for these keys, so
    // clearing it before the decision changes nothing about this keystroke.
    if (!keyKeepsCompositionGuard(event.key)) {
      compositionEndedAtRef.current = null;
    }
    const justComposed = isWithinJustComposedWindow(
      compositionEndedAtRef.current,
      Date.now()
    );
    if (!justComposed) {
      compositionEndedAtRef.current = null;
    }
    if (format.handleKeyDown(event)) {
      event.preventDefault();
      return;
    }
    const intent = composerKeyIntent(
      {
        key: event.key,
        shiftKey: event.shiftKey,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        composing: isComposingEvent(event.nativeEvent),
      },
      {
        mentionsOpen: autocomplete.visible,
        justComposed,
        enterSends: !isMobile,
        quoteOpen: quote !== null,
        // 입력칸 위에 지울 것이 있다: 링크 카드(저절로 떴다) 또는 미리 본 이모티콘(일부러 골랐다). Esc 는 링크 카드 → 이모티콘 → 인용 차례로 하나씩 치운다.
        previewOpen: linkPreview.cards.length > 0 || pendingExpression !== null,
        // #5476 - 입력칸 위 이모티콘 추천 줄. Esc 는 이 줄을 먼저 닫고, ↑ 는 (캐럿이 첫 줄이면) 이 줄로 들어간다. Enter 는 이 줄과 상관없이 보내기다.
        suggestOpen: suggest.open,
        // 캐럿이 첫 **화면** 줄일 때만(#5489 M1): 길게 감긴 한 문단의 아래 줄에서는 ↑ 가 글 안에서 움직인다. 재는 일은 거울을 만들어 배치를 읽는 것이라 함수로 넘기고,
        // 코어가 줄이 떠 있는 맨 ↑ 에서만 부른다.
        caretOnFirstLine: () => caretOnFirstVisualLine(event.currentTarget),
        // #5191 - 입력칸이 한 글자도 없을 때만 ↑ 가 「내 마지막 메시지 고치기」가 된다. 이 키를 받을 곳이 없으면 적지 않는다.
        ...(onEditLast !== undefined ? { textEmpty: text.length === 0 } : {}),
      }
    );

    if (autocomplete.handleIntent(intent)) {
      event.preventDefault();
      return;
    }

    switch (intent) {
      case "send": {
        event.preventDefault();
        // ↵가 무엇인지 이 사람은 이제 안다 (감사 M-7). 버튼으로 보낸 것은 세지
        // 않는다 — 그 사람은 키가 어디 있는지 아직 모르고, 힌트 줄은 정확히 그
        // 사람을 위한 것이다. 오프라인이라 보내지 못한 누름도 세지 않는다: 배운
        // 것은 「이 키가 전송이다」인데 그 누름은 그것을 보여 주지 못했다.
        if (canSend && !schedule.busy && trySend() === "sent") {
          rememberSendLearned();
        }
        return;
      }
      case "suggest-dismiss":
        // 멘션 목록 다음, 링크 카드·미리 본 이모티콘·인용 앞이다(`composerKeys.ts`가 순서와 이유를 적는다). 줄만 닫는다.
        event.preventDefault();
        dismissSuggestion();
        return;
      case "suggest-focus":
        event.preventDefault();
        // ↑ 는 글 입력 칸 안의 키라 모달리티 표지(`focusModality.ts`)가 키보드로 올리지 않는다: 마우스로 입력칸에 들어온 사람은 표지가 「포인터」인 채로
        // 줄에 들어가고, 포인터 표지는 첫 칸의 초점 링을 걷는다(#5602 M4, 실측 `outline: none`). 여기서는 ↑ 가 캐럿이 아니라 초점을 옮긴 키보드 탐색이다 —
        // 라이트박스(#5275)처럼 옮기기 전에 표지를 올린다.
        applyKeyboardModality(document);
        suggestRef.current?.focus();
        return;
      case "preview-dismiss":
        // 멘션 목록 다음, 인용 앞이다(`composerKeys.ts`가 순서와 이유를 적는다). ✕와 같은 선택이다. 링크 카드가 먼저, 없으면 미리 본 이모티콘이다.
        event.preventDefault();
        if (linkPreview.cards.length > 0) dismissLinkPreview();
        else dismissExpressionPreview();
        return;
      case "edit-last":
        // 열었을 때만 키를 먹는다. 고칠 글이 없으면 ↑ 는 textarea 의 것으로 남는다(빈 입력칸이라 눈에 보이는 일이 없다).
        if (onEditLast?.() === true) event.preventDefault();
        return;
      case "quote-cancel":
        // Esc는 「지금 열려 있는 것을 닫는다」이고, 멘션 목록이 닫혀 있을 때 이
        // 컴포저에 열려 있는 것은 인용이다. 취소 버튼과 같은 일을 하는 두 번째
        // 길이며, 키보드에만 있는 쪽이다 (ADR-0148 미결 3).
        event.preventDefault();
        onCancelQuote();
        return;
      // "newline" and "pass" are both the textarea's own behaviour, and that is
      // the point: an IME keystroke is never intercepted, not even to be
      // re-dispatched.
      case "newline":
      case "pass":
        return;
    }
  }

  return (
    // `safe-area-bottom` (goal B6): 폰에서 컴포저는 셸의 마지막 줄이고, 그 아래는
    // iOS 홈 인디케이터다. 안전 영역만큼 물러나지 않으면 전송 버튼의 아랫부분이
    // 시스템 제스처 영역에 들어가 눌리지 않는다.
    <div
      // 드롭은 컴포저 **전체**가 받는다. 텍스트에어리어만 받으면 트레이나 힌트 줄
      // 위에 놓은 파일이 브라우저의 기본 동작으로 넘어가 새 탭에서 열린다.
      onDragEnter={drop.onDragEnter}
      onDragOver={drop.onDragOver}
      onDragLeave={drop.onDragLeave}
      onDrop={drop.onDrop}
      data-dragging={drop.dragging ? "" : undefined}
      className={cn(
        // 떠 있는 컴포저 (DS2-6, 시안 A `.a-dcomp`): 넓은 창에서는 판 아래 좌우 24 인셋에
        // 흰 카드(`composer-card`)로 뜬다. 카드 아래는 시안의 여백 18이 아니라 늘 서 있는
        // 「작성 중」 줄(`typing-line`, 글 한 줄 + 위아래 숨 8 = 34)이다(#5567). 폰에서는
        // 예전처럼 위 경계선 하나로 셸의 마지막 줄이고, 그림자가 없어 그 칸은 숨 4로 26이다(#5582, `composer-dock`).
        "composer-dock safe-area-bottom shrink-0",
        // 강조는 배경 한 겹이다. 점선 테두리와 가운데 정렬된 큼직한 안내는
        // 랜딩 페이지의 문법이고, 이 자리에서 필요한 것은 "여기 놓으면 된다"를
        // 말하는 최소한이다.
        drop.dragging && "bg-accent-soft"
      )}
      data-composer-shell=""
      data-testid="composer"
    >
      {/* 이모티콘 추천 줄(#5476)은 **독의 첫 자식**이다(#5489 H1): 줄의 기준 상자(높이 0)가 독 맨 위에 서야 줄이 아래의 레일·예약 배너·상태 줄·링크 카드·미리 보기를
          덮지 않고 대화 목록 위에만 뜬다. 입력 폼 안에 두면 폼 앞의 그 줄들 위로 떨어진다. 절대 위치라 줄이 서고 져도 독·입력창은 움직이지 않는다. */}
      {suggest.open && (
        <ComposerExpressionSuggest
          ref={suggestRef}
          items={suggest.items}
          onPick={pickSuggestion}
          onMute={muteSuggestion}
          onDismiss={dismissSuggestion}
          onReturn={() => inputRef.current?.focus()}
        />
      )}
      {/* 인용 칩(ADR-0148)은 카드 안 맥락 띠로 옮겼다(#4317). 읽는 순서는 그대로 맥락 -> 처리 -> 입력이다.
          첨부 줄(ADR-0151 D2)도 이제 입력 카드 **안**, 글 칸 바로 위에 선다(#5200). */}
      {/* 입력창 바로 위: 이번 메시지에 무엇이 적용되는지가 글을 쓰는 자리에서
          보여야 한다. Cursor가 모델 피커를 입력창 하단 바에 둔 이유와 같고
          (레퍼런스 §2), 상속 상태에서도 사라지지 않는 이유는 "바꾸지 않으면
          무엇이 되는가"가 이 줄의 본래 내용이기 때문이다. */}
      {routingSlot === "bar" && (
        <MentionRoutingBar
          channelId={channelId}
          target={answeringTarget}
          draft={routing.draft}
          onDraftChange={routing.setDraft}
        />
      )}
      {routingSlot === "reserved" && (
        <div
          className={MENTION_ROUTING_ROW_CLASS}
          aria-hidden="true"
          data-testid="composer-routing-reserved"
        />
      )}

      {agentNotice !== null && (
        // 보내기 전에 말한다: 선택은 막지 않지만 보내도 답이 오지 않는다. 문장은 코어가 만든다.
        // 자리와 안쪽 여백은 라우팅 줄(`MENTION_ROUTING_ROW_CLASS`, px-4)과 같다. 전부 답하지 않는
        // 글에서는 이 줄이 라우팅 줄을 대신한다.
        <p
          role="status"
          className={cn(
            "flex min-h-8 items-center px-4 py-1 text-meta text-warn",
            routingSlot === "warning" && "border-t border-line"
          )}
          data-testid="composer-agent-notice"
        >
          {agentNotice}
        </p>
      )}

      {callPlan !== null ? (
        <PersonalCallPreview spec={callPlan} />
      ) : (
        personalCall?.notice != null &&
        personalCall.notice.channelId === channelId && (
          <PersonalCallNotice
            notice={personalCall.notice}
            onRetry={personalCall.retry}
            onDismiss={personalCall.dismiss}
          />
        )
      )}

      {/* 상태 행은 그릇 위에 선다. 힌트 슬롯은 액션 행 안에 있고, 남의 「작성 중」은 카드 아래 늘 잡아 둔 한 줄이다(#5567).
          그 줄이 카드 아래 여백을 맡으므로 폼의 아래 여백은 0이고 그 뒤에는 safe-area만 둔다. 보내기가 막힌 이유(기기 오프라인 ·
          서버에 닿지 못함)도 그 줄에 선다(#5575 검수 H1): 여기 따로 서면 연결이 흔들릴 때마다 대화 목록의 바닥이 26~44px 움직였다. */}

      {persistentPhoneDmHint && (
        <ComposerHint
          dmHint={dmHint}
          keysHintNeeded={keysHintNeeded}
          pendingLink={pendingLink}
          sharedRow={false}
        />
      )}
      <ComposerActivityRail
        channelId={channelId}
        directory={directory}
        reserved={railReserved}
        live={railLive}
      />

      {/* 폰 폭(<600px)의 3초 줄은 그릇 **위**에 선다(폰 DM 힌트·오프라인 줄과 같은 자리·같은 모양). 액션 행의 메타 슬롯은
          이 폭에서 107px라 「10월 26일 (월) 오전 9:00에 보낼게요」(184px)·막힌 ▾의 이유가 잘리는데, 터치에는 `title`이 없고
          낭독 노드는 눈으로 읽는 사람에게 소용이 없어서 이 줄이 「왜 흐린가」·「언제 나가나」의 유일한 눈에 보이는 답이다.
          그 대가로 3초 동안 입력창이 한 줄(약 24px) 움직인다: #1749의 「입력창이 움직이면 안 된다」는 한 줄 슬롯이 있는
          데스크탑 폭의 논거다. 낭독은 아래 늘 붙어 있는 `role="status"` 노드가 그대로 맡는다(이 줄은 `aria-hidden`). */}
      {phoneStatusLine && (
        <p
          aria-hidden="true"
          className="px-6 pb-2 text-meta text-ink-muted"
          data-testid="composer-status-line"
        >
          {schedule.statusText}
        </p>
      )}

      <ComposerLinkPreview
        cards={linkPreview.cards}
        suppressed={linkPreview.suppressed}
        onDismiss={dismissLinkPreview}
      />
      {pendingExpression !== null && (
        <ComposerExpressionPreview
          expression={livePending ?? pendingExpression}
          gone={expressionGone}
          onCancel={dismissExpressionPreview}
        />
      )}
      <form
        onSubmit={onSubmit}
        className="relative p-3 pb-0 data-rail:pt-0"
        // 레일 칸이 윗 여백을 대신한다(칸 24 + 여백 12가 겹쳐 쌓이지 않는다).
        data-rail={railReserved ? "" : undefined}
      >
        {/* 예약 띠(ADR-0208, UI 명세 1.6, 시안 7 D8 #6586): 카드와 같은 `<form>` 패딩 그릇 안에 서서 왼쪽·오른쪽 끝이
            카드와 같은 세로줄(0px)이고, `mb-2`로 카드 위 8px 틈을 둔다. */}
        <ScheduledBanner
          place={schedule.place}
          word={schedule.bannerWord}
          className="mb-2"
          testId="composer-scheduled-banner"
        />
        {secretBlocked && (
          <SecretKeyBlockNotice
            key={secretBlocks}
            id="composer-secret-block"
            testId="composer-secret-block"
            cardAvailable={cardAvailable}
            {...(secretVia === "schedule" ? { lead: formatMessage(SCHEDULED_COPY.secretKey.lead) } : {})}
          />
        )}
        <ComposerAutocompleteList
          id={`composer-${autocomplete.slug}-list`}
          kind={autocomplete.kind}
          candidates={autocomplete.candidates}
          highlight={autocomplete.highlight}
          onChoose={autocomplete.choose}
          // 사이드바가 이미 `channel-list` 를 쓴다. 컴포저의 목록은 표면 이름을
          // 앞에 달아 셋 다 유일하게 둔다(DOM id 와 같은 문자열).
          testId={`composer-${autocomplete.slug}-list`}
          optionTestId={`composer-${autocomplete.slug}-option`}
          status={autocomplete.status}
          offline={autocomplete.offline}
          onRetry={autocomplete.retryCatalog}
          mentionFooter={
            canMentionInviteAgent && channel && openAddMember
              ? {
                  label: formatMessage("hostedAgents.quickAdd.mentionAddRow"),
                  hint: formatMessage("hostedAgents.quickAdd.mentionAddHint"),
                  testId: "composer-mention-add-agent",
                  onPress: () => {
                    const savedCaret = inputRef.current?.selectionStart ?? text.length;
                    openAddMember({
                      id: channelId,
                      name: channel.name ?? channelLabel,
                      kind: channel.kind === "private" ? "private" : "public",
                      initialTab: "agents",
                      opener: inputRef.current,
                      onAfterClose: () => {
                        requestAnimationFrame(() => {
                          const input = inputRef.current;
                          if (!input) return;
                          input.focus();
                          const pos = Math.min(savedCaret, input.value.length);
                          input.setSelectionRange(pos, pos);
                          autocomplete.setCaret(pos);
                          autocomplete.reopen();
                        });
                      },
                    });
                  },
                }
              : undefined
          }
        />
        <ComposerCard
          testIdPrefix="composer"
          inputRef={inputRef}
          warn={secretBlocked}
          tools={
            <ComposerTools
              testIdPrefix="composer"
              onPickFiles={onFiles}
              attachDisabled={offline}
              onInsertMention={autocomplete.insertTrigger}
              onOpenEmoji={(opener) => {
                autocomplete.close();
                emoji.openPicker(opener);
              }}
              format={{
                available: format.available,
                open: format.open,
                hasText: text.trim().length > 0,
                onPress: format.openForSelection,
              }}
            />
          }
          meta={
            <>
              {/* 예약 확정 줄(ADR-0182 ②, UI 명세 0.3): 힌트 줄이 서는 **같은 고정 자리**를 3초 동안 대신 쓰고
                  원래 줄로 돌아간다. 새 줄을 만들지 않으므로 입력창이 움직이지 않는다(#1749). 누를 것은 두지 않는다. 낭독은
                  늘 붙어 있는 안 보이는 `role="status"` 노드가 맡는다: 조건부로 처음 생기는 라이브 리전은 낭독이
                  보장되지 않는다. */}
              <p role="status" className="sr-only" data-testid="composer-status">
                {schedule.statusText}
              </p>
              {schedule.statusText !== null && !isMobile ? (
                <p
                  aria-hidden="true"
                  className="min-w-0 flex-1 truncate text-right text-meta text-ink-muted"
                  data-composer-meta-slot=""
                  data-testid="composer-status-line"
                >
                  {schedule.statusText}
                </p>
              ) : metaMode === "hint" ? (
                <ComposerHint
                  dmHint={dmHint}
                  keysHintNeeded={keysHintNeeded}
                  pendingLink={pendingLink}
                  sharedRow
                />
              ) : (
                // 빈 슬롯: 문장은 없고 도구와 보내기 사이의 가로폭만 있다. 높이는 단추가 지고 보조기술에서도 빠진다.
                <p
                  className="min-w-0 flex-1"
                  aria-hidden="true"
                  data-testid="composer-meta-empty"
                  data-composer-meta-slot=""
                />
              )}
            </>
          }
          send={
            <ComposerSend
              testIdPrefix="composer"
              type="submit"
              disabled={!canSend}
              busy={schedule.busy}
              label={formatMessage("chat.composer.sendMessage")}
              title={
                offline
                  ? blockedLine
                  : attachBlockCopy ??
                    formatMessage(isMobile ? "chat.composer.sendMessage" : "chat.composer.sendWithEnter")
              }
              showsSchedule={showsSchedule}
              schedule={schedule.menuProps}
            />
          }
        >
          {bandShows && (
            <ComposerContextBand>
              {quote && (
                <QuoteChip
                  attached
                  block={quote.block}
                  directory={directory}
                  onCancel={onCancelQuote}
                />
              )}
              {contextHost !== null && <ComposerHostChip host={contextHost} />}
            </ComposerContextBand>
          )}
          {/* 첨부 줄 (ADR-0151 D2, #5200). 입력칸 테두리 **안**, 글 칸 위다(Codex 입력창). 맥락 띠 아래인 이유는
              순서가 여전히 맥락 → 처리 → 입력이고, 파일은 이 메시지가 나르는 것이라 글에 가장 가깝기 때문이다.
              첨부가 없으면 서지 않는다. 카드를 뺀 뒤 초점은 옆 카드나 이 글 칸으로 간다. */}
          <AttachmentTray
            drafts={tray.drafts}
            rejected={tray.rejected}
            folders={tray.folders}
            notice={
              pasteOfflineNotice
                ? formatMessage(CONNECTION_KEYS.uploadFailedOffline)
                : null
            }
            onRemove={(localId) => dropDraft(trayKey, localId)}
            onRetry={(localId) => retryDraft(trayKey, attachTarget, localId)}
            onClear={() => clearSurface(trayKey)}
            onAcknowledgeNotices={() => {
              acknowledgeNotices(trayKey);
              setPasteOfflineNotice(false);
            }}
            returnFocus={() => inputRef.current?.focus()}
          />
          <label className="sr-only" htmlFor="composer-input">
            {composerFieldLabel(formatMessage, channelLabel, recipient)}
          </label>
          <textarea
            id="composer-input"
            ref={inputRef}
            value={text}
            // `rows`는 최소 높이만 정한다. 실제 높이는 `useAutoGrow`가 내용에서 재고,
            // 그래서 접힌 줄까지 함께 자란다.
            rows={MIN_ROWS}
            onChange={(event) => {
              const next = event.target.value;
              autocomplete.onTextChange(next, event.target.selectionStart ?? 0);
              // 초안은 **입력마다** 남는다. 디바운스를 걸지 않는 이유는 이 저장이
              // 문자열 하나를 동기로 쓰는 일이고(같은 저장소에 세션 기록이 이미 이
              // 방식으로 산다), 디바운스가 사는 창이 정확히 「마지막 몇 글자를
              // 잃는 창」이기 때문이다.
              // 「작성 중」은 **키에서만** 나간다 (ADR-0149). 타이머가 없으므로 입력이
              // 멈추면 송신도 멈추고, 흐림·탭 전환·언마운트에 끌 것이 없다. 소멸은
              // TTL이 하고 「정지」 신호는 계약에 없다.
              typing.onInput();
            }}
            onSelect={(event) => {
              autocomplete.setCaret(
                (event.target as HTMLTextAreaElement).selectionStart ?? 0
              );
              format.onSelect();
            }}
            onKeyDown={onKeyDown}
            // 스크린샷을 ⌘V 로 넣는 것은 이 도구를 쓰는 사람이 하루에 몇 번씩 하는
            // 일이다. 글이 함께 온 붙여넣기는 가로채지 않는다(`useComposerDropZone`).
            onPaste={drop.onPaste}
            // The composition window, in three lines. `compositionstart` closes
            // the guard (a new session cannot be a stale commit), `compositionend`
            // opens it, and any key release closes it again, which bounds the
            // guard to the single keystroke that can sit between those two events.
            onCompositionStart={() => {
              compositionEndedAtRef.current = null;
            }}
            onCompositionEnd={() => {
              compositionEndedAtRef.current = Date.now();
            }}
            onKeyUp={() => {
              compositionEndedAtRef.current = null;
              format.onSelect();
            }}
            // A composition abandoned by clicking away leaves the guard raised;
            // it must not still be raised when the caret comes back.
            onBlur={(event) => {
              compositionEndedAtRef.current = null;
              format.onBlur(event);
            }}
            // 빈 상자는 **어디로 가는지**와 **@가 무엇인지**를 함께 말한다
            // (#1384). 문장과 그 문장을 고른 이유(폭 산술 포함)는 코어가 든다 —
            // 이 자리는 렌더만 한다. 좁은 상자에서 **무엇이 사라지는지**도 코어의
            // 규칙이다(#1422): 절을 통째로 버리고 절 안에서는 자르지 않는다.
            // `composer-placeholder` 의 `1lh`(#1418)는 그 뒤에 남는 마지막
            // 방어선이다 — 머리 절 하나도 안 드는 폭에서 글리프 반노출을 막는다.
            placeholder={placeholder}
            aria-autocomplete="list"
            aria-expanded={autocomplete.visible}
            aria-controls={
              autocomplete.visible ? `composer-${autocomplete.slug}-list` : undefined
            }
            aria-activedescendant={
              autocomplete.visible
                ? `composer-${autocomplete.slug}-list-option-${autocomplete.highlight}`
                : undefined
            }
            aria-describedby={
              secretBlocked
                ? "composer-secret-block"
                : showComposerHint
                  ? "composer-hint"
                  : undefined
            }
            data-testid="composer-input"
            // 포커스 표시는 한 컨트롤인 바깥 그릇이 진다(글 칸의 옷은 스레드 입력창과 한 벌이다).
            className={COMPOSER_TEXTAREA_CLASS}
          />
        </ComposerCard>
        {/* 남의 「작성 중」(#5567): 카드 바로 아래 늘 잡아 둔 한 줄이다(글 한 줄 + 위아래 숨 8). 아무도 안 칠 때도 같은 높이로
            서므로 줄이 서고 져도 카드·입력창·대화 목록이 움직이지 않는다. 보내기가 막히면 같은 칸이 그 이유를 말한다(#5575). */}
        <TypingLine memberIds={typists} directory={directory} blocked={offline ? blockedLine : null} />
      </form>

      <ComposerFormatTray
        open={format.open}
        value={text}
        selectionEpoch={format.selectionEpoch}
        inputRef={inputRef}
        trayRef={format.trayRef}
        onApply={format.apply}
        onDismiss={format.dismiss}
        testIdPrefix="composer-format"
      />
      <EmojiPickerDialog
        open={emoji.open}
        onOpenChange={emoji.setOpen}
        onPick={emoji.pick}
        opener={emoji.opener}
        anchor={emoji.anchor}
        purpose="insert"
        testId="composer-emoji-picker"
        onPickExpression={setPendingExpression}
      />
      <ScheduleDialog {...schedule.dialogProps} />
    </div>
  );
}

import { WordNotice } from "@/features/moderation/WordNotice";
import { dmAutoReplyAgent } from "@momo/core/features/workspace/directory";
import { useConsentSend } from "@/features/aiConsent/useConsentSend";
import { useExpressions } from "@/features/expressions/context";
import { ComposerExpressionSuggest } from "@/features/expressions/ComposerExpressionSuggest";
import { ComposerMakeAsk } from "@/features/expressions/ComposerMakeAsk";
import { makeAskScope, setMakeAsk } from "@/features/expressions/makeAsks";
import { rowWhileListening, useComposerSuggest } from "@/features/expressions/useComposerSuggest";
import { caretOnFirstVisualLine } from "@/features/chat/caretLine";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  clearThreadDraft,
  readThreadDraft,
  THREAD_COMPOSER_SEED_EVENT,
  writeThreadDraft,
  type ThreadComposerSeed,
} from "@/features/chat/draftStore";
import { getCurrentSlot } from "@/lib/session";
import { BEFORE_RELAUNCH_EVENT } from "@/features/updates/relaunchFlush";
import type { Channel } from "@momo/core/lib/api";
import type { PendingMessage } from "@momo/core/features/timeline/model";
import { retryPlan, watchThreadReply, type FailedThreadReply, type ThreadReplyWatch } from "./threadReplyRetry";
import { acquireSendLine, type SendLineHandle } from "./sendLine";
import {
  composerKeyIntent,
  isComposingEvent,
  isWithinJustComposedWindow,
  keyKeepsCompositionGuard,
  type ComposerKeyIntent,
} from "@momo/core/features/chat/composerKeys";
import { InlineBanner } from "@/features/common/States";
import { replyFailureKey } from "@momo/core/features/timeline/actionCopy";
import {
  bundleCarriesOptions,
  planSendBundle,
  type SendBundleMessage,
} from "@momo/core/features/expressions/sendBundle";
import type { Expression } from "@momo/core/features/expressions/types";
import { THREAD_COMPOSER_PLACEHOLDER_KEY } from "@momo/core/features/chat/composerCopy";
import { cn } from "@/design/lib/cn";
import { useSession } from "@/app/session";
import { mentionedAgents } from "@momo/core/features/routing/mentionTargets";
import { composerAgentNotice } from "@momo/core/features/ai/aiMention";
import { useIsMobileShell } from "@/app/shellNav";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import type { Directory } from "@/features/workspace/useWorkspace";
import { AttachmentTray } from "@/features/attachments/AttachmentTray";
import {
  acknowledgeNotices,
  addFiles,
  clearSurface,
  dropDraft,
  peekSent,
  retryDraft,
  takeSent,
  surfaceKey,
  useAttachmentSurface,
} from "@/features/attachments/draftStore";
import { useComposerDropZone } from "@/features/attachments/useComposerDropZone";
import { ComposerAutocompleteList } from "@/features/chat/ComposerAutocompleteList";
import { useComposerAutocomplete } from "@/features/chat/useComposerAutocomplete";
import { useComposerEmoji } from "@/features/chat/useComposerEmoji";
import { useComposerFormat } from "@/features/chat/useComposerFormat";
import { ComposerFormatTray } from "@/features/chat/ComposerFormatTray";
import {
  COMPOSER_TEXTAREA_CLASS,
  ComposerTextArea,
  ComposerCard,
  ComposerSend,
  ComposerTools,
} from "@/features/chat/ComposerCard";
import { ComposerLinkPreview } from "@/features/chat/ComposerLinkPreview";
import { useComposerLinkPreview } from "@/features/chat/useComposerLinkPreview";
import { useDictation } from "@/features/dictation/useDictation";
import { VoiceMicButton } from "@/features/dictation/VoiceMicButton";
import { VoiceParts } from "@/features/dictation/LazyVoiceParts";
import { EmojiPickerDialog } from "@/features/emoji/LazyEmojiPickerDialog";
import {
  sendBlockKey,
  sendBlockReason,
} from "@momo/core/features/attachments/model";
import { COMPOSER_MAX_ROWS, useAutoGrow } from "./useAutoGrow";
import { containsSecretKey } from "@momo/core/features/chat/secretKey";
import { SecretKeyBlockNotice } from "@/features/chat/SecretKeyBlockNotice";
import { hasLocalCardHost } from "@/features/chat/localCards";
import { SCHEDULED_COPY } from "@momo/core/features/scheduled/copy";
import { useOffline } from "@/features/common/useOffline";
import { useComposerBlockedLine } from "@/features/common/blockedLines";
import { ScheduleDialog } from "@/features/scheduled/LazyScheduleDialog";
import { ScheduledBanner } from "@/features/scheduled/ScheduledBanner";
import { useComposerSchedule } from "@/features/scheduled/useComposerSchedule";
import { LockedDock } from "@/features/chat/LazyLockedDock";
import { useRoomDoor } from "@/features/chat/roomDoor";
import { useReturnToInput } from "@/features/chat/useReturnToInput";
import { grantBigEmojiPop } from "./bigEmojiPop";

// =============================================================================
// Writing a reply, from inside the thread (B11).
//
// The thread panel could read replies before this and not write them, which
// made 답글 a link to a transcript rather than an action. This is the other
// half.
//
// **The same write path as a channel send**, with `rootId` set — server
// `SendMessageRequest.rootId`, which is exactly how the mac client shares a
// work excerpt into a session thread. There is no reply endpoint and inventing
// one client-side would be a second write path into the same ledger.
//
// Deliberately simpler than the channel composer only where the action changes
// how an agent runs: no model/effort selector. Mention autocomplete, attachments
// and emoji are message contents, so both composers use the same surfaces. A
// reply that cannot name a member or carry the file it discusses is not a
// simpler reply; it is an incomplete one (#1688).
//
// ## 첨부는 그 목록에서 빠진다 (ADR-0151 D2 / #1202)
//
// 이 자리에는 "no attachments"가 함께 적혀 있었고, 그 판단은 **뒤집힌다.** 뒤집는
// 근거는 위 문단이 세운 기준 자체다: 여기 놓이는 컨트롤은 "읽기와 답하기 사이에
// 끼는 것"이면 안 된다. 그런데 첨부는 답의 **내용**이지 답의 설정이 아니다 —
// 멘션 자동완성이나 모델 선택기와 달리, 첨부 없이는 하려던 말을 아예 못 하는
// 경우가 있다("이 로그 보세요"의 그 로그). 스레드에서 파일을 붙이려면 채널로
// 나가서 맥락을 잃은 채 다시 써야 했고, 그것이 원래 문단이 막으려던 마찰보다 크다.
//
// 대가도 그만큼 작다. 클립 버튼 하나가 늘고, 트레이는 **첨부가 있을 때만** 선다.
// 아무것도 붙이지 않은 사람에게 이 표면은 이전과 픽셀 단위로 같다.
//
// 서버 계약은 이미 그것을 허용하고 있었다: `rootId`와 `attachmentIds`는 같은
// 전송 요청의 서로 무관한 두 필드이고, 스레드 답글이라고 다르게 취급하는 분기가
// 서버에 없다. 막고 있던 것은 화면뿐이었다(mac 도 같은 자리에서 막혀 있다 —
// `MessageThreadPanel.sendReply` 가 `attachmentIds` 를 안 싣는다).
// =============================================================================

/**
 * 이 키 뜻이 입력창 위 미리 보기(링크 카드 · 미리 본 이모티콘)를 닫는 Esc인가(`composerKeys.ts` 의 `preview-dismiss`). 낱말을 JSX 표현식 밖에 두는
 * 까닭: 직접 문구 장부는 JSX 안의 문자열을 문구로 세므로, 규칙의 이름이 장부에 문구로 오르지 않게 한다.
 */
const closesPreview = (intent: ComposerKeyIntent): boolean => intent === "preview-dismiss";

// =============================================================================
// 이모티콘을 고르면 입력창 위 미리 보기에 서고, 보내기 한 번에 [큰 그림 답글, 글 답글]이 같은 스레드로 간다 (#5487, 검증 7a H2).
//
// 채널 입력창(#5453)과 **같은 것을 같게** 한다: 큰 그림(이모티콘·GIF)은 글에 `:이름:`으로 들어가지 않고 입력창 위에 그림과 작은 ✕ 만 선다.
// 보이는 안내 글은 없다(예전의 「큰 그림으로 보내요 …」 줄은 두 입력창 어디에도 없다). 작은 이모지는 예전처럼 글 속 캐럿 자리에 들어간다.
// 사람이 `:이름:`만 손으로 쳐도 안내 글은 서지 않고, 큰 그림으로 나가는 것은 그대로다(글 본문이 `:이름:` 하나면 서버·타임라인이 큰 그림으로 그린다).
//
// 보내는 길은 채널 입력창과 같은 세션의 보내기 줄이다(#6897). 이 패널에는 아직 보내는 중·실패 행이 없어(다음 조각) 입력창이 줄을 지켜본다. 코어
// `planSendBundle` 이 정한 순서와 메시지마다 다른 멱등 열쇠를 그대로 쓰고, 둘째는 **첫째가 서버에 확정된 뒤에만** 나간다(`sendOnLine`):
//   · 첫째가 실패하면 둘째는 나가지 않는다. 미리 보기·글·첨부는 입력창에 남고, 이유는 기존 실패 줄(`thread-composer-error`)에 선다.
//   · 첫째는 되고 둘째만 실패하면 그림은 이미 나갔으므로 미리 보기는 비고, 글·첨부는 남는다(다시 보내면 글만 나간다. 그림이 두 번 나가지 않는다).
// 열쇠는 보내기 시도마다 새로 만든다(아래 `submit` 의 기존 규칙 그대로).
// =============================================================================

export function ThreadComposer({
  workspaceId,
  channelId,
  rootId,
  directory,
  channels,
  onSent,
  followHint,
  rowsShown = false,
  onOccupiedChange,
}: {
  workspaceId: string;
  channelId: string;
  rootId: string;
  directory: Directory;
  /** `#` 자동완성의 후보 (#1930). 채널 컴포저와 같은 스토어, 같은 규율. */
  channels: Channel[];
  /** Refetch the thread; the reply also arrives on the realtime rail. */
  onSent: () => void;
  /** 처음 답하는 사람에게 입력창 곁에 한 줄로 알릴 말(#5017). 세울지는 호스트가 정한다(`followOnReplyHint`). 없으면 줄이 없다. */
  followHint?: string;
  /**
   * 호스트가 이 스레드의 대기 · 실패 줄을 그린다(#6910 W-10 — 스레드 패널). 그러면 대화의 입력창처럼 보내는 순간 글 · 첨부 · 미리 본 그림을 비우고
   * 잠그지 않는다: 기다림 · 실패 · 다시 보내기 · 지우기 · 연필은 줄이 맡는다. 없으면(받은함 상세) 지금처럼 입력창이 줄을 지켜본다.
   */
  rowsShown?: boolean;
  /** 입력창에 쓰던 글 · 첨부 · 미리 본 그림이 있는가(#6910). 거절된 답글의 연필이 덮지 않게 흐려진다. */
  onOccupiedChange?: (occupied: boolean) => void;
}) {
  const { store: expressionStore, cache: expressionCache } = useExpressions();
  // 미리 본 큰 그림은 **이 스레드의 것**이다. 패널은 스레드를 옮겨도 다시 올라오지 않으므로(`key="thread-panel"`) 고른 자리(scope)를 같이 적어 두고,
  // 다른 스레드를 보는 동안에는 없는 것으로 읽는다. 옮긴 뒤 되돌아와도 옛 미리 보기가 다시 서지 않게 아래 효과가 비운다.
  const scope = `${workspaceId}:${channelId}:${rootId}`;
  const [picked, setPicked] = useState<{ scope: string; expression: Expression } | null>(null);
  const pendingExpression = picked !== null && picked.scope === scope ? picked.expression : null;
  useEffect(() => {
    if (picked !== null && picked.scope !== scope) setPicked(null);
  }, [picked, scope]);
  // 고를 때 활성이었으므로, 지금도 같은 상태인 등록이 보관함에 있으면 살아 있는 것이다(숨김·삭제로 바뀌었으면 없다). 최신 객체를 보낸다.
  const livePending =
    pendingExpression === null
      ? null
      : (expressionCache.items.find((entry) => entry.id === pendingExpression.id && entry.status === pendingExpression.status) ?? null);
  const expressionGone = pendingExpression !== null && livePending === null;
  const [accountSlot] = useState(getCurrentSlot);
  const [draft, setDraft] = useState(() => readThreadDraft(workspaceId, rootId, Date.now(), accountSlot));
  // 보내는 중인 답글의 스레드(#6897). 보내는 중 모양은 그 스레드에만 선다: 다른 스레드로 옮기면 그쪽 입력창은 풀려 있다.
  const [sendingFor, setSendingFor] = useState<string | null>(null);
  const sending = sendingFor === scope;
  // 실패로 끝난 답글의 남은 통과 열쇠(#6804). 고치지 않고 다시 누르면 이 열쇠로 나간다(`retryPlan`).
  const failedReplyRef = useRef<FailedThreadReply | null>(null);
  // 답글은 대화의 글과 같은 세션의 보내기 줄을 탄다(#6897). 셸(`useSessionSendLine`)이 줄을 쥐므로 이 입력창이 내려가도 줄은 이어서 보낸다.
  const lineRef = useRef<SendLineHandle | null>(null);
  // 지금 보이는 스레드. 줄의 답은 나중에 오므로 그때의 스레드와 견준다.
  const scopeRef = useRef(scope);
  useEffect(() => {
    scopeRef.current = scope;
  }, [scope]);
  // 지켜보는 답글들. 입력창이 내려가면 모두 떼어 낸다(그 뒤로 입력창의 상태를 만지지 않는다).
  const watchesRef = useRef(new Set<ThreadReplyWatch>());
  useEffect(() => {
    const watches = watchesRef.current;
    return () => {
      for (const watch of watches) watch.detach();
      watches.clear();
    };
  }, []);
  const [error, setError] = useState<string | null>(null);
  const formatMessage = useFormatMessage();
  // 키 모양을 보고 전송을 막은 횟수 (#2942 GC-1). 채널 컴포저와 같은 문이다.
  const [secretBlocks, setSecretBlocks] = useState(0);
  const secretBlocked = secretBlocks > 0;
  // 키 차단 줄의 첫 문장은 막은 길이 정한다(보내기는 「보내지 않았어요」, 예약은 「예약하지 않았어요」).
  const [secretVia, setSecretVia] = useState<"send" | "schedule">("send");
  // 이 입력창에는 오프라인 판정이 없었다(채널 입력창만 읽었다). 예약을 달면서 같은 훅을 연결한다: 보내기와 ▾가
  // 같은 판정으로 함께 흐려지고, 채널 입력창과 같은 오프라인 줄이 안내 블록에 선다(예약 UI 명세 0.4·1.9).
  const offline = useOffline();
  // 막았을 때 위 한 줄과 보내기 단추의 설명이 말하는 문장(#5239): 막은 원인에 따라 연결 상태 모델이 고른다(채널 입력창과 같은 훅).
  const blockedLine = useComposerBlockedLine();
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const compositionEndedAtRef = useRef<number | null>(null);
  const isMobile = useIsMobileShell();
  const viewer = useSession().session.member;
  useEffect(() => {
    const handle = acquireSendLine({ workspaceId, memberId: viewer.id, slot: accountSlot });
    lineRef.current = handle;
    return () => {
      if (lineRef.current === handle) lineRef.current = null;
      handle.release();
    };
  }, [workspaceId, viewer.id, accountSlot]);
  // 못 부르는(남의 구독·개인 키) 또는 쉬는(Claude 문의 중) 에이전트를 부르는 글이면 한 줄 (AIH-9).
  const agentNotice = useMemo(
    () => composerAgentNotice(formatMessage, mentionedAgents(draft, directory.members), viewer.id),
    [formatMessage, draft, directory.members, viewer.id]
  );
  const autocomplete = useComposerAutocomplete({
    value: draft,
    members: directory.members,
    viewerHumanId: viewer.id,
    directory,
    channels,
    inputRef: ref,
    onValueChange: (next) => {
      setDraft(next);
      setSecretBlocks(0);
    },
    // `/` 명령은 넘기지 않는다: 로컬 카드는 채널 타임라인 꼬리에 붙고(brief
    // §3.2) 이 패널에는 그 자리가 없다. 그래서 여기서 `/`는 평문이다.
  });
  const emoji = useComposerEmoji({
    value: draft,
    inputRef: ref,
    onValueChange: autocomplete.replaceValue,
  });
  const format = useComposerFormat({
    value: draft,
    inputRef: ref,
    autocompleteVisible: autocomplete.visible,
    onValueChange: autocomplete.replaceValue,
    enabled: !sending,
    surfaceKey: `${workspaceId}:${channelId}:${rootId}`,
  });

  // 치는 동안 뜨는 이모티콘 추천 줄(#8109): 채널 입력창과 같은 훅·같은 줄이다. 여기서 `/` 는 평문이라 명령은 묻지 않는다.
  const suggest = useComposerSuggest({
    workspaceId,
    channelId,
    rootId,
    text: draft,
    inputRef: ref,
    enabled: !offline && !sending && autocomplete.kind === null,
    replaceValue: autocomplete.replaceValue,
    pending: pendingExpression,
    setPending: (expression) => setPicked(expression === null ? null : { scope, expression }),
    onSend: () => submit(),
  });
  // 채널 입력창과 같다(#8136): 창은 방금 친 말로 열리고, 부탁한 결과는 이 스레드 입력창 위로 돌아온다.
  const [pickerWord, setPickerWord] = useState("");
  const askScope = makeAskScope(viewer.id, workspaceId, channelId, rootId);

  // 트레이는 **이 스레드의 것**이다. 채널 컴포저와 열쇠가 다르므로, 스레드에 붙인
  // 파일이 패널을 닫는 순간 채널 입력창에 나타나는 일이 없다.
  const trayKey = surfaceKey(workspaceId, channelId, rootId, accountSlot);

  // 이 스레드 안의 제안 카드가 「운영자에게 부탁하기」로 멘션을 심는다(#2948).
  // 쓰던 답은 덮지 않는다(채널 컴포저의 `seedComposerText`와 같은 규칙).
  const draftRef = useRef(draft);
  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);
  /** 듣다가 떠나며 `draftRef`에만 남긴 말이 있다. 아래 효과가 저장한다. */
  const spokenRef = useRef(false);
  // 새 말을 할 수 없게 된 1:1이면(ADR-0241 D6) 칸이 통째로 물러난다. 듣던 것도 그 자리에서 그만둔다.
  const door = useRoomDoor();
  // 말로 쓰기(#8098): 채널 입력창과 같은 훅이고, 아래 효과보다 먼저 선다. 스레드를 옮기면 확정된 글까지 `draftRef`에 남긴 뒤에 아래 정리가
  // 떠나는 스레드의 초안으로 저장한다.
  const voice = useDictation({
    scope: `${accountSlot}:${scope}`,
    inputRef: ref,
    text: draft,
    readText: () => draftRef.current,
    replace: autocomplete.replaceValue,
    keep: (value) => {
      draftRef.current = value;
      spokenRef.current = true;
    },
    onStart: () => {
      autocomplete.close();
      format.dismiss();
    },
    names: () => [
      ...directory.members.map((member) => ({ id: member.id, name: member.displayName, member })),
      ...channels.flatMap(({ id, name }) => (name ? [{ id, name }] : [])),
    ],
    blocked: sending,
    locked: door.locked,
  });
  // 링크를 넣고 멈추면 입력창 위에 카드가 뜬다(#5016, 채널 입력창과 같은 훅·같은 카드). 보내면 같은 채널의
  // 답글로 나가므로 물을 채널은 이 스레드가 선 채널이다. 오프라인에서는 묻지 않고, 풀리면 이어서 묻는다. 말하는 동안에도 쉰다(#8098).
  const linkPreview = useComposerLinkPreview({
    workspaceId,
    channelId,
    threadRootId: rootId,
    text: draft,
    paused: offline || voice.phase !== "idle",
  });
  /** ✕·Esc: 이번 답글은 미리보기 없이 보낸다. 눌린 버튼이 사라지므로 포커스는 입력창이 받는다. */
  const dismissLinkPreview = () => {
    linkPreview.dismiss();
    ref.current?.focus();
  };
  // 쓰던 답글은 그 스레드의 것이다. 패널은 스레드를 옮겨도 이 입력창을 다시 올리지 않으므로(`key="thread-panel"`) 떠나는 스레드의 열쇠로 남기고
  // 들어온 스레드의 것을 꺼낸다(#8098). 스레드 입력창은 입력마다 저장하지 않으므로, 앱이 업데이트로 스스로 다시 실행하기 직전(#3904)에도 내린다.
  // 입력창이 내려갈 때 친 답글은 예전처럼 남기지 않는다: 대화에서 나가며 지운 초안이 되살아나지 않게. 듣다가 내려간 말과 금칙어로 거절된 답글은 고친 내용까지 남긴다.
  const closeAutocomplete = useRef(autocomplete.close);
  closeAutocomplete.current = autocomplete.close;
  const saveDraft = useCallback(() => {
    try {
      writeThreadDraft(workspaceId, rootId, draftRef.current, Date.now(), channelId, accountSlot);
    } catch {
      /* 저장소가 막힌 환경에서도 다시 실행은 막지 않는다. */
    }
  }, [workspaceId, rootId, channelId, accountSlot]);
  const keepRefused = useRef(false);
  const shown = useRef({ scope, saveDraft });
  useEffect(() => {
    if (shown.current.scope !== scope) {
      shown.current.saveDraft();
      const restored = readThreadDraft(workspaceId, rootId, Date.now(), accountSlot);
      draftRef.current = restored;
      setDraft(restored);
      setError(null);
      setSecretBlocks(0);
      closeAutocomplete.current();
    }
    shown.current = { scope, saveDraft };
    const savePending = () => {
      if (!spokenRef.current && !keepRefused.current && !readThreadDraft(workspaceId, rootId, Date.now(), accountSlot)) return;
      spokenRef.current = false;
      saveDraft();
    };
    window.addEventListener("pagehide", savePending);
    window.addEventListener(BEFORE_RELAUNCH_EVENT, saveDraft);
    return () => {
      window.removeEventListener("pagehide", savePending);
      window.removeEventListener(BEFORE_RELAUNCH_EVENT, saveDraft);
      savePending();
      keepRefused.current = false;
    };
  }, [scope, workspaceId, rootId, accountSlot, saveDraft]);
  useEffect(() => {
    const onSeed = (event: Event) => {
      const detail = (event as CustomEvent<ThreadComposerSeed>).detail;
      if (!detail || detail.rootId.toLowerCase() !== rootId.toLowerCase()) return;
      detail.result.mounted = true;
      if (draftRef.current.trim() !== "") return;
      detail.result.accepted = true;
      setDraft(detail.text);
      ref.current?.focus();
    };
    window.addEventListener(THREAD_COMPOSER_SEED_EVENT, onSeed);
    return () => window.removeEventListener(THREAD_COMPOSER_SEED_EVENT, onSeed);
  }, [rootId]);
  const tray = useAttachmentSurface(trayKey);
  const occupied = draft.trim() !== "" || tray.drafts.length > 0 || pendingExpression !== null;
  useEffect(() => {
    onOccupiedChange?.(occupied);
  }, [onOccupiedChange, occupied]);
  const attachTarget = useMemo(
    () => ({ workspaceId, channelId }),
    [workspaceId, channelId]
  );
  const onFiles = (files: File[], batch?: { folders?: number }) =>
    addFiles(trayKey, attachTarget, files, batch);
  const drop = useComposerDropZone(onFiles);
  const attachBlock = sendBlockReason(tray.drafts);
  const attachBlockKey = sendBlockKey(tray.drafts);
  const attachBlockCopy = attachBlockKey === null ? null : formatMessage(attachBlockKey);

  // 답글도 한 줄로 끝나지 않는다. 메인 컴포저가 1행에서 6행까지 자라는 것과 같은
  // 규칙이다 (R2 M4) — 다른 것은 이 창이 320px 패널 안에 있어서 접히는 줄이 더
  // 빨리 생긴다는 점뿐이다.
  useAutoGrow(ref, door.locked ? "" : draft, { minRows: 1, maxRows: COMPOSER_MAX_ROWS });
  useReturnToInput(door.locked, ref);

  // 파일만 보내는 답글도 답글이다. 채널 컴포저와 같은 규칙을 같은 함수로 판정한다. 그림만 있는 답글도 답글이다(글이 비어도 미리 본 그림이 나간다).
  // 미리 본 그림이 그 사이 숨겨졌거나 지워졌으면(`expressionGone`) 보내지 않는다 - 몰래 그림만 빼고 보내지 않고, 미리 보기가 한 문장으로 말한다.
  const channel = channels.find(item => item.id === channelId);
  const consent = useConsentSend({
    readText: () => draftRef.current,
    viewerId: viewer.id,
    workspaceId, channelId, rootId, slot: accountSlot, members: directory.members, trayKey, offline,
    dmAgent: channel ? dmAutoReplyAgent(channel, directory, viewer.id) : null,
    draft: {text: draft, expression: livePending, suppressUnfurl: linkPreview.suppressed},
    focus: () => ref.current?.focus(),
    restore: original => {
      draftRef.current = original.text;
      setDraft(original.text);
      writeThreadDraft(workspaceId, rootId, original.text, Date.now(), channelId, accountSlot);
      setPicked(original.expression ? {scope, expression: original.expression} : null);
      setError(null);
      ref.current?.focus();
    },
    enqueue: (line, rows) => {
      clearSubmitted();
      void line.send(rows);
      watchQueuedReply(line, rows);
    },
  });
  const canSend =
    !consent.blocked &&
    !voice.holding &&
    !sending &&
    !offline &&
    attachBlock === null &&
    !expressionGone &&
    (draft.trim().length > 0 || tray.drafts.length > 0 || livePending !== null);

  // ── 예약해서 보내기 (ADR-0208, #4215) ────────────────────────────────────────
  //
  // 채널 입력창과 같은 훅이다. 이 호스트에는 보이는 3초 상태줄 자리가 없어서(액션 행은 도구 단추 묶음과 보내기뿐이고
  // 위의 `p-3` 블록은 조건부로 생기고 지워지는 줄들이다) 확인은 ③ 지속 배너가 맡고, 낭독은 늘 붙어 있는 안 보이는
  // `role="status"` 노드가 읽는다. 예약에 `rootId`가 실린다. 예약은 **서버가 201을 준 뒤에만** 비운다.
  const schedule = useComposerSchedule({
    surface: "thread",
    workspaceId,
    channelId,
    rootId,
    text: draft,
    readText: () => draftRef.current,
    trayKey,
    drafts: tray.drafts,
    offline,
    commandDraft: false,
    personalCall: false,
    quoting: false,
    hostBusy: sending,
    focusInput: () => ref.current?.focus(),
    onScheduled: ({ textUnchanged }) => {
      if (!textUnchanged) return;
      clearThreadDraft(workspaceId, rootId, accountSlot);
      draftRef.current = "";
      setDraft("");
      autocomplete.close();
      format.dismiss();
    },
    onSecretKey: () => {
      setSecretVia("schedule");
      setSecretBlocks((count) => count + 1);
    },
  });
  useEffect(() => {
    if (consent.words || schedule.words || schedule.busy) keepRefused.current = true;
  }, [consent.words, schedule.words, schedule.busy]);
  const showsSchedule = schedule.gate.entry === "shown";
  // 힌트 줄은 입력창에 묶어 읽는다. 키 차단 안내가 서 있으면 그쪽이 먼저다(막힌 이유가 더 급하다).
  const followHintId = followHint === undefined ? undefined : "thread-composer-follow-hint";

  /**
   * 답글을 세션의 보내기 줄에 올리고(#6897) 끝날 때까지 지켜본다. 차례 · 다시 보냄 · 5분 한도는 줄(코어 실행기)이 정한다: 묶음의 둘째는 첫째가
   * 서버에 확정된 **뒤에만** 나가고(`bundleMayPost`), 첫째가 실패하면 둘째도 함께 실패한다. 보내기 옵션(첨부 · 링크 미리보기 끄기)은 마지막 통(글)이
   * 나른다 - 코어 `bundleCarriesOptions`. 표현만 보내면 그 하나가 마지막이다.
   */
  function watchQueuedReply(line: SendLineHandle["line"], rows: readonly PendingMessage[]) {
    let ended = false;
    let watch: ThreadReplyWatch | null = null;
    watch = watchThreadReply(line, rows.map(row => row.clientMsgId), {
      store(index, message) { expressionStore?.recordSuccess(rows[index].body, message.id); },
      view: {
        confirmed: () => undefined,
        ended(end) {
          if (end.type === "quiet") return;
          ended = true;
          if (watch) watchesRef.current.delete(watch);
          if (!rowsShown && end.type === "sent" && scopeRef.current === scope) onSent();
        },
      },
    });
    if (!ended) watchesRef.current.add(watch);
  }

  const sendOnLine = (
    messages: readonly SendBundleMessage[],
    sent: ReturnType<typeof peekSent>,
    suppressUnfurl: boolean
  ) => {
    const line = lineRef.current?.line;
    if (line === undefined) return;
    const createdAtMs = Date.now();
    // 키는 통마다 다르다(`planSendBundle` 이 정한다): 같은 키를 나누면 둘째가 첫째로 접혀 글이 조용히 사라진다.
    const rows: PendingMessage[] = messages.map((message, index) => {
      const carries = bundleCarriesOptions(messages, index);
      return {
        clientMsgId: message.clientMsgId,
        channelId,
        authorMemberId: viewer.id,
        body: message.body,
        rootId,
        ...(carries && sent.attachments.length > 0 ? { attachments: sent.attachments } : {}),
        // ✕로 끈 채 보낸다(켠 때만 키가 간다). 실패하면 글이 남아 ✕도 남으므로 다시 보내도 같은 선택이다.
        ...(carries && suppressUnfurl ? { suppressUnfurl: true } : {}),
        ...(message.after === undefined ? {} : { after: message.after }),
        createdAtMs,
        sinceSeq: null,
        status: "sending",
      };
    });
    if (consent.editorDraft) line.consent.remember(rows, consent.editorDraft);
    const sendNormally = () => {
      postReply(line, rows, messages, sent, suppressUnfurl);
      if (rowsShown) clearSubmitted();
    };
    if (consent.beforeSend) return consent.beforeSend(rows, line, sendNormally);
    sendNormally();
  };

  function postReply(
    line: SendLineHandle["line"], rows: readonly PendingMessage[], messages: readonly SendBundleMessage[],
    sent: ReturnType<typeof peekSent>, suppressUnfurl: boolean
  ) {
    // 실패한 뒤 고치지 않고 다시 누르면 실패한 그 열쇠로 나간다(#6804 `retryPlan`): 줄에 실패로 남은 글은 다시 세우고(새 5분), 아직 날아가는 글은
    // 그대로 기다리며, 줄이 모르는 글만 새로 올린다. 같은 열쇠라 서버가 받고 답만 잃은 답글이 두 번 서지 않는다.
    const stale = rows.find((row) => {
      const state = line.stateOf(row.clientMsgId);
      return state === "failed" || state === "rejected";
    });
    if (stale !== undefined) void line.resend(stale.clientMsgId);
    const fresh = rows.filter((row) => line.stateOf(row.clientMsgId) === null);
    if (fresh.length > 0) void line.send(fresh);

    const where = scope;
    let ended = false;
    let watch: ThreadReplyWatch | null = null;
    if (rowsShown) {
      // 줄이 보내는 중 · 실패를 그린다(#6910): 입력창은 표현 사용 기록만 남긴다. 저장소(초안 · 트레이)는 보낼 때 이미 비웠다 - 확정 때 비우면
      // 그사이 새로 쓴 글을 지운다. 큰 이모지는 대기 줄이 보낸 때로 스스로 튄다(확정본에 다시 허락하면 두 번 튄다).
      watchQueuedReply(line, rows);
      return;
    }
    setSendingFor(where);
    watch = watchThreadReply(
      line,
      rows.map((row) => row.clientMsgId),
      {
        // 입력창이 내려가도 하는 일: 이 스레드의 저장소뿐이다.
        store: (index, message, last, held) => {
          // 스레드에는 보내는 중인 줄이 없다: 내가 보낸 큰 이모지(R-9)는 서버가 돌려준 글이 처음 그려질 때 한 번 튄다.
          grantBigEmojiPop(message.id);
          expressionStore?.recordSuccess(rows[index].body, message.id);
          if (last && !held) {
            clearThreadDraft(workspaceId, rootId, accountSlot);
            clearSurface(trayKey);
          }
        },
        // 입력창이 붙어 있을 때만. 그사이 다른 스레드로 옮겼으면 지금 입력창의 글 · 오류는 그 스레드의 것이라 만지지 않는다.
        view: {
          confirmed: (_index, _message, last) => {
            if (last || scopeRef.current !== where) return;
            // 앞 통(큰 그림)은 나갔다: 미리 보기는 비우고(다시 보내면 글만 나간다), 글·첨부는 뒤 통이 끝날 때까지 입력창에 남긴다.
            setPicked(null);
            onSent();
          },
          ended: (end) => {
            // 조용한 기간이 끝나도 지켜보기는 이어 간다(#6910 — #6897 검수): 목록에 남겨 두어야 입력창이 내려갈 때 떼어 내고(`detach`), 그 뒤의
            // 확정이 이 스레드의 저장소(초안 · 보낸 첨부)를 비운다. 빼 버리면 다시 연 입력창이 같은 첨부를 새 열쇠로 한 번 더 보낸다.
            if (end.type !== "quiet") {
              ended = true;
              if (watch !== null) watchesRef.current.delete(watch);
            }
            setSendingFor((current) => (current === where ? null : current));
            if (end.type === "failed" && scopeRef.current === where &&
                consent.recoverRetained(line, rows[end.index].clientMsgId)) return;
            if (end.type !== "sent") {
              // 조용한 기간이 끝났거나 실패로 남았다: 글 · 첨부는 입력창에 남고 이유는 기존 실패 줄에 선다(지금과 같다).
              failedReplyRef.current = { channelId, rootId, messages: messages.slice(end.index), attachmentIds: sent.attachmentIds, suppressUnfurl };
              if (scopeRef.current === where) setError(formatMessage(replyFailureKey(end.cause)));
              return;
            }
            // 다른 스레드로 옮겼으면 지금 칸의 글은 그 스레드의 것이다. 보낸 스레드의 초안은 위의 `store`가 비웠다.
            if (scopeRef.current !== where) return;
            setDraft("");
            setPicked(null);
            autocomplete.close();
            format.dismiss();
            onSent();
            ref.current?.focus();
          },
        },
      }
    );
    if (!ended) watchesRef.current.add(watch);
  }

  const submit = () => {
    // 예약 요청이 나는 동안은 보내기도 잠긴다: 같은 글이 답글과 예약으로 둘 다 나가면 안 된다.
    if (!canSend || schedule.busy) return;
    // 키는 답글로도 보내지 않는다. 글은 남겨 두고 이유를 말한다.
    if (containsSecretKey(draft)) {
      setSecretVia("send");
      setSecretBlocks((count) => count + 1);
      return;
    }
    // 트레이는 **성공한 뒤에** 비운다. 채널 컴포저와 다른 점이 여기다: 그쪽은
    // 실패한 전송이 타임라인에 「전송 실패 · 다시 보내기」 행으로 남아 첨부를
    // 계속 들고 있지만, 이 표면에는 그런 행이 없다. 먼저 비우면 실패한 답글의
    // 파일이 사라지고 사람은 같은 파일을 다시 찾아 붙여야 한다.
    const sent = peekSent(trayKey);
    // 표현이 있으면 [큰 그림, 글] 둘, 없으면 글 하나다(예전과 같은 요청). `canSend` 가 사라진 표현·빈 답글을 이미 막았으므로 거절은 방어선이다.
    const plan = planSendBundle({
      expression: livePending,
      text: draft.trim(),
      hasAttachments: sent.attachmentIds.length > 0,
      newId: () => crypto.randomUUID(),
    });
    if (!plan.ok) return;
    const suppressUnfurl = linkPreview.suppressed;
    const previous = failedReplyRef.current;
    const messages = retryPlan(plan.messages, previous, { channelId, rootId }, sent.attachmentIds, suppressUnfurl);
    // 고쳐서 새 열쇠로 보낸다: 이 스레드에서 실패로 남은 옛 답글은 줄에서 지운다(같은 답글이 두 벌로 남지 않게).
    const line = lineRef.current?.line;
    // 조용한 기간이 끝나 오류를 보인 답글은 줄이 아직 다시 보내는 중일 수 있다: 기다리는 글도 지운다(고친 글과 옛 글이 둘 다 서지 않게). 묶음은 뒤 통부터
    // 지운다(앞 통이 먼저 빠지면 뒤 통이 곧바로 나갈 차례가 된다). 요청이 날아가는 중인 글은 줄이 지우지 않는다(서버가 받았을 수 있다).
    if (line !== undefined && previous !== null && messages !== previous.messages && previous.channelId === channelId && previous.rootId === rootId) {
      for (const message of [...previous.messages].reverse()) line.discard(message.clientMsgId);
    }
    failedReplyRef.current = null;
    setError(null);
    sendOnLine(messages, sent, suppressUnfurl);
  };

  function clearSubmitted() {
    // 대화의 입력창과 같다(#6910): 보낸 글은 대기 줄이 들고 있으니 입력창은 곧바로 빈다. 첨부는 줄의 행이 같은 id 로 다시 싣는다.
    takeSent(trayKey);
    clearThreadDraft(workspaceId, rootId, accountSlot);
    draftRef.current = "";
    setDraft("");
    setPicked(null);
    autocomplete.close();
    format.dismiss();
    ref.current?.focus();
  }

  // 대화의 칸과 같다(ADR-0241 D11). 스레드의 초안은 글자마다 저장하지 않으므로 이 부품을 내리지 않고 칸만 바꾼다.
  if (door.locked) return <LockedDock surface="thread-composer" directory={directory} blockedPeerId={door.blockedPeerId} releasing={door.releasing} unsent={draft} />;

  return (
    <div
      onDragEnter={drop.onDragEnter}
      onDragOver={drop.onDragOver}
      onDragLeave={drop.onDragLeave}
      onDrop={drop.onDrop}
      data-dragging={drop.dragging ? "" : undefined}
      className={cn(
        // 채널 입력창과 같은 독이다(`composer-dock`): 폰 폭(<600)은 위 경계선 한 줄이 셸의 마지막 줄이고, 넓은 창에서는 선 없이 카드가 뜬다.
        // 위 경계선이 항상 있던 예전 판이 카드 테두리와 겹쳐 「보더가 둘」로 보였다(#5324). 패널의 좌우 여백은 아래 `p-3` 이 쥔다 — 독의
        // `> form` 인셋(24)과 후보 목록의 `left-6` 규칙은 자식이 `<form>` 일 때만 닿으므로 이 `div` 에는 닿지 않고, 목록은 자기 `left-0` 을 쓴다.
        "composer-dock safe-area-bottom",
        door.waiting && "opacity-0",
        drop.dragging && "bg-accent-soft"
      )}
      data-composer-shell=""
      data-testid="thread-composer"
    >
      {/* 이모티콘 추천 줄(#8109): 채널 입력창과 같은 부품이 같은 자리(독의 첫 자식)에 선다. */}
      <ComposerExpressionSuggest ref={suggest.rowRef} {...rowWhileListening(suggest.row, voice.live)} picked={livePending ?? pendingExpression} gone={expressionGone} testId="thread-composer-expression-suggest" />
      {/* 보내기 전 링크 미리보기(#5016): 입력 그릇 위, 그릇 밖의 한 줄이다. 줄은 그릇 밖이라
          ✕가 답글을 보내지 않고, 그릇을 눌러 캐럿을 돌려주는 규칙에 카드 링크가 섞이지 않는다. 채널 입력창과 한
          화면에 서므로 시험 열쇠는 `thread-composer-` 를 앞에 단다. 첨부 줄(#5200)은 이 줄이 아니라 그릇 **안**이다. */}
      <ComposerLinkPreview
        cards={linkPreview.cards}
        suppressed={linkPreview.suppressed}
        onDismiss={dismissLinkPreview}
        testId="thread-composer-link-preview"
      />
      <ComposerMakeAsk scope={askScope} onRegistered={suggest.reread} onDismiss={() => ref.current?.focus()} />
      <div className="p-3" data-dock-body="">
        {/* 이 스레드의 예약 배너(UI 명세 1.6 (b), 1.1): 이 호스트의 확인은 ③ 지속 배너가 맡는다. 「이 스레드에 예약된
            메시지 1개」가 생기거나 숫자가 오르는 것이 확인이고, 보내지 못한 예약이 있으면 실패 어조 한 줄이 대신 선다. */}
        <ScheduledBanner
          place={schedule.place}
          word={schedule.bannerWord}
          narrow
          className="mb-2"
          testId="thread-composer-scheduled-banner"
        />
        {/* 늘 붙어 있는 안 보이는 낭독 노드(`PaletteStatus` 모양, 높이 0): 확인과 막힌 이유를 읽는다. 조건부로 처음
            생기는 `role="status"`는 낭독이 보장되지 않아서 노드를 늘 둔다. */}
        <div role="status" className="sr-only" data-testid="thread-composer-status">
          {schedule.statusText}
        </div>
        {offline && (
          <p
            role="status"
            className="px-3 pb-2 text-meta text-warn break-keep"
            data-testid="thread-composer-offline"
          >
            {blockedLine}
          </p>
        )}
        {error && (
          <InlineBanner
            message={error}
            separator={false}
            testId="thread-composer-error"
          />
        )}
        {secretBlocked && (
          <SecretKeyBlockNotice
            key={secretBlocks}
            id="thread-composer-secret-block"
            testId="thread-composer-secret-block"
            cardAvailable={hasLocalCardHost(channelId)}
            surface="thread"
            {...(secretVia === "schedule" ? { lead: formatMessage(SCHEDULED_COPY.secretKey.lead) } : {})}
          />
        )}
        {agentNotice !== null && (
          <p role="status" className="px-3 pb-2 text-meta text-warn" data-testid="thread-composer-agent-notice">
            {agentNotice}
          </p>
        )}
        <div className="relative" data-dock-bare="">
          <ComposerAutocompleteList
            id={`thread-${autocomplete.slug}-list`}
            kind={autocomplete.kind}
            candidates={autocomplete.candidates}
            highlight={autocomplete.highlight}
            onChoose={autocomplete.choose}
            testId={`thread-${autocomplete.slug}-list`}
            optionTestId={`thread-${autocomplete.slug}-option`}
            status={autocomplete.status}
            offline={autocomplete.offline}
            onRetry={autocomplete.retryCatalog}
            className="left-0"
          />
          {consent.panel}
          <WordNotice words={consent.words ?? schedule.words} />
          <ComposerCard
            testIdPrefix="thread-composer"
            inputRef={ref}
            warn={secretBlocked}
            sending={sending}
            listening={voice.live ? <VoiceParts voice={voice} place="row" text={draft} testIdPrefix="thread-composer" /> : null}
            tools={
              <ComposerTools
                testIdPrefix="thread-composer"
                mic={voice.on}
                onPickFiles={onFiles}
                attachDisabled={sending}
                toolsDisabled={sending}
                settledWhenDisabled
                onInsertMention={autocomplete.insertTrigger}
                onOpenEmoji={(opener) => {
                  autocomplete.close();
                  setPickerWord(suggest.wordHere());
                  emoji.openPicker(opener);
                }}
                format={{
                  available: format.available,
                  open: format.open,
                  hasText: draft.trim().length > 0,
                  onPress: format.openForSelection,
                }}
              />
            }
            send={
              <ComposerSend
                testIdPrefix="thread-composer"
                type="button"
                onClick={submit}
                disabled={!canSend}
                busy={schedule.busy}
                checkingConsent={consent.waiting}
                // 전송 중에는 그릇의 opacity가 상태를 진다. 빈 초안처럼 그릇은 정상인 판에서는 버튼 자신이 채널 컴포저와 같은 50%로 흐려진다.
                settledWhenDisabled={sending}
                label={formatMessage("timeline.thread.sendReply")}
                title={offline ? blockedLine : (attachBlockCopy ?? formatMessage("timeline.thread.sendReply"))}
                showsSchedule={showsSchedule}
                schedule={schedule.menuProps}
                mic={<VoiceMicButton voice={voice} disabled={sending} settledWhenDisabled={sending} testId="thread-composer-mic" />}
              />
            }
          >
            {voice.notice !== null && <VoiceParts voice={voice} place="above" text={draft} testIdPrefix="thread-composer" />}
            {/* 첨부 줄(ADR-0151 D2, #5200): 채널 입력창과 같은 컴포넌트가 그릇 **안**, 글 칸 위에 선다. 카드를 뺀 뒤
                초점은 옆 카드나 이 글 칸으로 간다. */}
            <AttachmentTray
              drafts={tray.drafts}
              rejected={tray.rejected}
              folders={tray.folders}
              onRemove={(localId) => dropDraft(trayKey, localId)}
              onRetry={(localId) => retryDraft(trayKey, attachTarget, localId)}
              onClear={() => clearSurface(trayKey)}
              onAcknowledgeNotices={() => acknowledgeNotices(trayKey)}
              returnFocus={() => ref.current?.focus()}
            />
            {voice.live && <VoiceParts voice={voice} place="text" text={draft} testIdPrefix="thread-composer" />}
            <ComposerTextArea
              words={consent.words ?? schedule.words}
              mark={voice.live ? null : suggest.mark}
              ref={ref}
              hidden={voice.live}
              value={draft}
              disabled={sending}
              // 공유 문구는 아직 「답글 쓰기」만 말한다. C-1 코어 파도와 충돌하지
              // 않도록 이 goal은 코어 문장을 건드리지 않고, 실제 @ 동작만 웹과 폰에
              // 맞춘다. 다음 코어 카피 정리에서 광고 절을 한 벌로 올릴 수 있다.
              placeholder={formatMessage(THREAD_COMPOSER_PLACEHOLDER_KEY)}
              aria-label={formatMessage(THREAD_COMPOSER_PLACEHOLDER_KEY)}
              aria-describedby={
                secretBlocked ? "thread-composer-secret-block" : followHintId
              }
              aria-autocomplete="list"
              aria-expanded={autocomplete.visible}
              aria-controls={
                autocomplete.visible ? `thread-${autocomplete.slug}-list` : undefined
              }
              aria-activedescendant={
                autocomplete.visible
                  ? `thread-${autocomplete.slug}-list-option-${autocomplete.highlight}`
                  : undefined
              }
              data-testid="thread-composer-input"
              onChange={(event) => {
                if (suggest.onChange(event)) return;
                autocomplete.onTextChange(
                  event.target.value,
                  event.target.selectionStart ?? 0
                );
              }}
              onSelect={(event) => {
                autocomplete.setCaret(
                  (event.target as HTMLTextAreaElement).selectionStart ?? 0
                );
                format.onSelect();
              }}
              onPaste={drop.onPaste}
              onCompositionStart={() => {
                compositionEndedAtRef.current = null;
                suggest.onCompositionStart();
              }}
              onCompositionUpdate={suggest.onCompositionUpdate}
              onCompositionEnd={() => {
                compositionEndedAtRef.current = Date.now();
                suggest.onCompositionEnd();
              }}
              onKeyUp={() => {
                compositionEndedAtRef.current = null;
                format.onSelect();
              }}
              onBlur={(event) => {
                compositionEndedAtRef.current = null;
                suggest.onBlur();
                format.onBlur(event);
              }}
              onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
                if (suggest.onKeyDown(event)) return;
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
                    // 입력창 위에 링크 카드가 떠 있다(저절로 떴다). Esc 는 이모티콘의 것(비슷한 것 → 고른 그림 → 추천 줄) → 링크 카드 차례로 하나씩 치운다.
                    previewOpen: linkPreview.cards.length > 0,
                    ...suggest.keys(),
                    caretOnFirstLine: () => caretOnFirstVisualLine(event.currentTarget),
                  }
                );
                if (autocomplete.handleIntent(intent) || suggest.handleIntent(intent)) {
                  event.preventDefault();
                  return;
                }
                if (closesPreview(intent)) {
                  // 멘션 목록 다음이다(`composerKeys.ts`가 순서와 이유를 적는다). ✕와 같은 선택이다.
                  event.preventDefault();
                  dismissLinkPreview();
                  return;
                }
                if (intent !== "send") return;
                event.preventDefault();
                // 누르고 있는 Enter의 되풀이는 보내기가 아니다(#8098, 대화의 입력창과 같다).
                if (!event.repeat) submit();
              }}
              // 포커스 표시는 한 컨트롤인 바깥 그릇이 진다(글 칸의 옷은 채널 입력창과 한 벌이다).
              className={COMPOSER_TEXTAREA_CLASS}
            />
            {voice.near !== null && <VoiceParts voice={voice} place="near" text={draft} testIdPrefix="thread-composer" />}
          </ComposerCard>
        </div>
        {followHint !== undefined && (
          <p
            id={followHintId}
            className="px-3 pt-2 text-meta text-ink-muted"
            data-testid="thread-composer-follow-hint"
          >
            {followHint}
          </p>
        )}
      </div>
      <ComposerFormatTray
        open={format.open}
        value={draft}
        selectionEpoch={format.selectionEpoch}
        inputRef={ref}
        trayRef={format.trayRef}
        onApply={format.apply}
        onDismiss={format.dismiss}
        testIdPrefix="thread-composer-format"
      />
      <EmojiPickerDialog
        open={emoji.open}
        onOpenChange={emoji.setOpen}
        onPick={emoji.pick}
        opener={emoji.opener}
        anchor={emoji.anchor}
        purpose="insert"
        testId="thread-composer-emoji-picker"
        // 큰 그림(이모티콘·GIF)은 글에 `:이름:`으로 넣지 않고 입력창 위 미리 보기에 올린다. 작은 이모지는 계속 `onPick` 으로 캐럿 자리에 들어간다.
        onPickExpression={(expression) => setPicked({ scope, expression })}
        seed={{ word: pickerWord, onAsked: (ask) => setMakeAsk(askScope, ask) }}
      />
      <ScheduleDialog {...schedule.dialogProps} />
    </div>
  );
}

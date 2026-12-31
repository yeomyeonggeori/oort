import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Clock, X } from "lucide-react";
import { memberFor, type Directory } from "@/features/workspace/useWorkspace";
import { cn } from "@/design/lib/cn";
import { Avatar, BubbleLine } from "./MessageRow";
import { useMessageAvatarSize } from "@/design/appearance/useMessageAvatarSize";
import { AttachmentList } from "./AttachmentList";
import { MessageBody } from "./MessageBody";
import { QuoteCardAround } from "./QuoteBlock";
import { SendFailureActions } from "./SendFailureActions";
import { timeLabel } from "./timeLabel";
import { Button } from "@/design/ui/button";
import { ConfirmDialog } from "@/design/ui/confirm-dialog";
import { IconButton } from "@/design/ui/icon-button";
import { Tooltip } from "@/design/ui/tooltip";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuTrigger,
} from "@/design/ui/context-menu";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import type { SendFailureKind } from "@momo/core/features/connection/sendFailure";
import type { SendEntry } from "@momo/core/features/connection/sendQueue";
import { echoAtMs, type PendingMessage } from "@momo/core/features/timeline/model";
import { resolveQuote } from "@momo/core/features/timeline/quote";
import type { Message } from "@momo/core/lib/api";
import {
  isClockMark,
  isFailMark,
  discardBlockedElsewhere,
  nextSendMarkAt,
  sendMarkOf,
  sendReasonKey,
  waitingDiscardable,
  type SendMarkState,
} from "./sendMark";
import { useSendMarkPlacement } from "./useSendMarkPlacement";
import { attachmentBlock, type BubbleView } from "./bubbleRows";
import { fadeConfirmedMark } from "./sendMarkFade";
import { useSendArrive } from "./sendArrive";
import { useTimelineLive } from "./timelineLiveContext";
import {
  MESSAGE_AVATAR_GUTTER_CLASS,
  MESSAGE_AVATAR_SIZE_CLASS,
  MESSAGE_HEAD_CLASS,
  ROW_CONTINUATION_PAD_CLASS,
  ROW_GROUP_START_PAD_CLASS,
} from "./spacing";

// =============================================================================
// Optimistic echo row (M10, R-1 §3 "내 메시지는 seq 미확정이어도 로컬 echo").
//
// Its own component rather than a variant of MessageRow, because the two rows
// differ in what they can honestly claim: this one has no seq, no thread
// rollup, no server state and no permanence. It borrows MessageRow's grid
// (same padding, same 24px avatar column, same body type) so the row does not
// twitch into place when the server echo replaces it.
//
// 정상 전송에는 아무것도 깜빡이지 않는다 (#4468, 폰 #4455와 같은 규칙).
//
// 이 행은 실패가 아니면 언제나 「전송 중」 줄을 그렸고 본문을 흐리게 그렸다. 정상 전송은 수백 ms 안에 서버 사본으로
// 교체되므로 그 줄은 잠깐 서고 사라지는 글자였고, 사라질 때 행이 22px 줄었으며, 본문은 흐린 색에서 진한 색으로, 첨부는
// 불투명도 0.7에서 1로 한 번 튀었다. 교체는 언제나 **다른 컴포넌트의 새 마운트**(키 `p-…` → `m-…`)이므로 두 행은
// **같은 모양으로 서야** 이어진다.
//
//   - 정상 전송: 서버 사본과 같은 해부·같은 색. 글자 한 줄도 더하지 않는다.
//   - 보내는 동안 · 실패한 뒤의 표시는 **글의 오른쪽**에만 선다(#6852, 보내기 시안 12-10 3판 · owner 확정 2026-12-11): 1.5초에 시계,
//     10초부터 코어가 「다시 보내는 중」이라고 한 글에 차오르는 점, 5분이 지나거나 거절되면 다시 보내기(거절은 연필) · 지우기 아이콘 둘.
//     글 옆에 자리가 없으면 글의 마지막 줄 아래 오른쪽 끝이다(`useSendMarkPlacement.ts`). 왼쪽 칸 · 시각 옆에는 서지 않는다.
//     줄에 글자는 쓰지 않는다: 이유는 아이콘의 풍선 · 낭독이 말한다.
//   - 흐림은 **실패한 행만** 입는다: 정상 전송이 흐렸다가 진해지면 그것이 깜빡임이다. 다시 보내기는 같은 멱등키로 다시 보내고,
//     빨간 X는 이 기기의 대기분만 지운다(서버 호출 없음).
//   - **머리 행은 기기 시계의 보낸 시각을 그린다**(폰 #4455의 planner 결정을 이어받음 — 옛 「시각을 지어내지 않는다」를
//     메아리 머리 행에 한해 뒤집음). 이슈가 문제 삼은 것이 「보낼 때 잠깐 생겼다 사라지는 글자」인데 교체 때 시각 글자가
//     새로 생기는 것도 같은 종류의 깜빡임이다. 같은 분이면 서버 사본으로 바뀔 때 글자 변화가 0이다. **위험**: 보낸 순간이
//     분 경계에 걸리거나 기기 시계가 서버와 다르면 교체 때 한 번 서버 시각으로 바뀐다. 순서·정렬은 이 글자와 무관하다
//     (`message.seq`). 이어지는 행은 시각을 그리지 않는다(서버 사본도 같다).
// =============================================================================


/** 기기의 온라인 여부(`navigator.onLine`)를 구독한다. 모르면 `null` — 모르면 오프라인이라 말하지 않는다. */
function useDeviceOnline(): boolean | null {
  const [online, setOnline] = useState<boolean | null>(() => globalThis.navigator?.onLine ?? null);
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const update = () => setOnline(globalThis.navigator?.onLine ?? null);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);
  return online;
}

/**
 * 시계(점이 서면 시계 + 차오르는 점). 흐름에 자리를 차지하지 않는다(절대 배치 — `tokens.css` `[data-send-pending]`). 올리거나 초점이 가면
 * 풍선이 지금의 낱말을 말한다: 시계 「전송 중」, 점 「다시 보내는 중」, 오프라인 「연결되면 보낼게요」. 낭독 이름도 같다.
 * 클래스는 `className` 속성 값으로만 적는다(직접 문구 장부가 `cn()` 인자의 클래스 목록을 문구로 센다).
 */
function PendingMark({ state, leaving }: { state: SendMarkState; leaving: boolean }) {
  const formatMessage = useFormatMessage();
  const label =
    state === "dots"
      ? formatMessage("timeline.send.retrying")
      : state === "offline"
        ? formatMessage("timeline.send.waitingOnline")
        : formatMessage("timeline.send.sending");
  return (
    <span
      data-send-pending=""
      data-leaving={leaving ? "" : undefined}
      aria-hidden={leaving || undefined}
      data-testid={leaving ? "pending-mark-leaving" : "pending-mark"}
      data-send-mark={leaving ? undefined : state}
    >
      <Tooltip label={leaving ? undefined : label}>
        <span
          role="img"
          aria-label={label}
          tabIndex={leaving ? -1 : 0}
          data-testid={leaving ? undefined : "pending-slow"}
          className="flex rounded-full focus-visible:focus-ring"
        >
          <Clock aria-hidden="true" className="size-4" />
        </span>
      </Tooltip>
      {state === "dots" && !leaving && (
        <span data-send-dots="" data-testid="pending-dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
      )}
    </span>
  );
}

export function PendingRow({
  pending,
  startsGroup,
  directory,
  quoteLookup,
  onResend,
  onDiscard,
  failureKind = null,
  sendEntry,
  onPencil,
  pencilBlocked = false,
  stacked = false,
  failedCount,
  resendableCount,
  discardableCount,
  onResendAll,
  onDiscardAll,
  serverOffsetMs = 0,
  bubble,
}: {
  pending: PendingMessage;
  startsGroup: boolean;
  directory: Directory;
  /** 이 echo가 인용한 원본을 화면에 있는 행에서 찾는다 (ADR-0148). */
  quoteLookup?: (messageId: string) => Message | undefined;
  onResend?: (clientMsgId: string) => Promise<void> | void;
  /**
   * 이 글을 이 기기에서 지운다(#5210). 실패한 글은 X 가, 10초가 지난 기다리는 글은 줄의 메뉴가 부른다(#6852). 날아가는 중인 글은 줄이
   * 지우지 않는다. 없으면 X 도 메뉴도 없다.
   */
  onDiscard?: (clientMsgId: string) => void;
  /** 왜 보내지 못했나(#5221). 줄의 이유(`sendEntry.reason`)가 없을 때만 읽는다. */
  failureKind?: SendFailureKind | null;
  /** 보내기 줄의 기록(#6852): 단계 · 이번 5분이 시작된 때 · 시도 수 · 이유. 표시(시계 · 점 · 실패 · 연필)가 이것을 읽는다. */
  sendEntry?: SendEntry;
  /** 거절된 글의 연필(#6852 W-7): 글 · 인용 · 첨부를 입력창으로 돌리고 줄을 지운다. 없으면 거절된 글도 다시 보내기다. */
  onPencil?: (clientMsgId: string) => void;
  /** 입력창에 쓰던 글이 있다: 연필이 흐리게 막힌다(W-7 ②). */
  pencilBlocked?: boolean;
  /** 좁은 창에서 바로 위 줄도 실패한 이어지는 줄이다(#6852 예외 ②, 위 여백 +10). */
  stacked?: boolean;
  /**
   * 실패한 줄이 둘 이상일 때 **마지막** 실패 줄에만 온다(#6852 W-9): 이 줄 아래에 알약 한 줄 — 「N개를 보내지 못했어요」 ·
   * 「M개 모두 다시 보내기」 · 「모두 지우기」. N은 실패한 줄 모두, M은 거절이 아닌 줄(다시 보내면 나가는 수)이다.
   */
  failedCount?: number;
  resendableCount?: number;
  /**
   * 「모두 지우기」가 지금 지울 글의 수(#6920, 줄의 `discardableCount`). 다른 창이 보내는 중인 글은 빠진다. 확인 창은 이 수를 말한다. 없으면
   * `failedCount`다.
   */
  discardableCount?: number;
  onResendAll?: () => Promise<void> | void;
  /** 「모두 지우기」 — 확인을 한 번 받은 뒤에 부른다(W-9 ②). */
  onDiscardAll?: () => void;
  /** #5624 — 서버 시계와의 차이(ms). 시각 글자가 확정본과 같은 시계를 말하게 더한다. 묶음 판정과 같은 값이다. */
  serverOffsetMs?: number;
  /** 말풍선 꼴의 자리(목록이 코어 `bubbleLayout`으로 정해 넣는다). 없으면 줄 꼴 그대로다(스레드 창도 줄 꼴). */
  bubble?: BubbleView;
}) {
  const formatMessage = useFormatMessage();
  const live = useTimelineLive();
  // 확정된 행과 같은 한 변(#6826): 얼굴 판정이 `size-message-avatar`와 같은 값을 읽는다.
  const messageAvatarSize = useMessageAvatarSize();
  const [resending, setResending] = useState(false);
  const [resendingAll, setResendingAll] = useState(false);
  const [confirmingDiscardAll, setConfirmingDiscardAll] = useState(false);
  const rowRef = useRef<HTMLElement>(null);
  const colRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const author = memberFor(directory, pending.authorMemberId);
  const name = author?.displayName ?? formatMessage("timeline.pending.me");
  const failed = pending.status === "failed";
  const online = useDeviceOnline();
  // 이번 시도가 시작된 때. 줄이 아는 글은 줄의 기록(`firstSentAt` — 손으로 다시 보내면 그때)이 정하고, 줄이 모르는 글은 보낸 때이며
  // 실패했다가 다시 보내는 중으로 돌아오면 그때부터 다시 센다(옛 `useSlowSend`와 같은 규칙).
  // 보낸 시각이 지금보다 뒤이거나(기기 시계가 뒤로 감김) 알 수 없으면 마운트한 때부터 센다: 기다림은 최대 1.5초다(옛 `useSlowSend`의 규칙).
  const attemptStart = useRef<number | null>(null);
  if (attemptStart.current === null) {
    attemptStart.current = Number.isFinite(pending.createdAtMs) ? Math.min(pending.createdAtMs, Date.now()) : Date.now();
  }
  const wasFailed = useRef(failed);
  if (wasFailed.current && !failed) attemptStart.current = Date.now();
  wasFailed.current = failed;
  const timed = { status: pending.status, createdAtMs: attemptStart.current };
  // 표시가 바뀌는 때(1.5초 · 10초)에 다시 그린다. 그 뒤의 바뀜(점 · 실패)은 줄의 사건이 `sendEntry`로 알린다.
  const [, setTick] = useState(0);
  const nowMs = Date.now();
  const state = sendMarkOf(timed, sendEntry, nowMs, online);
  const nextAt = nextSendMarkAt(timed, sendEntry, nowMs);
  useEffect(() => {
    if (nextAt === null) return undefined;
    const timer = setTimeout(() => setTick((tick) => tick + 1), Math.max(0, nextAt - Date.now()));
    return () => clearTimeout(timer);
  }, [nextAt]);
  const waitingMenu = waitingDiscardable(sendEntry, nowMs);
  // 다른 창의 요청이 나가 있는 글(#6920): 지우기는 꺼진 모양이다. 코어 줄 기록의 값만 읽는다(바뀌면 줄이 알린다).
  const blockedElsewhere = discardBlockedElsewhere(sendEntry);
  // 그 까닭 한 문장(#6930): 실패 줄의 X(풍선 · 낭독)와 줄 메뉴의 「지우기」(낭독)가 같은 문장을 읽는다.
  const blockedReason = blockedElsewhere ? formatMessage("timeline.send.discardBlockedElsewhere") : undefined;
  const menuBlockedId = useId();
  const discardCount = discardableCount ?? failedCount ?? 0;
  // 「모두 지우기」 확인 창(#6930): 다른 창이 보내는 중이라 빠지는 글이 있으면 본문 끝에 그 수를 띄어 쓰기로 잇는다(빠진 글 0이면 없음).
  const skippedCount = failedCount === undefined ? 0 : failedCount - discardCount;
  const discardAllBody =
    skippedCount > 0 ? (
      <>
        {formatMessage("timeline.send.discardAllBody")} {formatMessage("timeline.send.discardAllSkipped", { count: skippedCount })}
      </>
    ) : (
      formatMessage("timeline.send.discardAllBody")
    );
  const rejected = state === "rejected";
  const reason = formatMessage(sendReasonKey(sendEntry?.reason, failureKind));

  // 실패로 바뀐 순간 시계 · 점은 같은 자리에서 사라진다(아이콘 둘이 나타나는 동안). 낭독은 바뀔 때 한 번씩: 점이 서면 「다시 보내는 중」,
  // 실패로 바뀌면 이유 한 줄. 마운트할 때 이미 그 모양이면(되살린 행) 읽지 않는다. 시도마다 되풀이하지 않는다.
  const previous = useRef<SendMarkState>(state);
  const announcedDots = useRef(state === "dots");
  const [leavingClock, setLeavingClock] = useState(false);
  useEffect(() => {
    const before = previous.current;
    previous.current = state;
    if (before === state) return;
    if (isFailMark(state) && !isFailMark(before)) {
      if (isClockMark(before)) setLeavingClock(true);
      live.announce(reason);
    } else if (!isFailMark(state)) {
      setLeavingClock(false);
    }
    if (state === "dots" && !announcedDots.current) {
      announcedDots.current = true;
      live.announce(formatMessage("timeline.send.retrying"));
    }
  }, [state, reason, live, formatMessage]);

  // 보낸 시각을 알 수 없으면(유한한 수가 아니면) 시각 글자를 지어내지 않는다. 글자는 서버 시계로 어림한 값이다(#5624):
  // 확정본이 서버 시각을 들고 오므로, 기기 시계가 어긋난 사람에게도 에코와 확정본이 같은 분을 말한다.
  const shownAtMs = echoAtMs(pending, serverOffsetMs);
  const sentAtMs = Number.isFinite(shownAtMs) ? shownAtMs : null;
  // 확정된 행과 **같은 것**을 그린다 (ADR-0148). echo가 인용을 안 그렸다가 seq가
  // 도착하는 순간 하나 자라면, 읽는 사람 눈 아래에서 본문이 아래로 밀린다 - 이
  // 파일이 마크다운을 echo에도 그리기로 한 것과 같은 이유다(goal B8 H6).
  // 점프는 주지 않는다: 아직 보내지지도 않은 글에서 원본으로 떠나는 길은, 돌아왔을
  // 때 그 글이 어디 있는지 아무도 보장하지 못한다.
  const quote =
    pending.replyToId === undefined
      ? null
      : resolveQuote(formatMessage, { replyToId: pending.replyToId }, quoteLookup);
  const hasText = pending.body.trim() !== "";
  // 자리(#6852): 인용 카드가 싼 글은 카드 안쪽이 글 끝이라 늘 글 아래에 세운다(가장 작은 쪽 — 인계 「planner가 정할 것」).
  const placement = useSendMarkPlacement(rowRef, bodyRef, colRef, state, quote !== null);
  const clockShown = isClockMark(state);
  const failShown = isFailMark(state);
  const pendingBelow = (clockShown || leavingClock) && !placement.pendingBeside;
  const failBelow = failShown && !placement.failBeside;
  const below = pendingBelow || failBelow;
  // 말풍선 꼴에서 글이 있으면 표시는 말풍선 옆 칸에 선다(`BubbleLine`의 `aside`). 첨부만 보낸 글은 줄 꼴의 아래 자리 그대로다.
  const inBubble = bubble !== undefined && hasText;
  // 첨부는 확정된 줄과 같은 덩어리다(A-1 ~ A-4, #8054): 글 말풍선 아래 따로 서고, 시각은 맨 아래 덩어리에 한 번 선다. 첨부만 보낸 답장도
  // 확정된 줄처럼 인용 머리만 말풍선에 선다.
  const attachments = pending.attachments ?? [];
  const bubbleShaped = inBubble || (bubble !== undefined && quote !== null);
  const blocks = bubble !== undefined && attachments.length > 0 ? attachmentBlock(bubble, bubbleShaped) : undefined;
  // 내 글 등장(S-3, #7006): 말풍선이 서는 내 글만 보낸 시각으로 스스로 시작한다(`sendArrive.ts`). 큰 이모지는 자기 튐이 따로 있다.
  const arrives = inBubble && bubble?.side === "mine" && bubble.content !== "largeEmoji" && bubble.content !== "fullCard";
  useSendArrive(rowRef, arrives ? pending.clientMsgId : undefined, pending.createdAtMs, bubble?.showName);

  // 확정으로 내려가면 서 있던 시계 · 점이 같은 자리에서 180ms에 걸쳐 사라진다(`sendMarkFade.ts`). 레이아웃 정리라 새 줄이 그려지기 전에 잰다.
  const clockShownRef = useRef(clockShown);
  clockShownRef.current = clockShown;
  const clientMsgId = pending.clientMsgId;
  useLayoutEffect(() => {
    const row = rowRef;
    return () => {
      if (!clockShownRef.current) return;
      fadeConfirmedMark(clientMsgId, row.current?.querySelector<HTMLElement>('[data-testid="pending-mark"]') ?? null);
    };
  }, [clientMsgId]);

  const runResend = () => {
    if (!onResend) return;
    setResending(true);
    void Promise.resolve(onResend(pending.clientMsgId)).finally(() => setResending(false));
  };
  const actions = failShown && (
    <SendFailureActions
      reason={reason}
      resending={resending}
      onResend={onResend && runResend}
      onPencil={rejected && onPencil ? () => onPencil(pending.clientMsgId) : undefined}
      pencilBlocked={pencilBlocked}
      onDiscard={onDiscard && (() => onDiscard(pending.clientMsgId))}
      discardBlocked={blockedReason}
    />
  );
  const mark = (clockShown || (failShown && leavingClock)) && (
    <PendingMark state={clockShown ? state : "clock"} leaving={!clockShown} />
  );
  const showPill =
    failed && failedCount !== undefined && failedCount >= 2 && (onResendAll !== undefined || onDiscardAll !== undefined);
  const menuOffered = (failShown && (onResend || onDiscard || onPencil)) || (waitingMenu.offered && onDiscard);

  return (
    <ContextMenu modal={false}>
      <ContextMenuTrigger asChild disabled={!menuOffered}>
        <article
          ref={rowRef}
          data-testid="timeline-pending"
          data-client-msg-id={pending.clientMsgId}
          data-status={pending.status}
          data-send-row=""
          data-send-state={state}
          data-send-fail-place={failShown ? (failBelow ? "below" : "beside") : undefined}
          data-send-stacked={stacked && failShown && !startsGroup ? "" : undefined}
          data-bubble-side={bubble?.side}
          data-bubble-shape={bubble?.shape}
          data-bubble-flush={bubble?.flush ? "" : undefined}
          data-bubble-after-thread={bubble?.afterThread ? "" : undefined}
          className={bubble ? "group relative bubble-row rounded-lg row-hover" : cn(
            "flex gap-2 mx-1 rounded-lg px-3 row-hover active:bg-surface-pressed group relative",
            // `press` 는 MessageRow 와 같이 본문 드래그 선택을 접는다. active 는 채움만.
            // 확정된 행과 **같은 다리**를 쓴다 (U4-6 리뷰 M-1). 이 자리는 `pt-3 pb-1`
            // /`py-1` 이라는 손으로 적은 값이었고, 그래서 묶음 안 간격이 8px(4+4)
            // 이었다 — 코어가 말하는 12(`ROW_SPACE.withinGroup`)가 아니다. echo 행은
            // 서버 echo 가 도착하면 `MessageRow` 로 **교체된다.** 두 행의 패딩이
            // 다르면 그 순간 글이 4px 아래로 내려앉는다: 이 파일 머리말이 「같은
            // 그리드를 빌려 쓰는 이유는 행이 제자리로 튀지 않게 하려는 것」이라고
            // 적은 그 성질을, 정작 간격에서만 지키지 않고 있었다.
            startsGroup ? ROW_GROUP_START_PAD_CLASS : ROW_CONTINUATION_PAD_CLASS
          )}
        >
          {/* 거터. 확정된 행과 같은 상자다. 보내기 표시는 여기에 서지 않는다(#6852 — 왼쪽 칸 0). */}
          {!bubble && (
            <div className={cn("relative shrink-0", MESSAGE_AVATAR_GUTTER_CLASS)}>
              {startsGroup && (
                <Avatar member={author} className={MESSAGE_AVATAR_SIZE_CLASS} faceSize={messageAvatarSize} />
              )}
            </div>
          )}
          <div ref={colRef} data-row-body={bubble ? "" : undefined} className="relative min-w-0 flex-1">
            {startsGroup && !bubble && (
              // 확정된 행과 **같은 머리 줄**(`MESSAGE_HEAD_CLASS`, 이름 묶음의 `truncate`까지)이다: 줄바꿈 판정이 다르면 이름이 긴
              // 폭에서 시각이 다음 줄로 꺾이는 쪽이 갈려 교체 때 행 높이가 달라진다. 시각 옆에는 보내기 표시가 서지 않는다(#6852).
              <div className={MESSAGE_HEAD_CLASS}>
                <span className="flex min-w-0 items-baseline gap-1">
                  <span className="truncate text-body font-semibold text-ink">{name}</span>
                </span>
                {sentAtMs !== null && (
                  <time
                    dateTime={new Date(sentAtMs).toISOString()}
                    data-numeric
                    data-testid="pending-time"
                    className="text-timestamp text-ink-muted"
                  >
                    {timeLabel(sentAtMs)}
                  </time>
                )}
              </div>
            )}
            {/* 인용은 본문을 싸는 카드의 윗칸이다(#5381 Q4) — 확정된 행과 같은 카드다. 에코가 카드를 안 그렸다가 seq가
                도착하는 순간 모양이 바뀌면 읽는 사람 눈 아래에서 본문이 움직인다. `data-send-body`는 글 끝을 재는 상자다(#6852). */}
            <BubbleLine view={blocks && bubbleShaped ? blocks.textView : bubble} plain={!bubbleShaped} author={author} atMs={blocks ? null : sentAtMs} aside={inBubble && (mark || actions) ? <>{mark}{actions}</> : undefined}>
            <div ref={bodyRef} data-send-body="">
              <QuoteCardAround quote={quote} directory={directory}>
                {/* 첨부만 보낸 답장은 인용 머리만 선 카드다(`QuoteCard`): 빈 본문을 넘기면 확정될 때 카드가 줄어든다(#8054). */}
                {/* Same body renderer as the confirmed row (goal B8 H6): an echo that
                    showed raw asterisks and then re-flowed into bold the moment its seq
                    landed would move the text under the reader's eye. */}
                {hasText && <MessageBody
                  body={pending.body}
                  directory={directory}
                  // 흐림은 실패한 행만(#4468). 정상 전송이 흐렸다가 서버 사본에서 진해지면 그것이 색 깜빡임이다.
                  muted={failed}
                  selfMemberId={pending.authorMemberId}
                  // 큰 이모지(R-9, #6768): 확정된 줄과 같은 조건이라(인용 카드가 싸면 보통 크기) 교체 때 크기가 바뀌지 않는다. 튐은 이 줄이
                  // 보낸 시각으로 스스로 허락하고, 확정된 줄은 다른 열쇠(글 id)라 다시 튀지 않는다.
                  bigEmoji={quote === null}
                  bigEmojiPopId={`pending:${pending.clientMsgId}`}
                  bigEmojiPopSelfGrantAtMs={pending.createdAtMs}
                />}
              </QuoteCardAround>
            </div>
            </BubbleLine>
            {/* 글 아래 한 줄(#6852): 글 옆에 자리가 모자란 표시가 글의 마지막 줄 아래 오른쪽 끝에 선다. 첨부만 보낸 글은 첨부 아래다. */}
            {below && hasText && !inBubble && (
              <div data-send-below="" data-testid="pending-below">
                {pendingBelow && mark}
                {failBelow && actions}
              </div>
            )}
            {/* 확정된 행과 **같은 카드**를 그린다 (ADR-0151). 바이트는 전송을 누르기
                전에 이미 보관소에 올라가 있으므로, 이 카드는 seq 를 기다리는 동안에도
                거짓이 아니다 — 내려받기 버튼조차 진짜로 동작한다. 인용을 echo 에도
                그리기로 한 것과 같은 이유이기도 하다: 여기서 안 그렸다가 seq 가
                도착하는 순간 자라면 읽는 사람 눈 아래에서 본문이 밀린다. */}
            {attachments.length > 0 && (
              <BubbleLine view={bubble} plain={!blocks} bare author={author} atMs={sentAtMs}>
              <AttachmentList
                bubble={blocks?.attachment}
                channelId={pending.channelId}
                attachments={attachments}
                senderName={name}
                muted={failed}
                themeCard={{ authorKind: author?.kind ?? null, messageType: "text", authorName: name, mine: true, exportBlocked: false }}
              />
              </BubbleLine>
            )}
            {below && !hasText && (
              <div data-send-below="" data-testid="pending-below">
                {pendingBelow && mark}
                {failBelow && actions}
              </div>
            )}
            {(mark || actions) && !(pendingBelow && failBelow) && !inBubble && (
              <span data-send-layer="beside" data-testid="pending-beside">
                {!pendingBelow && mark}
                {!failBelow && actions}
              </span>
            )}
            {waitingMenu.offered && onDiscard && (
              // 기다리는 글의 지우기(#6852): 10초가 지난 뒤 줄에 올리거나 초점이 가면 뜨는 도구. 요청이 날아가 있는 동안에는 눌리지 않는다.
              <span className="absolute right-0 top-0 hidden -translate-y-1/2 rounded-lg card-edge bg-surface-raised shadow-sm group-focus-within:flex group-hover:flex">
                <IconButton
                  size="sm"
                  label={formatMessage("timeline.send.discard")}
                  disabled={!waitingMenu.enabled}
                  data-testid="pending-waiting-discard"
                  onClick={() => onDiscard(pending.clientMsgId)}
                >
                  <X aria-hidden="true" className="size-4" />
                </IconButton>
              </span>
            )}
            {showPill && (
              // 여러 글이 실패했을 때의 가벼운 알약 한 줄(#6852 W-9). 마지막 실패 줄 아래에만 선다.
              <div data-testid="pending-resend-all-bar" className="mt-2 flex flex-wrap items-center gap-2 text-meta text-ink-muted">
                <span data-testid="pending-failed-count">
                  {formatMessage("timeline.send.failedCount", { count: failedCount })}
                </span>
                {onResendAll && resendableCount !== undefined && resendableCount >= 1 && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    data-testid="pending-resend-all"
                    aria-busy={resendingAll || undefined}
                    onClick={() => {
                      if (resendingAll) return;
                      setResendingAll(true);
                      void Promise.resolve(onResendAll()).finally(() => setResendingAll(false));
                    }}
                  >
                    {formatMessage(CONNECTION_KEYS.resendAll, { count: resendableCount })}
                  </Button>
                )}
                {onDiscardAll && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="pending-discard-all"
                    disabled={discardCount === 0}
                    onClick={() => setConfirmingDiscardAll(true)}
                  >
                    {formatMessage("timeline.send.discardAll")}
                  </Button>
                )}
                {onDiscardAll && (
                  <ConfirmDialog
                    open={confirmingDiscardAll}
                    onOpenChange={setConfirmingDiscardAll}
                    tone="destructive"
                    title={formatMessage("timeline.send.discardAllTitle", { count: discardCount })}
                    description={discardAllBody}
                    confirmLabel={formatMessage("timeline.send.discardAllConfirm", { count: discardCount })}
                    busyLabel={formatMessage("timeline.send.discardAllConfirm", { count: discardCount })}
                    cancelLabel={formatMessage("timeline.send.cancel")}
                    testId="pending-discard-all-confirm"
                    onConfirm={() => {
                      setConfirmingDiscardAll(false);
                      onDiscardAll();
                    }}
                  />
                )}
              </div>
            )}
          </div>
        </article>
      </ContextMenuTrigger>
      {menuOffered && (
        <ContextMenuContent>
          {failShown && <ContextMenuLabel data-testid="pending-menu-reason">{reason}</ContextMenuLabel>}
          {failShown && rejected && onPencil && (
            <ContextMenuItem disabled={pencilBlocked} onSelect={() => onPencil(pending.clientMsgId)}>
              {formatMessage("timeline.send.toComposer")}
            </ContextMenuItem>
          )}
          {failShown && !(rejected && onPencil) && onResend && (
            <ContextMenuItem disabled={resending} onSelect={runResend}>
              {formatMessage(CONNECTION_KEYS.resend)}
            </ContextMenuItem>
          )}
          {onDiscard && (
            <ContextMenuItem
              tone="danger"
              data-testid="pending-menu-discard"
              disabled={blockedElsewhere || (!failShown && !waitingMenu.enabled)}
              aria-describedby={blockedReason === undefined ? undefined : menuBlockedId}
              onSelect={() => onDiscard(pending.clientMsgId)}
            >
              {formatMessage("timeline.send.discard")}
              {blockedReason !== undefined && (
                <span id={menuBlockedId} hidden>
                  {blockedReason}
                </span>
              )}
            </ContextMenuItem>
          )}
        </ContextMenuContent>
      )}
    </ContextMenu>
  );
}

import { WordDraftContext } from "../moderation/wordDrafts";
import { blockedWords } from "@momo/core/features/moderation/wordFilter";
import { WordNotice } from "@/features/moderation/WordNotice";
import { ComposerTextArea } from "@/features/chat/ComposerTextArea";
import { useArrivalGuard } from "@/features/common/arrivalGuard";
import { decideHostedAgentSeat } from "@momo/core/features/hostedAgents/api";
import { seatWords, type HostedSeatInboxRow } from "@momo/core/features/inbox/serverInbox";
import { projectQueryKeys } from "@momo/core/features/projects/api";
import { ButtonRow } from "@/design/ui/button-row";
import { currentAccountKey } from "@/app/queryClient";
import { actorToken } from "@momo/core/features/inbox/model";
import { Fragment, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Check } from "lucide-react";
import {
  fetchMessages,
  fetchThreadReplies,
  sendMessage,
  uuidEq,
  type Message,
} from "@momo/core/lib/api";
import {
  contextWindow,
  type MailboxEntry,
} from "@momo/core/features/inbox/mailbox";
import { mailboxRecipient } from "@momo/core/features/inbox/source";
import { attachmentPreviewLine } from "@momo/core/features/attachments/model";
import { isComposingEvent } from "@momo/core/features/chat/composerKeys";
import { hasRenderableBody } from "@momo/core/features/timeline/bodySlot";
import { replyFailureKey } from "@momo/core/features/timeline/actionCopy";
import { Button } from "@/design/ui/button";
import { cn } from "@/design/lib/cn";
import { useSession } from "@/app/session";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useApprovalBlockedLine } from "@/features/common/blockedLines";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { LoadFailureBox } from "@/features/common/LoadFailureBox";
import { loadCauseOf } from "@/features/common/loadFailure";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import { Avatar } from "@/features/timeline/MessageRow";
import { MessageBody } from "@/features/timeline/MessageBody";
import { SystemLine } from "@/features/timeline/SystemLine";
import { isSystemLineMessage } from "@/features/timeline/systemLineRows";
import { ThreadComposer } from "@/features/timeline/ThreadComposer";
import { LockedDock } from "@/features/chat/LazyLockedDock";
import { RoomDoorContext, useRoomDoor, useRoomDoorState } from "@/features/chat/roomDoor";
import {
  memberFor,
  useChannels,
  type Directory,
} from "@/features/workspace/useWorkspace";
import { actorNamesIn } from "./actorNames";
import { inboxTargetPath, watchForMessage } from "./anchor";
import { useSettledApproval } from "@/features/timeline/settledApprovals";
import { InboxApprovalActions } from "./InboxApprovalActions";
import {
  approvalRowControl,
  awaitedApprovalId,
  settledStatusLine,
} from "./approvalsPanel";
import type { DecisionOutcome } from "@momo/core/features/timeline/approvalDecision";
import { BlockedReason } from "@/features/common/BlockedReason";
import { foldHiddenRuns, type HiddenRun } from "@momo/core/features/moderation/hiddenRuns";
import { useHiddenVerdict, useReveal, type Reveal } from "@/features/moderation/hiddenContext";
import { HiddenNameMark, HiddenRow, HideAgain } from "@/features/moderation/hiddenParts";

// =============================================================================
// 인박스 오른쪽 패널 (#3663): 목록에서 고른 항목의 **맥락**.
//
//   DM       그 대화의 최근 메시지 + 답장 입력
//   멘션     나를 부른 메시지와 그 앞뒤 + 답장 입력(그 메시지를 인용 답장)
//   답글     내 글에 답·인용한 메시지와 그 앞뒤, 인용된 내 글 + 답장 입력
//   스레드   내 글과 그 스레드의 답글 + 스레드 답장(`ThreadComposer`)
//   처리할 일 무엇을 허락해 달라는지 + 결정 버튼(타임라인 카드와 같은 컨트롤)
//
// 채널 전체(`ChatShell`)를 끼우지 않는다. 그 셸은 라우트·읽음 동결·가상 스크롤을
// 쥐고 있어서 패널 안에서는 두 번째 셸이 된다. 여기는 맥락을 읽고 바로 답하는 데
// 필요한 만큼만이고, 더 보려면 「대화에서 보기」로 같은 메시지에 착지한다.
// =============================================================================

const CONTEXT_PAGE = 20;

/** 착지한 줄이 물드는 시간. 머무는 표식이 아니라 「여기예요」 한 번의 신호다. */
const FLASH_MS = 1_600;

/** 멘션·답글은 그 메시지를 인용해 답한다(ADR-0148): 어느 말에 대한 답인지 남는다. */
function quotesTarget(entry: MailboxEntry): boolean {
  return entry.kind === "mention" || entry.kind === "reply";
}

function timeText(ms: number): string {
  return new Intl.DateTimeFormat("ko-KR", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(ms);
}

function ContextRow({
  message,
  hidden,
  reveal,
  directory,
  selfMemberId,
  highlighted,
  isTarget,
  targetRef,
}: {
  message: Message;
  /** 신고한 글을 이 패널에서 펼쳤다(ADR-0241 D5). */
  hidden: HiddenRun | undefined;
  reveal: Reveal;
  directory: Directory;
  selfMemberId: string;
  highlighted: boolean;
  /** 이 항목이 가리키는 메시지. 패널이 열릴 때 여기로 스크롤한다. */
  isTarget: boolean;
  targetRef: React.MutableRefObject<HTMLLIElement | null>;
}) {
  const formatMessage = useFormatMessage();
  // 목록 줄과 같은 해석(`actorNamesIn` · `actorToken`, #7511): 에이전트도 표시 이름으로 맞춘다.
  const actor = actorNamesIn(formatMessage, directory, message.authorMemberId);
  const member = memberFor(directory, message.authorMemberId);
  const name = actorToken(actor);
  const isAgent = actor.isAgent;
  const body =
    message.state === "deleted" ? formatMessage("inbox.preview.deleted") : (message.body ?? "");
  // 글 없이 사진·파일만 보낸 메시지(#4294)는 이 줄이 빈 칸이 아니라 개수로 말한다. 본문이 있으면
  // 본문이 이기고, 지워진 줄은 첨부가 남아 있어도 위의 삭제 문장이 이긴다.
  const attachmentLine =
    message.state === "deleted" || hasRenderableBody(message.body)
      ? null
      : attachmentPreviewLine((key, values) => formatMessage(key, values as never), message.attachments);
  return (
    <li
      ref={isTarget ? targetRef : undefined}
      data-testid="inbox-context-row"
      data-target={isTarget ? "true" : undefined}
      aria-current={isTarget ? "true" : undefined}
      data-highlighted={highlighted ? "true" : undefined}
      className={cn(
        "flex gap-3 rounded-md px-3 py-2",
        highlighted && "landed-surface",
        hidden && reveal.isFresh(message.id) && "hidden-clear"
      )}
    >
      <span className="shrink-0 pt-px">
        <Avatar member={member} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex items-baseline gap-2">
          <span
            className={cn(
              "text-body font-semibold",
              isAgent ? "text-agent" : "text-ink"
            )}
          >
            {name}
          </span>
          {hidden && <HiddenNameMark mark={hidden.mark} />}
          <span className="text-timestamp text-ink-muted" data-numeric>
            {timeText(message.createdAtMs)}
          </span>
          {hidden?.last && <HideAgain run={hidden} reveal={reveal} />}
        </span>
        <span
          className={cn(
            "text-body",
            message.state === "deleted" || attachmentLine !== null
              ? "text-ink-muted"
              : "text-ink"
          )}
        >
          {attachmentLine !== null ? (
            <span data-testid="inbox-context-attachments">{attachmentLine}</span>
          ) : (
            <MessageBody
              body={body}
              directory={directory}
              selfMemberId={selfMemberId}
              foldKey={message.id}
            />
          )}
        </span>
      </span>
    </li>
  );
}

// 방에 알리는 실행 중단 줄(#5128, 타임라인 #5079의 짝)은 누가 한 말이 아니다. 줄의 작성자는 멈춘 사람이라 행(아바타·이름·시각·본문)으로
// 그리면 그 사람이 쓴 글처럼 붙는다. 그래서 이 창에서도 타임라인과 같은 `SystemLine` 으로 가운데의 조용한 줄이 된다. 판정은 코어
// `isSystemLine` 하나다(#8126: 에이전트가 들어오고 나간 줄도 같다. 줄로 그릴 본문이 없으면 일반 행으로 남는다).
//
// 항목 메시지의 신원(스크롤 기준 `targetRef`·`aria-current`·착지 면)은 `ContextRow` 만 든다. 줄은 그 신원을 달지 않는다.
//   - 줄은 항목이 될 길이 없다. 서버 투영은 `text`·`artifact` 만 항목으로 삼고(migration 126), `dmEntry` 는 대화형(`text`) 메시지만
//     대표로 고르고, 줄은 `root_id` 없이 쓰여 스레드 답글 목록에도 들지 않는다. 줄은 항목 행 옆에 설 뿐이다.
//   - 그래도 항목이 줄을 가리키면(투영이 바뀐 미래) 줄은 눌리거나 답할 곳이 없는 글줄이라 「현재」 표식·착지 면을 얹지 않는다. 패널은
//     대상을 못 찾은 때와 같은 길로 대화 끝으로 간다. 시험이 이 선택을 못 박는다.
// 초점 정거장도 아니다: 칸 안에 단추·링크·`tabindex` 가 없다. `data-testid` 도 글쓴이가 있는 행(`inbox-context-row`)과 달라서, 행을 세는
// 쪽(시험·캡처)이 줄을 행으로 세지 않는다. 이 창은 행을 이어 붙이지 않아(모든 행이 이름 머리를 든다) 타임라인의 묶음 규칙
// (`startGroupAfterSystemLine`)은 필요 없다.
function ContextSystemLine({ message, directory }: { message: Message; directory: Directory }) {
  return (
    <li data-testid="inbox-context-system-line">
      <SystemLine message={message} directory={directory} />
    </li>
  );
}

function useContextMessages(entry: MailboxEntry) {
  const { workspaceId } = useSession();
  return useQuery({
    queryKey: ["inbox-context", workspaceId, entry.key, entry.seq ?? 0],
    enabled: entry.kind !== "task",
    // 열어 둔 대화에 새 답이 오면 순번이 바뀌어 다시 읽는다. 그동안 보던 글을 뼈대로 바꾸지 않는다(패널은 줄마다 새로 서므로 다른 줄의 글일 수 없다).
    placeholderData: entry.talk ? (shown) => shown : undefined,
    queryFn: async (): Promise<Message[]> => {
      if (entry.kind === "thread" && entry.rootId !== undefined) {
        const page = await fetchThreadReplies(
          workspaceId,
          entry.channelId,
          entry.rootId,
          undefined,
          CONTEXT_PAGE
        );
        return page.messages;
      }
      // 멘션은 그 메시지가 목록에 들어오도록 `before`를 seq 뒤로 조금 민다.
      const page = await fetchMessages(workspaceId, entry.channelId, {
        limit: CONTEXT_PAGE,
        ...(quotesTarget(entry) && entry.seq !== undefined
          ? { before: entry.seq + 3 }
          : {}),
      });
      return page.messages;
    },
  });
}

function ReplyBox({
  entry,
  directory,
  onSent,
}: {
  entry: MailboxEntry;
  directory: Directory;
  onSent: () => void;
}) {
  const { workspaceId } = useSession();
  const formatMessage = useFormatMessage();
  const drafts = useContext(WordDraftContext);
  const key = `inbox:${entry.key}`;
  const [draft, setDraft] = useState(() => drafts?.get(key)?.text ?? "");
  const [words, setWords] = useState(() => drafts?.get(key)?.words);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const body = draft.trim();
  const door = useRoomDoor();

  const send = useCallback(async () => {
    if (body.length === 0 || sending) return;
    setSending(true);
    setError(null);
    try {
      await sendMessage(
        workspaceId,
        entry.channelId,
        crypto.randomUUID(),
        body,
        // 멘션은 그 메시지를 인용해 답한다(ADR-0148): 어느 말에 대한 답인지 남는다.
        quotesTarget(entry) && entry.messageId !== undefined
          ? { replyToId: entry.messageId }
          : undefined
      );
      drafts?.delete(key);
      setDraft("");
      onSent();
    } catch (err) {
      const hits = blockedWords(err);
      if (hits) {
        drafts?.set(key, {text: draft, words: hits});
        setWords(hits);
      }
      else setError(formatMessage(replyFailureKey(err)));
    } finally {
      setSending(false);
    }
  }, [body, sending, workspaceId, entry, onSent, formatMessage, drafts, draft, key]);

  // 새 말을 할 수 없는 1:1이다(ADR-0241 D6). 거절된 답장은 칸에 그대로 있었으므로 「보내지 못한 글」로 남는다.
  if (door.locked) return <LockedDock surface="thread-composer" directory={directory} blockedPeerId={door.blockedPeerId} releasing={door.releasing} unsent={draft} />;

  return (
    <div className={cn("flex flex-col gap-2 border-t border-line px-4 py-3", door.waiting && "opacity-0")}>
      {error && (
        <InlineBanner message={error} tone="error" testId="inbox-reply-error" />
      )}
      <WordNotice words={words} />
      <div className="flex items-end gap-2">
        <ComposerTextArea words={words} readOnly={sending}
          value={draft}
          onChange={(event) => {
            if (drafts?.has(key)) drafts.set(key, {text: event.target.value});
            setWords(undefined);
            setDraft(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey) return;
            if (isComposingEvent(event.nativeEvent)) return;
            event.preventDefault();
            void send();
          }}
          rows={2}
          aria-label={formatMessage(
            quotesTarget(entry) ? "inbox.reply.quoteLabel" : "inbox.reply.inputLabel"
          )}
          placeholder={
            quotesTarget(entry)
              ? formatMessage("inbox.reply.quotePlaceholder")
              : formatMessage("inbox.reply.channelPlaceholder", { channel: mailboxRecipient(entry) })
          }
          data-testid="inbox-reply-input"
          className="block w-full min-h-control max-h-scroll-box resize-none rounded-lg border border-line bg-surface px-3 py-2 text-body text-ink placeholder:text-ink-muted focus-visible:focus-ring"
        />
        <Button
          size="sm"
          onClick={() => void send()}
          disabled={body.length === 0 || sending}
          data-testid="inbox-reply-send"
        >
          {formatMessage("inbox.reply.send")}
        </Button>
      </div>
    </div>
  );
}

type SeatNote = (note: { tone: "neutral" | "error"; text: string }) => boolean;

export function SeatDecision({ row, blocked, onResult }: { row: HostedSeatInboxRow; blocked: boolean; onResult: SeatNote }) {
  const { workspaceId, session } = useSession();
  const client = useQueryClient();
  const t = useFormatMessage();
  const account = currentAccountKey();
  const mutationKey = ["seat-decision", account, workspaceId, session.member.id, row.seatRequestId];
  const sending = useIsMutating({ mutationKey }) > 0;
  const decision = useMutation({
    mutationKey, retry: false, networkMode: "always",
    mutationFn: (approve: boolean) => decideHostedAgentSeat(workspaceId, row, approve),
    onSuccess: async key => {
      if (currentAccountKey() !== account) return;
      const recorded = key === "hostedAgents.entry.statusApproved" || key === "hostedAgents.entry.statusDeclined";
      if (!onResult({ tone: recorded ? "neutral" : "error", text: t(key) })) return;
      await Promise.all([
        client.invalidateQueries({ queryKey: projectQueryKeys.confirmations(workspaceId) }),
        client.invalidateQueries({ queryKey: ["inbox", workspaceId] }),
      ]);
    },
  });
  const words = seatWords(row, t);
  const fields = [
    [t("hostedAgents.entry.agentLabel"), `${words.agent} · ${t("hostedAgents.entry.owner", { owner: words.owner })}`],
    [t("hostedAgents.entry.scope"), words.read, "seat-scope"],
    ...(words.callers ? [[t("hostedAgents.entry.callers"), words.callers]] : []),
  ];
  return (
    <div role="group" aria-label={words.request} className="flex flex-wrap items-center justify-end gap-3 rounded-xl border border-line bg-surface px-3 py-3" data-testid="seat-decision">
      <div className="min-w-0 w-full break-words">
        <p className="text-body font-semibold">{words.asks}</p>
        <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-lg bg-muted-soft p-2 text-label">
          {fields.map(([label, value, id]) => (
            <Fragment key={label}>
              <dt className="text-ink-muted">{label}</dt>
              <dd id={id} className="min-w-0">{value}</dd>
            </Fragment>
          ))}
        </dl>
        {words.risk && <p className="pt-1 text-meta text-warn">{words.risk}</p>}
      </div>
      <ButtonRow as="span" className="decision-pills flex-wrap">
        {[false, true].map(approve => {
          const disabled = blocked || sending || (approve && !row.read);
          const busy = sending && decision.variables === approve;
          return (
            <Button key={String(approve)} size="sm" variant={approve && (!disabled || busy) ? "default" : "secondary"}
              className={cn("tap-target", disabled && !busy && "text-ink-muted")}
              busy={busy} data-decision={approve ? "approve" : "reject"}
              data-testid={approve ? "seat-approve" : "seat-reject"}
              aria-disabled={disabled} aria-describedby={approve && !row.read ? "seat-scope" : undefined}
              onKeyDown={event => { if (event.repeat) event.preventDefault(); }}
              onClick={() => {
                if (disabled || client.isMutating({ mutationKey }) || currentAccountKey() !== account) return;
                decision.mutate(approve);
              }}>
              {busy ? t("timeline.approval.sending") : t(approve ? "timeline.approval.approve" : "timeline.approval.reject")}
            </Button>
          );
        })}
      </ButtonRow>
    </div>
  );
}

export function InboxDetail({
  entry,
  directory,
  offline,
  onBack,
  onToggleRead,
  onDecided,
  seat,
  seatUnavailable,
  onSeatResult,
  readBusy,
}: {
  entry: MailboxEntry;
  directory: Directory;
  offline: boolean;
  /** 좁은 화면에서 목록으로 돌아간다. 넓은 화면에서는 주지 않는다. */
  onBack?: () => void;
  onToggleRead: (entry: MailboxEntry) => void;
  /** 결정 응답이 닿았다. `approvalId`는 이 패널이 결정한 승인이다(라우트의 안내가 어느 승인의 것인지 안다, #5174 L5). */
  onDecided: (outcome: DecisionOutcome, approvalId: string) => void;
  seat?: HostedSeatInboxRow;
  seatUnavailable?: boolean;
  onSeatResult?: SeatNote;
  readBusy: boolean;
}) {
  const { session, workspaceId } = useSession();
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  const channelsQuery = useChannels(workspaceId);
  const context = useContextMessages(entry);
  const verdictOf = useHiddenVerdict();
  const reveal = useReveal(entry.key);
  const channels = useMemo(
    () => [...channelsQuery.groups.channels, ...channelsQuery.groups.dms],
    [channelsQuery.groups]
  );

  const channel = channels.find((one) => uuidEq(one.id, entry.channelId));
  const door = useRoomDoorState(entry.kind === "task" ? null : channel, directory, entry.seq ?? null);

  // 패널은 항목 메시지를 중심으로 연다(#3694): 멘션·답글은 앞 몇 개·뒤 몇 개만,
  // DM·스레드는 받은 대화 전체를 보이되 항목 메시지(없으면 끝)로 스크롤한다.
  const view = useMemo(() => {
    const sorted = (context.data ?? [])
      .filter((m) => m.type === "text" || m.type === "system")
      .sort((a, b) => a.seq - b.seq);
    return contextWindow(
      sorted,
      entry.kind === "thread"
        ? { seq: entry.seq }
        : { messageId: entry.messageId, seq: entry.seq },
      { window: quotesTarget(entry) }
    );
  }, [context.data, entry]);
  const messages = view.rows;
  const targetId =
    view.targetIndex >= 0 ? messages[view.targetIndex]?.id : undefined;

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const targetRef = useRef<HTMLLIElement | null>(null);
  const [flashKey, setFlashKey] = useState<string | null>(null);
  const landedFor = useRef<string | null>(null);

  // 항목이 바뀌면 그 메시지로 스크롤하고 잠깐 물들인다. 같은 항목의 새로고침(답장 뒤
  // 재조회)은 다시 튀지 않는다: 항목 키 + 목표 id가 같으면 한 번만.
  useEffect(() => {
    if (context.isLoading) return;
    const box = scrollRef.current;
    const landing = `${entry.key}|${targetId ?? "end"}`;
    if (!box || landedFor.current === landing) return;
    const row = targetRef.current;
    if (row && targetId !== undefined) {
      box.scrollTop = Math.max(
        0,
        row.offsetTop - (box.clientHeight - row.clientHeight) / 2
      );
      // DM의 마지막 말은 늘 그 자리이므로 물들이지 않는다. 멘션·답글·스레드만.
      if (entry.kind !== "dm") setFlashKey(landing);
    } else {
      box.scrollTop = box.scrollHeight;
    }
    landedFor.current = landing;
  }, [context.isLoading, entry.key, entry.kind, targetId, messages.length]);

  useEffect(() => {
    if (flashKey === null) return;
    const timer = window.setTimeout(() => setFlashKey(null), FLASH_MS);
    return () => window.clearTimeout(timer);
  }, [flashKey]);

  const refresh = useCallback(() => {
    void client.invalidateQueries({
      queryKey: ["inbox-context", workspaceId, entry.key],
    });
  }, [client, workspaceId, entry.key]);

  // 이 클라이언트가 이미 결정한 승인(#5092): 결정이 닿은 뒤 원장이 다시 답하기 전에도(재조회가 오는 동안,
  // 또는 오프라인·실패로 답이 오지 않는 동안) 패널은 고른 줄의 스냅샷으로 같은 `approvalId`를 들고 있다.
  // 영수증이 있으면 컨트롤 대신 결정 결과가 서고, 이미 결정된 건에 두 번째 결정이 나가지 못한다.
  // 원장이 답한 뒤에는 `InboxRoute`가 이 승인을 선택에서 놓아 패널 자체가 닫힌다(#5116).
  const settledReceipt = useSettledApproval(entry.task?.approvalId);
  const settledLine =
    settledReceipt === null ? null : settledStatusLine(settledReceipt.status, formatMessage);
  // 막았을 때 결정 단추 자리의 한 줄: 막은 원인(기기 오프라인 · 서버에 닿지 못함)을 말한다(#5239). 타임라인 카드와 같은 문장이다.
  const blockedLine = useApprovalBlockedLine();
  const control =
    entry.task === undefined
      ? null
      : entry.hidden
        ? null // 무엇을 허락하는지 가려진 채로는 결정하지 않는다. 「대화에서 보기」로 가서 펼친 다음에 한다.
        : approvalRowControl(entry.task, {
          offline,
          settled: settledLine !== null,
        });
  // 승인·거부가 받은함에서 서는가(`decide`), 아니면 결정은 내 몫인데 단추는 서지 않고 그 대화의 카드를 열어서 결정하는가(`open`, #5462).
  // 열기를 `kind === "open"`으로 묻지 않는 것은 직접 문구 장부(`direct-copy`)가 영어 낱말 리터럴도 한 줄로 세어 이 파일의 수가 늘기 때문이다.
  // id를 싣는 컨트롤은 `decide`와 `open`뿐이라(`awaitedApprovalId`) 「id가 있는데 `decide`가 아님」이 곧 열기다.
  const decideHere = control?.kind === "decide";
  const opensOnCard =
    control !== null && !decideHere && awaitedApprovalId(control) !== null;

  // 결정이 닿으면 눌린 컨트롤은 이 렌더에서 결과 줄로 바뀌며 사라진다. 초점이 body로
  // 떨어지지 않게 패널이 받는다(`AgentCard`가 같은 순간에 카드로 받는 것과 같다). 결과는
  // 위의 `inbox-decision-note`(role=status)가 한 번 읽어 주므로 초점은 결과 줄이 아니라
  // 패널 자신에게 놓는다: 같은 문장이 라이브 리전과 초점으로 두 번 들리지 않는다.
  const panelRef = useRef<HTMLElement | null>(null);
  const { onPointerDownCapture, onClickCapture } = useArrivalGuard();

  const agentCall = entry.hidden ? undefined : entry.task?.agentCall;
  const decision = decideHere && entry.task && (
    <InboxApprovalActions
      approvalId={control.approvalId}
      onSettled={(outcome) => {
        panelRef.current?.focus();
        onDecided(outcome, control.approvalId);
      }}
      execution={entry.task.execution}
      {...(agentCall === undefined ? {} : { lead: "", className: "decision-pills p-0", decisionLabel: agentCall.question })}
    />
  );

  // 「대화에서 보기」와 「열기」는 같은 자리로 간다. 카드로 직접 가는 것은 처리할 일뿐이고, 멘션·답글의 착지는 seq 그대로다.
  const targetPath = inboxTargetPath(
    entry.kind === "task" ? entry : { channelId: entry.channelId, seq: entry.seq }
  );
  const landOnTarget = () => {
    if (entry.seq !== undefined) watchForMessage(entry.seq);
  };

  return (
    <section
      ref={panelRef}
      tabIndex={-1}
      aria-label={formatMessage("inbox.detail.label")}
      data-testid="inbox-detail"
      data-kind={entry.kind}
      className="flex min-h-0 min-w-0 flex-1 flex-col focus-visible:focus-ring"
    >
      <header className="flex items-center gap-2 border-b border-line px-4 py-2">
        {onBack && (
          <Button
            size="sm"
            variant="ghost"
            onClick={onBack}
            aria-label={formatMessage("inbox.detail.back")}
            data-testid="inbox-detail-back"
          >
            <ArrowLeft className="size-4" aria-hidden="true" />
          </Button>
        )}
        <div className="flex min-w-0 flex-1 flex-col">
          {/* 결정을 기다리는 항목의 제목은 목록 · 대화와 같은 말 · 같은 색이다(#8107). */}
          <h2 className={cn("truncate text-body font-semibold", entry.kind === "task" ? "needs-reply" : "text-ink")}>
            {entry.kind === "task" ? formatMessage("timeline.ask.needsReply") : entry.typeLabel}
          </h2>
          <p className="truncate text-meta text-ink-muted">{entry.reason}</p>
        </div>
        {/* 서버 투영에는 안 읽음으로 되돌리는 길이 없다(v1): 읽은 항목에는 버튼이 없다. */}
        {entry.kind !== "task" && !(entry.itemId !== undefined && !entry.unread) && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => onToggleRead(entry)}
            disabled={readBusy || entry.seq === undefined}
            data-testid="inbox-toggle-read"
          >
            {formatMessage(entry.unread ? "inbox.action.markRead" : "inbox.action.markUnread")}
          </Button>
        )}
        <Link
          to={targetPath}
          onClick={landOnTarget}
          data-testid="inbox-open-conversation"
          className="press inline-flex h-control-sm items-center rounded-sm px-3 text-body text-ink hover:bg-surface-hover focus-visible:focus-ring"
        >
          {formatMessage("inbox.action.openConversation")}
        </Link>
      </header>

      <div
        ref={scrollRef}
        data-testid="inbox-detail-scroll"
        className="relative min-h-0 flex-1 overflow-y-auto px-2 py-3"
      >
        {entry.kind === "task" ? (
          <div className="flex min-w-0 flex-col gap-3 break-words px-2" data-testid="inbox-task"
            onPointerDownCapture={onPointerDownCapture} onClickCapture={onClickCapture}>
            {seat && onSeatResult ? (
              <SeatDecision row={seat} blocked={offline || !!seatUnavailable} onResult={onSeatResult} />
            ) : agentCall !== undefined ? (
              // 에이전트를 부르는 요청(#8126): 누구를 어느 대화에 들이는지와 두 단추뿐이다.
              <div role="group" aria-label={agentCall.question} data-testid="inbox-agent-call" className="flex flex-wrap items-center justify-end gap-3 rounded-xl border border-line bg-surface px-3 py-3">
                <Avatar member={memberFor(directory, entry.actorMemberId)} />
                <div className="flex min-w-pane-sm flex-1 flex-col gap-1">
                  <p className="break-keep text-body font-semibold text-ink">{agentCall.question}</p>
                  <p className="break-keep text-meta text-ink-muted">{agentCall.scope}</p>
                </div>
                {decision}
              </div>
            ) : (<>
            <p className="text-body text-ink">
              <span
                className={cn(
                  "font-semibold",
                  entry.actorIsAgent ? "text-agent" : "text-ink"
                )}
              >
                {entry.actor}
              </span>{" "}
              {entry.preview}
            </p>
            <p className="text-meta text-ink-muted">
              {entry.channelLabel}
              {entry.timeLabel ? ` · ${entry.timeLabel}` : ""}
            </p>
            {entry.task?.detail && (
              <p className="text-body text-ink-muted">{entry.task.detail}</p>
            )}
            {entry.task?.note && (
              <p className="text-meta text-warn" data-testid="inbox-task-note">
                {entry.task.note}
              </p>
            )}
            {entry.task?.managedBy && (
              <p className="text-meta text-ink-muted">
                {formatMessage("inbox.task.managedBy", { name: entry.task.managedBy })}
              </p>
            )}
            {decision}
            </>)}
            {opensOnCard && (
              // 이 승인은 받은함에서 결정하지 않는다(계획 카드·세트 카드 등, `approvalOpensOnCard`): 승인·거부 대신 그 대화의 그 카드로 가는 길 하나.
              <div className="flex items-center justify-end px-3 py-2 pb-2">
                <Button asChild size="sm">
                  <Link
                    to={targetPath}
                    onClick={landOnTarget}
                    data-testid="inbox-approval-open"
                  >
                    {formatMessage("inbox.approval.open")}
                  </Link>
                </Button>
              </div>
            )}
            {settledLine !== null && (
              <p className="text-body text-ink" data-testid="inbox-approval-settled">
                <Check
                  className="mr-2 inline size-4 align-text-bottom"
                  aria-hidden="true"
                />
                {settledLine}
              </p>
            )}
            {control?.kind === "offline" && (
              <p
                className="text-meta text-ink-muted break-keep"
                data-testid="inbox-approval-offline"
              >
                {blockedLine}
              </p>
            )}
          </div>
        ) : (
          <>
            {entry.kind === "reply" && entry.quotedPreview && (
              <div
                className="mx-2 mb-2 rounded-md border border-line px-3 py-2"
                data-testid="inbox-quoted"
              >
                <p className="text-meta text-ink-muted">{formatMessage("inbox.detail.myPost")}</p>
                <p
                  className={cn(
                    "text-body",
                    entry.quotedDeleted ? "text-ink-muted" : "text-ink"
                  )}
                >
                  {entry.quotedPreview}
                </p>
              </div>
            )}
            {entry.kind === "thread" && entry.rootPreview && (
              <div
                className="mx-2 mb-2 rounded-md border border-line px-3 py-2"
                data-testid="inbox-thread-root"
              >
                <p className="text-meta text-ink-muted">{formatMessage("inbox.detail.myPost")}</p>
                <p className="text-body text-ink">{entry.rootPreview}</p>
              </div>
            )}
            <Skeleton ready={!context.isLoading} rows={3} className="p-2">
              {context.isError ? (
                <LoadFailureBox
                  titleKey={CONNECTION_KEYS.loadConversationTitle}
                  cause={loadCauseOf(context.error)}
                  onRetry={() => void context.refetch()}
                  testId="inbox-context-error"
                />
              ) : messages.length === 0 ? (
                <p className="px-3 text-body text-ink-muted">
                  {formatMessage("inbox.detail.noMessages")}
                </p>
              ) : (
                <ul className="flex flex-col" data-testid="inbox-context">
                  {foldHiddenRuns(messages.map((message) => ({ message })), ({ message }) => message, verdictOf, reveal.isOpen).map(({ message, hidden }) => {
                    const closed = hidden ? !hidden.open : verdictOf(message.id, message) !== null;
                    // 항목 메시지가 겹친 글 속에 있으면 대신 서 있는 줄이 그 자리다.
                    const isTarget = message.id === targetId || (closed && targetId !== undefined && hidden?.ids.includes(targetId) === true);
                    return closed ? (
                      <li key={message.id} ref={isTarget ? targetRef : undefined} data-target={isTarget ? "true" : undefined} aria-current={isTarget ? "true" : undefined}>
                        <HiddenRow message={message} run={hidden} reveal={reveal} />
                      </li>
                    ) : isSystemLineMessage(message) ? (
                      <ContextSystemLine key={message.id} message={message} directory={directory} />
                    ) : (
                      <ContextRow
                        key={message.id}
                        hidden={hidden}
                        reveal={reveal}
                        message={message}
                        directory={directory}
                        selfMemberId={session.member.id}
                        isTarget={isTarget}
                        targetRef={targetRef}
                        highlighted={
                          isTarget && flashKey === `${entry.key}|${targetId}`
                        }
                      />
                    );
                  })}
                </ul>
              )}
            </Skeleton>
          </>
        )}
      </div>

      <RoomDoorContext.Provider value={door}>
      {entry.kind === "thread" && entry.rootId !== undefined ? (
        <div className="border-t border-line px-4 py-3">
          <ThreadComposer
            workspaceId={workspaceId}
            channelId={entry.channelId}
            rootId={entry.rootId}
            directory={directory}
            channels={channels}
            onSent={refresh}
          />
        </div>
      ) : entry.kind === "task" ? null : offline ? (
        <p
          className="border-t border-line px-4 py-3 text-meta text-ink-muted"
          data-testid="inbox-reply-offline"
        >
          <BlockedReason frame="inboxReply" />
        </p>
      ) : (
        <ReplyBox key={entry.key} entry={entry} directory={directory} onSent={refresh} />
      )}
      </RoomDoorContext.Provider>
    </section>
  );
}

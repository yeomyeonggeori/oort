import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { Link } from "react-router-dom";
import type { Channel, ReadState, RosterMember } from "@momo/core/lib/api";
import type { AgentWorkingSignal } from "@momo/core/features/agents/workingSignal";
import { runReportDurationText } from "@momo/core/features/agents/workReport";
import { isExpressionName, tokenizeExpressions } from "@momo/core/features/expressions/message";
import { conversationLineText, type ConversationLine } from "@momo/core/features/sidebar/latest";
import { Popover, PopoverAnchor, PopoverContent } from "@/design/ui/popover";
import { useEscapeLayer } from "@/design/ui/escapeLayer";
import { RespondingDots } from "@/features/agents/RespondingIndicator";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { useExpressions } from "@/features/expressions/context";
import { useHiddenVerdict } from "@/features/moderation/hiddenContext";
import { requestNotificationTarget } from "@/features/notifications/requestNotificationTarget";
import { memberFor, type Directory } from "@/features/workspace/useWorkspace";
import { useLocaleService } from "@/i18n/useLocaleService";
import { AttentionPill } from "./AttentionBadge";
import { useLatestLines, type LatestLine } from "./latestLineStore";
import { badgeFor, quietBadge, type BadgeSpec } from "./sidebarBadge";

// =============================================================================
// 채널 줄에 마우스를 올리면 뜨는 작은 카드 (#4276, 확정 시안 4장 A 「두 줄만」): 일하는 에이전트 하나, 마지막 글 하나.
//
// - **조용하면 뜨지 않는다.** 일하는 에이전트도, 안 읽은 글 가운데 아는 것도 없으면 카드가 없다.
// - **올릴 때 서버에 묻지 않는다.** 사이드바가 이미 든 것(턴 신호 · 읽음 투영)과 방마다의 마지막 글(`latestLineStore`: 켤 때 한 번 + 실시간)뿐이다.
// - **누르는 자리를 가리지 않는다.** 줄의 오른쪽에만 선다. 오른쪽에 자리가 없으면 뜨지 않는다.
// - 사람이 지금 무엇을 하는지는 말하지 않는다(ADR-0202 D5). 「작업 중」은 에이전트의 것이다.
//
// 줄마다 귀를 달지 않고 목록 하나가 듣는다. 호버는 네이티브 이벤트다: 우클릭 메뉴(포털)는 DOM 으로는 줄 밖이다(`SidebarRow` 의 X 와 같은 까닭).
// =============================================================================

/** 지나가는 포인터를 거른다. 한 번 떴으면 옮겨 간 줄에는 바로 선다. */
const OPEN_MS = 350;
/** 줄에서 카드로 건너가는 틈. */
const CLOSE_MS = 180;
/** 카드 폭(`channel-activity-card`)과 줄에서 떨어진 틈 · 창 끝 여백. */
const ROOM_PX = 292 + 16;

const ROW_SELECTOR = "a[data-sidebar-row][data-channel-id]";
const rowOf = (target: EventTarget | null): HTMLElement | null =>
  target instanceof Element ? target.closest<HTMLElement>(ROW_SELECTOR) : null;

export interface ChannelActivityInput {
  channel: Channel;
  /** 이 방의 열린 턴. 레일이 끊겼으면 비어 온다: 멈춘 신호를 「작업 중」이라고 하지 않는다. */
  turns: readonly AgentWorkingSignal[];
  counts: { unreadCount: number; mentionCount: number };
  readState: ReadState | null;
}

interface Activity {
  channelId: string;
  worker: { member: RosterMember; startedAtMs?: number } | null;
  news: { messageId: string; face: RosterMember | null; name: string | null; text: string; badge: BadgeSpec | null } | null;
}

const expressionOnly = (text: string) =>
  text.split(/\s+/).every((word) => word.length > 2 && word.startsWith(":") && word.endsWith(":") && isExpressionName(word.slice(1, -1)));

/** 놓친 글이 있으면 이 줄은 마지막 글이 아니다: 서버가 아는 자리까지 본 때만 믿는다. */
function knownLast(latest: LatestLine | undefined, readState: ReadState | null): ConversationLine | null {
  if (latest?.line == null) return null;
  return latest.seenSeq >= (readState?.latestReadableSeq ?? 0) ? latest.line : null;
}

export function ChannelActivityCard({
  paneRef,
  directory,
  selfMemberId,
  inputFor,
}: {
  /** 채널 줄이 사는 목록. */
  paneRef: RefObject<HTMLElement>;
  directory: Directory;
  selfMemberId: string;
  /** 이 id 의 채널 줄이 지금 아는 것. 채널이 아니면(DM) `null`. */
  inputFor: (channelId: string) => ChannelActivityInput | null;
}) {
  const locale = useLocaleService();
  const { formatMessage } = locale;
  const lines = useLatestLines();
  const verdictOf = useHiddenVerdict();
  const { cache } = useExpressions();
  const cardId = useId();
  const [row, setRow] = useState<HTMLElement | null>(null);

  const activityOf = (channelId: string): Activity | null => {
    const input = inputFor(channelId);
    if (input === null) return null;
    const working = input.turns.find((turn) => turn.state === "working" && memberFor(directory, turn.memberId) !== null);
    const worker = working === undefined ? null : memberFor(directory, working.memberId);
    const { unreadCount, mentionCount } = input.counts;
    const line = unreadCount > 0 ? knownLast(lines.get(channelId.toLowerCase()), input.readState) : null;
    const news = line === null ? null : newsOf(line);
    const badge = badgeFor({ needsMe: mentionCount, unread: unreadCount });
    if (worker === null && news === null) return null;
    return {
      channelId: input.channel.id,
      worker: worker === null ? null : { member: worker, startedAtMs: working?.startedAtMs },
      news: news === null ? null : { ...news, badge: input.channel.muted ? quietBadge(badge) : badge },
    };
  };
  function newsOf(line: ConversationLine): Omit<NonNullable<Activity["news"]>, "badge"> | null {
    const verdict = verdictOf(line.id, { authorMemberId: line.authorMemberId, type: line.type });
    // 아직 모르는 동안은 비치지 않는다. 신고한 글과 차단한 사람의 글은 이름 · 얼굴 · 글을 모두 비운다(ADR-0241 D5).
    if (verdict === "unknown") return null;
    if (verdict !== null) return { messageId: line.id, face: null, name: null, text: formatMessage("moderation.hidden.text") };
    const nameOf = (id: string) => memberFor(directory, id)?.displayName;
    const expression = formatMessage("sidebar.latest.expression");
    const text =
      line.text !== undefined
        ? expressionOnly(line.text)
          ? expression
          : // 글 사이의 이모티콘도 같은 말로 바꾼다. 그림은 여기서 받지 않는다(올릴 때 서버에 묻지 않는다). 모르는 이름은 대화와 같이 쓴 그대로다.
            tokenizeExpressions(line.text, cache.items).map((token) => (token.type === "text" ? token.text : expression)).join("")
        : (conversationLineText(formatMessage, line, { viewerId: selfMemberId, nameOf }) ??
          (line.link ? formatMessage("sidebar.latest.link") : null));
    if (text === null) return null;
    const author = memberFor(directory, line.authorMemberId);
    // 에이전트를 부른 문장은 누가 불렀는지 스스로 말한다.
    const told = line.agentCall !== undefined && line.text === undefined;
    return { messageId: line.id, face: author, name: told ? null : (author?.displayName ?? null), text };
  }

  const activityRef = useRef(activityOf);
  activityRef.current = activityOf;
  const rowId = row?.getAttribute("data-channel-id") ?? null;
  const activity = rowId === null ? null : activityOf(rowId);
  const open = row !== null && activity !== null;

  const timer = useRef(0);
  const shown = useRef(false);
  shown.current = open;
  const close = useCallback(() => {
    window.clearTimeout(timer.current);
    setRow(null);
  }, []);
  const closeSoon = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setRow(null), CLOSE_MS);
  }, []);
  const keep = useCallback(() => window.clearTimeout(timer.current), []);
  useEscapeLayer(open, close);

  useEffect(() => {
    const pane = paneRef.current;
    if (pane === null) return;
    /** 누른 줄. 포인터가 떠날 때까지 다시 뜨지 않는다. */
    let pressed: HTMLElement | null = null;
    let over: HTMLElement | null = null;
    const show = (next: HTMLElement) => {
      const id = next.getAttribute("data-channel-id");
      const room = window.innerWidth - next.getBoundingClientRect().right >= ROOM_PX;
      setRow(next.isConnected && room && id !== null && activityRef.current(id) !== null ? next : null);
    };
    const enter = (event: MouseEvent) => {
      const next = rowOf(event.target);
      if (next === over) return;
      over = next;
      if (next === null) return closeSoon();
      if (next === pressed) return;
      pressed = null;
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => show(next), shown.current ? 0 : OPEN_MS);
    };
    const leave = () => {
      over = null;
      pressed = null;
      closeSoon();
    };
    const focus = (event: FocusEvent) => {
      const next = rowOf(event.target);
      if (next === null || !next.matches(":focus-visible")) return;
      window.clearTimeout(timer.current);
      show(next);
    };
    const press = (event: Event) => {
      pressed = rowOf(event.target);
      close();
    };
    const turnOff = new AbortController();
    const { signal } = turnOff;
    pane.addEventListener("mouseover", enter, { signal });
    pane.addEventListener("mouseleave", leave, { signal });
    pane.addEventListener("focusin", focus, { signal });
    pane.addEventListener("focusout", closeSoon, { signal });
    // 누르기 · 우클릭 메뉴 · 끌기 · 굴리기는 줄의 일이다. 카드는 비켜 선다.
    for (const type of ["pointerdown", "contextmenu", "dragstart"]) pane.addEventListener(type, press, { signal });
    pane.addEventListener("scroll", close, { signal, capture: true, passive: true });
    return () => {
      turnOff.abort();
      window.clearTimeout(timer.current);
    };
  }, [paneRef, close, closeSoon]);

  // 낭독은 줄에 붙는다: 초점은 줄에 남고 카드의 두 줄이 그 설명으로 읽힌다.
  useEffect(() => {
    if (!open || row === null) return;
    row.setAttribute("aria-describedby", cardId);
    return () => row.removeAttribute("aria-describedby");
  }, [open, row, cardId]);

  const anchor = useMemo(() => ({ current: row }), [row]);
  if (!open || activity === null) return null;
  const { channelId, worker, news } = activity;
  const elapsedMs = worker?.startedAtMs === undefined ? 0 : Date.now() - worker.startedAtMs;
  return (
    <Popover open onOpenChange={(next) => !next && close()}>
      <PopoverAnchor virtualRef={anchor as RefObject<HTMLElement>} />
      <PopoverContent
        id={cardId}
        role="group"
        side="right"
        align="start"
        sideOffset={8}
        avoidCollisions
        className="channel-activity-card"
        data-testid="channel-activity-card"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onFocusOutside={(event) => event.preventDefault()}
        onMouseEnter={keep}
        onMouseLeave={closeSoon}
      >
        {worker !== null && (
          <CardRow testId="activity-worker" to={`/c/${channelId}`} onGo={close}>
            <MemberAvatar member={worker.member} size="sm" />
            <span className="min-w-0 flex-1 truncate text-agent">
              {formatMessage("sidebar.activityCard.working", { name: worker.member.displayName })}
            </span>
            <RespondingDots />
            {elapsedMs >= 60_000 && (
              <span className="shrink-0 text-meta text-ink-muted" data-numeric>
                {runReportDurationText(elapsedMs, formatMessage)}
              </span>
            )}
          </CardRow>
        )}
        {news !== null && (
          <CardRow testId="activity-news" to={requestNotificationTarget(channelId, news.messageId)} onGo={close}>
            <MemberAvatar member={news.face} size="sm" />
            <span className="min-w-0 flex-1 truncate">
              {news.name !== null && <b className="font-semibold">{news.name} </b>}
              {news.text}
            </span>
            {news.badge !== null && <AttentionPill spec={news.badge} />}
          </CardRow>
        )}
      </PopoverContent>
    </Popover>
  );
}

/** 탭 정거장이 아니다: 키보드는 줄에서 Enter 로 같은 대화에 간다. */
function CardRow({ testId, to, onGo, children }: { testId: string; to: string; onGo: () => void; children: ReactNode }) {
  return (
    <Link to={to} tabIndex={-1} className="channel-activity-row press-instant-fill hover:bg-surface-hover" data-testid={testId} onClick={onGo}>
      {children}
    </Link>
  );
}

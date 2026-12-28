import { useCallback, useRef } from "react";
import {
  AtSign,
  MessageSquare,
  MessageSquareReply,
  Reply,
  ShieldAlert,
} from "lucide-react";
import { cn } from "@/design/lib/cn";
import {
  entryAriaLabel,
  type MailboxEntry,
} from "@momo/core/features/inbox/mailbox";
import { dmRowSource, dmRowWords, type DmRowWords } from "@momo/core/features/inbox/agentTalks";
import { mailboxSourceLine } from "@momo/core/features/inbox/source";
import { uuidEq, type Channel, type RosterMember } from "@momo/core/lib/api";
import { dmFace } from "@momo/core/features/workspace/directory";
import { DmAgentTag } from "@/features/common/DmAgentTag";
import { NeedsReply } from "@/features/common/NeedsReply";
import { Avatar } from "@/features/timeline/MessageRow";
import { memberFor, type Directory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// =============================================================================
// 인박스 목록 (#3663). 메일함의 한 줄: 보낸 이 · 시각 / 출처 / 미리보기 · 안 읽음 점.
// 줄은 링크가 아니라 **선택**이다 — 누르면 오른쪽 패널이 그 맥락을 연다.
// 채널로 나가는 길은 패널의 「대화에서 보기」에 있다.
//
// 출처 한 줄(#5696, Buzz 받은함 참고): 이름 아래 둘째 줄에 「스레드 · #채널」 / 「DM · 이름」 / 「#채널」 /
// 「응답 필요」(#8107)가 같은 자리에 선다. 판정과 문장은 코어 `source.ts` 한 곳이고(폰과 같다),
// 줄은 언제나 세 줄이라 출처가 무엇이든 줄 높이가 같다. 긴 출처는 말줄임으로 접힌다(이름 줄과 따로 서서 겹치지 않는다).
// 대신 보낸 에이전트 글이면 같은 줄 끝에 「· ○○ 님 요청」이 붙는다(#7210, 코어 `inboxRequester`). 자리 · 글자 · 높이는
// 그대로이고 낱말만 붙는다 — 낭독 이름도 같은 문장을 읽는다.
//
// 초대를 받고 들어온 에이전트(#8079, 시안 A)도 같은 줄이다. 다만 선택이 아니라 **이동**이다: 누르면 패널이 열리지 않고 그 채널의
// 도착 줄로 간다. 메시지가 아니라서 `MailboxEntry`가 아니고, 시간 차례로 사이에 끼워 세운다.
//
// 에이전트가 든 대화(#8126, `entry.talk`)는 글이 아니라 대화가 한 줄이다. 이름과 얼굴은 그 대화의 것이고(사람이 있으면 그 사람 뒤에 에이전트의
// 이름표, 사이드바와 같다), 출처는 「DM」, 누가 쓴 글인지는 미리보기가 말한다. 판정은 코어 `agentTalks` 하나로 폰과 같다.
//
// 안 읽음은 색 하나로만 말하지 않는다: 점 + 굵은 보낸 이 + 스크린리더용 문장.
// ↑/↓ 이동은 목록이 갖고 Enter/클릭은 선택이다 (listbox 패턴, 포커스는 옵션에).
// =============================================================================

function KindGlyph({ kind }: { kind: MailboxEntry["kind"] }) {
  const className = "size-4";
  if (kind === "task") return <ShieldAlert className={cn(className, "text-signal-text")} />;
  if (kind === "mention") return <AtSign className={cn(className, "text-signal-text")} />;
  // 답글(내 글에 답·인용)과 스레드(내가 낀 스레드의 새 글)는 모양으로도 갈린다.
  if (kind === "reply") return <Reply className={cn(className, "text-ink-muted")} />;
  if (kind === "dm") return <MessageSquare className={cn(className, "text-ink-muted")} />;
  return <MessageSquareReply className={cn(className, "text-ink-muted")} />;
}

function Leading({
  entry,
  directory,
  face,
}: {
  entry: MailboxEntry;
  directory: Directory;
  /** 대화의 얼굴. 없으면(사람이 여럿인 대화) 마지막에 쓴 이다. */
  face: RosterMember | null;
}) {
  const member =
    face ??
    (entry.actorMemberId === undefined
      ? null
      : (memberFor(directory, entry.actorMemberId) ?? null));
  if (member === null) {
    return (
      <span
        aria-hidden="true"
        className="flex size-8 items-center justify-center rounded-full bg-surface-hover"
      >
        <KindGlyph kind={entry.kind} />
      </span>
    );
  }
  return <Avatar member={member} />;
}

/** 초대를 받고 들어온 에이전트 한 줄. 문장은 화면이 이미 지어서 준다. */
export interface ArrivalRow {
  kind: "arrival";
  key: string;
  member: RosterMember | null;
  actor: string;
  actorIsAgent: true;
  /** `#채널`. */
  sourceLine: string;
  preview: string;
  atMs: number;
  timeLabel: string;
  unread: boolean;
  unreadCount: number;
  reason?: undefined;
}

const NO_ARRIVALS: readonly ArrivalRow[] = [];
const NO_CHANNELS: readonly Channel[] = [];

/** 처리할 일 아래에서 시간 차례로 끼운다. 줄의 차례(`orderMailbox`)는 그대로 둔다. */
function withArrivals(entries: readonly MailboxEntry[], arrivals: readonly ArrivalRow[]): (MailboxEntry | ArrivalRow)[] {
  const waiting = [...arrivals].sort((a, b) => b.atMs - a.atMs);
  const rows: (MailboxEntry | ArrivalRow)[] = [];
  for (const entry of entries) {
    while (entry.kind !== "task" && waiting.length > 0 && waiting[0]!.atMs >= entry.atMs) rows.push(waiting.shift()!);
    rows.push(entry);
  }
  return [...rows, ...waiting];
}

export function MailboxList({
  entries,
  arrivals = NO_ARRIVALS,
  selectedKey,
  onSelect,
  onOpenArrival,
  directory,
  channels = NO_CHANNELS,
  selfMemberId = "",
  testId = "inbox-list",
}: {
  entries: readonly MailboxEntry[];
  arrivals?: readonly ArrivalRow[];
  selectedKey: string | null;
  onSelect: (entry: MailboxEntry) => void;
  onOpenArrival?: (key: string) => void;
  directory: Directory;
  /** 내 대화 목록과 나. 에이전트가 든 대화의 줄이 그 대화의 이름과 얼굴을 고른다. */
  channels?: readonly Channel[];
  selfMemberId?: string;
  testId?: string;
}) {
  const listRef = useRef<HTMLUListElement>(null);
  const formatMessage = useFormatMessage();

  const onKeyDown = useCallback((event: React.KeyboardEvent) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const rows = Array.from(
      listRef.current?.querySelectorAll<HTMLElement>("[data-mailbox-row]") ?? []
    );
    if (rows.length === 0) return;
    event.preventDefault();
    const index = rows.indexOf(document.activeElement as HTMLElement);
    const step = event.key === "ArrowDown" ? 1 : -1;
    rows[(Math.max(index, 0) + (index < 0 ? 0 : step) + rows.length) % rows.length]?.focus();
  }, []);

  return (
    <ul
      ref={listRef}
      onKeyDown={onKeyDown}
      data-testid={testId}
      aria-label={formatMessage("inbox.mailbox.listLabel")}
      className="flex flex-col"
    >
      {withArrivals(entries, arrivals).map((entry) => {
        const selected = entry.key === selectedKey;
        // 결정을 기다리는 줄은 출처 자리에 「응답 필요」가 선다(#8107). 낭독 이름도 같은 말이다.
        const needsReply = entry.kind !== "arrival" && entry.source.kind === "task";
        // 에이전트를 부르는 요청(#8126)은 어느 대화인지도 함께 말한다.
        const place = entry.kind === "arrival" || entry.hidden ? undefined : entry.task?.agentCall?.place;
        // 가린 글의 줄은 다른 줄처럼 출처가 어느 대화인지 말한다.
        const talkChannel = entry.kind !== "arrival" && entry.talk && !entry.hidden ? channels.find((channel) => uuidEq(channel.id, entry.channelId)) : undefined;
        const talk: DmRowWords | null =
          entry.kind !== "arrival" && talkChannel !== undefined
            ? dmRowWords({ entry, channel: talkChannel, directory, selfMemberId, formatMessage })
            : null;
        const name = talk?.title ?? entry.actor;
        const preview = talk?.preview ?? entry.preview;
        const nameIsAgent = talk === null ? entry.actorIsAgent : talk.agents.length === 0;
        const sourceLine =
          entry.kind === "arrival"
            ? entry.sourceLine
            : needsReply
              ? [formatMessage("timeline.ask.needsReply"), place].filter(Boolean).join(" · ")
              : talk !== null
                ? dmRowSource(formatMessage, entry.requester)
                : mailboxSourceLine(entry.source, formatMessage, entry.requester);
        return (
          <li key={entry.key} className="border-b border-line">
            <button
              type="button"
              data-mailbox-row=""
              data-entry-key={entry.key}
              data-testid="mailbox-row"
              data-kind={entry.kind}
              data-unread={entry.unread ? "true" : "false"}
              aria-current={selected ? "true" : undefined}
              aria-label={
                entry.kind === "arrival"
                  ? formatMessage("inbox.mailbox.ariaLabel", {
                      unread: entry.unread ? "one" : "none", count: entry.unreadCount, showKind: "no", kind: "",
                      source: sourceLine, actor: entry.actor, time: entry.timeLabel, preview: entry.preview,
                    })
                  : entryAriaLabel(formatMessage, talk === null ? entry : { ...entry, actor: talk.spoken, preview }, sourceLine)
              }
              title={entry.reason}
              onClick={() => (entry.kind === "arrival" ? onOpenArrival?.(entry.key) : onSelect(entry))}
              className={cn(
                "flex w-full items-start gap-3 px-4 py-3 text-left focus-visible:focus-ring",
                "row-wash",
                selected && "row-wash-selected"
              )}
            >
              <span className="shrink-0 pt-px">
                {entry.kind === "arrival" ? <Avatar member={entry.member} /> : <Leading entry={entry} directory={directory} face={talkChannel === undefined ? null : dmFace(talkChannel, directory, selfMemberId)} />}
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-px">
                <span className="flex items-baseline justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1">
                  <span
                    className={cn(
                      "min-w-0 truncate text-body",
                      // 읽은 항목은 목록에 남되 한 단계 물러선다(색 하나로만 말하지 않는다:
                      // 점 없음 + 굵기 + 스크린리더 문장).
                      entry.unread ? "font-semibold text-ink" : "text-ink-muted",
                      // 에이전트 색은 안 읽은 줄에만: 읽은 줄은 사람과 같이 한 단계 물러선다
                      // (에이전트임은 아바타 모양이 계속 말한다).
                      nameIsAgent && entry.unread && "text-agent"
                    )}
                  >
                    {name}
                  </span>
                  {talk !== null && <DmAgentTag channelId={talkChannel!.id} agents={talk.agents} />}
                  </span>
                  <span
                    className="shrink-0 text-timestamp text-ink-muted"
                    data-numeric
                    data-testid="mailbox-row-time"
                  >
                    {entry.timeLabel}
                  </span>
                </span>
                {needsReply ? (
                  <span className="truncate text-meta text-ink-muted" data-testid="mailbox-row-source">
                    <NeedsReply />
                    {place !== undefined && ` · ${place}`}
                  </span>
                ) : (
                  <span
                    className="truncate text-meta text-ink-muted"
                    data-testid="mailbox-row-source"
                  >
                    {sourceLine}
                  </span>
                )}
                <span className="flex items-center gap-2">
                  <span
                    className={cn(
                      "min-w-0 flex-1 truncate text-body",
                      entry.unread ? "text-ink" : "text-ink-muted"
                    )}
                  >
                    {preview}
                  </span>
                  {entry.unread && (
                    <span
                      data-testid="mailbox-unread"
                      aria-hidden="true"
                      className={cn(
                        "shrink-0 rounded-full bg-signal",
                        entry.unreadCount > 1
                          ? "sidebar-badge text-on-signal"
                          : "size-2"
                      )}
                    >
                      {entry.unreadCount > 1
                        ? entry.unreadCount > 99
                          ? "99+"
                          : entry.unreadCount
                        : null}
                    </span>
                  )}
                </span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

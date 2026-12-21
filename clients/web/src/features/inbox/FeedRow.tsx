import { useCallback, useRef, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { AtSign, Bot, ShieldAlert } from "lucide-react";
import { cn } from "@/design/lib/cn";
import { inboxTargetPath, watchForMessage } from "./anchor";
import type { FeedItem, FeedTone, OutcomeTone } from "@momo/core/features/inbox/model";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// =============================================================================
// One feed row, shared by the inbox and the activity route (R-1 §2). Flat rows
// with a separator and a hover background, never one rounded card per item
// (design-taste-web §8). The whole row is a link: clicking it lands on the
// message the row is about.
//
// The row title carries "왜 이게 왔는지" (P10). A Radix Tooltip would be the
// primitive of choice, but @radix-ui/react-tooltip is not a dependency of this
// client and P1 wave2 adds none, so this uses the native title attribute, which
// is also the pattern the sidebar turn badge already uses.
// =============================================================================

const TONE_CLASS: Record<FeedTone, string> = {
  warn: "text-warn",
  accent: "text-signal-text",
  agent: "text-agent",
  muted: "text-ink-muted",
};

const OUTCOME_CLASS: Record<OutcomeTone, string> = {
  ok: "text-ok",
  danger: "text-danger",
  warn: "text-warn",
  muted: "text-ink-muted",
};

function KindIcon({ kind, tone }: { kind: FeedItem["kind"]; tone: FeedTone }) {
  const className = cn("size-4", TONE_CLASS[tone]);
  if (kind === "approval") return <ShieldAlert className={className} />;
  if (kind === "mention") return <AtSign className={className} />;
  return <Bot className={className} />;
}

/**
 * `actions` is rendered as a SIBLING of the link, never inside it.
 *
 * The whole row is an anchor, and a button inside an anchor is not a button: the
 * browser gives the click to the link, so 승인 would navigate to the channel
 * instead of deciding anything, and the keyboard path collapses to one stop.
 * Keeping the two apart inside one `li` is what lets the row stay openable and
 * decidable at the same time (goal B5.3b D-5).
 */
export function FeedRow({
  item,
  actions,
}: {
  item: FeedItem;
  actions?: ReactNode;
}) {
  const formatMessage = useFormatMessage();
  const seqAttrs = item.seq === undefined ? {} : { "data-seq": String(item.seq) };
  const hasFooter =
    item.outcome !== null ||
    item.note !== undefined ||
    item.managedBy !== undefined;

  return (
    <li className="border-b border-line">
      <Link
        to={inboxTargetPath(item)}
        onClick={() => {
          if (item.seq !== undefined) watchForMessage(item.seq);
        }}
        title={item.reason}
        data-feed-row=""
        data-testid="feed-row"
        data-kind={item.kind}
        data-channel-id={item.channelId}
        {...seqAttrs}
        className={cn(
          // #4324: 메시지 줄과 같은 면 규칙. 구분선은 `<li>`가 진다(둥근 모서리에 선이 휘지 않게).
          "flex gap-3 py-2 mx-1 rounded-lg px-3 row-hover active:bg-surface-pressed focus-visible:focus-ring"
        )}
      >
        <span className="shrink-0 pt-1" aria-hidden="true">
          <KindIcon kind={item.kind} tone={item.tone} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex flex-wrap items-baseline gap-2">
            {/* Agent identity is this token and nothing else: same grid, same
             * type, only the --agent color differs (design-taste-web §9). */}
            <span
              className={cn(
                "text-body font-semibold",
                item.actorIsAgent ? "text-agent" : "text-ink"
              )}
            >
              {item.actor}
            </span>
            <span className="text-body text-ink">{item.predicate}</span>
            <span className="text-meta text-ink-muted">{item.channelLabel}</span>
            {item.timeLabel && (
              <span
                className="text-timestamp text-ink-muted"
                data-numeric
                data-testid="feed-row-time"
              >
                {item.timeLabel}
              </span>
            )}
          </span>
          {item.detail && (
            <span className="truncate text-body text-ink-muted">
              {item.detail}
            </span>
          )}
          {hasFooter && (
            <span className="flex flex-wrap items-center gap-2 text-meta">
              {item.outcome !== null && (
                <span
                  className={cn("font-medium", OUTCOME_CLASS[item.outcomeTone])}
                  data-testid="feed-row-outcome"
                >
                  → {item.outcome}
                </span>
              )}
              {item.note && <span className="text-warn">{item.note}</span>}
              {item.managedBy && (
                <span className="text-ink-muted">
                  {formatMessage("inbox.feed.managedBy", { name: item.managedBy })}
                </span>
              )}
            </span>
          )}
        </span>
      </Link>
      {actions}
    </li>
  );
}

/**
 * The row list with its keyboard path (R-1 §2): ↑/↓ moves between rows, Enter
 * opens the source (the row is a link, so that is native), E marks a mention
 * read by advancing the server cursor.
 */
export function FeedList({
  items,
  onMarkRead,
  renderActions,
  testId,
  listRef: externalRef,
}: {
  items: FeedItem[];
  /** Only offered for rows that carry a seq to read up to. */
  onMarkRead?: (item: FeedItem) => void;
  /** Per-row controls, rendered beside the link. Return null for plain rows. */
  renderActions?: (item: FeedItem) => ReactNode;
  testId: string;
  /**
   * 목록 자체로 캐럿을 돌려보내야 하는 호출자를 위해 (goal W-AP1 2R N-D).
   *
   * ↑/↓ 핸들러는 아래 `ul`에 걸려 있다. 결정한 행이 사라진 뒤 초점을 바깥 상자로
   * 보내면 "다음 행으로 이어진다"는 약속이 성립하지 않는다 — 키가 이 핸들러에
   * 닿지 않기 때문이다. 착지점은 핸들러를 가진 엘리먼트여야 한다.
   */
  listRef?: React.RefObject<HTMLUListElement>;
}) {
  const ownRef = useRef<HTMLUListElement>(null);
  const listRef = externalRef ?? ownRef;

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      const rows = Array.from(
        listRef.current?.querySelectorAll<HTMLElement>("[data-feed-row]") ?? []
      );
      if (rows.length === 0) return;
      const index = rows.indexOf(document.activeElement as HTMLElement);

      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const step = event.key === "ArrowDown" ? 1 : -1;
        event.preventDefault();
        rows[(Math.max(index, 0) + step + rows.length) % rows.length]?.focus();
        return;
      }
      if ((event.key === "e" || event.key === "E") && index >= 0) {
        const item = items[index];
        if (!item || !onMarkRead || item.seq === undefined) return;
        event.preventDefault();
        onMarkRead(item);
      }
    },
    [items, onMarkRead]
  );

  return (
    <ul
      ref={listRef}
      onKeyDown={onKeyDown}
      data-testid={testId}
      // 캐럿이 여기 착지할 수 있어야 ↑/↓가 바로 이어진다. -1이라 Tab 순서에는
      // 끼어들지 않는다: 이 목록의 정상적인 Tab 경로는 행 링크들이다.
      tabIndex={-1}
      className="flex flex-col focus-visible:focus-ring"
    >
      {items.map((item) => (
        <FeedRow key={item.key} item={item} actions={renderActions?.(item)} />
      ))}
    </ul>
  );
}

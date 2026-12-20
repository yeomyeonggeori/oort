import { useMemo } from "react";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { EmptyInvite, InlineBanner, Skeleton } from "@/features/common/States";
import type {
  MemoryItem,
  MemoryItemEvent,
} from "@momo/core/features/memory/model";
import { itemReadError } from "@momo/core/features/memory/browser";
import {
  CLEANUP_NOTE_KEY,
  MERGED_INTO_LINE_KEY,
  OPEN_MERGE_WINNER_KEY,
  OPEN_REPLACED_KEY,
  OPEN_REPLACEMENT_KEY,
  TIMELINE_EMPTY_DETAIL_KEY,
  TIMELINE_EMPTY_HEADLINE_KEY,
  TIMELINE_LABEL_KEY,
  TIMELINE_LEAD_KEY,
  TIMELINE_LINKS_CAPPED_KEY,
  TIMELINE_LINKS_ERROR_KEY,
  TIMELINE_LOAD_ERROR_KEY,
  TIMELINE_LOAD_MORE_KEY,
  TIMELINE_LOAD_MORE_NOTE_KEY,
  TIMELINE_NO_SUBJECT_KEY,
  TIMELINE_ORDER_NOTE_KEY,
  decisionIntervalRef,
  decisionStateLabelKey,
  deriveDecisionTimeline,
  needsEventsForLinks,
  replacedByRef,
  replacesRef,
  type DecisionState,
  type TimelineEntry,
} from "@momo/core/features/memory/timeline";
import type { MessageRef } from "@momo/core/i18n/keys";
import { useDecisionTimelineItems, useTimelineEvents } from "./useMemory";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useLocaleService } from "@/i18n/useLocaleService";

// =============================================================================
// 결정 타임라인 (ADR-0196 D12 V5, #3174).
//
// 채널·주제마다 결정을 시작 시각 순으로 세운다. 지금 유효한 것, 유효 기간이 닫힌 것(무엇이 바꿨는지),
// 다른 기억에 합쳐진 것, 오래 쓰지 않아 내려간 것을 상태로 구분한다. 「무엇이 무엇을 바꿨나」는
// 항목에 없고 옛 결정의 원장 사건에만 있어서, 닫힌·합쳐진 결정마다 이력을 읽어 링크를 만든다.
// 읽지 못한 것은 링크만 빠지고 구간과 상태는 그대로 그린다.
//
// 카드를 누르면 상세 창이 열리고, 거기서 근거 메시지 링크·정리 이력·되돌리기를 쓴다.
// =============================================================================

/** 링크를 위해 이력을 읽는 결정의 상한(닫힌·합쳐진 것 중 앞에서부터). */
const LINK_READ_CAP = 60;

const SAME_YEAR = { month: "long", day: "numeric" } as const;
const OTHER_YEAR = { year: "numeric", month: "long", day: "numeric" } as const;


const DOT_CLASS: Readonly<Record<DecisionState, string>> = {
  current: "bg-signal",
  closed: "bg-line-strong",
  merged: "bg-ink-muted",
  decayed: "bg-ink-muted",
};

export function DecisionTimeline({
  workspaceId,
  channelId,
  selectedItemId,
  channelNames,
  onOpenItem,
}: {
  workspaceId: string;
  channelId: string;
  selectedItemId: string | null;
  channelNames: ReadonlyMap<string, string>;
  onOpenItem: (itemId: string) => void;
}) {
  const formatMessage = useFormatMessage();
  const list = useDecisionTimelineItems(workspaceId, channelId, true);
  const items: MemoryItem[] = useMemo(
    () => list.data?.pages.flatMap((page) => page.items) ?? [],
    [list.data]
  );
  const linkCandidates = useMemo(
    () => items.filter((item) => needsEventsForLinks(item)),
    [items]
  );
  const linkIds = useMemo(
    () => linkCandidates.slice(0, LINK_READ_CAP).map((item) => item.id),
    [linkCandidates]
  );
  const linksCapped = linkCandidates.length > LINK_READ_CAP;
  const eventQueries = useTimelineEvents(workspaceId, linkIds);
  const eventsByItem = useMemo(() => {
    const map = new Map<string, readonly MemoryItemEvent[]>();
    eventQueries.forEach((query, index) => {
      const id = linkIds[index];
      if (id !== undefined && query.data !== undefined) map.set(id, query.data);
    });
    return map;
  }, [eventQueries, linkIds]);
  const linksFailed = eventQueries.some((query) => query.isError);
  const groups = useMemo(
    () => deriveDecisionTimeline(items, eventsByItem),
    [items, eventsByItem]
  );
  const byId = useMemo(
    () => new Map(items.map((item) => [item.id, item])),
    [items]
  );

  if (list.isPending) {
    return (
      <div data-testid="memory-timeline-loading">
        <Skeleton ready={false} rows={5} />
      </div>
    );
  }
  if (list.isError) {
    const view = itemReadError(list.error, "list");
    return (
      <InlineBanner
        tone={view.kind === "absent" ? "neutral" : "error"}
        message={formatMessage(view.kind === "absent" ? "memory.browser.absent" : TIMELINE_LOAD_ERROR_KEY)}
        {...(view.kind === "absent"
          ? {}
          : { actionLabel: formatMessage("common.action.retry"), onAction: () => void list.refetch() })}
        testId="memory-timeline-error"
      />
    );
  }

  return (
    <section
      aria-label={formatMessage(TIMELINE_LABEL_KEY)}
      className="flex flex-col gap-4 px-4 py-3"
      data-testid="memory-timeline"
    >
      <div className="flex flex-col gap-1">
        <p className="break-keep text-meta text-ink-muted">{formatMessage(TIMELINE_LEAD_KEY)}</p>
        <p
          className="break-keep text-meta text-ink-muted"
          data-testid="memory-timeline-cleanup"
        >
          {formatMessage(CLEANUP_NOTE_KEY)}
        </p>
      </div>
      {linksCapped && (
        <p className="break-keep text-meta text-ink-muted" data-testid="memory-timeline-links-capped">
          {formatMessage(TIMELINE_LINKS_CAPPED_KEY)}
        </p>
      )}
      {linksFailed && (
        <p
          className="break-keep text-meta text-ink-muted"
          data-testid="memory-timeline-links-error"
        >
          {formatMessage(TIMELINE_LINKS_ERROR_KEY)}
        </p>
      )}
      {groups.length === 0 ? (
        <EmptyInvite
          headline={formatMessage(TIMELINE_EMPTY_HEADLINE_KEY)}
          detail={formatMessage(TIMELINE_EMPTY_DETAIL_KEY)}
          testId="memory-timeline-empty"
        />
      ) : (
        <>
          <p className="text-meta text-ink-muted">{formatMessage(TIMELINE_ORDER_NOTE_KEY)}</p>
          {groups.map((group) => {
            const channelName = channelNames.get(group.channelId.toLowerCase());
            return (
              <section
                key={group.key}
                aria-label={formatMessage("memory.timeline.group", {
                  channel: channelName ?? formatMessage("memory.browser.channel"),
                  subject: group.subjectKey ?? formatMessage(TIMELINE_NO_SUBJECT_KEY),
                })}
                className="flex flex-col gap-2"
                data-testid="memory-timeline-group"
              >
                <h3 className="break-keep text-meta font-medium text-ink-muted">
                  {channelName !== undefined && channelName !== ""
                    ? `# ${channelName}`
                    : formatMessage("memory.browser.personal")}
                  {" · "}
                  {group.subjectKey ?? formatMessage(TIMELINE_NO_SUBJECT_KEY)}
                </h3>
                <ol
                  className="flex flex-col"
                  data-testid="memory-timeline-entries"
                >
                  {group.entries.map((entry) => (
                    <TimelineRow
                      key={entry.item.id}
                      entry={entry}
                      selected={
                        selectedItemId?.toLowerCase() ===
                        entry.item.id.toLowerCase()
                      }
                      replacement={
                        entry.replacedById !== undefined
                          ? byId.get(entry.replacedById)
                          : undefined
                      }
                      onOpenItem={onOpenItem}
                    />
                  ))}
                </ol>
              </section>
            );
          })}
        </>
      )}
      {list.hasNextPage && (
        <div className="flex flex-col gap-1">
          <p className="break-keep text-meta text-ink-muted">
            {formatMessage(TIMELINE_LOAD_MORE_NOTE_KEY)}
          </p>
          <div>
            <Button
              variant="secondary"
              size="sm"
              className="tap-target"
              aria-busy={list.isFetchingNextPage || undefined}
              onClick={() => {
                if (!list.isFetchingNextPage) void list.fetchNextPage();
              }}
              data-testid="memory-timeline-more"
            >
              {formatMessage(TIMELINE_LOAD_MORE_KEY)}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}

function TimelineRow({
  entry,
  selected,
  replacement,
  onOpenItem,
}: {
  entry: TimelineEntry;
  selected: boolean;
  /** The decision that closed this one, when it is on screen: its start is the date it changed. */
  replacement: MemoryItem | undefined;
  onOpenItem: (itemId: string) => void;
}) {
  const { formatMessage, formatDate } = useLocaleService();
  // 날짜는 지금 언어 · 시간대로(한국어는 예전 그대로 「9월 3일」). 키의 인자는 코어가 키를 만든 자리에서 맞춰 봤다.
  const dayLabel = (ms: number) =>
    formatDate(ms, new Date(ms).getFullYear() === new Date().getFullYear() ? SAME_YEAR : OTHER_YEAR);
  const formatRef = (ref: MessageRef) => formatMessage(ref.key, ref.values as never);
  const { item, state } = entry;
  const to =
    state === "closed" && item.validToMs !== undefined
      ? dayLabel(item.validToMs)
      : null;
  return (
    <li
      className="relative flex flex-col gap-2 border-l border-line-strong pb-4 pl-4 last:border-l-transparent last:pb-0"
      data-testid="memory-timeline-entry"
      data-state={state}
      data-item-id={item.id}
    >
      <span
        aria-hidden="true"
        className={cn(
          "absolute -left-1 top-2 size-2 rounded-full",
          DOT_CLASS[state]
        )}
      />
      <button
        type="button"
        className={cn(
          "flex min-w-0 flex-col gap-1 rounded-md border border-line px-3 py-2 text-left hover:bg-surface-hover active:bg-surface-pressed focus-visible:focus-ring",
          selected && "border-line-strong bg-surface-muted"
        )}
        aria-current={selected ? "true" : undefined}
        onClick={() => onOpenItem(item.id)}
        data-testid="memory-timeline-open"
      >
        <span
          className="text-meta text-ink-muted"
          data-testid="memory-timeline-state"
        >
          {formatMessage(decisionStateLabelKey(state))}
        </span>
        <span
          className={cn(
            "line-clamp-3 break-keep text-body",
            state === "current" ? "text-ink" : "text-ink-muted"
          )}
        >
          {item.body}
        </span>
        <span
          className="text-meta text-ink-muted"
          data-numeric=""
          data-testid="memory-timeline-interval"
        >
          {formatMessage("memory.timeline.interval", {
            interval: formatRef(decisionIntervalRef(state, dayLabel(item.validFromMs), to)),
            count: item.sourceCount,
          })}
        </span>
      </button>
      {(entry.replacedById !== undefined ||
        entry.mergedIntoId !== undefined ||
        entry.replacesIds.length > 0) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-meta text-ink-muted">
          {entry.replacedById !== undefined && (
            <>
              <span data-testid="memory-timeline-replaced">
                {formatRef(
                  replacedByRef(replacement !== undefined ? dayLabel(replacement.validFromMs) : null)
                )}
              </span>
              <Button
                variant="secondary"
                size="sm"
                className="tap-target"
                onClick={() => onOpenItem(entry.replacedById ?? "")}
                data-testid="memory-timeline-open-replacement"
              >
                {formatMessage(OPEN_REPLACEMENT_KEY)}
              </Button>
            </>
          )}
          {entry.mergedIntoId !== undefined && (
            <>
              <span data-testid="memory-timeline-merged">
                {formatMessage(MERGED_INTO_LINE_KEY)}
              </span>
              <Button
                variant="secondary"
                size="sm"
                className="tap-target"
                onClick={() => onOpenItem(entry.mergedIntoId ?? "")}
                data-testid="memory-timeline-open-winner"
              >
                {formatMessage(OPEN_MERGE_WINNER_KEY)}
              </Button>
            </>
          )}
          {entry.replacesIds.length > 0 && (
            <>
              <span data-testid="memory-timeline-replaces">
                {formatRef(replacesRef(entry.replacesIds.length))}
              </span>
              <Button
                variant="secondary"
                size="sm"
                className="tap-target"
                onClick={() => onOpenItem(entry.replacesIds[0] ?? "")}
                data-testid="memory-timeline-open-replaced"
              >
                {formatMessage(OPEN_REPLACED_KEY)}
              </Button>
            </>
          )}
        </div>
      )}
    </li>
  );
}

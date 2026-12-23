import { useMemo, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type { MemoryItem } from "@momo/core/features/memory/model";
import { describeMemoryTopicItemCount, type MemoryTopic } from "@momo/core/features/memory/topics";
import { Button } from "@/design/ui/button";
import { ListGroup } from "@/design/ui/list-row";
import { useArchivedChannels } from "@/features/channels/useChannelArchive";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { useChannels } from "@/features/workspace/useWorkspace";
import { useLocaleService } from "@/i18n/useLocaleService";
import { useMemoryItemList, useMemoryTopics } from "./useMemory";

// Reading this as: a team's memory laid out by channel, the first thing in the AI hub's memory tab, for internal team users on web + Tauri,
// density 6/10, motion 1/10.
//
// 채널별 기억 (시안 10b H14 「가 · 채널별 주제」, ADR-0196 증보 기1 · 기2, #8100). 주제 읽기가 켜진 서버면 채널마다 주제가 서고, 꺼졌거나
// (404) 아직 주제가 없는 채널에는 저장된 기억이 그대로 선다. 볼 수 있는 것은 서버가 정한다: 여기서 거르거나 전체 수를 말하지 않는다.

/** 한 채널에 먼저 보이는 줄. 나머지는 기억 화면의 그 채널로 간다. */
const ROWS = 3;

interface Group { key: string; label: string; to: string; latest: number; topics: readonly MemoryTopic[]; items: readonly MemoryItem[] }

const channelPath = (channelId: string) => `/memory?channel=${encodeURIComponent(channelId)}`;
const ROW_CLASS = "flex min-w-0 flex-col gap-1 px-4 py-3 row-wash focus-visible:focus-ring";

export function MemoryByChannel({ workspaceId, memberId, empty }: { workspaceId: string; memberId: string; empty: ReactNode }) {
  const { formatMessage, formatDate } = useLocaleService();
  const live = useChannels(workspaceId).groups.channels;
  const archived = useArchivedChannels(workspaceId).channels;
  const topics = useMemoryTopics(workspaceId, memberId, "", true);
  const list = useMemoryItemList(workspaceId, { status: "active" });
  const items = useMemo(() => list.data?.pages.flatMap((page) => page.items) ?? [], [list.data]);

  const groups = useMemo(() => {
    const named = new Map([
      ...live.map((c) => [c.id.toLowerCase(), `# ${c.name ?? ""}`] as const),
      ...archived.map((c) => [c.id.toLowerCase(), formatMessage("channels.archive.named", { name: `# ${c.name ?? ""}` })] as const),
    ]);
    const label = (id: string) => named.get(id) ?? formatMessage("memory.browser.channel");
    const byKey = new Map<string, Group>();
    for (const { channelId, topics: rows } of topics.groups) {
      if (rows.length === 0) continue;
      const key = channelId.toLowerCase();
      byKey.set(key, { key, label: label(key), to: channelPath(channelId), latest: Math.max(...rows.map((t) => t.latestItemAtMs)), topics: rows, items: [] });
    }
    const loose = new Map<string, MemoryItem[]>();
    for (const item of items) {
      const key = item.spaceKind === "personal" ? "personal" : item.channelId.toLowerCase();
      if (byKey.has(key)) continue;
      loose.set(key, [...(loose.get(key) ?? []), item]);
    }
    for (const [key, rows] of loose) {
      byKey.set(key, {
        key,
        label: key === "personal" ? formatMessage("memory.browser.personal") : label(key),
        to: key === "personal" ? "/memory" : channelPath(rows[0]!.channelId),
        latest: Math.max(...rows.map((i) => i.recordedAtMs)),
        topics: [],
        items: rows,
      });
    }
    return [...byKey.values()].sort((a, b) => b.latest - a.latest);
  }, [topics.groups, items, live, archived, formatMessage]);

  const day = (ms: number) => formatDate(ms, { month: "long", day: "numeric" });
  const failed = list.isError || topics.isError;
  if (groups.length === 0 && (topics.isPending || list.isPending)) return <Skeleton ready={false} rows={6} />;
  const more = topics.hasMore || list.hasNextPage;
  return (
    <div className="flex min-w-0 flex-col gap-6" data-testid="memory-by-channel">
      {failed && (
        <InlineBanner
          tone="error"
          message={formatMessage("memory.browser.failed")}
          actionLabel={formatMessage("common.action.retry")}
          onAction={() => {
            if (list.isError) void list.refetch();
            if (topics.isError) void topics.reload();
          }}
          separator={false}
          className="rounded-md"
          testId="memory-by-channel-error"
        />
      )}
      {groups.length === 0 && !failed && !more ? empty : null}
      {groups.map((group) => (
        <ListGroup key={group.key} label={group.label} testId="memory-channel-group" data-channel-id={group.key}>
          {group.topics.slice(0, ROWS).map((topic) => (
            <li key={topic.id}>
              <Link to={group.to} className={ROW_CLASS} data-testid="memory-channel-topic">
                <span className="break-keep text-body font-semibold text-ink">{topic.path.length > 1 ? topic.path.join(" / ") : topic.name}</span>
                {topic.summary?.trim() ? <span className="line-clamp-2 break-keep text-body text-ink-muted">{topic.summary}</span> : null}
                <span className="text-meta text-ink-muted" data-numeric>
                  {formatMessage("memory.topics.itemCount", { count: describeMemoryTopicItemCount(topic.itemCount).confirmedCount })} · {day(topic.latestItemAtMs)}
                </span>
              </Link>
            </li>
          ))}
          {group.items.slice(0, ROWS).map((item) => (
            <li key={item.id}>
              <Link to={`${group.to}${group.to.includes("?") ? "&" : "?"}item=${encodeURIComponent(item.id)}`} className={ROW_CLASS} data-testid="memory-channel-item">
                <span className="line-clamp-2 break-keep text-body text-ink">{item.body}</span>
                <span className="text-meta text-ink-muted" data-numeric>
                  {formatMessage(`memory.browser.${item.kind}`)} · {day(item.recordedAtMs)}
                </span>
              </Link>
            </li>
          ))}
          {group.topics.length + group.items.length > ROWS && (
            <li>
              <Link to={group.to} className="flex px-4 py-3 text-body text-ink-muted row-wash focus-visible:focus-ring" aria-label={formatMessage("memory.byChannel.moreAria", { name: group.label })} data-testid="memory-channel-more">
                {formatMessage("memory.browser.more")}
              </Link>
            </li>
          )}
        </ListGroup>
      ))}
      {more && (
        <Button
          variant="secondary"
          size="sm"
          className="tap-target self-start"
          busy={topics.isFetchingMore || list.isFetchingNextPage}
          onClick={() => {
            if (topics.hasMore) void topics.loadMore();
            if (list.hasNextPage) void list.fetchNextPage();
          }}
          data-testid="memory-by-channel-more"
        >
          {formatMessage("memory.browser.more")}
        </Button>
      )}
    </div>
  );
}

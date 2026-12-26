import { Command } from "cmdk";
import { Search } from "lucide-react";
import { relativeLabel } from "@momo/core/features/inbox/model";
import {
  isSearchable,
  leadsWithEllipsis,
  searchRoutePath,
  snippetSegments,
  trailsWithEllipsis,
} from "@momo/core/features/search/searchModel";
import {
  channelLabel,
  memberFor,
  missingMemberLabelKey,
  type Directory,
} from "@momo/core/features/workspace/directory";
import { uuidEq, type Channel } from "@momo/core/lib/api";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { searchHitPath } from "@/features/inbox/anchor";
import type { MessageSearch } from "@/features/search/useMessageSearch";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { itemClass } from "./paletteItemClass";

// =============================================================================
// ⌘K의 「메시지」 묶음 (#6676, QA 시안 12-09 Q3 ②): 이름 결과 아래에 메시지 결과 몇 줄과 「전체 결과 보기」.
//
// 검색 표면과 같은 배선 · 같은 캐시라 「전체 결과 보기」로 넘어간 화면은 이미 결과를 들고 있다.
// 줄들은 이름으로 거르는 cmdk의 필터 밖이다(`forceMount`): 무엇이 맞는지는 서버가 이미 정했다.
// =============================================================================

/** 폰의 전체 탭이 묶음마다 보여 주는 줄 수와 같다. */
const PREVIEW_COUNT = 3;

export function MessageHitsGroup({
  search,
  places,
  directory,
  selfMemberId,
  onOpen,
}: {
  search: MessageSearch;
  /** 이름을 아는 대화(채널 · DM). */
  places: readonly Channel[];
  directory: Directory;
  selfMemberId: string;
  onOpen: (path: string) => void;
}) {
  const formatMessage = useFormatMessage();
  const phase = search.settling && isSearchable(search.raw) ? "searching" : search.phase;
  const nowMs = Date.now();

  return (
    <Command.Group
      heading={formatMessage("search.palette.messages")}
      forceMount
      data-testid="switcher-messages"
      data-phase={phase}
    >
      {/* 한 겹 싼다: cmdk는 묶음의 **직계 자식**을 점수대로 다시 놓는다. 안의 차례(최근 순 · 끝에 전체 보기)는 서버와 이 파일의 것이다. */}
      <div>
        {phase === "searching" && (
          <div role="status" className="flex flex-col gap-2 px-3 py-2" data-testid="switcher-messages-loading">
            <span className="sr-only">{formatMessage("search.find.loading")}</span>
            <span aria-hidden="true" className="h-3 w-1/3 rounded-sm bg-surface-muted" />
            <span aria-hidden="true" className="h-3 w-full rounded-sm bg-surface-muted" />
          </div>
        )}
        {phase === "empty" && (
          <p role="status" className="px-3 py-1 text-meta text-ink-muted" data-testid="switcher-messages-empty">
            {formatMessage("search.palette.noMessages")}
          </p>
        )}
        {phase === "error" && (
          <div role="status" className="flex items-center gap-2 px-3 py-1 text-meta text-ink-muted" data-testid="switcher-messages-error">
            {formatMessage("search.find.error")}
            <Button variant="secondary" size="sm" onClick={search.retry} data-testid="switcher-messages-retry">
              {formatMessage("search.find.retry")}
            </Button>
          </div>
        )}
        {phase === "results" && (
          <>
            {search.hits.slice(0, PREVIEW_COUNT).map((hit) => {
              const place = places.find((channel) => uuidEq(channel.id, hit.channelId));
              const author = hit.hidden ? null : memberFor(directory, hit.authorMemberId);
              const { before, match, after } = snippetSegments(hit.snippet, hit.matchOffset, search.query);
              return (
                <Command.Item
                  role="option"
                  key={hit.messageId}
                  forceMount
                  value={`message ${hit.messageId}`}
                  className={cn(itemClass, "flex-col items-stretch gap-0")}
                  data-testid="switcher-message-hit"
                  data-message-id={hit.messageId}
                  onSelect={() => onOpen(searchHitPath(hit.channelId, hit.messageId, hit.seq))}
                >
                  <span className="flex min-w-0 items-baseline gap-2 text-meta text-ink-muted">
                    <span className="min-w-0 truncate font-medium text-ink">
                      {place?.archivedAtMs !== undefined
                        ? formatMessage("channels.archive.named", { name: place.name ?? "" })
                        : place
                        ? channelLabel(formatMessage, place, directory, selfMemberId)
                        : formatMessage("search.palette.conversation")}
                    </span>
                    <span className={cn("min-w-0 truncate", author?.kind === "agent" && "text-agent")}>
                      {!hit.hidden && (author?.displayName ?? formatMessage(missingMemberLabelKey(directory)))}
                    </span>
                    <span className="ms-auto shrink-0 text-timestamp" data-numeric>
                      {relativeLabel(formatMessage, hit.createdAtMs, nowMs)}
                    </span>
                  </span>
                  <span className={cn("line-clamp-2 break-words", hit.hidden && "text-ink-muted")}>
                    {hit.hidden && formatMessage("moderation.hidden.text")}
                    {leadsWithEllipsis(hit.matchOffset) && "…"}
                    {before}
                    {match !== "" && (
                      <mark className="rounded-sm bg-signal-soft text-ink" data-testid="switcher-message-match">
                        {match}
                      </mark>
                    )}
                    {after}
                    {trailsWithEllipsis(hit.snippet, search.query) && "…"}
                  </span>
                </Command.Item>
              );
            })}
            <Command.Item
              role="option"
              forceMount
              value="message results all"
              className={itemClass}
              data-testid="switcher-messages-all"
              onSelect={() => onOpen(searchRoutePath(search.query))}
            >
              <Search className="size-4 opacity-70" aria-hidden="true" />
              {formatMessage("search.palette.viewAll")}
            </Command.Item>
          </>
        )}
      </div>
    </Command.Group>
  );
}

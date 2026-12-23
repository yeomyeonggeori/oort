import { missingMemberLabelKey } from "@momo/core/features/workspace/directory";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Search } from "lucide-react";
import { useSession } from "@/app/session";
import { SidebarDrawerToggle } from "@/app/SidebarDrawerToggle";
import { TryOnHeadSlot } from "@/features/settings/appearance/TryOnHeadSlot";
import { Button } from "@/design/ui/button";
import { Input } from "@/design/ui/input";
import {
  EmptyInvite,
  InlineBanner,
  Skeleton,
} from "@/features/common/States";
import { searchHitPath } from "@/features/inbox/anchor";
import { relativeLabel } from "@momo/core/features/inbox/model";
import { useArchivedChannels } from "@/features/channels/useChannelArchive";
import {
  channelLabel,
  dmPeer,
  memberFor,
  useChannels,
  useDirectory,
} from "@/features/workspace/useWorkspace";
import { FilterTabs } from "@/features/common/FilterTabs";
import { uuidEq, type MessageSearchHit } from "@momo/core/lib/api";
import { NetworkError, networkErrorMessage } from "@momo/core/lib/http";
import {
  serverSaysAbsent,
  serverSurface,
} from "@momo/core/features/capabilities/serverSurfaces";
import { SurfaceUnavailableSection } from "@/features/capabilities/SurfaceUnavailable";
import {
  channelScopeRefusalCopy,
  ESCALATE_TO_WORKSPACE_DETAIL_KEY,
  ESCALATE_TO_WORKSPACE_LABEL_KEY,
  isChannelScopeRefusal,
  leadsWithEllipsis,
  trailsWithEllipsis,
  noResultsCopy,
  NO_RESULTS_SCOPE_NOTE_KEY,
  parseSearchScope,
  searchPlaceholder,
  searchScopeParams,
  searchScopeTabs,
  SEARCH_CHANNEL_PARAM,
  SEARCH_SCOPE_PARAM,
  SEARCH_MIN_CHARS,
  SHORT_QUERY_HINT_KEY,
  snippetSegments,
  type SearchChannelContext,
  type SearchScope,
} from "@momo/core/features/search/searchModel";
import { useMessageSearch } from "./useMessageSearch";

import { useFormatMessage } from "@/i18n/useFormatMessage";
// =============================================================================
// 메시지 검색 (goal B12 H5).
//
// Design read: 검색 결과 목록 표면, 사내 팀 사용자(web+Tauri), 밀도 6/10, 모션 2/10.
//
// ⌘K 팔레트가 이미 있지만 이 표면은 그 안이 아니라 자기 라우트에 산다. 팔레트는
// **이미 받아 둔 목록을 cmdk가 클라이언트에서 걸러내는** 이동 장치이고(채널·사람·
// 설정), 메시지 검색은 서버에 묻고 기다리고 페이지를 넘기는 일이다. 둘을 한
// 리스트에 넣으면 cmdk의 동기 필터가 비동기 결과와 싸우고, 로딩·오류·빈 결과라는
// 세 상태가 갈 곳이 없어진다. 대신 팔레트에는 **이 표면으로 오는 자리**를 둔다
// (QuickSwitcher의 "메시지 검색"): 편승은 하되 흉내는 내지 않는다.
// =============================================================================

/**
 * 이 목적지의 이름 — 사이드바 줄과 팔레트 항목이 읽는 그 한 줄 (이슈 #1146 N4).
 *
 * 표면 판정표가 이미 「사용자가 이 표면을 부르는 이름」을 들고 있으므로 여기서
 * 다시 짓지 않는다. 셋이 각자 적으면 한 목적지가 이름을 셋 갖고, 실제로 1차의
 * 사이드바가 「검색」이라고 적어 그 값을 치렀다.
 */
const SEARCH_SURFACE_NAME = serverSurface("messageSearch").label;

/** 한 줄. 채널 · 작성자 · 시각 · 본문 스니펫, 그리고 눌러서 원문으로. */
function HitRow({
  hit,
  query,
  channelName,
  authorName,
  isAgent,
  nowMs,
}: {
  hit: MessageSearchHit;
  query: string;
  channelName: string;
  authorName: string;
  isAgent: boolean;
  nowMs: number;
}) {
  const formatMessage = useFormatMessage();
  const segments = snippetSegments(hit.snippet, hit.matchOffset, query);
  return (
    <li>
      <Link
        // msg와 seq를 함께 싣는다: 앞은 찾는 데, 뒤는 **못 찾았을 때 이유를
        // 말하는 데** 쓰인다 (ChatShell의 anchorMissed).
        to={searchHitPath(hit.channelId, hit.messageId, hit.seq)}
        // `tap-target`은 폰에서만 이 행을 44px로 세운다. 사이드바 행이 같은
        // 유틸리티를 같은 이유로 쓴다.
        className="tap-target flex flex-col gap-1 break-keep border-b border-line px-4 py-3 text-left row-wash focus-visible:focus-ring"
        data-testid="search-hit"
        data-channel-id={hit.channelId}
        data-message-id={hit.messageId}
      >
        <span className="flex flex-wrap items-baseline gap-2">
          <span className="min-w-0 truncate text-meta font-medium text-ink">
            {channelName}
          </span>
          {/* 에이전트 정체성은 --agent 토큰뿐이다. 행 모양도 배경도 바꾸지 않는다. */}
          <span
            className={`min-w-0 truncate text-meta ${
              isAgent ? "text-agent" : "text-ink-muted"
            }`}
          >
            {authorName}
          </span>
          <span className="text-timestamp text-ink-muted" data-numeric>
            {relativeLabel(formatMessage, hit.createdAtMs, nowMs)}
          </span>
        </span>
        <span className="break-words text-body text-ink">
          {leadsWithEllipsis(hit.matchOffset) && (
            <span className="text-ink-muted" aria-hidden="true">
              …
            </span>
          )}
          {segments.before}
          {segments.match !== "" && (
            // 강조는 배경 톤 하나로 끝낸다. 굵게까지 겹치면 한국어 본문에서
            // 글자가 번져 보이고, 이 행에서 무거워야 할 것은 본문이 아니라
            // 채널 이름이다.
            <mark className="rounded-sm bg-signal-soft text-ink" data-testid="search-match">
              {segments.match}
            </mark>
          )}
          {segments.after}
          {trailsWithEllipsis(hit.snippet, query) && (
            <span className="text-ink-muted" aria-hidden="true">
              …
            </span>
          )}
        </span>
      </Link>
    </li>
  );
}

export function SearchRoute() {
  const formatMessage = useFormatMessage();
  const { session, workspaceId } = useSession();
  // ⌘K 팔레트가 이름으로 못 찾았을 때 친 말을 그대로 들고 넘어온다. 넘겨받고도
  // 빈 상자를 보여주면 그 인계는 인계가 아니라 초기화다.
  const [params, setParams] = useSearchParams();
  const channelsQuery = useChannels(workspaceId);
  const archivedChannels = useArchivedChannels(workspaceId).channels;
  const directoryQuery = useDirectory(workspaceId);
  const inputRef = useRef<HTMLInputElement>(null);

  const channels = useMemo(
    () => [...channelsQuery.groups.channels, ...channelsQuery.groups.dms],
    [channelsQuery.groups]
  );

  // `?channel=`은 채널에서 들어왔다는 인계다 (#1931). 팔레트의 「이 채널에서
  // 검색」이 싣고, 이 표면이 범위 칩의 기본값으로 받는다.
  //
  // 못 푼 id를 조용히 버리지 않는다: 그러면 사람이 고른 범위를 화면이 되돌리고,
  // 되돌린 사실은 아무 데도 적히지 않는다. 범위는 그대로 둔 채 서버에 묻는다 —
  // 읽을 수 없는 채널이면 서버가 404로 답하고 그것이 참말이다(그 404를 받는
  // 갈래는 아래 `isChannelScopeRefusal`이다).
  //
  // 다만 **이름은 지어내지 않는다**(R1 M-1): 못 풀었으면 `label: null`이고,
  // 문장과 접근성 이름은 이름 없이 선다. 내부 id를 잘라 넣던 자리였다.
  const scopedChannel: SearchChannelContext | null = useMemo(() => {
    const requested = params.get(SEARCH_CHANNEL_PARAM);
    if (requested === null || requested.trim() === "") return null;
    const channel = channels.find((c) => uuidEq(c.id, requested));
    if (!channel) {
      return { channelId: requested, label: null, isDirect: false, peer: null };
    }
    // DM 상대는 **사람 행 자체**로 든다. 라벨은 상대를 못 찾으면 「다이렉트
    // 메시지」, 동명이인이면 「김민지 @minji」라, 거기에 존칭을 붙이면 사람이
    // 아닌 것에 「님」이 붙는다(R1 H-2).
    const peer =
      channel.kind === "dm"
        ? dmPeer(channel, directoryQuery.directory, session.member.id)
        : null;
    return {
      channelId: channel.id,
      label: channelLabel(formatMessage, channel, directoryQuery.directory, session.member.id),
      isDirect: channel.kind === "dm",
      peer: peer?.displayName ?? null,
    };
  }, [formatMessage, params, channels, directoryQuery.directory, session.member.id]);

  // 범위는 주소가 쥔다 (R1 M-2) — 작업 흐름 목록이 `?status=`를 쥐는 그 문법.
  // 칩을 누르면 주소가 바뀌고, 화면은 바뀐 주소를 다시 읽는다. 그래서
  // 새로고침·공유·뒤로가기에서 화면과 주소가 같은 말을 한다.
  const scope = parseSearchScope(params.get(SEARCH_SCOPE_PARAM), scopedChannel);
  const setScope = useCallback(
    (next: SearchScope) => {
      setParams(searchScopeParams(params, next), { replace: true });
    },
    [params, setParams]
  );

  const search = useMessageSearch(params.get("q") ?? "", scopedChannel, scope);
  const scopeTabs = useMemo(
    () => searchScopeTabs(scopedChannel),
    [scopedChannel]
  );

  // 도착하면 캐럿이 입력 상자에 있다. 검색 표면에 와서 처음 하는 일은 언제나
  // 타자이고, 멤버 디렉터리가 같은 이유로 같은 것을 한다.
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const nowMs = Date.now();

  function channelNameFor(channelId: string): string {
    const channel = channels.find((c) => uuidEq(c.id, channelId));
    // 서버는 보관된 채널의 글도 지금 멤버에게 찾아 준다(ADR-0229 R20).
    const archived = channel ? undefined : archivedChannels.find((c) => uuidEq(c.id, channelId));
    if (archived) return formatMessage("channels.archive.named", { name: archived.name ?? "" });
    // 못 푼 id는 id로 보여준다. 이름을 지어내지 않는다.
    if (!channel) return channelId.slice(0, 8);
    return channelLabel(formatMessage, channel, directoryQuery.directory, session.member.id);
  }

  function authorFor(memberId: string): { name: string; isAgent: boolean } {
    const member = memberFor(directoryQuery.directory, memberId);
    if (!member) {
      return {
        name: formatMessage(missingMemberLabelKey(directoryQuery.directory)),
        isAgent: false,
      };
    }
    return { name: member.displayName, isAgent: member.kind === "agent" };
  }

  return (
    <div className="flex min-w-0 flex-1 flex-col" data-testid="search-route">
      <header className="flex items-center gap-2 border-b border-line px-4 py-2">
        <SidebarDrawerToggle />
        {/* 도착한 표면이 자기 이름을 말한다 — 그리고 그 말은 사이드바 줄·팔레트
            항목과 **같은 한 줄**에서 온다 (이슈 #1146 N4). */}
        <h1 className="text-body font-semibold" data-testid="search-title">
          {SEARCH_SURFACE_NAME}
        </h1>
        <TryOnHeadSlot className="ms-auto" />
      </header>

      {/* `role="search"`을 form이 갖는다. 제출은 막는다: 결과는 타자를 멈추면
          이미 와 있고, Enter가 페이지를 새로 고치면 그 결과가 사라진다. */}
      <form
        role="search"
        className="border-b border-line px-4 py-3"
        onSubmit={(event) => event.preventDefault()}
      >
        <div className="relative">
          <Search
            className="pointer-events-none absolute start-3 top-2 size-4 text-ink-muted"
            aria-hidden="true"
          />
          <Input
            ref={inputRef}
            type="search"
            value={search.raw}
            onChange={(event) => search.setRaw(event.target.value)}
            // 이 밭의 이름도 이 표면의 이름이다 (이슈 #1146 N4).
            aria-label={SEARCH_SURFACE_NAME}
            // 범위를 좁혀 뒀다면 안내문이 그 채널의 **이름**을 말한다. 칩은
            // 「이 채널에서」까지만 말할 수 있고(알약이 이름 길이를 따라
            // 출렁이면 안 되므로), 「이 채널」이 어느 채널인지는 여기서 답한다.
            placeholder={searchPlaceholder(formatMessage, scope, scopedChannel)}
            className="ps-8"
            data-testid="search-input"
          />
        </div>

        {/* 범위 칩은 채널을 들고 왔을 때만 있다. 좁힐 대상이 없는 자리에
            「이 채널에서」를 세우면 누를 수 없는 칩이 하나 생기고, 그것은
            컨트롤이 아니라 장식이다.

            인박스 탭·작업 흐름 필터와 **같은 컨트롤**이다(FilterTabs): 값만
            이 표면의 것이고 키보드 계약(정거장 1개, ←/→ 이동)과 기하는 그
            컨트롤의 것이다. */}
        {scopedChannel !== null && (
          <div className="mt-2">
            <FilterTabs spec={scopeTabs} value={scope} onChange={setScope} />
          </div>
        )}
      </form>

      {/* 범위 칩이 지배하는 패널. 탭은 선택된 값만 자기 패널을 가리키므로
          (FilterTabs) 여기 id는 하나면 되고, 실제로 이 표면의 결과 자리는
          범위와 무관하게 하나다. */}
      <div
        className="min-h-0 flex-1 overflow-y-auto"
        {...(scopedChannel === null
          ? {}
          : {
              id: scopeTabs.panelId(scope),
              role: "tabpanel",
              "aria-labelledby": scopeTabs.tabId(scope),
            })}
      >
        {search.phase === "idle" && (
          <EmptyInvite
            headline={formatMessage("search.page.idleHeadline")}
            detail={formatMessage("search.page.idleDetail")}
            testId="search-idle"
          />
        )}

        {search.phase === "tooShort" && (
          <EmptyInvite headline={formatMessage(SHORT_QUERY_HINT_KEY, { count: SEARCH_MIN_CHARS })} testId="search-too-short" />
        )}

        {(search.phase === "searching" ||
          search.phase === "error" ||
          search.phase === "empty" ||
          search.phase === "results") && (
          <Skeleton ready={search.phase !== "searching"} rows={5} className="p-4">
            {search.phase === "searching" ? null : search.phase === "error" &&
              // 세 갈래다. 순서가 규칙이다.
              //
              // (a) **좁힌 범위의 404 = 그 채널을 볼 수 없다** (R1 B-3). 미제공
              //     판정보다 먼저 본다. `serverSaysAbsent`는 404를 「이 서버에 그
              //     기능이 없다」로 읽는데, 채널 하나를 물었을 때 그 독법은 정반대의
              //     거짓말이 된다 — 서버는 검색을 제공하고 있고, 없는 것은 그 채널을
              //     볼 자격이다. 회복은 빈손 화면과 **같은 문법**이다(같은 라벨의
              //     같은 버튼): 화면이 두 곳에서 같은 탈출구를 다르게 부르지 않는다.
              // (b) 미제공과 장애는 다른 문장이다. 이 서버가 검색 라우트를 싣고
              //     있다는 것은 판정표의 사실이지만, 표가 서버보다 앞서 갔을 수
              //     있다. 그때는 오류가 아니라 미제공으로 접는다 (이중 방어의 (b)).
              // (c) 나머지는 장애다.
              (isChannelScopeRefusal(search.error, scope, scopedChannel) ? (
                <EmptyInvite
                  headline={channelScopeRefusalCopy(formatMessage, scopedChannel).headline}
                  detail={channelScopeRefusalCopy(formatMessage, scopedChannel).detail}
                  actions={
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => setScope("workspace")}
                      data-testid="search-scope-refused-escalate"
                    >
                      {formatMessage(ESCALATE_TO_WORKSPACE_LABEL_KEY)}
                    </Button>
                  }
                  testId="search-scope-refused"
                />
              ) : serverSaysAbsent(search.error) ? (
                <SurfaceUnavailableSection
                  surface="messageSearch"
                  testId="search-unavailable"
                />
              ) : (
                <InlineBanner
                  message={
                    search.error instanceof NetworkError
                      ? networkErrorMessage(formatMessage, search.error)
                      : formatMessage("search.page.failed")
                  }
                  actionLabel={formatMessage("common.action.retry")}
                  onAction={search.retry}
                  testId="search-error"
                />
              ))}

            {search.phase === "empty" &&
              // 좁힌 범위에서 빈손인 것과 전체에서 빈손인 것은 다른 소식이다.
              // 앞은 「옆 채널을 보라」이고 뒤는 「내가 속한 곳에는 없다」인데, 한
              // 문장으로 뭉뚱그리면 앞의 경우에 사람이 검색을 그만둔다.
              (scope === "channel" && scopedChannel !== null ? (
                <EmptyInvite
                  headline={noResultsCopy(formatMessage, search.query, scope, scopedChannel)}
                  detail={formatMessage(ESCALATE_TO_WORKSPACE_DETAIL_KEY)}
                  // 승격은 **한 번의 누름**이다. 문구만 두고 컨트롤을 두지 않으면
                  // 「전체에서 찾아보세요」는 칩을 다시 찾아 누르라는 숙제이고,
                  // 이 표면은 방금 그 사람의 질의를 이미 들고 있다. 질의는 그대로
                  // 남으므로 다시 칠 일도 없다.
                  actions={
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => setScope("workspace")}
                      data-testid="search-empty-escalate"
                    >
                      {formatMessage(ESCALATE_TO_WORKSPACE_LABEL_KEY)}
                    </Button>
                  }
                  testId="search-empty"
                  dataAttrs={{ "data-scope": "channel" }}
                />
              ) : (
                <EmptyInvite
                  headline={noResultsCopy(formatMessage, search.query)}
                  detail={formatMessage(NO_RESULTS_SCOPE_NOTE_KEY)}
                  testId="search-empty"
                  dataAttrs={{ "data-scope": "workspace" }}
                />
              ))}

            {search.phase === "results" && (
              <>
                <ul data-testid="search-results">
                  {search.hits.map((hit) => {
                    const author = authorFor(hit.authorMemberId);
                    return (
                      <HitRow
                        key={hit.messageId}
                        hit={hit}
                        query={search.query}
                        channelName={channelNameFor(hit.channelId)}
                        authorName={author.name}
                        isAgent={author.isAgent}
                        nowMs={nowMs}
                      />
                    );
                  })}
                </ul>
                {search.hasMore && (
                  <div className="px-4 py-3">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={search.loadMore}
                      aria-busy={search.isLoadingMore || undefined}
                      data-testid="search-load-more"
                    >
                      {search.isLoadingMore
                        ? formatMessage("common.state.loading")
                        : formatMessage("search.group.more")}
                    </Button>
                  </div>
                )}
              </>
            )}
          </Skeleton>
        )}
      </div>
    </div>
  );
}

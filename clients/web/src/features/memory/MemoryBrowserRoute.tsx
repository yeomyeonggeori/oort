import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ArrowLeft } from "lucide-react";
import { useSession } from "@/app/session";
import { useShellNav } from "@/app/shellNav";
import { SidebarDrawerToggle } from "@/app/SidebarDrawerToggle";
import { TryOnHeadSlot } from "@/features/settings/appearance/TryOnHeadSlot";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { Input } from "@/design/ui/input";
import { ListboxSelect } from "@/design/ui/listbox-select";
import { EmptyInvite, InlineBanner, Skeleton } from "@/features/common/States";
import { useBoxNarrowerThan } from "@/features/common/useBoxNarrowerThan";
import { useOffline } from "@/features/common/useOffline";
import { useLocaleService } from "@/i18n/useLocaleService";
import { memberFor, useChannels, useDirectory } from "@/features/workspace/useWorkspace";
import { aiHubSection } from "@momo/core/features/ai/aiHubModel";
import type { MemoryItem } from "@momo/core/features/memory/model";
import { canChangeWorkspaceMemory } from "@momo/core/features/memory/presentation";
import { describeMemoryTopicItemCount } from "@momo/core/features/memory/topics";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import {
  MEMORY_KIND_OPTIONS,
  MEMORY_STATUS_OPTIONS,
  isMemoryKind,
  isMemoryStatus,
  itemReadError,
} from "@momo/core/features/memory/browser";
import { DecisionTimeline } from "./DecisionTimeline";
import { MemoryItemDetailPane } from "./MemoryItemDetailPane";
import {
  MEMORY_SETTINGS_PATH,
  consumeLeftMemorySettings,
  memorySettingsLinkState,
} from "./memorySettingsNavigation";
import { useMemoryItemList, useMemoryNotice, useMemorySettings, useMemoryTopics, useSummaryAiOperator } from "./useMemory";

// =============================================================================
// 기억 브라우저 (ADR-0196 D12 V4, #3170): 목록 · 필터 · 검색 · 상세.
//
// 왜 설정의 한 절이 아니라 자기 라우트인가. 설정의 절은 한 칸짜리 폼 목록이라 「목록을
// 훑다가 하나를 열어 근거와 이력을 보고 고친다」는 좌우 두 칸 흐름을 담을 자리가 없고,
// 주소로 한 기억을 가리킬 수도 없다(제안 카드의 「기억 보기」, 근거 역링크가 모두 주소를
// 쓴다). 그래서 `/memory`가 목록과 상세를 함께 들고, 상태는 전부 주소의 쿼리에 산다
// (`channel · kind · status · q · item`). 기억 설정은 하위 화면(`/memory/settings`)
// 으로 들어가고 「← 기억」으로 돌아온다(#6679).
//
// 폰 폭에서는 한 칸씩이다: 기억을 고르면 상세만 보이고 「목록으로」가 돌려준다.
// =============================================================================

const ROW_CLASS =
  "flex w-full min-w-0 flex-col gap-1 border-b border-line px-4 py-3 text-left row-wash focus-visible:focus-ring";

type TopicsOffKind = "workspaceOff" | "workspacePaused" | "channelExcluded" | "channelPaused";

const TOPICS_OFF_HEADLINE_KEY: Record<TopicsOffKind, PlainMessageKey> = {
  workspaceOff: "memory.topics.offHeadline",
  workspacePaused: "memory.topics.pausedHeadline",
  channelExcluded: "memory.topics.channelExcludedHeadline",
  channelPaused: "memory.topics.channelPausedHeadline",
};

/** 개수 문장 안의 숫자에만 고정폭(tabular-nums + font-mono)을 준다 (#7969). */
function renderTopicCountText(text: string) {
  const match = /\d[\d,.\u00a0\u202f]*/.exec(text);
  if (match === null) return text;
  const start = match.index;
  const end = start + match[0].length;
  return (
    <>
      {text.slice(0, start)}
      <span data-numeric className="font-mono" data-testid="memory-topic-count-number">
        {match[0]}
      </span>
      {text.slice(end)}
    </>
  );
}

/** 목록 칸 384(`w-pane-picker`) + 상세가 글로 읽히는 바닥 256(인박스와 같은 값). */
const SPLIT_MIN_PX = 384 + 256;

export function MemoryBrowserRoute() {
  const { workspaceId, session } = useSession();
  const memberId = session?.member.id ?? "";
  const { isMobile } = useShellNav();
  const offline = useOffline();
  const { formatMessage, formatDate } = useLocaleService();
  const settingsLinkRef = useRef<HTMLAnchorElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const boxTooNarrow = useBoxNarrowerThan(boxRef, SPLIT_MIN_PX);
  // 한 칸(목록 ↔ 상세): 폰 폭 셸이거나 이 자리가 두 칸에 모자랄 때(인박스와 같은 규칙).
  const onePane = isMobile || boxTooNarrow;
  const [params, setParams] = useSearchParams();
  const channelId = params.get("channel") ?? "";
  const kindParam = params.get("kind");
  const statusParam = params.get("status");
  const kind = isMemoryKind(kindParam) ? kindParam : undefined;
  const status = isMemoryStatus(statusParam) ? statusParam : "active";
  const q = params.get("q") ?? "";
  const itemId = params.get("item");
  // 결정 타임라인(V5)은 같은 라우트의 다른 보기다: 채널 필터만 함께 쓰고 종류·상태·검색은 접는다.
  const timelineView = params.get("view") === "timeline";

  const [searchText, setSearchText] = useState(q);
  const [notice, setNotice] = useState<string | null>(null);
  const [focusDetail, setFocusDetail] = useState(false);

  // 주소가 바뀌면(뒤로 가기) 입력 칸도 따라간다.
  useEffect(() => setSearchText(q), [q]);

  // 기억 설정 하위 화면에서 돌아왔을 때 머리 오른쪽 「설정」 단추로 초점을 되돌린다 (#6679).
  useLayoutEffect(() => {
    if (!consumeLeftMemorySettings("memory")) return;
    settingsLinkRef.current?.focus({ preventScroll: true });
  }, []);

  // 입력이 멈춘 뒤에 주소로 옮긴다. 글자마다 요청을 보내지 않는다.
  useEffect(() => {
    const trimmed = searchText.trim();
    if (trimmed === q) return;
    const timer = window.setTimeout(() => {
      setParams(
        (current) => {
          const next = new URLSearchParams(current);
          if (trimmed === "") next.delete("q");
          else next.set("q", trimmed);
          return next;
        },
        { replace: true }
      );
    }, 300);
    return () => window.clearTimeout(timer);
  }, [searchText, q, setParams]);

  function setParam(name: string, value: string | null) {
    setParams((current) => {
      const next = new URLSearchParams(current);
      if (value === null || value === "") next.delete(name);
      else next.set(name, value);
      return next;
    });
  }

  const channels = useChannels(workspaceId);
  const directory = useDirectory(workspaceId).directory;
  const settings = useMemorySettings(workspaceId);
  const memoryNotice = useMemoryNotice(workspaceId);
  const channelNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const channel of [...channels.groups.channels, ...channels.groups.dms]) {
      map.set(channel.id.toLowerCase(), channel.name ?? "");
    }
    return map;
  }, [channels.groups]);

  const list = useMemoryItemList(workspaceId, {
    ...(channelId !== "" ? { channelId } : {}),
    ...(kind !== undefined ? { kind } : {}),
    status,
    ...(q.trim() !== "" ? { q: q.trim() } : {}),
  });
  const items: MemoryItem[] = list.data?.pages.flatMap((page) => page.items) ?? [];
  const searching = q.trim() !== "";
  const filtered = channelId !== "" || kind !== undefined || status !== "active" || searching;
  const readError = list.isError ? itemReadError(list.error, "list") : null;
  const topicsEnabled = !timelineView && kind === undefined && status === "active" && !searching && readError?.kind !== "absent";
  const topics = useMemoryTopics(workspaceId, memberId, channelId, topicsEnabled);
  const self = memberFor(directory, memberId);
  const canChangeWorkspace = canChangeWorkspaceMemory(self?.role);
  const chSet = channelId !== "" ? settings.data?.channels.find((r) => r.channelId.toLowerCase() === channelId.toLowerCase()) : undefined;
  const memoryOffKind: TopicsOffKind | null =
    settings.data?.workspace.enabled === false || memoryNotice.data?.enabled === false
      ? "workspaceOff"
      : settings.data?.workspace.paused === true || memoryNotice.data?.paused === true
        ? "workspacePaused"
        : chSet?.excluded === true
          ? "channelExcluded"
          : chSet?.paused === true
            ? "channelPaused"
            : null;
  const summaryUnset = memoryOffKind === null && memoryNotice.data?.summary.configured === false;
  const showTopics = topicsEnabled && !topics.absent;
  const topicsNoRows = showTopics && !topics.isPending && !topics.denied && !topics.isError && topics.groups.length === 0 && !topics.hasMore;
  const summaryAiOperator = useSummaryAiOperator(topicsNoRows && summaryUnset);
  const canPickSummaryAi = summaryAiOperator.isSuccess;
  const canChangeOffSetting = canChangeWorkspace && (memoryOffKind === "workspaceOff" || memoryOffKind === "workspacePaused");
  const topicsHandledEmpty = showTopics && !topics.isPending && (topics.denied || topics.isError || topics.groups.length > 0 || topics.hasMore || memoryOffKind !== null);

  function itemChannelLabel(item: MemoryItem): string {
    if (item.spaceKind === "personal") return formatMessage("memory.browser.personal");
    const name = channelNames.get(item.channelId.toLowerCase());
    return name !== undefined && name !== "" ? `# ${name}` : formatMessage("memory.browser.channel");
  }

  function editorLabel(memberId: string): string {
    const name = memberFor(directory, memberId)?.displayName;
    return name === undefined
      ? formatMessage("memory.browser.unknownEditor")
      : formatMessage("memory.browser.edited", { name });
  }

  const showDetail = itemId !== null;
  const showList = !onePane || !showDetail;
  const showDetailPane = !onePane || showDetail;

  return (
    <div ref={boxRef} className="flex min-w-0 flex-1 flex-col" data-testid="memory-browser">
      <header className="border-b border-line px-4 py-2">
        <div className="flex w-full items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <SidebarDrawerToggle />
            <h1 className="text-title font-semibold">{formatMessage("memory.browser.title")}</h1>
          </div>
          <TryOnHeadSlot className="ms-auto" />
          <Button
            asChild
            variant="ghost"
            size="sm"
            className="tap-target text-ink-muted hover:text-ink"
          >
            <Link
              ref={settingsLinkRef}
              to={MEMORY_SETTINGS_PATH}
              state={memorySettingsLinkState("memory")}
              data-testid="memory-browser-settings"
            >
              {formatMessage("settings.memory.entryButton")}
            </Link>
          </Button>
        </div>
      </header>

      {settings.data?.me.paused === true && (
        <div
          className="flex flex-wrap items-center gap-3 border-b border-line bg-surface-muted px-4 py-2"
          data-testid="memory-browser-paused"
        >
          <p className="break-keep text-meta text-ink">{formatMessage("memory.browser.paused")}</p>
          <Link
            to={MEMORY_SETTINGS_PATH}
            state={memorySettingsLinkState("memory")}
            className="text-meta text-ink underline underline-offset-2 press focus-visible:focus-ring"
          >
            {formatMessage("memory.browser.settings")}
          </Link>
        </div>
      )}

      {notice !== null && (
        <InlineBanner
          tone="neutral"
          message={notice}
          actionLabel={formatMessage("common.action.close")}
          onAction={() => setNotice(null)}
          testId="memory-browser-notice"
        />
      )}

      {offline && (
        <InlineBanner
          tone="neutral"
          message={formatMessage("memory.browser.offline")}
          testId="memory-browser-offline"
        />
      )}

      <div className="flex min-h-0 flex-1">
        {showList && (
          <section
            aria-label={formatMessage("memory.browser.list")}
            className={cn(
              "flex min-h-0 min-w-0 flex-col",
              onePane ? "flex-1" : "w-pane-picker shrink-0 border-r border-line"
            )}
            data-testid="memory-browser-list-pane"
          >
            <div className="flex flex-col gap-2 border-b border-line px-4 py-3">
              <div
                role="group"
                aria-label={formatMessage("memory.browser.view")}
                className="flex gap-2"
                data-testid="memory-browser-views"
              >
                {(
                  [
                    { value: null, label: formatMessage("memory.browser.listView") },
                    { value: "timeline", label: formatMessage("memory.browser.timeline") },
                  ] as const
                ).map((view) => {
                  const active = (view.value === "timeline") === timelineView;
                  return (
                    <Button
                      key={view.label}
                      type="button"
                      size="sm"
                      variant={active ? "secondary" : "ghost"}
                      className="tap-target"
                      aria-pressed={active}
                      onClick={() => setParam("view", view.value)}
                      data-testid={`memory-browser-view-${view.value ?? "list"}`}
                    >
                      {view.label}
                    </Button>
                  );
                })}
              </div>
              <p className="break-keep text-meta text-ink-muted">{formatMessage("memory.browser.lead")}</p>
              {!timelineView && (
              <Input
                type="search"
                value={searchText}
                onChange={(event) => setSearchText(event.target.value)}
                aria-label={formatMessage("memory.browser.search")}
                placeholder={formatMessage("memory.browser.placeholder")}
                data-testid="memory-browser-search"
              />
              )}
              <div className="grid grid-cols-2 gap-2">
                <ListboxSelect
                  aria-label={formatMessage("memory.browser.channel")}
                  className="col-span-2"
                  value={channelId}
                  onValueChange={(next) => setParam("channel", next)}
                  placeholder={formatMessage("memory.browser.allChannels")}
                  options={[
                    { value: "", label: formatMessage("memory.browser.allChannels") },
                    ...channels.groups.channels.map((channel) => ({
                      value: channel.id,
                      label: `# ${channel.name}`,
                    })),
                  ]}
                  data-testid="memory-browser-filter-channel"
                />
                {!timelineView && (
                <ListboxSelect
                  aria-label={formatMessage("memory.browser.kind")}
                  value={kind ?? ""}
                  onValueChange={(next) => setParam("kind", next)}
                  placeholder={formatMessage("memory.browser.allKinds")}
                  options={[
                    { value: "", label: formatMessage("memory.browser.allKinds") },
                    ...MEMORY_KIND_OPTIONS.map((option) => ({ value: option.value, label: formatMessage(`memory.browser.${option.value}`) })),
                  ]}
                  data-testid="memory-browser-filter-kind"
                />
                )}
                {!timelineView && (
                <ListboxSelect
                  aria-label={formatMessage("memory.browser.status")}
                  value={status}
                  onValueChange={(next) => setParam("status", next === "active" ? null : next)}
                  placeholder={formatMessage("memory.browser.chooseStatus")}
                  options={MEMORY_STATUS_OPTIONS.map((option) => ({ value: option.value, label: formatMessage(`memory.browser.${option.value}`) }))}
                  disabled={searching}
                  data-testid="memory-browser-filter-status"
                />
                )}
              </div>
              {searching && !timelineView && (
                <p className="break-keep text-meta text-ink-muted" data-testid="memory-browser-search-note">
                  {formatMessage("memory.browser.limit", { count: 50 })}
                </p>
              )}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto" data-testid="memory-browser-list">
              {showTopics && (
                topics.isPending ? null
                  : topics.denied ? (
                    <InlineBanner
                      tone="neutral"
                      message={formatMessage(channelId !== "" ? "memory.topics.denied" : "memory.topics.deniedAll")}
                      testId="memory-topics-denied"
                    />
                  ) : topics.isError ? (
                    <InlineBanner
                      tone="error"
                      message={formatMessage("memory.topics.failed")}
                      actionLabel={formatMessage("common.action.retry")}
                      onAction={() => void topics.reload()}
                      testId="memory-topics-error"
                    />
                  ) : topics.groups.length > 0 || topics.hasMore ? (
                  <section aria-label={formatMessage("memory.topics.heading")} className="border-b border-line" data-testid="memory-topics-list">
                    <h2 className="border-b border-line bg-surface-muted px-4 py-2 text-meta font-semibold text-ink-muted">{formatMessage("memory.topics.heading")}</h2>
                    {topics.groups.map((group) => (
                      <div key={group.channelId} className="border-t border-line first-of-type:border-t-0" data-testid="memory-topic-group" data-channel-id={group.channelId}>
                        <h3 className="px-4 pt-3 pb-1 text-meta font-semibold text-ink-muted">{channelNames.get(group.channelId.toLowerCase()) ? `# ${channelNames.get(group.channelId.toLowerCase())}` : formatMessage("memory.browser.channel")}</h3>
                        <ul className="divide-y divide-line">
                          {group.topics.map((topic) => (
                            <li key={topic.id} className="flex min-w-0 flex-col gap-1 px-4 py-3" data-testid="memory-topic-row" data-topic-id={topic.id}>
                              <span className="break-keep text-body font-semibold text-ink">{topic.path.length > 1 ? topic.path.join(" / ") : topic.name}</span>
                              {topic.summary?.trim() ? <p className="line-clamp-2 break-keep text-meta text-ink-muted" data-testid="memory-topic-summary">{topic.summary}</p> : null}
                              <span className="text-meta text-ink-muted"><span data-testid="memory-topic-count">{renderTopicCountText(formatMessage("memory.topics.itemCount", { count: describeMemoryTopicItemCount(topic.itemCount).confirmedCount }))}</span>{" · "}{formatDate(topic.latestItemAtMs, { month: "long", day: "numeric" })}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                    {topics.hasMore && <div className="border-t border-line px-4 py-3"><Button variant="secondary" size="sm" className="tap-target" aria-busy={topics.isFetchingMore || undefined} onClick={() => void topics.loadMore()} data-testid="memory-topics-more">{formatMessage("memory.browser.more")}</Button></div>}
                  </section>
                ) : memoryOffKind !== null ? (
                  <EmptyInvite
                    className={cn((items.length > 0 || list.isPending || readError !== null) && "border-b border-line")}
                    headline={formatMessage(TOPICS_OFF_HEADLINE_KEY[memoryOffKind])}
                    actions={canChangeOffSetting ? (
                      <Button asChild variant="secondary" size="sm" className="tap-target">
                        <Link to={MEMORY_SETTINGS_PATH} state={memorySettingsLinkState("memory")} data-testid="memory-topics-off-settings">
                          {formatMessage("memory.browser.settings")}
                        </Link>
                      </Button>
                    ) : undefined}
                    dataAttrs={{ "data-off-reason": memoryOffKind }}
                    testId="memory-topics-off"
                  />
                ) : summaryUnset ? (
                  <EmptyInvite
                    className="border-b border-line"
                    headline={formatMessage("memory.topics.noSummaryHeadline")}
                    actions={canPickSummaryAi ? (
                      <Button asChild variant="secondary" size="sm" className="tap-target">
                        <Link to={aiHubSection("teamKeys").path} data-testid="memory-topics-pick-ai">
                          {formatMessage("aiHub.memory.bannerPickAi")}
                        </Link>
                      </Button>
                    ) : undefined}
                    testId="memory-topics-no-summary"
                  />
                ) : null
              )}
              {timelineView ? (
                <DecisionTimeline
                  workspaceId={workspaceId}
                  channelId={channelId}
                  selectedItemId={itemId}
                  channelNames={channelNames}
                  onOpenItem={(id) => {
                    setFocusDetail(onePane);
                    setParam("item", id);
                  }}
                />
              ) : list.isPending ? (
                <Skeleton ready={false} rows={6} />
              ) : readError !== null ? (
                <InlineBanner
                  tone={readError.kind === "absent" ? "neutral" : "error"}
                  message={formatMessage(readError.kind === "absent" ? "memory.browser.absent" : "memory.browser.failed")}
                  {...(readError.kind === "absent"
                    ? {}
                    : { actionLabel: formatMessage("common.action.retry"), onAction: () => void list.refetch() })}
                  testId="memory-browser-error"
                />
              ) : items.length === 0 ? (
                topicsHandledEmpty ? null : filtered ? (
                  <EmptyInvite
                    headline={formatMessage("memory.browser.noMatch")}
                    detail={formatMessage("memory.browser.noMatchDetail")}
                    actions={
                      <Button
                        variant="secondary"
                        size="sm"
                        className="tap-target"
                        onClick={() => {
                          setSearchText("");
                          setParams(new URLSearchParams(), { replace: false });
                        }}
                      >
                        {formatMessage("memory.browser.clear")}
                      </Button>
                    }
                    testId="memory-browser-no-match"
                  />
                ) : (
                  <EmptyInvite
                    headline={formatMessage("memory.browser.empty")}
                    detail={formatMessage("memory.browser.emptyDetail")}
                    testId="memory-browser-empty"
                  />
                )
              ) : (
                <>
                  <ul>
                    {items.map((item) => {
                      const selected = itemId?.toLowerCase() === item.id.toLowerCase();
                      return (
                        <li key={item.id}>
                          <button
                            type="button"
                            className={cn(ROW_CLASS, selected && "bg-surface-muted")}
                            aria-current={selected ? "true" : undefined}
                            data-testid="memory-browser-row"
                            data-item-id={item.id}
                            onClick={() => {
                              // 폰에서는 목록이 사라지므로 캐럿을 상세로 옮긴다. 데스크탑은 목록에
                              // 남아 화살표로 훑을 수 있게 둔다.
                              setFocusDetail(onePane);
                              setParam("item", item.id);
                            }}
                          >
                            <span className="flex flex-wrap items-center gap-2">
                              <span className="rounded-full bg-surface-muted px-2 py-1 text-meta text-ink-muted">
                                {formatMessage(`memory.browser.${item.kind}`)}
                              </span>
                              {(item.retiredAtMs !== undefined || item.supersededById !== undefined) && (
                                <span className="text-meta text-ink-muted">{formatMessage("memory.browser.history")}</span>
                              )}
                            </span>
                            <span className="line-clamp-2 break-keep text-body text-ink">
                              {item.body}
                            </span>
                            <span className="text-meta text-ink-muted">
                              {itemChannelLabel(item)} · {formatDate(item.recordedAtMs, { month: "long", day: "numeric" })}
                              {item.editedByMemberId !== undefined
                                ? editorLabel(item.editedByMemberId)
                                : ""}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                  {list.hasNextPage && (
                    <div className="px-4 py-3">
                      <Button
                        variant="secondary"
                        size="sm"
                        className="tap-target"
                        aria-busy={list.isFetchingNextPage || undefined}
                        onClick={() => {
                          if (!list.isFetchingNextPage) void list.fetchNextPage();
                        }}
                        data-testid="memory-browser-more"
                      >
                        {formatMessage("memory.browser.more")}
                      </Button>
                    </div>
                  )}
                </>
              )}
            </div>
          </section>
        )}

        {showDetailPane && (
          <section
            aria-label={formatMessage("memory.browser.detail")}
            className="flex min-h-0 min-w-0 flex-1 flex-col"
            data-testid="memory-browser-detail-pane"
          >
            {onePane && showDetail && (
              <div className="border-b border-line px-4 py-2">
                <Button
                  variant="ghost"
                  size="sm"
                  className="tap-target -ml-3"
                  onClick={() => setParam("item", null)}
                  data-testid="memory-browser-back"
                >
                  <ArrowLeft aria-hidden="true" />
                  {formatMessage("memory.browser.back")}
                </Button>
              </div>
            )}
            {itemId === null ? (
              items.length > 0 ? (
                <p className="break-keep px-4 py-6 text-body text-ink-muted" data-testid="memory-browser-pick">
                  {formatMessage("memory.browser.pick")}
                </p>
              ) : null
            ) : (
              <MemoryItemDetailPane
                key={itemId}
                workspaceId={workspaceId}
                itemId={itemId}
                offline={offline}
                channelNames={channelNames}
                onOpenItem={(id) => setParam("item", id)}
                focusOnMount={focusDetail}
                onChanged={({ nextItemId, message }) => {
                  setNotice(message);
                  setFocusDetail(nextItemId !== null);
                  setParam("item", nextItemId);
                  // 상세가 사라지면 캐럿은 목록의 검색 칸으로 간다(닫힌 곳에 남지 않게).
                  if (nextItemId === null) {
                    window.setTimeout(() => {
                      document
                        .querySelector<HTMLElement>('[data-testid="memory-browser-search"]')
                        ?.focus();
                    }, 0);
                  }
                }}
              />
            )}
          </section>
        )}
      </div>
    </div>
  );
}

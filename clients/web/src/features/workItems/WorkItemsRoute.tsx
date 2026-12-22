import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ChevronDown, ChevronUp, Eye, Plus } from "lucide-react";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { uuidEq } from "@momo/core/lib/api";
import { groupByActivity, localActivityCalendar, workItemActivityFacts } from "@momo/core/features/workItems/activityView";
import { listWorkItems, workItemFrameInvalidation, workItemQueryKeys, type WorkItemListFilter } from "@momo/core/features/workItems/api";
import { rowAgents } from "@momo/core/features/workItems/cards";
import {
  readWorkItemFilters,
  WORK_ITEM_FILTER_KEYS,
  workItemDoneReadable,
  workItemFilterActive,
  workItemFilterQuery,
  workJobMatchesFilters,
  type WorkItemFilterKey,
} from "@momo/core/features/workItems/filterParams";
import { dotLabelKeys, groupByStatus, WORK_ITEM_ICON_LABEL, WORK_ITEM_STATUS_KEY, type WorkItem } from "@momo/core/features/workItems/model";
import { workJobRow } from "@momo/core/features/workbench/workJobs";
import { memberFor } from "@momo/core/features/workspace/directory";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { useSession } from "@/app/session";
import { Keycaps } from "@/app/ShortcutHelpDialog";
import { SidebarDrawerToggle } from "@/app/SidebarDrawerToggle";
import { TryOnHeadSlot } from "@/features/settings/appearance/TryOnHeadSlot";
import { usePrefersReducedMotion } from "@/design/hooks/usePrefersReducedMotion";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { IconButton } from "@/design/ui/icon-button";
import { channelHeaderControlClass } from "@/features/chat/channelHeaderControl";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { EmptyInvite, InlineBanner } from "@/features/common/States";
import { useOffline } from "@/features/common/useOffline";
import { useWorkJobsList } from "@/features/workTab/jobs/useWorkJobs";
import { MAX_TEAM_BOARD_CHANNELS } from "@/features/workTab/teamBoard/useTeamBoard";
import { useChannels, useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useActivityViewPref } from "./useActivityViewPref";
import { WorkItemsActivity, type ActivityRow, type LoadState } from "./WorkItemsActivity";
import { WorkItemsFilterChips, WorkItemsFilterMenu, type FilterChoices } from "./WorkItemsFilterMenu";

// Reading this as: 업무 원장 목록(`/work`, 기능 표시 뒤) for internal team users on web+Tauri, density 7/10, motion 1/10.
//
// ADR-0222 증보 2026-12-14 H1 · H5 · H6 · H9, 시안 W1 · W3 · W5 · W6. 하나의 원장: 「내 작업 · 팀 작업」 두 탭, 묶음은
// 예정 · 진행 중 · 완료(접힘). 줄은 번호 · 제목뿐이고 오른쪽 끝에 담당(팀 작업) · 함께하는 에이전트 · 점 셋이 선다.
// 점의 뜻은 서버가 정한다(H6) — 화면은 `dots`를 그릴 뿐 짐작하지 않는다. 거르기(W4)와 눈 단추 활동 보기(W1b)는 #7292:
// 거르기는 주소(`assignee` · `doer` · `channel` · `dot`)에 남고 닫힌 값만 서버에 간다(코어 `filterParams`), 눈 단추는 기기 기억이다.
// 읽기는 서버 보기(`view=mine|team`)와 묶음(완료는 펼칠 때 `group=done`)을 그대로 쓴다 — 화면이 줄을 고르지 않는다.
// 주소: `?tab=team`(탭), `?item=N`(Enter, 상세 칸이 읽음), `?compose=1`(C · 「새 업무」, 쓰기 칸이 읽음).

const PAGE = 50;
/** 새 업무 단축키(C). 키캡 상자는 공용 `Keycaps`가 그린다. */
const NEW_ITEM_KEYCAPS = ["C"] as const;
/** 두 탭과 그 낱말. 탭 값은 주소(`?tab=team`)에 남는다. */
const TAB_LABEL = { mine: "workItems.tab.mine", team: "workItems.tab.team" } as const satisfies Record<string, PlainMessageKey>;
const TABS = Object.keys(TAB_LABEL) as (keyof typeof TAB_LABEL)[];

/** 상세 주소(#7270). 돌아올 때 상세가 `location.state.workItemFocus`(번호)를 실어 그 줄로 초점을 돌린다. */
function workItemDetailPath(number: number): string {
  return `/work/${number}`;
}

/**
 * 한 묶음의 읽기(#7266 계약): 보기는 `view`, 완료 묶음은 `group=done`으로 따로. 열린 묶음은 셋으로 나눠 그리므로 끝까지 잇고,
 * 완료는 늘기만 하므로 첫 쪽 + 「더 보기」다(`readAll` 끔).
 */
function useWorkItemPages(
  workspaceId: string, view: "mine" | "team", group: "open" | "done", enabled: boolean, readAll: boolean, filters: WorkItemListFilter
) {
  const query = useInfiniteQuery({
    // 거르기 전체가 열쇠에 든다: 다른 거르기의 커서는 서버가 400이라 쪽을 섞지 않는다. 열쇠는 `lists` 밑이라 실시간 무효화가 함께 닿는다.
    queryKey: [...workItemQueryKeys.lists(workspaceId), view, group, filters],
    queryFn: ({ pageParam }) =>
      listWorkItems(workspaceId, { view, group: group === "done" ? "done" : undefined, ...filters, cursor: pageParam, limit: PAGE }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: enabled && workspaceId !== "",
  });
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = query;
  useEffect(() => {
    if (readAll && hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [readAll, hasNextPage, isFetchingNextPage, fetchNextPage]);
  const items = useMemo(() => query.data?.pages.flatMap((p) => p.items) ?? [], [query.data]);
  return { query, items, doneCount: query.data?.pages[0]?.doneCount ?? null };
}

/**
 * 실시간: 내가 든 채널의 `work_item.*` 얇은 프레임이 오면 그 업무 · 목록 열쇠만 무효화한다(코어 `workItemFrameInvalidation`).
 * 재구독 · 되감기는 목록을 다시 읽는다. 프레임 안의 값은 화면에 쓰지 않는다.
 */
function useWorkItemsRail(workspaceId: string) {
  const { realtime } = useSession();
  const queryClient = useQueryClient();
  const channels = useChannels(workspaceId);
  const watchKey = channels.groups.channels.slice(0, MAX_TEAM_BOARD_CHANNELS).map((c) => c.id).join(",");
  const invalidate = useCallback(
    (keys: (readonly unknown[])[]) => keys.forEach((queryKey) => void queryClient.invalidateQueries({ queryKey })),
    [queryClient]
  );
  useEffect(() => {
    if (!realtime || workspaceId === "" || watchKey === "") return;
    const none = () => undefined;
    const stops = watchKey.split(",").map((channelId) =>
      realtime.subscribeWorkSession(workspaceId, channelId, {
        onLifecycle: none, onToolTransition: none, onAcpEvent: none, onObserver: none,
        onWorkItem: (frame) => invalidate(workItemFrameInvalidation(workspaceId, frame)),
        onResync: () => invalidate([workItemQueryKeys.lists(workspaceId)]),
      })
    );
    return () => stops.forEach((stop) => stop());
  }, [realtime, workspaceId, watchKey, invalidate]);
}

/** 입력 칸 · 열린 메뉴(거르기 메뉴의 글자 찾기) 안의 키는 새 업무 단축키로 받지 않는다. */
function isTyping(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.closest("input, textarea, select, [contenteditable='true'], [role='menu']") !== null;
}

/** 점 셋(H6). 승인 요청은 주의 색, 진행 중은 차례로 깜빡임 — 동작 줄이기 · 연결 없음이면 멈춘 점. 아무 일 없는 줄은 자리만(시안 W1 · W3). */
export function WorkItemDots({ dots, still }: { dots: WorkItem["dots"]; still: boolean }) {
  const formatMessage = useFormatMessage();
  const state = dots.approvalRequested ? "ask" : dots.inProgress ? "run" : "idle";
  const tone = state === "ask" ? "bg-warn" : "bg-ink-muted";
  return (
    <span className="flex w-6 shrink-0 items-center justify-end gap-px" data-testid="work-item-dots" data-state={state} data-still={still ? "" : undefined}>
      {(state === "idle" ? [] : [0, 1, 2]).map((i) => (
        <span key={i} aria-hidden className={cn("size-1 rounded-full", tone, dots.inProgress && !still && "responding-dot")} />
      ))}
      {dotLabelKeys(dots).map((key) => (
        <span key={key} className="sr-only">{formatMessage(key as PlainMessageKey)}</span>
      ))}
    </span>
  );
}

export function WorkItemsRoute() {
  const formatMessage = useFormatMessage();
  const { workspaceId, session } = useSession();
  const roster = useDirectory(workspaceId);
  const { directory } = roster;
  const channels = useChannels(workspaceId);
  const offline = useOffline();
  const still = usePrefersReducedMotion() || offline;
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const returnFocus = (useLocation().state as { workItemFocus?: unknown } | null)?.workItemFocus;
  const team = params.get("tab") === "team";
  const [doneOpen, setDoneOpen] = useState(false);
  const rowRefs = useRef(new Map<number, HTMLAnchorElement>());
  const [focused, setFocused] = useState<number | null>(null);

  const view = team ? "team" : "mine";
  const [activityOn, setActivityOn] = useActivityViewPref();
  const channelList = channels.groups.channels;
  const people = useMemo(() => (directory.members ?? []).filter((m) => m.kind === "human" && m.status === "active"), [directory.members]);
  const filters = useMemo(
    () => readWorkItemFilters(params, { team, channelIds: channelList.map((c) => c.id), personIds: people.map((m) => m.id) }),
    [params, team, channelList, people]
  );
  const filterQuery = useMemo(() => workItemFilterQuery(filters), [filters]);
  const filterOn = workItemFilterActive(filters);
  // 주소의 채널 · 담당은 이름 목록이 도착해야 아는 값인지 가린다 — 그 전에는 거르지 않은 목록을 읽지 않는다.
  const waiting = (params.has("channel") && channels.isPending === true) || (team && params.has("assignee") && roster.isPending === true);
  // 남을 담당으로 거른 팀 보기는 완료 묶음을 읽지 않는다(H8, 서버 400).
  const doneReadable = workItemDoneReadable(filters, session.member.id);
  const openList = useWorkItemPages(workspaceId, view, "open", !waiting, true, filterQuery);
  const doneList = useWorkItemPages(workspaceId, view, "done", !waiting && doneReadable && (doneOpen || activityOn), false, filterQuery);
  // 「업무 없는 작업」: 활동 보기를 켰을 때만 지금 「작업」 화면의 읽기를 그대로 쓴다(꺼져 있으면 빈 공간 열쇠라 읽지 않는다).
  // 한계(#7292 M-1, 인계): 「작업」 줄(`SharedWorkSession`)에는 이 run이 어느 업무에 붙었는지(업무 번호)도, 서버의 「붙지 않음」
  // 거르기도 아직 없다. 그래서 업무에 붙은 run까지 이 묶음에 설 수 있다 — 서버가 줄에 업무 번호(또는 거르기)를 실으면 여기서
  // 붙은 줄을 뺀다. 그 전에는 화면이 짐작해 빼지 않고, 거르기만 줄의 닫힌 사실로 같이 건다(`workJobMatchesFilters`).
  const jobs = useWorkJobsList(activityOn ? workspaceId : "", view);
  useWorkItemsRail(workspaceId);
  const list = openList.query;
  const nowMs = Date.now();
  const groups = groupByStatus([...openList.items, ...doneList.items]).filter((g) => g.group !== "done" || doneReadable);
  const activityGroups = activityOn
    ? groupByActivity<ActivityRow>([...openList.items, ...doneList.items].map((w) => ({ ...workItemActivityFacts(w), item: w })), localActivityCalendar(nowMs))
    : [];
  const runs = activityOn ? jobs.items.filter((item) => workJobMatchesFilters(item, filters)).map((item) => workJobRow(item, nowMs, formatMessage)) : [];
  // 활동 보기는 업무 · 완료 · 작업 세 읽기를 한 화면에 모은다: 아직 오는 중이거나 실패한 읽기는 빈 줄로 보이지 않게 따로 알린다(M-4).
  const doneEnabled = !waiting && doneReadable && (doneOpen || activityOn);
  const finishedState: LoadState = !doneEnabled ? "ready" : doneList.query.data !== undefined ? "ready" : doneList.query.isError ? "error" : "loading";
  const runsState: LoadState = jobs.data !== undefined ? "ready" : jobs.isError === true ? "error" : jobs.isPending === true ? "loading" : "ready";
  const order = activityOn
    ? activityGroups.flatMap((g) => g.rows.map((r) => r.number))
    : groups.flatMap((g) => (g.collapsed && !doneOpen ? [] : g.items.map((w) => w.number)));
  // 기억한 줄이 사라지면(탭 바꿈 · 완료 접음 · 다시 읽음) 첫 줄이 Tab 정차다 — 목록에 들어갈 길이 늘 하나 있다.
  const current = focused !== null && order.includes(focused) ? focused : order[0];
  // 상세에서 돌아오면 그 줄에 초점을 한 번 둔다(줄이 도착한 뒤).
  const returned = useRef(false);
  useEffect(() => {
    if (returned.current || typeof returnFocus !== "number" || !order.includes(returnFocus)) return;
    returned.current = true;
    setFocused(returnFocus);
    rowRefs.current.get(returnFocus)?.focus();
  }, [returnFocus, order]);

  // 담당 거르기는 팀 작업에만 있다(내 작업에 실으면 서버 400). 링크로 들어온 `?assignee=`가 내 작업 주소에 남았다가 팀 탭에서
  // 조용히 걸리지 않게, 내 작업에서는 주소에서 지운다(뒤로 가기에 남기지 않는다).
  const strayAssignee = !team && params.has("assignee");
  useEffect(() => {
    if (strayAssignee) setParams((prev) => { const next = new URLSearchParams(prev); next.delete("assignee"); return next; }, { replace: true });
  }, [strayAssignee, setParams]);
  const update = (edit: (next: URLSearchParams) => void) =>
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      edit(next);
      return next;
    });
  const compose = () => {
    if (!offline) update((p) => p.set("compose", "1"));
  };
  const composeRef = useRef(compose);
  composeRef.current = compose;
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key.toLowerCase() !== "c" || e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return;
      e.preventDefault();
      composeRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const move = (to: number) => {
    setFocused(to);
    rowRefs.current.get(to)?.focus();
  };
  const onListKey = (e: KeyboardEvent<HTMLDivElement>) => {
    // 줄 단추에서 온 키만, 수정 키가 없을 때만(접힘 단추의 Enter · ⌘K 같은 조합은 제 갈 길로).
    const onRow = e.target instanceof HTMLElement ? e.target.dataset.workItemRow : undefined;
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    if (onRow === undefined) return;
    const here = Number(onRow);
    const at = order.indexOf(here);
    const down = e.key === "j" || e.key === "ArrowDown";
    if ((down || e.key === "k" || e.key === "ArrowUp") && order.length > 0) {
      e.preventDefault();
      move(order[Math.min(order.length - 1, Math.max(0, at + (down ? 1 : -1)))]!);
    } else if (e.key === "Enter") {
      e.preventDefault();
      navigate(workItemDetailPath(here));
    }
  };

  const nameOf = (id: string) => memberFor(directory, id)?.displayName ?? "";
  const hasData = list.data !== undefined;
  const newButton = offline ? (
    <span className="text-meta text-ink-muted" data-testid="work-items-write-blocked">{formatMessage("workItems.offline.writeBlocked")}</span>
  ) : (
    <Button type="button" size="sm" onClick={compose} aria-keyshortcuts="C" data-testid="work-items-new">
      <Plus aria-hidden className="size-4" />
      {formatMessage("workItems.list.new")}
      <Keycaps keycaps={NEW_ITEM_KEYCAPS} variant="inline" />
    </Button>
  );

  const filterChoices: FilterChoices = {
    assignee: [...people]
      .sort((a, b) => Number(uuidEq(b.id, session.member.id)) - Number(uuidEq(a.id, session.member.id)))
      .map((m) => ({ value: m.id, label: uuidEq(m.id, session.member.id) ? formatMessage("workItems.person.me", { name: m.displayName }) : m.displayName })),
    channel: channelList.flatMap((c) => (c.name ? [{ value: c.id, label: c.name }] : [])),
  };
  const setFilter = (key: WorkItemFilterKey, value: string | null) => update((p) => (value === null ? p.delete(key) : p.set(key, value)));
  const clearFilters = () => update((p) => WORK_ITEM_FILTER_KEYS.forEach((k) => p.delete(k)));

  // 활동 보기는 같은 줄에 오른쪽 시각(경과 시간)과 둘째 줄(서버 사실 한 줄)을 더한다.
  const row = (w: WorkItem, extra: { meta: string | null; sub: string | null } = { meta: null, sub: null }) => {
    const agents = rowAgents(w.participants);
    return (
      <li key={w.id}>
        <Link
          to={workItemDetailPath(w.number)}
          ref={(el) => void (el ? rowRefs.current.set(w.number, el) : rowRefs.current.delete(w.number))}
          tabIndex={current === w.number ? 0 : -1}
          onFocus={() => setFocused(w.number)}
          className="flex min-h-control-lg w-full min-w-0 items-center gap-2 border-b border-line px-4 text-start text-body hover:bg-surface-hover active:bg-surface-pressed focus-visible:bg-surface-hover focus-visible:focus-ring"
          data-testid={`work-item-row-${w.number}`}
          data-work-item-row={w.number}
        >
          <span className="w-8 shrink-0 font-mono text-meta text-ink-muted">{w.number}</span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-ink">{w.title}</span>
            {extra.sub !== null && <span className="truncate text-meta text-ink-muted" data-testid="work-item-sub">{extra.sub}</span>}
          </span>
          {extra.meta !== null && <span className="shrink-0 text-meta text-ink-muted" data-numeric data-testid="work-item-meta">{extra.meta}</span>}
          {w.status === "cancelled" && <span className="shrink-0 text-meta text-ink-muted">{formatMessage(WORK_ITEM_STATUS_KEY.cancelled as PlainMessageKey)}</span>}
          {w.assigneeMemberId === null ? (
            <span className="shrink-0 rounded-md bg-warn-soft px-2 text-meta font-semibold text-warn">{formatMessage("workItems.row.unassignedAsking")}</span>
          ) : team ? (
            <span className="shrink-0 text-meta text-ink-muted" data-testid="work-item-assignee">
              {uuidEq(w.assigneeMemberId, session.member.id) ? formatMessage("workItems.person.me", { name: nameOf(w.assigneeMemberId) }) : nameOf(w.assigneeMemberId)}
            </span>
          ) : null}
          {agents.shown.length > 0 && (
            <span className="flex shrink-0 items-center gap-1" data-testid="work-item-agents">
              {agents.shown.map((id) => (
                <span key={id} className="flex">
                  <MemberAvatar member={memberFor(directory, id) ?? null} size="sm" className="size-thread-face text-timestamp" />
                  <span className="sr-only">{nameOf(id)}</span>
                </span>
              ))}
              {agents.more > 0 && <span className="ms-1 text-meta text-ink-muted">{formatMessage("workItems.row.moreAgents", { count: agents.more })}</span>}
            </span>
          )}
          <WorkItemDots dots={w.dots} still={still} />
        </Link>
      </li>
    );
  };

  let body;
  if (list.isPending && !hasData) {
    body = (
      <ul aria-hidden data-testid="work-items-loading">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <li key={i} className="flex min-h-control-lg items-center gap-3 border-b border-line px-4">
            <span className="h-3 w-8 rounded-md bg-surface-muted" />
            <span className="h-3 w-1/2 rounded-md bg-surface-muted" />
          </li>
        ))}
      </ul>
    );
  } else if (!hasData) {
    body = (
      <InlineBanner variant="band" tone="error" message={formatMessage("workItems.error.load")} actionLabel={formatMessage("workItems.error.retry")} onAction={() => void list.refetch()} testId="work-items-error" />
    );
  } else if (activityOn) {
    body = (
      <div onKeyDown={onListKey} className={cn(offline && "opacity-60")}>
        <WorkItemsActivity
          groups={activityGroups}
          runs={runs}
          finishedState={finishedState}
          runsState={runsState}
          onRetryFinished={() => void doneList.query.refetch()}
          onRetryRuns={() => void jobs.refetch()}
          nowMs={nowMs}
          renderRow={row}
          finishedMore={{ hasNext: doneList.query.hasNextPage, busy: doneList.query.isFetchingNextPage, onMore: () => void doneList.query.fetchNextPage() }}
          runsMore={{ hasNext: jobs.hasNextPage, busy: jobs.isFetchingNextPage, onMore: () => void jobs.fetchNextPage() }}
        />
      </div>
    );
  } else if (!filterOn && openList.items.length === 0 && (openList.doneCount ?? 0) === 0) {
    // 거르기가 없을 때만 빈 화면이다. 거른 목록이 비면 묶음 머리가 0으로 서고 칩의 「모두 지우기」가 길이다(시안 W4).
    body = <EmptyInvite headline={formatMessage(team ? "workItems.empty.team" : "workItems.empty.mine")} actions={newButton} testId="work-items-empty" />;
  } else {
    body = (
      <div onKeyDown={onListKey} className={cn(offline && "opacity-60")} data-testid="work-items-list">
        {groups.map((g) => {
          const open = !g.collapsed || doneOpen;
          const label = (
            <>
              {formatMessage(WORK_ITEM_STATUS_KEY[g.group] as PlainMessageKey)}
              <span className="font-semibold text-ink-muted">{g.group === "done" ? openList.doneCount : g.items.length}</span>
            </>
          );
          return (
            <section key={g.group}>
              {g.collapsed ? (
                // 접힌 완료는 브라우저의 펼침(`details`)이다: 펼침 상태 낭독 · Enter/Space가 그대로 선다.
                <details open={doneOpen} onToggle={(e) => setDoneOpen(e.currentTarget.open)} data-testid="work-items-fold-group">
                  <summary className="flex h-control w-full cursor-pointer list-none items-center gap-2 bg-surface-muted px-4 text-meta font-semibold text-ink-muted hover:bg-surface-hover active:bg-surface-pressed focus-visible:focus-ring [&::-webkit-details-marker]:hidden" data-testid="work-items-fold">
                    {label}
                    {open ? <ChevronUp aria-hidden className="ms-auto size-4 text-icon" /> : <ChevronDown aria-hidden className="ms-auto size-4 text-icon" />}
                  </summary>
                  {open && <ul>{g.items.map((w) => row(w))}</ul>}
                </details>
              ) : (
                <>
                  <h2 className="flex h-control items-center gap-2 bg-surface-muted px-4 text-meta font-semibold text-ink">{label}</h2>
                  <ul>{g.items.map((w) => row(w))}</ul>
                </>
              )}
              {g.group === "done" && open && doneList.query.hasNextPage && (
                <Button type="button" variant="ghost" size="sm" className="mx-4 my-2" disabled={doneList.query.isFetchingNextPage} onClick={() => void doneList.query.fetchNextPage()} data-testid="work-items-done-more">
                  {formatMessage("inbox.action.loadMore")}
                </Button>
              )}
            </section>
          );
        })}
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-1 flex-col" data-testid="work-items-route" data-tab={team ? "team" : "mine"}>
      <header className="flex py-3 shrink-0 items-center gap-2 border-b border-line px-4">
        <SidebarDrawerToggle />
        <h1 className="me-auto truncate text-title font-bold text-ink">{formatMessage("workItems.nav.title")}</h1>
        <TryOnHeadSlot />
        <WorkItemsFilterMenu team={team} filters={filters} choices={filterChoices} onChange={setFilter} />
        <IconButton
          size="default"
          label={formatMessage(WORK_ITEM_ICON_LABEL.activityView)}
          tooltipSide="bottom"
          aria-pressed={activityOn}
          onClick={() => setActivityOn(!activityOn)}
          className={channelHeaderControlClass({ pressed: activityOn })}
          data-testid="work-items-activity-toggle"
        >
          <Eye aria-hidden className="size-4" />
        </IconButton>
        {newButton}
      </header>
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-4 py-2">
        {TABS.map((tab) => (
          <Button
            key={tab}
            type="button"
            variant="ghost"
            size="sm"
            aria-pressed={team === (tab === "team")}
            // 내 작업에는 담당 거르기가 없다(서버 400) — 탭을 옮길 때 주소에서도 지운다.
            onClick={() => update((p) => (tab === "team" ? p.set("tab", "team") : (p.delete("tab"), p.delete("assignee"))))}
            className="rounded-full font-semibold text-ink-muted aria-pressed:bg-surface-hover aria-pressed:text-ink"
            data-testid={`work-items-tab-${tab}`}
          >
            {formatMessage(TAB_LABEL[tab])}
          </Button>
        ))}
        <WorkItemsFilterChips filters={filters} choices={filterChoices} onClear={clearFilters} />
      </div>
      {offline && hasData && <InlineBanner variant="band" tone="neutral" message={formatMessage("workItems.offline.lastList")} testId="work-items-offline" />}
      <div className="min-h-0 flex-1 overflow-y-auto">{body}</div>
    </div>
  );
}

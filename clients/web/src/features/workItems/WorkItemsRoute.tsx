import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Bot, ChevronDown, ChevronUp, Plus } from "lucide-react";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { uuidEq } from "@momo/core/lib/api";
import { listWorkItems, workItemFrameInvalidation, workItemQueryKeys } from "@momo/core/features/workItems/api";
import { rowAgents } from "@momo/core/features/workItems/cards";
import { dotLabelKeys, groupByStatus, WORK_ITEM_STATUS_KEY, type WorkItem } from "@momo/core/features/workItems/model";
import { memberFor } from "@momo/core/features/workspace/directory";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { useSession } from "@/app/session";
import { Keycaps } from "@/app/ShortcutHelpDialog";
import { SidebarDrawerToggle } from "@/app/SidebarDrawerToggle";
import { usePrefersReducedMotion } from "@/design/hooks/usePrefersReducedMotion";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { EmptyInvite, InlineBanner } from "@/features/common/States";
import { useOffline } from "@/features/common/useOffline";
import { MAX_TEAM_BOARD_CHANNELS } from "@/features/workTab/teamBoard/useTeamBoard";
import { useChannels, useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// Reading this as: 업무 원장 목록(`/work`, 기능 표시 뒤) for internal team users on web+Tauri, density 7/10, motion 1/10.
//
// ADR-0222 증보 2026-12-14 H1 · H5 · H6 · H9, 시안 W1 · W3 · W5 · W6. 하나의 원장: 「내 작업 · 팀 작업」 두 탭, 묶음은
// 예정 · 진행 중 · 완료(접힘). 줄은 번호 · 제목뿐이고 오른쪽 끝에 담당(팀 작업) · 함께하는 에이전트 · 점 셋이 선다.
// 점의 뜻은 서버가 정한다(H6) — 화면은 `dots`를 그릴 뿐 짐작하지 않는다. 거르기 · 눈 단추 보기는 다음 칸이다.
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
function useWorkItemPages(workspaceId: string, view: "mine" | "team", group: "open" | "done", enabled: boolean, readAll: boolean) {
  const query = useInfiniteQuery({
    queryKey: [...workItemQueryKeys.lists(workspaceId), view, group],
    queryFn: ({ pageParam }) =>
      listWorkItems(workspaceId, { view, group: group === "done" ? "done" : undefined, cursor: pageParam, limit: PAGE }),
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

function isTyping(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.closest("input, textarea, select, [contenteditable='true']") !== null;
}

/** 점 셋(H6). 승인 요청은 주의 색, 진행 중은 차례로 깜빡임 — 동작 줄이기 · 연결 없음이면 멈춘 점. 아무 일 없는 줄은 자리만(시안 W1 · W3). */
export function WorkItemDots({ dots, still }: { dots: WorkItem["dots"]; still: boolean }) {
  const formatMessage = useFormatMessage();
  const state = dots.approvalRequested ? "ask" : dots.inProgress ? "run" : "idle";
  const tone = state === "ask" ? "bg-warn" : "bg-ink-muted";
  return (
    <span className="flex w-7 shrink-0 items-center justify-end gap-0.5" data-testid="work-item-dots" data-state={state} data-still={still ? "" : undefined}>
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
  const { directory } = useDirectory(workspaceId);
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
  const openList = useWorkItemPages(workspaceId, view, "open", true, true);
  const doneList = useWorkItemPages(workspaceId, view, "done", doneOpen, false);
  useWorkItemsRail(workspaceId);
  const list = openList.query;
  const groups = groupByStatus([...openList.items, ...doneList.items]);
  const order = groups.flatMap((g) => (g.collapsed && !doneOpen ? [] : g.items.map((w) => w.number)));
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

  const row = (w: WorkItem) => {
    const agents = rowAgents(w.participants);
    return (
      <li key={w.id}>
        <Link
          to={workItemDetailPath(w.number)}
          ref={(el) => void (el ? rowRefs.current.set(w.number, el) : rowRefs.current.delete(w.number))}
          tabIndex={current === w.number ? 0 : -1}
          onFocus={() => setFocused(w.number)}
          className="flex min-h-10 w-full min-w-0 items-center gap-2.5 border-b border-line px-5 text-start text-body hover:bg-surface-hover active:bg-surface-pressed focus-visible:bg-surface-hover focus-visible:focus-ring"
          data-testid={`work-item-row-${w.number}`}
          data-work-item-row={w.number}
        >
          <span className="w-9 shrink-0 font-mono text-meta text-ink-muted">{w.number}</span>
          <span className="min-w-0 flex-1 truncate text-ink">{w.title}</span>
          {w.status === "cancelled" && <span className="shrink-0 text-meta text-ink-muted">{formatMessage(WORK_ITEM_STATUS_KEY.cancelled as PlainMessageKey)}</span>}
          {w.assigneeMemberId === null ? (
            <span className="shrink-0 rounded-md bg-warn-soft px-2 text-meta font-semibold text-warn">{formatMessage("workItems.row.unassignedAsking")}</span>
          ) : team ? (
            <span className="shrink-0 text-meta text-ink-muted" data-testid="work-item-assignee">
              {uuidEq(w.assigneeMemberId, session.member.id) ? formatMessage("workItems.person.me", { name: nameOf(w.assigneeMemberId) }) : nameOf(w.assigneeMemberId)}
            </span>
          ) : null}
          {agents.shown.length > 0 && (
            <span className="flex shrink-0 items-center" data-testid="work-item-agents">
              {agents.shown.map((id) => (
                <span key={id} className="-ms-1.5 grid size-5 place-items-center rounded-full bg-agent-soft text-agent ring-2 ring-pane first:ms-0">
                  <Bot aria-hidden className="size-3" />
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
          <li key={i} className="flex min-h-10 items-center gap-3 border-b border-line px-5">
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
  } else if (!team && openList.items.length === 0 && (openList.doneCount ?? 0) === 0) {
    body = <EmptyInvite headline={formatMessage("workItems.empty.mine")} actions={newButton} testId="work-items-empty" />;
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
                  <summary className="flex h-9 w-full cursor-pointer list-none items-center gap-2 bg-surface-muted px-5 text-meta font-semibold text-ink-muted hover:bg-surface-hover active:bg-surface-pressed focus-visible:focus-ring [&::-webkit-details-marker]:hidden" data-testid="work-items-fold">
                    {label}
                    {open ? <ChevronUp aria-hidden className="ms-auto size-4 text-icon" /> : <ChevronDown aria-hidden className="ms-auto size-4 text-icon" />}
                  </summary>
                  {open && <ul>{g.items.map(row)}</ul>}
                </details>
              ) : (
                <>
                  <h2 className="flex h-9 items-center gap-2 bg-surface-muted px-5 text-meta font-semibold text-ink">{label}</h2>
                  <ul>{g.items.map(row)}</ul>
                </>
              )}
              {g.group === "done" && open && doneList.query.hasNextPage && (
                <Button type="button" variant="ghost" size="sm" className="mx-5 my-2" disabled={doneList.query.isFetchingNextPage} onClick={() => void doneList.query.fetchNextPage()} data-testid="work-items-done-more">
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
      <header className="flex min-h-14 shrink-0 items-center gap-2.5 border-b border-line px-5">
        <SidebarDrawerToggle />
        <h1 className="me-auto truncate text-title font-bold text-ink">{formatMessage("workItems.nav.title")}</h1>
        {newButton}
      </header>
      <div className="flex shrink-0 items-center gap-1.5 border-b border-line px-5 py-2.5">
        {TABS.map((tab) => (
          <Button
            key={tab}
            type="button"
            variant="ghost"
            size="sm"
            aria-pressed={team === (tab === "team")}
            onClick={() => update((p) => (tab === "team" ? p.set("tab", "team") : p.delete("tab")))}
            className="rounded-full font-semibold text-ink-muted aria-pressed:bg-surface-hover aria-pressed:text-ink"
            data-testid={`work-items-tab-${tab}`}
          >
            {formatMessage(TAB_LABEL[tab])}
          </Button>
        ))}
      </div>
      {offline && hasData && <InlineBanner variant="band" tone="neutral" message={formatMessage("workItems.offline.lastList")} testId="work-items-offline" />}
      <div className="min-h-0 flex-1 overflow-y-auto">{body}</div>
    </div>
  );
}

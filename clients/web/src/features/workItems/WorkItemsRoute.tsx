import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Bot, ChevronDown, ChevronUp, Plus } from "lucide-react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { uuidEq } from "@momo/core/lib/api";
import { listWorkItems, workItemQueryKeys } from "@momo/core/features/workItems/api";
import { rowAgents } from "@momo/core/features/workItems/cards";
import { dotLabelKeys, groupByStatus, WORK_ITEM_STATUS_KEY, type WorkItem } from "@momo/core/features/workItems/model";
import { memberFor } from "@momo/core/features/workspace/directory";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { useSession } from "@/app/session";
import { SidebarDrawerToggle } from "@/app/SidebarDrawerToggle";
import { usePrefersReducedMotion } from "@/design/hooks/usePrefersReducedMotion";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { EmptyInvite, InlineBanner } from "@/features/common/States";
import { useOffline } from "@/features/common/useOffline";
import { useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// Reading this as: 업무 원장 목록(`/work`, 기능 표시 뒤) for internal team users on web+Tauri, density 7/10, motion 1/10.
//
// ADR-0222 증보 2026-12-14 H1 · H5 · H6 · H9, 시안 W1 · W3 · W5 · W6. 하나의 원장: 「내 작업 · 팀 작업」 두 탭, 묶음은
// 예정 · 진행 중 · 완료(접힘). 줄은 번호 · 제목뿐이고 오른쪽 끝에 담당(팀 작업) · 함께하는 에이전트 · 점 셋이 선다.
// 점의 뜻은 서버가 정한다(H6) — 화면은 `dots`를 그릴 뿐 짐작하지 않는다. 거르기 · 눈 단추 보기는 다음 칸이다.
// 읽기는 서버 보기(`view=mine|team`)와 묶음(완료는 펼칠 때 `group=done`)을 그대로 쓴다 — 화면이 줄을 고르지 않는다.
// 주소: `?tab=team`(탭), `?item=N`(Enter, 상세 칸이 읽음), `?compose=1`(C · 「새 업무」, 쓰기 칸이 읽음).

const PAGE = 50;

/** 한 묶음의 읽기(#7266 계약): 보기는 `view`, 완료 묶음은 `group=done`으로 따로. 다음 쪽은 이어서 받는다. */
function useWorkItemPages(workspaceId: string, view: "mine" | "team", group: "open" | "done", enabled: boolean) {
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
    if (hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);
  const items = useMemo(() => query.data?.pages.flatMap((p) => p.items) ?? [], [query.data]);
  return { query, items, doneCount: query.data?.pages[0]?.doneCount ?? null };
}

function isTyping(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.closest("input, textarea, select, [contenteditable='true']") !== null;
}

/** 점 셋(H6). 승인 요청은 주의 색, 진행 중은 차례로 깜빡임 — 동작 줄이기 · 연결 없음이면 멈춘 점(짙은 잉크). */
export function WorkItemDots({ dots, still }: { dots: WorkItem["dots"]; still: boolean }) {
  const formatMessage = useFormatMessage();
  const state = dots.approvalRequested ? "ask" : dots.inProgress ? "run" : "idle";
  const tone = state === "ask" ? "bg-warn" : state === "run" ? "bg-ink-muted" : "bg-line-strong";
  return (
    <span className="flex w-7 shrink-0 items-center justify-end gap-0.5" data-testid="work-item-dots" data-state={state} data-still={still ? "" : undefined}>
      {[0, 1, 2].map((i) => (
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
  const team = params.get("tab") === "team";
  const [doneOpen, setDoneOpen] = useState(false);
  const rowRefs = useRef(new Map<number, HTMLButtonElement>());
  const [focused, setFocused] = useState<number | null>(null);

  const view = team ? "team" : "mine";
  const openList = useWorkItemPages(workspaceId, view, "open", true);
  const doneList = useWorkItemPages(workspaceId, view, "done", doneOpen);
  const list = openList.query;
  const groups = groupByStatus([...openList.items, ...doneList.items]);
  const order = groups.flatMap((g) => (g.collapsed && !doneOpen ? [] : g.items.map((w) => w.number)));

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
    const at = focused === null ? -1 : order.indexOf(focused);
    const down = e.key === "j" || e.key === "ArrowDown";
    if ((down || e.key === "k" || e.key === "ArrowUp") && order.length > 0) {
      e.preventDefault();
      move(order[Math.min(order.length - 1, Math.max(0, at + (down ? 1 : -1)))]!);
    } else if (e.key === "Enter" && focused !== null) {
      e.preventDefault();
      update((p) => p.set("item", String(focused)));
    } else if (e.key === "Escape" && params.has("item")) {
      e.preventDefault();
      update((p) => p.delete("item"));
      if (focused !== null) rowRefs.current.get(focused)?.focus();
    }
  };

  const nameOf = (id: string) => memberFor(directory, id)?.displayName ?? "";
  const hasData = list.data !== undefined;
  const newButton = offline ? (
    <span className="text-meta text-ink-muted" data-testid="work-items-write-blocked">{formatMessage("workItems.offline.writeBlocked")}</span>
  ) : (
    <Button type="button" size="sm" onClick={compose} data-testid="work-items-new">
      <Plus aria-hidden className="size-4" />
      {formatMessage("workItems.list.new")}
      <kbd className="font-mono text-meta opacity-70">C</kbd>
    </Button>
  );

  const row = (w: WorkItem) => {
    const agents = rowAgents(w.participants);
    return (
      <li key={w.id}>
        <button
          type="button"
          ref={(el) => void (el ? rowRefs.current.set(w.number, el) : rowRefs.current.delete(w.number))}
          tabIndex={(focused ?? order[0]) === w.number ? 0 : -1}
          onFocus={() => setFocused(w.number)}
          onClick={() => update((p) => p.set("item", String(w.number)))}
          className="flex min-h-10 w-full min-w-0 items-center gap-2.5 border-b border-line px-5 text-start text-body hover:bg-surface-hover focus-visible:bg-surface-hover focus-visible:focus-ring"
          data-testid={`work-item-row-${w.number}`}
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
        </button>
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
                <button type="button" aria-expanded={open} onClick={() => setDoneOpen(!doneOpen)} className="flex h-9 w-full items-center gap-2 bg-surface-muted px-5 text-meta font-semibold text-ink-muted focus-visible:focus-ring" data-testid="work-items-fold">
                  {label}
                  {open ? <ChevronUp aria-hidden className="ms-auto size-4 text-icon" /> : <ChevronDown aria-hidden className="ms-auto size-4 text-icon" />}
                </button>
              ) : (
                <h2 className="flex h-9 items-center gap-2 bg-surface-muted px-5 text-meta font-semibold text-ink">{label}</h2>
              )}
              {open && <ul>{g.items.map(row)}</ul>}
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
        {(["mine", "team"] as const).map((tab) => (
          <button
            key={tab}
            type="button"
            aria-pressed={team === (tab === "team")}
            onClick={() => update((p) => (tab === "team" ? p.set("tab", "team") : p.delete("tab")))}
            className="h-7 rounded-full px-3 text-meta font-semibold text-ink-muted aria-pressed:bg-surface-hover aria-pressed:text-ink focus-visible:focus-ring"
            data-testid={`work-items-tab-${tab}`}
          >
            {formatMessage(tab === "team" ? "workItems.tab.team" : "workItems.tab.mine")}
          </button>
        ))}
      </div>
      {offline && hasData && <InlineBanner variant="band" tone="neutral" message={formatMessage("workItems.offline.lastList")} testId="work-items-offline" />}
      <div className="min-h-0 flex-1 overflow-y-auto">{body}</div>
    </div>
  );
}

import {
  Fragment,
  useLayoutEffect,
  useReducer,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { WORKBENCH_NUDGE_STEP, type PaneId, type SplitAxis } from "@momo/core/features/workbench/layoutTree";
import {
  dragBoundary,
  fitDockView,
  nudgeBoundary,
  toggleBoundary,
  type DockView,
} from "@momo/core/features/workbench/dockView";
import { cn } from "@/design/lib/cn";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import type { WorkbenchPaneInfo } from "../WorkbenchGrid";
import { dockPaneDomId } from "./DockTabs";
import "../workbench.css";

// Reading this as: 대화 옆 터미널의 칸(하나에서 셋) for internal team users on Tauri desktop, density 7/10, motion 0/10.
//
// 칸은 세션 id를 열쇠로 한 줄로 늘어선 형제다. 나누고 빼고 자리를 옮겨도 남는 칸의 DOM은 그대로라 터미널이 떨어졌다 붙지 않는다.
// 한 칸만 크게 볼 때(⌘⇧↵)와 자리가 모자랄 때는 지금 칸이 전체를 덮고, 나머지는 `invisible` + `inert`로 제자리에 남는다.

export interface DockPaneChrome {
  label: string;
  description?: string;
  waiting: boolean;
  /** 나눴을 때만 서는 이름 줄. */
  name: ReactNode;
}

export function DockPanes({
  view,
  axis,
  areaRef,
  order,
  chromeOf,
  renderPane,
  onFocusPane,
  onView,
}: {
  view: DockView;
  axis: SplitAxis;
  areaRef: RefObject<HTMLDivElement>;
  /** 세션의 차례. 칸의 번호는 탭의 번호다. */
  order: readonly PaneId[];
  chromeOf: (id: PaneId) => DockPaneChrome;
  renderPane: (pane: WorkbenchPaneInfo) => ReactNode;
  onFocusPane: (id: PaneId) => void;
  /** 경계를 옮겼다. 끄는 동안이 아니라 놓을 때 한 번 온다. */
  onView: (view: DockView) => void;
}) {
  /** 경계를 끄는 동안의 몫. 저장소에는 놓을 때 한 번 적는다. */
  const draft = useRef<DockView | null>(null);
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  /** 나눈 방향의 길이(px). */
  const length = useRef(0);
  if (draft.current !== null && draft.current.show !== view.show) draft.current = null;
  const now = draft.current ?? view;
  const fit = fitDockView(now, axis, length.current);
  const latest = useRef({ now, fit });
  latest.current = { now, fit };

  useLayoutEffect(() => {
    const area = areaRef.current;
    if (!area) return;
    const read = () => {
      const box = area.getBoundingClientRect();
      length.current = axis === "row" ? box.width : box.height;
      // 폭을 끄는 동안 프레임마다 온다. 그릴 몫이 달라질 때만 다시 그린다.
      const next = fitDockView(latest.current.now, axis, length.current);
      const drawn = latest.current.fit;
      const same = next.cramped === drawn.cramped && next.shares.every((share, i) => Math.abs(share - drawn.shares[i]!) < 0.001);
      if (!same) refresh();
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(area);
    return () => observer.disconnect();
  }, [areaRef, axis, view]);

  const split = view.show.length > 1;
  const alone = split && (view.solo || fit.cramped);
  return (
    <div
      ref={areaRef}
      data-testid="workbench-area"
      data-axis={axis}
      data-split={split ? "" : undefined}
      data-cramped={fit.cramped ? "" : undefined}
      className="dock-panes"
    >
      {view.show.map((id, i) => (
        <Fragment key={id}>
          {i === 0 ? null : (
            <Boundary
              axis={axis}
              hidden={alone}
              share={(fit.shares[i - 1] ?? 0) / ((fit.shares[i - 1] ?? 0) + (fit.shares[i] ?? 0))}
              areaRef={areaRef}
              onDrag={(position) => {
                draft.current = dragBoundary(now, axis, i - 1, position, length.current);
                refresh();
              }}
              onDrop={() => {
                const moved = draft.current;
                draft.current = null;
                if (moved !== null && moved !== view) onView(moved);
              }}
              onNudge={(delta) => onView(nudgeBoundary(view, axis, i - 1, delta, length.current))}
              onToggle={() => onView(toggleBoundary(view, axis, i - 1, length.current))}
            />
          )}
          <Pane
            id={id}
            index={order.indexOf(id) + 1}
            focused={view.focused === id}
            alone={alone}
            split={split}
            share={fit.shares[i] ?? 1}
            chrome={chromeOf(id)}
            renderPane={renderPane}
            onFocusPane={onFocusPane}
          />
        </Fragment>
      ))}
    </div>
  );
}

function Pane({
  id,
  index,
  focused,
  alone,
  split,
  share,
  chrome,
  renderPane,
  onFocusPane,
}: {
  id: PaneId;
  index: number;
  focused: boolean;
  /** 지금 칸만 보인다. */
  alone: boolean;
  split: boolean;
  share: number;
  chrome: DockPaneChrome;
  renderPane: (pane: WorkbenchPaneInfo) => ReactNode;
  onFocusPane: (id: PaneId) => void;
}) {
  const ref = useRef<HTMLElement>(null);
  const covered = alone && !focused;
  useLayoutEffect(() => {
    ref.current?.style.setProperty("--wb-share", String(share));
  }, [share]);
  // 자식 터미널은 이 커밋이 끝난 뒤에 크기를 맞추고, 가려진 칸은 건너뛴다. 그래서 가림도 같은 커밋 안에서 적는다.
  useLayoutEffect(() => {
    ref.current?.toggleAttribute("inert", covered);
  }, [covered]);
  const claim = () => {
    if (!focused) onFocusPane(id);
  };
  return (
    <section
      ref={ref}
      id={dockPaneDomId(id)}
      tabIndex={-1}
      aria-label={chrome.label}
      aria-description={chrome.description}
      data-pane-id={id}
      data-testid="workbench-pane"
      data-focused={focused ? "" : undefined}
      data-waiting={chrome.waiting ? "" : undefined}
      data-maximized={alone && focused ? "" : undefined}
      onPointerDownCapture={claim}
      onFocusCapture={claim}
      className={cn("dock-pane group/pane", alone && focused && "wb-maximized", covered && "invisible")}
    >
      {split ? chrome.name : null}
      <div className="flex min-h-0 flex-1 flex-col">{renderPane({ id, index, focused, maximized: alone && focused })}</div>
    </section>
  );
}

/** 나눈 칸의 경계. 격자의 경계(`WorkbenchGrid`)와 같은 손짓이다: 끌기, 두 번 누르기, 화살표, Enter. */
function Boundary({
  axis,
  hidden,
  share,
  areaRef,
  onDrag,
  onDrop,
  onNudge,
  onToggle,
}: {
  axis: SplitAxis;
  hidden: boolean;
  /** 앞 칸이 두 칸 가운데 차지하는 몫. */
  share: number;
  areaRef: RefObject<HTMLDivElement>;
  onDrag: (position: number) => void;
  onDrop: () => void;
  onNudge: (delta: number) => void;
  onToggle: () => void;
}) {
  const formatMessage = useFormatMessage();
  const row = axis === "row";
  const grab = useRef<number | null>(null);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const box = event.currentTarget.getBoundingClientRect();
    grab.current = row ? event.clientX - box.left : event.clientY - box.top;
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const area = areaRef.current?.getBoundingClientRect();
    if (grab.current === null || !area) return;
    onDrag((row ? event.clientX - area.left : event.clientY - area.top) - grab.current);
  };
  const end = () => {
    if (grab.current === null) return;
    grab.current = null;
    onDrop();
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const [back, forward] = row ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"];
    if (event.key === back || event.key === forward) onNudge(event.key === back ? -WORKBENCH_NUDGE_STEP : WORKBENCH_NUDGE_STEP);
    else if (event.key === "Home" || event.key === "End") onNudge(event.key === "Home" ? -1 : 1);
    else if (event.key === "Enter") onToggle();
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <div
      role="separator"
      tabIndex={hidden ? -1 : 0}
      aria-orientation={row ? "vertical" : "horizontal"}
      aria-label={formatMessage("desktop.terminal.resizePanes")}
      aria-valuenow={Math.round(share * 100)}
      data-testid="workbench-splitter"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={onToggle}
      onKeyDown={onKeyDown}
      className={cn("dock-boundary focus-visible:focus-ring", hidden && "invisible")}
    />
  );
}

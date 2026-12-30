import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import {
  DOCK_DRAG_THRESHOLD_PX,
  DOCK_GAP_PX,
  dockDropAt,
  dockPlaceNow,
  dockSize,
  nudgeDock,
  resizeDock,
  toggleDockSize,
  type DockBox,
  type DockPrefs,
} from "@momo/core/features/workbench/dockStore";
import type { DockPlace } from "@momo/core/features/workbench/dockView";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { setDockPrefs, useDockPlace } from "./dockPlace";
import "./dock.css";

// Reading this as: 대화 옆 터미널의 틀(자리 · 크기 · 옮기기) for internal team users on Tauri desktop, density 6/10, motion 1/10.
//
// 틀은 셸(`.app-shell`) 안에서 본문 판의 형제로 선다. 자리와 크기는 셸 요소에 CSS 변수와 속성으로 직접 건다: 끄는 동안
// React도 저장소도 깨우지 않고, 놓을 때 한 번 적는다. 규칙은 dock.css, 셈은 코어 `dockStore`가 진다.

export type DockAt = DockPlace | "max";

/** 옆 판(스레드 · 작업)이 대화 옆에 나란히 설 수 있는 대화의 폭. */
const SIDE_BY_SIDE_PX = 760;

const isNarrow = () => dockPlaceNow("right", window.innerWidth) === "bottom";

/** 대화와 터미널이 나눠 쓰는 자리의 크기. */
function boxOf(area: HTMLElement | null): DockBox {
  const { width, height } = area?.getBoundingClientRect() ?? { width: 0, height: 0 };
  return { width, height, windowHeight: window.innerHeight };
}

/** 창을 넓히는 손이 멎었다고 보는 시간. */
const WINDOW_REST_MS = 150;

/**
 * 창이 오른쪽 자리에는 좁은가. 좁아지면 바로 답이 바뀌고(대화가 400 아래로 눌리지 않게), 넓어지면 창이 멎은 뒤에 바뀐다: 창의 크기와
 * 터미널의 자리가 한 프레임에 함께 바뀌면 맨 아래에 붙어 있던 대화가 떨어지고, 문턱 근처에서 끄는 동안 자리가 오락가락한다.
 */
function useTooNarrowForRight(): boolean {
  const [narrow, setNarrow] = useState(isNarrow);
  useEffect(() => {
    let timer = 0;
    const onResize = () => {
      window.clearTimeout(timer);
      if (isNarrow()) setNarrow(true);
      else timer = window.setTimeout(() => setNarrow(false), WINDOW_REST_MS);
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("resize", onResize);
    };
  }, []);
  return narrow;
}

/** 지금 그리는 자리. `under`는 키우기 전의 자리이고, 창이 좁으면 고른 자리와 상관없이 아래다. */
export function useDockAt(): { at: DockAt; under: DockPlace; movable: boolean } {
  const { prefs, max } = useDockPlace();
  const narrow = useTooNarrowForRight();
  const under = narrow ? "bottom" : prefs.place;
  return { at: max ? "max" : under, under, movable: !max && !narrow };
}

export function DockFrame({
  rootRef,
  at,
  under,
  movable,
  waiting,
  scheme,
  label,
  ghost,
  head,
  children,
  onKeyDown,
}: {
  rootRef: RefObject<HTMLElement>;
  at: DockAt;
  under: DockPlace;
  movable: boolean;
  /** 나누지 않은 판의 세션이 답을 기다린다: 판 전체에 신호색 테두리를 두른다. */
  waiting: boolean;
  /** 사람이 터미널의 밝기를 직접 골랐으면 그 값. 머리와 터미널이 한 색이라 판 전체에 건다. 앱을 따르면 없다. */
  scheme: "dark" | "light" | undefined;
  label: string;
  /** 머리를 끄는 동안 포인터를 따라다니는 이름표. */
  ghost: ReactNode;
  head: ReactNode;
  children: ReactNode;
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
}) {
  const formatMessage = useFormatMessage();
  const { prefs } = useDockPlace();
  const areaRef = useRef<HTMLDivElement>(null);
  const edgeRef = useRef<HTMLDivElement>(null);
  /** 지금 그리는 값. 끄는 동안은 저장된 값과 다르다. */
  const shown = useRef(prefs);
  const [over, setOver] = useState<DockPlace | "none" | null>(null);
  /** 머리를 끄는 중이면 그만두는 손. */
  const stopMove = useRef<(() => void) | null>(null);
  // 끄는 중에 키로 숨기면 놓는 사건은 판이 없는 창에 온다. 함께 그만두지 않으면 숨은 채로 자리가 바뀐다.
  useEffect(() => () => stopMove.current?.(), []);

  const paint = useCallback(() => {
    const area = areaRef.current;
    const shell = area?.parentElement;
    if (!area || !shell) return;
    const box = boxOf(area);
    const size = dockSize(shown.current, box);
    shell.style.setProperty("--dock-w", `${size.width}px`);
    shell.style.setProperty("--dock-h", `${size.height}px`);
    const right = under === "right";
    shell.toggleAttribute("data-terminal-tight", right && box.width > 0 && box.width - size.width - DOCK_GAP_PX < SIDE_BY_SIDE_PX);
    const share = right ? size.width / box.width : size.height / box.height;
    if (Number.isFinite(share)) edgeRef.current?.setAttribute("aria-valuenow", String(Math.round(share * 100)));
  }, [under]);

  useLayoutEffect(() => {
    const area = areaRef.current;
    const shell = area?.parentElement;
    if (!area || !shell) return;
    shell.dataset.terminal = under;
    paint();
    // 창이나 목록 열의 폭이 바뀌면 그리는 크기만 다시 자른다. 고른 크기는 그대로다.
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(paint);
    observer?.observe(area);
    return () => {
      observer?.disconnect();
      delete shell.dataset.terminal;
      // 끄는 중에 키로 숨기거나 자리가 바뀌면 끝내는 사건이 오지 않는다. 셸에 표지를 남기지 않는다.
      for (const mark of ["tight", "sizing", "moving"]) shell.removeAttribute(`data-terminal-${mark}`);
      shell.style.removeProperty("--dock-w");
      shell.style.removeProperty("--dock-h");
    };
  }, [paint, under]);

  useLayoutEffect(() => {
    const shell = areaRef.current?.parentElement;
    shell?.toggleAttribute("data-terminal-max", at === "max");
    return () => shell?.removeAttribute("data-terminal-max");
  }, [at]);

  useLayoutEffect(() => {
    shown.current = prefs;
    paint();
  }, [prefs, paint, at]);

  const box = () => boxOf(areaRef.current);
  const commit = (next: DockPrefs) => {
    if (next.width !== prefs.width || next.ratio !== prefs.ratio) setDockPrefs({ width: next.width, ratio: next.ratio });
  };

  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const edge = event.currentTarget;
    const shell = edge.parentElement;
    const area = box();
    const from = dockSize(prefs, area);
    const start = { x: event.clientX, y: event.clientY };
    let last = start;
    let frame = 0;
    const step = () => {
      frame = 0;
      const px = under === "right" ? from.width - (last.x - start.x) : from.height - (last.y - start.y);
      shown.current = last === start ? prefs : resizeDock(prefs, under, px, area);
      paint();
    };
    const move = (next: PointerEvent) => {
      last = { x: next.clientX, y: next.clientY };
      frame ||= requestAnimationFrame(step);
    };
    const end = (next: PointerEvent) => {
      edge.removeEventListener("pointermove", move);
      edge.removeEventListener("pointerup", end);
      edge.removeEventListener("pointercancel", end);
      shell?.removeAttribute("data-terminal-sizing");
      cancelAnimationFrame(frame);
      if (next.type === "pointerup" && last !== start) last = { x: next.clientX, y: next.clientY };
      step();
      commit(shown.current);
    };
    edge.setPointerCapture?.(event.pointerId);
    edge.addEventListener("pointermove", move);
    edge.addEventListener("pointerup", end);
    edge.addEventListener("pointercancel", end);
    shell?.setAttribute("data-terminal-sizing", "");
  };

  const onEdgeKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const [grow, less] = under === "right" ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"];
    if (event.key === grow || event.key === less) commit(nudgeDock(prefs, under, event.key === grow ? 1 : -1, box()));
    else if (event.key === "Enter") commit(toggleDockSize(prefs, under, box()));
    else return;
    event.preventDefault();
  };

  /** 머리의 빈 곳이나 탭을 끌면 놓을 자리 둘이 보인다. 조금 움직인 것은 누르기다. */
  const startMove = (event: ReactPointerEvent<HTMLElement>) => {
    const target = event.target as Element;
    // 머리에서 연 메뉴는 화면에서는 밖에 있어도 React에서는 머리의 자식이다.
    if (!movable || event.button !== 0 || !event.currentTarget.contains(target)) return;
    if (target.closest("button:not([role=tab])") !== null) return;
    const area = areaRef.current;
    const shell = area?.parentElement;
    if (!area || !shell) return;
    const zone = area.getBoundingClientRect();
    const start = { x: event.clientX, y: event.clientY };
    let last = start;
    let frame = 0;
    let moving = false;
    let place: DockPlace | null = null;
    const step = () => {
      frame = 0;
      moving ||= Math.hypot(last.x - start.x, last.y - start.y) >= DOCK_DRAG_THRESHOLD_PX;
      if (!moving) return;
      const point = { x: last.x - zone.left, y: last.y - zone.top };
      area.style.setProperty("--ghost-x", `${point.x}px`);
      area.style.setProperty("--ghost-y", `${point.y}px`);
      shell.setAttribute("data-terminal-moving", "");
      place = dockDropAt(point, zone);
      setOver(place ?? "none");
    };
    const move = (next: PointerEvent) => {
      last = { x: next.clientX, y: next.clientY };
      frame ||= requestAnimationFrame(step);
    };
    const stop = () => {
      stopMove.current = null;
      cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", drop);
      window.removeEventListener("pointercancel", stop);
      window.removeEventListener("keydown", cancel, true);
      shell.removeAttribute("data-terminal-moving");
      setOver(null);
    };
    const drop = (next: PointerEvent) => {
      last = { x: next.clientX, y: next.clientY };
      step();
      stop();
      if (!moving) return;
      // 탭을 잡고 끌었으면 놓는 순간의 누르기는 탭 고르기가 아니다.
      const swallow = (click: Event) => click.stopPropagation();
      window.addEventListener("click", swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener("click", swallow, true));
      if (place !== null && place !== prefs.place) setDockPrefs({ place });
    };
    const cancel = (key: KeyboardEvent) => {
      if (key.key !== "Escape" || !moving) return;
      key.preventDefault();
      key.stopPropagation();
      stop();
    };
    stopMove.current = stop;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", drop);
    window.addEventListener("pointercancel", stop);
    window.addEventListener("keydown", cancel, true);
  };

  return (
    <>
      <div ref={areaRef} aria-hidden className="local-dock-area" data-moving={over === null ? undefined : ""}>
        {over === null ? null : (
          <>
            <i className="local-dock-drop" data-at="right" data-on={over === "right" ? "" : undefined} />
            <i className="local-dock-drop" data-at="bottom" data-on={over === "bottom" ? "" : undefined} />
            <span
              data-testid="local-terminal-ghost"
              className="local-dock-ghost flex items-center gap-2 whitespace-nowrap rounded-lg bg-surface-raised px-3 py-2 text-meta font-semibold text-ink shadow-lg"
            >
              {ghost}
            </span>
          </>
        )}
      </div>
      {at === "max" ? null : (
        <div
          ref={edgeRef}
          role="separator"
          tabIndex={0}
          aria-orientation={under === "right" ? "vertical" : "horizontal"}
          aria-label={formatMessage(under === "right" ? "desktop.terminal.resizeWidth" : "desktop.terminal.resizeHeight")}
          aria-valuenow={50}
          aria-valuemin={0}
          aria-valuemax={100}
          data-testid="local-terminal-dock-edge"
          data-at={under}
          onPointerDown={startResize}
          onDoubleClick={() => commit(toggleDockSize(prefs, under, box()))}
          onKeyDown={onEdgeKey}
          className="local-dock-edge focus-visible:focus-ring"
        />
      )}
      <section
        ref={rootRef}
        aria-label={label}
        data-testid="local-terminal-dock"
        data-at={at}
        data-waiting={waiting ? "" : undefined}
        data-term-scheme={scheme}
        onKeyDown={onKeyDown}
        className="app-pane local-dock"
      >
        <header
          className="local-dock-head"
          data-movable={movable ? "" : undefined}
          data-testid="local-terminal-head"
          onPointerDown={startMove}
          // 빈 곳이나 탭을 눌러도 캐럿은 터미널에 남는다. 탭에 남으면 판을 끌어 옮기거나 메뉴를 닫은 뒤에 친 글이 아무 데도 가지 않고,
          // Backspace는 그 세션을 끝낸다. 탭을 고른 뒤의 캐럿은 `onPick`이 정하고, 키보드로는 여전히 탭에 닿는다.
          onMouseDown={(event) => {
            const target = event.target as Element;
            if (event.currentTarget.contains(target) && target.closest("button:not([role=tab])") === null) event.preventDefault();
          }}
        >
          {head}
        </header>
        {children}
      </section>
    </>
  );
}

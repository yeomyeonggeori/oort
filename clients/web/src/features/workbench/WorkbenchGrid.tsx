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
import { Columns2, Info, Maximize2, Minimize2, Radio, Rows2, Share2, TriangleAlert, X } from "lucide-react";
import { cn } from "@/design/lib/cn";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/design/ui/dropdown-menu";
import {
  WORKBENCH_GUTTER,
  WORKBENCH_NUDGE_STEP,
  canSplitPane,
  closePane,
  focusCycle,
  focusDirection,
  focusIndex,
  fitLayoutToSize,
  focusPane,
  nudgeSplit,
  paneIds,
  ratioBounds,
  resizeSplit,
  splitPane,
  toggleMaximize,
  toggleSplitRatio,
  type LayoutNode,
  type LayoutRefusal,
  type LayoutResult,
  type PaneId,
  type Size,
  type SplitAxis,
  type SplitNode,
  type WorkbenchLayout,
} from "@momo/core/features/workbench/layoutTree";
import {
  keyPlatformOf,
  resolveWorkbenchKey,
  type KeyPlatform,
  type WorkbenchCommand,
} from "@momo/core/features/workbench/keymap";
import type { LayoutStorageStatus } from "./useWorkbenchLayout";
import "./workbench.css";
import { IconButton } from "@/design/ui/icon-button";
import { Tooltip } from "@/design/ui/tooltip";

// Reading this as: 작업 공간 격자(파워 개발자 워크벤치) for internal team users on
// web+Tauri, density 7/10, motion 1/10.
//
// 격자는 트리를 그대로 그린다. 분할 하나 = flex 상자 하나(두 몫 + 경계). 최대화는
// 칸을 트리에서 빼지 않고 격자 전체를 덮게 한다. 다른 칸은 `invisible` + `inert`로
// 남아, 나중에 붙을 터미널(#2774)이 최대화 때문에 떨어졌다 붙지 않는다.

export interface WorkbenchPaneInfo {
  id: PaneId;
  /** 1부터. ⌃1..9의 번호와 같다. */
  index: number;
  focused: boolean;
  maximized: boolean;
}

export interface PaneStatusView {
  /** 머리에 그릴 표지. */
  mark: ReactNode;
  /** 표지의 글자(「응답 필요」 등). 칸의 접근 이름에 붙는다. */
  label: string;
  /**
   * 상태의 출처 한 줄(「Codex가 알린 상태예요」, ADR-0220 「에이전트 보고」). 그 프로그램이 스스로
   * 알린 상태일 때만 있다. 표지에 올리면 보이는 말이고, 읽기 도구에는 칸의 설명으로 간다.
   */
  source?: string | null;
  /**
   * 「응답 필요」: 칸에 신호색 테두리를 두르고 바닥 띠를 그린다(시안 ① `.pane.wait`
   * · `.pwait`). null이면 기다리지 않는다.
   */
  waiting: {
    line: string;
    keycap: string | null;
    mark: ReactNode;
    /**
     * 칸 안에 이미 기다리는 것을 그리는 칸(A 칸 권한 카드, #2779)은 바닥 띠를 그리지
     * 않는다. 테두리는 그대로다(격자에서 기다리는 칸을 찾는 표지).
     */
    inline?: boolean;
  } | null;
}

/**
 * 칸의 레인 표지(#2779, 제안서 §3.3 「L 칸과 A 칸은 머리 모양으로 구분한다」). 색이
 * 아니라 글과 아이콘으로 말한다. 글은 칸 폭이 넉넉할 때 보이고, 좁으면 아이콘만
 * 남는다(글은 칸의 접근 이름에 늘 있다).
 */
export interface PaneLaneView {
  kind: "local" | "agent";
  label: string;
  icon: ReactNode;
}

/**
 * 칸 머리의 공유 표지와 메뉴(#2867, 「채널에 공유」). 공유 중이면 표지가 머리에 늘 보이고
 * (호버 단추 묶음 밖이다: 누가 보고 있는지는 숨기지 않는다), 메뉴 단추는 다른 칸 단추와 같이
 * 호버·포커스 때 드러난다. 메뉴 항목은 호스트가 채운다.
 */
export interface PaneShareChrome {
  /** 「공유 중 · #채널」. 꺼져 있으면 null. */
  chip: string | null;
  /** 요약을 못 보냈다: 표지가 주의 색이다(글도 다르다). */
  chipWarn?: boolean;
  /** 메뉴 단추의 이름(「공유」). */
  menuLabel: string;
  menu: ReactNode;
}

export interface WorkbenchGridProps {
  layout: WorkbenchLayout;
  onLayoutChange: (next: WorkbenchLayout) => void;
  /** 칸 안의 내용. 없으면 빈 칸 안내를 그린다. 터미널은 #2774가 여기 넣는다. */
  renderPane?: (pane: WorkbenchPaneInfo) => ReactNode;
  /** 칸 머리 제목. 없으면 「칸 N」. */
  paneTitle?: (pane: WorkbenchPaneInfo) => string;
  /**
   * 칸 머리의 상태 표지(#2776). 제목 뒤, 칸 단추 앞에 선다. `label`은 칸의
   * 접근 이름에 붙는 상태 글자다(색·모양만으로 말하지 않는다).
   */
  paneStatus?: (pane: WorkbenchPaneInfo) => PaneStatusView | null;
  /** 칸 머리의 레인 표지(#2779). 없으면 그리지 않는다. */
  paneLane?: (pane: WorkbenchPaneInfo) => PaneLaneView | null;
  /** 칸 머리의 공유 표지와 메뉴(#2867). 없으면 그리지 않는다(A 칸·브라우저). */
  paneShare?: (pane: WorkbenchPaneInfo) => PaneShareChrome | null;
  storage?: LayoutStorageStatus;
  /** 기본은 `navigator.platform`으로 판정한다. */
  platform?: KeyPlatform;
  /** 격자 크기를 재지 않고 이 값을 쓴다(시험·캡처용). */
  size?: Size;
  /** 마지막 칸에서 닫기를 누르면 부른다. 없으면 거부 문구를 보인다. */
  onCloseLastPane?: () => void;
  /**
   * 칸을 닫기 전에 묻는다(#2774: 실행 중인 로컬 칸은 확인). 있으면 격자는
   * 닫지 않고 이것을 부르고, 호스트가 `close()`를 부를 때 닫는다. 마지막 칸이면
   * `close()`가 `onCloseLastPane`으로 간다.
   */
  onRequestClose?: (paneId: PaneId, close: () => void) => void;
  /**
   * 호스트의 알림 한 줄(#2774 도크: 새 세션 거부, 「응답 필요」 없음). 격자의
   * 상태 줄 자리에 뜬다. 상태 줄은 늘 있으므로 알림이 떠도 칸 높이가 바뀌지
   * 않는다(PTY 크기 변경 없음). 격자 자신의 거부 문구가 먼저다.
   */
  notice?: string | null;
  /**
   * 자리가 좁아 한 칸만 보일 때(cramped) 격자 문장 뒤에 붙일 호스트의 길(예: 도크의
   * 「⌃⇧` 전체 화면」). macOS 키캡으로 적는다.
   */
  crampedHelp?: string;
  /**
   * 호스트의 오래 가는 알림(도는 칸의 저장 실패 등). 좁은 자리 안내보다 뒤다:
   * 칸이 왜 사라졌는지가 먼저 읽혀야 한다. `notice`는 방금 한 일에 대한 답이라
   * 좁은 자리 안내보다 앞이다.
   */
  lingeringNotice?: string | null;
  label?: string;
  className?: string;
}

const REFUSAL_COPY: Partial<Record<LayoutRefusal, string>> = {
  "too-small": "칸이 좁아 더 나눌 수 없습니다. 칸을 닫거나 창을 넓히세요.",
  limit: "칸은 16개까지 둘 수 있습니다. 칸을 닫은 뒤 나누세요.",
  "last-pane": "마지막 칸이라 닫지 않았습니다.",
  "single-pane": "칸이 하나라 최대화할 칸이 없습니다. 먼저 칸을 나누세요.",
};

const STORAGE_COPY =
  "이 기기에 배치를 저장하지 못했습니다. 지금 배치는 쓸 수 있지만, 다시 열면 칸 하나로 돌아갑니다.";

const IDLE_HINT = "⌘D 오른쪽으로 분할 · ⌘⇧D 아래로 분할 · ⌘⌥화살표 칸 이동 · ⌘] 다음 칸 · ⌘⇧↵ 최대화";

function crampedHint(index: number, hidden: number, help: string | undefined): string {
  const ways = ["⌘] 다음 칸", ...(help ? [help] : []), "칸 닫기"].join(" · ");
  return `자리가 좁아 ${index}번 칸만 보입니다(칸 ${hidden}개 가려짐). ${ways}`;
}


function maximizedHint(index: number, hidden: number): string {
  return `${index}번 칸 최대화, 칸 ${hidden}개가 가려져 있습니다 · ⌘⇧↵ 되돌리기`;
}

function detectPlatform(): KeyPlatform {
  if (typeof navigator === "undefined") return "other";
  return keyPlatformOf(navigator.platform || navigator.userAgent);
}

/** `aria-keyshortcuts` 표기(「Meta+Shift+D」). */
function ariaKeys(platform: KeyPlatform, mac: string): string {
  const parts: string[] = [];
  if (mac.includes("⌘")) parts.push(platform === "mac" ? "Meta" : "Control");
  if (mac.includes("⌥")) parts.push("Alt");
  if (mac.includes("⇧")) parts.push("Shift");
  const last = mac.replace(/[⌘⌥⇧]/g, "");
  parts.push(last === "↵" ? "Enter" : last);
  return parts.join("+");
}

function modLabel(platform: KeyPlatform, mac: string): string {
  if (platform === "mac") return mac;
  return mac
    .replace(/⌘/g, "Ctrl+")
    .replace(/⌃/g, "Ctrl+")
    .replace(/⇧/g, "Shift+")
    .replace(/⌥/g, "Alt+")
    .replace(/↵/g, "Enter");
}

/** 격자 영역의 실제 크기. ResizeObserver가 없는 환경(jsdom)에서는 0×0. */
function useMeasuredSize(ref: RefObject<HTMLElement>, override: Size | undefined): Size {
  const [size, setSize] = useState<Size>({ width: 0, height: 0 });
  useLayoutEffect(() => {
    if (override) return;
    const node = ref.current;
    if (!node) return;
    const read = () => {
      const rect = node.getBoundingClientRect();
      setSize((prev) =>
        prev.width === rect.width && prev.height === rect.height
          ? prev
          : { width: rect.width, height: rect.height }
      );
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref, override]);
  return override ?? size;
}

export function WorkbenchGrid({
  layout,
  onLayoutChange,
  renderPane,
  paneTitle,
  paneStatus,
  paneLane,
  paneShare,
  storage = "ok",
  platform: platformProp,
  size: sizeOverride,
  onCloseLastPane,
  onRequestClose,
  notice: hostNotice = null,
  crampedHelp,
  lingeringNotice = null,
  label = "작업 공간 격자",
  className,
}: WorkbenchGridProps) {
  const areaRef = useRef<HTMLDivElement>(null);
  const size = useMeasuredSize(areaRef, sizeOverride);
  const platform = platformProp ?? detectPlatform();
  const [notice, setNotice] = useState<string | null>(null);
  const crampedRef = useRef(false);

  // 끌기 중 pointermove는 최신 배치를 봐야 한다(렌더를 기다리지 않는다).
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const sizeRef = useRef(size);
  sizeRef.current = size;

  const apply = useCallback(
    (result: LayoutResult, speak = true) => {
      if (result.ok) {
        setNotice(null);
        if (result.layout !== layoutRef.current) onLayoutChange(result.layout);
        return;
      }
      if (!speak) return;
      setNotice(REFUSAL_COPY[result.reason] ?? null);
    },
    [onLayoutChange]
  );

  const closeNow = useCallback(
    (id: PaneId) => {
      const result = closePane(layoutRef.current, id);
      if (!result.ok && result.reason === "last-pane" && onCloseLastPane) {
        onCloseLastPane();
        return;
      }
      apply(result);
    },
    [apply, onCloseLastPane]
  );

  const requestClose = useCallback(
    (id: PaneId) => {
      if (onRequestClose) onRequestClose(id, () => closeNow(id));
      else closeNow(id);
    },
    [closeNow, onRequestClose]
  );

  const run = useCallback(
    (command: WorkbenchCommand) => {
      const current = layoutRef.current;
      const s = sizeRef.current;
      switch (command.type) {
        case "split":
          return apply(splitPane(current, current.focused, command.axis, s));
        case "close":
          return requestClose(current.focused);
        case "toggle-maximize":
          // 자리가 좁아 이미 한 칸만 보인다. 최대화를 몰래 켜지 않는다(끄기는 된다).
          // 이유는 상태 줄의 좁은 자리 안내가 늘 말하고 있으므로 따로 남기지 않는다.
          if (crampedRef.current && current.maximized === null) return;
          return apply(toggleMaximize(current));
        case "focus-cycle":
          return apply(focusCycle(current, command.delta), false);
        case "focus-index":
          return apply(focusIndex(current, command.index), false);
        case "focus-direction":
          return apply(focusDirection(current, command.direction, s), false);
      }
    },
    [apply, requestClose]
  );

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented) return;
    const command = resolveWorkbenchKey(event, platform);
    if (command === null) return;
    // ⌘⇧↵는 앱의 「보내기」(⌘↵)와, ⌘D는 브라우저 북마크와 겹친다. 격자가 받은 키는
    // 여기서 끝낸다.
    event.preventDefault();
    event.stopPropagation();
    run(command);
  };

  // 포커스 칸이 바뀌면 DOM 포커스도 그 칸으로 옮긴다. 키가 계속 격자로 오고,
  // 화면 낭독기가 어느 칸인지 읽는다. 칸 안에 이미 포커스가 있으면 건드리지 않는다.
  const rootRef = useRef<HTMLDivElement>(null);
  const focusedOnce = useRef(false);
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    if (!focusedOnce.current) {
      focusedOnce.current = true;
      return;
    }
    const pane = Array.from(root.querySelectorAll<HTMLElement>("[data-pane-id]")).find(
      (node) => node.dataset.paneId === layout.focused
    );
    if (pane && !pane.contains(document.activeElement)) pane.focus({ preventScroll: true });
  }, [layout.focused, layout.maximized]);

  // 그리는 배치: 저장된 배치를 지금 크기에 맞춘 것(칸 최소 크기 보장). 저장된
  // 배치는 바꾸지 않는다. 너무 작으면 포커스 칸만 보인다(#2774 R5).
  const { layout: shown, cramped } = fitLayoutToSize(layout, size);
  crampedRef.current = cramped;
  const ids = paneIds(layout.root);
  const single = layout.root.kind === "pane";
  const crampedCopy = cramped
    ? modLabel(platform, crampedHint(ids.indexOf(shown.focused) + 1, ids.length - 1, crampedHelp))
    : null;
  // 순서: 방금 한 일에 대한 답(격자·호스트) > 좁은 자리 안내 > 오래 가는 알림 > 저장 실패.
  const message =
    notice ??
    hostNotice ??
    crampedCopy ??
    lingeringNotice ??
    (storage === "unavailable" ? STORAGE_COPY : null);
  const hint =
    layout.maximized !== null
      ? maximizedHint(ids.indexOf(layout.maximized) + 1, ids.length - 1)
      : IDLE_HINT;

  const ctx: RenderContext = {
    layout: shown,
    ids,
    size,
    platform,
    single,
    cramped,
    userMaximized: layout.maximized,
    renderPane,
    paneTitle,
    paneStatus,
    paneLane,
    paneShare,
    onFocusPane: (id) => apply(focusPane(layoutRef.current, id), false),
    onSplit: (id, axis) => apply(splitPane(layoutRef.current, id, axis, sizeRef.current)),
    onClose: requestClose,
    onMaximize: (id) => {
      if (cramped && layoutRef.current.maximized === null) return;
      apply(toggleMaximize(layoutRef.current, id));
    },
    onResize: (splitId, ratio) => apply(resizeSplit(layoutRef.current, splitId, ratio, sizeRef.current), false),
    onNudge: (splitId, delta) => apply(nudgeSplit(layoutRef.current, splitId, delta, sizeRef.current), false),
    onToggleRatio: (splitId) => apply(toggleSplitRatio(layoutRef.current, splitId, sizeRef.current), false),
  };

  return (
    <div
      ref={rootRef}
      role="group"
      aria-label={label}
      data-testid="workbench-grid"
      onKeyDown={onKeyDown}
      className={cn("group/wb flex h-full min-h-0 flex-col gap-2", className)}
    >
      <div
        ref={areaRef}
        data-testid="workbench-area"
        data-maximized={shown.maximized ?? undefined}
        data-cramped={cramped ? "" : undefined}
        className="relative isolate flex min-h-0 min-w-0 flex-1"
      >
        <NodeView node={shown.root} ctx={ctx} />
      </div>
      {/* 알림(거부·저장 실패)만 live 영역에 둔다. 단축키 안내는 알림이 사라질
          때마다 다시 읽히지 않게 밖에 둔다. */}
      <div
        data-testid="workbench-status"
        className={cn(
          "flex min-h-control-sm items-center gap-2 px-2 text-meta",
          message ? "text-ink" : "text-ink-muted"
        )}
      >
        {message ? <Info aria-hidden className="size-4 shrink-0 text-icon" /> : null}
        {/* 알림 문장은 자르지 않는다: 다음 행동까지 읽혀야 한다. 좁으면 줄을 바꾼다. */}
        <p
          role="status"
          aria-live="polite"
          data-testid="workbench-notice"
          className={cn("min-w-0 break-keep py-1", !message && "sr-only")}
        >
          {message ?? ""}
        </p>
        {message ? null : <p className="min-w-0 truncate">{modLabel(platform, hint)}</p>}
      </div>
    </div>
  );
}

interface RenderContext {
  /** 자리가 좁아 포커스 칸만 보인다(최대화 단추가 할 일이 없다). */
  cramped: boolean;
  /** 사람이 최대화한 칸(저장 배치). 단추의 눌림은 이것만 말한다. */
  userMaximized: PaneId | null;
  layout: WorkbenchLayout;
  ids: PaneId[];
  size: Size;
  platform: KeyPlatform;
  single: boolean;
  renderPane?: (pane: WorkbenchPaneInfo) => ReactNode;
  paneTitle?: (pane: WorkbenchPaneInfo) => string;
  paneStatus?: (pane: WorkbenchPaneInfo) => PaneStatusView | null;
  paneLane?: (pane: WorkbenchPaneInfo) => PaneLaneView | null;
  paneShare?: (pane: WorkbenchPaneInfo) => PaneShareChrome | null;
  onFocusPane: (id: PaneId) => void;
  onSplit: (id: PaneId, axis: SplitAxis) => void;
  onClose: (id: PaneId) => void;
  onMaximize: (id: PaneId) => void;
  onResize: (splitId: string, ratio: number) => void;
  onNudge: (splitId: string, delta: number) => void;
  onToggleRatio: (splitId: string) => void;
}

function NodeView({ node, ctx }: { node: LayoutNode; ctx: RenderContext }) {
  if (node.kind === "pane") return <PaneView id={node.id} ctx={ctx} />;
  return <SplitView split={node} ctx={ctx} />;
}

/** 몫을 `--wb-share`로 건다. style 속성 대신 CSSOM(SKILL §1). */
function useShare(ref: RefObject<HTMLElement>, share: number) {
  useLayoutEffect(() => {
    ref.current?.style.setProperty("--wb-share", String(share));
  }, [ref, share]);
}

function SplitView({ split, ctx }: { split: SplitNode; ctx: RenderContext }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const firstRef = useRef<HTMLDivElement>(null);
  const secondRef = useRef<HTMLDivElement>(null);
  useShare(firstRef, split.ratio);
  useShare(secondRef, 1 - split.ratio);
  return (
    <div ref={boxRef} className="wb-split" data-axis={split.axis} data-split-id={split.id}>
      <div ref={firstRef} className="wb-share">
        <NodeView node={split.first} ctx={ctx} />
      </div>
      <Splitter split={split} boxRef={boxRef} ctx={ctx} />
      <div ref={secondRef} className="wb-share">
        <NodeView node={split.second} ctx={ctx} />
      </div>
    </div>
  );
}

/**
 * 경계 손잡이. Radix에 창 분할 프리미티브가 없어 손으로 그린다(끌기, 더블클릭
 * 두 단계 토글, 화살표 키 조절). WAI-ARIA 창 분할자(focusable separator) 모양이다.
 */
function Splitter({
  split,
  boxRef,
  ctx,
}: {
  split: SplitNode;
  boxRef: RefObject<HTMLDivElement>;
  ctx: RenderContext;
}) {
  const row = split.axis === "row";
  const bounds = ratioBounds(ctx.layout, split.id, ctx.size);
  const [dragging, setDragging] = useState(false);
  const hidden = ctx.layout.maximized !== null;

  const ratioAt = (event: ReactPointerEvent<HTMLDivElement>): number | null => {
    const box = boxRef.current?.getBoundingClientRect();
    if (!box) return null;
    const length = (row ? box.width : box.height) - WORKBENCH_GUTTER;
    if (length <= 0) return null;
    const offset = (row ? event.clientX - box.left : event.clientY - box.top) - WORKBENCH_GUTTER / 2;
    return offset / length;
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDragging(true);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    const ratio = ratioAt(event);
    if (ratio !== null) ctx.onResize(split.id, ratio);
  };
  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    setDragging(false);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return; // 격자 키에 넘긴다
    const back = row ? "ArrowLeft" : "ArrowUp";
    const forward = row ? "ArrowRight" : "ArrowDown";
    if (event.key === back || event.key === forward) {
      event.preventDefault();
      event.stopPropagation();
      ctx.onNudge(split.id, event.key === back ? -WORKBENCH_NUDGE_STEP : WORKBENCH_NUDGE_STEP);
    } else if (event.key === "Home" && bounds) {
      event.preventDefault();
      ctx.onResize(split.id, bounds.min);
    } else if (event.key === "End" && bounds) {
      event.preventDefault();
      ctx.onResize(split.id, bounds.max);
    } else if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      ctx.onToggleRatio(split.id);
    }
  };

  return (
    <div
      role="separator"
      tabIndex={hidden ? -1 : 0}
      aria-orientation={row ? "vertical" : "horizontal"}
      aria-label={row ? "왼쪽과 오른쪽 칸 크기 조절" : "위와 아래 칸 크기 조절"}
      aria-valuenow={Math.round(split.ratio * 100)}
      aria-valuemin={bounds ? Math.round(bounds.min * 100) : undefined}
      aria-valuemax={bounds ? Math.round(bounds.max * 100) : undefined}
      data-testid="workbench-splitter"
      data-split-id={split.id}
      data-dragging={dragging ? "" : undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={() => ctx.onToggleRatio(split.id)}
      onKeyDown={onKeyDown}
      className={cn(
        "group flex shrink-0 touch-none select-none items-center justify-center focus-visible:focus-ring",
        row ? "w-2 cursor-col-resize" : "h-2 cursor-row-resize",
        hidden && "invisible"
      )}
    >
      <span
        aria-hidden
        className={cn(
          "bg-line-strong transition-colors group-hover:bg-ink-muted",
          row ? "h-full w-px" : "h-px w-full",
          dragging && "bg-ink-muted"
        )}
      />
    </div>
  );
}

function PaneView({ id, ctx }: { id: PaneId; ctx: RenderContext }) {
  const { layout, platform } = ctx;
  const index = ctx.ids.indexOf(id) + 1;
  const focused = layout.focused === id;
  const maximized = layout.maximized === id;
  const covered = layout.maximized !== null && !maximized;
  const userMaximized = ctx.userMaximized === id;
  const info: WorkbenchPaneInfo = { id, index, focused, maximized };
  const title = ctx.paneTitle?.(info) ?? `칸 ${index}`;
  const status = ctx.paneStatus?.(info) ?? null;
  const lane = ctx.paneLane?.(info) ?? null;
  const share = ctx.paneShare?.(info) ?? null;
  const waiting = status?.waiting ?? null;
  const ref = useRef<HTMLElement>(null);

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    if (covered) node.setAttribute("inert", "");
    else node.removeAttribute("inert");
  }, [covered]);

  const canRight = canSplitPane(layout, id, "row", ctx.size).ok;
  const canDown = canSplitPane(layout, id, "column", ctx.size).ok;

  return (
    <section
      ref={ref}
      tabIndex={-1}
      aria-label={`${index}번 칸, ${lane ? `${lane.label}, ` : ""}${title}${status ? `, ${status.label}` : ""}`}
      aria-description={status?.source ?? undefined}
      data-pane-id={id}
      data-testid="workbench-pane"
      data-focused={focused ? "" : undefined}
      data-waiting={waiting ? "" : undefined}
      data-maximized={maximized ? "" : undefined}
      onPointerDownCapture={() => {
        if (!focused) ctx.onFocusPane(id);
      }}
      onFocusCapture={() => {
        if (!focused) ctx.onFocusPane(id);
      }}
      className={cn(
        // #3279: 카드 테두리·둥근 모서리 없음. 칸 사이는 얇은 구분선(Splitter)이
        // 가른다. 신호색은 「응답 필요」 칸만 쓴다(workbench.css `.wb-waiting`).
        // 활성 칸은 머리 글자만 진해지고, 격자가 포커스를 가질 때 안쪽 가는 선이 붙는다.
        "group/pane flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface",
        maximized && "wb-maximized",
        waiting && "wb-waiting",
        covered && "invisible"
      )}
    >
      <header className="@container flex h-control-sm shrink-0 items-center gap-2 pl-3 pr-1">
        <span
          data-numeric
          className={cn(
            "font-mono text-meta",
            focused ? "text-ink" : "text-ink-muted"
          )}
        >
          {index}
        </span>
        {lane ? (
          <span
            aria-hidden
            data-lane={lane.kind}
            data-testid="workbench-pane-lane"
            title={lane.label}
            className={cn(
              "flex shrink-0 items-center gap-1 text-timestamp font-semibold [&_svg]:size-3",
              lane.kind === "agent" ? "text-agent" : "text-ink-muted"
            )}
          >
            {lane.icon}
            <span className="hidden @sm:inline">{lane.label}</span>
          </span>
        ) : null}
        <span
          title={title}
          className={cn(
            "min-w-0 flex-1 truncate text-meta",
            focused ? "font-medium text-ink" : "text-ink-muted"
          )}
        >
          {title}
        </span>
        {/* 공유 표지(#2867): 공유 중인 칸은 팀이 보고 있다는 사실을 머리에 늘 둔다. 호버 단추
            묶음 밖이라 숨지 않는다. 좁은 칸(머리 폭 20rem 미만)에서는 아이콘만 남고 글은
            칸의 접근 이름 대신 title이 말한다. */}
        {share?.chip ? (
          <span
            data-testid="workbench-pane-share-chip"
            data-warn={share.chipWarn ? "" : undefined}
            title={share.chip}
            className={cn(
              // 신호색은 「응답 필요」 칸만 쓴다(workbench.css): 공유 표지는 잉크색과 글로 말한다.
              "flex min-w-0 max-w-[40%] shrink items-center gap-1 text-timestamp font-semibold text-ink [&_svg]:size-3 [&_svg]:shrink-0"
            )}
          >
            {share.chipWarn ? <TriangleAlert aria-hidden /> : <Radio aria-hidden />}
            <span className="hidden truncate @sm:inline">{share.chip}</span>
            <span className="sr-only @sm:hidden">{share.chip}</span>
          </span>
        ) : null}
        {/* 상태 글자는 칸의 접근 이름에 이미 있다. 표지는 모양만(design-review N3). */}
        {status ? (
          <span
            aria-hidden
            data-testid="workbench-pane-status"
            title={status.source ? `${status.label} · ${status.source}` : status.label}
            className="flex shrink-0 items-center"
          >
            {status.mark}
          </span>
        ) : null}
        {/* #3279: 단추는 호버·포커스·최대화 때만 보인다. DOM에는 항상 있어 Tab으로
            닿고(단추에 키보드 포커스가 오면 has-[:focus-visible]로 드러난다. 터미널이 쥔 포커스는
            이 묶음 밖이라 활성 칸이라고 늘 보이지는 않는다), 숨은 동안은 포인터를
            받지 않는다. 터치(hover: none)에는 호버가 없으니 늘 보인다. 단축키는 그대로다. */}
        <span
          data-testid="workbench-pane-actions"
          className="flex shrink-0 items-center opacity-0 pointer-events-none transition-opacity group-hover/pane:pointer-events-auto group-hover/pane:opacity-100 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100 has-[[data-state=open]]:pointer-events-auto has-[[data-state=open]]:opacity-100 group-data-[maximized]/pane:pointer-events-auto group-data-[maximized]/pane:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100 motion-reduce:transition-none"
        >
          {share ? (
            <DropdownMenu>
              <Tooltip label={share.menuLabel} side="bottom" className={!share.chip ? "hidden @xs:inline-flex" : undefined}>
                <DropdownMenuTrigger asChild>
                  <IconButton
                    size="sm"
                    label={share.menuLabel}
                    tooltip={false}
                    data-testid="workbench-pane-share-menu"
                    // 공유 중인 칸은 좁아도 끄는 길을 접지 않는다(공유가 켜진 칸을 끌 방법이 머리에서 사라지면 안 된다).
                    className={cn(PANE_BUTTON_CLASS, !share.chip && "hidden @xs:inline-flex")}
                  >
                    <Share2 aria-hidden="true" />
                  </IconButton>
                </DropdownMenuTrigger>
              </Tooltip>
              <DropdownMenuContent align="end" data-testid="workbench-pane-share-items">
                {share.menu}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          <PaneButton
            label="오른쪽으로 분할"
            platform={platform}
            keycap="⌘D"
            narrowHidden
            disabled={!canRight}
            onClick={() => ctx.onSplit(id, "row")}
          >
            <Columns2 />
          </PaneButton>
          <PaneButton
            label="아래로 분할"
            platform={platform}
            keycap="⌘⇧D"
            narrowHidden
            disabled={!canDown}
            onClick={() => ctx.onSplit(id, "column")}
          >
            <Rows2 />
          </PaneButton>
          <PaneButton
            label={userMaximized ? "최대화 끄기" : "칸 최대화"}
            platform={platform}
            keycap="⌘⇧↵"
            disabled={ctx.single || (ctx.cramped && !userMaximized)}
            disabledReason={ctx.cramped && !userMaximized ? "자리가 좁아 지금은 한 칸만 보입니다" : undefined}
            pressed={userMaximized}
            onClick={() => ctx.onMaximize(id)}
          >
            {userMaximized ? <Minimize2 /> : <Maximize2 />}
          </PaneButton>
          <PaneButton
            label="칸 닫기"
            platform={platform}
            keycap="⌘W"
            disabled={ctx.single}
            onClick={() => ctx.onClose(id)}
          >
            <X />
          </PaneButton>
        </span>
      </header>
      <div className="flex min-h-0 flex-1 flex-col">
        {ctx.renderPane ? ctx.renderPane(info) : <EmptyPane />}
      </div>
      {waiting && !waiting.inline ? (
        // 시안 ① `.pwait`: 칸 바닥의 띠. 무엇을 기다리는지와 그리로 가는 키.
        <p
          data-testid="workbench-pane-waiting"
          className="flex shrink-0 items-center gap-2 bg-signal-soft px-2 py-1 text-meta font-semibold text-signal-text"
        >
          <span aria-hidden className="flex shrink-0 items-center">
            {waiting.mark}
          </span>
          <span className="min-w-0 flex-1 truncate">{waiting.line}</span>
          {waiting.keycap ? (
            <kbd className="shrink-0 font-mono text-timestamp font-medium">{modLabel(platform, waiting.keycap)}</kbd>
          ) : null}
        </p>
      ) : null}
    </section>
  );
}

const PANE_BUTTON_CLASS =
  "inline-flex size-control-sm shrink-0 items-center justify-center rounded-md text-ink-muted press hover:bg-surface-hover hover:text-ink focus-visible:focus-ring aria-disabled:opacity-50 aria-disabled:hover:bg-transparent aria-disabled:hover:text-ink-muted [&_svg]:size-4";

function PaneButton({
  label,
  platform,
  keycap,
  disabled,
  disabledReason,
  pressed,
  narrowHidden,
  onClick,
  children,
}: {
  label: string;
  platform: KeyPlatform;
  /**
   * macOS 표기. 다른 플랫폼은 Ctrl로 바꿔 보인다. 칸 닫기(⌘W)는 #2774 debug
   * 앱(번들, WKWebView)에서 실측했다: 창이 닫히지 않고 격자가 받아 칸 닫기
   * 확인을 띄운다. 격자는 데스크탑 도크에만 붙으므로(브라우저 탭에는 도크가
   * 없다) 브라우저의 ⌘W 예약과 부딪히지 않는다.
   */
  keycap?: string;
  disabled?: boolean;
  /** 꺼진 이유. 툴팁에 붙는다. */
  disabledReason?: string;
  /** 좁은 칸(머리 폭 20rem 미만)에서는 숨겨 제목 자리를 남긴다. 키는 그대로 된다. */
  narrowHidden?: boolean;
  pressed?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    // 꺼진 버튼도 누를 수 있게 둔다(aria-disabled). 누르면 연산이 거부 이유를
    // 상태 줄에 말한다. `disabled`는 포인터를 막아 툴팁도 이유도 보이지 않는다.
    <IconButton
      size="sm"
      label={label}
      tooltip={(keycap ? `${label} (${modLabel(platform, keycap)})` : label) + (disabledReason ? `: ${disabledReason}` : "")}
      tooltipSide="bottom"
      tooltipClassName={narrowHidden ? "hidden @xs:inline-flex" : undefined}
      aria-keyshortcuts={keycap ? ariaKeys(platform, keycap) : undefined}
      aria-pressed={pressed}
      aria-disabled={disabled || undefined}
      onClick={onClick}
      className={cn(PANE_BUTTON_CLASS, narrowHidden && "hidden @xs:inline-flex")}
    >
      {children}
    </IconButton>
  );
}

function EmptyPane() {
  return (
    <div className="flex flex-1 items-start p-4">
      <p className="text-body text-ink-muted">빈 칸입니다. 세션을 열면 여기 보입니다.</p>
    </div>
  );
}

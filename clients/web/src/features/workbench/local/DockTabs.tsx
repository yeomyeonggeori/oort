import {
  useCallback,
  useLayoutEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { ChevronDown, Columns2, Plus, Radio, Rows2, TriangleAlert, X } from "lucide-react";
import type { PaneMark } from "@momo/core/features/workbench/paneStatus";
import type { PaneId, SplitAxis } from "@momo/core/features/workbench/layoutTree";
import { cn } from "@/design/lib/cn";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/design/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/design/ui/dropdown-menu";
import { IconButton } from "@/design/ui/icon-button";
import { Tooltip } from "@/design/ui/tooltip";
import { SessionStateChip } from "@/features/sidebar/SessionStateChip";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { NEW_SESSION_KEY, stateWord } from "./dockWords";

// Reading this as: 대화 옆 터미널의 탭 줄 for internal team users on Tauri desktop, density 7/10, motion 0/10.
//
// 세션마다 탭 하나다. 차례는 세션 배치의 차례이고 ⌃1..9의 번호와 같다. 보이는 세션은 `aria-selected`이고(나누면 여럿) 진한 글자다.
// 탭의 ×와 Delete는 끝내기다. 숨은 세션의 상태와 공유도 여기서 보인다: 누가 보고 있는지, 무엇이 답을 기다리는지는
// 안 보이는 칸에서도 숨기지 않는다.
//
// 자리가 모자라면(`data-tight`) 지금 탭만 이름을 보이고 나머지는 그림과 점만 남는다. 이름은 올리면 뜨는 풍선과 ⌄ 목록에 다 있다.

export interface DockTab {
  id: PaneId;
  /** 이름 · 폴더 · 상태 · 레인 · 공유를 한 줄로. 접근성 이름이다. */
  summary: string;
  /** 같은 조각을 풍선의 구두점으로 이은 것. */
  tip: string;
  name: string;
  /** 시작한 폴더의 이름. 홈이면 null. */
  folder: string | null;
  icon: ReactNode;
  /** 그리는 상태(`dockWords.drawnMark`). 쉬는지 도는지 알 수 없는 셸과, 앱을 다시 켠 뒤 아직 열지 않은 세션은 없다. */
  mark: PaneMark | undefined;
  /** 무엇을 기다리는지, 아니면 상태의 출처. */
  detail: string | null;
  /** 이 기기에서 돌지 않는 세션(에이전트 칸). ×는 탭만 닫고, 하던 일은 그 호스트에서 이어진다. */
  remote: boolean;
  /** 「공유 중 · #채널」. 꺼져 있으면 null. */
  shared: string | null;
  shareFailed: boolean;
}

/** 세션 하나에 할 수 있는 일. 탭의 오른쪽 누르기가 모두, ⌄ 목록이 그 가운데 공유를 그린다. */
export interface DockTabAction {
  id: string;
  label: string;
  disabled?: boolean;
  danger?: boolean;
  onSelect: () => void;
}

/** 그 세션을 보이는 칸의 DOM id. */
export function dockPaneDomId(id: PaneId): string {
  return `dock-pane-${id}`;
}

export function ShareMark({ tab }: { tab: DockTab }) {
  if (tab.shared === null) return null;
  const Icon = tab.shareFailed ? TriangleAlert : Radio;
  return <Icon aria-hidden data-testid="local-terminal-shared" className="size-3 shrink-0 text-ink" />;
}

/** 탭 · 이름 줄 · 목록이 함께 쓰는 세션의 그림 칸(16, 그림 15). */
export function SessionIcon({ children }: { children: ReactNode }) {
  return (
    <span aria-hidden className="dock-mark">
      {children}
    </span>
  );
}

/** 탭과 단추 사이에 늘 남기는 빈 곳. 여기를 잡고 판을 옮긴다. */
const HEAD_SPACE = 12;

/** 이름을 모두 보인 탭의 폭의 합. 좁은 모습을 잠깐 풀고 잰다(그리기 전이라 보이지 않는다). */
function naturalWidth(strip: HTMLElement): number {
  const tight = strip.hasAttribute("data-tight");
  if (tight) strip.removeAttribute("data-tight");
  let width = 0;
  for (const tab of strip.children) width += (tab as HTMLElement).offsetWidth;
  if (tight) strip.setAttribute("data-tight", "");
  return width;
}

const pxOf = (value: string) => Number.parseFloat(value) || 0;

/** 머리에서 탭이 쓸 수 있는 폭: 머리의 폭에서 여백 · 단추 · 빈 곳을 뺀 것. */
function roomFor(strip: HTMLElement): number {
  const head = strip.parentElement;
  if (head === null) return Infinity;
  const style = getComputedStyle(head);
  const gap = pxOf(style.columnGap);
  let room = head.clientWidth - pxOf(style.paddingLeft) - pxOf(style.paddingRight) - HEAD_SPACE;
  for (const part of head.children) {
    if (part === strip) continue;
    const box = part as HTMLElement;
    if (!box.classList.contains("local-dock-space")) room -= box.offsetWidth + pxOf(getComputedStyle(box).marginLeft);
    room -= gap;
  }
  return room;
}

export function DockTabs({
  tabs,
  shown,
  focused,
  actionsOf,
  onPick,
  onEnd,
  onMenuClose,
}: {
  tabs: readonly DockTab[];
  shown: readonly PaneId[];
  focused: PaneId;
  actionsOf: (id: PaneId) => readonly DockTabAction[];
  onPick: (id: PaneId) => void;
  onEnd: (id: PaneId) => void;
  /** 탭의 메뉴에서 골랐거나 밖을 눌러 닫았다: 캐럿을 둘 곳을 정한다. */
  onMenuClose: (event: Event) => void;
}) {
  const formatMessage = useFormatMessage();
  const strip = useRef<HTMLDivElement>(null);
  /** 메뉴를 Esc로 닫았다: Radix가 캐럿을 메뉴를 열기 전의 자리로 돌려준다. */
  const escaped = useRef(false);
  const one = tabs.length === 1;

  // 탭의 폭은 탭이 바뀔 때만 재고, 폭을 끄는 동안에는 견주기만 한다. React는 다시 그리지 않는다.
  const natural = useRef(0);
  const settle = useCallback(() => {
    const el = strip.current;
    if (el === null) return;
    el.toggleAttribute("data-tight", natural.current > roomFor(el));
    // 그림만으로도 넘치면 지금 탭이 보이게 민다(나머지는 ⌄ 목록에 있다).
    const now = el.querySelector<HTMLElement>(".dock-tab[data-now]");
    if (now !== null && el.scrollWidth > el.clientWidth) {
      const left = now.offsetLeft - el.offsetLeft;
      el.scrollLeft = Math.min(Math.max(el.scrollLeft, left + now.offsetWidth - el.clientWidth), left);
    }
  }, []);
  const look = tabs.map((tab) => [tab.id, tab.name, tab.folder, tab.mark === "waiting", tab.shared !== null].join()).join("|");
  useLayoutEffect(() => {
    const el = strip.current;
    if (el === null) return;
    natural.current = naturalWidth(el);
    settle();
  }, [look, focused, shown, settle]);
  useLayoutEffect(() => {
    const el = strip.current;
    const head = el?.parentElement;
    if (!el || !head || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(settle);
    observer.observe(head);
    // 앱의 글자 크기를 바꾸면 이름의 폭이 달라진다.
    const scale = new MutationObserver(() => {
      natural.current = naturalWidth(el);
      settle();
    });
    scale.observe(document.documentElement, { attributes: true, attributeFilter: ["data-font-size", "data-font-sans"] });
    return () => {
      observer.disconnect();
      scale.disconnect();
    };
  }, [settle]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLElement>("[role=tab]")];
    const at = buttons.indexOf(document.activeElement as HTMLElement);
    if (at === -1) return;
    const step = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: buttons.length - 1 }[event.key];
    if (step !== undefined) buttons[(step + buttons.length) % buttons.length]?.focus();
    else if (event.key === "Delete" || event.key === "Backspace") onEnd(tabs[at]!.id);
    else return;
    event.preventDefault();
  };

  return (
    <div
      ref={strip}
      role="tablist"
      aria-label={formatMessage("desktop.terminal.sessions")}
      // 나누면 보이는 탭이 여럿이다.
      aria-multiselectable={shown.length > 1 ? true : undefined}
      onKeyDown={onKeyDown}
      className="dock-tabs"
    >
      {tabs.map((tab) => {
        const now = tab.id === focused;
        const visible = shown.includes(tab.id);
        return (
          <ContextMenu key={tab.id}>
            <ContextMenuTrigger asChild>
              <div role="presentation" className="dock-tab" data-now={now ? "" : undefined} data-shown={visible ? "" : undefined}>
                {/* 탭 줄이 넘친 탭을 자르므로 알약은 창 기준으로 그린다. */}
                <Tooltip
                  label={tab.tip}
                  side="bottom"
                  portal
                  className="w-full min-w-0"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={visible}
                    aria-controls={visible ? dockPaneDomId(tab.id) : undefined}
                    aria-label={tab.summary}
                    aria-keyshortcuts={one ? undefined : "Delete"}
                    tabIndex={now ? 0 : -1}
                    data-testid="local-terminal-tab"
                    data-session={tab.id}
                    data-now={now ? "" : undefined}
                    onClick={() => onPick(tab.id)}
                    className="dock-tab-button rounded-md press focus-visible:focus-ring"
                  >
                    <SessionIcon>{tab.icon}</SessionIcon>
                    <span className="dock-tab-name">{tab.name}</span>
                    {one && tab.folder !== null ? <span className="dock-folder">{tab.folder}</span> : null}
                    <ShareMark tab={tab} />
                    {tab.mark === "waiting" ? <span aria-hidden data-testid="local-terminal-waiting" className="dock-dot" /> : null}
                  </button>
                </Tooltip>
                {one ? null : (
                  <button
                    type="button"
                    // 키보드로는 탭에서 Delete, 터미널에서 ⌘W다. 탭마다 멈출 자리를 하나 더 만들지 않는다.
                    tabIndex={-1}
                    aria-label={formatMessage(tab.remote ? "desktop.terminal.closeNamed" : "desktop.terminal.endNamed", { name: tab.name })}
                    data-testid="local-terminal-tab-end"
                    onClick={() => onEnd(tab.id)}
                    className="dock-tab-end rounded-sm bg-surface-pressed text-ink press"
                  >
                    <X aria-hidden className="size-3" />
                  </button>
                )}
              </div>
            </ContextMenuTrigger>
            <ContextMenuContent
              data-testid="local-terminal-tab-menu"
              onEscapeKeyDown={() => {
                escaped.current = true;
              }}
              onCloseAutoFocus={(event) => {
                if (!escaped.current) onMenuClose(event);
                escaped.current = false;
              }}
            >
              {actionsOf(tab.id).map((action) => (
                <ContextMenuItem
                  key={action.id}
                  disabled={action.disabled}
                  tone={action.danger ? "danger" : undefined}
                  onSelect={action.onSelect}
                  data-testid={`local-terminal-tab-${action.id}`}
                >
                  {action.label}
                </ContextMenuItem>
              ))}
            </ContextMenuContent>
          </ContextMenu>
        );
      })}
    </div>
  );
}

/** 목록의 세션 한 줄: 그림 · 이름 · 상태. 쉬고 있으면 상태 대신 폴더다. ⌄ 목록과 창 머리의 알약이 함께 쓴다. */
export function DockSessionRow({
  tab,
  shown,
  onSelect,
  testId,
}: {
  tab: DockTab;
  /** 지금 보이는 세션이다. */
  shown: boolean;
  onSelect: () => void;
  testId: string;
}) {
  const formatMessage = useFormatMessage();
  const quiet = tab.mark === undefined || tab.mark === "idle";
  return (
    <DropdownMenuItem
      aria-label={tab.summary}
      onSelect={onSelect}
      className={cn("min-w-0 flex-1", shown ? "font-semibold" : "font-medium")}
      data-testid={testId}
      data-session={tab.id}
    >
      <SessionIcon>{tab.icon}</SessionIcon>
      <span className="min-w-0 flex-1 truncate">{tab.name}</span>
      <ShareMark tab={tab} />
      {!quiet ? (
        <SessionStateChip status={tab.mark!} label={stateWord(formatMessage, tab.mark!)} />
      ) : tab.folder !== null ? (
        <span className="dock-folder">{tab.folder}</span>
      ) : null}
    </DropdownMenuItem>
  );
}

/** 탭 끝의 ⌄(⌘J): 모든 세션과 「나란히 보기」, 새 세션, 지금 세션의 공유. */
export function DockSessionMenu({
  tabs,
  shown,
  axis,
  canBeside,
  actions,
  open,
  onOpenChange,
  onPick,
  onBeside,
  onNew,
  onCloseAutoFocus,
}: {
  tabs: readonly DockTab[];
  shown: readonly PaneId[];
  /** 나란히 놓일 방향. 단추의 그림이 이것을 말한다. */
  axis: SplitAxis;
  /** 셋을 채우지 않았다. */
  canBeside: boolean;
  actions: readonly DockTabAction[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (id: PaneId) => void;
  onBeside: (id: PaneId) => void;
  onNew: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const formatMessage = useFormatMessage();
  const Beside = axis === "column" ? Rows2 : Columns2;
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <IconButton
          size="xs"
          label={formatMessage("desktop.terminal.sessionList")}
          tooltipSide="bottom"
          tooltipShortcut={["⌘", "J"]}
          aria-keyshortcuts="Meta+J"
          data-testid="local-terminal-jump"
          // 세션이 하나면 목록에 고를 것이 없다. 단추는 숨고, ⌘J나 Tab으로 닿으면 보인다.
          className={cn("dock-button rounded-md", tabs.length === 1 && "dock-button-lone")}
        >
          <ChevronDown aria-hidden="true" />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent data-testid="local-terminal-jump-list" className="dock-menu-list" onCloseAutoFocus={onCloseAutoFocus}>
        {tabs.map((tab) => (
          <div key={tab.id} role="none" className="flex items-center">
            <DockSessionRow tab={tab} shown={shown.includes(tab.id)} onSelect={() => onPick(tab.id)} testId="local-terminal-jump-row" />
            {canBeside && !shown.includes(tab.id) ? (
              <DropdownMenuItem
                aria-label={formatMessage("desktop.terminal.besideNamed", { name: tab.name })}
                onSelect={() => onBeside(tab.id)}
                className="dock-beside justify-center px-0 text-ink-muted"
                data-testid="local-terminal-beside-row"
              >
                <Beside aria-hidden />
              </DropdownMenuItem>
            ) : null}
          </div>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onNew} data-testid="local-terminal-list-new">
          <Plus aria-hidden className="size-4 shrink-0 text-ink-muted" />
          {formatMessage("desktop.terminal.newSession")}
          <span className="ml-auto pl-4 text-meta text-ink-muted">{NEW_SESSION_KEY}</span>
        </DropdownMenuItem>
        {actions.length > 0 ? <DropdownMenuSeparator /> : null}
        {actions.map((action) => (
          <DropdownMenuItem
            key={action.id}
            disabled={action.disabled}
            tone={action.danger ? "danger" : undefined}
            onSelect={action.onSelect}
            data-testid={`local-terminal-now-${action.id}`}
          >
            {action.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

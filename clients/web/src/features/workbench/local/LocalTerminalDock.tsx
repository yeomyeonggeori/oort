import { uuidEq } from "@momo/core/lib/api";
import {
  forwardRef,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import {
  Check,
  ChevronDown,
  Columns2,
  Folder,
  FolderOpen,
  GitBranch,
  House,
  Maximize2,
  Minimize2,
  PanelBottom,
  PanelRight,
  Plus,
  Rows2,
  SquareTerminal,
  X,
} from "lucide-react";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "@/design/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/design/ui/dropdown-menu";
import {
  closePane,
  defaultWorkbenchLayout,
  focusIndex,
  focusPane,
  minimumSize,
  paneIdFor,
  paneIds,
  splitPane,
  toggleMaximize,
  WORKBENCH_MAX_PANES,
  WORKBENCH_MIN_PANE,
  type PaneId,
  type SplitAxis,
  type WorkbenchLayout,
} from "@momo/core/features/workbench/layoutTree";
import {
  DOCK_MAX_PANES,
  appendSession,
  canSplitDock,
  cycleDockFocus,
  dockAxis,
  endTab,
  moveDockFocus,
  placeBeside,
  reconcileDockView,
  showTab,
  takeOut,
  toggleSolo,
  type DockView,
} from "@momo/core/features/workbench/dockView";
import {
  isTerminalAppKey,
  keyPlatformOf,
  resolveDockKey,
  resolveWorkbenchKey,
  type DockCommand,
  type KeyPlatform,
  type WorkbenchCommand,
} from "@momo/core/features/workbench/keymap";
import type { LocalHarnessProbe } from "@momo/core/features/hostedAgents/detect";
import { desktopStart, detectLocalHarnesses, type PtyProgram } from "@/lib/tauri";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { TRANSIENT_STATUS_HOLD_MS } from "@/features/common/useTransientStatus";
import { ToolMarkGraphic } from "@/features/aiHub/tools/toolCardParts";
import { resolveToolLogo } from "@/features/aiHub/tools/toolLogoCatalog";
import { SessionStateChip } from "@/features/sidebar/SessionStateChip";
import { readAiDefaults, useAiDefaults } from "@/features/settings/aiDefaultsStore";
import {
  checkingAccountLine,
  resolveLocalTerminalLaunch,
  type LocalTerminalLaunchDeps,
} from "@/features/settings/localTerminalLaunch";
import { WORK_NAV } from "@momo/core/features/workbench/workTab";
import {
  PANE_GIT_UNKNOWN,
  SESSION_STATUS_LABEL,
  type SessionListInput,
} from "@momo/core/features/workbench/sessionList";
import { PANE_MARK_LABEL, isFailedMark, nextWaitingPane, waitingLine } from "@momo/core/features/workbench/paneStatus";
import { createPortal } from "react-dom";
import { useSidebarBodySlot } from "@/features/sidebar/sidebarBodySlot";
import { SessionList, StatusMark, type SessionListHandle, type SessionRowMenuEntry } from "./SessionList";
import { paneAttention, paneMarkOf, paneSourceOf, paneStatusOf } from "./paneAttention";
import type { PaneLaneView, PaneShareChrome, PaneStatusView } from "../WorkbenchGrid";
import { ShareDialog, type ShareIntent } from "./share/ShareDialog";
import type { PaneShareSource } from "./share/paneShareSource";
import { shareMenuEntries, type ShareAction } from "./share/shareMenu";
import { bindPaneOpener, isLocalPaneHidden, setLocalPaneHidden } from "./runningPanes";
import { SHARE_COPY } from "./share/shareCopy";
import {
  AGENT_LANE_LABEL,
  AgentLaneIcon,
  LOCAL_LANE_LABEL,
  type AgentPaneSource,
} from "../agent/agentPaneSource";
import {
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/design/ui/dropdown-menu";
import type { LocalSessionView, PaneStart } from "./localSessions";
import {
  cwdOf,
  forgetFolder,
  parentName,
  readStartState,
  rememberFolder,
  START_COPY,
  startErrorMessage,
  worktreeAvailability,
  writeStartState,
  type StartFolder,
  type StartState,
  type StartStorage,
} from "./startLocation";
import { usePaneGit } from "./usePaneGit";
import { useSessionListOpen } from "./sessionListOpen";
import { WorkbenchGrid, type WorkbenchPaneInfo } from "../WorkbenchGrid";
import { useWorkbenchLayout } from "../useWorkbenchLayout";
import { focusPermissionCardWhenReady } from "../agent/focusPermissionCard";
import { DOCK_SESSION_KEY, localSessions, type LocalSessions } from "./localSessions";
import { HARNESS_LABEL, LocalTerminalPane, localPaneTitle, runningPaneNotice } from "./LocalTerminalPane";
import { closeDock, openDock, returnCaret, toggleDock, useDockState } from "./dockState";
import { useDockGuest } from "./dockGuest";
import { dockPlaceSnapshot, setDockMax, setDockPrefs, setDockView, useDockPlace } from "./dockPlace";
import { DockFrame, useDockAt } from "./DockFrame";
import { DockPanes, type DockPaneChrome } from "./DockPanes";
import { DockPill } from "./DockPill";
import { DockSessionMenu, DockTabs, SessionIcon, ShareMark, type DockTab, type DockTabAction } from "./DockTabs";
import { NEW_SESSION_KEY, drawnMark, reportedWord, stateWord, waitWord } from "./dockWords";
import { holdNames, shownName, startFolderName, type HeldNames } from "./sessionNames";
import { terminalSchemeAttribute, useTerminalTheme } from "./terminalTheme";
import { IconButton, type IconButtonProps } from "@/design/ui/icon-button";
import { TryOnHeadSlot } from "@/features/settings/appearance/TryOnHeadSlot";

// Reading this as: 대화 옆 로컬 터미널(⌃`) for internal team users on Tauri desktop,
// density 7/10, motion 0/10.
//
// ADR-0190 D1·D5, 증보 2026-12-25. 이 기기의 셸과 하네스를 대화 오른쪽(또는 아래)에
// 띄운다. 세션 하나가 로컬 PTY 하나다(#2772). 이 파일은 세션을 여닫고 키와 메뉴를 받는
// 쪽이고, 그리는 쪽은 둘이다.
//
// - `dock`: 대화 옆 판. 틀 `DockFrame` · 탭 `DockTabs` · 칸 `DockPanes`.
// - `tab`: 「작업」 화면의 격자(`WorkbenchGrid`). 모든 세션이 칸이다.
//
// 세션의 목록과 차례는 세션 배치(`useWorkbenchLayout`) 하나가 정한다. 대화 옆에 지금 보이는
// 하나에서 셋은 `DockView`가 따로 들어서, 탭을 바꿔도 세션과 「작업」의 격자는 그대로다.
//
// - 데스크탑 셸에서만 붙는다(AppShell이 `isDesktop()`으로 거른다). 브라우저에는
//   로컬 PTY가 없으므로 터미널도 진입점도 그리지 않는다.
// - ⌃`는 어디서든 터미널을 연다(한글 입력 중에도, 물리 키 판정). 창의 캡처
//   단계에서 받아 컴포저·터미널보다 먼저 본다.
// - 숨겨도(⌃`, 머리 ×) 세션은 계속된다. 끝내야(⌘W, 탭 ×) 끝난다. 실행 중이거나 답을
//   기다리면 먼저 묻는다. 나눈 칸의 ×는 나누기에서 빼기일 뿐이다.
// - 터미널 안에서 앱이 가로채는 키는 D5 표뿐이다. 나머지 키가 앱의 다른
//   단축키(⌘K 검색, ⌥↑ 채널 이동, ⌘⇧A 인박스)에 닿지 않게 뿌리에서
//   전파를 끊는다.

function detectPlatform(): KeyPlatform {
  if (typeof navigator === "undefined") return "other";
  return keyPlatformOf(navigator.platform || navigator.userAgent);
}

/** 칸의 프로그램 이름: 하네스 표시 이름, 셸이면 「셸」. */
function programName(view: LocalSessionView): string {
  return view.program.kind === "harness" ? HARNESS_LABEL[view.program.id] ?? view.program.id : "셸";
}

/** 알림·인박스에 쓰는 칸 이름: 작업 이름(OSC 제목), 없으면 프로그램 이름. */
function paneName(view: LocalSessionView): string {
  return view.title || programName(view);
}
const SPLIT_REFUSED = "칸이 좁아 새 세션을 열 수 없어요. 칸을 닫거나 창을 넓히세요.";

/** 칸 머리에서 xterm으로 가지 않은 키: 터미널 안 사건인가. */
function fromTerminal(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(".xterm") !== null;
}

/** 터미널에 글이 들어오는 사건. */
const TYPING_EVENTS = ["keydown", "input", "paste"] as const;
/** 누르기만 해서는 글을 친 것이 아닌 키. */
const MODIFIER_KEYS: ReadonlySet<string> = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "Fn"]);

/** 세션의 이름 옆에 붙는 폴더. 홈 바로 아래면 `~/이름`, 더 깊으면 길어지므로 마지막 이름만이다. */
function folderName(path: string | null): string | null {
  const parts = path?.split("/").filter(Boolean) ?? [];
  const name = parts.at(-1) ?? null;
  return parts.length === 3 && parts[0] === "Users" ? `~/${name}` : name;
}

/** 도구의 그림: 받아 둔 공식 표식이 있으면 그 표식, 없으면 이름의 첫 글자. 셸은 터미널이다. */
function toolIcon(tool: string | undefined) {
  if (tool === undefined) return <SquareTerminal />;
  const logo = resolveToolLogo(tool);
  return logo ? <ToolMarkGraphic tool={tool} logo={logo} /> : <span className="dock-letter">{(HARNESS_LABEL[tool] ?? tool).charAt(0)}</span>;
}

function sessionIcon(view: LocalSessionView | undefined) {
  return toolIcon(view?.program.kind === "harness" ? view.program.id : undefined);
}

export type LocalWorkbenchPresentation = "dock" | "tab";

const NO_BINDINGS: Readonly<Record<string, string>> = {};

export function LocalTerminalDock({
  sessions = localSessions(),
  platform: platformProp,
  presentation = "dock",
  agent,
  launchSource,
  startSource,
  share,
  listEnabled = false,
  openAgentSession = null,
  onAgentSessionOpened,
}: {
  sessions?: LocalSessions;
  platform?: KeyPlatform;
  /**
   * A 칸(#2779): 에이전트 작업 레인 세션을 칸에 그린다. 없으면 로컬 칸만 있다
   * (브라우저 하네스·시험). 제품은 `useAgentPaneSource()`를 넘긴다.
   */
  agent?: AgentPaneSource;
  /**
   * `tab`(#2854): 사이드바 「내 작업」(`/work`)의 전체 화면 격자로 그린다. 같은
   * 세션·같은 배치(`DOCK_SESSION_KEY`)를 그리므로 도크와 **동시에 마운트하지
   * 않는다**(한 칸의 PTY에 xterm이 둘 붙는다). 셸이 이 보기에서 도크를 내린다.
   * 도크를 열고 닫는 키(⌃`·⌃⇧`)는 이 보기에서 아무것도 하지 않는다.
   */
  presentation?: LocalWorkbenchPresentation;
  /**
   * 새 세션 메뉴의 하네스 감지와 기본 AI 계정 판정의 재료(#3010). 없으면 이 맥의 셸
   * 명령을 쓴다. 브라우저 하네스(캡처)만 넘긴다.
   */
  launchSource?: {
    detect: () => Promise<LocalHarnessProbe[]>;
    deps: LocalTerminalLaunchDeps;
  };
  /**
   * 새 세션의 시작 위치(#2775): 폴더 고르기·폴더 확인과 이 기기의 기억. 없으면 셸의
   * 명령과 localStorage를 쓴다. 브라우저 하네스(캡처)·시험만 넘긴다.
   */
  startSource?: {
    pick: () => Promise<StartFolder | null>;
    inspect: (path: string) => Promise<StartFolder>;
    storage?: StartStorage | null;
  };
  /**
   * 「채널에 공유」(#2867): 로컬 칸을 팀에 보이게 하는 원천. 없으면 공유 메뉴가 없다(브라우저
   * 하네스·시험). 제품은 `useLocalShareSource()`를 넘긴다. 공유는 기본 꺼짐이고, 사람이 메뉴에서
   * 골라야 켜진다.
   */
  share?: PaneShareSource;
  listEnabled?: boolean;
  /**
   * 열어 달라는 A 세션(#5595): 작업 권한 요청 배너를 누르면 셸이 넘긴다. 이미 칸에 묶여 있으면 그 칸을 활성으로,
   * 아니면 새 세션 메뉴와 같은 자리 규칙(`openAgent`)으로 연다. 한 번 열고 `onAgentSessionOpened`를 부른다.
   */
  openAgentSession?: string | null;
  onAgentSessionOpened?: () => void;
}) {
  const platform = platformProp ?? detectPlatform();
  const dock = useDockState();
  const place = useDockPlace();
  const { at, under, movable } = useDockAt();
  const tab = presentation === "tab";
  /** 터미널 자리에 잠깐 선 붙이기 칸(`dockGuest`). 서 있는 동안 세션은 숨긴 것과 같다. */
  const visiting = useDockGuest();
  const guest = tab ? null : visiting;
  const guestRef = useRef(guest);
  guestRef.current = guest;
  /** 칸을 그리는가. 「작업」 화면은 늘 그린다. */
  const active = tab || (dock.open && guest === null);
  /** 세션의 목록과 차례. 「작업」 화면은 이것을 격자로 그대로 그린다. */
  const { layout, storage, setLayout } = useWorkbenchLayout(DOCK_SESSION_KEY);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const ids = paneIds(layout.root);
  /** 그 가운데 대화 옆에 지금 보이는 하나에서 셋. 지금 칸은 배치의 활성 칸과 늘 같다. */
  const [savedView, setSavedView] = useState(() => dockPlaceSnapshot().prefs.view);
  // 같은 세션 · 같은 모습이면 같은 값이다: 다른 화면에서 끝난 세션이 저장된 모습에 남아 있어도 끌고 있는 경계가 되돌아가지 않는다.
  const view = useMemo(() => reconcileDockView(savedView, paneIds(layout.root), layout.focused), [savedView, layout]);
  const viewRef = useRef(view);
  viewRef.current = view;
  const axis = dockAxis(at, view.way);
  const rootRef = useRef<HTMLElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  /**
   * 방금 한 일에 대한 답 한 줄. 같은 말을 다시 해도 새 답이라 상자에 담는다. 대화 옆에서는 잠깐만 서고, `holds`로 준 말(고른 것과 다르게
   * 됐다 · 아직 끝나지 않았다)은 사람이 글을 치거나 닫을 때까지 선다.
   */
  const [said, setNotice] = useReducer(
    (_: { text: string; holds: boolean } | null, next: string | { holds: string } | null) =>
      next === null ? null : typeof next === "string" ? { text: next, holds: false } : { text: next.holds, holds: true },
    null
  );
  const notice = said?.text ?? null;
  /** 닫은 오래 가는 알림(저장 실패 등). 다른 세션의 것이거나 다른 말이면 다시 선다. */
  const [dismissed, setDismissed] = useState<string | null>(null);
  /** 메뉴가 닫힐 때 캐럿을 포커스 칸 터미널로 보낼지(골랐거나 키로 열었다). */
  const pickedRef = useRef(false);
  const [jumpOpen, setJumpOpen] = useState(false);
  const [newOpen, setNewOpen] = useState(false);
  /** 머리의 목록이 펼쳐져 있다: 캐럿은 그 목록의 것이다. */
  const menuOpenRef = useRef(false);
  menuOpenRef.current = jumpOpen || newOpen;
  const namesRef = useRef<HeldNames>(new Map());
  const { theme: terminalTheme } = useTerminalTheme();
  const [harnesses, setHarnesses] = useState<LocalHarnessProbe[]>([]);
  const formatMessage = useFormatMessage();
  const aiPrefs = useAiDefaults();
  const launchSourceRef = useRef(launchSource);
  launchSourceRef.current = launchSource;
  const startSourceRef = useRef(startSource);
  startSourceRef.current = startSource;
  const startStorage = (): StartStorage | undefined | null => startSourceRef.current?.storage;
  /** 새 세션의 시작 위치(마지막에 쓴 곳이 기본)와 최근 프로젝트. 이 기기에만 저장한다. */
  const [start, setStart] = useState<StartState>(() =>
    startSource?.storage === undefined ? readStartState() : readStartState(startSource.storage)
  );
  const startRef = useRef(start);
  /** worktree 격리: 세션을 열 때마다 새로 고른다(기본 끔, 한 번 쓰면 다시 끈다). */
  const [worktreeOn, setWorktreeOn] = useState(false);
  const worktreeOnRef = useRef(worktreeOn);
  worktreeOnRef.current = worktreeOn;
  const commitStart = useCallback((next: StartState) => {
    startRef.current = next;
    setStart(next);
    const storage = startStorage();
    if (storage === undefined) writeStartState(next);
    else writeStartState(next, storage);
  }, []);
  /** 끝낼지 묻는 세션. `saved`는 아직 열지 않은 탭에 앱을 다시 켜기 전의 화면이 남아 있는 것이다. */
  const [confirm, setConfirm] = useState<{ paneId: PaneId; saved: boolean; close: () => void } | null>(null);
  /** 칸이 처음부터 다시 서게 하는 번호(`addSession`). */
  const [round, nextRound] = useReducer((n: number) => n + 1, 0);
  const sessionMap = useSyncSessions(sessions);
  const sessionMapRef = useRef(sessionMap);
  sessionMapRef.current = sessionMap;
  const agentBindings = agent?.bindings ?? NO_BINDINGS;
  const agentRef = useRef(agent);
  agentRef.current = agent;
  /** 이 칸이 그리는 A 세션 id. 로컬 칸이면 null. */
  const agentOf = useCallback((id: PaneId): string | null => agentBindings[id] ?? null, [agentBindings]);
  const agentOfRef = useRef(agentOf);
  agentOfRef.current = agentOf;
  /** 칸 상태: A 칸은 원천의 요약, 로컬 칸은 PTY 신호. */
  const statusOfPane = (id: PaneId) => {
    const bound = agentOfRef.current(id);
    if (bound) return agentRef.current?.summary(bound)?.status;
    return paneStatusOf(sessionMapRef.current.get(id));
  };
  const attention = paneAttention();
  // ---- 「채널에 공유」(#2867) ---------------------------------------------------
  const [, bumpShare] = useReducer((n: number) => n + 1, 0);
  const shareSource = share;
  useEffect(() => shareSource?.share.subscribe(bumpShare), [shareSource]);
  const [shareDialog, setShareDialog] = useState<{ paneId: string; intent: ShareIntent } | null>(null);
  /** 물음이나 공유 창이 떠 있다: 캐럿은 그 창의 것이다. 판을 숨기면 창도 함께 사라지므로 그 순간 내린다. */
  const askingRef = useRef(false);
  askingRef.current = active && (confirm !== null || shareDialog !== null);
  const channelNameOf = (id: string | null) =>
    shareSource?.channels.find((c) => c.id.toLowerCase() === id?.toLowerCase())?.name ?? null;
  const copyShareLink = async (paneId: string) => {
    const link = shareSource?.share.linkFor(paneId) ?? null;
    if (!link || !shareSource) return;
    const ok = await shareSource.copyText(link);
    setNotice(ok ? SHARE_COPY.linkCopied : SHARE_COPY.copyFailed);
  };
  const runShareAction = async (paneId: string, action: ShareAction) => {
    if (!shareSource) return;
    const state = shareSource.share.getState(paneId);
    if (action === "share") {
      setShareDialog({ paneId, intent: "share" });
    } else if (action === "copy") {
      // Q5: 공유가 꺼져 있으면 링크를 만들기 전에 공유 확인을 먼저 묻는다. 거절하면 링크가 없다.
      if (state.kind === "on") void copyShareLink(paneId);
      else setShareDialog({ paneId, intent: "copy" });
    } else {
      const result = await shareSource.share.unshare(paneId);
      setNotice(result.ok ? SHARE_COPY.unshared : { holds: SHARE_COPY.unshareFailed });
    }
  };
  const shareEntriesOf = (paneId: string): SessionRowMenuEntry[] | null => {
    if (!shareSource || agentOfRef.current(paneId) !== null) return null;
    const kind = shareSource.share.getState(paneId).kind;
    const entries: SessionRowMenuEntry[] = shareMenuEntries(kind).map((entry) => ({
      id: entry.id,
      label: entry.label,
      disabled: entry.disabled,
      onSelect: () => {
        if (entry.id !== "busy") void runShareAction(paneId, entry.id);
      },
    }));
    const session = sessionMap.get(paneId);
    if (listEnabled && kind === "off" && session?.phase === "running" && (session.program.kind === "shell" || session.program.kind === "harness")) {
      const hidden = isLocalPaneHidden(paneId);
      entries.push({
        id: "visibility",
        label: formatMessage(hidden ? "workItems.panes.show" : "workItems.panes.hide"),
        onSelect: () => {
          setLocalPaneHidden(paneId, !hidden);
          bumpShare();
        },
      });
    }
    return entries;
  };
  const shareChromeOf = (pane: WorkbenchPaneInfo): PaneShareChrome | null => {
    const entries = shareEntriesOf(pane.id);
    if (!entries || !shareSource) return null;
    const state = shareSource.share.getState(pane.id);
    const on = state.kind === "on" || state.kind === "stopping";
    return {
      chip: on ? (state.syncFailed ? SHARE_COPY.chipSyncFailed : SHARE_COPY.chipOn(channelNameOf(state.channelId))) : null,
      chipWarn: on && state.syncFailed,
      menuLabel: SHARE_COPY.menuLabel,
      menu: entries.map((entry) => (
        <DropdownMenuItem
          key={entry.id}
          disabled={entry.disabled}
          onSelect={entry.onSelect}
          data-testid={`pane-share-menu-${entry.id}`}
        >
          {entry.label}
        </DropdownMenuItem>
      )),
    };
  };
  /** 공유 창에서 설정으로 갔다: 캐럿을 터미널로 되가져오지 않는다. */
  const leftForSettingsRef = useRef(false);
  const shareDialogNode =
    shareDialog && shareSource ? (
      <ShareDialog
        share={shareSource.share}
        paneId={shareDialog.paneId}
        intent={shareDialog.intent}
        channels={shareSource.channels}
        onClose={() => setShareDialog(null)}
        onShared={(intent, channelName) => {
          if (intent === "copy") void copyShareLink(shareDialog.paneId);
          else setNotice(SHARE_COPY.shared(channelName));
        }}
        onOpenHostSettings={() => {
          leftForSettingsRef.current = true;
          setShareDialog(null);
          shareSource.openHostSettings();
        }}
        onCloseAutoFocus={(event) => {
          // 「작업」 화면에서는 앞 판처럼 Radix에 맡긴다.
          if (!tab && !leftForSettingsRef.current) settleCaret(event);
          leftForSettingsRef.current = false;
        }}
      />
    ) : null;
  const listRef = useRef<SessionListHandle>(null);
  const list = useSessionListOpen(minimumSize(layout.root).width);
  // 「내 작업」의 세션 목록은 앱 사이드바의 목록 열 본문 자리에 선다(#3334).
  const bodySlot = useSidebarBodySlot();
  const listOpenRef = useRef(list.open);
  listOpenRef.current = list.open;
  const setListOpen = list.setOpen;
  /** ⌘J(작업 탭): 접힌 목록은 펴고, 지금 칸 행으로 캐럿을 보낸다. */
  const openListAndFocus = useCallback(() => {
    if (!listOpenRef.current) setListOpen(true);
    requestAnimationFrame(() => requestAnimationFrame(() => listRef.current?.focus()));
  }, [setListOpen]);
  // 세션 목록의 git 사실(#2855 `readWorkbenchGit`만). 목록이 보일 때만 읽는다.
  const gitPanes = tab ? paneIds(layout.root).map((id) => [id, sessions.ptyIdOf(id)] as const) : [];
  const gitFacts = usePaneGit(gitPanes, { enabled: tab && list.open });

  const focusPaneNow = useCallback(() => {
    const pane = rootRef.current?.querySelector<HTMLElement>(`[data-pane-id="${layoutRef.current.focused}"]`);
    const input = pane?.querySelector<HTMLElement>(".xterm-helper-textarea");
    (input ?? pane)?.focus({ preventScroll: true });
  }, []);
  const focusFocusedPane = useCallback(() => void requestAnimationFrame(focusPaneNow), [focusPaneNow]);

  /** 세션 배치와 보이는 칸을 함께 바꾼다. `null`이면 보이는 칸을 배치에서 다시 정한다. */
  const showView = useCallback(
    (next: DockView | null, base: WorkbenchLayout = layoutRef.current) => {
      const focused = next === null ? null : focusPane(base, next.focused);
      const nextLayout = focused?.ok ? focused.layout : base;
      setNotice(null);
      if (nextLayout !== layoutRef.current) {
        layoutRef.current = nextLayout;
        setLayout(nextLayout);
      }
      if (next !== null) viewRef.current = next;
      setSavedView(next);
      setDockView(next);
    },
    [setLayout]
  );

  /** 세션으로 가려는 사람에게 자리를 내준다. 명령이 도는 중이면 끊지 않고, 터미널은 그 칸을 닫은 뒤에 선다. */
  const letSessionsIn = useCallback(() => {
    const standing = guestRef.current;
    if (standing?.busy !== false) return;
    guestRef.current = null; // 다시 그려지기 전에 또 부르지 않는다.
    standing.onClose();
  }, []);
  // 붙이기 칸이 선 채로 다른 곳(「찾거나 시키기」)에서 터미널을 열었다.
  useEffect(() => {
    if (dock.open) letSessionsIn();
  }, [dock, letSessionsIn]);
  // 칸은 본문 곁에 선다: 붙는 줄이 보이게 키운 판을 되돌린다.
  const hasGuest = guest !== null;
  useEffect(() => {
    if (hasGuest) setDockMax(false);
  }, [hasGuest]);

  /** 그 세션으로 간다: 「작업」의 격자에서는 활성 칸으로, 대화 옆에서는 지금 칸의 자리에. 캐럿도 따라간다. `from`은 숨길 때 돌아갈 곳이다. */
  const goTo = useCallback(
    (id: PaneId, from?: Element | null) => {
      if (tab) {
        const result = focusPane(layoutRef.current, id);
        if (!result.ok) return;
        setNotice(null);
        layoutRef.current = result.layout;
        setLayout(result.layout);
      } else {
        letSessionsIn();
        openDock(from);
        showView(showTab(viewRef.current, id));
      }
      focusFocusedPane();
    },
    [focusFocusedPane, letSessionsIn, setLayout, showView, tab]
  );

  useEffect(() => bindPaneOpener(goTo), [goTo]);

  // 지금 배치에 없는 칸이 남긴 스크롤백을 한 번 치운다.
  useEffect(() => {
    sessions.prune(paneIds(layoutRef.current.root));
  }, [sessions]);
  // 배치에서 사라진 칸의 A 묶음도 치운다.
  const agentStore = agent?.store;
  useEffect(() => {
    agentStore?.prune(paneIds(layout.root));
  }, [agentStore, layout.root]);

  // 새 세션 메뉴의 하네스: 이 Mac의 PATH에서 찾은 것만(ADR-0190 D3).
  useEffect(() => {
    if (!active) return;
    let alive = true;
    void (launchSourceRef.current?.detect ?? detectLocalHarnesses)().then((found) => {
      if (alive) setHarnesses(found.filter((h) => h.installed));
    });
    return () => {
      alive = false;
    };
  }, [active]);

  // 고른 폴더가 아직 있는지, git 저장소인지(worktree를 켤 수 있는지) 다시 확인한다.
  // 없어졌으면 홈으로 돌아가고 한 줄로 말한다. 조용히 다른 곳에서 시작하지 않는다.
  const chosenPath = start.choice.kind === "folder" ? start.choice.folder.path : null;
  useEffect(() => {
    if (!active || chosenPath === null) return;
    let alive = true;
    const inspect = startSourceRef.current?.inspect ?? desktopStart.inspect;
    void inspect(chosenPath).then(
      (facts) => {
        if (!alive) return;
        const current = startRef.current;
        if (current.choice.kind !== "folder" || current.choice.folder.path !== chosenPath) return;
        const same =
          current.choice.folder.repo === facts.repo && current.choice.folder.name === facts.name;
        if (same) return;
        commitStart({
          choice: { kind: "folder", folder: facts },
          recent: current.recent.map((r) => (r.path === facts.path ? facts : r)),
        });
      },
      () => {
        if (!alive) return;
        const current = startRef.current;
        commitStart({ choice: { kind: "home" }, recent: forgetFolder(current.recent, chosenPath) });
        setWorktreeOn(false);
        setNotice(formatMessage("desktop.terminal.startGone"));
      }
    );
    return () => {
      alive = false;
    };
  }, [active, chosenPath, commitStart, formatMessage]);

  const bodySize = () => {
    const rect = bodyRef.current?.getBoundingClientRect();
    return { width: rect?.width ?? 0, height: rect?.height ?? 0 };
  };

  /**
   * 새 세션이 설 자리를 만들고 `fill`에 그 id를 준다(칸이 그려지기 전이다). 아직 아무것도 띄우지 않은 첫 자리면 그곳이고,
   * 아니면 「작업」의 격자에서는 활성 칸을 나눈 새 칸, 대화 옆에서는 맨 뒤의 새 탭이다. 탭은 지금 칸에 보이고(있던 세션은 탭으로
   * 남는다), `way`를 주면 지금 칸 옆에 나란히 선다. 자리를 못 만들면 까닭을 말하고 false다.
   */
  const addSession = useCallback(
    (fill: (id: PaneId) => void, way?: SplitAxis): boolean => {
      const current = layoutRef.current;
      const ids = paneIds(current.root);
      if (!tab) {
        letSessionsIn();
        openDock();
      }
      if (ids.length === 1 && !sessions.has(ids[0]!) && !agentOfRef.current(ids[0]!)) {
        fill(ids[0]!);
        // 「작업」 화면은 마지막 세션을 끝내도 같은 id의 빈 칸이 그대로 서 있다. 칸은 설 때 한 번만 시작하므로 다시 세운다.
        nextRound();
        focusFocusedPane();
        return true;
      }
      const newId = paneIdFor(current.seq);
      if (!tab) {
        const result = appendSession(current);
        if (!result.ok) {
          setNotice(formatMessage("desktop.terminal.sessionLimit", { count: WORKBENCH_MAX_PANES }));
          return false;
        }
        fill(newId);
        const beside = way === undefined ? null : placeBeside(viewRef.current, newId, way);
        showView(beside?.ok ? beside.view : showTab(viewRef.current, newId), result.layout);
        focusFocusedPane();
        return true;
      }
      const size = bodySize();
      const axis = size.width / 2 >= WORKBENCH_MIN_PANE.width || size.width === 0 ? "row" : "column";
      const result = splitPane(current, current.focused, axis, size.width > 0 ? size : { width: 4000, height: 4000 });
      if (!result.ok) {
        setNotice(SPLIT_REFUSED);
        return false;
      }
      fill(newId);
      setNotice(null);
      layoutRef.current = result.layout;
      setLayout(result.layout);
      return true;
    },
    [focusFocusedPane, formatMessage, letSessionsIn, sessions, setLayout, showView, tab]
  );

  /** 묻지 않고 여는 셸(처음 열기, 앱을 다시 켠 뒤의 탭)이 시작할 곳: 마지막에 쓴 폴더. */
  const lastPlace = useCallback((): PaneStart => ({ cwd: cwdOf(startRef.current.choice), worktree: false, orHome: true }), []);

  /** 고른 시작 위치에서 프로그램을 띄운다. 자리를 만들었으면 true. */
  const newSession = useCallback(
    (program: PtyProgram): boolean => {
      // 시작 위치: 마지막에 쓴 폴더(없으면 홈). worktree는 켜 두었고 쓸 수 있을 때만.
      const choice = startRef.current.choice;
      const paneStart: PaneStart = {
        cwd: cwdOf(choice),
        worktree: worktreeOnRef.current && worktreeAvailability(choice).enabled,
      };
      if (!addSession((id) => sessions.setPendingProgram(id, program, paneStart))) return false;
      // 이 폴더를 최근 맨 앞에 두고, worktree 선택은 다시 끈다.
      if (choice.kind === "folder") {
        commitStart({ choice, recent: rememberFolder(startRef.current.recent, choice.folder) });
      }
      setWorktreeOn(false);
      return true;
    },
    [addSession, commitStart, sessions]
  );

  /**
   * 하네스 새 세션(#3010): 기본 AI 표의 「로컬 터미널 새 세션」 계정으로 띄운다. 그
   * 계정을 지금 쓸 수 없으면 다른 계정으로 조용히 넘어가지 않는다. 표와 같은 문장을
   * 보이고 표가 말한 폴백(셸)을 띄운다.
   */
  const harnessesRef = useRef(harnesses);
  harnessesRef.current = harnesses;
  /**
   * 저장된 프로필을 쓰기 전에 셸이 그 폴더로 CLI 상태 명령을 돌린다(길면 6초). 그동안
   * 메뉴는 닫혀 있으므로 무엇을 하는지 한 줄로 말하고, 또 고른 것은 무시한다(칸이 둘
   * 뜨지 않게, design-review #3010 H1). 상태를 모르면(시간 초과) 그 계정으로 띄운다:
   * 로그인이 필요하면 CLI가 칸 안에서 직접 말한다.
   */
  const launchingRef = useRef(false);
  const newHarnessSession = useCallback(
    async (id: LocalHarnessProbe["id"]) => {
      if (launchingRef.current) return;
      launchingRef.current = true;
      try {
        const saved = (launchSourceRef.current?.deps.prefs ?? readAiDefaults)().localTerminal;
        if (saved?.kind === "profile" && saved.harness === id && saved.label !== null) {
          setNotice({ holds: checkingAccountLine(formatMessage, saved) });
        }
        const launch = await resolveLocalTerminalLaunch(
          id,
          harnessesRef.current,
          launchSourceRef.current?.deps
        );
        if (launch.kind === "shell") {
          // 칸을 열었을 때만 「셸로 넘어가요」라고 말한다. 못 열었으면 그 이유가 남는다.
          if (newSession({ kind: "shell" })) setNotice({ holds: launch.sentence });
          return;
        }
        const opened = newSession(
          launch.profile === null
            ? { kind: "harness", id }
            : { kind: "harness", id, profile: launch.profile }
        );
        // 확인 줄을 내린다(칸을 못 열었으면 그 이유가 이미 대신 섰다).
        if (opened) setNotice(null);
      } finally {
        launchingRef.current = false;
      }
    },
    [formatMessage, newSession]
  );

  /**
   * A 세션을 연다(#2779). 새 세션과 같은 자리 규칙이다. 서버에 아무것도 만들지 않는다: 이미 있는 세션을 이 기기의 자리에
   * 묶을 뿐이다.
   */
  const openAgent = useCallback(
    (sessionId: string) => {
      const store = agentRef.current?.store;
      if (store) addSession((id) => store.bind(id, sessionId));
    },
    [addSession]
  );

  // 작업 권한 요청 배너를 눌러 온 A 세션(#5595): 승인 카드는 그 세션의 칸에 있다. 같은 요청은 한 번만 연다.
  // 「작업」의 「응답 필요」 줄도 같은 주소로 온다(#5640). 칸을 연 뒤 카드가 서면 카드에 초점을 둔다(`focusPermissionCardWhenReady`).
  const openedRequestRef = useRef<string | null>(null);
  const agentOpenedRef = useRef(onAgentSessionOpened);
  agentOpenedRef.current = onAgentSessionOpened;
  const stopCardFocusRef = useRef<() => void>(() => undefined);
  useEffect(() => () => stopCardFocusRef.current(), []);
  useEffect(() => {
    if (openAgentSession === null) {
      openedRequestRef.current = null;
      return;
    }
    if (!agentRef.current || openedRequestRef.current === openAgentSession) return;
    openedRequestRef.current = openAgentSession;
    const boundPane = paneIds(layoutRef.current.root).find((id) =>
      uuidEq(agentOfRef.current(id) ?? undefined, openAgentSession)
    );
    if (boundPane === undefined) openAgent(openAgentSession);
    else goTo(boundPane);
    agentOpenedRef.current?.();
    stopCardFocusRef.current();
    // 칸으로 가는 초점은 다음 프레임에 놓인다(`focusFocusedPane`). 카드가 이미 서 있어도 그 뒤에 찾는다: 먼저 가면 칸이 되가져간다.
    const frame = requestAnimationFrame(() => {
      stopCardFocusRef.current = focusPermissionCardWhenReady(rootRef.current, () => layoutRef.current.focused);
    });
    stopCardFocusRef.current = () => cancelAnimationFrame(frame);
  }, [openAgentSession, openAgent, goTo]);

  /** 판을 본문 전체로 키우거나 되돌린다. 숨겨 두었으면 키우면서 연다. */
  const toggleMax = useCallback(() => {
    if (dock.open) setDockMax(!dockPlaceSnapshot().max);
    else {
      setDockMax(true);
      openDock();
    }
    focusFocusedPane();
  }, [dock.open, focusFocusedPane]);

  /** 나란히 볼 자리가 있는가. 없으면 까닭을 말한다. */
  const roomFor = (way: SplitAxis): boolean => {
    const view = viewRef.current;
    const size = bodySize();
    // 처음 나누면 칸 둘레에 여백이 생긴다(dock.css `.dock-panes[data-split]`).
    const inset = view.show.length > 1 ? 0 : way === "row" ? 12 : 6;
    const refusal = canSplitDock(view, way, (way === "row" ? size.width : size.height) - inset);
    if (refusal !== null) setNotice(formatMessage(refusal === "limit" ? "desktop.terminal.splitLimit" : "desktop.terminal.tooSmall"));
    return refusal === null;
  };

  /** 지금 칸 옆에 새 셸을 나란히 둔다. 방향은 자리가 정하고, 키웠을 때만 고른 방향이다. */
  const splitDock = (wanted: SplitAxis) => {
    const way = dockAxis(at, wanted);
    if (!roomFor(way)) return;
    const start: PaneStart = { cwd: cwdOf(startRef.current.choice), worktree: false };
    addSession((id) => sessions.setPendingProgram(id, { kind: "shell" }, start), at === "max" ? way : view.way);
  };

  /** 있는 세션을 지금 칸 옆에 나란히 둔다. */
  const showBeside = (id: PaneId) => {
    if (!roomFor(axis)) return;
    const beside = placeBeside(viewRef.current, id);
    if (beside.ok) showView(beside.view);
    focusFocusedPane();
  };

  const runDock = useCallback(
    (command: DockCommand) => {
      const standing = guestRef.current;
      if (standing !== null) {
        // ⌃`는 머리의 ×와 같다. 나머지는 세션의 키라, 도는 명령이 있으면 삼키고 없으면 자리를 내준 뒤 그대로 한다.
        if (command.type === "toggle-dock") return standing.onClose();
        if (command.type === "toggle-fullscreen") return setDockMax(!dockPlaceSnapshot().max);
        if (standing.busy) return;
        letSessionsIn();
      }
      switch (command.type) {
        case "toggle-dock":
          // 「작업」 화면에는 여닫을 판이 없다. 키는 삼킨다(터미널에 NUL이
          // 가지 않게).
          return tab ? undefined : toggleDock();
        case "toggle-fullscreen":
          return tab ? undefined : toggleMax();
        case "new-session":
          return newSession({ kind: "shell" });
        case "jump-palette":
          if (tab) {
            // 「작업」 화면에서 ⌘J는 세션 목록(시안 「⌘J 세션 점프」)으로 간다.
            openListAndFocus();
            return;
          }
          if (!dock.open) openDock();
          // 키로 연 목록은 닫힐 때(골랐든 Esc든) 터미널로 돌아간다. 사람은 목록
          // 단추를 만진 적이 없다(design-review R3 H).
          pickedRef.current = true;
          setJumpOpen(true);
          return;
        case "next-waiting": {
          // 세션 차례로 지금 칸 다음의 「응답 필요」(#2776). 숨은 탭이면 지금 칸에 보이고, 숨겨 두었으면 연다.
          const current = layoutRef.current;
          const target = nextWaitingPane(paneIds(current.root), (id) => statusOfPane(id), current.focused);
          if (target === null) {
            if (active) setNotice(formatMessage("desktop.terminal.noWaiting"));
            return;
          }
          goTo(target);
          return;
        }
      }
    },
    [active, dock.open, formatMessage, goTo, letSessionsIn, newSession, tab, toggleMax, openListAndFocus]
  );

  // 전역 키: 창의 캡처 단계. 컴포저에서든 터미널 안에서든 먼저 본다.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const dockFocused = rootRef.current?.contains(document.activeElement) ?? false;
      const command = resolveDockKey(event, platform, { dockFocused });
      if (command === null) return;
      event.preventDefault();
      event.stopPropagation();
      runDock(command);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [platform, runDock]);

  // 터미널 입력이 먼저: xterm이 받은 키 중 앱 키가 아닌 것은 여기서 끊는다.
  // 격자 키(⌘D 등)는 끊지 않고 격자의 onKeyDown으로 올라간다.
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!fromTerminal(event.target)) return;
      if (isTerminalAppKey(event, platform)) return;
      event.stopPropagation();
    };
    // 글은 키 말고도 온다(입력기 · 이모지 · 메뉴의 붙여넣기). xterm은 Enter나 화살표를 받으면 거기서 끊으므로 내려가는 길에서 먼저 본다.
    const onTyping = (event: Event) => {
      if (!fromTerminal(event.target)) return;
      if (event instanceof KeyboardEvent && (MODIFIER_KEYS.has(event.key) || isTerminalAppKey(event, platform))) return;
      setNotice(null);
    };
    root.addEventListener("keydown", onKeyDown);
    if (!tab) for (const type of TYPING_EVENTS) root.addEventListener(type, onTyping, true);
    return () => {
      root.removeEventListener("keydown", onKeyDown);
      for (const type of TYPING_EVENTS) root.removeEventListener(type, onTyping, true);
    };
  }, [platform, active, tab]);

  // 대화 옆에서는 알림이 터미널의 첫 줄 위에 겹쳐 선다. 잠깐만 두고, 글을 치면 바로 거둔다(위 `onTyping`). 「작업」의 격자에는 상태 줄이 따로 있다.
  useEffect(() => {
    if (tab || said === null || said.holds) return;
    const timer = setTimeout(() => setNotice(null), TRANSIENT_STATUS_HOLD_MS);
    return () => clearTimeout(timer);
  }, [said, tab]);

  // 터미널이 열리면 지금 칸으로 캐럿을 보낸다. 보고 나서 한 프레임을 더 미루지 않는다: 그새 승인 카드가 받은 초점을 되가져간다.
  useEffect(() => {
    if (!active) return;
    const frame = requestAnimationFrame(() => {
      if (!menuOpenRef.current && !rootRef.current?.contains(document.activeElement)) focusPaneNow();
    });
    return () => cancelAnimationFrame(frame);
  }, [active, focusPaneNow]);

  // 숨기면 열어 둔 목록 · 물음 · 공유 창 · 지난 알림도 거둔다. 다시 열었을 때 그것부터 서지 않게 한다.
  useEffect(() => {
    if (active) return;
    setJumpOpen(false);
    setNewOpen(false);
    setConfirm(null);
    setShareDialog(null);
    setNotice(null);
  }, [active]);

  /** 셸의 답을 기다리는 세션. 그사이 같은 키가 또 와도 한 번만 끝낸다. */
  const endingRef = useRef(new Set<PaneId>());
  const activeRef = useRef(active);
  activeRef.current = active;
  /**
   * 세션을 끝낸다. 안에서 무엇이 돌고 있으면 한 번 묻고, 빈 셸이면 바로 끝낸다(`isBusy`, #8126). 앱을 다시 켠 뒤 아직 열지 않은 탭에 되살릴
   * 화면이 남아 있어도 묻는다: 보지 못한 채 지워진다. 끝낸 뒤의 자리는 `close`가 맡는다.
   */
  const requestClose = useCallback(
    (paneId: PaneId, close: () => void) => {
      // A 칸은 창만 닫는다. 세션은 호스트에서 계속된다(§3.4 「칸 닫기」). 묻지 않는다.
      if (agentOfRef.current(paneId)) {
        agentRef.current?.store.unbind(paneId);
        close();
        return;
      }
      const closeIt = () => {
        sessions.close(paneId);
        close();
      };
      const saved = sessions.hasSaved(paneId);
      const go = (busy: boolean) => {
        if (busy || saved) setConfirm({ paneId, saved, close: closeIt });
        else closeIt();
      };
      if (endingRef.current.has(paneId)) return;
      const busy = sessions.isBusy(paneId);
      if (typeof busy === "boolean") return go(busy);
      endingRef.current.add(paneId);
      void busy.then((answer) => {
        endingRef.current.delete(paneId);
        // 답이 오는 사이 판을 숨겼으면 묻는 창을 세우지 않는다. 세션은 그대로다.
        if (activeRef.current) go(answer);
      });
    },
    [sessions]
  );

  // 「작업」 화면은 닫히지 않는다. 빈 칸 하나로 돌아가 새 세션을 기다린다.
  const onCloseLastPane = useCallback(() => setLayout(defaultWorkbenchLayout()), [setLayout]);

  /** 대화 옆에서 끝내기(⌘W, 탭의 ×). 보이던 자리는 옆 탭이 이어받고, 마지막 세션이면 숨긴다. */
  const requestEnd = (paneId: PaneId) =>
    requestClose(paneId, () => {
      const current = layoutRef.current;
      const next = endTab(viewRef.current, paneIds(current.root), paneId);
      const closed = closePane(current, paneId);
      if (next !== null && closed.ok) {
        showView(next, closed.layout);
        focusFocusedPane();
        return;
      }
      showView(null, defaultWorkbenchLayout());
      setDockMax(false);
      closeDock();
    });

  /** 나누기에서 뺀다. 세션은 탭으로 남아 계속 돈다. */
  const takeOutPane = (paneId: PaneId) => {
    const out = takeOut(viewRef.current, paneId);
    if (out.ok) showView(out.view);
    focusFocusedPane();
  };

  /** 격자의 키(⌘D · ⌘⌥화살표 · ⌃1..9 …)를 대화 옆의 탭과 칸으로 옮긴다. */
  const runPane = (command: WorkbenchCommand) => {
    const current = viewRef.current;
    switch (command.type) {
      case "split":
        return splitDock(command.axis);
      case "close":
        return requestEnd(current.focused);
      case "toggle-maximize": {
        // 나눴으면 지금 칸을, 하나이거나 자리가 모자라 이미 한 칸만 보이면 판을 키운다.
        const cramped = bodyRef.current?.dataset.cramped !== undefined;
        const solo = toggleSolo(current);
        if (!solo.ok || (cramped && !current.solo)) return toggleMax();
        showView(solo.view);
        return focusFocusedPane();
      }
      case "focus-index": {
        const id = ids[command.index - 1];
        return id === undefined ? undefined : goTo(id);
      }
      case "focus-cycle":
        showView(cycleDockFocus(current, ids, command.delta));
        return focusFocusedPane();
      case "focus-direction":
        showView(moveDockFocus(current, axis, command.direction));
        return focusFocusedPane();
    }
  };
  const onDockKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented) return;
    const command = resolveWorkbenchKey(event, platform);
    if (command === null) return;
    // 물음 · 공유 창 · 메뉴는 화면 맨 위에 뜨지만 React에서는 판의 자식이라 거기서 누른 키도 여기로 온다. 뒤의 세션을 건드리지 않는다.
    // ⌘W만 삼킨다: 그냥 두면 앱 메뉴의 「창 닫기」가 받아 창이 닫힌다.
    if (!event.currentTarget.contains(event.target as Node)) {
      if (command.type !== "close") return;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    // ⌘⇧↵는 앱의 「보내기」(⌘↵)와, ⌘D는 브라우저 북마크와 겹친다. 여기서 받은 키는 여기서 끝낸다.
    event.preventDefault();
    event.stopPropagation();
    runPane(command);
  };

  /**
   * 메뉴 · 물음 · 공유 창이 닫힌 뒤의 캐럿: 판이 보이면 지금 칸의 터미널, 숨었으면 터미널을 연 곳이다. 메뉴가 물음을 띄우며 닫혔으면
   * 캐럿은 그 창이 쥐고 있고, 그 창이 닫힐 때 여기로 다시 온다.
   */
  const settleCaret = (event: Event) => {
    event.preventDefault();
    if (askingRef.current || menuOpenRef.current) return;
    if (rootRef.current) focusFocusedPane();
    else returnCaret();
  };
  /**
   * 메뉴에서 세션을 열거나 칸을 고른 뒤에는 캐럿이 그 칸의 터미널에 가야 한다.
   * Radix는 닫힐 때 트리거로 캐럿을 돌려주는데, 그러면 곧바로 친 키가 어디로도
   * 가지 않는다(design-review R2 H1). 고른 경우에만 그 복귀를 막는다. Esc로 그냥 닫으면
   * 트리거로 돌아간다. 메뉴를 띄운 채 숨겼으면 트리거도 사라졌으니 고르지 않았어도 막는다.
   */
  const onMenuCloseAutoFocus = (event: Event) => {
    if (!pickedRef.current && rootRef.current) return;
    pickedRef.current = false;
    settleCaret(event);
  };
  const applyFromList = (result: ReturnType<typeof focusPane>) => {
    if (!result.ok) return;
    layoutRef.current = result.layout;
    setLayout(result.layout);
    focusFocusedPane();
  };

  // 「응답 필요」·「끝남」을 인박스와 OS 알림으로(#2776). 숨겨 두었거나 안 보이는 탭이어도
  // 판정은 돈다(프로세스는 계속 돈다). 사람이 보는 칸은 터미널이 보일 때의 지금 칸이다.
  useEffect(() => {
    const order = paneIds(layout.root);
    attention.observe(
      order.flatMap((id, i) => {
        const view = sessionMap.get(id);
        const status = paneStatusOf(view);
        const mark = paneMarkOf(view);
        return view && status ? [{ paneId: id, index: i + 1, name: paneName(view), status, mark, signal: view.signal }] : [];
      }),
      active ? layout.focused : null
    );
  }, [attention, sessionMap, layout, active]);

  /** 이름을 시작한 폴더에서 얻는 세션: 제목을 보내지 않은 셸. 폴더를 따로 또 적지 않는다. */
  const namedByFolder = (view: LocalSessionView | undefined): boolean => !view?.title && view?.program.kind !== "harness";
  namesRef.current = holdNames(
    ids.filter((id) => agentOf(id) === null).map((id) => {
      const view = sessionMap.get(id);
      if (view && !namedByFolder(view)) return [id, paneName(view)] as const;
      return [id, startFolderName(view?.cwd ?? null) ?? formatMessage("desktop.terminal.shell")] as const;
    }),
    namesRef.current
  );
  /** 사람이 보는 세션의 이름(`sessionNames`). */
  const nameOf = (id: PaneId): string => {
    const held = namesRef.current.get(id);
    return held ? shownName(held) : formatMessage("desktop.terminal.shell");
  };
  /** 상태가 그 프로그램의 말이면 누가 알렸는지. 없으면 null. */
  const reportedOf = (view: LocalSessionView | undefined): string | null =>
    view && paneSourceOf(view, programName(view)) !== null ? reportedWord(formatMessage, sessionProgram(view)) : null;
  const sessionProgram = (view: LocalSessionView): string =>
    view.program.kind === "harness" ? programName(view) : formatMessage("desktop.terminal.shell");
  /** 접근성 이름과 풍선은 같은 조각을 말한다: 탭에는 점뿐이라 눈으로 보는 사람도 상태의 낱말을 풍선에서 읽는다. */
  const describeTab = (tab: Omit<DockTab, "summary" | "tip">): DockTab => {
    const lane = tab.remote ? AGENT_LANE_LABEL : null;
    const parts = [tab.name, tab.folder, tab.mark && stateWord(formatMessage, tab.mark), tab.detail, lane, tab.shared].filter(Boolean);
    return { ...tab, summary: parts.join(", "), tip: parts.join(" · ") };
  };
  const tabOf = (id: PaneId): DockTab => {
    const bound = agentOf(id);
    if (bound) {
      const summary = agent?.summary(bound) ?? null;
      return describeTab({
        id,
        name: summary?.title ?? formatMessage("desktop.terminal.agentSession"),
        folder: null,
        icon: <AgentLaneIcon className="text-agent" />,
        mark: summary?.status,
        detail: summary?.waitingLine ?? null,
        remote: true,
        shared: null,
        shareFailed: false,
      });
    }
    const session = sessionMap.get(id);
    const shareState = shareSource?.share.getState(id);
    const on = shareState?.kind === "on" || shareState?.kind === "stopping";
    return describeTab({
      id,
      name: nameOf(id),
      folder: namedByFolder(session) ? null : folderName(session?.cwd ?? null),
      icon: sessionIcon(session),
      mark: drawnMark(session),
      detail:
        paneStatusOf(session) === "waiting"
          ? waitWord(formatMessage, session?.signal ?? null)
          : reportedOf(session),
      remote: false,
      shared: !on ? null : shareState.syncFailed ? SHARE_COPY.chipSyncFailed : SHARE_COPY.chipOn(channelNameOf(shareState.channelId)),
      shareFailed: on && shareState.syncFailed,
    });
  };
  const tabs = ids.map(tabOf);

  /** 창 머리의 알약: 숨겨 두었거나 다른 화면에 있어도 하던 일의 상태가 보인다. */
  const pill = (
    <DockPill
      tabs={tabs}
      shown={active && !tab ? view.show : []}
      onPick={goTo}
      onNew={(from) => {
        if (tab) return void newSession({ kind: "shell" });
        letSessionsIn();
        openDock(from);
        setNewOpen(true);
      }}
      onSettle={settleCaret}
    />
  );

  const moveButton = movable ? (
    <HeadButton
      label={formatMessage(at === "right" ? "desktop.terminal.moveBottom" : "desktop.terminal.moveRight")}
      testId="local-terminal-move"
      onClick={() => {
        setDockPrefs({ place: at === "right" ? "bottom" : "right" });
        focusFocusedPane();
      }}
    >
      {at === "right" ? <PanelBottom aria-hidden="true" /> : <PanelRight aria-hidden="true" />}
    </HeadButton>
  ) : null;
  const max = at === "max";
  const growButton = (onClick: () => void) => (
    <HeadButton
      label={formatMessage(max ? "desktop.terminal.shrink" : "desktop.terminal.grow")}
      keys={["⌃", "⇧", "`"]}
      aria="Control+Shift+`"
      aria-pressed={max}
      testId="local-terminal-fullscreen"
      onClick={onClick}
    >
      {max ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}
    </HeadButton>
  );

  if (guest !== null) {
    // 세션이 아니라서 탭 · 새 세션 · 나누기가 없다. ⌘W는 이 칸을 닫는다(그냥 두면 앱 메뉴의 「창 닫기」가 받는다).
    const onGuestKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
      const command = resolveWorkbenchKey(event, platform);
      // 이 칸은 글자를 받지 않는다. 여기서 친 글자가 화면의 한 글자 키(새 업무 등)로 새지도 않게 한다.
      if (command === null && event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) event.stopPropagation();
      if (command === null || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      if (command.type === "close") guest.onClose();
      else if (command.type === "toggle-maximize") setDockMax(!max);
    };
    return (
      <>
        <DockFrame
          rootRef={rootRef}
          at={at}
          under={under}
          movable={movable}
          waiting={false}
          scheme={terminalSchemeAttribute(terminalTheme)}
          label={guest.title}
          onKeyDown={onGuestKeyDown}
          ghost={<><SessionIcon><SquareTerminal /></SessionIcon>{guest.title}</>}
          head={
            <>
              <span className="dock-tab min-w-0" data-shown="" data-testid="dock-guest-name">
                <span className="dock-guest-name">
                  <SessionIcon><SquareTerminal /></SessionIcon>
                  <span className="dock-tab-name">{guest.title}</span>
                  <span className="dock-folder">{guest.folder}</span>
                </span>
              </span>
              <span className="local-dock-space" />
              {moveButton}
              {growButton(() => setDockMax(!max))}
              <HeadButton label={formatMessage("common.action.close")} keys={["⌘", "W"]} aria="Meta+W" testId="dock-guest-close" onClick={guest.onClose}>
                <X aria-hidden="true" />
              </HeadButton>
            </>
          }
        >
          {guest.body}
        </DockFrame>
        {pill}
      </>
    );
  }

  if (!active) {
    return (
      <>
        {null}
        {pill}
      </>
    );
  }

  const statusView = (pane: WorkbenchPaneInfo): PaneStatusView | null => {
    const bound = agentOf(pane.id);
    if (bound) {
      const summary = agent?.summary(bound) ?? null;
      if (!summary) return null;
      return {
        mark: <StatusMark status={summary.status} />,
        label: SESSION_STATUS_LABEL[summary.status],
        waiting:
          summary.status === "waiting"
            ? {
                line: summary.waitingLine ?? "권한 확인을 기다려요",
                keycap: pane.focused ? "⌃⇧J" : pane.index <= 9 ? `⌃${pane.index}` : null,
                mark: <StatusMark status="waiting" />,
                // 칸 안 권한 카드가 같은 질문을 이미 한다(design-review R1 M1).
                inline: true,
              }
            : null,
      };
    }
    const view = sessionMap.get(pane.id);
    const status = paneStatusOf(view);
    // 신호가 없는 셸은 쉬는지 도는지 모른다. 옆 터미널의 탭처럼 아무 표지도 세우지 않는다(`drawnMark`, #8126).
    const mark = drawnMark(view);
    if (!view || !status || !mark) return null;
    const waiting =
      status === "waiting"
        ? {
            line: waitingLine(view.signal) ?? "입력을 기다려요",
            // 시안 ①: 활성 칸은 다음 기다림으로 가는 키, 나머지는 그 칸으로 가는 키.
            keycap: pane.focused ? "⌃⇧J" : pane.index <= 9 ? `⌃${pane.index}` : null,
            mark: <StatusMark status="waiting" />,
          }
        : null;
    return {
      // 실패한 턴(OSC 7501 `error`)은 「끝남」이 아니라 「실패」로 그린다(design-review #5584 H1).
      mark: <StatusMark status={mark} />,
      label: PANE_MARK_LABEL[mark],
      // 상태가 그 프로그램의 말이면 출처를 조용히 단다(ADR-0220, #5584 M2). 셸 칸에는 신호가 없다.
      source: paneSourceOf(view, programName(view)),
      waiting,
    };
  };
  const titleOf = (pane: WorkbenchPaneInfo) => {
    const bound = agentOf(pane.id);
    if (bound) return agent?.summary(bound)?.title ?? "에이전트 세션";
    return localPaneTitle(sessionMap.get(pane.id) ?? null);
  };
  const laneOf = (pane: WorkbenchPaneInfo): PaneLaneView | null => {
    // A 칸을 열 수 없는 자리(원천 없음)에서는 모든 칸이 로컬이라 표지가 말할 것이 없다.
    if (!agent) return null;
    return agentOf(pane.id)
      ? { kind: "agent", label: AGENT_LANE_LABEL, icon: <AgentLaneIcon /> }
      : { kind: "local", label: LOCAL_LANE_LABEL, icon: <SquareTerminal aria-hidden /> };
  };

  const closeConfirm = (
    <Dialog open={confirm !== null} onOpenChange={(open) => !open && setConfirm(null)}>
      {confirm ? (
        <DialogContent
          data-testid="local-terminal-close-confirm"
          onCloseAutoFocus={settleCaret}
        >
          <DialogHeader
            title={formatMessage(confirm.saved ? "desktop.terminal.askSavedTitle" : "desktop.terminal.askTitle")}
            description={
              confirm.saved
                ? formatMessage("desktop.terminal.askSavedBody")
                : formatMessage("desktop.terminal.askBody", { name: nameOf(confirm.paneId) })
            }
          />
          <DialogBody />
          <DialogFooter
            cancelLabel={formatMessage("common.action.cancel")}
            onCancel={() => setConfirm(null)}
            primaryLabel={formatMessage("desktop.terminal.end")}
            primaryTone="destructive"
            primaryTestId="local-terminal-close-confirm-ok"
            onPrimary={() => {
              const run = confirm.close;
              setConfirm(null);
              run();
            }}
          />
        </DialogContent>
      ) : null}
    </Dialog>
  );

  // ---- 시작 위치(#2775): 홈 · 최근 프로젝트 · 폴더 고르기 · worktree 격리 ------------
  const choice = start.choice;
  const choiceValue = choice.kind === "folder" ? choice.folder.path : "home";
  const shownRecent =
    choice.kind === "folder" && !start.recent.some((r) => r.path === choice.folder.path)
      ? [choice.folder, ...start.recent]
      : start.recent;
  const availability = worktreeAvailability(choice);
  const keepOpen = (event: Event) => event.preventDefault();
  const selectStart = (value: string) => {
    if (value === "home") {
      commitStart({ choice: { kind: "home" }, recent: startRef.current.recent });
    } else {
      const folder = shownRecent.find((r) => r.path === value);
      if (!folder) return;
      commitStart({ choice: { kind: "folder", folder }, recent: startRef.current.recent });
    }
    // 격리는 폴더마다 새로 고른다: 다른 폴더로 옮기면 다시 끈다.
    setWorktreeOn(false);
    setNotice(null);
  };
  /** 네이티브 폴더 대화상자. 취소는 아무 일도 아니다. 거부는 이유를 한 줄로 말한다. */
  const pickFolder = async () => {
    const pick = startSourceRef.current?.pick ?? desktopStart.pick;
    try {
      const facts = await pick();
      if (facts === null) return;
      commitStart({
        choice: { kind: "folder", folder: facts },
        recent: rememberFolder(startRef.current.recent, facts),
      });
      setWorktreeOn(false);
      setNotice(null);
    } catch (error) {
      setNotice(startErrorMessage(error));
    }
  };
  const checkedMark = <Check aria-hidden className="ml-auto size-4 shrink-0" />;
  const startItems = (
    <>
      <DropdownMenuLabel id="local-terminal-start-label" data-testid="local-terminal-start-label">
        {formatMessage("desktop.terminal.startAt")}
      </DropdownMenuLabel>
      <DropdownMenuRadioGroup
        aria-labelledby="local-terminal-start-label"
        value={choiceValue}
        onValueChange={selectStart}
      >
        <DropdownMenuRadioItem value="home" onSelect={keepOpen} data-testid="local-terminal-start-home">
          <House aria-hidden className="size-4 shrink-0 text-ink-muted" />
          {formatMessage("desktop.terminal.startHome")}
          {choiceValue === "home" ? checkedMark : null}
        </DropdownMenuRadioItem>
        {shownRecent.map((folder) => (
          <DropdownMenuRadioItem
            key={folder.path}
            value={folder.path}
            onSelect={keepOpen}
            title={folder.path}
            data-testid="local-terminal-start-recent"
          >
            <Folder aria-hidden className="size-4 shrink-0 text-ink-muted" />
            <span className="min-w-0 truncate">{folder.name}</span>
            {/* 같은 이름의 폴더가 둘일 때만 부모 이름으로 가른다. */}
            {shownRecent.some((other) => other !== folder && other.name === folder.name) ? (
              <span className="dock-folder">{parentName(folder.path)}</span>
            ) : null}
            {choiceValue === folder.path ? checkedMark : null}
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
      <DropdownMenuItem
        onSelect={(event) => {
          event.preventDefault();
          void pickFolder();
        }}
        data-testid="local-terminal-start-pick"
      >
        <FolderOpen aria-hidden className="size-4 shrink-0 text-ink-muted" />
        {formatMessage("desktop.terminal.startPick")}
      </DropdownMenuItem>
      <DropdownMenuCheckboxItem
        layout={availability.enabled ? "row" : "stack"}
        checked={worktreeOn && availability.enabled}
        disabled={!availability.enabled}
        onCheckedChange={setWorktreeOn}
        onSelect={keepOpen}
        // 꺼진 줄은 이름만 흐리게 하고 이유 줄은 또렷하게 둔다(이유가 읽혀야 한다).
        className="data-[disabled]:opacity-100"
        aria-describedby={availability.enabled ? undefined : "local-terminal-start-worktree-note"}
        data-testid="local-terminal-start-worktree"
      >
        <span className={cn("flex w-full items-center gap-2", !availability.enabled && "opacity-50")}>
          <GitBranch aria-hidden className="size-4 shrink-0 text-ink-muted" />
          {formatMessage("desktop.terminal.startWorktree")}
          <span aria-hidden className="dock-switch" />
        </span>
        {availability.enabled ? null : (
          <span
            id="local-terminal-start-worktree-note"
            className="pl-6 text-meta text-ink-muted"
            data-testid="local-terminal-start-worktree-note"
          >
            {formatMessage(availability.reason)}
          </span>
        )}
      </DropdownMenuCheckboxItem>
      <DropdownMenuSeparator />
    </>
  );

  const agentItems =
    agent && agent.candidates.length > 0 ? (
      <>
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="text-meta font-medium text-ink-muted">
          {AGENT_LANE_LABEL}
        </DropdownMenuLabel>
        {agent.candidates.map((c) => (
          <DropdownMenuItem
            key={c.id}
            onSelect={() => {
              pickedRef.current = true;
              openAgent(c.id);
            }}
            data-testid="local-terminal-open-agent"
          >
            <AgentLaneIcon className="size-4 shrink-0 text-agent" />
            <span className="min-w-0 truncate">{c.label}</span>
            <span className="ml-auto shrink-0 pl-4 text-meta text-ink-muted">
              {[c.hostName, c.harness].filter(Boolean).join(" · ")}
            </span>
          </DropdownMenuItem>
        ))}
      </>
    ) : !tab ? null : (
      // 연결된 호스트가 없으면 섹션이 통째로 사라져 「없음」이라는 말이 어디에도 없었다
      // (#3278). 가짜 클라우드 항목은 만들지 않고 「작업」의 격자에서 한 줄로만 말한다.
      <>
        <DropdownMenuSeparator />
        <p className="select-none px-2 py-1 text-meta text-ink-muted" data-testid="local-terminal-cloud-hint">
          {START_COPY.cloud}
        </p>
      </>
    );

  const newSessionItems = (
    <>
      {startItems}
      {harnesses.map((h) => {
        // 기본 AI 표에서 고른 계정(#3010). 없으면 기본 로그인의 상태만 말한다.
        const chosen =
          aiPrefs.localTerminal?.kind === "profile" && aiPrefs.localTerminal.harness === h.id
            ? aiPrefs.localTerminal
            : null;
        const meta = chosen
          ? (chosen.label ?? formatMessage("desktop.terminal.startDefaultLogin"))
          : h.auth === "needs_login"
            ? formatMessage("aiHub.overview.chipLoginNeeded")
            : null;
        return (
          <DropdownMenuItem
            key={h.id}
            onSelect={() => {
              pickedRef.current = true;
              void newHarnessSession(h.id);
            }}
            data-testid={`local-terminal-new-${h.id}`}
          >
            <SessionIcon>{toolIcon(h.id)}</SessionIcon>
            {HARNESS_LABEL[h.id] ?? h.id}
            {meta !== null ? (
              <span
                className="ml-auto min-w-0 truncate pl-4 text-meta text-ink-muted"
                data-testid={chosen ? `local-terminal-new-${h.id}-account` : undefined}
              >
                {meta}
              </span>
            ) : null}
          </DropdownMenuItem>
        );
      })}
      <DropdownMenuItem
        onSelect={() => {
          pickedRef.current = true;
          newSession({ kind: "shell" });
        }}
        data-testid="local-terminal-new-shell"
      >
        <SessionIcon>{toolIcon(undefined)}</SessionIcon>
        {formatMessage("desktop.terminal.shell")}
        <span className="ml-auto pl-4 text-meta text-ink-muted">{NEW_SESSION_KEY}</span>
      </DropdownMenuItem>
      {agentItems}
    </>
  );

  /** 「작업」 화면의 머리: 접힌 목록 대신 서는 「새 세션」. ⌘J는 목록으로 간다(#2856). */
  const sessionMenus = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size="sm" data-testid="local-terminal-new" aria-keyshortcuts="Control+Shift+N">
          <Plus aria-hidden className="size-4" />
          새 세션
          <ChevronDown aria-hidden className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onCloseAutoFocus={onMenuCloseAutoFocus}>
        {newSessionItems}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const grid = (
    <WorkbenchGrid
      className="flex-1"
      label="내 작업 칸"
      layout={layout}
      onLayoutChange={(next) => {
        setNotice(null);
        setLayout(next);
      }}
      storage={storage}
      platform={platform}
      paneTitle={titleOf}
      paneStatus={statusView}
      paneLane={laneOf}
      paneShare={shareSource ? shareChromeOf : undefined}
      renderPane={(pane) => {
        const bound = agentOf(pane.id);
        if (bound && agent) return agent.render(bound, pane.id);
        return <LocalTerminalPane key={round} pane={pane} platform={platform} sessions={sessions} startAt={lastPlace} keep />;
      }}
      onRequestClose={requestClose}
      onCloseLastPane={onCloseLastPane}
      notice={notice}
      lingeringNotice={runningPaneNotice(sessionMap, ids)}
    />
  );

  if (tab) {
    const listInputs: SessionListInput[] = ids.flatMap((id, i) => {
      const bound = agentOf(id);
      if (bound) {
        const summary = agent?.summary(bound) ?? null;
        return [
          {
            paneId: id,
            index: i + 1,
            title: summary?.title ?? "에이전트 세션",
            // 목록에서도 레인을 글로 말한다(색에 기대지 않는다).
            harness: summary ? `${summary.harness} · 에이전트` : "에이전트",
            status: summary?.status ?? "idle",
            shared: false,
            // A 세션의 폴더는 서버에 없다(ADR-0188 D6). 「폴더」 묶음에 둔다.
            git: PANE_GIT_UNKNOWN,
          },
        ];
      }
      const view = sessionMap.get(id);
      if (!view) return [];
      const harness = view.program.kind === "harness" ? view.program.id : "셸";
      const programName =
        view.program.kind === "harness" ? HARNESS_LABEL[view.program.id] ?? view.program.id : "셸";
      // 칸 머리와 같은 출처 줄(#5584 r2 M3). 프로그램의 말일 때만 있다.
      const source = paneSourceOf(view, programName);
      return [
        {
          paneId: id,
          index: i + 1,
          title: view.title ?? programName,
          harness,
          ...(drawnMark(view) === undefined ? { status: "idle" as const, quiet: true } : { status: paneStatusOf(view) ?? "idle" }),
          ...(isFailedMark(paneMarkOf(view)) ? { failed: true } : {}),
          ...(source === null ? {} : { source }),
          // L 세션 공유(ADR-0190 D4-b): 기본 꺼짐. 사람이 「채널에 공유」를 골라야 켜진다(#2867).
          shared: shareSource?.share.getState(id).kind === "on",
          // 읽기 전이면 「확인 중」(null). 시작 중이거나 PTY가 있는 칸은 곧 읽는다. PTY 없이
          // 끝난 칸(읽기 전에 끝남)은 셸이 git 읽기를 거절하므로 「폴더」다.
          git:
            gitFacts.get(id) ??
            (view.phase === "starting" || sessions.ptyIdOf(id) !== null ? null : PANE_GIT_UNKNOWN),
        },
      ];
    });
    // 「내 작업」(#2854·#2856, 시안 ①): 세션 목록 268 | 머리 줄 48 · 격자 좌우 여백 12.
    // 배치 프리셋(T5)·worktree 보기(T6)·로그 패널(T7)은 각 이슈가 머리 줄에 붙인다.
    return (
      <div
        ref={rootRef as RefObject<HTMLDivElement>}
        data-testid="my-work-tab"
        data-session-list={list.open ? "open" : "closed"}
        className="flex min-h-0 min-w-0 flex-1"
      >
        {list.open && bodySlot
          ? createPortal(
              <SessionList
                ref={listRef}
                sessions={listInputs}
                focusedPaneId={layout.focused}
                platform={platform}
                onActivate={(paneId) => applyFromList(focusPane(layoutRef.current, paneId))}
                onMaximize={(paneId) => applyFromList(toggleMaximize(layoutRef.current, paneId))}
                onFocusIndex={(index) => applyFromList(focusIndex(layoutRef.current, index))}
                newSessionItems={newSessionItems}
                onNewSessionMenuCloseAutoFocus={onMenuCloseAutoFocus}
                rowMenu={shareSource ? shareEntriesOf : undefined}
              />,
              bodySlot
            )
          : null}
        <section aria-labelledby="my-work-title" className="flex min-h-0 min-w-0 flex-1 flex-col">
          <header className="flex h-work-tab-bar shrink-0 items-center gap-2 pl-4 pr-3">
            {/* 접힌 목록을 펴는 단추는 이 머리에 없다(#3280): 제목줄의 접기 단추와 ⌘B가 한다. */}
            <h1 id="my-work-title" className="shrink-0 text-title font-bold text-ink">
              {WORK_NAV.mine}
            </h1>
            <span className="flex-1" />
            <TryOnHeadSlot layer="route" />
            {list.open ? null : sessionMenus}
          </header>
          <div ref={bodyRef} className="flex min-h-0 flex-1 flex-col px-3 pb-1">
            {grid}
          </div>
        </section>
        {closeConfirm}
        {shareDialogNode}
        {pill}
      </div>
    );
  }

  // ---- 대화 옆 ----------------------------------------------------------------
  const now = tabs.find((t) => t.id === view.focused) ?? tabs[0]!;
  const canBeside = view.show.length < DOCK_MAX_PANES;
  const actionsOf = (id: PaneId): DockTabAction[] => [
    ...(canBeside && !view.show.includes(id)
      ? [{ id: "beside", label: formatMessage("desktop.terminal.beside"), onSelect: () => showBeside(id) }]
      : []),
    ...(shareEntriesOf(id) ?? []),
    {
      id: "end",
      label: formatMessage(agentOf(id) ? "desktop.terminal.closeTab" : "desktop.terminal.endSession"),
      danger: agentOf(id) === null,
      onSelect: () => requestEnd(id),
    },
  ];
  /** 목록에서 고른 뒤 메뉴가 닫히면 캐럿은 단추가 아니라 터미널로 간다. */
  const picked = (run: () => void) => () => {
    pickedRef.current = true;
    run();
  };

  const chromeOf = (id: PaneId): DockPaneChrome => {
    const info = tabs.find((t) => t.id === id) ?? now;
    const session = agentOf(id) ? undefined : sessionMap.get(id);
    return {
      label: info.summary,
      description: reportedOf(session) ?? undefined,
      waiting: info.mark === "waiting",
      name: (
        <header className="dock-pane-name" data-testid="local-terminal-pane-name">
          <SessionIcon>{info.icon}</SessionIcon>
          <span className="min-w-0 truncate">{info.name}</span>
          {info.folder === null ? null : <span className="dock-folder">{info.folder}</span>}
          <ShareMark tab={info} />
          {info.mark === "waiting" ? (
            <SessionStateChip status="waiting" label={stateWord(formatMessage, "waiting")} title={info.detail ?? undefined} />
          ) : null}
          <IconButton
            size="xs"
            label={formatMessage("desktop.terminal.takeOut")}
            tooltipSide="bottom"
            tooltipAlign="end"
            onClick={() => takeOutPane(id)}
            data-testid="local-terminal-take-out"
            className="dock-button ml-auto rounded-md opacity-0 focus-visible:opacity-100 group-hover/pane:opacity-100"
          >
            <X aria-hidden="true" />
          </IconButton>
        </header>
      ),
    };
  };

  // 대화 옆에는 칸의 번호가 보이지 않는다. 어느 세션인지 이름으로 말한다.
  const calledName = (id: PaneId) => {
    const tab = tabs.find((t) => t.id === id);
    return `「${[tab?.name, tab?.folder].filter(Boolean).join(" · ")}」`;
  };
  const unsaved = storage === "unavailable" || place.storageFailed ? formatMessage("desktop.terminal.storageFailed") : null;
  const lingering = runningPaneNotice(sessionMap, ids, calledName) ?? unsaved;
  // 닫았는지는 이름이 아니라 세션 id로 견준다. 도구는 일이 바뀔 때마다 제목을 바꾸고, 그때마다 닫은 말이 다시 서면 안 된다.
  const lingeringKey = runningPaneNotice(sessionMap, ids, (id) => id) ?? unsaved;
  const message = notice ?? (lingeringKey === dismissed ? null : lingering);
  const splitWays: SplitAxis[] = !canBeside ? [] : max ? ["row", "column"] : [axis];

  return (
    <>
    <DockFrame
      rootRef={rootRef}
      at={at}
      under={under}
      movable={movable}
      waiting={view.show.length === 1 && now.mark === "waiting"}
      scheme={terminalSchemeAttribute(terminalTheme)}
      label={formatMessage("desktop.terminal.title")}
      onKeyDown={onDockKeyDown}
      ghost={
        <>
          <SessionIcon>{now.icon}</SessionIcon>
          {tabs.length === 1
            ? now.name
            : formatMessage("desktop.terminal.moving", { name: now.name, count: tabs.length - 1 })}
        </>
      }
      head={
        <>
          <DockTabs
            tabs={tabs}
            shown={view.show}
            focused={view.focused}
            actionsOf={actionsOf}
            onPick={goTo}
            onEnd={requestEnd}
            onMenuClose={settleCaret}
          />
          <DockSessionMenu
            tabs={tabs}
            shown={view.show}
            axis={axis}
            canBeside={canBeside}
            // 공유는 키보드로 닿는 다른 길이 없어 여기에도 둔다. 끝내기는 ⌘W · 탭의 × · Delete가 있다.
            actions={(shareEntriesOf(view.focused) ?? []).map((action) => ({ ...action, onSelect: picked(action.onSelect) }))}
            open={jumpOpen}
            onOpenChange={setJumpOpen}
            onPick={(id) => picked(() => goTo(id))()}
            onBeside={(id) => picked(() => showBeside(id))()}
            onNew={picked(() => newSession({ kind: "shell" }))}
            onCloseAutoFocus={onMenuCloseAutoFocus}
          />
          <DropdownMenu open={newOpen} onOpenChange={setNewOpen}>
            <DropdownMenuTrigger asChild>
              <HeadButton
                label={formatMessage("desktop.terminal.newSession")}
                keys={["⌃", "⇧", "N"]}
                aria="Control+Shift+N"
                testId="local-terminal-new"
              >
                <Plus aria-hidden="true" />
              </HeadButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent className="dock-menu" data-testid="local-terminal-new-list" onCloseAutoFocus={onMenuCloseAutoFocus}>
              {newSessionItems}
            </DropdownMenuContent>
          </DropdownMenu>
          <span className="local-dock-space" />
          {max ? <TryOnHeadSlot layer="fullscreen-overlay" /> : null}
          {splitWays.map((way) => (
            <HeadButton
              key={way}
              label={formatMessage(way === "row" ? "desktop.terminal.splitRow" : "desktop.terminal.splitColumn")}
              keys={way === "row" ? ["⌘", "D"] : ["⌘", "⇧", "D"]}
              aria={way === "row" ? "Meta+D" : "Meta+Shift+D"}
              testId={`local-terminal-split-${way}`}
              onClick={() => splitDock(way)}
            >
              {way === "row" ? <Columns2 aria-hidden="true" /> : <Rows2 aria-hidden="true" />}
            </HeadButton>
          ))}
          {moveButton}
          {growButton(toggleMax)}
          <HeadButton
            label={formatMessage("desktop.terminal.hide")}
            keys={["⌃", "`"]}
            aria="Control+`"
            testId="local-terminal-dock-close"
            onClick={closeDock}
          >
            <X aria-hidden="true" />
          </HeadButton>
        </>
      }
    >
      {/* 알림은 늘 있는 live 영역에 담는다. 뜨고 질 때 터미널의 크기가 바뀌지 않게 머리 아래에 겹친다. */}
      <div role="status" aria-live="polite" className="dock-notice">
        {message === null ? null : (
          <div className="flex items-center gap-2 rounded-md card-edge bg-surface-raised py-1 pl-3 pr-1 text-meta text-ink shadow-sm">
            <p className="min-w-0 flex-1 break-keep" data-testid="workbench-notice">
              {message}
            </p>
            <IconButton
              size="xs"
              label={formatMessage("common.action.close")}
              tooltip={false}
              onClick={() => (notice === null ? setDismissed(lingeringKey) : setNotice(null))}
              className="dock-button rounded-md"
            >
              <X aria-hidden="true" />
            </IconButton>
          </div>
        )}
      </div>
      <DockPanes
        view={view}
        axis={axis}
        areaRef={bodyRef}
        order={ids}
        chromeOf={chromeOf}
        renderPane={(pane) => {
          const bound = agentOf(pane.id);
          if (bound && agent) return agent.render(bound, pane.id);
          return (
            <LocalTerminalPane
              key={round}
              pane={pane}
              platform={platform}
              sessions={sessions}
              label={formatMessage("desktop.terminal.paneLabel", { name: nameOf(pane.id) })}
              hint={formatMessage("desktop.terminal.paneHint")}
              startAt={lastPlace}
              keep
            />
          );
        }}
        onFocusPane={(id) => showView(showTab(viewRef.current, id))}
        onView={(next) => showView(next)}
      />
      {closeConfirm}
      {shareDialogNode}
    </DockFrame>
    {pill}
    </>
  );
}

function useSyncSessions(sessions: LocalSessions) {
  return useSyncExternalStore(sessions.subscribe, sessions.getSnapshot, sessions.getSnapshot);
}

/** 머리의 아이콘 단추. 메뉴의 방아쇠(asChild)가 ref와 속성을 넘기므로 받아 준다. */
const HeadButton = forwardRef<
  HTMLButtonElement,
  Omit<IconButtonProps, "size" | "variant"> & { keys?: readonly string[]; aria?: string; testId: string }
>(function HeadButton({ keys, aria, testId, className, ...rest }, ref) {
  return (
    <IconButton
      ref={ref}
      size="xs"
      tooltipSide="bottom"
      tooltipAlign="end"
      tooltipShortcut={keys}
      aria-keyshortcuts={aria}
      data-testid={testId}
      className={cn("dock-button rounded-md", className)}
      {...rest}
    />
  );
});

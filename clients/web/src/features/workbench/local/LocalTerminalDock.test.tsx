// @vitest-environment jsdom

import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { mountSidebarBodySlotForTest } from "@/features/sidebar/sidebarBodySlot";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkbenchPaneInfo } from "../WorkbenchGrid";
import { createLocalSessions, type LocalSessions, type MirrorTerminal } from "./localSessions";
import { dockSnapshot, resetDockStateForTest } from "./dockState";
import { dockPlaceSnapshot, resetDockPlaceForTest } from "./dockPlace";
import {
  SIDEBAR_COLLAPSED_KEY,
  resetSidebarCollapsedForTest,
  setSidebarCollapsed,
} from "@/app/sidebarCollapseStore";

// 도크의 키 경계를 실제 DOM 사건으로 잰다. 칸 안의 xterm은 같은 모양의
// 가짜(`.xterm` 안의 textarea)로 바꾼다: 여기서 재는 것은 xterm이 아니라
// 도크가 키를 누구에게 주는가다.

vi.mock("./LocalTerminalPane", () => ({
  localPaneTitle: () => "로컬 · 셸",
  runningPaneNotice: () => null,
  LocalTerminalPane: ({ pane, sessions }: { pane: WorkbenchPaneInfo; sessions: LocalSessions }) => {
    useEffect(() => {
      void sessions.ensure(pane.id, 80, 24);
    }, [pane.id, sessions]);
    return createElement(
      "div",
      { className: "xterm" },
      createElement("textarea", { "data-testid": `fake-xterm-${pane.id}`, className: "xterm-helper-textarea" })
    );
  },
}));

// 세션 목록의 git 읽기(#2855 `readWorkbenchGit`). PTY 1은 주 worktree, 2는 연결된
// worktree다. 목록이 부른 명령을 모두 적는다.
const gitCalls: string[] = [];
const GIT_WORKTREES = {
  kind: "worktrees",
  worktrees: [
    { folder: "momo", branch: "main", detached: false, locked: false, prunable: false },
    { folder: "2774-xterm", branch: "feat/2774-xterm", detached: false, locked: false, prunable: false },
  ],
};
vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  detectLocalHarnesses: async () => [],
  readWorkbenchGit: async (command: string, ptyId: number) => {
    gitCalls.push(`${command}:${ptyId}`);
    const folder = ptyId === 1 ? "momo" : "2774-xterm";
    switch (command) {
      case "g1":
        return { outcome: "ok", value: { kind: "repo", name: folder } };
      case "g2":
        return { outcome: "ok", value: { kind: "branch", name: ptyId === 1 ? "main" : "feat/2774-xterm" } };
      case "g3":
        return { outcome: "ok", value: GIT_WORKTREES };
      case "g7":
        return ptyId === 1
          ? { outcome: "noUpstream" }
          : { outcome: "ok", value: { kind: "diff", files: [], totals: { files: 3, added: 128, deleted: 40, binary: 0 } } };
      default:
        return { outcome: "unknown" };
    }
  },
}));

const { LocalTerminalDock } = await import("./LocalTerminalDock");

function fakeSessions() {
  const kills: number[] = [];
  const signals = new Map<number, (s: unknown) => void>();
  const mirror = (): MirrorTerminal => ({
    cols: 80,
    rows: 24,
    write: (_d, cb) => cb?.(),
    resize: () => undefined,
    dispose: () => undefined,
    onTitleChange: () => ({ dispose: () => undefined }),
  });
  let id = 1;
  const sessions = createLocalSessions({
    pty: {
      spawn: async (_r, _o, _e, onSignal) => {
        signals.set(id, onSignal ?? (() => undefined));
        return id++;
      },
      write: async () => undefined,
      resize: async () => undefined,
      kill: async (n) => void kills.push(n),
      ack: async () => undefined,
    },
    loadMirror: async () => ({ create: () => ({ mirror: mirror(), serialize: () => "" }) }),
    storage: () => null,
  });
  /** 하네스 hook 신호(#2776)를 PTY `ptyId`의 칸에 보낸다. */
  const signal = (ptyId: number, value: unknown) => act(() => signals.get(ptyId)?.(value));
  return { sessions, kills, signal };
}

const reactAct = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let unmountSlot: (() => void) | null = null;
let host: HTMLElement | null = null;
let composer: HTMLTextAreaElement | null = null;
let windowKeys: string[] = [];
const onWindowKey = (event: KeyboardEvent) => windowKeys.push(`${event.metaKey ? "⌘" : ""}${event.key}`);

async function mount(sessions: LocalSessions, presentation?: "dock" | "tab") {
  unmountSlot = mountSidebarBodySlotForTest();
  host = document.createElement("main");
  document.body.append(host);
  composer = document.createElement("textarea");
  composer.setAttribute("data-testid", "composer");
  document.body.append(composer);
  root = createRoot(host);
  await act(async () => {
    root?.render(createElement(LocalTerminalDock, { sessions, platform: "mac", presentation }));
  });
}

function key(target: EventTarget, init: KeyboardEventInit) {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

function q(id: string) {
  return document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
}

beforeAll(() => {
  reactAct.IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView = () => undefined;
  HTMLElement.prototype.hasPointerCapture = () => false;
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

beforeEach(() => {
  resetDockStateForTest();
  windowKeys = [];
  window.addEventListener("keydown", onWindowKey);
  try {
    window.localStorage.clear();
  } catch {
    /* jsdom storage */
  }
  resetDockPlaceForTest();
  resetSidebarCollapsedForTest();
});

afterEach(() => {
  window.removeEventListener("keydown", onWindowKey);
  if (root) act(() => root?.unmount());
  root = null;
  unmountSlot?.();
  unmountSlot = null;
  host?.remove();
  composer?.remove();
});

describe("⌃` 도크 (ADR-0190 D5)", () => {
  it("한글 2벌식(key ₩)에서도 컴포저에서 ⌃`로 열고, 다시 누르면 닫고 캐럿을 돌려준다", async () => {
    const { sessions } = fakeSessions();
    await mount(sessions);
    composer!.focus();
    const open = key(composer!, { code: "Backquote", key: "₩", ctrlKey: true });
    expect(open.defaultPrevented).toBe(true);
    expect(dockSnapshot().open).toBe(true);
    await vi.waitFor(() => expect(q("local-terminal-dock")).not.toBeNull());
    // 컴포저에 ₩가 들어가지 않도록 창의 다른 처리기에도 가지 않는다.
    expect(windowKeys).toEqual([]);

    key(q("fake-xterm-p1") ?? document.body, { code: "Backquote", key: "₩", ctrlKey: true });
    expect(dockSnapshot().open).toBe(false);
    expect(q("local-terminal-dock")).toBeNull();
    expect(document.activeElement).toBe(composer);
  });

  it("⌃⇧`는 키워서 열고, 다시 누르면 고른 자리로 되돌린다", async () => {
    const { sessions } = fakeSessions();
    await mount(sessions);
    key(document.body, { code: "Backquote", key: "~", ctrlKey: true, shiftKey: true });
    expect(dockSnapshot().open).toBe(true);
    await vi.waitFor(() => expect(q("local-terminal-dock")?.dataset.at).toBe("max"));
    expect(q("local-terminal-fullscreen")?.getAttribute("aria-pressed")).toBe("true");
    key(document.body, { code: "Backquote", key: "~", ctrlKey: true, shiftKey: true });
    expect(dockSnapshot().open).toBe(true);
    expect(q("local-terminal-dock")?.dataset.at).not.toBe("max");
  });
});

describe("터미널 입력이 먼저", () => {
  async function openWithPane() {
    const { sessions, kills } = fakeSessions();
    await mount(sessions);
    key(document.body, { code: "Backquote", key: "`", ctrlKey: true });
    await vi.waitFor(() => expect(q("fake-xterm-p1")).not.toBeNull());
    await vi.waitFor(() => expect(sessions.getSnapshot().get("p1")?.phase).toBe("running"));
    return { sessions, kills, input: q("fake-xterm-p1")! };
  }

  it("터미널 안의 ⌘K·⌥↑·Esc는 앱 단축키 처리기에 닿지 않는다", async () => {
    const { input } = await openWithPane();
    key(input, { code: "KeyK", key: "k", metaKey: true });
    key(input, { code: "ArrowUp", key: "ArrowUp", altKey: true });
    key(input, { code: "Escape", key: "Escape" });
    expect(windowKeys).toEqual([]);
    // Esc는 도크를 닫지 않는다(vim).
    expect(dockSnapshot().open).toBe(true);
  });

  it("터미널 밖(컴포저)의 ⌘K는 그대로 앱에 간다", async () => {
    await openWithPane();
    key(composer!, { code: "KeyK", key: "k", metaKey: true });
    expect(windowKeys).toEqual(["⌘k"]);
  });

  it("터미널 안의 ⌘D는 앱이 받는다(표의 앱 키)", async () => {
    const { input } = await openWithPane();
    const event = key(input, { code: "KeyD", key: "ㅇ", metaKey: true });
    // jsdom에는 크기가 없어 「좁다」고 거부한다. 거부 문구가 떴다는 것이
    // 앱이 키를 받았다는 증거다.
    expect(event.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(q("workbench-notice")?.textContent).toContain("Not enough room to split"));
  });

  it("⌘W는 실행 중인 칸을 바로 닫지 않고 확인을 받는다. 확인하면 프로세스를 끝내고 도크를 닫는다", async () => {
    const { input, kills } = await openWithPane();
    key(input, { code: "KeyW", key: "w", metaKey: true });
    await vi.waitFor(() => expect(q("local-terminal-close-confirm")).not.toBeNull());
    expect(kills).toEqual([]);
    act(() => q("local-terminal-close-confirm-ok")!.click());
    expect(kills).toEqual([1]);
    expect(dockSnapshot().open).toBe(false);
  });

  it("⌃⇧J는 기다리는 칸이 없다고 말한다", async () => {
    const { input } = await openWithPane();
    key(input, { code: "KeyJ", key: "J", ctrlKey: true, shiftKey: true });
    await vi.waitFor(() =>
      expect(q("workbench-notice")?.textContent).toBe("No sessions need a response.")
    );
  });
});

describe("「내 작업」 탭 (#2854)", () => {
  it("도크가 닫혀 있어도 격자를 그리고, 도크 여닫이 단추 없이 제목이 「이 기기 터미널」이다(ADR-0202 D6)", async () => {
    const { sessions } = fakeSessions();
    await mount(sessions, "tab");
    expect(dockSnapshot().open).toBe(false);
    await vi.waitFor(() => expect(q("fake-xterm-p1")).not.toBeNull());
    expect(q("my-work-tab")?.querySelector("h1")?.textContent).toBe("이 기기 터미널");
    expect(q("local-terminal-dock")).toBeNull();
    expect(q("local-terminal-fullscreen")).toBeNull();
    expect(q("local-terminal-dock-close")).toBeNull();
    // 세션 목록(#2856)이 펴져 있으면 「새 세션」은 목록 바닥에 있다(시안 ① `.newbtn`).
    expect(q("session-list-new")).not.toBeNull();
    expect(q("local-terminal-new")).toBeNull();
  });

  it("⌃`·⌃⇧`는 탭에서 도크를 열지 않는다(같은 칸이 두 번 붙지 않는다). 키는 터미널에 새지 않는다", async () => {
    const { sessions } = fakeSessions();
    await mount(sessions, "tab");
    await vi.waitFor(() => expect(q("fake-xterm-p1")).not.toBeNull());
    const toggle = key(q("fake-xterm-p1")!, { code: "Backquote", key: "`", ctrlKey: true });
    const full = key(document.body, { code: "Backquote", key: "~", ctrlKey: true, shiftKey: true });
    expect(toggle.defaultPrevented).toBe(true);
    expect(full.defaultPrevented).toBe(true);
    expect(dockSnapshot().open).toBe(false);
    expect(dockPlaceSnapshot().max).toBe(false);
  });

  it("마지막 칸을 닫아도 탭은 닫히지 않고 빈 칸 하나로 돌아간다. 도크 상태도 건드리지 않는다", async () => {
    const { sessions, kills } = fakeSessions();
    // 도크가 열린 채로 들어온 경우: 탭이 closeDock()을 부르면 여기서 false가 된다
    // (검수 #2927 N1 — 닫힌 도크로 시작하면 이 단정은 공허하다).
    resetDockStateForTest({ open: true });
    await mount(sessions, "tab");
    await vi.waitFor(() => expect(sessions.getSnapshot().get("p1")?.phase).toBe("running"));
    key(q("fake-xterm-p1")!, { code: "KeyW", key: "w", metaKey: true });
    await vi.waitFor(() => expect(q("local-terminal-close-confirm")).not.toBeNull());
    act(() => q("local-terminal-close-confirm-ok")!.click());
    expect(kills).toEqual([1]);
    expect(q("my-work-tab")).not.toBeNull();
    expect(dockSnapshot().open).toBe(true);
    // 그 빈 칸에서 새 세션을 열면 뜬다. 칸의 id가 그대로라 칸이 다시 서지 않으면 아무 일도 일어나지 않는다.
    expect(sessions.getSnapshot().has("p1")).toBe(false);
    key(document.body, { code: "KeyN", key: "N", ctrlKey: true, shiftKey: true });
    await vi.waitFor(() => expect(sessions.getSnapshot().get("p1")?.phase).toBe("running"));
    expect(document.querySelectorAll("[data-pane-id]")).toHaveLength(1);
  });
});

describe("도는 칸 알림은 격자 상태 줄로 (R5 B-1)", () => {
  it("입력 거부가 저장 실패보다 먼저, 칸 번호와 함께", async () => {
    const { runningPaneNotice } = await vi.importActual<typeof import("./LocalTerminalPane")>("./LocalTerminalPane");
    const base = { program: { kind: "shell" as const }, title: null, signal: null, exit: null, error: null, restored: false };
    const views = new Map([
      ["p1", { ...base, paneId: "p1", phase: "running" as const, inputNotice: null, storageFailed: true }],
      ["p2", { ...base, paneId: "p2", phase: "running" as const, inputNotice: "보내지 못했어요.", storageFailed: false }],
      ["p3", { ...base, paneId: "p3", phase: "exited" as const, inputNotice: "x", storageFailed: true }],
    ]);
    expect(runningPaneNotice(views, ["p1", "p2", "p3"])).toBe("2번 칸: 보내지 못했어요.");
    // 번호가 보이지 않는 대화 옆에서는 이름으로 말한다.
    expect(runningPaneNotice(views, ["p1", "p2", "p3"], (id) => `「${id}」`)).toBe("「p2」: 보내지 못했어요.");
    views.delete("p2");
    expect(runningPaneNotice(views, ["p1", "p3"])).toMatch(/^1번 칸의 화면을 저장하지 못했어요/);
    expect(runningPaneNotice(new Map(), [])).toBeNull();
  });
});

// 두 칸(p1 | p2) 배치를 미리 둔다. jsdom에는 크기가 없어 ⌘D 분할이 거부된다.
function seedTwoPanes() {
  window.localStorage.setItem(
    "momo.web.workbench.layout.v1:dock",
    JSON.stringify({
      v: 1,
      root: {
        kind: "split",
        id: "s1",
        axis: "row",
        ratio: 0.5,
        first: { kind: "pane", id: "p1" },
        second: { kind: "pane", id: "p2" },
      },
      focused: "p1",
      maximized: null,
      seq: 3,
    })
  );
}

function rows() {
  return [...document.querySelectorAll<HTMLElement>("[data-testid='session-list-row']")];
}

describe("세션 목록 (#2856)", () => {
  beforeEach(() => {
    gitCalls.length = 0;
  });

  async function mountTwo() {
    seedTwoPanes();
    const { sessions, signal } = fakeSessions();
    await mount(sessions, "tab");
    await vi.waitFor(() => expect(q("fake-xterm-p2")).not.toBeNull());
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    await vi.waitFor(() => expect(q("session-list")?.textContent).toContain("feat/2774-xterm"));
    return { sessions, signal };
  }

  it("저장소 하나 → 머리 없음, worktree마다 세션 하나 → 평탄화, diff는 G7만. git 읽기는 G1·G2·G3·G7뿐", async () => {
    await mountTwo();
    expect(q("session-list-group")).toBeNull();
    expect(document.querySelectorAll("[data-testid='session-list-worktree']")).toHaveLength(0);
    const [first, second] = rows();
    expect(first!.textContent).toContain("main");
    expect(first!.textContent).toContain("기본");
    expect(second!.textContent).toContain("feat/2774-xterm");
    expect(second!.textContent).toContain("+128");
    expect(second!.textContent).toContain("−40");
    // 기준점이 없는 주 worktree에는 숫자가 없다.
    expect(first!.textContent).not.toMatch(/[+−]\d/);
    expect(q("session-list-repo")?.textContent).toContain("momo");
    expect(q("session-list-repo")?.textContent).toContain("2 worktree · 2 세션");
    expect(new Set(gitCalls.map((c) => c.split(":")[0]))).toEqual(new Set(["g1", "g2", "g3", "g7"]));
  });

  it("⌘J는 목록의 지금 칸 행으로, ↓와 ⌃2는 칸 2로 간다", async () => {
    await mountTwo();
    key(document.body, { code: "KeyJ", key: "j", metaKey: true });
    await vi.waitFor(() => expect(document.activeElement?.getAttribute("data-session-pane")).toBe("p1"));
    key(document.activeElement!, { code: "ArrowDown", key: "ArrowDown" });
    expect(document.activeElement?.getAttribute("data-session-pane")).toBe("p2");
    key(document.activeElement!, { code: "Digit2", key: "2", ctrlKey: true });
    await vi.waitFor(() => expect(document.activeElement).toBe(q("fake-xterm-p2")));
    expect(rows()[1]!.getAttribute("aria-current")).toBe("true");
    expect(rows()[0]!.hasAttribute("aria-current")).toBe(false);
  });

  it("행을 누르면 그 칸으로, 두 번 누르면 최대화", async () => {
    await mountTwo();
    act(() => rows()[1]!.click());
    await vi.waitFor(() => expect(document.activeElement).toBe(q("fake-xterm-p2")));
    act(() => {
      rows()[1]!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    await vi.waitFor(() =>
      expect(document.querySelector("[data-pane-id='p2']")?.hasAttribute("data-maximized")).toBe(true)
    );
  });

  it("필터 「응답 필요」는 한 줄 + 「전부 보기」, 묶기 선택은 기억한다", async () => {
    await mountTwo();
    act(() => q("session-list-filter-waiting")!.click());
    expect(q("session-list-empty")?.querySelector("p")?.textContent).toBe("응답이 필요한 세션이 없어요");
    // 찾은 것이 없을 때도 한 문장이고 마침표가 없다(#8126 8번).
    act(() => q("session-list-search-toggle")!.click());
    const find = q("session-list-search") as HTMLInputElement;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(find, "없는이름");
      find.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(q("session-list-empty")?.querySelector("p")?.textContent).toBe("찾는 세션이 없어요");
    expect(q("session-list-filter-waiting")?.getAttribute("aria-pressed")).toBe("true");
    act(() => q("session-list-show-all")!.click());
    expect(rows()).toHaveLength(2);
    expect(JSON.parse(window.localStorage.getItem("momo.web.workbench.sessionList.v1") ?? "{}")).toMatchObject({
      filter: "all",
    });
  });

  it("접힌 목록(제목줄 단추·⌘B의 공유 상태)은 머리 줄에 「새 세션」만 남기고, ⌘J는 다시 펴고 행으로 간다 (#3280)", async () => {
    await mountTwo();
    // 목록 안에는 접기 단추도, 머리 줄에는 펴기 단추도 없다(제목줄 단추 하나가 한다).
    expect(q("session-list-collapse")).toBeNull();
    expect(q("session-list-expand")).toBeNull();
    act(() => setSidebarCollapsed(true));
    expect(q("session-list")).toBeNull();
    expect(q("session-list-expand")).toBeNull();
    expect(q("local-terminal-new")).not.toBeNull();
    // 「내 작업」에서 ⌘J는 목록으로 간다. ⌘J를 내건 칸 목록 단추는 도크에만 있다(design-review H2).
    expect(q("local-terminal-jump")).toBeNull();
    expect(document.querySelectorAll("[aria-keyshortcuts='Meta+J']")).toHaveLength(0);
    // 접힘은 기기별로 기억한다(#3280이 #1864의 비저장을 이 패널에서 대체한다).
    expect(window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY)).toBe("1");
    key(document.body, { code: "KeyJ", key: "j", metaKey: true });
    await vi.waitFor(() => expect(q("session-list")).not.toBeNull());
    await vi.waitFor(() => expect(document.activeElement?.getAttribute("data-session-row")).toBe(""));
    expect(window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY)).toBeNull();
  });

  it("hook 신호가 칸 머리·테두리·바닥 띠·목록을 바꾸고, ⌃⇧J가 기다리는 칸으로 간다 (#2776)", async () => {
    const { signal } = await mountTwo();
    const pane = (id: string) => document.querySelector<HTMLElement>(`[data-pane-id="${id}"]`)!;
    expect(pane("p2").hasAttribute("data-waiting")).toBe(false);
    signal(2, "waiting-permission");
    await vi.waitFor(() => expect(pane("p2").hasAttribute("data-waiting")).toBe(true));
    expect(pane("p2").getAttribute("aria-label")).toContain("응답 필요");
    expect(pane("p2").querySelector("[data-testid='workbench-pane-waiting']")?.textContent).toContain(
      "실행 허락을 기다려요"
    );
    expect(pane("p2").querySelector("[data-testid='status-mark']")?.getAttribute("data-status")).toBe("waiting");
    // 신호가 없는 셸은 쉬는지 도는지 모른다: 칸 머리에도 목록에도 상태를 적지 않는다(#8126).
    expect(pane("p1").querySelector("[data-testid='status-mark']")).toBeNull();
    expect(pane("p1").getAttribute("aria-label")).not.toContain("실행 중");
    const quiet = document.querySelector("[data-testid='session-list-row'][data-session-pane='p1']")!;
    expect(quiet.querySelector("[data-testid='session-row-chip']")).toBeNull();
    expect(quiet.getAttribute("aria-label")).not.toContain("실행 중");
    await vi.waitFor(() =>
      expect(document.querySelector("[data-testid='session-list-row'][data-status='waiting']")).not.toBeNull()
    );

    act(() => pane("p1").focus());
    key(document.body, { code: "KeyJ", key: "J", ctrlKey: true, shiftKey: true });
    await vi.waitFor(() => expect(pane("p2").hasAttribute("data-focused")).toBe(true));

    signal(2, "turn-done");
    await vi.waitFor(() => expect(pane("p2").hasAttribute("data-waiting")).toBe(false));
    expect(pane("p2").querySelector("[data-testid='status-mark']")?.getAttribute("data-status")).toBe("done");
    // 이제 기다리는 칸이 없다.
    key(document.body, { code: "KeyJ", key: "J", ctrlKey: true, shiftKey: true });
    await vi.waitFor(() => expect(q("workbench-notice")?.textContent).toBe("No sessions need a response."));
  });

  it("턴 실패 보고는 칸 머리·목록에서 「실패」(빨간 ✕)이고, 상태의 출처를 단다 (#5584 H1·M2)", async () => {
    const { signal } = await mountTwo();
    const pane = (id: string) => document.querySelector<HTMLElement>(`[data-pane-id="${id}"]`)!;
    const mark = () => pane("p2").querySelector("[data-testid='status-mark']")?.getAttribute("data-status");
    signal(2, { from: "report", signal: "turn-done" });
    await vi.waitFor(() => expect(mark()).toBe("done"));
    signal(2, { from: "report", signal: "turn-failed" });
    await vi.waitFor(() => expect(mark()).toBe("failed"));
    const label = pane("p2").getAttribute("aria-label")!;
    expect(label.endsWith(", 실패")).toBe(true);
    expect(label).not.toContain("끝남");
    await vi.waitFor(() =>
      expect(
        document.querySelector("[data-testid='session-list-row'][data-session-pane='p2'] [data-testid='session-row-chip']")
          ?.textContent
      ).toBe("실패")
    );
    // 출처: 표지의 툴팁과 칸의 설명. 생명주기만으로 정한 칸(p1, 신호 없음)에는 없다.
    const status = pane("p2").querySelector("[data-testid='workbench-pane-status']")!;
    expect(status.getAttribute("title")).toMatch(/^실패 · .+ 알린 상태예요$/);
    expect(pane("p2").getAttribute("aria-description")).toMatch(/ 알린 상태예요$/);
    expect(pane("p1").hasAttribute("aria-description")).toBe(false);
    expect(pane("p1").querySelector("[data-testid='workbench-pane-status']")).toBeNull();
  });

  // design-review #5584 r2 M1·M3: 사람이 키를 쳐서 푼 「실행 중」에 「…가 알린 상태예요」가 붙었다(오귀속). 출처는 칸 머리
  // 밖(세션 목록 줄)에도 같은 규칙으로 실린다.
  it("출처 줄은 프로그램의 말일 때만: 사람의 키로 푼 「실행 중」에는 칸 머리·세션 목록 어디에도 없다 (#5584 r2 M1·M3)", async () => {
    const { sessions, signal } = await mountTwo();
    const pane = (id: string) => document.querySelector<HTMLElement>(`[data-pane-id="${id}"]`)!;
    const head = () => pane("p2").querySelector("[data-testid='workbench-pane-status']")!;
    const row = () => document.querySelector<HTMLElement>("[data-testid='session-list-row'][data-session-pane='p2']")!;
    const chip = () => row().querySelector("[data-testid='session-row-chip']")!;
    // hook만 쓰는 칸이 「응답 필요」를 알렸다: 그 프로그램의 말이다.
    signal(2, "waiting-permission");
    await vi.waitFor(() => expect(pane("p2").getAttribute("aria-description")).toMatch(/ 알린 상태예요$/));
    await vi.waitFor(() => expect(row().getAttribute("aria-description")).toMatch(/ 알린 상태예요$/));
    expect(chip().getAttribute("title")).toMatch(/^응답 필요 · .+ 알린 상태예요$/);
    // 사람이 `y`를 쳤다: 웹이 「실행 중」으로 풀지만, 프로그램은 아무 말도 하지 않았다.
    act(() => sessions.input("p2", "y"));
    await vi.waitFor(() => expect(pane("p2").querySelector("[data-testid='status-mark']")?.getAttribute("data-status")).toBe("running"));
    await vi.waitFor(() => expect(pane("p2").hasAttribute("aria-description")).toBe(false));
    expect(head().getAttribute("title")).toBe("실행 중");
    await vi.waitFor(() => expect(row().hasAttribute("aria-description")).toBe(false));
    expect(chip().hasAttribute("title")).toBe(false);
    expect(document.body.innerHTML).not.toContain("알린 상태예요");
    // 프로그램이 같은 「실행 중」을 말하면(PostToolUse) 그때부터 다시 그 프로그램의 말이다.
    signal(2, "working");
    await vi.waitFor(() => expect(pane("p2").getAttribute("aria-description")).toMatch(/ 알린 상태예요$/));
    expect(head().getAttribute("title")).toMatch(/^실행 중 · .+ 알린 상태예요$/);
    await vi.waitFor(() => expect(chip().getAttribute("title")).toMatch(/^실행 중 · .+ 알린 상태예요$/));
  });

});

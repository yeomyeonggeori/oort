// @vitest-environment jsdom

import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DOCK_ENTRY,
  DOCK_ENTRY_V1,
  defaultDockPrefs,
  readDockPrefs,
  serializeDockPrefs,
} from "@momo/core/features/workbench/dockStore";
import { appendSession, oneView } from "@momo/core/features/workbench/dockView";
import { defaultWorkbenchLayout, paneIds } from "@momo/core/features/workbench/layoutTree";
import { serializeWorkbenchLayout, workbenchLayoutEntry } from "@momo/core/features/workbench/layoutStore";
import { scrollbackEntry, serializeScrollback } from "@momo/core/features/workbench/scrollbackStore";
import { TRANSIENT_STATUS_HOLD_MS } from "@/features/common/useTransientStatus";
import type { WorkbenchPaneInfo } from "../WorkbenchGrid";
import {
  DOCK_SESSION_KEY,
  createLocalSessions,
  type LocalSessions,
  type MirrorTerminal,
  type PaneStart,
  type ScrollbackStorage,
} from "./localSessions";
import { setTitlebarSlot } from "@/app/titlebarSlot";
import { START_STORAGE_KEY, type StartFolder } from "./startLocation";
import { dockSnapshot, resetDockStateForTest } from "./dockState";
import { resetDockPlaceForTest } from "./dockPlace";

// #8091 대화 옆 터미널: 자리 · 탭 · 나누기 · 숨기기와 끝내기. 셈은 코어(`dockStore` · `dockView`)의 시험이 재고, 여기서는 그 셈이
// 화면과 세션에 그대로 이어지는지를 잰다. 칸 안의 xterm만 가짜다(진짜는 LocalTerminalPane.keep.test.tsx와 하네스가 본다).

/** 도는 칸의 오래 가는 알림(저장 실패 등). 판이 건네는 이름으로 말한다. */
const lingering = vi.hoisted(() => ({ said: null as string | null }));
vi.mock("./LocalTerminalPane", () => ({
  HARNESS_LABEL: {},
  localPaneTitle: () => "로컬 · 셸",
  runningPaneNotice: (_views: unknown, order: readonly string[], nameOf: (id: string, at: number) => string = String) =>
    lingering.said === null ? null : `${nameOf(order[0]!, 0)} ${lingering.said}`,
  LocalTerminalPane: ({ pane, sessions, startAt }: { pane: WorkbenchPaneInfo; sessions: LocalSessions; startAt?: () => PaneStart }) => {
    useEffect(() => {
      void sessions.ensure(pane.id, 80, 24, startAt?.());
      // eslint-disable-next-line react-hooks/exhaustive-deps -- 진짜 칸처럼 시작할 때 한 번만 읽는다.
    }, [pane.id, sessions]);
    return createElement(
      "div",
      { className: "xterm" },
      createElement("textarea", { "data-testid": `fake-xterm-${pane.id}`, className: "xterm-helper-textarea" })
    );
  },
}));
vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  detectLocalHarnesses: async () => [],
  readWorkbenchGit: async () => ({ outcome: "unknown" }),
}));

const { LocalTerminalDock } = await import("./LocalTerminalDock");

/** 1440×860 창에서 대화와 터미널이 나눠 쓰는 자리. */
const AREA = { width: 1108, height: 844 };
/** 자리마다 칸이 쓰는 크기(머리 38을 뺀 것). */
const PANES: Record<string, { width: number; height: number }> = {
  right: { width: 500, height: 806 },
  bottom: { width: 1108, height: 300 },
  max: { width: 1108, height: 806 },
};

/**
 * `goneFolder`: 이 폴더에서 띄우려 하면 셸이 거절한다(그새 지워졌다). `storage`: 되살릴 화면을 두는 곳.
 * `inFront`: 셸의 앞에 도는 것이 있는지 데스크탑이 하는 답. 없으면 답할 줄 모르는 옛 앱이고, 도는 셸은 늘 묻는다.
 */
function fakeSessions(goneFolder?: string, storage: ScrollbackStorage | null = null, inFront?: (ptyId: number) => Promise<boolean>) {
  const kills: number[] = [];
  const cwds: (string | undefined)[] = [];
  const signals = new Map<number, (s: unknown) => void>();
  /** 뜬 차례대로, 도구가 제목(OSC 0)을 바꾸는 손. */
  const titles: ((title: string) => void)[] = [];
  const mirror = (): MirrorTerminal => ({
    cols: 80,
    rows: 24,
    write: (_d, cb) => cb?.(),
    resize: () => undefined,
    dispose: () => undefined,
    onTitleChange: (listener) => {
      titles.push(listener);
      return { dispose: () => undefined };
    },
  });
  let id = 1;
  const sessions = createLocalSessions({
    pty: {
      spawn: async (request, _o, _e, onSignal) => {
        cwds.push(request.cwd);
        if (request.cwd !== undefined && request.cwd === goneFolder) throw new Error("refused: folder does not exist");
        signals.set(id, onSignal ?? (() => undefined));
        return id++;
      },
      write: async () => undefined,
      resize: async () => undefined,
      kill: async (n) => void kills.push(n),
      ack: async () => undefined,
      ...(inFront ? { inFront } : {}),
    },
    loadMirror: async () => ({ create: () => ({ mirror: mirror(), serialize: () => "" }) }),
    storage: () => storage,
  });
  const signal = (ptyId: number, value: unknown) => act(() => signals.get(ptyId)?.(value));
  const rename = (at: number, title: string) => act(() => titles[at]?.(title));
  return { sessions, kills, cwds, signal, rename, spawned: () => id - 1 };
}

const reactAct = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let shell: HTMLElement | null = null;

const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const tab = (id: string) => document.querySelector<HTMLElement>(`[role="tab"][data-session="${id}"]`)!;
const tabs = () => [...document.querySelectorAll<HTMLElement>('[role="tab"]')].map((t) => t.dataset.session);
const shown = () => [...document.querySelectorAll<HTMLElement>("[data-pane-id]")].map((p) => p.dataset.paneId);
const now = () => document.querySelector<HTMLElement>("[data-pane-id][data-focused]")?.dataset.paneId;
const axis = () => q("workbench-area")?.dataset.axis;
const at = () => q("local-terminal-dock")?.dataset.at;
const px = (name: "--dock-w" | "--dock-h") => shell!.style.getPropertyValue(name);
const stored = () => readDockPrefs(window.localStorage.getItem(DOCK_ENTRY), null);
const click = (el: Element | null) => act(() => (el as HTMLElement).click());
const frame = () => act(async () => void (await new Promise((done) => requestAnimationFrame(done))));

function key(target: EventTarget, init: KeyboardEventInit) {
  act(() => void target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })));
}
const toggle = () => key(document.body, { code: "Backquote", key: "`", ctrlKey: true });
const inPane = (init: KeyboardEventInit) => key(q(`fake-xterm-${now()}`)!, init);
const splitRow = () => inPane({ code: "KeyD", key: "d", metaKey: true });
const splitColumn = () => inPane({ code: "KeyD", key: "D", metaKey: true, shiftKey: true });

function pointer(target: EventTarget, type: string, x: number, y: number) {
  act(() => void target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y })));
}

function resizeWindow(width: number) {
  act(() => {
    window.innerWidth = width;
    window.dispatchEvent(new Event("resize"));
  });
}

/** 세션 `count`개가 있던 앞 판의 배치. */
function seed(count: number) {
  let layout = defaultWorkbenchLayout();
  for (let i = 1; i < count; i++) layout = appendSession(layout).layout;
  expect(paneIds(layout.root)).toHaveLength(count);
  window.localStorage.setItem(workbenchLayoutEntry(DOCK_SESSION_KEY), serializeWorkbenchLayout({ ...layout, focused: "p1" }));
}

async function mount(sessions: LocalSessions) {
  shell = document.createElement("div");
  document.body.append(shell);
  root = createRoot(shell);
  await act(async () => {
    root?.render(createElement(LocalTerminalDock, { sessions, platform: "mac" }));
  });
}

/** 세션 `count`개를 두고 연다(첫 세션만 보인다). 그 세션이 돌 때까지 기다린다. */
async function open(count = 1, inFront?: (ptyId: number) => Promise<boolean>) {
  seed(count);
  if (count > 1) window.localStorage.setItem(DOCK_ENTRY, serializeDockPrefs({ ...defaultDockPrefs(), view: oneView("p1") }));
  const fake = fakeSessions(undefined, null, inFront);
  await mount(fake.sessions);
  toggle();
  await vi.waitFor(() => expect(fake.sessions.getSnapshot().get("p1")?.phase).toBe("running"));
  return fake;
}

beforeAll(() => {
  reactAct.IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView = () => undefined;
  HTMLElement.prototype.hasPointerCapture = () => false;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

beforeEach(() => {
  window.localStorage.clear();
  resetDockStateForTest();
  resetDockPlaceForTest();
  window.innerWidth = 1440;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const size = this.classList.contains("local-dock-area")
      ? AREA
      : this.classList.contains("dock-panes")
        ? PANES[this.closest<HTMLElement>(".local-dock")!.dataset.at!]!
        : { width: 0, height: 0 };
    return { ...size, x: 0, y: 0, left: 0, top: 0, right: size.width, bottom: size.height, toJSON: () => size };
  });
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  setTitlebarSlot(null);
  lingering.said = null;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

/** 진짜 메뉴는 누름(pointerdown)에서 열린다. */
const press = (el: Element | null) =>
  act(() => {
    el!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
    (el as HTMLElement).click();
  });

describe("처음 열기: 묻지 않고 마지막에 쓴 폴더의 셸이다", () => {
  const folder: StartFolder = { path: "/Users/t/morning-app", name: "morning-app", repo: "ready" };
  const remember = () =>
    window.localStorage.setItem(START_STORAGE_KEY, JSON.stringify({ choice: { kind: "folder", folder }, recent: [folder] }));

  it("쓰던 폴더가 없으면 홈, 있으면 그 폴더에서 바로 돈다. 폴더 이름이 탭의 이름이다", async () => {
    const first = await open();
    expect(first.cwds).toEqual([undefined]);
    expect(tab("p1").textContent).toBe("Shell");
    act(() => root?.unmount());
    shell!.remove();
    resetDockStateForTest();
    window.localStorage.clear();
    remember();
    const again = await open();
    expect(again.cwds).toEqual([folder.path]);
    expect(tab("p1").textContent).toBe("morning-app");
  });

  it("그 폴더가 사라졌으면 홈에서 시작한다. 빈 칸으로 남지 않는다", async () => {
    remember();
    seed(1);
    const { sessions, cwds } = fakeSessions(folder.path);
    await mount(sessions);
    toggle();
    await vi.waitFor(() => expect(sessions.getSnapshot().get("p1")?.phase).toBe("running"));
    expect(cwds).toEqual([folder.path, undefined]);
  });
});

describe("창 머리의 알약", () => {
  let slot: HTMLElement;
  const pill = () => slot.querySelector<HTMLElement>('[data-testid="terminal-pill"]');
  const rows = () => [...document.querySelectorAll<HTMLElement>('[data-testid="terminal-pill-row"]')];
  beforeEach(() => {
    slot = document.createElement("div");
    document.body.append(slot);
    setTitlebarSlot(slot);
  });

  it("쉬는 셸만 있으면 서지 않고, 답을 기다리면 숨겨 두어도 선다. 고르면 그 세션이 열린다", async () => {
    const { signal, kills } = await open(2);
    expect(pill()).toBeNull();
    click(tab("p2"));
    signal(1, "waiting-permission");
    await vi.waitFor(() => expect(pill()?.textContent).toBe("Needs a response"));
    toggle();
    expect(q("local-terminal-dock")).toBeNull();
    press(pill());
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    expect(rows()[0]!.textContent).toBe("ShellNeeds a response");
    click(rows()[0]!);
    expect([dockSnapshot().open, shown(), kills]).toEqual([true, ["p1"], []]);
    // 목록이 닫히면 캐럿은 알약이 아니라 연 터미널에 있다.
    await vi.waitFor(() => expect(document.activeElement).toBe(q("fake-xterm-p1")));
  });

  it("세션을 끝내면 그 말도 사라진다", async () => {
    const { signal } = await open(2);
    signal(1, "working");
    await vi.waitFor(() => expect(pill()?.textContent).toBe("Running 1"));
    inPane({ code: "KeyW", key: "w", metaKey: true });
    click(q("local-terminal-close-confirm-ok"));
    expect(tabs()).toEqual(["p2"]);
    expect(pill()).toBeNull();
  });
});

describe("이름: 같은 것이 여럿이면 번호로 가른다 (#8126)", () => {
  const names = () => tabs().map((id) => tab(id!).textContent);
  const paneLabels = () => [...document.querySelectorAll("[data-pane-id]")].map((pane) => pane.getAttribute("aria-label"));

  it("앞의 셸을 닫아도 남은 셸의 이름은 그대로고, 새 셸이 빈 번호를 받는다", async () => {
    await open(3);
    expect(names()).toEqual(["Shell", "Shell 2", "Shell 3"]);
    // 보이는 칸의 이름도 탭과 같다.
    expect(paneLabels()).toEqual(["Shell"]);
    inPane({ code: "KeyW", key: "w", metaKey: true });
    // 무엇을 끝내는지 묻는 말도 그 이름으로 부른다.
    expect(q("local-terminal-close-confirm")?.textContent ?? "").toContain("Shell");
    click(q("local-terminal-close-confirm-ok"));
    expect(names()).toEqual(["Shell 2", "Shell 3"]);
    splitRow();
    await vi.waitFor(() => expect(tabs()).toHaveLength(3));
    expect([...names()].sort()).toEqual(["Shell", "Shell 2", "Shell 3"]);
    expect(names().slice(-3).filter((name) => name === "Shell")).toHaveLength(1);
  });

  it("셸이 보낸 제목이 이름을 갈음하고, 그때는 시작한 폴더가 곁에 선다", async () => {
    window.localStorage.setItem(
      START_STORAGE_KEY,
      JSON.stringify({ choice: { kind: "folder", folder: { path: "/Users/t/morning-app", name: "morning-app", repo: "ready" } }, recent: [] })
    );
    const { rename } = await open(1);
    expect(names()).toEqual(["morning-app"]);
    rename(0, "x".repeat(6));
    await vi.waitFor(() => expect(tab("p1").textContent).toBe(`${"x".repeat(6)}~/morning-app`));
  });
});

describe("표시", () => {
  it("신호가 없는 셸은 「실행 중」이라 하지 않는다: 탭에도 목록에도 상태가 없다", async () => {
    const { signal } = await open(2);
    expect(tab("p1").getAttribute("aria-label")).toBe("Shell");
    press(q("local-terminal-jump"));
    await vi.waitFor(() => expect(q("local-terminal-jump-list")).not.toBeNull());
    expect([...document.querySelectorAll('[data-testid="local-terminal-jump-row"]')].map((row) => row.textContent)).toEqual(["Shell", "Shell 2"]);
    key(document.activeElement!, { key: "Escape" });
    await vi.waitFor(() => expect(q("local-terminal-jump-list")).toBeNull());
    signal(1, "working");
    await vi.waitFor(() => expect(tab("p1").getAttribute("aria-label")).toContain("Shell, Running"));
  });

  it("나누지 않은 판에서 답을 기다리면 판 전체에, 나누면 그 칸에만 신호색 테두리가 선다", async () => {
    const { signal, sessions } = await open();
    const frame = () => q("local-terminal-dock")!.hasAttribute("data-waiting");
    const panes = () => [...document.querySelectorAll("[data-pane-id][data-waiting]")].map((p) => (p as HTMLElement).dataset.paneId);
    expect([frame(), q("local-terminal-pane-name")]).toEqual([false, null]);
    signal(1, "waiting-permission");
    await vi.waitFor(() => expect(frame()).toBe(true));
    splitRow();
    await vi.waitFor(() => expect(sessions.getSnapshot().get("p2")?.phase).toBe("running"));
    expect([frame(), panes()]).toEqual([false, ["p1"]]);
    expect(document.querySelectorAll('[data-testid="local-terminal-pane-name"]')).toHaveLength(2);
  });

  it("⌄ 목록에서 옆 단추로 나란히 보고, 맨 아래의 「새 세션」으로 새 탭을 연다", async () => {
    await open(2);
    press(q("local-terminal-jump"));
    await vi.waitFor(() => expect(q("local-terminal-jump-list")).not.toBeNull());
    // 보이는 세션에는 나란히 보기가 없다.
    expect(document.querySelectorAll('[data-testid="local-terminal-beside-row"]')).toHaveLength(1);
    click(q("local-terminal-beside-row"));
    expect(shown()).toEqual(["p1", "p2"]);
    await vi.waitFor(() => expect(q("local-terminal-jump-list")).toBeNull());
    press(q("local-terminal-jump"));
    await vi.waitFor(() => expect(q("local-terminal-list-new")).not.toBeNull());
    click(q("local-terminal-list-new"));
    await vi.waitFor(() => expect(tabs()).toEqual(["p1", "p2", "p3"]));
  });

  it("세션이 하나면 ⌄ 단추는 자리를 쓰지 않는다", async () => {
    await open();
    expect(q("local-terminal-jump")?.classList.contains("dock-button-lone")).toBe(true);
    key(document.body, { code: "KeyN", key: "N", ctrlKey: true, shiftKey: true });
    await vi.waitFor(() => expect(tabs()).toHaveLength(2));
    expect(q("local-terminal-jump")?.classList.contains("dock-button-lone")).toBe(false);
  });
});

describe("좁은 탭 줄", () => {
  /** 이름을 모두 보인 탭은 180, 그림만 남은 탭은 34다. 머리의 폭은 시험이 정한다. */
  let head = 0;
  beforeEach(() => {
    const width = (el: HTMLElement) => {
      if (!el.classList.contains("dock-tab")) return 0;
      const tight = el.parentElement!.hasAttribute("data-tight") && !el.hasAttribute("data-now");
      return tight ? 34 : 180;
    };
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return width(this);
    });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === "local-terminal-head" ? head : 0;
    });
  });
  const strip = () => document.querySelector<HTMLElement>('[role="tablist"]')!;

  it("자리가 모자라면 지금 탭만 이름을 보이고 나머지는 그림과 점만 남는다. 이름은 풍선과 ⌄ 목록에 있다", async () => {
    head = 500;
    const { signal } = await open(3);
    expect(strip().hasAttribute("data-tight")).toBe(true);
    // 이름은 화면에서만 가린다: 접근성 이름과 목록에는 그대로다.
    signal(1, "waiting-permission");
    await vi.waitFor(() => expect(tab("p1").getAttribute("aria-label")).toContain("Shell"));
    expect(strip().hasAttribute("data-tight")).toBe(true);
    press(q("local-terminal-jump"));
    await vi.waitFor(() => expect(q("local-terminal-jump-list")!.querySelectorAll('[data-testid="local-terminal-jump-row"]')).toHaveLength(3));
  });

  it("자리가 넉넉하면 모두 이름을 보인다", async () => {
    head = 900;
    await open(3);
    expect(strip().hasAttribute("data-tight")).toBe(false);
  });
});

describe("자리와 크기", () => {
  it("처음은 대화 오른쪽 500이고, 단추로 아래로 옮겨도 폭과 높이를 따로 기억한다", async () => {
    await open();
    expect([at(), px("--dock-w"), shell!.dataset.terminal]).toEqual(["right", "500px", "right"]);
    click(q("local-terminal-move"));
    expect([at(), shell!.dataset.terminal, stored().place]).toEqual(["bottom", "bottom", "bottom"]);
    key(q("local-terminal-dock-edge")!, { key: "ArrowUp" });
    expect(px("--dock-h")).toBe(`${Math.round(Math.round(0.4 * AREA.height) + 0.05 * AREA.height)}px`);
    click(q("local-terminal-move"));
    expect([at(), px("--dock-w")]).toEqual(["right", "500px"]);
  });

  it("앞 판에서 고른 높이는 아래 자리의 높이로 이어받는다", async () => {
    window.localStorage.setItem(DOCK_ENTRY_V1, '{"v":1,"ratio":0.55}');
    await open();
    expect(at()).toBe("right");
    click(q("local-terminal-move"));
    expect(px("--dock-h")).toBe(`${Math.round(0.55 * AREA.height)}px`);
  });

  it("읽지 못하는 값은 처음 값이다", async () => {
    window.localStorage.setItem(DOCK_ENTRY, '{"v":2,"place":7,"width":"넓게"');
    await open();
    expect([at(), px("--dock-w")]).toEqual(["right", "500px"]);
  });

  it("창이 1,160보다 좁으면 아래로 가고, 넓히면 고른 자리로 돌아온다. 저장한 자리는 그대로다", async () => {
    const { spawned } = await open();
    click(q("local-terminal-move"));
    click(q("local-terminal-move"));
    resizeWindow(1159);
    await frame();
    expect([at(), stored().place]).toEqual(["bottom", "right"]);
    // 옮길 자리가 없으니 단추도 없다.
    expect(q("local-terminal-move")).toBeNull();
    // 넓힐 때는 창이 멎은 뒤에 돌아온다. 창의 크기와 자리가 한 프레임에 함께 바뀌면 맨 아래에 붙어 있던 대화가 떨어진다(맥 앱에서 98px).
    resizeWindow(1160);
    expect(at()).toBe("bottom");
    await act(async () => void (await new Promise((done) => setTimeout(done, 200))));
    expect(at()).toBe("right");
    expect(q("local-terminal-move")).not.toBeNull();
    expect(spawned()).toBe(1);
  });

  it("폭을 끄는 동안은 그리기만 하고, 놓을 때 한 번 저장한다. 340과 대화 400에서 멈춘다", async () => {
    await open();
    const edge = q("local-terminal-dock-edge")!;
    pointer(edge, "pointerdown", 600, 300);
    pointer(edge, "pointermove", 540, 300);
    pointer(edge, "pointermove", 480, 300);
    await frame();
    expect(px("--dock-w")).toBe("620px");
    expect(window.localStorage.getItem(DOCK_ENTRY)).toBeNull();
    // 마지막 움직임과 놓기 사이에 프레임이 없어도 놓은 자리가 남는다.
    pointer(edge, "pointermove", 470, 300);
    pointer(edge, "pointerup", 460, 300);
    expect([px("--dock-w"), stored().width]).toEqual(["640px", 640]);
    expect(shell!.hasAttribute("data-terminal-sizing")).toBe(false);
    const drag = (from: number, to: number) => {
      pointer(edge, "pointerdown", from, 300);
      pointer(edge, "pointermove", to, 300);
      pointer(edge, "pointerup", to, 300);
      return px("--dock-w");
    };
    expect([drag(460, 3000), drag(760, 0)]).toEqual(["340px", "700px"]);
    // 누르기만 한 것은 고른 크기를 바꾸지 않는다.
    pointer(edge, "pointerdown", 400, 300);
    pointer(edge, "pointerup", 400, 300);
    expect(stored().width).toBe(700);
  });

  it("대화가 760보다 좁아지면 스레드가 대화를 덮는 표지를 세우고, 760이면 걷는다", async () => {
    await open();
    const edge = q("local-terminal-dock-edge")!;
    const tight = () => shell!.hasAttribute("data-terminal-tight");
    // 1108에서 틈 8과 터미널 500을 빼면 600이다.
    expect(tight()).toBe(true);
    const drag = (dx: number) => {
      pointer(edge, "pointerdown", 600, 300);
      pointer(edge, "pointerup", 600 + dx, 300);
      pointer(edge, "pointerdown", 600, 300);
      pointer(edge, "pointermove", 600 + dx, 300);
      pointer(edge, "pointerup", 600 + dx, 300);
      return [px("--dock-w"), tight()];
    };
    expect(drag(160)).toEqual(["340px", false]);
    expect(drag(-1)).toEqual(["341px", true]);
    // 아래에 있으면 대화의 폭은 그대로다.
    click(q("local-terminal-move"));
    expect(tight()).toBe(false);
  });

  it("폭을 끄는 중에 ⌃`로 숨겨도 끄는 표지가 셸에 남지 않는다", async () => {
    await open();
    const edge = q("local-terminal-dock-edge")!;
    pointer(edge, "pointerdown", 600, 300);
    pointer(edge, "pointermove", 560, 300);
    expect(shell!.hasAttribute("data-terminal-sizing")).toBe(true);
    toggle();
    expect(shell!.getAttributeNames().filter((name) => name.startsWith("data-terminal"))).toEqual([]);
  });

  it("머리를 끄는 중에 ⌃`로 숨기면 옮기기도 그만둔다: 놓아도 자리는 그대로다", async () => {
    await open();
    pointer(q("local-terminal-head")!, "pointerdown", 900, 20);
    pointer(window, "pointermove", 300, 700);
    await frame();
    expect(q("local-terminal-ghost")).not.toBeNull();
    toggle();
    pointer(window, "pointerup", 300, 700);
    toggle();
    expect([at(), stored().place]).toEqual(["right", "right"]);
  });

  it("다른 탭을 잡고 옮겨도 지금 탭은 그대로다: 놓는 순간의 누르기는 탭 고르기가 아니다", async () => {
    await open(2);
    pointer(tab("p2"), "pointerdown", 900, 20);
    pointer(window, "pointermove", 300, 700);
    pointer(window, "pointerup", 300, 700);
    click(tab("p2"));
    expect([at(), shown(), now()]).toEqual(["bottom", ["p1"], "p1"]);
    // 다음 누르기는 삼키지 않는다.
    await act(async () => void (await new Promise((done) => setTimeout(done, 5))));
    click(tab("p2"));
    expect(now()).toBe("p2");
  });

  it("머리를 끌면 놓을 자리 둘이 서고, 놓으면 옮겨진다. Esc는 그만둔다", async () => {
    await open(2);
    const head = q("local-terminal-head")!;
    const zones = () => [...document.querySelectorAll<HTMLElement>(".local-dock-drop")].map((z) => z.hasAttribute("data-on"));
    pointer(head, "pointerdown", 900, 20);
    pointer(window, "pointermove", 902, 22);
    await frame();
    expect(zones()).toEqual([]);
    pointer(window, "pointermove", 300, 700);
    await frame();
    expect(zones()).toEqual([false, true]);
    expect(q("local-terminal-ghost")?.textContent).toBe("Shell + 1 more");
    key(window, { key: "Escape" });
    expect(zones()).toEqual([]);
    pointer(window, "pointerup", 300, 700);
    expect(at()).toBe("right");
    pointer(head, "pointerdown", 900, 20);
    pointer(window, "pointermove", 300, 700);
    pointer(window, "pointerup", 300, 700);
    expect([at(), stored().place]).toEqual(["bottom", "bottom"]);
  });
});

describe("탭: 세션과 보이는 자리는 다르다", () => {
  it("앞 판에서 나눠 둔 칸은 하나도 잃지 않는다: 지금 칸 둘레의 셋은 나란히, 나머지는 탭으로", async () => {
    seed(5);
    const { sessions } = fakeSessions();
    await mount(sessions);
    toggle();
    expect([tabs(), shown(), now()]).toEqual([["p1", "p2", "p3", "p4", "p5"], ["p1", "p2", "p3"], "p1"]);
  });

  it("탭을 바꿔도 세션은 끝나지 않고, 돌아오면 같은 세션이다. 처음 보는 탭은 그때 시작한다", async () => {
    const { sessions, kills, spawned } = await open(3);
    expect(tabs()).toEqual(["p1", "p2", "p3"]);
    expect([shown(), spawned()]).toEqual([["p1"], 1]);
    click(tab("p2"));
    await vi.waitFor(() => expect(sessions.getSnapshot().get("p2")?.phase).toBe("running"));
    expect([shown(), now()]).toEqual([["p2"], "p2"]);
    expect([tab("p1").getAttribute("aria-selected"), tab("p2").getAttribute("aria-selected")]).toEqual(["false", "true"]);
    click(tab("p1"));
    await vi.waitFor(() => expect(document.activeElement).toBe(q("fake-xterm-p1")));
    expect([kills, spawned(), sessions.getSnapshot().get("p2")?.phase]).toEqual([[], 2, "running"]);
  });

  it("⌃n은 n째 탭이고, 새 세션은 맨 뒤의 새 탭으로 지금 칸에 선다", async () => {
    const { kills } = await open(3);
    inPane({ code: "Digit3", key: "3", ctrlKey: true });
    expect(shown()).toEqual(["p3"]);
    key(document.body, { code: "KeyN", key: "N", ctrlKey: true, shiftKey: true });
    await vi.waitFor(() => expect(tabs()).toEqual(["p1", "p2", "p3", "p4"]));
    expect([shown(), kills]).toEqual([["p4"], []]);
  });

  it("안 보이는 세션이 답을 기다리면 그 탭에 표지가 서고, ⌃⇧J가 그 탭을 부른다", async () => {
    const { signal } = await open(2);
    click(tab("p2"));
    signal(1, "waiting-permission");
    await vi.waitFor(() => expect(tab("p1").querySelector('[data-testid="local-terminal-waiting"]')).not.toBeNull());
    expect(tab("p1").getAttribute("aria-label")).toBe("Shell, Needs a response, Waiting for permission to run");
    expect(tab("p2").querySelector('[data-testid="local-terminal-waiting"]')).toBeNull();
    key(document.body, { code: "KeyJ", key: "J", ctrlKey: true, shiftKey: true });
    expect(shown()).toEqual(["p1"]);
  });

  // 초점이 실제로 옮겨 가는지는 LocalTerminalDock.browser.test.ts가 진짜 마우스로 본다.
  it("마우스로 탭을 눌러도 캐럿을 탭으로 옮기지 않는다. 단추는 그대로 받는다", async () => {
    await open(2);
    const takes = (el: Element) => el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    expect([takes(tab("p2")), takes(tab("p2").firstElementChild!), takes(q("local-terminal-head")!)]).toEqual([false, false, false]);
    expect(takes(q("local-terminal-new")!)).toBe(true);
  });

  it("탭의 풍선은 접근성 이름과 같은 조각을 말한다: 점만으로는 모르는 「끝남」도 읽힌다", async () => {
    const { signal } = await open(2);
    signal(1, "turn-done");
    await vi.waitFor(() => expect(tab("p1").getAttribute("aria-label")).toBe("Shell, Done, Reported by Shell"));
    act(() => tab("p1").focus());
    await vi.waitFor(() => expect(q("tooltip")?.textContent).toBe("Shell · Done · Reported by Shell"));
  });

  it("탭 줄은 화살표로 옮기고 Delete로 끝낸다", async () => {
    await open(3);
    act(() => tab("p1").focus());
    key(tab("p1"), { key: "ArrowLeft" });
    expect(document.activeElement).toBe(tab("p3"));
    key(tab("p3"), { key: "Delete" });
    await vi.waitFor(() => expect(tabs()).toEqual(["p1", "p2"]));
  });
});

describe("숨기기와 끝내기", () => {
  it("머리의 ×는 숨기기다: 세션은 돌고, 다시 열면 그 세션이다", async () => {
    const { sessions, kills, spawned } = await open();
    click(q("local-terminal-dock-close"));
    expect([dockSnapshot().open, q("local-terminal-dock")]).toEqual([false, null]);
    expect([kills, sessions.getSnapshot().get("p1")?.phase]).toEqual([[], "running"]);
    expect(shell!.hasAttribute("data-terminal")).toBe(false);
    toggle();
    await vi.waitFor(() => expect(q("fake-xterm-p1")).not.toBeNull());
    expect([kills, spawned()]).toEqual([[], 1]);
  });

  it("탭의 ×는 끝내기다: 도는 세션은 한 번 묻고, 그만두면 그대로다", async () => {
    const { kills } = await open(2);
    const end = (id: string) => tab(id).closest(".dock-tab")!.querySelector('[data-testid="local-terminal-tab-end"]');
    click(end("p1"));
    expect(q("local-terminal-close-confirm")?.textContent).toContain("End the running session?");
    expect(kills).toEqual([]);
    click([...document.querySelectorAll("button")].find((b) => b.textContent === "Cancel")!);
    expect([kills, tabs()]).toEqual([[], ["p1", "p2"]]);
    click(end("p1"));
    click(q("local-terminal-close-confirm-ok"));
    expect([kills, tabs(), shown()]).toEqual([[1], ["p2"], ["p2"]]);
    expect(dockSnapshot().open).toBe(true);
  });

  it("답을 기다리는 세션도 묻는다(⌘W)", async () => {
    const { signal, kills } = await open(2);
    signal(1, "waiting-input");
    inPane({ code: "KeyW", key: "w", metaKey: true });
    expect([q("local-terminal-close-confirm") !== null, kills]).toEqual([true, []]);
    click(q("local-terminal-close-confirm-ok"));
    expect([kills, tabs()]).toEqual([[1], ["p2"]]);
  });

  // #8126: 안에서 무엇이 돌고 있으면 한 번 묻고, 빈 셸이면 바로 끝낸다. 무엇이 도는지는 데스크탑이 답한다.
  describe("도는 것이 있을 때만 묻는다", () => {
    const end = () => inPane({ code: "KeyW", key: "w", metaKey: true });
    const settle = () => act(async () => undefined);

    it("빈 셸은 묻지 않고 바로 끝낸다", async () => {
      const inFront = vi.fn(async () => false);
      const { kills } = await open(2, inFront);
      end();
      await settle();
      expect([q("local-terminal-close-confirm"), kills, tabs()]).toEqual([null, [1], ["p2"]]);
      expect(inFront.mock.calls).toEqual([[1]]);
    });

    it.each([
      ["앞에 도는 명령이 있으면", async () => true],
      ["데스크탑이 답하지 못하면", async () => Promise.reject(new Error("the terminal did not say"))],
    ])("%s 묻는다", async (_when, inFront) => {
      const { kills } = await open(2, inFront);
      end();
      await settle();
      expect([q("local-terminal-close-confirm") !== null, kills, tabs()]).toEqual([true, [], ["p1", "p2"]]);
    });

    it("도구로 연 세션은 턴을 끝냈어도 묻는다: 그 도구가 돌고 있다", async () => {
      seed(1);
      const { sessions, signal, kills } = fakeSessions(undefined, null, async () => false);
      sessions.setPendingProgram("p1", { kind: "harness", id: "claude" });
      await mount(sessions);
      toggle();
      await vi.waitFor(() => expect(sessions.getSnapshot().get("p1")?.phase).toBe("running"));
      signal(1, "turn-done");
      end();
      expect([q("local-terminal-close-confirm") !== null, kills]).toEqual([true, []]);
    });

    it("답을 기다리는 사이 다시 눌러도 한 번만 끝내고, 그사이 판을 숨겼으면 묻는 창을 세우지 않는다", async () => {
      const answers: ((busy: boolean) => void)[] = [];
      const { kills } = await open(2, () => new Promise((done) => answers.push(done)));
      end();
      end();
      expect(answers).toHaveLength(1);
      toggle();
      await act(async () => answers[0]!(true));
      toggle();
      expect([q("local-terminal-close-confirm"), kills, tabs()]).toEqual([null, [], ["p1", "p2"]]);
      end();
      await act(async () => answers[1]!(false));
      expect([kills, tabs()]).toEqual([[1], ["p2"]]);
    });
  });

  it("숨기면 열어 둔 물음도 거둔다: 다시 열었을 때 그것부터 서지 않는다", async () => {
    const { kills } = await open();
    inPane({ code: "KeyW", key: "w", metaKey: true });
    expect(q("local-terminal-close-confirm")).not.toBeNull();
    toggle();
    toggle();
    expect([q("local-terminal-close-confirm"), kills, tabs()]).toEqual([null, [], ["p1"]]);
  });

  it("시작하지 않은 탭의 ×는 묻지 않는다", async () => {
    const { kills } = await open(2);
    click(tab("p2").closest(".dock-tab")!.querySelector('[data-testid="local-terminal-tab-end"]'));
    expect(q("local-terminal-close-confirm")).toBeNull();
    expect([tabs(), kills]).toEqual([["p1"], []]);
  });

  it("앱을 다시 켠 뒤 아직 열지 않은 탭에 되살릴 화면이 있으면 그 화면이 지워진다고 묻는다", async () => {
    const kept = new Map<string, string>();
    const entry = scrollbackEntry(DOCK_SESSION_KEY, "p2");
    kept.set(entry, serializeScrollback({ v: 1, data: "npm test", cols: 80, rows: 24, savedAt: 1 }));
    seed(2);
    window.localStorage.setItem(DOCK_ENTRY, serializeDockPrefs({ ...defaultDockPrefs(), view: oneView("p1") }));
    const { sessions } = fakeSessions(undefined, {
      getItem: (key) => kept.get(key) ?? null,
      setItem: (key, value) => void kept.set(key, value),
      removeItem: (key) => void kept.delete(key),
      keys: () => [...kept.keys()],
    });
    await mount(sessions);
    toggle();
    await vi.waitFor(() => expect(sessions.getSnapshot().get("p1")?.phase).toBe("running"));
    const end = () => click(tab("p2").closest(".dock-tab")!.querySelector('[data-testid="local-terminal-tab-end"]'));
    end();
    expect(q("local-terminal-close-confirm")?.textContent).toContain("End this session?");
    click([...document.querySelectorAll("button")].find((b) => b.textContent === "Cancel")!);
    expect([tabs(), kept.has(entry)]).toEqual([["p1", "p2"], true]);
    end();
    click(q("local-terminal-close-confirm-ok"));
    expect([tabs(), kept.has(entry)]).toEqual([["p1"], false]);
  });

  // 물음과 메뉴는 화면 맨 위(포털)에 뜨지만 React에서는 판의 자식이라, 거기서 누른 키가 판의 키 처리까지 올라온다.
  it("물음이나 메뉴에서 누른 ⌘W · ⌃2 · ⌘D는 뒤의 세션에 닿지 않는다. ⌘W는 창을 닫지도 않게 삼킨다", async () => {
    const { signal, kills, spawned } = await open(2);
    signal(1, "turn-done");
    click(tab("p2"));
    await vi.waitFor(() => expect(spawned()).toBe(2));
    click(tab("p1"));
    const inside = (init: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      act(() => void document.activeElement!.dispatchEvent(event));
      return event.defaultPrevented;
    };
    const popups: [string, () => void][] = [
      ["local-terminal-close-confirm", () => click(tab("p2").closest(".dock-tab")!.querySelector('[data-testid="local-terminal-tab-end"]'))],
      ["local-terminal-new-list", () => press(q("local-terminal-new"))],
      ["local-terminal-jump-list", () => press(q("local-terminal-jump"))],
    ];
    for (const [id, show] of popups) {
      show();
      await vi.waitFor(() => expect(q(id)?.contains(document.activeElement), id).toBe(true));
      expect(inside({ code: "KeyW", key: "w", metaKey: true }), id).toBe(true);
      inside({ code: "Digit2", key: "2", ctrlKey: true });
      inside({ code: "KeyD", key: "d", metaKey: true });
      expect([kills, tabs(), shown(), q(id) !== null], id).toEqual([[], ["p1", "p2"], ["p1"], true]);
      inside({ key: "Escape" });
      await vi.waitFor(() => expect(q(id), id).toBeNull());
    }
  });

  // 메뉴와 물음은 화면 맨 위(포털)에 뜬다. 그것이 캐럿을 쥔 채 판이 사라지면, 돌아갈 단추도 함께 사라져 다음 글자가 아무 데도 가지 않는다.
  it("목록이나 물음을 띄운 채 숨겨도 캐럿은 터미널을 연 곳으로 돌아간다", async () => {
    const composer = document.createElement("textarea");
    document.body.append(composer);
    await open();
    toggle();
    const popups = {
      "local-terminal-jump-list": { code: "KeyJ", key: "j", metaKey: true },
      "local-terminal-close-confirm": { code: "KeyW", key: "w", metaKey: true },
    };
    for (const [id, init] of Object.entries(popups)) {
      act(() => composer.focus());
      toggle();
      await vi.waitFor(() => expect(document.activeElement).toBe(q("fake-xterm-p1")));
      inPane(init);
      await vi.waitFor(() => expect(q(id)?.contains(document.activeElement)).toBe(true));
      toggle();
      expect(q("local-terminal-dock")).toBeNull();
      await vi.waitFor(() => expect(document.activeElement, id).toBe(composer));
    }
  });

  it("탭의 메뉴에서 「나란히 보기」를 고르면 캐럿은 그 터미널로, Esc로 닫으면 그 탭에 남는다", async () => {
    await open(2);
    const menu = async () => {
      act(() => tab("p2").focus());
      act(() => void tab("p2").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })));
      await vi.waitFor(() => expect(q("local-terminal-tab-menu")?.contains(document.activeElement)).toBe(true));
    };
    await menu();
    key(document.activeElement!, { key: "Escape" });
    await vi.waitFor(() => expect(document.activeElement).toBe(tab("p2")));
    // 브라우저에서는 메뉴가 닫히는 움직임(180ms)이 다음 프레임보다 길다: 캐럿을 터미널에 놓은 뒤에 메뉴가 사라지며 탭으로 되가져간다.
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((run) => {
      queueMicrotask(() => run(performance.now()));
      return 0;
    });
    await menu();
    click(q("local-terminal-tab-beside"));
    expect(shown()).toEqual(["p1", "p2"]);
    await vi.waitFor(() => expect(q("local-terminal-tab-menu")).toBeNull());
    await act(async () => void (await new Promise((done) => setTimeout(done, 20))));
    expect(document.activeElement).toBe(q("fake-xterm-p2"));
  });

  it("마지막 세션을 끝내면 숨고, 다시 열면 새 세션 하나다", async () => {
    const { kills, spawned } = await open();
    inPane({ code: "KeyW", key: "w", metaKey: true });
    click(q("local-terminal-close-confirm-ok"));
    expect([kills, dockSnapshot().open]).toEqual([[1], false]);
    toggle();
    await vi.waitFor(() => expect(spawned()).toBe(2));
    expect(tabs()).toEqual(["p1"]);
  });
});

describe("알림 한 줄: 터미널의 첫 줄 위에 겹쳐 선다", () => {
  const notice = () => q("workbench-notice")?.textContent ?? null;
  const askNext = () => key(q("fake-xterm-p1")!, { code: "KeyJ", key: "J", ctrlKey: true, shiftKey: true });
  const NONE = "No sessions need a response.";

  it("잠깐 뒤 저절로 거둔다. 같은 말을 다시 하면 처음부터 센다", async () => {
    await open();
    vi.useFakeTimers();
    try {
      askNext();
      expect(notice()).toBe(NONE);
      act(() => void vi.advanceTimersByTime(TRANSIENT_STATUS_HOLD_MS - 100));
      askNext();
      act(() => void vi.advanceTimersByTime(TRANSIENT_STATUS_HOLD_MS - 100));
      expect(notice()).toBe(NONE);
      act(() => void vi.advanceTimersByTime(200));
      expect(notice()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("터미널에 글을 치면 바로 거둔다. 손을 얹기만 한 키(⌃ · ⇧)는 글이 아니다", async () => {
    await open();
    askNext();
    inPane({ code: "ControlLeft", key: "Control", ctrlKey: true });
    expect(notice()).toBe(NONE);
    inPane({ code: "KeyG", key: "g" });
    expect(notice()).toBeNull();
    // 입력기와 이모지는 키 없이 글만 온다.
    askNext();
    expect(notice()).toBe(NONE);
    act(() => void q("fake-xterm-p1")!.dispatchEvent(new InputEvent("input", { bubbles: true, data: "한" })));
    expect(notice()).toBeNull();
  });

  it("저장하지 못한 것처럼 남아 있어야 하는 말은 ×로만 닫는다. 칸 번호가 아니라 세션의 이름으로 말한다", async () => {
    const { rename } = await open();
    lingering.said = "not saved";
    askNext();
    inPane({ code: "KeyG", key: "g" });
    expect(notice()).toBe("「Shell」 not saved");
    inPane({ code: "KeyG", key: "g" });
    expect(notice()).toBe("「Shell」 not saved");
    click(document.querySelector(".dock-notice button"));
    expect(notice()).toBeNull();
    // 도구는 일이 바뀔 때마다 제목을 바꾼다. 이름이 달라졌다고 닫은 말이 다시 서지 않는다.
    rename(0, "npm test");
    expect(tab("p1").textContent).toBe("npm test");
    expect(notice()).toBeNull();
  });
});

describe("나누기", () => {
  it("오른쪽에서는 위아래로만, 아래에서는 좌우로만, 키우면 고른 방향으로 나눈다", async () => {
    await open();
    expect([q("local-terminal-split-column") !== null, q("local-terminal-split-row")]).toEqual([true, null]);
    splitRow();
    expect([shown(), axis()]).toEqual([["p1", "p2"], "column"]);
    splitColumn();
    expect([shown(), axis()]).toEqual([["p1", "p2", "p3"], "column"]);
    click(q("local-terminal-move"));
    expect(axis()).toBe("row");
    click(document.querySelector('[data-pane-id="p3"] [data-testid="local-terminal-take-out"]'));
    expect([q("local-terminal-split-row") !== null, q("local-terminal-split-column")]).toEqual([true, null]);
    click(q("local-terminal-fullscreen"));
    expect([q("local-terminal-split-row") !== null, q("local-terminal-split-column") !== null]).toEqual([true, true]);
    click(q("local-terminal-split-column"));
    expect([shown().length, axis()]).toEqual([3, "column"]);
  });

  it("넷째는 거절하고 까닭을 말한다. 세션도 생기지 않는다", async () => {
    await open();
    splitRow();
    splitRow();
    expect(shown()).toHaveLength(3);
    expect(document.querySelectorAll('[data-testid^="local-terminal-split-"]')).toHaveLength(0);
    splitRow();
    expect(q("workbench-notice")?.textContent).toBe("You can split up to three. Remove one, then split again.");
    expect([shown().length, tabs().length]).toEqual([3, 3]);
  });

  it("칸의 ×는 나누기에서 빼기다: 세션은 탭으로 남아 돈다", async () => {
    const { sessions, kills } = await open();
    splitRow();
    await vi.waitFor(() => expect(sessions.getSnapshot().get("p2")?.phase).toBe("running"));
    click(document.querySelector('[data-pane-id="p1"] [data-testid="local-terminal-take-out"]'));
    expect([shown(), tabs(), kills]).toEqual([["p2"], ["p1", "p2"], []]);
    expect(sessions.getSnapshot().get("p1")?.phase).toBe("running");
    // 나누지 않았으면 이름 줄도 없다.
    expect(q("local-terminal-pane-name")).toBeNull();
  });

  it("⌘⌥화살표로 칸을 옮기고, ⌘⇧↵는 지금 칸만 크게 보인다. 나머지는 가려질 뿐 세션은 그대로다", async () => {
    const { kills } = await open();
    splitRow();
    expect(now()).toBe("p2");
    inPane({ code: "ArrowUp", key: "ArrowUp", metaKey: true, altKey: true });
    expect(now()).toBe("p1");
    inPane({ code: "Enter", key: "Enter", metaKey: true, shiftKey: true });
    const pane = (id: string) => document.querySelector<HTMLElement>(`[data-pane-id="${id}"]`)!;
    expect([pane("p1").hasAttribute("data-maximized"), pane("p2").hasAttribute("inert"), at()]).toEqual([true, true, "right"]);
    inPane({ code: "Enter", key: "Enter", metaKey: true, shiftKey: true });
    expect([pane("p2").hasAttribute("inert"), kills]).toEqual([false, []]);
    // 하나만 보이면 ⌘⇧↵는 판을 키운다.
    click(pane("p2").querySelector('[data-testid="local-terminal-take-out"]'));
    inPane({ code: "Enter", key: "Enter", metaKey: true, shiftKey: true });
    expect(at()).toBe("max");
  });

  it("옮기거나 숨기거나 「작업」 화면을 다녀와도 나눈 모습 그대로다", async () => {
    const { sessions } = await open(3);
    splitRow();
    expect(shown()).toEqual(["p1", "p4"]);
    click(q("local-terminal-move"));
    toggle();
    toggle();
    expect(shown()).toEqual(["p1", "p4"]);
    act(() => root?.unmount());
    shell!.remove();
    await mount(sessions);
    expect([shown(), now(), axis()]).toEqual([["p1", "p4"], "p4", "row"]);
  });
});

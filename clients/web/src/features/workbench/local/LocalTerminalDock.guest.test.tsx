// @vitest-environment jsdom

import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mountSidebarBodySlotForTest } from "@/features/sidebar/sidebarBodySlot";
import type { WorkbenchPaneInfo } from "../WorkbenchGrid";
import { dockGuestSnapshot, setDockGuest } from "./dockGuest";
import { dockPlaceSnapshot, resetDockPlaceForTest, setDockMax } from "./dockPlace";
import { dockSnapshot, openDock, resetDockStateForTest, showDock } from "./dockState";
import { createLocalSessions, type LocalSessions } from "./localSessions";
import { paneAttention } from "./paneAttention";

// 터미널 자리에 잠깐 서는 붙이기 칸 (#8080, ADR-0190 D3-l · D3-q 5): PTY도 셸도 세션도 아니고, 있던 세션을 건드리지 않는다.

vi.mock("./LocalTerminalPane", () => ({
  localPaneTitle: () => "로컬 · 셸",
  runningPaneNotice: () => null,
  LocalTerminalPane: ({ pane, sessions }: { pane: WorkbenchPaneInfo; sessions: LocalSessions }) => {
    useEffect(() => { void sessions.ensure(pane.id, 80, 24); }, [pane.id, sessions]);
    return createElement("div", { "data-testid": "terminal" });
  },
}));
vi.mock("@/lib/tauri", async (orig) => ({ ...(await orig<object>()), detectLocalHarnesses: async () => [], readWorkbenchGit: async () => ({ outcome: "unknown" }) }));
const { LocalTerminalDock } = await import("./LocalTerminalDock");

const pty = { spawned: 0, wrote: 0, killed: 0 };
const make = () => createLocalSessions({
  pty: {
    spawn: async () => (pty.spawned += 1), write: async () => void (pty.wrote += 1), resize: async () => undefined, kill: async () => void (pty.killed += 1), ack: async () => undefined,
  },
  loadMirror: async () => ({
    create: () => ({
      mirror: { cols: 80, rows: 24, write: (_d: unknown, cb?: () => void) => cb?.(), resize: () => undefined, dispose: () => undefined, onTitleChange: () => ({ dispose: () => undefined }) },
      serialize: () => "",
    }),
  }),
  storage: () => null,
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLElement;
let unslot: () => void;
const closed = vi.fn();
const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const settle = () => act(async () => { for (let i = 0; i < 30; i += 1) await Promise.resolve(); });
const mount = async (presentation?: "dock" | "tab") => {
  root = createRoot(host);
  await act(async () => root.render(createElement(LocalTerminalDock, { sessions: make(), platform: "mac", presentation })));
};
const stand = (busy = false) => act(async () => setDockGuest({
  title: "앱 붙이기", folder: "~/앱", busy, body: createElement("div", { "data-testid": "body", tabIndex: 0 }, "도는 글"),
  onClose: () => { closed(); setDockGuest(null); },
}));
const press = async (target: EventTarget, init: KeyboardEventInit) => {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  await act(async () => void target.dispatchEvent(event));
  await settle();
  return event;
};
const TOGGLE = { key: "`", code: "Backquote", ctrlKey: true };
const NEW = { key: "N", code: "KeyN", ctrlKey: true, shiftKey: true };

beforeEach(() => {
  Object.assign(pty, { spawned: 0, wrote: 0, killed: 0 });
  closed.mockClear();
  resetDockStateForTest();
  resetDockPlaceForTest();
  setDockGuest(null);
  HTMLElement.prototype.scrollIntoView = () => undefined;
  HTMLElement.prototype.hasPointerCapture = () => false;
  window.innerWidth = 1440;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  unslot = mountSidebarBodySlotForTest();
  host = document.createElement("main");
  document.body.append(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  unslot();
  host.remove();
  setDockGuest(null);
  vi.unstubAllGlobals();
});

describe("붙이기 칸", () => {
  it("서도 셸이 뜨지 않고, 새 세션 · 나누기 · 알약이 없다", async () => {
    await mount();
    await stand(true);
    await settle();
    expect(q("dock-guest-name")?.textContent).toBe("앱 붙이기~/앱");
    expect(q("body")).not.toBeNull();
    expect(pty.spawned).toBe(0);
    expect(dockSnapshot().open).toBe(false);
    for (const id of ["terminal", "local-terminal-new", "local-terminal-split", "dock-pill"]) expect(q(id), id).toBeNull();
    expect(["local-terminal-move", "local-terminal-fullscreen", "dock-guest-close"].map((id) => q(id) !== null)).toEqual([true, true, true]);
  });

  it("글자를 치고 붙여도 셸로 가는 것이 0이고, 화면의 한 글자 키로도 새지 않는다", async () => {
    const heard = vi.fn();
    window.addEventListener("keydown", heard);
    await mount();
    await act(async () => openDock());
    await settle();
    expect(pty.spawned).toBe(1);
    await stand(true);
    const body = q("body")!;
    for (const key of ["c", "ㅊ", "1", "/"]) await press(body, { key });
    await act(async () => {
      body.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, data: "rm" }));
      body.dispatchEvent(new Event("paste", { bubbles: true }));
    });
    expect(pty.wrote).toBe(0);
    expect(heard).not.toHaveBeenCalled();
    window.removeEventListener("keydown", heard);
  });

  it("⌘W와 ⌃`와 ×가 칸을 닫는다. 앱의 창은 닫히지 않는다", async () => {
    await mount();
    await stand(true);
    expect((await press(q("body")!, { key: "w", code: "KeyW", metaKey: true })).defaultPrevented).toBe(true);
    expect([closed.mock.calls.length, dockGuestSnapshot()]).toEqual([1, null]);
    await stand(true);
    await press(window, TOGGLE);
    expect([closed.mock.calls.length, dockSnapshot().open]).toEqual([2, false]);
    await stand();
    await act(async () => q("dock-guest-close")!.click());
    expect(closed).toHaveBeenCalledTimes(3);
  });

  it("⌃⇧`는 이 칸을 키우고, 키운 판에 새로 서면 되돌린다", async () => {
    await mount();
    await act(async () => setDockMax(true));
    await stand();
    expect(dockPlaceSnapshot().max).toBe(false);
    await press(q("body")!, { ...TOGGLE, key: "~", shiftKey: true });
    expect([dockPlaceSnapshot().max, dockGuestSnapshot() !== null]).toEqual([true, true]);
    await press(q("body")!, { key: "Enter", code: "Enter", metaKey: true, shiftKey: true });
    expect([dockPlaceSnapshot().max, dockGuestSnapshot() !== null]).toEqual([false, true]);
  });

  it("명령이 도는 중에는 세션의 키가 끊지 못하고, 끝난 뒤에는 자리를 내준다", async () => {
    await mount();
    await stand(true);
    await press(q("body")!, NEW);
    expect([closed.mock.calls.length, pty.spawned, dockSnapshot().open]).toEqual([0, 0, false]);
    await stand(false);
    await press(q("body")!, NEW);
    expect([closed.mock.calls.length, pty.spawned, dockSnapshot().open]).toEqual([1, 1, true]);
    expect(q("terminal")).not.toBeNull();
  });

  it("있던 세션은 숨긴 것과 같고, 칸이 사라지면 그대로 돌아온다", async () => {
    // 둘째 값은 사람이 지금 보는 칸이다. 가려진 세션의 「응답 필요」는 알림으로 나가야 한다.
    const observed = vi.spyOn(paneAttention(), "observe");
    await mount();
    await act(async () => openDock());
    await settle();
    expect(observed.mock.lastCall?.[1]).not.toBeNull();
    await stand(true);
    expect([q("terminal"), observed.mock.lastCall?.[1]]).toEqual([null, null]);
    await act(async () => setDockGuest(null));
    await settle();
    expect(q("terminal")).not.toBeNull();
    expect(pty).toEqual({ spawned: 1, wrote: 0, killed: 0 });
  });

  it("터미널이 이미 열린 채로 다른 곳에서 터미널을 부르면, 끝난 칸은 자리를 내주고 도는 칸은 그대로 선다", async () => {
    await mount();
    await act(async () => openDock());
    await settle();
    await stand(true);
    await act(async () => showDock());
    expect([closed.mock.calls.length, q("body") !== null]).toEqual([0, true]);
    await stand(false);
    await act(async () => showDock());
    await settle();
    expect([closed.mock.calls.length, q("body"), q("terminal") !== null]).toEqual([1, null, true]);
  });

  it("「작업」의 격자에는 서지 않는다", async () => {
    await mount("tab");
    await stand();
    expect(q("body")).toBeNull();
  });
});

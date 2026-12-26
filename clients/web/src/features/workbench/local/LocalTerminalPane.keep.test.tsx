// @vitest-environment jsdom

import { act, createElement, useLayoutEffect, useRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createLocalSessions, type MirrorTerminal } from "./localSessions";

// #8091: 탭을 바꾸거나 숨기거나 자리를 옮겨도 같은 터미널이 그대로 돌아온다(글 · 올려 보던 자리 · 골라 둔 글). xterm은 그 셋을
// 터미널 객체와 DOM 상자에 들고 있으므로, 여기서는 그 둘이 같은 것인지를 잰다. 진짜 xterm으로는 하네스에서 WebKit과
// Chromium으로 보았다(PR 본문).

const made: { disposed: boolean; element: HTMLElement | null }[] = [];
/** 크기를 맞출 때마다, 그때 부모가 칸의 몫을 적어 두었는가. */
const fits: boolean[] = [];

vi.mock("./localTerminalRuntime", () => {
  const off = () => ({ dispose: () => undefined });
  class Terminal {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    disposed = false;
    element: HTMLElement | null = null;
    constructor() {
      made.push(this);
    }
    open(host: HTMLElement) {
      const element = document.createElement("div");
      element.className = "xterm";
      element.append(Object.assign(document.createElement("textarea"), { className: "xterm-helper-textarea" }));
      this.element = element;
      host.append(element);
    }
    focus() {
      this.element?.querySelector("textarea")?.focus();
    }
    dispose() {
      this.disposed = true;
    }
    loadAddon() {}
    write() {}
    resize() {}
    attachCustomKeyEventHandler() {}
    onData = off;
    onBinary = off;
    onResize = off;
  }
  class FitAddon {
    proposeDimensions() {
      fits.push(document.querySelector("[data-share]") !== null);
    }
  }
  return { Terminal, FitAddon };
});

const { LocalTerminalPane } = await import("./LocalTerminalPane");

function fakeSessions() {
  const mirror = (): MirrorTerminal => ({
    cols: 80,
    rows: 24,
    write: (_d, cb) => cb?.(),
    resize: () => undefined,
    dispose: () => undefined,
    onTitleChange: () => ({ dispose: () => undefined }),
  });
  return createLocalSessions({
    pty: {
      spawn: async () => 1,
      write: async () => undefined,
      resize: async () => undefined,
      kill: async () => undefined,
      ack: async () => undefined,
    },
    loadMirror: async () => ({ create: () => ({ mirror: mirror(), serialize: () => "" }) }),
    storage: () => null,
  });
}

const reactAct = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root;
let sessions: ReturnType<typeof fakeSessions>;

/** 칸(`DockPanes`)과 틀(`DockFrame`)처럼 자식보다 늦게 자기 크기를 적는 부모. */
function Sized({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    ref.current?.setAttribute("data-share", "");
  }, []);
  return createElement("div", { ref }, children);
}

async function show(id: string | null, keep = true) {
  await act(async () => {
    root.render(
      id === null
        ? null
        : createElement(Sized, {
            key: id,
            children: createElement(LocalTerminalPane, {
              pane: { id, index: 1, focused: true, maximized: false },
              platform: "mac",
              sessions,
              keep,
            }),
          })
    );
  });
  if (id !== null) await vi.waitFor(() => expect(sessions.getSnapshot().get(id)?.phase).toBe("running"));
}

const xterm = () => document.querySelector(".xterm");

beforeAll(() => {
  reactAct.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  window.matchMedia ??= (() => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined })) as never;
});

beforeEach(() => {
  made.length = 0;
  fits.length = 0;
  // jsdom에는 크기가 없다. 칸이 자리를 받은 것으로 둔다(아니면 맞추기를 건너뛴다).
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(480);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(320);
  sessions = fakeSessions();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("칸이 사라져도 남는 터미널", () => {
  it("다른 탭을 보고 돌아오면 같은 터미널과 같은 상자이고, 캐럿도 그 안이다", async () => {
    await show("p1");
    const first = xterm();
    expect(first).not.toBeNull();
    await show("p2");
    expect(first!.isConnected).toBe(false);
    await show("p1");
    expect(xterm()).toBe(first);
    expect(first!.contains(document.activeElement)).toBe(true);
    expect(made.map((terminal) => terminal.disposed)).toEqual([false, false]);
  });

  it("숨겼다 열어도 그대로이고, 세션을 끝내면 그때 버린다", async () => {
    await show("p1");
    const first = xterm();
    await show(null);
    await show("p1");
    expect([xterm() === first, made[0]!.disposed]).toEqual([true, false]);
    await show(null);
    act(() => sessions.close("p1"));
    expect(made.map((terminal) => terminal.disposed)).toEqual([true]);
    // 같은 이름의 새 세션은 새 터미널이다.
    await show("p1");
    expect(xterm()).not.toBe(first);
    expect(made).toHaveLength(2);
  });

  // 자식의 효과는 부모의 효과보다 먼저다. 돌아온 터미널을 거기서 바로 재면 칸의 몫(`--wb-share`)과 판의 폭(`--dock-w`)이 아직 없어,
  // 탭을 바꿀 때마다 엉뚱한 크기가 먼저 프로그램에 가고 골라 둔 글이 지워진다.
  it("돌아온 터미널은 부모가 칸의 크기를 적은 뒤에 맞춘다", async () => {
    await show("p1");
    await show("p2");
    fits.length = 0;
    await show("p1");
    expect(fits.length).toBeGreaterThan(0);
    expect(fits).not.toContain(false);
  });

  it("남기지 않는 칸(로그인 창)은 칸과 함께 버린다", async () => {
    await show("p1", false);
    await show(null);
    expect(made.map((terminal) => terminal.disposed)).toEqual([true]);
    expect(sessions.has("p1")).toBe(true);
  });
});

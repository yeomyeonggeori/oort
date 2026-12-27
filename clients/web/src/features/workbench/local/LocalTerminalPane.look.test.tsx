// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { setTheme } from "@/design/theme";
import { createLocalSessions, type MirrorTerminal } from "./localSessions";
import { setTerminalTheme } from "./terminalTheme";

// #8091: 도는 터미널의 색이 앱의 밝기를 따라가고, 올려 보는 중에 새 출력이 와도 자리가 튀지 않는다. xterm은 진짜다. jsdom은 CSS 변수를
// 풀지 못하므로 탐침이 읽는 색만 화면의 밝기로 답하게 한다(진짜 색의 대비는 tokens.contrast.test.ts가 잰다).

const made: Terminal[] = [];
vi.mock("./localTerminalRuntime", async (importOriginal) => {
  const real = await importOriginal<typeof import("./localTerminalRuntime")>();
  return {
    ...real,
    Terminal: class extends real.Terminal {
      constructor(options: ConstructorParameters<typeof real.Terminal>[0]) {
        super({ ...options, cols: 40, rows: 10 });
        made.push(this);
      }
    },
    FitAddon: class {
      activate() {}
      dispose() {}
      proposeDimensions() {}
    },
  };
});

const { LocalTerminalPane } = await import("./LocalTerminalPane");

const SHADES = { light: ["white", "black"], dark: ["black", "white"] } as const;
/** 칸이 서는 밝기: 틀이 고정했으면(`data-term-scheme`) 그것, 아니면 앱(`data-theme`). */
const shadeAt = (el: Element) =>
  (el.closest<HTMLElement>("[data-term-scheme]")?.dataset.termScheme ?? document.documentElement.dataset.theme ?? "light") as keyof typeof SHADES;

function fakeSessions() {
  let print: (bytes: ArrayBuffer) => void = () => undefined;
  const mirror = (): MirrorTerminal => ({
    cols: 40,
    rows: 10,
    write: (_d, cb) => cb?.(),
    resize: () => undefined,
    dispose: () => undefined,
    onTitleChange: () => ({ dispose: () => undefined }),
  });
  const sessions = createLocalSessions({
    pty: {
      spawn: async (_request, onOutput) => {
        print = onOutput;
        return 1;
      },
      write: async () => undefined,
      resize: async () => undefined,
      kill: async () => undefined,
      ack: async () => undefined,
    },
    loadMirror: async () => ({ create: () => ({ mirror: mirror(), serialize: () => "" }) }),
    storage: () => null,
  });
  return { sessions, print: (text: string) => print(new TextEncoder().encode(text).buffer) };
}

const reactAct = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root;

async function show(sessions: ReturnType<typeof fakeSessions>["sessions"]) {
  await act(async () => {
    root.render(
      createElement(LocalTerminalPane, { pane: { id: "p1", index: 1, focused: true, maximized: false }, platform: "mac", sessions, keep: true })
    );
  });
  await vi.waitFor(() => expect(sessions.getSnapshot().get("p1")?.phase).toBe("running"));
  return made.at(-1)!;
}

beforeAll(() => {
  reactAct.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  window.matchMedia ??= (() => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
  })) as never;
});

beforeEach(() => {
  made.length = 0;
  window.localStorage.clear();
  const real = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
    const style = real(el, pseudo);
    if (!(el instanceof HTMLElement) || el.closest(".term-frame") === null) return style;
    const [shade, text] = SHADES[shadeAt(el)];
    const ground = document.documentElement.style.getPropertyValue("--pane") || shade;
    return new Proxy(style, {
      get: (target, key) => {
        if (key === "backgroundColor") return ground;
        if (key === "color") return text;
        const value = Reflect.get(target, key, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  });
  // jsdom에는 글자의 크기도 없다. xterm이 재는 상자(32글자)만 8×18로 답한다: 올려 보기는 줄의 높이로 셈한다.
  const measured = (size: number) =>
    function (this: HTMLElement) {
      return this.classList.contains("xterm-char-measure-element") ? size : 0;
    };
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(measured(8 * 32));
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(measured(18));
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => {
    root.unmount();
    setTheme("system");
    setTerminalTheme("app");
  });
  document.documentElement.removeAttribute("style");
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("색", () => {
  it("앱을 어둡게 · 밝게 바꾸면 도는 터미널의 바탕과 글도 바로 바뀐다", async () => {
    act(() => setTheme("light"));
    const terminal = await show(fakeSessions().sessions);
    const now = () => [terminal.options.theme?.background, terminal.options.theme?.foreground];
    expect(now()).toEqual(SHADES.light);
    act(() => setTheme("dark"));
    expect(now()).toEqual(SHADES.dark);
    act(() => setTheme("light"));
    expect(now()).toEqual(SHADES.light);
    // 같은 터미널이다: 색을 바꾸려고 다시 만들지 않는다.
    expect(made).toHaveLength(1);
  });

  it("고른 뒤에 늦게 도착하는 테마 색(카탈로그 테마)도 따라간다", async () => {
    act(() => setTheme("light"));
    const terminal = await show(fakeSessions().sessions);
    const root = document.documentElement;
    root.style.setProperty("--pane", "ivory");
    await vi.waitFor(() => expect(terminal.options.theme?.background).toBe("ivory"));
    root.style.removeProperty("--pane");
    await vi.waitFor(() => expect(terminal.options.theme?.background).toBe(SHADES.light[0]));
  });

  it("고른 터미널 테마가 있으면 앱의 밝기가 바뀌어도 그대로다", async () => {
    act(() => {
      setTheme("light");
      setTerminalTheme("dark");
    });
    const terminal = await show(fakeSessions().sessions);
    expect(terminal.options.theme?.background).toBe(SHADES.dark[0]);
    act(() => setTheme("dark"));
    act(() => setTheme("light"));
    expect(terminal.options.theme?.background).toBe(SHADES.dark[0]);
    act(() => setTerminalTheme("app"));
    expect(terminal.options.theme?.background).toBe(SHADES.light[0]);
  });
});

describe("올려 보는 중", () => {
  /** 화면과 스크롤 자리는 다음 그리기 프레임에 맞춰진다. */
  const settled = () => act(async () => void (await new Promise((done) => setTimeout(done, 60))));
  const line = (terminal: Terminal, at: number) => terminal.buffer.active.getLine(at)?.translateToString(true);

  it("새 출력이 와도 보던 줄이 그 자리에 있고, 맨 아래에 있으면 따라 내려간다", async () => {
    const { sessions, print } = fakeSessions();
    const terminal = await show(sessions);
    const say = async (from: number, to: number) => {
      print(Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}\r\n`).join(""));
      await vi.waitFor(() => expect(line(terminal, terminal.buffer.active.baseY + terminal.buffer.active.cursorY - 1)).toBe(`line ${to}`));
    };
    const top = () => line(terminal, terminal.buffer.active.viewportY);
    await say(1, 50);
    expect(terminal.buffer.active.viewportY).toBe(terminal.buffer.active.baseY);
    await settled();
    terminal.scrollLines(-12);
    await settled();
    const reading = top();
    expect(reading).toBe("line 30");
    await say(51, 90);
    await settled();
    expect(top()).toBe(reading);
    terminal.scrollToBottom();
    await settled();
    await say(91, 95);
    await settled();
    expect(terminal.buffer.active.viewportY).toBe(terminal.buffer.active.baseY);
  });
});

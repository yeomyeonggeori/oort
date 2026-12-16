// @vitest-environment jsdom
// #7454 (mcp-U1 · ADR-0216 D8 · S7): 실제 브라우저(Chromium)에서 400px 좁은 폭·밝게·어둡게
// 「명령줄에서」 표식의 기하(터미널 12px · 수정됨 앞 순서 · 잘림 0건)를 잰다.

import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Message, RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { MessageRow } from "./MessageRow";

vi.mock("@/features/reminders/RemindDialog", () => ({ RemindDialog: () => null }));
vi.mock("@/features/emoji/EmojiPickerDialog", () => ({ EmojiPickerDialog: () => null }));

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000002";
const ME = "00000000-0000-7000-8000-0000000001ff";
const T0 = Date.UTC(2026, 10, 5, 5, 30);

let koLocale: Awaited<ReturnType<typeof koreanLocale>>;

function member(): RosterMember {
  return {
    id: ME,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName: "박서연",
    handle: "seoyeon",
    role: "member",
    channelCount: 1,
    channelIds: [CH],
    capabilities: [],
    createdAtMs: 1,
    updatedAtMs: 1,
  };
}

function sessionValue(): SessionContextValue {
  return {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: { id: ME, workspaceId: WS, kind: "human", displayName: "박서연", handle: "seoyeon" },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

function groupHtml(): string {
  const directory = makeDirectory([member()]);
  const rows: Message[] = [
    {
      id: "0199eeee-0000-7000-8000-000000000801",
      channelId: CH,
      seq: 1,
      hlcTs: 1,
      hlcCount: 0,
      authorMemberId: ME,
      type: "text",
      body: "앱에서 보낸 첫째 글이에요",
      state: "sent",
      createdAtMs: T0 - 120_000,
    },
    {
      id: "0199eeee-0000-7000-8000-000000000802",
      channelId: CH,
      seq: 2,
      hlcTs: 2,
      hlcCount: 0,
      authorMemberId: ME,
      type: "text",
      body: "명령줄 연결로 보낸 둘째 글이고 고친 뒤에도 표식이 남아요",
      state: "edited",
      editedAtMs: T0 - 30_000,
      sentVia: "dev",
      createdAtMs: T0 - 60_000,
    },
    {
      id: "0199eeee-0000-7000-8000-000000000803",
      channelId: CH,
      seq: 3,
      hlcTs: 3,
      hlcCount: 0,
      authorMemberId: ME,
      type: "text",
      body: "앱에서 보낸 셋째 글이에요",
      state: "sent",
      createdAtMs: T0 - 10_000,
    },
  ];

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const node: ReactElement = createElement(
    MemoryRouter,
    null,
    createElement(
      SessionProvider,
      { value: sessionValue() },
      createElement(
        OpenMemberProfileContext.Provider,
        { value: () => undefined },
        createElement(
          QueryClientProvider,
          { client },
          createElement(
            "div",
            { className: "py-3" },
            rows.map((row, idx) =>
              createElement(MessageRow, {
                key: row.id,
                message: row,
                directory,
                startsGroup: idx === 0,
              })
            )
          )
        )
      )
    )
  );
  act(() => root.render(createElement(LocaleProvider, { locale: koLocale, children: node })));
  const html = host.innerHTML;
  act(() => root.unmount());
  host.remove();
  return html;
}

const classesOf = (html: string) =>
  [...html.matchAll(/class="([^"]*)"/g)].flatMap((m) => (m[1] ?? "").split(/\s+/)).filter(Boolean);

function pageHtml(css: string, columnWidth: number, theme: "light" | "dark", html: string): string {
  return `<!doctype html><html lang="ko" data-theme="${theme}"><head><style>${css}
html, body { margin: 0; }
#col { width: ${columnWidth}px; }
</style></head><body class="bg-surface text-ink"><div id="col">${html}</div></body></html>`;
}

describe.skipIf(ENGINES.length === 0)("꼬리 「명령줄에서」 브라우저 기하 (#7454)", () => {
  beforeAll(async () => {
    koLocale = await koreanLocale();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(HTMLElement.prototype, "offsetParent", {
      configurable: true,
      get() {
        return this.parentElement;
      },
    });
    HTMLElement.prototype.scrollIntoView = () => undefined;
    HTMLElement.prototype.hasPointerCapture = () => false;
    HTMLElement.prototype.setPointerCapture = () => undefined;
    HTMLElement.prototype.releasePointerCapture = () => undefined;
    if (typeof globalThis.ResizeObserver === "undefined") {
      globalThis.ResizeObserver = class ResizeObserver {
        observe() {
          return undefined;
        }
        unobserve() {
          return undefined;
        }
        disconnect() {
          return undefined;
        }
      };
    }
    vi.useFakeTimers({ now: T0, toFake: ["Date"] });
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    }));
  });

  afterAll(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(ENGINES)("%s: 400px 좁은 폭·밝게·어둡게에서 잘림 0건, 아이콘 12px, 수정됨 앞 순서를 지킨다", async (engineName) => {
    const html = groupHtml();
    const css = await compileTokensCss(classesOf(html));
    const pw = await import("playwright");
    const browser = await pw[engineName].launch({ headless: true });
    const captureDir = process.env.CAPTURE_SENT_VIA_DIR;
    if (captureDir) mkdirSync(captureDir, { recursive: true });

    try {
      const scenes: Array<{ name: string; width: number; theme: "light" | "dark" }> = [
        { name: "sentvia-7454-light.png", width: 720, theme: "light" },
        { name: "sentvia-7454-dark.png", width: 720, theme: "dark" },
        { name: "sentvia-7454-narrow-400.png", width: 400, theme: "light" },
      ];

      for (const scene of scenes) {
        const ctx = await browser.newContext({
          viewport: { width: scene.width, height: 480 },
          colorScheme: scene.theme,
        });
        const p = await ctx.newPage();
        await p.setContent(pageHtml(css, scene.width, scene.theme, html), { waitUntil: "load" });

        const metrics = await p.evaluate(() => {
          const col = document.getElementById("col")!;
          const colRect = col.getBoundingClientRect();
          const marks = [...document.querySelectorAll<HTMLElement>('[data-testid="sent-via-mark"]')];
          const mark = marks[0];
          const svg = mark?.querySelector("svg");
          const edited = document.querySelector<HTMLElement>('[data-testid="edited-mark"]');
          const markRect = mark?.getBoundingClientRect();
          const svgRect = svg?.getBoundingClientRect();
          const editedRect = edited?.getBoundingClientRect();
          return {
            markCount: marks.length,
            colScrollOverflow: col.scrollWidth > col.clientWidth,
            markRight: markRect?.right ?? 0,
            colRight: colRect.right,
            svgWidth: svgRect?.width ?? 0,
            svgHeight: svgRect?.height ?? 0,
            sentBeforeEdited:
              markRect !== undefined &&
              editedRect !== undefined &&
              (markRect.top < editedRect.top || (Math.abs(markRect.top - editedRect.top) < 2 && markRect.left < editedRect.left)),
          };
        });

        expect(metrics.markCount, scene.name).toBe(1);
        expect(metrics.colScrollOverflow, scene.name).toBe(false);
        expect(metrics.markRight, scene.name).toBeLessThanOrEqual(metrics.colRight + 0.5);
        expect(Math.round(metrics.svgWidth), scene.name).toBe(12);
        expect(Math.round(metrics.svgHeight), scene.name).toBe(12);
        expect(metrics.sentBeforeEdited, scene.name).toBe(true);

        if (captureDir && engineName === "chromium") {
          await p.locator("#col").screenshot({ path: join(captureDir, scene.name) });
        }
        await ctx.close();
      }
    } finally {
      await browser.close();
    }
  }, 30_000);
});

// @vitest-environment jsdom
// #7468 (wh-U1 · ADR-0235): 실제 브라우저(Chromium)에서 720px 밝게·어둡게·400px 좁은 폭
// 신호 글의 기하(잘린 조작 0건 · 가로 넘침 0건 · 키보드 Tab 이동)를 잰다.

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
import { LocaleContext } from "@/i18n/localeContext";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";
import { MessageRow } from "./MessageRow";

vi.mock("@/features/reminders/RemindDialog", () => ({ RemindDialog: () => null }));
vi.mock("@/features/emoji/EmojiPickerDialog", () => ({ EmojiPickerDialog: () => null }));

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000002";
const ME = "00000000-0000-7000-8000-0000000001ff";
const AGENT = "00000000-0000-7000-8000-0000000002ff";
const T0 = Date.UTC(2026, 10, 5, 5, 30);

let koLocale: AppLocale;

function members(): RosterMember[] {
  return [
    {
      id: ME,
      workspaceId: WS,
      kind: "human",
      status: "active",
      displayName: "민지",
      handle: "minji",
      role: "admin",
      channelCount: 1,
      channelIds: [CH],
      capabilities: [],
      createdAtMs: 1,
      updatedAtMs: 1,
    },
    {
      id: AGENT,
      workspaceId: WS,
      kind: "agent",
      status: "active",
      displayName: "코더",
      handle: "coder",
      role: "member",
      channelCount: 1,
      channelIds: [CH],
      capabilities: [],
      createdAtMs: 1,
      updatedAtMs: 1,
    },
  ];
}

function sessionValue(): SessionContextValue {
  return {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: { id: ME, workspaceId: WS, kind: "human", displayName: "민지", handle: "minji" },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

function renderHtml(): string {
  const directory = makeDirectory(members());
  const rows: Message[] = [
    {
      id: "0199eeee-0000-7000-8000-000000000901",
      channelId: CH,
      seq: 1,
      hlcTs: 1,
      hlcCount: 0,
      authorMemberId: ME,
      type: "text",
      body: "결제 화면이 느려요\n@minji /deploy https://tracker.example.com/42",
      state: "sent",
      createdAtMs: T0 - 60_000,
      props: {
        signal: {
          v: 1,
          id: "sig-browser-1",
          origin: { kind: "webhook", address_id: "addr-1", label: "QA 피드백" },
          type: "feedback",
          severity: "normal",
          group_key: "ticket-42",
          source_url: "https://tracker.example.com/42",
          trust: "external",
          test: true,
          payload: { stored: true, masked: 2, bytes: 1840, truncated_values: 1 },
          state: {
            status: "dismissed",
            status_origin: "server",
            agent_member_id: AGENT,
            assignee_member_id: ME,
            dismiss_kind: "duplicate",
            duplicate_of_message_id: "m-prev",
            decision_reversible: true,
          },
        },
      },
    },
  ];

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          LocaleContext.Provider,
          { value: koLocale },
          createElement(
            SessionProvider,
            { value: sessionValue() },
            createElement(
              MemoryRouter,
              null,
              createElement(
                OpenMemberProfileContext.Provider,
                { value: () => undefined },
                createElement(
                  "div",
                  { className: "bg-surface p-3 text-ink" },
                  ...rows.map((m): ReactElement =>
                    createElement(MessageRow, {
                      key: m.id,
                      message: m,
                      startsGroup: true,
                      directory,
                      signalHandlers: {
                        viewerMemberId: ME,
                        viewerRole: "admin",
                        isChannelActiveMember: true,
                        onJumpToMessage: () => undefined,
                        onPauseSignal: () => undefined,
                        onTakeOverSignal: () => undefined,
                        onRevertSignalDecision: () => undefined,
                      },
                    })
                  )
                )
              )
            )
          )
        )
      )
    );
  });
  const html = host.innerHTML;
  act(() => root.unmount());
  host.remove();
  return html;
}

function classesOf(html: string): string[] {
  const out = new Set<string>(["bg-surface", "text-ink", "p-3"]);
  for (const m of html.matchAll(/class="([^"]+)"/g)) {
    for (const c of m[1]!.split(/\s+/)) {
      if (c) out.add(c);
    }
  }
  return [...out];
}

function pageHtml(css: string, columnWidth: number, theme: "light" | "dark", html: string): string {
  return `<!doctype html><html lang="ko" data-theme="${theme}"><head><style>${css}
html, body { margin: 0; }
#col { width: ${columnWidth}px; }
</style></head><body class="bg-surface text-ink"><div id="col">${html}</div></body></html>`;
}

describe.skipIf(ENGINES.length === 0)("신호 글 브라우저 기하 (#7468)", () => {
  beforeAll(async () => {
    koLocale = await koreanLocaleForTest();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(HTMLElement.prototype, "offsetParent", {
      configurable: true,
      get() { return this.parentElement; },
    });
    HTMLElement.prototype.scrollIntoView = () => undefined;
    HTMLElement.prototype.hasPointerCapture = () => false;
    HTMLElement.prototype.setPointerCapture = () => undefined;
    HTMLElement.prototype.releasePointerCapture = () => undefined;
    if (typeof globalThis.ResizeObserver === "undefined") {
      globalThis.ResizeObserver = class ResizeObserver {
        observe() { return undefined; }
        unobserve() { return undefined; }
        disconnect() { return undefined; }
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

  it.each(ENGINES)("%s: 밝게·어둡게·400px 좁은 폭에서 잘린 조작 0건과 키보드 이동을 지킨다", async (engineName) => {
    const html = renderHtml();
    const css = await compileTokensCss(classesOf(html));
    const pw = await import("playwright");
    const browser = await pw[engineName].launch({ headless: true });
    const captureDir = process.env.CAPTURE_SIGNAL_DIR;
    if (captureDir) mkdirSync(captureDir, { recursive: true });

    try {
      const scenes: Array<{ name: string; width: number; theme: "light" | "dark" }> = [
        { name: "signal-7468-light.png", width: 720, theme: "light" },
        { name: "signal-7468-dark.png", width: 720, theme: "dark" },
        { name: "signal-7468-narrow-400.png", width: 400, theme: "light" },
      ];

      for (const scene of scenes) {
        const ctx = await browser.newContext({
          viewport: { width: scene.width, height: 420 },
          colorScheme: scene.theme,
        });
        const p = await ctx.newPage();
        await p.setContent(pageHtml(css, scene.width, scene.theme, html), { waitUntil: "load" });

        // Tab through signal action buttons and record which signal buttons receive focus
        const focusedTestIds: string[] = [];
        for (let step = 0; step < 8; step += 1) {
          await p.keyboard.press("Tab");
          const activeId = await p.evaluate(() => {
            const el = document.activeElement;
            if (!el || el.tagName !== "BUTTON") return null;
            return el.getAttribute("data-testid");
          });
          if (activeId && activeId.startsWith("signal-") && !focusedTestIds.includes(activeId)) {
            focusedTestIds.push(activeId);
          }
        }

        const metrics = await p.evaluate(() => {
          const col = document.getElementById("col")!;
          const colRect = col.getBoundingClientRect();
          const buttons = [
            ...document.querySelectorAll<HTMLButtonElement>('[data-testid^="signal-"]'),
          ].filter((el) => el.tagName === "BUTTON");
          const clippedButtons = buttons.filter((btn) => {
            const r = btn.getBoundingClientRect();
            return r.right > colRect.right + 1 || r.left < colRect.left - 1 || btn.scrollWidth > btn.clientWidth + 1;
          });
          return {
            colOverflow: col.scrollWidth > col.clientWidth + 1,
            buttonCount: buttons.length,
            clippedCount: clippedButtons.length,
            externalBadgeCount: document.querySelectorAll('[data-testid="signal-external-badge"]').length,
            testBadgeCount: document.querySelectorAll('[data-testid="signal-test-badge"]').length,
            statusLineCount: document.querySelectorAll('[data-testid="signal-status-line"]').length,
          };
        });

        expect(metrics.colOverflow).toBe(false);
        expect(metrics.buttonCount).toBeGreaterThanOrEqual(4);
        expect(focusedTestIds.length).toBeGreaterThanOrEqual(4);
        expect(focusedTestIds).toContain("signal-action-pause");
        expect(focusedTestIds).toContain("signal-action-view-raw");
        expect(metrics.clippedCount).toBe(0);
        expect(metrics.externalBadgeCount).toBe(1);
        expect(metrics.testBadgeCount).toBe(1);
        expect(metrics.statusLineCount).toBe(1);

        if (captureDir) {
          await p.screenshot({ path: join(captureDir, scene.name), fullPage: false });
        }
        await ctx.close();
      }
    } finally {
      await browser.close();
    }
  });
});

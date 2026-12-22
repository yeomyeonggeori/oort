// #7468 (wh-U1 · ADR-0235): 실제 브라우저(Chromium · WebKit)에서 720px 밝게·어둡게·400px 좁은 폭
// 신호 글의 기하(잘린 조작 0건 · 가로 넘침 0건 · 행 로빙 키보드 이동)를 잰다.
//
// `MessageRow`는 한 행 = 탭 스톱 하나(`useRowFocus`, `data-row-action`) 규칙을 쓰므로
// 정적 HTML 스냅샷에서는 `Tab`이 신호 단추(`tabindex="-1"`)에 닿지 않는다.
// 실제 React `MessageRow`를 브라우저에 마운트해 `Tab`(진입) → `ArrowRight`(로빙 이동)가
// 모든 신호 조작 단추에 실제로 닿는지 확인한다.

import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "..", "..", "..");
const T0 = Date.UTC(2026, 10, 5, 5, 30);

async function buildHarnessJs(): Promise<string> {
  const esbuild = await import("esbuild");
  const entry = `
    import { createElement } from "react";
    import { createRoot } from "react-dom/client";
    import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
    import { MemoryRouter } from "react-router-dom";
    import { makeDirectory } from "@momo/core/features/workspace/directory";
    import { SessionProvider } from "@/app/session";
    import { initFocusModality } from "@/design/focusModality";
    import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
    import { LocaleProvider } from "@/i18n/LocaleProvider";
    import { koreanLocale } from "@/testing/koLocale";
    import { MessageRow } from "@/features/timeline/MessageRow";

    const WS = "00000000-0000-7000-8000-000000000001";
    const CH = "00000000-0000-7000-8000-000000000002";
    const ME = "00000000-0000-7000-8000-0000000001ff";
    const AGENT = "00000000-0000-7000-8000-0000000002ff";
    const T0 = ${T0};

    const MEMBERS = [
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

    const SESSION = {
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

    const MESSAGE = {
      id: "0199eeee-0000-7000-8000-000000000901",
      channelId: CH,
      seq: 1,
      hlcTs: 1,
      hlcCount: 0,
      authorMemberId: ME,
      type: "text",
      body: "결제 화면이 느려요\\n@minji /deploy https://tracker.example.com/42",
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
    };

    window.__mountSignalRow = async () => {
      initFocusModality(document);
      const ko = await koreanLocale();
      const directory = makeDirectory(MEMBERS);
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const col = document.getElementById("col");
      if (!col) throw new Error("#col not found");

      createRoot(col).render(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(
            LocaleProvider,
            {
              locale: ko,
              children: createElement(
                SessionProvider,
                { value: SESSION },
                createElement(
                  MemoryRouter,
                  null,
                  createElement(
                    OpenMemberProfileContext.Provider,
                    { value: () => undefined },
                    createElement(
                      "div",
                      { className: "bg-surface p-3 text-ink" },
                      createElement(MessageRow, {
                        message: MESSAGE,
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
              ),
            }
          )
        )
      );

      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    };
  `;

  const result = await esbuild.build({
    stdin: {
      contents: entry,
      resolveDir: WEB_ROOT,
      sourcefile: "message-row-signal-harness.tsx",
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "es2022",
    tsconfig: join(WEB_ROOT, "tsconfig.app.json"),
    loader: { ".png": "dataurl", ".webp": "dataurl", ".svg": "dataurl" },
    define: {
      "process.env.NODE_ENV": '"test"',
      "import.meta.env": "{}",
      "import.meta.url": '"http://localhost/"',
    },
  });
  return result.outputFiles[0]!.text;
}

function shellHtml(columnWidth: number, theme: "light" | "dark"): string {
  return `<!doctype html><html lang="ko" data-theme="${theme}"><head><style>
html, body { margin: 0; }
#col { width: ${columnWidth}px; }
</style></head><body class="bg-surface text-ink"><div id="col"></div></body></html>`;
}

describe.skipIf(ENGINES.length === 0)("신호 글 브라우저 기하 (#7468)", () => {
  let bundleJs = "";
  let compiledCss: string | null = null;

  beforeAll(async () => {
    if (ENGINES.length === 0) return;
    bundleJs = await buildHarnessJs();
  }, 60_000);

  it.each(ENGINES)(
    "%s: 밝게·어둡게·400px 좁은 폭에서 잘린 조작 0건과 키보드 이동을 지킨다",
    async (engineName) => {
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
          const pageErrors: string[] = [];
          p.on("pageerror", (err) => pageErrors.push(err.message));

          await p.setContent(shellHtml(scene.width, scene.theme), { waitUntil: "load" });
          await p.addScriptTag({ content: bundleJs });
          await p.evaluate(() =>
            (window as unknown as { __mountSignalRow: () => Promise<void> }).__mountSignalRow()
          );
          expect(pageErrors).toEqual([]);

          if (compiledCss === null) {
            const classes = await p.evaluate(() => {
              const out = new Set<string>(["bg-surface", "text-ink", "p-3"]);
              for (const el of document.querySelectorAll("[class]")) {
                for (const c of el.classList) out.add(c);
              }
              return [...out];
            });
            compiledCss = await compileTokensCss(classes);
          }
          await p.addStyleTag({ content: compiledCss });

          // 한 행 = 탭 스톱 하나(`useRowFocus`): Chromium은 Tab으로 행에 진입하고,
          // macOS WebKit 기본 설정은 Tab이 단추를 건너뛰므로 행의 유일한 tabIndex=0 정거장에 초점을 둔 뒤
          // 두 엔진 모두 ArrowRight로 행 로빙 그룹 안의 신호 조작 단추를 순회한다.
          const tabStops = await p.evaluate(() =>
            document.querySelectorAll('#col [data-row-action][tabindex="0"]').length
          );
          expect(tabStops).toBe(1);

          if (engineName === "chromium") {
            await p.keyboard.press("Tab");
          } else {
            await p.evaluate(() => {
              const entry = document.querySelector<HTMLElement>('#col [data-row-action][tabindex="0"]');
              entry?.focus();
            });
          }

          const focusedTestIds: string[] = [];
          const recordActive = async () => {
            const activeId = await p.evaluate(() => {
              const el = document.activeElement;
              if (!el || el.tagName !== "BUTTON") return null;
              return el.getAttribute("data-testid");
            });
            if (activeId && activeId.startsWith("signal-") && !focusedTestIds.includes(activeId)) {
              focusedTestIds.push(activeId);
            }
          };
          await recordActive();
          for (let step = 0; step < 8; step += 1) {
            await p.keyboard.press("ArrowRight");
            await recordActive();
          }

          const metrics = await p.evaluate(() => {
            const col = document.getElementById("col")!;
            const colRect = col.getBoundingClientRect();
            const buttons = [
              ...document.querySelectorAll<HTMLButtonElement>('[data-testid^="signal-"]'),
            ].filter((el) => el.tagName === "BUTTON");
            const clippedButtons = buttons.filter((btn) => {
              const r = btn.getBoundingClientRect();
              return (
                r.right > colRect.right + 1 ||
                r.left < colRect.left - 1 ||
                btn.scrollWidth > btn.clientWidth + 1
              );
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
    },
    60_000
  );
});

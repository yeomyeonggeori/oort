import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { pressEscapeWhenReady, waitForFocusSettle } from "@/testing/pressEscapeWhenReady";

// =============================================================================
// 메시지 줄 ⋯ 메뉴와 알림 목록 미루기 메뉴에서 「알림 다시 받기」 상자를 연 뒤
// Esc로 닫을 때 초점이 문서 맨 앞(BODY)으로 떨어지지 않고 살아 있는 자리
// (연 단추 또는 그 메시지 줄)로 돌아오는지 실제 브라우저에서 확인한다.
//
// 상자가 열린 동안 호버 도구 줄이 내려가 ⋯ 단추가 문서에서 떨어지는 조건
// (`message-actions-trigger` 0개)을 먼저 단정해 앱과 같은 경로를 검증한다.
// =============================================================================

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "..", "..", "..");

const NOW = new Date(2026, 9, 22, 14, 30, 0, 0).getTime();

type SurfaceKind = "message-row" | "reminders-panel" | "timeline-virtual";

function collectSourceClasses(): string[] {
  const files = [
    join(WEB_ROOT, "src/features/timeline/Timeline.tsx"),
    join(WEB_ROOT, "src/features/timeline/MessageRow.tsx"),
    join(WEB_ROOT, "src/features/timeline/MessageActions.tsx"),
    join(WEB_ROOT, "src/features/timeline/spacing.ts"),
    join(WEB_ROOT, "src/features/reminders/RemindDialog.tsx"),
    join(WEB_ROOT, "src/features/reminders/RemindersPanel.tsx"),
    join(WEB_ROOT, "src/design/ui/calendar.tsx"),
    join(WEB_ROOT, "src/design/ui/button.tsx"),
    join(WEB_ROOT, "src/design/ui/dialog.tsx"),
    join(WEB_ROOT, "src/design/ui/dropdown-menu.tsx"),
    join(WEB_ROOT, "src/design/ui/tooltip.tsx"),
    join(WEB_ROOT, "src/design/ui/input.tsx"),
  ];
  const tokens = new Set<string>([
    "bg-pane",
    "bg-surface",
    "bg-surface-raised",
    "bg-surface-hover",
    "bg-surface-pressed",
    "bg-surface-muted",
    "bg-primary",
    "text-ink",
    "text-ink-muted",
    "text-on-primary",
    "border",
    "border-line",
    "border-line-strong",
    "focus-visible:focus-ring",
    "focus-ring-on-primary",
    "row-hover",
    "hover-toolbar-straddle",
    "hover-toolbar-straddle-below",
    "toolbar-float",
    "dialog-panel",
  ]);
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    for (const match of src.matchAll(/"([^"\n]+)"/g)) {
      for (const word of (match[1] ?? "").split(/\s+/)) {
        if (word && !word.startsWith("/") && !word.includes("(")) {
          tokens.add(word);
        }
      }
    }
  }
  return [...tokens];
}

async function buildHarnessJs(): Promise<string> {
  const esbuild = await import("esbuild");
  const entry = `
    import { createElement, useState } from "react";
    import { createRoot } from "react-dom/client";
    import { MemoryRouter, Route, Routes } from "react-router-dom";
    import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
    import { makeDirectory } from "@momo/core/features/workspace/directory";
    import { SessionProvider } from "@/app/session";
    import { initFocusModality } from "@/design/focusModality";
    import { LocaleProvider } from "@/i18n/LocaleProvider";
    import { koreanLocale } from "@/testing/koLocale";
    import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
    import { MessageRow } from "@/features/timeline/MessageRow";
    import { Timeline } from "@/features/timeline/Timeline";
    import { RemindersPanel } from "@/features/reminders/RemindersPanel";

    const NOW = ${NOW};
    const WS = "00000000-0000-7000-8000-000000000001";
    const CH = "00000000-0000-7000-8000-000000000002";
    const USER_A = "00000000-0000-7000-8000-000000000101";
    const USER_B = "00000000-0000-7000-8000-000000000102";
    const MSG_1 = "00000000-0000-7000-8000-000000000201";
    const MSG_2 = "00000000-0000-7000-8000-000000000202";

    const MEMBER_A = {
      id: USER_A,
      workspaceId: WS,
      kind: "human",
      status: "active",
      displayName: "사용자 가",
      handle: "user-a",
      role: "member",
      channelCount: 1,
      channelIds: [CH],
      capabilities: [],
      createdAtMs: 1,
      updatedAtMs: 1,
    };
    const MEMBER_B = {
      id: USER_B,
      workspaceId: WS,
      kind: "human",
      status: "active",
      displayName: "사용자 나",
      handle: "user-b",
      role: "member",
      channelCount: 1,
      channelIds: [CH],
      capabilities: [],
      createdAtMs: 1,
      updatedAtMs: 1,
    };

    const REMINDER_ITEM = {
      id: "rem-1",
      workspaceId: WS,
      memberId: USER_A,
      channelId: CH,
      messageId: MSG_1,
      dueAtMs: NOW + 3_600_000,
      createdAtMs: NOW - 60_000,
      messagePreview: "알림 대상 항목",
      messageSeq: 1,
    };

    const CHANNELS_RESPONSE = {
      channels: [
        {
          id: CH,
          workspaceId: WS,
          kind: "public",
          name: "채널-1",
          muted: false,
        },
      ],
    };

    const origFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/reminders")) {
        return new Response(JSON.stringify({ reminders: [REMINDER_ITEM] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/channels")) {
        return new Response(JSON.stringify(CHANNELS_RESPONSE), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/members")) {
        return new Response(JSON.stringify({ members: [MEMBER_A, MEMBER_B] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return origFetch(input, init);
    };

    const SESSION_VALUE = {
      session: {
        accessToken: "test-access",
        refreshToken: "test-refresh",
        member: {
          id: USER_A,
          workspaceId: WS,
          kind: "human",
          displayName: "사용자 가",
          handle: "user-a",
        },
        realtimeWebSocketUrl: "wss://example.test/connection/websocket",
      },
      workspaceId: WS,
      realtime: null,
      connStatus: "connected",
      logout: () => undefined,
      replaceSessionMember: () => undefined,
    };

    const ACTIONS = {
      myMemberId: USER_A,
      chips: [],
      pinned: false,
      onToggleReaction: async () => undefined,
      onTogglePin: async () => undefined,
      onEditMessage: async () => undefined,
      onDeleteMessage: async () => undefined,
    };

    const MESSAGES = [
      {
        id: MSG_1,
        channelId: CH,
        seq: 1,
        hlcTs: 1,
        hlcCount: 0,
        authorMemberId: USER_A,
        type: "text",
        body: "첫 번째 예시 메시지입니다.",
        state: "sent",
        createdAtMs: NOW - 120_000,
      },
      {
        id: MSG_2,
        channelId: CH,
        seq: 2,
        hlcTs: 2,
        hlcCount: 0,
        authorMemberId: USER_B,
        type: "text",
        body: "두 번째 예시 메시지입니다.",
        state: "sent",
        createdAtMs: NOW - 60_000,
      },
    ];

    function TimelineVirtualHarness({ directory }) {
      const [messages, setMessages] = useState(MESSAGES);
      window.__appendMessages = (count) => {
        setMessages((prev) => {
          const startSeq = prev[prev.length - 1].seq + 1;
          const added = [];
          for (let i = 0; i < count; i += 1) {
            const seq = startSeq + i;
            added.push({
              id: "00000000-0000-7000-8000-" + String(100000000000 + seq),
              channelId: CH,
              seq,
              hlcTs: seq,
              hlcCount: 0,
              authorMemberId: seq % 2 === 0 ? USER_B : USER_A,
              type: "text",
              body: "새로 들어온 메시지 " + String(seq) + "번입니다.",
              state: "sent",
              createdAtMs: NOW + seq * 1_000,
            });
          }
          return [...prev, ...added];
        });
      };
      return createElement(
        "main",
        { className: "virtual-stage mx-auto flex max-w-2xl flex-col p-4" },
        createElement(
          "button",
          {
            type: "button",
            "data-testid": "before-timeline",
            className: "mb-2 shrink-0 rounded-md px-2 py-1 text-meta text-ink-muted focus-visible:focus-ring",
          },
          "시작점"
        ),
        createElement(
          "div",
          { className: "min-h-0 flex-1" },
          createElement(Timeline, {
            messages,
            directory,
            status: "ready",
            actions: {
              myMemberId: USER_A,
              onToggleReaction: async () => undefined,
              onTogglePin: async () => undefined,
              onEditMessage: async () => undefined,
              onDeleteMessage: async () => undefined,
            },
          })
        )
      );
    }

    window.__mountSurface = async (surface) => {
      initFocusModality(document);
      const ko = await koreanLocale();
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      });
      client.setQueryData(["roster", WS], [MEMBER_A, MEMBER_B]);
      client.setQueryData(["channels", WS], CHANNELS_RESPONSE.channels);
      client.setQueryData(["reminders", WS, "pending"], { reminders: [REMINDER_ITEM] });

      const directory = makeDirectory([MEMBER_A, MEMBER_B]);
      const rootEl = document.getElementById("root");
      if (!rootEl) return;

      const content =
        surface === "timeline-virtual"
          ? createElement(TimelineVirtualHarness, { directory })
          : surface === "message-row"
          ? createElement(
              "main",
              { className: "mx-auto max-w-2xl p-8" },
              createElement(
                "button",
                {
                  type: "button",
                  "data-testid": "before-timeline",
                  className: "mb-4 rounded-md px-2 py-1 text-meta text-ink-muted focus-visible:focus-ring",
                },
                "시작점"
              ),
              createElement(
                "div",
                { "data-message-scroll-container": "", className: "flex flex-col gap-1 py-4" },
                MESSAGES.map((message) =>
                  createElement(MessageRow, {
                    key: message.id,
                    message,
                    startsGroup: true,
                    directory,
                    actions: ACTIONS,
                  })
                )
              )
            )
          : createElement(
              "main",
              { className: "mx-auto max-w-2xl p-8" },
              createElement(
                "button",
                {
                  type: "button",
                  "data-testid": "before-reminders",
                  className: "mb-4 rounded-md px-2 py-1 text-meta text-ink-muted focus-visible:focus-ring",
                },
                "시작점"
              ),
              createElement(
                Routes,
                null,
                createElement(Route, { path: "/inbox", element: createElement(RemindersPanel) }),
                createElement(Route, { path: "/c/:channelId", element: createElement("div") })
              )
            );

      createRoot(rootEl).render(
        createElement(
          LocaleProvider,
          {
            locale: ko,
            children: createElement(
              MemoryRouter,
              { initialEntries: ["/inbox?filter=reminders"] },
              createElement(
                QueryClientProvider,
                { client },
                createElement(
                  SessionProvider,
                  { value: SESSION_VALUE },
                  createElement(OpenMemberProfileContext.Provider, { value: () => undefined }, content)
                )
              )
            ),
          }
        )
      );
    };
  `;
  const result = await esbuild.build({
    stdin: {
      contents: entry,
      resolveDir: WEB_ROOT,
      sourcefile: "message-row-remind-focus-harness.tsx",
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "es2022",
    tsconfig: join(WEB_ROOT, "tsconfig.app.json"),
    // 대화 줄의 얼굴이 기본 신원(코메토)의 K6 배지 래스터를 싣는다(#6826). 하네스는 움직임 · 초점을 재므로 data URL로 싣는다.
    loader: { ".png": "dataurl", ".webp": "dataurl", ".svg": "dataurl" },
    define: {
      "process.env.NODE_ENV": '"test"',
      "import.meta.env": "{}",
      "import.meta.url": '"http://localhost/"',
    },
  });
  return result.outputFiles[0]!.text;
}

function shellHtml(css: string, theme: "light" | "dark"): string {
  return `<!doctype html><html lang="ko" data-theme="${theme}"><head><style>${css}
html, body { margin: 0; padding: 0; }
.virtual-stage { height: 360px; }
*, *::before, *::after { animation: none !important; transition: none !important; }
</style></head><body class="bg-pane text-ink"><div id="root"></div></body></html>`;
}

async function mountSurface(
  page: import("playwright").Page,
  css: string,
  bundleJs: string,
  theme: "light" | "dark",
  surface: SurfaceKind
): Promise<void> {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  await page.setContent(shellHtml(css, theme));
  await page.addScriptTag({ content: bundleJs });
  if (pageErrors.length > 0) {
    throw new Error(`Page error during ${surface} bundle load: ${pageErrors.join("; ")}`);
  }
  await page.evaluate(
    (s) => (window as unknown as { __mountSurface: (x: SurfaceKind) => Promise<void> }).__mountSurface(s),
    surface
  );
  if (pageErrors.length > 0) {
    throw new Error(`Page error during ${surface} mount: ${pageErrors.join("; ")}`);
  }
}

// Radix는 ArrowDown 뒤 타이머에서 초점을 옮긴다. 같은 항목에 다음 키를 보내지 않는다.
async function reachMenuItem(
  page: import("playwright").Page,
  menuId: string,
  targetId: string,
  limit: number
): Promise<boolean> {
  const menu = page.getByTestId(menuId);
  let excludePrevious = "";
  for (let i = 0; i < limit; i += 1) {
    const current = await menu
      .locator(`[role="menuitem"]:focus[data-testid]${excludePrevious}`)
      .getAttribute("data-testid", { timeout: 5_000 });
    if (current === targetId) return true;
    excludePrevious = `:not([data-testid="${current}"])`;
    await page.keyboard.press("ArrowDown");
  }
  return false;
}

describe("알림 다시 받기 상자 Esc 닫기 뒤 초점 복귀 (실제 브라우저)", () => {
  let css = "";
  let bundleJs = "";

  beforeAll(async () => {
    if (ENGINES.length === 0) return;
    css = await compileTokensCss(collectSourceClasses());
    bundleJs = await buildHarnessJs();
  }, 60_000);

  it.skipIf(ENGINES.length === 0)(
    "마우스 길: 상자가 열린 동안 ⋯ 단추가 문서에서 떨어져도 Esc 뒤 초점이 BODY가 아닌 그 메시지 줄로 돌아온다",
    async () => {
      const playwright = await import("playwright");

      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        try {
          const ctx = await browser.newContext({
            viewport: { width: 1280, height: 800 },
            colorScheme: "light",
            reducedMotion: "reduce",
          });
          try {
            const page = await ctx.newPage();
            await mountSurface(page, css, bundleJs, "light", "message-row");
            const row = page.locator('[data-testid="timeline-message"][data-seq="1"]');
            await row.waitFor({ timeout: 5_000 });

            await row.hover();
            const trigger = row.getByTestId("message-actions-trigger");
            await trigger.waitFor({ timeout: 5_000 });
            await trigger.click();

            const remindItem = page.getByTestId("menu-remind");
            await remindItem.waitFor({ timeout: 5_000 });
            await remindItem.click();

            await page.getByTestId("remind-dialog").waitFor({ timeout: 5_000 });
            await waitForFocusSettle(page);

            // 열린 동안 호버 도구 줄이 내려가 ⋯ 단추가 문서에서 떨어졌음을 먼저 단정한다.
            const triggersWhileOpen = await page.locator('[data-testid="message-actions-trigger"]').count();
            expect(triggersWhileOpen, `${engine} mouse: ⋯ trigger unmounts while dialog is open`).toBe(0);

            await pressEscapeWhenReady(page);
            await page.getByTestId("remind-dialog").waitFor({ state: "hidden", timeout: 5_000 });
            await waitForFocusSettle(page);

            const after = await page.evaluate(() => {
              const active = document.activeElement as HTMLElement | null;
              const rowEl = document.querySelector<HTMLElement>('[data-testid="timeline-message"][data-seq="1"]');
              return {
                tag: active?.tagName ?? null,
                testId: active?.getAttribute("data-testid") ?? null,
                insideRow: Boolean(rowEl && active && rowEl.contains(active)),
              };
            });

            expect(after.tag, `${engine} mouse: focus must not fall to BODY`).not.toBe("BODY");
            expect(after.insideRow, `${engine} mouse: focus returns inside the message row`).toBe(true);
          } finally {
            await ctx.close();
          }
        } finally {
          await browser.close();
        }
      }
    },
    120_000
  );

  it.skipIf(ENGINES.length === 0)(
    "키보드 길: 상자가 열린 동안 ⋯ 단추가 문서에서 떨어져도 Esc 뒤 초점이 그 메시지 줄 안에 서고 초점 고리가 보인다",
    async () => {
      const playwright = await import("playwright");

      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        const tabKey = engine === "webkit" ? "Alt+Tab" : "Tab";
        try {
          const ctx = await browser.newContext({
            viewport: { width: 1280, height: 800 },
            colorScheme: "light",
            reducedMotion: "reduce",
          });
          try {
            const page = await ctx.newPage();
            await mountSurface(page, css, bundleJs, "light", "message-row");
            const row = page.locator('[data-testid="timeline-message"][data-seq="1"]');
            await row.waitFor({ timeout: 5_000 });

            await page.getByTestId("before-timeline").focus();
            await page.keyboard.press(tabKey);
            await waitForFocusSettle(page);

            // 줄이 키보드 초점을 받으면 도구 줄이 마운트되고 ⋯ 단추로 핸드오프된다.
            const activeBeforeMenu = await page.evaluate(
              () => (document.activeElement as HTMLElement | null)?.getAttribute("data-testid") ?? null
            );
            expect(activeBeforeMenu, `${engine} keyboard: row focus hands off to ⋯ trigger`).toBe(
              "message-actions-trigger"
            );

            await page.keyboard.press("Enter");
            await page.getByTestId("message-action-menu").waitFor({ timeout: 5_000 });

            const reachedRemind = await reachMenuItem(page, "message-action-menu", "menu-remind", 12);
            expect(reachedRemind, `${engine} keyboard: reaches menu-remind item`).toBe(true);

            await page.keyboard.press("Enter");
            await page.getByTestId("remind-dialog").waitFor({ timeout: 5_000 });
            await waitForFocusSettle(page);

            const triggersWhileOpen = await page.locator('[data-testid="message-actions-trigger"]').count();
            expect(triggersWhileOpen, `${engine} keyboard: ⋯ trigger unmounts while dialog is open`).toBe(0);

            await pressEscapeWhenReady(page);
            await page.getByTestId("remind-dialog").waitFor({ state: "hidden", timeout: 5_000 });
            await waitForFocusSettle(page);

            const after = await page.evaluate(() => {
              const active = document.activeElement as HTMLElement | null;
              const rowEl = document.querySelector<HTMLElement>('[data-testid="timeline-message"][data-seq="1"]');
              const outline = active ? getComputedStyle(active).outlineStyle : "none";
              const outlineWidth = active ? getComputedStyle(active).outlineWidth : "0px";
              return {
                tag: active?.tagName ?? null,
                testId: active?.getAttribute("data-testid") ?? null,
                insideRow: Boolean(rowEl && active && rowEl.contains(active)),
                outline,
                outlineWidth,
              };
            });

            expect(after.tag, `${engine} keyboard: focus must not fall to BODY`).not.toBe("BODY");
            expect(after.insideRow, `${engine} keyboard: focus returns inside the message row`).toBe(true);
            expect(after.outline, `${engine} keyboard: visible focus ring after Esc`).toBe("solid");
            expect(after.outlineWidth, `${engine} keyboard: 2px focus ring after Esc`).toBe("2px");
          } finally {
            await ctx.close();
          }
        } finally {
          await browser.close();
        }
      }
    },
    120_000
  );

  it.skipIf(ENGINES.length === 0)(
    "알림 목록 미루기 › 직접 길: 마우스 · 키보드 모두 Esc 뒤 연 미루기 단추로 초점이 돌아온다",
    async () => {
      const playwright = await import("playwright");

      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        const tabKey = engine === "webkit" ? "Alt+Tab" : "Tab";
        try {
          const ctx = await browser.newContext({
            viewport: { width: 1280, height: 800 },
            colorScheme: "light",
            reducedMotion: "reduce",
          });
          try {
            const page = await ctx.newPage();
            await mountSurface(page, css, bundleJs, "light", "reminders-panel");
            const snoozeBtn = page.getByTestId("reminder-snooze");
            await snoozeBtn.waitFor({ timeout: 5_000 });

            // 마우스 길
            await snoozeBtn.click();
            const customItem = page.getByTestId("reminder-snooze-custom");
            await customItem.waitFor({ timeout: 5_000 });
            await customItem.click();
            await page.getByTestId("remind-dialog").waitFor({ timeout: 5_000 });
            // 상자가 보인 직후에는 상자의 Esc 처리가 아직 걸리지 않았을 수 있다(메시지 줄 길과 같은 기다림).
            await pressEscapeWhenReady(page);
            await page.getByTestId("remind-dialog").waitFor({ state: "hidden", timeout: 5_000 });
            await waitForFocusSettle(page);

            const afterMouse = await page.evaluate(
              () => (document.activeElement as HTMLElement | null)?.getAttribute("data-testid") ?? null
            );
            expect(afterMouse, `${engine} reminders-panel mouse: Esc returns to reminder-snooze`).toBe(
              "reminder-snooze"
            );

            // 키보드 길
            await page.getByTestId("before-reminders").focus();
            let reachedSnooze = false;
            for (let i = 0; i < 8; i += 1) {
              await page.keyboard.press(tabKey);
              const cur = await page.evaluate(
                () => (document.activeElement as HTMLElement | null)?.getAttribute("data-testid") ?? null
              );
              if (cur === "reminder-snooze") {
                reachedSnooze = true;
                break;
              }
            }
            expect(reachedSnooze, `${engine} reminders-panel keyboard: reaches reminder-snooze`).toBe(true);

            await page.keyboard.press("Enter");
            await page.getByTestId("reminder-snooze-menu").waitFor({ timeout: 5_000 });
            const reachedCustom = await reachMenuItem(page, "reminder-snooze-menu", "reminder-snooze-custom", 10);
            expect(reachedCustom, `${engine} reminders-panel keyboard: reaches reminder-snooze-custom`).toBe(true);

            await page.keyboard.press("Enter");
            await page.getByTestId("remind-dialog").waitFor({ timeout: 5_000 });
            await pressEscapeWhenReady(page);
            await page.getByTestId("remind-dialog").waitFor({ state: "hidden", timeout: 5_000 });
            await waitForFocusSettle(page);

            const afterKeyboard = await page.evaluate(() => {
              const active = document.activeElement as HTMLElement | null;
              return {
                testId: active?.getAttribute("data-testid") ?? null,
                outline: active ? getComputedStyle(active).outlineStyle : "none",
              };
            });
            expect(afterKeyboard.testId, `${engine} reminders-panel keyboard: Esc returns to reminder-snooze`).toBe(
              "reminder-snooze"
            );
            expect(afterKeyboard.outline, `${engine} reminders-panel keyboard: visible focus ring`).toBe("solid");
          } finally {
            await ctx.close();
          }
        } finally {
          await browser.close();
        }
      }
    },
    120_000
  );

  it.skipIf(ENGINES.length === 0)(
    "가상 목록: 상자가 열린 사이 새 글이 많이 들어와 연 줄이 그려지지 않게 되면 닫힌 뒤 초점이 BODY가 아닌 대화 목록으로 간다 (#6587)",
    async () => {
      const playwright = await import("playwright");

      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        try {
          const ctx = await browser.newContext({
            viewport: { width: 1280, height: 800 },
            colorScheme: "light",
            reducedMotion: "reduce",
          });
          try {
            const page = await ctx.newPage();
            await mountSurface(page, css, bundleJs, "light", "timeline-virtual");
            const row = page.locator('[data-testid="timeline-message"][data-seq="1"]');
            await row.waitFor({ timeout: 5_000 });

            await row.hover();
            const trigger = row.getByTestId("message-actions-trigger");
            await trigger.waitFor({ timeout: 5_000 });
            await trigger.click();

            const remindItem = page.getByTestId("menu-remind");
            await remindItem.waitFor({ timeout: 5_000 });
            await remindItem.click();

            await page.getByTestId("remind-dialog").waitFor({ timeout: 5_000 });
            await waitForFocusSettle(page);

            // 상자가 열린 사이 새 글이 많이 들어와 연 줄(seq=1)이 가상 목록에서 그려지지 않게 된다.
            await page.evaluate(() => {
              (window as unknown as { __appendMessages: (n: number) => void }).__appendMessages(80);
            });
            await page.evaluate(() => {
              const scroller = document.querySelector<HTMLElement>('[data-testid="timeline-virtuoso"]');
              if (scroller) scroller.scrollTop = scroller.scrollHeight;
            });
            await page.waitForFunction(
              () => document.querySelectorAll('[data-testid="timeline-message"][data-seq="1"]').length === 0,
              null,
              { timeout: 5_000 }
            );

            // 연 줄이 언마운트돼도 상자는 닫히지 않고 열려 있어야 한다.
            expect(
              await page.getByTestId("remind-dialog").isVisible(),
              `${engine} virtual-unmount: dialog stays open while row unmounts`
            ).toBe(true);

            await pressEscapeWhenReady(page);
            await page.getByTestId("remind-dialog").waitFor({ state: "hidden", timeout: 5_000 });
            await waitForFocusSettle(page);

            const after = await page.evaluate(() => {
              const active = document.activeElement as HTMLElement | null;
              const scroller = document.querySelector<HTMLElement>('[data-testid="timeline-virtuoso"]');
              return {
                tag: active?.tagName ?? null,
                testId: active?.getAttribute("data-testid") ?? null,
                insideList: Boolean(scroller && active && scroller.contains(active)),
              };
            });

            expect(after.tag, `${engine} virtual-unmount: focus must not fall to BODY`).not.toBe("BODY");
            expect(after.insideList, `${engine} virtual-unmount: focus lands inside timeline list`).toBe(true);
            expect(after.testId, `${engine} virtual-unmount: focus lands on timeline-virtuoso`).toBe(
              "timeline-virtuoso"
            );
          } finally {
            await ctx.close();
          }
        } finally {
          await browser.close();
        }
      }
    },
    120_000
  );

  it.skipIf(ENGINES.length === 0)(
    "가상 목록: 연 줄이 언마운트됐다가 다시 그려진 뒤 닫히면 초점이 다시 그려진 그 줄로 돌아온다 (#6587)",
    async () => {
      const playwright = await import("playwright");

      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        try {
          const ctx = await browser.newContext({
            viewport: { width: 1280, height: 800 },
            colorScheme: "light",
            reducedMotion: "reduce",
          });
          try {
            const page = await ctx.newPage();
            await mountSurface(page, css, bundleJs, "light", "timeline-virtual");
            const row = page.locator('[data-testid="timeline-message"][data-seq="1"]');
            await row.waitFor({ timeout: 5_000 });

            await row.hover();
            const trigger = row.getByTestId("message-actions-trigger");
            await trigger.waitFor({ timeout: 5_000 });
            await trigger.click();

            const remindItem = page.getByTestId("menu-remind");
            await remindItem.waitFor({ timeout: 5_000 });
            await remindItem.click();

            await page.getByTestId("remind-dialog").waitFor({ timeout: 5_000 });
            await waitForFocusSettle(page);

            // 먼저 새 글이 많이 들어와 seq=1 줄이 언마운트된다.
            await page.evaluate(() => {
              (window as unknown as { __appendMessages: (n: number) => void }).__appendMessages(80);
            });
            await page.evaluate(() => {
              const scroller = document.querySelector<HTMLElement>('[data-testid="timeline-virtuoso"]');
              if (scroller) scroller.scrollTop = scroller.scrollHeight;
            });
            await page.waitForFunction(
              () => document.querySelectorAll('[data-testid="timeline-message"][data-seq="1"]').length === 0,
              null,
              { timeout: 5_000 }
            );

            // 상자가 닫히기 전에 맨 위로 돌아가 seq=1 줄이 새 DOM 노드로 다시 그려진다.
            // 한 번에 scrollTop=0을 넣으면 WebKit에서 가상 목록이 아직 재지 않은 줄 높이를 보정하며 바닥으로 되돌려,
            // 줄이 한 프레임 보였다가 다시 사라진다. 휠처럼 조금씩 올려 높이가 재어지게 하고, 줄이 나타난 뒤 두 번
            // 연속 그대로 남아 있을 때(보정이 끝났을 때) 닫는다.
            await expect
              .poll(
                async () => {
                  await page.evaluate(() => {
                    const scroller = document.querySelector<HTMLElement>('[data-testid="timeline-virtuoso"]');
                    if (scroller) scroller.scrollTop = Math.max(0, scroller.scrollTop - 600);
                  });
                  await waitForFocusSettle(page);
                  const sel = '[data-testid="timeline-message"][data-seq="1"]';
                  if ((await page.locator(sel).count()) !== 1) return false;
                  await waitForFocusSettle(page);
                  return (await page.locator(sel).count()) === 1;
                },
                { timeout: 15_000, message: `${engine} virtual-remount: seq=1 row stays mounted after scrolling up` }
              )
              .toBe(true);

            await pressEscapeWhenReady(page);
            await page.getByTestId("remind-dialog").waitFor({ state: "hidden", timeout: 5_000 });
            await waitForFocusSettle(page);

            const after = await page.evaluate(() => {
              const active = document.activeElement as HTMLElement | null;
              const rowEl = document.querySelector<HTMLElement>('[data-testid="timeline-message"][data-seq="1"]');
              return {
                tag: active?.tagName ?? null,
                insideRow: Boolean(rowEl && active && rowEl.contains(active)),
              };
            });

            expect(after.tag, `${engine} virtual-remount: focus must not fall to BODY`).not.toBe("BODY");
            expect(after.insideRow, `${engine} virtual-remount: focus returns to remounted row`).toBe(true);
          } finally {
            await ctx.close();
          }
        } finally {
          await browser.close();
        }
      }
    },
    120_000
  );
});

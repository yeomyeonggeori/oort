import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// 시안 7 D7 사4 (#6567): 알림 다시 받기 · 일시 중지 · 상태 만료 세 상자의
// 실제 브라우저 계산값 · 창 높이 600 확인 단추 노출 · 키보드 완주 · Esc 초점 복귀 시험.
//
// `ScheduleDialog.browser.test.ts`와 같은 방식(메모리 esbuild 번들 + `tokens.css`
// 컴파일 산출물, dev 서버 · 포트 바인딩 없음)으로 Chromium · WebKit × 밝게 · 어둡게를 잰다.
// =============================================================================

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "..", "..", "..");

const NOW = new Date(2026, 9, 22, 14, 30, 0, 0).getTime();

type DialogKind = "remind" | "pause" | "status";

function collectSourceClasses(): string[] {
  const files = [
    join(WEB_ROOT, "src/features/reminders/RemindDialog.tsx"),
    join(WEB_ROOT, "src/features/settings/PauseUntilDialog.tsx"),
    join(WEB_ROOT, "src/features/sidebar/SetStatusDialog.tsx"),
    join(WEB_ROOT, "src/design/ui/calendar.tsx"),
    join(WEB_ROOT, "src/design/ui/listbox-select.tsx"),
    join(WEB_ROOT, "src/design/ui/popover.tsx"),
    join(WEB_ROOT, "src/design/ui/button.tsx"),
    join(WEB_ROOT, "src/design/ui/input.tsx"),
    join(WEB_ROOT, "src/design/ui/dialog.tsx"),
  ];
  const tokens = new Set<string>([
    "bg-pane",
    "text-ink",
    "bg-primary",
    "text-on-primary",
    "bg-surface-muted",
    "bg-surface-hover",
    "text-signal",
    "border",
    "border-line-strong",
    "focus-visible:focus-ring",
    "focus-ring-on-primary",
    "inset-ring",
    "inset-ring-line-strong",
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
    import { createElement, useRef, useState } from "react";
    import { createRoot } from "react-dom/client";
    import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
    import { LocaleProvider } from "@/i18n/LocaleProvider";
    import { koreanLocale } from "@/testing/koLocale";
    import { RemindDialog } from "@/features/reminders/RemindDialog";
    import { PauseUntilDialog } from "@/features/settings/PauseUntilDialog";
    import { SetStatusDialog } from "@/features/sidebar/SetStatusDialog";

    const NOW = ${NOW};
    const WS = "00000000-0000-7000-8000-000000000001";
    const MEMBER_ID = "00000000-0000-7000-8000-000000000101";

    const submitted = { remind: null, pause: null, status: null };
    window.__submitted = submitted;

    const origFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/presence") && init?.method === "PUT") {
        submitted.status = JSON.parse(String(init.body ?? "{}"));
        return new Response(JSON.stringify({ status: "auto" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return origFetch(input, init);
    };

    const SELF = {
      id: MEMBER_ID,
      workspaceId: WS,
      kind: "human",
      status: "active",
      displayName: "회원",
      handle: "member",
      role: "member",
      channelCount: 0,
      channelIds: [],
      capabilities: [],
      presenceStatus: "auto",
      createdAtMs: 0,
      updatedAtMs: 0,
    };

    function Harness({ kind }) {
      const openerRef = useRef(null);
      const [open, setOpen] = useState(false);

      return createElement(
        "div",
        { className: "p-4" },
        createElement(
          "button",
          {
            ref: openerRef,
            type: "button",
            "data-testid": "dialog-opener",
            onClick: () => setOpen(true),
          },
          "열기"
        ),
        kind === "remind"
          ? createElement(RemindDialog, {
              open,
              onOpenChange: setOpen,
              mode: "create",
              opener: openerRef.current,
              preview: "회의 전에 자료 공유 부탁해요",
              pending: false,
              error: null,
              nowMs: NOW,
              onCommit: (dueAtMs) => {
                submitted.remind = dueAtMs;
                setOpen(false);
              },
            })
          : kind === "pause"
            ? createElement(PauseUntilDialog, {
                kind: "pause",
                open,
                onOpenChange: setOpen,
                opener: openerRef.current,
                running: false,
                pending: false,
                failure: null,
                offline: false,
                nowMs: NOW,
                onConfirm: (untilMs) => {
                  submitted.pause = untilMs;
                  setOpen(false);
                },
              })
            : createElement(SetStatusDialog, {
                open,
                onOpenChange: setOpen,
                workspaceId: WS,
                selfMemberId: MEMBER_ID,
                selfMember: SELF,
                opener: openerRef.current,
                nowMs: NOW,
              })
      );
    }

    window.__mountDialog = async (kind) => {
      const ko = await koreanLocale();
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      });
      client.setQueryData(["roster", WS], [SELF]);
      const rootEl = document.getElementById("root");
      if (!rootEl) return;
      createRoot(rootEl).render(
        createElement(
          LocaleProvider,
          {
            locale: ko,
            children: createElement(
              QueryClientProvider,
              { client },
              createElement(Harness, { kind })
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
      sourcefile: "calendar-dialogs-harness.tsx",
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "es2022",
    tsconfig: join(WEB_ROOT, "tsconfig.app.json"),
    define: {
      "process.env.NODE_ENV": '"test"',
      "import.meta.env": "{}",
    },
  });
  return result.outputFiles[0]!.text;
}

function shellHtml(css: string, theme: "light" | "dark"): string {
  return `<!doctype html><html lang="ko" data-theme="${theme}" data-focus-modality="keyboard"><head><style>${css}
html, body { margin: 0; padding: 0; }
*, *::before, *::after { animation: none !important; transition: none !important; }
</style></head><body class="bg-pane text-ink"><div id="root"></div></body></html>`;
}

async function openDialog(
  page: import("playwright").Page,
  css: string,
  bundleJs: string,
  theme: "light" | "dark",
  kind: DialogKind
): Promise<void> {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  await page.setContent(shellHtml(css, theme));
  await page.addScriptTag({ content: bundleJs });
  await page.evaluate(
    (k) => (window as unknown as { __mountDialog: (x: DialogKind) => Promise<void> }).__mountDialog(k),
    kind
  );
  await page.getByTestId("dialog-opener").waitFor({ timeout: 15_000 });
  await page.getByTestId("dialog-opener").click();

  const dialogTestId =
    kind === "remind"
      ? "remind-dialog"
      : kind === "pause"
        ? "pause-until-dialog"
        : "set-status-dialog";
  await page.getByTestId(dialogTestId).waitFor({ timeout: 15_000 });

  if (kind === "pause") {
    await page.getByTestId("pause-until-select").click();
    await page.locator('[role="option"][data-value="custom"]').click();
    await page.getByTestId("pause-until-custom-date").waitFor({ timeout: 10_000 });
  } else if (kind === "status") {
    await page.getByTestId("set-status-expiry").click();
    await page.locator('[role="option"][data-value="custom"]').click();
    await page.getByTestId("set-status-custom-date").waitFor({ timeout: 10_000 });
  }

  if (pageErrors.length > 0) {
    throw new Error(`Page error during ${kind} mount: ${pageErrors.join("; ")}`);
  }
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );
}

describe("세 대화 상자 실제 브라우저 계산값 · 높이 600 · 키보드 완주 · Esc 복귀 (#6567)", () => {
  it.skipIf(ENGINES.length === 0)(
    "알림 다시 받기 · 일시 중지 · 상태 만료 × 밝게 · 어둡게: 높이 600 확인 단추 노출 · 키보드 완주 · Esc 초점 복귀",
    async () => {
      const css = await compileTokensCss(collectSourceClasses());
      const bundleJs = await buildHarnessJs();
      const playwright = await import("playwright");

      const cases: ReadonlyArray<{
        kind: DialogKind;
        dialogId: string;
        calId: string;
        timeId: string;
        commitId: string;
        startDay: string;
        nextDay: string;
      }> = [
        {
          kind: "remind",
          dialogId: "remind-dialog",
          calId: "remind-custom-date",
          timeId: "remind-custom-time",
          commitId: "remind-dialog-custom-commit",
          startDay: "remind-custom-day-2026-10-23",
          nextDay: "remind-custom-day-2026-10-24",
        },
        {
          kind: "pause",
          dialogId: "pause-until-dialog",
          calId: "pause-until-custom-date",
          timeId: "pause-until-custom-time",
          commitId: "pause-until-confirm",
          startDay: "pause-until-custom-day-2026-10-22",
          nextDay: "pause-until-custom-day-2026-10-23",
        },
        {
          kind: "status",
          dialogId: "set-status-dialog",
          calId: "set-status-custom-date",
          timeId: "set-status-custom-time",
          commitId: "set-status-save",
          startDay: "set-status-custom-day-2026-10-22",
          nextDay: "set-status-custom-day-2026-10-23",
        },
      ];

      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        const tabKey = engine === "webkit" ? "Alt+Tab" : "Tab";

        try {
          for (const theme of ["light", "dark"] as const) {
            for (const item of cases) {
              const label = `${engine} ${theme} ${item.kind}`;
              const ctx = await browser.newContext({
                viewport: { width: 1280, height: 600 },
                colorScheme: theme,
                reducedMotion: "reduce",
              });
              try {
                const page = await ctx.newPage();
                await openDialog(page, css, bundleJs, theme, item.kind);

                const metrics = await page.evaluate(
                  ({ dialogId, calId, commitId }) => {
                    const dialog = document.querySelector<HTMLElement>(`[data-testid="${dialogId}"]`)!;
                    const cal = document.querySelector<HTMLElement>(`[data-testid="${calId}"]`)!;
                    const commit = document.querySelector<HTMLElement>(`[data-testid="${commitId}"]`)!;
                    const dRect = dialog.getBoundingClientRect();
                    const cRect = cal.getBoundingClientRect();
                    const bRect = commit.getBoundingClientRect();
                    const days = [...dialog.querySelectorAll<HTMLElement>("button[data-calendar-day]")];
                    return {
                      nativeInputs: dialog.querySelectorAll('input[type="date"], input[type="time"]').length,
                      dialogWidth: Math.round(dRect.width),
                      calWidth: Math.round(cRect.width),
                      daySizeOk: days.every((el) => {
                        const r = el.getBoundingClientRect();
                        return Math.round(r.width) === 36 && Math.round(r.height) === 36;
                      }),
                      commitInsideViewport:
                        bRect.height > 0 &&
                        bRect.top >= 0 &&
                        bRect.bottom <= window.innerHeight + 0.5 &&
                        bRect.bottom <= dRect.bottom + 0.5,
                      docOverflowX: document.documentElement.scrollWidth - window.innerWidth,
                    };
                  },
                  { dialogId: item.dialogId, calId: item.calId, commitId: item.commitId }
                );

                expect(metrics.nativeInputs, `${label} native date/time 0`).toBe(0);
                expect(metrics.dialogWidth, `${label} dialog width 560`).toBe(560);
                expect(metrics.calWidth, `${label} calendar 252`).toBe(252);
                expect(metrics.daySizeOk, `${label} day 36x36`).toBe(true);
                expect(metrics.commitInsideViewport, `${label} height 600 commit visible`).toBe(true);
                expect(metrics.docOverflowX, `${label} no horizontal overflow`).toBeLessThanOrEqual(1);

                // Esc는 상자를 닫고 연 단추로 초점을 돌려준다.
                await page.keyboard.press("Escape");
                await page.getByTestId(item.dialogId).waitFor({ state: "hidden", timeout: 5_000 });
                const focusedAfterEsc = await page.evaluate(
                  () => (document.activeElement as HTMLElement | null)?.getAttribute("data-testid") ?? null
                );
                expect(focusedAfterEsc, `${label} Esc returns focus to opener`).toBe("dialog-opener");

                // 다시 열어 키보드만으로 끝까지 제출한다.
                await page.getByTestId("dialog-opener").click();
                await page.getByTestId(item.dialogId).waitFor({ timeout: 5_000 });
                if (item.kind === "pause") {
                  await page.getByTestId("pause-until-select").click();
                  await page.locator('[role="option"][data-value="custom"]').click();
                } else if (item.kind === "status") {
                  await page.getByTestId("set-status-text").fill("집중 중");
                  await page.getByTestId("set-status-expiry").click();
                  await page.locator('[role="option"][data-value="custom"]').click();
                }

                await page.getByTestId(item.startDay).focus();
                await page.keyboard.press("ArrowRight");
                const afterArrow = await page.evaluate(
                  () => (document.activeElement as HTMLElement | null)?.getAttribute("data-testid") ?? null
                );
                expect(afterArrow, `${label} ArrowRight moves day`).toBe(item.nextDay);

                await page.keyboard.press("PageDown");
                await page.keyboard.press("PageUp");
                await page.keyboard.press(tabKey);
                const onTime = await page.evaluate(
                  () => (document.activeElement as HTMLElement | null)?.getAttribute("data-testid") ?? null
                );
                expect(onTime, `${label} Tab reaches time input`).toBe(item.timeId);

                await page.keyboard.press("ArrowDown");
                // 취소(·지우기)를 거쳐 확인 단추로 Tab → Enter.
                let reachedCommit = false;
                for (let step = 0; step < 5; step += 1) {
                  await page.keyboard.press(tabKey);
                  const current = await page.evaluate(
                    () => (document.activeElement as HTMLElement | null)?.getAttribute("data-testid") ?? null
                  );
                  if (current === item.commitId) {
                    reachedCommit = true;
                    break;
                  }
                }
                expect(reachedCommit, `${label} Tab reaches commit button`).toBe(true);
                await page.keyboard.press("Enter");
                await page.getByTestId(item.dialogId).waitFor({ state: "hidden", timeout: 5_000 });

                const submittedValue = await page.evaluate(
                  (k) => (window as unknown as { __submitted: Record<DialogKind, unknown> }).__submitted[k],
                  item.kind
                );
                expect(submittedValue, `${label} keyboard submit value`).not.toBeNull();
              } finally {
                await ctx.close();
              }
            }
          }
        } finally {
          await browser.close();
        }
      }
    },
    180_000
  );
});

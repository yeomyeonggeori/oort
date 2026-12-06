import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// 예약 대화 상자 실제 브라우저 계산값 · 키보드 Tab/고리 · 낮은 창 스크롤 시험 (시안 7 D7 · #6492).
//
// jsdom은 실제 계산된 폭 · 패딩 · 스크롤 · Tab 정지점 · `:focus-visible` 고리를 못 재므로,
// 실제 React `ScheduleDialog`를 메모리 esbuild 번들로 `tokens.css` 컴파일 산출물과 함께
// 실제 브라우저 엔진(Chromium · WebKit)에 직접 마운트해 잰다(dev 서버 · 포트 바인딩 없음).
//
// 지키는 것:
//   (1) 폭 560 · 안쪽 24 · 달력 테두리 없이 7×36(252) · 날 칸 36×36 · 오늘 안쪽 1px 테두리 1개 ·
//       고른 날 잉크 채움 1개 · 고른/안 고른 빠른 칩 배경색 차이 · 굵은 결과 문장(600+) · 발치 위 틈 16.
//   (2) H1: 실제 Tab으로 돌 때 시각 목록 틀(`role="listbox"`)이 정지점이 되지 않고,
//       고른 날 → 시각 칸 → 취소 → 예약하기 순이며, 초점 받은 요소마다 앱 초점 고리(2px solid)가 선다.
//   (3) H2 · M5: 720×600 · 1280×600에서 열린 직후 몸 `scrollTop === 0`, 받는 곳 · 빠른 칩이 가려지지 않고,
//       고른 시각 줄이 목록의 보이는 범위 안이며 맨 끝 줄이 아니다. 칩 · 시각을 바꿔도 몸은 굴러가지 않는다.
//   (4) 창 폭 720에서 가로 넘침 0(문서 · 상자 모두) · 두 단추 가려지지 않음 · 밝게/어둡게 모두 성립.
// =============================================================================

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "..", "..", "..");

const NOW = new Date("2026-10-22T14:30:00+09:00").getTime();
const TOMORROW_9 = new Date("2026-10-23T09:00:00+09:00").getTime();

function collectSourceClasses(): string[] {
  const files = [
    join(WEB_ROOT, "src/features/scheduled/ScheduleDialog.tsx"),
    join(WEB_ROOT, "src/design/ui/calendar.tsx"),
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

async function buildLiveHarnessJs(): Promise<string> {
  const esbuild = await import("esbuild");
  const entry = `
    import { createElement } from "react";
    import { createRoot } from "react-dom/client";
    import { LocaleProvider } from "@/i18n/LocaleProvider";
    import { koreanLocale } from "@/testing/koLocale";
    import { ScheduleDialog } from "@/features/scheduled/ScheduleDialog";

    const NOW = ${NOW};
    const TOMORROW_9 = ${TOMORROW_9};

    (async () => {
      const ko = await koreanLocale();
      const rootEl = document.getElementById("root");
      if (!rootEl) return;
      createRoot(rootEl).render(
        createElement(LocaleProvider, {
          locale: ko,
          children: createElement(ScheduleDialog, {
            open: true,
            onOpenChange: () => undefined,
            mode: "create",
            opener: null,
            placeLabel: "#일반",
            preview: "내일 회의 전에 자료 올려 둘게요",
            initialAtMs: TOMORROW_9,
            pending: false,
            error: null,
            offline: false,
            onCommit: () => undefined,
            nowMs: NOW,
          }),
        })
      );
    })();
  `;
  const result = await esbuild.build({
    stdin: {
      contents: entry,
      resolveDir: WEB_ROOT,
      sourcefile: "schedule-dialog-harness.tsx",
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

async function mountLivePage(
  page: import("playwright").Page,
  css: string,
  bundleJs: string,
  theme: "light" | "dark"
): Promise<void> {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  await page.setContent(shellHtml(css, theme));
  await page.addScriptTag({ content: bundleJs });
  await page.locator('[data-testid="schedule-dialog"]').waitFor({ timeout: 15_000 });
  if (pageErrors.length > 0) {
    throw new Error(`Page error during mount: ${pageErrors.join("; ")}`);
  }
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );
}

describe("ScheduleDialog 실제 브라우저 계산값 · Tab/고리 · 낮은 창 스크롤 (시안 7 D7 · #6492)", () => {
  it.skipIf(ENGINES.length === 0)(
    "폭 560 · 안쪽 24 · 달력 252 · 날 칸 36 · 오늘 테두리 1 · 잉크 1 · 빠른 칩 대비 · Tab 목록 제외 + 앱 고리 · 높이 600 몸 scrollTop=0 + 고른 줄 가운데",
    async () => {
      const css = await compileTokensCss(collectSourceClasses());
      const bundleJs = await buildLiveHarnessJs();
      const playwright = await import("playwright");

      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        // macOS WebKit은 「모든 컨트롤로 키보드 이동」이 꺼진 기본값에서 Tab이 단추를 건너뛴다.
        // Option+Tab이 그 설정을 켠 사람의 Tab과 같은 길이다.
        const tabKey = engine === "webkit" ? "Alt+Tab" : "Tab";

        try {
          for (const theme of ["light", "dark"] as const) {
            const label = `${engine} ${theme}`;

            // 1) 1280×900: 치수 · 오늘 안쪽 1px 테두리 · 빠른 칩 배경색 · 실제 Tab 순서와 앱 고리 실측.
            const ctxWide = await browser.newContext({
              viewport: { width: 1280, height: 900 },
              colorScheme: theme,
              reducedMotion: "reduce",
            });
            try {
              const p = await ctxWide.newPage();
              await mountLivePage(p, css, bundleJs, theme);

              const metrics = await p.evaluate(() => {
                const dialog = document.querySelector<HTMLElement>('[data-testid="schedule-dialog"]')!;
                const cs = getComputedStyle(dialog);
                const rect = dialog.getBoundingClientRect();
                const calPanel = dialog.querySelector<HTMLElement>('[data-testid="schedule-dialog-calendar-panel"]')!;
                const calRect = calPanel.getBoundingClientRect();
                const calCs = getComputedStyle(calPanel);
                const dayButtons = [...dialog.querySelectorAll<HTMLElement>("button[data-calendar-day]")];
                const daySizes = dayButtons.map((b) => {
                  const r = b.getBoundingClientRect();
                  return { w: Math.round(r.width), h: Math.round(r.height) };
                });

                const probe = (cls: string, prop: "backgroundColor" | "borderTopColor" | "color") => {
                  const el = document.createElement("div");
                  el.className = cls;
                  document.body.append(el);
                  const val = getComputedStyle(el)[prop];
                  el.remove();
                  return val;
                };
                const primaryBg = probe("bg-primary", "backgroundColor");
                const surfaceMutedBg = probe("bg-surface-muted", "backgroundColor");
                const lineStrongColor = probe("border border-line-strong", "borderTopColor");
                const signalColor = probe("text-signal", "color");
                const onPrimaryColor = probe("text-on-primary", "color");

                const todayDots = dialog.querySelectorAll("[data-calendar-today-dot]").length;
                const todayCells = [...dialog.querySelectorAll<HTMLElement>('button[data-calendar-day][aria-current="date"]')];
                const todayBoxShadow = todayCells[0] ? getComputedStyle(todayCells[0]).boxShadow : "";

                const selectedDays = [...dialog.querySelectorAll<HTMLElement>('button[data-calendar-day][data-selected="true"]')];
                const inkSelected = selectedDays.filter(
                  (el) => getComputedStyle(el).backgroundColor === primaryBg
                ).length;

                const activeChip = dialog.querySelector<HTMLElement>('[data-testid="schedule-dialog-preset-tomorrow"]')!;
                const inactiveChip = dialog.querySelector<HTMLElement>('[data-testid="schedule-dialog-preset-next-monday"]')!;
                const activeChipBg = getComputedStyle(activeChip).backgroundColor;
                const inactiveChipBg = getComputedStyle(inactiveChip).backgroundColor;

                const footer = dialog.querySelector<HTMLElement>('[data-testid="schedule-dialog-footer"]')!;
                const footerPadTop = parseFloat(getComputedStyle(footer).paddingTop);
                const result = dialog.querySelector<HTMLElement>('[data-testid="schedule-dialog-result"]');
                const resultWeight = result ? Number(getComputedStyle(result).fontWeight) : 0;

                const initialActiveTestId =
                  (document.activeElement as HTMLElement | null)?.getAttribute("data-testid") ?? null;

                return {
                  width: Math.round(rect.width),
                  paddingTop: parseFloat(cs.paddingTop),
                  paddingRight: parseFloat(cs.paddingRight),
                  paddingBottom: parseFloat(cs.paddingBottom),
                  paddingLeft: parseFloat(cs.paddingLeft),
                  calWidth: Math.round(calRect.width),
                  calBorderTopWidth: parseFloat(calCs.borderTopWidth),
                  daySizes,
                  todayDots,
                  todayCount: todayCells.length,
                  todayBoxShadow,
                  lineStrongColor,
                  selectedCount: selectedDays.length,
                  inkSelected,
                  primaryBg,
                  surfaceMutedBg,
                  activeChipBg,
                  inactiveChipBg,
                  footerPadTop,
                  resultWeight,
                  signalColor,
                  onPrimaryColor,
                  initialActiveTestId,
                };
              });

              expect(metrics.width, `${label} dialog width`).toBe(560);
              expect(metrics.paddingTop, `${label} padT`).toBe(24);
              expect(metrics.paddingRight, `${label} padR`).toBe(24);
              expect(metrics.paddingBottom, `${label} padB`).toBe(24);
              expect(metrics.paddingLeft, `${label} padL`).toBe(24);
              // M3: 달력 테두리 없는 7×36(252) 격자.
              expect(metrics.calWidth, `${label} calendar 252`).toBe(252);
              expect(metrics.calBorderTopWidth, `${label} calendar no border`).toBe(0);
              expect(metrics.daySizes.length).toBeGreaterThanOrEqual(28);
              expect(metrics.daySizes.length % 7, `${label} full weeks`).toBe(0);
              expect(metrics.daySizes.every((s) => s.w === 36 && s.h === 36), `${label} day 36x36`).toBe(true);
              // H3: 오늘 표시는 점이 아니라 날 칸 안쪽 1px 테두리(--line-strong).
              expect(metrics.todayDots, `${label} today dot 0`).toBe(0);
              expect(metrics.todayCount, `${label} today 1`).toBe(1);
              expect(metrics.todayBoxShadow, `${label} today inset border`).toContain("inset");
              expect(metrics.todayBoxShadow, `${label} today 1px`).toContain("1px");
              expect(metrics.todayBoxShadow, `${label} today --line-strong`).toContain(metrics.lineStrongColor);
              // 고른 날 잉크 채움 1개.
              expect(metrics.selectedCount, `${label} selected 1`).toBe(1);
              expect(metrics.inkSelected, `${label} ink fill 1`).toBe(1);
              // H4: 고른 빠른 시각 칩은 잉크 채움, 안 고른 칩과 배경색이 뚜렷이 다름.
              expect(metrics.activeChipBg, `${label} active chip bg-primary`).toBe(metrics.primaryBg);
              expect(metrics.inactiveChipBg, `${label} inactive chip bg-surface-muted`).toBe(metrics.surfaceMutedBg);
              expect(metrics.activeChipBg, `${label} active != inactive chip`).not.toBe(metrics.inactiveChipBg);
              // 결과 문장 굵기 600+ · 발치 위 틈 16.
              expect(metrics.resultWeight, `${label} result bold`).toBeGreaterThanOrEqual(600);
              expect(metrics.footerPadTop, `${label} footer pt-4 (16px)`).toBe(16);

              // H1: 열림 초점 = 고른 날 → 실제 Tab으로 돌며 목록 틀이 없고 매 초점마다 앱 고리(2px solid)가 섬.
              expect(metrics.initialActiveTestId, `${label} initial focus selected day`).toBe(
                "schedule-dialog-day-2026-10-23"
              );

              const visited: Array<{
                testId: string | null;
                role: string | null;
                tag: string;
                outlineStyle: string;
                outlineWidth: string;
                outlineColor: string;
                onPrimaryRing: boolean;
              }> = [];

              for (let step = 0; step < 8; step += 1) {
                await p.keyboard.press(tabKey);
                const focused = await p.evaluate(() => {
                  const el = document.activeElement as HTMLElement | null;
                  if (!el) return null;
                  const cs = getComputedStyle(el);
                  return {
                    testId: el.getAttribute("data-testid"),
                    role: el.getAttribute("role"),
                    tag: el.tagName,
                    outlineStyle: cs.outlineStyle,
                    outlineWidth: cs.outlineWidth,
                    outlineColor: cs.outlineColor,
                    onPrimaryRing: el.className.includes("focus-ring-on-primary"),
                  };
                });
                expect(focused, `${label} tab step ${step}`).not.toBeNull();
                visited.push(focused!);
                if (focused!.testId === "schedule-dialog-day-2026-10-23") break;
              }

              const visitedIds = visited.map((v) => v.testId);
              expect(visitedIds, `${label} listbox not a Tab stop`).not.toContain("schedule-dialog-time-list");
              expect(
                visited.some((v) => v.role === "listbox"),
                `${label} no role=listbox in Tab stops`
              ).toBe(false);
              // 고른 날 다음 Tab 차례: 시각 칸 → 취소 → 예약하기.
              expect(visitedIds.slice(0, 3), `${label} Tab order after selected day`).toEqual([
                "schedule-dialog-time",
                "schedule-dialog-cancel",
                "schedule-dialog-commit",
              ]);
              // 초점 받은 요소마다 브라우저 기본 고리가 아니라 앱 초점 고리(2px solid 신호색 / 채움 위 on-primary).
              for (const item of visited) {
                const expectedColor = item.onPrimaryRing ? metrics.onPrimaryColor : metrics.signalColor;
                expect(item.outlineStyle, `${label} ${item.testId} outlineStyle`).toBe("solid");
                expect(item.outlineWidth, `${label} ${item.testId} outlineWidth`).toBe("2px");
                expect(item.outlineColor, `${label} ${item.testId} outlineColor`).toBe(expectedColor);
              }
            } finally {
              await ctxWide.close();
            }

            // 2) H2 · M5: 720×600 · 1280×600에서 열린 직후 몸 scrollTop === 0 ·
            //    받는 곳과 빠른 칩이 가려지지 않음 · 고른 시각 줄이 목록 안 가운데쯤(맨 끝 줄 아님).
            for (const vp of [
              { width: 720, height: 600 },
              { width: 1280, height: 600 },
            ] as const) {
              const vpLabel = `${label} ${vp.width}x${vp.height}`;
              const ctxShort = await browser.newContext({
                viewport: vp,
                colorScheme: theme,
                reducedMotion: "reduce",
              });
              try {
                const p = await ctxShort.newPage();
                await mountLivePage(p, css, bundleJs, theme);

                const fit = await p.evaluate(() => {
                  const dialog = document.querySelector<HTMLElement>('[data-testid="schedule-dialog"]')!;
                  const body = dialog.querySelector<HTMLElement>('[data-testid="schedule-dialog-body"]')!;
                  const recipient = dialog.querySelector<HTMLElement>('[data-testid="schedule-dialog-recipient"]')!;
                  const presets = dialog.querySelector<HTMLElement>('[data-testid="schedule-dialog-presets"]')!;
                  const list = dialog.querySelector<HTMLElement>('[data-testid="schedule-dialog-time-list"]')!;
                  const selectedOpt = list.querySelector<HTMLElement>('[data-time-slot="09:00"]')!;
                  const cancel = dialog.querySelector<HTMLElement>('[data-testid="schedule-dialog-cancel"]')!;
                  const commit = dialog.querySelector<HTMLElement>('[data-testid="schedule-dialog-commit"]')!;

                  const dRect = dialog.getBoundingClientRect();
                  const bRect = body.getBoundingClientRect();
                  const rRect = recipient.getBoundingClientRect();
                  const pRect = presets.getBoundingClientRect();
                  const lRect = list.getBoundingClientRect();
                  const oRect = selectedOpt.getBoundingClientRect();
                  const cancelRect = cancel.getBoundingClientRect();
                  const commitRect = commit.getBoundingClientRect();

                  return {
                    docOverflowX: document.documentElement.scrollWidth - window.innerWidth,
                    dialogOverflowX: dialog.scrollWidth - dialog.clientWidth,
                    bodyScrollTop: body.scrollTop,
                    bodyScrollable: body.scrollHeight > body.clientHeight,
                    bodyOverflowY: getComputedStyle(body).overflowY,
                    recipientVisible: rRect.top >= bRect.top - 1 && rRect.bottom <= bRect.bottom + 1,
                    presetsVisible: pRect.top >= bRect.top - 1 && pRect.bottom <= bRect.bottom + 1,
                    optTopInList: oRect.top - lRect.top,
                    optBottomGapInList: lRect.bottom - oRect.bottom,
                    optInsideList: oRect.top >= lRect.top - 0.5 && oRect.bottom <= lRect.bottom + 0.5,
                    cancelVisible: cancelRect.top >= dRect.top && cancelRect.bottom <= Math.min(window.innerHeight, dRect.bottom) + 1,
                    commitVisible: commitRect.top >= dRect.top && commitRect.bottom <= Math.min(window.innerHeight, dRect.bottom) + 1,
                  };
                });

                expect(fit.docOverflowX, `${vpLabel} doc overflowX`).toBeLessThanOrEqual(0);
                expect(fit.dialogOverflowX, `${vpLabel} dialog overflowX`).toBeLessThanOrEqual(0);
                expect(fit.bodyOverflowY, `${vpLabel} body overflow-y`).toBe("auto");
                expect(fit.bodyScrollable, `${vpLabel} body scrolls`).toBe(true);
                expect(fit.bodyScrollTop, `${vpLabel} body scrollTop === 0 on open`).toBe(0);
                expect(fit.recipientVisible, `${vpLabel} recipient visible`).toBe(true);
                expect(fit.presetsVisible, `${vpLabel} presets visible`).toBe(true);
                expect(fit.optInsideList, `${vpLabel} selected time inside list`).toBe(true);
                expect(fit.optTopInList, `${vpLabel} selected time not pinned at top`).toBeGreaterThanOrEqual(24);
                expect(fit.optBottomGapInList, `${vpLabel} selected time not pinned at bottom`).toBeGreaterThanOrEqual(24);
                expect(fit.cancelVisible, `${vpLabel} cancel visible`).toBe(true);
                expect(fit.commitVisible, `${vpLabel} commit visible`).toBe(true);

                // 빠른 시각 칩 · 시각을 바꿀 때도 바깥 몸은 굴러가지 않는다(H2).
                await p.locator('[data-testid="schedule-dialog-preset-next-monday"]').click();
                await p.evaluate(
                  () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
                );
                const afterChipScrollTop = await p.evaluate(
                  () => document.querySelector<HTMLElement>('[data-testid="schedule-dialog-body"]')!.scrollTop
                );
                expect(afterChipScrollTop, `${vpLabel} body scrollTop === 0 after chip click`).toBe(0);

                // 시각 입력 칸에서 ArrowDown으로 시각을 바꿀 때도 바깥 몸은 굴러가지 않는다.
                await p.evaluate(() => {
                  const input = document.querySelector<HTMLInputElement>('[data-testid="schedule-dialog-time"]')!;
                  input.focus({ preventScroll: true });
                });
                await p.keyboard.press("ArrowDown");
                await p.evaluate(
                  () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
                );
                const afterTimeScrollTop = await p.evaluate(
                  () => document.querySelector<HTMLElement>('[data-testid="schedule-dialog-body"]')!.scrollTop
                );
                expect(afterTimeScrollTop, `${vpLabel} body scrollTop === 0 after time change`).toBe(0);
              } finally {
                await ctxShort.close();
              }
            }
          }
        } finally {
          await browser.close();
        }
      }
    },
    // 엔진 둘 × 스킴 둘을 띄워 재는 시험이라 기본 5초로는 느린 기계에서 모자라요(다른 브라우저 시험과 같은 여유).
    120_000
  );
});

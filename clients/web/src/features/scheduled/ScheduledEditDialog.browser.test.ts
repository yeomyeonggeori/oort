import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { pressEscapeWhenReady } from "@/testing/pressEscapeWhenReady";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// 예약 목록 「고치기」 상자 실제 브라우저 계산값 · 키보드 · 요청 본문 시험 (시안 11 X10 · 시안 7 D7 · #6578).
//
// 실제 React `ScheduledEditDialog`를 메모리 esbuild 번들로 `tokens.css` 컴파일 산출물과 함께
// 실제 브라우저 엔진(Chromium · WebKit) × 밝게 · 어둡게에 마운트해 잰다.
//
// 지키는 것:
//   (1) 접힌 상태(X10): 폭 560 · 안쪽 24 · 접힌 줄 반경 14 · 테두리 `--line-strong` · 높이 >= 44 ·
//       「시각 바꾸기」 단추 높이 28 · 달력 미렌더 · 네이티브 date/time 입력 0개.
//   (2) 키보드: 열림 → Tab으로 「시각 바꾸기」 도달 → Enter로 펴면 초점이 달력의 고른 날로 이동 + 앱 초점 고리.
//   (3) 펴진 상태(X10 · D7): 폭 560 · 안쪽 24 · 달력 252(테두리 0) · 날 36×36 · 오늘 안쪽 1px 테두리 1개 ·
//       고른 날 잉크 채움 1개 · 시계 아이콘 16×16 · 결과 문장 굵기 600+ · 발치 위 틈 12 ·
//       Tab이 30분 목록(`role="listbox"`)을 건너뛰어 시각 칸 → 취소 → 저장하기 순.
//   (4) Esc 한 번: 편 상태에서도 한 번에 닫히고 연 단추로 초점 복귀.
//   (5) 실제 브라우저 요청 본문: 글만 고치기(접힘) → `body`만(`sendAtMs` 없음),
//       시각 펴서 안 바꾸고 글만 고치기 → `body`만, 시각 펴서 바꾸기 → 새 `sendAtMs` 1개.
//   (6) 낮은/좁은 창(`720×600` · `1280×600`): 펴진 상태에서도 가로 넘침 0 · 확인/취소 단추 미가림.
// =============================================================================

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "..", "..", "..");

const NOW = new Date("2026-10-22T14:30:00+09:00").getTime();
const TOMORROW_9 = new Date("2026-10-23T09:00:00+09:00").getTime();

function collectSourceClasses(): string[] {
  const files = [
    join(WEB_ROOT, "src/features/scheduled/ScheduledRowDialogs.tsx"),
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
    "bg-surface-hover",
    "text-signal",
    "text-danger",
    "border",
    "border-line",
    "border-line-strong",
    "border-danger",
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
    import { createElement, useRef, useState } from "react";
    import { createRoot } from "react-dom/client";
    import { LocaleProvider } from "@/i18n/LocaleProvider";
    import { koreanLocale } from "@/testing/koLocale";
    import { ScheduledEditDialog } from "@/features/scheduled/ScheduledRowDialogs";

    const NOW = ${NOW};
    const TOMORROW_9 = ${TOMORROW_9};

    const BASE_ROW = {
      id: "00000000-0000-7000-8000-000000000501",
      workspaceId: "00000000-0000-7000-8000-000000000001",
      memberId: "00000000-0000-7000-8000-000000000101",
      channelId: "00000000-0000-7000-8000-000000000201",
      body: "내일 오전에 다시 확인할게요",
      sendAtMs: TOMORROW_9,
      status: "pending",
      rev: 0,
      createdAtMs: NOW - 3600000,
      updatedAtMs: NOW - 3600000,
      editableUntilMs: TOMORROW_9 - 30000,
    };

    function Harness({ ko, initialOpen, hasTime, sendAtMs }: { ko: unknown; initialOpen: boolean; hasTime: boolean; sendAtMs: number }) {
      const [open, setOpen] = useState(initialOpen);
      const openerRef = useRef<HTMLButtonElement>(null);
      return createElement(
        LocaleProvider,
        { locale: ko as never },
        createElement(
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
            "고치기 열기"
          ),
          createElement(ScheduledEditDialog, {
            open,
            onOpenChange: setOpen,
            opener: openerRef.current,
            row: { ...BASE_ROW, sendAtMs },
            placeLabel: "#일반",
            hasTime,
            pending: false,
            error: null,
            offline: false,
            lock: "open",
            onCommit: (patch) => {
              (window as unknown as { __commits: unknown[] }).__commits.push(patch);
              setOpen(false);
            },
            nowMs: NOW,
          })
        )
      );
    }

    (window as unknown as { __commits: unknown[]; __mountEdit: (opts?: { initialOpen?: boolean; hasTime?: boolean; sendAtMs?: number }) => Promise<void> }).__commits = [];
    let currentRoot: ReturnType<typeof createRoot> | null = null;
    let cachedKo: unknown = null;

    (window as unknown as { __mountEdit: (opts?: { initialOpen?: boolean; hasTime?: boolean; sendAtMs?: number }) => Promise<void> }).__mountEdit = async (opts = {}) => {
      if (!cachedKo) cachedKo = await koreanLocale();
      (window as unknown as { __commits: unknown[] }).__commits = [];
      const rootEl = document.getElementById("root");
      if (!rootEl) return;
      if (currentRoot) {
        currentRoot.unmount();
        currentRoot = null;
      }
      currentRoot = createRoot(rootEl);
      currentRoot.render(
        createElement(Harness, {
          ko: cachedKo,
          initialOpen: opts.initialOpen ?? false,
          hasTime: opts.hasTime ?? true,
          sendAtMs: opts.sendAtMs ?? TOMORROW_9,
        })
      );
    };
  `;
  const result = await esbuild.build({
    stdin: {
      contents: entry,
      resolveDir: WEB_ROOT,
      sourcefile: "scheduled-edit-dialog-harness.tsx",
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
      "import.meta.url": '"http://localhost/"',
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

async function mountPage(
  page: import("playwright").Page,
  css: string,
  bundleJs: string,
  theme: "light" | "dark",
  opts: { initialOpen?: boolean; hasTime?: boolean; sendAtMs?: number } = {}
): Promise<void> {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  await page.setContent(shellHtml(css, theme));
  await page.addScriptTag({ content: bundleJs });
  await page.evaluate(
    async (options) => {
      await (window as unknown as { __mountEdit: (o: typeof options) => Promise<void> }).__mountEdit(
        options
      );
    },
    opts
  );
  if (pageErrors.length > 0) {
    throw new Error(`Page error during mount: ${pageErrors.join("; ")}`);
  }
  await page.locator('[data-testid="dialog-opener"]').waitFor({ timeout: 15_000 });
  if (opts.initialOpen) {
    await page.locator('[data-testid="scheduled-edit-dialog"]').waitFor({ timeout: 15_000 });
  }
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );
}

describe("ScheduledEditDialog 실제 브라우저 계산값 · 키보드 · 요청 본문 (시안 11 X10 · #6578)", () => {
  it.skipIf(ENGINES.length === 0)(
    "접힘 · 펴짐 · 오류 · 키보드 Tab/Enter/Esc · 요청 본문 · 높이 600 / 폭 720 (Chromium · WebKit × 밝게 · 어둡게)",
    async () => {
      const css = await compileTokensCss(collectSourceClasses());
      const bundleJs = await buildLiveHarnessJs();
      const playwright = await import("playwright");

      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        const tabKey = engine === "webkit" ? "Alt+Tab" : "Tab";

        try {
          for (const theme of ["light", "dark"] as const) {
            const label = `${engine} ${theme}`;

            // 1) 1280×900: 접힌 값 · 키보드 Tab→「시각 바꾸기」→Enter→고른 날 초점 · 펴진 값 · Esc 복귀 · 요청 본문.
            const ctxWide = await browser.newContext({
              viewport: { width: 1280, height: 900 },
              colorScheme: theme,
              reducedMotion: "reduce",
            });
            try {
              const p = await ctxWide.newPage();
              await mountPage(p, css, bundleJs, theme, { initialOpen: false });

              await p.locator('[data-testid="dialog-opener"]').click();
              await p.locator('[data-testid="scheduled-edit-dialog"]').waitFor({ timeout: 10_000 });

              // 접힌 상태 실측 (X10).
              const collapsed = await p.evaluate(() => {
                const probe = (cls: string, prop: "backgroundColor" | "borderTopColor" | "color") => {
                  const el = document.createElement("div");
                  el.className = cls;
                  document.body.append(el);
                  const val = getComputedStyle(el)[prop];
                  el.remove();
                  return val;
                };
                const dialog = document.querySelector<HTMLElement>('[data-testid="scheduled-edit-dialog"]')!;
                const header = dialog.querySelector<HTMLElement>("[data-dialog-header]")!;
                const headerContent = header.firstElementChild as HTMLElement;
                const scrollport = dialog.querySelector<HTMLElement>("[data-dialog-scrollport]")!;
                const bodyContent = dialog.querySelector<HTMLElement>("[data-dialog-body-content]")!;
                const footer = dialog.querySelector<HTMLElement>("[data-dialog-footer]")!;
                const footerContent = footer.lastElementChild as HTMLElement;
                const dRect = dialog.getBoundingClientRect();
                const dCs = getComputedStyle(dialog);
                const innerTop = dRect.top + parseFloat(dCs.borderTopWidth);
                const innerRight = dRect.right - parseFloat(dCs.borderRightWidth);
                const innerBottom = dRect.bottom - parseFloat(dCs.borderBottomWidth);
                const innerLeft = dRect.left + parseFloat(dCs.borderLeftWidth);
                const hRect = headerContent.getBoundingClientRect();
                const bcRect = bodyContent.getBoundingClientRect();
                const fRect = footerContent.getBoundingClientRect();
                const bodyScrollbar = scrollport.offsetWidth - scrollport.clientWidth;
                const whenRow = dialog.querySelector<HTMLElement>('[data-testid="scheduled-edit-when-row"]')!;
                const wRect = whenRow.getBoundingClientRect();
                const wCs = getComputedStyle(whenRow);
                const btn = dialog.querySelector<HTMLElement>('[data-testid="scheduled-edit-change-time"]')!;
                const bRect = btn.getBoundingClientRect();
                const bCs = getComputedStyle(btn);
                return {
                  width: Math.round(dRect.width),
                  headerInsetTop: Math.round(hRect.top - innerTop),
                  headerInsetLeft: Math.round(hRect.left - innerLeft),
                  headerInsetRight: Math.round(innerRight - hRect.right),
                  bodyInsetLeft: Math.round(bcRect.left - innerLeft),
                  bodyInsetRight: Math.round(innerRight - bodyScrollbar - bcRect.right),
                  footerInsetBottom: Math.round(innerBottom - fRect.bottom),
                  footerInsetLeft: Math.round(fRect.left - innerLeft),
                  footerInsetRight: Math.round(innerRight - fRect.right),
                  nativeCount: dialog.querySelectorAll('input[type="date"], input[type="time"]').length,
                  hasCalendar: dialog.querySelector('[data-testid="scheduled-edit-calendar-panel"]') !== null,
                  whenHeight: Math.round(wRect.height),
                  whenRadius: parseFloat(wCs.borderTopLeftRadius),
                  whenBorderColor: wCs.borderTopColor,
                  lineStrongColor: probe("border border-line-strong", "borderTopColor"),
                  btnHeight: Math.round(bRect.height),
                  btnBg: bCs.backgroundColor,
                  surfaceMutedBg: probe("bg-surface-muted", "backgroundColor"),
                  activeTestId: (document.activeElement as HTMLElement | null)?.getAttribute("data-testid") ?? null,
                };
              });

              expect(collapsed.width, `${label} collapsed width`).toBe(560);
              expect(collapsed.headerInsetTop, `${label} header top inset 24`).toBe(24);
              expect(collapsed.headerInsetLeft, `${label} header left inset 24`).toBe(24);
              expect(collapsed.headerInsetRight, `${label} header right inset 24`).toBe(24);
              expect(collapsed.bodyInsetLeft, `${label} body left inset 24`).toBe(24);
              expect(collapsed.bodyInsetRight, `${label} body right inset 24`).toBe(24);
              expect(collapsed.footerInsetBottom, `${label} footer bottom inset 24`).toBe(24);
              expect(collapsed.footerInsetLeft, `${label} footer left inset 24`).toBe(24);
              expect(collapsed.footerInsetRight, `${label} footer right inset 24`).toBe(24);
              expect(collapsed.nativeCount, `${label} native date/time 0`).toBe(0);
              expect(collapsed.hasCalendar, `${label} calendar absent when collapsed`).toBe(false);
              expect(collapsed.whenHeight, `${label} collapsed row >= 44`).toBeGreaterThanOrEqual(44);
              expect(collapsed.whenRadius, `${label} collapsed row radius 14`).toBe(14);
              expect(collapsed.whenBorderColor, `${label} collapsed row border --line-strong`).toBe(
                collapsed.lineStrongColor
              );
              expect(collapsed.btnHeight, `${label} change-time button height 28`).toBe(28);
              expect(collapsed.btnBg, `${label} change-time button secondary fill`).toBe(
                collapsed.surfaceMutedBg
              );
              expect(collapsed.activeTestId, `${label} initial focus cancel button`).toBe("scheduled-edit-cancel");

              // 키보드: 열림(취소 단추) → Tab으로 「시각 바꾸기」 도달 → Enter → 달력의 고른 날 초점.
              // WebKit은 컨트롤 이동에 Alt+Tab이 필요하지만, Radix FocusScope의 끝→처음 순환은
              // 수식 키 없는 Tab에서만 일어난다(testkit/keyboard.browser.ts · #7710).
              let reachedChangeTime = false;
              for (let step = 0; step < 6 && !reachedChangeTime; step += 1) {
                const before = await p.evaluate(
                  () => (document.activeElement as HTMLElement | null)?.getAttribute("data-testid") ?? null
                );
                const key = engine === "webkit" && before === "scheduled-edit-commit" ? "Tab" : tabKey;
                await p.keyboard.press(key);
                const cur = await p.evaluate(
                  () => (document.activeElement as HTMLElement | null)?.getAttribute("data-testid") ?? null
                );
                if (cur === "scheduled-edit-change-time") {
                  reachedChangeTime = true;
                }
              }
              expect(reachedChangeTime, `${label} Tab reaches change-time`).toBe(true);

              await p.keyboard.press("Enter");
              await p.locator('[data-testid="scheduled-edit-calendar-panel"]').waitFor({ timeout: 10_000 });
              await p.evaluate(
                () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
              );

              // 펴진 상태 실측 (X10 · D7).
              const expanded = await p.evaluate(() => {
                const probe = (cls: string, prop: "backgroundColor" | "borderTopColor" | "color") => {
                  const el = document.createElement("div");
                  el.className = cls;
                  document.body.append(el);
                  const val = getComputedStyle(el)[prop];
                  el.remove();
                  return val;
                };
                const dialog = document.querySelector<HTMLElement>('[data-testid="scheduled-edit-dialog"]')!;
                const dRect = dialog.getBoundingClientRect();
                const calPanel = dialog.querySelector<HTMLElement>('[data-testid="scheduled-edit-calendar-panel"]')!;
                const calRect = calPanel.getBoundingClientRect();
                const calCs = getComputedStyle(calPanel);
                const dayButtons = [...dialog.querySelectorAll<HTMLElement>("button[data-calendar-day]")];
                const daySizes = dayButtons.map((b) => {
                  const r = b.getBoundingClientRect();
                  return { w: Math.round(r.width), h: Math.round(r.height) };
                });
                const primaryBg = probe("bg-primary", "backgroundColor");
                const lineStrongColor = probe("border border-line-strong", "borderTopColor");
                const todayCells = [
                  ...dialog.querySelectorAll<HTMLElement>('button[data-calendar-day][aria-current="date"]'),
                ];
                const todayBoxShadow = todayCells[0] ? getComputedStyle(todayCells[0]).boxShadow : "";
                const selectedDays = [
                  ...dialog.querySelectorAll<HTMLElement>('button[data-calendar-day][data-selected="true"]'),
                ];
                const inkSelected = selectedDays.filter(
                  (el) => getComputedStyle(el).backgroundColor === primaryBg
                ).length;
                const timeInput = dialog.querySelector<HTMLInputElement>('[data-testid="scheduled-edit-time"]')!;
                const timeRect = timeInput.getBoundingClientRect();
                const clockIcon = dialog.querySelector<SVGElement>('[data-time-picker-icon="true"]');
                const clockRect = clockIcon ? clockIcon.getBoundingClientRect() : null;
                const summary = dialog.querySelector<HTMLElement>('[data-testid="scheduled-edit-summary"]')!;
                const summaryCs = getComputedStyle(summary);
                const result = dialog.querySelector<HTMLElement>('[data-testid="scheduled-edit-result"]')!;
                const active = document.activeElement as HTMLElement | null;
                return {
                  width: Math.round(dRect.width),
                  calWidth: Math.round(calRect.width),
                  calBorderTop: parseFloat(calCs.borderTopWidth),
                  daySizes,
                  todayCount: todayCells.length,
                  todayBoxShadow,
                  lineStrongColor,
                  selectedCount: selectedDays.length,
                  inkSelected,
                  clockIconOk:
                    clockRect !== null &&
                    Math.round(clockRect.width) === 16 &&
                    Math.round(clockRect.height) === 16 &&
                    clockRect.left > timeRect.left + timeRect.width / 2 &&
                    clockRect.right <= timeRect.right,
                  summaryPadTop: parseFloat(summaryCs.paddingTop),
                  summaryBorderTop: parseFloat(summaryCs.borderTopWidth),
                  resultWeight: Number(getComputedStyle(result).fontWeight),
                  activeTestId: active?.getAttribute("data-testid") ?? null,
                  activeOutlineWidth: active ? getComputedStyle(active).outlineWidth : "",
                };
              });

              expect(expanded.width, `${label} expanded width`).toBe(560);
              expect(expanded.calWidth, `${label} calendar width 252`).toBe(252);
              expect(expanded.calBorderTop, `${label} calendar border 0`).toBe(0);
              expect(expanded.daySizes.every((s) => s.w === 36 && s.h === 36), `${label} day 36x36`).toBe(true);
              expect(expanded.todayCount, `${label} today 1`).toBe(1);
              expect(expanded.todayBoxShadow, `${label} today inset 1px`).toContain("inset");
              expect(expanded.todayBoxShadow, `${label} today --line-strong`).toContain(expanded.lineStrongColor);
              expect(expanded.selectedCount, `${label} selected 1`).toBe(1);
              expect(expanded.inkSelected, `${label} ink selected 1`).toBe(1);
              expect(expanded.clockIconOk, `${label} clock icon 16x16`).toBe(true);
              expect(expanded.summaryPadTop, `${label} summary pt-3 (12px)`).toBe(12);
              expect(expanded.summaryBorderTop, `${label} summary no fixed border-t (#7493)`).toBe(0);
              expect(expanded.resultWeight, `${label} result bold 600+`).toBeGreaterThanOrEqual(600);
              expect(expanded.activeTestId, `${label} Enter expands and focuses selected day`).toBe(
                "scheduled-edit-day-2026-10-23"
              );
              expect(expanded.activeOutlineWidth, `${label} app focus ring 2px`).toBe("2px");

              // Tab이 30분 목록(`role="listbox"`)을 건너뛰고 시각 칸 → 취소 → 저장하기 순으로 이동.
              const afterDayTabs: string[] = [];
              for (let i = 0; i < 3; i += 1) {
                await p.keyboard.press(tabKey);
                const tid = await p.evaluate(
                  () => (document.activeElement as HTMLElement | null)?.getAttribute("data-testid") ?? ""
                );
                afterDayTabs.push(tid);
              }
              expect(afterDayTabs, `${label} Tab order skips listbox`).toEqual([
                "scheduled-edit-time",
                "scheduled-edit-cancel",
                "scheduled-edit-commit",
              ]);

              // 오류 상태: 오늘 14:30(60초 미만) 입력 후 저장 → 위험 테두리(--danger) + role="alert".
              await p.locator('[data-testid="scheduled-edit-day-2026-10-22"]').click();
              await p.locator('[data-testid="scheduled-edit-time"]').fill("14:30");
              await p.locator('[data-testid="scheduled-edit-commit"]').click();
              await p.locator('[data-testid="scheduled-edit-error"]').waitFor({ timeout: 10_000 });
              const errState = await p.evaluate(() => {
                const probe = (cls: string, prop: "borderTopColor" | "color") => {
                  const el = document.createElement("div");
                  el.className = cls;
                  document.body.append(el);
                  const val = getComputedStyle(el)[prop];
                  el.remove();
                  return val;
                };
                const err = document.querySelector<HTMLElement>('[data-testid="scheduled-edit-error"]')!;
                const timeInput = document.querySelector<HTMLElement>('[data-testid="scheduled-edit-time"]')!;
                const timeList = document.querySelector<HTMLElement>('[data-testid="scheduled-edit-time-list"]')!;
                return {
                  role: err.getAttribute("role"),
                  text: err.textContent ?? "",
                  dangerBorder: probe("border border-danger", "borderTopColor"),
                  timeInputBorder: getComputedStyle(timeInput).borderTopColor,
                  timeListBorder: getComputedStyle(timeList).borderTopColor,
                };
              });
              expect(errState.role, `${label} error role=alert`).toBe("alert");
              expect(errState.text, `${label} error text`).toContain("1분 뒤부터 예약할 수 있어요");
              expect(errState.timeInputBorder, `${label} time input danger border`).toBe(errState.dangerBorder);
              expect(errState.timeListBorder, `${label} time list danger border`).toBe(errState.dangerBorder);

              // Esc 한 번은 상자를 닫고 연 단추로 초점이 돌아간다.
              await pressEscapeWhenReady(p);
              await p.locator('[data-testid="scheduled-edit-dialog"]').waitFor({ state: "hidden", timeout: 10_000 });
              await p.evaluate(
                () => new Promise<void>((r) => setTimeout(() => requestAnimationFrame(() => r()), 0))
              );
              expect(
                await p.evaluate(() => (document.activeElement as HTMLElement | null)?.getAttribute("data-testid")),
                `${label} Esc once closes and restores opener focus`
              ).toBe("dialog-opener");

              // 실제 브라우저 요청 본문 확인 ①: 글만 고치기 (접힘, sendAtMs 없음).
              await p.locator('[data-testid="dialog-opener"]').click();
              await p.locator('[data-testid="scheduled-edit-dialog"]').waitFor({ timeout: 10_000 });
              await p.locator('[data-testid="scheduled-edit-body"]').fill("글만 고친 내용");
              await p.locator('[data-testid="scheduled-edit-commit"]').click();
              await p.locator('[data-testid="scheduled-edit-dialog"]').waitFor({ state: "hidden", timeout: 10_000 });

              // 실제 브라우저 요청 본문 확인 ②: 시각 바꾸기 (펴서 다음 날 선택, sendAtMs 1개).
              await p.locator('[data-testid="dialog-opener"]').click();
              await p.locator('[data-testid="scheduled-edit-dialog"]').waitFor({ timeout: 10_000 });
              await p.locator('[data-testid="scheduled-edit-change-time"]').click();
              await p.locator('[data-testid="scheduled-edit-day-2026-10-24"]').click();
              await p.locator('[data-testid="scheduled-edit-commit"]').click();
              await p.locator('[data-testid="scheduled-edit-dialog"]').waitFor({ state: "hidden", timeout: 10_000 });

              const commits = await p.evaluate(
                () => (window as unknown as { __commits: Array<Record<string, unknown>> }).__commits
              );
              expect(commits, `${label} real browser request bodies`).toEqual([
                { body: "글만 고친 내용" },
                { sendAtMs: new Date("2026-10-24T09:00:00+09:00").getTime() },
              ]);
              expect("sendAtMs" in commits[0]!, `${label} text-only commit has no sendAtMs`).toBe(false);
              expect("body" in commits[1]!, `${label} time-only commit has no body`).toBe(false);
            } finally {
              await ctxWide.close();
            }

            // 2) 720×600: 펴진 상태에서 가로 넘침 0 · 확인/취소 단추 미가림.
            const ctxCompact = await browser.newContext({
              viewport: { width: 720, height: 600 },
              colorScheme: theme,
              reducedMotion: "reduce",
            });
            try {
              const p = await ctxCompact.newPage();
              await mountPage(p, css, bundleJs, theme, { initialOpen: true });
              await p.locator('[data-testid="scheduled-edit-change-time"]').click();
              await p.locator('[data-testid="scheduled-edit-calendar-panel"]').waitFor({ timeout: 10_000 });
              await p.evaluate(
                () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
              );

              const fit = await p.evaluate(() => {
                const dialog = document.querySelector<HTMLElement>('[data-testid="scheduled-edit-dialog"]')!;
                const scroll = dialog.querySelector<HTMLElement>(
                  '[data-testid="scheduled-edit-scroll"] [data-dialog-scrollport]'
                )!;
                const commit = dialog.querySelector<HTMLElement>('[data-testid="scheduled-edit-commit"]')!;
                const cancel = dialog.querySelector<HTMLElement>('[data-testid="scheduled-edit-cancel"]')!;
                const dRect = dialog.getBoundingClientRect();
                const cRect = commit.getBoundingClientRect();
                const kRect = cancel.getBoundingClientRect();
                return {
                  docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
                  dialogOverflowX: dialog.scrollWidth - dialog.clientWidth,
                  dialogHeight: Math.round(dRect.height),
                  commitBottom: Math.round(cRect.bottom),
                  cancelBottom: Math.round(kRect.bottom),
                  bodyScrollable: scroll.scrollHeight > scroll.clientHeight,
                };
              });

              expect(fit.docOverflowX, `${label} 720x600 doc overflowX`).toBeLessThanOrEqual(0);
              expect(fit.dialogOverflowX, `${label} 720x600 dialog overflowX`).toBeLessThanOrEqual(0);
              expect(fit.commitBottom, `${label} 720x600 commit visible`).toBeLessThanOrEqual(600);
              expect(fit.cancelBottom, `${label} 720x600 cancel visible`).toBeLessThanOrEqual(600);
              expect(fit.bodyScrollable, `${label} 720x600 body scrolls`).toBe(true);
            } finally {
              await ctxCompact.close();
            }
          }
        } finally {
          await browser.close();
        }
      }
    },
    120_000
  );
});

// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { ScheduleDialog, type ScheduleDialogProps } from "./ScheduleDialog";

// =============================================================================
// 예약 대화 상자 계산값 · 반응형 배치 브라우저 시험 (시안 7 D7 · #6492).
//
// jsdom은 실제 계산된 폭 · 패딩 · 스크롤 · 가로 넘침을 못 재므로, 컴포넌트가 그린 마크업을
// `tokens.css` 컴파일 산출물과 함께 실제 브라우저 엔진(Chromium · WebKit)에 올려 잰다.
//
// 지키는 것:
//   (1) 상자 폭 560 · 안쪽 24 · 달력의 날 칸 36×36 · 오늘 표시 1개 · 고른 날 잉크 채움 1개 · 굵은 결과 문장(600+).
//   (2) 창 높이 600(720×600 · 1280×600)에서 상자 안이 스크롤되고 「취소」「예약하기」 두 단추가 가려지지 않는다.
//   (3) 창 폭 720에서 가로 넘침 0(문서 · 상자 모두).
//   (4) 밝게 · 어둡게 두 스킴에서 모두 성립한다.
// =============================================================================

const NOW = new Date("2026-10-22T14:30:00+09:00").getTime();
const TOMORROW_9 = new Date("2026-10-23T09:00:00+09:00").getTime();

async function renderDialogHtml(over: Partial<ScheduleDialogProps> = {}): Promise<string> {
  const ko = await koreanLocale();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  await act(async () => {
    root.render(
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
          ...over,
        }),
      })
    );
  });
  const dialog = document.querySelector('[data-testid="schedule-dialog"]');
  const html = dialog ? dialog.outerHTML : "";
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  return html;
}

const classesOf = (html: string) =>
  [...html.matchAll(/class="([^"]*)"/g)].flatMap((m) => (m[1] ?? "").split(/\s+/)).filter(Boolean);

function pageHtml(css: string, body: string, theme: "light" | "dark"): string {
  return `<!doctype html><html lang="ko" data-theme="${theme}"><head><style>${css}
html, body { margin: 0; padding: 0; }
</style></head><body class="bg-pane text-ink">${body}</body></html>`;
}

describe("ScheduleDialog 실제 브라우저 계산값 (시안 7 D7 · #6492)", () => {
  it.skipIf(ENGINES.length === 0)(
    "폭 560 · 안쪽 24 · 날 칸 36 · 오늘 1 · 잉크 1 · 굵기 600+ · 높이 600 스크롤 · 폭 720 넘침 0",
    async () => {
      const html = await renderDialogHtml();
      expect(html).toContain('data-testid="schedule-dialog"');
      const css = await compileTokensCss(["bg-pane", "text-ink", ...classesOf(html)]);
      const playwright = await import("playwright");

      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        try {
          for (const theme of ["light", "dark"] as const) {
            // 1) 1280×900: 기본 치수 실측.
            const ctxWide = await browser.newContext({
              viewport: { width: 1280, height: 900 },
              colorScheme: theme,
              reducedMotion: "reduce",
            });
            try {
              const p = await ctxWide.newPage();
              await p.setContent(pageHtml(css, html, theme));
              const metrics = await p.evaluate(() => {
                const dialog = document.querySelector<HTMLElement>('[data-testid="schedule-dialog"]')!;
                const cs = getComputedStyle(dialog);
                const rect = dialog.getBoundingClientRect();
                const dayButtons = [...dialog.querySelectorAll<HTMLElement>("button[data-calendar-day]")];
                const daySizes = dayButtons.map((b) => {
                  const r = b.getBoundingClientRect();
                  return { w: Math.round(r.width), h: Math.round(r.height) };
                });
                const todayDots = dialog.querySelectorAll("[data-calendar-today-dot]").length;
                const selectedDays = [...dialog.querySelectorAll<HTMLElement>('button[data-calendar-day][data-selected="true"]')];
                const primaryProbe = document.createElement("div");
                primaryProbe.className = "bg-primary";
                document.body.append(primaryProbe);
                const primaryBg = getComputedStyle(primaryProbe).backgroundColor;
                primaryProbe.remove();
                const inkSelected = selectedDays.filter(
                  (el) => getComputedStyle(el).backgroundColor === primaryBg
                ).length;
                const result = dialog.querySelector<HTMLElement>('[data-testid="schedule-dialog-result"]');
                const resultWeight = result ? Number(getComputedStyle(result).fontWeight) : 0;
                return {
                  width: Math.round(rect.width),
                  paddingTop: parseFloat(cs.paddingTop),
                  paddingRight: parseFloat(cs.paddingRight),
                  paddingBottom: parseFloat(cs.paddingBottom),
                  paddingLeft: parseFloat(cs.paddingLeft),
                  daySizes,
                  todayDots,
                  selectedCount: selectedDays.length,
                  inkSelected,
                  resultWeight,
                };
              });

              expect(metrics.width, `${engine} ${theme} dialog width`).toBe(560);
              expect(metrics.paddingTop, `${engine} ${theme} padT`).toBe(24);
              expect(metrics.paddingRight, `${engine} ${theme} padR`).toBe(24);
              expect(metrics.paddingBottom, `${engine} ${theme} padB`).toBe(24);
              expect(metrics.paddingLeft, `${engine} ${theme} padL`).toBe(24);
              expect(metrics.daySizes.length).toBeGreaterThanOrEqual(28);
              expect(metrics.daySizes.every((s) => s.w === 36 && s.h === 36), `${engine} ${theme} day 36x36`).toBe(true);
              expect(metrics.todayDots, `${engine} ${theme} today 1`).toBe(1);
              expect(metrics.selectedCount, `${engine} ${theme} selected 1`).toBe(1);
              expect(metrics.inkSelected, `${engine} ${theme} ink fill 1`).toBe(1);
              expect(metrics.resultWeight, `${engine} ${theme} result bold`).toBeGreaterThanOrEqual(600);
            } finally {
              await ctxWide.close();
            }

            // 2) 720×600: 창 높이 600 스크롤 · 두 단추 가려지지 않음 · 창 폭 720 가로 넘침 0.
            const ctxCompact = await browser.newContext({
              viewport: { width: 720, height: 600 },
              colorScheme: theme,
              reducedMotion: "reduce",
            });
            try {
              const p = await ctxCompact.newPage();
              await p.setContent(pageHtml(css, html, theme));
              const fit = await p.evaluate(() => {
                const dialog = document.querySelector<HTMLElement>('[data-testid="schedule-dialog"]')!;
                const body = dialog.querySelector<HTMLElement>('[data-testid="schedule-dialog-body"]')!;
                const cancel = dialog.querySelector<HTMLElement>('[data-testid="schedule-dialog-cancel"]')!;
                const commit = dialog.querySelector<HTMLElement>('[data-testid="schedule-dialog-commit"]')!;
                const dRect = dialog.getBoundingClientRect();
                const cancelRect = cancel.getBoundingClientRect();
                const commitRect = commit.getBoundingClientRect();
                return {
                  docOverflowX: document.documentElement.scrollWidth - window.innerWidth,
                  dialogOverflowX: dialog.scrollWidth - dialog.clientWidth,
                  bodyScrollable: body.scrollHeight > body.clientHeight,
                  bodyOverflowY: getComputedStyle(body).overflowY,
                  cancelVisible: cancelRect.top >= dRect.top && cancelRect.bottom <= Math.min(window.innerHeight, dRect.bottom) + 1,
                  commitVisible: commitRect.top >= dRect.top && commitRect.bottom <= Math.min(window.innerHeight, dRect.bottom) + 1,
                };
              });

              expect(fit.docOverflowX, `${engine} ${theme} 720 doc overflowX`).toBeLessThanOrEqual(0);
              expect(fit.dialogOverflowX, `${engine} ${theme} 720 dialog overflowX`).toBeLessThanOrEqual(0);
              expect(fit.bodyOverflowY, `${engine} ${theme} 600 body overflow-y`).toBe("auto");
              expect(fit.bodyScrollable, `${engine} ${theme} 600 body scrolls`).toBe(true);
              expect(fit.cancelVisible, `${engine} ${theme} 600 cancel visible`).toBe(true);
              expect(fit.commitVisible, `${engine} ${theme} 600 commit visible`).toBe(true);
            } finally {
              await ctxCompact.close();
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

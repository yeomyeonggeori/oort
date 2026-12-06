// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { User } from "lucide-react";
import { describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { UnderlineTabs, type UnderlineTabItem } from "./underline-tabs";

// =============================================================================
// 한 줄 밑줄 탭 브라우저 계산값 시험 (시안 10 H1, #6488).
//
// 컴포넌트가 그린 진짜 마크업과 `tokens.css` 컴파일 결과를 설치된 브라우저 엔진
// (Chromium · WebKit)에 올려 계산된 스타일과 배치를 직접 잰다:
//   (1) 높이 36 · 좌우 안쪽 12 · 고른 탭 밑줄 2 / 안 고른 탭 밑줄 0 ·
//       글자 굵기 600 / 500 · 점 6×6 · 알약 꼴 0개.
//   (2) 고른 탭은 정확히 하나(`aria-current="page"`). 분기를 지워 모든 탭이
//       같은 꼴이 되면 계산된 밑줄/굵기 단정이 빨개진다.
//   (3) 폭 580 그릇: 탭 6개가 1줄 · 줄바꿈 0.
//       폭 320 그릇: 탭 줄의 `scrollWidth > clientWidth`이고 문서 전체 가로 넘침 0.
//   (4) 키보드: Tab으로 탭마다 닿고, 밝게 · 어둡게 각각 초점 고리 대비 3:1 이상.
//   (5) 손가락 기기(`hasTouch: true`): 누르는 자리 높이 44 이상.
// =============================================================================

type TabId = "overview" | "agents" | "models" | "external" | "memory" | "personal";

const ITEMS: readonly UnderlineTabItem<TabId>[] = [
  { id: "overview", to: "/admin", label: "개요" },
  { id: "agents", to: "/admin/agents", label: "에이전트" },
  { id: "models", to: "/admin/models", label: "모델과 키", attention: true, attentionLabel: "확인 필요" },
  { id: "external", to: "/admin/external", label: "외부 연결" },
  { id: "memory", to: "/admin/memory", label: "기억" },
];

const TRAILING: UnderlineTabItem<TabId> = {
  id: "personal",
  to: "/admin/tools",
  label: "내 도구",
  Icon: User,
};

function renderMarkup(): string {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  act(() => {
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(UnderlineTabs<TabId>, {
          label: "관리 구획",
          items: ITEMS,
          activeId: "overview",
          trailing: TRAILING,
          testId: "underline-tabs",
        })
      )
    );
  });
  const html = host.innerHTML;
  act(() => root.unmount());
  host.remove();
  return html;
}

const classesOf = (html: string) =>
  [...html.matchAll(/class="([^"]*)"/g)]
    .flatMap((m) => (m[1] ?? "").split(/\s+/))
    .filter(Boolean);

function pageHtml(css: string, body: string, scheme: "light" | "dark"): string {
  return `<!doctype html><html lang="ko" data-theme="${scheme}"><head><style>${css}
html, body { margin: 0; padding: 0; }
#frame-580 { width: 580px; max-width: 100%; }
#frame-320 { width: 320px; max-width: 100%; }
</style></head><body class="bg-surface text-ink">${body}</body></html>`;
}

function parseColorChannels(color: string): number[] {
  return (color.match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
}

function isTransparentColor(color: string): boolean {
  if (color === "transparent") return true;
  const nums = parseColorChannels(color);
  return nums.length >= 4 && nums[3] === 0;
}

function parseRgb(color: string): [number, number, number] {
  const nums = parseColorChannels(color);
  if (nums.length < 3) throw new Error(`색 채널을 읽지 못했다: ${color}`);
  return [nums[0]!, nums[1]!, nums[2]!];
}

function luminance([r, g, b]: [number, number, number]): number {
  const linear = [r, g, b].map((c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

function contrastRatio(a: string, b: string): number {
  const la = luminance(parseRgb(a));
  const lb = luminance(parseRgb(b));
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

describe("한 줄 밑줄 탭 실제 브라우저 계산값 (#6488)", () => {
  it.skipIf(ENGINES.length === 0)(
    "계산된 치수 · 고른 탭 분기 · 580/320 폭 · Tab 초점 대비(밝게/어둡게 3:1+) · 손가락 높이 44+를 지킨다",
    async () => {
      const markup = renderMarkup();
      const css = await compileTokensCss([
        "bg-surface",
        "text-ink",
        "sr-only",
        ...classesOf(markup),
      ]);
      const playwright = await import("playwright");
      const problems: string[] = [];

      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        try {
          for (const scheme of ["light", "dark"] as const) {
            const ctx = await browser.newContext({
              viewport: { width: 720, height: 480 },
              colorScheme: scheme,
              reducedMotion: "reduce",
            });
            try {
              const page = await ctx.newPage();
              const at = `${engine} ${scheme}`;
              const tabKey = engine === "webkit" ? "Alt+Tab" : "Tab";

              await page.setContent(
                pageHtml(
                  css,
                  `<button id="before" type="button">앞</button><div id="frame-580">${markup}</div><div id="frame-320">${markup}</div>`,
                  scheme
                )
              );

              // (1) 계산된 치수 · 고른 탭 1개 · 알약 0개 · 폭 580 1줄
              const measured = await page.evaluate(() => {
                const frame580 = document.getElementById("frame-580")!;
                const links = [...frame580.querySelectorAll<HTMLAnchorElement>("a[data-underline-tab]")];
                const surfaceBg = getComputedStyle(document.body).backgroundColor;
                const rows = links.map((el) => {
                  const cs = getComputedStyle(el);
                  const rect = el.getBoundingClientRect();
                  return {
                    id: el.getAttribute("data-underline-tab"),
                    ariaCurrent: el.getAttribute("aria-current"),
                    height: rect.height,
                    top: rect.top,
                    paddingLeft: cs.paddingLeft,
                    paddingRight: cs.paddingRight,
                    borderBottomWidth: cs.borderBottomWidth,
                    fontWeight: cs.fontWeight,
                    fontSize: cs.fontSize,
                    borderRadius: cs.borderRadius,
                    backgroundColor: cs.backgroundColor,
                  };
                });
                const dot = frame580.querySelector<HTMLElement>("[data-underline-tab-dot]")!;
                const dotRect = dot.getBoundingClientRect();
                const frame320 = document.getElementById("frame-320")!;
                const strip320 = frame320.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                return {
                  surfaceBg,
                  rows,
                  dot: { width: dotRect.width, height: dotRect.height },
                  strip320: {
                    scrollWidth: strip320.scrollWidth,
                    clientWidth: strip320.clientWidth,
                  },
                  docOverflow:
                    document.documentElement.scrollWidth - document.documentElement.clientWidth,
                };
              });

              const currentRows = measured.rows.filter((r) => r.ariaCurrent === "page");
              if (currentRows.length !== 1 || currentRows[0]?.id !== "overview") {
                problems.push(`${at}: 고른 탭이 정확히 하나(overview)가 아니다: ${JSON.stringify(currentRows)}`);
              }

              const firstTop = measured.rows[0]?.top ?? 0;
              for (const row of measured.rows) {
                const selected = row.ariaCurrent === "page";
                if (Math.abs(row.height - 36) > 0.5) problems.push(`${at} ${row.id}: 높이 ${row.height} ≠ 36`);
                if (row.paddingLeft !== "12px" || row.paddingRight !== "12px") {
                  problems.push(`${at} ${row.id}: 좌우 안쪽 ${row.paddingLeft}/${row.paddingRight} ≠ 12px`);
                }
                const wantBorder = selected ? "2px" : "0px";
                const wantWeight = selected ? "600" : "500";
                if (row.borderBottomWidth !== wantBorder) {
                  problems.push(`${at} ${row.id}: 밑줄 ${row.borderBottomWidth} ≠ ${wantBorder}`);
                }
                if (row.fontWeight !== wantWeight) {
                  problems.push(`${at} ${row.id}: 굵기 ${row.fontWeight} ≠ ${wantWeight}`);
                }
                if (row.borderRadius === "9999px" || !isTransparentColor(row.backgroundColor)) {
                  problems.push(`${at} ${row.id}: 알약 꼴 의심 radius=${row.borderRadius} bg=${row.backgroundColor}`);
                }
                if (Math.abs(row.top - firstTop) > 0.5) {
                  problems.push(`${at} ${row.id}: 580 폭에서 줄바꿈 발생 top=${row.top} vs ${firstTop}`);
                }
              }

              if (Math.abs(measured.dot.width - 6) > 0.5 || Math.abs(measured.dot.height - 6) > 0.5) {
                problems.push(`${at}: 점 크기 ${measured.dot.width}×${measured.dot.height} ≠ 6×6`);
              }

              if (!(measured.strip320.scrollWidth > measured.strip320.clientWidth)) {
                problems.push(
                  `${at}: 320 폭에서 탭 줄 스크롤 폭(${measured.strip320.scrollWidth})이 그릇(${measured.strip320.clientWidth})보다 크지 않다`
                );
              }
              if (measured.docOverflow > 0) {
                problems.push(`${at}: 문서 전체 가로 넘침 ${measured.docOverflow}px`);
              }

              // (2) 키보드 Tab으로 탭 6개에 차례로 닿고, 초점 고리 대비 3:1 이상
              await page.locator("#before").focus();
              for (const expectedId of ["overview", "agents", "models", "external", "memory", "personal"]) {
                await page.keyboard.press(tabKey);
                const focusInfo = await page.evaluate(() => {
                  const el = document.activeElement as HTMLElement | null;
                  if (!el) return null;
                  const cs = getComputedStyle(el);
                  return {
                    id: el.getAttribute("data-underline-tab"),
                    outlineWidth: cs.outlineWidth,
                    outlineOffset: cs.outlineOffset,
                    outlineColor: cs.outlineColor,
                    matchesFocusVisible: el.matches(":focus-visible"),
                  };
                });
                if (!focusInfo || focusInfo.id !== expectedId) {
                  problems.push(`${at}: Tab 이동 기대=${expectedId}, 실제=${JSON.stringify(focusInfo)}`);
                  continue;
                }
                if (focusInfo.outlineWidth !== "2px" || focusInfo.outlineOffset !== "-2px") {
                  problems.push(
                    `${at} ${expectedId}: 안쪽 초점 고리 아님 width=${focusInfo.outlineWidth} offset=${focusInfo.outlineOffset}`
                  );
                }
                const ratio = contrastRatio(focusInfo.outlineColor, measured.surfaceBg);
                if (ratio < 3) {
                  problems.push(`${at} ${expectedId}: 초점 고리 대비 ${ratio.toFixed(2)}:1 < 3:1`);
                }
              }
            } finally {
              await ctx.close();
            }
          }

          // (3) 손가락 기기: 누르는 자리 높이 44px 이상
          const touchCtx = await browser.newContext({
            viewport: { width: 390, height: 844 },
            hasTouch: true,
            ...(engine === "chromium" ? { isMobile: true } : {}),
            reducedMotion: "reduce",
          });
          try {
            const page = await touchCtx.newPage();
            await page.setContent(pageHtml(css, `<div id="frame-320">${markup}</div>`, "light"));
            const touchHeights = await page.evaluate(() =>
              [...document.querySelectorAll<HTMLAnchorElement>("a[data-underline-tab]")].map((el) => ({
                id: el.getAttribute("data-underline-tab"),
                height: el.getBoundingClientRect().height,
                coarse: window.matchMedia("(hover: none), (pointer: coarse)").matches,
              }))
            );
            for (const row of touchHeights) {
              if (row.coarse && row.height < 44) {
                problems.push(`${engine} touch ${row.id}: 손가락 높이 ${row.height} < 44`);
              }
            }
          } finally {
            await touchCtx.close();
          }
        } finally {
          await browser.close();
        }
      }

      expect(problems).toEqual([]);
    },
    120_000
  );
});

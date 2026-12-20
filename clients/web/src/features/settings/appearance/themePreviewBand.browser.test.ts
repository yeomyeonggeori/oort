import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { THEMES, type Mode } from "@momo/core/design/themes";
import type { UserTheme } from "@momo/core/design/userTheme";
import { deriveUserThemeMode, userThemeVars } from "@momo/core/design/userThemeDerive";
import { tileVars } from "@momo/core/design/derive";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { PreviewLayer } from "../shell/ThemePreviewCard";

/**
 * 테마 미리보기 사이드바 띠의 실제 브라우저 계산 색 · 겹 수 · 강조색 칩 비침범 실측 (#6491, 시안 4 C2).
 *
 * 출하하는 `tokens.css`(와 `@import`하는 `theme-gallery.css`)를 Tailwind로 컴파일하고, 실제 `PreviewLayer` 마크업에
 * 제품과 같은 변수(`tileVars` · `userThemeVars`)를 CSSOM으로 꽂아 Chromium · WebKit에서 계산된 색과 상자 좌표를 잰다.
 *   · AC1: 밝게 · 어둡게 띠 색을 바꿀 때 견본의 사이드바 자리 색 === 적용한 뒤 실제 사이드바의 띠 색
 *   · AC2: 루트에 띠가 깔려 있어도 기본 테마(띠 없음) 견본의 띠는 0겹(투명) · 내 테마(띠 있음)는 1겹, 띠와 강조색 칩 교집합 0
 *   · AC3: 띠 위 견본 글자 · 아이콘 자리의 계산 색 === 실제 사이드바가 쓰는 `--on-band` · `--on-band-muted` (선택 행 흰 면 내부는 원래 `ink-muted`)
 *
 * `packages/momo-core/src/design/derive.ts`의 `tileVars()`에서 띠 전달(`...band`)을 빼면 AC1 · AC3이 빨개진다.
 */

const hex = (r: number, g: number, b: number) =>
  "#" + [r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("");
const BAND_LIGHT = hex(0x0b, 0x0c, 0x0e);
const BAND_DARK = hex(0x1c, 0x24, 0x40);

const rgbOf = (color: string) => (color.match(/[\d.]+/g) ?? []).map(Number);
const hexChannels = (value: string) => [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16));

const CANDIDATES = [
  "app-shell",
  "theme-preview",
  "theme-preview-layer",
  "theme-preview-sidebar",
  "theme-preview-pane",
  "theme-tile-paint",
  "canvas-gradient",
  "sidebar-drawer",
  "flex",
  "min-w-0",
  "flex-col",
  "gap-1",
  "h-1",
  "h-2",
  "h-4",
  "w-1/2",
  "w-1/4",
  "w-2/3",
  "w-3/4",
  "w-3/5",
  "w-full",
  "size-2",
  "shrink-0",
  "items-center",
  "rounded-full",
  "rounded-md",
  "px-1",
  "p-2",
  "truncate",
  "text-timestamp",
  "font-semibold",
  "bg-ink",
  "bg-surface",
  "bg-ink-muted",
  "bg-icon",
  "bg-pane",
  "bg-signal",
  "bg-agent",
  "bg-line-strong",
  "text-ink",
  "text-icon",
  "text-ink-muted",
  "text-on-signal",
];

describe.skipIf(ENGINES.length === 0)("테마 미리보기 사이드바 띠 — 실제 브라우저 계산 색 (#6491)", () => {
  const customTheme: UserTheme = {
    id: "band-check",
    name: "사이드바 띠 확인",
    base: "dawnsky",
    signal: null,
    overrides: {
      light: { band: BAND_LIGHT.toUpperCase() },
      dark: { band: BAND_DARK.toUpperCase() },
    },
  };

  for (const engine of ENGINES) {
    it(`${engine}: 밝게 · 어둡게 견본 사이드바 띠 · 글자 · 아이콘 색이 실제 사이드바와 같고, 기본(0겹)/내 테마(1겹) · 강조색 칩 겹침 0건이다`, async () => {
      const css = await compileTokensCss(CANDIDATES);
      const playwright = await import("playwright");
      const browser = await playwright[engine].launch();
      try {
        for (const mode of ["light", "dark"] as const satisfies readonly Mode[]) {
          const derived = deriveUserThemeMode(customTheme, mode).derived!;
          const applied = userThemeVars(customTheme)!;
          const customTilePaint = tileVars(derived.tokens, mode, derived.pane);
          const plainTilePaint = tileVars(THEMES.dawnsky[mode], mode);

          const customBareHtml = renderToStaticMarkup(createElement(PreviewLayer, { mode, bare: true }));
          const customEditorHtml = renderToStaticMarkup(createElement(PreviewLayer, { mode, bare: false }));
          const plainBareHtml = renderToStaticMarkup(createElement(PreviewLayer, { mode, bare: true }));

          const page = await browser.newPage({ viewport: { width: 960, height: 640 } });
          await page.emulateMedia({ colorScheme: mode });
          await page.setContent(`<!doctype html>
<html data-theme="${mode}" data-palette="derived">
<head><style>${css}</style></head>
<body>
  <div id="real-shell" class="app-shell">
    <aside id="real-sidebar" class="sidebar-drawer">
      <span id="real-ink" class="text-ink">제목</span>
      <span id="real-icon" class="text-icon">아이콘</span>
    </aside>
  </div>
  <div id="tile-custom" class="theme-preview"><span id="paint-custom" class="theme-tile-paint">${customBareHtml}</span></div>
  <div id="editor-custom" class="theme-preview"><span id="paint-editor" class="theme-tile-paint">${customEditorHtml}</span></div>
  <div id="tile-plain" class="theme-preview"><span id="paint-plain" class="theme-tile-paint">${plainBareHtml}</span></div>
</body>
</html>`);

          const measured = await page.evaluate(
            ({ rootVars, customVars, plainVars }) => {
              const applyVars = (el: HTMLElement, vars: Record<string, string | undefined>) => {
                for (const [k, v] of Object.entries(vars)) if (v !== undefined) el.style.setProperty(k, v);
              };
              applyVars(document.documentElement, rootVars);
              applyVars(document.getElementById("paint-custom")!, customVars);
              applyVars(document.getElementById("paint-editor")!, customVars);
              applyVars(document.getElementById("paint-plain")!, plainVars);

              const readPreview = (rootId: string) => {
                const container = document.getElementById(rootId)!;
                const sidebar = container.querySelector<HTMLElement>(".theme-preview-sidebar")!;
                const pane = container.querySelector<HTMLElement>(".theme-preview-pane")!;
                const inkBar = sidebar.querySelector<HTMLElement>(":scope > .bg-ink")!;
                const iconBars = [...sidebar.querySelectorAll<HTMLElement>(":scope > .bg-icon")];
                const selectedRowMuted = sidebar.querySelector<HTMLElement>(".bg-surface > .bg-ink-muted")!;
                const signalChip = pane.querySelector<HTMLElement>(".bg-signal")!;
                const sRect = sidebar.getBoundingClientRect();
                const cRect = signalChip.getBoundingClientRect();
                const overlapW = Math.max(0, Math.min(sRect.right, cRect.right) - Math.max(sRect.left, cRect.left));
                const overlapH = Math.max(0, Math.min(sRect.bottom, cRect.bottom) - Math.max(sRect.top, cRect.top));
                return {
                  sidebarCount: container.querySelectorAll(".theme-preview-sidebar").length,
                  sidebarBg: getComputedStyle(sidebar).backgroundColor,
                  paneBg: getComputedStyle(pane).backgroundColor,
                  inkBg: getComputedStyle(inkBar).backgroundColor,
                  iconBgs: iconBars.map((el) => getComputedStyle(el).backgroundColor),
                  selectedMutedBg: getComputedStyle(selectedRowMuted).backgroundColor,
                  signalOverlapArea: overlapW * overlapH,
                  sidebarHeight: sRect.height,
                  sidebarWidth: sRect.width,
                  signalWidth: cRect.width,
                  signalHeight: cRect.height,
                };
              };

              const realShell = document.getElementById("real-shell")!;
              return {
                real: {
                  // 넓은 창의 실제 사이드바 띠는 `.app-shell`의 첫 번째 `background-image` 층(`--shell-layer-band`)이다.
                  bandLayer: getComputedStyle(realShell).backgroundImage,
                  inkColor: getComputedStyle(document.getElementById("real-ink")!).color,
                  iconColor: getComputedStyle(document.getElementById("real-icon")!).color,
                },
                customTile: readPreview("tile-custom"),
                customEditor: readPreview("editor-custom"),
                plainTile: readPreview("tile-plain"),
              };
            },
            {
              rootVars: { ...applied.vars, ...(applied.bandByMode[mode] ?? {}) },
              customVars: customTilePaint,
              plainVars: plainTilePaint,
            }
          );

          await page.close();

          const expectedBand = hexChannels(derived.tokens.band!.band);
          const expectedOnBand = hexChannels(derived.tokens.band!["on-band"]);
          const expectedOnBandMuted = hexChannels(derived.tokens.band!["on-band-muted"]);
          const expectedPlainInk = hexChannels(THEMES.dawnsky[mode].color.ink);
          const expectedPlainIcon = hexChannels(THEMES.dawnsky[mode].color.icon);
          const expectedCustomMuted = hexChannels(derived.tokens.color["ink-muted"]);

          // AC1: 실제 사이드바 띠 색(`.app-shell` 첫 번째 층) === 견본(타일 · 편집기 미리보기) 사이드바 자리 색
          const realBandRgb = rgbOf(measured.real.bandLayer.match(/rgb\([^)]+\)/)?.[0] ?? "").slice(0, 3);
          expect(realBandRgb, `${engine} ${mode} real sidebar band`).toEqual(expectedBand);
          expect(rgbOf(measured.customTile.sidebarBg).slice(0, 3), `${engine} ${mode} tile band`).toEqual(realBandRgb);
          expect(rgbOf(measured.customEditor.sidebarBg).slice(0, 3), `${engine} ${mode} editor band`).toEqual(realBandRgb);

          // AC3: 띠 위 견본 글자 · 아이콘 자리 색 === 실제 사이드바 글자 · 아이콘 색(on-band · on-band-muted)
          expect(rgbOf(measured.real.inkColor).slice(0, 3)).toEqual(expectedOnBand);
          expect(rgbOf(measured.real.iconColor).slice(0, 3)).toEqual(expectedOnBandMuted);
          for (const sample of [measured.customTile, measured.customEditor]) {
            expect(rgbOf(sample.inkBg).slice(0, 3)).toEqual(rgbOf(measured.real.inkColor).slice(0, 3));
            for (const iconBg of sample.iconBgs) {
              expect(rgbOf(iconBg).slice(0, 3)).toEqual(rgbOf(measured.real.iconColor).slice(0, 3));
            }
            // 선택 행(흰 면) 안 보조 막대는 띠 글자색으로 덮이지 않고 원래 ink-muted를 지킨다.
            expect(rgbOf(sample.selectedMutedBg).slice(0, 3)).toEqual(expectedCustomMuted);
          }

          // AC2: 기본 테마(띠 없음)는 루트에 띠가 있어도 0겹(투명), 내 테마(띠 있음)는 1겹, 강조색 칩 교집합 0
          const plainAlpha = rgbOf(measured.plainTile.sidebarBg)[3];
          expect(plainAlpha, `${engine} ${mode} plain tile band alpha must be 0`).toBe(0);
          expect(rgbOf(measured.plainTile.inkBg).slice(0, 3)).toEqual(expectedPlainInk);
          for (const iconBg of measured.plainTile.iconBgs) {
            expect(rgbOf(iconBg).slice(0, 3)).toEqual(expectedPlainIcon);
          }
          expect(measured.customTile.sidebarCount).toBe(1);
          expect(measured.customEditor.sidebarCount).toBe(1);
          expect(measured.customTile.paneBg).not.toBe(measured.customTile.sidebarBg);
          for (const sample of [measured.customTile, measured.customEditor, measured.plainTile]) {
            expect(sample.sidebarWidth).toBeGreaterThan(0);
            expect(sample.sidebarHeight).toBeGreaterThan(0);
            expect(sample.signalWidth).toBeGreaterThan(0);
            expect(sample.signalHeight).toBeGreaterThan(0);
            expect(sample.signalOverlapArea).toBe(0);
          }
        }
      } finally {
        await browser.close();
      }
    }, 60_000);
  }
});

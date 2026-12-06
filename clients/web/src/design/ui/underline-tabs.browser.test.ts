import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// 한 줄 밑줄 탭 브라우저 계산값 · 스크롤 흐림 시험 (시안 10 H1, #6488).
//
// 실제 제품 컴포넌트(`UnderlineTabs`)를 esbuild로 번들하고 `tokens.css` 컴파일
// 결과와 함께 설치된 브라우저 엔진(Chromium · WebKit)에 올려 계산된 스타일과
// 상호작용(스크롤 · ResizeObserver · 초기 고른 탭 노출)을 직접 잰다:
//   (1) 높이 36 · 좌우 안쪽 12 · 고른 탭 밑줄 2 / 안 고른 탭 밑줄 0 ·
//       글자 굵기 600 / 500 · 점 6×6 · 알약 꼴 0개.
//   (2) 고른 탭은 정확히 하나(`aria-current="page"`). 분기를 지워 모든 탭이
//       같은 꼴이 되면 계산된 밑줄/굵기 단정이 빨개진다.
//   (3) 폭 580 한국어 그릇: 탭 6개가 1줄 · 줄바꿈 0.
//       폭 320 한국어 그릇: 탭 줄의 `scrollWidth > clientWidth` · `data-scroll-x`
//       선언 있음 · 문서 전체 가로 넘침 0.
//   (4) 가장자리 흐림(`data-fade`):
//       - 좁은 그릇(한국어 320 · 영어 580)에서 처음엔 `data-fade="end"`, 끝까지 밀면 `"start"`.
//       - 넓은 그릇(720)에서는 `data-fade` 속성 없음(흐림 0).
//       - 그릇 폭이 바뀌면(ResizeObserver) `data-fade`가 자동으로 다시 계산됨.
//       - 고른 탭이 줄 끝 칸(`personal`)일 때 처음 그릴 때부터 그 탭이 그릇 안에 들어와 있음.
//   (5) 키보드: Tab으로 탭마다 닿고, 밝게 · 어둡게 각각 초점 고리 대비 3:1 이상.
//   (6) 손가락 기기(`hasTouch: true`): 누르는 자리 높이 44 이상.
// =============================================================================

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "../../..");
const SRC = join(WEB_ROOT, "src");
const CORE_SRC = join(WEB_ROOT, "../../packages/momo-core/src");

function quotedClassTokens(source: string): string[] {
  const tokens: string[] = [];
  for (const match of source.matchAll(/"([^"\n]+)"|'([^'\n]+)'/g)) {
    const chunk = match[1] ?? match[2] ?? "";
    if (chunk.includes("/") || chunk.includes("://") || chunk.includes(".tsx")) continue;
    for (const tok of chunk.split(/\s+/)) {
      if (tok && /^[A-Za-z0-9_:[\]/%.-]+$/.test(tok) && /[a-z]/.test(tok)) tokens.push(tok);
    }
  }
  return tokens;
}

const HARNESS_ENTRY = `
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { User } from "lucide-react";
import { UnderlineTabs, type UnderlineTabItem } from "./underline-tabs";

type TabId = "overview" | "agents" | "models" | "external" | "memory" | "personal";

const KO_ITEMS: readonly UnderlineTabItem<TabId>[] = [
  { id: "overview", to: "/admin", label: "개요" },
  { id: "agents", to: "/admin/agents", label: "에이전트" },
  { id: "models", to: "/admin/models", label: "모델과 키", attention: true, attentionLabel: "확인 필요" },
  { id: "external", to: "/admin/external", label: "외부 연결" },
  { id: "memory", to: "/admin/memory", label: "기억" },
];

const KO_TRAILING: UnderlineTabItem<TabId> = {
  id: "personal",
  to: "/admin/tools",
  label: "내 도구",
  Icon: User,
};

const EN_ITEMS: readonly UnderlineTabItem<TabId>[] = [
  { id: "overview", to: "/admin", label: "Overview" },
  { id: "agents", to: "/admin/agents", label: "Agents" },
  { id: "models", to: "/admin/models", label: "Models and keys", attention: true, attentionLabel: "Needs attention" },
  { id: "external", to: "/admin/external", label: "External connections" },
  { id: "memory", to: "/admin/memory", label: "Memory" },
];

const EN_TRAILING: UnderlineTabItem<TabId> = {
  id: "personal",
  to: "/admin/tools",
  label: "My tools",
  Icon: User,
};

const rootEl = document.getElementById("root")!;
const mode = rootEl.getAttribute("data-mode") ?? "full";

function Specimen() {
  if (mode === "touch") {
    return (
      <MemoryRouter>
        <div id="frame-320">
          <UnderlineTabs
            label="관리 구획"
            items={KO_ITEMS}
            activeId="overview"
            trailing={KO_TRAILING}
            testId="tabs-touch"
          />
        </div>
      </MemoryRouter>
    );
  }
  return (
    <MemoryRouter>
      <button id="before" type="button">앞</button>
      <div id="frame-580">
        <UnderlineTabs
          label="관리 구획"
          items={KO_ITEMS}
          activeId="overview"
          trailing={KO_TRAILING}
          testId="tabs-ko-580"
        />
      </div>
      <div id="frame-320">
        <UnderlineTabs
          label="관리 구획"
          items={KO_ITEMS}
          activeId="overview"
          trailing={KO_TRAILING}
          testId="tabs-ko-320"
        />
      </div>
      <div id="frame-wide">
        <UnderlineTabs
          label="관리 구획"
          items={KO_ITEMS}
          activeId="overview"
          trailing={KO_TRAILING}
          testId="tabs-ko-wide"
        />
      </div>
      <div id="frame-en-580">
        <UnderlineTabs
          label="Admin tabs"
          items={EN_ITEMS}
          activeId="overview"
          trailing={EN_TRAILING}
          testId="tabs-en-580"
        />
      </div>
      <div id="frame-ko-320-end">
        <UnderlineTabs
          label="관리 구획"
          items={KO_ITEMS}
          activeId="personal"
          trailing={KO_TRAILING}
          testId="tabs-ko-320-end"
        />
      </div>
      <div id="frame-en-580-end">
        <UnderlineTabs
          label="Admin tabs"
          items={EN_ITEMS}
          activeId="personal"
          trailing={EN_TRAILING}
          testId="tabs-en-580-end"
        />
      </div>
    </MemoryRouter>
  );
}

createRoot(rootEl).render(<Specimen />);
(window as unknown as { __tabsMounted?: boolean }).__tabsMounted = true;
`;

async function buildHarnessJs(): Promise<string> {
  const esbuild = await import("esbuild");
  const bundled = await esbuild.build({
    absWorkingDir: WEB_ROOT,
    stdin: {
      contents: HARNESS_ENTRY,
      resolveDir: HERE,
      loader: "tsx",
      sourcefile: "underline-tabs.harness.tsx",
    },
    bundle: true,
    write: false,
    outfile: "underline-tabs-harness.js",
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    alias: { "@": SRC, "@momo/core": CORE_SRC },
    define: {
      "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "test", SSR: false }),
      "import.meta.url": JSON.stringify("https://example.test/underline-tabs-harness.js"),
    },
    logLevel: "silent",
  });
  const js = bundled.outputFiles.find((file) => file.path.endsWith(".js"))?.text;
  if (!js) throw new Error("underline-tabs harness bundle produced no JS output");
  return js;
}

function pageHtml(css: string, scheme: "light" | "dark", mode: "full" | "touch"): string {
  return `<!doctype html><html lang="ko" data-theme="${scheme}"><head><meta charset="utf-8"><style>${css}
html, body { margin: 0; padding: 0; }
#frame-580, #frame-en-580, #frame-en-580-end { width: 580px; max-width: 100%; }
#frame-320, #frame-ko-320-end { width: 320px; max-width: 100%; }
#frame-320.wide { width: 720px; }
#frame-wide { width: 720px; max-width: 100%; }
</style></head><body class="bg-surface text-ink"><div id="root" data-mode="${mode}"></div></body></html>`;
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
    "계산된 치수 · 고른 탭 분기 · 580/320 폭 · 가장자리 흐림 · 줄 끝 탭 노출 · Tab 초점 대비 · 손가락 높이 44+를 지킨다",
    async () => {
      const componentSource = readFileSync(join(HERE, "underline-tabs.tsx"), "utf8");
      const [css, js] = await Promise.all([
        compileTokensCss([
          "bg-surface",
          "text-ink",
          "sr-only",
          ...quotedClassTokens(componentSource),
        ]),
        buildHarnessJs(),
      ]);
      const playwright = await import("playwright");
      const problems: string[] = [];

      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        try {
          for (const scheme of ["light", "dark"] as const) {
            const ctx = await browser.newContext({
              viewport: { width: 760, height: 600 },
              colorScheme: scheme,
              reducedMotion: "reduce",
            });
            try {
              const page = await ctx.newPage();
              const pageErrors: string[] = [];
              page.on("pageerror", (err) =>
                pageErrors.push(err instanceof Error ? err.message : String(err))
              );
              const at = `${engine} ${scheme}`;
              const tabKey = engine === "webkit" ? "Alt+Tab" : "Tab";

              await page.setContent(pageHtml(css, scheme, "full"), {
                waitUntil: "domcontentloaded",
              });
              await page.addScriptTag({ content: js });
              await page.waitForFunction(
                () =>
                  Boolean((window as unknown as { __tabsMounted?: boolean }).__tabsMounted) &&
                  document.querySelectorAll("#frame-580 a[data-underline-tab]").length === 6,
                undefined,
                { timeout: 10_000 }
              );
              if (pageErrors.length > 0) {
                problems.push(`${at}: pageerror ${pageErrors.join("; ")}`);
              }
              // 초기 useLayoutEffect + ResizeObserver 1틱이 모두 반영된 상태를 잰다.
              await page.evaluate(
                () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
              );

              // (1) 계산된 치수 · 고른 탭 1개 · 알약 0개 · 폭 580 1줄 · data-scroll-x · data-fade 초기값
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

                const readStrip = (frameId: string) => {
                  const strip = document
                    .getElementById(frameId)!
                    .querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                  const cs = getComputedStyle(strip);
                  const maskImage = cs.maskImage || cs.webkitMaskImage || "";
                  return {
                    hasScrollX: strip.hasAttribute("data-scroll-x"),
                    hasFade: strip.hasAttribute("data-fade"),
                    fade: strip.getAttribute("data-fade"),
                    maskImage,
                    scrollWidth: strip.scrollWidth,
                    clientWidth: strip.clientWidth,
                    scrollLeft: strip.scrollLeft,
                  };
                };

                const readTrailingFit = (frameId: string) => {
                  const frame = document.getElementById(frameId)!;
                  const strip = frame.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                  const tab = frame.querySelector<HTMLElement>('[data-underline-tab="personal"]')!;
                  const stripRect = strip.getBoundingClientRect();
                  const tabRect = tab.getBoundingClientRect();
                  return {
                    fade: strip.getAttribute("data-fade"),
                    scrollLeft: strip.scrollLeft,
                    stripLeft: stripRect.left,
                    stripRight: stripRect.right,
                    tabLeft: tabRect.left,
                    tabRight: tabRect.right,
                  };
                };

                return {
                  surfaceBg,
                  rows,
                  dot: { width: dotRect.width, height: dotRect.height },
                  stripWide: readStrip("frame-wide"),
                  strip320: readStrip("frame-320"),
                  stripEn580: readStrip("frame-en-580"),
                  koEndFit: readTrailingFit("frame-ko-320-end"),
                  enEndFit: readTrailingFit("frame-en-580-end"),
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

              if (!measured.strip320.hasScrollX || !measured.stripEn580.hasScrollX) {
                problems.push(`${at}: 탭 줄에 data-scroll-x 선언이 없다`);
              }
              if (!(measured.strip320.scrollWidth > measured.strip320.clientWidth)) {
                problems.push(
                  `${at}: 320 폭에서 탭 줄 스크롤 폭(${measured.strip320.scrollWidth})이 그릇(${measured.strip320.clientWidth})보다 크지 않다`
                );
              }
              if (!(measured.stripEn580.scrollWidth > measured.stripEn580.clientWidth)) {
                problems.push(
                  `${at}: 영어 580 폭에서 탭 줄 스크롤 폭(${measured.stripEn580.scrollWidth})이 그릇(${measured.stripEn580.clientWidth})보다 크지 않다`
                );
              }
              if (measured.docOverflow > 0) {
                problems.push(`${at}: 문서 전체 가로 넘침 ${measured.docOverflow}px`);
              }

              // (2) 가장자리 흐림(data-fade): 넓은 그릇은 속성 없음, 좁은 그릇은 초기 end
              if (measured.stripWide.hasFade || measured.stripWide.maskImage !== "none") {
                problems.push(
                  `${at}: 넓은 그릇(720)에 흐림이 있다 fade=${measured.stripWide.fade} mask=${measured.stripWide.maskImage}`
                );
              }
              if (measured.strip320.fade !== "end" || !measured.strip320.maskImage.includes("linear-gradient")) {
                problems.push(
                  `${at}: 한국어 320 초기 흐림 기대=end, 실제 fade=${measured.strip320.fade} mask=${measured.strip320.maskImage}`
                );
              }
              if (measured.stripEn580.fade !== "end" || !measured.stripEn580.maskImage.includes("linear-gradient")) {
                problems.push(
                  `${at}: 영어 580 초기 흐림 기대=end, 실제 fade=${measured.stripEn580.fade} mask=${measured.stripEn580.maskImage}`
                );
              }

              // 끝까지 밀면 data-fade="start" (한국어 320 · 영어 580 모두)
              for (const [label, frameId] of [
                ["한국어 320", "frame-320"],
                ["영어 580", "frame-en-580"],
              ] as const) {
                await page.evaluate((id) => {
                  const strip = document
                    .getElementById(id)!
                    .querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                  strip.scrollLeft = strip.scrollWidth;
                  strip.dispatchEvent(new Event("scroll"));
                }, frameId);
                await page.evaluate(
                  () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
                );
                const endFade = await page.evaluate((id) => {
                  const strip = document
                    .getElementById(id)!
                    .querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                  return strip.getAttribute("data-fade");
                }, frameId);
                if (endFade !== "start") {
                  problems.push(`${at} ${label}: 끝까지 민 뒤 흐림 기대=start, 실제=${endFade}`);
                }
              }

              // 그릇 폭이 커지면(ResizeObserver) 흐림 속성이 사라지고, 좁아지면 다시 end가 선다.
              await page.evaluate(() => {
                const frame = document.getElementById("frame-320")!;
                const strip = frame.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                strip.scrollLeft = 0;
                frame.classList.add("wide");
              });
              await page.evaluate(
                () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
              );
              const afterGrow = await page.evaluate(() =>
                document
                  .getElementById("frame-320")!
                  .querySelector<HTMLElement>("[data-underline-tab-strip]")!
                  .hasAttribute("data-fade")
              );
              if (afterGrow) {
                problems.push(`${at}: 그릇을 720으로 넓힌 뒤 data-fade 속성이 남아 있다`);
              }
              await page.evaluate(() => {
                document.getElementById("frame-320")!.classList.remove("wide");
              });
              await page.evaluate(
                () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
              );
              const afterShrink = await page.evaluate(() =>
                document
                  .getElementById("frame-320")!
                  .querySelector<HTMLElement>("[data-underline-tab-strip]")!
                  .getAttribute("data-fade")
              );
              if (afterShrink !== "end") {
                problems.push(`${at}: 그릇을 320으로 다시 줄인 뒤 흐림 기대=end, 실제=${afterShrink}`);
              }

              // (3) 고른 탭이 줄 끝 칸일 때 처음 그릴 때부터 그 탭이 그릇 안에 들어와 있음
              for (const [label, fit] of [
                ["한국어 320 줄 끝 선택", measured.koEndFit],
                ["영어 580 줄 끝 선택", measured.enEndFit],
              ] as const) {
                if (fit.tabLeft < fit.stripLeft - 0.5 || fit.tabRight > fit.stripRight + 0.5) {
                  problems.push(
                    `${at} ${label}: 고른 줄 끝 탭이 그릇 밖에 있다 tab=[${fit.tabLeft.toFixed(1)}, ${fit.tabRight.toFixed(1)}] strip=[${fit.stripLeft.toFixed(1)}, ${fit.stripRight.toFixed(1)}]`
                  );
                }
                if (fit.fade !== "start") {
                  problems.push(`${at} ${label}: 줄 끝 탭이 선택된 초기 상태 흐림 기대=start, 실제=${fit.fade}`);
                }
              }

              // (4) 키보드 Tab으로 탭 6개에 차례로 닿고, 초점 고리 대비 3:1 이상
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

          // (5) 손가락 기기: 누르는 자리 높이 44px 이상
          const touchCtx = await browser.newContext({
            viewport: { width: 390, height: 844 },
            hasTouch: true,
            ...(engine === "chromium" ? { isMobile: true } : {}),
            reducedMotion: "reduce",
          });
          try {
            const page = await touchCtx.newPage();
            await page.setContent(pageHtml(css, "light", "touch"), {
              waitUntil: "domcontentloaded",
            });
            await page.addScriptTag({ content: js });
            await page.waitForFunction(
              () =>
                Boolean((window as unknown as { __tabsMounted?: boolean }).__tabsMounted) &&
                document.querySelectorAll("a[data-underline-tab]").length === 6,
              undefined,
              { timeout: 10_000 }
            );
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

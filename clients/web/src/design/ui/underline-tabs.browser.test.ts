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
//   (4) 가장자리 흐림(`data-fade`) · 넘침 갈매기(H2'' · #6528):
//       - 좁은 그릇(한국어 320 · 영어 580 · 영어 320)에서 처음엔 `data-fade="end"`와 끝 갈매기만
//         보이고(`visibility`/`opacity`/16×16 크기/`pointer-events: auto`), 끝까지 밀면 끝 갈매기는 사라지고 시작 갈매기만 남는다.
//       - 넓은 그릇(720 · 한국어 580)에서는 `data-fade` 속성도 갈매기 요소도 0개다.
//       - 갈매기 사각형(16px)은 마스크의 0% 투명 구획(`maskClearPx=16`) 안에 들어가 뒤로 잘린 글자 조각이 비치지 않는다(#6528 Acceptance 3).
//       - 갈매기를 마우스로 눌러도 밑의 탭으로 이동하지 않는다(#6528 Acceptance 1-가).
//       - 좁은 폭(한국어 320 · 영어 580 · 영어 320 모두) 처음 자리에서 「챙길 것」 점이 끝 흐림(24px) 밖에 서서 옅어지지 않는다(#6528 Acceptance 2).
//       - 갈매기 사각형은 고른 탭 · 초점 탭의 글자 상자(및 챙길 것 점)와 겹치지 않는다.
//       - 그릇 폭이 바뀌면(ResizeObserver) `data-fade`와 갈매기가 함께 다시 계산됨.
//       - 고른 탭이 줄 끝 칸(`personal`)이나 점 있는 탭(`models`)일 때 처음 그릴 때부터
//         그 탭(점 포함)이 흐림·갈매기 밖까지 통째로 보인다.
//   (5) 키보드 · 초점 노출(B1) · 마우스 첫 클릭(B2) · 고른 탭 다시 누르기(#6528) · 세로 휠(M2):
//       - Tab으로 탭마다 닿고(갈매기는 Tab 정지점 아님), 밝게 · 어둡게 각각 초점 고리 대비 3:1 이상.
//       - 한국어 320 · 영어 320에서 실제 Tab(및 Shift+Tab)으로 옮겨 갈 때마다 초점 받은 탭의
//         보이는 폭 = 탭 폭이고 흐림 띠·갈매기와 겹치지 않는다(양 끝 탭은 그쪽 흐림·갈매기 꺼짐).
//       - 좁은 폭에서 갈매기 바깥 흐림 밑에 걸친 탭을 마우스로 한 번 눌러 `aria-current`가 그 탭으로 바뀐다(B2).
//       - 사용자가 줄을 밀어 이미 고른 탭이 흐림 밑에 들어간 뒤 그 탭을 다시 누르면 통째로 보이게 민다(#6528 Acceptance 4).
//       - 넘친 줄에서는 세로 휠로 가로 이동하고, 넘치지 않는 줄에서는 가로채지 않는다.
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
import { useState } from "react";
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

function InteractiveTabs({
  label,
  items,
  trailing,
  testId,
}: {
  label: string;
  items: readonly UnderlineTabItem<TabId>[];
  trailing: UnderlineTabItem<TabId>;
  testId: string;
}) {
  const [activeId, setActiveId] = useState<TabId>("overview");
  return (
    <UnderlineTabs
      label={label}
      items={items}
      activeId={activeId}
      trailing={trailing}
      onSelect={(id, event) => {
        event.preventDefault();
        setActiveId(id);
      }}
      testId={testId}
    />
  );
}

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
      <button id="before-ko-320" type="button">앞320</button>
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
      <button id="before-en-320" type="button">Before 320</button>
      <div id="frame-en-320">
        <UnderlineTabs
          label="Admin tabs"
          items={EN_ITEMS}
          activeId="overview"
          trailing={EN_TRAILING}
          testId="tabs-en-320"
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
      <div id="frame-en-320-models">
        <UnderlineTabs
          label="Admin tabs"
          items={EN_ITEMS}
          activeId="models"
          trailing={EN_TRAILING}
          testId="tabs-en-320-models"
        />
      </div>
      <div id="frame-ko-320-click">
        <InteractiveTabs
          label="관리 구획"
          items={KO_ITEMS}
          trailing={KO_TRAILING}
          testId="tabs-ko-320-click"
        />
      </div>
      <div id="frame-en-320-click">
        <InteractiveTabs
          label="Admin tabs"
          items={EN_ITEMS}
          trailing={EN_TRAILING}
          testId="tabs-en-320-click"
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

// 점을 끝 흐림 띠에 놓으려고 그릇 폭을 줄일 때 쓰는 4px 간격 폭 사다리 — 런타임에 .style 을 쓰지 않고 클래스만 바꾼다.
const FRAME_WIDTH_LADDER_CSS = Array.from({ length: 131 }, (_, i) => 200 + i * 4)
  .map((n) => `#frame-en-320.fw-${n} { width: ${n}px; }`)
  .join("\n");

function pageHtml(css: string, scheme: "light" | "dark", mode: "full" | "touch"): string {
  return `<!doctype html><html lang="ko" data-theme="${scheme}"><head><meta charset="utf-8"><style>${css}
html, body { margin: 0; padding: 0; }
#frame-580, #frame-en-580, #frame-en-580-end { width: 580px; max-width: 100%; }
#frame-320, #frame-en-320, #frame-ko-320-end, #frame-en-320-models, #frame-ko-320-click, #frame-en-320-click { width: 320px; max-width: 100%; }
#frame-320.wide { width: 720px; }
#frame-wide { width: 720px; max-width: 100%; }
${FRAME_WIDTH_LADDER_CSS}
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

interface RectBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

interface ChevronSnapshot {
  side: string | null;
  ariaHidden: string | null;
  visibility: string;
  display: string;
  opacity: number;
  pointerEvents: string;
  rect: RectBox;
  svgWidth: number;
  svgHeight: number;
}

function rectsOverlap(a: RectBox, b: RectBox): boolean {
  return (
    Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 &&
    Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5
  );
}

function checkChevronVisible(
  problems: string[],
  ctxLabel: string,
  chevron: ChevronSnapshot | undefined,
  expectedSide: "start" | "end"
): void {
  if (!chevron) {
    problems.push(`${ctxLabel}: 넘침 갈매기(${expectedSide}) 요소가 없다`);
    return;
  }
  if (chevron.ariaHidden !== "true") {
    problems.push(`${ctxLabel}: 갈매기(${expectedSide}) aria-hidden=${chevron.ariaHidden} ≠ true`);
  }
  if (chevron.pointerEvents !== "auto") {
    problems.push(`${ctxLabel}: 갈매기(${expectedSide}) pointer-events=${chevron.pointerEvents} ≠ auto`);
  }
  if (chevron.rect.width < 15.5 || chevron.rect.width > 16.5) {
    problems.push(`${ctxLabel}: 갈매기(${expectedSide}) 폭 ${chevron.rect.width} ≠ 16`);
  }
  if (chevron.visibility !== "visible" || chevron.display === "none" || chevron.opacity < 0.99) {
    problems.push(
      `${ctxLabel}: 갈매기(${expectedSide})가 보이지 않는다 visibility=${chevron.visibility} display=${chevron.display} opacity=${chevron.opacity}`
    );
  }
  if (chevron.svgWidth < 15.5 || chevron.svgWidth > 16.5 || chevron.svgHeight < 15.5 || chevron.svgHeight > 16.5) {
    problems.push(
      `${ctxLabel}: 갈매기(${expectedSide}) 아이콘 크기 ${chevron.svgWidth}×${chevron.svgHeight} ≠ 16×16`
    );
  }
}

// 시험이 정하는 기대 흐림 폭: 끝 흐림 띠(기본 24px, 점 여유 1px)에 점이 걸리면 16px, 아니면 24px.
// 제품이 쓴 `data-fade-tight`를 읽지 않고 점의 실제 위치만으로 계산한다(#6582 M2).
function expectedEndFadePx_(stripRight: number, dotLeft: number | null, dotRight: number | null): number {
  if (dotLeft === null || dotRight === null) return 24;
  return dotRight > stripRight - 24 - 1 && dotLeft < stripRight - 16 ? 16 : 24;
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

                const readBox = (el: Element | null) => {
                  if (!el) return null;
                  const r = el.getBoundingClientRect();
                  return {
                    left: r.left,
                    right: r.right,
                    top: r.top,
                    bottom: r.bottom,
                    width: r.width,
                    height: r.height,
                  };
                };

                const readChevrons = (frame: Element) =>
                  [...frame.querySelectorAll<HTMLElement>("[data-underline-tab-overflow]")].map((el) => {
                    const cs = getComputedStyle(el);
                    const r = el.getBoundingClientRect();
                    const svg = el.querySelector("svg");
                    const sr = svg?.getBoundingClientRect();
                    return {
                      side: el.getAttribute("data-underline-tab-overflow"),
                      ariaHidden: el.getAttribute("aria-hidden"),
                      visibility: cs.visibility,
                      display: cs.display,
                      opacity: Number.parseFloat(cs.opacity),
                      pointerEvents: cs.pointerEvents,
                      rect: {
                        left: r.left,
                        right: r.right,
                        top: r.top,
                        bottom: r.bottom,
                        width: r.width,
                        height: r.height,
                      },
                      svgWidth: sr?.width ?? 0,
                      svgHeight: sr?.height ?? 0,
                    };
                  });

                const parseMaskStops = (maskImage: string) => {
                  const beforeCalc = maskImage.split("calc(")[0] ?? maskImage;
                  const stops = [...beforeCalc.matchAll(/(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));
                  return {
                    maskClearPx: stops.length >= 2 ? stops[0]! : 0,
                    maskFadePx: stops.length >= 2 ? stops[1]! : (stops[0] ?? 0),
                  };
                };

                const readStrip = (frameId: string) => {
                  const frame = document.getElementById(frameId)!;
                  const strip = frame.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                  const cs = getComputedStyle(strip);
                  const maskImage = cs.maskImage || cs.webkitMaskImage || "";
                  const { maskClearPx, maskFadePx } = parseMaskStops(maskImage);
                  const scrollPaddingLeft = Number.parseFloat(cs.scrollPaddingLeft) || 0;
                  const stripRect = strip.getBoundingClientRect();

                  const dotEl = strip.querySelector<HTMLElement>("[data-underline-tab-dot]");
                  const dotRect = dotEl?.getBoundingClientRect() ?? null;
                  const activeEl = strip.querySelector<HTMLElement>('[aria-current="page"]');
                  const activeRect = activeEl?.getBoundingClientRect() ?? null;
                  const activeLabelRect = readBox(
                    activeEl?.querySelector("[data-underline-tab-label]") ?? null
                  );

                  return {
                    hasScrollX: strip.hasAttribute("data-scroll-x"),
                    hasFade: strip.hasAttribute("data-fade"),
                    fade: strip.getAttribute("data-fade"),
                    fadeTight: strip.getAttribute("data-fade-tight"),
                    maskImage,
                    maskClearPx,
                    maskFadePx,
                    scrollPaddingLeft,
                    scrollWidth: strip.scrollWidth,
                    clientWidth: strip.clientWidth,
                    scrollLeft: strip.scrollLeft,
                    stripLeft: stripRect.left,
                    stripRight: stripRect.right,
                    chevrons: readChevrons(frame),
                    dotLeft: dotRect?.left ?? null,
                    dotRight: dotRect?.right ?? null,
                    activeLeft: activeRect?.left ?? null,
                    activeRight: activeRect?.right ?? null,
                    activeLabelRect,
                  };
                };

                const readActiveFit = (frameId: string, tabId: string) => {
                  const frame = document.getElementById(frameId)!;
                  const strip = frame.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                  const tab = frame.querySelector<HTMLElement>(`[data-underline-tab="${tabId}"]`)!;
                  const cs = getComputedStyle(strip);
                  const maskImage = cs.maskImage || cs.webkitMaskImage || "";
                  const { maskClearPx, maskFadePx } = parseMaskStops(maskImage);
                  const stripRect = strip.getBoundingClientRect();
                  const tabRect = tab.getBoundingClientRect();
                  const dotEl = tab.querySelector<HTMLElement>("[data-underline-tab-dot]");
                  const dotRect = dotEl?.getBoundingClientRect() ?? null;
                  return {
                    fade: strip.getAttribute("data-fade"),
                    maskClearPx,
                    maskFadePx,
                    scrollLeft: strip.scrollLeft,
                    stripLeft: stripRect.left,
                    stripRight: stripRect.right,
                    tabLeft: tabRect.left,
                    tabRight: tabRect.right,
                    labelRect: readBox(tab.querySelector("[data-underline-tab-label]")),
                    dotBox: readBox(dotEl),
                    dotLeft: dotRect?.left ?? null,
                    dotRight: dotRect?.right ?? null,
                    chevrons: readChevrons(frame),
                  };
                };

                return {
                  surfaceBg,
                  rows,
                  dot: { width: dotRect.width, height: dotRect.height },
                  stripKo580: readStrip("frame-580"),
                  stripWide: readStrip("frame-wide"),
                  strip320: readStrip("frame-320"),
                  stripEn580: readStrip("frame-en-580"),
                  stripEn320: readStrip("frame-en-320"),
                  koEndFit: readActiveFit("frame-ko-320-end", "personal"),
                  enEndFit: readActiveFit("frame-en-580-end", "personal"),
                  enModelsFit: readActiveFit("frame-en-320-models", "models"),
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

              // (2) 가장자리 흐림(data-fade) · 넘침 갈매기(H2'') · 그려진 내용 DOM 겹침:
              // 넘치지 않는 폭(720 · 한국어 580)은 흐림도 갈매기도 0개.
              for (const [label, stripInfo] of [
                ["넓은 그릇(720)", measured.stripWide],
                ["한국어 580", measured.stripKo580],
              ] as const) {
                if (stripInfo.hasFade || stripInfo.maskImage !== "none") {
                  problems.push(
                    `${at} ${label}: 넘치지 않는데 흐림이 있다 fade=${stripInfo.fade} mask=${stripInfo.maskImage}`
                  );
                }
                if (stripInfo.chevrons.length !== 0) {
                  problems.push(
                    `${at} ${label}: 넘치지 않는데 갈매기 요소가 ${stripInfo.chevrons.length}개 있다`
                  );
                }
              }
              for (const [label, stripInfo] of [
                ["한국어 320", measured.strip320],
                ["영어 580", measured.stripEn580],
                ["영어 320", measured.stripEn320],
              ] as const) {
                if (!stripInfo.hasScrollX) {
                  problems.push(`${at} ${label}: data-scroll-x 선언이 없다`);
                }
                if (!(stripInfo.scrollWidth > stripInfo.clientWidth)) {
                  problems.push(
                    `${at} ${label}: 넘침 기대(scrollWidth=${stripInfo.scrollWidth} > clientWidth=${stripInfo.clientWidth})`
                  );
                }
                if (stripInfo.fade !== "end" || !stripInfo.maskImage.includes("linear-gradient")) {
                  problems.push(
                    `${at} ${label}: 초기 흐림 기대=end, 실제 fade=${stripInfo.fade} mask=${stripInfo.maskImage}`
                  );
                }
                const expectedEndFadePx = expectedEndFadePx_(stripInfo.stripRight, stripInfo.dotLeft, stripInfo.dotRight);
                if (
                  Math.abs(stripInfo.maskClearPx - 16) > 0.5 ||
                  Math.abs(stripInfo.maskFadePx - expectedEndFadePx) > 0.5 ||
                  Math.abs(stripInfo.scrollPaddingLeft - 24) > 0.5
                ) {
                  problems.push(
                    `${at} ${label}: 마스크 정지점(clear=${stripInfo.maskClearPx}, fade=${stripInfo.maskFadePx}, tight=${stripInfo.fadeTight})과 scroll-padding-inline(${stripInfo.scrollPaddingLeft}) 기대(16/${expectedEndFadePx}/24) 불일치`
                  );
                }
                // H2'' (가) · #6528 Acceptance 1-가 · 3: 넘치는 쪽(end)에 갈매기 요소가 보이고
                // 갈매기 사각형 전체가 마스크의 0% 투명 구획([stripRight - maskClearPx, stripRight]) 안에 서서
                // 뒤로 잘린 글자 조각이 비치지 않는다.
                const endChevron = stripInfo.chevrons.find((c) => c.side === "end");
                const startChevron = stripInfo.chevrons.find((c) => c.side === "start");
                checkChevronVisible(problems, `${at} ${label} 초기`, endChevron, "end");
                if (startChevron) {
                  problems.push(`${at} ${label} 초기: 넘치지 않는 시작 쪽에 갈매기가 있다`);
                }
                if (
                  endChevron &&
                  (endChevron.rect.left < stripInfo.stripRight - stripInfo.maskClearPx - 0.5 ||
                    endChevron.rect.right > stripInfo.stripRight + 0.5)
                ) {
                  problems.push(
                    `${at} ${label} 초기: 끝 갈매기([${endChevron.rect.left.toFixed(1)}, ${endChevron.rect.right.toFixed(1)}])가 0% 투명 구획([${(stripInfo.stripRight - stripInfo.maskClearPx).toFixed(1)}, ${stripInfo.stripRight.toFixed(1)}]) 밖으로 벗어났다`
                  );
                }
                // H2'' (다): 갈매기 사각형이 초기 고른 탭의 글자 상자와 겹치지 않는다.
                if (stripInfo.activeLabelRect) {
                  for (const chevron of stripInfo.chevrons) {
                    if (rectsOverlap(chevron.rect, stripInfo.activeLabelRect)) {
                      problems.push(
                        `${at} ${label} 초기: 갈매기(${chevron.side})가 고른 탭 글자 상자와 겹친다`
                      );
                    }
                  }
                }
                // 처음 자리의 고른 탭(overview)은 흐림 띠와 겹치지 않아야 한다.
                if (
                  stripInfo.activeRight !== null &&
                  stripInfo.activeRight > stripInfo.stripRight - stripInfo.maskFadePx + 0.5
                ) {
                  problems.push(
                    `${at} ${label}: 초기 고른 탭이 끝 흐림 띠와 겹친다 activeRight=${stripInfo.activeRight} fadeStart=${stripInfo.stripRight - stripInfo.maskFadePx}`
                  );
                }
              }
              // #6528 Acceptance 2 · #6582 Acceptance 1:
              // 글자 크기 3단계(smaller · default · larger)에서 갈매기 안쪽으로 보이지 않는 넘침 점이 아닌 한
              // 「챙길 것」 점이 끝 흐림 띠와 겹치지 않고, 점이 흐림 띠(16..24px)에 걸리면 data-fade-tight가
              // 흐림을 16px로 한 단계 물린다(글꼴 너비에 기대지 않는 결정적 검증 포함).
              for (const fontSize of ["smaller", "default", "larger"] as const) {
                await page.evaluate((step) => {
                  if (step === "default") document.documentElement.removeAttribute("data-font-size");
                  else document.documentElement.setAttribute("data-font-size", step);
                }, fontSize);
                await page.evaluate(
                  () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
                );
                const scaledStrips = await page.evaluate(() => {
                  const parseStops = (maskImage: string) => {
                    const beforeCalc = maskImage.split("calc(")[0] ?? maskImage;
                    const stops = [...beforeCalc.matchAll(/(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));
                    return {
                      maskClearPx: stops.length >= 2 ? stops[0]! : 0,
                      maskFadePx: stops.length >= 2 ? stops[1]! : (stops[0] ?? 0),
                    };
                  };
                  const readOne = (frameId: string) => {
                    const strip = document
                      .getElementById(frameId)!
                      .querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                    const cs = getComputedStyle(strip);
                    const maskImage = cs.maskImage || cs.webkitMaskImage || "";
                    const { maskClearPx, maskFadePx } = parseStops(maskImage);
                    const stripRect = strip.getBoundingClientRect();
                    const dotRect =
                      strip.querySelector<HTMLElement>("[data-underline-tab-dot]")?.getBoundingClientRect() ??
                      null;
                    return {
                      fade: strip.getAttribute("data-fade"),
                      fadeTight: strip.getAttribute("data-fade-tight"),
                      maskClearPx,
                      maskFadePx,
                      stripRight: stripRect.right,
                      dotLeft: dotRect?.left ?? null,
                      dotRight: dotRect?.right ?? null,
                    };
                  };
                  return [
                    ["한국어 320", readOne("frame-320")],
                    ["영어 580", readOne("frame-en-580")],
                    ["영어 320", readOne("frame-en-320")],
                  ] as const;
                });
                for (const [label, info] of scaledStrips) {
                  const wantFadePx = expectedEndFadePx_(info.stripRight, info.dotLeft, info.dotRight);
                  if (Math.abs(info.maskClearPx - 16) > 0.5 || Math.abs(info.maskFadePx - wantFadePx) > 0.5) {
                    problems.push(
                      `${at} font=${fontSize} ${label}: 마스크 정지점 불일치 clear=${info.maskClearPx} fade=${info.maskFadePx} tight=${info.fadeTight}`
                    );
                  }
                  if (
                    info.dotRight !== null &&
                    info.dotRight <= info.stripRight - info.maskClearPx + 0.5 &&
                    info.dotRight > info.stripRight - info.maskFadePx + 0.5
                  ) {
                    problems.push(
                      `${at} font=${fontSize} ${label}: 챙길 것 점이 끝 흐림 띠 안에 있다 dotRight=${info.dotRight.toFixed(1)} fadeStart=${(info.stripRight - info.maskFadePx).toFixed(1)} tight=${info.fadeTight}`
                    );
                  }
                }
              }
              await page.evaluate(() => {
                document.documentElement.removeAttribute("data-font-size");
              });
              await page.evaluate(
                () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
              );

              // 결정적 구조 검증(#6582 Acceptance 1): 글꼴 너비와 무관하게 「챙길 것」 점을 끝 흐림 띠
              // 한가운데(stripRight - 20)에 놓았을 때 data-fade-tight가 흐림을 16px로 물리고,
              // 흐림 밖으로 빼면 다시 24px로 돌아온다.
              {
                const placed = await page.evaluate(() => {
                  const strip = document
                    .getElementById("frame-en-320")!
                    .querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                  const dot = strip.querySelector<HTMLElement>("[data-underline-tab-dot]")!;
                  const sr = strip.getBoundingClientRect();
                  const dr = dot.getBoundingClientRect();
                  const dotEndContent = strip.scrollLeft + (dr.right - sr.left);
                  const max = Math.max(0, strip.scrollWidth - strip.clientWidth);
                  // 스크롤은 점을 오른쪽으로 보낼 수 없으므로 그릇 폭을 줄여 점 오른쪽을 stripRight-20에 놓는다.
                  const targetScroll = Math.max(0, Math.min(max, Math.round(dotEndContent - (sr.width - 20))));
                  const frame = document.getElementById("frame-en-320")!;
                  if (targetScroll === 0) frame.classList.add(`fw-${Math.min(720, Math.max(200, Math.round((dotEndContent + 20) / 4) * 4))}`);
                  strip.scrollLeft = targetScroll;
                  strip.dispatchEvent(new Event("scroll"));
                  return { targetScroll, max };
                });
                await page.evaluate(
                  () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
                );
                const tightSnap = await page.evaluate(() => {
                  const strip = document
                    .getElementById("frame-en-320")!
                    .querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                  const dot = strip.querySelector<HTMLElement>("[data-underline-tab-dot]")!;
                  const cs = getComputedStyle(strip);
                  const maskImage = cs.maskImage || cs.webkitMaskImage || "";
                  const beforeCalc = maskImage.split("calc(")[0] ?? maskImage;
                  const stops = [...beforeCalc.matchAll(/(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));
                  const calcParts = maskImage.split("calc(").slice(1);
                  const endFadeFromCalc = Number(calcParts[0]?.match(/(\d+(?:\.\d+)?)px/)?.[1] ?? 0);
                  const endClearFromCalc = Number(calcParts[1]?.match(/(\d+(?:\.\d+)?)px/)?.[1] ?? 0);
                  const isBoth = strip.getAttribute("data-fade") === "both";
                  const maskClearPx = isBoth ? endClearFromCalc : (stops[0] ?? 0);
                  const maskEndFadePx = isBoth ? endFadeFromCalc : (stops[1] ?? stops[0] ?? 0);
                  const sr = strip.getBoundingClientRect();
                  const dr = dot.getBoundingClientRect();
                  return {
                    fade: strip.getAttribute("data-fade"),
                    fadeTight: strip.getAttribute("data-fade-tight"),
                    maskClearPx,
                    maskEndFadePx,
                    dotRight: dr.right,
                    stripRight: sr.right,
                  };
                });
                // 먼저 점이 끝 흐림 띠(stripRight-24..stripRight-16)에 실제로 놓였는지 단정한다.
                // 못 놓았으면 건너뛰지 않고 실패로 기록한다(#6582 M1).
                const dotInBand =
                  tightSnap.dotRight >= tightSnap.stripRight - 24 &&
                  tightSnap.dotRight <= tightSnap.stripRight - 16;
                if (!dotInBand) {
                  problems.push(
                    `${at} 결정적 점 놓기 실패: 점 오른쪽이 끝 흐림 띠에 놓이지 않았다 ${JSON.stringify({ placed, tightSnap })}`
                  );
                } else if (
                  (tightSnap.fadeTight !== "end" && tightSnap.fadeTight !== "both") ||
                  Math.abs(tightSnap.maskClearPx - 16) > 0.5 ||
                  Math.abs(tightSnap.maskEndFadePx - 16) > 0.5 ||
                  tightSnap.dotRight > tightSnap.stripRight - tightSnap.maskEndFadePx + 0.5
                ) {
                  problems.push(
                    `${at} 결정적 점 흐림 물림 실패: ${JSON.stringify(tightSnap)}`
                  );
                }
                await page.evaluate(() => {
                  const strip = document
                    .getElementById("frame-en-320")!
                    .querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                  const frameEl = document.getElementById("frame-en-320")!;
                  for (const c of [...frameEl.classList]) if (c.startsWith("fw-")) frameEl.classList.remove(c);
                  strip.scrollLeft = 0;
                  strip.dispatchEvent(new Event("scroll"));
                });
                await page.evaluate(
                  () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
                );
              }

              // 끝까지 밀면 data-fade="start", 끝 갈매기는 사라지고 시작 갈매기가 보인다 (한국어 320 · 영어 580 · 영어 320 모두)
              for (const [label, frameId] of [
                ["한국어 320", "frame-320"],
                ["영어 580", "frame-en-580"],
                ["영어 320", "frame-en-320"],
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
                const endState = await page.evaluate((id) => {
                  const frame = document.getElementById(id)!;
                  const strip = frame.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                  const chevrons = [
                    ...frame.querySelectorAll<HTMLElement>("[data-underline-tab-overflow]"),
                  ].map((el) => {
                    const cs = getComputedStyle(el);
                    const r = el.getBoundingClientRect();
                    const sr = el.querySelector("svg")?.getBoundingClientRect();
                    return {
                      side: el.getAttribute("data-underline-tab-overflow"),
                      ariaHidden: el.getAttribute("aria-hidden"),
                      visibility: cs.visibility,
                      display: cs.display,
                      opacity: Number.parseFloat(cs.opacity),
                      pointerEvents: cs.pointerEvents,
                      rect: {
                        left: r.left,
                        right: r.right,
                        top: r.top,
                        bottom: r.bottom,
                        width: r.width,
                        height: r.height,
                      },
                      svgWidth: sr?.width ?? 0,
                      svgHeight: sr?.height ?? 0,
                    };
                  });
                  const cs = getComputedStyle(strip);
                  const maskImage = cs.maskImage || cs.webkitMaskImage || "";
                  const beforeCalc = maskImage.split("calc(")[0] ?? maskImage;
                  const stops = [...beforeCalc.matchAll(/(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));
                  const maskClearPx = stops.length >= 2 ? stops[0]! : 0;
                  const stripRect = strip.getBoundingClientRect();
                  return {
                    fade: strip.getAttribute("data-fade"),
                    maskClearPx,
                    stripLeft: stripRect.left,
                    chevrons,
                  };
                }, frameId);
                if (endState.fade !== "start") {
                  problems.push(`${at} ${label}: 끝까지 민 뒤 흐림 기대=start, 실제=${endState.fade}`);
                }
                if (endState.chevrons.some((c) => c.side === "end")) {
                  problems.push(`${at} ${label}: 끝까지 민 뒤 끝 갈매기가 사라지지 않았다`);
                }
                const startEndChevron = endState.chevrons.find((c) => c.side === "start");
                checkChevronVisible(
                  problems,
                  `${at} ${label} 끝 자리`,
                  startEndChevron,
                  "start"
                );
                if (
                  startEndChevron &&
                  (startEndChevron.rect.left < endState.stripLeft - 0.5 ||
                    startEndChevron.rect.right > endState.stripLeft + endState.maskClearPx + 0.5)
                ) {
                  problems.push(
                    `${at} ${label} 끝 자리: 시작 갈매기가 0% 투명 구획([${endState.stripLeft.toFixed(1)}, ${(endState.stripLeft + endState.maskClearPx).toFixed(1)}]) 밖으로 벗어났다`
                  );
                }
              }

              // 그릇 폭이 커지면(ResizeObserver) 흐림 속성과 갈매기가 모두 사라지고, 좁아지면 다시 end가 선다.
              await page.evaluate(() => {
                const frame = document.getElementById("frame-320")!;
                const strip = frame.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                strip.scrollLeft = 0;
                frame.classList.add("wide");
              });
              await page.evaluate(
                () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
              );
              const afterGrow = await page.evaluate(() => {
                const frame = document.getElementById("frame-320")!;
                const strip = frame.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                return {
                  hasFade: strip.hasAttribute("data-fade"),
                  chevronCount: frame.querySelectorAll("[data-underline-tab-overflow]").length,
                };
              });
              if (afterGrow.hasFade || afterGrow.chevronCount !== 0) {
                problems.push(
                  `${at}: 그릇을 720으로 넓힌 뒤 흐림/갈매기가 남아 있다 ${JSON.stringify(afterGrow)}`
                );
              }
              await page.evaluate(() => {
                document.getElementById("frame-320")!.classList.remove("wide");
              });
              await page.evaluate(
                () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
              );
              const afterShrink = await page.evaluate(() => {
                const frame = document.getElementById("frame-320")!;
                const strip = frame.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                return {
                  fade: strip.getAttribute("data-fade"),
                  endChevronCount: frame.querySelectorAll('[data-underline-tab-overflow="end"]').length,
                };
              });
              if (afterShrink.fade !== "end" || afterShrink.endChevronCount !== 1) {
                problems.push(
                  `${at}: 그릇을 320으로 다시 줄인 뒤 흐림/갈매기 기대=end/1, 실제=${JSON.stringify(afterShrink)}`
                );
              }

              // (3) 고른 탭이 줄 끝 칸이거나 점이 붙은 탭일 때 처음 그릴 때부터 흐림·갈매기 밖까지 통째로 보임
              for (const [label, fit] of [
                ["한국어 320 줄 끝 선택", measured.koEndFit],
                ["영어 580 줄 끝 선택", measured.enEndFit],
              ] as const) {
                if (fit.tabLeft < fit.stripLeft + fit.maskFadePx - 0.5 || fit.tabRight > fit.stripRight + 0.5) {
                  problems.push(
                    `${at} ${label}: 고른 줄 끝 탭이 흐림 안이거나 그릇 밖이다 tab=[${fit.tabLeft.toFixed(1)}, ${fit.tabRight.toFixed(1)}] strip=[${fit.stripLeft.toFixed(1)}, ${fit.stripRight.toFixed(1)}] fade=${fit.maskFadePx}`
                  );
                }
                if (fit.fade !== "start") {
                  problems.push(`${at} ${label}: 줄 끝 탭이 선택된 초기 상태 흐림 기대=start, 실제=${fit.fade}`);
                }
                if (fit.chevrons.some((c) => c.side === "end")) {
                  problems.push(`${at} ${label}: 줄 끝 탭이 선택됐는데 끝 갈매기가 남아 있다`);
                }
                if (fit.labelRect) {
                  for (const chevron of fit.chevrons) {
                    if (rectsOverlap(chevron.rect, fit.labelRect)) {
                      problems.push(`${at} ${label}: 갈매기(${chevron.side})가 고른 탭 글자 상자와 겹친다`);
                    }
                  }
                }
              }
              // 영어 320에서 점이 있는 「Models and keys」가 고른 탭일 때 탭과 점 모두 양쪽 흐림·갈매기 밖이어야 한다.
              {
                const fit = measured.enModelsFit;
                const startLimit =
                  fit.fade === "start" || fit.fade === "both" ? fit.stripLeft + fit.maskFadePx : fit.stripLeft;
                const endLimit =
                  fit.fade === "end" || fit.fade === "both" ? fit.stripRight - fit.maskFadePx : fit.stripRight;
                if (fit.tabLeft < startLimit - 0.5 || fit.tabRight > endLimit + 0.5) {
                  problems.push(
                    `${at} 영어 320 점 탭 선택: 고른 탭이 흐림 띠와 겹친다 tab=[${fit.tabLeft.toFixed(1)}, ${fit.tabRight.toFixed(1)}] clear=[${startLimit.toFixed(1)}, ${endLimit.toFixed(1)}] fade=${fit.fade}`
                  );
                }
                if (
                  fit.dotLeft === null ||
                  fit.dotRight === null ||
                  fit.dotLeft < startLimit - 0.5 ||
                  fit.dotRight > endLimit + 0.5
                ) {
                  problems.push(
                    `${at} 영어 320 점 탭 선택: 챙길 것 점이 흐림 띠와 겹친다 dot=[${fit.dotLeft}, ${fit.dotRight}] clear=[${startLimit.toFixed(1)}, ${endLimit.toFixed(1)}]`
                  );
                }
                for (const chevron of fit.chevrons) {
                  if (fit.labelRect && rectsOverlap(chevron.rect, fit.labelRect)) {
                    problems.push(`${at} 영어 320 점 탭 선택: 갈매기(${chevron.side})가 고른 탭 글자 상자와 겹친다`);
                  }
                  if (fit.dotBox && rectsOverlap(chevron.rect, fit.dotBox)) {
                    problems.push(`${at} 영어 320 점 탭 선택: 갈매기(${chevron.side})가 챙길 것 점과 겹친다`);
                  }
                }
              }

              // (3b) 세로 휠로 넘친 탭 줄은 가로로 밀고, 넘치지 않는 줄은 가로채지 않는다 (M2)
              const wheelCheck = await page.evaluate(() => {
                const narrowStrip = document
                  .getElementById("frame-en-320")!
                  .querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                narrowStrip.scrollLeft = 0;
                const narrowEvt = new WheelEvent("wheel", {
                  bubbles: true,
                  cancelable: true,
                  deltaY: 60,
                });
                narrowStrip.dispatchEvent(narrowEvt);

                const wideStrip = document
                  .getElementById("frame-wide")!
                  .querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                const wideEvt = new WheelEvent("wheel", {
                  bubbles: true,
                  cancelable: true,
                  deltaY: 60,
                });
                wideStrip.dispatchEvent(wideEvt);

                return {
                  narrowPrevented: narrowEvt.defaultPrevented,
                  narrowScrollLeft: narrowStrip.scrollLeft,
                  widePrevented: wideEvt.defaultPrevented,
                  wideScrollLeft: wideStrip.scrollLeft,
                };
              });
              if (!wheelCheck.narrowPrevented || wheelCheck.narrowScrollLeft <= 0) {
                problems.push(
                  `${at}: 좁은 탭 줄 세로 휠이 가로 이동하지 않았다 ${JSON.stringify(wheelCheck)}`
                );
              }
              if (wheelCheck.widePrevented || wheelCheck.wideScrollLeft !== 0) {
                problems.push(
                  `${at}: 넘치지 않는 넓은 탭 줄이 세로 휠을 가로챘다 ${JSON.stringify(wheelCheck)}`
                );
              }

              // (3c) #6582 Acceptance 2: 갈매기 자리 위에서 시작한 세로 · 가로 휠이 탭 줄을 움직인다.
              {
                await page.evaluate(() => {
                  const frame = document.getElementById("frame-en-320-click")!;
                  frame.scrollIntoView({ block: "center" });
                  const strip = frame.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                  strip.scrollLeft = 0;
                  strip.dispatchEvent(new Event("scroll"));
                });
                await page.evaluate(
                  () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
                );
                const endChevPos = await page.evaluate(() => {
                  const el = document
                    .getElementById("frame-en-320-click")!
                    .querySelector<HTMLElement>('[data-underline-tab-overflow="end"]');
                  if (!el) return null;
                  const r = el.getBoundingClientRect();
                  return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
                });
                if (!endChevPos) {
                  problems.push(`${at}: 갈매기 휠 시험에서 끝 갈매기를 찾지 못했다`);
                } else {
                  await page.mouse.move(endChevPos.cx, endChevPos.cy);
                  await page.mouse.wheel(0, 60);
                  await page.evaluate(
                    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
                  );
                  const afterVertWheel = await page.evaluate(() => {
                    const frame = document.getElementById("frame-en-320-click")!;
                    const strip = frame.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                    const startEl = frame.querySelector<HTMLElement>('[data-underline-tab-overflow="start"]');
                    const r = startEl?.getBoundingClientRect() ?? null;
                    return {
                      scrollLeft: strip.scrollLeft,
                      startPos: r ? { cx: r.left + r.width / 2, cy: r.top + r.height / 2 } : null,
                    };
                  });
                  if (afterVertWheel.scrollLeft <= 0) {
                    problems.push(
                      `${at}: 끝 갈매기 위 세로 휠이 탭 줄을 움직이지 않았다 scrollLeft=${afterVertWheel.scrollLeft}`
                    );
                  } else if (afterVertWheel.startPos) {
                    await page.mouse.move(afterVertWheel.startPos.cx, afterVertWheel.startPos.cy);
                    await page.mouse.wheel(-40, 0);
                    await page.evaluate(
                      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
                    );
                    const afterHorizWheel = await page.evaluate(() => {
                      const strip = document
                        .getElementById("frame-en-320-click")!
                        .querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                      return strip.scrollLeft;
                    });
                    if (afterHorizWheel >= afterVertWheel.scrollLeft) {
                      problems.push(
                        `${at}: 시작 갈매기 위 가로 휠이 탭 줄을 되돌리지 않았다 before=${afterVertWheel.scrollLeft} after=${afterHorizWheel}`
                      );
                    }
                  }
                }
              }

              // (4) 키보드 Tab으로 탭 6개에 차례로 닿고, 초점 고리 대비 3:1 이상
              await page.locator("#before").focus();
              for (const expectedId of ["overview", "agents", "models", "external", "memory", "personal"]) {
                await page.keyboard.press(tabKey);
                const focusInfo = await page.evaluate(() => {
                  const el = document.activeElement as HTMLElement | null;
                  if (!el) return null;
                  // 고리는 탭 상자가 아니라 안쪽 둥근 자리(`::before`)에 선다(#8127). 상자에 두 번째 고리가 남지 않는지도 본다.
                  const cs = getComputedStyle(el, "::before");
                  return {
                    id: el.getAttribute("data-underline-tab"),
                    ringDrawn: cs.content !== "none" && cs.outlineStyle === "solid",
                    boxOutline: getComputedStyle(el).outlineStyle,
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
                if (!focusInfo.ringDrawn || focusInfo.boxOutline !== "none") {
                  problems.push(`${at} ${expectedId}: 초점 고리 하나가 아님 안쪽=${focusInfo.ringDrawn} 상자=${focusInfo.boxOutline}`);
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

              // (4b) B1: 한국어 320 · 영어 320에서 실제 Tab(및 Shift+Tab)으로 탭마다 옮겨 가며
              // 초점 받은 탭의 보이는 폭 = 탭 폭이고 흐림 띠와 겹치지 않음(양 끝 탭은 그쪽 흐림 꺼짐).
              const tabOrder = ["overview", "agents", "models", "external", "memory", "personal"] as const;
              const reverseOrder = ["memory", "external", "models", "agents", "overview"] as const;
              for (const [label, beforeId, frameId] of [
                ["한국어 320", "before-ko-320", "frame-320"],
                ["영어 320", "before-en-320", "frame-en-320"],
              ] as const) {
                await page.evaluate((id) => {
                  const strip = document
                    .getElementById(id)!
                    .querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                  strip.scrollLeft = 0;
                  strip.dispatchEvent(new Event("scroll"));
                }, frameId);
                await page.evaluate(
                  () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
                );
                await page.locator(`#${beforeId}`).focus();

                const checkFocusedTab = async (dir: string, expectedId: string) => {
                  await page.evaluate(
                    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
                  );
                  const state = await page.evaluate((id) => {
                    const frame = document.getElementById(id)!;
                    const strip = frame.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                    const active = document.activeElement as HTMLElement | null;
                    if (!active || !strip.contains(active)) return null;
                    const cs = getComputedStyle(strip);
                    const maskImage = cs.maskImage || cs.webkitMaskImage || "";
                    const beforeCalc = maskImage.split("calc(")[0] ?? maskImage;
                    const stops = [...beforeCalc.matchAll(/(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));
                    const maskFadePx = stops.length >= 2 ? stops[1]! : (stops[0] ?? 0);
                    const stripRect = strip.getBoundingClientRect();
                    const tabRect = active.getBoundingClientRect();
                    const labelEl = active.querySelector<HTMLElement>("[data-underline-tab-label]");
                    const lr = labelEl?.getBoundingClientRect();
                    const chevrons = [
                      ...frame.querySelectorAll<HTMLElement>("[data-underline-tab-overflow]"),
                    ].map((el) => {
                      const r = el.getBoundingClientRect();
                      return {
                        side: el.getAttribute("data-underline-tab-overflow"),
                        rect: {
                          left: r.left,
                          right: r.right,
                          top: r.top,
                          bottom: r.bottom,
                          width: r.width,
                          height: r.height,
                        },
                      };
                    });
                    const visibleWidth = Math.max(
                      0,
                      Math.min(tabRect.right, stripRect.right) - Math.max(tabRect.left, stripRect.left)
                    );
                    return {
                      id: active.getAttribute("data-underline-tab"),
                      fade: strip.getAttribute("data-fade"),
                      maskFadePx,
                      scrollLeft: strip.scrollLeft,
                      tabWidth: tabRect.width,
                      visibleWidth,
                      tabLeft: tabRect.left,
                      tabRight: tabRect.right,
                      stripLeft: stripRect.left,
                      stripRight: stripRect.right,
                      labelRect: lr
                        ? {
                            left: lr.left,
                            right: lr.right,
                            top: lr.top,
                            bottom: lr.bottom,
                            width: lr.width,
                            height: lr.height,
                          }
                        : null,
                      chevrons,
                    };
                  }, frameId);

                  if (!state || state.id !== expectedId) {
                    problems.push(`${at} ${label} ${dir}: 초점 기대=${expectedId}, 실제=${JSON.stringify(state)}`);
                    return;
                  }
                  if (Math.abs(state.visibleWidth - state.tabWidth) > 0.5) {
                    problems.push(
                      `${at} ${label} ${dir} ${expectedId}: 초점 탭 보이는 폭(${state.visibleWidth.toFixed(1)}) ≠ 탭 폭(${state.tabWidth.toFixed(1)}) sl=${state.scrollLeft}`
                    );
                  }
                  if (expectedId === "overview" && state.fade !== "end") {
                    problems.push(`${at} ${label} ${dir} overview: 첫 탭 초점 때 시작 흐림이 꺼져야 함(기대=end, 실제=${state.fade})`);
                  }
                  if (expectedId === "personal" && state.fade !== "start") {
                    problems.push(`${at} ${label} ${dir} personal: 끝 탭 초점 때 끝 흐림이 꺼져야 함(기대=start, 실제=${state.fade})`);
                  }
                  if (
                    (state.fade === "start" || state.fade === "both") &&
                    state.tabLeft < state.stripLeft + state.maskFadePx - 0.5
                  ) {
                    problems.push(
                      `${at} ${label} ${dir} ${expectedId}: 초점 탭이 시작 흐림 띠(${state.maskFadePx}px)와 겹침 tabLeft=${state.tabLeft.toFixed(1)} fadeEnd=${(state.stripLeft + state.maskFadePx).toFixed(1)}`
                    );
                  }
                  if (
                    (state.fade === "end" || state.fade === "both") &&
                    state.tabRight > state.stripRight - state.maskFadePx + 0.5
                  ) {
                    problems.push(
                      `${at} ${label} ${dir} ${expectedId}: 초점 탭이 끝 흐림 띠(${state.maskFadePx}px)와 겹침 tabRight=${state.tabRight.toFixed(1)} fadeStart=${(state.stripRight - state.maskFadePx).toFixed(1)}`
                    );
                  }
                  if (state.labelRect) {
                    for (const chevron of state.chevrons) {
                      if (rectsOverlap(chevron.rect, state.labelRect)) {
                        problems.push(
                          `${at} ${label} ${dir} ${expectedId}: 갈매기(${chevron.side})가 초점 탭 글자 상자와 겹침`
                        );
                      }
                    }
                  }
                };

                for (const expectedId of tabOrder) {
                  await page.keyboard.press(tabKey);
                  await checkFocusedTab("Tab", expectedId);
                }
                const shiftTabKey = `Shift+${tabKey}`;
                for (const expectedId of reverseOrder) {
                  await page.keyboard.press(shiftTabKey);
                  await checkFocusedTab("Shift+Tab", expectedId);
                }
              }

              // (4c) #6528 Acceptance 1-가 · Acceptance 4 · B2:
              //   1) 꾸밈 갈매기를 마우스로 눌러도 밑의 탭으로 이동하지 않는다(Acceptance 1-가).
              //   2) 사용자가 줄을 밀어 이미 고른 탭(overview)이 시작 흐림 밑에 들어간 뒤 다시 누르면
              //      통째로 보이게 민다(Acceptance 4).
              //   3) 갈매기 바깥 흐림 밑에 걸친 다른 탭을 한 번 눌러 aria-current가 그 탭으로 바뀐다(B2).
              //   4) 방금 고른 탭이 끝 흐림 밑에 들어가게 민 뒤 다시 누르면 통째로 보이게 민다(Acceptance 4 끝 방향).
              for (const [label, frameId] of [
                ["한국어 320 클릭", "frame-ko-320-click"],
                ["영어 320 클릭", "frame-en-320-click"],
              ] as const) {
                await page.evaluate((id) => {
                  const frame = document.getElementById(id)!;
                  frame.scrollIntoView({ block: "center" });
                  const strip = frame.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                  strip.scrollLeft = 0;
                  strip.dispatchEvent(new Event("scroll"));
                }, frameId);
                await page.evaluate(
                  () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
                );

                // (4c-1) Acceptance 1-가: 끝 갈매기 한가운데를 눌러도 밑의 탭으로 이동하지 않는다.
                const chevronHit = await page.evaluate((id) => {
                  const frame = document.getElementById(id)!;
                  const chevron = frame.querySelector<HTMLElement>('[data-underline-tab-overflow="end"]');
                  if (!chevron) return null;
                  const r = chevron.getBoundingClientRect();
                  const cx = r.left + r.width / 2;
                  const cy = r.top + r.height / 2;
                  const hit = document.elementFromPoint(cx, cy);
                  return {
                    cx,
                    cy,
                    hitInsideChevron: Boolean(hit?.closest('[data-underline-tab-overflow="end"]')),
                    hitInsideTab: Boolean(hit?.closest("a[data-underline-tab]")),
                  };
                }, frameId);
                if (!chevronHit || !chevronHit.hitInsideChevron || chevronHit.hitInsideTab) {
                  problems.push(
                    `${at} ${label}: 끝 갈매기 클릭 대상이 탭으로 뚫렸다 ${JSON.stringify(chevronHit)}`
                  );
                } else {
                  await page.mouse.click(chevronHit.cx, chevronHit.cy);
                  await page.evaluate(
                    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
                  );
                  const afterChevronClick = await page.evaluate((id) => {
                    const strip = document
                      .getElementById(id)!
                      .querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                    return {
                      currentId: strip
                        .querySelector<HTMLElement>('[aria-current="page"]')
                        ?.getAttribute("data-underline-tab"),
                      scrollLeft: strip.scrollLeft,
                    };
                  }, frameId);
                  if (afterChevronClick.currentId !== "overview" || afterChevronClick.scrollLeft !== 0) {
                    problems.push(
                      `${at} ${label}: 끝 갈매기 클릭으로 탭이 바뀌거나 줄이 움직였다 ${JSON.stringify(afterChevronClick)}`
                    );
                  }
                }

                // (4c-2) Acceptance 1-가 (시작 갈매기) + Acceptance 4 (시작 흐림):
                // 줄을 밀어 이미 고른 overview가 시작 흐림 밑에 들어가게 한 뒤,
                // 먼저 시작 갈매기를 누르면 밑의 overview 클릭으로 뚫리지 않아 줄이 움직이지 않고,
                // 갈매기 바깥 overview를 다시 누르면 scrollLeft=0으로 통째로 보이게 민다.
                const reclickStartTarget = await page.evaluate((id) => {
                  const frame = document.getElementById(id)!;
                  const strip = frame.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                  const overview = strip.querySelector<HTMLElement>('[data-underline-tab="overview"]')!;
                  const ow = overview.getBoundingClientRect().width;
                  // overview의 오른쪽 반쯤은 갈매기(16px) 밖에 남아 눌릴 수 있고, 왼쪽은 시작 흐림(24px) 밑에 걸린다.
                  strip.scrollLeft = Math.max(10, Math.floor(ow * 0.4));
                  strip.dispatchEvent(new Event("scroll"));
                  const cs = getComputedStyle(strip);
                  const maskImage = cs.maskImage || cs.webkitMaskImage || "";
                  const beforeCalc = maskImage.split("calc(")[0] ?? maskImage;
                  const stops = [...beforeCalc.matchAll(/(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));
                  const maskClearPx = stops.length >= 2 ? stops[0]! : 0;
                  const stripRect = strip.getBoundingClientRect();
                  const r = overview.getBoundingClientRect();
                  const clickableLeft = Math.max(r.left, stripRect.left + maskClearPx + 2);
                  return {
                    scrollLeftBefore: strip.scrollLeft,
                    clickX: (clickableLeft + r.right) / 2,
                    clickY: r.top + r.height / 2,
                  };
                }, frameId);
                await page.evaluate(
                  () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
                );
                const startChevronHit = await page.evaluate((id) => {
                  const frame = document.getElementById(id)!;
                  const chevron = frame.querySelector<HTMLElement>('[data-underline-tab-overflow="start"]');
                  if (!chevron) return null;
                  const r = chevron.getBoundingClientRect();
                  const cx = r.left + r.width / 2;
                  const cy = r.top + r.height / 2;
                  const hit = document.elementFromPoint(cx, cy);
                  return {
                    cx,
                    cy,
                    hitInsideChevron: Boolean(hit?.closest('[data-underline-tab-overflow="start"]')),
                    hitInsideTab: Boolean(hit?.closest("a[data-underline-tab]")),
                  };
                }, frameId);
                if (!startChevronHit || !startChevronHit.hitInsideChevron || startChevronHit.hitInsideTab) {
                  problems.push(
                    `${at} ${label}: 시작 갈매기 클릭 대상이 탭으로 뚫렸다 ${JSON.stringify(startChevronHit)}`
                  );
                } else {
                  await page.mouse.click(startChevronHit.cx, startChevronHit.cy);
                  await page.evaluate(
                    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
                  );
                  const afterStartChevronClick = await page.evaluate((id) => {
                    const strip = document
                      .getElementById(id)!
                      .querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                    return strip.scrollLeft;
                  }, frameId);
                  if (Math.abs(afterStartChevronClick - reclickStartTarget.scrollLeftBefore) > 0.5) {
                    problems.push(
                      `${at} ${label}: 시작 갈매기 클릭이 밑의 overview 클릭으로 뚫렸다 scrollLeft=${afterStartChevronClick} vs ${reclickStartTarget.scrollLeftBefore}`
                    );
                  }
                }
                await page.mouse.click(reclickStartTarget.clickX, reclickStartTarget.clickY);
                await page.evaluate(
                  () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
                );
                const afterReclickStart = await page.evaluate((id) => {
                  const strip = document
                    .getElementById(id)!
                    .querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                  const overview = strip.querySelector<HTMLElement>('[data-underline-tab="overview"]')!;
                  const stripRect = strip.getBoundingClientRect();
                  const r = overview.getBoundingClientRect();
                  return {
                    currentId: strip
                      .querySelector<HTMLElement>('[aria-current="page"]')
                      ?.getAttribute("data-underline-tab"),
                    scrollLeft: strip.scrollLeft,
                    fade: strip.getAttribute("data-fade"),
                    tabLeft: r.left,
                    stripLeft: stripRect.left,
                  };
                }, frameId);
                if (
                  afterReclickStart.currentId !== "overview" ||
                  afterReclickStart.scrollLeft > 0.5 ||
                  afterReclickStart.fade !== "end" ||
                  afterReclickStart.tabLeft < afterReclickStart.stripLeft - 0.5
                ) {
                  problems.push(
                    `${at} ${label}: 시작 흐림 밑 이미 고른 탭 재클릭 뒤 노출 실패 ${JSON.stringify(afterReclickStart)}`
                  );
                }

                // (4c-3) B2: 갈매기 바깥 흐림 구간에 걸친 다른 탭을 한 번 눌러 즉시 선택 · 노출한다.
                const targetInfo = await page.evaluate((id) => {
                  const frame = document.getElementById(id)!;
                  const strip = frame.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                  const cs = getComputedStyle(strip);
                  const maskImage = cs.maskImage || cs.webkitMaskImage || "";
                  const beforeCalc = maskImage.split("calc(")[0] ?? maskImage;
                  const stops = [...beforeCalc.matchAll(/(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));
                  const maskClearPx = stops.length >= 2 ? stops[0]! : 0;
                  const maskFadePx = stops.length >= 2 ? stops[1]! : (stops[0] ?? 0);
                  const stripRect = strip.getBoundingClientRect();
                  const fadeStart = stripRect.right - maskFadePx;
                  const clickableFadeEnd = stripRect.right - maskClearPx;
                  const findClickableFadedTab = () => {
                    const tabs = [...strip.querySelectorAll<HTMLElement>("a[data-underline-tab]")];
                    for (const tab of tabs) {
                      const tabId = tab.getAttribute("data-underline-tab");
                      if (tabId === "overview") continue;
                      const r = tab.getBoundingClientRect();
                      const overlapLeft = Math.max(r.left, fadeStart);
                      const overlapRight = Math.min(r.right, clickableFadeEnd);
                      if (overlapRight - overlapLeft >= 4) {
                        return {
                          tabId,
                          clickX: (overlapLeft + overlapRight) / 2,
                          clickY: r.top + r.height / 2,
                        };
                      }
                    }
                    return null;
                  };
                  let found = findClickableFadedTab();
                  if (!found) {
                    // 초기 자리에서 갈매기 바깥 흐림 구간이 탭 사이 여백에 걸치면 살짝 밀어 탭을 걸친다.
                    strip.scrollLeft = 24;
                    strip.dispatchEvent(new Event("scroll"));
                    found = findClickableFadedTab();
                  }
                  return found;
                }, frameId);

                if (!targetInfo || !targetInfo.tabId) {
                  problems.push(`${at} ${label}: 갈매기 바깥 흐림 밑 클릭 대상 탭을 찾지 못했다`);
                  continue;
                }
                await page.evaluate(
                  () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
                );
                await page.mouse.click(targetInfo.clickX, targetInfo.clickY);
                await page.evaluate(
                  () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
                );
                const afterClick = await page.evaluate((id) => {
                  const frame = document.getElementById(id)!;
                  const strip = frame.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                  const current = strip.querySelector<HTMLElement>('[aria-current="page"]');
                  const cs = getComputedStyle(strip);
                  const maskImage = cs.maskImage || cs.webkitMaskImage || "";
                  const beforeCalc = maskImage.split("calc(")[0] ?? maskImage;
                  const stops = [...beforeCalc.matchAll(/(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));
                  const maskFadePx = stops.length >= 2 ? stops[1]! : (stops[0] ?? 0);
                  const stripRect = strip.getBoundingClientRect();
                  const curRect = current?.getBoundingClientRect() ?? null;
                  const lr = current?.querySelector<HTMLElement>("[data-underline-tab-label]")?.getBoundingClientRect();
                  const chevrons = [
                    ...frame.querySelectorAll<HTMLElement>("[data-underline-tab-overflow]"),
                  ].map((el) => {
                    const r = el.getBoundingClientRect();
                    return {
                      side: el.getAttribute("data-underline-tab-overflow"),
                      rect: {
                        left: r.left,
                        right: r.right,
                        top: r.top,
                        bottom: r.bottom,
                        width: r.width,
                        height: r.height,
                      },
                    };
                  });
                  return {
                    currentId: current?.getAttribute("data-underline-tab") ?? null,
                    fade: strip.getAttribute("data-fade"),
                    maskFadePx,
                    stripLeft: stripRect.left,
                    stripRight: stripRect.right,
                    curLeft: curRect?.left ?? null,
                    curRight: curRect?.right ?? null,
                    labelRect: lr
                      ? {
                          left: lr.left,
                          right: lr.right,
                          top: lr.top,
                          bottom: lr.bottom,
                          width: lr.width,
                          height: lr.height,
                        }
                      : null,
                    chevrons,
                  };
                }, frameId);

                if (afterClick.currentId !== targetInfo.tabId) {
                  problems.push(
                    `${at} ${label}: 흐림 밑 탭(${targetInfo.tabId}) 한 번 클릭 뒤 aria-current 기대=${targetInfo.tabId}, 실제=${afterClick.currentId}`
                  );
                } else if (afterClick.curLeft !== null && afterClick.curRight !== null) {
                  const startLimit =
                    afterClick.fade === "start" || afterClick.fade === "both"
                      ? afterClick.stripLeft + afterClick.maskFadePx
                      : afterClick.stripLeft;
                  const endLimit =
                    afterClick.fade === "end" || afterClick.fade === "both"
                      ? afterClick.stripRight - afterClick.maskFadePx
                      : afterClick.stripRight;
                  if (afterClick.curLeft < startLimit - 0.5 || afterClick.curRight > endLimit + 0.5) {
                    problems.push(
                      `${at} ${label}: 클릭으로 고른 탭(${targetInfo.tabId})이 흐림 밖에 서지 않았다 tab=[${afterClick.curLeft.toFixed(1)}, ${afterClick.curRight.toFixed(1)}] clear=[${startLimit.toFixed(1)}, ${endLimit.toFixed(1)}]`
                    );
                  }
                  if (afterClick.labelRect) {
                    for (const chevron of afterClick.chevrons) {
                      if (rectsOverlap(chevron.rect, afterClick.labelRect)) {
                        problems.push(
                          `${at} ${label}: 클릭으로 고른 탭(${targetInfo.tabId}) 글자 상자가 갈매기(${chevron.side})와 겹친다`
                        );
                      }
                    }
                  }

                  // (4c-4) Acceptance 4 (끝 흐림): 방금 고른 탭을 끝 흐림 밑으로 밀어 넣은 뒤 다시 누르면
                  // 흐림 · 갈매기 밖까지 통째로 보이게 민다.
                  const reclickEndTarget = await page.evaluate(
                    ({ id, tabId }) => {
                      const strip = document
                        .getElementById(id)!
                        .querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                      const tab = strip.querySelector<HTMLElement>(`[data-underline-tab="${tabId}"]`)!;
                      const stripRect = strip.getBoundingClientRect();
                      const rBefore = tab.getBoundingClientRect();
                      const tabEnd = strip.scrollLeft + (rBefore.right - stripRect.left);
                      // tab의 오른쪽 끝이 끝 흐림(24px) 안쪽에 들어오도록 왼쪽으로 민다.
                      const desiredScroll = Math.max(0, Math.floor(tabEnd - (stripRect.width - 8)));
                      strip.scrollLeft = desiredScroll;
                      strip.dispatchEvent(new Event("scroll"));
                      const cs = getComputedStyle(strip);
                      const maskImage = cs.maskImage || cs.webkitMaskImage || "";
                      const beforeCalc = maskImage.split("calc(")[0] ?? maskImage;
                      const stops = [...beforeCalc.matchAll(/(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));
                      const maskClearPx = stops.length >= 2 ? stops[0]! : 0;
                      const r = tab.getBoundingClientRect();
                      const clickableRight = Math.min(r.right, stripRect.right - maskClearPx - 2);
                      const clickableLeft = Math.max(r.left, stripRect.left + maskClearPx + 2);
                      if (clickableRight - clickableLeft < 4) return null;
                      return {
                        clickX: (clickableLeft + clickableRight) / 2,
                        clickY: r.top + r.height / 2,
                      };
                    },
                    { id: frameId, tabId: targetInfo.tabId }
                  );
                  if (!reclickEndTarget) {
                    problems.push(
                      `${at} ${label}: 끝 흐림 밑 이미 고른 탭(${targetInfo.tabId}) 재클릭 좌표를 찾지 못했다`
                    );
                  } else {
                    await page.evaluate(
                      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
                    );
                    await page.mouse.click(reclickEndTarget.clickX, reclickEndTarget.clickY);
                    await page.evaluate(
                      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
                    );
                    const afterReclickEnd = await page.evaluate(
                      ({ id, tabId }) => {
                        const strip = document
                          .getElementById(id)!
                          .querySelector<HTMLElement>("[data-underline-tab-strip]")!;
                        const tab = strip.querySelector<HTMLElement>(`[data-underline-tab="${tabId}"]`)!;
                        const cs = getComputedStyle(strip);
                        const maskImage = cs.maskImage || cs.webkitMaskImage || "";
                        const beforeCalc = maskImage.split("calc(")[0] ?? maskImage;
                        const stops = [...beforeCalc.matchAll(/(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));
                        const maskFadePx = stops.length >= 2 ? stops[1]! : (stops[0] ?? 0);
                        const stripRect = strip.getBoundingClientRect();
                        const r = tab.getBoundingClientRect();
                        return {
                          fade: strip.getAttribute("data-fade"),
                          maskFadePx,
                          stripLeft: stripRect.left,
                          stripRight: stripRect.right,
                          tabLeft: r.left,
                          tabRight: r.right,
                        };
                      },
                      { id: frameId, tabId: targetInfo.tabId }
                    );
                    const reStartLimit =
                      afterReclickEnd.fade === "start" || afterReclickEnd.fade === "both"
                        ? afterReclickEnd.stripLeft + afterReclickEnd.maskFadePx
                        : afterReclickEnd.stripLeft;
                    const reEndLimit =
                      afterReclickEnd.fade === "end" || afterReclickEnd.fade === "both"
                        ? afterReclickEnd.stripRight - afterReclickEnd.maskFadePx
                        : afterReclickEnd.stripRight;
                    if (
                      afterReclickEnd.tabLeft < reStartLimit - 0.5 ||
                      afterReclickEnd.tabRight > reEndLimit + 0.5
                    ) {
                      problems.push(
                        `${at} ${label}: 끝 흐림 밑 이미 고른 탭(${targetInfo.tabId}) 재클릭 뒤 노출 실패 tab=[${afterReclickEnd.tabLeft.toFixed(1)}, ${afterReclickEnd.tabRight.toFixed(1)}] clear=[${reStartLimit.toFixed(1)}, ${reEndLimit.toFixed(1)}]`
                      );
                    }
                  }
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

            // (5b) #6582 Acceptance 2: 손가락 기기에서 갈매기 자리 위에서 시작한 손가락 가로 밀기가 탭 줄을 움직인다.
            await page.evaluate(
              () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
            );
            const touchDragResult = await page.evaluate(() => {
              const frame = document.getElementById("frame-320")!;
              const strip = frame.querySelector<HTMLElement>("[data-underline-tab-strip]")!;
              strip.scrollLeft = 0;
              strip.dispatchEvent(new Event("scroll"));
              const endChevron = frame.querySelector<HTMLElement>('[data-underline-tab-overflow="end"]');
              if (!endChevron) return { missingEnd: true };
              const touchAction = getComputedStyle(endChevron).touchAction;
              const r = endChevron.getBoundingClientRect();
              const sx = r.left + r.width / 2;
              const sy = r.top + r.height / 2;

              const runSwipe = (target: HTMLElement, x0: number, y0: number, x1: number, y1: number) => {
                let canTouch = false;
                try {
                  new Touch({ identifier: 1, target, clientX: x0, clientY: y0 });
                  canTouch = typeof TouchEvent === "function";
                } catch {
                  canTouch = false;
                }
                if (canTouch) {
                  const t0 = new Touch({ identifier: 1, target, clientX: x0, clientY: y0 });
                  const t1 = new Touch({ identifier: 1, target, clientX: x1, clientY: y1 });
                  target.dispatchEvent(
                    new TouchEvent("touchstart", {
                      touches: [t0],
                      targetTouches: [t0],
                      changedTouches: [t0],
                      bubbles: true,
                      cancelable: true,
                    })
                  );
                  target.dispatchEvent(
                    new TouchEvent("touchmove", {
                      touches: [t1],
                      targetTouches: [t1],
                      changedTouches: [t1],
                      bubbles: true,
                      cancelable: true,
                    })
                  );
                  window.dispatchEvent(
                    new TouchEvent("touchend", {
                      touches: [],
                      targetTouches: [],
                      changedTouches: [t1],
                      bubbles: true,
                      cancelable: true,
                    })
                  );
                } else {
                  target.dispatchEvent(
                    new PointerEvent("pointerdown", {
                      pointerType: "touch",
                      clientX: x0,
                      clientY: y0,
                      bubbles: true,
                      cancelable: true,
                    })
                  );
                  window.dispatchEvent(
                    new PointerEvent("pointermove", {
                      pointerType: "touch",
                      clientX: x1,
                      clientY: y1,
                      bubbles: true,
                      cancelable: true,
                    })
                  );
                  window.dispatchEvent(
                    new PointerEvent("pointerup", {
                      pointerType: "touch",
                      clientX: x1,
                      clientY: y1,
                      bubbles: true,
                      cancelable: true,
                    })
                  );
                }
              };

              // 끝 갈매기에서 왼쪽으로 60px 밀기 → scrollLeft 증가
              runSwipe(endChevron, sx, sy, sx - 60, sy);
              const afterLeftSwipe = strip.scrollLeft;

              // 세로로 60px 밀기 → scrollLeft 변화 없음
              runSwipe(endChevron, sx, sy, sx, sy - 60);
              const afterVerticalSwipe = strip.scrollLeft;

              return {
                missingEnd: false,
                touchAction,
                afterLeftSwipe,
                afterVerticalSwipe,
                currentId:
                  strip
                    .querySelector<HTMLElement>('[aria-current="page"]')
                    ?.getAttribute("data-underline-tab") ?? null,
              };
            });
            if (touchDragResult.missingEnd) {
              problems.push(`${engine} touch: 끝 갈매기가 없다`);
            } else {
              if (touchDragResult.touchAction !== "pan-y") {
                problems.push(
                  `${engine} touch: 갈매기 touch-action=${touchDragResult.touchAction} ≠ pan-y`
                );
              }
              if ((touchDragResult.afterLeftSwipe ?? 0) <= 0) {
                problems.push(
                  `${engine} touch: 끝 갈매기 위 손가락 가로 밀기가 탭 줄을 움직이지 않았다 ${JSON.stringify(touchDragResult)}`
                );
              }
              if (touchDragResult.afterVerticalSwipe !== touchDragResult.afterLeftSwipe) {
                problems.push(
                  `${engine} touch: 갈매기 위 세로 손가락 밀기가 가로 스크롤을 건드렸다 ${JSON.stringify(touchDragResult)}`
                );
              }
              if (touchDragResult.currentId !== "overview") {
                problems.push(
                  `${engine} touch: 갈매기 위 손가락 밀기 중 고른 탭이 바뀌었다 ${touchDragResult.currentId}`
                );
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

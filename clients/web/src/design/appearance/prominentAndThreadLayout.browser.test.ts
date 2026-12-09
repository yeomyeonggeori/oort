import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { compile } from "tailwindcss";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { contrast } from "@momo/core/design/color";
import { resolveBandProminent } from "@momo/core/design/prominent";
import { MODES, THEME_IDS, THEME_SOURCE, type Mode, type ThemeId } from "@momo/core/design/themes";
import { deriveUserThemeMode } from "@momo/core/design/userThemeDerive";
import { compileTokensCss, ENGINES, TOKENS_PATH } from "./compileTokensTestKit";

// =============================================================================
// #6602 (시안 8 C9 ② ③ · AP-2b #4193) 실제 브라우저 계산값 시험.
//
// 1. 선택한 항목 강조(`data-prominent-active`):
//    - 기본 테마 셋(새벽하늘 · 흑연 · 노을띠) × 밝게 · 어둡게, 내 테마(띠 없음 · 어두운 띠 · 밝은 띠 ·
//      강조색이 끔 채움과 비슷한 내 테마)에서 사이드바 선택 줄(이름 · 아이콘 · 핸들 · 에이전트 이름),
//      레일 선택 항목, 설정 목록 선택 줄의 실제 계산값으로 세 불변을 단정한다:
//        · 켬 채움 vs 끔 채움 대비 >= 3:1
//        · 켬 채움 vs 뒤 바탕(띠 또는 사이드바 면) 대비 >= 3:1
//        · 켬 글자 · 아이콘 vs 켬 채움 대비 >= 4.5:1
//    - 강조 끔 상태는 이 PR 전(prominent.css 제외 컴파일)과 계산된 색 · 그림자가 완전히 같다.
// 2. 스레드 배치(`data-thread-layout`):
//    - 1100 · 900 · 700 세 폭에서 `.thread-pane` · `.work-pane` · `.work-panel-pane`의 자리 값을 잰다.
//    - `focus`(겹쳐서): 세 폭 모두에서 주 표면 전체를 겹쳐 연다(`position: absolute`, 부모 상자와 일치)
//      + `.pane-wide-toggle` 숨김. 규칙을 지우면 1100에서 즉시 빨개진다.
//    - `split`(나란히): 세 폭 모두에서 이 PR 전(`thread-layout.css` 제외 컴파일)과 자리 값 차이 0.
// =============================================================================

const require_ = createRequire(import.meta.url);
const DESIGN_DIR = dirname(TOKENS_PATH);
const PALETTES_DIR = join(DESIGN_DIR, "themes", "palettes");

const hexOf = (channels: readonly number[]) =>
  "#" + channels.map((c) => Math.round(c).toString(16).padStart(2, "0")).join("").toUpperCase();

function parseRgbToHex(value: string): string {
  const nums = (value.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
  return hexOf(nums);
}

/** `prominent.css` 또는 `thread-layout.css`를 비운 채 `tokens.css`를 컴파일해 PR 전 기준선을 만든다. */
async function compileBaselineWithout(dropFile: "prominent.css" | "thread-layout.css", candidates: string[]): Promise<string> {
  const loadStylesheet = async (id: string, base: string) => {
    if (id === "tailwindcss" || id.endsWith("tailwindcss/index.css")) {
      const path = require_.resolve("tailwindcss/index.css");
      return { path, base: dirname(path), content: readFileSync(path, "utf8") };
    }
    const path = id.startsWith(".") || id.startsWith("/") ? join(base, id) : id;
    if (path.endsWith(`/${dropFile}`)) {
      return { path, base: dirname(path), content: "" };
    }
    return { path, base: dirname(path), content: readFileSync(path, "utf8") };
  };
  const compiler = await compile(readFileSync(TOKENS_PATH, "utf8"), {
    base: DESIGN_DIR,
    loadStylesheet,
  });
  return compiler.build([...new Set(candidates)]);
}

const PROMINENT_CLASSES = [
  "sidebar-drawer",
  "settings-nav",
  "sidebar-row",
  "sidebar-row-selected",
  "rail-item",
  "rail-item-selected",
  "band-surface",
  "text-ink",
  "text-ink-muted",
  "text-agent",
];

const LAYOUT_CLASSES = [
  "app-shell",
  "app-pane",
  "route-region",
  "chat-region",
  "thread-pane",
  "work-pane",
  "work-panel-pane",
  "pane-wide-toggle",
  "relative",
  "flex",
  "h-full",
  "w-full",
  "min-w-0",
  "flex-1",
];

interface ProminentThemeCase {
  name: string;
  mode: Mode;
  palette?: ThemeId;
  rootVars?: string;
  backdrops: readonly string[];
}

function prominentHtml(css: string, c: ProminentThemeCase, prominent: boolean): string {
  const paletteCss = c.palette ? readFileSync(join(PALETTES_DIR, `${c.palette}.css`), "utf8") : "";
  const attrs = [
    `data-theme="${c.mode}"`,
    c.palette ? `data-palette="${c.palette}"` : "",
    prominent ? `data-prominent-active=""` : "",
    c.rootVars ? `style="${c.rootVars}"` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return `<!doctype html><html lang="ko" ${attrs}><head><style>${css}\n${paletteCss}</style></head><body>
    <aside class="sidebar-drawer">
      <a id="side-row" class="sidebar-row band-surface sidebar-row-selected text-ink">
        <span id="side-icon" data-row-icon="">#</span>
        <span id="side-label">일반</span>
        <span id="side-agent" class="text-agent">도우미</span>
        <span id="side-handle" data-row-handle="" class="text-ink-muted">@agent</span>
      </a>
      <a id="rail-item" class="rail-item band-surface rail-item-selected">대화</a>
    </aside>
    <nav class="settings-nav">
      <button id="nav-row" class="sidebar-row sidebar-row-selected text-ink">모양</button>
    </nav>
  </body></html>`;
}

function layoutHtml(css: string, threadLayout: "split" | "focus"): string {
  return `<!doctype html><html lang="ko" data-theme="light" data-thread-layout="${threadLayout}"><head><style>${css}
html, body { margin: 0; padding: 0; width: 100%; height: 100%; }
.shell-box { display: grid; grid-template-columns: 240px 1fr; width: 100vw; height: 100vh; }
.route-host { position: relative; display: flex; min-width: 0; height: 100%; }
.chat-host { position: relative; display: flex; min-width: 0; flex: 1; height: 100%; }
</style></head><body>
  <div class="shell-box">
    <div></div>
    <div id="route-host" class="route-host">
      <div id="route-region" class="route-region flex flex-1 min-w-0">
        <div id="chat-host" class="chat-host">
          <div id="chat-region" class="chat-region flex-1"></div>
          <aside id="thread-pane" class="thread-pane"></aside>
        </div>
      </div>
    </div>
  </div>
  <div class="shell-box">
    <div></div>
    <div id="work-route-host" class="route-host">
      <div class="route-region flex flex-1 min-w-0">
        <div id="work-chat-host" class="chat-host">
          <div class="chat-region flex-1"></div>
          <aside id="work-pane" class="work-pane"><button id="wide-btn" class="pane-wide-toggle">넓게</button></aside>
        </div>
      </div>
    </div>
  </div>
  <div class="shell-box">
    <div></div>
    <div id="panel-route-host" class="route-host">
      <div class="route-region flex-1"></div>
      <aside id="work-panel-pane" class="work-panel-pane"></aside>
    </div>
  </div>
</body></html>`;
}

function userThemeCase(
  name: string,
  input: Parameters<typeof deriveUserThemeMode>[0],
  mode: Mode
): ProminentThemeCase {
  const derived = deriveUserThemeMode(input, mode).derived!;
  const t = derived.tokens;
  const parts = [
    `--surface: ${t.color.surface}`,
    `--ink: ${t.color.ink}`,
    `--ink-muted: ${t.color["ink-muted"]}`,
    `--icon: ${t.color.icon}`,
    `--agent: ${t.color.agent}`,
    `--primary: ${t.color.primary}`,
    `--on-primary: ${t.color["on-primary"]}`,
    `--signal: ${t.color.signal}`,
    `--on-signal: ${t.color["on-signal"]}`,
    `--primary-base: ${t.color.primary}`,
    `--on-primary-base: ${t.color["on-primary"]}`,
    `--ink-base: ${t.color.ink}`,
    `--ink-muted-base: ${t.color["ink-muted"]}`,
    `--icon-base: ${t.color.icon}`,
    `--agent-base: ${t.color.agent}`,
  ];
  if (t.band) {
    const prominent = resolveBandProminent({ band: t.band, color: t.color });
    parts.push(
      `--band: ${t.band.band}`,
      `--on-band: ${t.band["on-band"]}`,
      `--on-band-muted: ${t.band["on-band-muted"]}`,
      `--band-prominent: ${prominent.bg}`,
      `--on-band-prominent: ${prominent.fg}`
    );
  }
  return {
    name,
    mode,
    rootVars: parts.join("; "),
    backdrops: t.band ? [t.band.band] : [t.color.sheet, ...t.canvas],
  };
}

const DARK_BAND = hexOf([0x14, 0x1b, 0x2b]);
const LIGHT_BAND = hexOf([0xe8, 0xdf, 0xd0]);
const NEAR_SURFACE_SIGNAL = hexOf([0xf4, 0xf0, 0xe8]);

describe.skipIf(ENGINES.length === 0)("선택한 항목 강조 · 스레드 배치 브라우저 실측 (#6602)", () => {
  it("강조 켬: 기본 테마 셋 + 내 테마(어두운 띠 · 밝은 띠 · 끔 채움과 비슷한 강조색) 모두 채움 대비 >= 3 · 바탕 대비 >= 3 · 글자 대비 >= 4.5", async () => {
    const css = await compileTokensCss(PROMINENT_CLASSES);
    const baselineCss = await compileBaselineWithout("prominent.css", PROMINENT_CLASSES);
    const cases: ProminentThemeCase[] = [];

    for (const mode of MODES) {
      for (const palette of THEME_IDS) {
        const src = THEME_SOURCE[palette][mode];
        cases.push({
          name: `${palette}/${mode}`,
          mode,
          palette,
          backdrops: src.band ? [src.band.band] : [src.color.sheet, ...src.canvas],
        });
      }
      cases.push(
        userThemeCase(`myTheme-plain/${mode}`, { base: "dawnsky", signal: null, overrides: {} }, mode),
        userThemeCase(
          `myTheme-darkBand/${mode}`,
          { base: "dawnsky", signal: null, overrides: { [mode]: { band: DARK_BAND } } },
          mode
        ),
        userThemeCase(
          `myTheme-altBand/${mode}`,
          {
            base: "graphite",
            signal: null,
            overrides: { [mode]: { band: mode === "light" ? LIGHT_BAND : hexOf([0x18, 0x22, 0x36]) } },
          },
          mode
        )
      );
    }
    cases.push(
      userThemeCase(
        "myTheme-nearSurfaceSignal/light",
        { base: "dawnsky", signal: { custom: NEAR_SURFACE_SIGNAL }, overrides: { light: { band: DARK_BAND } } },
        "light"
      )
    );

    const playwright = await import("playwright");
    for (const engine of ENGINES) {
      const browser = await playwright[engine].launch();
      try {
        const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
        try {
          const page = await ctx.newPage();
          for (const c of cases) {
            await page.setContent(prominentHtml(css, c, true));
            const measured = await page.evaluate(() => {
              const style = (id: string) => {
                const cs = getComputedStyle(document.getElementById(id)!);
                return { bg: cs.backgroundColor, fg: cs.color, shadow: cs.boxShadow };
              };
              return {
                row: style("side-row"),
                icon: style("side-icon"),
                label: style("side-label"),
                agent: style("side-agent"),
                handle: style("side-handle"),
                rail: style("rail-item"),
                nav: style("nav-row"),
              };
            });

            const rowBg = parseRgbToHex(measured.row.bg);
            for (const [part, fgRaw] of [
              ["label", measured.label.fg],
              ["icon", measured.icon.fg],
              ["agent", measured.agent.fg],
              ["handle", measured.handle.fg],
            ] as const) {
              const ratio = contrast(parseRgbToHex(fgRaw), rowBg);
              expect(ratio, `${engine} ${c.name} side-row/${part} (${parseRgbToHex(fgRaw)} on ${rowBg})`).toBeGreaterThanOrEqual(4.5);
            }

            const railBg = parseRgbToHex(measured.rail.bg);
            const railFg = parseRgbToHex(measured.rail.fg);
            expect(contrast(railFg, railBg), `${engine} ${c.name} rail-item`).toBeGreaterThanOrEqual(4.5);

            const navBg = parseRgbToHex(measured.nav.bg);
            const navFg = parseRgbToHex(measured.nav.fg);
            expect(contrast(navFg, navBg), `${engine} ${c.name} settings-nav`).toBeGreaterThanOrEqual(4.5);

            // 강조 끔은 PR 전 기준선과 계산된 값이 완전히 같다.
            await page.setContent(prominentHtml(css, c, false));
            const offActual = await page.evaluate(() => {
              const pick = (id: string) => {
                const cs = getComputedStyle(document.getElementById(id)!);
                return { bg: cs.backgroundColor, fg: cs.color, shadow: cs.boxShadow };
              };
              return { row: pick("side-row"), rail: pick("rail-item"), nav: pick("nav-row") };
            });
            await page.setContent(prominentHtml(baselineCss, c, false));
            const offBaseline = await page.evaluate(() => {
              const pick = (id: string) => {
                const cs = getComputedStyle(document.getElementById(id)!);
                return { bg: cs.backgroundColor, fg: cs.color, shadow: cs.boxShadow };
              };
              return { row: pick("side-row"), rail: pick("rail-item"), nav: pick("nav-row") };
            });
            expect(offActual, `${engine} ${c.name} off parity`).toEqual(offBaseline);
            // 눌러도 안 바뀌는 컨트롤 금지(ADR-0189 증보 1): 어느 테마 · 모드 · 띠 유무에서도
            // 켬 채움 vs 끔 채움 대비 >= 3:1, 켬 채움 vs 뒤 바탕(띠 또는 사이드바 면) 대비 >= 3:1을 지킨다.
            for (const [surface, onStyle, offStyle] of [
              ["side-row", measured.row, offActual.row],
              ["rail-item", measured.rail, offActual.rail],
              ["settings-nav", measured.nav, offActual.nav],
            ] as const) {
              const onBg = parseRgbToHex(onStyle.bg);
              const offBg = parseRgbToHex(offStyle.bg);
              expect(
                contrast(onBg, offBg),
                `${engine} ${c.name} ${surface} on(${onBg}) vs off(${offBg}) >= 3`
              ).toBeGreaterThanOrEqual(3);
              for (const backdrop of c.backdrops) {
                expect(
                  contrast(onBg, backdrop),
                  `${engine} ${c.name} ${surface} on(${onBg}) vs backdrop(${backdrop}) >= 3`
                ).toBeGreaterThanOrEqual(3);
              }
            }
          }
        } finally {
          await ctx.close();
        }
      } finally {
        await browser.close();
      }
    }
  }, 90_000);

  it("스레드 배치: 1100 · 900 · 700 세 폭에서 focus는 모두 겹쳐 열리고 split은 PR 전과 자리 값 차이 0", async () => {
    const css = await compileTokensCss(LAYOUT_CLASSES);
    const baselineCss = await compileBaselineWithout("thread-layout.css", LAYOUT_CLASSES);
    const widths = [1100, 900, 700] as const;

    const readGeometry = async (page: import("playwright").Page) =>
      page.evaluate(() => {
        const box = (id: string) => {
          const el = document.getElementById(id)!;
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          return {
            position: cs.position,
            display: cs.display,
            zIndex: cs.zIndex,
            left: Math.round(r.left * 10) / 10,
            right: Math.round(r.right * 10) / 10,
            top: Math.round(r.top * 10) / 10,
            bottom: Math.round(r.bottom * 10) / 10,
            width: Math.round(r.width * 10) / 10,
            height: Math.round(r.height * 10) / 10,
          };
        };
        return {
          chatHost: box("chat-host"),
          threadPane: box("thread-pane"),
          workChatHost: box("work-chat-host"),
          workPane: box("work-pane"),
          wideBtn: box("wide-btn"),
          panelRouteHost: box("panel-route-host"),
          workPanelPane: box("work-panel-pane"),
        };
      });

    const playwright = await import("playwright");
    for (const engine of ENGINES) {
      const browser = await playwright[engine].launch();
      try {
        for (const width of widths) {
          const ctx = await browser.newContext({ viewport: { width, height: 720 } });
          try {
            const page = await ctx.newPage();

            // 1) focus(겹쳐서): 1100 · 900 · 700 세 폭 모두에서 스레드 · 작업 판이 부모 상자를 덮는다.
            await page.setContent(layoutHtml(css, "focus"));
            const focusGeo = await readGeometry(page);
            for (const [label, pane, host] of [
              ["thread-pane", focusGeo.threadPane, focusGeo.chatHost],
              ["work-pane", focusGeo.workPane, focusGeo.workChatHost],
              ["work-panel-pane", focusGeo.workPanelPane, focusGeo.panelRouteHost],
            ] as const) {
              expect(pane.position, `${engine} ${width} focus ${label} position`).toBe("absolute");
              expect(Math.abs(pane.left - host.left), `${engine} ${width} focus ${label} left`).toBeLessThanOrEqual(0.5);
              expect(Math.abs(pane.right - host.right), `${engine} ${width} focus ${label} right`).toBeLessThanOrEqual(0.5);
              expect(Math.abs(pane.width - host.width), `${engine} ${width} focus ${label} width`).toBeLessThanOrEqual(0.5);
            }
            expect(focusGeo.wideBtn.display, `${engine} ${width} focus wide-btn`).toBe("none");

            // 2) split(나란히): 세 폭 모두에서 PR 전 기준선과 자리 값 차이 0.
            await page.setContent(layoutHtml(css, "split"));
            const splitGeo = await readGeometry(page);
            await page.setContent(layoutHtml(baselineCss, "split"));
            const baseGeo = await readGeometry(page);
            expect(splitGeo, `${engine} ${width} split parity`).toEqual(baseGeo);

            if (width >= 900) {
              expect(splitGeo.threadPane.position, `${engine} ${width} split thread-pane`).toBe("static");
              expect(splitGeo.workPane.position, `${engine} ${width} split work-pane`).toBe("static");
              expect(splitGeo.workPanelPane.position, `${engine} ${width} split work-panel-pane`).toBe("static");
              expect(splitGeo.threadPane.left).toBeGreaterThan(splitGeo.chatHost.left);
            } else {
              expect(splitGeo.threadPane.position, `${engine} ${width} split thread-pane`).toBe("absolute");
              expect(splitGeo.workPane.position, `${engine} ${width} split work-pane`).toBe("absolute");
              expect(splitGeo.workPanelPane.position, `${engine} ${width} split work-panel-pane`).toBe("absolute");
            }
          } finally {
            await ctx.close();
          }
        }
      } finally {
        await browser.close();
      }
    }
  }, 90_000);
});

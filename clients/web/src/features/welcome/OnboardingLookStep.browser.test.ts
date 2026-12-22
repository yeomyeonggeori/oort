import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement, lazy } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { createLocaleService, resolveLocaleContext } from "@momo/core/i18n";
import { catalog as enUS } from "@momo/core/i18n/generated/en-US";
import { catalog as koKR } from "@momo/core/i18n/generated/ko-KR";
import { updateAppearance } from "@/design/theme";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// 모양 장(O2, #6839) — 실제 엔진 실측. 장을 정적으로 그려 tokens.css(진짜 컴파일)와 함께 엔진에 먹이고 잰다:
//   (1) 좁은 폭 400 · 넓은 폭 1100 × 기본/가장 큰 글자 × 밝게/어둡게 × 세 상태(불러오는 중 · 됨 · 못 불러옴)에서
//       문서 · 장의 가로 넘침 0, 색 구성 카드 셋과 테마 줄이 카드 안에 선다(줄 안의 넘김은 예외).
//   (2) 줄 높이: 불러오는 중 자리 표시 · 됨 · 못 불러옴의 줄 높이가 0px 다르고, 타일이 줄 안에 든다.
//   (3) 됨 상태의 줄은 정말 옆으로 넘친다(양 끝 단추가 할 일이 있다) — 넘칠 것이 없으면 위 단정이 헛돈다.
//   (4) 살아 있는 장(진짜 React · 진짜 지연 청크 · 진짜 CSS, 400 폭): 처음엔 앞 단추가 꺼지고 뒤 단추가 켜진다 → 뒤 단추를 누르면
//       앞 단추가 켜진다 → End는 마지막 테마를 고르고 그 타일이 줄 안에 보이며 뒤 단추가 꺼진다 → Home은 처음으로 → 마우스로
//       끌면 줄이 넘어가고 고른 값은 그대로다(끌다 놓은 클릭을 삼킨다) → 끈 뒤의 보통 누름은 다시 고른다.
// (1)~(3)은 정적 렌더라 타일의 자기 색 칠하기(레이아웃 효과)와 양 끝 단추의 켜짐이 돌지 않는다. 그것은 (4)가 잰다.
// OORT_CAPTURE_6839_DIR 이 있으면 밝게 · 어둡게 × 400 · 1100 × 세 상태 캡처를 남긴다(화면 검수용).
// =============================================================================

const slot = vi.hoisted(() => ({
  format: null as null | ((key: string, values?: Record<string, unknown>) => string),
}));

vi.mock("@/i18n/useFormatMessage", () => ({
  useFormatMessage: () => (key: string, values?: Record<string, unknown>) => slot.format!(key, values),
}));

const { OnboardingLookStep, OnboardingThemeReelFallback } = await import("./OnboardingLookStep");
const { default: OnboardingThemeReel } = await import("./OnboardingThemeReel");

const LOCALES = { "en-US": enUS, "ko-KR": koKR } as const;
type Loc = keyof typeof LOCALES;

function applyLocale(loc: Loc): void {
  const service = createLocaleService(resolveLocaleContext(loc, { languages: [loc], timeZone: "UTC" }));
  service.updateContext({ ...service.context, messageLocale: loc, catalog: LOCALES[loc] });
  slot.format = service.formatMessage as (key: string, values?: Record<string, unknown>) => string;
}

const NeverLoads = lazy(() => new Promise<never>(() => undefined));
const STATES = {
  loading: NeverLoads,
  ready: OnboardingThemeReel,
  failed: OnboardingThemeReelFallback,
} as const;
type State = keyof typeof STATES;

function markup(state: State, loc: Loc = "en-US"): string {
  applyLocale(loc);
  // 지금 색 구성이 다크면 줄이 가장 길다(43). 넘침은 가장 긴 줄로 잰다.
  updateAppearance({ scheme: "dark", theme: "dawnsky" });
  return renderToStaticMarkup(createElement(OnboardingLookStep, { headingId: "look-heading", Reel: STATES[state] }));
}

const classesOf = (html: string): string[] =>
  [...html.matchAll(/class="([^"]*)"/g)].flatMap((m) => (m[1] ?? "").split(/\s+/)).filter(Boolean);

/** 틀의 장 자리(`.onboarding-flow-stage`의 좌우 여백 · 가운데 정렬)를 흉내 낸 자리에 장을 세운다. */
const STAGE_OPEN =
  '<div class="onboarding-flow onboarding-canvas text-ink"><div class="onboarding-flow-stage" data-probe="stage"><div class="onboarding-flow-content">';

function doc(css: string, body: string, options: { dark: boolean; larger: boolean }): string {
  const attrs = `${options.dark ? ' data-theme="dark"' : ' data-theme="light"'}${options.larger ? ' data-font-size="larger"' : ""}`;
  return `<!doctype html><html lang="en"${attrs}><head><style>${css}\nhtml, body { margin: 0; } body > div { block-size: 100dvh; }</style></head><body class="bg-canvas text-ink">${STAGE_OPEN}${body}</div></div></div></body></html>`;
}

describe("모양 장 — 엔진 실측 (#6839)", () => {
  it.skipIf(ENGINES.length === 0)(
    "좁은 폭 · 큰 글자 · 밝게/어둡게에서 넘침 0, 세 상태의 줄 높이 차 0, 됨 상태의 줄은 옆으로 넘친다",
    async () => {
      const pages = {} as Record<State, string>;
      for (const state of Object.keys(STATES) as State[]) pages[state] = markup(state);
      const korean = markup("ready", "ko-KR");
      const css = await compileTokensCss([...Object.values(pages), korean, STAGE_OPEN].flatMap(classesOf));
      const playwright = await import("playwright");
      const captureDir = process.env.OORT_CAPTURE_6839_DIR;
      if (captureDir) mkdirSync(captureDir, { recursive: true });
      const problems: string[] = [];
      let measured = 0;

      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        try {
          for (const viewport of [
            { width: 400, height: 760 },
            { width: 1100, height: 800 },
          ]) {
            for (const larger of [false, true]) {
              for (const dark of [false, true]) {
                const ctx = await browser.newContext({ viewport, reducedMotion: "reduce" });
                try {
                  const tab = await ctx.newPage();
                  const heights: Partial<Record<State, number>> = {};
                  for (const state of Object.keys(STATES) as State[]) {
                    await tab.setContent(doc(css, pages[state], { dark, larger }));
                    const m = await tab.evaluate(() => {
                      const q = (sel: string) => document.querySelector<HTMLElement>(sel)!;
                      const stage = q('[data-probe="stage"]');
                      const card = q('[data-testid="onboarding-look-card"]').getBoundingClientRect();
                      const schemes = q('[data-testid="onboarding-look-schemes"]').getBoundingClientRect();
                      const reelEl = q('[data-testid="onboarding-look-reel"]');
                      const reel = reelEl.getBoundingClientRect();
                      const tiles = [...reelEl.querySelectorAll<HTMLElement>(".theme-tile")].map((t) => t.getBoundingClientRect());
                      const schemeCards = [...document.querySelectorAll<HTMLElement>(".onboarding-look-scheme")].map((c) =>
                        c.getBoundingClientRect()
                      );
                      return {
                        vw: window.innerWidth,
                        docW: document.documentElement.scrollWidth,
                        stageW: stage.scrollWidth,
                        stageClientW: stage.clientWidth,
                        card: { left: card.left, right: card.right },
                        schemes: { left: schemes.left, right: schemes.right },
                        schemeCards: schemeCards.map((c) => ({ left: c.left, right: c.right })),
                        reel: { left: reel.left, right: reel.right, top: reel.top, bottom: reel.bottom, h: reel.height },
                        reelScroll: reelEl.scrollWidth - reelEl.clientWidth,
                        tileOut: tiles.filter((t) => t.top < reel.top - 0.5 || t.bottom > reel.bottom + 0.5).length,
                        tileCount: tiles.length,
                      };
                    });
                    measured += 1;
                    const at = `${engine}/${viewport.width}/${larger ? "larger" : "default"}/${dark ? "dark" : "light"}/${state}`;
                    if (m.docW > m.vw) problems.push(`${at}: 문서 가로 넘침 ${m.docW} > ${m.vw}`);
                    if (m.stageW > m.stageClientW) problems.push(`${at}: 장 가로 넘침 ${m.stageW} > ${m.stageClientW}`);
                    if (m.schemes.left < m.card.left - 0.5 || m.schemes.right > m.card.right + 0.5) {
                      problems.push(`${at}: 색 구성 줄이 카드 밖 ${JSON.stringify([m.schemes, m.card])}`);
                    }
                    for (const c of m.schemeCards) {
                      if (c.left < m.card.left - 0.5 || c.right > m.card.right + 0.5) problems.push(`${at}: 색 구성 카드가 카드 밖 ${JSON.stringify(c)}`);
                    }
                    if (m.reel.left < m.card.left - 0.5 || m.reel.right > m.card.right + 0.5) {
                      problems.push(`${at}: 테마 줄이 카드 밖 ${JSON.stringify([m.reel, m.card])}`);
                    }
                    if (m.tileOut > 0) problems.push(`${at}: 줄 높이 밖으로 나온 타일 ${m.tileOut}개`);
                    if (state === "ready" && m.reelScroll <= 0) problems.push(`${at}: 됨 상태의 줄이 넘치지 않는다(${m.tileCount}개)`);
                    if (state === "ready" && m.tileCount !== 43) problems.push(`${at}: 다크 줄의 타일 ${m.tileCount}개, 기대 43`);
                    if (state === "failed" && m.tileCount !== 3) problems.push(`${at}: 못 불러옴의 타일 ${m.tileCount}개, 기대 3`);
                    heights[state] = m.reel.h;
                    if (captureDir && !larger) {
                      await tab.screenshot({
                        path: join(captureDir, `look-${state}-${viewport.width}-${dark ? "dark" : "light"}-${engine}.png`),
                        fullPage: true,
                      });
                    }
                  }
                  const at = `${engine}/${viewport.width}/${larger ? "larger" : "default"}/${dark ? "dark" : "light"}`;
                  if (heights.loading !== heights.ready || heights.failed !== heights.ready) {
                    problems.push(`${at}: 줄 높이가 상태마다 다르다 ${JSON.stringify(heights)}`);
                  }
                  if (!dark && !larger) {
                    await tab.setContent(doc(css, korean, { dark, larger }));
                    const ko = await tab.evaluate(() => {
                      const stage = document.querySelector<HTMLElement>('[data-probe="stage"]')!;
                      return { docW: document.documentElement.scrollWidth, vw: window.innerWidth, stageW: stage.scrollWidth, stageClientW: stage.clientWidth };
                    });
                    measured += 1;
                    if (ko.docW > ko.vw || ko.stageW > ko.stageClientW) problems.push(`${at}/ko: 가로 넘침 ${JSON.stringify(ko)}`);
                    if (captureDir) {
                      await tab.screenshot({ path: join(captureDir, `look-ready-${viewport.width}-light-ko-${engine}.png`), fullPage: true });
                    }
                  }
                } finally {
                  await ctx.close();
                }
              }
            }
          }
        } finally {
          await browser.close();
        }
      }
      expect(problems).toEqual([]);
      expect(measured).toBeGreaterThan(0);
    },
    180_000
  );
});

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_SRC = join(HERE, "../..");
const CORE_SRC = join(WEB_SRC, "../../../packages/momo-core/src");

/** 모양 장 하나만 진짜로 띄우는 묶음(진짜 React · 지연 청크는 묶음 안에서 비동기로 풀린다). 글은 번들된 영어다. */
async function liveBundle(): Promise<string> {
  const esbuild = await import("esbuild");
  const built = await esbuild.build({
    absWorkingDir: join(WEB_SRC, ".."),
    stdin: {
      contents: [
        'import { createElement } from "react";',
        'import { createRoot } from "react-dom/client";',
        'import { OnboardingLookStep } from "@/features/welcome/OnboardingLookStep";',
        'createRoot(document.getElementById("root")).render(createElement(OnboardingLookStep, { headingId: "look-heading" }));',
      ].join("\n"),
      resolveDir: WEB_SRC,
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    alias: { "@": WEB_SRC, "@momo/core": CORE_SRC },
    define: {
      "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "test", SSR: false }),
      "import.meta.url": JSON.stringify("https://oort-look.test/app.js"),
      "import.meta.glob": "__viteGlobNoop",
    },
    banner: { js: "var __viteGlobNoop = function () { return {}; };" },
    loader: { ".png": "dataurl", ".webp": "dataurl", ".svg": "dataurl", ".css": "empty", ".woff2": "dataurl" },
    logLevel: "silent",
  });
  const text = built.outputFiles[0]?.text;
  if (!text) throw new Error("esbuild produced no bundle");
  return text;
}

describe("모양 장 — 살아 있는 줄 (#6839)", () => {
  it.skipIf(ENGINES.length === 0)(
    "양 끝 단추가 끝에서 꺼지고, End · Home이 고르며 고른 타일이 줄 안에 보이고, 마우스 끌기는 넘기기만 한다",
    async () => {
      const css = await compileTokensCss([...Object.values(STATES).map((_, i) => markup((Object.keys(STATES) as State[])[i]!)), STAGE_OPEN].flatMap(classesOf));
      const bundle = await liveBundle();
      const playwright = await import("playwright");
      const problems: string[] = [];
      let measured = 0;
      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        try {
          const ctx = await browser.newContext({ viewport: { width: 400, height: 800 }, reducedMotion: "reduce" });
          const page = await ctx.newPage();
          const errors: string[] = [];
          page.on("pageerror", (err) => errors.push(String(err)));
          await page.setContent(
            `<!doctype html><html lang="en" data-theme="light"><head><style>${css}\nhtml, body { margin: 0; }</style></head><body class="bg-canvas text-ink"><div class="onboarding-flow onboarding-canvas text-ink"><div class="onboarding-flow-stage"><div class="onboarding-flow-content" id="root"></div></div></div></body></html>`
          );
          await page.addScriptTag({ content: bundle });
          await page.locator('[data-testid="onboarding-look-themes"][data-status="ready"]').waitFor({ timeout: 30_000 });
          const at = (label: string) => `${engine}: ${label}`;
          const state = () =>
            page.evaluate(() => {
              const reel = document.querySelector<HTMLElement>('[data-testid="onboarding-look-reel"]')!;
              const radios = [...reel.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
              const checked = radios.findIndex((radio) => radio.checked);
              const box = reel.getBoundingClientRect();
              const tile = radios[checked]?.closest("label")?.getBoundingClientRect();
              return {
                prev: document.querySelector<HTMLButtonElement>('[data-testid="onboarding-look-reel-prev"]')!.disabled,
                next: document.querySelector<HTMLButtonElement>('[data-testid="onboarding-look-reel-next"]')!.disabled,
                scrollLeft: reel.scrollLeft,
                overflow: reel.scrollWidth - reel.clientWidth,
                count: radios.length,
                checked,
                tileInside: tile ? tile.left >= box.left - 0.5 && tile.right <= box.right + 0.5 : false,
                box: { left: box.left, right: box.right, top: box.top, bottom: box.bottom },
              };
            });
          const waitFor = (fn: string) => page.waitForFunction(fn, undefined, { timeout: 5_000 }).then(() => true, () => false);

          let s = await state();
          measured += 1;
          if (s.overflow <= 0) problems.push(at(`줄이 넘치지 않는다(${s.count}개)`));
          if (!s.prev || s.next) problems.push(at(`처음: 앞 꺼짐 · 뒤 켜짐이어야 한다 ${JSON.stringify(s)}`));
          if (s.checked !== 0) problems.push(at(`처음 고른 칸 ${s.checked}`));

          await page.getByTestId("onboarding-look-reel-next").click();
          const prevOn = await waitFor('!document.querySelector(\'[data-testid="onboarding-look-reel-prev"]\').disabled');
          if (!prevOn) problems.push(at("뒤 단추를 눌러도 앞 단추가 켜지지 않는다"));

          await page.locator('[data-testid="onboarding-look-reel"] input:checked').focus();
          await page.keyboard.press("End");
          await waitFor('document.querySelector(\'[data-testid="onboarding-look-reel-next"]\').disabled');
          s = await state();
          if (s.checked !== s.count - 1) problems.push(at(`End 뒤 고른 칸 ${s.checked}, 기대 ${s.count - 1}`));
          if (!s.tileInside) problems.push(at(`End로 고른 타일이 줄 밖 ${JSON.stringify(s)}`));
          if (!s.next) problems.push(at("끝에 닿았는데 뒤 단추가 켜져 있다"));

          await page.keyboard.press("Home");
          await waitFor('document.querySelector(\'[data-testid="onboarding-look-reel-prev"]\').disabled');
          s = await state();
          if (s.checked !== 0 || !s.tileInside || !s.prev) problems.push(at(`Home 뒤 ${JSON.stringify(s)}`));

          // 마우스 끌기: 타일 위에서 눌러 왼쪽으로 끈다. 줄은 넘어가고 고른 값은 그대로다.
          const y = s.box.top + (s.box.bottom - s.box.top) / 2;
          await page.mouse.move(s.box.right - 40, y);
          await page.mouse.down();
          await page.mouse.move(s.box.left + 40, y, { steps: 10 });
          await page.mouse.up();
          s = await state();
          if (s.scrollLeft <= 0) problems.push(at(`끌어도 줄이 넘어가지 않는다 ${JSON.stringify(s)}`));
          if (s.checked !== 0) problems.push(at(`끌다 놓은 자리의 타일이 골라졌다(${s.checked})`));

          // 양성 대조: 끈 뒤의 보통 누름은 고른다(삼킴 표지가 남지 않는다).
          const target = await page.evaluate(() => {
            const reel = document.querySelector<HTMLElement>('[data-testid="onboarding-look-reel"]')!;
            const box = reel.getBoundingClientRect();
            const labels = [...reel.querySelectorAll<HTMLElement>("label")];
            const index = labels.findIndex((label, i) => {
              const r = label.getBoundingClientRect();
              return i > 0 && r.left >= box.left + 40 && r.right <= box.right - 40;
            });
            const r = labels[index]!.getBoundingClientRect();
            return { index, x: r.left + r.width / 2, y: r.top + r.height / 3 };
          });
          await page.mouse.click(target.x, target.y);
          s = await state();
          if (s.checked !== target.index) problems.push(at(`끈 뒤 누름이 고르지 못했다 ${s.checked} != ${target.index}`));
          if (errors.length > 0) problems.push(at(`페이지 오류 ${errors.slice(0, 3).join(" / ")}`));
          await ctx.close();
        } finally {
          await browser.close();
        }
      }
      expect(problems).toEqual([]);
      expect(measured).toBeGreaterThan(0);
    },
    180_000
  );
});

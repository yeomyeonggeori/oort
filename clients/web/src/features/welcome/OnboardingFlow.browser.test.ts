import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { createLocaleService, resolveLocaleContext } from "@momo/core/i18n";
import { catalog as enUS } from "@momo/core/i18n/generated/en-US";
import { catalog as esLA } from "@momo/core/i18n/generated/es-419";
import { catalog as frFR } from "@momo/core/i18n/generated/fr-FR";
import { catalog as jaJP } from "@momo/core/i18n/generated/ja-JP";
import { catalog as koKR } from "@momo/core/i18n/generated/ko-KR";
import { catalog as zhHans } from "@momo/core/i18n/generated/zh-Hans";
import { catalog as zhHant } from "@momo/core/i18n/generated/zh-Hant";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";

// =============================================================================
// 들어온 뒤 온보딩 틀 — 실제 엔진 실측 (#6816).
//
// 틀을 정적으로 그려 tokens.css(진짜 컴파일)와 함께 엔진에 먹이고 잰다:
//   (1) 좁은 폭 400 · 가장 큰 글자(`data-font-size="larger"`) · 앱 위 배너가 선 날에도 가로 넘침 0, 아래 줄 · 주 단추가
//       화면 안, 앱 자리가 스크롤되지 않음(틀은 배너 아래 남은 높이를 채운다), 큰 그림 자리 96 정사각.
//       긴 장(에이전트 목록 자리)은 가운데 줄만 스크롤하고 아래 줄은 그대로 화면 안.
//   (2) 일곱 언어에서 환영 · 끝 장 제목이 두 줄을 넘지 않는다(400 · 1100).
//   (3) 큰 그림 자리에 그림이 들어와도(자리보다 큰 그림) 제목 · 설명 · 단축키 줄의 자리가 0px 다르다.
//   (4) 「움직임 줄이기」에서 장 넘김 움직임이 꺼진다(양성 대조: 줄이지 않으면 움직임이 있다).
//   (5) Tab으로 온 주 단추에 초점 고리가 보인다(Chromium — WebKit은 기본 설정에서 Tab이 단추에 서지 않는다).
// OORT_CAPTURE_6816_DIR 이 있으면 장마다 밝게 · 어둡게 · 좁은 폭 캡처를 남긴다(화면 검수용).
// =============================================================================

const slot = vi.hoisted(() => ({
  step: "welcome" as string,
  desktop: true,
  format: null as null | ((key: string, values?: Record<string, string>) => string),
}));

vi.mock("@/app/session", () => ({
  useSession: () => ({ workspaceId: "ws", session: { member: { id: "me", workspaceId: "ws" } } }),
}));
vi.mock("./useWelcomeChannel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./useWelcomeChannel")>();
  return { ...actual, useWelcomeChannelId: () => "" };
});
vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return { ...actual, isDesktop: () => slot.desktop };
});
vi.mock("./onboardingFlowStore", () => ({
  readOnboardingFlowStep: () => slot.step,
  writeOnboardingFlowStep: () => undefined,
  clearOnboardingFlowStep: () => undefined,
  markOnboardingSeenOnThisDevice: () => undefined,
}));
vi.mock("@/i18n/useFormatMessage", () => ({
  useFormatMessage: () => (key: string, values?: Record<string, string>) => slot.format!(key, values),
}));
// 에이전트 연결 장은 긴 장의 자리만 선다(목록이 길어 화면보다 큰 경우).
vi.mock("./FirstAgentStage", async () => {
  const { createElement: h } = await import("react");
  return {
    FirstAgentStage: () =>
      h(
        "section",
        { "data-testid": "first-agent-stage" },
        h("h1", { tabIndex: -1 }, "stage"),
        ...[0, 1, 2, 3].map((i) => h("div", { key: i, className: "h-onboarding-col w-full bg-surface" }))
      ),
  };
});

const { OnboardingFlow } = await import("./OnboardingFlow");

const LOCALES = {
  "en-US": enUS,
  "ko-KR": koKR,
  "ja-JP": jaJP,
  "zh-Hans": zhHans,
  "zh-Hant": zhHant,
  "es-419": esLA,
  "fr-FR": frFR,
} as const;
type Loc = keyof typeof LOCALES;

function applyLocale(loc: Loc): void {
  const service = createLocaleService(resolveLocaleContext(loc, { languages: [loc], timeZone: "UTC" }));
  service.updateContext({ ...service.context, messageLocale: loc, catalog: LOCALES[loc] });
  slot.format = service.formatMessage as (key: string, values?: Record<string, string>) => string;
}

const FACES_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../assets/brand/cometto");

/** 정적 페이지에는 그림을 내주는 곳이 없어서, 코메토 얼굴 그림을 페이지 안에 싣는다(캡처에서 깨진 그림이 서지 않게). */
function inlineFaces(html: string): string {
  return html.replace(/src="[^"]*brand\/cometto\/([a-z0-9-]+)\.webp[^"]*"/g, (_all, name: string) => {
    const bytes = readFileSync(join(FACES_DIR, `${name}.webp`));
    return `src="data:image/webp;base64,${bytes.toString("base64")}"`;
  });
}

function markup(step: string, loc: Loc = "en-US"): string {
  slot.step = step;
  applyLocale(loc);
  return inlineFaces(renderToStaticMarkup(createElement(OnboardingFlow, { onLeave: () => undefined })));
}

const classesOf = (html: string): string[] =>
  [...html.matchAll(/class="([^"]*)"/g)].flatMap((m) => (m[1] ?? "").split(/\s+/)).filter(Boolean);

/** 앱 자리(`main.tsx`)와 같은 두 겹 세로 상자: 배너(있으면 자기 높이) 아래 남은 높이에 틀이 선다. */
const APP_SLOT_OPEN = '<div class="flex h-dvh min-h-0 flex-col">';
const BANNER = '<div data-probe="banner" class="h-control-lg shrink-0 bg-signal-soft"></div>';
const SLOT_OPEN = '<div data-probe="slot" class="min-h-0 flex-1 overflow-y-auto">';

function doc(
  css: string,
  body: string,
  options: { lang?: string; larger?: boolean; banner?: boolean; theme?: "light" | "dark" } = {}
): string {
  const fontSize = options.larger ? ' data-font-size="larger"' : "";
  const theme = options.theme ? ` data-theme="${options.theme}"` : "";
  const framed = `${APP_SLOT_OPEN}${options.banner ? BANNER : ""}${SLOT_OPEN}${body}</div></div>`;
  return `<!doctype html><html lang="${options.lang ?? "en"}"${theme}${fontSize}><head><style>${css}\nhtml, body { margin: 0; }</style></head><body class="bg-canvas text-ink">${framed}</body></html>`;
}

const STEPS = ["welcome", "look", "access", "local-agent", "done"] as const;

/** 장 넘김 움직임이 끝난 뒤에 잰다(움직이는 중의 이동 값은 자리 값이 아니다). */
async function settleAnimations(tab: import("playwright").Page): Promise<void> {
  // 끝없이 도는 돌림(단추의 진행 표시 `spinner-busy`)은 끝이 없어 기다리면 영원히 서므로 빼고, 끝이 있는 움직임만 기다린다.
  await tab.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => Number.isFinite(a.effect?.getComputedTiming().endTime ?? 0))
        .map((a) => a.finished.catch(() => undefined))
    )
  );
}

describe("온보딩 틀 — 엔진 실측 (#6816)", () => {
  it.skipIf(ENGINES.length === 0)(
    "좁은 폭 · 큰 글자에서 넘침 0 · 아래 줄 화면 안, 일곱 언어 제목 두 줄 이하, 그림 자리 이동 0, 움직임 줄이기, 초점 고리",
    async () => {
      slot.desktop = true;
      const pages: Record<string, string> = {};
      for (const step of STEPS) pages[step] = markup(step);
      const localized: Record<string, string> = {};
      for (const loc of Object.keys(LOCALES) as Loc[]) {
        for (const step of ["welcome", "done"]) localized[`${loc}/${step}`] = markup(step, loc);
      }
      // 단추에 초점 고리를 그리는 변형까지 컴파일되게 모든 장의 클래스를 모은다.
      const css = await compileTokensCss(
        [...Object.values(pages), ...Object.values(localized), APP_SLOT_OPEN, BANNER, SLOT_OPEN].flatMap(classesOf)
      );
      const playwright = await import("playwright");
      const captureDir = process.env.OORT_CAPTURE_6816_DIR;
      if (captureDir) mkdirSync(captureDir, { recursive: true });
      const problems: string[] = [];
      let measured = 0;

      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        try {
          // (1) 좁은 폭 · 가장 큰 글자 · 낮은 창.
          for (const viewport of [
            { width: 400, height: 640 },
            { width: 1100, height: 760 },
          ]) {
            for (const [larger, banner] of [
              [false, false],
              [true, false],
              [false, true],
              [true, true],
            ] as const) {
              // 자리는 움직임이 끝난 값으로 잰다(움직임 줄이기 = 같은 끝 자리, 기다림 없음).
              const ctx = await browser.newContext({ viewport, reducedMotion: "reduce" });
              try {
                const tab = await ctx.newPage();
                for (const step of STEPS) {
                  await tab.setContent(doc(css, pages[step]!, { larger, banner }));
                  await settleAnimations(tab);
                  const m = await tab.evaluate(() => {
                    const flow = document.querySelector<HTMLElement>('[data-testid="onboarding-flow"]')!;
                    const stage = document.querySelector<HTMLElement>('[data-testid="onboarding-flow-stage"]')!;
                    const foot = document.querySelector<HTMLElement>('[data-testid="onboarding-flow-foot"]')!.getBoundingClientRect();
                    const next = document.querySelector<HTMLElement>('[data-testid="onboarding-flow-next"]')!.getBoundingClientRect();
                    const slotEl = document.querySelector<HTMLElement>('[data-probe="slot"]')!;
                    const art = document.querySelector<HTMLElement>('[data-testid="onboarding-flow-art"]')?.getBoundingClientRect();
                    return {
                      slotScroll: slotEl.scrollHeight - slotEl.clientHeight,
                      art: art ? [art.width, art.height] : null,
                      vw: window.innerWidth,
                      vh: window.innerHeight,
                      docW: document.documentElement.scrollWidth,
                      flowW: flow.scrollWidth,
                      stageW: stage.scrollWidth,
                      stageClientW: stage.clientWidth,
                      foot: { top: foot.top, bottom: foot.bottom },
                      next: { top: next.top, bottom: next.bottom, left: next.left, right: next.right, h: next.height },
                    };
                  });
                  measured += 1;
                  const at = `${engine}/${viewport.width}x${viewport.height}/${larger ? "larger" : "default"}${banner ? "/banner" : ""}/${step}`;
                  if (m.slotScroll > 0) problems.push(`${at}: 앱 자리가 ${m.slotScroll}px 스크롤된다(틀이 남은 높이를 넘음)`);
                  if (m.art !== null && (m.art[0] !== 96 || m.art[1] !== 96)) problems.push(`${at}: 큰 그림 자리 ${m.art.join("×")}, 기대 96`);
                  if (m.docW > m.vw) problems.push(`${at}: 문서 가로 넘침 ${m.docW} > ${m.vw}`);
                  if (m.flowW > m.vw) problems.push(`${at}: 틀 가로 넘침 ${m.flowW} > ${m.vw}`);
                  if (m.stageW > m.stageClientW) problems.push(`${at}: 장 가로 넘침 ${m.stageW} > ${m.stageClientW}`);
                  if (m.foot.bottom > m.vh + 0.5 || m.foot.top < 0) problems.push(`${at}: 아래 줄이 화면 밖 ${JSON.stringify(m.foot)}`);
                  if (m.next.bottom > m.vh + 0.5 || m.next.top < 0 || m.next.left < 0 || m.next.right > m.vw + 0.5 || m.next.h <= 0) {
                    problems.push(`${at}: 주 단추가 화면 밖 ${JSON.stringify(m.next)}`);
                  }
                }
              } finally {
                await ctx.close();
              }
            }
          }

          // (2) 일곱 언어 제목 두 줄 이하.
          for (const width of [400, 1100]) {
            const ctx = await browser.newContext({ viewport: { width, height: 760 }, reducedMotion: "reduce" });
            try {
              const tab = await ctx.newPage();
              for (const [key, body] of Object.entries(localized)) {
                await tab.setContent(doc(css, body, { lang: key.split("/")[0] }));
                await settleAnimations(tab);
                const lines = await tab.evaluate(() => {
                  const h = document.querySelector<HTMLElement>("h1")!;
                  return h.getBoundingClientRect().height / parseFloat(getComputedStyle(h).lineHeight);
                });
                measured += 1;
                if (lines > 2.05) problems.push(`${engine}/${width}/${key}: 제목 ${lines.toFixed(2)}줄`);
              }
            } finally {
              await ctx.close();
            }
          }

          // (3) 그림 자리: 자리보다 큰 그림이 들어와도 둘레가 움직이지 않는다.
          {
            const ctx = await browser.newContext({ viewport: { width: 400, height: 760 }, reducedMotion: "reduce" });
            try {
              const tab = await ctx.newPage();
              await tab.setContent(doc(css, pages.done!));
              await settleAnimations(tab);
              const read = () =>
                tab.evaluate(() => {
                  const r = (sel: string) => {
                    const b = document.querySelector(sel)!.getBoundingClientRect();
                    return [b.x, b.y, b.width, b.height];
                  };
                  return {
                    slot: r("[data-objet]"),
                    title: r("h1"),
                    sub: r(".onboarding-flow-sub"),
                    keys: r('[data-testid="onboarding-done-shortcuts"]'),
                  };
                });
              const before = await read();
              await tab.evaluate(() => {
                const objet = document.querySelector<HTMLElement>("[data-objet]")!;
                const layer = document.createElement("div");
                layer.className = "absolute inset-0";
                const art = document.createElement("div");
                art.className = "h-onboarding-col w-onboarding-col bg-signal-soft";
                layer.append(art);
                objet.append(layer);
                objet.setAttribute("data-objet-art", "on");
              });
              const after = await read();
              measured += 1;
              if (before.slot[2] !== 96 || before.slot[3] !== 96) problems.push(`${engine}: 그림 자리 크기 ${before.slot.join(",")}`);
              if (JSON.stringify(before) !== JSON.stringify(after)) {
                problems.push(`${engine}: 그림이 들어오자 자리가 움직였다 ${JSON.stringify({ before, after })}`);
              }
            } finally {
              await ctx.close();
            }
          }

          // (4) 움직임 줄이기 · (5) 초점 고리.
          for (const reducedMotion of ["reduce", "no-preference"] as const) {
            const ctx = await browser.newContext({ viewport: { width: 1100, height: 760 }, reducedMotion });
            try {
              const tab = await ctx.newPage();
              await tab.setContent(doc(css, pages.welcome!));
              const anim = await tab.evaluate(
                () => getComputedStyle(document.querySelector(".onboarding-transition-content")!).animationName
              );
              measured += 1;
              if (reducedMotion === "reduce" && anim !== "none") problems.push(`${engine}: 움직임 줄이기인데 ${anim}`);
              if (reducedMotion === "no-preference" && anim === "none") problems.push(`${engine}: 양성 대조 실패 — 줄이지 않아도 움직임이 없다`);
              if (reducedMotion === "no-preference" && engine === "chromium") {
                await tab.focus('[data-testid="onboarding-flow-skip"]');
                await tab.keyboard.press("Tab");
                const ring = await tab.evaluate(() => {
                  const el = document.activeElement as HTMLElement;
                  const s = getComputedStyle(el);
                  return { id: el.getAttribute("data-testid"), style: s.outlineStyle, width: parseFloat(s.outlineWidth) };
                });
                if (ring.id !== "onboarding-flow-next") problems.push(`${engine}: 건너뛰기 다음 Tab이 ${ring.id}`);
                if (ring.style === "none" || !(ring.width > 0)) problems.push(`${engine}: 초점 고리 없음 ${JSON.stringify(ring)}`);
              }
            } finally {
              await ctx.close();
            }
          }

          // (6) 테마 전환(밝게/어둡게): 첫 화면과 마지막 단계의 표면·글자 색이 바뀌고 좁은 폭·큰 글자에서도 넘치지 않는다.
          for (const step of ["welcome", "done"] as const) {
            const surfaceSel = step === "welcome" ? ".onboarding-flow-peek-item" : ".onboarding-flow-keys";
            const seen: Record<"light" | "dark", { title: string; surface: string }> = {
              light: { title: "", surface: "" },
              dark: { title: "", surface: "" },
            };
            for (const theme of ["light", "dark"] as const) {
              const ctx = await browser.newContext({
                viewport: { width: 400, height: 640 },
                colorScheme: theme,
                reducedMotion: "reduce",
              });
              try {
                const tab = await ctx.newPage();
                await tab.setContent(doc(css, pages[step]!, { larger: true, theme }));
                await settleAnimations(tab);
                const m = await tab.evaluate((sel) => {
                  const stage = document.querySelector<HTMLElement>('[data-testid="onboarding-flow-stage"]')!;
                  const title = document.querySelector<HTMLElement>(".onboarding-flow-title")!;
                  const surface = document.querySelector<HTMLElement>(sel)!;
                  const next = document.querySelector<HTMLElement>('[data-testid="onboarding-flow-next"]')!.getBoundingClientRect();
                  return {
                    vw: window.innerWidth,
                    vh: window.innerHeight,
                    docW: document.documentElement.scrollWidth,
                    stageW: stage.scrollWidth - stage.clientWidth,
                    nextOut: next.bottom > window.innerHeight + 0.5 || next.top < 0,
                    titleColor: getComputedStyle(title).color,
                    surfaceBg: getComputedStyle(surface).backgroundColor,
                  };
                }, surfaceSel);
                measured += 1;
                const at = `${engine}/${theme}/${step}`;
                if (m.docW > m.vw) problems.push(`${at}: 문서 가로 넘침 ${m.docW} > ${m.vw}`);
                if (m.stageW > 0) problems.push(`${at}: 장 가로 넘침 ${m.stageW}`);
                if (m.nextOut) problems.push(`${at}: 주 단추가 화면 밖`);
                seen[theme] = { title: m.titleColor, surface: m.surfaceBg };
              } finally {
                await ctx.close();
              }
            }
            if (seen.light.title === seen.dark.title) {
              problems.push(`${engine}/${step}: 테마 전환에도 제목 색이 같다 ${seen.light.title}`);
            }
            if (seen.light.surface === seen.dark.surface) {
              problems.push(`${engine}/${step}: 테마 전환에도 표면 색이 같다 ${seen.light.surface}`);
            }
          }

          if (captureDir) {
            for (const colorScheme of ["light", "dark"] as const) {
              for (const width of [400, 1100]) {
                const ctx = await browser.newContext({ viewport: { width, height: 760 }, colorScheme, reducedMotion: "reduce" });
                try {
                  const tab = await ctx.newPage();
                  for (const step of ["welcome", "done"] as const) {
                    for (const loc of ["ko-KR", "en-US"] as const) {
                      await tab.setContent(doc(css, localized[`${loc}/${step}`]!, { lang: loc }));
                      await tab.screenshot({ path: join(captureDir, `flow-${step}-${loc}-${width}-${colorScheme}-${engine}.png`) });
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

      expect(measured).toBeGreaterThan(0);
      expect(problems).toEqual([]);
    },
    240_000
  );
});

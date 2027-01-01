// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { FIXTURE_EXPRESSIONS, FIXTURE_MEMBER_ID, FIXTURE_WORKSPACE_ID } from "@momo/core/features/expressions/fixtures";
import { FIXTURE_MEDIA } from "@momo/core/features/expressions/fixtureMedia";
import { createLocaleService, loadMessageCatalog, resolveLocaleContext } from "@momo/core/i18n";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { LocaleContext } from "@/i18n/localeContext";
import type { AppLocale } from "@/i18n/localeStore";
import { ExpressionStore } from "@/features/expressions/ExpressionStore";
import { ExpressionsContext } from "@/features/expressions/context";
import type { ExpressionTransport } from "@/features/expressions/transport";
import { ComposerExpressionPlate } from "@/features/expressions/ComposerExpressionPlate";

// =============================================================================
// 고른 이모티콘의 판 (#8110, 시안 A 「떠 있는 판」). 채널 입력창과 스레드 입력창이 같은 부품을 쓰므로 한 번만 잰다.
//
// 어두운 반투명 판 232×142 에 그림 160 이 서서 위로 18 넘고, ☆ · ✕ · 돋보기가 28 원으로 모서리에 있다(누르는 자리는 44). 키 작은 창(640 미만)에서는 판이 112 로 낮아진다.
// jsdom 은 레이아웃을 못 재므로 진짜 부품을 jsdom 에서 한 번 그려 마크업을 얻고, `tokens.css` 를 Tailwind 로 컴파일한 CSS 와 `expressions.css` 를 실제 엔진에 먹여
// 「브라우저가 계산한 값」을 잰다(`composerRailReservation.browser.test.ts` 와 같은 방법).
// 사보타주: `expressions.css` 의 `.expression-plate` 규칙을 걷거나 단추의 `expression-hit` 을 빼면 이 시험이 붉다.
// =============================================================================

const STYLES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "expressions");
const EXPRESSIONS_CSS = readFileSync(join(STYLES_DIR, "expressions.css"), "utf8");

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let mountedRoot: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  host?.remove();
  host = null;
});

const STILL = { small: { ...FIXTURE_MEDIA.png.image }, large: { ...FIXTURE_MEDIA.png.image }, thumb: { ...FIXTURE_MEDIA.png.image } };
const CHEERS = { ...FIXTURE_EXPRESSIONS[1], id: "00000000-0000-4000-8000-000000000051", name: "cheers_still", displayName: "건배", tags: ["축하"], media: STILL };

function transport(): ExpressionTransport {
  return {
    async json() {
      return { workspaceId: FIXTURE_WORKSPACE_ID, version: "9", baseVersion: null, reset: true, addPolicy: "members", items: [CHEERS] };
    },
    async image() {
      return `data:image/png;base64,${FIXTURE_MEDIA.png.bodyBase64}`;
    },
  };
}

async function koLocale(): Promise<AppLocale> {
  const context = resolveLocaleContext("ko-KR", { languages: ["ko-KR"], timeZone: "Asia/Seoul" });
  const service = createLocaleService({ ...context, catalog: await loadMessageCatalog("ko-KR") });
  return { service, getSnapshot: () => service.context, subscribe: () => () => undefined } as unknown as AppLocale;
}

/** 판을 한 번 그려 마크업을 얻는다. 그림이 도착(디코드)한 뒤의 모습이다. */
async function previewHtml(gone: boolean): Promise<string> {
  const store = new ExpressionStore(FIXTURE_WORKSPACE_ID, FIXTURE_MEMBER_ID, transport());
  await store.refresh();
  const locale = await koLocale();
  host = document.createElement("div");
  document.body.append(host);
  mountedRoot = createRoot(host);
  await act(async () => {
    mountedRoot?.render(
      createElement(
        LocaleContext.Provider,
        { value: locale },
        createElement(
          ExpressionsContext.Provider,
          { value: store },
          createElement(ComposerExpressionPlate, { expression: CHEERS, gone, from: { current: null }, similarOpen: false, onDrop: () => undefined, onDismiss: () => undefined, testId: "composer-expression-preview" })
        )
      )
    );
  });
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  const html = host.innerHTML;
  act(() => mountedRoot?.unmount());
  mountedRoot = null;
  host.remove();
  host = null;
  return html;
}

const classesOf = (html: string) =>
  [...html.matchAll(/class="([^"]*)"/g)].flatMap((m) => (m[1] ?? "").split(/\s+/)).filter(Boolean);

/** 판이 서는 자리와 같은 세로 기둥 한 칸. 위로 넘는 그림이 잘리지 않게 위를 비운다. */
function page(css: string, markup: string): string {
  return `<!doctype html><html lang="ko"><head><style>${css}\n${EXPRESSIONS_CSS}\nhtml, body { margin: 0; }\n#slot { display: flex; flex-direction: column; padding-top: 80px; }</style></head><body class="bg-surface text-ink"><div id="slot">${markup}</div></body></html>`;
}

/** 단추 색과 판 색의 대비를 재려고 바탕까지 겹쳐 셈한다. */
type Rgba = [number, number, number, number];
const over = (top: Rgba, under: Rgba): Rgba => [0, 1, 2].map((i) => top[i]! * top[3] + under[i]! * (1 - top[3])).concat(1) as unknown as Rgba;
const light = ([r, g, b]: Rgba) => [r, g, b].map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i]!, 0);
const contrast = (a: Rgba, b: Rgba) => {
  const [hi, lo] = [light(a), light(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};

describe("고른 이모티콘의 판은 시안의 크기다 (#8110)", () => {
  it.skipIf(ENGINES.length === 0)("판 232×142 에 그림 160 이 위로 18 넘고, 단추는 28 원에 누르는 자리 44 이며 글리프가 읽힌다 (라이트 · 다크, 넓은 창 · 폰 폭 · 키 작은 창)", async () => {
    const html = await previewHtml(false);
    const css = await compileTokensCss(classesOf(html));
    const playwright = await import("playwright");
    const problems: string[] = [];
    for (const engine of ENGINES) {
      const browser = await playwright[engine].launch();
      try {
        for (const colorScheme of ["light", "dark"] as const) {
          for (const { width, height, plate, picture } of [
            { width: 1280, height: 800, plate: 142, picture: 160 },
            { width: 402, height: 800, plate: 142, picture: 160 },
            { width: 720, height: 480, plate: 112, picture: 124 },
          ]) {
            const ctx = await browser.newContext({ viewport: { width, height }, colorScheme });
            try {
              const p = await ctx.newPage();
              await p.setContent(page(css, html));
              await p.evaluate(() => document.getAnimations().forEach((animation) => animation.finish()));
              const m = await p.evaluate(() => {
                const rect = (el: Element) => {
                  const r = el.getBoundingClientRect();
                  return { x: r.x, y: r.y, w: r.width, h: r.height };
                };
                // 어떤 색 표기든 화면의 값으로 바꾼다.
                const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
                const channels = (color: string) => {
                  canvas.clearRect(0, 0, 1, 1);
                  canvas.fillStyle = color;
                  canvas.fillRect(0, 0, 1, 1);
                  const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data;
                  return [r, g, b, a! / 255];
                };
                const plate = document.querySelector('[data-testid="composer-expression-preview"]')!;
                return {
                  plate: rect(plate),
                  surface: channels(getComputedStyle(plate).backgroundColor),
                  page: channels(getComputedStyle(document.body).backgroundColor),
                  picture: rect(plate.querySelector("img")!),
                  buttons: [...plate.querySelectorAll("button")].map((button) => {
                    const box = rect(button);
                    const at = (dx: number) => document.elementFromPoint(box.x + box.w / 2 + dx, box.y + box.h / 2)?.closest("button") === button;
                    return { box, at: ["top", "bottom", "left", "right"].filter((side) => button.parentElement!.classList.contains(`${side}-corner`)).join("-"), hit: at(21) && at(-21), ink: channels(getComputedStyle(button).color), fill: channels(getComputedStyle(button).backgroundColor) };
                  }),
                };
              });
              const at = `${engine} ${colorScheme} ${width}×${height}`;
              if (Math.abs(m.plate.w - 232) > 0.51 || Math.abs(m.plate.h - plate) > 0.51) problems.push(`${at}: 판 ${m.plate.w}×${m.plate.h}`);
              if (Math.abs(m.plate.x + m.plate.w / 2 - width / 2) > 0.51) problems.push(`${at}: 판이 가운데가 아니다`);
              if (Math.abs(m.picture.w - picture) > 0.51 || Math.abs(m.plate.y - m.picture.y - (picture - plate)) > 0.51) problems.push(`${at}: 그림 ${m.picture.w}, 위로 ${m.plate.y - m.picture.y}`);
              if (m.buttons.length !== 2) problems.push(`${at}: 단추 ${m.buttons.length}개`);
              for (const { box, at: corner, hit, ink, fill } of m.buttons) {
                const x = corner.endsWith("left") ? box.x - m.plate.x : m.plate.x + m.plate.w - box.x - box.w;
                const y = corner.startsWith("top") ? box.y - m.plate.y : m.plate.y + m.plate.h - box.y - box.h;
                if (Math.abs(x - 8) > 0.51 || Math.abs(y - 8) > 0.51) problems.push(`${at}: ${corner} 단추가 모서리에서 ${x} · ${y}`);
                if (Math.abs(box.w - 28) > 0.51 || Math.abs(box.h - 28) > 0.51) problems.push(`${at}: 단추 ${box.w}×${box.h}`);
                if (!hit) problems.push(`${at}: 누르는 자리가 44 보다 좁다`);
                const under = over(m.surface as Rgba, m.page as Rgba);
                const ratio = contrast(ink as Rgba, over(fill as Rgba, under));
                if (ratio < 4.5) problems.push(`${at}: 글리프 대비 ${ratio.toFixed(2)}`);
              }
              if (contrast(over(m.surface as Rgba, m.page as Rgba), m.page as Rgba) < 1.2) problems.push(`${at}: 판이 바탕과 갈리지 않는다`);
            } finally {
              await ctx.close();
            }
          }
        }
      } finally {
        await browser.close();
      }
    }
    expect(problems).toEqual([]);
  }, 120_000);

  it.skipIf(ENGINES.length === 0)("그림을 더는 쓸 수 없을 때(`gone`)도 판의 크기는 그대로고 문장이 판 안에 든다", async () => {
    const gone = await previewHtml(true);
    const css = await compileTokensCss(classesOf(gone));
    const playwright = await import("playwright");
    for (const engine of ENGINES) {
      const browser = await playwright[engine].launch();
      try {
        const p = await browser.newPage({ viewport: { width: 402, height: 480 } });
        await p.setContent(page(css, gone));
        const fits = await p.evaluate(() => {
          const line = document.querySelector('[data-testid="composer-expression-preview-gone"]')!;
          return { height: document.querySelector('[data-testid="composer-expression-preview"]')!.getBoundingClientRect().height, over: line.scrollHeight - line.clientHeight };
        });
        expect(fits, engine).toEqual({ height: 112, over: 0 });
      } finally {
        await browser.close();
      }
    }
  }, 120_000);
});

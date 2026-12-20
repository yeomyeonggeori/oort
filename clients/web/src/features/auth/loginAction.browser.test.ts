// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { compileTokensCss, ENGINES, type EngineName } from "@/design/appearance/compileTokensTestKit";

vi.mock("@/i18n/useFormatMessage", async () => {
  const { koreanFormatMessage } = await import("@/testing/koLocale");
  return { useFormatMessage: () => koreanFormatMessage };
});
vi.mock("@/lib/tauri", () => ({
  isDesktop: () => true,
  appVersion: () => Promise.resolve("0.1.47"),
  desktopUpdater: { check: vi.fn(), install: vi.fn(), relaunch: vi.fn(), onProgress: vi.fn(async () => () => undefined) },
}));

import { SessionNotice } from "@/app/SessionNotice";
import { InlineBanner } from "@/features/common/States";
import { UpdateNotice } from "@/features/updates/UpdateNotice";
import { resetUpdateStoreForTest, seedUpdateStateForTest } from "@/features/updates/store";
import { clearSessionNotices, markBootUnreachableNotice } from "@/lib/sessionNotice";

// =============================================================================
// 로그인 안내 줄의 단추에는 그림자가 없다(#7065, 위쪽 띠 시안 12-11 B-2 · C-1 ~ C-3의 `.osm`).
//
// 서버 연결 실패 안내의 「다시 시도」와 같은 부품(`LoginNoticeRow`)을 쓰는 업데이트 단추를 실제 엔진에 올려, 기본 · 가리킴 ·
// 재시도 중 세 상태와 키보드 초점에서 계산한 `box-shadow`에 보이는 층(알파 > 0 · 길이가 0이 아닌 층)이 0개인지 잰다.
// 대조군은 그대로여야 한다: 안내 줄 자체의 그림자(`--elevation-rest`)와 공용 `InlineBanner` band의 기본 단추 그림자,
// 두 줄의 바탕 · 테두리 · 반경. 마크업은 jsdom에서 실제 부품으로 그리고, CSS는 `tokens.css` 컴파일 + 이 폴더의 규칙 파일이다.
// 엔진이 없으면 경고를 남기고 건너뛴다(다른 브라우저 시험과 같은 규약) — 건너뛴 칸은 통과가 아니다.
// =============================================================================

const HERE = dirname(fileURLToPath(import.meta.url));
const NOTICE_CSS = readFileSync(join(HERE, "loginNotice.css"), "utf8");

const RETRY_ROW = '[data-testid="boot-unreachable-notice"]';
const UPDATE_ROW = '[data-testid="connect-update-notice"]';
const CONTROL_ROW = '[data-testid="control-band"]';
const RETRY = `${RETRY_ROW} > button`;
const UPDATE = `${UPDATE_ROW} > button`;
const CONTROL = `${CONTROL_ROW} > button`;
const PROBES = '<div data-probe="surface" class="bg-surface"></div><div data-probe="warn" class="bg-warn-soft"></div><div data-probe="lg" class="rounded-lg"></div>';

/** 계산한 `box-shadow`에서 보이는 층의 수. 투명한 층(알파 0)과 길이가 모두 0인 층은 세지 않는다. */
function visibleShadowLayers(value: string): number {
  if (value === "" || value === "none") return 0;
  return value.split(/,(?![^(]*\))/).filter((layer) => {
    const color = layer.match(/(?:rgba?|hsla?|oklab|oklch|lab|lch|color)\([^)]*\)|transparent/)?.[0] ?? "";
    const lengths = (layer.replace(color, "").match(/-?[\d.]+px/g) ?? []).map(Number.parseFloat);
    return colorAlpha(color) > 0 && lengths.some((n) => n !== 0);
  }).length;
}

function colorAlpha(color: string): number {
  if (color === "") return 1;
  if (color === "transparent") return 0;
  const slash = color.match(/\/\s*([\d.]+)(%?)\s*\)$/);
  if (slash) return Number.parseFloat(slash[1]!) / (slash[2] ? 100 : 1);
  const parts = color.slice(color.indexOf("(") + 1, -1).split(",");
  return parts.length === 4 ? Number.parseFloat(parts[3]!) : 1;
}

type Snapshot = { idle: string; busy: string; retryCalls: number; busyCalls: number };
let snapshot: Snapshot | null = null;
let css = "";
const browsers = new Map<EngineName, Browser>();

async function renderScene(): Promise<Snapshot> {
  markBootUnreachableNotice();
  seedUpdateStateForTest({
    kind: "available",
    update: { version: "0.1.48", currentVersion: "0.1.47", notes: "", publishedAt: "2026-12-11T09:00:00Z" },
  });
  let settle: () => void = () => undefined;
  const onRetryRestore = vi.fn(() => new Promise<void>((resolve) => (settle = resolve)));
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      createElement(
        "div",
        { className: "flex flex-col gap-4 p-4" },
        createElement(UpdateNotice),
        createElement(SessionNotice, { onRetryRestore }),
        // 대조군: 다른 화면의 기본 band와 같은 꼴(설정 `CohostedAgentCard`의 확인 실패 띠 — 면 · 단추 클래스를 넘기지 않음).
        createElement(InlineBanner, {
          variant: "band",
          tone: "warn",
          message: "확인하지 못했어요.",
          actionLabel: "다시 시도",
          onAction: () => undefined,
          testId: "control-band",
        })
      )
    );
    await Promise.resolve();
  });
  const idle = host.innerHTML;
  const retry = host.querySelector<HTMLButtonElement>(RETRY);
  if (!retry) throw new Error("다시 시도 단추가 없어요");
  await act(async () => retry.click());
  const retryCalls = onRetryRestore.mock.calls.length;
  const busy = host.innerHTML;
  await act(async () => host.querySelector<HTMLButtonElement>(RETRY)?.click());
  const busyCalls = onRetryRestore.mock.calls.length;
  await act(async () => {
    settle();
    await Promise.resolve();
  });
  act(() => root.unmount());
  host.remove();
  clearSessionNotices();
  resetUpdateStoreForTest();
  return { idle, busy, retryCalls, busyCalls };
}

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  snapshot = await renderScene();
  if (ENGINES.length === 0) return;
  const classes = [...`${snapshot.idle}${snapshot.busy}${PROBES}`.matchAll(/class="([^"]*)"/g)].flatMap((m) =>
    (m[1] ?? "").replaceAll("&amp;", "&").split(/\s+/)
  );
  css = `${await compileTokensCss([...classes, "bg-canvas", "text-ink"])}\n${NOTICE_CSS}`;
  const playwright = await import("playwright");
  for (const engine of ENGINES) browsers.set(engine, await playwright[engine].launch());
}, 120_000);

afterAll(async () => {
  for (const browser of browsers.values()) await browser.close();
  browsers.clear();
});

async function open(engine: EngineName, scheme: "light" | "dark", body: string): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = await browsers.get(engine)!.newContext({ viewport: { width: 720, height: 600 }, locale: "ko-KR" });
  const page = await context.newPage();
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: scheme });
  await page.setContent(
    `<!doctype html><html lang="ko" data-theme="${scheme}" data-focus-modality="keyboard"><head><style>${css}\nhtml, body { margin: 0; }</style></head><body class="bg-canvas text-ink">${body}${PROBES}</body></html>`
  );
  return { page, close: () => context.close() };
}

const look = (page: Page, selector: string) =>
  page.$eval(selector, (el) => {
    const cs = getComputedStyle(el);
    return {
      shadow: cs.boxShadow,
      bg: cs.backgroundColor,
      radius: cs.borderTopLeftRadius,
      border: `${cs.borderTopWidth} ${cs.borderTopStyle}`,
      outline: `${cs.outlineWidth} ${cs.outlineStyle}`,
    };
  });

describe("로그인 안내 줄 단추의 그림자 (#7065)", () => {
  it("안내 줄 부품이 단추 규칙 파일을 싣고, 다시 시도 한 번에 호출은 1건이다", () => {
    expect(readFileSync(join(HERE, "connectParts.tsx"), "utf8")).toMatch(/^import "\.\/loginNotice\.css";$/m);
    expect(snapshot?.retryCalls).toBe(1);
    expect(snapshot?.busyCalls).toBe(1);
    expect(snapshot?.busy).toContain('aria-busy="true"');
  });

  it("그림자 층 세기는 투명한 층과 길이 0인 층을 세지 않는다", () => {
    // 엔진이 돌려주는 계산 값의 모양 그대로다(색을 칠하는 자리가 아니다).
    const cases: Array<[string, number]> = [
      ["none", 0],
      ["rgba(0, 0, 0, 0) 0px 0px 0px 0px, rgba(40, 30, 20, 0.05) 0px 1px 2px 0px", 1], // design-preflight-allow: 계산한 box-shadow 값의 모양
      ["rgba(255, 255, 255, 0.04) 0px 1px 0px 0px inset", 1], // design-preflight-allow: 계산한 box-shadow 값의 모양
      ["oklab(0 0 0 / 0.1) 0px 1px 3px 0px, rgb(0 0 0 / 0) 0px 8px 24px -10px", 1], // design-preflight-allow: 계산한 box-shadow 값의 모양
    ];
    for (const [value, layers] of cases) expect(visibleShadowLayers(value), value).toBe(layers);
  });

  // 엔진 칸은 늘 넷이다: 엔진이 없으면 건너뜀으로 보인다(통과가 아니다).
  for (const engine of ["webkit", "chromium"] as const) {
    for (const scheme of ["light", "dark"] as const) {
      it.skipIf(!ENGINES.includes(engine))(`${engine} ${scheme}: 단추 그림자 0(기본 · 가리킴 · 초점 · 재시도 중), 줄과 공용 band는 그대로`, async () => {
        const idle = await open(engine, scheme, snapshot!.idle);
        try {
          const { page } = idle;
          for (const selector of [RETRY, UPDATE]) {
            expect(visibleShadowLayers((await look(page, selector)).shadow), `${selector} 기본`).toBe(0);
            expect((await look(page, selector)).border, `${selector} 테두리`).toBe("1px solid");
          }
          // 대조군: 안내 줄 자체와 공용 band의 기본 단추는 그림자가 남는다.
          for (const selector of [RETRY_ROW, UPDATE_ROW, CONTROL]) {
            expect(visibleShadowLayers((await look(page, selector)).shadow), `${selector} 대조`).toBeGreaterThan(0);
          }
          const [surface, warn, lg] = await Promise.all(["surface", "warn", "lg"].map((p) => look(page, `[data-probe="${p}"]`)));
          for (const selector of [RETRY_ROW, UPDATE_ROW]) {
            const row = await look(page, selector);
            expect([row.bg, row.radius, row.border], selector).toEqual([surface!.bg, lg!.radius, "0px solid"]);
          }
          const control = await look(page, CONTROL_ROW);
          expect([control.bg, control.radius, control.border]).toEqual([warn!.bg, lg!.radius, "0px solid"]);

          for (const selector of [RETRY, UPDATE]) {
            await page.hover(selector);
            expect(visibleShadowLayers((await look(page, selector)).shadow), `${selector} 가리킴`).toBe(0);
          }
          await page.mouse.move(0, 0);
          for (const selector of [UPDATE, RETRY]) {
            for (let i = 0; i < 5 && !(await page.$eval(selector, (el) => el === document.activeElement)); i += 1) {
              await page.keyboard.press(engine === "webkit" ? "Alt+Tab" : "Tab");
            }
            const focused = await look(page, selector);
            expect(focused.outline, `${selector} 초점 고리`).toBe("2px solid");
            expect(visibleShadowLayers(focused.shadow), `${selector} 초점`).toBe(0);
          }
        } finally {
          await idle.close();
        }
        const busy = await open(engine, scheme, snapshot!.busy);
        try {
          expect(await busy.page.$eval(RETRY, (el) => el.getAttribute("aria-busy"))).toBe("true");
          expect(visibleShadowLayers((await look(busy.page, RETRY)).shadow), "재시도 중").toBe(0);
        } finally {
          await busy.close();
        }
      }, 60_000);
    }
  }
});

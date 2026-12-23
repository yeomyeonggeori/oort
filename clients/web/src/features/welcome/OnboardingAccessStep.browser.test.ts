import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { createLocaleService, resolveLocaleContext } from "@momo/core/i18n";
import { catalog as enUS } from "@momo/core/i18n/generated/en-US";
import { catalog as koKR } from "@momo/core/i18n/generated/ko-KR";
import { LOCAL_TOOL_IDS, type LocalToolProbe } from "@momo/core/features/hostedAgents/detect";
import { compileTokensCss, ENGINES } from "@/design/appearance/compileTokensTestKit";
import { ObjetFrame } from "@/design/objet/ObjetSlot";
import type { OnboardingAccessFixture } from "./OnboardingAccessStep";
import { captureShot } from "@/testing/screenshot";

// =============================================================================
// 온보딩 O3 「연동과 권한」 — 실제 엔진 실측 · 캡처 (#7438).
//
// (1) 상태 넷(scanning · error · empty · ready) × 밝게 · 어둡게 · 좁은 폭(400)에서
//     가로 넘침 0 · 모든 단추가 화면 안에 남음.
// (2) 큰 그림 자리에 그림이 있을 때와 없을 때 화면 높이 · 단추 자리 차이 0px.
// (3) OORT_CAPTURE_7438_DIR이 있으면 상태 넷 × 밝게 · 어둡게 · 좁은 폭 캡처를 남긴다.
// =============================================================================

const slot = vi.hoisted(() => ({
  format: null as null | ((key: string, values?: Record<string, string>) => string),
}));

vi.mock("@/i18n/useFormatMessage", () => ({
  useFormatMessage: () => (key: string, values?: Record<string, string>) => slot.format!(key, values),
}));

const { OnboardingAccessStep } = await import("./OnboardingAccessStep");

function applyLocale(loc: "ko-KR" | "en-US"): void {
  const service = createLocaleService(resolveLocaleContext(loc, { languages: [loc], timeZone: "UTC" }));
  service.updateContext({
    ...service.context,
    messageLocale: loc,
    catalog: loc === "ko-KR" ? koKR : enUS,
  });
  slot.format = service.formatMessage as (key: string, values?: Record<string, string>) => string;
}

function probesWith(installed: readonly string[]): LocalToolProbe[] {
  return LOCAL_TOOL_IDS.map((id) => ({
    id,
    installed: installed.includes(id),
    auth: "unknown",
  }));
}

const FIXTURES: Readonly<Record<"scanning" | "error" | "empty" | "ready", OnboardingAccessFixture>> = {
  scanning: { scanning: true, failed: false, probes: null },
  error: { scanning: false, failed: true, probes: null },
  empty: { scanning: false, failed: false, probes: probesWith([]) },
  ready: { scanning: false, failed: false, probes: probesWith(["claude", "grok"]) },
};

const classesOf = (html: string): string[] =>
  [...html.matchAll(/class="([^"]*)"/g)].flatMap((m) => (m[1] ?? "").split(/\s+/)).filter(Boolean);

function renderCard(fixture: OnboardingAccessFixture, blankArt = false): string {
  return renderToStaticMarkup(
    createElement(
      "div",
      { className: "onboarding-flow onboarding-canvas text-ink" },
      createElement(
        "div",
        { className: "onboarding-flow-stage" },
        createElement(
          "div",
          { className: "onboarding-flow-content" },
          createElement(OnboardingAccessStep, {
            headingId: "onboarding-access-heading",
            desktop: true,
            fixture,
            artSlot: blankArt
              ? createElement(ObjetFrame, { name: "puzzle", size: "large", art: null })
              : undefined,
          })
        )
      )
    )
  );
}

function htmlDoc(css: string, body: string, mode: "light" | "dark"): string {
  return `<!doctype html><html lang="ko" data-theme="dawnsky" data-mode="${mode}" class="${mode === "dark" ? "dark" : ""}"><head><style>${css}\nhtml, body { margin: 0; height: 100%; }</style></head><body class="bg-canvas text-ink">${body}</body></html>`;
}

describe("온보딩 O3 「연동과 권한」 — 엔진 실측 (#7438)", () => {
  it.skipIf(ENGINES.length === 0)(
    "상태 넷 × 밝게 · 어둡게 · 좁은 폭(400) 가로 넘침 0 · 단추 화면 안 · 그림 자리 유무 0px 차이",
    async () => {
      applyLocale("ko-KR");
      const pages: Record<string, string> = {};
      for (const [name, fx] of Object.entries(FIXTURES)) {
        pages[name] = renderCard(fx);
      }
      const readyBlankArt = renderCard(FIXTURES.ready, true);
      const css = await compileTokensCss(
        [...Object.values(pages), readyBlankArt].flatMap(classesOf)
      );

      const playwright = await import("playwright");
      const captureDir = process.env.OORT_CAPTURE_7438_DIR;
      if (captureDir) mkdirSync(captureDir, { recursive: true });

      const problems: string[] = [];
      for (const engine of ENGINES) {
        const browser = await playwright[engine].launch();
        try {
          const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
          const page = await context.newPage();

          const viewports = [
            { tag: "light-1100", width: 1100, height: 800, mode: "light" as const },
            { tag: "dark-1100", width: 1100, height: 800, mode: "dark" as const },
            { tag: "narrow-400", width: 400, height: 800, mode: "light" as const },
          ];

          for (const stateName of ["scanning", "error", "empty", "ready"] as const) {
            for (const vp of viewports) {
              await page.setViewportSize({ width: vp.width, height: vp.height });
              await page.setContent(htmlDoc(css, pages[stateName]!, vp.mode), {
                waitUntil: "load",
              });
              const check = await page.evaluate(() => {
                const overflow = document.documentElement.scrollWidth - window.innerWidth;
                const buttons = [...document.querySelectorAll<HTMLButtonElement>("button")];
                const clipped = buttons
                  .map((b) => {
                    const r = b.getBoundingClientRect();
                    return {
                      id: b.getAttribute("data-testid") ?? b.textContent?.trim() ?? "",
                      left: r.left,
                      right: r.right,
                      vw: window.innerWidth,
                    };
                  })
                  .filter((r) => r.left < -0.5 || r.right > r.vw + 0.5);
                return { overflow, clipped };
              });
              if (check.overflow > 1) {
                problems.push(`${engine}/${stateName}/${vp.tag}: horizontal overflow ${check.overflow}px`);
              }
              if (check.clipped.length > 0) {
                problems.push(`${engine}/${stateName}/${vp.tag}: clipped buttons ${JSON.stringify(check.clipped)}`);
              }
              if (captureDir && engine === ENGINES[0]) {
                const png = await captureShot(page, { fullPage: true });
                writeFileSync(join(captureDir, `o3-${stateName}-${vp.tag}.png`), png);
              }
            }
          }

          // 그림 유무 0px 차이 검증.
          await page.setViewportSize({ width: 1100, height: 800 });
          const measureArt = async (body: string) => {
            await page.setContent(htmlDoc(css, body, "light"), { waitUntil: "load" });
            return page.evaluate(() => {
              const step = document.querySelector('[data-testid="onboarding-access"]')!.getBoundingClientRect();
              const art = document.querySelector('[data-testid="onboarding-flow-art"]')!.getBoundingClientRect();
              const btn = document.querySelector('[data-testid="onboarding-access-copy-command-claude"]')!.getBoundingClientRect();
              return {
                stepHeight: Math.round(step.height * 10) / 10,
                artWidth: Math.round(art.width * 10) / 10,
                artHeight: Math.round(art.height * 10) / 10,
                btnTop: Math.round(btn.top * 10) / 10,
              };
            });
          };
          const withArt = await measureArt(pages.ready!);
          const withoutArt = await measureArt(readyBlankArt);
          if (withArt.stepHeight !== withoutArt.stepHeight || withArt.btnTop !== withoutArt.btnTop) {
            problems.push(
              `${engine}: art slot shift withArt=${JSON.stringify(withArt)} withoutArt=${JSON.stringify(withoutArt)}`
            );
          }

          await context.close();
        } finally {
          await browser.close();
        }
      }
      expect(problems).toEqual([]);
    },
    60_000
  );
});

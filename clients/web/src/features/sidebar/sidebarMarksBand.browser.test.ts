import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "tailwindcss";
import { describe, expect, it } from "vitest";
import { contrast } from "@momo/core/design/color";
import { blend } from "@momo/core/design/scrim";
import { BAND_FILL_ALPHAS } from "@momo/core/design/derive";
import { deriveUserThemeMode } from "@momo/core/design/userThemeDerive";
import { browserLaunchBlocked } from "@/testing/agentSandbox";
import { BADGE_TONE_CLASS, DOT_TONE_CLASS } from "./sidebarBadge";

/**
 * 띠 위 사이드바 줄의 표식 (#6186 r2 H1). 안 본 끝남의 초록 점과 안 읽음 호박 알약은 띠의 정지 · 가리킴 · 눌림 세 면 위에 선다:
 * 면과 표식이 3:1로 갈려야 한다(점은 채움으로, 호박 알약 · 점은 채움이나 가장자리로). 출하하는 `tokens.css`를 Tailwind로 컴파일하고
 * 실제 부품의 색 클래스(`DOT_TONE_CLASS` · `BADGE_TONE_CLASS`)를 사이드바 묶음 안 줄에 얹어 Chromium이 계산한 색을 읽는다.
 * 테마는 받아들여지는 내 테마(노을띠 밝게, 바닥만 고침, 기본 강조색): 고치기 전에는 완료 점이 정지 면부터 3:1 아래였다.
 */

const require_ = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const TOKENS = join(HERE, "..", "..", "design", "tokens.css");

function chromiumMissing(): string | null {
  const blocked = browserLaunchBlocked();
  if (blocked !== null) return blocked;
  try {
    const exe = (require_("playwright") as typeof import("playwright")).chromium.executablePath();
    return existsSync(exe) ? null : exe;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}
const missing = chromiumMissing();
if (missing !== null) console.warn(`sidebar marks band test: Playwright chromium missing (${missing})`);

async function loadStylesheet(id: string, base: string) {
  if (id === "tailwindcss" || id.endsWith("tailwindcss/index.css")) {
    const path = require_.resolve("tailwindcss/index.css");
    return { path, base: dirname(path), content: readFileSync(path, "utf8") };
  }
  const path = id.startsWith(".") || id.startsWith("/") ? `${base}/${id}` : id;
  return { path, base: dirname(path), content: readFileSync(path, "utf8") };
}

const hexOf = (channels: number[]) => "#" + channels.map((c) => Math.round(c).toString(16).padStart(2, "0")).join("");
/** 계산된 색(rgb 함수 또는 `color-mix`가 낸 srgb 색 함수)을 6자리 16진 색으로. */
const rgbToHex = (css: string) => {
  const channels = (css.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
  return hexOf(css.startsWith("color(srgb") ? channels.map((c) => c * 255) : channels);
};

describe.skipIf(missing !== null)("띠 위 사이드바 줄의 표식", () => {
  it("완료 점과 호박 알약 · 점은 정지 · 가리킴 · 눌림 면에서 3:1로 갈린다", async () => {
    const result = deriveUserThemeMode({ base: "noeul", signal: null, overrides: { light: { canvas: hexOf([0xc0, 0xe9, 0xef]).toUpperCase() } } }, "light");
    expect(result.ok).toBe(true);
    const tokens = result.derived!.tokens;
    const band = tokens.band!;
    const classes = [DOT_TONE_CLASS.ok, DOT_TONE_CLASS.amber, BADGE_TONE_CLASS.amber].flatMap((c) => c.split(" "));
    const compiler = await compile(readFileSync(TOKENS, "utf8"), { base: dirname(TOKENS), loadStylesheet });
    const css = compiler.build(["sidebar-drawer", "sidebar-row", "sidebar-dot", "sidebar-badge", ...classes]);
    const root = [
      `--ok: ${tokens.color.ok}`,
      `--signal: ${tokens.color.signal}`,
      `--on-signal: ${tokens.color["on-signal"]}`,
      `--band: ${band.band}`,
      `--on-band: ${band["on-band"]}`,
      `--on-band-muted: ${band["on-band-muted"]}`,
    ].join("; ");
    const html = `<!doctype html><html data-theme="light" style="${root}"><head><style>${css}</style></head><body>
      <aside class="sidebar-drawer"><a class="sidebar-row">작업
        <span id="done" class="sidebar-dot ${DOT_TONE_CLASS.ok}"></span>
        <span id="pill" class="sidebar-badge ${BADGE_TONE_CLASS.amber}">3</span>
        <span id="dot" class="sidebar-dot ${DOT_TONE_CLASS.amber}"></span>
      </a></aside>
    </body></html>`;
    const playwright = await import("playwright");
    const browser = await playwright.chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 600 } });
      await page.setContent(html);
      const marks = await page.evaluate(() =>
        Object.fromEntries(
          ["done", "pill", "dot"].map((id) => {
            const style = getComputedStyle(document.getElementById(id)!);
            return [id, { fill: style.backgroundColor, edge: style.outlineColor, edgeStyle: style.outlineStyle, edgeWidth: style.outlineWidth }];
          })
        )
      );
      await page.close();
      const faces = [band.band, ...BAND_FILL_ALPHAS.map((alpha) => blend(band["on-band"], band.band, alpha))];
      const worst = (hex: string) => Math.min(...faces.map((face) => contrast(hex, face)));
      expect(worst(rgbToHex(marks.done.fill)), "완료 점").toBeGreaterThanOrEqual(3);
      for (const id of ["pill", "dot"] as const) {
        const mark = marks[id];
        expect([mark.edgeStyle, mark.edgeWidth], id).toEqual(["solid", "1px"]);
        expect(rgbToHex(mark.edge), id).toBe(band["on-band"].toLowerCase());
        // 면마다 채움이나 가장자리 가운데 하나가 3:1을 넘는다.
        for (const face of faces) {
          expect(Math.max(contrast(rgbToHex(mark.fill), face), contrast(rgbToHex(mark.edge), face)), `${id} @ ${face}`).toBeGreaterThanOrEqual(3);
        }
      }
    } finally {
      await browser.close();
    }
  }, 60_000);

  it("띠가 없는 테마에서는 표식이 전과 같다(초록 점은 `--ok`, 호박 표식의 가장자리는 투명)", async () => {
    const compiler = await compile(readFileSync(TOKENS, "utf8"), { base: dirname(TOKENS), loadStylesheet });
    const css = compiler.build(["sidebar-drawer", "sidebar-row", "sidebar-dot", "sidebar-badge", ...DOT_TONE_CLASS.ok.split(" "), ...BADGE_TONE_CLASS.amber.split(" ")]);
    const ok = hexOf([0x1f, 0x8a, 0x4c]);
    const html = `<!doctype html><html data-theme="light" style="--ok: ${ok}; --signal: ${hexOf([0xc2, 0x41, 0x0c])}"><head><style>${css}</style></head><body>
      <aside class="sidebar-drawer"><a class="sidebar-row"><span id="done" class="sidebar-dot ${DOT_TONE_CLASS.ok}"></span><span id="pill" class="sidebar-badge ${BADGE_TONE_CLASS.amber}">3</span></a></aside>
    </body></html>`;
    const playwright = await import("playwright");
    const browser = await playwright.chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent(html);
      const read = await page.evaluate(() => ({
        done: getComputedStyle(document.getElementById("done")!).backgroundColor,
        edge: getComputedStyle(document.getElementById("pill")!).outlineColor,
        edgeStyle: getComputedStyle(document.getElementById("pill")!).outlineStyle,
      }));
      expect(rgbToHex(read.done)).toBe(ok);
      // 보이는 가장자리가 없다(선이 없거나 투명).
      expect(read.edgeStyle === "none" || read.edge.replace(/\s/g, "").endsWith(",0)")).toBe(true);
    } finally {
      await browser.close();
    }
  }, 60_000);
});

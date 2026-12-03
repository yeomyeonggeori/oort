import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "tailwindcss";
import { describe, expect, it } from "vitest";
import { contrast } from "@momo/core/design/color";
import { blend } from "@momo/core/design/scrim";
import { BAND_FILL_ALPHAS } from "@momo/core/design/derive";
import { BAND_STATUS_OK_MIX, deriveUserThemeMode } from "@momo/core/design/userThemeDerive";
import { browserLaunchBlocked } from "@/testing/agentSandbox";

/**
 * 설정 목록이 사이드바 띠 위에 설 때의 글자 (#6186). 넓은 창(≥600)의 설정 목록은 사이드바 열 자리, 곧 띠 위에 서므로 글자 역할이
 * 띠 역할(`--on-band` · `--on-band-muted`)로 다시 묶여야 하고, 고른 줄(흰 면)과 폰 폭(본문 판 위의 가로 한 줄)은 원래 역할을 되찾아야
 * 한다. 출하하는 `tokens.css`를 Tailwind로 컴파일해 Chromium에서 계산된 글자색을 읽고, 그 색과 띠의 정지 · 가리킴 · 눌림 면의 대비를 잰다.
 * 띠는 첫 파티 바탕(새벽하늘)에 사람이 깐 어두운 띠다(정적 표의 글자가 띠 위에서 1.1:1이던 조합).
 */

const require_ = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const TOKENS = join(HERE, "..", "..", "..", "design", "tokens.css");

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
if (missing !== null) console.warn(`settings nav band test: Playwright chromium missing (${missing})`);

async function loadStylesheet(id: string, base: string) {
  if (id === "tailwindcss" || id.endsWith("tailwindcss/index.css")) {
    const path = require_.resolve("tailwindcss/index.css");
    return { path, base: dirname(path), content: readFileSync(path, "utf8") };
  }
  const path = id.startsWith(".") || id.startsWith("/") ? `${base}/${id}` : id;
  return { path, base: dirname(path), content: readFileSync(path, "utf8") };
}

const channelsOf = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const hexOf = (channels: number[]) => "#" + channels.map((c) => Math.round(c).toString(16).padStart(2, "0")).join("");

describe("띠 위 가리킴 · 눌림 면 · 상태 점", () => {
  it("엔진이 재는 섞음 비율은 출하하는 CSS의 `--band-fill` · `--band-fill-strong` · `--band-status-ok`와 같다", () => {
    const css = readFileSync(TOKENS, "utf8");
    const percent = (name: string) => Number(new RegExp(`${name}: color-mix\\(in srgb, var\\(--on-band\\) (\\d+)%, transparent\\);`).exec(css)?.[1]);
    expect([percent("--band-fill"), percent("--band-fill-strong")]).toEqual(BAND_FILL_ALPHAS.map((alpha) => Math.round(alpha * 100)));
    const dotMix = Number(/--band-status-ok: color-mix\(in srgb, var\(--status-ok-base\) (\d+)%, var\(--on-band\)\);/.exec(css)?.[1]);
    expect(dotMix).toBe(Math.round(BAND_STATUS_OK_MIX * 100));
  });
});

describe.skipIf(missing !== null)("설정 목록 — 사이드바 띠 위의 글자", () => {
  it("넓은 창은 띠 글자(세 면 4.5 이상), 고른 줄과 폰 폭은 원래 글자다", async () => {
    const result = deriveUserThemeMode({ base: "dawnsky", signal: null, overrides: { light: { band: hexOf([0x0b, 0x0c, 0x0e]).toUpperCase() } } }, "light");
    const tokens = result.derived!.tokens;
    const band = tokens.band!;
    const compiler = await compile(readFileSync(TOKENS, "utf8"), { base: dirname(TOKENS), loadStylesheet });
    const css = compiler.build(["settings-nav", "sidebar-row", "sidebar-row-selected", "text-ink", "text-ink-muted"]);
    const root = `--ink: ${tokens.color.ink}; --ink-muted: ${tokens.color["ink-muted"]}; --surface: ${tokens.color.surface}; --band: ${band.band}; --on-band: ${band["on-band"]}; --on-band-muted: ${band["on-band-muted"]}`;
    const html = `<!doctype html><html data-theme="light" style="${root}"><head><style>${css}</style></head><body>
      <nav class="settings-nav"><p id="label" class="settings-nav-label text-ink-muted">개인</p><button id="row" class="sidebar-row text-ink">프로필</button><button id="picked" class="sidebar-row sidebar-row-selected text-ink">모양</button></nav>
    </body></html>`;
    const playwright = await import("playwright");
    const browser = await playwright.chromium.launch();
    try {
      const read = async (width: number) => {
        const page = await browser.newPage({ viewport: { width, height: 600 } });
        await page.setContent(html);
        const colors = await page.evaluate(() =>
          Object.fromEntries(["label", "row", "picked"].map((id) => [id, getComputedStyle(document.getElementById(id)!).color]))
        );
        await page.close();
        return Object.fromEntries(Object.entries(colors).map(([id, c]) => [id, hexOf((c.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number))]));
      };
      const wide = await read(1280);
      const faces = [band.band, blend(band["on-band"], band.band, 0.1), blend(band["on-band"], band.band, 0.16)];
      expect([wide.row, wide.label]).toEqual([band["on-band"], band["on-band-muted"]].map((hex) => hex.toLowerCase()));
      for (const fg of [wide.row, wide.label]) expect(Math.min(...faces.map((face) => contrast(fg, face)))).toBeGreaterThanOrEqual(4.5);
      // 고른 줄은 흰 면이라 원래 글자다.
      expect(wide.picked).toBe(tokens.color.ink.toLowerCase());
      expect(contrast(wide.picked, tokens.color.surface)).toBeGreaterThanOrEqual(4.5);
      // 폰 폭: 띠 위가 아니라 원래 글자.
      const narrow = await read(390);
      expect([narrow.row, narrow.label]).toEqual([tokens.color.ink, tokens.color["ink-muted"]].map((hex) => hex.toLowerCase()));
      expect(channelsOf(narrow.row)).not.toEqual(channelsOf(wide.row));
    } finally {
      await browser.close();
    }
  }, 60_000);
});

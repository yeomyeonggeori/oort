import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "tailwindcss";
import { describe, expect, it } from "vitest";
import { browserLaunchBlocked } from "@/testing/agentSandbox";

/**
 * 모양 설정 맨 위 건너뛰기 줄의 실제 브라우저 배치·겹침·자판/포인터 도착 시험(#6371).
 *
 * 출하하는 `tokens.css`를 Tailwind로 컴파일해 실제 Chromium에서 밝게·어둡게 × 넓은 폭(1280)·중간 폭(720)·좁은 폭(390)
 * 장면을 띄우고 다음을 잰다:
 *   1. 알약끼리 겹침 0건, 건너뛰기 줄과 아래 첫 카드 사이 겹침 0건, 가로 넘침 0건.
 *   2. 실제 자판(Tab · ArrowLeft/Right · Home · End · Enter)과 포인터 클릭으로 처음·중간·마지막 묶음에 도착해
 *      대상 묶음 제목(h2)이 초점을 받고 스크롤 위치가 대상 묶음을 드러낸다.
 *   3. 처음·마지막 항목에서 방향키 경계 순환 및 도착 후 다음 Tab 이동이 엉뚱한 요소나 body로 새지 않는다.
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
if (missing !== null) console.warn(`appearance jump bar browser test: Playwright chromium missing (${missing})`);

async function loadStylesheet(id: string, base: string) {
  if (id === "tailwindcss" || id.endsWith("tailwindcss/index.css")) {
    const path = require_.resolve("tailwindcss/index.css");
    return { path, base: dirname(path), content: readFileSync(path, "utf8") };
  }
  const path = id.startsWith(".") || id.startsWith("/") ? `${base}/${id}` : id;
  return { path, base: dirname(path), content: readFileSync(path, "utf8") };
}

const SECTIONS = [
  { id: "thisSetting", label: "이 세팅", control: "내보내기" },
  { id: "color", label: "색상", control: "시스템" },
  { id: "backdrop", label: "배경", control: "기본으로" },
  { id: "font", label: "글꼴", control: "글꼴 적용" },
  { id: "display", label: "대화 표시", control: "작게" },
  { id: "myThemes", label: "내 테마", control: "새로 만들기" },
] as const;

async function buildHtml(theme: "light" | "dark"): Promise<string> {
  const compiler = await compile(readFileSync(TOKENS, "utf8"), { base: dirname(TOKENS), loadStylesheet });
  const css = compiler.build([
    "settings-pane",
    "settings-page",
    "settings-card",
    "flex",
    "flex-1",
    "flex-col",
    "flex-wrap",
    "gap-2",
    "gap-8",
    "min-w-0",
    "max-w-full",
    "overflow-y-auto",
    "px-4",
    "px-6",
    "py-8",
    "m-0",
    "p-0",
    "list-none",
    "inline-flex",
    "items-center",
    "justify-center",
    "whitespace-nowrap",
    "rounded-full",
    "rounded-sm",
    "h-control-sm",
    "px-3",
    "px-1",
    "-mx-1",
    "text-meta",
    "font-medium",
    "font-semibold",
    "bg-primary",
    "text-on-primary",
    "bg-surface",
    "text-ink",
    "text-ink-muted",
    "shadow-sm",
    "hover:bg-surface-hover",
    "hover:opacity-90",
    "focus-visible:focus-ring",
    "focus-ring-on-primary",
    "self-start",
    "scroll-mt-4",
    "break-keep",
  ]);

  const buttons = SECTIONS.map((s, idx) => {
    const active = idx === 0;
    const cls = active
      ? "inline-flex items-center justify-center whitespace-nowrap rounded-full h-control-sm px-3 text-meta font-medium max-w-full bg-primary text-on-primary hover:opacity-90 focus-visible:focus-ring focus-ring-on-primary"
      : "inline-flex items-center justify-center whitespace-nowrap rounded-full h-control-sm px-3 text-meta font-medium max-w-full bg-surface text-ink shadow-sm hover:bg-surface-hover focus-visible:focus-ring";
    return `<li class="min-w-0"><button type="button" data-testid="appearance-jump-${s.id}" data-jump-id="${s.id}" ${active ? 'aria-current="location"' : ""} class="${cls}">${s.label}</button></li>`;
  }).join("");

  const cards = SECTIONS.map(
    (s) => `
    <section id="appearance-section-${s.id}" class="flex min-w-0 flex-col gap-2 scroll-mt-4">
      <div class="flex min-w-0 items-end gap-4 px-4">
        <div class="flex min-w-0 flex-1 flex-col gap-px">
          <h2 tabindex="-1" data-testid="heading-${s.id}" class="break-keep text-meta font-semibold text-ink-muted -mx-1 max-w-full self-start rounded-sm px-1 focus-visible:focus-ring">${s.label}</h2>
        </div>
      </div>
      <div class="settings-card" style="min-height:260px;padding:16px">
        <button type="button" data-testid="control-${s.id}" class="inline-flex items-center justify-center rounded-full h-control-sm px-3 text-meta bg-surface text-ink focus-visible:focus-ring">${s.control}</button>
      </div>
    </section>`
  ).join("");

  return `<!doctype html>
  <html data-theme="${theme}">
  <head><meta charset="utf-8"><style>html,body{margin:0;height:100%;overflow:hidden;font-family:-apple-system,sans-serif}${css}</style></head>
  <body class="flex flex-col">
    <div class="settings-pane" style="height:100vh">
      <div id="viewport" data-settings-scroll-viewport class="min-w-0 flex-1 overflow-y-auto px-6 py-8">
        <div class="settings-page">
          <button type="button" data-testid="before-bar" class="self-start">이전 요소</button>
          <div id="appearance-root" class="flex min-w-0 flex-col gap-8">
            <nav aria-label="모양 설정 건너뛰기" data-testid="appearance-jump-bar" class="min-w-0">
              <ul id="jump-list" class="m-0 flex min-w-0 list-none flex-wrap gap-2 p-0">${buttons}</ul>
            </nav>
            ${cards}
          </div>
        </div>
      </div>
    </div>
    <script>
      const root = document.getElementById("appearance-root");
      const list = document.getElementById("jump-list");
      const btns = [...list.querySelectorAll("button[data-jump-id]")];
      function setActive(id) {
        for (const b of btns) {
          const on = b.dataset.jumpId === id;
          if (on) b.setAttribute("aria-current", "location");
          else b.removeAttribute("aria-current");
          b.className = on
            ? "inline-flex items-center justify-center whitespace-nowrap rounded-full h-control-sm px-3 text-meta font-medium max-w-full bg-primary text-on-primary hover:opacity-90 focus-visible:focus-ring focus-ring-on-primary"
            : "inline-flex items-center justify-center whitespace-nowrap rounded-full h-control-sm px-3 text-meta font-medium max-w-full bg-surface text-ink shadow-sm hover:bg-surface-hover focus-visible:focus-ring";
        }
      }
      for (const b of btns) {
        b.addEventListener("click", () => {
          const id = b.dataset.jumpId;
          setActive(id);
          const sec = root.querySelector('section[id="appearance-section-' + id + '"]');
          if (!sec) return;
          sec.scrollIntoView({ block: "start", behavior: "auto" });
          const h = sec.querySelector(":scope > div h2[tabindex]");
          (h || sec).focus({ preventScroll: true });
        });
      }
      list.addEventListener("keydown", (event) => {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        const next = event.key === "ArrowRight" || event.key === "ArrowDown";
        const prev = event.key === "ArrowLeft" || event.key === "ArrowUp";
        const home = event.key === "Home";
        const end = event.key === "End";
        if (!next && !prev && !home && !end) return;
        const focused = btns.indexOf(document.activeElement);
        if (focused < 0) return;
        event.preventDefault();
        const idx = home ? 0 : end ? btns.length - 1 : next ? (focused + 1) % btns.length : (focused - 1 + btns.length) % btns.length;
        btns[idx].focus();
      });
    </script>
  </body></html>`;
}

describe.skipIf(missing !== null)("모양 건너뛰기 줄 — 실제 브라우저(Chromium) 겹침 · 자판 · 포인터", () => {
  it("밝게·어둡게 × 넓은 폭(1280)·중간 폭(720)·좁은 폭(390)에서 겹침·가로 넘침 0건이고 자판·포인터로 처음/마지막 묶음에 도착한다", async () => {
    const playwright = await import("playwright");
    const browser = await playwright.chromium.launch();
    try {
      for (const theme of ["light", "dark"] as const) {
        const html = await buildHtml(theme);
        for (const width of [1280, 720, 390]) {
          const page = await browser.newPage({ viewport: { width, height: 640 } });
          await page.setContent(html);

          // 1. 배치 · 겹침 · 가로 넘침 검사
          const layout = await page.evaluate(() => {
            const vp = document.getElementById("viewport")!;
            const nav = document.querySelector('[data-testid="appearance-jump-bar"]')!;
            const firstSection = document.getElementById("appearance-section-thisSetting")!;
            const pills = [...nav.querySelectorAll("button")].map((b) => {
              const r = b.getBoundingClientRect();
              return { id: b.getAttribute("data-testid")!, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
            });
            const navRect = nav.getBoundingClientRect();
            const secRect = firstSection.getBoundingClientRect();
            let pillOverlaps = 0;
            for (let i = 0; i < pills.length; i++) {
              for (let j = i + 1; j < pills.length; j++) {
                const a = pills[i];
                const b = pills[j];
                const xOverlap = Math.min(a.right, b.right) - Math.max(a.left, b.left);
                const yOverlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
                if (xOverlap > 0.5 && yOverlap > 0.5) pillOverlaps++;
              }
            }
            const navToCardOverlap = navRect.bottom > secRect.top + 0.5 ? 1 : 0;
            const outOfViewport = pills.filter((p) => p.left < -0.5 || p.right > window.innerWidth + 0.5).length;
            const scrollOverflow = vp.scrollWidth > vp.clientWidth + 1 ? 1 : 0;
            return { pillOverlaps, navToCardOverlap, outOfViewport, scrollOverflow };
          });
          expect(layout, `${theme}@${width}`).toEqual({
            pillOverlaps: 0,
            navToCardOverlap: 0,
            outOfViewport: 0,
            scrollOverflow: 0,
          });

          // 2. 포인터 클릭으로 마지막(myThemes) → 처음(thisSetting) 도착
          await page.click('[data-testid="appearance-jump-myThemes"]');
          const afterPointerLast = await page.evaluate(() => ({
            active: document.activeElement?.getAttribute("data-testid"),
            scrollTop: document.getElementById("viewport")!.scrollTop,
            current: document.querySelector('[data-testid="appearance-jump-myThemes"]')?.getAttribute("aria-current"),
          }));
          expect(afterPointerLast.active, `${theme}@${width} pointer last`).toBe("heading-myThemes");
          expect(afterPointerLast.scrollTop, `${theme}@${width} pointer last scroll`).toBeGreaterThan(0);
          expect(afterPointerLast.current).toBe("location");

          await page.click('[data-testid="appearance-jump-thisSetting"]');
          const afterPointerFirst = await page.evaluate(() => ({
            active: document.activeElement?.getAttribute("data-testid"),
            current: document.querySelector('[data-testid="appearance-jump-thisSetting"]')?.getAttribute("aria-current"),
          }));
          expect(afterPointerFirst.active, `${theme}@${width} pointer first`).toBe("heading-thisSetting");
          expect(afterPointerFirst.current).toBe("location");

          // 3. 자판 경로: 처음 항목에서 ArrowLeft → 마지막, Enter → 마지막 제목 초점 → Tab → 마지막 카드 첫 컨트롤
          await page.focus('[data-testid="appearance-jump-thisSetting"]');
          await page.keyboard.press("ArrowLeft");
          expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe(
            "appearance-jump-myThemes"
          );
          await page.keyboard.press("ArrowRight");
          expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe(
            "appearance-jump-thisSetting"
          );
          await page.keyboard.press("End");
          expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe(
            "appearance-jump-myThemes"
          );
          await page.keyboard.press("Enter");
          expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe(
            "heading-myThemes"
          );
          await page.keyboard.press("Tab");
          expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe(
            "control-myThemes"
          );

          // 4. 자판 경로: 처음 항목(Home → Enter → Tab → 첫 카드 첫 컨트롤, Shift+Tab from first pill → 이전 요소)
          await page.focus('[data-testid="appearance-jump-myThemes"]');
          await page.keyboard.press("Home");
          expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe(
            "appearance-jump-thisSetting"
          );
          await page.keyboard.press("Shift+Tab");
          expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("before-bar");
          await page.keyboard.press("Tab");
          expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe(
            "appearance-jump-thisSetting"
          );
          await page.keyboard.press("Enter");
          expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe(
            "heading-thisSetting"
          );
          await page.keyboard.press("Tab");
          expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe(
            "control-thisSetting"
          );

          await page.close();
        }
      }
    } finally {
      await browser.close();
    }
  }, 60_000);
});

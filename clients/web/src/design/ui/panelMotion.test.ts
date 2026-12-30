import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "tailwindcss";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DRAWER_SCRIM_MOTION,
  MODAL_CONTENT_MOTION,
  MODAL_OVERLAY_MOTION,
  PANEL_MOTION,
} from "../motion";
import { buttonVariants } from "./button";
import { browserLaunchBlocked } from "@/testing/agentSandbox";

/**
 * UX-R1b / ADR-0179 D1·D4·D8 — drawer, thread panel, ⌘K enter/exit.
 *
 * Browser-free half (always runs): compiled CSS, product-site wiring,
 * AnimatePresence / useReducedMotion / no `layout` on palette items.
 *
 * Playwright half (skipIf, loud): measured ms on the shipped components
 * (QuickSwitcher, ThreadPanel, Sidebar), both schemes, exit closed-frames > 0,
 * reduced-motion detach ≤20ms. Browser-free half always runs (compiled CSS).
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(HERE, "../..", "..");
const SRC = resolve(WEB_ROOT, "src");
const CORE_SRC = resolve(WEB_ROOT, "../../packages/momo-core/src");
const HARNESS = resolve(WEB_ROOT, "measure/panelMotion.harness.tsx");
const require_ = createRequire(import.meta.url);
const TOKENS_CSS = readFileSync(new URL("../tokens.css", import.meta.url), "utf8");
const MOTION_CSS = readFileSync(new URL("../motion.css", import.meta.url), "utf8");

const FILES = {
  motionTs: readFileSync(new URL("../motion.ts", import.meta.url), "utf8"),
  quickSwitcher: readFileSync(
    new URL("../../app/QuickSwitcher.tsx", import.meta.url),
    "utf8"
  ),
  threadPanel: readFileSync(
    new URL("../../features/timeline/ThreadPanel.tsx", import.meta.url),
    "utf8"
  ),
  sidebar: readFileSync(
    new URL("../../features/sidebar/Sidebar.tsx", import.meta.url),
    "utf8"
  ),
  chatShell: readFileSync(
    new URL("../../features/chat/ChatShell.tsx", import.meta.url),
    "utf8"
  ),
  harness: readFileSync(HARNESS, "utf8"),
  preflight: readFileSync(
    resolve(WEB_ROOT, "../../scripts/design_preflight_web.sh"),
    "utf8"
  ),
} as const;

function detectChromium(): { ok: true } | { ok: false; path: string } {
  const blocked = browserLaunchBlocked();
  if (blocked !== null) return { ok: false, path: blocked };
  try {
    const { chromium } = require_("playwright") as typeof import("playwright");
    const exe = chromium.executablePath();
    if (!existsSync(exe)) return { ok: false, path: exe };
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      path: err instanceof Error ? err.message : String(err),
    };
  }
}

const chromiumAvailability = detectChromium();
const chromiumAvailable = chromiumAvailability.ok;
if (!chromiumAvailable) {
  console.warn(
    `UX-R1b panel Playwright probe skipped: Playwright Chromium executable missing (${chromiumAvailability.path}). Compiled-CSS and product-mount assertions still run.`
  );
}

function classTokens(className: string): string[] {
  return className.split(/\s+/).filter(Boolean);
}

function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(?<!:)\/\/.*$/gm, "");
}

function quotedClassTokens(source: string): string[] {
  const tokens: string[] = [];
  for (const match of source.matchAll(/["'`]([^"'`]+)["'`]/g)) {
    const chunk = match[1];
    if (chunk.includes("/") || chunk.includes("://") || chunk.includes(".tsx")) {
      continue;
    }
    for (const tok of chunk.split(/\s+/)) {
      if (!tok) continue;
      if (/^[A-Za-z0-9_:[\]/%.-]+$/.test(tok) && /[a-z]/.test(tok)) {
        tokens.push(tok);
      }
    }
  }
  return tokens;
}

function escapedClassSelector(candidate: string): string {
  return "." + candidate.replace(/[:[\]=.!]/g, (ch) => "\\" + ch);
}

async function loadStylesheet(id: string, base: string) {
  if (id === "tailwindcss" || id.endsWith("tailwindcss/index.css")) {
    const path = require_.resolve("tailwindcss/index.css");
    return { path, base: dirname(path), content: readFileSync(path, "utf8") };
  }
  const path = id.startsWith(".") || id.startsWith("/") ? `${base}/${id}` : id;
  return { path, base: dirname(path), content: readFileSync(path, "utf8") };
}

const DESIGN = dirname(fileURLToPath(new URL("../tokens.css", import.meta.url)));

// #3100: compiled CSS is a pure function of the candidate set; the Tailwind
// compile was a dominant per-test cost under CPU contention. Memoized per file.
const cssCache = new Map<string, Promise<string>>();
function buildCss(candidates: string[]): Promise<string> {
  const unique = [...new Set(candidates)];
  const key = unique.join("\u0000");
  let hit = cssCache.get(key);
  if (!hit) {
    hit = (async () => {
      const compiler = await compile(TOKENS_CSS, { base: DESIGN, loadStylesheet });
      return compiler.build(unique);
    })();
    cssCache.set(key, hit);
  }
  return hit;
}

export function durationMs(value: string): number {
  const first = value.split(",")[0]?.trim() ?? "";
  if (first === "" || first === "none") return 0;
  const n = parseFloat(first);
  if (!Number.isFinite(n)) {
    throw new Error(`animationDuration is not a number: ${JSON.stringify(value)}`);
  }
  if (first.endsWith("ms")) return n;
  if (first.endsWith("s")) return n * 1000;
  throw new Error(`animationDuration missing unit: ${JSON.stringify(value)}`);
}

function firstAnimationName(value: string): string {
  return (value.split(",")[0]?.trim() ?? "").replace(/['"]/g, "");
}

/** One source of truth: the preflight allowlist regex, not a TS copy. */
function motionLibAllowlistFromPreflight(script: string): string[] {
  const line = script.match(/^MOTION_LIB_ALLOW_RE='([^']*)'/m);
  if (!line) throw new Error("MOTION_LIB_ALLOW_RE missing from preflight script");
  return line[1]
    .split("|")
    .map((alt) =>
      alt
        .replace(/^\^/, "")
        .replace(/\\/g, "")
        .replace(/:$/, "")
        .replace(/^clients\/web\//, "")
    )
    .filter(Boolean);
}

/** Reconstruct MOTION_LIB_SPEC from bash quoting (`'"'"'` → `'`) and test specifiers. */
function motionLibSpecFromPreflight(script: string): RegExp {
  const line = script.match(/^MOTION_LIB_SPEC='(.*)'$/m);
  if (!line) throw new Error("MOTION_LIB_SPEC missing from preflight script");
  const source = line[1].replace(/'"'"'/g, "'");
  return new RegExp(source);
}

describe("UX-R1b compiled CSS (browser-free)", () => {
  it("DRAWER_SCRIM_MOTION emits fast enter/exit against --motion-fast", async () => {
    const tokens = classTokens(DRAWER_SCRIM_MOTION);
    const css = await buildCss(tokens);
    expect(MOTION_CSS).toMatch(
      /@utility motion-fast-enter\s*\{[\s\S]*?motion-fade-in\s+var\(--motion-fast\)[\s\S]*?backwards/
    );
    const enterBlock = MOTION_CSS.match(
      /@utility motion-fast-enter\s*\{[\s\S]*?\}/
    )?.[0];
    expect(enterBlock, "motion-fast-enter @utility missing").toBeTruthy();
    expect(enterBlock).toMatch(/\bbackwards\b/);
    expect(enterBlock).not.toMatch(/\bboth\b/);
    expect(MOTION_CSS).toMatch(
      /@utility motion-fast-exit\s*\{[\s\S]*?motion-fade-out\s+var\(--motion-fast\)/
    );
    expect(css).toMatch(/var\(--motion-fast\)/);
    for (const token of tokens) {
      expect(css.includes(escapedClassSelector(token)), token).toBe(true);
    }
  });

  it("PANEL_MOTION emits standard slide-in and fast slide-out", async () => {
    const tokens = classTokens(PANEL_MOTION);
    const css = await buildCss(tokens);
    expect(MOTION_CSS).toMatch(/--motion-standard:\s*240ms/);
    expect(css).toMatch(/var\(--motion-standard\)/);
    expect(css).toMatch(/var\(--motion-fast\)/);
    expect(css).toMatch(/translateX\(\s*100%\s*\)/);
    for (const token of tokens) {
      expect(css.includes(escapedClassSelector(token)), token).toBe(true);
    }
  });

  it("compiled .sidebar-drawer uses --motion-fast (unconditional, no browser)", async () => {
    const css = await buildCss(["sidebar-drawer"]);
    expect(css).toMatch(/\.sidebar-drawer/);
    expect(css).toMatch(/var\(--motion-fast\)/);
    expect(css).toMatch(/transition(?:-duration)?:/);
  });

  it("390 drawer CSS uses --motion-fast both ways (tokens.css)", () => {
    const block = TOKENS_CSS.slice(TOKENS_CSS.indexOf("@utility sidebar-drawer"));
    const mobile = block.slice(0, block.indexOf("@utility sidebar-scrim"));
    expect(mobile).toMatch(
      /transition:\s*transform\s+var\(--motion-fast\)\s+var\(--motion-ease-standard\)/
    );
    expect(mobile).not.toMatch(
      /transition:\s*transform\s+var\(--motion-standard\)/
    );
  });

  it("desktop sidebar collapse uses --duration-sidebar = --motion-standard", () => {
    expect(TOKENS_CSS).toMatch(/--duration-sidebar:\s*var\(--motion-standard\);/);
    expect(TOKENS_CSS).toMatch(
      /transition:\s*grid-template-columns\s+var\(--duration-sidebar\)/
    );
  });
});

describe("UX-R1b product wiring (comment-stripped)", () => {
  it("the three allowlisted files import from motion/react", () => {
    for (const [name, source] of [
      ["QuickSwitcher", FILES.quickSwitcher],
      ["ThreadPanel", FILES.threadPanel],
      ["Sidebar", FILES.sidebar],
    ] as const) {
      const code = codeOnly(source);
      expect(code, name).toMatch(/from\s+["']motion\/react["']/);
      expect(code, name).toMatch(/\bAnimatePresence\b/);
      expect(code, name).toMatch(/\buseReducedMotion\b/);
      expect(code, name).toMatch(/\busePresence\b/);
    }
  });

  it("motion.ts does not import motion/react (constants only)", () => {
    expect(codeOnly(FILES.motionTs)).not.toMatch(/from\s+["']motion\/react["']/);
  });

  it("allowlist is parsed from the preflight script, not a local copy", () => {
    const fromScript = motionLibAllowlistFromPreflight(FILES.preflight);
    expect(fromScript.sort()).toEqual(
      [
        "src/app/QuickSwitcher.tsx",
        "src/features/sidebar/Sidebar.tsx",
        "src/features/timeline/ThreadPanel.tsx",
      ].sort()
    );
    const imported = [
      ["src/app/QuickSwitcher.tsx", FILES.quickSwitcher],
      ["src/features/timeline/ThreadPanel.tsx", FILES.threadPanel],
      ["src/features/sidebar/Sidebar.tsx", FILES.sidebar],
    ] as const;
    for (const [path, source] of imported) {
      expect(fromScript, path).toContain(path);
      expect(codeOnly(source)).toMatch(/from\s+["']motion\/react["']/);
    }
  });

  it("MOTION_LIB_SPEC covers the shipped family including motion-dom and motion-utils", () => {
    const spec = motionLibSpecFromPreflight(FILES.preflight);
    for (const quoted of [
      '"motion"',
      '"motion/react"',
      '"motion-dom"',
      '"motion-utils"',
      '"framer-motion"',
      '"framer-motion/dom"',
      "'motion-dom'",
    ]) {
      expect(spec.test(quoted), quoted).toBe(true);
    }
    expect(spec.test('"react"')).toBe(false);
    expect(spec.test('"lodash"')).toBe(false);
  });

  it("⌘K consumes MODAL_* constants and AnimatePresence; rows have no item motion", () => {
    const code = codeOnly(FILES.quickSwitcher);
    expect(code).toMatch(/\bMODAL_CONTENT_MOTION\b/);
    expect(code).not.toMatch(/\bPALETTE_ITEM_MOTION\b/);
    expect(code).not.toMatch(/\bmotion-item-fade\b/);
    expect(code).toMatch(/<AnimatePresence>/);
    expect(code).not.toMatch(/\blayout=/);
    expect(code).not.toMatch(/\blayout:/);
    expect(code).not.toMatch(/Command\.Dialog/);
    expect(code).toMatch(/\brestoreRef\b/);
    expect(code).not.toMatch(/\brestoreDialogOpenerFocus\b/);
    // Removing DialogPortal forceMount lets Radix Presence own the content
    // removal, so the jsdom "still mounted at 20 ms" assertion passes
    // regardless of the effect and the red-proof goes vacuous. forceMount
    // keeps the guard meaningful (exit owned by our effect, not by Radix),
    // not the reduce branch reachable. Content inherits
    // portalContext.forceMount; do not pin that inherited prop (R6 M-1).
    // Overlay forceMount is not asserted (inherited). The taken path is
    // marked on the node (`data-exit-path`); duration is not a discriminator.
    expect(code).toMatch(/<DialogPortal\s+forceMount/);
    expect(code).toMatch(
      /setAttribute\(\s*["']data-exit-path["']\s*,\s*["']reduce["']\s*\)/
    );
  });

  it("ThreadPanel presence is parent-driven; onClose is immediate", () => {
    const code = codeOnly(FILES.threadPanel);
    expect(code).toMatch(/\bPANEL_MOTION\b/);
    expect(code).toContain("playEntrance={isPlayEntrance?.(root.id) ?? false}");
    expect(code).toContain("playEntrance={isPlayEntrance?.(reply.id) ?? false}");
    expect(code).toMatch(/root:\s*Message\s*\|\s*null/);
    expect(code).toMatch(/key=["']thread-panel["']/);
    expect(code).not.toMatch(/\bsetLeaving\b/);
    expect(code).not.toMatch(/\bonExitComplete=/);
    // 패널의 루트는 채널 타임라인의 그 줄을 따르지만(#5191), 닫힘은 그대로 null 이다: 퇴장 연출은 이 null 에 달려 있다.
    expect(codeOnly(FILES.chatShell)).toMatch(/root=\{threadRoot\}/);
    expect(codeOnly(FILES.chatShell)).toMatch(/thread\s*===\s*null\s*\?\s*null/);
    expect(codeOnly(FILES.chatShell)).not.toMatch(/thread\s*&&\s*channelId/);
  });

  it("ChatShell still binds arrival props on ThreadPanel (R1d)", () => {
    const code = codeOnly(FILES.chatShell);
    expect(code).toMatch(/\bisPlayEntrance=\{timeline\.isPlayEntrance\}/);
    expect(code).toMatch(/\bonEntranceConsumed=\{timeline\.consumeEntrance\}/);
  });

  it("AppShell does not own the 390 scrim; Sidebar owns presence", () => {
    expect(codeOnly(FILES.sidebar)).toMatch(/\bSidebarDrawerScrimLayer\b/);
    expect(codeOnly(FILES.sidebar)).toMatch(/\bDRAWER_SCRIM_MOTION\b/);
    expect(codeOnly(FILES.harness)).toMatch(/<Sidebar\b/);
    expect(codeOnly(FILES.sidebar)).toMatch(
      /setAttribute\(\s*["']data-exit-path["']\s*,\s*["']reduce["']\s*\)/
    );
  });

  it("the measure harness does not import motion/react (allowlist stays three)", () => {
    expect(codeOnly(FILES.harness)).not.toMatch(/from\s+["']motion\/react["']/);
  });
});

describe.skipIf(!chromiumAvailable)(
  "UX-R1b drawer/panel/palette (Playwright, measured ms)",
  () => {
    const lanePrint = {
      scrimInPageMs: null as number | null,
      scrimExitPath: null as string | null,
      paletteInPageMs: null as number | null,
      paletteObserveLagMs: null as number | null,
      exitPath: null as string | null,
      dwellLightMs: null as number | null,
      dwellDarkMs: null as number | null,
      summaryPrinted: false,
    };

    // #3100: one Chromium for the whole lane, launched in a hook with its own
    // budget instead of inside a test's timeout. Every probe still gets a fresh
    // context+page (the `browser.close()` callers now close that context).
    let sharedBrowser: Promise<import("playwright").Browser> | null = null;
    const getBrowser = () => {
      sharedBrowser ??= import("playwright").then(({ chromium }) =>
        chromium.launch()
      );
      return sharedBrowser;
    };
    beforeAll(async () => {
      await getBrowser();
    }, 120_000);
    afterAll(async () => {
      if (!sharedBrowser) return;
      const browser = await sharedBrowser;
      sharedBrowser = null;
      await browser.close();
    }, 60_000);
    const probeAssets = new Map<string, Promise<string>>();

    const printLaneSummary = () => {
      const {
        scrimInPageMs,
        scrimExitPath,
        paletteInPageMs,
        paletteObserveLagMs,
        exitPath,
        dwellLightMs,
        dwellDarkMs,
        summaryPrinted,
      } = lanePrint;
      if (
        summaryPrinted ||
        scrimInPageMs == null ||
        paletteInPageMs == null ||
        dwellLightMs == null ||
        dwellDarkMs == null
      ) {
        return;
      }
      lanePrint.summaryPrinted = true;
      console.info(
        `panelMotion: reduced-motion detach scrimInPage=${scrimInPageMs.toFixed(1)}ms scrimExitPath=${scrimExitPath ?? "unset"} paletteInPage=${paletteInPageMs.toFixed(1)}ms exitPath=${exitPath ?? "unset"} observeLag=${(paletteObserveLagMs ?? 0).toFixed(1)}ms · dwell light=${dwellLightMs.toFixed(1)}ms dark=${dwellDarkMs.toFixed(1)}ms`
      );
    };

    afterAll(() => {
      printLaneSummary();
    });

    async function launchProbe(
      reducedMotion: "reduce" | "no-preference" = "no-preference",
      colorScheme: "light" | "dark" = "light"
    ) {
      const js = await (probeAssets.get("js") ??
        (() => {
          const built = (async () => {
          const esbuild = await import("esbuild");
          const bundled = await esbuild.build({
            absWorkingDir: WEB_ROOT,
            entryPoints: [HARNESS],
            bundle: true,
            write: false,
            format: "iife",
            platform: "browser",
            jsx: "automatic",
            // 사이드바 머리의 코메토 배지(DS2-6)가 래스터 자산이다. 하네스는 화면이
            // 아니라 움직임을 재므로 data URL로 싣는다(Vite의 에셋 경로와 같은 역할).
            // 사이드바가 「나에게 필요한 일」 수(#3337)로 로컬 칸 모듈을 끌어오고, 그 모듈의
            // 동적 import가 xterm.css를 가리킨다. 하네스는 터미널을 그리지 않으므로 비운다.
            loader: { ".png": "dataurl", ".webp": "dataurl", ".css": "empty", ".svg": "dataurl" },
            alias: { "@": SRC, "@momo/core": CORE_SRC },
            define: {
              "import.meta.env": JSON.stringify({
                DEV: false,
                PROD: true,
                MODE: "test",
                SSR: false,
              }),
              "import.meta.url": JSON.stringify(
                "https://example.test/panel-motion-harness.js"
              ),
              // Vite 전용 `import.meta.glob`은 테마 CSS를 붙이는 데만 쓰인다(`design/themes/index.ts`).
              // ThreadPanel이 입어 보기 머리 칸(`TryOnHeadSlot`)을 실어 `@/design/theme`을 끌어오므로
              // Vite 밖 esbuild 하네스에서도 빈 함수로 치환한다(#6245).
              "import.meta.glob": "__viteGlobNoop",
            },
            banner: { js: "var __viteGlobNoop = function () { return {}; };" },
            logLevel: "silent",
          });
          const js = bundled.outputFiles[0]?.text;
          if (!js) throw new Error("esbuild produced no panelMotion harness");
          return js;
          })();
          probeAssets.set("js", built);
          return built;
        })());

      const candidates = [
        ...classTokens(MODAL_OVERLAY_MOTION),
        ...classTokens(MODAL_CONTENT_MOTION),
        ...classTokens(DRAWER_SCRIM_MOTION),
        ...classTokens(PANEL_MOTION),
        ...classTokens(buttonVariants({ variant: "default" })),
        ...quotedClassTokens(FILES.quickSwitcher),
        ...quotedClassTokens(FILES.threadPanel),
        ...quotedClassTokens(FILES.sidebar),
        ...quotedClassTokens(FILES.harness),
        "sidebar-drawer",
        // 목록 열의 몸통(#3334). 따옴표 짝으로 소스를 훑는 위 방식은 JSX 글 속 따옴표·아포스트로피
        // 하나에 짝이 밀려 진짜 className을 놓친다(`sidebar-list`가 이미 그 이유로 여기 없다). 이
        // 이름들이 빠지면 열이 flex가 아니게 되어 하네스의 기하(뒤쪽 클릭 좌표)가 달라진다.
        "h-[726px]", // 하네스 셸의 고정 높이(measure/panelMotion.harness.tsx)
        "sidebar-list-root",
        "sidebar-list-head",
        "sidebar-list-body",
        "sidebar-scrim",
        "scrim-blur",
        "scrim-press",
        "motion-item-fade",
        "app-shell",
        "thread-pane",
        "bg-scrim",
        "shadow-lg",
        "focus-visible:focus-ring",
      ];
      const css = await buildCss(candidates);

      const sharedHost = await getBrowser();
      const context = await sharedHost.newContext();
      // Callers keep the `{ browser, page }` shape and `browser.close()`.
      const browser = { close: () => context.close() };
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });
      await page.emulateMedia({ reducedMotion, colorScheme });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.setContent(
        `<!doctype html><html><head><style>${css}</style></head><body>
<div id="root"></div>
<script>
(() => {
  const memory = () => {
    const store = new Map();
    return {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => { store.set(String(key), String(value)); },
      removeItem: (key) => { store.delete(String(key)); },
      clear: () => { store.clear(); },
      key: (index) => [...store.keys()][index] ?? null,
      get length() { return store.size; },
    };
  };
  const local = memory();
  const session = memory();
  Object.defineProperty(window, "localStorage", { value: local });
  Object.defineProperty(window, "sessionStorage", { value: session });
})();
</script>
<script>${js}</script>
</body></html>`
      );
      if (pageErrors.length > 0) {
        await browser.close();
        throw new Error(`panelMotion harness pageerror: ${pageErrors.join("; ")}`);
      }
      try {
        await page.getByTestId("open-drawer").waitFor({ state: "visible", timeout: 10_000 });
      } catch (err) {
        await browser.close();
        const extra = pageErrors.length > 0 ? ` pageerror=${pageErrors.join("; ")}` : "";
        throw new Error(
          `open-drawer not visible.${extra} ${err instanceof Error ? err.message : String(err)}`
        );
      }
      return { browser, page };
    }

    async function waitEnterFinished(
      page: import("playwright").Page,
      selector: string
    ) {
      await page.locator(selector).evaluate(async (node) => {
        const waitEnd = () =>
          new Promise<void>((resolve) => {
            const done = () => {
              node.removeEventListener("animationend", done);
              window.clearTimeout(fallback);
              resolve();
            };
            const fallback = window.setTimeout(done, 400);
            node.addEventListener("animationend", done);
          });
        const animations = node.getAnimations();
        if (animations.length === 0) {
          await waitEnd();
          return;
        }
        await Promise.all(
          animations.map((animation) =>
            animation.playState === "finished"
              ? Promise.resolve()
              : animation.finished.catch(() => undefined)
          )
        );
      });
    }

    async function forceActiveStyles(
      page: import("playwright").Page,
      selector: string
    ): Promise<{
      opacity: number;
      fillMode: string;
      name: string;
      transform: string;
      hasScrimPressRule: boolean;
    }> {
      const session = await page.context().newCDPSession(page);
      await session.send("DOM.enable");
      await session.send("CSS.enable");
      const { root } = await session.send("DOM.getDocument", { depth: 0 });
      const found = await session.send("DOM.querySelector", {
        nodeId: root.nodeId,
        selector,
      });
      if (!found.nodeId) {
        throw new Error(`CDP miss ${selector}`);
      }
      await session.send("CSS.forcePseudoState", {
        nodeId: found.nodeId,
        forcedPseudoClasses: ["active"],
      });
      // scrim-press transitions opacity on --motion-instant (120ms).
      await page.waitForTimeout(160);
      const measured = await page.locator(selector).evaluate((el) => {
        const s = getComputedStyle(el);
        let hasScrimPressRule = false;
        for (const sheet of document.styleSheets) {
          let rules: CSSRuleList;
          try {
            rules = sheet.cssRules;
          } catch {
            continue;
          }
          for (const rule of rules) {
            if (
              /scrim-press/.test(rule.cssText) &&
              /:active/.test(rule.cssText)
            ) {
              hasScrimPressRule = true;
            }
          }
        }
        return {
          opacity: Number.parseFloat(s.opacity),
          fillMode: s.animationFillMode,
          name: s.animationName,
          transform: s.transform,
          hasScrimPressRule,
        };
      });
      await session.send("CSS.forcePseudoState", {
        nodeId: found.nodeId,
        forcedPseudoClasses: [],
      });
      return measured;
    }

    async function sample(
      page: import("playwright").Page,
      selector: string
    ):     Promise<{
      name: string;
      duration: number;
      transitionDuration: number;
      state: string | null;
      open: string | null;
      backdropFilter: string;
    }> {
      const raw = await page.locator(selector).evaluate((node) => {
        const motionNode =
          (node.querySelector(":scope > [data-state]") as HTMLElement | null) ??
          node;
        const s = getComputedStyle(motionNode);
        return {
          name: s.animationName,
          duration: s.animationDuration,
          transitionDuration: getComputedStyle(node).transitionDuration,
          state: node.getAttribute("data-state") ?? motionNode.getAttribute("data-state"),
          open: node.getAttribute("data-open"),
          backdropFilter: s.backdropFilter || s.getPropertyValue("backdrop-filter"),
        };
      });
      return {
        name: firstAnimationName(raw.name),
        duration: durationMs(raw.duration === "none" ? "0ms" : raw.duration),
        transitionDuration: durationMs(
          raw.transitionDuration === "none" || raw.transitionDuration === ""
            ? "0ms"
            : raw.transitionDuration
        ),
        state: raw.state,
        open: raw.open,
        backdropFilter: raw.backdropFilter,
      };
    }

    async function closeTrace(
      page: import("playwright").Page,
      selector: string,
      close: () => Promise<void>
    ): Promise<{ frames: number; dwell: number }> {
      await page.evaluate((sel) => {
        const target = window as Window & {
          __exitTrace?: Promise<{ frames: number; dwell: number }>;
        };
        target.__exitTrace = new Promise((resolve) => {
          const started = performance.now();
          let frames = 0;
          // #3100: a starved renderer can run the whole exit between two
          // rAF ticks, so the frame counter reads 0 for an exit that did play.
          // Also count the moment the node is *observed* closed and still
          // animating (mutation callback, not frame-bound). An unmount with
          // no exit animation never shows a closed node with a running
          // animation, so it still reads 0.
          let closedAnimating = false;
          const watcher = new MutationObserver(() => {
            const node = document.querySelector(sel);
            if (
              node &&
              node.getAttribute("data-state") === "closed" &&
              node.getAnimations({ subtree: true }).length > 0
            ) {
              closedAnimating = true;
            }
          });
          watcher.observe(document.body, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: ["data-state"],
          });
          const finish = () => {
            watcher.disconnect();
            resolve({
              frames: frames === 0 && closedAnimating ? 1 : frames,
              dwell: performance.now() - started,
            });
          };
          const tick = () => {
            const node = document.querySelector(sel);
            if (!node) {
              finish();
              return;
            }
            if (node.getAttribute("data-state") === "closed") frames += 1;
            if (performance.now() - started > 800) {
              finish();
              return;
            }
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        });
      }, selector);
      await close();
      const raw = await page.evaluate(() => {
        const target = window as Window & {
          __exitTrace?: Promise<{ frames: number; dwell: number }>;
        };
        return target.__exitTrace;
      });
      return raw ?? { frames: 0, dwell: 0 };
    }

    /**
     * Escape/click → removal, timed in-page. Playwright's waitFor(detached)
     * plus the following evaluate are reported separately as observeLag.
     * `data-exit-path` is copied off the removed node; duration is not a path.
     */
    async function measureInPageDetach(
      page: import("playwright").Page,
      selector: string,
      close: () => Promise<void>,
      mark: "escape" | "click"
    ): Promise<{ inPageMs: number; observeLagMs: number; exitPath: string | null }> {
      await page.evaluate(
        ({ sel, markKind }) => {
          const target = window as Window & {
            __inPageDetach?: {
              t0: number;
              tRemove: number;
              exitPath: string | null;
            };
          };
          const probe = { t0: 0, tRemove: 0, exitPath: null as string | null };
          const onMark = (event: Event) => {
            if (probe.t0 !== 0) return;
            if (markKind === "escape") {
              if (!("key" in event) || (event as KeyboardEvent).key !== "Escape") {
                return;
              }
            }
            probe.t0 = performance.now();
          };
          if (markKind === "escape") {
            document.addEventListener("keydown", onMark, true);
          } else {
            document.addEventListener("click", onMark, true);
          }
          const observer = new MutationObserver((mutations) => {
            if (probe.tRemove !== 0) return;
            for (const mutation of mutations) {
              for (const removed of mutation.removedNodes) {
                if (!(removed instanceof Element)) continue;
                const marked = removed.hasAttribute("data-exit-path")
                  ? removed
                  : removed.querySelector("[data-exit-path]");
                if (marked) {
                  probe.exitPath = marked.getAttribute("data-exit-path");
                }
              }
            }
            if (document.querySelector(sel)) return;
            probe.tRemove = performance.now();
            observer.disconnect();
            document.removeEventListener("keydown", onMark, true);
            document.removeEventListener("click", onMark, true);
            target.__inPageDetach = probe;
          });
          observer.observe(document.body, { childList: true, subtree: true });
          target.__inPageDetach = probe;
        },
        { sel: selector, markKind: mark }
      );
      const pwStart = await page.evaluate(() => performance.now());
      await close();
      await page.locator(selector).waitFor({ state: "detached", timeout: 2_000 });
      const pwMs = await page.evaluate((start) => performance.now() - start, pwStart);
      const probe = await page.evaluate(() => {
        const target = window as Window & {
          __inPageDetach?: {
            t0: number;
            tRemove: number;
            exitPath: string | null;
          };
        };
        return target.__inPageDetach ?? null;
      });
      if (!probe || probe.t0 === 0 || probe.tRemove === 0) {
        throw new Error(`in-page detach observer missed ${selector}`);
      }
      const inPageMs = probe.tRemove - probe.t0;
      return {
        inPageMs,
        observeLagMs: pwMs - inPageMs,
        exitPath: probe.exitPath,
      };
    }

    async function measureFixtureScrimPress(css: string): Promise<{
      opacity: number;
      fillMode: string;
    }> {
      const browser = await (await getBrowser()).newContext();
      try {
        const page = await browser.newPage();
        await page.setContent(
          `<!doctype html><html><head><style>${css}</style></head><body>
<button type="button" data-testid="fixture-scrim" data-state="open" class="sidebar-scrim scrim-press ${DRAWER_SCRIM_MOTION}"></button>
</body></html>`
        );
        await waitEnterFinished(page, "[data-testid='fixture-scrim']");
        return await forceActiveStyles(page, "[data-testid='fixture-scrim']");
      } finally {
        await browser.close();
      }
    }

    it("finished enter fill both pins scrim-press :active at opacity 1 (R12 RED)", async () => {
      const css = await buildCss([
        "sidebar-scrim",
        "scrim-press",
        ...classTokens(DRAWER_SCRIM_MOTION),
      ]);
      const green = await measureFixtureScrimPress(css);
      expect(green.opacity, `product fill=${green.fillMode}`).toBeCloseTo(0.92, 2);

      const bothCss = `${css}\n[data-testid="fixture-scrim"] { animation-fill-mode: both; }\n`;
      const red = await measureFixtureScrimPress(bothCss);
      console.info(
        `panelMotion: R12 RED both-fill :active opacity=${red.opacity} fill=${red.fillMode} (product ${green.opacity}/${green.fillMode})`
      );
      expect(red.opacity, "restore both → :active opacity 1").toBe(1);
    }, 60_000);

    for (const scheme of ["light", "dark"] as const) {
      it(`${scheme}: 390 drawer enter/exit are --motion-fast and scrim exit plays`, async () => {
        const { browser, page } = await launchProbe("no-preference", scheme);
        try {
          await page.getByTestId("open-drawer").click();
          await page.locator('[data-testid="sidebar-scrim"][data-state="open"]').waitFor({
            state: "visible",
          });
          const drawer = await sample(page, "[data-testid='sidebar']");
          const scrim = await sample(page, "[data-testid='sidebar-scrim']");
          expect(
            await page.locator("[data-testid='sidebar']").getAttribute("data-open")
          ).toBe("");
          expect(Math.round(drawer.transitionDuration)).toBe(180);
          expect(scrim.name).toBe("motion-fade-in");
          expect(Math.round(scrim.duration)).toBe(180);
          expect(scrim.backdropFilter).toMatch(/blur\(\s*5px\s*\)/);

          await waitEnterFinished(page, "[data-testid='sidebar-scrim']");
          const pressed = await forceActiveStyles(
            page,
            "[data-testid='sidebar-scrim']"
          );
          console.info(
            `panelMotion: scrim :active after enter ${scheme} opacity=${pressed.opacity} fill=${pressed.fillMode} name=${pressed.name} scrimPressRule=${pressed.hasScrimPressRule}`
          );
          expect(
            pressed.hasScrimPressRule,
            `${scheme} harness CSS must include .scrim-press:active`
          ).toBe(true);
          expect(
            pressed.opacity,
            `${scheme} scrim :active opacity after enter fill=${pressed.fillMode}`
          ).toBeCloseTo(0.92, 2);

          const trace = await closeTrace(page, "[data-testid='sidebar-scrim']", () =>
            page.getByTestId("sidebar-scrim").dispatchEvent("click")
          );
          expect(trace.frames, `${scheme} scrim closed frames ${trace.frames}`).toBeGreaterThan(
            0
          );
          expect(trace.dwell, `${scheme} scrim dwell ${trace.dwell}`).toBeGreaterThanOrEqual(
            140
          );
          await page.locator("[data-testid='sidebar-scrim']").waitFor({
            state: "detached",
            timeout: 2_000,
          });
        } finally {
          await browser.close();
        }
      }, 60_000);

      it(`${scheme}: thread panel opens at 240ms and close exit plays`, async () => {
        const { browser, page } = await launchProbe("no-preference", scheme);
        try {
          await page.getByTestId("open-thread").click();
          await page.locator('[data-testid="thread-panel"][data-state="open"]').waitFor({
            state: "attached",
          });
          const opened = await sample(page, "[data-testid='thread-panel']");
          expect(opened.name).toBe("motion-slide-in-end");
          expect(Math.round(opened.duration)).toBe(240);

          await waitEnterFinished(page, "[data-testid='thread-panel'] [data-state='open']");
          const panelPressed = await forceActiveStyles(
            page,
            "[data-testid='thread-panel'] [data-state='open']"
          );
          const closePressed = await forceActiveStyles(
            page,
            "[data-testid='thread-close']"
          );
          console.info(
            `panelMotion: thread enter-fill vs :active ${scheme} panel opacity=${panelPressed.opacity} transform=${panelPressed.transform} fill=${panelPressed.fillMode} close transform=${closePressed.transform}`
          );
          expect(
            panelPressed.opacity,
            `${scheme} thread panel has no :active opacity; finished slide fill must not invent one`
          ).toBe(1);

          const [trace] = await Promise.all([
            closeTrace(page, "[data-testid='thread-panel']", () =>
              page.getByTestId("thread-close").click()
            ),
          ]);
          expect(trace.frames, `${scheme} panel closed frames`).toBeGreaterThan(0);
          expect(trace.dwell).toBeGreaterThanOrEqual(140);
          await page.locator("[data-testid='thread-panel']").waitFor({
            state: "detached",
            timeout: 2_000,
          });
        } finally {
          await browser.close();
        }
      }, 60_000);

      it(`${scheme}: ⌘K palette opens at 200ms and AnimatePresence holds the exit`, async () => {
        const { browser, page } = await launchProbe("no-preference", scheme);
        try {
          await page.getByTestId("open-palette").click();
          await page.locator("[data-testid='quick-switcher']").waitFor({
            state: "visible",
          });
          const overlay = await sample(page, "[data-testid='quick-switcher-overlay']");
          const content = await sample(page, "[data-testid='quick-switcher']");
          expect(overlay.name).toBe("motion-fade-in");
          expect(Math.round(overlay.duration)).toBe(200);
          expect(content.name).toBe("motion-zoom-in");
          expect(Math.round(content.duration)).toBe(200);

          await waitEnterFinished(page, "[data-testid='quick-switcher-overlay']");
          await waitEnterFinished(page, "[data-testid='quick-switcher']");
          const overlayPressed = await forceActiveStyles(
            page,
            "[data-testid='quick-switcher-overlay']"
          );
          const contentPressed = await forceActiveStyles(
            page,
            "[data-testid='quick-switcher']"
          );
          console.info(
            `panelMotion: palette enter-fill vs :active ${scheme} overlay opacity=${overlayPressed.opacity} fill=${overlayPressed.fillMode} content opacity=${contentPressed.opacity} transform=${contentPressed.transform} fill=${contentPressed.fillMode}`
          );
          expect(
            overlayPressed.opacity,
            `${scheme} palette overlay has no :active opacity; finished fade fill must not invent one`
          ).toBe(1);
          expect(
            contentPressed.opacity,
            `${scheme} palette content has no :active opacity; finished zoom fill must not invent one`
          ).toBe(1);

          const trace = await closeTrace(
            page,
            "[data-testid='quick-switcher-overlay']",
            () => page.keyboard.press("Escape")
          );
          console.info(
            `panelMotion: palette-exit ${scheme} dwell=${trace.dwell.toFixed(1)}ms`
          );
          if (scheme === "light") {
            lanePrint.dwellLightMs = trace.dwell;
          } else {
            lanePrint.dwellDarkMs = trace.dwell;
          }
          expect(trace.frames, `${scheme} palette closed frames`).toBeGreaterThan(0);
          expect(trace.dwell).toBeGreaterThanOrEqual(140);
          await page.locator("[data-testid='quick-switcher']").waitFor({
            state: "detached",
            timeout: 2_000,
          });
        } finally {
          await browser.close();
        }
      }, 60_000);
    }

    it("desktop sidebar collapse is --motion-standard (240ms)", async () => {
      const { browser, page } = await launchProbe("no-preference", "light");
      try {
        await page.setViewportSize({ width: 1280, height: 800 });
        const rest = await sample(page, "[data-testid='drawer-shell']");
        expect(Math.round(rest.transitionDuration)).toBe(240);
        await page.getByTestId("toggle-sidebar-fold").click();
        const folded = await sample(page, "[data-testid='drawer-shell']");
        expect(Math.round(folded.transitionDuration)).toBe(240);
        expect(
          await page
            .locator("[data-testid='drawer-shell']")
            .getAttribute("data-sidebar-collapsed")
        ).toBe("");
      } finally {
        await browser.close();
      }
    }, 60_000);

    async function behindPoint(page: import("playwright").Page) {
      const box = await page.getByTestId("click-behind").boundingBox();
      if (!box) throw new Error("click-behind missing");
      return {
        x: box.x + Math.max(16, box.width - 24),
        y: box.y + Math.max(16, box.height - 24),
      };
    }

    async function behindClicks(page: import("playwright").Page): Promise<number> {
      return page.getByTestId("click-behind").evaluate((el) =>
        Number(el.getAttribute("data-clicks") ?? "0")
      );
    }

    async function waitOverlayGone(
      page: import("playwright").Page,
      overlaySelector: string
    ) {
      const overlay = page.locator(overlaySelector).first();
      if ((await overlay.count()) === 0) return;
      // #3100: the overlay can finish its exit between `count()` and this
      // read; `getAttribute` on a node that is already gone then waits out the
      // whole 30s action timeout. Vanishing here means "gone", which is the
      // goal of this helper. The 10s detach wait is cleanup, not a contract:
      // the exit timing itself is measured in-page elsewhere.
      const state = await overlay
        .getAttribute("data-state", { timeout: 1_000 })
        .catch(() => null);
      if (state === "open") {
        await page.keyboard.press("Escape");
      }
      await overlay.waitFor({ state: "detached", timeout: 10_000 });
    }

    /**
     * With reduced motion the node leaves in one frame; the ordinary exit takes 150ms. The line sits
     * between the two so a cloud machine 1.65 times slower (52ms, 2026-12-28) is not read as motion.
     * What tells the two apart is `exitPath`; this only bounds how long the node may linger.
     */
    const REDUCED_DETACH_LIMIT_MS = 100;

    /**
     * Wait for `data-state=closed` on a pinned node, then sample at `delayMs`
     * in the same in-page turn. Stop (connected=false) once the node detaches.
     * 30/60/90 sits inside the 150ms modal exit with margin; 120 flaked under
     * full-suite CDP load (#1997 H-1).
     */
    async function sampleClosedOverlayAfter(
      page: import("playwright").Page,
      overlaySelector: string,
      delayMs: number
    ): Promise<{ connected: boolean; state: string | null; pointerEvents: string }> {
      return page.evaluate(
        ({ selector, ms }) =>
          new Promise((resolve, reject) => {
            const el = document.querySelector(selector);
            if (!el) {
              resolve({ connected: false, state: null, pointerEvents: "" });
              return;
            }
            const waitClosed = (deadline: number) => {
              if (!el.isConnected) {
                resolve({ connected: false, state: null, pointerEvents: "" });
                return;
              }
              if (el.getAttribute("data-state") === "closed") {
                window.setTimeout(() => {
                  if (!el.isConnected) {
                    resolve({ connected: false, state: null, pointerEvents: "" });
                    return;
                  }
                  resolve({
                    connected: true,
                    state: el.getAttribute("data-state"),
                    pointerEvents: getComputedStyle(el).pointerEvents,
                  });
                }, ms);
                return;
              }
              if (performance.now() > deadline) {
                reject(new Error(`${selector} never reached data-state=closed`));
                return;
              }
              requestAnimationFrame(() => waitClosed(deadline));
            };
            waitClosed(performance.now() + 500);
          }),
        { selector: overlaySelector, ms: delayMs }
      );
    }

    async function assertClickThrough(
      page: import("playwright").Page,
      open: () => Promise<void>,
      overlaySelector: string
    ) {
      await open();
      const { x, y } = await behindPoint(page);
      const blockedBefore = await behindClicks(page);
      await page.mouse.click(x, y);
      expect(
        await behindClicks(page),
        `${overlaySelector} open overlay must block the control behind`
      ).toBe(blockedBefore);

      for (const delay of [30, 60, 90]) {
        await waitOverlayGone(page, overlaySelector);
        await open();
        await page.keyboard.press("Escape");
        const sample = await sampleClosedOverlayAfter(page, overlaySelector, delay);
        expect(sample.state, `t+${delay}ms overlay data-state`).toBe("closed");
        expect(sample.pointerEvents, `t+${delay}ms overlay pointer-events`).toBe("none");
        const before = await behindClicks(page);
        await page.mouse.click(x, y);
        expect(
          await behindClicks(page),
          `t+${delay}ms click behind ${overlaySelector}`
        ).toBe(before + 1);
      }
      await waitOverlayGone(page, overlaySelector);
    }

    it("Escape then click-behind at 30/60/90ms lands on palette + two R1a dialogs; open still blocks", async () => {
      const { browser, page } = await launchProbe("no-preference", "light");
      try {
        await page.setViewportSize({ width: 1280, height: 800 });

        await assertClickThrough(
          page,
          async () => {
            await page.getByTestId("open-palette").click();
            await page.locator("[data-testid='quick-switcher-overlay'][data-state='open']").waitFor({
              state: "attached",
            });
            await page.locator("[data-testid='quick-switcher'][data-state='open']").waitFor({
              state: "visible",
            });
          },
          "[data-testid='quick-switcher-overlay']"
        );

        await page.locator("[data-testid='quick-switcher-overlay']").waitFor({
          state: "detached",
          timeout: 2_000,
        });

        await assertClickThrough(
          page,
          async () => {
            await page.getByTestId("open-create-channel").click();
            await page.locator("[data-testid='create-channel-name']").waitFor({
              state: "visible",
            });
            await page.locator(".bg-scrim[data-state='open']").waitFor({ state: "attached" });
          },
          ".bg-scrim"
        );

        await page.locator(".bg-scrim").waitFor({ state: "detached", timeout: 2_000 });

        await assertClickThrough(
          page,
          async () => {
            await page.getByTestId("profile-card").click();
            await page.getByTestId("profile-logout").click();
            await page.locator("[data-testid='profile-logout-confirm'][data-state='open']").waitFor({
              state: "visible",
            });
            await page.locator("[data-testid='profile-card-menu']").waitFor({
              state: "detached",
              timeout: 2_000,
            });
            await page.locator(".bg-scrim[data-state='open']").waitFor({ state: "attached" });
          },
          ".bg-scrim"
        );
      } finally {
        await browser.close();
      }
    }, 120_000);

    it("reduced-motion: durations are 0 and scrim/palette detach within one frame", async () => {
      const { browser, page } = await launchProbe("reduce", "light");
      try {
        await page.getByTestId("open-drawer").click();
        await page.locator("[data-testid='sidebar-scrim']").waitFor({ state: "visible" });
        const scrim = await sample(page, "[data-testid='sidebar-scrim']");
        const drawer = await sample(page, "[data-testid='sidebar']");
        expect(Math.round(scrim.duration)).toBe(0);
        expect(Math.round(drawer.transitionDuration)).toBe(0);

        const scrimDetach = await measureInPageDetach(
          page,
          "[data-testid='sidebar-scrim']",
          () => page.getByTestId("sidebar-scrim").dispatchEvent("click"),
          "click"
        );
        lanePrint.scrimInPageMs = scrimDetach.inPageMs;
        lanePrint.scrimExitPath = scrimDetach.exitPath;
        console.info(
          `panelMotion: reduced-motion scrim inPage=${scrimDetach.inPageMs.toFixed(1)}ms observeLag=${scrimDetach.observeLagMs.toFixed(1)}ms exitPath=${scrimDetach.exitPath}`
        );
        expect(
          scrimDetach.inPageMs,
          `reduced-motion scrim in-page detach ${scrimDetach.inPageMs}ms`
        ).toBeLessThan(REDUCED_DETACH_LIMIT_MS);
        expect(
          scrimDetach.exitPath,
          "scrim exit path is observed on the node, not inferred from duration"
        ).toBe("reduce");

        await page.getByTestId("open-thread").click();
        await page.locator("[data-testid='thread-panel']").waitFor({ state: "attached" });
        const panel = await sample(page, "[data-testid='thread-panel']");
        expect(Math.round(panel.duration)).toBe(0);
        await page.getByTestId("thread-close").click();
        await page.locator("[data-testid='thread-panel']").waitFor({
          state: "detached",
          timeout: 2_000,
        });

        await page.getByTestId("open-palette").click();
        await page.locator("[data-testid='quick-switcher']").waitFor({
          state: "attached",
        });
        const overlay = await sample(page, "[data-testid='quick-switcher-overlay']");
        expect(Math.round(overlay.duration)).toBe(0);
        const paletteDetach = await measureInPageDetach(
          page,
          "[data-testid='quick-switcher']",
          () => page.keyboard.press("Escape"),
          "escape"
        );
        lanePrint.paletteInPageMs = paletteDetach.inPageMs;
        lanePrint.paletteObserveLagMs = paletteDetach.observeLagMs;
        lanePrint.exitPath = paletteDetach.exitPath;
        console.info(
          `panelMotion: reduced-motion palette inPage=${paletteDetach.inPageMs.toFixed(1)}ms observeLag=${paletteDetach.observeLagMs.toFixed(1)}ms exitPath=${paletteDetach.exitPath}`
        );
        expect(
          paletteDetach.inPageMs,
          `reduced-motion palette in-page detach ${paletteDetach.inPageMs}ms`
        ).toBeLessThan(REDUCED_DETACH_LIMIT_MS);
        expect(
          paletteDetach.exitPath,
          "palette exit path is observed on the node, not inferred from duration"
        ).toBe("reduce");
        printLaneSummary();
      } finally {
        await browser.close();
      }
    }, 60_000);

    it("thread reopen during exit at 20/60/100ms shows the requested root", async () => {
      const { browser, page } = await launchProbe("no-preference", "light");
      const ROOT_A = "00000000-0000-7000-8000-000000000301";
      const ROOT_B = "00000000-0000-7000-8000-000000000302";
      const rows: string[] = [];
      try {
        const run = async (
          closeHow: "x" | "escape",
          anchor: "open-thread" | "open-thread-other",
          delayMs: number
        ) => {
          const expected = anchor === "open-thread-other" ? ROOT_B : ROOT_A;
          await page.getByTestId("open-thread").click({ force: true });
          await page.locator("[data-testid='thread-panel']").waitFor({
            state: "attached",
          });
          if (closeHow === "x") {
            await page.getByTestId("thread-close").click();
          } else {
            await page.locator("[data-testid='thread-panel']").press("Escape");
          }
          await page.waitForTimeout(delayMs);
          await page.getByTestId(anchor).click({ force: true });
          const requested = page.locator(
            `[data-testid='thread-panel'][data-root-id='${expected}']`
          );
          await requested.waitFor({ state: "attached", timeout: 2_000 });
          const present = await page.locator("[data-testid='thread-panel']").count();
          const rootId = await requested.first().getAttribute("data-root-id");
          const ok = present > 0 && rootId === expected;
          rows.push(
            `  ${anchor === "open-thread" ? "same" : "other"} anchor @ ${String(delayMs).padStart(3)}ms -> panel ${ok ? "OPENS" : "DOES NOT OPEN"} root=${rootId ?? "none"}`
          );
          expect(present, `${closeHow} ${anchor} @ ${delayMs}ms`).toBeGreaterThan(0);
          expect(rootId).toBe(expected);
          await requested.getByTestId("thread-close").click();
          await page.locator("[data-testid='thread-panel']").waitFor({
            state: "detached",
            timeout: 2_000,
          });
        };

        for (const delay of [20, 60, 100] as const) {
          await run("x", "open-thread", delay);
          await run("x", "open-thread-other", delay);
        }
        await run("escape", "open-thread", 20);
        await run("escape", "open-thread", 100);

        await page.getByTestId("open-thread").click({ force: true });
        await page.locator("[data-testid='thread-panel']").waitFor({ state: "attached" });
        await Promise.all([
          page.getByTestId("thread-close").click(),
          page.getByTestId("open-thread-other").click({ force: true }),
        ]);
        const raceCount = await page.locator("[data-testid='thread-panel']").count();
        rows.push(`  real-mouse race -> panel count ${raceCount}`);
        console.info(`dead-window-sweep\n${rows.join("\n")}`);
        expect(raceCount).toBe(1);
      } finally {
        await browser.close();
      }
    }, 60_000);

    it("⌘K filter keystrokes do not replay item fade; focus returns to opener", async () => {
      const { browser, page } = await launchProbe("no-preference", "light");
      try {
        await page.evaluate(() => {
          const w = window as Window & {
            __itemAnim?: number;
            __containerAnim?: number;
          };
          w.__itemAnim = 0;
          w.__containerAnim = 0;
          document.addEventListener(
            "animationstart",
            (event) => {
              const target = event.target;
              if (!(target instanceof Element)) return;
              if (target.closest("[cmdk-item]")) {
                w.__itemAnim = (w.__itemAnim ?? 0) + 1;
                return;
              }
              if (target.closest("[data-testid='quick-switcher']")) {
                w.__containerAnim = (w.__containerAnim ?? 0) + 1;
              }
            },
            true
          );
        });
        await page.getByTestId("open-palette").click();
        await page.locator("[data-testid='quick-switcher']").waitFor({
          state: "visible",
        });
        await page.locator("[cmdk-item]").first().waitFor({ state: "visible" });
        await page.waitForTimeout(80);
        const afterOpen = await page.evaluate(() => {
          const w = window as Window & {
            __itemAnim?: number;
            __containerAnim?: number;
          };
          return {
            items: w.__itemAnim ?? 0,
            container: w.__containerAnim ?? 0,
            rows: document.querySelectorAll("[cmdk-item]").length,
          };
        });
        expect(afterOpen.rows, `rows on open ${afterOpen.rows}`).toBeGreaterThan(0);
        expect(afterOpen.container, `container animationstart on open ${afterOpen.container}`).toBeLessThanOrEqual(
          1
        );
        expect(afterOpen.items, `item animationstart on open ${afterOpen.items}`).toBe(0);
        await page.evaluate(() => {
          const w = window as Window & { __itemAnim?: number };
          w.__itemAnim = 0;
        });
        await page.locator("[data-testid='quick-switcher-input']").click();
        await page.keyboard.type("abc");
        await page.keyboard.press("Backspace");
        await page.waitForTimeout(80);
        const counts = await page.evaluate(() => {
          const w = window as Window & {
            __itemAnim?: number;
            __containerAnim?: number;
          };
          return {
            items: w.__itemAnim ?? 0,
            container: w.__containerAnim ?? 0,
            rows: document.querySelectorAll("[cmdk-item]").length,
          };
        });
        expect(counts.rows, `rows after keystrokes ${counts.rows}`).toBeGreaterThan(0);
        expect(counts.items, `item animationstart ${counts.items}`).toBe(0);

        await page.keyboard.press("Escape");
        await page.locator("[data-testid='quick-switcher']").waitFor({
          state: "detached",
          timeout: 2_000,
        });
        const focused = await page.evaluate(
          () => document.activeElement?.getAttribute("data-testid") ?? document.activeElement?.tagName
        );
        console.info(
          `palette-keystrokes open-container=${afterOpen.container} type-items=${counts.items} rows=${counts.rows} focus=${focused}`
        );
        expect(focused, `focus after palette close: ${focused}`).toBe("open-palette");
      } finally {
        await browser.close();
      }
    }, 60_000);
  }
);

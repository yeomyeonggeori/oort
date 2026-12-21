import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "tailwindcss";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BIG_EMOJI_POP_FROM,
  ENTER_CONVERSATION_ANIMATION_NAME,
  ENTER_CONVERSATION_CLASS,
  MODAL_CONTENT_MOTION,
  MODAL_OVERLAY_MOTION,
  POPOVER_MOTION,
  PRESS_CLASS,
  REACTION_CHIP_STAGGER_MS,
  REACTION_EMOJI_BUMP_SHAPE,
  REACTION_EMOJI_PRESS_SHAPE,
  REACTION_FOLLOW_DELAY_MS,
  REACTION_MOTION,
  REACTION_PAUSE_DELAY_MS,
  REACTION_POP_FROM,
  REACTION_RECENT_WINDOW_MS,
  REACTION_SHAPE_EASE,
  REACTION_SHEET_STAGGER_MS,
  REACTION_SPRING,
  REACTION_SPRING_WINDOW_MS,
  SEND_ARRIVE_EASE,
  SEND_ARRIVE_MS,
  SEND_ARRIVE_POP_FROM,
  SEND_ARRIVE_RISE_FACTOR,
  SEND_ARRIVE_RISE_FACTOR_HEAD,
  SEND_ARRIVE_WINDOW_MS,
  cubicBezierProgress,
  shapeValue,
  springProgress,
} from "./motion";
import { buttonVariants } from "./ui/button";
import { browserLaunchBlocked } from "@/testing/agentSandbox";
import {
  collectLocalCssGraph,
  readComposedTokensCss,
  TOKENS_ENTRY_PATH,
} from "../../scripts/lib/cssSource.mjs";

/**
 * ADR-0179 D1·D2·D3(값)·D4·D5·D6·D9·D10 — 토큰·상수·눌림 단일점·강제 기제.
 *
 * red proof (이 파일이 지키는 것):
 *   - motion.css 에서 토큰 하나 삭제 → 아래 사다리/엘리베이션 단정이 붉다
 *   - tokens.css 에 사다리 밖 `\d+ms` 한 줄 → D10 단정이 붉다
 *   - button variant 에서 `press` 제거 → D5 단정이 붉다
 *   - reduced-motion 블록 제거 → D9 단정이 붉다
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const require_ = createRequire(import.meta.url);
const MOTION_CSS_PATH = fileURLToPath(new URL("./motion.css", import.meta.url));
const MOTION_CSS = readFileSync(MOTION_CSS_PATH, "utf8");
const TOKENS_ENTRY_CSS = readFileSync(TOKENS_ENTRY_PATH, "utf8");
const TOKENS_CSS = readComposedTokensCss();
const BUTTON_TSX = readFileSync(new URL("./ui/button.tsx", import.meta.url), "utf8");

const LADDER = {
  instant: "120ms",
  fast: "180ms",
  standard: "240ms",
  arrival: "500ms",
} as const;

const BUTTON_VARIANTS = [
  "default",
  "secondary",
  "ghost",
  "destructive",
  "outline",
] as const;

/**
 * H-1 runtime probe needs a Playwright Chromium binary. Local gates and the
 * design-review lane have it; GitHub Actions `vitest` does not run
 * `playwright install`, and `.github/**` is out of this ticket. Missing
 * package or missing executable → skip (never a silent green: warn + skipIf).
 */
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
    `H-1 runtime probe skipped: Playwright Chromium executable missing (${chromiumAvailability.path})`
  );
}

/** 주석을 벗긴 소스. 주석은 옛 값과 반례를 그대로 인용한다. */
function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(?<!:)\/\/.*$/gm, "");
}

/** ADR-0159 온보딩 예외 블록 (650/760·300ms). 마커가 없으면 면제하지 않는다. */
function stripOnboardingException(css: string): string {
  const start = css.indexOf("Onboarding S0 motion");
  if (start < 0) return css;
  const after = css.slice(start);
  const endRel = after.search(/\n@layer base/);
  if (endRel < 0) return css;
  return css.slice(0, start) + css.slice(start + endRel);
}

function msLiterals(source: string): string[] {
  return [...source.matchAll(/(\d+)ms/g)].map((match) => match[1] + "ms");
}

async function loadStylesheet(id: string, base: string) {
  if (id === "tailwindcss" || id.endsWith("tailwindcss/index.css")) {
    const path = require_.resolve("tailwindcss/index.css");
    return { path, base: dirname(path), content: readFileSync(path, "utf8") };
  }
  const path = id.startsWith(".") || id.startsWith("/") ? `${base}/${id}` : id;
  return { path, base: dirname(path), content: readFileSync(path, "utf8") };
}

// #3100: compiled CSS is a pure function of the candidates, and the Tailwind
// compile was the dominant per-test cost under CPU contention (inside each
// test's 20s budget). Memoized per file; output is identical.
const cssCache = new Map<string, Promise<string>>();
function buildCss(candidates: string[]): Promise<string> {
  const key = candidates.join("\u0000");
  let hit = cssCache.get(key);
  if (!hit) {
    hit = (async () => {
      const compiler = await compile(TOKENS_ENTRY_CSS, { base: HERE, loadStylesheet });
      return compiler.build(candidates);
    })();
    cssCache.set(key, hit);
  }
  return hit;
}

// #3100: one Chromium per file, launched in a hook with its own budget rather
// than inside a test's 20s timeout. Each test still gets a fresh page in a
// fresh context.
let sharedBrowser: Promise<import("playwright").Browser> | null = null;
function getBrowser(): Promise<import("playwright").Browser> {
  if (!sharedBrowser) {
    sharedBrowser = import("playwright").then(({ chromium }) => chromium.launch());
  }
  return sharedBrowser;
}
beforeAll(async () => {
  if (!chromiumAvailable) return;
  await getBrowser();
}, 120_000);
afterAll(async () => {
  if (!sharedBrowser) return;
  const browser = await sharedBrowser;
  sharedBrowser = null;
  await browser.close();
}, 60_000);

/**
 * #4269: how long the H-1 runtime probe waits for `transitionrun:transform`.
 * A healthy product answers within a few frames; only a product that never runs
 * the press transition spends this budget (and then fails with its `events=`).
 */
const TRANSITION_RUN_BUDGET_MS = 5_000;

function classTokens(className: string): string[] {
  return className.split(/\s+/).filter(Boolean);
}

/** Tailwind v4 가 셀렉터에 쓰는 이스케이프. compile-probe 와 같은 자. */
function escapedClassSelector(candidate: string): string {
  return "." + candidate.replace(/[:[\]=.!]/g, (ch) => "\\" + ch);
}

/** Cascade winner: a later duplicate `@keyframes` of the same name wins. */
function lastAtKeyframeBlock(css: string, name: string): string {
  const re = new RegExp(`@keyframes\\s+${name}\\s*\\{`, "g");
  let lastIndex = -1;
  let match = re.exec(css);
  while (match) {
    lastIndex = match.index;
    match = re.exec(css);
  }
  if (lastIndex < 0) {
    throw new Error(`@keyframes ${name} 이 없다`);
  }
  const open = css.indexOf("{", lastIndex);
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    const ch = css[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(lastIndex, i + 1);
    }
  }
  throw new Error(`@keyframes ${name} 블록이 닫히지 않는다`);
}

function lastPressOrColorsTransition(css: string): {
  selector: string;
  body: string;
} {
  const rules = [
    ...css.matchAll(/(\.press|\.transition-colors)\s*\{([^}]*)\}/g),
  ].filter((match) => /transition-property:/.test(match[2]));
  if (rules.length === 0) {
    throw new Error(".press / .transition-colors 에 transition-property 가 없다");
  }
  const last = rules[rules.length - 1];
  return { selector: last[1], body: last[2] };
}

describe("ADR-0179 D1 duration 사다리", () => {
  it.each(Object.entries(LADDER))("--motion-%s 는 %s", (name, value) => {
    expect(MOTION_CSS).toMatch(new RegExp(`--motion-${name}:\\s*${value}`));
  });
});

describe("ADR-0179 D2 easing", () => {
  it("standard·arrival 두 곡선이 있다", () => {
    expect(MOTION_CSS).toMatch(
      /--motion-ease-standard:\s*cubic-bezier\(\s*0\.25\s*,\s*1\s*,\s*0\.5\s*,\s*1\s*\)/
    );
    expect(MOTION_CSS).toMatch(
      /--motion-ease-arrival:\s*cubic-bezier\(\s*0\.16\s*,\s*1\s*,\s*0\.3\s*,\s*1\s*\)/
    );
  });
});

describe("ADR-0179 D3 도착 값", () => {
  it("distance·blur 토큰이 있다", () => {
    expect(MOTION_CSS).toMatch(/--motion-distance-arrival:\s*0\.75rem/);
    expect(MOTION_CSS).toMatch(/--motion-blur-arrival:\s*2px/);
  });

  it("키프레임 motion-enter-conversation 이 arrival 사다리로 blur·opacity·translateY 를 한 번에 쓴다", () => {
    expect(ENTER_CONVERSATION_ANIMATION_NAME).toBe("motion-enter-conversation");
    expect(ENTER_CONVERSATION_CLASS).toBe("enter-conversation");
    expect(MOTION_CSS).toMatch(/@keyframes\s+motion-enter-conversation\s*\{/);
    const block = lastAtKeyframeBlock(
      MOTION_CSS,
      ENTER_CONVERSATION_ANIMATION_NAME
    );
    expect(block).toMatch(/blur\(\s*var\(--motion-blur-arrival\)\s*\)/);
    expect(block).toMatch(/opacity:\s*0/);
    expect(block).toMatch(/translateY\(\s*var\(--motion-distance-arrival\)\s*\)/);
    const toIdx = block.search(/\bto\s*\{/);
    expect(toIdx).toBeGreaterThan(0);
    const toBlock = block.slice(toIdx, toIdx + 220);
    expect(toBlock).toMatch(/filter:\s*blur\(0\)/);
    expect(toBlock).toMatch(/opacity:\s*1;/);
    expect(toBlock).not.toMatch(/opacity:\s*0\.2/);
    expect(toBlock).toMatch(/transform:\s*translateY\(0\)/);
    expect(toBlock).not.toMatch(/blur\(\s*var\(--motion-blur-arrival\)\s*\)/);
    expect(toBlock).not.toMatch(
      /translateY\(\s*var\(--motion-distance-arrival\)\s*\)/
    );
  });

  it("enter-conversation 유틸이 키프레임을 arrival·arrival-ease 로 조립하고 규칙을 낸다", async () => {
    expect(MOTION_CSS).toMatch(
      /animation:\s*motion-enter-conversation\s+var\(--motion-arrival\)\s+var\(--motion-ease-arrival\)\s+1\s+both/
    );
    const utility = MOTION_CSS.match(
      /@utility enter-conversation \{[\s\S]*?\}/
    );
    expect(utility, "enter-conversation @utility 가 없다").not.toBeNull();
    expect(utility?.[0]).toMatch(/var\(--motion-ease-arrival\)\s+1\s+both/);
    expect(utility?.[0]).not.toMatch(
      /var\(--motion-ease-arrival\)\s+[2-9]\s+both/
    );
    expect(utility?.[0]).not.toMatch(
      /var\(--motion-ease-arrival\)\s+both/
    );
    const css = await buildCss([ENTER_CONVERSATION_CLASS]);
    const selector = escapedClassSelector(ENTER_CONVERSATION_CLASS);
    expect(css.includes(selector), "enter-conversation 이 규칙을 내지 않는다").toBe(
      true
    );
    const from = css.indexOf(selector);
    const snippet = css.slice(from, from + 400);
    expect(snippet).toMatch(/motion-enter-conversation/);
    expect(snippet).toMatch(/var\(--motion-arrival\)/);
    expect(snippet).toMatch(/var\(--motion-ease-arrival\)/);
    expect(snippet).toMatch(/animation-iteration-count:\s*1|1\s+both|iteration-count:\s*1/);
    expect(snippet).toMatch(/\bboth\b/);
  });

  it("slide-in-end / slide-out-end assemble standard open and fast close", () => {
    expect(MOTION_CSS).toMatch(/@keyframes\s+motion-slide-in-end/);
    expect(MOTION_CSS).toMatch(/@keyframes\s+motion-slide-out-end/);
    expect(MOTION_CSS).toMatch(
      /animation:\s*motion-slide-in-end\s+var\(--motion-standard\)/
    );
    expect(MOTION_CSS).toMatch(
      /animation:\s*motion-slide-out-end\s+var\(--motion-fast\)/
    );
  });

  it.skipIf(!chromiumAvailable)(
    "enter-conversation 재생 횟수 1, animationName 일치, duration 500ms",
    async () => {
      const css = await buildCss([ENTER_CONVERSATION_CLASS]);
      const browser = await getBrowser();
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        await page.emulateMedia({ reducedMotion: "no-preference" });
        await page.setContent(
          `<!doctype html><html><head><style>${css}</style></head><body><article id="row" class="${ENTER_CONVERSATION_CLASS}">새 메시지</article></body></html>`
        );
        const measured = await page.evaluate(async () => {
          const el = document.getElementById("row");
          if (!el) throw new Error("row missing");
          const style = getComputedStyle(el);
          const animations = el.getAnimations();
          const playCount = animations.filter(
            (animation) => animation.playState === "running" || animation.playState === "finished"
          ).length;
          const anim = animations[0];
          const durationMs =
            anim && anim.effect && typeof anim.effect.getComputedTiming === "function"
              ? anim.effect.getComputedTiming().duration
              : null;
          const named = anim as unknown as { animationName?: string };
          const animationName = named.animationName ?? null;
          // #3100: was a 1200ms `setTimeout` window counting animationend.
          // Under load the 500ms entrance had not ended inside 1200ms of test
          // clock (count 0). Count on the page's own clock instead: wait for
          // the first animationend, then 3 more frames (a replay would start
          // and its start would be visible as running animation by then),
          // then require no animation of this name is still running/pending.
          const ends = await new Promise<number>((resolve) => {
            let count = 0;
            const onEnd = async (event: AnimationEvent) => {
              if (event.animationName !== "motion-enter-conversation") return;
              count += 1;
              if (count !== 1) return;
              await new Promise<void>((done) => {
                const step = (left: number) =>
                  left <= 0 ? done() : requestAnimationFrame(() => step(left - 1));
                step(3);
              });
              el.removeEventListener("animationend", onEnd);
              const replaying = el
                .getAnimations()
                .some((animation) => animation.playState !== "finished");
              resolve(replaying ? count + 1 : count);
            };
            el.addEventListener("animationend", onEnd);
          });
          if (anim) {
            anim.finish();
          }
          const landed = getComputedStyle(el);
          return {
            playCount,
            durationMs,
            animationName,
            ends,
            iterationCount: style.animationIterationCount,
            fillMode: style.animationFillMode,
            landedOpacity: landed.opacity,
            landedFilter: landed.filter,
            landedTransform: landed.transform,
          };
        });
        expect(measured.playCount, `playCount=${measured.playCount}`).toBe(1);
        expect(measured.animationName).toBe(ENTER_CONVERSATION_ANIMATION_NAME);
        expect(measured.durationMs).toBe(500);
        expect(measured.ends).toBe(1);
        expect(measured.iterationCount).toBe("1");
        expect(measured.fillMode).toBe("both");
        expect(measured.landedOpacity).toBe("1");
        expect(
          measured.landedFilter === "none" ||
            measured.landedFilter === "blur(0px)"
        ).toBe(true);
        expect(
          measured.landedTransform === "none" ||
            measured.landedTransform === "matrix(1, 0, 0, 1, 0, 0)"
        ).toBe(true);
      } finally {
        await context.close();
      }
    },
    20_000
  );

  it.skipIf(!chromiumAvailable)(
    "클래스가 없으면 재생 0",
    async () => {
      const css = await buildCss([ENTER_CONVERSATION_CLASS]);
      const browser = await getBrowser();
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        await page.setContent(
          `<!doctype html><html><head><style>${css}</style></head><body><article id="row">이미 있던 행</article></body></html>`
        );
        const playCount = await page.evaluate(() => {
          const el = document.getElementById("row");
          if (!el) throw new Error("row missing");
          return el.getAnimations().length;
        });
        expect(playCount).toBe(0);
      } finally {
        await context.close();
      }
    },
    20_000
  );
});

describe("ADR-0179 D4 모달 상수", () => {
  it("열림 200·닫힘 150 은 motion.css 한 곳에 산다 (사다리 밖 예외 2호)", () => {
    expect(MOTION_CSS).toMatch(/--motion-modal-open:\s*200ms/);
    expect(MOTION_CSS).toMatch(/--motion-modal-close:\s*150ms/);
  });

  it.each([
    ["MODAL_OVERLAY_MOTION", MODAL_OVERLAY_MOTION],
    ["MODAL_CONTENT_MOTION", MODAL_CONTENT_MOTION],
    ["POPOVER_MOTION", POPOVER_MOTION],
  ] as const)("%s 의 모든 클래스가 규칙을 낸다", async (name, className) => {
    const tokens = classTokens(className);
    expect(tokens.length, name).toBeGreaterThan(0);
    expect(tokens, `${name} 은 ease-out/ease-in 을 들지 않는다`).not.toContain(
      "ease-out"
    );
    expect(tokens).not.toContain("ease-in");

    for (const token of tokens) {
      const css = await buildCss([token]);
      const selector = escapedClassSelector(token);
      expect(
        css.includes(selector),
        `${name}: ${token} 이 규칙을 내지 않는다 (no rule emitted)`
      ).toBe(true);
      const from = css.indexOf(selector);
      const snippet = css.slice(from, from + 280);
      expect(
        snippet,
        `${name}: ${token} 규칙에 Tailwind ease-out/in 금지`
      ).not.toMatch(/--ease-out\b|--ease-in\b/);
    }
  });
});

describe("ADR-0179 D5 눌림 단일점", () => {
  it("PRESS_CLASS 는 press 유틸이다", () => {
    expect(PRESS_CLASS).toBe("press");
  });

  it("button 의 모든 variant 가 press 를 든다", () => {
    const variantBlock = BUTTON_TSX.match(/variant:\s*\{([\s\S]*?)\n\s*\},/);
    expect(variantBlock, "buttonVariants.variant 블록").toBeTruthy();
    const declared = [
      ...variantBlock![1].matchAll(/^\s*([A-Za-z]+):/gm),
    ].map((match) => match[1]);
    expect(declared.sort()).toEqual([...BUTTON_VARIANTS].sort());

    for (const variant of BUTTON_VARIANTS) {
      expect(
        buttonVariants({ variant }),
        `${variant} variant 에 press`
      ).toContain("press");
    }
  });

  it("press 유틸은 :active 에서 scale(0.98) 을 instant 로 전이한다", async () => {
    const css = await buildCss(["press"]);
    expect(css).toMatch(/scale\(\s*0\.98\s*\)/);
    expect(css).toMatch(/--motion-instant/);
  });

  // (a) static H-1 proof — compile the real Button class list. Always runs.
  // (a) static H-1 proof — always runs (CI included). Compiles the real
  // buttonVariants base list through Tailwind; last transition-property
  // owner is .press, contains transform, excludes outline-color.
  it("Button 은 press 만 들고, 마지막 transition-property 에 transform 이 있고 outline-color 는 없다", async () => {
    const className = buttonVariants({ variant: "default" });
    expect(className).toContain("press");
    expect(className.split(/\s+/)).not.toContain("transition-colors");

    const css = await buildCss(classTokens(className));
    const last = lastPressOrColorsTransition(css);
    expect(last.selector, "캐스케이드 마지막 소유자는 press").toBe(".press");
    expect(last.body).toMatch(/transform/);
    expect(last.body).not.toMatch(/outline-color/);
  });

  it("press 와 transition-colors 가 함께여도 press 가 이긴다", async () => {
    const css = await buildCss(["transition-colors", "press"]);
    const last = lastPressOrColorsTransition(css);
    expect(last.selector).toBe(".press");
    expect(last.body).toMatch(/transform/);
    expect(last.body).not.toMatch(/outline-color/);
  });

  it("press 목록에 outline-color 가 들어가면 붉다 (M-1 / #1210 D3)", async () => {
    const css = await buildCss(["press"]);
    const pressRules = [...css.matchAll(/\.press\s*\{([^}]*)\}/g)].filter(
      (match) => /transition-property:/.test(match[1])
    );
    expect(pressRules.length).toBeGreaterThan(0);
    for (const rule of pressRules) {
      expect(rule[1]).not.toMatch(/outline-color/);
    }
  });

  // (b) runtime H-1 probe. Runs in local gates (developer machines and the
  // design-review lane have the browser). CI unit-test lane does not
  // `playwright install`; this skip is the recorded gap — DS-3 3짝 캡처가
  // 런타임 모션 측정을 인수한다.
  it.skipIf(!chromiumAvailable)(
    "mousedown 에서 transform 전이가 돈다 (H-1 runtime)",
    async () => {
      const className = buttonVariants({ variant: "secondary" });
      const css = await buildCss(classTokens(className));
      const browser = await getBrowser();
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        await page.setContent(
          `<!doctype html><html><head><style>${css}</style></head><body><button id="b" class="${className}">변경 저장</button></body></html>`
        );
        const el = page.locator("#b");
        await el.evaluate((node) => {
          const target = node as HTMLElement & { __ev: string[] };
          target.__ev = [];
          for (const type of ["transitionrun", "transitionend"] as const) {
            node.addEventListener(type, (event) => {
              target.__ev.push(
                `${type}:${(event as TransitionEvent).propertyName}`
              );
            });
          }
        });
        const box = await el.boundingBox();
        if (!box) throw new Error("button box missing");
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        // #4269: wait for the event itself, never for a number of frames or
        // milliseconds. `transform` is compositor-driven: the transition is
        // created in mousedown's own style recalc but stays `pending`, and its
        // `transitionrun` is withheld, until the compositor confirms the start
        // (a cross-thread round trip of a couple of frames). `background-color`
        // (the hover) starts on the main thread, so its run is already in. Under
        // CPU load queued BeginFrames drain back to back: #3100's 3 rAF
        // callbacks all ran within ~10ms and the read beat the confirmation by
        // 6-9ms (`events=transitionrun:background-color` only). Poll on the
        // page's own frames until the run is recorded; the budget is spent only
        // by a product that never runs it.
        const probe = await el.evaluate(
          (node, budgetMs) =>
            new Promise<{ events: string[]; animations: string[] }>((resolve) => {
              const target = node as HTMLElement & { __ev: string[] };
              const deadline = performance.now() + budgetMs;
              const poll = () => {
                const ran = target.__ev.some((entry) =>
                  entry.startsWith("transitionrun:transform")
                );
                if (!ran && performance.now() < deadline) {
                  requestAnimationFrame(poll);
                  return;
                }
                resolve({
                  events: [...target.__ev],
                  animations: node
                    .getAnimations()
                    .map(
                      (animation) =>
                        `${(animation as CSSTransition).transitionProperty}:${
                          animation.pending ? "pending" : animation.playState
                        }`
                    ),
                });
              };
              poll();
            }),
          TRANSITION_RUN_BUDGET_MS
        );
        expect(
          probe.events.some((entry) => entry.startsWith("transitionrun:transform")),
          `events=${probe.events.join(" ")} animations=${probe.animations.join(" ")}`
        ).toBe(true);
        await page.mouse.up();
      } finally {
        await context.close();
      }
    },
    20_000
  );
});

describe("ADR-0179 D6 엘리베이션 이름", () => {
  it("rest·float 이 기존 두 단의 이름이다", () => {
    expect(MOTION_CSS).toMatch(/--elevation-rest:/);
    expect(MOTION_CSS).toMatch(/--elevation-float:/);
  });
});

describe("ADR-0179 D9 reduced-motion", () => {
  it("사다리 소비자는 duration 0 이다 (모션을 끄는 것이 아니라 0으로 만든다)", () => {
    const reduceAt = MOTION_CSS.search(
      /@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)/
    );
    expect(reduceAt).toBeGreaterThanOrEqual(0);
    const reduce = MOTION_CSS.slice(reduceAt);
    for (const name of Object.keys(LADDER)) {
      expect(reduce).toMatch(new RegExp(`--motion-${name}:\\s*0ms`));
    }
  });
});

describe("ADR-0179 D10 사다리 밖 ms 리터럴", () => {
  it("tokens.css 가 motion.css 를 import 한다", () => {
    expect(TOKENS_ENTRY_CSS).toMatch(/@import\s+"\.\/motion\.css"/);
  });

  it("motion.css 의 ms 리터럴은 사다리·reduced-motion 0·모달 200/150 뿐이다", () => {
    const allowed = new Set([
      "0ms",
      "120ms",
      "180ms",
      "240ms",
      "500ms",
      "200ms",
      "150ms",
    ]);
    // 사다리 밖 칸은 증보 8 S-3 의 `--motion-send-arrive` 선언 하나뿐이다(그 자리 밖의 300ms 는 붉다).
    const found = msLiterals(codeOnly(MOTION_CSS).replace(/--motion-send-arrive:\s*300ms/, ""));
    for (const value of found) {
      expect(allowed.has(value), `motion.css off-ladder ${value}`).toBe(true);
    }
  });

  it("Tailwind 기본 transition 이 사다리 instant/standard ease 를 따른다", async () => {
    expect(TOKENS_CSS).toMatch(
      /--default-transition-duration:\s*var\(--motion-instant\)/
    );
    expect(TOKENS_CSS).toMatch(
      /--default-transition-timing-function:\s*var\(--motion-ease-standard\)/
    );
    const css = await buildCss(["transition"]);
    const rule = css.match(/\.transition\s*\{([^}]+)\}/);
    expect(rule, ".transition 규칙").toBeTruthy();
    expect(rule![1]).toMatch(/var\(--motion-instant\)/);
    expect(rule![1]).toMatch(/var\(--motion-ease-standard\)/);
  });

  it("tokens.css 의 ms 리터럴은 온보딩 예외 블록 밖 0건이다", () => {
    const graph = collectLocalCssGraph(TOKENS_ENTRY_PATH);
    const entryCanonical = realpathSync(TOKENS_ENTRY_PATH);
    const motionCanonical = realpathSync(MOTION_CSS_PATH);
    const found: string[] = [];
    for (const file of graph.files) {
      if (file.canonicalPath === motionCanonical) continue;
      const body =
        file.canonicalPath === entryCanonical
          ? stripOnboardingException(file.source)
          : file.source;
      for (const literal of msLiterals(codeOnly(body))) {
        found.push(`${file.path}: ${literal}`);
      }
    }
    expect(found).toEqual([]);
  });
});

/**
 * ADR-0179 증보 2026-12-10 (#6738) — 반응 움직임 값. 스프링 하나(O1) · 넘쳐도 되는 자리의 모양(O2) · 숫자 한 칸(O3) ·
 * 어긋남 값(O4). 표본은 `motion.css` 에서 읽는다: 식만 재면 CSS 가 갈라져도 아무것도 빨개지지 않는다.
 *
 * red proof:
 *   - `REACTION_SPRING.damping` 을 31 → 40 → 감쇠비 · 표본 대조가 붉다
 *   - `motion-reaction-spring` 표본 한 칸의 값을 바꾸면 → 식 대조가 붉다
 *   - 마지막 표본을 식 값(0.9911)으로 두면 → 「마지막 표본은 정확히 1」이 붉다
 *   - 나타남 채움을 `both` 로 → 「튀어 나온 칩을 누르면 2% 눌린다」(브라우저)가 붉다
 *   - `--motion-delay-scale` 의 동작 줄이기 0 을 지우면 → 「늦춤도 0」(브라우저)이 붉다
 *   - 이모지 튐의 꼭대기 표본(10.09% 1.22)을 옛 자리(35%)로 → 「꼭대기 시각」 · 식 대조가 붉다(폰 짝 시험도 붉다)
 *   - 모양 유틸의 `linear` 를 `var(--motion-ease-standard)` 로 → 이름 표가 붉다(가감속이 두 번 걸린다)
 */

type Stop = { at: number; scale: number | null; opacity: number | null; translateY: string | null };

/** `@keyframes name` 의 지점들. from/to 는 0/100 이다. 이름이 없으면 터진다. */
function keyframeStops(css: string, name: string): Stop[] {
  const block = lastAtKeyframeBlock(css, name);
  const body = block.slice(block.indexOf("{") + 1, block.lastIndexOf("}"));
  const stops: Stop[] = [];
  for (const match of body.matchAll(/(from|to|[\d.]+%)\s*\{([^}]*)\}/g)) {
    const at =
      match[1] === "from" ? 0 : match[1] === "to" ? 100 : Number(match[1].slice(0, -1));
    const decl = match[2];
    const scale = /scale\(\s*([\d.]+)\s*\)/.exec(decl);
    const none = /transform:\s*none/.test(decl);
    const opacity = /opacity:\s*([\d.]+)/.exec(decl);
    const translate = /translateY\(\s*([^)]+)\)/.exec(decl);
    stops.push({
      at,
      scale: scale ? Number(scale[1]) : none ? 1 : null,
      opacity: opacity ? Number(opacity[1]) : null,
      translateY: translate ? translate[1].trim() : none ? "0" : null,
    });
  }
  if (stops.length === 0) throw new Error(`@keyframes ${name} 에 지점이 없다`);
  return stops;
}

/** `@utility name { … }` 본문(주석 제외). 없으면 터진다. */
function utilityBody(css: string, name: string): string {
  const re = new RegExp(`@utility\\s+${name}\\s*\\{`);
  const found = re.exec(css);
  if (!found) throw new Error(`@utility ${name} 이 없다`);
  const open = found.index + found[0].length - 1;
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === "{") depth += 1;
    else if (css[i] === "}") {
      depth -= 1;
      if (depth === 0) return codeOnly(css.slice(open + 1, i)).replace(/\s+/g, " ");
    }
  }
  throw new Error(`@utility ${name} 이 닫히지 않는다`);
}

function ladderMs(name: string): number {
  const found = new RegExp(`--motion-${name}:\\s*(\\d+)ms`).exec(MOTION_CSS);
  if (!found) throw new Error(`--motion-${name} 이 없다`);
  return Number(found[1]);
}

const dampingRatio = (s: { stiffness: number; damping: number; mass: number }) =>
  s.damping / (2 * Math.sqrt(s.stiffness * s.mass));

describe("ADR-0179 증보 O1 반응 스프링 (#6738)", () => {
  it("강성 900 · 감쇠 31 · 질량 1, 감쇠비 0.5 ~ 0.55", () => {
    expect({ ...REACTION_SPRING }).toEqual({ stiffness: 900, damping: 31, mass: 1 });
    const zeta = dampingRatio(REACTION_SPRING);
    expect(zeta).toBeGreaterThanOrEqual(0.5);
    expect(zeta).toBeLessThanOrEqual(0.55);
  });

  it("표본 창은 사다리 standard 칸이다 (새 길이 칸 0)", () => {
    expect(REACTION_SPRING_WINDOW_MS).toBe(ladderMs("standard"));
    expect(REACTION_SPRING_WINDOW_MS).toBe(240);
  });

  it.each([
    ["motion-reaction-spring", REACTION_POP_FROM, 0.6],
    ["motion-big-emoji-spring", BIG_EMOJI_POP_FROM, 0.7],
    ["motion-send-arrive-pop", SEND_ARRIVE_POP_FROM, 0.85],
  ] as const)("%s 의 표본이 식과 같고 마지막 표본은 정확히 1이다", (name, from, expectedFrom) => {
    expect(from).toBe(expectedFrom);
    const stops = keyframeStops(MOTION_CSS, name);
    expect(stops.length).toBe(17);
    stops.forEach((stop, i) => {
      expect(stop.at, `${name} 지점 ${i}`).toBeCloseTo((i * 100) / 16, 6);
      expect(stop.scale, `${name} 지점 ${i} 의 크기`).not.toBeNull();
    });
    expect(stops[0].scale).toBe(from);
    for (let i = 1; i < stops.length - 1; i += 1) {
      const tMs = (stops[i].at / 100) * REACTION_SPRING_WINDOW_MS;
      const want = from + (1 - from) * springProgress(REACTION_SPRING, tMs);
      expect(Math.abs((stops[i].scale as number) - want), `${name} ${tMs}ms`).toBeLessThan(6e-5);
    }
    expect(stops[stops.length - 1].scale).toBe(1);
    const block = lastAtKeyframeBlock(MOTION_CSS, name);
    expect(block).toMatch(/100%\s*\{\s*transform:\s*scale\(1\);/);
  });

  it("60% → 100% 표본: 첫 꼭대기 110 ~ 135ms · 꼭대기 105 ~ 107% · 240ms 지점(자르기 전 값) 99 ~ 101%", () => {
    const stops = keyframeStops(MOTION_CSS, "motion-reaction-spring");
    const series = stops.map((stop) => ({
      tMs: (stop.at / 100) * REACTION_SPRING_WINDOW_MS,
      scale: stop.scale as number,
    }));
    const peakIdx = series.findIndex(
      (point, i) => i > 0 && i < series.length - 1 && point.scale >= series[i - 1].scale && point.scale > series[i + 1].scale
    );
    expect(peakIdx, "꼭대기가 없다").toBeGreaterThan(0);
    expect(series[peakIdx].tMs).toBeGreaterThanOrEqual(110);
    expect(series[peakIdx].tMs).toBeLessThanOrEqual(135);
    expect(series[peakIdx].scale).toBeGreaterThanOrEqual(1.05);
    expect(series[peakIdx].scale).toBeLessThanOrEqual(1.07);
    // 마지막 표본은 1로 고정돼 있어 그것을 재면 늘 통과한다 — 잘라 낸 자리의 값은 식에서 읽는다.
    const cut = REACTION_POP_FROM + (1 - REACTION_POP_FROM) * springProgress(REACTION_SPRING, REACTION_SPRING_WINDOW_MS);
    expect(cut).toBeGreaterThanOrEqual(0.99);
    expect(cut).toBeLessThanOrEqual(1.01);
    // 그 앞 표본도 1% 안이라 마지막 칸에서 튀지 않는다.
    expect(Math.abs(series[series.length - 2].scale - 1)).toBeLessThan(0.01);
  });

  it("칩의 넘침 상한 +6% (O2)", () => {
    const max = Math.max(...keyframeStops(MOTION_CSS, "motion-reaction-spring").map((s) => s.scale as number));
    expect(max).toBeGreaterThan(1.05);
    expect(max).toBeLessThanOrEqual(1.06);
  });
});

describe("ADR-0179 증보 O2 스프링이 아닌 모양 (#6738)", () => {
  it("모양의 가감속은 사다리 --motion-ease-standard 와 같은 점이다", () => {
    const found =
      /--motion-ease-standard:\s*cubic-bezier\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\)/.exec(
        MOTION_CSS
      );
    expect(found, "--motion-ease-standard 가 없다").not.toBeNull();
    expect([...REACTION_SHAPE_EASE]).toEqual(found!.slice(1, 5).map(Number));
    expect(REACTION_EMOJI_BUMP_SHAPE).toEqual({ inputRange: [0, 0.35, 0.7, 1], outputRange: [1, 1.22, 0.97, 1] });
    expect(REACTION_EMOJI_PRESS_SHAPE).toEqual({ inputRange: [0, 0.4, 1], outputRange: [1.15, 0.9, 1.15] });
  });

  // 시안은 가감속을 움직임 전체에 건다: 지점은 시간의 % 가 아니라 가감속을 지난 진행값의 자리다. CSS 는 가감속을 지점 사이마다
  // 걸므로 표본(6.25% 격자 + 꼭짓점, 사이 linear)으로 옮긴다. 지점 값만 재면 두 방식이 다 초록이라 시각을 잰다.
  it.each([
    ["motion-reaction-emoji-bump", REACTION_EMOJI_BUMP_SHAPE, ladderMs("standard"), 1.22, "max", 24.22],
    ["motion-reaction-emoji-press", REACTION_EMOJI_PRESS_SHAPE, ladderMs("fast"), 0.9, "min", 21.31],
  ] as const)(
    "%s: 표본이 「모양(가감속(t))」과 같고, 꼭짓점이 시안 시각에 정확한 값으로 선다",
    (name, shape, durationMs, extreme, kind, extremeMs) => {
      const stops = keyframeStops(MOTION_CSS, name);
      // 6.25% 격자 17개 + 양 끝이 아닌 꼭짓점.
      expect(stops.length).toBe(17 + shape.inputRange.length - 2);
      expect(stops[0]).toMatchObject({ at: 0, scale: shape.outputRange[0] });
      expect(stops.at(-1)).toMatchObject({ at: 100, scale: shape.outputRange.at(-1) });
      for (const stop of stops) {
        const want = shapeValue(shape, cubicBezierProgress(REACTION_SHAPE_EASE, stop.at / 100));
        expect(Math.abs((stop.scale as number) - want), `${name} ${stop.at}%`).toBeLessThan(6e-5);
      }
      // 꼭짓점: 진행값이 지점에 닿는 시각(0.01% 안)에 그 지점의 값 그대로.
      for (let i = 1; i < shape.inputRange.length - 1; i += 1) {
        const at = stops.find((stop) => stop.scale === shape.outputRange[i]);
        expect(at, `${name} 꼭짓점 ${shape.outputRange[i]}`).toBeDefined();
        expect(cubicBezierProgress(REACTION_SHAPE_EASE, at!.at / 100)).toBeCloseTo(shape.inputRange[i], 3);
      }
      const scales = stops.map((stop) => stop.scale as number);
      const target = kind === "max" ? Math.max(...scales) : Math.min(...scales);
      expect(target).toBe(extreme);
      const extremeAt = (stops[scales.indexOf(target)].at / 100) * durationMs;
      expect(Math.abs(extremeAt - extremeMs), `${name} 꼭짓점 ${extremeAt}ms`).toBeLessThan(0.5);
    }
  );

  it("이모지 튐의 넘침 상한 +22% (O2)", () => {
    const stops = keyframeStops(MOTION_CSS, "motion-reaction-emoji-bump");
    expect(Math.max(...stops.map((s) => s.scale as number))).toBeLessThanOrEqual(1.22);
  });

  it("고르개 이모지 올림: 가리키면 115%, 동작 줄이기에서는 커지지 않는다", () => {
    const body = utilityBody(MOTION_CSS, REACTION_MOTION.emojiRaise);
    expect(body).toMatch(/transition-property: transform;/);
    expect(body).toMatch(/transition-duration: var\(--motion-instant\);/);
    expect(body).toMatch(
      /@media \(hover: hover\) and \(prefers-reduced-motion: no-preference\) \{ &:hover \{ transform: scale\(1\.15\); \} \}/
    );
  });

  it("칩 조용히 뜸 90% · 0 → 100% · 1, 사라짐 100% · 1 → 90% · 0, 👀 빠짐 → 60% · 0", () => {
    const arrive = keyframeStops(MOTION_CSS, "motion-reaction-arrive-in");
    expect(arrive.map((s) => [s.at, s.scale, s.opacity])).toEqual([
      [0, 0.9, 0],
      [100, 1, 1],
    ]);
    const leave = keyframeStops(MOTION_CSS, "motion-reaction-leave-out");
    expect(leave.map((s) => [s.at, s.scale, s.opacity])).toEqual([
      [0, 1, 1],
      [100, 0.9, 0],
    ]);
    const out = keyframeStops(MOTION_CSS, "motion-reaction-emoji-out");
    expect(out.map((s) => [s.at, s.scale, s.opacity])).toEqual([
      [0, 1, 1],
      [100, 0.6, 0],
    ]);
  });
});

describe("ADR-0179 증보 O3 숫자 한 칸 (#6738)", () => {
  it.each([
    ["motion-count-from-below", "100%", 0, 1],
    ["motion-count-from-above", "-100%", 0, 1],
  ] as const)("%s: 자기 높이만큼 떨어진 곳 · 0 → 제자리 · 1, 사이 지점 없음", (name, offset, o0, o1) => {
    const stops = keyframeStops(MOTION_CSS, name);
    expect(stops.map((s) => [s.at, s.translateY, s.opacity])).toEqual([
      [0, offset, o0],
      [100, "0", o1],
    ]);
  });

  it.each([
    ["motion-count-to-above", "-100%"],
    ["motion-count-to-below", "100%"],
  ] as const)("%s: 제자리 · 1 → 반대쪽 자기 높이 · 0", (name, offset) => {
    const stops = keyframeStops(MOTION_CSS, name);
    expect(stops.map((s) => [s.at, s.translateY, s.opacity])).toEqual([
      [0, "0", 1],
      [100, offset, 0],
    ]);
  });

  it("오를 때 새 숫자는 아래에서 오고 옛 숫자는 위로 간다; 내릴 때는 반대다", () => {
    expect(utilityBody(MOTION_CSS, REACTION_MOTION.countUpIn)).toMatch(/motion-count-from-below /);
    expect(utilityBody(MOTION_CSS, REACTION_MOTION.countUpOut)).toMatch(/motion-count-to-above /);
    expect(utilityBody(MOTION_CSS, REACTION_MOTION.countDownIn)).toMatch(/motion-count-from-above /);
    expect(utilityBody(MOTION_CSS, REACTION_MOTION.countDownOut)).toMatch(/motion-count-to-below /);
  });
});

/** 이름 · 키프레임 · 사다리 칸 · 곡선 · 채움. 나타남은 backwards(끝난 뒤 변형 0), 사라짐은 both. */
const REACTION_UTILITY_TABLE = [
  [REACTION_MOTION.pop, "motion-reaction-spring", "standard", "linear", "backwards"],
  [REACTION_MOTION.arrive, "motion-reaction-arrive-in", "fast", "var(--motion-ease-standard)", "backwards"],
  [REACTION_MOTION.leave, "motion-reaction-leave-out", "instant", "var(--motion-ease-standard)", "both"],
  [REACTION_MOTION.countUpIn, "motion-count-from-below", "fast", "var(--motion-ease-standard)", "backwards"],
  [REACTION_MOTION.countUpOut, "motion-count-to-above", "fast", "var(--motion-ease-standard)", "both"],
  [REACTION_MOTION.countDownIn, "motion-count-from-above", "fast", "var(--motion-ease-standard)", "backwards"],
  [REACTION_MOTION.countDownOut, "motion-count-to-below", "fast", "var(--motion-ease-standard)", "both"],
  [REACTION_MOTION.emojiBump, "motion-reaction-emoji-bump", "standard", "linear", "backwards"],
  [REACTION_MOTION.emojiPress, "motion-reaction-emoji-press", "fast", "linear", "backwards"],
  [REACTION_MOTION.emojiOut, "motion-reaction-emoji-out", "instant", "var(--motion-ease-standard)", "both"],
  [REACTION_MOTION.bigEmojiPop, "motion-big-emoji-spring", "standard", "linear", "backwards"],
] as const;

describe("ADR-0179 증보 반응 움직임 이름 (#6738)", () => {
  it("이름 표가 REACTION_MOTION 전부를 덮는다 (올림은 전이라 따로)", () => {
    const covered = new Set<string>([
      ...REACTION_UTILITY_TABLE.map(([name]) => name),
      REACTION_MOTION.emojiRaise,
    ]);
    expect([...covered].sort()).toEqual(Object.values(REACTION_MOTION).sort());
  });

  it.each(REACTION_UTILITY_TABLE)(
    "%s = %s · --motion-%s · %s · %s",
    async (name, keyframes, ladder, ease, fill) => {
      const body = utilityBody(MOTION_CSS, name);
      expect(body).toContain(`${keyframes} var(--motion-${ladder}) ${ease} ${fill}`);
      expect(body, `${name}: ms 숫자를 들지 않는다`).not.toMatch(/[1-9]\d*ms/);
      const css = await buildCss([name]);
      expect(css.includes(escapedClassSelector(name)), `${name} 이 규칙을 내지 않는다`).toBe(true);
    }
  );

  it("튀어 나옴은 불투명도를 instant 로 함께 올린다", () => {
    expect(utilityBody(MOTION_CSS, REACTION_MOTION.pop)).toContain(
      "motion-fade-in var(--motion-instant) var(--motion-ease-standard) backwards"
    );
  });

  it("늦춤을 받는 이름은 --motion-delay 에 --motion-delay-scale 을 곱하고, 동작 줄이기에서 그 배수가 0이다", () => {
    for (const name of [REACTION_MOTION.pop, REACTION_MOTION.arrive, REACTION_MOTION.bigEmojiPop]) {
      expect(utilityBody(MOTION_CSS, name)).toContain(
        "animation-delay: calc(var(--motion-delay, 0ms) * var(--motion-delay-scale));"
      );
    }
    expect(MOTION_CSS).toMatch(/:root\s*\{\s*--motion-delay-scale:\s*1;/);
    expect(MOTION_CSS).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*:root\s*\{\s*--motion-delay-scale:\s*0;/
    );
  });
});

describe("ADR-0179 증보 O4 어긋남 값 (#6738)", () => {
  it("차례 간격 15 · 40, 늦춤 60 · 80, 「방금」 창 1000 은 motion.ts 의 이름이다", () => {
    expect([
      REACTION_SHEET_STAGGER_MS,
      REACTION_CHIP_STAGGER_MS,
      REACTION_FOLLOW_DELAY_MS,
      REACTION_PAUSE_DELAY_MS,
      REACTION_RECENT_WINDOW_MS,
    ]).toEqual([15, 40, 60, 80, 1000]);
  });

  it("어긋남 값은 움직임 CSS 에 숫자로 적히지 않는다", () => {
    const found = msLiterals(codeOnly(MOTION_CSS));
    for (const value of ["15ms", "40ms", "60ms", "80ms", "1000ms"]) {
      expect(found, `motion.css 에 ${value}`).not.toContain(value);
    }
  });
});

/** 페이지에 반응 이름 CSS 를 싣는다. */
async function reactionPage(reducedMotion: "reduce" | "no-preference", body: string, classes: string[]) {
  const css = await buildCss(classes);
  const browser = await getBrowser();
  const context = await browser.newContext({ reducedMotion });
  const page = await context.newPage();
  await page.setContent(
    `<!doctype html><html><head><style>${css}</style></head><body>${body}</body></html>`
  );
  return { context, page };
}

describe("ADR-0179 증보 반응 움직임 — 실제 엔진 (#6738)", () => {
  it.skipIf(!chromiumAvailable)(
    "튀어 나온 칩(·조용히 뜬 칩)을 누르면 2% 눌린다 — 끝난 뒤 변형을 남기지 않는다",
    async () => {
      for (const motion of [REACTION_MOTION.pop, REACTION_MOTION.arrive]) {
        const { context, page } = await reactionPage(
          "no-preference",
          `<button id="chip" class="press ${motion}" style="padding:8px 12px">👍 1</button>`,
          ["press", motion]
        );
        try {
          const settled = await page.evaluate(async () => {
            const el = document.getElementById("chip");
            if (!el) throw new Error("chip missing");
            const animations = el.getAnimations();
            await Promise.all(animations.map((animation) => animation.finished));
            return { count: animations.length, transform: getComputedStyle(el).transform };
          });
          expect(settled.count, `${motion}: 움직임이 돌지 않았다`).toBeGreaterThan(0);
          expect(settled.transform, `${motion}: 끝난 뒤 변형이 남았다`).toBe("none");
          const box = await page.locator("#chip").boundingBox();
          if (!box) throw new Error("chip box missing");
          await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await page.mouse.down();
          const pressed = await page.evaluate(
            (budgetMs) =>
              new Promise<number>((resolve) => {
                const el = document.getElementById("chip") as HTMLElement;
                const deadline = performance.now() + budgetMs;
                const read = () => {
                  const matrix = new DOMMatrixReadOnly(getComputedStyle(el).transform);
                  if (Math.abs(matrix.a - 0.98) < 0.0005 || performance.now() > deadline) {
                    resolve(matrix.a);
                    return;
                  }
                  requestAnimationFrame(read);
                };
                read();
              }),
            TRANSITION_RUN_BUDGET_MS
          );
          expect(pressed, `${motion}: 눌린 크기`).toBeCloseTo(0.98, 3);
          await page.mouse.up();
        } finally {
          await context.close();
        }
      }
    },
    30_000
  );

  const ALL = Object.values(REACTION_MOTION);

  async function computedTimings(reducedMotion: "reduce" | "no-preference") {
    const body = ALL.map(
      (name) => `<span id="${name}" class="${name}" style="--motion-delay: 40ms; display:inline-block">x</span>`
    ).join("");
    const { context, page } = await reactionPage(reducedMotion, body, ALL);
    try {
      return await page.evaluate((names) => {
        return names.map((name) => {
          const style = getComputedStyle(document.getElementById(name) as HTMLElement);
          return {
            name,
            animationName: style.animationName,
            animationDuration: style.animationDuration,
            animationDelay: style.animationDelay,
            transitionDuration: style.transitionDuration,
          };
        });
      }, ALL);
    } finally {
      await context.close();
    }
  }

  it.skipIf(!chromiumAvailable)(
    "동작 줄이기에서 새 이름 전부의 계산된 길이 · 늦춤이 0ms 다 (대조: 줄이지 않으면 0이 아니다)",
    async () => {
      const normal = await computedTimings("no-preference");
      const reduced = await computedTimings("reduce");
      const zero = (list: string) => list.split(",").every((v) => v.trim() === "0s");
      for (const row of normal) {
        if (row.name === REACTION_MOTION.emojiRaise) {
          expect(row.transitionDuration, row.name).toBe("0.12s");
          continue;
        }
        expect(row.animationName, row.name).not.toBe("none");
        expect(zero(row.animationDuration), `${row.name} ${row.animationDuration}`).toBe(false);
      }
      expect(normal.find((row) => row.name === REACTION_MOTION.pop)?.animationDelay).toBe("0.04s");
      for (const row of reduced) {
        expect(zero(row.animationDuration), `${row.name} 길이 ${row.animationDuration}`).toBe(true);
        expect(zero(row.animationDelay), `${row.name} 늦춤 ${row.animationDelay}`).toBe(true);
        expect(zero(row.transitionDuration), `${row.name} 전이 ${row.transitionDuration}`).toBe(true);
      }
    },
    30_000
  );

  it.skipIf(!chromiumAvailable)(
    "이모지 올림: 가리키면 115%, 동작 줄이기에서는 그대로 100% (R-5 바탕만)",
    async () => {
      for (const [reducedMotion, want] of [
        ["no-preference", 1.15],
        ["reduce", 1],
      ] as const) {
        const { context, page } = await reactionPage(
          reducedMotion,
          `<button id="e" class="${REACTION_MOTION.emojiRaise}" style="padding:8px">👍</button>`,
          [REACTION_MOTION.emojiRaise]
        );
        try {
          await page.hover("#e");
          const scale = await page.evaluate(async () => {
            const el = document.getElementById("e") as HTMLElement;
            await Promise.all(el.getAnimations().map((animation) => animation.finished));
            return new DOMMatrixReadOnly(getComputedStyle(el).transform).a;
          });
          expect(scale, reducedMotion).toBeCloseTo(want, 3);
        } finally {
          await context.close();
        }
      }
    },
    30_000
  );
});

/** ADR-0189 증보 8 S-3 (#7006) — 내 글 등장: 폰과 같은 오름 + 말풍선만 반응 스프링으로 살짝 튐. 자격 · 이어 받기는 `sendArrive.test.tsx`. */
describe("ADR-0189 증보 8 S-3 내 글 등장 (#7006)", () => {
  it("--motion-send-arrive 300ms 는 standard 와 arrival 사이 칸, 동작 줄이기에서 0ms, 곡선은 폰 easeOutCubic 과 같은 점이다", () => {
    expect(SEND_ARRIVE_MS).toBe(300);
    expect(ladderMs("send-arrive")).toBe(SEND_ARRIVE_MS);
    expect(ladderMs("standard")).toBeLessThan(SEND_ARRIVE_MS);
    expect(SEND_ARRIVE_MS).toBeLessThan(ladderMs("arrival"));
    const ease = /--motion-ease-send-arrive:\s*cubic-bezier\(([^)]*)\)/.exec(MOTION_CSS);
    expect(ease?.[1].split(",").map(Number)).toEqual([...SEND_ARRIVE_EASE]);
    expect([...SEND_ARRIVE_EASE]).toEqual([0.215, 0.61, 0.355, 1]);
    const reduce = MOTION_CSS.slice(MOTION_CSS.search(/@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)/));
    expect(reduce).toMatch(/--motion-send-arrive:\s*0ms/);
    expect([SEND_ARRIVE_RISE_FACTOR, SEND_ARRIVE_RISE_FACTOR_HEAD, SEND_ARRIVE_WINDOW_MS]).toEqual([1.5, 2.5, 1000]);
  });

  it("줄은 세로로 잘라 제자리, 몸통은 send-arrive 곡선으로 오르고, 말풍선은 standard 창 linear 표본 · 보낸 쪽 아래 기준, 둘 다 backwards · 같은 늦춤", () => {
    const css = codeOnly(MOTION_CSS);
    const rule = (selector: string) => {
      const at = css.indexOf(`${selector} {`);
      expect(at, selector).toBeGreaterThanOrEqual(0);
      return css.slice(at, css.indexOf("}", at)).replace(/\s+/g, " ");
    };
    expect(rule("[data-send-arrive]")).toMatch(/overflow-y: clip;/);
    const rise = rule("[data-send-arrive] > [data-row-body]");
    const pop = rule("[data-send-arrive] .bubble-shape:not([data-bubble-bare])");
    expect(rise).toMatch(/animation: motion-send-arrive-rise var\(--motion-send-arrive\) var\(--motion-ease-send-arrive\) backwards;/);
    expect(pop).toMatch(/animation: motion-send-arrive-pop var\(--motion-standard\) linear backwards;/);
    expect(pop).toMatch(/transform-origin: right bottom;/);
    for (const body of [rise, pop]) expect(body).toMatch(/animation-delay: var\(--send-arrive-delay, 0ms\);/);
    expect(lastAtKeyframeBlock(css, "motion-send-arrive-rise").replace(/\s+/g, " ")).toMatch(
      /from \{ transform: translateY\(var\(--send-arrive-rise\)\); \} to \{ transform: none; \}/
    );
  });

  it("말풍선 튐 0.85 → 꼭대기 1.015 ~ 1.03 → 1 (반응 칩 넘침 +6% 안)", () => {
    const scales = keyframeStops(MOTION_CSS, "motion-send-arrive-pop").map((stop) => stop.scale as number);
    expect(Math.max(...scales)).toBeGreaterThanOrEqual(1.015);
    expect(Math.max(...scales)).toBeLessThanOrEqual(1.03);
  });

  /** 끝에 붙은 내 글이 오르는 동안 프레임마다 목록 · 줄 · 몸통 · 말풍선 · 앞 말풍선 모서리를 잰다. */
  async function sendArriveFrames(reducedMotion: "reduce" | "no-preference") {
    const row = (id: string, shape: string, join: string) =>
      `<div id="${id}" class="bubble-row" data-bubble-side="mine" data-bubble-shape="${shape}"><div id="${id}-body" data-row-body><div class="bubble-line"><div class="bubble-anchor"><div id="${id}-shape" class="bubble-shape" data-bubble-join="${join}">글</div></div></div></div></div>`;
    const body = `<div id="list" style="height:300px;overflow:auto;width:600px"><div style="height:400px"></div>${row("prev", "first", "")}${row("row", "last", "tr")}</div>`;
    const { context, page } = await reactionPage(reducedMotion, body, []);
    try {
      return await page.evaluate(
        () =>
          new Promise<{ sh: number; st: number; rowH: number; rowTop: number; bodyY: number; bodyH: number; scale: number; prevR: number }[]>((resolve) => {
            const el = (id: string) => document.getElementById(id) as HTMLElement;
            const list = el("list");
            list.scrollTop = list.scrollHeight;
            const read = () => ({
              sh: list.scrollHeight, st: list.scrollTop, rowH: el("row").offsetHeight, rowTop: el("row").getBoundingClientRect().top,
              bodyY: new DOMMatrixReadOnly(getComputedStyle(el("row-body")).transform).m42, bodyH: el("row-body").offsetHeight,
              scale: new DOMMatrixReadOnly(getComputedStyle(el("row-shape")).transform).a, prevR: parseFloat(getComputedStyle(el("prev-shape")).borderBottomRightRadius),
            });
            const frames = [read()];
            el("row").style.setProperty("--send-arrive-rise", "150%");
            el("row").setAttribute("data-send-arrive", "");
            el("prev-shape").setAttribute("data-bubble-join", "br");
            const start = performance.now();
            const tick = () => {
              frames.push(read());
              if (performance.now() - start < 450) requestAnimationFrame(tick);
              else resolve(frames);
            };
            requestAnimationFrame(tick);
          })
      );
    } finally {
      await context.close();
    }
  }

  it.skipIf(!chromiumAvailable)(
    "실제 엔진: 목록 높이 · 스크롤 · 줄 높이 · 줄 자리 변화 0, 몸통은 아래에서 오르고 말풍선은 작게 시작해 1에 선다, 앞 모서리 18 → 4는 전이로 (대조: 동작 줄이기면 처음부터 자리)",
    async () => {
      for (const reducedMotion of ["no-preference", "reduce"] as const) {
        const [before, first, ...rest] = await sendArriveFrames(reducedMotion);
        const last = rest[rest.length - 1];
        for (const frame of [first, ...rest]) {
          expect([frame.sh, frame.st, frame.rowH, frame.rowTop], reducedMotion).toEqual([before.sh, before.st, before.rowH, before.rowTop]);
        }
        expect([before.bodyY, before.scale, before.prevR]).toEqual([0, 1, 18]);
        expect([last.bodyY, last.scale, last.prevR]).toEqual([0, 1, 4]);
        if (reducedMotion === "reduce") {
          expect([first.bodyY, first.scale, first.prevR]).toEqual([0, 1, 4]);
          continue;
        }
        expect(first.bodyY).toBeGreaterThan(first.bodyH * 0.5);
        expect(first.scale).toBeLessThan(0.95);
        expect(Math.max(...rest.map((frame) => frame.scale))).toBeGreaterThan(1);
        expect(rest.some((frame) => frame.prevR > 4 && frame.prevR < 18)).toBe(true);
      }
    },
    30_000
  );
});

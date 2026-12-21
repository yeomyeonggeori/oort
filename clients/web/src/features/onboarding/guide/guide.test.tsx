// @vitest-environment jsdom

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMETTO_EXPRESSIONS,
  ONBOARDING_DOT_ROLES,
  onboardingDots,
  type ComettoExpression,
} from "@momo/core/features/onboarding/guide";
import { COMETTO_EXPRESSION_ASSETS } from "./comettoExpressions";
import { ComettoGuide } from "./ComettoGuide";
import { OnboardingDots } from "./OnboardingDots";
import { OnboardingGuideGallery } from "./OnboardingGuideGallery";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { readComposedTokensCss } from "../../../../scripts/lib/cssSource.mjs";

// 진행 점의 숨김 문장 등은 사전에서 오므로(#6064) 화면을 한국어 언어 객체 아래에서 그린다.
const koLocale = await koreanLocale();

let reducedMotion = false;
let host: HTMLDivElement;
let root: Root;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  reducedMotion = false;
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("prefers-reduced-motion") ? reducedMotion : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function render(element: ReactElement) {
  act(() => root.render(createElement(LocaleProvider, { locale: koLocale, children: element })));
}

function guide(expression: ComettoExpression, line = "어디로 갈까요?") {
  return createElement(ComettoGuide, { expression, line });
}

const q = (id: string) => host.querySelector(`[data-testid="${id}"]`);

function endAnimation(el: Element | null) {
  expect(el).not.toBeNull();
  act(() => {
    el!.dispatchEvent(new Event("animationend", { bubbles: true }));
  });
}

it("shows the preparing sample in the gallery locale", () => {
  act(() => root.render(createElement(OnboardingGuideGallery)));
  act(() => (q("onboarding-guide-live-preparing") as HTMLButtonElement).click());
  const sample = '[data-testid="cometto-guide-line"]';
  expect(q("onboarding-guide-live")?.querySelector(sample)?.textContent).toBe(
    "Jihu’s Claude is on the way to say hello."
  );

  render(createElement(OnboardingGuideGallery));
  act(() => (q("onboarding-guide-live-preparing") as HTMLButtonElement).click());
  expect(q("onboarding-guide-live")?.querySelector(sample)?.textContent).toBe(
    "지후의 Claude가 인사하러 오고 있어요."
  );
});

describe("ComettoGuide", () => {
  it("renders the head size with one sentence and a decorative Cometto", () => {
    render(createElement(ComettoGuide, { expression: "idle", line: "어디로 갈까요?", detail: "주소를 넣어요." }));
    expect(q("cometto-guide")?.getAttribute("data-size")).toBe("head");
    expect(q("cometto-guide-line")?.textContent).toBe("어디로 갈까요?");
    expect(q("cometto-guide-detail")?.textContent).toBe("주소를 넣어요.");
    const img = q("cometto-face-current") as HTMLImageElement;
    expect(img.getAttribute("alt")).toBe("");
    expect(q("cometto-face")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("puts the sentence in one polite, atomic live region (read once)", () => {
    render(guide("idle"));
    const bubble = q("cometto-guide-bubble");
    expect(bubble?.getAttribute("aria-live")).toBe("polite");
    expect(bubble?.getAttribute("aria-atomic")).toBe("true");
    expect(host.querySelectorAll("[aria-live]")).toHaveLength(1);
    expect(host.querySelectorAll('[role="alert"]')).toHaveLength(0);
  });

  it("refuses an expression without a sentence", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(() => render(guide("thinking", ""))).toThrow(/needs a line/);
      expect(() => render(guide("thinking", "  "))).toThrow(/needs a line/);
    } finally {
      spy.mockRestore();
    }
  });

  it("renders the hero size when asked", () => {
    render(createElement(ComettoGuide, { expression: "happy", line: "반가워요.", size: "hero" }));
    expect(q("cometto-guide")?.getAttribute("data-size")).toBe("hero");
    expect(q("cometto-face")?.getAttribute("data-size")).toBe("hero");
  });

  it("does not fade or wag on first paint, even when mounted happy", () => {
    render(guide("happy"));
    expect(q("cometto-face-current")?.getAttribute("data-phase")).toBe("rest");
    expect(q("cometto-face-leaving")).toBeNull();
    expect(q("cometto-face")?.hasAttribute("data-wag")).toBe(false);
  });

  it("crossfades in place on an expression change, then drops the old layer", () => {
    render(guide("idle"));
    render(guide("thinking"));
    const face = q("cometto-face");
    expect(face?.getAttribute("data-expression")).toBe("thinking");
    expect(q("cometto-face-current")?.getAttribute("data-phase")).toBe("entering");
    expect(q("cometto-face-leaving")?.getAttribute("data-phase")).toBe("leaving");
    // Both layers share the one fixed box: the head does not move.
    expect(face?.querySelectorAll(".cometto-face-layer")).toHaveLength(2);
    expect(face?.hasAttribute("data-wag")).toBe(false);
    endAnimation(q("cometto-face-leaving"));
    expect(q("cometto-face-leaving")).toBeNull();
  });

  it("wags once when the change lands on happy, and the wag ends", () => {
    render(guide("thinking"));
    render(guide("happy", "찾았어요."));
    expect(q("cometto-face")?.getAttribute("data-wag")).toBe("true");
    endAnimation(q("cometto-face"));
    expect(q("cometto-face")?.hasAttribute("data-wag")).toBe(false);
  });

  it("does not let a layer's animationend end the wag early", () => {
    render(guide("thinking"));
    render(guide("happy", "찾았어요."));
    endAnimation(q("cometto-face-current"));
    expect(q("cometto-face")?.getAttribute("data-wag")).toBe("true");
  });

  it("has no motion at all under reduced motion: no leaving layer, no fade, no wag", () => {
    reducedMotion = true;
    render(guide("thinking"));
    render(guide("happy", "찾았어요."));
    expect(q("cometto-face")?.getAttribute("data-expression")).toBe("happy");
    expect(q("cometto-face-leaving")).toBeNull();
    expect(q("cometto-face-current")?.getAttribute("data-phase")).toBe("rest");
    expect(q("cometto-face")?.hasAttribute("data-wag")).toBe(false);
  });
});

describe("OnboardingDots", () => {
  it("renders nothing on the first screen and the first conversation", () => {
    render(createElement(OnboardingDots, { dots: onboardingDots("claim", "welcome") }));
    expect(q("onboarding-dots")).toBeNull();
    render(
      createElement(OnboardingDots, { dots: onboardingDots("invite", "first-conversation") })
    );
    expect(q("onboarding-dots")).toBeNull();
  });

  it("draws a bar for the current step, dots elsewhere, and a hidden sentence", () => {
    render(
      createElement(OnboardingDots, { dots: onboardingDots("claim", "workspace-profile") })
    );
    const states = [...host.querySelectorAll(".onboarding-dot")].map((d) =>
      d.getAttribute("data-state")
    );
    // claim 경로의 점 줄은 claim · S1 · AI 연결 셋이다(초대 · 팀 AI는 시작 카드로, #6840).
    expect(states).toEqual(["done", "current", "todo"]);
    for (const dot of host.querySelectorAll(".onboarding-dot")) {
      expect(dot.getAttribute("aria-hidden")).toBe("true");
    }
    const label = q("onboarding-dots-label");
    expect(label?.textContent).toBe("3단계 중 2단계");
    expect(label?.className).toContain("sr-only");
  });
});

describe("진행 점 색은 core 표를 따른다 (#2807 M3)", () => {
  it("paints each dot state with the core role that clears 3:1 on the canvas", () => {
    const css = readComposedTokensCss();
    const rule = (selector: string) => {
      const at = css.indexOf(`${selector} {`);
      expect(at, selector).toBeGreaterThan(-1);
      return css.slice(at, css.indexOf("}", at));
    };
    expect(rule(".onboarding-dot")).toContain(`var(--${ONBOARDING_DOT_ROLES.todo})`);
    expect(rule('.onboarding-dot[data-state="done"]')).toContain(
      `var(--${ONBOARDING_DOT_ROLES.done})`
    );
    expect(rule('.onboarding-dot[data-state="current"]')).toContain(
      `var(--${ONBOARDING_DOT_ROLES.current})`
    );
    expect(css).not.toMatch(/\.onboarding-dot[^{]*\{[^}]*--muted-soft/);
  });
});

describe("표정 에셋 매핑은 한 곳이다", () => {
  it("maps every expression id, and nothing else", () => {
    expect(Object.keys(COMETTO_EXPRESSION_ASSETS).sort()).toEqual(
      [...COMETTO_EXPRESSIONS].sort()
    );
    for (const id of COMETTO_EXPRESSIONS) {
      expect(COMETTO_EXPRESSION_ASSETS[id]).toBeTruthy();
    }
  });

  it("no component outside the mapping picks a Cometto picture for an expression", () => {
    // jsdom gives import.meta.url an http scheme; vitest runs from clients/web.
    const srcRoot = join(process.cwd(), "src");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) files.push(path);
      }
    };
    walk(srcRoot);
    const importers = files
      .filter((file) => /assets\/brand\/cometto/.test(readFileSync(file, "utf8")))
      .map((file) => relative(srcRoot, file))
      .sort();
    // ComettoMark is the S0 hero logo and DefaultIdentityFace is the default
    // identity's avatar badge (#6826) — neither is an expression; the mapping
    // is the only door for expressions. A new importer is a second mapping.
    expect(importers).toEqual([
      "design/brand/ComettoMark.tsx",
      "features/common/DefaultIdentityFace.tsx",
      "features/onboarding/guide/comettoExpressions.ts",
    ]);
  });
});

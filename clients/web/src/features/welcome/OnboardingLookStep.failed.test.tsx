// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { THEME_IDS } from "@momo/core/design/themes";
import { getAppearance, reloadAppearanceForTest } from "@/design/theme";

// =============================================================================
// 모양 장(O2, #6839)의 「못 불러옴」 상태: 테마 목록 청크를 받지 못하면(오프라인 · 배포 사이 청크 교체) 장이 무너지지 않고
// 기본 테마 셋만 + 한 줄 안내로 선다. 목록 청크의 import가 실패하게 한다(모의 공장이 던진다).
// =============================================================================

vi.mock("./OnboardingThemeReel", () => {
  throw new Error("chunk load failed");
});

const { OnboardingLookStep } = await import("./OnboardingLookStep");

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
const HANGUL = /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/;
let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  localStorage.clear();
  reloadAppearanceForTest();
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  localStorage.clear();
  reloadAppearanceForTest();
});

function byId(testId: string): HTMLElement | null {
  return host?.querySelector<HTMLElement>(`[data-testid="${testId}"]`) ?? null;
}

describe("모양 장 — 테마 목록을 못 불러옴 (#6839)", () => {
  it("처음에는 같은 자리의 자리 표시가 서고, 실패하면 기본 테마 셋만 + 한 줄 안내다. 기본 셋은 고를 수 있다", async () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root?.render(createElement(OnboardingLookStep, { headingId: "look-heading" })));
    // 불러오는 중: 자리 표시(줄 자리)와 머리의 「Theme」만, 수 · 단추는 없다.
    expect(byId("onboarding-look-themes")?.getAttribute("data-status")).toBe("loading");
    expect(byId("onboarding-look-reel")).not.toBeNull();
    expect(byId("onboarding-look-theme-count")).toBeNull();

    for (let i = 0; i < 100 && byId("onboarding-look-themes")?.getAttribute("data-status") === "loading"; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
    expect(byId("onboarding-look-themes")?.getAttribute("data-status")).toBe("failed");
    const radios = [...(byId("onboarding-look-reel")?.querySelectorAll<HTMLInputElement>('input[type="radio"]') ?? [])];
    expect(radios.map((radio) => radio.value)).toEqual([...THEME_IDS]);
    expect(radios.map((radio) => radio.closest("label")?.textContent)).toEqual(["Dawn Sky", "Graphite", "Sunset Band"]);
    expect(byId("onboarding-look-theme-count")?.textContent).toBe("3 themes");
    expect(byId("onboarding-look-themes-failed")?.textContent).toBe(
      "Couldn’t load the theme list, so only the built-in themes are shown. Find the rest in Settings › Appearance."
    );
    expect(byId("onboarding-look")?.textContent ?? "").not.toMatch(HANGUL);

    act(() => radios.find((radio) => radio.value === "graphite")?.click());
    expect(getAppearance().theme).toBe("graphite");
    expect(byId("onboarding-look-theme-name")?.textContent).toBe("Graphite");
    // 색 구성 카드는 목록과 상관없이 그대로 선다.
    act(() => byId("onboarding-look-scheme-dark")?.querySelector("input")?.click());
    expect(getAppearance().scheme).toBe("dark");
  });
});

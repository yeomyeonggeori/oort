// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { galleryTiles } from "@momo/core/design/themeGallery";
import { modesOf, type ThemeRef } from "@momo/core/design/themeResolve";
import { getAppearance, reloadAppearanceForTest, updateAppearance } from "@/design/theme";
import { OnboardingLookStep, type ReelProps } from "./OnboardingLookStep";

// =============================================================================
// 모양 장(O2, #6839). 진짜 외양 저장소 · 진짜 지연 청크(`React.lazy` 경계 포함) · 설정과 같은 목록 함수 위에서 잰다.
// 줄의 실제 넘침 · 양 끝 단추가 꺼지는 순간 · 자리 표시와 줄의 높이 차는 브라우저 시험(`OnboardingLookStep.browser.test.ts`)이 잰다.
// =============================================================================

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
const HANGUL = /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/;

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  // 지연 청크의 첫 import는 카탈로그 · 엔진을 변환하느라 느리다. 미리 데운다.
  await import("./OnboardingThemeReel");
}, 60_000);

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

function mount(): void {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(createElement(OnboardingLookStep, { headingId: "look-heading" })));
}

function unmount(): void {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
}

function byId(testId: string): HTMLElement | null {
  return host?.querySelector<HTMLElement>(`[data-testid="${testId}"]`) ?? null;
}

async function reelReady(): Promise<HTMLElement> {
  // 지연 청크가 풀린 뒤의 다시 그림은 act 경계가 끝날 때 반영된다: 짧은 act를 되풀이하며 기다린다.
  for (let i = 0; i < 100 && byId("onboarding-look-themes")?.getAttribute("data-status") !== "ready"; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  expect(byId("onboarding-look-themes")?.getAttribute("data-status")).toBe("ready");
  return byId("onboarding-look-reel")!;
}

function reelValues(): string[] {
  return [...(byId("onboarding-look-reel")?.querySelectorAll<HTMLInputElement>('input[type="radio"]') ?? [])].map(
    (input) => input.value
  );
}

function checkedValue(): string | null {
  return byId("onboarding-look-reel")?.querySelector<HTMLInputElement>('input[type="radio"]:checked')?.value ?? null;
}

function pickScheme(value: string): void {
  act(() => {
    byId(`onboarding-look-scheme-${value}`)?.querySelector("input")?.click();
  });
}

function press(key: string): void {
  act(() => {
    byId("onboarding-look-reel")?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

function singleMode(mode: "light" | "dark"): ThemeRef {
  const ref = galleryTiles(mode).find((tile) => {
    const modes = modesOf(tile.ref);
    return modes.length === 1 && modes[0] === mode;
  })?.ref;
  if (!ref) throw new Error(`no ${mode}-only theme in the catalog`);
  return ref;
}

describe("모양 장 — 색 구성 카드 셋 (#6839)", () => {
  it("카드 셋이 서고 지금 값이 눌린 모습이다. 누르면 외양 저장소와 창(루트 스탬프)이 바로 바뀐다", async () => {
    mount();
    await reelReady();
    const names = ["system", "light", "dark"].map((value) => byId(`onboarding-look-scheme-${value}`)?.textContent);
    expect(names).toEqual(["Auto", "Light", "Dark"]);
    const start = getAppearance().scheme;
    expect(byId(`onboarding-look-scheme-${start}`)?.hasAttribute("data-selected")).toBe(true);
    expect(byId(`onboarding-look-scheme-${start}`)?.querySelector("input")?.checked).toBe(true);

    pickScheme("dark");
    expect(getAppearance().scheme).toBe("dark");
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(byId("onboarding-look-scheme-dark")?.hasAttribute("data-selected")).toBe(true);
    expect(byId("onboarding-look-scheme-system")?.hasAttribute("data-selected")).toBe(false);

    pickScheme("light");
    expect(getAppearance().scheme).toBe("light");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
  });

  it("지금 테마가 새 색 구성으로 설 수 없으면 설정과 같은 규칙으로 기본 테마로 옮기고 그것을 한 줄로 알린다", async () => {
    const darkOnly = singleMode("dark");
    updateAppearance({ scheme: "dark", theme: darkOnly });
    mount();
    await reelReady();
    expect(byId("onboarding-look-notice")?.textContent).toBe("");

    pickScheme("light");
    expect(getAppearance()).toMatchObject({ scheme: "light", theme: "dawnsky" });
    expect(byId("onboarding-look-notice")?.textContent).toBe(
      "That theme has no light version, so we switched to Dawn Sky."
    );

    act(() => updateAppearance({ scheme: "dark", theme: darkOnly }));
    pickScheme("system");
    expect(getAppearance()).toMatchObject({ scheme: "system", theme: "dawnsky" });
    expect(byId("onboarding-look-notice")?.textContent).toBe(
      "That theme only comes in one brightness, so we switched to Dawn Sky."
    );
    // 두 밝기를 가진 테마로 색 구성을 바꾸면 테마는 그대로이고 안내는 걷힌다.
    pickScheme("dark");
    expect(getAppearance()).toMatchObject({ scheme: "dark", theme: "dawnsky" });
    expect(byId("onboarding-look-notice")?.textContent).toBe("");
  });
});

describe("모양 장 — 맞춤 안내 (#6839)", () => {
  it("줄이 「색 구성을 맞췄다」를 알리면 그 밝기의 한 줄이 선다(규칙 1의 안내 글)", () => {
    let report: ReelProps["onNotice"] | null = null;
    const Reel = ({ onNotice }: ReelProps) => {
      report = onNotice;
      return null;
    };
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root?.render(createElement(OnboardingLookStep, { headingId: "look-heading", Reel })));
    expect(byId("onboarding-look-notice")?.textContent).toBe("");
    act(() => report?.({ kind: "adjusted", mode: "dark" }));
    expect(byId("onboarding-look-notice")?.textContent).toBe("This theme only comes in dark, so the color mode is now Dark.");
    act(() => report?.({ kind: "adjusted", mode: "light" }));
    expect(byId("onboarding-look-notice")?.textContent).toBe("This theme only comes in light, so the color mode is now Light.");
    act(() => report?.(null));
    expect(byId("onboarding-look-notice")?.textContent).toBe("");
  });
});

describe("모양 장 — 테마 줄 (#6839)", () => {
  it("줄은 설정의 테마 화면과 같은 목록 · 같은 차례이고, 머리의 수는 줄에 있는 테마 수다(색 구성마다)", async () => {
    mount();
    for (const scheme of ["system", "light", "dark"] as const) {
      pickScheme(scheme);
      await reelReady();
      const expected = galleryTiles(scheme).map((tile) => tile.ref);
      expect(reelValues()).toEqual(expected);
      expect(byId("onboarding-look-theme-count")?.textContent).toBe(`${expected.length} themes`);
      expect(byId("onboarding-look-reel")?.getAttribute("data-count")).toBe(String(expected.length));
    }
    // 색 구성에 따라 수가 정말 다르다(같은 수를 세 번 단정한 시험이 아니다).
    expect(new Set((["system", "light", "dark"] as const).map((s) => galleryTiles(s).length)).size).toBe(3);
  });

  it("줄의 낭독 이름은 「Choose a theme」이고 타일은 이름과 고름 여부를 가진 라디오다", async () => {
    mount();
    const reel = await reelReady();
    expect(reel.getAttribute("role")).toBe("radiogroup");
    expect(reel.getAttribute("aria-label")).toBe("Choose a theme");
    const tile = reel.querySelector<HTMLElement>(".theme-tile[data-selected]");
    expect(tile?.textContent).toBe("Dawn Sky");
    expect(tile?.querySelector("input")?.checked).toBe(true);
    const other = [...reel.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find((i) => i.value === "graphite");
    expect(other?.checked).toBe(false);
    expect(other?.closest("label")?.textContent).toBe("Graphite");
    expect(byId("onboarding-look-theme-name")?.textContent).toBe("Dawn Sky");
  });

  it("타일을 누르면 바로 저장되고(설정과 같은 저장소) 다시 읽어도 · 장을 떠나도(건너뛰기) 남는다", async () => {
    mount();
    const reel = await reelReady();
    const target = galleryTiles(getAppearance().scheme)[5]!.ref;
    act(() => {
      [...reel.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find((i) => i.value === target)?.click();
    });
    expect(getAppearance().theme).toBe(target);
    expect(checkedValue()).toBe(target);

    // 건너뛰기 = 틀이 장을 내린다. 따로 저장할 단계가 없어서 값은 저장소에 그대로 있다.
    unmount();
    reloadAppearanceForTest();
    expect(getAppearance().theme).toBe(target);
    mount();
    await reelReady();
    expect(checkedValue()).toBe(target);
    expect(byId("onboarding-look-theme-name")?.textContent).toBe(
      galleryTiles(getAppearance().scheme).find((tile) => tile.ref === target)!.label
    );
  });

  it("키보드: → 다음 · ← 이전 · End 끝 · Home 처음. 끝에서 돌아 나가지 않는다", async () => {
    mount();
    await reelReady();
    const refs = reelValues();
    expect(checkedValue()).toBe(refs[0]);
    press("ArrowLeft");
    expect(getAppearance().theme).toBe(refs[0]);
    press("ArrowRight");
    expect(getAppearance().theme).toBe(refs[1]);
    expect((document.activeElement as HTMLInputElement | null)?.value).toBe(refs[1]);
    press("End");
    expect(getAppearance().theme).toBe(refs[refs.length - 1]);
    press("ArrowRight");
    expect(getAppearance().theme).toBe(refs[refs.length - 1]);
    press("Home");
    expect(getAppearance().theme).toBe(refs[0]);
    expect((document.activeElement as HTMLInputElement | null)?.value).toBe(refs[0]);
  });

  it("양 끝 단추: 앞 끝이면 앞 단추가, 뒤 끝이면 뒤 단추가 꺼진다", async () => {
    mount();
    const reel = await reelReady();
    let left = 0;
    Object.defineProperty(reel, "clientWidth", { configurable: true, get: () => 300 });
    Object.defineProperty(reel, "scrollWidth", { configurable: true, get: () => 1000 });
    Object.defineProperty(reel, "scrollLeft", { configurable: true, get: () => left, set: (v: number) => (left = v) });
    const scroll = () => act(() => reel.dispatchEvent(new Event("scroll")));
    const prev = () => byId("onboarding-look-reel-prev") as HTMLButtonElement;
    const next = () => byId("onboarding-look-reel-next") as HTMLButtonElement;

    scroll();
    expect(prev().disabled).toBe(true);
    expect(next().disabled).toBe(false);

    act(() => next().click());
    expect(left).toBeGreaterThan(0);
    expect(prev().disabled).toBe(false);

    left = 700;
    scroll();
    expect(next().disabled).toBe(true);
    expect(prev().disabled).toBe(false);
    expect(reel.hasAttribute("data-at-end")).toBe(true);
  });

  it("영어 화면에는 한글이 0자다(기본 테마 이름 · 색 구성 · 머리 · 안내 포함, 색 구성 셋 모두)", async () => {
    const darkOnly = singleMode("dark");
    updateAppearance({ scheme: "dark", theme: darkOnly });
    mount();
    for (const scheme of ["light", "system", "dark"] as const) {
      pickScheme(scheme);
      await reelReady();
      const text = byId("onboarding-look")?.textContent ?? "";
      expect(text).toContain("Dawn Sky");
      expect(text).not.toMatch(HANGUL);
    }
    // 안내 줄이 선 상태에서도(위 첫 바꿈이 테마를 옮겼다) 한글이 없다.
    expect(getAppearance().theme).toBe("dawnsky");
  });
});

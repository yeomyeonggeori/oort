// @vitest-environment jsdom
// 새 코메토의 크기 규칙 · 그림 고르기 · 박자 (#8179). 규격: docs/brand/cometto/faces/expressions.md
// 픽셀로만 보이는 것(발이 움직이지 않는가)은 여기서 재지 못한다. CSS가 숨의 축을 발바닥에 두는지까지만 본다.

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMETTO_EXPRESSIONS } from "@momo/core/features/onboarding/guide";
import { COMETTO_FACE_PX, ComettoFace, type ComettoFaceSize } from "@/features/onboarding/guide/ComettoFace";
import { readComposedTokensCss } from "../../../scripts/lib/cssSource.mjs";
import { ComettoPicture } from "./ComettoPicture";
import { setTheme } from "@/design/theme";
import { COMETTO_DUST, COMETTO_GLOW, comettoCut } from "./comettoArt";
import { initComettoScheme } from "./initComettoScheme";
import { COMETTO_CALM_AFTER_MS } from "./useComettoMotion";

let host: HTMLDivElement;
let root: Root;
let reduced = false;
let watchers: ((seen: boolean) => void)[] = [];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  reduced = false;
  watchers = [];
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("prefers-reduced-motion") ? reduced : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
        watchers.push((seen) => callback([{ isIntersecting: seen }]));
      }
      observe() {}
      disconnect() {}
    }
  );
  Element.prototype.animate = vi.fn() as unknown as Element["animate"];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.documentElement.removeAttribute("data-theme");
  delete (Element.prototype as Partial<Element>).animate;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const render = (element: ReactElement) => act(() => root.render(element));
const box = () => host.querySelector<HTMLElement>('[data-testid="cometto-face"]')!;
const see = (seen: boolean) => act(() => watchers.forEach((tell) => tell(seen)));
const pass = (ms: number) => act(() => vi.advanceTimersByTime(ms));

describe("크기 규칙", () => {
  it("24까지 얼굴 · 칸 안은 63까지 얼굴 · 64부터 가슴 위 · 120부터 온몸", () => {
    for (const px of [16, 24]) for (const framed of [true, false]) expect(comettoCut(px, framed)).toBe("face");
    for (const px of [28, 32, 40, 44, 62]) {
      expect(comettoCut(px, true)).toBe("face");
      expect(comettoCut(px, false)).toBe("bust-plain");
    }
    for (const px of [64, 72, 96, 112, 119]) expect(comettoCut(px, true)).toBe("bust");
    for (const px of [120, 130, 200, 280]) expect(comettoCut(px, false)).toBe("full");
  });

  it("자리 표의 숫자가 CSS가 그리는 크기와 같다", () => {
    const css = readComposedTokensCss();
    const token = (name: string) => Number(new RegExp(`--spacing-${name}:\\s*(\\d+)px`).exec(css)?.[1]);
    expect(COMETTO_FACE_PX).toEqual({
      hero: token("onboarding-guide-hero"),
      empty: token("cometto-empty"),
      step: token("objet-large"),
      head: token("onboarding-guide-head"),
      band: token("cometto-band"),
      "band-small": 32,
    });
  });

  it.each([
    ["hero", "full"],
    ["empty", "full"],
    ["step", "bust"],
    ["head", "bust"],
    ["band", "bust-plain"],
    ["band-small", "bust-plain"],
  ] as [ComettoFaceSize, string][])("%s 자리에는 %s", (size, cut) => {
    render(createElement(ComettoFace, { expression: "idle", size }));
    expect(box().dataset.cut).toBe(cut);
    expect(host.querySelector('[data-testid="cometto-face-live"]') !== null).toBe(cut === "full");
  });
});

describe("밝은 판과 어두운 판", () => {
  it("루트가 찍은 쪽 한 장만 부른다", () => {
    document.documentElement.setAttribute("data-theme", "dark");
    render(createElement(ComettoPicture, { px: 32 }));
    const pictures = host.querySelectorAll("img");
    expect(pictures).toHaveLength(1);
    expect(pictures[0]?.getAttribute("src")).toMatch(/face-dark/);
  });

  it("떠 있는 동안 테마를 바꾸면 그림도 바뀐다", () => {
    const off = initComettoScheme();
    render(createElement(ComettoPicture, { px: 32 }));
    const src = () => host.querySelector("img")?.getAttribute("src");
    act(() => setTheme("dark"));
    expect(src()).toMatch(/face-dark/);
    act(() => setTheme("light"));
    expect(src()).toMatch(/face-light/);
    act(() => setTheme("system"));
    act(() => off());
  });
});

describe("박자", () => {
  it("보일 때 돌고, 30초 뒤에는 눈만, 숨 한 번을 마치고 멎는다. 손을 대면 다시 돈다", () => {
    render(createElement(ComettoFace, { expression: "idle", size: "hero" }));
    see(true);
    expect(box().dataset.run).toBe("on");
    pass(COMETTO_CALM_AFTER_MS - 1);
    expect(box().dataset.run).toBe("on");
    // 쉬기 전에 멈춘 알갱이가 이미 있어야 바뀌는 순간 사라지지 않는다.
    expect(host.querySelector('[data-testid="cometto-face-still"]')).not.toBeNull();
    pass(1);
    expect(box().dataset.run).toBe("calm");
    expect(box().dataset.rest).toBeUndefined();

    const turn = new Event("animationiteration", { bubbles: true });
    Object.defineProperty(turn, "animationName", { value: "cometto-breath" });
    act(() => {
      host.querySelector(".cometto-body")!.dispatchEvent(turn);
    });
    expect(box().dataset.rest).toBe("done");

    vi.mocked(Element.prototype.animate).mockClear();
    pass(20_000);
    expect(Element.prototype.animate).toHaveBeenCalled();

    act(() => {
      box().dispatchEvent(new Event("pointerenter"));
    });
    expect(box().dataset.run).toBe("on");
    expect(box().dataset.rest).toBeUndefined();
  });

  it("쉬는 중에 표정이 바뀌면 다시 돈다", () => {
    render(createElement(ComettoFace, { expression: "idle", size: "hero" }));
    see(true);
    pass(COMETTO_CALM_AFTER_MS);
    render(createElement(ComettoFace, { expression: "happy", size: "hero" }));
    expect(box().dataset.run).toBe("on");
  });

  it("화면 밖에서는 눈도 멈춘다", () => {
    render(createElement(ComettoFace, { expression: "idle", size: "hero" }));
    see(true);
    see(false);
    expect(box().dataset.run).toBe("off");
    vi.mocked(Element.prototype.animate).mockClear();
    pass(60_000);
    expect(Element.prototype.animate).not.toHaveBeenCalled();
  });

  it("움직임 줄이기에서는 아무것도 돌지 않는다", () => {
    reduced = true;
    render(createElement(ComettoFace, { expression: "idle", size: "hero" }));
    see(true);
    pass(60_000);
    expect(box().dataset.run).toBeUndefined();
    expect(Element.prototype.animate).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="cometto-face-live"]')).toBeNull();
  });
});

describe("층의 자리", () => {
  const css = readComposedTokensCss();

  it("표정 여섯 · 꼬리 빛 · 알갱이마다 자리가 있다", () => {
    for (const id of COMETTO_EXPRESSIONS) expect(css).toContain(`.cometto-face-layer[data-eyes="${id}"]`);
    COMETTO_GLOW.forEach((_, i) => expect(css).toContain(`.cometto-glow[data-layer="${i + 1}"]`));
    COMETTO_DUST.forEach((_, i) => expect(css).toContain(`.cometto-dust[data-layer="${i + 1}"]`));
  });

  it("숨의 축은 발바닥이고, 떠다니거나 도는 움직임이 없다", () => {
    expect(css).toMatch(/\.cometto-body \{\s*transform-origin: 50% 97\.4%;/);
    const breath = css.slice(css.indexOf("@keyframes cometto-breath"), css.indexOf("@keyframes cometto-glow"));
    expect(breath).toMatch(/scale\(/);
    expect(breath).not.toMatch(/translate|rotate/);
  });
});

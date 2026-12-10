// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  OBJET_NAMES,
  OBJET_SIDE_PX,
  objetHasArt,
  type ObjetName,
  type ObjetSize,
} from "@momo/core/design/objets";
import { OBJET_ART } from "./objetArt";
import { ObjetFrame, ObjetSlot } from "./ObjetSlot";

/**
 * 오브제 자리 — 웹 · 맥 앱 (#6726): 마크업 계약. 실제 크기 · 둘레 자리 이동 0px은
 * `objetSlot.browser.test.ts`가 엔진에서 잰다.
 *
 * 빨강이 되는 경우:
 *   - 빈 자리에 글자 · <img> · <svg> · 자식을 하나라도 그리면 → 「빈 자리」 단정
 *   - 실린 이름의 자리가 그림을 세우지 않거나, 그림이 낭독에 드러나면 → 「실린 이름」 단정(#6727)
 *   - 기본에 aria-hidden 을 빼거나 role 을 늘 달면 → 「장식」 단정
 *   - 크기 단 클래스가 tokens.css 이름 치수와 어긋나면 → 「크기 클래스」 단정
 *   - 코어 표의 true 와 그림 목록이 어긋나면 → 「표 ↔ 목록」 단정
 */

const SIZES: ObjetSize[] = ["large", "medium", "small"];

/** 크기 단 → tokens.css 이름 치수(`--spacing-objet-*`) 클래스. */
const sideClass = (size: ObjetSize) => `size-objet-${size}`;

function render(node: ReturnType<typeof createElement>): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(node);
  const slot = host.firstElementChild;
  if (!(slot instanceof HTMLElement)) throw new Error("자리가 그려지지 않았다");
  return slot;
}

describe("오브제 자리 (웹)", () => {
  it("그림 층이 없는 자리는 정해진 크기의 빈 자리다: 자식 · 글자 · 그림 표시 0", () => {
    // #6727 부터 표의 스무 이름이 모두 그림을 싣는다. 그래서 빈 자리 계약은 그림 층 없이 세운 틀로 같은 이름 × 크기를
    // 전수로 잰다(표 · 목록이 어긋날 때 ObjetSlot 이 이 틀로 떨어지는 길은 ObjetSlot.art.test.tsx 가 잰다).
    let checked = 0;
    for (const name of OBJET_NAMES) {
      for (const size of SIZES) {
        const slot = render(createElement(ObjetFrame, { name, size, art: null }));
        checked += 1;
        const where = `${name}/${size}`;
        expect(slot.getAttribute("data-objet"), where).toBe(name);
        expect(slot.getAttribute("data-objet-art"), where).toBe("off");
        expect(slot.childElementCount, where).toBe(0);
        expect(slot.textContent, where).toBe("");
        expect(slot.querySelector("img, svg, picture, canvas"), where).toBeNull();
        expect(slot.className, where).toContain(sideClass(size));
        expect(slot.className, where).toContain("objet-colors");
      }
    }
    expect(checked).toBe(OBJET_NAMES.length * SIZES.length);
  });

  it("실린 이름은 모두 그림을 세운다: 그림 층 안에 오브제 그림 하나, 글자 0, 낭독에서 빠진다 (#6727)", () => {
    let drawn = 0;
    for (const name of OBJET_NAMES) {
      for (const size of SIZES) {
        const where = `${name}/${size}`;
        const slot = render(createElement(ObjetSlot, { name, size }));
        expect(slot.getAttribute("data-objet-art"), where).toBe("on");
        expect(slot.getAttribute("aria-hidden"), where).toBe("true");
        expect(slot.textContent, where).toBe("");
        const svgs = slot.querySelectorAll("svg");
        expect(svgs, where).toHaveLength(1);
        expect(svgs[0]?.getAttribute("data-objet-drawing"), where).toBe(name);
        expect(svgs[0]?.getAttribute("aria-hidden"), where).toBe("true");
        expect(svgs[0]?.querySelector("title"), where).toBeNull();
        expect(slot.className, where).toContain(sideClass(size));
        drawn += 1;
      }
    }
    expect(drawn).toBe(OBJET_NAMES.length * SIZES.length);

    // 뜻을 싣는 자리에서는 자리가 이름을 주고, 그림은 그 안에서 장식으로 남는다.
    const spoken = render(createElement(ObjetSlot, { name: "bell", size: "large", label: "알림" }));
    expect(spoken.getAttribute("role")).toBe("img");
    expect(spoken.getAttribute("aria-label")).toBe("알림");
    expect(spoken.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("기본은 장식이라 낭독에서 빠진다", () => {
    const slot = render(createElement(ObjetSlot, { name: "palette", size: "large" }));
    expect(slot.getAttribute("aria-hidden")).toBe("true");
    expect(slot.hasAttribute("role")).toBe(false);
    expect(slot.hasAttribute("aria-label")).toBe(false);

    const blank = render(createElement(ObjetSlot, { name: "palette", size: "large", label: "  " }));
    expect(blank.getAttribute("aria-hidden")).toBe("true");
    expect(blank.hasAttribute("role")).toBe(false);
  });

  it("이름을 주면 그림으로 읽힌다(옆에 글이 없는 자리)", () => {
    const slot = render(createElement(ObjetSlot, { name: "bell", size: "medium", label: "알림" }));
    expect(slot.getAttribute("role")).toBe("img");
    expect(slot.getAttribute("aria-label")).toBe("알림");
    expect(slot.hasAttribute("aria-hidden")).toBe(false);
  });

  it("그림은 자리 안의 절대 위치 층에 선다(자리 크기를 바꾸지 못한다)", () => {
    const art = createElement("i", { "data-testid": "art" });
    const slot = render(createElement(ObjetFrame, { name: "flag", size: "small", art }));
    expect(slot.getAttribute("data-objet-art")).toBe("on");
    expect(slot.className).toContain(sideClass("small"));
    expect(slot.className).toContain("overflow-hidden");
    expect(slot.className).toContain("relative");
    const layer = slot.firstElementChild as HTMLElement;
    expect(layer.className.split(/\s+/)).toEqual(expect.arrayContaining(["absolute", "inset-0"]));
    expect(layer.querySelector("[data-testid=art]")).not.toBeNull();
  });

  it("크기 단마다 tokens.css 이름 치수가 코어 값 그대로 있다", () => {
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "tokens.css"), "utf8");
    for (const size of SIZES) {
      expect(css, size).toMatch(new RegExp(`^\\s*--spacing-objet-${size}: ${OBJET_SIDE_PX[size]}px;`, "m"));
    }
  });

  it("그림 목록은 코어 표에서 그림이 있다고 한 이름과 정확히 같다", () => {
    const listed = Object.keys(OBJET_ART).sort();
    const flagged = OBJET_NAMES.filter((name) => objetHasArt(name)).sort();
    expect(listed).toEqual(flagged);
    for (const name of listed) {
      expect(OBJET_NAMES).toContain(name as ObjetName);
    }
  });

  it("표에 없는 이름은 타입 오류다", () => {
    // @ts-expect-error 표에 없는 이름은 부를 수 없다.
    const bad = createElement(ObjetSlot, { name: "not-an-objet", size: "large" });
    // @ts-expect-error 크기 단은 셋뿐이다.
    const badSize = createElement(ObjetSlot, { name: "orbit", size: "huge" });
    expect(bad).toBeTruthy();
    expect(badSize).toBeTruthy();
  });
});

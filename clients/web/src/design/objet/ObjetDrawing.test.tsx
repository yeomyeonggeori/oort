// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { OBJET_NAMES, type ObjetSize } from "@momo/core/design/objets";
import { ObjetDrawing } from "./ObjetDrawing";

/**
 * 오브제 그림 — 웹 · 맥 앱 (#6727): 원본 SVG(docs/brand/objets/)와 화면에 그려지는 그림이 같은 모양인지,
 * 생성물을 거치지 않고 원본 파일을 직접 읽어 견준다.
 *
 * 빨강이 되는 경우:
 *   - 원본 SVG 의 좌표 · 도형 · 차례 · 색 역할을 한 글자라도 바꾸고 생성물을 다시 만들지 않으면 → 「원본 그대로」
 *   - 그림 안에 색 값을 적거나 역할을 토큰이 아닌 값으로 칠하면 → 「색은 토큰 역할뿐」
 *   - 크기 단의 선 굵기가 목록(catalog.json sizes)과 어긋나면 → 「선 굵기」
 *   - 그림이 낭독에 드러나면(aria-hidden 을 빼면) → 「장식」
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");
const SOURCE_DIR = join(REPO_ROOT, "docs/brand/objets");
const catalog = JSON.parse(readFileSync(join(SOURCE_DIR, "catalog.json"), "utf8")) as {
  colors: Record<"ink" | "paper" | "accent", { file: string }>;
  sizes: { id: "L" | "M" | "S"; strokeWidth: number }[];
  objets: { name: string; file: string }[];
};
const SIZE_OF_TIER: Record<"L" | "M" | "S", ObjetSize> = { L: "large", M: "medium", S: "small" };
/** 원본 파일의 색 셋(catalog.json colors.*.file) → 앱 토큰. 원본 쪽 값은 목록에서 읽는다. */
const TOKEN_OF_HEX: Record<string, string> = Object.fromEntries(
  (["ink", "paper", "accent"] as const).map((role) => [catalog.colors[role].file.toLowerCase(), `var(--objet-${role})`])
);
const GEOMETRY = ["d", "x", "y", "width", "height", "rx", "ry", "cx", "cy", "r", "transform"];
const PAINTS = new Set(["none", "var(--objet-ink)", "var(--objet-paper)", "var(--objet-accent)"]);

interface Shape {
  depth: number;
  tag: string;
  geometry: Record<string, string>;
  fill: string | null;
  stroke: string | null;
}

/** 요소 트리 → 도형 줄(제목 제외). 색은 토큰으로 옮겨 적는다(원본 쪽만 hex 를 가진다). */
function shapes(root: Element, mapColor: (v: string | null) => string | null): Shape[] {
  const out: Shape[] = [];
  const walk = (el: Element, depth: number) => {
    for (const child of Array.from(el.children)) {
      const tag = child.tagName.toLowerCase();
      if (tag === "title") continue;
      const geometry: Record<string, string> = {};
      for (const k of GEOMETRY) {
        const v = child.getAttribute(k);
        if (v !== null) geometry[k] = v;
      }
      out.push({ depth, tag, geometry, fill: mapColor(child.getAttribute("fill")), stroke: mapColor(child.getAttribute("stroke")) });
      walk(child, depth + 1);
    }
  };
  walk(root, 0);
  return out;
}

function sourceRoot(file: string): Element {
  const doc = new DOMParser().parseFromString(readFileSync(join(SOURCE_DIR, file), "utf8"), "image/svg+xml");
  return doc.documentElement;
}

function drawn(name: (typeof OBJET_NAMES)[number], size: ObjetSize): { svg: SVGSVGElement; markup: string } {
  const markup = renderToStaticMarkup(createElement(ObjetDrawing, { name, size }));
  const host = document.createElement("div");
  host.innerHTML = markup;
  const svg = host.querySelector("svg");
  if (!svg) throw new Error(`${name}: svg 없음`);
  return { svg, markup };
}

describe("오브제 그림 (웹 · 맥 앱)", () => {
  it("목록의 스무 이름이 자리의 이름 목록과 같다", () => {
    expect(catalog.objets.map((o) => o.name).sort()).toEqual([...OBJET_NAMES].sort());
    expect(OBJET_NAMES).toHaveLength(20);
  });

  it("원본 그대로: 도형 · 좌표 · 차례 · 색 역할이 원본 SVG 와 같다(크기 단 셋 모두)", () => {
    for (const o of catalog.objets) {
      const name = o.name as (typeof OBJET_NAMES)[number];
      const want = shapes(sourceRoot(o.file), (v) => (v === null || v === "none" ? v : (TOKEN_OF_HEX[v.toLowerCase()] ?? `?${v}`)));
      expect(want.length, name).toBeGreaterThan(0);
      for (const size of Object.values(SIZE_OF_TIER)) {
        const { svg } = drawn(name, size);
        expect(shapes(svg, (v) => v), `${name}/${size}`).toEqual(want);
      }
    }
  });

  it("뿌리는 64 격자 · 채움 없음 · 잉크 선 · 둥근 끝이고, 선 굵기는 크기 단마다 목록의 값이다", () => {
    for (const tier of catalog.sizes) {
      const size = SIZE_OF_TIER[tier.id];
      for (const name of OBJET_NAMES) {
        const { svg } = drawn(name, size);
        const where = `${name}/${size}`;
        expect(svg.getAttribute("viewBox"), where).toBe("0 0 64 64");
        expect(svg.getAttribute("fill"), where).toBe("none");
        expect(svg.getAttribute("stroke"), where).toBe("var(--objet-ink)");
        expect(svg.getAttribute("stroke-width"), where).toBe(String(tier.strokeWidth));
        expect(svg.getAttribute("stroke-linecap"), where).toBe("round");
        expect(svg.getAttribute("stroke-linejoin"), where).toBe("round");
        expect(svg.getAttribute("class")?.split(/\s+/), where).toEqual(expect.arrayContaining(["size-full"]));
      }
    }
    expect(new Set(catalog.sizes.map((s) => s.strokeWidth)).size).toBe(3);
  });

  it("색은 토큰 역할뿐이다: 그림 안에 손으로 적은 색 0", () => {
    for (const name of OBJET_NAMES) {
      for (const size of Object.values(SIZE_OF_TIER)) {
        const { svg, markup } = drawn(name, size);
        expect(markup, name).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
        for (const el of [svg, ...Array.from(svg.querySelectorAll("*"))]) {
          for (const attr of ["fill", "stroke"]) {
            const v = el.getAttribute(attr);
            if (v !== null) expect(PAINTS, `${name} ${el.tagName} ${attr}=${v}`).toContain(v);
          }
        }
      }
    }
  });

  it("장식이다: 낭독에서 빠지고 초점을 받지 않으며 제목이 없다", () => {
    for (const name of OBJET_NAMES) {
      const { svg } = drawn(name, "large");
      expect(svg.getAttribute("aria-hidden"), name).toBe("true");
      expect(svg.getAttribute("focusable"), name).toBe("false");
      expect(svg.hasAttribute("role"), name).toBe(false);
      expect(svg.querySelector("title"), name).toBeNull();
      expect(svg.textContent, name).toBe("");
    }
  });
});

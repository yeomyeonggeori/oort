// @vitest-environment jsdom

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SWAY } from "@momo/core/features/waiting/roller";
import { Button } from "@/design/ui/button";
import { readComposedTokensCss } from "../../../scripts/lib/cssSource.mjs";
import { COMETTO_HOOD, ComettoMini } from "./ComettoMini";

/**
 * 줄 안의 한 색 코메토 (#8097). 움직임을 하나만 고르는 규칙과, 윤곽 · 값이 원본에서 갈라지지 않는지를 잰다.
 * 실제로 기우는지와 띠의 줄 맞춤은 `ComettoLoader.browser.test.ts` 가 브라우저에서 잰다.
 */

let host: HTMLElement;
let root: Root;
let reduced = false;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  reduced = false;
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("prefers-reduced-motion") ? reduced : false,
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

function mount(element: React.ReactElement) {
  act(() => root.render(element));
  return host.querySelector<HTMLElement>("[data-cometto-mini]")!;
}

describe("움직임은 하나만 고른다", () => {
  it("평소에는 기울고, 움직임 줄이기에서는 옅어졌다 돌아올 뿐이고, 하는 일이 없으면 어느 쪽이든 눈을 감고 선다", () => {
    expect(mount(<ComettoMini />).dataset.motion).toBe("full");
    expect(mount(<ComettoMini still />).dataset.motion).toBe("still");
    act(() => root.unmount());
    root = createRoot(host);
    reduced = true;
    expect(mount(<ComettoMini />).dataset.motion).toBe("reduced");
    expect(mount(<ComettoMini still />).dataset.motion).toBe("still");
  });

  it("하는 일이 없는 얼굴은 눈을 감는다", () => {
    const eyes = () => [...host.querySelectorAll("ellipse")].map((eye) => Number(eye.getAttribute("ry")));
    mount(<ComettoMini />);
    expect(Math.min(...eyes())).toBeGreaterThan(1);
    mount(<ComettoMini still />);
    expect(Math.max(...eyes())).toBeLessThan(0.3);
  });
});

describe("장식이고, 그림을 받으러 가지 않는다", () => {
  it("이름이 없고 받아 올 그림도 없다: 연결이 끊긴 순간에 서는 표시다", () => {
    const mark = mount(<ComettoMini inline className="size-control-lg" />);
    expect(mark.getAttribute("aria-hidden")).toBe("true");
    expect(mark.querySelector("img, image, use")).toBeNull();
    // 부르는 쪽의 크기가 기본(24)을 이긴다.
    expect(mark.className).toContain("size-control-lg");
    expect(mark.className).not.toContain("size-6");
    expect(mark.className).toContain("-my-loader-bleed");
  });
});

describe("서는 자리는 닫힌 목록이다 (ADR-0179 증보)", () => {
  it("작은 얼굴과 큰 로더를 부르는 파일은 이것뿐이다", () => {
    const src = join(dirname(fileURLToPath(import.meta.url)), "../..");
    const shipped = readdirSync(src, { recursive: true, encoding: "utf8" })
      .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file) && !file.startsWith("design/brand/"))
      .map((file) => ({ file, text: readFileSync(join(src, file), "utf8") }));
    const users = (name: string) => shipped.filter(({ text }) => text.includes(`/${name}"`)).map(({ file }) => file).sort();
    expect(users("ComettoMini")).toEqual(["app/WaitLayer.tsx", "app/WaitScene.tsx", "features/common/ConnectionMark.tsx"]);
    expect(users("ComettoLoader")).toEqual(["app/WaitScene.tsx"]);
  });

  it("단추 안의 「하는 중」은 지금 표시 그대로다", () => {
    act(() => root.render(<Button busy>저장</Button>));
    expect(host.querySelector(".spinner-busy")).not.toBeNull();
    expect(host.querySelector("[data-cometto-mini]")).toBeNull();
  });
});

describe("원본과 갈라지지 않는다", () => {
  /** 선의 꼭짓점들(굽은 토막의 끝). 짧게 적은 꼴은 앞 점에서의 거리다. */
  function corners(path: string): [number, number][] {
    const all: [number, number][] = [];
    let x = 0;
    let y = 0;
    for (const [, command = "", args = ""] of path.matchAll(/([MCcAZ])([^MCcAZ]*)/g)) {
      const n = (args.match(/-?(?:\d+\.\d+|\.\d+|\d+)/g) ?? []).map(Number);
      const size = command === "M" ? 2 : command === "A" ? 7 : 6;
      for (let at = 0; at + size <= n.length; at += size) {
        const [dx, dy] = [n[at + size - 2]!, n[at + size - 1]!];
        [x, y] = command === "c" ? [x + dx, y + dy] : [dx, dy];
        all.push([x, y]);
      }
    }
    return all;
  }

  it("두건은 메뉴 막대의 얼굴과 같은 윤곽이다(점마다 24칸에서 0.08칸 안쪽)", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(join(here, "../../../../../docs/brand/cometto/app-icon/menubar.svg"), "utf8");
    const original = corners(/<path fill-rule="evenodd" d="([^"]+)"/.exec(source)![1]!);
    const mine = corners(COMETTO_HOOD);
    expect(original.length).toBeGreaterThan(40);
    expect(mine).toHaveLength(original.length);
    mine.forEach(([x, y], at) => {
      expect(Math.hypot(x - original[at]![0], y - original[at]![1]), `${at}번째 점`).toBeLessThan(0.08);
    });
  });

  it("기우는 각 · 박자 · 들림 · 방울의 늦음은 코어의 값이고, 옮기는 것은 transform 과 opacity 뿐이다", () => {
    const css = readComposedTokensCss().replace(/\/\*[\s\S]*?\*\//g, "");
    const block = (name: string) => new RegExp(`@keyframes ${name} \\{([\\s\\S]*?)\\n\\}`).exec(css)![1]!;
    expect(block("cometto-sway")).toContain(`rotate(${SWAY.tilt}deg)`);
    expect(css).toMatch(new RegExp(`animation: cometto-sway ${SWAY.ms / 1000}s`));
    expect(block("cometto-lift")).toContain(`translateY(${Math.min(...SWAY.lift.map(([, y]) => y)) * 100}%)`);
    // 방울(지름 3.8칸)에 견준 0.5칸.
    expect(block("cometto-lag")).toContain(`translateX(${((0.5 / 3.8) * 100).toFixed(2)}%)`);
    for (const name of ["cometto-sway", "cometto-lift", "cometto-lag", "cometto-sigh", "cometto-appear", "cometto-leave"]) {
      const props = [...block(name).matchAll(/([a-z-]+)\s*:/g)].map(([, prop]) => prop);
      expect(props.length, name).toBeGreaterThan(0);
      expect(props.filter((prop) => !["transform", "opacity", "animation-timing-function"].includes(prop!)), name).toEqual([]);
    }
  });
});

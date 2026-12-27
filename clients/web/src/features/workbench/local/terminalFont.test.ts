// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import { applyTerminalType, fitTerminal } from "./terminalFont";

// 글꼴을 재서 터미널에 입히는 셈 (#8091). jsdom에는 글꼴이 없으므로 자가 답할 폭과 높이를 정해 준다. 진짜 글꼴로 그린 결과는
// terminalFont.browser.test.ts가 두 엔진에서 잰다.

/** 지금 글꼴의 폭과 높이(글자 크기를 1로). */
let glyph = { width: 0.5, height: 1.1 };
let family = "";
/** 자리의 글자 크기(글자 크기 설정을 따른다). */
let asked = 15;

/** 값을 넣은 차례를 적는 터미널. */
function terminal() {
  const written: [string, unknown][] = [];
  const options = new Proxy({}, { set: (_target, key, value) => written.push([String(key), value]) > 0 });
  return { xterm: { options } as unknown as Terminal, written };
}

const surface = () => document.body.appendChild(document.createElement("div"));
const last = (written: [string, unknown][], key: string) => written.filter(([name]) => name === key).at(-1)?.[1];

beforeEach(() => {
  glyph = { width: 0.5, height: 1.1 };
  asked = 15;
  family = '"Term Box", "Term D2", "Term Icons", "Term KR", ui-monospace, "SF Mono", monospace';
  const real = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation((el) =>
    el.classList.contains("term-ruler") ? real(el) : ({ fontFamily: family, fontSize: `${asked}px` } as CSSStyleDeclaration)
  );
  const size = (mark: HTMLElement) => Number.parseFloat(mark.parentElement!.style.fontSize);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return { width: size(this) * glyph.width * this.textContent!.length } as DOMRect;
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return Math.round(size(this) * glyph.height);
  });
});

afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("줄 수와 칸 수 맞추기", () => {
  it("들어가는 가장 큰 짝수 칸으로 맞추고, 배치 중이라 답이 없으면 그대로 둔다", () => {
    const resize = vi.fn();
    const fit = (size: { cols: number; rows: number } | undefined) => fitTerminal({ resize } as unknown as Terminal, { proposeDimensions: () => size } as FitAddon);
    fit({ cols: 63, rows: 36 });
    fit({ cols: 64, rows: 36 });
    expect(resize.mock.calls).toEqual([[62, 36], [64, 36]]);
    fit(undefined);
    fit({ cols: 64, rows: Number.NaN });
    expect(resize).toHaveBeenCalledTimes(2);
  });
});

describe("터미널에 글꼴 입히기", () => {
  it("칸이 7.5 × 21이 되는 크기와 줄 높이를 준다. 넓은 글꼴은 작게 그리고 넓은 상자 글꼴을 부른다", () => {
    const { xterm, written } = terminal();
    expect(applyTerminalType(xterm, surface())).toBe(true);
    expect(last(written, "fontSize")).toBe(15);
    // xterm: 줄의 점 = 내림(글자 높이의 점 × 줄 높이). 1배 화면에서 열어 2배 화면으로 옮겨도 21px이다.
    const rows = [1, 2].map((dots) => Math.floor(17 * dots * (last(written, "lineHeight") as number)) / dots);
    expect(rows).toEqual([21, 21]);
    expect(String(last(written, "fontFamily"))).toMatch(/^"Term Box", "Term D2", "Term Icons", /);

    glyph = { width: 0.6, height: 1.2 };
    applyTerminalType(xterm, surface());
    expect(last(written, "fontSize")).toBe(12.5);
    expect(Math.floor(15 * (last(written, "lineHeight") as number))).toBe(21);
    expect(String(last(written, "fontFamily"))).toMatch(/^"Term Box Wide", "Term D2", "Term Icons Wide", /);
  });

  it("글자 크기 설정이 무엇이든, 화면이 1배든 2배든 줄은 px로 떨어진다", () => {
    for (const [size, row] of [[14, 20], [15, 21], [16, 22]] as const) {
      for (const dots of [1, 2]) {
        asked = size;
        vi.stubGlobal("devicePixelRatio", dots);
        const { xterm, written } = terminal();
        applyTerminalType(xterm, surface());
        const height = Math.round(size * glyph.height);
        expect(Math.floor(height * dots * (last(written, "lineHeight") as number)) / dots).toBe(row);
      }
    }
  });

  it("고른 글꼴 바로 뒤에서 그림과 한글을 채운다. 맥의 웹뷰가 벗긴 따옴표는 다시 씌운다", () => {
    family = "Term Box, 3270 Nerd Font, ui-monospace, SF Mono, monospace, Term Icons, Term KR";
    const { xterm, written } = terminal();
    applyTerminalType(xterm, surface());
    expect(last(written, "fontFamily")).toBe('"Term Box", "3270 Nerd Font", "Term Icons", "Term KR", ui-monospace, "SF Mono", monospace');
  });

  it("줄보다 높은 글꼴에서는 줄이 글자만큼 높아진다(xterm은 1보다 작은 줄 높이에서 예외를 던진다)", () => {
    glyph = { width: 0.5, height: 1.8 };
    const { xterm, written } = terminal();
    applyTerminalType(xterm, surface());
    expect(last(written, "lineHeight")).toBe(1);
  });

  it("고정폭이 아닌 글꼴은 읽을 수 있는 크기까지만 줄인다", () => {
    glyph = { width: 0.95, height: 1.2 };
    const { xterm, written } = terminal();
    applyTerminalType(xterm, surface());
    expect(last(written, "fontSize")).toBeCloseTo(11.54, 2);
  });

  it("잰 것이 같으면 다시 입히지 않고, 늦은 글꼴이 와서 폭이 바뀌면 이름을 바꿨다 되돌려 xterm이 잊게 한다", () => {
    const { xterm, written } = terminal();
    const place = surface();
    applyTerminalType(xterm, place);
    written.length = 0;
    expect(applyTerminalType(xterm, place)).toBe(true);
    expect(written).toEqual([]);

    glyph = { width: 0.51, height: 1.1 };
    applyTerminalType(xterm, place);
    const names = written.filter(([key]) => key === "fontFamily").map(([, value]) => value);
    expect(names).toEqual(["monospace", expect.stringContaining('"Term D2"')]);
  });

  it("자리가 그려지지 않아 잴 수 없으면 터미널을 그대로 둔다. 자는 남기지 않는다", () => {
    glyph = { width: 0, height: 0 };
    const { xterm, written } = terminal();
    const place = surface();
    expect(applyTerminalType(xterm, place)).toBe(false);
    expect(written).toEqual([]);
    expect(place.childElementCount).toBe(0);
  });
});

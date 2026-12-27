import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { COMETTO_COLUMNS, COMETTO_ROLL_AT, COMETTO_SHEET } from "@momo/core/features/cometto/motion";
import { WAIT_APPEAR_MS, WAIT_LEAVE_MS, WAIT_PLAY, WAIT_ROLL } from "@momo/core/features/waiting/ladder";
import { BALL, FLOOR, FLOOR_TRACKS, LEAVE, SIGH, WAIT_SIZE } from "@momo/core/features/waiting/roller";
import { readComposedTokensCss } from "../../../scripts/lib/cssSource.mjs";

/**
 * 별을 굴리는 코메토의 **멈춘 첫 장면**은 CSS 에 있고(`styles/cometto.css`), 움직이는 선은 코어에 있다. 둘이 갈라지면 구르기 시작하는 순간 튄다.
 * 실제로 도는지는 `ComettoLoader.browser.test.ts` 가 브라우저에서 잰다.
 */

const css = readComposedTokensCss().replace(/\/\*[\s\S]*?\*\//g, "");
function rule(selector: string): string {
  const at = css.indexOf(`\n${selector} {`);
  if (at < 0) throw new Error(`${selector} 규칙이 없다`);
  return css.slice(css.indexOf("{", at) + 1, css.indexOf("}", at));
}
const value = (selector: string, prop: string) => new RegExp(`(?:^|\\n)\\s*${prop}: ([^;]+);`).exec(rule(selector))?.[1];

describe("멈춘 첫 장면은 움직이는 선의 첫 점이다", () => {
  it("로더의 한 변은 코어의 156 이고, 그림의 칸은 그 두 배(312)다", () => {
    expect(css).toContain(`--spacing-loader-hero: ${WAIT_SIZE.hero}px;`);
    // webp 머리글(VP8X)의 폭 · 높이는 1 을 뺀 24비트 값이다.
    const size = (name: string) => {
      const bytes = readFileSync(new URL(`../../assets/brand/cometto/motion/${name}.webp`, import.meta.url));
      const read = (at: number) => bytes[at]! + bytes[at + 1]! * 256 + bytes[at + 2]! * 65_536 + 1;
      expect(bytes.toString("ascii", 12, 16)).toBe("VP8X");
      return [read(24), read(27)];
    };
    const cell = WAIT_SIZE.hero * 2;
    for (const move of ["roll", "curious", "tap"] as const) {
      expect(size(move), move).toEqual([cell * COMETTO_COLUMNS, cell * Math.ceil(COMETTO_SHEET[move].ms.length / COMETTO_COLUMNS)]);
    }
    expect(size("stand")).toEqual([cell * 2, cell]);
  });

  it("바닥의 점선 넷", () => {
    FLOOR_TRACKS.forEach(({ x, ink, wide }, order) => {
      expect(wide === 1 ? undefined : `scaleX(${FLOOR.short})`).toBe(
        order % 2 === 1 ? value('.cometto-dash[data-short="true"]::before', "transform") : undefined
      );
      if (ink[0]![1] === 0) return; // 첫 토막은 왼쪽 끝에서 아직 보이지 않는다.
      const at = `.cometto-dash[data-order="${order}"]`;
      expect(Number(value(at, "opacity"))).toBe(ink[0]![1]);
      const shift = x[0]![1] * 100;
      expect(value(at, "transform")).toBe(shift === 0 ? undefined : `translateX(${shift}%)`);
    });
    expect(value(".cometto-dash::before", "inline-size")).toBe(`${FLOOR.dash}px`);
    expect(value(".cometto-floor", "block-size")).toBe(`${FLOOR.thick}px`);
    expect(value(".cometto-floor", "inset")).toBe(`auto 0 ${FLOOR.lift}px`);
    expect(Number(value('.cometto-loader[data-act="off"] .cometto-floor', "opacity"))).toBe(FLOOR.off);
  });

  it("별과, 비켜 서는 그림", () => {
    const near = (selector: string, prop: string) => Number.parseFloat(value(selector, prop)!);
    expect(near(".cometto-ball", "inline-size")).toBeCloseTo(BALL.size * 100, 5);
    expect(near(".cometto-ball", "left")).toBeCloseTo((BALL.x - BALL.size / 2) * 100, 5);
    expect(near(".cometto-ball", "top")).toBeCloseTo((BALL.y - BALL.size / 2) * 100, 5);
    const [x, y] = (value('.cometto-sprite-pane[data-move="roll"]', "transform")!.match(/-?[\d.]+/g) ?? []).map(Number);
    expect(x).toBeCloseTo(COMETTO_ROLL_AT.x * 100, 5);
    expect(y).toBeCloseTo(COMETTO_ROLL_AT.y * 100, 5);
  });

  it("나타나기 · 물러나기 · 숨의 길이", () => {
    expect(css).toContain(`animation: cometto-appear ${WAIT_APPEAR_MS / 1000}s linear;`);
    expect(value('.cometto-wait[data-act="leave"]', "animation")).toBe(`cometto-leave ${WAIT_LEAVE_MS / 1000}s linear forwards`);
    // 옅어지기 시작하는 때.
    expect(css).toContain(`${(LEAVE.body[1][0] * 100).toFixed(2)}% {`);
    expect(css).toContain(`cometto-sigh ${SIGH.ms / 1000}s`);
  });
});

describe("대본", () => {
  it("쓰는 움직임마다 그림이 있다", async () => {
    // 번들러가 주는 주소 대신 파일이 있는지 본다.
    for (const { move } of [...WAIT_ROLL, ...WAIT_PLAY]) {
      expect(readFileSync(new URL(`../../assets/brand/cometto/motion/${move}.webp`, import.meta.url)).length).toBeGreaterThan(1_000);
    }
  });
});

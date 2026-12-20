import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  STATUS_BADGE_MOON_RATIO,
  WEB_STATUS_BADGE_FACES,
  statusBadgeGeometry,
  statusBadgeMoonCut,
} from "@momo/core/features/presence/statusBadge";

// =============================================================================
// 아바타 상태 점의 크기 — CSS 값이 코어 한 함수와 같은가 (#5786).
//
// 비율은 코어 `statusBadgeGeometry` 하나가 정한다(폰은 그 함수를 그대로 부른다). 웹은 인라인 스타일을 쓰지 않아 값이
// `tokens.css` 의 `avatar-status` 규칙에 크기마다 적혀 있다. 이 시험이 두 곳을 잇는다: 한쪽만 바꾸면 붉다.
// 큰 얼굴의 바깥 그림자를 지키는 넓힘(`--status-bleed`)이 `avatar-hero` 의 rest 고도가 번지는 폭보다 넓은지도 잰다.
// =============================================================================

const css = readFileSync(new URL("../../design/tokens.css", import.meta.url), "utf8");
const block = (() => {
  const start = css.indexOf("@utility avatar-status {");
  expect(start).toBeGreaterThan(-1);
  return css.slice(start, css.indexOf("\n}", start));
})();

function faceRule(face: number): Record<string, string> {
  const at = block.indexOf(`&[data-status-face="${face}"] {`);
  expect(at, `${face} 규칙이 있다`).toBeGreaterThan(-1);
  const body = block.slice(at, block.indexOf("}", at));
  return Object.fromEntries([...body.matchAll(/--status-([a-z-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
}

const px = (value: string | undefined): number => {
  const match = /^(\d+(?:\.\d+)?)px$/.exec(value ?? "");
  expect(match, `${value} 는 px 값이다`).not.toBeNull();
  return Number(match![1]);
};

describe("CSS 크기 표 = 코어 statusBadgeGeometry", () => {
  it.each(WEB_STATUS_BADGE_FACES.map((face) => [face]))("아바타 %ipx", (face) => {
    const rule = faceRule(face);
    const geometry = statusBadgeGeometry(face);
    for (const tone of ["ok", "muted"] as const) {
      const { dot } = statusBadgeGeometry(face, tone, "human");
      expect(block).toContain(`&[data-status-dot-size="${dot}"] {
    --status-dot: ${dot}px;`);
    }
    expect({ gap: px(rule.gap), glyphShift: px(rule["glyph-shift"]) }).toEqual({
      gap: geometry.gap,
      glyphShift: geometry.glyphShift,
    });
  });

  it("CSS 에 코어 표 밖의 크기가 없다(크기를 더하면 코어 표에도 더한다)", () => {
    // 24 는 크기 규칙과 이니셜 옮김 규칙 두 곳에 선다 — 다른 크기의 수를 센다.
    const faces = [...new Set([...block.matchAll(/data-status-face="(\d+)"/g)].map((m) => Number(m[1])))];
    expect(faces.sort((a, b) => a - b)).toEqual([...WEB_STATUS_BADGE_FACES]);
  });

  it("기본값(크기를 고르지 않은 칸)은 목록 줄 32 의 값이다", () => {
    const head = block.slice(0, block.indexOf("&["));
    const geometry = statusBadgeGeometry(32);
    expect(head).toContain(`--status-dot: ${geometry.dot}px;`);
    expect(head).toContain(`--status-gap: ${geometry.gap}px;`);
    expect(head).toContain("--status-bleed: 0px;");
    expect(head).toContain("--status-glyph-shift: 0px;");
  });

  it("작은 에이전트는 점을 기다릴 때부터 이니셜 자리를 잡는다: 사진(img)·기본 아바타(svg)는 제외, 오른쪽·아래 여백 = 옮김 × 2 (r1 B1)", () => {
    const at = block.indexOf('&[data-status-face="24"]:is([data-status-cut], [data-status-kind="agent"]) > [data-avatar-status-face] > :not(:has(img, svg)) {');
    expect(at).toBeGreaterThan(-1);
    const body = block.slice(at, block.indexOf("}", at));
    expect(body).toContain("padding-right: calc(var(--status-glyph-shift) * 2);");
    expect(body).toContain("padding-bottom: calc(var(--status-glyph-shift) * 2);");
  });

  it("「내 상태」 메뉴의 표지(status-mark)는 가장 작은 배지(24)와 같은 점 · 틈이다 (r1 M1)", () => {
    const start = css.indexOf("@utility status-mark {");
    expect(start).toBeGreaterThan(-1);
    const body = css.slice(start, css.indexOf("}", start));
    const spacing2 = /--spacing-2:\s*(\d+)px;/.exec(css);
    expect(body).toContain("--status-dot: var(--spacing-2);");
    const geometry = statusBadgeGeometry(24);
    expect(Number(spacing2![1])).toBe(geometry.dot);
    expect(px(/--status-gap:\s*([^;]+);/.exec(body)![1]!.trim())).toBe(geometry.gap);
  });

  it("초승달이 덜어 내는 반지름 = 코어 statusBadgeMoonCut(배지의 기본 지름마다 · 「내 상태」 표지 8) (#5850)", () => {
    const moon = css.slice(css.indexOf("@utility status-shape-moon {"));
    expect(moon).toContain(`--moon-cut: var(--status-moon-radius, calc(var(--status-dot) * ${STATUS_BADGE_MOON_RATIO}));`);
    const cut = (body: string, dot: number) => {
      const own = /--status-moon-radius:\s*([^;]+);/.exec(body);
      return own ? px(own[1]!.trim()) : dot * STATUS_BADGE_MOON_RATIO;
    };
    for (const face of WEB_STATUS_BADGE_FACES) {
      const { dot } = statusBadgeGeometry(face, "warn", "human");
      const at = block.indexOf(`&[data-status-dot-size="${dot}"] {`);
      expect(at, `${dot} 규칙이 있다`).toBeGreaterThan(-1);
      expect(cut(block.slice(at, block.indexOf("}", at)), dot), `점 ${dot}`).toBe(statusBadgeMoonCut(dot));
    }
    const start = css.indexOf("@utility status-mark {");
    expect(cut(css.slice(start, css.indexOf("}", start)), 8)).toBe(statusBadgeMoonCut(8));
  });

  it("큰 얼굴의 넓힘은 rest 그림자가 번지는 폭(밝게 0 8px 24px -10px · 어둡게 0 10px 28px -12px)보다 넓다", () => {
    const bleedVar = faceRule(112).bleed;
    expect(bleedVar).toBe("var(--spacing-8)");
    const spacing8 = /--spacing-8:\s*(\d+)px;/.exec(css);
    expect(spacing8).not.toBeNull();
    // 그림자의 아래쪽 끝 = y + blur + spread.
    const reach = Math.max(8 + 24 - 10, 10 + 28 - 12, 1 + 2);
    expect(Number(spacing8![1])).toBeGreaterThan(reach);
  });

  it("도려낸 원과 점은 같은 변수에서 중심을 얻는다(점 상자 = 아바타 오른쪽 아래, 구멍 중심 = 100% - 점 반지름)", () => {
    expect(block).toContain("--status-at: calc(100% - var(--status-bleed) - var(--status-dot) / 2);");
    expect(block).toContain("--status-hole: calc(var(--status-dot) / 2 + var(--status-gap));");
    expect(block).toMatch(/circle at var\(--status-at\) var\(--status-at\),\s*transparent var\(--status-hole\),/);
    const dot = block.slice(block.indexOf("& > [data-avatar-status-dot] {"));
    expect(dot).toMatch(/right: 0;\s*bottom: 0;\s*inline-size: var\(--status-dot\);\s*block-size: var\(--status-dot\);/);
  });
});

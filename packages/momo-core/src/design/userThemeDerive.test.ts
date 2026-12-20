import { describe, expect, it } from "vitest";
import { contrast } from "./color";
import { contrastPairs, THEMES, type Mode, type ThemeModeTokens } from "./themes";
import { blend } from "./scrim";
import { baseModes, deriveUserThemeMode, firstPartyBand, userThemeVars } from "./userThemeDerive";
import { USER_THEME_OVERRIDE_KEYS, type UserTheme, type UserThemeBase } from "./userTheme";

// 내 테마 파생(#6186). 자는 엔진의 술어가 아니라 테마 표의 전수 쌍(`contrastPairs`: 서는 면 · 바닥 정지점 · 띠 · 채움 쌍)과 본문 판이다.

/** 결정적 난수(mulberry32). 같은 씨앗은 같은 1,000개를 낸다. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const hexOf = (next: () => number) =>
  "#" + [0, 0, 0].map(() => Math.floor(next() * 256).toString(16).padStart(2, "0")).join("").toUpperCase();

/** 한 모드 토큰의 대비 위반(전수 쌍 + 본문 판 위 글자). */
function violations(tokens: ThemeModeTokens, mode: Mode, pane: string): string[] {
  const table = { dawnsky: { light: tokens, dark: tokens } } as unknown as typeof THEMES;
  const out = contrastPairs(table)
    .filter((pair) => pair.mode === mode && contrast(pair.fg, pair.bg) < pair.min - 1e-9)
    .map((pair) => `${pair.foreground}/${pair.background} ${contrast(pair.fg, pair.bg).toFixed(2)}`);
  for (const role of ["ink", "ink-muted"] as const) {
    if (contrast(tokens.color[role], pane) < 4.5) out.push(`${role}/pane`);
  }
  // 띠 위 줄의 가리킴 · 눌림 면(on-band 10% · 16%, `tokens.css` `--band-fill` · `--band-fill-strong`)에서도 글자 두 단 4.5.
  const band = tokens.band;
  if (band) {
    for (const [face, alpha] of [["hover", 0.1], ["pressed", 0.16]] as const) {
      const bg = blend(band["on-band"], band.band, alpha);
      for (const [fg, hex, min] of [["on-band", band["on-band"], 4.5], ["on-band-muted", band["on-band-muted"], 4.5]] as const) {
        if (contrast(hex, bg) < min - 1e-9) out.push(`${fg}/band-${face} ${contrast(hex, bg).toFixed(2)}`);
      }
    }
    // 띠 위 상태 점의 초록(`--band-status-ok` = ok 55% + on-band)은 세 면에서 3:1.
    const dot = blend(tokens.color.ok, band["on-band"], 0.55);
    for (const [face, bg] of [["rest", band.band], ["hover", blend(band["on-band"], band.band, 0.1)], ["pressed", blend(band["on-band"], band.band, 0.16)]] as const) {
      if (contrast(dot, bg) < 3 - 1e-9) out.push(`status-dot/band-${face} ${contrast(dot, bg).toFixed(2)}`);
    }
  }
  return out;
}

const BASES: UserThemeBase[] = ["dawnsky", "graphite", "noeul", "catalog:nord", "catalog:github", "catalog:solarized"];

describe("내 테마 파생 — 무작위 색 1,000개", () => {
  it("열 역할에 무작위 색을 넣으면 결과는 대비 위반 0이거나 거절이다(본문 4.5 · 띠 위 글자 4.5 · 신호 3)", () => {
    const next = rng(6186);
    let accepted = 0;
    const broken: string[] = [];
    const unexplained: string[] = [];
    for (let i = 0; i < 1000; i++) {
      const base = BASES[Math.floor(next() * BASES.length)];
      const pick: Mode = next() < 0.5 ? "light" : "dark";
      // 바탕에 없는 모드는 표본으로 쓰지 않는다(다크만 있는 카탈로그는 다크).
      const modes = baseModes(base);
      const mode: Mode = modes.includes(pick) ? pick : modes[0];
      const overrides: Record<string, string> = {};
      for (const key of USER_THEME_OVERRIDE_KEYS) if (next() < 0.35) overrides[key] = hexOf(next);
      const signal = next() < 0.5 ? { custom: hexOf(next) } : null;
      const result = deriveUserThemeMode({ base, signal, overrides: { [mode]: overrides } }, mode);
      if (!result.ok) {
        // 받지 않은 것은 사람이 볼 까닭이 있는 줄을 든다(바탕에 그 모드가 없는 표본은 줄이 없다).
        const rejected = Object.values(result.rows).filter((row) => row.status === "rejected");
        if (rejected.length === 0 || rejected.some((row) => !row.reason)) unexplained.push(`#${i} ${base} ${mode}`);
        continue;
      }
      accepted++;
      const found = violations(result.derived!.tokens, mode, result.derived!.pane);
      if (found.length) broken.push(`#${i} ${base} ${mode} ${JSON.stringify(overrides)}: ${found.join(", ")}`);
    }
    expect(broken).toEqual([]);
    expect(unexplained).toEqual([]);
    // 받아들인 것이 0이면 「위반 0」은 공허하다. 잰 값은 인계에 적는다.
    expect(accepted).toBeGreaterThan(100);
  });
});

describe("내 테마 파생 — 줄의 결과", () => {
  it("고친 줄이 없으면 첫 파티 표와 글자 · 신호가 같고, 새벽하늘의 바닥 그라데이션을 지킨다", () => {
    for (const mode of ["light", "dark"] as const) {
      const result = deriveUserThemeMode({ base: "dawnsky", signal: null, overrides: {} }, mode);
      expect(result.ok).toBe(true);
      const t = result.derived!.tokens;
      expect([t.color.ink, t.color.signal, t.canvas.join()]).toEqual([
        THEMES.dawnsky[mode].color.ink.toLowerCase(),
        THEMES.dawnsky[mode].color.signal.toLowerCase(),
        THEMES.dawnsky[mode].canvas.join().toLowerCase(),
      ]);
    }
  });

  it("상태색이 그 뜻의 색 범위 밖이면 기본값으로 바꾸지 않고 거절한다(위험에 파랑)", () => {
    const result = deriveUserThemeMode({ base: "dawnsky", signal: null, overrides: { light: { danger: "#2F5B8A" } } }, "light");
    expect([result.ok, result.rows.danger.status, result.rows.danger.reason]).toEqual([false, "rejected", "hue"]);
  });

  it("라이트 값에 어두운 면은 모드가 뒤집히므로 거절한다", () => {
    const result = deriveUserThemeMode({ base: "dawnsky", signal: null, overrides: { light: { surface: "#16171B" } } }, "light");
    expect([result.ok, result.rows.surface.reason]).toEqual([false, "mode"]);
  });

  it("대비가 모자란 보조 글자는 밝기만 옮겨 쓰고 그 사실을 줄에 남긴다", () => {
    const result = deriveUserThemeMode({ base: "dawnsky", signal: null, overrides: { dark: { "ink-muted": "#5E6B85" } } }, "dark");
    expect(result.ok).toBe(true);
    expect(result.rows["ink-muted"].status).toBe("adjusted");
    expect(result.rows["ink-muted"].input).toBe("#5E6B85");
    expect(contrast(result.rows["ink-muted"].used!, result.derived!.tokens.color.surface)).toBeGreaterThanOrEqual(4.5);
  });

  it("고른 강조색이 서지 못하면 신호 문장으로 거절한다(기본 신호로 말없이 바꾸지 않는다)", () => {
    const danger = THEMES.dawnsky.light.color.danger;
    const result = deriveUserThemeMode({ base: "dawnsky", signal: { custom: danger }, overrides: {} }, "light");
    expect([result.ok, result.rows.signal.status, result.rows.signal.reason]).toEqual([false, "rejected", "near-danger"]);
  });

  it("사이드바 색을 깔면 띠 위 글자 두 단이 4.5를 넘는다(밝은 띠는 어두운 글자)", () => {
    for (const band of ["#1C2440", "#F7C7A3"]) {
      const result = deriveUserThemeMode({ base: "dawnsky", signal: null, overrides: { light: { band } } }, "light");
      expect(result.ok).toBe(true);
      const b = result.derived!.tokens.band!;
      expect(contrast(b["on-band"], b.band)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(b["on-band-muted"], b.band)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("띠 위 보조 글자는 가리킨 줄 · 눌린 줄의 면에서도 4.5를 넘는다(밝은 띠 위 어두운 글자)", () => {
    const result = deriveUserThemeMode(
      { base: "catalog:github", signal: { custom: "#C3C01F" }, overrides: { light: { band: "#87CFD5" } } },
      "light"
    );
    expect(result.ok).toBe(true);
    const b = result.derived!.tokens.band!;
    const faces = [b.band, blend(b["on-band"], b.band, 0.1), blend(b["on-band"], b.band, 0.16)];
    expect(Math.min(...faces.map((face) => contrast(b["on-band-muted"], face)))).toBeGreaterThanOrEqual(4.5);
    expect(Math.min(...faces.map((face) => contrast(b["on-band"], face)))).toBeGreaterThanOrEqual(4.5);
  });

  it("한 모드에만 띠를 깔면 두 모드 공통 변수에는 띠가 없고 그 모드 몫으로만 나온다", () => {
    const theme: UserTheme = { id: "mine-1", name: "밤바다", base: "dawnsky", signal: null, overrides: { dark: { band: "#141B2B" } } };
    const out = userThemeVars(theme)!;
    expect(out.vars["--band"]).toBeUndefined();
    expect(Object.keys(out.bandByMode)).toEqual(["dark"]);
    expect(out.vars["--ink"]).toMatch(/^light-dark\(/);
  });

  it("첫 파티 위의 띠: 강조색이 띠 위 3:1을 못 넘으면 거절한다", () => {
    expect(firstPartyBand(THEMES.noeul.light, "light", "#1C2440").ok).toBe(true);
    const tokens = THEMES.dawnsky.light;
    // 신호(#C2410C)보다 조금 어두운 갈색 띠: 글자는 서지만 신호가 띠 위 3:1 아래다.
    expect(firstPartyBand(tokens, "light", "#4A3420")).toEqual({ ok: false, reason: "band" });
  });
});

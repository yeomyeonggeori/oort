import { describe, expect, it } from "vitest";
import { contrast } from "./color";
import { resolveBandProminent, type BandProminentSource } from "./prominent";
import { SIGNAL_PRESET_IDS, resolvePreset } from "./signal";
import { MODES, NON_TEXT_MIN_CONTRAST, TEXT_MIN_CONTRAST, THEMES } from "./themes";
import { deriveUserThemeMode, firstPartyBand, userThemeVars } from "./userThemeDerive";
import type { UserTheme } from "./userTheme";

function assertInvariants(source: BandProminentSource, label: string) {
  const fill = resolveBandProminent(source);
  expect(
    contrast(fill.bg, source.color.surface),
    `${label}: on(${fill.bg}) vs off(${source.color.surface})`
  ).toBeGreaterThanOrEqual(NON_TEXT_MIN_CONTRAST);
  expect(
    contrast(fill.bg, source.band.band),
    `${label}: on(${fill.bg}) vs band(${source.band.band})`
  ).toBeGreaterThanOrEqual(NON_TEXT_MIN_CONTRAST);
  expect(
    contrast(fill.fg, fill.bg),
    `${label}: fg(${fill.fg}) on bg(${fill.bg})`
  ).toBeGreaterThanOrEqual(TEXT_MIN_CONTRAST);
  return fill;
}

describe("띠 위 선택한 항목 강조 채움 유도 (resolveBandProminent)", () => {
  it("노을띠 밝게(기본 + 네 프리셋)는 강조색 짝을 고르고 세 불변을 모두 채운다", () => {
    const base = THEMES.noeul.light;
    const defaultFill = assertInvariants({ band: base.band!, color: base.color }, "noeul/light default");
    expect(defaultFill).toEqual({
      bg: base.color.signal.toLowerCase(),
      fg: base.color["on-signal"].toLowerCase(),
    });

    for (const preset of SIGNAL_PRESET_IDS) {
      const resolved = resolvePreset(preset, "noeul", "light");
      expect(resolved.ok, preset).toBe(true);
      if (!resolved.ok) continue;
      const fill = assertInvariants(
        { band: base.band!, color: { ...base.color, ...resolved.values } },
        `noeul/light ${preset}`
      );
      expect(fill).toEqual({
        bg: resolved.values.signal.toLowerCase(),
        fg: resolved.values["on-signal"].toLowerCase(),
      });
    }
  });

  it("노을띠 어둡게(기본 + 네 프리셋)는 기존 on-band / band 짝을 그대로 유지한다", () => {
    const base = THEMES.noeul.dark;
    const expected = { bg: base.band!["on-band"].toLowerCase(), fg: base.band!.band.toLowerCase() };
    expect(assertInvariants({ band: base.band!, color: base.color }, "noeul/dark default")).toEqual(expected);

    for (const preset of SIGNAL_PRESET_IDS) {
      const resolved = resolvePreset(preset, "noeul", "dark");
      expect(resolved.ok, preset).toBe(true);
      if (!resolved.ok) continue;
      expect(
        assertInvariants({ band: base.band!, color: { ...base.color, ...resolved.values } }, `noeul/dark ${preset}`)
      ).toEqual(expected);
    }
  });

  it("내 테마(어두운 띠 · 밝은 띠 · 끔 채움과 비슷한 강조색) 밝게 · 어둡게에서 모두 세 불변을 채운다", () => {
    const darkBand = "#141B2B";
    const lightBand = "#E8DFD0";

    for (const mode of MODES) {
      const res = deriveUserThemeMode(
        { base: "dawnsky", signal: null, overrides: { [mode]: { band: darkBand } } },
        mode
      );
      expect(res.ok, `darkBand/${mode}`).toBe(true);
      const t = res.derived!.tokens;
      const fill = assertInvariants({ band: t.band!, color: t.color }, `darkBand/${mode}`);
      if (mode === "light") {
        expect(fill).toEqual({ bg: t.color.signal.toLowerCase(), fg: t.color["on-signal"].toLowerCase() });
      } else {
        expect(fill).toEqual({ bg: t.band!["on-band"].toLowerCase(), fg: t.band!.band.toLowerCase() });
      }
    }

    const lightBandRes = deriveUserThemeMode(
      { base: "graphite", signal: null, overrides: { light: { band: lightBand } } },
      "light"
    );
    expect(lightBandRes.ok).toBe(true);
    const lbTokens = lightBandRes.derived!.tokens;
    expect(assertInvariants({ band: lbTokens.band!, color: lbTokens.color }, "graphite/light lightBand")).toEqual({
      bg: lbTokens.band!["on-band"].toLowerCase(),
      fg: lbTokens.band!.band.toLowerCase(),
    });

    // 강조색 입력이 끔 채움(--surface #FFFEFC)과 거의 같은 색이어도 세 불변을 지킨다.
    const nearSurface = deriveUserThemeMode(
      { base: "dawnsky", signal: { custom: "#F4F0E8" }, overrides: { light: { band: darkBand } } },
      "light"
    );
    expect(nearSurface.ok).toBe(true);
    assertInvariants(
      { band: nearSurface.derived!.tokens.band!, color: nearSurface.derived!.tokens.color },
      "near-surface-signal/light"
    );
  });

  it("on-band와 강조색이 둘 다 끔 채움과 비슷할 때는 primary 또는 명도 보정 후보로 세 불변을 채운다", () => {
    const base = THEMES.dawnsky.light;
    // 1) 중간 밝기 띠 + 끔 채움과 거의 같은 on-band · signal → primary(짙은 잉크)가 선다.
    const midBandSource: BandProminentSource = {
      band: { band: "#767B88", "on-band": "#F6F4EF" },
      color: { ...base.color, signal: "#F3F0EA", "on-signal": base.color.ink },
    };
    const midFill = assertInvariants(midBandSource, "fallback-primary");
    expect(midFill).toEqual({
      bg: base.color.primary.toLowerCase(),
      fg: base.color["on-primary"].toLowerCase(),
    });

    // 2) 어두운 띠 + 밝은 끔 채움 + 끔 채움과 같은 on-band · signal → direct 셋 다 실패해도 명도 보정으로 선다.
    const extremeSource: BandProminentSource = {
      band: { band: "#141B2B", "on-band": "#FFFEFC" },
      color: { ...base.color, signal: "#F6F4EF", "on-signal": base.color.ink },
    };
    assertInvariants(extremeSource, "fallback-lightness");
  });

  it("firstPartyBand와 userThemeVars가 --band-prominent · --on-band-prominent를 함께 낸다", () => {
    const fp = firstPartyBand(THEMES.dawnsky.light, "light", "#141B2B");
    expect(fp.ok).toBe(true);
    if (fp.ok) {
      expect(fp.vars["--band-prominent"]).toBe(THEMES.dawnsky.light.color.signal.toLowerCase());
      expect(fp.vars["--on-band-prominent"]).toBe(THEMES.dawnsky.light.color["on-signal"].toLowerCase());
    }

    const twoMode: UserTheme = {
      id: "band-both",
      name: "어두운 띠",
      base: "dawnsky",
      signal: null,
      overrides: { light: { band: "#141B2B" }, dark: { band: "#141B2B" } },
    };
    const out = userThemeVars(twoMode)!;
    expect(out.vars["--band-prominent"]).toMatch(/^light-dark\(/);
    expect(out.vars["--on-band-prominent"]).toMatch(/^light-dark\(/);

    const oneMode: UserTheme = {
      id: "band-one",
      name: "라이트 띠",
      base: "dawnsky",
      signal: null,
      overrides: { light: { band: "#141B2B" } },
    };
    const outOne = userThemeVars(oneMode)!;
    expect(outOne.vars["--band-prominent"]).toBeUndefined();
    expect(outOne.bandByMode.light?.["--band-prominent"]).toBeDefined();
    expect(outOne.bandByMode.light?.["--on-band-prominent"]).toBeDefined();
  });
});

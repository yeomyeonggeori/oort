import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { contrast } from "@momo/core/design/color";
import { resolveBandProminent } from "@momo/core/design/prominent";
import { SIGNAL_PRESET_IDS, resolvePreset } from "@momo/core/design/signal";
import { MODES, THEME_IDS, THEME_SOURCE, type Mode } from "@momo/core/design/themes";
import { deriveUserThemeMode } from "@momo/core/design/userThemeDerive";
import { compileTokensCss } from "./compileTokensTestKit";

// =============================================================================
// #6602 (AP-2b #4193 · 시안 8 C9 ② ③):
// 1. `prominent.css`와 `thread-layout.css`가 `tokens.css`에서 컴파일돼 실제 소비자 규칙을 낸다.
// 2. 강조를 켠 선택 줄 채움 위 글자 대비가 4.5:1 이상이다 — 기본 테마(새벽하늘 · 흑연 · 노을띠)와
//    내 테마(띠 없음 · 어두운 띠 · 밝은 띠) 각각의 밝게 · 어둡게, 띠 위 사이드바 포함.
// 3. 기본 상태(강조 끔 · 나란히)에는 두 CSS 조각의 어떤 규칙도 맞지 않아 이 PR 전과 같다.
// =============================================================================

const HERE = dirname(fileURLToPath(import.meta.url));
const PROMINENT_CSS = readFileSync(join(HERE, "prominent.css"), "utf8");
const THREAD_LAYOUT_CSS = readFileSync(join(HERE, "thread-layout.css"), "utf8");

const hexOf = (channels: readonly [number, number, number]) =>
  "#" + channels.map((c) => c.toString(16).padStart(2, "0")).join("").toUpperCase();

describe("prominent.css · thread-layout.css 컴파일 계약", () => {
  it("tokens.css 컴파일 결과에 선택한 항목 강조 규칙이 들어 있고, 끔 상태 규칙은 0개다", async () => {
    const css = await compileTokensCss([
      "sidebar-drawer",
      "settings-nav",
      "sidebar-row",
      "sidebar-row-selected",
      "rail-item",
      "rail-item-selected",
      "band-surface",
      "text-ink",
      "text-ink-muted",
      "text-agent",
      "focus-visible:focus-ring",
    ]);
    expect(css).toMatch(/:root\[data-prominent-active\]\s+:is\(\.sidebar-row-selected,\s*\.rail-item-selected\)/);
    expect(css).toMatch(/:root\[data-prominent-active\]\s+\.sidebar-drawer\s+:is\(\.sidebar-row-selected,\s*\.rail-item-selected\)/);
    expect(css).toMatch(/:root\[data-prominent-active\]\s+\.settings-nav\s+\.sidebar-row-selected/);
    expect(css).toMatch(/--prominent-bg:\s*var\(--band-prominent,\s*var\(--on-band,\s*var\(--primary-base\)\)\)/);
    expect(css).toMatch(/--prominent-fg:\s*var\(--on-band-prominent,\s*var\(--band,\s*var\(--on-primary-base\)\)\)/);
    expect(css).toMatch(/--focus-ring-ink:\s*var\(--prominent-fg\)/);
    expect(css).toMatch(/--focus-ring-offset:\s*-4px/);
    // 모든 선언 블록이 `:root[data-prominent-active]` 아래에만 있어, 꺼짐 상태에서는 한 줄도 매칭되지 않는다.
    const stripped = PROMINENT_CSS.replace(/\/\*[\s\S]*?\*\//g, "").replace(/@media[^{]+\{/g, "");
    const selectors = [...stripped.matchAll(/([^{}]+)\{/g)].map((m) => m[1].trim()).filter(Boolean);
    expect(selectors.length).toBeGreaterThanOrEqual(4);
    for (const sel of selectors) {
      expect(sel, sel).toContain(":root[data-prominent-active]");
    }
  });

  it("tokens.css 컴파일 결과에 스레드 배치 focus 겹침 규칙이 들어 있고, split 규칙은 0개다", async () => {
    const css = await compileTokensCss([
      "thread-pane",
      "work-pane",
      "work-panel-pane",
      "pane-wide-toggle",
      "chat-region",
      "route-region",
    ]);
    expect(css).toMatch(/:root\[data-thread-layout=(?:"focus"|focus)\]\s+:is\(\.thread-pane,\s*\.work-pane,\s*\.work-panel-pane\)/);
    expect(css).toMatch(/:root\[data-thread-layout=(?:"focus"|focus)\]\s+\.pane-wide-toggle/);
    // 모든 규칙이 `data-thread-layout="focus"`에만 걸려, `split`에서는 이 PR 전과 차이가 0이다.
    const selectors = [...THREAD_LAYOUT_CSS.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}@]+)\{/g)].map((m) => m[1].trim());
    expect(selectors.length).toBeGreaterThanOrEqual(2);
    for (const sel of selectors) {
      expect(sel, sel).toContain(':root[data-thread-layout="focus"]');
    }
    expect(THREAD_LAYOUT_CSS).not.toMatch(/data-thread-layout="split"/);
  });
});

describe("선택한 항목 강조 대비 불변(켬/끔 >= 3 · 켬/바탕 >= 3 · 글자 >= 4.5) — 기본 테마 · 내 테마 × 밝게 · 어둡게", () => {
  it("기본 테마(새벽하늘 · 흑연 · 노을띠 + 프리셋) 밝게 · 어둡게에서 세 불변을 모두 채운다", () => {
    for (const themeId of THEME_IDS) {
      for (const mode of MODES) {
        const src = THEME_SOURCE[themeId][mode];
        // 띠가 없는 자리: `--primary-base` 채움 + `--on-primary-base` 글자.
        expect(contrast(src.color.primary, src.color.surface), `${themeId}/${mode} non-band on/off`).toBeGreaterThanOrEqual(3);
        for (const backdrop of [src.color.sheet, ...src.canvas]) {
          expect(contrast(src.color.primary, backdrop), `${themeId}/${mode} non-band on/backdrop`).toBeGreaterThanOrEqual(3);
        }
        expect(contrast(src.color["on-primary"], src.color.primary), `${themeId}/${mode} non-band fg`).toBeGreaterThanOrEqual(4.5);

        // 띠 위 사이드바: 코어 유도(`--band-prominent` · `--on-band-prominent`)가 세 불변을 모두 채운다.
        if (src.band !== null) {
          const fill = resolveBandProminent({ band: src.band, color: src.color });
          expect(contrast(fill.bg, src.color.surface), `${themeId}/${mode} band on/off`).toBeGreaterThanOrEqual(3);
          expect(contrast(fill.bg, src.band.band), `${themeId}/${mode} band on/backdrop`).toBeGreaterThanOrEqual(3);
          expect(contrast(fill.fg, fill.bg), `${themeId}/${mode} band fg`).toBeGreaterThanOrEqual(4.5);

          for (const preset of SIGNAL_PRESET_IDS) {
            const resolved = resolvePreset(preset, themeId, mode);
            expect(resolved.ok, `${themeId}/${mode} ${preset}`).toBe(true);
            if (!resolved.ok) continue;
            const pFill = resolveBandProminent({ band: src.band, color: { ...src.color, ...resolved.values } });
            expect(contrast(pFill.bg, src.color.surface), `${themeId}/${mode}/${preset} band on/off`).toBeGreaterThanOrEqual(3);
            expect(contrast(pFill.bg, src.band.band), `${themeId}/${mode}/${preset} band on/backdrop`).toBeGreaterThanOrEqual(3);
            expect(contrast(pFill.fg, pFill.bg), `${themeId}/${mode}/${preset} band fg`).toBeGreaterThanOrEqual(4.5);
          }
        }
      }
    }
  });

  it("내 테마(띠 없음 · 어두운 띠 · 밝은 띠 · 끔 채움과 비슷한 강조색) 밝게 · 어둡게에서 세 불변을 모두 채운다", () => {
    const darkBand = hexOf([0x14, 0x1b, 0x2b]);
    const lightBand = hexOf([0xe8, 0xdf, 0xd0]);
    const nearSurfaceSignal = hexOf([0xf4, 0xf0, 0xe8]);
    const cases: ReadonlyArray<{
      label: string;
      input: Parameters<typeof deriveUserThemeMode>[0];
      mode: Mode;
      expectBand: boolean;
    }> = [
      { label: "내 테마(띠 없음) 라이트", input: { base: "dawnsky", signal: null, overrides: { light: { surface: hexOf([0xfb, 0xfc, 0xfd]) } } }, mode: "light", expectBand: false },
      { label: "내 테마(띠 없음) 다크", input: { base: "dawnsky", signal: null, overrides: { dark: { surface: hexOf([0x1d, 0x21, 0x2a]) } } }, mode: "dark", expectBand: false },
      { label: "내 테마(어두운 띠) 라이트", input: { base: "dawnsky", signal: null, overrides: { light: { band: darkBand } } }, mode: "light", expectBand: true },
      { label: "내 테마(어두운 띠) 다크", input: { base: "dawnsky", signal: null, overrides: { dark: { band: darkBand } } }, mode: "dark", expectBand: true },
      { label: "내 테마(밝은 띠) 라이트", input: { base: "graphite", signal: null, overrides: { light: { band: lightBand } } }, mode: "light", expectBand: true },
      { label: "내 테마(짙은 남색 띠) 다크", input: { base: "graphite", signal: null, overrides: { dark: { band: hexOf([0x18, 0x22, 0x36]) } } }, mode: "dark", expectBand: true },
      { label: "내 테마(노을띠 바탕) 라이트", input: { base: "noeul", signal: null, overrides: { light: { ink: hexOf([0x22, 0x1e, 0x19]) } } }, mode: "light", expectBand: true },
      { label: "내 테마(노을띠 바탕) 다크", input: { base: "noeul", signal: null, overrides: { dark: { ink: hexOf([0xf2, 0xee, 0xe7]) } } }, mode: "dark", expectBand: true },
      { label: "내 테마(어두운 띠 + 끔 채움과 비슷한 강조색) 라이트", input: { base: "dawnsky", signal: { custom: nearSurfaceSignal }, overrides: { light: { band: darkBand } } }, mode: "light", expectBand: true },
      { label: "내 테마(어두운 띠 + 끔 채움과 비슷한 강조색) 다크", input: { base: "dawnsky", signal: { custom: nearSurfaceSignal }, overrides: { dark: { band: darkBand } } }, mode: "dark", expectBand: true },
    ];

    for (const c of cases) {
      const result = deriveUserThemeMode(c.input, c.mode);
      expect(result.derived, c.label).not.toBeNull();
      const tokens = result.derived!.tokens;
      expect(contrast(tokens.color.primary, tokens.color.surface), `${c.label} plain on/off`).toBeGreaterThanOrEqual(3);
      expect(contrast(tokens.color["on-primary"], tokens.color.primary), `${c.label} plain fg & inner ring`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(tokens.color.signal, tokens.color.surface), `${c.label} off ring vs fill`).toBeGreaterThanOrEqual(3);

      if (c.expectBand) {
        expect(tokens.band, `${c.label} band`).not.toBeNull();
        const band = tokens.band!;
        const fill = resolveBandProminent({ band, color: tokens.color });
        expect(contrast(fill.bg, tokens.color.surface), `${c.label} band on/off`).toBeGreaterThanOrEqual(3);
        expect(contrast(fill.bg, band.band), `${c.label} band on/backdrop & outer rim`).toBeGreaterThanOrEqual(3);
        expect(contrast(fill.fg, fill.bg), `${c.label} band fg & inner ring`).toBeGreaterThanOrEqual(4.5);
        expect(contrast(tokens.color.signal, band.band), `${c.label} off ring vs band`).toBeGreaterThanOrEqual(3);
      }
    }
  });
});

import { describe, expect, it } from "vitest";
import { DEFAULT_APPEARANCE, changeAppearance, type WebAppearance } from "./appearance";
import {
  THEME_FILE_MAX_BYTES,
  exportPhoneThemeFile,
  exportWebThemeFile,
  planPhoneThemeFile,
  planThemeFileApply,
  themeFileOverrideCount,
  readThemeFile,
  themeFileBytes,
  themeFileNameFor,
  type ThemeFileLook,
} from "./themeFile";
import { judgeThemeFileColors } from "./themeFileColors";
import type { UserTheme } from "./userTheme";
import { userThemeVars } from "./userThemeDerive";

// 가상 인물 · 가상 세팅 이름만 쓴다.
const mine: UserTheme = {
  id: "mine-3",
  name: "바다 안개",
  base: "dawnsky",
  signal: { custom: "#2F6FDB" },
  overrides: { light: { surface: "#FBFCFD", "ink-muted": "#5B6670" }, dark: { canvas: "#0E1418" } },
  marks: { signal: { source: "self", changedAtMs: 1 } },
};

const look = (patch: Partial<WebAppearance> = {}): WebAppearance => ({ ...DEFAULT_APPEARANCE, marks: {}, ...patch });

function exported(appearance: WebAppearance, theme: UserTheme | null = null, name = "바다 안개"): string {
  const out = exportWebThemeFile(appearance, theme, name);
  if (!out.ok) throw new Error(out.reason);
  return out.text;
}

function read(text: string): { look: ThemeFileLook; dropped: string[] } {
  const out = readThemeFile(text);
  if (!out.ok) throw new Error(`${out.step}:${out.key ?? ""}`);
  return out;
}

const minimal = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ format: "oort-theme", version: 1, id: "look", name: "노을 산책", extends: "oort:dawnsky", ...extra });

describe("세팅 파일 왕복 (C10-26 코어 칸)", () => {
  it("기본값과 내 테마의 고친 값을 함께 내보내 새 기기에서 읽으면 파생 결과와 나머지 칸이 같다", () => {
    const source = look({
      theme: "user:mine-3",
      scheme: "dark",
      signal: { custom: "#2F6FDB" },
      overrides: { dark: { band: "#141B2B" } },
      wallpaper: { kind: "preset", id: "bam", behindConversation: true },
      density: "spacious",
      fontSans: "Pretendard",
    });
    const text = exported(source, mine);
    const { look: file, dropped } = read(text);
    expect(dropped).toEqual([]);
    const plan = planThemeFileApply(file, look());
    // 받는 기기: 새 내 테마를 저장해 고르고, 나머지 칸을 얹는다.
    const imported: UserTheme = { id: "mine-new", ...plan.theme };
    const after = changeAppearance(look(), { theme: "user:mine-new", ...plan.patch }, "self", 2);
    // 보내는 쪽에서 실제로 서던 모양(적용기의 차례: 고른 강조색 + 내 테마 + 지금 모양의 띠).
    const shown: UserTheme = { ...mine, signal: source.signal, overrides: { ...mine.overrides, dark: { ...mine.overrides.dark, band: "#141B2B" } } };
    expect(userThemeVars(imported)).toEqual(userThemeVars(shown));
    expect({ scheme: after.scheme, wallpaper: after.wallpaper, density: after.density, fontSize: after.fontSize, fontSans: after.fontSans, overrides: after.overrides }).toEqual({
      scheme: "dark",
      wallpaper: { kind: "preset", id: "bam", behindConversation: true },
      density: "spacious",
      fontSize: undefined,
      fontSans: "Pretendard",
      overrides: undefined,
    });
  });

  it("저장한 목록 · 표식 · user: 참조 · 유리는 출력에 없다", () => {
    const text = exported(look({ theme: "user:mine-3", glass: { on: true, opacity: 60 } }), mine);
    expect(["themes", "marks", "user:", "mine-3\"", "glass", "changedAtMs"].filter((needle) => text.includes(needle))).toEqual([]);
  });
});

describe("사진 · 움직이는 배경", () => {
  it("사진을 쓰던 기기의 파일은 배경 열쇠가 없고, 내보내기가 그 사실을 알린다", () => {
    const out = exportWebThemeFile(look({ wallpaper: { kind: "image", width: 2560, height: 1600, rev: 4 } }), null, "솔숲 아침");
    expect(out.ok && out.omittedBackground).toBe(true);
    expect(out.ok && Object.hasOwn(JSON.parse(out.text), "wallpaper")).toBe(false);
  });

  it("사진을 쓰는 받는 기기의 배경은 파일의 배경 값으로 바뀌지 않는다", () => {
    const photo = { kind: "image" as const, rev: 2 };
    const plan = planThemeFileApply(read(minimal({ wallpaper: { kind: "none" } })).look, look({ wallpaper: photo }));
    expect(plan.keptPhoto).toBe(true);
    expect(Object.hasOwn(plan.patch, "wallpaper")).toBe(false);
  });

  it("사진 갈래 · 주소가 든 배경 값은 파일 전체를 거절한다", () => {
    for (const wallpaper of [
      { kind: "image", dataUrl: "data:image/jpeg;base64,AAAA" },
      { kind: "image" },
      { kind: "preset", id: "bam", url: "https://example.invalid/a.png" },
      { kind: "solid", id: "url(x)" },
    ]) {
      expect(readThemeFile(minimal({ wallpaper }))).toEqual({ ok: false, step: "value", key: "wallpaper" });
    }
  });
});

describe("없는 칸 · 모르는 칸 · 틀린 값을 가른다", () => {
  it("옛 파일 · 폰 파일의 빠진 칸은 받는 기기의 값을 건드리지 않는다(맥에서 네 칸 밖 변화 0)", () => {
    const phone = exportPhoneThemeFile({ scheme: "light", theme: "catalog:nord", signal: { preset: "hongyeom" }, background: { kind: "solid", id: "sage" } }, "노을 산책");
    if (!phone.ok) throw new Error(phone.reason);
    expect(JSON.parse(phone.text).wallpaper).toEqual({ kind: "solid", id: "sage" });
    const receiver = look({ wallpaper: { kind: "preset", id: "bam", behindConversation: true }, density: "compact", fontSize: "larger", fontMono: "D2Coding", overrides: { light: { band: "#E8E1D4" } } });
    const plan = planThemeFileApply(read(phone.text).look, receiver);
    const after = changeAppearance(receiver, { theme: "user:mine-new", ...plan.patch }, "self", 2);
    expect(after.wallpaper).toEqual({ kind: "solid", id: "sage", behindConversation: true });
    const explicit = read(minimal({ wallpaper: { kind: "solid", id: "sage", behindConversation: false } })).look;
    expect(planThemeFileApply(explicit, receiver).patch.wallpaper).toEqual({ kind: "solid", id: "sage" });
    expect(Object.keys(plan.patch).sort()).toEqual(["scheme", "signal", "wallpaper"]);
    expect({ density: after.density, fontSize: after.fontSize, fontMono: after.fontMono, overrides: after.overrides }).toEqual({
      density: "compact",
      fontSize: "larger",
      fontMono: "D2Coding",
      overrides: { light: { band: "#E8E1D4" } },
    });
  });

  it("띠가 명시된 모드만 바꾸고 모르는 색과 다른 역할은 기기의 띠를 지킨다", () => {
    const bands = { light: { band: "#E8E1D4" }, dark: { band: "#141B2B" } };
    const receiver = look({ overrides: bands });
    for (const overrides of [{ dark: { glow: "future" } }, { dark: { ink: "#FFFFFF" } }, { light: { band: "#EEEEDD" } }]) {
      const { theme, patch } = planThemeFileApply(read(minimal({ overrides })).look, receiver);
      const after = changeAppearance(receiver, patch, "self", 2);
      for (const mode of ["light", "dark"] as const) {
        const band = after.overrides?.[mode]?.band ?? theme.overrides[mode]?.band;
        expect(band).toBe(mode === "light" && overrides.light ? overrides.light.band : bands[mode].band);
      }
    }
  });

  it("주소와 경로가 든 이름은 내보낼 수 없고 가져오면 기본 이름으로 조정한다", () => {
    for (const name of ["https://example.invalid", "WWW.example.invalid", "/Users/guest/밤", "C:\\Users\\guest", "~/밤", "~", "~guest", "$HOME", "%USERPROFILE%"]) {
      expect(exportWebThemeFile(look(), null, name)).toEqual({ ok: false, reason: "name" });
      expect(themeFileNameFor(name)).toBe("look.oort-theme.json");
      expect(readThemeFile(minimal({ name }))).toMatchObject({ ok: true, nameAdjusted: true, look: { name: "look" } });
    }
  });

  it("보통 이름은 빗금 · 물결 · 점이 있어도 그대로 실린다(주소 · 경로의 꼴만 막는다)", () => {
    for (const name of ["2026/봄", "11/30", "봄 ~ 여름", "봄~여름", "awww.cute", "밤/바다", "밤\\바다", "회사.테마"]) {
      const out = exportWebThemeFile(look(), null, name);
      expect(out).toMatchObject({ ok: true });
      const back = readThemeFile(minimal({ name }));
      expect(back).toMatchObject({ ok: true, look: { name } });
      expect(back.ok && back.nameAdjusted).toBeFalsy();
    }
  });

  it("띠만 든 파일은 내 테마를 만들지 않고, 띠를 그 모드의 지금 모양에 얹는다(다른 모드는 그대로)", () => {
    const receiver = look({ overrides: { dark: { band: "#141B2B" } } });
    const { theme, patch } = planThemeFileApply(read(minimal({ overrides: { light: { band: "#EEEEDD" } } })).look, receiver);
    expect(themeFileOverrideCount(theme.overrides)).toBe(0);
    expect(patch.overrides).toEqual({ light: { band: "#EEEEDD" }, dark: { band: "#141B2B" } });
    const mixed = planThemeFileApply(read(minimal({ overrides: { light: { band: "#EEEEDD", ink: "#111111" } } })).look, receiver);
    expect(themeFileOverrideCount(mixed.theme.overrides)).toBe(2);
    expect(mixed.patch.overrides).toBeUndefined();
  });

  it("바탕과 함께 든 씨앗과 40자 이하의 만든 이·사용 조건을 받는다", () => {
    expect(read(minimal({ seed: { dark: { bg: "#101418", fg: "#FFFFFF", extra: 1 } }, author: "별".repeat(40), license: "MIT" })).dropped).toEqual(["seed.dark.extra"]);
  });

  it("모르는 열쇠는 이름을 남기고 버리고, 아는 칸은 읽는다", () => {
    const out = read(minimal({ bubbleTail: true, soundSet: "pop", text: { density: "compact", lineGap: 3 }, overrides: { dusk: {}, dark: { glow: "#FFFFFF" } } }));
    expect(out.dropped).toEqual(["bubbleTail", "soundSet", "text.lineGap", "overrides.dusk", "overrides.dark.glow"]);
    expect(out.look.text).toEqual({ density: "compact" });
  });

  it("다음 판의 부품 모양 열쇠(`parts.avatar` · `parts.dialog`)는 적용되는 값이 없고 버린 열쇠 목록에 두 이름이 남는다 (#7705)", () => {
    const out = read(minimal({ parts: { avatar: "large", dialog: "sheet" } }));
    expect(out.dropped).toEqual(["parts.avatar", "parts.dialog"]);
    expect(out.look).toEqual({ id: "look", name: "노을 산책", base: "dawnsky" });
    const plan = planThemeFileApply(out.look, look());
    expect(plan.patch).toEqual({});
    expect(themeFileOverrideCount(plan.theme.overrides)).toBe(0);
  });

  it.each([
    ["강조색에 CSS", { signal: { custom: "url(x)" } }, "signal"],
    ["강조색 열쇠 둘", { signal: { preset: "ember", custom: "#112233" } }, "signal"],
    ["고친 색이 #RRGGBB 아님", { overrides: { dark: { ink: "red" } } }, "overrides.dark.ink"],
    ["글꼴 이름에 CSS 글자", { text: { fontSans: "x;}body{" } }, "text.fontSans"],
    ["닫힌 값 밖 밀도", { text: { density: "huge" } }, "text.density"],
    ["이 빌드에 없는 바탕", { extends: "catalog:no-such-theme" }, "extends"],
    ["씨앗 모드 없이", { seed: {} }, "seed"],
    ["씨앗 모드의 값 형식", { seed: { light: [] } }, "seed.light"],
    ["씨앗의 잘못된 색", { seed: { dark: { bg: "red", fg: "#FFFFFF" } } }, "seed.dark.bg"],
    ["씨앗의 필수 글자색", { seed: { dark: { bg: "#101418" } } }, "seed.dark.fg"],
    ["만든 이 길이", { author: "별".repeat(41) }, "author"],
    ["사용 조건 자료형", { license: 7 }, "license"],
    ["씨앗만 든 파일", { extends: undefined, seed: { dark: { bg: "#000000" } } }, "seed"],
    ["이름에 글 방향 바꾸는 글자", { name: "밤\u202e바다" }, "name"],
  ])("%s → 파일 전체 거절", (_label, extra, key) => {
    expect(readThemeFile(minimal(extra as Record<string, unknown>))).toEqual({ ok: false, step: "value", key });
  });

  it("`__proto__` 열쇠는 값이 되지 않고 버려진다", () => {
    const out = read(minimal().replace(/}$/, ',"__proto__":{"polluted":1}}'));
    expect(out.dropped).toEqual(["__proto__"]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("상한: 크기 · 깊이 · 열쇠 수 · 형식", () => {
  const padded = (bytes: number) => {
    const base = minimal();
    return base.slice(0, -1) + " ".repeat(bytes - themeFileBytes(base)) + "}";
  };

  it("8,192바이트는 받고 8,193바이트는 풀기 전에 거절한다", () => {
    expect(themeFileBytes(padded(THEME_FILE_MAX_BYTES))).toBe(8192);
    expect(readThemeFile(padded(THEME_FILE_MAX_BYTES)).ok).toBe(true);
    expect(readThemeFile(padded(THEME_FILE_MAX_BYTES + 1))).toEqual({ ok: false, step: "size" });
  });

  it("크기는 글자 수가 아니라 UTF-8 바이트로 잰다", () => {
    const text = minimal({ license: "가".repeat(2700) });
    expect(text.length).toBeLessThan(THEME_FILE_MAX_BYTES);
    expect(readThemeFile(text)).toEqual({ ok: false, step: "size" });
  });

  it("깊이 9 · 열쇠 65 · 다른 형식은 거절한다", () => {
    let deep: unknown = 1;
    for (let i = 0; i < 8; i++) deep = { a: deep };
    expect(readThemeFile(minimal({ extra: deep }))).toEqual({ ok: false, step: "depth" });
    const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${i}`, i]));
    expect(readThemeFile(minimal(many))).toEqual({ ok: false, step: "keys" });
    expect(readThemeFile(minimal({ version: 2 }))).toEqual({ ok: false, step: "format" });
    expect(readThemeFile("{not json")).toEqual({ ok: false, step: "json" });
  });
});

describe("폰이 입는 길 (C10-21 셋째 줄)", () => {
  it("고친 색이 한 칸이라도 있으면 보기만, 없으면 아는 넷만 입고 나머지 칸 이름을 돌려준다", () => {
    expect(planPhoneThemeFile(read(minimal({ overrides: { light: { band: "#E8E1D4" } } })).look)).toEqual({ kind: "view-only" });
    const plan = planPhoneThemeFile(read(exported(look({ scheme: "light", density: "spacious", wallpaper: { kind: "solid", id: "sage" } }))).look);
    expect(plan).toEqual({
      kind: "apply",
      patch: { theme: "dawnsky", scheme: "light", signal: null, background: { kind: "solid", id: "sage" } },
      skipped: ["fontSize", "density", "fontSans", "fontMono"],
    });
  });
});

describe("색 판정", () => {
  it("대비가 모자란 색은 줄마다 넣은 색 → 쓴 색을 돌려주고, 못 맞추는 강조색은 거절한다", () => {
    const adjusted = judgeThemeFileColors({ base: "dawnsky", signal: null, overrides: { light: { "ink-muted": "#C8CDD2" } } });
    expect(adjusted.ok && adjusted.adjusted.map(({ mode, role, input }) => [mode, role, input])).toEqual([["light", "ink-muted", "#C8CDD2"]]);
    const refused = judgeThemeFileColors({ base: "dawnsky", signal: { custom: "#BE2C4F" }, overrides: {} });
    expect(refused.ok ? null : refused.reason).toBe("signal");
  });
});

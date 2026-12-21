import { describe, expect, it } from "vitest";
import {
  USER_THEME_MAX,
  markUserThemeChanges,
  nextUserThemeId,
  normalizeUserTheme,
  normalizeUserThemeName,
  parseUserThemes,
  removeUserTheme,
  saveUserTheme,
  serializeUserThemes,
  type UserTheme,
} from "./userTheme";

const theme = (n: number): UserTheme => ({ id: `mine-${n}`, name: `테마 ${n}`, base: "dawnsky", signal: null, overrides: { dark: { band: "#141B2B" } } });

describe("내 테마 기록", () => {
  it("20개까지 저장하고 21번째는 거절한다(고치기는 자리를 바꾼다)", () => {
    let list: UserTheme[] = [];
    for (let n = 1; n <= USER_THEME_MAX; n++) {
      const result = saveUserTheme(list, theme(n));
      if (!result.ok) throw new Error(result.reason);
      list = result.list;
    }
    expect(saveUserTheme(list, theme(21))).toEqual({ ok: false, reason: "full" });
    const renamed = saveUserTheme(list, { ...theme(3), name: "회의용 진하게" });
    expect(renamed.ok && renamed.list.length).toBe(USER_THEME_MAX);
  });

  it("지우면 저장 글에 그 테마의 값이 하나도 남지 않는다", () => {
    const list = [theme(1), { ...theme(2), name: "밤바다", overrides: { light: { surface: "#FFFDF8" } } }];
    const written = serializeUserThemes(removeUserTheme(list, "mine-2"));
    expect(["mine-2", "밤바다", "#FFFDF8"].filter((value) => written.includes(value))).toEqual([]);
    expect(parseUserThemes(written).map((item) => item.id)).toEqual(["mine-1"]);
  });

  it("바깥 값은 닫힌 모양만 남긴다: 모르는 열쇠 · 색 아닌 글 · 내 테마 바탕 · 제어 문자", () => {
    const read = normalizeUserTheme({
      id: "mine-1",
      name: "밤\u202e바다\u0007",
      base: "catalog:nord",
      signal: { custom: "url(x)" },
      overrides: { dark: { band: "#141b2b", ink: "red", primary: "#000000" }, sepia: { ink: "#111111" } },
      extra: "<style>",
    });
    expect(read).toEqual({ id: "mine-1", name: "밤바다", base: "catalog:nord", signal: null, overrides: { dark: { band: "#141B2B" } } });
    expect(normalizeUserTheme({ ...theme(1), base: "user:mine-2" })).toBeNull();
  });

  it("카탈로그에 없는 바탕은 읽지 않는다(문법만 맞는 id)", () => {
    expect(normalizeUserTheme({ ...theme(1), base: "catalog:removed-entry" })).toBeNull();
    expect(parseUserThemes(serializeUserThemes([theme(1), { ...theme(2), base: "catalog:removed-entry" as UserTheme["base"] }])).map((t) => t.id)).toEqual(["mine-1"]);
  });

  it("다시 저장하면 값이 달라진 항목의 표식만 바뀐다(이름만 바꾸면 하나도 안 바뀐다)", () => {
    const first = markUserThemeChanges(undefined, { ...theme(1), signal: { custom: "#2F5B8A" } }, "self", 1_000);
    expect(first.marks).toEqual({ signal: { source: "self", changedAtMs: 1_000 }, "dark.band": { source: "self", changedAtMs: 1_000 } });
    const edited = markUserThemeChanges(first, { ...first, overrides: { dark: { band: "#141B2B", ink: "#F1F1F3" } } }, "self", 2_000);
    expect(edited.marks).toEqual({
      signal: { source: "self", changedAtMs: 1_000 },
      "dark.band": { source: "self", changedAtMs: 1_000 },
      "dark.ink": { source: "self", changedAtMs: 2_000 },
    });
    expect(markUserThemeChanges(edited, { ...edited, name: "새 이름" }, "self", 3_000).marks).toEqual(edited.marks);
    // 표식은 저장 글을 오가도 남고, 값은 담지 않는다.
    const back = parseUserThemes(serializeUserThemes([edited]))[0];
    expect(back.marks).toEqual(edited.marks);
    expect(JSON.stringify(back.marks)).not.toContain("#");
  });

  it("새 id는 쓰이지 않은 가장 작은 번호다", () => {
    expect(nextUserThemeId([theme(1), theme(3)])).toBe("mine-2");
  });

  it("0x0000~0xFFFF 전수에서 옛 제어 문자 정규식과 빼는 글자 집합이 같다", () => {
    const legacyRanges: readonly (readonly [number, number])[] = [
      [0x0000, 0x001f],
      [0x007f, 0x009f],
      [0x200e, 0x200f],
      [0x202a, 0x202e],
      [0x2066, 0x2069],
    ];
    const expected = new Set<number>();
    for (const [start, end] of legacyRanges) {
      for (let code = start; code <= end; code++) expected.add(code);
    }

    const stripped: number[] = [];
    for (let code = 0x0000; code <= 0xffff; code++) {
      if (normalizeUserThemeName(`a${String.fromCharCode(code)}b`) === "ab") {
        stripped.push(code);
      }
    }

    expect(stripped).toEqual([...expected].sort((a, b) => a - b));
  });

  it("출처는 제어 문자를 뺀 닫힌 모양만 남기고, 첫 색 편집에서 edited: true로 바뀐다", () => {
    const received = markUserThemeChanges(
      undefined,
      {
        ...theme(1),
        origin: { kind: "received", from: "박도윤", receivedAtMs: 1_700_000_000_000 },
      },
      "theme-file",
      1_000
    );
    expect(received.origin).toEqual({ kind: "received", from: "박도윤", receivedAtMs: 1_700_000_000_000 });

    // 이름만 바꾼 저장은 색 변경이 없으므로 edited가 찍히지 않는다.
    const renamed = markUserThemeChanges(received, { ...received, name: "바다 안개" }, "self", 2_000);
    expect(renamed.origin).toEqual({ kind: "received", from: "박도윤", receivedAtMs: 1_700_000_000_000 });

    // 색을 고쳐 저장하면(편집기가 origin을 넘기지 않아도) prev.origin을 이어받아 edited: true가 된다.
    const edited = markUserThemeChanges(
      renamed,
      { id: renamed.id, name: renamed.name, base: renamed.base, signal: renamed.signal, overrides: { dark: { band: "#141B2B", ink: "#F1F1F3" } } },
      "self",
      3_000
    );
    expect(edited.origin).toEqual({ kind: "received", from: "박도윤", receivedAtMs: 1_700_000_000_000, edited: true });

    // 저장 글 왕복과 제어 문자/모르는 갈래 거름.
    const back = parseUserThemes(serializeUserThemes([edited]))[0];
    expect(back.origin).toEqual(edited.origin);

    const sanitized = normalizeUserTheme({
      ...theme(2),
      origin: { kind: "file", fileName: "노을\u202e산책.oort-theme.json", extra: "bad" },
    });
    expect(sanitized?.origin).toEqual({ kind: "file", fileName: "노을산책.oort-theme.json" });

    const invalidOrigin = normalizeUserTheme({
      ...theme(3),
      origin: { kind: "received", from: "박도윤", receivedAtMs: -1 },
    });
    expect(invalidOrigin?.origin).toBeUndefined();
  });
});

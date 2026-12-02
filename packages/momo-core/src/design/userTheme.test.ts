import { describe, expect, it } from "vitest";
import {
  USER_THEME_MAX,
  nextUserThemeId,
  normalizeUserTheme,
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

  it("새 id는 쓰이지 않은 가장 작은 번호다", () => {
    expect(nextUserThemeId([theme(1), theme(3)])).toBe("mine-2");
  });
});

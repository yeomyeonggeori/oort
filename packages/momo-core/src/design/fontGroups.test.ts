import { describe, expect, it } from "vitest";
import {
  FONT_GROUP_CANDIDATES,
  FONT_GROUP_EXTRA_FAMILIES,
  FONT_LANGUAGE_GROUPS,
  fontLanguageGroupForLocale,
  isLanguageFontFamily,
  languageFontCandidates,
  normalizeFontKey,
} from "./fontGroups";
import { parseFontName } from "./fontName";

describe("fontGroups (core)", () => {
  it("maps CJK locales to their language font group and Latin locales to null", () => {
    expect(fontLanguageGroupForLocale("ko-KR")).toBe("ko");
    expect(fontLanguageGroupForLocale("ko")).toBe("ko");
    expect(fontLanguageGroupForLocale("ja-JP")).toBe("ja");
    expect(fontLanguageGroupForLocale("ja")).toBe("ja");
    expect(fontLanguageGroupForLocale("zh-Hans")).toBe("zh-Hans");
    expect(fontLanguageGroupForLocale("zh-CN")).toBe("zh-Hans");
    expect(fontLanguageGroupForLocale("zh-SG")).toBe("zh-Hans");
    expect(fontLanguageGroupForLocale("zh-Hant")).toBe("zh-Hant");
    expect(fontLanguageGroupForLocale("zh-TW")).toBe("zh-Hant");
    expect(fontLanguageGroupForLocale("zh-HK")).toBe("zh-Hant");
    expect(fontLanguageGroupForLocale("zh-MO")).toBe("zh-Hant");

    expect(fontLanguageGroupForLocale("en-US")).toBeNull();
    expect(fontLanguageGroupForLocale("es-419")).toBeNull();
    expect(fontLanguageGroupForLocale("fr-FR")).toBeNull();
    expect(fontLanguageGroupForLocale("en-XA")).toBeNull();
    expect(fontLanguageGroupForLocale(undefined)).toBeNull();
    expect(fontLanguageGroupForLocale("")).toBeNull();
  });

  it("keeps every closed candidate and extra family valid under parseFontName with no intra-list duplicates", () => {
    for (const group of FONT_LANGUAGE_GROUPS) {
      for (const kind of ["sans", "mono"] as const) {
        const candidates = languageFontCandidates(group, kind);
        const extras = FONT_GROUP_EXTRA_FAMILIES[group][kind];
        expect(candidates.length, `${group}:${kind}`).toBeGreaterThan(0);

        const seen = new Set<string>();
        for (const name of [...candidates, ...extras]) {
          expect(parseFontName(name), `${group}:${kind}:${name}`).toEqual({ ok: true, name });
          const key = normalizeFontKey(name);
          expect(seen.has(key), `duplicate ${group}:${kind}:${name}`).toBe(false);
          seen.add(key);
        }
      }
    }
  });

  it("classifies built-in macOS families into their own language group only", () => {
    expect(isLanguageFontFamily("Apple SD Gothic Neo", "ko", "sans")).toBe(true);
    expect(isLanguageFontFamily("Apple SD Gothic Neo", "ja", "sans")).toBe(false);

    expect(isLanguageFontFamily("Hiragino Sans", "ja", "sans")).toBe(true);
    expect(isLanguageFontFamily("ヒラギノ角ゴシック", "ja", "sans")).toBe(true);
    expect(isLanguageFontFamily("Hiragino Sans", "zh-Hans", "sans")).toBe(false);

    expect(isLanguageFontFamily("PingFang SC", "zh-Hans", "sans")).toBe(true);
    expect(isLanguageFontFamily("Hiragino Sans GB", "zh-Hans", "sans")).toBe(true);
    expect(isLanguageFontFamily("PingFang SC", "zh-Hant", "sans")).toBe(false);

    expect(isLanguageFontFamily("PingFang TC", "zh-Hant", "sans")).toBe(true);
    expect(isLanguageFontFamily("BiauKaiTC", "zh-Hant", "sans")).toBe(true);
    expect(isLanguageFontFamily("PingFang TC", "zh-Hans", "sans")).toBe(false);

    expect(FONT_GROUP_CANDIDATES.ko.sans).toContain("Apple SD Gothic Neo");
    expect(FONT_GROUP_CANDIDATES.ja.sans).toContain("Hiragino Sans");
    expect(FONT_GROUP_CANDIDATES["zh-Hans"].sans).toContain("PingFang SC");
    expect(FONT_GROUP_CANDIDATES["zh-Hant"].sans).toContain("PingFang TC");
  });
});

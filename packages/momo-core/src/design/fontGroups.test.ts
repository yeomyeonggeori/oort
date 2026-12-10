import { describe, expect, it } from "vitest";
import {
  FONT_GROUP_CANDIDATES,
  FONT_GROUP_EXTRA_FAMILIES,
  FONT_LANGUAGE_GROUPS,
  findFontMatchRanges,
  fontLanguageGroupForLocale,
  fontSearchAliases,
  isFontLanguageGroup,
  isLanguageFontFamily,
  languageFontCandidates,
  matchFontSearch,
  normalizeFontKey,
  normalizeFontLanguageTags,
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

  it("normalizes BCP-47 language tags to closed CJK markers without confusing Konkani or zh-Hans/zh-Hant (#6703)", () => {
    expect(isFontLanguageGroup("ko")).toBe(true);
    expect(isFontLanguageGroup("zh-Hant")).toBe(true);
    expect(isFontLanguageGroup("en")).toBe(false);
    expect(isFontLanguageGroup("kok-Latn")).toBe(false);

    expect(normalizeFontLanguageTags(["en", "fr", "es", "kok", "kok-Latn", "jam", null, 42])).toEqual(
      []
    );
    expect(normalizeFontLanguageTags(["ko", "ko-KR", "kok-Latn"])).toEqual(["ko"]);
    expect(normalizeFontLanguageTags(["ja", "zh", "zh-Hant"])).toEqual(["ja", "zh-Hant"]);
    expect(normalizeFontLanguageTags(["ja", "zh", "zh-Hans"])).toEqual(["ja", "zh-Hans"]);
    expect(normalizeFontLanguageTags(["ja", "ko", "zh"])).toEqual(["ko", "ja", "zh-Hans", "zh-Hant"]);
    expect(normalizeFontLanguageTags(["zh_TW", "zh-CN"])).toEqual(["zh-Hans", "zh-Hant"]);
  });

  it("searches both Korean and English names (including localized names and aliases) and returns exact highlight ranges (#6703)", () => {
    expect(findFontMatchRanges("Apple SD Gothic Neo", "gothic")).toEqual([{ start: 9, end: 15 }]);
    expect(findFontMatchRanges("맑은 고딕", "맑은고딕")).toEqual([{ start: 0, end: 5 }]);
    expect(findFontMatchRanges("Apple SD Gothic Neo", "applesd")).toEqual([{ start: 0, end: 8 }]);

    // Direct match on canonical English name
    const direct = matchFontSearch(
      { name: "Apple SD Gothic Neo", localizedName: "Apple SD 산돌고딕 Neo" },
      "apple"
    );
    expect(direct).toEqual({
      source: "name",
      matchedText: "Apple SD Gothic Neo",
      ranges: [{ start: 0, end: 5 }],
    });

    // Korean search against an English-named font via system localizedName
    const viaLocalized = matchFontSearch(
      { name: "BM Jua", localizedName: "배달의민족 주아" },
      "주아"
    );
    expect(viaLocalized).toEqual({
      source: "alias",
      matchedText: "배달의민족 주아",
      ranges: [{ start: 6, end: 8 }],
    });

    // Korean search against an English-named font via core alias table (browser / English OS)
    const viaStaticKo = matchFontSearch({ name: "Pretendard" }, "프리텐");
    expect(viaStaticKo).toEqual({
      source: "alias",
      matchedText: "프리텐다드",
      ranges: [{ start: 0, end: 3 }],
    });

    // English search against a Korean-named font via reverse alias table
    const viaStaticEn = matchFontSearch({ name: "나눔고딕" }, "nanum");
    expect(viaStaticEn).toEqual({
      source: "alias",
      matchedText: "Nanum Gothic",
      ranges: [{ start: 0, end: 5 }],
    });

    // User-installed font with localized Korean name outside static table
    const customUser = matchFontSearch(
      { name: "Studio Custom Sans", localizedName: "스튜디오 맞춤 고딕" },
      "맞춤"
    );
    expect(customUser).toEqual({
      source: "alias",
      matchedText: "스튜디오 맞춤 고딕",
      ranges: [{ start: 5, end: 7 }],
    });

    // NFD query matches NFC text cleanly
    expect(matchFontSearch({ name: "나눔고딕" }, "나눔".normalize("NFD"))).toEqual({
      source: "name",
      matchedText: "나눔고딕",
      ranges: [{ start: 0, end: 2 }],
    });

    // Unmatched query returns null
    expect(matchFontSearch({ name: "Menlo" }, "존재하지않는글꼴")).toBeNull();
    expect(fontSearchAliases("Apple SD Gothic Neo", "Apple SD 산돌고딕 Neo")[0]).toBe(
      "Apple SD 산돌고딕 Neo"
    );
  });
});

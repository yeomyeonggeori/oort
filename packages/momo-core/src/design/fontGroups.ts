// =============================================================================
// 앱 언어별 글꼴 묶음 상수 (#6603).
//
// 글꼴 이름만 담은 닫힌 목록이다(글꼴 파일 0개, 외부 요청 0건).
// 한국어 · 일본어 · 중국어 간체 · 중국어 번체는 해당 언어의 글꼴 묶음을
// 「시스템 서체」 바로 아래 첫 묶음으로 세우고, 영어 · 스페인어 · 프랑스어 등은
// 언어 묶음 없이 「시스템 서체」 다음에 설치 글꼴 묶음을 바로 세운다.
// 목록에 있더라도 이 기기에 설치되지 않은 글꼴은 그리지 않는다.
// =============================================================================

import rawFontAliasGroups from "./fontAliases.json";

export type FontKind = "sans" | "mono";
export type FontLanguageGroup = "ko" | "ja" | "zh-Hans" | "zh-Hant";

export const FONT_LANGUAGE_GROUPS: readonly FontLanguageGroup[] = [
  "ko",
  "ja",
  "zh-Hans",
  "zh-Hant",
] as const;

const FONT_LANGUAGE_GROUP_SET: ReadonlySet<string> = new Set(FONT_LANGUAGE_GROUPS);

export function isFontLanguageGroup(value: unknown): value is FontLanguageGroup {
  return typeof value === "string" && FONT_LANGUAGE_GROUP_SET.has(value);
}

/**
 * 시스템이 알려 준 BCP-47 언어 표지 목록을 닫힌 4종 언어 묶음 표지(`ko` · `ja` ·
 * `zh-Hans` · `zh-Hant`)로 정리한다(#6703).
 *
 * 1차 언어 서브태그를 정확히 대조하므로 `kok`/`kok-Latn`(콘카니어)이 한국어(`ko`)로
 * 오분류되지 않는다. bare `zh`는 명시적 `zh-Hans`/`zh-Hant`가 함께 없을 때만 양쪽 모두로 편다.
 */
export function normalizeFontLanguageTags(raw: readonly unknown[]): FontLanguageGroup[] {
  const out = new Set<FontLanguageGroup>();
  let sawBareZh = false;
  let sawExplicitZh = false;

  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const parts = trimmed
      .replace(/_/g, "-")
      .split("-")
      .filter(Boolean)
      .map((part) => part.toLowerCase());
    const primary = parts[0];
    if (!primary) continue;

    if (primary === "ko") {
      out.add("ko");
    } else if (primary === "ja") {
      out.add("ja");
    } else if (primary === "zh") {
      const rest = parts.slice(1);
      if (rest.some((tag) => tag === "hant" || tag === "tw" || tag === "hk" || tag === "mo")) {
        out.add("zh-Hant");
        sawExplicitZh = true;
      } else if (rest.some((tag) => tag === "hans" || tag === "cn" || tag === "sg")) {
        out.add("zh-Hans");
        sawExplicitZh = true;
      } else {
        sawBareZh = true;
      }
    }
  }

  if (sawBareZh && !sawExplicitZh) {
    out.add("zh-Hans");
    out.add("zh-Hant");
  }

  return FONT_LANGUAGE_GROUPS.filter((group) => out.has(group));
}

/** 대소문자 · NFC 정규화 차이를 흡수하는 비교 키. */
export function normalizeFontKey(name: string): string {
  return name.normalize("NFC").toLocaleLowerCase();
}

/**
 * 앱 언어 태그에서 글꼴 언어 묶음을 고른다.
 * 한국어 · 일본어 · 중국어 간체 · 중국어 번체만 언어 묶음을 가지며,
 * 영어 · 스페인어 · 프랑스어 등 나머지 언어는 `null`이다.
 */
export function fontLanguageGroupForLocale(locale: string | null | undefined): FontLanguageGroup | null {
  if (!locale) return null;
  const parts = locale.trim().replace(/_/g, "-").split("-").filter(Boolean);
  if (parts.length === 0) return null;
  const language = parts[0]!.toLowerCase();
  if (language === "ko") return "ko";
  if (language === "ja") return "ja";
  if (language === "zh") {
    const subtags = parts.slice(1).map((part) => part.toLowerCase());
    if (subtags.includes("hant")) return "zh-Hant";
    if (subtags.includes("hans")) return "zh-Hans";
    if (subtags.some((part) => part === "tw" || part === "hk" || part === "mo")) {
      return "zh-Hant";
    }
    return "zh-Hans";
  }
  return null;
}

/** 한국어 본문 글꼴 후보 목록. */
export const KOREAN_SANS_FONT_CANDIDATES: readonly string[] = [
  "Apple SD Gothic Neo",
  "Pretendard",
  "Noto Sans KR",
  "IBM Plex Sans KR",
  "SUIT",
  "Spoqa Han Sans Neo",
  "Nanum Gothic",
  "Malgun Gothic",
];

/** 한국어 코드(고정폭) 글꼴 후보 목록. */
export const KOREAN_MONO_FONT_CANDIDATES: readonly string[] = [
  "D2Coding",
  "NanumGothicCoding",
  "Noto Sans Mono CJK KR",
  "Sarasa Mono K",
];

/** 일본어 본문 글꼴 후보 목록. */
export const JAPANESE_SANS_FONT_CANDIDATES: readonly string[] = [
  "Hiragino Sans",
  "Hiragino Kaku Gothic ProN",
  "YuGothic",
  "Hiragino Maru Gothic ProN",
  "Hiragino Mincho ProN",
  "YuMincho",
  "BIZ UDGothic",
  "BIZ UDMincho",
  "Osaka",
  "Noto Sans JP",
  "IBM Plex Sans JP",
  "Yu Gothic",
  "Meiryo",
];

/** 일본어 코드(고정폭) 글꼴 후보 목록. */
export const JAPANESE_MONO_FONT_CANDIDATES: readonly string[] = [
  "BIZ UDGothic",
  "Noto Sans Mono CJK JP",
  "Sarasa Mono J",
  "UDEV Gothic",
  "MS Gothic",
];

/** 중국어 간체 본문 글꼴 후보 목록. */
export const CHINESE_SIMPLIFIED_SANS_FONT_CANDIDATES: readonly string[] = [
  "PingFang SC",
  "Hiragino Sans GB",
  "Heiti SC",
  "Songti SC",
  "Kaiti SC",
  "STHeiti",
  "STSong",
  "STKaiti",
  "STFangsong",
  "Noto Sans SC",
  "Microsoft YaHei",
];

/** 중국어 간체 코드(고정폭) 글꼴 후보 목록. */
export const CHINESE_SIMPLIFIED_MONO_FONT_CANDIDATES: readonly string[] = [
  "Noto Sans Mono CJK SC",
  "Sarasa Mono SC",
  "Maple Mono CN",
  "LXGW WenKai Mono",
];

/** 중국어 번체 본문 글꼴 후보 목록. */
export const CHINESE_TRADITIONAL_SANS_FONT_CANDIDATES: readonly string[] = [
  "PingFang TC",
  "PingFang HK",
  "PingFang MO",
  "Heiti TC",
  "Songti TC",
  "Kaiti TC",
  "BiauKaiTC",
  "BiauKaiHK",
  "Apple LiGothic",
  "Apple LiSung",
  "Noto Sans TC",
  "Microsoft JhengHei",
];

/** 중국어 번체 코드(고정폭) 글꼴 후보 목록. */
export const CHINESE_TRADITIONAL_MONO_FONT_CANDIDATES: readonly string[] = [
  "Noto Sans Mono CJK TC",
  "Noto Sans Mono CJK HK",
  "Sarasa Mono TC",
  "Sarasa Mono HC",
];

/** 언어 묶음별 우선 후보 목록. */
export const FONT_GROUP_CANDIDATES: Readonly<
  Record<FontLanguageGroup, Readonly<Record<FontKind, readonly string[]>>>
> = {
  ko: {
    sans: KOREAN_SANS_FONT_CANDIDATES,
    mono: KOREAN_MONO_FONT_CANDIDATES,
  },
  ja: {
    sans: JAPANESE_SANS_FONT_CANDIDATES,
    mono: JAPANESE_MONO_FONT_CANDIDATES,
  },
  "zh-Hans": {
    sans: CHINESE_SIMPLIFIED_SANS_FONT_CANDIDATES,
    mono: CHINESE_SIMPLIFIED_MONO_FONT_CANDIDATES,
  },
  "zh-Hant": {
    sans: CHINESE_TRADITIONAL_SANS_FONT_CANDIDATES,
    mono: CHINESE_TRADITIONAL_MONO_FONT_CANDIDATES,
  },
};

/** 언어 묶음별 추가 분류 글꼴 이름 목록(우선 후보 뒤에 정렬해 붙인다). */
export const FONT_GROUP_EXTRA_FAMILIES: Readonly<
  Record<FontLanguageGroup, Readonly<Record<FontKind, readonly string[]>>>
> = {
  ko: {
    sans: [
      "AppleGothic",
      "AppleMyungjo",
      "Batang",
      "Dotum",
      "Gowun Batang",
      "Gowun Dodum",
      "Gulim",
      "GungSeo",
      "Gungsuh",
      "HeadLineA",
      "KoPubWorldBatang",
      "KoPubWorldDotum",
      "MaruBuri",
      "Nanum Brush Script",
      "Nanum Myeongjo",
      "Nanum Pen Script",
      "NanumBarunGothic",
      "NanumGothic",
      "NanumMyeongjo",
      "NanumSquare",
      "NanumSquare Neo",
      "Noto Sans CJK KR",
      "Noto Serif KR",
      "Paperlogy",
      "PCMyungjo",
      "PilGi",
      "Pretendard JP",
      "Pretendard STD",
      "Pretendard Variable",
      "RIDIBatang",
      "Spoqa Han Sans",
      "SUIT Variable",
      "Wanted Sans",
      "Wanted Sans Variable",
    ],
    mono: ["D2CodingLigature", "Nanum Gothic Coding", "Sarasa Fixed K", "Sarasa Term K"],
  },
  ja: {
    sans: [
      "BIZ UDPGothic",
      "BIZ UDPMincho",
      "Hiragino Kaku Gothic Pro",
      "Hiragino Kaku Gothic StdN",
      "Hiragino Maru Gothic Pro",
      "Hiragino Mincho Pro",
      "Klee",
      "M PLUS 1p",
      "M PLUS Rounded 1c",
      "MS PGothic",
      "MS PMincho",
      "Noto Sans CJK JP",
      "Noto Serif JP",
      "Sawarabi Gothic",
      "Sawarabi Mincho",
      "Shippori Mincho",
      "Toppan Bunkyu Gothic",
      "Toppan Bunkyu Midashi Gothic",
      "Toppan Bunkyu Midashi Mincho",
      "Toppan Bunkyu Mincho",
      "Tsukushi A Round Gothic",
      "Tsukushi B Round Gothic",
      "YuKyokasho",
      "YuKyokasho Yoko",
      "YuMincho +36p Kana",
      "Zen Kaku Gothic New",
      "Zen Maru Gothic",
    ],
    mono: [
      "Osaka-Mono",
      "PlemolJP",
      "Ricty Diminished",
      "Sarasa Fixed J",
      "Sarasa Term J",
      "Yu Gothic Mono",
    ],
  },
  "zh-Hans": {
    sans: [
      "Baoli SC",
      "FangSong",
      "Hannotate SC",
      "HanziPen SC",
      "Kai",
      "KaiTi",
      "Lantinghei SC",
      "Libian SC",
      "LingWai SC",
      "Noto Sans CJK SC",
      "Noto Serif SC",
      "SimHei",
      "SimSun",
      "Source Han Sans SC",
      "Source Han Serif SC",
      "Wawati SC",
      "Weibei SC",
      "Xingkai SC",
      "Yuanti SC",
      "Yuppy SC",
    ],
    mono: ["NSimSun", "Sarasa Fixed SC", "Sarasa Term SC"],
  },
  "zh-Hant": {
    sans: [
      "Baoli TC",
      "DFKai-SB",
      "Hannotate TC",
      "HanziPen TC",
      "Lantinghei TC",
      "Libian TC",
      "LingWai TC",
      "MingLiU",
      "Noto Sans CJK TC",
      "Noto Serif TC",
      "PMingLiU",
      "Source Han Sans TC",
      "Source Han Serif TC",
      "Wawati TC",
      "Weibei TC",
      "Xingkai TC",
      "Yuanti TC",
      "Yuppy TC",
    ],
    mono: ["Sarasa Fixed TC", "Sarasa Term TC", "Sarasa Fixed HC", "Sarasa Term HC"],
  },
};

const EXTRA_KEYS: Record<FontLanguageGroup, Record<FontKind, ReadonlySet<string>>> = {
  ko: {
    sans: new Set(FONT_GROUP_EXTRA_FAMILIES.ko.sans.map(normalizeFontKey)),
    mono: new Set(FONT_GROUP_EXTRA_FAMILIES.ko.mono.map(normalizeFontKey)),
  },
  ja: {
    sans: new Set(FONT_GROUP_EXTRA_FAMILIES.ja.sans.map(normalizeFontKey)),
    mono: new Set(FONT_GROUP_EXTRA_FAMILIES.ja.mono.map(normalizeFontKey)),
  },
  "zh-Hans": {
    sans: new Set(FONT_GROUP_EXTRA_FAMILIES["zh-Hans"].sans.map(normalizeFontKey)),
    mono: new Set(FONT_GROUP_EXTRA_FAMILIES["zh-Hans"].mono.map(normalizeFontKey)),
  },
  "zh-Hant": {
    sans: new Set(FONT_GROUP_EXTRA_FAMILIES["zh-Hant"].sans.map(normalizeFontKey)),
    mono: new Set(FONT_GROUP_EXTRA_FAMILIES["zh-Hant"].mono.map(normalizeFontKey)),
  },
};

const HANGUL_FONT_NAME_RE = /[\u1100-\u11FF\u3130-\u318F\uAC00-\uD7A3]/;
const KANA_FONT_NAME_RE = /[\u3040-\u30FF\u31F0-\u31FF]/;

export function languageFontCandidates(group: FontLanguageGroup, kind: FontKind): readonly string[] {
  return FONT_GROUP_CANDIDATES[group][kind];
}

/** 설치된 글꼴 이름이 지정된 언어 묶음에 속하는지 판정한다. */
export function isLanguageFontFamily(
  name: string,
  group: FontLanguageGroup,
  kind: FontKind
): boolean {
  const key = normalizeFontKey(name);
  if (FONT_GROUP_CANDIDATES[group][kind].some((candidate) => normalizeFontKey(candidate) === key)) {
    return true;
  }
  if (kind === "sans") {
    if (group === "ko" && HANGUL_FONT_NAME_RE.test(name)) return true;
    if (group === "ja" && KANA_FONT_NAME_RE.test(name)) return true;
  }
  return EXTRA_KEYS[group][kind].has(key);
}

// ---- 한 · 영 글꼴 이름 검색과 강조 구간 (#6703, 시안 12-10 F2) -----------------

const ALIAS_INDEX: ReadonlyMap<string, readonly string[]> = (() => {
  const map = new Map<string, string[]>();
  for (const group of rawFontAliasGroups as readonly (readonly string[])[]) {
    for (const rawName of group) {
      const key = normalizeFontKey(rawName);
      let list = map.get(key);
      if (!list) {
        list = [];
        map.set(key, list);
      }
      for (const other of group) {
        if (normalizeFontKey(other) === key) continue;
        if (!list.some((existing) => normalizeFontKey(existing) === normalizeFontKey(other))) {
          list.push(other);
        }
      }
    }
  }
  return map;
})();

/**
 * 글꼴의 검색용 보조 이름(시스템 현지화 이름 · 한/영 별칭) 목록을 돌려준다(#6703).
 * 정식 이름과 중복되는 항목은 제외한다.
 */
export function fontSearchAliases(name: string, localizedName?: string): string[] {
  const canonicalKey = normalizeFontKey(name);
  const seen = new Set<string>([canonicalKey]);
  const aliases: string[] = [];

  const pushAlias = (candidate: string | undefined) => {
    if (!candidate) return;
    const clean = candidate.normalize("NFC").trim();
    if (!clean) return;
    const key = normalizeFontKey(clean);
    if (seen.has(key)) return;
    seen.add(key);
    aliases.push(clean);
  };

  pushAlias(localizedName);
  for (const entry of ALIAS_INDEX.get(canonicalKey) ?? []) {
    pushAlias(entry);
  }
  if (localizedName) {
    for (const entry of ALIAS_INDEX.get(normalizeFontKey(localizedName)) ?? []) {
      pushAlias(entry);
    }
  }
  return aliases;
}

export interface FontMatchRange {
  start: number;
  end: number;
}

export interface FontSearchMatch {
  source: "name" | "alias";
  matchedText: string;
  ranges: FontMatchRange[];
}

interface LowerMapping {
  lower: string;
  /** `lower`의 각 UTF-16 오프셋이 원본 문자열의 어느 UTF-16 구간을 가리키는지. */
  starts: number[];
  ends: number[];
}

function buildLowerMapping(text: string, stripWhitespace: boolean): LowerMapping {
  let lower = "";
  const starts: number[] = [];
  const ends: number[] = [];

  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const charLen = cp > 0xffff ? 2 : 1;
    const slice = text.slice(i, i + charLen);
    if (stripWhitespace && /\s/.test(slice)) {
      i += charLen;
      continue;
    }
    const lowered = slice.toLowerCase();
    for (let j = 0; j < lowered.length; j += 1) {
      starts.push(i);
      ends.push(i + charLen);
    }
    lower += lowered;
    i += charLen;
  }

  return { lower, starts, ends };
}

function findRangesWithMapping(text: string, needle: string, stripWhitespace: boolean): FontMatchRange[] {
  if (!needle) return [];
  const mapping = buildLowerMapping(text, stripWhitespace);
  if (!mapping.lower) return [];

  const ranges: FontMatchRange[] = [];
  let cursor = 0;
  while (cursor <= mapping.lower.length - needle.length) {
    const found = mapping.lower.indexOf(needle, cursor);
    if (found < 0) break;
    const start = mapping.starts[found]!;
    const end = mapping.ends[found + needle.length - 1]!;
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end) {
      prev.end = Math.max(prev.end, end);
    } else {
      ranges.push({ start, end });
    }
    cursor = found + needle.length;
  }
  return ranges;
}

/**
 * 대소문자 · NFC 정규화를 흡수해 `text`에서 `rawQuery`와 일치하는 모든 강조 구간을 찾는다.
 * 공백이 포함된 직접 일치에 실패하면 공백을 뺀 일치로 한 번 더 찾는다(예: 「맑은고딕」 ↔ 「맑은 고딕」).
 */
export function findFontMatchRanges(text: string, rawQuery: string): FontMatchRange[] {
  const nfcText = text.normalize("NFC");
  const query = rawQuery.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
  if (!query) return [];

  const direct = findRangesWithMapping(nfcText, query, false);
  if (direct.length > 0) return direct;

  const compactQuery = query.replace(/\s+/g, "");
  if (!compactQuery) return [];
  return findRangesWithMapping(nfcText, compactQuery, true);
}

/**
 * 글꼴이 검색어와 맞는지 정식 이름 · 시스템 현지화 이름 · 한/영 별칭 순으로 판정하고
 * 강조 구간을 돌려준다(#6703, 시안 12-10 F2).
 */
export function matchFontSearch(
  font: { name: string; localizedName?: string },
  rawQuery: string
): FontSearchMatch | null {
  const query = rawQuery.normalize("NFC").trim();
  if (!query) return null;

  const canonical = font.name.normalize("NFC");
  const directRanges = findFontMatchRanges(canonical, query);
  if (directRanges.length > 0) {
    return {
      source: "name",
      matchedText: canonical,
      ranges: directRanges,
    };
  }

  for (const alias of fontSearchAliases(canonical, font.localizedName)) {
    const aliasRanges = findFontMatchRanges(alias, query);
    if (aliasRanges.length > 0) {
      return {
        source: "alias",
        matchedText: alias,
        ranges: aliasRanges,
      };
    }
  }

  return null;
}

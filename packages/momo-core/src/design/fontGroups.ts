// =============================================================================
// 앱 언어별 글꼴 묶음 상수 (#6603).
//
// 글꼴 이름만 담은 닫힌 목록이다(글꼴 파일 0개, 외부 요청 0건).
// 한국어 · 일본어 · 중국어 간체 · 중국어 번체는 해당 언어의 글꼴 묶음을
// 「시스템 서체」 바로 아래 첫 묶음으로 세우고, 영어 · 스페인어 · 프랑스어 등은
// 언어 묶음 없이 「시스템 서체」 다음에 설치 글꼴 묶음을 바로 세운다.
// 목록에 있더라도 이 기기에 설치되지 않은 글꼴은 그리지 않는다.
// =============================================================================

export type FontKind = "sans" | "mono";
export type FontLanguageGroup = "ko" | "ja" | "zh-Hans" | "zh-Hant";

export const FONT_LANGUAGE_GROUPS: readonly FontLanguageGroup[] = [
  "ko",
  "ja",
  "zh-Hans",
  "zh-Hant",
] as const;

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

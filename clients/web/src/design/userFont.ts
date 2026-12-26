// =============================================================================
// 사용자 글꼴 (#3774 단계 2, #6603 시안 8 C9 ④, #6703 시안 12-10 F1~F4, 설정 > 모양 > 글꼴).
//
// 기본은 시스템 서체다. 여기서 고르는 것은 사람이 자기 기기에 설치한 글꼴의 **이름**이고, 고르라고 담아 둔 글꼴은 없다
// (VS Code의 font family 설정과 같은 모양). 본문과 코드, 두 칸까지다. 터미널은 앱에 담은 글꼴로 그리되, 여기서 코드
// 글꼴을 고르면 그것이 먼저다(`features/workbench/local/terminal.css`, #8091).
//
// 안전 규칙은 두 개다.
//   1. 이름은 허용 목록으로만 받는다. 글자·숫자·공백·`. _ + & -` 밖의 것(`; { } ( ) ' " \ / < >`,
//      쉼표, 개행)은 값으로 들어가지 못한다. CSS에 닿는 문자열이므로 걸러 쓰는 것이 아니라
//      **거절**한다: 조용히 깎아 낸 이름은 사람이 적지 않은 글꼴을 가리킨다.
//   2. 적용되는 font-family는 언제나 `"이름", var(--font-sans)`(코드는 `--font-mono`)다.
//      이름이 없거나 깨져도 CSS만으로 시스템 서체로 돌아가고, 이 기기에 없는 이름으로 판명되면
//      CSS 변수와 속성도 비워 시스템 서체로 그린다.
//
// 적용은 CSSOM(`style.setProperty`)이다. 이 코드베이스는 인라인 style 속성을 쓰지 않는다
// (SKILL §1). setProperty는 CSP 위반이 아니고 프리플라이트 `inline_style`(`style=`)에도
// 걸리지 않는다. 변수를 읽는 규칙은 tokens.css 끝의 `:root[data-font-*]` 두 곳이다.
// public/theme-boot.js가 첫 페인트 전에 같은 일을 하고, theme.test.ts가 둘을 맞춰 본다.
// =============================================================================

import {
  FONT_NAME_MAX,
  FONT_NAME_PATTERN,
  normalizeFontName,
  parseFontName,
  type FontNameResult,
} from "@momo/core/design/fontName";
import {
  FONT_GROUP_CANDIDATES,
  KOREAN_MONO_FONT_CANDIDATES,
  KOREAN_SANS_FONT_CANDIDATES,
  findFontMatchRanges,
  fontLanguageGroupForLocale,
  fontSearchAliases,
  isLanguageFontFamily,
  languageFontCandidates,
  matchFontSearch,
  normalizeFontKey,
  normalizeFontLanguageTags,
  type FontKind,
  type FontLanguageGroup,
  type FontMatchRange,
  type FontSearchMatch,
} from "@momo/core/design/fontGroups";
import { isMacDesktop, listDesktopInstalledFonts } from "@/lib/tauri";

// 이름 규칙(허용 목록·길이 상한·거절 이유)과 앱 언어별 글꼴 묶음 상수는 core(`fontName.ts`·
// `fontGroups.ts`)에 둔다. 이 파일은 그것을 다시 내보내고 적용(CSSOM 변수 + 속성), 설치된 글꼴 목록,
// 앱 언어별 글꼴 묶음 구성, 없는 글꼴 판정을 맡는다.
export {
  FONT_GROUP_CANDIDATES,
  FONT_NAME_MAX,
  FONT_NAME_PATTERN,
  KOREAN_MONO_FONT_CANDIDATES,
  KOREAN_SANS_FONT_CANDIDATES,
  findFontMatchRanges,
  fontLanguageGroupForLocale,
  fontSearchAliases,
  isLanguageFontFamily,
  languageFontCandidates,
  matchFontSearch,
  normalizeFontKey,
  normalizeFontLanguageTags,
  normalizeFontName,
  parseFontName,
};
export type { FontKind, FontLanguageGroup, FontMatchRange, FontNameResult, FontSearchMatch };

export type FontAvailability = "installed" | "missing" | "unknown";

const FONT_SANS_VARIABLE = "--font-user-sans";
const FONT_MONO_VARIABLE = "--font-user-mono";
const FONT_SANS_ATTRIBUTE = "data-font-sans";
const FONT_MONO_ATTRIBUTE = "data-font-mono";

/** `"이름", var(--font-sans)`. 이름은 허용 목록을 통과한 값이라 따옴표를 닫을 문자가 없다. */
export function fontStack(name: string, fallbackVariable: "--font-sans" | "--font-mono"): string {
  return `"${name}", var(${fallbackVariable})`;
}

interface FontRoot {
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  style: {
    setProperty(name: string, value: string): void;
    removeProperty(name: string): unknown;
  };
}

export interface FontDocument {
  documentElement: FontRoot;
}

export type FontChoice = { fontSans?: string; fontMono?: string };

export interface ApplyUserFontsOptions {
  /** 이 기기에 없다고 확인된 글꼴 칸. true이면 변수·속성을 지워 시스템 서체로 돌린다. */
  missing?: {
    sans?: boolean;
    mono?: boolean;
  };
}

/**
 * 저장값에서 이 기기에 없는 글꼴을 시스템 서체(undefined)로 가려낸다(#6603).
 * 저장된 값 자체는 지우지 않고 화면 적용만 시스템 서체로 돌린다.
 */
export function effectiveUserFonts(
  choice: FontChoice,
  availability: Partial<Record<FontKind, FontAvailability>>
): FontChoice {
  return {
    fontSans: availability.sans === "missing" ? undefined : choice.fontSans,
    fontMono: availability.mono === "missing" ? undefined : choice.fontMono,
  };
}

function applyOne(
  root: FontRoot,
  name: string | undefined,
  variable: string,
  attribute: string,
  fallback: "--font-sans" | "--font-mono"
): void {
  const safe = normalizeFontName(name);
  if (safe === undefined) {
    root.style.removeProperty(variable);
    root.removeAttribute(attribute);
    return;
  }
  // design-preflight-allow: 값은 허용 목록을 통과한 이름과 var() 폴백뿐이고, 인라인 style
  // 속성이 아니라 CSSOM 변수 한 개다(상단 주석, tokens.css 끝의 data-font-* 규칙이 읽는다).
  root.style.setProperty(variable, fontStack(safe, fallback));
  root.setAttribute(attribute, "");
}

let missingFontKeys: { sans: string | null; mono: string | null } = { sans: null, mono: null };

/**
 * 현재 기기에 없다고 판정된 저장 글꼴 이름을 기록한다(#6603).
 * 스킴·테마 전환(`applyAppearance`)이 다시 실행돼도 같은 없는 이름이
 * `--font-user-*`로 되살아나지 않게 막는다.
 */
export function setMissingUserFontNames(missing: { sans: string | null; mono: string | null }): void {
  missingFontKeys = {
    sans: missing.sans ? normalizeFontKey(missing.sans) : null,
    mono: missing.mono ? normalizeFontKey(missing.mono) : null,
  };
}

/** 고른 글꼴을 문서에 적용한다. 값이 없거나 깨졌거나 이 기기에 없으면 변수와 속성을 지워 시스템 서체로 돌린다. */
export function applyUserFonts(
  choice: FontChoice,
  doc?: FontDocument,
  options?: ApplyUserFontsOptions
): void {
  const liveDoc = typeof document === "undefined" ? null : document;
  const target = doc ?? liveDoc;
  if (!target) return;
  const isLiveDoc = liveDoc !== null && target === liveDoc;
  const sansMissing =
    options?.missing?.sans ??
    (isLiveDoc &&
      choice.fontSans !== undefined &&
      missingFontKeys.sans !== null &&
      normalizeFontKey(choice.fontSans) === missingFontKeys.sans);
  const monoMissing =
    options?.missing?.mono ??
    (isLiveDoc &&
      choice.fontMono !== undefined &&
      missingFontKeys.mono !== null &&
      normalizeFontKey(choice.fontMono) === missingFontKeys.mono);
  const sans = sansMissing ? undefined : choice.fontSans;
  const mono = monoMissing ? undefined : choice.fontMono;
  applyOne(target.documentElement, sans, FONT_SANS_VARIABLE, FONT_SANS_ATTRIBUTE, "--font-sans");
  applyOne(target.documentElement, mono, FONT_MONO_VARIABLE, FONT_MONO_ATTRIBUTE, "--font-mono");
}

// ---- 이 기기 설치 여부 판정 (네트워크 0건, #6603) ----------------------------

export interface MeasureTextContext {
  font: string;
  measureText(text: string): { width: number };
}

export type FontProbe = (family: string) => FontAvailability;

const PROBE_BASES = ["monospace", "sans-serif", "serif"] as const;
// 라틴·한글·가나·한자 글리프를 섞어 두 문자열로 비교해 우연한 폭 일치를 피한다.
// direct-copy 랫칫이 문구로 오인하지 않도록 비라틴 샘플은 코드포인트로 조립한다.
const PROBE_HANGUL_A = String.fromCodePoint(0xac00, 0xb098, 0xb2e4, 0xb77c, 0xb9c8, 0xbc14, 0xc0ac);
const PROBE_HANGUL_B = String.fromCodePoint(0xd55c, 0xae00, 0xae00, 0xaf34, 0xd655, 0xc778);
const PROBE_KANA = String.fromCodePoint(0x3042, 0x3044, 0x3046, 0x3048, 0x304a);
const PROBE_HAN = String.fromCodePoint(0x6c49, 0x6f22, 0x5b57, 0x6c38, 0x548c);
const PROBE_SAMPLES = [
  `mmmmmmmmmmlli 0123456789 ${PROBE_HANGUL_A} ${PROBE_KANA}`,
  `WWWWWWiiiiii gq!@# ${PROBE_HANGUL_B} ${PROBE_HAN}`,
] as const;

let cachedProbeCanvas: HTMLCanvasElement | null = null;

function getBrowserMeasureContext(): MeasureTextContext | null {
  if (typeof document === "undefined") return null;
  if (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent)) return null;
  try {
    cachedProbeCanvas ??= document.createElement("canvas");
    return cachedProbeCanvas.getContext("2d");
  } catch {
    return null;
  }
}

/**
 * 캔버스 2D `measureText` 폭 비교로 로컬 글꼴 설치 여부를 판정한다(네트워크 0건).
 * 세 일반 서체(monospace·sans-serif·serif) 각각과 폭이 하나라도 다르면 설치됨,
 * 모두 같으면 이 기기에 없음으로 본다.
 */
export function probeFontInstalledWithContext(
  family: string,
  ctx: MeasureTextContext | null
): FontAvailability {
  const safe = normalizeFontName(family);
  if (safe === undefined) return "missing";
  if (ctx === null) return "unknown";
  for (const base of PROBE_BASES) {
    for (const sample of PROBE_SAMPLES) {
      ctx.font = `72px ${base}`;
      const baseWidth = ctx.measureText(sample).width;
      ctx.font = `72px "${safe}", ${base}`;
      const testWidth = ctx.measureText(sample).width;
      if (Math.abs(testWidth - baseWidth) > 0.01) return "installed";
    }
  }
  return "missing";
}

export function probeFontInstalled(family: string): FontAvailability {
  return probeFontInstalledWithContext(family, getBrowserMeasureContext());
}

/**
 * 글꼴 이름이 이 기기에 설치돼 있는지 판정한다(#6603).
 * 1) 설치된 글꼴 목록(맥 셸 `installed_fonts_list` 또는 브라우저 `queryLocalFonts`)이 있으면
 *    그 목록을 정본으로 대조한다.
 * 2) 목록이 아직 없으면 로컬 캔버스 측정(`probe`)으로 판정한다.
 */
export function resolveFontAvailability(
  name: string | undefined,
  installedFamilies: readonly string[] | null,
  probe: FontProbe = probeFontInstalled
): FontAvailability {
  const safe = normalizeFontName(name);
  if (safe === undefined) return "installed";
  if (installedFamilies !== null && installedFamilies.length > 0) {
    const target = normalizeFontKey(safe);
    return installedFamilies.some((family) => normalizeFontKey(family) === target)
      ? "installed"
      : "missing";
  }
  return probe(safe);
}

export interface InstalledFontRecord {
  name: string;
  localizedName?: string;
  /**
   * 시스템(맥 앱 CoreText)이 알려 준 지원 언어 표지(#6703).
   * undefined이면 지원 언어 정보를 읽지 못한 경로(브라우저 queryLocalFonts 등)이고,
   * 빈 배열([])이면 시스템이 4종 CJK 언어를 지원하지 않는다고 보고한 글꼴이다.
   */
  languages?: readonly FontLanguageGroup[];
}

export interface FontPickerOption {
  name: string;
  localizedName?: string;
  installed: boolean;
}

export interface FontPickerGroups {
  /** 현재 앱 언어에 해당하는 글꼴 묶음 ID. 영어 · 스페인어 · 프랑스어 등은 null. */
  languageGroup: FontLanguageGroup | null;
  /** 첫 묶음: 현재 앱 언어의 설치된 글꼴(추천 순 + 추가/감지 설치 글꼴). 없는 글꼴은 그리지 않는다. */
  language: FontPickerOption[];
  /** 다음 묶음: 이 기기에 설치된 나머지 글꼴(가나다·알파벳순, 첫 묶음과 중복 0). */
  installed: FontPickerOption[];
}

function toPickerOption(record: InstalledFontRecord): FontPickerOption {
  return record.localizedName
    ? { name: record.name, localizedName: record.localizedName, installed: true }
    : { name: record.name, installed: true };
}

/**
 * 글꼴 고르개 목록의 묶음을 앱 언어에 맞춰 만든다(#6603, #6703).
 * - 맥 앱(`installedFonts`에 시스템 지원 언어 표지가 있을 때):
 *   한국어 · 일본어 · 중국어 간체 · 중국어 번체면 그 언어를 실제로 지원하는 글꼴(직접 깐 글꼴 포함)을
 *   「시스템 서체」 아래 첫 묶음에 담고, 나머지를 다음 묶음에 담는다(F1).
 * - 브라우저(지원 언어를 못 읽을 때): 지금의 정해 둔 목록(`FONT_GROUP_CANDIDATES` ·
 *   `isLanguageFontFamily`)으로 묶는다.
 * - 영어 · 스페인어 · 프랑스어 등 나머지 언어: 언어 묶음 없이(`languageGroup: null`, `language: []`)
 *   설치된 모든 글꼴을 `installed` 한 묶음에 담는다(F4).
 */
export function buildFontPickerGroups(params: {
  kind: FontKind;
  locale?: string | null;
  installedFamilies: readonly string[] | null;
  installedFonts?: readonly InstalledFontRecord[] | null;
  probe?: FontProbe;
}): FontPickerGroups {
  const { kind, locale, installedFamilies, installedFonts, probe = probeFontInstalled } = params;
  const languageGroup = fontLanguageGroupForLocale(locale);

  const installedByKey = new Map<string, InstalledFontRecord>();
  const hasAuthoritativeList =
    (installedFonts !== undefined && installedFonts !== null) || installedFamilies !== null;
  let hasLanguageMetadata = false;

  if (installedFonts !== undefined && installedFonts !== null) {
    for (const raw of installedFonts) {
      const clean = normalizeFontName(raw.name);
      if (clean === undefined || clean.startsWith(".")) continue;
      const key = normalizeFontKey(clean);
      const rawLocalized = normalizeFontName(raw.localizedName);
      const localizedName =
        rawLocalized !== undefined &&
        !rawLocalized.startsWith(".") &&
        normalizeFontKey(rawLocalized) !== key
          ? rawLocalized
          : undefined;
      const languages =
        raw.languages !== undefined ? normalizeFontLanguageTags(raw.languages) : undefined;
      if (languages !== undefined) hasLanguageMetadata = true;

      const existing = installedByKey.get(key);
      if (existing) {
        if (!existing.localizedName && localizedName) existing.localizedName = localizedName;
        if (languages !== undefined) {
          existing.languages = normalizeFontLanguageTags([
            ...(existing.languages ?? []),
            ...languages,
          ]);
        }
      } else {
        installedByKey.set(key, {
          name: clean,
          ...(localizedName ? { localizedName } : {}),
          ...(languages !== undefined ? { languages } : {}),
        });
      }
    }
  } else if (installedFamilies !== null) {
    for (const raw of installedFamilies) {
      const clean = normalizeFontName(raw);
      if (clean !== undefined && !clean.startsWith(".")) {
        const key = normalizeFontKey(clean);
        if (!installedByKey.has(key)) installedByKey.set(key, { name: clean });
      }
    }
  }

  const languageSeen = new Set<string>();
  const languageInstalled: FontPickerOption[] = [];

  if (languageGroup !== null) {
    const belongsToLanguageGroup = (record: InstalledFontRecord): boolean => {
      if (hasLanguageMetadata && record.languages !== undefined) {
        return record.languages.includes(languageGroup);
      }
      return isLanguageFontFamily(record.name, languageGroup, kind);
    };

    for (const candidate of languageFontCandidates(languageGroup, kind)) {
      const key = normalizeFontKey(candidate);
      if (languageSeen.has(key)) continue;

      if (hasAuthoritativeList) {
        const matched = installedByKey.get(key);
        if (matched !== undefined && belongsToLanguageGroup(matched)) {
          languageSeen.add(key);
          languageInstalled.push(toPickerOption(matched));
        }
      } else if (probe(candidate) === "installed") {
        languageSeen.add(key);
        languageInstalled.push({ name: candidate, installed: true });
      }
    }

    if (hasAuthoritativeList) {
      const extraLanguage: InstalledFontRecord[] = [];
      for (const [key, record] of installedByKey.entries()) {
        if (languageSeen.has(key)) continue;
        if (belongsToLanguageGroup(record)) {
          languageSeen.add(key);
          extraLanguage.push(record);
        }
      }
      extraLanguage.sort((a, b) => a.name.localeCompare(b.name, "en"));
      for (const record of extraLanguage) {
        languageInstalled.push(toPickerOption(record));
      }
    }
  }

  const restInstalled: FontPickerOption[] = [];
  if (hasAuthoritativeList) {
    const remaining: InstalledFontRecord[] = [];
    for (const [key, record] of installedByKey.entries()) {
      if (!languageSeen.has(key)) remaining.push(record);
    }
    remaining.sort((a, b) => a.name.localeCompare(b.name, "en"));
    for (const record of remaining) {
      restInstalled.push(toPickerOption(record));
    }
  }

  return {
    languageGroup,
    language: languageInstalled,
    installed: restInstalled,
  };
}

// ---- 설치된 글꼴 목록 (Local Font Access · 맥 데스크탑 셸) ---------------------
// Chromium 계열의 `window.queryLocalFonts`는 보안 컨텍스트, 사용자 제스처, 권한이 필요하다.
// WKWebView(Tauri macOS)에는 없으므로, 맥 데스크탑 앱에서는 0-인자 `installed_fonts_list`
// 명령으로 설치된 글꼴 이름과 지원 언어 표지만 받는다(#6603, #6703).

export type InstalledFontsResult =
  | { status: "ok"; families: string[]; fonts?: InstalledFontRecord[] }
  | { status: "unsupported" }
  | { status: "denied" }
  | { status: "error" };

export type InstalledFontsSource = "desktop" | "browser" | "none";

interface LocalFontData {
  family?: unknown;
}

interface LocalFontHost {
  queryLocalFonts?: () => Promise<readonly LocalFontData[]>;
}

export function canQueryLocalFonts(host: LocalFontHost | undefined = globalThis as LocalFontHost): boolean {
  return typeof host?.queryLocalFonts === "function";
}

/** 현재 환경에서 설치된 글꼴 목록을 얻는 출처. 맥 데스크탑 앱이 최우선, 다음은 브라우저 API. */
export function installedFontsSource(
  host: LocalFontHost | undefined = globalThis as LocalFontHost,
  macDesktop: boolean = isMacDesktop()
): InstalledFontsSource {
  if (macDesktop) return "desktop";
  if (canQueryLocalFonts(host)) return "browser";
  return "none";
}

/** 사용자 제스처(버튼 클릭) 안에서 부른다. 이름은 허용 목록을 통과한 것만, 중복 없이, 가나다순. */
export async function loadInstalledFontFamilies(
  host: LocalFontHost | undefined = globalThis as LocalFontHost
): Promise<InstalledFontsResult> {
  const query = host?.queryLocalFonts;
  if (typeof query !== "function") return { status: "unsupported" };
  try {
    const fonts = await query.call(host);
    const seen = new Set<string>();
    for (const font of fonts) {
      const name = normalizeFontName(font.family);
      if (name !== undefined && !name.startsWith(".")) seen.add(name);
    }
    return { status: "ok", families: [...seen].sort((a, b) => a.localeCompare(b, "en")) };
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    return name === "NotAllowedError" || name === "SecurityError"
      ? { status: "denied" }
      : { status: "error" };
  }
}

/** 맥 데스크탑 셸 또는 브라우저 Local Font Access로 설치된 글꼴 이름 목록을 불러온다(#6603). */
export async function loadAvailableFontFamilies(
  host: LocalFontHost | undefined = globalThis as LocalFontHost,
  macDesktop: boolean = isMacDesktop(),
  desktopLoader: () => Promise<InstalledFontsResult> = listDesktopInstalledFonts
): Promise<InstalledFontsResult> {
  if (macDesktop) return desktopLoader();
  return loadInstalledFontFamilies(host);
}

// =============================================================================
// 사용자 글꼴 (#3774 단계 2, #6603 시안 8 C9 ④, 설정 > 모양 > 글꼴).
//
// 기본은 시스템 서체다. 앱은 글꼴을 번들하지 않고, 사람이 자기 기기에 설치한 글꼴의
// **이름**만 고르거나 적는다(VS Code의 font family 설정과 같은 모양). 본문과 코드, 두 칸까지다.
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
import { isMacDesktop, listDesktopInstalledFonts } from "@/lib/tauri";

// 이름 규칙(허용 목록·길이 상한·거절 이유)은 core `fontName.ts`로 옮겼다(AP-1a #4186): 외양
// 레코드 v2가 글꼴을 같이 들고 가야 해서 레코드를 읽는 core가 같은 규칙으로 값을 거른다.
// 이 파일은 그것을 다시 내보내고 적용(CSSOM 변수 + 속성), 설치된 글꼴 목록, 한글 글꼴 묶음,
// 없는 글꼴 판정을 맡는다.
export { FONT_NAME_MAX, FONT_NAME_PATTERN, normalizeFontName, parseFontName };
export type { FontNameResult };

export type FontKind = "sans" | "mono";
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

// ---- 한글 글꼴 묶음 (이름만, 글꼴 파일 0개, #6603) ---------------------------

/** 본문 한글 글꼴 추천 이름 목록. 파일은 싣지도 내려받지도 않는다. */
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

/** 코드(고정폭) 한글 글꼴 추천 이름 목록. 파일은 싣지도 내려받지도 않는다. */
export const KOREAN_MONO_FONT_CANDIDATES: readonly string[] = [
  "D2Coding",
  "NanumGothicCoding",
  "Noto Sans Mono CJK KR",
  "Sarasa Mono K",
];

const EXTRA_KOREAN_SANS_KEYS = new Set(
  [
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
    "Nanum Myeongjo",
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
  ].map((name) => normalizeFontKey(name))
);

const EXTRA_KOREAN_MONO_KEYS = new Set(
  ["D2CodingLigature", "Nanum Gothic Coding", "Sarasa Fixed K", "Sarasa Term K"].map((name) =>
    normalizeFontKey(name)
  )
);

const HANGUL_FONT_NAME_RE = /[\u1100-\u11FF\u3130-\u318F\uAC00-\uD7A3]/;

/** 대소문자·NFC 정규화 차이를 흡수하는 비교 키. */
export function normalizeFontKey(name: string): string {
  return name.normalize("NFC").toLocaleLowerCase();
}

export function koreanFontCandidates(kind: FontKind): readonly string[] {
  return kind === "sans" ? KOREAN_SANS_FONT_CANDIDATES : KOREAN_MONO_FONT_CANDIDATES;
}

/** 설치된 글꼴 이름이 한글 글꼴 묶음에 오를 만한 이름인지 판정한다. */
export function isKoreanFontFamily(name: string, kind: FontKind): boolean {
  const key = normalizeFontKey(name);
  if (koreanFontCandidates(kind).some((candidate) => normalizeFontKey(candidate) === key)) {
    return true;
  }
  if (kind === "sans") {
    return HANGUL_FONT_NAME_RE.test(name) || EXTRA_KOREAN_SANS_KEYS.has(key);
  }
  return EXTRA_KOREAN_MONO_KEYS.has(key);
}

// ---- 이 기기 설치 여부 판정 (네트워크 0건, #6603) ----------------------------

export interface MeasureTextContext {
  font: string;
  measureText(text: string): { width: number };
}

export type FontProbe = (family: string) => FontAvailability;

const PROBE_BASES = ["monospace", "sans-serif", "serif"] as const;
// 라틴·한글 글리프를 섞어 두 문자열로 비교해 우연한 폭 일치를 피한다.
// direct-copy 랫칫이 문구로 오인하지 않도록 한글 샘플은 코드포인트로 조립한다.
const PROBE_HANGUL_A = String.fromCodePoint(0xac00, 0xb098, 0xb2e4, 0xb77c, 0xb9c8, 0xbc14, 0xc0ac);
const PROBE_HANGUL_B = String.fromCodePoint(0xd55c, 0xae00, 0xae00, 0xaf34, 0xd655, 0xc778);
const PROBE_SAMPLES = [
  `mmmmmmmmmmlli 0123456789 ${PROBE_HANGUL_A}`,
  `WWWWWWiiiiii gq!@# ${PROBE_HANGUL_B}`,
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

export interface FontPickerOption {
  name: string;
  installed: boolean;
}

export interface FontPickerGroups {
  /** 첫 묶음: 한글 글꼴(설치된 항목이 위, 미설치 추천 항목이 아래 비활성). */
  korean: FontPickerOption[];
  /** 둘째 묶음: 이 기기에 설치된 나머지 글꼴(가나다·알파벳순, 첫 묶음과 중복 0). */
  installed: FontPickerOption[];
}

/**
 * 글꼴 고르개 목록의 두 묶음을 만든다(#6603).
 * - 첫 묶음: 한글 글꼴(설치된 한글 글꼴 먼저, 미설치 추천 한글 글꼴은 `installed: false`로 고를 수 없게 표시).
 * - 둘째 묶음: 이 기기에 설치된 나머지 글꼴(중복 없음).
 */
export function buildFontPickerGroups(params: {
  kind: FontKind;
  installedFamilies: readonly string[] | null;
  probe?: FontProbe;
}): FontPickerGroups {
  const { kind, installedFamilies, probe = probeFontInstalled } = params;
  const installedByKey = new Map<string, string>();
  if (installedFamilies !== null) {
    for (const raw of installedFamilies) {
      const clean = normalizeFontName(raw);
      if (clean !== undefined && !clean.startsWith(".")) {
        const key = normalizeFontKey(clean);
        if (!installedByKey.has(key)) installedByKey.set(key, clean);
      }
    }
  }

  const koreanSeen = new Set<string>();
  const koreanInstalled: FontPickerOption[] = [];
  const koreanMissing: FontPickerOption[] = [];

  for (const candidate of koreanFontCandidates(kind)) {
    const key = normalizeFontKey(candidate);
    if (koreanSeen.has(key)) continue;
    koreanSeen.add(key);

    if (installedFamilies !== null) {
      const matched = installedByKey.get(key);
      if (matched !== undefined) {
        koreanInstalled.push({ name: matched, installed: true });
      } else {
        koreanMissing.push({ name: candidate, installed: false });
      }
    } else {
      const status = probe(candidate);
      if (status === "installed") {
        koreanInstalled.push({ name: candidate, installed: true });
      } else {
        koreanMissing.push({ name: candidate, installed: false });
      }
    }
  }

  if (installedFamilies !== null) {
    const extraKorean: string[] = [];
    for (const [key, family] of installedByKey.entries()) {
      if (koreanSeen.has(key)) continue;
      if (isKoreanFontFamily(family, kind)) {
        koreanSeen.add(key);
        extraKorean.push(family);
      }
    }
    extraKorean.sort((a, b) => a.localeCompare(b));
    for (const family of extraKorean) {
      koreanInstalled.push({ name: family, installed: true });
    }
  }

  const restInstalled: FontPickerOption[] = [];
  if (installedFamilies !== null) {
    const remaining: string[] = [];
    for (const [key, family] of installedByKey.entries()) {
      if (!koreanSeen.has(key)) remaining.push(family);
    }
    remaining.sort((a, b) => a.localeCompare(b));
    for (const family of remaining) {
      restInstalled.push({ name: family, installed: true });
    }
  }

  return {
    korean: [...koreanInstalled, ...koreanMissing],
    installed: restInstalled,
  };
}

// ---- 설치된 글꼴 목록 (Local Font Access · 맥 데스크탑 셸) ---------------------
// Chromium 계열의 `window.queryLocalFonts`는 보안 컨텍스트, 사용자 제스처, 권한이 필요하다.
// WKWebView(Tauri macOS)에는 없으므로, 맥 데스크탑 앱에서는 0-인자 `installed_fonts_list`
// 명령으로 설치된 글꼴 이름만 받는다(#6603).

export type InstalledFontsResult =
  | { status: "ok"; families: string[] }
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
    return { status: "ok", families: [...seen].sort((a, b) => a.localeCompare(b)) };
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

// =============================================================================
// 로컬 터미널 칸의 색 테마 선택 (#2849).
//
// 기본은 앱을 따른다: 앱이 밝으면 밝게, 어두우면 어둡게(#8091, ADR-0190 증보 2026-12-25. 앞 판의 기본은 늘 어둡게였다).
// 대화 옆 터미널은 판과 터미널이 한 색이라, 밝은 대화 옆에 어두운 판이 혼자 서지 않는다. 어두운 바탕을 전제로 고른
// 프로그램의 색은 그리는 쪽이 글 대비 4.5를 지켜 준다(xterm `minimumContrastRatio`).
// 설정 › 터미널에서 「앱 테마 따르기(기본) / 밝게 / 어둡게」를 고른다. 저장된 값은 사람이 고른 것뿐이라, 기본이 바뀌어도
// 이미 고른 사람의 선택이 이긴다.
//
// 선택은 이 기기에 둔다(ADR-0174 「외양=이 기기」). `dockStore.ts`와 같은
// 모양이다. 저장소는 만지지 않고, 원문을 읽고 쓸 문자열을 만든다. 모르는 값은
// `null`로 읽고 호스트는 기본값(앱 테마 따르기)을 쓴다.
// =============================================================================

/** 저장소 항목 이름. 접미사가 `_KEY`가 아닌 이유는 layoutStore.ts와 같다. */
export const TERMINAL_THEME_ENTRY = "momo.web.workbench.terminal-theme.v1";

export const TERMINAL_THEME_CHOICES = ["app", "light", "dark"] as const;

export type TerminalThemeChoice = (typeof TERMINAL_THEME_CHOICES)[number];

export const DEFAULT_TERMINAL_THEME: TerminalThemeChoice = "app";

export function isTerminalThemeChoice(value: unknown): value is TerminalThemeChoice {
  return typeof value === "string" && (TERMINAL_THEME_CHOICES as readonly string[]).includes(value);
}

export interface TerminalThemePrefs {
  v: 1;
  theme: TerminalThemeChoice;
}

export function serializeTerminalThemePrefs(prefs: TerminalThemePrefs): string {
  return JSON.stringify(prefs);
}

export function parseTerminalThemePrefs(raw: string | null | undefined): TerminalThemePrefs | null {
  if (typeof raw !== "string" || raw === "") return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.v !== 1 || !isTerminalThemeChoice(record.theme)) return null;
  return { v: 1, theme: record.theme };
}

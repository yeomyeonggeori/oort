// =============================================================================
// 세팅 파일의 색 판정 (#6243, ADR-0186 C10-6 3 · C10-21): 파일의 바탕 · 강조색 · 고친 색을 내 테마 편집기와 **같은 엔진**
// (`userThemeDerive.ts`)에 넣어 본다. 대비가 모자란 색은 엔진이 명도만 옮겨 맞추고 줄마다 「넣은 색 → 쓴 색」을 돌려준다. 옮겨도 닿지
// 않는 색이나 세울 수 없는 모드가 하나라도 있으면 파일 전체를 받지 않는다(반쪽만 입히지 않는다).
//
// 파생 엔진을 끌고 오므로 `themeFile.ts`와 나눴다: 웹은 가져오기 창(지연 청크)에서만 이 파일을 부른다.
// =============================================================================

import type { SignalChoice } from "./appearance";
import type { ThemeFileLook } from "./themeFile";
import { MODES, type Mode } from "./themes";
import { USER_THEME_ROLES, type UserThemeRole } from "./userTheme";
import { baseModes, deriveUserThemeMode, type RowReason } from "./userThemeDerive";

export interface ThemeFileAdjusted {
  mode: Mode;
  role: UserThemeRole;
  input: string;
  used: string;
}

export type ThemeFileColorVerdict =
  | { ok: true; adjusted: ThemeFileAdjusted[] }
  /** `signal`: 강조색을 이 바탕에서 맞출 수 없다(C10-3 11의 따로 된 문장). `color`: 그 밖의 색 · 모드가 서지 않는다. */
  | { ok: false; reason: "signal" | "color"; mode: Mode; role: UserThemeRole | null; why?: RowReason };

/** 파일에서 꺼낸 바탕 · 강조색 · 고친 색을 바탕이 가진 모드마다 파생해 본다. 던지지 않는다. */
export function judgeThemeFileColors(
  { base, signal, overrides = {} }: Pick<ThemeFileLook, "base" | "signal" | "overrides">,
  receiverSignal: SignalChoice = null,
): ThemeFileColorVerdict {
  const theme = { base, signal: signal === undefined ? receiverSignal : signal, overrides };
  const modes = baseModes(theme.base);
  if (modes.length === 0) return { ok: false, reason: "color", mode: MODES[0], role: null };
  const adjusted: ThemeFileAdjusted[] = [];
  for (const mode of modes) {
    let result: ReturnType<typeof deriveUserThemeMode>;
    try {
      result = deriveUserThemeMode(theme, mode);
    } catch {
      return { ok: false, reason: "color", mode, role: null };
    }
    for (const role of USER_THEME_ROLES) {
      const row = result.rows[role];
      if (row.status === "rejected") return { ok: false, reason: role === "signal" ? "signal" : "color", mode, role, ...(row.reason ? { why: row.reason } : {}) };
      if (row.status === "adjusted" && row.input !== undefined && row.used !== null) adjusted.push({ mode, role, input: row.input, used: row.used });
    }
    if (!result.ok || !result.derived) return { ok: false, reason: "color", mode, role: null };
  }
  return { ok: true, adjusted };
}

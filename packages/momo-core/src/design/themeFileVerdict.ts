// =============================================================================
// 세팅 파일 한 장의 판정 (#6244 · #6243, ADR-0186 C10-6 2 · 3 · C10-21 · C10-22 4).
//
// 설정의 가져오기 창과 대화 안 세팅 카드가 **같은 판정**을 쓴다(둘째 판정기 0): 바이트 수 → `readThemeFile`(깊이 · 열쇠 · 형식 · 값) →
// 받는 기기에 입힐 계획 → `judgeThemeFileColors`(편집기와 같은 파생 엔진). 어느 걸음에서든 지면 `ok: false`이고, 카드는 파일 줄로,
// 가져오기 창은 까닭 한 줄로 그린다. 남이 건넨 카드는 `keepFontSize`로 부른다(C10-21: 남의 카드는 내 글자 크기를 지킨다).
//
// 파생 엔진을 끌고 오므로 웹은 지연 청크에서만 부른다.
// =============================================================================

import {
  THEME_FILE_MAX_BYTES,
  planThemeFileApply,
  readThemeFile,
  themeFileBytes,
  type ThemeFileApplyPlan,
  type ThemeFileLook,
  type ThemeFileReceiver,
} from "./themeFile";
import { judgeThemeFileColors, type ThemeFileAdjusted } from "./themeFileColors";
import type { Mode } from "./themes";
import { baseModes, deriveUserThemeMode } from "./userThemeDerive";

export type ThemeFileVerdict =
  | {
      ok: true;
      look: ThemeFileLook;
      plan: ThemeFileApplyPlan;
      nameAdjusted: boolean;
      dropped: string[];
      adjusted: ThemeFileAdjusted[];
      /** 판정한 UTF-8 바이트 수. */
      bytes: number;
      /**
       * 견본이 칠할 사이드바 띠(모드마다). 실제로 입힐 띠를 파생 엔진에 넣어 나온 색뿐이다(파일의 글자가 아니다). 띠만 든 파일은 저장할
       * 테마(`plan.theme`)에 띠가 없고 적용 값(`plan.patch`)에만 있어 여기서 따로 낸다. 띠가 서지 않는 모드는 키가 없다.
       */
      bands: Partial<Record<Mode, string>>;
    }
  /** `size`: 상한을 넘는다 · `signal`: 강조색을 이 바탕에서 맞출 수 없다 · `unreadable`: 그 밖의 모든 거절. */
  | { ok: false; reason: "size" | "signal" | "unreadable" };

/** 세팅 파일 텍스트 한 장을 판정한다. 던지지 않는다. */
export function judgeThemeFileText(
  text: string,
  receiver: ThemeFileReceiver,
  options: { keepFontSize?: boolean } = {},
): ThemeFileVerdict {
  const bytes = themeFileBytes(text);
  if (bytes > THEME_FILE_MAX_BYTES) return { ok: false, reason: "size" };
  const read = readThemeFile(text);
  if (!read.ok) return { ok: false, reason: read.step === "size" ? "size" : "unreadable" };
  const plan = planThemeFileApply(read.look, receiver, options);
  const colors = judgeThemeFileColors(plan.theme);
  if (!colors.ok) return { ok: false, reason: colors.reason === "signal" ? "signal" : "unreadable" };
  return { ok: true, look: read.look, plan, nameAdjusted: read.nameAdjusted, dropped: read.dropped, adjusted: colors.adjusted, bytes, bands: swatchBands(read.look, plan) };
}

/**
 * 견본의 띠: 모드마다 저장할 테마에 그 모드의 파일 띠를 얹어(띠만 든 파일은 테마에 띠가 없다) 엔진으로 파생한다. 띠를 얹어 서지 않으면
 * 화면의 적용기처럼 띠를 빼고 다시 푼다(바탕이 가진 띠가 있으면 그것). 던지지 않는다.
 */
function swatchBands(look: ThemeFileLook, plan: ThemeFileApplyPlan): Partial<Record<Mode, string>> {
  const theme = plan.theme;
  const bands: Partial<Record<Mode, string>> = {};
  for (const mode of baseModes(theme.base)) {
    const fileBand = look.overrides?.[mode]?.band;
    const attempts =
      fileBand !== undefined && theme.overrides[mode]?.band === undefined
        ? [{ ...theme, overrides: { ...theme.overrides, [mode]: { ...theme.overrides[mode], band: fileBand } } }, theme]
        : [theme];
    for (const attempt of attempts) {
      let derived;
      try {
        const result = deriveUserThemeMode(attempt, mode);
        derived = result.ok ? result.derived : null;
      } catch {
        derived = null;
      }
      if (!derived) continue;
      if (derived.tokens.band) bands[mode] = derived.tokens.band.band;
      break;
    }
  }
  return bands;
}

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
  return { ok: true, look: read.look, plan, nameAdjusted: read.nameAdjusted, dropped: read.dropped, adjusted: colors.adjusted, bytes };
}

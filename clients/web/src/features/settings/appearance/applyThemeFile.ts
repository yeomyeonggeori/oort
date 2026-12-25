import type { PlainMessageKey } from "@momo/core/i18n";
import { themeFileOverrideCount, type ThemeFileApplyPlan } from "@momo/core/design/themeFile";
import { judgeThemeFileText } from "@momo/core/design/themeFileVerdict";
import type { ThemeRef } from "@momo/core/design/themeResolve";
import { userThemeRef, type UserThemeOrigin } from "@momo/core/design/userTheme";
import { captureAppearance, getAppearance, updateAppearance } from "@/design/theme";
import {
  recordAppliedUndo,
  runWithApplyGuard,
  type TryOnSource,
} from "@/design/themeTryOn";
import { storeUserTheme } from "@/design/userThemesWrite";
import { applySuggestion } from "./applySuggestion";

// =============================================================================
// 세팅 적용 · 저장 단일 실행기 (#6245, ADR-0186 C10-3 9 · C10-22 4 · 5).
//
// 가져오기 창 · 대화 안 세팅 카드 · 입어 보기 알약의 「적용」이 모두 이 함수를 거친다(둘째 적용기 0).
// - 적용 직전 저장된 모양(`getAppearance()`)을 기준으로 삼아 스냅샷을 뜨고(임시 입어 보기 값이 아니다),
// - 고친 색이 있으면 출처(`origin`)와 함께 내 테마에 새 id로 저장(20개 상한 넘으면 변화 0),
// - 저장이 끝난 뒤에만 `updateAppearance`를 부르고, 한 번에 되돌릴 수 있게 스냅샷을 등록한다.
// =============================================================================

export type ApplyThemeResult =
  | { ok: true; savedId: string | null }
  | { ok: false; messageKey: PlainMessageKey };

export async function applyThemePlan(options: {
  plan: ThemeFileApplyPlan;
  name: string;
  mode: "apply" | "save";
  origin: UserThemeOrigin;
  sourceKey: string;
  showBar?: boolean;
}): Promise<ApplyThemeResult> {
  const { plan, name, mode, origin, sourceKey, showBar = false } = options;
  const { theme, patch } = plan;
  const hasOverrides = themeFileOverrideCount(theme.overrides) > 0;

  if (mode === "save") {
    if (!hasOverrides) return { ok: true, savedId: null };
    const stored = await storeUserTheme({ id: "pending", ...theme, origin }, { create: true });
    if (!stored.ok) {
      return { ok: false, messageKey: stored.reason === "full" ? "settings.thisSetting.full" : "settings.myTheme.storageFailed" };
    }
    return { ok: true, savedId: stored.id };
  }

  // 적용 직전 **저장된** 모양 스냅샷(임시 입어 보기 값이 아니다).
  const previous = captureAppearance();
  let selected: ThemeRef = theme.base;
  let savedId: string | null = null;
  if (hasOverrides) {
    const stored = await storeUserTheme({ id: "pending", ...theme, origin }, { create: true });
    if (!stored.ok) {
      return { ok: false, messageKey: stored.reason === "full" ? "settings.thisSetting.full" : "settings.myTheme.storageFailed" };
    }
    selected = userThemeRef(stored.id);
    savedId = stored.id;
  }

  runWithApplyGuard(() => {
    updateAppearance({ theme: selected, ...patch });
  });
  recordAppliedUndo({ sourceKey, appliedName: name, previous, showBar });
  return { ok: true, savedId };
}

/**
 * 입어 보기 알약(또는 카드)에서 「적용」을 누를 때: 현재 저장된 모양 위에서 원문을 **다시 판정**한 뒤 적용한다(C10-3 9 · C10-22 4).
 * 판정에 지거나 20개 상한이면 저장 · 모양 변화가 모두 0건이다.
 */
export async function revalidateAndApplyTryOn(source: TryOnSource, showBar = true): Promise<ApplyThemeResult> {
  if ("suggestion" in source) return applySuggestion(source, showBar);
  const verdict = judgeThemeFileText(source.text, getAppearance(), { keepFontSize: source.keepFontSize });
  if (!verdict.ok) {
    const messageKey: PlainMessageKey =
      verdict.reason === "size"
        ? "settings.thisSetting.tooLarge"
        : verdict.reason === "signal"
          ? "settings.thisSetting.signalRefused"
          : "settings.thisSetting.unreadable";
    return { ok: false, messageKey };
  }
  return applyThemePlan({
    plan: verdict.plan,
    name: verdict.look.name,
    mode: "apply",
    origin: source.origin,
    sourceKey: source.key,
    showBar,
  });
}

import { appearanceSuggestionPatch } from "@momo/core/design/appearanceSuggestModel";
import { captureAppearance, getAppearance, systemScheme, updateAppearance } from "@/design/theme";
import {
  catchUpSavedAppearance,
  endThemeTryOn,
  recordAppliedUndo,
  runWithApplyGuard,
  type SuggestionTryOnSource,
} from "@/design/themeTryOn";
import { getUserThemes } from "@/design/userThemes";
import {
  deriveSuggestionTokens,
  judgeSuggestion,
  suggestionMode,
  suggestionNeedsTokens,
} from "@/features/chat/appearanceSuggestJudge";
import type { ApplyThemeResult } from "./applyThemeFile";

/**
 * 꾸미기 제안을 적용한다(#8095, ADR-0186 C10-3 9). 카드와 머리 알약의 「적용」이 모두 이 함수다: 누른 순간의 저장된 모양(다른 창이 그 사이
 * 저장한 것까지) 위에서 다시 판정하고, 한 칸이라도 잠기면 저장 0건이다. 이 기기의 모양 기록만 쓰고 직전 값을 한 번 되돌릴 수 있게 남긴다.
 */
export async function applySuggestion(source: SuggestionTryOnSource, showBar: boolean): Promise<ApplyThemeResult> {
  const { suggestion, viewerMemberId } = source;
  let appearance, systemMode, tokens;
  // 다른 창이 저장한 모양이 더 새롭거나 색을 파생하는 동안 모양이 바뀌면 그 모양으로 다시 잰다.
  do {
    appearance = getAppearance();
    systemMode = systemScheme();
    tokens = suggestionNeedsTokens(suggestion, appearance)
      ? await deriveSuggestionTokens(appearance, suggestionMode(appearance, systemMode), getUserThemes())
      : null;
    catchUpSavedAppearance();
  } while (appearance !== getAppearance() || systemMode !== systemScheme());

  const model = judgeSuggestion(suggestion, viewerMemberId, appearance, systemMode, tokens);
  if (model?.kind !== "change") return { ok: false, messageKey: "settings.thisSetting.unreadable" };
  if (model.alreadyApplied) {
    endThemeTryOn();
    return { ok: true, savedId: null };
  }
  const patch = model.canApply ? appearanceSuggestionPatch(model, appearance) : null;
  if (patch === null) return { ok: false, messageKey: model.blockedReasonKey ?? "settings.thisSetting.unreadable" };

  const previous = captureAppearance();
  runWithApplyGuard(() => updateAppearance(patch, "agent-card"));
  recordAppliedUndo({ sourceKey: source.key, appliedName: source.name, previous, showBar });
  return { ok: true, savedId: null };
}

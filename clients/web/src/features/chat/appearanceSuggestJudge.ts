import { evaluateAppearanceSuggestion, type AppearanceSuggestModel } from "@momo/core/design/appearanceSuggestModel";
import { effectiveScheme, splitThemeRef } from "@momo/core/design/themeResolve";
import { isThemeId, type Mode, type ThemeModeTokens } from "@momo/core/design/themes";
import type { UserTheme } from "@momo/core/design/userTheme";
import type { AppearanceSuggestionEnvelope } from "@momo/core/features/timeline/commandSuggest";
import { readButtonShape } from "@/design/buttonShape";
import { themeModes, type AppearanceState } from "@/design/theme";

// 꾸미기 제안 한 장의 판정(#7904 · #8095, ADR-0186 C10-3 9). 카드가 그릴 때와 「적용」을 누를 때(카드 · 머리 알약)가 같은 함수를 쓴다.

const TOKEN_COMMANDS: ReadonlySet<string> = new Set(["appearance.accent", "appearance.wallpaper", "appearance.buttonColor", "appearance.bubble"]);

const mediaMatch = (query: string) => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(query).matches;

export function suggestionMode(appearance: AppearanceState, systemMode: Mode): Mode {
  return effectiveScheme(appearance.scheme, themeModes(appearance.theme)) ?? systemMode;
}

/** 색을 재는 제안인데 지금 테마의 색이 첫 파티 표에 없으면 먼저 파생해야 한다. */
export function suggestionNeedsTokens(envelope: Pick<AppearanceSuggestionEnvelope, "commandId">, appearance: AppearanceState): boolean {
  return TOKEN_COMMANDS.has(envelope.commandId) && !isThemeId(appearance.theme);
}

/** 지금 테마의 색. 못 읽으면 `null`이고 판정은 잠근다. */
export async function deriveSuggestionTokens(appearance: AppearanceState, mode: Mode, userThemes: readonly UserTheme[]): Promise<ThemeModeTokens | null> {
  const ref = splitThemeRef(appearance.theme);
  try {
    if (ref?.namespace === "catalog") {
      const { deriveCatalogMode } = await import("@momo/core/design/deriveCatalog");
      return deriveCatalogMode(ref.id, mode, appearance.signal)?.tokens ?? null;
    }
    const own = ref?.namespace === "user" ? userThemes.find((theme) => theme.id === ref.id) : undefined;
    if (own === undefined) return null;
    const { deriveUserThemeMode } = await import("@momo/core/design/userThemeDerive");
    return deriveUserThemeMode({ ...own, signal: appearance.signal }, mode).derived?.tokens ?? null;
  } catch {
    return null;
  }
}

export function judgeSuggestion(
  envelope: AppearanceSuggestionEnvelope,
  viewerMemberId: string | undefined,
  appearance: AppearanceState,
  systemMode: Mode,
  derivedTokens: ThemeModeTokens | null
): AppearanceSuggestModel | null {
  return evaluateAppearanceSuggestion(envelope, viewerMemberId, appearance, {
    systemMode,
    modesLookup: themeModes,
    buttonShape: readButtonShape(),
    reduceTransparency: mediaMatch("(prefers-reduced-transparency: reduce)"),
    increaseContrast: mediaMatch("(prefers-contrast: more)"),
    ...(suggestionNeedsTokens(envelope, appearance) ? { tokens: derivedTokens } : {}),
  });
}

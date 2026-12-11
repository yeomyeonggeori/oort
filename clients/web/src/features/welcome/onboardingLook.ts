import type { PlainMessageKey } from "@momo/core/i18n";
import type { SchemeChoice } from "@momo/core/design/appearance";
import type { ThemeMove } from "@momo/core/design/themeResolve";
import { isThemeId, type Mode, type ThemeId } from "@momo/core/design/themes";

// =============================================================================
// 모양 장(O2, #6839)의 순수 규칙. 화면 없이 시험한다.
//
// - 색 구성 카드 셋의 차례와 사전 키.
// - 기본 테마 셋의 이름 키. 설정 화면은 한국어 이름표(`THEME_LABELS`)를 그대로 쓰지만 온보딩은 일곱 언어로
//   서야 해서(영어 화면에 한글 0) 이름만 사전에서 읽는다. 목록 · 차례는 설정과 같은 `galleryTiles`가 정한다.
// - 테마 줄의 키보드: ← → · Home · End로 옮기고, 끝에서 돌아 나가지 않는다(라디오 기본의 맴돌기를 막는다).
// - 줄의 양 끝 판정과 「고른 타일을 보이는 자리로」 옮길 거리.
// - 맞춤 안내(규칙 1 · 2 · 3)의 모양. 글은 부르는 쪽이 사전으로 만든다.
// =============================================================================

export const LOOK_SCHEMES: readonly { readonly value: SchemeChoice; readonly labelKey: PlainMessageKey }[] = [
  { value: "system", labelKey: "onboarding.look.schemeSystem" },
  { value: "light", labelKey: "onboarding.look.schemeLight" },
  { value: "dark", labelKey: "onboarding.look.schemeDark" },
];

export const FIRST_PARTY_NAME_KEY: Readonly<Record<ThemeId, PlainMessageKey>> = {
  dawnsky: "onboarding.look.themeDawnsky",
  graphite: "onboarding.look.themeGraphite",
  noeul: "onboarding.look.themeNoeul",
};

/** 화면에 쓰는 테마 이름: 기본 셋은 사전의 이름, 카탈로그는 항목의 라벨 그대로(고유 이름이다). */
export function lookThemeLabel(
  ref: string,
  fallback: string,
  firstPartyNames: Readonly<Record<ThemeId, string>>
): string {
  return isThemeId(ref) ? firstPartyNames[ref] : fallback;
}

/** 테마 줄의 키 → 옮길 자리(없으면 null). 지금 고른 것이 줄에 없으면 첫 칸에서 시작한다. */
export function reelKeyTarget(key: string, index: number, count: number): number | null {
  if (count <= 0) return null;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  const from = index < 0 ? -1 : index;
  if (key === "ArrowLeft" || key === "ArrowUp") return from < 0 ? 0 : Math.max(0, from - 1);
  if (key === "ArrowRight" || key === "ArrowDown") return Math.min(count - 1, from + 1);
  return null;
}

export interface ReelEdges {
  readonly atStart: boolean;
  readonly atEnd: boolean;
}

/** 줄이 앞 끝 · 뒤 끝에 닿았는가(1px 반올림 여유). 넘칠 것이 없으면 둘 다 닿은 것이다. */
export function reelEdges(view: { scrollLeft: number; clientWidth: number; scrollWidth: number }): ReelEdges {
  return {
    atStart: view.scrollLeft <= 1,
    atEnd: view.scrollLeft + view.clientWidth >= view.scrollWidth - 1,
  };
}

/**
 * 고른 타일이 줄 밖(또는 양 끝 여백 안)이면 보이게 할 새 scrollLeft. 이미 보이면 null.
 * `start` · `end`는 줄의 내용 좌표(scrollLeft 0 기준)이고, `pad`는 양 끝 흐림 · 단추 자리다.
 */
export function revealScrollLeft(
  view: { scrollLeft: number; clientWidth: number },
  tile: { start: number; end: number },
  pad: number
): number | null {
  const left = view.scrollLeft + pad;
  const right = view.scrollLeft + view.clientWidth - pad;
  if (tile.start < left) return Math.max(0, tile.start - pad);
  if (tile.end > right) return Math.max(0, tile.end - view.clientWidth + pad);
  return null;
}

/** 색 구성이나 테마가 맞춰졌을 때 화면에 남기는 한 줄의 모양. */
export type LookNotice =
  | { readonly kind: "adjusted"; readonly mode: Mode }
  | { readonly kind: "moved"; readonly move: ThemeMove };

import { useCallback, useId, useMemo } from "react";
import { galleryTiles, schemeForThemePick, type GalleryTile } from "@momo/core/design/themeGallery";
import type { ThemeId } from "@momo/core/design/themes";
import { updateAppearance, useAppearance } from "@/design/theme";
import { ThemeTile } from "@/features/settings/appearance/ThemeTile";
import { lookThemeLabel, type LookNotice } from "./onboardingLook";
import { OnboardingThemeReelFrame } from "./OnboardingThemeReelFrame";

// =============================================================================
// 모양 장(O2, #6839)의 테마 줄 — 지연 청크. 모양 장에 닿을 때 `OnboardingLookStep`이 `React.lazy`로 싣는다.
//
// 목록은 설정의 테마 화면과 **같은 함수**(`galleryTiles`)가 정한다: 같은 목록 · 같은 차례이고 색 구성에 따라 수가
// 달라진다(시스템은 두 밝기를 다 가진 테마만). 타일도 설정의 타일(`ThemeTile`)을 그대로 쓴다(자기 테마의 색으로 칠한
// 글자 없는 미니어처 + 이름). 기본 셋의 이름만 사전에서 읽는다(설정은 한국어 이름표를 쓴다).
// 고르면 외양 저장소(`updateAppearance`, 설정 › 모양과 같은 저장소)에 바로 쓰여 창 전체가 바뀐다. 한 가지 밝기만
// 있는 테마를 고르면 설정과 같은 규칙(`schemeForThemePick`, 규칙 1)으로 색 구성을 맞추고 그것을 알린다.
// =============================================================================

export default function OnboardingThemeReel({
  firstPartyNames,
  onNotice,
}: {
  firstPartyNames: Readonly<Record<ThemeId, string>>;
  onNotice: (notice: LookNotice | null) => void;
}) {
  const { theme, scheme, signal } = useAppearance();
  const groupName = `onboarding-theme-${useId()}`;
  const tiles = useMemo<GalleryTile[]>(
    () => galleryTiles(scheme).map((tile) => ({ ...tile, label: lookThemeLabel(tile.ref, tile.label, firstPartyNames) })),
    [scheme, firstPartyNames]
  );

  const pick = useCallback(
    (ref: string) => {
      const tile = tiles.find((candidate) => candidate.ref === ref);
      if (!tile) return;
      const next = schemeForThemePick(scheme, tile.ref);
      updateAppearance({ theme: tile.ref, scheme: next.scheme });
      onNotice(next.adjusted ? { kind: "adjusted", mode: next.adjusted } : null);
    },
    [onNotice, scheme, tiles]
  );

  return (
    <OnboardingThemeReelFrame items={tiles} selectedRef={theme} onPick={pick} status="ready">
      {tiles.map((tile) => (
        <ThemeTile
          key={tile.ref}
          tile={tile}
          selected={tile.ref === theme}
          signal={signal}
          name={groupName}
          onSelect={(picked) => pick(picked.ref)}
        />
      ))}
    </OnboardingThemeReelFrame>
  );
}

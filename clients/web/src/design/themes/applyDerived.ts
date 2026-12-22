import { DERIVED_PALETTE, paletteOf } from "@momo/core/design/themeResolve";
import { getEffectiveAppearance, subscribePreview, subscribeSystemScheme, subscribeTheme } from "@/design/theme";
import { subscribeUserThemes } from "@/design/userThemes";
import type { DerivedApplierOptions } from "./derivedApplier";

// 파생 테마를 루트에 꽂는 구독 (ADR-0189 증보 3 D2, AP-1b #4188). **메인 번들의 얇은 문**이다.
//
// 카탈로그·사용자 테마는 정적 CSS가 없어서 파생 엔진의 변수를 `<html>`에 꽂아야 서지만, 엔진(카탈로그 씨앗 표·파생
// 산수, gzip 약 9KB)은 메인 번들에 넣지 않는다. 이 파일은 저장소를 구독하다가 **저장된 테마가 파생 테마가 되면** 그때
// `derivedApplier`(지연 청크)를 싣고, 싣고 나면 모든 변경을 그쪽에 넘긴다(첫 파티로 돌아갈 때 자기가 꽂은 변수를
// 걷는 일도 그쪽이 한다). 로드되기 전에는 부트 캐시가 첫 페인트를 맡고(캐시가 없으면 한 프레임 기본 테마, 청사진
// §5.2-i가 허용), 로드를 기다리는 사이에 선택이 바뀌어도 로드 뒤에 **그때의** 저장소를 다시 읽는다.
// 번들 크기 게이트(`gate:theme-bundle`)가 이 경계를 지킨다: 누가 엔진을 정적으로 가져오면 메인 청크가 예산을 넘는다.

type Applier = { sync(): void };

export function startDerivedTheme(
  options: DerivedApplierOptions & { load?: () => Promise<Applier> } = {}
): { sync(): void; stop(): void } {
  let applier: Applier | null = null;
  let loading = false;
  let stopSystem: (() => void) | null = null;
  let stopped = false;
  const load =
    options.load ??
    (() => import("./derivedApplier").then((mod) => mod.createDerivedApplier(options)));
  function sync(): void {
    if (applier) return applier.sync();
    // 로드 중에는 다시 싣지 않는다(적용기가 둘이면 꽂은 변수의 기록이 둘로 갈린다).
    // 첫 파티라도 사이드바 띠를 깔았거나 입어 보기 중 파생 테마를 입었으면 적용기를 싣는다.
    const state = getEffectiveAppearance();
    if (loading || (paletteOf(state.theme) !== DERIVED_PALETTE && !state.overrides)) return;
    loading = true;
    load().then(
      (loaded) => {
        applier = loaded;
        // 시스템 모드는 적용기가 선 뒤에만 듣는다(한 모드에만 깐 띠 · 시스템을 따르는 내 테마). 기본 테마만 쓰는 사람에게는 구독을
        // 열지 않는다(구독마다 미디어 리스너, 데스크탑은 네이티브 구독까지 연다).
        if (!stopped) stopSystem = subscribeSystemScheme(sync);
        loaded.sync(); // 기다리는 사이에 선택이 바뀌었을 수 있으니 그때의 저장소를 다시 읽는다.
      },
      () => {
        loading = false; // 실패는 삼키고(앱은 기본 테마로 선다) 다음 변경에서 다시 시도한다.
      }
    );
  }
  sync();
  // 지금 쓰는 내 테마를 고쳐 저장해도 참조는 그대로라 외양 저장소는 모른다: 목록 저장소와 입어 보기 구독도 듣는다(#6186 · #6245).
  const stops = [subscribeTheme(sync), subscribeUserThemes(sync), subscribePreview(sync)];
  return {
    sync,
    stop: () => {
      stopped = true;
      stops.forEach((stop) => stop());
      stopSystem?.();
      stopSystem = null;
    },
  };
}

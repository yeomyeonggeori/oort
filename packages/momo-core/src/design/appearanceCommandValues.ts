// =============================================================================
// 에이전트 꾸미기 명령의 닫힌 값 열거와 범위 (ADR-0186 증보 v10 C10-2, #6455).
//
// 서버(`momo_agent::card_suggest`)와 코어(`packages/momo-core`)가 같은 값 목록을
// 공유하도록 한 곳에 모은다. 두 언어의 접점은 `docs/api/openapi.yaml`의
// `Appearance*` 스키마이고, Rust(`routes::actions`)와 웹(`commandRegistry.test.ts`)
// 양쪽 드리프트 시험이 각자 OpenAPI와 대조한다.
//
// 이미 코어에 원천이 있는 값(테마 · 강조색 · 글자 크기 · 밀도 · 스레드 배치 · 배경)은
// 그 원천에서 조합해 재사용한다 — 같은 목록을 손으로 두 번 적지 않는다.
// =============================================================================

import { FONT_SIZE_IDS, THREAD_LAYOUT_IDS, type SchemeChoice } from "./appearance";
import { DENSITY_DISPLAY_ORDER } from "./density";
import { SIGNAL_PRESET_IDS } from "./signalIds";
import { THEME_CATALOG_INDEX } from "./themeCatalogIndex.generated";
import { THEME_IDS } from "./themes";
import { PRESET_IDS, SOLID_IDS } from "./wallpaper";

const CATALOG_THEME_REFS: readonly string[] = THEME_CATALOG_INDEX.split(" ")
  .filter((entry) => entry.length > 0)
  .map((entry) => `catalog:${entry.split(":")[0]}`);

/** `appearance.theme` `args.theme` (첫 파티 3 + `catalog:<id>` 41 = 44개). */
export const APPEARANCE_THEME_IDS: readonly string[] = [...THEME_IDS, ...CATALOG_THEME_REFS];

/** `appearance.scheme` `args.scheme` (3개). */
export const APPEARANCE_SCHEME_IDS: readonly SchemeChoice[] = ["system", "light", "dark"];

/** `appearance.accent` `args.accent` (`dawn` 기본 + 프리셋 4 = 5개). */
export const APPEARANCE_ACCENT_IDS: readonly string[] = ["dawn", ...SIGNAL_PRESET_IDS];

/** `appearance.display` `args.fontSize` (3개). */
export const APPEARANCE_FONT_SIZES = FONT_SIZE_IDS;

/** `appearance.display` `args.density` (3개). */
export const APPEARANCE_DENSITIES = DENSITY_DISPLAY_ORDER;

/** `appearance.display` `args.threadLayout` (2개). */
export const APPEARANCE_THREAD_LAYOUTS = THREAD_LAYOUT_IDS;

/** `appearance.wallpaper` 닫힌 정적 id (`none` + 단색 8 + 기본 제공 6 = 15개). */
export const APPEARANCE_WALLPAPER_IDS: readonly string[] = ["none", ...SOLID_IDS, ...PRESET_IDS];

/** `appearance.buttonColor` `args.button` (1개). */
export const APPEARANCE_BUTTON_SLOTS = ["primary"] as const;

/** `appearance.buttonShape` `args.shape` (3개). */
export const APPEARANCE_BUTTON_SHAPES = ["pill", "rounded", "square"] as const;

/** `appearance.buttonShape` `args.radius` 정수 범위 (0~24). */
export const APPEARANCE_BUTTON_RADIUS_MIN = 0;
export const APPEARANCE_BUTTON_RADIUS_MAX = 24;

/** `appearance.buttonShape` `args.clamp` (2개). */
export const APPEARANCE_BUTTON_RADIUS_CLAMPS = ["min", "max"] as const;

/** `appearance.bubble` `args.bubbleOther` 닫힌 값 열거 (현재 `theme`만; #6481). */
export const APPEARANCE_BUBBLE_OTHER_VALUES = ["theme"] as const;

/** `appearance.bubble` `args.bubbleCorner` (3개). */
export const APPEARANCE_BUBBLE_CORNERS = ["round", "regular", "square"] as const;

/** 두 색과 방향(`linear:#rrggbb:#rrggbb:<dir>`)의 허용 방향 (2개). */
export const APPEARANCE_GRADIENT_DIRECTIONS = ["right", "down"] as const;

/** `appearance.reset` `args.target` (17개: 범위 3 + 항목 10 + 묶음 4). */
export const APPEARANCE_RESET_TARGETS = [
  "all",
  "last",
  "agentChanges",
  "theme",
  "scheme",
  "accent",
  "fontSize",
  "density",
  "threadLayout",
  "wallpaper",
  "buttonColor",
  "buttonShape",
  "bubble",
  "color",
  "backdrop",
  "font",
  "display",
] as const;

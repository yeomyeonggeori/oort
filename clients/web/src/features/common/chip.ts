// =============================================================================
// 상태 칩의 기하 (design-taste-web §8: text-first, one token colour, no pulse).
//
// 관리 화면과 새 표면은 이 기하 한 줄을 부품으로 올린 `StatusChip` (`design/ui/status-chip.tsx`,
// #6625, 시안 10 H9: 높이 20 · 좌우 8 · 모서리 10 · 글자 12 / 500 · 다섯 톤)을 쓴다.
// 아래 `CHIP_CLASS`(모서리 6 · 좌우 8 · 위아래 1 · 글자 11 / 500)는 기존 타임라인 ·
// 워크스트림 · 작업 화면이 시각 변화 없이 그대로 유지하는 기존 칩 그릇 기하이며,
// `chipVessel.test.ts`가 전수로 지킨다.
// =============================================================================

export const CHIP_CLASS =
  "shrink-0 rounded-sm px-2 py-px text-timestamp font-medium";

export {
  STATUS_CHIP_TONES,
  StatusChip,
  type StatusChipProps,
  type StatusChipTone,
} from "@/design/ui/status-chip";

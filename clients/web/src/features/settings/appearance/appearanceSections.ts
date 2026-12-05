import type { AppearanceCardId } from "@momo/core/design/customizeMap";

// 설정 › 모양의 묶음 DOM id와 맨 위 건너뛰기 줄 차례(#6371, 시안 4 C2 · APPEARANCE_LAYOUT 순서와 같다).
export const APPEARANCE_SECTION_ID: Readonly<Record<AppearanceCardId, string>> = {
  thisSetting: "appearance-section-thisSetting",
  color: "appearance-section-color",
  backdrop: "appearance-section-backdrop",
  font: "appearance-section-font",
  display: "appearance-section-display",
  myThemes: "appearance-section-myThemes",
};

export type AppearanceJumpLabelKey =
  | "settings.thisSetting.title"
  | "settings.appearance.jumpColor"
  | "settings.appearance.jumpBackdrop"
  | "settings.appearance.jumpFont"
  | "settings.appearance.jumpDisplay"
  | "settings.myTheme.title";

export interface AppearanceJumpItem {
  readonly id: AppearanceCardId;
  readonly sectionId: string;
  readonly labelKey: AppearanceJumpLabelKey;
}

export const APPEARANCE_JUMP_ITEMS: readonly AppearanceJumpItem[] = [
  { id: "thisSetting", sectionId: APPEARANCE_SECTION_ID.thisSetting, labelKey: "settings.thisSetting.title" },
  { id: "color", sectionId: APPEARANCE_SECTION_ID.color, labelKey: "settings.appearance.jumpColor" },
  { id: "backdrop", sectionId: APPEARANCE_SECTION_ID.backdrop, labelKey: "settings.appearance.jumpBackdrop" },
  { id: "font", sectionId: APPEARANCE_SECTION_ID.font, labelKey: "settings.appearance.jumpFont" },
  { id: "display", sectionId: APPEARANCE_SECTION_ID.display, labelKey: "settings.appearance.jumpDisplay" },
  { id: "myThemes", sectionId: APPEARANCE_SECTION_ID.myThemes, labelKey: "settings.myTheme.title" },
];

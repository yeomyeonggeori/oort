import type { AppearanceCardId } from "@momo/core/design/customizeMap";

// 설정 › 모양의 묶음 DOM id와 맨 위 건너뛰기 줄 차례(#6371, 시안 4 C2 · APPEARANCE_LAYOUT 순서와 같다).
export const APPEARANCE_SECTION_ID: Readonly<Record<AppearanceCardId, string>> = {
  thisSetting: "appearance-section-thisSetting",
  appIcon: "appearance-section-appIcon",
  color: "appearance-section-color",
  backdrop: "appearance-section-backdrop",
  font: "appearance-section-font",
  display: "appearance-section-display",
  componentShape: "appearance-section-componentShape",
  myThemes: "appearance-section-myThemes",
};

export type AppearanceJumpLabelKey =
  | "settings.thisSetting.title"
  | "settings.appIcon.title"
  | "settings.appearance.jumpColor"
  | "settings.appearance.jumpBackdrop"
  | "settings.appearance.jumpFont"
  | "settings.appearance.jumpDisplay"
  | "settings.buttonShape.title"
  | "settings.myTheme.title";

export const APPEARANCE_SECTION_TITLE_KEY: Readonly<Record<AppearanceCardId, AppearanceJumpLabelKey>> = {
  thisSetting: "settings.thisSetting.title",
  appIcon: "settings.appIcon.title",
  color: "settings.appearance.jumpColor",
  backdrop: "settings.appearance.jumpBackdrop",
  font: "settings.appearance.jumpFont",
  display: "settings.appearance.jumpDisplay",
  componentShape: "settings.buttonShape.title",
  myThemes: "settings.myTheme.title",
};

export interface AppearanceJumpItem {
  readonly id: AppearanceCardId;
  readonly sectionId: string;
  readonly labelKey: AppearanceJumpLabelKey;
}

export const APPEARANCE_JUMP_ITEMS: readonly AppearanceJumpItem[] = [
  { id: "thisSetting", sectionId: APPEARANCE_SECTION_ID.thisSetting, labelKey: APPEARANCE_SECTION_TITLE_KEY.thisSetting },
  { id: "appIcon", sectionId: APPEARANCE_SECTION_ID.appIcon, labelKey: APPEARANCE_SECTION_TITLE_KEY.appIcon },
  { id: "color", sectionId: APPEARANCE_SECTION_ID.color, labelKey: APPEARANCE_SECTION_TITLE_KEY.color },
  { id: "backdrop", sectionId: APPEARANCE_SECTION_ID.backdrop, labelKey: APPEARANCE_SECTION_TITLE_KEY.backdrop },
  { id: "font", sectionId: APPEARANCE_SECTION_ID.font, labelKey: APPEARANCE_SECTION_TITLE_KEY.font },
  { id: "display", sectionId: APPEARANCE_SECTION_ID.display, labelKey: APPEARANCE_SECTION_TITLE_KEY.display },
  { id: "componentShape", sectionId: APPEARANCE_SECTION_ID.componentShape, labelKey: APPEARANCE_SECTION_TITLE_KEY.componentShape },
  { id: "myThemes", sectionId: APPEARANCE_SECTION_ID.myThemes, labelKey: APPEARANCE_SECTION_TITLE_KEY.myThemes },
];

export function focusAppearanceSection(root: HTMLElement, id: AppearanceCardId) {
  const section = root.querySelector<HTMLElement>(`section[id="${APPEARANCE_SECTION_ID[id]}"]`);
  if (!section) return;
  const reducedMotion =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  section.scrollIntoView?.({
    block: "start",
    behavior: reducedMotion ? "auto" : "smooth",
  });
  const heading = section.querySelector<HTMLElement>(":scope > div h2[tabindex]");
  (heading ?? section).focus({ preventScroll: true });
}

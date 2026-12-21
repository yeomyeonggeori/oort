import { TERMINAL_APP_BINDINGS } from "@momo/core/features/workbench/keymap";
import type { PlainMessageKey } from "@momo/core/i18n";
import {
  OPEN_QUICK_SWITCHER_SHORTCUT,
  TOGGLE_SIDEBAR_SHORTCUT,
} from "@/app/keyboardShortcuts";

// =============================================================================
// 끝 장(O5)의 단축키 줄 (#6816). 키 글자는 앱의 단축키 정본에서만 읽는다:
// 검색과 이동 · 사이드바는 웹 등록표(`keyboardShortcuts.ts`, 사람이 바꾼 키까지 따라간다),
// 터미널은 맥 앱의 터미널 키 표(core `TERMINAL_APP_BINDINGS`의 `toggle-dock`).
// 터미널 줄은 맥 앱에만 있는 키라 브라우저에서는 서지 않는다.
// =============================================================================

export type OnboardingDoneShortcutId = "search" | "sidebar" | "terminal";

export interface OnboardingDoneShortcutRow {
  id: OnboardingDoneShortcutId;
  labelKey: PlainMessageKey;
  /** macOS 표기 키캡(등록표의 표기). 화면이 플랫폼에 맞게 바꿔 적는다. */
  keycaps: readonly string[];
}

const TERMINAL_DOCK_BINDING_ID = "toggle-dock";

export function onboardingDoneShortcutRows(desktop: boolean): OnboardingDoneShortcutRow[] {
  const rows: OnboardingDoneShortcutRow[] = [
    {
      id: "search",
      labelKey: "onboarding.flow.shortcutSearch",
      keycaps: OPEN_QUICK_SWITCHER_SHORTCUT.keycaps,
    },
    {
      id: "sidebar",
      labelKey: "onboarding.flow.shortcutSidebar",
      keycaps: TOGGLE_SIDEBAR_SHORTCUT.keycaps,
    },
  ];
  if (desktop) {
    const dock = TERMINAL_APP_BINDINGS.find((binding) => binding.id === TERMINAL_DOCK_BINDING_ID);
    if (dock) {
      rows.push({ id: "terminal", labelKey: "onboarding.flow.shortcutTerminal", keycaps: dock.keycaps });
    }
  }
  return rows;
}

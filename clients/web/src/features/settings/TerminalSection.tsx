import {
  TERMINAL_APP_BINDINGS,
  keyPlatformOf,
  type KeyPlatform,
} from "@momo/core/features/workbench/keymap";
import { useEffect } from "react";
import type { PlainMessageKey } from "@momo/core/i18n";
import { isDesktop } from "@/lib/tauri";
import {
  setTerminalTheme,
  useTerminalTheme,
  type TerminalThemeChoice,
} from "@/features/workbench/local/terminalTheme";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { SegmentedControl, type SegmentOption } from "@/design/ui/segmented-control";
import { TERMINAL_BINDING_KEYS } from "./shortcutRows";
import { SettingsRow } from "./shell/SettingsRow";
import { SettingsSection } from "./shell/SettingsSection";

// Reading this as: 설정 > 터미널(단축키 표) for internal team users on
// web+Tauri, density 6/10, motion 0/10.
//
// ADR-0190 D5 「터미널에 포커스가 있으면 앱 단축키보다 터미널 입력이 먼저다.
// 위 표의 앱 키만 가로챈다. 이 목록은 설정에서 볼 수 있다」. 표는 판정과 같은
// 배열(`TERMINAL_APP_BINDINGS`)을 그린다. 키를 바꾸면 이 화면도 같이 바뀐다.
//
// 바꾸는 자리는 없다(보기만). 다시 매핑은 이 이슈 밖이다.
//
// 터미널 색(#2849)은 데스크탑에서만 고른다. 기본은 앱 테마 따르기이고(#8091), 저장 버튼 없이
// 누르는 즉시 열려 있는 칸이 바뀐다(설정 › 테마와 같은 이유).

const TERMINAL_THEME_DETAIL_KEYS: Record<TerminalThemeChoice, PlainMessageKey> = {
  dark: "settings.terminal.themeDarkDetail",
  app: "settings.terminal.themeAppDetail",
  light: "settings.terminal.themeLightDetail",
};

export function TerminalThemeChoiceGroup() {
  const formatMessage = useFormatMessage();
  const { theme, storageFailed } = useTerminalTheme();
  const options: SegmentOption<TerminalThemeChoice>[] = [
    { value: "app", label: formatMessage("settings.terminal.themeApp") },
    { value: "light", label: formatMessage("settings.terminal.themeLight") },
    { value: "dark", label: formatMessage("settings.terminal.themeDark") },
  ];
  const themeLabel = formatMessage("settings.terminal.themeLabel");
  return (
    <SettingsRow
      label={themeLabel}
      description={
        <>
          {formatMessage(TERMINAL_THEME_DETAIL_KEYS[theme])}{" "}
          {formatMessage(
            storageFailed
              ? "settings.terminal.themeStorageFailed"
              : "settings.terminal.themeDeviceOnly"
          )}
        </>
      }
    >
      <SegmentedControl
        legend={themeLabel}
        name="terminal-theme"
        options={options}
        value={theme}
        onValueChange={setTerminalTheme}
        testId="terminal-theme-choice"
      />
    </SettingsRow>
  );
}

function detectPlatform(): KeyPlatform {
  if (typeof navigator === "undefined") return "other";
  return keyPlatformOf(navigator.platform || navigator.userAgent);
}

/** macOS 키캡을 이 플랫폼 표기로. 다른 플랫폼은 ⌘를 Ctrl로 읽는다(D5). */
export function keycapLabel(platform: KeyPlatform, mac: string): string {
  if (platform === "mac") return mac;
  return mac
    .replace(/⌘/g, "Ctrl+")
    .replace(/⌃/g, "Ctrl+")
    .replace(/⇧/g, "Shift+")
    .replace(/⌥/g, "Alt+")
    .replace(/↵/g, "Enter");
}

export function TerminalSection({
  desktop = isDesktop(),
  platform = detectPlatform(),
}: {
  desktop?: boolean;
  platform?: KeyPlatform;
}) {
  const formatMessage = useFormatMessage();
  const description = formatMessage(
    desktop ? "settings.terminal.shortcutsDescDesktop" : "settings.terminal.shortcutsDescWeb"
  );
  // 「찾거나 시키기」의 「터미널 설정」(`?section=terminal`)으로 왔으면 단축키 목록 아래에 있는 이 구획을 바로 보인다.
  useEffect(() => {
    if (!/[?&]section=terminal\b/.test(window.location.href)) return;
    document.querySelector('[data-testid="terminal-theme-section"]')?.scrollIntoView?.({ block: "start" });
  }, []);
  return (
    <>
      {desktop ? (
        <SettingsSection
          title={formatMessage("settings.terminal.sectionTitle")}
          testId="terminal-theme-section"
        >
          <TerminalThemeChoiceGroup />
        </SettingsSection>
      ) : null}
      <SettingsSection
        title={formatMessage("settings.terminal.shortcutsTitle")}
        description={description}
        testId="terminal-shortcut-table"
      >
        {TERMINAL_APP_BINDINGS.map((binding) => {
          const keys = TERMINAL_BINDING_KEYS[binding.id];
          const label = keys ? formatMessage(keys.descriptionKey) : binding.description;
          const note = keys?.noteKey ? formatMessage(keys.noteKey) : (binding.note ?? undefined);
          return (
            <SettingsRow
              key={binding.id}
              label={label}
              description={note}
              testId="terminal-shortcut-row"
              keep
            >
              <span className="flex flex-wrap justify-end gap-1">
                {binding.keycaps.map((cap, i) => (
                  <span key={cap} className="flex items-center gap-1">
                    {/* 번호 이동은 ⌃1부터 ⌃9까지의 범위다(두 키가 아니다). */}
                    {binding.id === "focus-index" && i > 0 ? (
                      <span aria-hidden className="text-meta text-ink-muted">…</span>
                    ) : null}
                    <kbd className="rounded-sm border border-line bg-surface-muted px-1 font-mono text-meta text-ink">
                      {keycapLabel(platform, cap)}
                    </kbd>
                  </span>
                ))}
              </span>
            </SettingsRow>
          );
        })}
      </SettingsSection>
    </>
  );
}

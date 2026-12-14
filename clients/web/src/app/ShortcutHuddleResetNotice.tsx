import type { PlainMessageKey } from "@momo/core/i18n";
import { REGISTERED_SHORTCUTS } from "@/app/keyboardShortcuts";
import {
  dismissHuddleShortcutResetNotice,
  useHuddleShortcutResetNotice,
} from "@/app/shortcutBindings";
import { InlineBanner } from "@/features/common/States";
import { useLocaleService } from "@/i18n/useLocaleService";

const SHORTCUT_NAME_KEYS: Readonly<Record<string, PlainMessageKey>> = Object.fromEntries(
  REGISTERED_SHORTCUTS.map((shortcut) => [shortcut.id, shortcut.descriptionKey])
);

function formatShortcutNameList(items: readonly string[], locale: string): string {
  if (items.length <= 1) return items[0] ?? "";
  // 한국어 화면은 전부터 쓰던 「A, B」 · 「A, B, C」 나열 꼴을 글자 그대로 유지한다(ListFormat의 ko 「및」을 쓰지 않음).
  if (/^ko(?:-|$)/i.test(locale)) return items.join(", ");
  if (typeof Intl !== "undefined" && typeof Intl.ListFormat === "function") {
    return new Intl.ListFormat(locale, { style: "long", type: "conjunction" }).format(items);
  }
  return items.join(", ");
}

/**
 * 허들 단축키(⌘/Ctrl+Shift+H · ⌘/Ctrl+Shift+Space)와 겹치는 조합을 저장해 둔 사용자에게
 * 어느 기능의 단축키가 기본 키로 돌아갔는지 한 번만 알리는 조용한 배너(#6447 · #6468 · #6545 · #6608).
 * 토스트 스택을 쓰지 않고 기존 `InlineBanner(tone="neutral")`을 그대로 쓴다. 닫기를 누르면 다시 뜨지 않는다.
 */
export function ShortcutHuddleResetNotice({
  className,
  separator = true,
}: {
  className?: string;
  separator?: boolean;
}) {
  const localeService = useLocaleService();
  const resetIds = useHuddleShortcutResetNotice();
  if (resetIds.length === 0) return null;
  const resolvedNames = resetIds.map((id) => {
    const key = SHORTCUT_NAME_KEYS[id];
    return key ? localeService.formatMessage(key) : id;
  });
  const names = formatShortcutNameList(resolvedNames, localeService.messageLocale);
  return (
    <InlineBanner
      tone="neutral"
      separator={separator}
      className={className}
      message={localeService.formatMessage("huddleSurface.shortcut.resetNotice", {
        count: resetIds.length,
        names,
      })}
      actionLabel={localeService.formatMessage("common.action.close")}
      onAction={dismissHuddleShortcutResetNotice}
      testId="huddle-shortcut-reset-notice"
    />
  );
}

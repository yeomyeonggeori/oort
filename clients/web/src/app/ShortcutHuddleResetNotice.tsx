import {
  dismissHuddleShortcutResetNotice,
  useHuddleShortcutResetNotice,
} from "@/app/shortcutBindings";
import { InlineBanner } from "@/features/common/States";
import { useFormatMessage } from "@/i18n/useFormatMessage";

/**
 * 허들 단축키(⌘/Ctrl+Shift+H · ⌘/Ctrl+Shift+Space)와 겹치는 조합을 저장해 둔 사용자에게
 * 기본 키로 돌아갔음을 한 번만 알리는 조용한 배너(#6447).
 * 토스트 스택을 쓰지 않고 기존 `InlineBanner(tone="neutral")`을 그대로 쓴다. 닫기를 누르면 다시 뜨지 않는다.
 */
export function ShortcutHuddleResetNotice({
  className,
  separator = true,
}: {
  className?: string;
  separator?: boolean;
}) {
  const formatMessage = useFormatMessage();
  const resetIds = useHuddleShortcutResetNotice();
  if (resetIds.length === 0) return null;
  return (
    <InlineBanner
      tone="neutral"
      separator={separator}
      className={className}
      message={formatMessage("huddleSurface.shortcut.resetNotice")}
      actionLabel={formatMessage("common.action.close")}
      onAction={dismissHuddleShortcutResetNotice}
      testId="huddle-shortcut-reset-notice"
    />
  );
}

import { Ban } from "lucide-react";
import { blockedNotice } from "@momo/core/features/moderation/wordFilter";
import { useFormatMessage } from "@/i18n/useFormatMessage";

export function WordNotice({ words }: { words?: readonly string[] }) {
  const formatMessage = useFormatMessage();
  if (!words) return null;
  return (
    <p role="alert" className="mb-2 flex items-center gap-2 rounded-lg bg-danger-soft px-3 py-2 text-meta text-danger">
      <Ban size={16} className="shrink-0" aria-hidden />
      <span className="min-w-0 whitespace-pre-wrap wrap-anywhere">{blockedNotice(formatMessage, words)}</span>
    </p>
  );
}

import { fetchMessages, uuidEq } from "@momo/core/lib/api";
import type { MessageReminder } from "@momo/core/features/reminders/model";
import { useHidden, type Said } from "@/features/moderation/hiddenContext";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";

const NONE: readonly MessageReminder[] = [];

/**
 * 다시 알림이 가리키는 글을 누가 썼나 (ADR-0241 D5). 다시 알림의 답에는 글쓴이가 없어서, 차단한 사람이 있을 때만 그 글을 읽어 안다. 아직 모르면
 * `undefined`(그리지 않고 기다린다), 읽지 못했거나 자리를 모르면 빈 값(보인다)이다.
 */
export function useReminderAuthors(workspaceId: string, reminders: readonly MessageReminder[] = NONE): (row: MessageReminder) => Said | undefined {
  const active = (useHidden().book?.blocked?.size ?? 0) > 0;
  const rows = active ? reminders.filter((row) => row.messageSeq !== undefined) : NONE;
  const { data, isError } = useGuardedCachedQuery({
    queryKey: ["reminder-authors", workspaceId, rows.map((row) => row.messageId.toLowerCase()).sort().join()],
    queryFn: async () =>
      new Map(
        await Promise.all(
          rows.map(async (row) => {
            const page = await fetchMessages(workspaceId, row.channelId, { before: row.messageSeq! + 1, limit: 1 }).catch(() => null);
            return [row.messageId.toLowerCase(), page?.messages.find((message) => uuidEq(message.id, row.messageId)) ?? {}] as const;
          })
        )
      ),
    enabled: rows.length > 0,
    staleTime: Infinity,
  });
  return (row) => (active && row.messageSeq !== undefined ? (data?.get(row.messageId.toLowerCase()) ?? (isError ? {} : undefined)) : {});
}

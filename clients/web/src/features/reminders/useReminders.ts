import { useMemo } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createReminder,
  deleteReminder,
  listReminders,
  patchReminder,
} from "@momo/core/features/reminders/api";
import {
  REMINDERS_POLL_MS,
  type CreateReminderInput,
  type MessageReminder,
  type ReminderPage,
} from "@momo/core/features/reminders/model";
import { useHiddenVerdict } from "@/features/moderation/hiddenContext";
import { useReminderAuthors } from "./useReminderAuthors";
import { useFormatMessage } from "@/i18n/useFormatMessage";

/**
 * Reminder list for this workspace.
 *
 * Cadence is the same 30s as `useReadStates` (A-41: no new loop). The queries
 * stay separate rather than sharing one `queryFn`: a reminders 404 must not
 * blank the sidebar unread counts, and invalidating a completed reminder must
 * not refetch every channel cursor.
 */
export function remindersQueryKey(workspaceId: string) {
  return ["reminders", workspaceId, "pending"] as const;
}

export function useReminders(workspaceId: string) {
  // 신고한 글의 다시 알림은 줄에도 배너에도 그 글이 서지 않는다(ADR-0241 D5). 내가 적은 메모와 때는 그대로다. 줄 · 미루기 창 · 배너가 모두 이
  // 읽기 하나를 나눠 쓰므로 여기서 비운다.
  const verdictOf = useHiddenVerdict();
  const hiddenText = useFormatMessage()("moderation.hidden.text");
  const query = useQuery({
    queryKey: remindersQueryKey(workspaceId),
    queryFn: () => listReminders(workspaceId, { state: "pending" }),
    refetchInterval: REMINDERS_POLL_MS,
    // Mentions/approvals fire while the window is hidden. This list is the
    // due-arrival detector, so the 30s cadence must keep walking there too.
    refetchIntervalInBackground: true,
    // Global queryClient turns window-focus refetch off. Coming back from a
    // minimized/covered window must not wait another 30s for the first check.
    refetchOnWindowFocus: "always",
    retry: false,
  });
  const authorOf = useReminderAuthors(workspaceId, query.data?.reminders);
  const page = query.data;
  const authors = page?.reminders.map(authorOf);
  const waiting = authors?.includes(undefined);
  const data = useMemo<ReminderPage | undefined>(
    () =>
      waiting || page === undefined
        ? undefined
        : { ...page, reminders: page.reminders.map((row, index) => (verdictOf(row.messageId, authors?.[index]) === null ? row : { ...row, messagePreview: hiddenText })) },
    // 글쓴이는 다 모인 다음에 한 번 바뀐다(`waiting`).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [page, waiting, verdictOf, hiddenText]
  );
  return { ...query, data };
}

export function useReminderMutations(workspaceId: string) {
  const client = useQueryClient();
  const key = remindersQueryKey(workspaceId);

  const invalidate = () => client.invalidateQueries({ queryKey: key });

  const create = useMutation({
    mutationFn: (input: CreateReminderInput & { messagePreview?: string }) =>
      createReminder(workspaceId, input).then((row) => {
        const preview = row.messagePreview ?? input.messagePreview;
        return preview === undefined ? row : { ...row, messagePreview: preview };
      }),
    onSuccess: (row) => {
      client.setQueryData(key, (page: { reminders: MessageReminder[] } | undefined) => {
        const reminders = page?.reminders ?? [];
        if (reminders.some((item) => item.id === row.id)) return page;
        return { reminders: [...reminders, row] };
      });
      void invalidate();
    },
  });

  const complete = useMutation({
    mutationFn: (id: string) =>
      patchReminder(workspaceId, id, { completed: true }),
    onSuccess: () => invalidate(),
  });

  const snooze = useMutation({
    mutationFn: ({ id, dueAtMs }: { id: string; dueAtMs: number }) =>
      patchReminder(workspaceId, id, { dueAtMs }),
    onSuccess: () => invalidate(),
  });

  const remove = useMutation({
    mutationFn: (id: string) => deleteReminder(workspaceId, id),
    onSuccess: () => invalidate(),
  });

  return { create, complete, snooze, remove };
}

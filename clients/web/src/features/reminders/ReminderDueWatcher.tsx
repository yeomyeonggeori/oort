import { useEffect, useRef } from "react";
import { useSession } from "@/app/session";
import { dueArrivalPlan } from "@momo/core/features/reminders/model";
import { useHidden } from "@/features/moderation/hiddenContext";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import {
  fireReminderBacklogNotification,
  fireReminderNotification,
} from "./dueNotify";
import { useReminders } from "./useReminders";
import { readReminderWatermark, writeReminderWatermark } from "./watermark";

/**
 * Renders nothing. Consumes the same 30s reminders query the inbox list uses
 * (no second loop) and fires A4-aligned local notifications when a row becomes
 * due after the last check.
 */
export function ReminderDueWatcher() {
  const { workspaceId } = useSession();
  const query = useReminders(workspaceId);
  const { book } = useHidden();
  const announcedRef = useRef(new Set<string>());
  const lastStampRef = useRef<number>(0);
  const formatMessage = useFormatMessage();
  const formatRef = useRef(formatMessage);
  formatRef.current = formatMessage;

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void query.refetch();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [query.refetch]);

  useEffect(() => {
    const page = query.data;
    // 신고한 글의 목록을 모르면 배너도 기다린다(ADR-0241 D5). 때를 적기 전에 멈춰야 목록이 온 다음 그 알림이 빠지지 않는다.
    if (!page || book === null) return;
    if (query.dataUpdatedAt === lastStampRef.current) return;
    lastStampRef.current = query.dataUpdatedAt;
    const nowMs = Date.now();
    const plan = dueArrivalPlan({
      reminders: page.reminders,
      nowMs,
      watermarkMs: readReminderWatermark(workspaceId),
      announcedIds: announcedRef.current,
    });
    writeReminderWatermark(workspaceId, plan.nextWatermarkMs);
    if (plan.backlogCount !== undefined && plan.backlogIds) {
      void fireReminderBacklogNotification(
        plan.backlogCount,
        announcedRef.current,
        plan.backlogIds,
        formatRef.current
      );
      return;
    }
    for (const id of plan.notifyIds) {
      const reminder = page.reminders.find((row) => row.id === id);
      if (!reminder) continue;
      void fireReminderNotification(reminder, announcedRef.current, formatRef.current);
    }
  }, [query.data, query.dataUpdatedAt, workspaceId, book]);

  return null;
}

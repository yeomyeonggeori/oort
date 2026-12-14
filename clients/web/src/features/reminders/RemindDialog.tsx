import { useEffect, useId, useState, type FormEvent } from "react";
import {
  isCalendarDayInRange,
  parseCalendarDayKey,
  parseTimeValue,
  type CalendarRange,
} from "@momo/core/lib/calendar";
import { Button } from "@/design/ui/button";
import { Calendar, TimePicker } from "@/design/ui/calendar";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  type DialogFocusTarget,
} from "@/design/ui/dialog";
import { InlineBanner } from "@/features/common/States";
import { useOffline } from "@/features/common/useOffline";
import {
  customDueAtMs,
  localDateInputValue,
  reminderPresetDueAtMs,
  REMINDER_PRESETS,
  type ReminderPresetId,
} from "@momo/core/features/reminders/presets";
import {
  clampReminderNote,
  REMINDER_CUSTOM_KEY,
  REMINDER_MENU_KEY,
  REMINDER_NOTE_MAX,
  REMINDER_SNOOZE_COMMIT_KEY,
} from "@momo/core/features/reminders/model";
import { BlockedReason } from "@/features/common/BlockedReason";
import { useLocaleService } from "@/i18n/useLocaleService";
import type { PlainMessageKey } from "@momo/core/i18n";

// Reading this as: message overflow / inbox snooze dialog for internal team
// users on web+Tauri, density 7/10, motion 2/10.

export function RemindDialog({
  open,
  onOpenChange,
  mode,
  opener = null,
  preview,
  pending,
  error,
  onCommit,
  nowMs,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: "create" | "snooze";
  /** 닫힐 때 초점이 돌아갈 연 단추. 생략하면 `DialogContent` 폴백을 쓴다. */
  opener?: DialogFocusTarget | null;
  preview?: string;
  pending: boolean;
  error: string | null;
  onCommit: (dueAtMs: number, note: string) => void;
  /** 시험이 시계를 고정한다. 생략하면 `Date.now()`. */
  nowMs?: number;
}) {
  const locale = useLocaleService();
  const { formatMessage } = locale;
  const noteId = useId();
  const timeId = useId();
  const offline = useOffline();
  const [note, setNote] = useState("");
  const [date, setDate] = useState(() =>
    open ? localDateInputValue((nowMs ?? Date.now()) + 24 * 60 * 60_000) : ""
  );
  const [time, setTime] = useState("09:00");
  const [customErrorKey, setCustomErrorKey] = useState<PlainMessageKey | null>(null);

  useEffect(() => {
    if (!open) return;
    const seed = (nowMs ?? Date.now()) + 24 * 60 * 60_000;
    setNote("");
    setDate(localDateInputValue(seed));
    setTime("09:00");
    setCustomErrorKey(null);
  }, [open, nowMs]);

  const now = nowMs ?? Date.now();
  // `dueAtMs <= now`를 거절하므로 고를 수 있는 하한은 `now + 1`이다(달력·목록과 검증이 1ms까지 같다).
  const minAtMs = now + 1;
  const range: CalendarRange = { minAtMs };
  const parsedDay = parseCalendarDayKey(date);
  const parsedTime = parseTimeValue(time, {
    hourCycle: locale.context.hourCycle,
    locale: locale.context.formatLocale,
  });
  const canonicalTime = parsedTime?.value ?? time;
  const dayValid = parsedDay !== null && isCalendarDayInRange(parsedDay, range);
  const dateInvalid = customErrorKey !== null && !dayValid;
  const timeInvalid = customErrorKey !== null && (parsedTime === null || dayValid);

  const commitPreset = (id: ReminderPresetId) => {
    if (pending || offline) return;
    onCommit(reminderPresetDueAtMs(id, nowMs ?? Date.now()), clampReminderNote(note));
  };

  const commitCustom = (event?: FormEvent) => {
    event?.preventDefault();
    if (pending || offline) return;
    const clock = nowMs ?? Date.now();
    const dueAtMs = customDueAtMs(date, canonicalTime);
    if (dueAtMs === null) {
      setCustomErrorKey("reminders.error.invalidDateTime");
      return;
    }
    if (dueAtMs <= clock) {
      setCustomErrorKey("reminders.error.pastTime");
      return;
    }
    setCustomErrorKey(null);
    onCommit(dueAtMs, clampReminderNote(note));
  };

  const title =
    mode === "snooze"
      ? formatMessage(REMINDER_SNOOZE_COMMIT_KEY)
      : formatMessage(REMINDER_MENU_KEY);
  const description =
    mode === "snooze"
      ? formatMessage("reminders.dialog.snoozeDescription")
      : formatMessage("reminders.dialog.createDescription");

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        opener={opener}
        data-testid="remind-dialog"
        className="max-w-pane-calendar gap-3 overflow-hidden p-4"
      >
        <div className="flex shrink-0 flex-col gap-1">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </div>

        <form
          className="flex min-h-0 flex-1 flex-col gap-3"
          onSubmit={commitCustom}
          noValidate
        >
          <div
            className="scrollbar-visible flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto"
            data-testid="remind-dialog-body"
          >
            {preview ? (
              <p
                className="line-clamp-2 text-meta text-ink-muted"
                data-testid="remind-dialog-preview"
              >
                {preview}
              </p>
            ) : null}

            {offline && (
              <InlineBanner
                tone="neutral"
                message={<BlockedReason frame="saveReminder" />}
                testId="remind-dialog-offline"
              />
            )}
            {error && (
              <InlineBanner message={error} testId="remind-dialog-error" />
            )}

            {mode === "create" && (
              <div className="flex min-w-0 flex-col gap-1">
                <label htmlFor={noteId} className="text-meta text-ink-muted">
                  {formatMessage("reminders.dialog.noteLabel", {
                    count: REMINDER_NOTE_MAX,
                  })}
                </label>
                <textarea
                  id={noteId}
                  value={note}
                  maxLength={REMINDER_NOTE_MAX}
                  rows={2}
                  disabled={pending || offline}
                  onChange={(event) => setNote(event.target.value)}
                  className="tap-target w-full resize-y rounded-sm border border-line-strong bg-transparent px-3 py-2 text-body text-ink placeholder:text-ink-muted focus-visible:focus-ring disabled:cursor-not-allowed disabled:opacity-50"
                  placeholder={formatMessage("reminders.dialog.notePlaceholder")}
                  data-testid="remind-note"
                />
              </div>
            )}

            <div
              className="flex flex-wrap gap-2"
              role="group"
              aria-label={formatMessage("reminders.dialog.timeGroup")}
            >
              {REMINDER_PRESETS.map((preset) => (
                <Button
                  key={preset.id}
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="tap-target"
                  disabled={pending || offline}
                  onClick={() => commitPreset(preset.id)}
                  data-testid={`remind-preset-${preset.id}`}
                >
                  {formatMessage(preset.labelKey)}
                </Button>
              ))}
            </div>

            <div className="flex min-w-0 flex-col gap-2 border-t border-line pt-3">
              <p className="text-meta text-ink-muted">{formatMessage(REMINDER_CUSTOM_KEY)}</p>
              <div className="flex min-w-0 flex-col gap-4 sm:flex-row sm:items-start">
                <Calendar
                  value={date}
                  onValueChange={(nextDate) => {
                    setDate(nextDate);
                    setCustomErrorKey(null);
                  }}
                  minAtMs={minAtMs}
                  nowMs={now}
                  disabled={pending || offline}
                  invalid={dateInvalid}
                  gridLabel={formatMessage("reminders.dialog.dateLabel")}
                  prevMonthLabel={formatMessage("common.calendar.prevMonth")}
                  nextMonthLabel={formatMessage("common.calendar.nextMonth")}
                  testIdPrefix="remind-custom"
                  panelTestId="remind-custom-date"
                />
                <TimePicker
                  value={time}
                  onValueChange={(nextTime) => {
                    setTime(nextTime);
                    setCustomErrorKey(null);
                  }}
                  day={parsedDay}
                  minAtMs={minAtMs}
                  nowMs={now}
                  disabled={pending || offline}
                  invalid={timeInvalid}
                  label={formatMessage("reminders.dialog.timeLabel")}
                  listLabel={formatMessage("common.calendar.timeList")}
                  inputId={timeId}
                  inputTestId="remind-custom-time"
                  listTestId="remind-custom-time-list"
                  optionTestIdPrefix="remind-custom-time-option"
                  onInvalidBlur={() => setCustomErrorKey("reminders.error.invalidDateTime")}
                  className="min-w-0 flex-1"
                />
              </div>
            </div>
          </div>

          <div
            className="flex shrink-0 flex-col gap-2 border-t border-line pt-3"
            data-testid="remind-dialog-footer"
          >
            {customErrorKey ? (
              <p
                className="text-meta text-danger"
                role="alert"
                data-testid="remind-custom-error"
              >
                {formatMessage(customErrorKey)}
              </p>
            ) : null}
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="secondary"
                data-testid="remind-dialog-cancel"
                onClick={() => onOpenChange(false)}
              >
                {formatMessage("common.action.cancel")}
              </Button>
              <Button
                type="submit"
                disabled={pending || offline}
                data-testid="remind-dialog-custom-commit"
              >
                {pending
                  ? mode === "snooze"
                    ? formatMessage("reminders.dialog.snoozing")
                    : formatMessage("reminders.dialog.saving")
                  : mode === "snooze"
                    ? formatMessage(REMINDER_SNOOZE_COMMIT_KEY)
                    : formatMessage("reminders.dialog.commit")}
              </Button>
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

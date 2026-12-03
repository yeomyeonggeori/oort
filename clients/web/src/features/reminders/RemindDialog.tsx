import { useEffect, useId, useState } from "react";
import { Button } from "@/design/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/design/ui/dialog";
import { Input } from "@/design/ui/input";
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
import { useFormatMessage } from "@/i18n/useFormatMessage";
import type { PlainMessageKey } from "@momo/core/i18n";

// Reading this as: message overflow / inbox snooze dialog for internal team
// users on web+Tauri, density 7/10, motion 2/10.

export function RemindDialog({
  open,
  onOpenChange,
  mode,
  preview,
  pending,
  error,
  onCommit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: "create" | "snooze";
  preview?: string;
  pending: boolean;
  error: string | null;
  onCommit: (dueAtMs: number, note: string) => void;
}) {
  const formatMessage = useFormatMessage();
  const noteId = useId();
  const dateId = useId();
  const timeId = useId();
  const offline = useOffline();
  const [note, setNote] = useState("");
  const [date, setDate] = useState("");
  const [time, setTime] = useState("09:00");
  const [customErrorKey, setCustomErrorKey] = useState<PlainMessageKey | null>(null);

  useEffect(() => {
    if (!open) return;
    const seed = Date.now() + 24 * 60 * 60_000;
    setNote("");
    setDate(localDateInputValue(seed));
    setTime("09:00");
    setCustomErrorKey(null);
  }, [open]);

  const commitPreset = (id: ReminderPresetId) => {
    if (pending || offline) return;
    onCommit(reminderPresetDueAtMs(id, Date.now()), clampReminderNote(note));
  };

  const commitCustom = () => {
    if (pending || offline) return;
    const dueAtMs = customDueAtMs(date, time);
    if (dueAtMs === null) {
      setCustomErrorKey("reminders.error.invalidDateTime");
      return;
    }
    if (dueAtMs <= Date.now()) {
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
      <DialogContent data-testid="remind-dialog" className="gap-3 p-4">
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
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
          <div className="flex flex-wrap gap-2">
            <div className="flex min-w-0 flex-col gap-1">
              <label htmlFor={dateId} className="text-meta text-ink-muted">
                {formatMessage("reminders.dialog.dateLabel")}
              </label>
              <Input
                id={dateId}
                type="date"
                value={date}
                disabled={pending || offline}
                onChange={(event) => setDate(event.target.value)}
                data-testid="remind-custom-date"
              />
            </div>
            <div className="flex min-w-0 flex-col gap-1">
              <label htmlFor={timeId} className="text-meta text-ink-muted">
                {formatMessage("reminders.dialog.timeLabel")}
              </label>
              <Input
                id={timeId}
                type="time"
                value={time}
                disabled={pending || offline}
                onChange={(event) => setTime(event.target.value)}
                data-testid="remind-custom-time"
              />
            </div>
          </div>
          {customErrorKey ? (
            <p className="text-meta text-danger" role="alert">
              {formatMessage(customErrorKey)}
            </p>
          ) : null}
        </div>

        <div className="flex justify-end gap-2 pt-1">
          <Button
            type="button"
            variant="secondary"
            data-testid="remind-dialog-cancel"
            onClick={() => onOpenChange(false)}
          >
            {formatMessage("common.action.cancel")}
          </Button>
          <Button
            type="button"
            disabled={pending || offline}
            data-testid="remind-dialog-custom-commit"
            onClick={commitCustom}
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
      </DialogContent>
    </Dialog>
  );
}

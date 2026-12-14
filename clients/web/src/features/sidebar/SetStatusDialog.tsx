import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Smile, X } from "lucide-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  setPresenceStatus,
  uuidEq,
  type PresenceStatus,
  type RosterMember,
} from "@momo/core/lib/api";
import {
  clampStatusText,
  clearCustomStatusWrite,
  CUSTOM_STATUS_CLEAR_LABEL_KEY,
  CUSTOM_STATUS_CANCEL_LABEL_KEY,
  CUSTOM_STATUS_DIALOG_DESCRIPTION_KEY,
  CUSTOM_STATUS_DIALOG_TITLE_KEY,
  CUSTOM_STATUS_EMOJI_CLEAR_LABEL_KEY,
  CUSTOM_STATUS_EMOJI_LABEL_KEY,
  CUSTOM_STATUS_EXPIRY_LABEL_KEY,
  CUSTOM_STATUS_PRESETS,
  CUSTOM_STATUS_SAVE_LABEL_KEY,
  CUSTOM_STATUS_SAVING_LABEL_KEY,
  CUSTOM_STATUS_TEXT_LABEL_KEY,
  CUSTOM_STATUS_TEXT_MAX,
  CUSTOM_STATUS_TEXT_PLACEHOLDER_KEY,
  customExpiryAtMs,
  customStatusClearFailureKey,
  customStatusFailureKey,
  localDateInputValue,
  localTimeInputValue,
  STATUS_EXPIRY_OPTIONS,
  statusExpiryAtMs,
  visibleCustomStatus,
  type StatusExpiryChoice,
} from "@momo/core/features/presence/customStatus";
import {
  isCalendarDayInRange,
  parseCalendarDayKey,
  parseTimeValue,
  type CalendarRange,
} from "@momo/core/lib/calendar";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { Calendar, TimePicker } from "@/design/ui/calendar";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  type DialogFocusTarget,
} from "@/design/ui/dialog";
import { ListboxSelect } from "@/design/ui/listbox-select";
import { InlineBanner } from "@/features/common/States";
import { useOffline } from "@/features/common/useOffline";
import { EmojiPickerDialog } from "@/features/emoji/EmojiPickerDialog";
import {
  statusDraftKey,
  takeEntryDraft,
  useHoldDraftOnEntry,
} from "@/lib/entryDrafts";
import { BlockedReason } from "@/features/common/BlockedReason";

import { useLocaleService } from "@/i18n/useLocaleService";
import type { LocaleService } from "@momo/core/i18n";
// Reading this as: settings dialog (sidebar profile card) for internal team
// users on web+Tauri, density 7/10, motion 2/10.

// 값은 늘 목록 안(열릴 때 시드)이라 보이지 않는다. 칸이 이름 없는 빈 단추가 되지 않게만 둔다.
const EXPIRY_PLACEHOLDER_KEY = "presence.statusDialog.expiryPlaceholder" as const;
// 입력 칸 오른쪽 X: 글과 이모지를 함께 비워 추천 목록이 다시 펼쳐진다. 저장된 상태를
// 지우는 하단 「상태 지우기」와 다르다(이쪽은 아직 저장 전인 초안만 비운다).
const CUSTOM_STATUS_FIELD_CLEAR_LABEL_KEY = "presence.statusDialog.fieldClear" as const;

function expiryLabel(
  formatMessage: LocaleService["formatMessage"],
  id: StatusExpiryChoice
): string {
  const found = STATUS_EXPIRY_OPTIONS.find((option) => option.id === id);
  return found === undefined ? "" : formatMessage(found.labelKey);
}

function applyCustomToRoster(
  rows: RosterMember[] | undefined,
  selfMemberId: string,
  patch: {
    statusEmoji?: string;
    statusText?: string;
    statusExpiresAtMs?: number;
  } | null
): RosterMember[] | undefined {
  return rows?.map((row) => {
    if (!uuidEq(row.id, selfMemberId)) return row;
    const next: RosterMember = { ...row };
    delete next.statusEmoji;
    delete next.statusText;
    delete next.statusExpiresAtMs;
    if (patch?.statusEmoji) next.statusEmoji = patch.statusEmoji;
    if (patch?.statusText) next.statusText = patch.statusText;
    if (patch?.statusExpiresAtMs !== undefined) {
      next.statusExpiresAtMs = patch.statusExpiresAtMs;
    }
    return next;
  });
}

function seedExpiryFields(
  expiresAtMs: number | undefined,
  now: number
): {
  expiry: StatusExpiryChoice;
  date: string;
  time: string;
} {
  const placeholder = now + 60 * 60_000;
  if (expiresAtMs === undefined || expiresAtMs < now) {
    return {
      expiry: "none",
      date: localDateInputValue(placeholder),
      time: localTimeInputValue(placeholder),
    };
  }
  return {
    expiry: "custom",
    date: localDateInputValue(expiresAtMs),
    time: localTimeInputValue(expiresAtMs),
  };
}

/** 사람이 고친 값 — 열릴 때 시드(`seedExpiryFields` 와 저장된 상태)와 같은 모양이다. 알림 클릭이 대화상자를 닫을 때 맡긴다(#5058). */
interface StatusDraft {
  emoji: string;
  text: string;
  expiry: StatusExpiryChoice;
  date: string;
  time: string;
}

function statusDraftChanged(seed: StatusDraft, now: StatusDraft): boolean {
  return (
    seed.emoji !== now.emoji ||
    seed.text !== now.text ||
    seed.expiry !== now.expiry ||
    seed.date !== now.date ||
    seed.time !== now.time
  );
}

export function SetStatusDialog({
  open,
  onOpenChange,
  workspaceId,
  selfMemberId,
  selfMember,
  opener,
  nowMs,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceId: string;
  selfMemberId: string;
  selfMember: RosterMember | null | undefined;
  opener: DialogFocusTarget | null;
  nowMs?: number;
}) {
  const locale = useLocaleService();
  const { formatMessage } = locale;
  const client = useQueryClient();
  const offline = useOffline();
  const textId = useId();
  const expiryId = useId();
  const expiryLabelId = useId();
  const timeId = useId();
  const emojiButtonRef = useRef<HTMLButtonElement>(null);
  const textRef = useRef<HTMLInputElement>(null);
  const fieldRef = useRef<HTMLDivElement>(null);
  const seededOpenRef = useRef(false);
  // 열릴 때 시드한 값. 알림 클릭이 닫을 때 「사람이 고친 것이 있는가」를 이것과 견주어 가른다(#5058).
  const seedRef = useRef<StatusDraft | null>(null);
  const [emoji, setEmoji] = useState("");
  const [text, setText] = useState("");
  const [expiry, setExpiry] = useState<StatusExpiryChoice>("none");
  const [date, setDate] = useState("");
  const [time, setTime] = useState("18:00");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [customError, setCustomError] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  const declared: PresenceStatus = selfMember?.presenceStatus ?? "auto";
  const clock = nowMs ?? Date.now();
  const storedVisible = selfMember
    ? visibleCustomStatus(selfMember, clock)
    : null;
  const canClear = storedVisible !== null;

  useEffect(() => {
    if (!open) {
      seededOpenRef.current = false;
      return;
    }
    if (seededOpenRef.current) return;
    seededOpenRef.current = true;
    // Seed on the open event only. Roster identity changes (optimistic
    // write, error rollback) must not wipe the draft or the error banner
    // (design-review #1889 B-1). The seed walks the same read-edge as the
    // card and directory (H-2): an expired stamp does not come back.
    const now = nowMs ?? Date.now();
    const visible = selfMember ? visibleCustomStatus(selfMember, now) : null;
    const seeded = seedExpiryFields(
      visible ? selfMember?.statusExpiresAtMs : undefined,
      now
    );
    const seed: StatusDraft = {
      emoji: visible?.emoji ?? "",
      text: visible?.text ?? "",
      expiry: seeded.expiry,
      date: seeded.date,
      time: seeded.time,
    };
    seedRef.current = seed;
    // 알림 클릭이 닫은 대화상자였다면 쓰던 입력이 시드를 이긴다(#5058). 사람이 닫기로 닫았다면 맡긴 것이 없어 평소의 시드다.
    const start = takeEntryDraft<StatusDraft>(statusDraftKey(workspaceId)) ?? seed;
    setEmoji(start.emoji);
    setText(start.text);
    setFailed(null);
    setCustomError(null);
    setPickerOpen(false);
    setExpiry(start.expiry);
    setDate(start.date);
    setTime(start.time);
  }, [open, selfMember, nowMs, workspaceId]);

  const mutation = useMutation({
    mutationFn: (write: Parameters<typeof setPresenceStatus>[1]) =>
      setPresenceStatus(workspaceId, write),
    onMutate: async (write) => {
      await client.cancelQueries({ queryKey: ["roster", workspaceId] });
      const previous = client.getQueryData<RosterMember[]>(["roster", workspaceId]);
      const clearing =
        write.statusEmoji === null &&
        write.statusText === null &&
        write.statusExpiresAtMs === null;
      client.setQueryData<RosterMember[]>(["roster", workspaceId], (rows) =>
        applyCustomToRoster(
          rows,
          selfMemberId,
          clearing
            ? null
            : {
                statusEmoji: write.statusEmoji ?? undefined,
                statusText: write.statusText ?? undefined,
                statusExpiresAtMs: write.statusExpiresAtMs ?? undefined,
              }
        )
      );
      return { previous };
    },
    onError: (_error, _write, context) => {
      if (context?.previous) {
        client.setQueryData(["roster", workspaceId], context.previous);
      }
    },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["roster", workspaceId] });
    },
  });

  const busy = mutation.isPending || offline;
  // `custom < now`만 거절하므로 고를 수 있는 하한은 `clock` 그대로다(같은 시각 허용과 1ms까지 같다).
  const minAtMs = clock;
  const range: CalendarRange = { minAtMs };
  const parsedDay = parseCalendarDayKey(date);
  const parsedTime = parseTimeValue(time, {
    hourCycle: locale.context.hourCycle,
    locale: locale.context.formatLocale,
  });
  const canonicalTime = parsedTime?.value ?? time;
  const dayValid = parsedDay !== null && isCalendarDayInRange(parsedDay, range);
  const dateInvalid = customError !== null && !dayValid;
  const timeInvalid = customError !== null && (parsedTime === null || dayValid);

  // 알림 클릭이 이 대화상자를 닫을 때 사람이 고친 입력을 맡긴다(#5058). 닫혀 있거나 저장 중이거나 고친 것이 없으면 맡길 것이 없다 —
  // 저장 중에는 대화상자가 스스로 닫히지 않고(`onOpenChange`), 곧 끝나는 일이다.
  useHoldDraftOnEntry<StatusDraft>(statusDraftKey(workspaceId), () => {
    const seed = seedRef.current;
    if (!open || seed === null || mutation.isPending) return undefined;
    const draft: StatusDraft = { emoji, text, expiry, date, time };
    return statusDraftChanged(seed, draft) ? draft : undefined;
  });

  const commit = async (write: Parameters<typeof setPresenceStatus>[1], fail: string) => {
    if (busy) return;
    setFailed(null);
    try {
      await mutation.mutateAsync(write);
      onOpenChange(false);
    } catch {
      setFailed(fail);
    }
  };

  const save = (event?: FormEvent) => {
    event?.preventDefault();
    if (busy) return;
    const trimmed = clampStatusText(text);
    let expiresAtMs: number | null = null;
    if (expiry === "30m" || expiry === "1h" || expiry === "today") {
      expiresAtMs = statusExpiryAtMs(expiry, nowMs ?? Date.now());
    } else if (expiry === "custom") {
      const custom = customExpiryAtMs(date, canonicalTime);
      if (custom === null) {
        setCustomError(formatMessage("presence.statusDialog.invalidDateTime"));
        return;
      }
      if (custom < (nowMs ?? Date.now())) {
        setCustomError(formatMessage("presence.statusDialog.pastDateTime"));
        return;
      }
      expiresAtMs = custom;
    }
    setCustomError(null);
    if (emoji.trim() === "" && trimmed === "") {
      void commit(clearCustomStatusWrite(declared), formatMessage(customStatusClearFailureKey()));
      return;
    }
    void commit(
      {
        status: declared,
        statusEmoji: emoji.trim() === "" ? null : emoji,
        statusText: trimmed === "" ? null : trimmed,
        statusExpiresAtMs: expiresAtMs,
      },
      formatMessage(customStatusFailureKey())
    );
  };

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (mutation.isPending) return;
          onOpenChange(next);
        }}
      >
        <DialogContent
          opener={opener}
          data-testid="set-status-dialog"
          className={cn(
            "gap-3 overflow-hidden p-4",
            expiry === "custom" && "max-w-pane-calendar"
          )}
        >
          <div className="flex shrink-0 flex-col gap-1">
            <DialogTitle>{formatMessage(CUSTOM_STATUS_DIALOG_TITLE_KEY)}</DialogTitle>
            <DialogDescription>{formatMessage(CUSTOM_STATUS_DIALOG_DESCRIPTION_KEY)}</DialogDescription>
          </div>

          <form
            className="flex min-h-0 flex-1 flex-col gap-3"
            onSubmit={save}
            noValidate
          >
            <div
              className="scrollbar-visible flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto"
              data-testid="set-status-dialog-body"
            >
              {offline && (
                <InlineBanner
                  tone="neutral"
                  message={<BlockedReason frame="changeStatus" />}
                  testId="set-status-offline"
                />
              )}
              {failed && (
                <InlineBanner message={failed} testId="set-status-error" />
              )}

              <div className="flex min-w-0 flex-col gap-1">
                <div className="flex items-baseline justify-between gap-2">
                  <label htmlFor={textId} className="text-meta text-ink-muted">
                    {formatMessage("presence.statusDialog.optionalTextLabel", {
                      label: formatMessage(CUSTOM_STATUS_TEXT_LABEL_KEY),
                      count: CUSTOM_STATUS_TEXT_MAX,
                    })}
                  </label>
                  {emoji ? (
                    <button
                      type="button"
                      disabled={busy}
                      className="rounded-sm text-meta text-ink-muted press hover:text-ink focus-visible:focus-ring disabled:opacity-50"
                      data-testid="set-status-emoji-clear"
                      onClick={() => {
                        setEmoji("");
                        textRef.current?.focus();
                      }}
                    >
                      {formatMessage(CUSTOM_STATUS_EMOJI_CLEAR_LABEL_KEY)}
                    </button>
                  ) : null}
                </div>
                <div
                  ref={fieldRef}
                  className="tap-target flex h-field items-center gap-1 rounded-lg border border-line-strong pl-1 pr-1 has-[:focus-visible]:focus-ring"
                >
                  <button
                    ref={emojiButtonRef}
                    type="button"
                    disabled={busy}
                    aria-label={formatMessage(CUSTOM_STATUS_EMOJI_LABEL_KEY)}
                    aria-haspopup="dialog"
                    aria-expanded={pickerOpen}
                    data-testid="set-status-emoji"
                    className="flex size-7 shrink-0 items-center justify-center rounded-md text-body press-instant-fill hover:bg-surface-hover active:bg-surface-pressed focus-visible:bg-surface-hover disabled:cursor-not-allowed disabled:opacity-50"
                    onClick={() => setPickerOpen(true)}
                  >
                    {emoji ? (
                      <span aria-hidden="true">{emoji}</span>
                    ) : (
                      <Smile aria-hidden="true" className="size-4 text-ink-muted" />
                    )}
                  </button>
                  <input
                    ref={textRef}
                    id={textId}
                    type="text"
                    value={text}
                    maxLength={CUSTOM_STATUS_TEXT_MAX}
                    disabled={busy}
                    placeholder={formatMessage(CUSTOM_STATUS_TEXT_PLACEHOLDER_KEY)}
                    onChange={(event) => setText(event.target.value)}
                    className="h-full min-w-0 flex-1 bg-transparent px-1 text-label text-ink focus-visible:outline-none placeholder:text-ink-muted disabled:cursor-not-allowed disabled:opacity-50"
                    data-testid="set-status-text"
                  />
                  {text !== "" || emoji !== "" ? (
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={formatMessage(CUSTOM_STATUS_FIELD_CLEAR_LABEL_KEY)}
                      data-testid="set-status-text-clear"
                      className="flex size-7 shrink-0 items-center justify-center rounded-full text-ink-muted press-instant-fill hover:bg-surface-hover hover:text-ink active:bg-surface-pressed focus-visible:bg-surface-hover disabled:opacity-50"
                      onClick={() => {
                        setText("");
                        setEmoji("");
                        textRef.current?.focus();
                      }}
                    >
                      <X aria-hidden="true" className="size-4" />
                    </button>
                  ) : null}
                </div>
              </div>

              {text === "" ? (
                <div
                  className="flex flex-col"
                  role="group"
                  aria-label={formatMessage("presence.statusDialog.presetsLabel")}
                  data-testid="set-status-presets"
                >
                  {CUSTOM_STATUS_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      disabled={busy}
                      data-testid={`set-status-preset-${preset.id}`}
                      className="tap-target flex min-h-control items-center gap-3 rounded-md px-2 text-left text-label text-ink press-instant-fill hover:bg-surface-hover active:bg-surface-pressed focus-visible:focus-ring disabled:cursor-not-allowed disabled:opacity-50"
                      onClick={() => {
                        setEmoji(preset.emoji);
                        setText(formatMessage(preset.labelKey));
                        setExpiry(preset.expiry);
                        setCustomError(null);
                        textRef.current?.focus();
                      }}
                    >
                      <span aria-hidden="true" className="w-5 shrink-0 text-center">
                        {preset.emoji}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{formatMessage(preset.labelKey)}</span>
                      <span className="shrink-0 text-meta text-ink-muted">
                        {expiryLabel(formatMessage, preset.expiry)}
                      </span>
                    </button>
                  ))}
                </div>
              ) : null}

              <div className="flex min-w-0 flex-col gap-1">
                <label
                  id={expiryLabelId}
                  htmlFor={expiryId}
                  className="text-meta text-ink-muted"
                >
                  {formatMessage(CUSTOM_STATUS_EXPIRY_LABEL_KEY)}
                </label>
                <ListboxSelect
                  id={expiryId}
                  aria-labelledby={expiryLabelId}
                  value={expiry}
                  disabled={busy}
                  side="top"
                  data-testid="set-status-expiry"
                  placeholder={formatMessage(EXPIRY_PLACEHOLDER_KEY)}
                  options={STATUS_EXPIRY_OPTIONS.map((option) => ({
                    value: option.id,
                    label: formatMessage(option.labelKey),
                  }))}
                  onValueChange={(next) => {
                    setExpiry(next);
                    setCustomError(null);
                  }}
                />
              </div>

              {expiry === "custom" ? (
                <div className="flex min-w-0 flex-col gap-4 sm:flex-row sm:items-start">
                  <Calendar
                    value={date}
                    onValueChange={(nextDate) => {
                      setDate(nextDate);
                      setCustomError(null);
                    }}
                    minAtMs={minAtMs}
                    nowMs={clock}
                    disabled={busy}
                    invalid={dateInvalid}
                    gridLabel={formatMessage("presence.statusDialog.dateLabel")}
                    prevMonthLabel={formatMessage("common.calendar.prevMonth")}
                    nextMonthLabel={formatMessage("common.calendar.nextMonth")}
                    testIdPrefix="set-status-custom"
                    panelTestId="set-status-custom-date"
                  />
                  <TimePicker
                    value={time}
                    onValueChange={(nextTime) => {
                      setTime(nextTime);
                      setCustomError(null);
                    }}
                    day={parsedDay}
                    minAtMs={minAtMs}
                    nowMs={clock}
                    disabled={busy}
                    invalid={timeInvalid}
                    label={formatMessage("presence.statusDialog.timeLabel")}
                    listLabel={formatMessage("common.calendar.timeList")}
                    inputId={timeId}
                    inputTestId="set-status-custom-time"
                    listTestId="set-status-custom-time-list"
                    optionTestIdPrefix="set-status-custom-time-option"
                    onInvalidBlur={() =>
                      setCustomError(formatMessage("presence.statusDialog.invalidDateTime"))
                    }
                    className="min-w-0 flex-1"
                  />
                </div>
              ) : null}
            </div>

            <div
              className={cn(
                "flex shrink-0 flex-col gap-2",
                expiry === "custom" ? "border-t border-line pt-3" : "pt-1"
              )}
              data-testid="set-status-dialog-footer"
            >
              {customError ? (
                <p
                  className="text-meta text-danger"
                  role="alert"
                  data-testid="set-status-custom-error"
                >
                  {customError}
                </p>
              ) : null}
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  data-testid="set-status-cancel"
                  onClick={() => onOpenChange(false)}
                >
                  {formatMessage(CUSTOM_STATUS_CANCEL_LABEL_KEY)}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={busy || !canClear}
                  data-testid="set-status-clear"
                  onClick={() =>
                    void commit(
                      clearCustomStatusWrite(declared),
                      formatMessage(customStatusClearFailureKey())
                    )
                  }
                >
                  {formatMessage(CUSTOM_STATUS_CLEAR_LABEL_KEY)}
                </Button>
                <Button
                  type="submit"
                  disabled={busy}
                  data-testid="set-status-save"
                >
                  {mutation.isPending
                    ? formatMessage(CUSTOM_STATUS_SAVING_LABEL_KEY)
                    : formatMessage(CUSTOM_STATUS_SAVE_LABEL_KEY)}
                </Button>
              </div>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <EmojiPickerDialog
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        onPick={(picked) => setEmoji(picked)}
        opener={textRef.current}
        anchor={fieldRef.current}
        side="bottom"
        purpose="status"
        testId="set-status-emoji-picker"
      />
    </>
  );
}

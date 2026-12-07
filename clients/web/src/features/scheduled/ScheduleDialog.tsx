import { useId, useRef, useState, type FormEvent } from "react";
import { SCHEDULED_COPY, type ScheduledPlainKey, type ScheduledRef } from "@momo/core/features/scheduled/copy";
import type { ScheduledErrorLine } from "@momo/core/features/scheduled/errors";
import {
  formatScheduledAt,
  scheduledPresets,
  scheduledZoneLine,
  sendAtFromInputs,
  sendAtInputs,
  sendAtProblemRef,
  validateSendAt,
} from "@momo/core/features/scheduled/presets";
import { SCHEDULED_MAX_LEAD_MS, SCHEDULED_MIN_LEAD_MS } from "@momo/core/features/scheduled/types";
import {
  calendarInstantParts,
  formatCalendarDayAria,
  formatCalendarTimeSlot,
  isCalendarDayInRange,
  parseCalendarDayKey,
  parseTimeValue,
  type CalendarRange,
} from "@momo/core/lib/calendar";
import { Button } from "@/design/ui/button";
import { Calendar, TimePicker, type CalendarHandle } from "@/design/ui/calendar";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  type DialogFocusTarget,
} from "@/design/ui/dialog";
import { useLocaleService } from "@/i18n/useLocaleService";

// Reading this as: confirm dialog for a scheduled send time (mockup 7 D7), opened from the
// composer's send menu and from the scheduled list, internal team users on web+Tauri,
// density 7/10, motion 2/10.

// =============================================================================
// 보낼 시각을 고르는 대화상자 (시안 7 D7 · #6492, UI 명세 1.4, ADR-0208 D2·D9).
//
// 한 컴포넌트가 세 번 쓰인다.
//   create  「보낼 시각 고르기」: 프리셋 아래 「직접 고르기…」, 그리고 **프리셋 요청이 실패했을 때** 같은 시각이
//           채워진 채 열려 오류 줄이 이유를 말한다(명세 0.5).
//   change  「보낼 시각 바꾸기」 · 확인 「변경하기」: 대기 행의 「시간 바꾸기」.
//   rearm   「다시 예약하기」: 보내지 못한 행의 「다시 예약」.
//
// 구성(시안 7 D7):
//   폭 560(`max-w-pane-calendar`) · 안쪽 24(`p-6`).
//   머리(제목 · 설명) → 스크롤 몸(받는 곳 카드 · 빠른 시각 칩 · 앱 달력 + 시각 칸과 30분 목록) →
//   발치(굵은 결과 문장 또는 오류 `role="alert"` · 시간대 줄 · 모델 지정 안내 · 「취소」「예약하기」).
//   창 높이 600에서는 가운데 몸만 스크롤되고 두 단추가 가려지지 않는다.
//
// - 처음 값은 부르는 쪽이 정한다(새 예약은 내일 오전 9:00, 행은 그 행의 시각, 명세 0.6). 열리면 초점은
//   달력의 고른 날이다.
// - 고를 수 있는 범위는 지금 + 60초 ~ 120일(서버 계약 그대로). 범위 밖 날과 시각은 흐리고 고를 수 없다.
// - 결과 문장은 `sendAtFromInputs`가 내는 **실제로 걸릴 시각**에서 굵게 그린다. 서머타임 시작의 빈 현지
//   시각(02:30 → 03:30)은 앞으로 밀린 실제 시각을 보여 준다(명세 0.2).
// - 요청이 나는 동안(`pending`)은 Esc·바깥 누름으로 닫히지 않고 확인 단추는 `busy`다.
// =============================================================================

export type ScheduleDialogMode = "create" | "change" | "rearm";

export interface ScheduleDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: ScheduleDialogMode;
  /** 닫힐 때 초점이 돌아갈 곳(▾ 단추나 행의 단추). */
  opener: DialogFocusTarget | null;
  /** 어디로 가는 글인가: 채널은 「#일반」, DM은 「{이름}과의 대화」. */
  placeLabel: string;
  /** 글 미리보기. 첨부만 있는 예약은 빈 문자열이다. */
  preview: string;
  /** 처음 시각. 열려 있는 동안 바뀌지 않는 값이어야 한다. */
  initialAtMs: number;
  /** 쓰기가 날고 있다. */
  pending: boolean;
  /** 서버나 호출부가 말하는 오류. 대화상자가 열린 채 이유를 말한다. */
  error: ScheduledErrorLine | null;
  offline: boolean;
  /**
   * 서버가 예약을 껐다(앞선 쓰기가 503 `scheduler_disabled`, `useScheduled`의 5분 기억). 「예약하기」가 흐리고 이유와 다음 행동이
   * 오류 줄 자리에 선다(명세 0.5 ③).
   */
  unavailable?: boolean;
  /** 열린 행의 잠금(`editLock`). 생략하면 열려 있다. */
  lock?: "open" | "tooLate" | "gone";
  /** 이 글에 모델 지정(`routing`)이 켜져 있다: 예약에는 담기지 않는다고 한 줄 말한다(ADR-0208 D1, 명세 0.4). */
  routingNote?: boolean;
  onCommit: (atMs: number) => void;
  /**
   * 닫힌 뒤 초점이 갈 곳을 호출부가 정하려 할 때(`preventDefault`). 행이 구획을 옮겨 가서 열었던 단추가 사라지는
   * 「다시 예약」이 쓴다. 생략하면 `opener`로 돌아간다.
   */
  onCloseAutoFocus?: (event: Event) => void;
  /** 시험이 시계를 고정한다. */
  nowMs?: number;
}

const TITLES: Record<ScheduleDialogMode, ScheduledPlainKey> = {
  create: SCHEDULED_COPY.dialog.title,
  change: SCHEDULED_COPY.dialog.titleChange,
  rearm: SCHEDULED_COPY.dialog.titleRearm,
};

export function ScheduleDialog({
  open,
  onOpenChange,
  mode,
  opener,
  placeLabel,
  preview,
  initialAtMs,
  pending,
  error,
  offline,
  unavailable = false,
  lock = "open",
  routingNote = false,
  onCommit,
  onCloseAutoFocus,
  nowMs,
}: ScheduleDialogProps) {
  const locale = useLocaleService();
  const { formatMessage } = locale;
  const { formatLocale, hourCycle } = locale.context;
  const timeId = useId();
  const calendarRef = useRef<CalendarHandle>(null);

  const [seed, setSeed] = useState(() => ({ open, initialAtMs }));
  const [date, setDate] = useState(() => (open ? sendAtInputs(initialAtMs).date : ""));
  const [time, setTime] = useState(() => (open ? sendAtInputs(initialAtMs).time : ""));
  const [localError, setLocalError] = useState<ScheduledRef | null>(null);

  if (seed.open !== open || (open && seed.initialAtMs !== initialAtMs)) {
    setSeed({ open, initialAtMs });
    if (open) {
      const inputs = sendAtInputs(initialAtMs);
      setDate(inputs.date);
      setTime(inputs.time);
      setLocalError(null);
    }
  }

  const now = nowMs ?? Date.now();
  const minAtMs = now + SCHEDULED_MIN_LEAD_MS;
  const maxAtMs = now + SCHEDULED_MAX_LEAD_MS;
  const range: CalendarRange = { minAtMs, maxAtMs };

  const parsedDay = parseCalendarDayKey(date);
  const parsedTime = parseTimeValue(time);
  const canonicalTime = parsedTime?.value ?? time;
  const atMs = sendAtFromInputs(date, canonicalTime);

  const presets = scheduledPresets(locale, now);
  const sentence =
    atMs === null
      ? ""
      : formatMessage(SCHEDULED_COPY.dialog.preview, { when: formatScheduledAt(locale, atMs, now).full });
  const zoneRef = scheduledZoneLine(atMs ?? initialAtMs);
  const zone = formatMessage(zoneRef.key, zoneRef.values as never);
  const locked = lock !== "open";
  const busy = pending || offline || locked || unavailable;
  const fieldsDisabled = pending || offline || unavailable;

  // 오류 줄 자리는 결과 문장 자리와 같다: 잠금 > 오프라인 > 예약을 끈 서버 > 호출부의 오류 > 확인 전 검증.
  const shown: ScheduledErrorLine | null = locked
    ? { text: { key: lock === "tooLate" ? SCHEDULED_COPY.error.tooLate : SCHEDULED_COPY.errors.alreadySent } }
    : offline
      ? { text: { key: SCHEDULED_COPY.dialog.offline } }
      : unavailable
        ? {
            text: { key: SCHEDULED_COPY.disabled.unavailable.reason },
            next: { key: SCHEDULED_COPY.disabled.unavailable.next },
          }
        : (error ?? (localError === null ? null : { text: localError }));

  const fieldErrorKey =
    !locked && !offline && !unavailable
      ? (error?.text.key ?? localError?.key ?? null)
      : null;
  const isRangeOrInputError =
    fieldErrorKey === SCHEDULED_COPY.dialog.errSoon ||
    fieldErrorKey === SCHEDULED_COPY.dialog.errFar ||
    fieldErrorKey === SCHEDULED_COPY.dialog.errInvalid;
  const dayValid = parsedDay !== null && isCalendarDayInRange(parsedDay, range);
  const dateInvalid = isRangeOrInputError && !dayValid;
  const timeInvalid =
    isRangeOrInputError &&
    (parsedTime === null ||
      (dayValid &&
        (atMs === null ||
          validateSendAt(atMs, now) !== null ||
          fieldErrorKey === SCHEDULED_COPY.dialog.errSoon ||
          fieldErrorKey === SCHEDULED_COPY.dialog.errFar)));

  const commit = (event?: FormEvent) => {
    event?.preventDefault();
    if (busy) return;
    const chosen = sendAtFromInputs(date, canonicalTime);
    const problem = validateSendAt(chosen, nowMs ?? Date.now());
    if (problem !== null || chosen === null) {
      setLocalError(sendAtProblemRef(problem ?? "invalid"));
      return;
    }
    setLocalError(null);
    onCommit(chosen);
  };

  const commitLabel = formatMessage(
    mode === "change" ? SCHEDULED_COPY.dialog.commitChange : SCHEDULED_COPY.dialog.commit
  );
  const savingLabel = formatMessage(mode === "change" ? SCHEDULED_COPY.edit.saving : SCHEDULED_COPY.dialog.saving);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // 요청이 나는 동안은 Esc도 바깥 누름도 닫지 않는다. 결과를 모르는 채 화면이 사라지면 안 된다.
        if (pending) return;
        onOpenChange(next);
      }}
    >
      <DialogContent
        opener={opener}
        data-testid="schedule-dialog"
        className="max-w-pane-calendar gap-4 overflow-hidden p-6"
        onOpenAutoFocus={(event) => {
          if (calendarRef.current?.focusSelectedDay()) {
            event.preventDefault();
          }
        }}
        {...(onCloseAutoFocus === undefined ? {} : { onCloseAutoFocus })}
      >
        <div className="flex shrink-0 flex-col gap-1">
          <DialogTitle>{formatMessage(TITLES[mode])}</DialogTitle>
          <DialogDescription className="break-keep">
            {formatMessage(SCHEDULED_COPY.dialog.description)}
          </DialogDescription>
        </div>

        <form className="flex min-h-0 flex-1 flex-col gap-4" onSubmit={commit} noValidate>
          <div
            className="scrollbar-visible flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto"
            data-testid="schedule-dialog-body"
          >
            <div
              className="flex min-w-0 flex-col gap-1 rounded-lg bg-surface-muted px-3 py-2"
              data-testid="schedule-dialog-recipient"
            >
              <p className="min-w-0 truncate text-meta font-semibold text-ink" data-testid="schedule-dialog-place">
                {placeLabel}
              </p>
              {preview !== "" && (
                <p className="line-clamp-2 break-keep text-meta text-ink-muted" data-testid="schedule-dialog-preview">
                  {preview}
                </p>
              )}
            </div>

            <div
              className="flex flex-wrap gap-2"
              role="group"
              aria-label={formatMessage(SCHEDULED_COPY.dialog.quickPresets)}
              data-testid="schedule-dialog-presets"
            >
              {presets.map((preset) => {
                const active = atMs !== null && atMs === preset.atMs;
                const parts = calendarInstantParts(preset.atMs);
                const presetTime = formatCalendarTimeSlot(
                  parts.hour,
                  parts.minute,
                  formatLocale,
                  hourCycle
                );
                const presetDayLabel = formatMessage(preset.labelKey);
                const presetAria = formatMessage(SCHEDULED_COPY.dialog.presetAria, {
                  label: presetDayLabel,
                  time: presetTime,
                  date: formatCalendarDayAria(parts, formatLocale),
                });
                return (
                  <Button
                    key={preset.id}
                    type="button"
                    size="sm"
                    variant={active ? "default" : "secondary"}
                    disabled={fieldsDisabled}
                    aria-pressed={active}
                    aria-label={presetAria}
                    data-active={active ? "true" : undefined}
                    data-testid={`schedule-dialog-preset-${preset.id}`}
                    onClick={() => {
                      const next = sendAtInputs(preset.atMs);
                      setDate(next.date);
                      setTime(next.time);
                      setLocalError(null);
                    }}
                  >
                    <span data-numeric>
                      {formatMessage(SCHEDULED_COPY.preset.labelTime, {
                        label: presetDayLabel,
                        time: presetTime,
                      })}
                    </span>
                  </Button>
                );
              })}
            </div>

            <div className="flex min-w-0 flex-col gap-4 sm:flex-row sm:items-start">
              <Calendar
                ref={calendarRef}
                value={date}
                onValueChange={(nextDate) => {
                  setDate(nextDate);
                  setLocalError(null);
                }}
                minAtMs={minAtMs}
                maxAtMs={maxAtMs}
                nowMs={now}
                disabled={fieldsDisabled}
                invalid={dateInvalid}
                gridLabel={formatMessage(SCHEDULED_COPY.dialog.date)}
                prevMonthLabel={formatMessage("common.calendar.prevMonth")}
                nextMonthLabel={formatMessage("common.calendar.nextMonth")}
                testIdPrefix="schedule-dialog"
              />
              <TimePicker
                value={time}
                onValueChange={(nextTime) => {
                  setTime(nextTime);
                  setLocalError(null);
                }}
                day={parsedDay}
                minAtMs={minAtMs}
                maxAtMs={maxAtMs}
                nowMs={now}
                disabled={fieldsDisabled}
                invalid={timeInvalid}
                label={formatMessage(SCHEDULED_COPY.dialog.time)}
                listLabel={formatMessage("common.calendar.timeList")}
                inputId={timeId}
                inputTestId="schedule-dialog-time"
                listTestId="schedule-dialog-time-list"
                optionTestIdPrefix="schedule-dialog-time-option"
                className="min-w-0 flex-1"
              />
            </div>
          </div>

          <div
            className="flex shrink-0 flex-col gap-3 border-t border-line pt-4"
            data-testid="schedule-dialog-footer"
          >
            <div className="flex min-w-0 flex-col gap-1">
              {shown !== null ? (
                <div className="flex flex-col gap-1" role="alert" data-testid="schedule-dialog-error">
                  <p className="break-keep text-body font-semibold text-danger">
                    {formatMessage(shown.text.key, shown.text.values as never)}
                  </p>
                  {shown.next !== undefined && (
                    <p className="break-keep text-meta text-ink-muted">
                      {formatMessage(shown.next.key, shown.next.values as never)}
                    </p>
                  )}
                </div>
              ) : (
                <p
                  className="text-body font-semibold text-ink"
                  aria-live="polite"
                  data-numeric
                  data-testid="schedule-dialog-result"
                >
                  {sentence === "" ? "\u00a0" : sentence}
                </p>
              )}
              <p className="text-meta text-ink-muted" data-testid="schedule-dialog-zone">
                {zone}
              </p>
              {routingNote && (
                <p className="break-keep text-meta text-ink-muted" data-testid="schedule-dialog-routing-note">
                  {formatMessage(SCHEDULED_COPY.menu.routingNote)}
                </p>
              )}
            </div>

            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="secondary"
                data-testid="schedule-dialog-cancel"
                disabled={pending}
                onClick={() => onOpenChange(false)}
              >
                {formatMessage(SCHEDULED_COPY.dialog.cancel)}
              </Button>
              <Button
                type="submit"
                disabled={offline || locked || unavailable}
                busy={pending}
                data-testid="schedule-dialog-commit"
              >
                {pending ? savingLabel : commitLabel}
              </Button>
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

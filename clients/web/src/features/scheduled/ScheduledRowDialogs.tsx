import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { SCHEDULED_COPY, type ScheduledRef } from "@momo/core/features/scheduled/copy";
import type { ScheduledErrorLine } from "@momo/core/features/scheduled/errors";
import { isScheduledStub } from "@momo/core/features/scheduled/events";
import { reviewAttachmentsRef } from "@momo/core/features/scheduled/model";
import {
  formatScheduledAt,
  formatScheduledClock,
  scheduledZoneLine,
  sendAtFromInputs,
  sendAtInputs,
  sendAtProblemRef,
  validateSendAt,
} from "@momo/core/features/scheduled/presets";
import { editBodyProblem, scheduledPatch } from "@momo/core/features/scheduled/request";
import {
  SCHEDULED_MAX_LEAD_MS,
  SCHEDULED_MIN_LEAD_MS,
  type ScheduledMessage,
  type ScheduledPatch,
} from "@momo/core/features/scheduled/types";
import {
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
import { Skeleton } from "@/features/common/States";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useLocaleService } from "@/i18n/useLocaleService";

// Reading this as: edit / confirm dialogs for one scheduled message (edit follows mockup 11 X10 + 7 D7),
// opened from the scheduled list, internal team users on web+Tauri, density 7/10, motion 2/10.

// =============================================================================
// 목록의 행 하나에 거는 대화상자 셋 (UI 명세 1.7·1.8, ADR-0208 D9·D14, 시안 11 X10 · #6578).
//
//   고치기        글 칸 + 접힌 시각 한 줄(「시각 바꾸기」를 누르면 공용 달력 · 시각 목록이 펴진다).
//                 **글만 고칠 때는 어떤 행이든 `sendAtMs`를 보내지 않는다**(시각을 펴서 실제로 바꿨을 때만
//                 싣는다: 안 건드렸는데 보내면 마감이 가까운 대기 행은 `send_at_too_soon`이 되고, 실패 행은
//                 시각을 주면 되살아나 대기 50개에 센다). `sessions_ended` 행의 고치기에는 시각 칸과
//                 「시각 바꾸기」가 없다: 시각을 주면 행이 되살아나 내용 확인을 비켜 간다.
//   지우기        되돌릴 수 없는 확인.
//   내용 확인     **`sessions_ended` 행이 한 번 눌러 나가지 않게 하는 문이다**(ADR-0208 D14): 로그인이 끝나서 멈춘 예약이
//                 계정을 되찾은 뒤 말없이 나가면 멈춘 의미가 없다. 본문 전체·첨부 이름·채널·시각을 보인 **뒤에만**
//                 「지금 보내기」·「다시 예약」이 서버를 부른다. 본문이 아직 없으면(이벤트로만 안 행) 그 둘은 서지
//                 않는다: 보지 못한 것을 보내게 할 수 없다.
//
// 이 파일의 대화상자는 쓰지 않는다. 고른 것을 호출부(`ScheduledRoute`)로 올릴 뿐이고 쓰기 길과 그 실패 문장은
// 호출부가 갖는다. 요청이 나는 동안(`pending`)은 Esc·바깥 누름으로 닫히지 않고, 열려 있는 동안 행이 마감 30초 안에
// 들거나 이미 나가면(`lock`) 저장을 잠그고 해당 문장을 말한다.
// =============================================================================

/** 오류 줄. 잠금 > 호출부의 오류 순이다. */
function ErrorLines({
  line,
  testId,
  emphasis = false,
}: {
  line: ScheduledErrorLine | null;
  testId?: string;
  /** 새 예약 상자(`ScheduleDialog`)와 같은 15px 굵은 발치 오류 표기(`text-body font-semibold`). */
  emphasis?: boolean;
}) {
  const formatMessage = useFormatMessage();
  if (line === null) return null;
  return (
    <div className="flex flex-col gap-1" role="alert" data-testid={testId}>
      <p
        className={
          emphasis
            ? "break-keep text-body font-semibold text-danger"
            : "break-keep text-meta text-danger"
        }
      >
        {formatMessage(line.text.key, line.text.values as never)}
      </p>
      {line.next !== undefined && (
        <p className="break-keep text-meta text-ink-muted">{formatMessage(line.next.key, line.next.values as never)}</p>
      )}
    </div>
  );
}

function lockLine(lock: "open" | "tooLate" | "gone"): ScheduledErrorLine | null {
  if (lock === "tooLate") return { text: { key: SCHEDULED_COPY.error.tooLate } };
  if (lock === "gone") return { text: { key: SCHEDULED_COPY.errors.alreadySent } };
  return null;
}

// ---- 고치기 ------------------------------------------------------------------------------------

export interface ScheduledEditDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  opener: DialogFocusTarget | null;
  /** 지금의 행. 열린 뒤 행이 사라졌으면 `undefined`(`lock: "gone"`). */
  row: ScheduledMessage | undefined;
  placeLabel: string;
  /** 시각 칸을 세우는가(`rowActions().editHasTime`: `sessions_ended` 행은 아니다). */
  hasTime: boolean;
  pending: boolean;
  error: ScheduledErrorLine | null;
  offline: boolean;
  lock: "open" | "tooLate" | "gone";
  onCommit: (patch: ScheduledPatch) => void;
  /** 닫힌 뒤 초점을 호출부가 정한다(행이 구획을 옮겨 열었던 단추가 사라졌을 때). 생략하면 열었던 단추로 돌아간다. */
  onCloseAutoFocus?: (event: Event) => void;
  nowMs?: number;
}

export function ScheduledEditDialog({
  open,
  onOpenChange,
  opener,
  row,
  placeLabel,
  hasTime,
  pending,
  error,
  offline,
  lock,
  onCommit,
  onCloseAutoFocus,
  nowMs,
}: ScheduledEditDialogProps) {
  const locale = useLocaleService();
  const { formatMessage } = locale;
  const localeContext = locale.context;
  const formatClock = useCallback(
    (hour: number, minute: number) =>
      formatScheduledClock({ context: localeContext, formatMessage }, hour, minute),
    [localeContext, formatMessage]
  );
  const bodyId = useId();
  const timeId = useId();
  const calendarRef = useRef<CalendarHandle>(null);
  const focusCalendarOnExpandRef = useRef(false);

  const [seedId, setSeedId] = useState<string | null>(() => (open && row !== undefined ? row.id : null));
  const [initialTimeInputs, setInitialTimeInputs] = useState<{ date: string; time: string }>(() =>
    open && row !== undefined ? sendAtInputs(row.sendAtMs) : { date: "", time: "" }
  );
  const [body, setBody] = useState(() => (open && row !== undefined ? (row.body ?? "") : ""));
  const [date, setDate] = useState(() => initialTimeInputs.date);
  const [time, setTime] = useState(() => initialTimeInputs.time);
  const [timeExpanded, setTimeExpanded] = useState(false);
  const [touched, setTouched] = useState(false);
  const [localError, setLocalError] = useState<ScheduledRef | null>(null);
  // 한글 조합 중의 Esc는 대화상자를 닫지 않는다(조합을 취소하는 키다).
  const composing = useRef(false);

  if (!open && seedId !== null) {
    setSeedId(null);
    setTimeExpanded(false);
  } else if (open && row !== undefined && seedId !== row.id) {
    const inputs = sendAtInputs(row.sendAtMs);
    setSeedId(row.id);
    setInitialTimeInputs(inputs);
    setBody(row.body ?? "");
    setDate(inputs.date);
    setTime(inputs.time);
    setTimeExpanded(false);
    setTouched(false);
    setLocalError(null);
  }

  useLayoutEffect(() => {
    if (!open || !hasTime || !timeExpanded || !focusCalendarOnExpandRef.current) return;
    focusCalendarOnExpandRef.current = false;
    calendarRef.current?.focusSelectedDay();
  }, [open, hasTime, timeExpanded]);

  const now = nowMs ?? Date.now();
  const minAtMs = now + SCHEDULED_MIN_LEAD_MS;
  const maxAtMs = now + SCHEDULED_MAX_LEAD_MS;
  const range: CalendarRange = { minAtMs, maxAtMs };

  const parsedDay = parseCalendarDayKey(date);
  const parsedTime = parseTimeValue(time, {
    hourCycle: localeContext.hourCycle,
    locale: localeContext.formatLocale,
  });
  const canonicalTime = parsedTime?.value ?? time;
  const pickedAtMs = sendAtFromInputs(date, canonicalTime);

  const locked = lock !== "open";
  const busy = pending || offline || locked;
  const fieldsDisabled = pending || offline;

  // 시각을 펴고 실제로 바꿨을 때만 `sendAtMs` 후보가 된다. 펴지 않았거나 바꾸지 않았으면 싣지 않는다.
  const timeChanged =
    hasTime &&
    timeExpanded &&
    touched &&
    (date !== initialTimeInputs.date || canonicalTime !== initialTimeInputs.time);

  const displayAtMs = hasTime && timeExpanded && touched ? pickedAtMs : (row?.sendAtMs ?? null);
  const expandedSentence =
    displayAtMs === null
      ? ""
      : formatMessage(SCHEDULED_COPY.dialog.preview, {
          when: formatScheduledAt(locale, displayAtMs, now).full,
        });
  const zoneRef = scheduledZoneLine(displayAtMs ?? row?.sendAtMs ?? now);
  const shown: ScheduledErrorLine | null =
    lockLine(lock) ??
    (offline
      ? { text: { key: SCHEDULED_COPY.dialog.offline } }
      : (error ?? (localError === null ? null : { text: localError })));

  const fieldErrorKey =
    !locked && !offline
      ? (error?.text.key ?? localError?.key ?? null)
      : null;
  const isRangeOrInputError =
    fieldErrorKey === SCHEDULED_COPY.dialog.errSoon ||
    fieldErrorKey === SCHEDULED_COPY.dialog.errFar ||
    fieldErrorKey === SCHEDULED_COPY.dialog.errInvalid;
  const dayValid = parsedDay !== null && isCalendarDayInRange(parsedDay, range);
  const dateInvalid = hasTime && timeExpanded && isRangeOrInputError && !dayValid;
  const timeInvalid =
    hasTime &&
    timeExpanded &&
    isRangeOrInputError &&
    (parsedTime === null ||
      (dayValid &&
        (pickedAtMs === null ||
          validateSendAt(pickedAtMs, now) !== null ||
          fieldErrorKey === SCHEDULED_COPY.dialog.errSoon ||
          fieldErrorKey === SCHEDULED_COPY.dialog.errFar)));

  const commit = (event?: FormEvent) => {
    event?.preventDefault();
    if (busy || row === undefined) return;
    if (editBodyProblem(row, body) === "empty") {
      setLocalError({ key: SCHEDULED_COPY.errors.emptyMessage });
      return;
    }
    let sendAtMs: number | undefined;
    if (timeChanged) {
      const picked = sendAtFromInputs(date, canonicalTime);
      const problem = validateSendAt(picked, nowMs ?? Date.now());
      if (problem !== null || picked === null) {
        setLocalError(sendAtProblemRef(problem ?? "invalid"));
        return;
      }
      sendAtMs = picked;
    }
    // 바뀐 것만 싣는다: 글만 고치면 `sendAtMs`가 없고, 아무것도 안 바뀌었으면 요청이 없다.
    const patch = scheduledPatch(row, { body, ...(sendAtMs === undefined ? {} : { sendAtMs }) });
    if (patch === null) {
      onOpenChange(false);
      return;
    }
    setLocalError(null);
    onCommit(patch);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (pending) return;
        onOpenChange(next);
      }}
    >
      <DialogContent
        opener={opener}
        data-testid="scheduled-edit-dialog"
        className="max-w-pane-calendar gap-3 overflow-hidden p-6"
        {...(onCloseAutoFocus === undefined ? {} : { onCloseAutoFocus })}
        onEscapeKeyDown={(event) => {
          if (composing.current) event.preventDefault();
        }}
      >
        <div className="flex shrink-0 flex-col gap-1">
          <DialogTitle>{formatMessage(SCHEDULED_COPY.edit.title)}</DialogTitle>
          <p className="min-w-0 truncate text-meta font-semibold text-ink" data-testid="scheduled-edit-place">
            {placeLabel}
          </p>
        </div>

        <form className="flex min-h-0 flex-1 flex-col gap-3" onSubmit={commit} noValidate>
          <div
            className="scrollbar-visible flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto"
            data-testid="scheduled-edit-scroll"
          >
            <div className="flex min-w-0 flex-col gap-1">
              <label htmlFor={bodyId} className="sr-only">
                {formatMessage(SCHEDULED_COPY.review.bodyLabel)}
              </label>
              <textarea
                id={bodyId}
                value={body}
                rows={4}
                disabled={fieldsDisabled}
                onChange={(event) => {
                  setBody(event.target.value);
                  setLocalError(null);
                }}
                onCompositionStart={() => {
                  composing.current = true;
                }}
                onCompositionEnd={() => {
                  composing.current = false;
                }}
                className="scrollbar-visible tap-target w-full resize-y rounded-lg border border-line-strong bg-transparent px-3 py-2 text-body text-ink placeholder:text-ink-muted focus-visible:focus-ring disabled:cursor-not-allowed disabled:opacity-50"
                data-testid="scheduled-edit-body"
              />
              {/* 보이는 한 줄이 곧 이 대화상자의 설명이다: 숨은 설명과 같은 문장을 두 번 두면 낭독이 두 번 읽는다. */}
              <DialogDescription className="break-keep text-meta" data-testid="scheduled-edit-attach-note">
                {formatMessage(SCHEDULED_COPY.edit.attachNote)}
              </DialogDescription>
            </div>

            {hasTime &&
              (timeExpanded ? (
                <div
                  className="flex min-w-0 flex-col gap-4 sm:flex-row sm:items-start"
                  data-testid="scheduled-edit-picker"
                >
                  <Calendar
                    ref={calendarRef}
                    value={date}
                    onValueChange={(nextDate) => {
                      setDate(nextDate);
                      setTouched(true);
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
                    testIdPrefix="scheduled-edit"
                  />
                  <TimePicker
                    value={time}
                    onValueChange={(nextTime) => {
                      setTime(nextTime);
                      setTouched(true);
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
                    inputTestId="scheduled-edit-time"
                    listTestId="scheduled-edit-time-list"
                    optionTestIdPrefix="scheduled-edit-time-option"
                    formatTime={formatClock}
                    onInvalidBlur={() => {
                      setTouched(true);
                      setLocalError(sendAtProblemRef("invalid"));
                    }}
                    className="min-w-0 flex-1"
                  />
                </div>
              ) : (
                <div
                  className="flex min-w-0 items-center gap-3 rounded-lg border border-line-strong px-3 py-2"
                  data-testid="scheduled-edit-when-row"
                >
                  <div className="flex min-w-0 flex-1 flex-col">
                    {row !== undefined && (
                      <span
                        className="text-label font-semibold text-ink"
                        data-numeric
                        data-testid="scheduled-edit-when"
                      >
                        {formatMessage(SCHEDULED_COPY.dialog.preview, {
                          when: formatScheduledAt(locale, row.sendAtMs, now).full,
                        })}
                      </span>
                    )}
                    {/* 시각을 고르는 자리는 시간대를 늘 적는다(명세 0.2). */}
                    <span className="text-meta text-ink-muted" data-testid="scheduled-edit-zone">
                      {formatMessage(zoneRef.key, zoneRef.values as never)}
                    </span>
                  </div>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={busy}
                    className="shrink-0"
                    data-testid="scheduled-edit-change-time"
                    onClick={() => {
                      focusCalendarOnExpandRef.current = true;
                      setTimeExpanded(true);
                    }}
                  >
                    {formatMessage(SCHEDULED_COPY.edit.changeTime)}
                  </Button>
                </div>
              ))}
          </div>

          <div className="flex shrink-0 flex-col gap-3" data-testid="scheduled-edit-footer">
            {hasTime && timeExpanded ? (
              <div
                className="flex min-w-0 flex-col gap-1 border-t border-line pt-3"
                data-testid="scheduled-edit-summary"
              >
                {shown !== null ? (
                  <ErrorLines line={shown} testId="scheduled-edit-error" emphasis />
                ) : (
                  <p
                    className="text-body font-semibold text-ink"
                    aria-live="polite"
                    data-numeric
                    data-testid="scheduled-edit-result"
                  >
                    {expandedSentence === "" ? "\u00a0" : expandedSentence}
                  </p>
                )}
                <p className="text-meta text-ink-muted" data-testid="scheduled-edit-zone">
                  {formatMessage(zoneRef.key, zoneRef.values as never)}
                </p>
              </div>
            ) : (
              <ErrorLines line={shown} testId="scheduled-edit-error" emphasis />
            )}

            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="secondary"
                disabled={pending}
                data-testid="scheduled-edit-cancel"
                onClick={() => onOpenChange(false)}
              >
                {formatMessage(SCHEDULED_COPY.dialog.cancel)}
              </Button>
              <Button
                type="submit"
                disabled={offline || locked}
                busy={pending}
                data-testid="scheduled-edit-commit"
              >
                {formatMessage(pending ? SCHEDULED_COPY.edit.saving : SCHEDULED_COPY.edit.commit)}
              </Button>
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---- 지우기 ------------------------------------------------------------------------------------

export function ScheduledDeleteDialog({
  open,
  onOpenChange,
  opener,
  pending,
  error,
  offline,
  onConfirm,
  onCloseAutoFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  opener: DialogFocusTarget | null;
  pending: boolean;
  error: ScheduledErrorLine | null;
  offline: boolean;
  onConfirm: () => void;
  /** 지운 행의 다음 행으로 초점을 보내려고 호출부가 가로챈다. 생략하면 열었던 단추로 돌아간다. */
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const formatMessage = useFormatMessage();
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (pending) return;
        onOpenChange(next);
      }}
    >
      <DialogContent
        opener={opener}
        data-testid="scheduled-delete-dialog"
        className="gap-3 p-4"
        {...(onCloseAutoFocus === undefined ? {} : { onCloseAutoFocus })}
      >
        <DialogTitle>{formatMessage(SCHEDULED_COPY.delete.title)}</DialogTitle>
        <DialogDescription className="break-keep">{formatMessage(SCHEDULED_COPY.delete.body)}</DialogDescription>
        <ErrorLines line={offline ? { text: { key: SCHEDULED_COPY.dialog.offline } } : error} />
        <div className="flex justify-end gap-2 pt-1">
          <Button
            type="button"
            variant="secondary"
            disabled={pending}
            data-testid="scheduled-delete-cancel"
            onClick={() => onOpenChange(false)}
          >
            {formatMessage(SCHEDULED_COPY.dialog.cancel)}
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={offline}
            aria-busy={pending || undefined}
            data-testid="scheduled-delete-confirm"
            onClick={onConfirm}
          >
            {pending && <Loader2 aria-hidden="true" className="spinner-busy" />}
            {formatMessage(pending ? SCHEDULED_COPY.delete.pending : SCHEDULED_COPY.delete.confirm)}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ---- 내용 확인 (`sessions_ended`) -------------------------------------------------------------------

export interface ScheduledReviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  opener: DialogFocusTarget | null;
  row: ScheduledMessage | undefined;
  placeLabel: string;
  /** 작업이 나는 중인 단추. */
  pending: "sendNow" | "delete" | null;
  error: ScheduledErrorLine | null;
  offline: boolean;
  onSendNow: () => void;
  onRearm: () => void;
  onDelete: () => void;
  /** 보내거나 지운 행의 다음 행으로 초점을 보내려고 호출부가 가로챈다. 생략하면 열었던 단추로 돌아간다. */
  onCloseAutoFocus?: (event: Event) => void;
  nowMs?: number;
}

export function ScheduledReviewDialog({
  open,
  onOpenChange,
  opener,
  row,
  placeLabel,
  pending,
  error,
  offline,
  onSendNow,
  onRearm,
  onDelete,
  onCloseAutoFocus,
  nowMs,
}: ScheduledReviewDialogProps) {
  const locale = useLocaleService();
  const { formatMessage } = locale;
  const titleRef = useRef<HTMLHeadingElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmLabelId = useId();
  const [confirming, setConfirming] = useState(false);
  const backToDelete = useRef(false);
  const now = nowMs ?? Date.now();
  const busy = pending !== null;
  // 본문을 아직 못 읽었다(이벤트로만 안 행): 보지 못한 것을 보내거나 다시 걸게 하지 않는다.
  const loading = row === undefined || isScheduledStub(row);

  useEffect(() => {
    if (!open) setConfirming(false);
  }, [open]);
  useEffect(() => {
    if (confirming) cancelRef.current?.focus();
    else if (backToDelete.current) {
      backToDelete.current = false;
      deleteRef.current?.focus();
    }
  }, [confirming]);

  const attachmentsRef = row === undefined ? null : reviewAttachmentsRef(row);
  const attachments =
    attachmentsRef === null ? null : formatMessage(attachmentsRef.key, attachmentsRef.values as never);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        onOpenChange(next);
      }}
    >
      <DialogContent
        opener={opener}
        data-testid="scheduled-review-dialog"
        className="gap-3 p-4"
        {...(onCloseAutoFocus === undefined ? {} : { onCloseAutoFocus })}
        // 열리면 초점은 제목이다(명세 1.8). 본문 스크롤 영역이 첫 탭 정거장이다.
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          titleRef.current?.focus();
        }}
        // 지우기 확인이 서 있는 동안 Esc는 확인만 취소하고 초점을 「지우기」로 되돌린다. 한 번 더 누르면 닫힌다.
        onEscapeKeyDown={(event) => {
          if (!confirming) return;
          event.preventDefault();
          backToDelete.current = true;
          setConfirming(false);
        }}
      >
        <DialogTitle ref={titleRef} tabIndex={-1} className="focus-visible:focus-ring">
          {formatMessage(SCHEDULED_COPY.review.title)}
        </DialogTitle>
        <DialogDescription className="break-keep">{formatMessage(SCHEDULED_COPY.review.body)}</DialogDescription>

        <div className="flex min-w-0 flex-col gap-1">
          <p className="min-w-0 truncate text-meta font-semibold text-ink" data-testid="scheduled-review-place">
            {placeLabel}
          </p>
          {loading ? (
            <Skeleton ready={false} rows={3} className="py-1" />
          ) : (
            <div
              // 본문 전체. 길면 이 상자만 스크롤하고(탭 정거장이다) 대화상자는 늘지 않는다.
              //
              // `scrollbar-visible`이 이 상자의 안전장치다: macOS의 오버레이 스크롤바는 스크롤을 **시작해야** 보여서,
              // 넘치는 상자가 열리는 순간에는 맨 아래 줄이 곧 글의 끝으로 읽힌다(design-review #4215 H1: 본문 65줄 중
              // 13줄만 보이는 상자가 막대도 페이드도 없이 끝났다). 이 대화상자는 「본문 전체를 보기 전에는 나가지
              // 않는다」(ADR-0208 D14)의 문이라 사람이 일부만 보고 「지금 보내기」를 누르는 길이 바로 이 결함이다.
              // 막대가 자리를 차지해 항상 보인다(`tokens.css`의 `scrollbar-visible`, 컨텍스트 메뉴·`ArtifactCard`와 같은 처방).
              tabIndex={0}
              role="region"
              aria-label={formatMessage(SCHEDULED_COPY.review.bodyLabel)}
              className="scrollbar-visible max-h-pane overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-line px-3 py-2 text-body text-ink focus-visible:focus-ring"
              data-testid="scheduled-review-body"
            >
              {row.body ?? ""}
            </div>
          )}
          {attachments !== null && (
            <p className="break-keep text-meta text-ink-muted" data-testid="scheduled-review-attachments">
              {attachments}
            </p>
          )}
          {row !== undefined && (
            <p className="text-meta text-ink-muted" data-numeric data-testid="scheduled-review-when">
              {formatMessage(SCHEDULED_COPY.review.when, { when: formatScheduledAt(locale, row.sendAtMs, now).full })}
            </p>
          )}
        </div>

        <ErrorLines line={offline ? { text: { key: SCHEDULED_COPY.dialog.offline } } : error} />

        {confirming ? (
          // 푸터가 확인 줄로 바뀐다(대화상자는 겹치지 않는다). 그룹 이름이 「예약을 지울까요?」라서 초점이 「취소」에
          // 닿을 때 그룹 이름과 단추 이름이 함께 읽힌다(새로 붙는 `aria-live`에 기대지 않는다).
          <div
            role="group"
            aria-labelledby={confirmLabelId}
            className="flex min-w-0 flex-col gap-2"
            data-testid="scheduled-review-confirm"
          >
            <p id={confirmLabelId} className="text-body font-semibold text-ink">
              {formatMessage(SCHEDULED_COPY.delete.title)}
            </p>
            <p className="break-keep text-meta text-ink-muted">{formatMessage(SCHEDULED_COPY.delete.body)}</p>
            <div className="flex justify-end gap-2 pt-1">
              <Button
                ref={cancelRef}
                type="button"
                variant="secondary"
                disabled={busy}
                data-testid="scheduled-review-confirm-cancel"
                onClick={() => {
                  backToDelete.current = true;
                  setConfirming(false);
                }}
              >
                {formatMessage(SCHEDULED_COPY.dialog.cancel)}
              </Button>
              <Button
                type="button"
                variant="destructive"
                disabled={offline}
                aria-busy={pending === "delete" || undefined}
                data-testid="scheduled-review-confirm-delete"
                onClick={onDelete}
              >
                {pending === "delete" && <Loader2 aria-hidden="true" className="spinner-busy" />}
                {formatMessage(pending === "delete" ? SCHEDULED_COPY.delete.pending : SCHEDULED_COPY.delete.confirm)}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap justify-between gap-2 pt-1">
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              data-testid="scheduled-review-close"
              onClick={() => onOpenChange(false)}
            >
              {formatMessage(SCHEDULED_COPY.review.close)}
            </Button>
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                ref={deleteRef}
                type="button"
                variant="secondary"
                disabled={busy}
                data-testid="scheduled-review-delete"
                onClick={() => setConfirming(true)}
              >
                {formatMessage(SCHEDULED_COPY.action.delete)}
              </Button>
              {/* 본문을 보이기 전에는 이 둘이 서지 않는다(ADR-0208 D14). 로딩 중에는 흐리다. */}
              <Button
                type="button"
                variant="secondary"
                disabled={loading || busy || offline}
                data-testid="scheduled-review-rearm"
                onClick={onRearm}
              >
                {formatMessage(SCHEDULED_COPY.action.rearm)}
              </Button>
              <Button
                type="button"
                disabled={loading || busy || offline}
                aria-busy={pending === "sendNow" || undefined}
                data-testid="scheduled-review-send-now"
                onClick={onSendNow}
              >
                {pending === "sendNow" && <Loader2 aria-hidden="true" className="spinner-busy" />}
                {formatMessage(pending === "sendNow" ? SCHEDULED_COPY.list.sending : SCHEDULED_COPY.action.sendNow)}
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

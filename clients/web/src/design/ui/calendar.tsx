import * as React from "react";
import { Check, ChevronLeft, ChevronRight } from "lucide-react";
import {
  addCalendarMonths,
  buildTimeSlots,
  calendarDayFromMs,
  calendarDayKey,
  calendarMonthOf,
  calendarMonthWeeks,
  calendarWeekday,
  formatCalendarDayAria,
  formatCalendarMonthHeading,
  formatCalendarTimeSlot,
  formatCalendarWeekdays,
  isCalendarMonthInRange,
  isSameCalendarDay,
  moveCalendarDay,
  moveCalendarMonth,
  parseCalendarDayKey,
  parseTimeValue,
  type CalendarDay,
  type CalendarMonth,
  type CalendarRange,
} from "@momo/core/lib/calendar";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { Input } from "@/design/ui/input";
import { useLocaleService } from "@/i18n/useLocaleService";

// Reading this as: shared app-drawn calendar grid and 30-minute time picker primitives for
// schedule, reminder, pause, and status dialogs on web+Tauri, density 7/10, motion 2/10.

// =============================================================================
// 앱이 그리는 달력(`Calendar`)과 30분 시각 고르개(`TimePicker`) (시안 7 D7 · #6492).
//
// 브라우저 기본 `<input type="date">` · `<input type="time">` 팝업 대신 앱 토큰으로 그리는
// 공용 부품이다. 예약 대화 상자(`ScheduleDialog`)가 먼저 쓰고, 뒤따를 알림 다시 받기 ·
// 일시 중지 · 상태 만료 대화 상자(사4)도 같은 부품을 가져다 쓴다.
//
// ## 계약
// - 계산은 코어 `@momo/core/lib/calendar`가 진다. 달 · 요일 · 시각 · 날 낭독 문자는
//   `LocaleService`의 언어(`formatLocale` · `weekStartsOn` · `hourCycle`)와 `Intl`에서 내며
//   손으로 적은 달 · 요일 이름은 0개다.
// - 달력 날 칸은 정사각 36px(`size-calendar-day`)이고, 격자는 테두리 없이 7 × 36 = 252px다.
//   앞뒤 다른 달의 날은 흐린 숫자(`text-ink-muted opacity-55`)로 보이고 범위 안이면 눌러 그 달로
//   넘어간다. 오늘은 날 칸 안쪽 1px 테두리(`inset-ring inset-ring-line-strong`) +
//   `aria-current="date"` 1개, 고른 날은 잉크 채움(`bg-primary text-on-primary`) +
//   `aria-selected="true"` 1개다(오늘이 고른 날이면 잉크 채움이 이긴다).
// - 범위 밖(`[minAtMs, maxAtMs]` 바깥) 날과 시각은 흐리고(`disabled:opacity-50`) 고를 수 없다.
// - 키보드: 달력 격자는 로빙 탭인덱스(고른 날 1칸만 `tabIndex=0`)라 Tab 한 번으로 시각 칸으로
//   넘어간다. 격자 안에서는 ← → ↑ ↓ · PageUp / PageDown · Home / End로 이동하며, 30분 목록
//   틀(`role="listbox"`)과 항목 모두 `tabIndex=-1`(시각 입력 칸에서 ↑/↓ 이동 또는 클릭)이라
//   실제 브라우저(Chromium · WebKit)에서도 Tab 정지점을 늘리지 않는다.
// =============================================================================

export interface CalendarHandle {
  /** 고른 날(없거나 잠겼으면 격자의 활성 탭 정지 칸)로 초점을 옮긴다. 성공하면 `true`. */
  focusSelectedDay: () => boolean;
}

export interface CalendarProps {
  /** 고른 날(`YYYY-MM-DD`). 비거나 틀리면 선택 없음. */
  value: string;
  onValueChange: (nextDateKey: string) => void;
  /** 고를 수 있는 절대 시각 하한 · 상한(UTC epoch ms, 양 끝 포함). */
  minAtMs?: number;
  maxAtMs?: number;
  /** 「오늘」 기준 시각(epoch ms). 생략하면 `Date.now()`. */
  nowMs?: number;
  disabled?: boolean;
  /** 날짜 오류 시 위험 테두리(`border-danger`)와 `aria-invalid="true"`. */
  invalid?: boolean;
  /** 격자 접근성 이름(사전 키에서 푼 글). */
  gridLabel: string;
  /** 이전 달 · 다음 달 단추 접근성 이름(사전 키에서 푼 글). */
  prevMonthLabel: string;
  nextMonthLabel: string;
  className?: string;
  /** `data-testid` 접두사(`<prefix>-calendar` · `<prefix>-day-YYYY-MM-DD` 등). */
  testIdPrefix?: string;
}

export const Calendar = React.forwardRef<CalendarHandle, CalendarProps>(
  (
    {
      value,
      onValueChange,
      minAtMs,
      maxAtMs,
      nowMs,
      disabled = false,
      invalid = false,
      gridLabel,
      prevMonthLabel,
      nextMonthLabel,
      className,
      testIdPrefix,
    },
    ref
  ) => {
    const localeService = useLocaleService();
    const { formatLocale, weekStartsOn } = localeService.context;
    const monthHeadingId = React.useId();
    const gridRef = React.useRef<HTMLDivElement>(null);
    const pendingFocusKeyRef = React.useRef<string | null>(null);

    const today = React.useMemo(
      () => calendarDayFromMs(nowMs ?? Date.now()),
      [nowMs]
    );
    const selectedDay = React.useMemo(() => parseCalendarDayKey(value), [value]);
    const range: CalendarRange | undefined = React.useMemo(
      () =>
        minAtMs === undefined && maxAtMs === undefined
          ? undefined
          : { minAtMs, maxAtMs },
      [minAtMs, maxAtMs]
    );

    const [viewMonth, setViewMonth] = React.useState<CalendarMonth>(() =>
      calendarMonthOf(selectedDay ?? today)
    );
    const prevValueRef = React.useRef(value);
    React.useEffect(() => {
      if (value === prevValueRef.current) return;
      prevValueRef.current = value;
      const parsed = parseCalendarDayKey(value);
      if (parsed !== null) {
        setViewMonth(calendarMonthOf(parsed));
      }
    }, [value]);

    const weeks = React.useMemo(
      () => calendarMonthWeeks(viewMonth, { weekStartsOn, today, range }),
      [viewMonth, weekStartsOn, today, range]
    );
    const weekdays = React.useMemo(
      () => formatCalendarWeekdays(formatLocale, weekStartsOn),
      [formatLocale, weekStartsOn]
    );
    const monthHeading = React.useMemo(
      () => formatCalendarMonthHeading(viewMonth, formatLocale),
      [viewMonth, formatLocale]
    );

    const prevMonth = React.useMemo(() => addCalendarMonths(viewMonth, -1), [viewMonth]);
    const nextMonth = React.useMemo(() => addCalendarMonths(viewMonth, 1), [viewMonth]);
    const canPrevMonth = isCalendarMonthInRange(prevMonth, range);
    const canNextMonth = isCalendarMonthInRange(nextMonth, range);

    // 격자 안의 유일한 `tabIndex=0` 칸: 보이는 달 안의 고른 날 → 오늘 → 첫 활성 날(없으면 앞뒤 달 활성 날).
    const tabStopKey = React.useMemo(() => {
      const flat = weeks.flat();
      const inMonth = flat.filter((cell) => !cell.outsideMonth);
      if (selectedDay !== null) {
        const hit = inMonth.find((cell) => isSameCalendarDay(cell.day, selectedDay) && !cell.disabled);
        if (hit !== undefined) return hit.key;
      }
      const todayCell = inMonth.find((cell) => cell.isToday && !cell.disabled);
      if (todayCell !== undefined) return todayCell.key;
      const firstInMonth = inMonth.find((cell) => !cell.disabled);
      if (firstInMonth !== undefined) return firstInMonth.key;
      return flat.find((cell) => !cell.disabled)?.key ?? null;
    }, [weeks, selectedDay]);

    React.useEffect(() => {
      const key = pendingFocusKeyRef.current;
      if (key === null) return;
      const button = gridRef.current?.querySelector<HTMLButtonElement>(
        `button[data-calendar-day="${key}"]:not(:disabled)`
      );
      if (button) {
        pendingFocusKeyRef.current = null;
        button.focus();
      }
    }, [value, viewMonth]);

    React.useImperativeHandle(
      ref,
      () => ({
        focusSelectedDay() {
          if (disabled) return false;
          const grid = gridRef.current;
          if (!grid) return false;
          const preferred =
            value !== ""
              ? grid.querySelector<HTMLButtonElement>(
                  `button[data-calendar-day="${value}"]:not(:disabled)`
                )
              : null;
          const target =
            preferred ??
            grid.querySelector<HTMLButtonElement>('button[role="gridcell"][tabindex="0"]:not(:disabled)') ??
            grid.querySelector<HTMLButtonElement>('button[role="gridcell"]:not(:disabled)');
          if (!target) return false;
          target.focus({ preventScroll: true });
          return true;
        },
      }),
      [disabled, value]
    );

    const moveTo = (target: CalendarDay | null) => {
      if (target === null) return;
      const key = calendarDayKey(target);
      pendingFocusKeyRef.current = key;
      setViewMonth(calendarMonthOf(target));
      onValueChange(key);
    };

    const handleDayKeyDown = (
      event: React.KeyboardEvent<HTMLButtonElement>,
      day: CalendarDay
    ) => {
      if (disabled) return;
      const firstDow = weekStartsOn % 7;
      const col = (calendarWeekday(day) - firstDow + 7) % 7;
      switch (event.key) {
        case "ArrowLeft":
          event.preventDefault();
          moveTo(moveCalendarDay(day, -1, range));
          break;
        case "ArrowRight":
          event.preventDefault();
          moveTo(moveCalendarDay(day, 1, range));
          break;
        case "ArrowUp":
          event.preventDefault();
          moveTo(moveCalendarDay(day, -7, range));
          break;
        case "ArrowDown":
          event.preventDefault();
          moveTo(moveCalendarDay(day, 7, range));
          break;
        case "PageUp":
          event.preventDefault();
          moveTo(moveCalendarMonth(day, -1, range));
          break;
        case "PageDown":
          event.preventDefault();
          moveTo(moveCalendarMonth(day, 1, range));
          break;
        case "Home":
          event.preventDefault();
          moveTo(moveCalendarDay(day, -col, range));
          break;
        case "End":
          event.preventDefault();
          moveTo(moveCalendarDay(day, 6 - col, range));
          break;
        case "Enter":
        case " ":
          event.preventDefault();
          onValueChange(calendarDayKey(day));
          break;
        default:
          break;
      }
    };

    const id = (suffix: string) =>
      testIdPrefix ? `${testIdPrefix}-${suffix}` : undefined;

    return (
      <div
        data-value={value}
        data-invalid={invalid ? "true" : undefined}
        data-testid={id("calendar-panel")}
        className={cn(
          "flex w-fit shrink-0 flex-col gap-2",
          invalid && "rounded-lg inset-ring inset-ring-danger",
          className
        )}
      >
        <div className="flex items-center justify-between gap-2 pl-2">
          <div
            id={monthHeadingId}
            aria-live="polite"
            className="text-label font-semibold text-ink"
            data-testid={id("month-heading")}
          >
            {monthHeading}
          </div>
          <div className="flex items-center gap-0.5">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              disabled={disabled || !canPrevMonth}
              aria-label={prevMonthLabel}
              data-testid={id("prev-month")}
              onClick={() => setViewMonth(prevMonth)}
            >
              <ChevronLeft aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              disabled={disabled || !canNextMonth}
              aria-label={nextMonthLabel}
              data-testid={id("next-month")}
              onClick={() => setViewMonth(nextMonth)}
            >
              <ChevronRight aria-hidden="true" />
            </Button>
          </div>
        </div>

        <div
          ref={gridRef}
          role="grid"
          aria-label={gridLabel}
          aria-describedby={monthHeadingId}
          aria-invalid={invalid || undefined}
          data-testid={id("calendar")}
          className="flex flex-col"
        >
          <div role="row" className="grid grid-cols-7">
            {weekdays.map((weekday) => (
              <div
                key={weekday.weekday}
                role="columnheader"
                aria-label={weekday.long}
                className="flex h-7 w-calendar-day items-center justify-center text-meta font-medium text-ink-muted"
              >
                {weekday.short}
              </div>
            ))}
          </div>

          {weeks.map((week, weekIndex) => (
            <div key={weekIndex} role="row" className="grid grid-cols-7">
              {week.map((cell) => {
                const selected =
                  selectedDay !== null && isSameCalendarDay(cell.day, selectedDay);
                const cellDisabled = disabled || cell.disabled;
                const isTabStop = !disabled && cell.key === tabStopKey;
                const dayAria = formatCalendarDayAria(cell.day, formatLocale);
                return (
                  <button
                    key={cell.key}
                    type="button"
                    role="gridcell"
                    tabIndex={isTabStop ? 0 : -1}
                    disabled={cellDisabled}
                    aria-selected={selected}
                    aria-current={cell.isToday ? "date" : undefined}
                    aria-label={dayAria}
                    data-calendar-day={cell.key}
                    data-today={cell.isToday ? "true" : undefined}
                    data-selected={selected ? "true" : undefined}
                    data-outside-month={cell.outsideMonth ? "true" : undefined}
                    data-testid={id(`day-${cell.key}`)}
                    onClick={() => {
                      if (cellDisabled) return;
                      if (cell.outsideMonth) {
                        setViewMonth(calendarMonthOf(cell.day));
                      }
                      onValueChange(cell.key);
                    }}
                    onKeyDown={(event) => handleDayKeyDown(event, cell.day)}
                    className={cn(
                      "relative inline-flex size-calendar-day items-center justify-center rounded-full text-label press focus-visible:focus-ring disabled:pointer-events-none disabled:opacity-50",
                      selected
                        ? "bg-primary font-semibold text-on-primary hover:opacity-90 focus-ring-on-primary"
                        : cell.outsideMonth
                          ? "text-ink-muted opacity-55 hover:bg-surface-hover active:bg-surface-pressed"
                          : "text-ink hover:bg-surface-hover active:bg-surface-pressed",
                      cell.isToday && !selected && "inset-ring inset-ring-line-strong"
                    )}
                  >
                    <span data-numeric>{cell.day.day}</span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    );
  }
);
Calendar.displayName = "Calendar";

// ---- 시각 칸과 30분 목록 -----------------------------------------------------------------------

export interface TimePickerProps {
  /** 24시간 `HH:MM` 또는 사용자가 입력 중인 시각 문자열. */
  value: string;
  onValueChange: (nextTime: string) => void;
  /** 고른 날. 이 날의 벽시계로 30분 목록과 범위 안팎을 계산한다. */
  day: CalendarDay | null;
  minAtMs?: number;
  maxAtMs?: number;
  /** 기준 시각(epoch ms). `day`가 비었을 때 목록 계산의 보조 기준이다. */
  nowMs?: number;
  /** 분 간격. 기본 30분. */
  stepMinutes?: number;
  disabled?: boolean;
  /** 시각 오류 시 위험 테두리(`border-danger`)와 `aria-invalid="true"`. */
  invalid?: boolean;
  /** 시각 칸 라벨(사전 키에서 푼 글). */
  label: string;
  /** 30분 목록 접근성 이름(사전 키에서 푼 글). */
  listLabel: string;
  placeholder?: string;
  inputId?: string;
  inputTestId?: string;
  listTestId?: string;
  optionTestIdPrefix?: string;
  className?: string;
}

export function TimePicker({
  value,
  onValueChange,
  day,
  minAtMs,
  maxAtMs,
  nowMs,
  stepMinutes = 30,
  disabled = false,
  invalid = false,
  label,
  listLabel,
  placeholder,
  inputId,
  inputTestId,
  listTestId,
  optionTestIdPrefix,
  className,
}: TimePickerProps) {
  const localeService = useLocaleService();
  const { formatLocale, hourCycle } = localeService.context;
  const reactId = React.useId();
  const resolvedInputId = inputId ?? `${reactId}-input`;
  const listId = `${reactId}-list`;
  const listRef = React.useRef<HTMLDivElement>(null);
  const [inputFocused, setInputFocused] = React.useState(false);

  const effectiveDay = React.useMemo(
    () => day ?? calendarDayFromMs(nowMs ?? Date.now()),
    [day, nowMs]
  );
  const range: CalendarRange | undefined = React.useMemo(
    () =>
      minAtMs === undefined && maxAtMs === undefined
        ? undefined
        : { minAtMs, maxAtMs },
    [minAtMs, maxAtMs]
  );
  const slots = React.useMemo(
    () => buildTimeSlots(effectiveDay, { stepMinutes, range }),
    [effectiveDay, stepMinutes, range]
  );

  const parsedValue = React.useMemo(() => parseTimeValue(value), [value]);
  const normalizedValue = parsedValue?.value ?? null;
  const activeSlot = React.useMemo(
    () => slots.find((slot) => slot.value === normalizedValue) ?? null,
    [slots, normalizedValue]
  );
  const formattedValue = React.useMemo(
    () =>
      parsedValue === null
        ? value
        : formatCalendarTimeSlot(
            parsedValue.hour,
            parsedValue.minute,
            formatLocale,
            hourCycle
          ),
    [parsedValue, value, formatLocale, hourCycle]
  );
  const resolvedPlaceholder = React.useMemo(() => {
    if (placeholder !== undefined) return placeholder;
    return inputFocused
      ? "09:00"
      : formatCalendarTimeSlot(9, 0, formatLocale, hourCycle);
  }, [placeholder, inputFocused, formatLocale, hourCycle]);
  const displayValue = inputFocused ? value : formattedValue;

  const optionId = (slotValue: string) => `${reactId}-opt-${slotValue.replace(":", "-")}`;

  // 바깥 대화 상자 몸(`schedule-dialog-body`)을 굴리지 않고 목록 안에서만 `scrollTop`을 직접 옮긴다.
  // 고른 시각 줄이 목록 가운데쯤 오도록 맞춰 앞뒤 줄이 함께 보이게 한다(H2 · M5).
  React.useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const targetValue =
      activeSlot?.value ?? slots.find((slot) => !slot.disabled)?.value ?? null;
    if (targetValue === null) return;
    const option = list.querySelector<HTMLElement>(`[data-time-slot="${targetValue}"]`);
    if (!option) return;
    if (list.clientHeight <= 0 || option.offsetHeight <= 0) return;
    const centered = option.offsetTop - (list.clientHeight - option.offsetHeight) / 2;
    const maxScroll = Math.max(0, list.scrollHeight - list.clientHeight);
    list.scrollTop = Math.max(0, Math.min(maxScroll, Math.round(centered)));
  }, [activeSlot?.value, slots]);

  const stepSlot = (direction: 1 | -1) => {
    const enabledSlots = slots.filter((slot) => !slot.disabled);
    if (enabledSlots.length === 0) return;
    const currentIndex =
      normalizedValue === null
        ? -1
        : enabledSlots.findIndex((slot) => slot.value === normalizedValue);
    if (currentIndex >= 0) {
      const nextIndex = Math.min(
        enabledSlots.length - 1,
        Math.max(0, currentIndex + direction)
      );
      onValueChange(enabledSlots[nextIndex]!.value);
      return;
    }
    if (parsedValue !== null) {
      const currentMinutes = parsedValue.hour * 60 + parsedValue.minute;
      if (direction === 1) {
        const after = enabledSlots.find(
          (slot) => slot.hour * 60 + slot.minute > currentMinutes
        );
        onValueChange((after ?? enabledSlots[enabledSlots.length - 1])!.value);
      } else {
        const before = [...enabledSlots]
          .reverse()
          .find((slot) => slot.hour * 60 + slot.minute < currentMinutes);
        onValueChange((before ?? enabledSlots[0])!.value);
      }
      return;
    }
    onValueChange(
      direction === 1
        ? enabledSlots[0]!.value
        : enabledSlots[enabledSlots.length - 1]!.value
    );
  };

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (disabled) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      stepSlot(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      stepSlot(-1);
    }
  };

  return (
    <div className={cn("flex min-w-0 flex-col gap-2", className)}>
      <div className="flex min-w-0 flex-col gap-1">
        <label htmlFor={resolvedInputId} className="text-meta font-medium text-ink-muted">
          {label}
        </label>
        <Input
          id={resolvedInputId}
          type="text"
          inputMode="numeric"
          aria-controls={listId}
          aria-invalid={invalid || undefined}
          value={displayValue}
          placeholder={resolvedPlaceholder}
          disabled={disabled}
          data-numeric
          data-value={normalizedValue ?? value}
          data-testid={inputTestId}
          className={cn(invalid && "border-danger")}
          onChange={(event) => onValueChange(event.target.value)}
          onFocus={() => setInputFocused(true)}
          onBlur={() => {
            setInputFocused(false);
            const parsed = parseTimeValue(value);
            if (parsed !== null && parsed.value !== value) {
              onValueChange(parsed.value);
            }
          }}
          onKeyDown={handleInputKeyDown}
        />
      </div>

      <div
        ref={listRef}
        id={listId}
        role="listbox"
        tabIndex={-1}
        aria-label={listLabel}
        data-testid={listTestId}
        className={cn(
          "scrollbar-visible relative flex h-calendar-list flex-col gap-px overflow-y-auto rounded-lg border bg-surface p-1",
          invalid ? "border-danger" : "border-line"
        )}
      >
        {slots.map((slot) => {
          const isSelected = normalizedValue === slot.value;
          const slotDisabled = disabled || slot.disabled;
          const slotLabel = formatCalendarTimeSlot(
            slot.hour,
            slot.minute,
            formatLocale,
            hourCycle
          );
          return (
            <button
              key={slot.value}
              id={optionId(slot.value)}
              type="button"
              role="option"
              tabIndex={-1}
              disabled={slotDisabled}
              aria-selected={isSelected}
              aria-disabled={slotDisabled || undefined}
              data-time-slot={slot.value}
              data-selected={isSelected ? "true" : undefined}
              data-testid={
                optionTestIdPrefix ? `${optionTestIdPrefix}-${slot.value}` : undefined
              }
              onClick={() => {
                if (slotDisabled) return;
                onValueChange(slot.value);
              }}
              className={cn(
                "flex h-control w-full shrink-0 items-center justify-between gap-2 rounded-md px-2 text-left text-label focus-visible:focus-ring disabled:cursor-not-allowed disabled:opacity-50",
                isSelected
                  ? "bg-surface-muted font-semibold text-ink hover:bg-surface-hover press-instant-fill active:bg-surface-pressed"
                  : "text-ink hover:bg-surface-hover press-instant-fill active:bg-surface-pressed"
              )}
            >
              <span className="truncate" data-numeric>
                {slotLabel}
              </span>
              {isSelected && <Check className="size-4 shrink-0 text-ink" aria-hidden="true" />}
            </button>
          );
        })}
      </div>
    </div>
  );
}

import * as React from "react";
import { Check, ChevronLeft, ChevronRight, Clock } from "lucide-react";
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
//   앞뒤 다른 달의 고를 수 있는 날은 옅은 글자(`text-ink-muted`, 밝게·어둡게 3:1 이상)로 보이고
//   누르면 그 달로 넘어가며 초점이 새 달의 같은 날로 따라온다. 오늘은 날 칸 안쪽 1px 테두리
//   (`inset-ring inset-ring-line-strong`) + `aria-current="date"` 1개, 고른 날은 잉크 채움
//   (`bg-primary text-on-primary`) + `aria-selected="true"` 1개다(오늘이 고른 날이면 잉크 채움이 이긴다).
// - 범위 밖(`[minAtMs, maxAtMs]` 바깥) 날과 시각은 `disabled:text-ink-muted disabled:opacity-50`으로
//   고를 수 있는 다른 달 날보다 더 흐리게 보이며 고를 수 없다.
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
  /** 바깥 패널 `data-testid`를 직접 정할 때(생략하면 `<testIdPrefix>-calendar-panel`). */
  panelTestId?: string;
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
      panelTestId,
    },
    ref
  ) => {
    const localeService = useLocaleService();
    const { formatLocale, weekStartsOn } = localeService.context;
    const monthHeadingId = React.useId();
    const gridRef = React.useRef<HTMLDivElement>(null);
    const pendingFocusKeyRef = React.useRef<string | null>(null);
    const suppressHoverOriginRef = React.useRef<{ x: number; y: number } | null>(null);
    const [suppressHover, setSuppressHover] = React.useState(false);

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
        button.focus({ preventScroll: true });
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
        data-testid={panelTestId ?? id("calendar-panel")}
        className={cn(
          "flex w-fit shrink-0 flex-col gap-2",
          invalid && "rounded-lg border border-danger p-2",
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
          <div className="flex items-center gap-px">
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
          data-suppress-hover={suppressHover ? "true" : undefined}
          data-testid={id("calendar")}
          className="flex flex-col"
          onPointerMove={(event) => {
            if (!suppressHover) return;
            const origin = suppressHoverOriginRef.current;
            if (origin === null || event.clientX !== origin.x || event.clientY !== origin.y) {
              suppressHoverOriginRef.current = null;
              setSuppressHover(false);
            }
          }}
          onPointerLeave={() => {
            if (!suppressHover) return;
            suppressHoverOriginRef.current = null;
            setSuppressHover(false);
          }}
        >
          <div role="row" className="grid grid-cols-7">
            {weekdays.map((weekday) => (
              <div
                key={weekday.weekday}
                role="columnheader"
                aria-label={weekday.long}
                className="flex h-control-sm w-calendar-day items-center justify-center text-meta font-medium text-ink-muted"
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
                    onClick={(event) => {
                      if (cellDisabled) return;
                      if (cell.outsideMonth) {
                        // 다른 달 날을 누르면 행이 바뀌어 단추가 다시 만들어지므로 새 달의 같은 날로
                        // 초점을 돌려주고(키보드 이동과 같은 길), 포인터가 남은 자리의 엉뚱한 날에
                        // 가리킴 표시가 서지 않게 포인터가 움직일 때까지 잠깐 숨긴다(#6522).
                        pendingFocusKeyRef.current = cell.key;
                        if (event.detail > 0) {
                          suppressHoverOriginRef.current = { x: event.clientX, y: event.clientY };
                          setSuppressHover(true);
                        }
                        setViewMonth(calendarMonthOf(cell.day));
                      }
                      onValueChange(cell.key);
                    }}
                    onKeyDown={(event) => handleDayKeyDown(event, cell.day)}
                    className={cn(
                      "relative inline-flex size-calendar-day items-center justify-center rounded-full text-label press focus-visible:focus-ring disabled:pointer-events-none disabled:text-ink-muted disabled:opacity-50",
                      selected
                        ? "bg-primary font-semibold text-on-primary hover:opacity-90 focus-ring-on-primary"
                        : cell.outsideMonth
                          ? cn(
                              "text-ink-muted active:bg-surface-pressed",
                              !suppressHover && "hover:bg-surface-hover"
                            )
                          : cn(
                              "text-ink active:bg-surface-pressed",
                              !suppressHover && "hover:bg-surface-hover"
                            ),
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
  /** 시각 표시 포매터. 생략하면 `LocaleService`의 `formatLocale` · `hourCycle` 기준 `formatCalendarTimeSlot`을 쓴다. */
  formatTime?: (hour: number, minute: number) => string;
  /** 칸을 떠날 때(blur) 시각을 풀 수 없으면(빈 값 · 모호한 입력 · 잘못된 표기) 즉시 알린다. */
  onInvalidBlur?: (rawValue: string) => void;
  className?: string;
}

/**
 * 목록(`list`) 자체의 높이가 아니라, 스크롤 · 잘림 조상(`schedule-dialog-body` 등)과 창 높이에
 * 잘린 **실제로 보이는 구간**을 `list` 내용 좌표계(`topOffset`, `height`)로 구한다(#6522).
 * 낮은 창(높이 600)에서 바깥 몸을 굴리지 않은 채 고른 시각 줄이 잘리지 않게 가운데를 잡는 데 쓴다.
 */
function visibleBandInList(list: HTMLElement): { topOffset: number; height: number } {
  const rect = list.getBoundingClientRect();
  if (rect.height <= 0) {
    return { topOffset: 0, height: list.clientHeight };
  }
  const scale = list.offsetHeight > 0 ? rect.height / list.offsetHeight : 1;
  const contentTop = rect.top + list.clientTop * scale;
  let clipTop = contentTop;
  let clipBottom = contentTop + list.clientHeight * scale;
  if (typeof window !== "undefined" && window.innerHeight > 0) {
    clipTop = Math.max(clipTop, 0);
    clipBottom = Math.min(clipBottom, window.innerHeight);
  }
  let parent = list.parentElement;
  while (parent && parent !== document.documentElement) {
    const overflowY = getComputedStyle(parent).overflowY;
    if (
      overflowY === "auto" ||
      overflowY === "scroll" ||
      overflowY === "hidden" ||
      overflowY === "clip"
    ) {
      const pRect = parent.getBoundingClientRect();
      if (pRect.height > 0) {
        const pScale = parent.offsetHeight > 0 ? pRect.height / parent.offsetHeight : 1;
        const pTop = pRect.top + parent.clientTop * pScale;
        const pBottom = pTop + parent.clientHeight * pScale;
        clipTop = Math.max(clipTop, pTop);
        clipBottom = Math.min(clipBottom, pBottom);
      }
    }
    parent = parent.parentElement;
  }
  const visibleHeight = (clipBottom - clipTop) / scale;
  if (visibleHeight <= 0) {
    return { topOffset: 0, height: list.clientHeight };
  }
  return {
    topOffset: Math.max(0, (clipTop - contentTop) / scale),
    height: Math.min(list.clientHeight, visibleHeight),
  };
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
  formatTime,
  onInvalidBlur,
  className,
}: TimePickerProps) {
  const localeService = useLocaleService();
  const { formatLocale, hourCycle } = localeService.context;
  const reactId = React.useId();
  const resolvedInputId = inputId ?? `${reactId}-input`;
  const listId = `${reactId}-list`;
  const listRef = React.useRef<HTMLDivElement>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const focusSnapshotRef = React.useRef<string | null>(null);
  const pointerFocusPendingRef = React.useRef(false);
  const lastCommittedRef = React.useRef<string | null>(null);
  const [inputFocused, setInputFocused] = React.useState(false);
  const [draft, setDraft] = React.useState("");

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

  const parseOptions = React.useMemo(
    () => ({ hourCycle, locale: formatLocale }),
    [hourCycle, formatLocale]
  );
  const parsedValue = React.useMemo(
    () => parseTimeValue(value, parseOptions),
    [value, parseOptions]
  );
  const normalizedValue = parsedValue?.value ?? null;
  const activeSlot = React.useMemo(
    () => slots.find((slot) => slot.value === normalizedValue) ?? null,
    [slots, normalizedValue]
  );
  const renderTime = React.useCallback(
    (hour: number, minute: number) =>
      formatTime
        ? formatTime(hour, minute)
        : formatCalendarTimeSlot(hour, minute, formatLocale, hourCycle),
    [formatTime, formatLocale, hourCycle]
  );
  const formattedValue = React.useMemo(
    () =>
      parsedValue === null
        ? value
        : renderTime(parsedValue.hour, parsedValue.minute),
    [parsedValue, value, renderTime]
  );
  const resolvedPlaceholder = React.useMemo(
    () => placeholder ?? renderTime(9, 0),
    [placeholder, renderTime]
  );
  const is12HourCycle = hourCycle === "h11" || hourCycle === "h12";

  // 초점이 남아 있는 동안 바깥에서 값이 바뀌면(예: 빠른 시각 칩 클릭) 초안도 새 표기로 맞춘다.
  if (inputFocused && lastCommittedRef.current !== null && value !== lastCommittedRef.current) {
    lastCommittedRef.current = value;
    setDraft(formattedValue);
  }
  const displayValue = inputFocused ? draft : formattedValue;

  const optionId = (slotValue: string) => `${reactId}-opt-${slotValue.replace(":", "-")}`;

  // 초점을 받을 때 화면에 보이는 표기 그대로 유지한 채 전체 선택해, Tab으로 들어와
  // 바로 새 시각을 치거나 자동 입력(`fill()`)할 때 앞 값과 이어 붙지 않고, 표기 그대로
  // 고칠 수도 있게 한다(#6522 · #6579).
  React.useLayoutEffect(() => {
    if (!inputFocused) {
      focusSnapshotRef.current = null;
      return;
    }
    const snapshot = focusSnapshotRef.current;
    if (snapshot === null) return;
    focusSnapshotRef.current = null;
    const input = inputRef.current;
    if (!input || document.activeElement !== input) return;
    if (input.value === snapshot) {
      input.select();
    }
  }, [inputFocused, displayValue]);

  // 바깥 대화 상자 몸(`schedule-dialog-body`)을 굴리지 않고 목록 안에서만 `scrollTop`을 직접 옮긴다.
  // 낮은 창(높이 600)에서 목록 아래쪽이 바깥 몸에 잘릴 때도 **실제로 보이는 구간** 가운데쯤으로 맞춰
  // 고른 시각 줄의 위·아래가 통째로 보이게 한다(H2 · M5 · #6522).
  React.useEffect(() => {
    const alignSelectedSlot = () => {
      const list = listRef.current;
      if (!list) return;
      const targetValue =
        activeSlot?.value ?? slots.find((slot) => !slot.disabled)?.value ?? null;
      if (targetValue === null) return;
      const option = list.querySelector<HTMLElement>(`[data-time-slot="${targetValue}"]`);
      if (!option) return;
      if (list.clientHeight <= 0 || option.offsetHeight <= 0) return;
      const band = visibleBandInList(list);
      const targetInVisible =
        band.height >= option.offsetHeight
          ? (band.height - option.offsetHeight) / 2
          : 0;
      const centered = option.offsetTop - (band.topOffset + targetInVisible);
      const maxScroll = Math.max(0, list.scrollHeight - list.clientHeight);
      list.scrollTop = Math.max(0, Math.min(maxScroll, Math.round(centered)));
    };
    alignSelectedSlot();
    if (typeof requestAnimationFrame === "undefined") return;
    const frameId = requestAnimationFrame(alignSelectedSlot);
    return () => cancelAnimationFrame(frameId);
  }, [activeSlot?.value, slots]);

  const commitSlot = (slot: (typeof slots)[number]) => {
    lastCommittedRef.current = slot.value;
    if (inputFocused) {
      setDraft(renderTime(slot.hour, slot.minute));
    }
    onValueChange(slot.value);
  };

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
      commitSlot(enabledSlots[nextIndex]!);
      return;
    }
    if (parsedValue !== null) {
      const currentMinutes = parsedValue.hour * 60 + parsedValue.minute;
      if (direction === 1) {
        const after = enabledSlots.find(
          (slot) => slot.hour * 60 + slot.minute > currentMinutes
        );
        commitSlot((after ?? enabledSlots[enabledSlots.length - 1])!);
      } else {
        const before = [...enabledSlots]
          .reverse()
          .find((slot) => slot.hour * 60 + slot.minute < currentMinutes);
        commitSlot((before ?? enabledSlots[0])!);
      }
      return;
    }
    commitSlot(
      direction === 1
        ? enabledSlots[0]!
        : enabledSlots[enabledSlots.length - 1]!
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
        <div className="relative">
          <Input
            ref={inputRef}
            id={resolvedInputId}
            type="text"
            inputMode={is12HourCycle ? "text" : "numeric"}
            aria-controls={listId}
            aria-invalid={invalid || undefined}
            value={displayValue}
            placeholder={resolvedPlaceholder}
            disabled={disabled}
            data-numeric
            data-value={normalizedValue ?? value}
            data-testid={inputTestId}
            className={cn("pl-3 pr-8", invalid && "border-danger")}
            onPointerDown={() => {
              if (!inputFocused) {
                pointerFocusPendingRef.current = true;
              }
            }}
            onMouseUp={(event) => {
              if (!pointerFocusPendingRef.current) return;
              pointerFocusPendingRef.current = false;
              const input = event.currentTarget;
              const collapsed = input.selectionStart === input.selectionEnd;
              const alreadyAll =
                input.selectionStart === 0 && input.selectionEnd === input.value.length;
              if (collapsed || alreadyAll) {
                event.preventDefault();
                input.select();
              }
            }}
            onChange={(event) => {
              const raw = event.target.value;
              if (/^\d{4}$/.test(raw)) {
                const parsed = parseTimeValue(raw, parseOptions);
                if (parsed !== null) {
                  setDraft(parsed.value);
                  lastCommittedRef.current = parsed.value;
                  onValueChange(parsed.value);
                  return;
                }
              }
              const parsed = parseTimeValue(raw, parseOptions);
              const nextCommitted = parsed !== null ? parsed.value : raw;
              setDraft(raw);
              lastCommittedRef.current = nextCommitted;
              onValueChange(nextCommitted);
            }}
            onFocus={() => {
              const initialDraft = formattedValue;
              setDraft(initialDraft);
              lastCommittedRef.current = value;
              focusSnapshotRef.current = initialDraft;
              setInputFocused(true);
            }}
            onBlur={() => {
              pointerFocusPendingRef.current = false;
              const rawOnBlur = inputFocused ? draft : value;
              setInputFocused(false);
              lastCommittedRef.current = null;
              const parsed = parseTimeValue(rawOnBlur, parseOptions);
              if (parsed !== null) {
                if (parsed.value !== value) {
                  onValueChange(parsed.value);
                }
                return;
              }
              if (rawOnBlur !== value) {
                onValueChange(rawOnBlur);
              }
              onInvalidBlur?.(rawOnBlur);
            }}
            onKeyDown={handleInputKeyDown}
          />
          <Clock
            aria-hidden="true"
            data-time-picker-icon="true"
            className={cn(
              "pointer-events-none absolute right-3 top-1/2 size-4 -translate-y-1/2 text-ink-muted",
              disabled && "opacity-50"
            )}
          />
        </div>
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
          const slotLabel = renderTime(slot.hour, slot.minute);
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
                commitSlot(slot);
              }}
              className={cn(
                "flex h-control w-full shrink-0 items-center justify-between gap-2 rounded-md px-2 text-left text-label focus-visible:focus-ring disabled:cursor-not-allowed disabled:text-ink-muted disabled:opacity-50",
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

import type { HourCycle, WeekStartsOn } from "../i18n/locale";

// =============================================================================
// 공용 달력 셈 모듈 (시안 7 D7 · #6492, ADR-0208 D2).
//
// 웹 예약 대화 상자와 뒤따를 상자(알림 다시 받기 · 일시 중지 · 상태 만료), 그리고 폰 예약 화면이
// 같은 달력 계산과 경계 판정을 공유한다. 새 런타임 의존 없이 JS 표준 `Date`와 `Intl.DateTimeFormat`만
// 쓴다. 달 · 요일 · 시각의 글자는 손으로 적지 않고 호출부가 넘긴 언어(`locale`)의 `Intl`에서 낸다.
//
// 날짜 자체의 덧셈 · 뺄셈 · 달 길이 · 요일 계산은 `Date.UTC`로 풀어 서머타임 전환일(23시간 · 25시간)에
// 하루가 밀리지 않게 하고, 에포크 경계(`minAtMs` · `maxAtMs`)와 시각 목록은 기기 시간대의 벽시계로
// 맞춘다(예약 `sendAtFromInputs` · `validateSendAt`와 1밀리초 단위까지 같은 판정).
// =============================================================================

export interface CalendarDay {
  readonly year: number;
  /** 1~12 */
  readonly month: number;
  /** 1~31 */
  readonly day: number;
}

export interface CalendarMonth {
  readonly year: number;
  /** 1~12 */
  readonly month: number;
}

/** 고를 수 있는 절대 시각(UTC epoch ms)의 닫힌 범위 `[minAtMs, maxAtMs]`. */
export interface CalendarRange {
  readonly minAtMs?: number;
  readonly maxAtMs?: number;
}

export interface CalendarCell {
  readonly day: CalendarDay;
  /** `YYYY-MM-DD` */
  readonly key: string;
  readonly isToday: boolean;
  readonly disabled: boolean;
  /** 앞뒤 다른 달의 날(흐린 숫자로 표시 · 범위 안이면 눌러 그 달로 넘어간다). */
  readonly outsideMonth: boolean;
}

export interface CalendarTimeSlot {
  /** 24시간 `HH:MM` */
  readonly value: string;
  readonly hour: number;
  readonly minute: number;
  /** 고른 날의 벽시계가 가리키는 UTC epoch ms. */
  readonly atMs: number;
  readonly disabled: boolean;
}

export interface CalendarWeekdayHeader {
  /** 0=일 .. 6=토 */
  readonly weekday: number;
  readonly short: string;
  readonly long: string;
}

export interface CalendarInstantParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
}

export interface CalendarGridOptions {
  /** ISO 요일(1=월 .. 7=일). 생략하면 7(일요일 시작). */
  readonly weekStartsOn?: WeekStartsOn;
  /** 오늘 날짜. 생략하면 `nowMs`에서 기기 시간대로 푼다. */
  readonly today?: CalendarDay;
  /** `today`를 생략했을 때 기준 시각(epoch ms). */
  readonly nowMs?: number;
  readonly range?: CalendarRange;
}

export interface TimeSlotOptions {
  /** 분 간격. 기본 30분(00:00 ~ 23:30). */
  readonly stepMinutes?: number;
  readonly range?: CalendarRange;
}

export interface ParseTimeOptions {
  /**
   * 12시간 · 24시간 주기 힌트(생략 가능).
   * - `h11`: `0:MM AM/PM`(예: `오전 0:30`, `PM 0:30`)을 자정/정오로 푼다. 그 외 주기에서는 `0:MM AM/PM`을 거절한다.
   * - `h24`: `24:00`~`24:59`(`Intl` `h24`의 자정 표기)을 `00:MM`으로 푼다. 그 외 주기에서는 `24:MM`을 거절한다.
   */
  readonly hourCycle?: HourCycle;
  /** `Intl.DateTimeFormat`의 지역 오전·오후 표지(`dayPeriod`)를 함께 인식할 때 넘긴다. */
  readonly locale?: string;
}

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const UNICODE_SPACE_RE = /[\s\u00a0\u202f\u2009\u3000]+/g;
const TIME_VALUE_RE = /^(\d{1,2})(?::|\s*h\s*)(\d{2})$/i;
const TIME_COMPACT_RE = /^(\d{2})(\d{2})$/;
const TIME_12H_RE = /^(.*?)\s*(\d{1,2})(?::|\s*h\s*)(\d{2})\s*(.*)$/i;
const AM_MERIDIEM_RE = /^(?:am|a\.\s*m\.|오전|午前|上午)$/i;
const PM_MERIDIEM_RE = /^(?:pm|p\.\s*m\.|오후|午後|下午)$/i;
const localeMeridiemCache = new Map<string, { readonly am: string; readonly pm: string } | null>();

function normalizeTimeSpaces(raw: string): string {
  return raw.replace(UNICODE_SPACE_RE, " ").trim();
}

function localeMeridiems(locale: string): { readonly am: string; readonly pm: string } | null {
  if (localeMeridiemCache.has(locale)) {
    return localeMeridiemCache.get(locale) ?? null;
  }
  const fmt = safeDateFormatter(locale, {
    hour: "numeric",
    minute: "2-digit",
    hourCycle: "h12",
    timeZone: "UTC",
  });
  const readPeriod = (hour: number): string => {
    const sample = new Date(Date.UTC(REF_SUNDAY_YEAR, REF_SUNDAY_MONTH_INDEX, REF_SUNDAY_DAY, hour, 0, 0));
    const part = fmt.formatToParts(sample).find((entry) => entry.type === "dayPeriod")?.value ?? "";
    return normalizeTimeSpaces(part).toLowerCase();
  };
  const am = readPeriod(9);
  const pm = readPeriod(15);
  const resolved = am !== "" && pm !== "" && am !== pm ? { am, pm } : null;
  if (localeMeridiemCache.size >= 32) localeMeridiemCache.clear();
  localeMeridiemCache.set(locale, resolved);
  return resolved;
}

function classifyMeridiem(token: string, locale?: string): "am" | "pm" | null {
  if (AM_MERIDIEM_RE.test(token)) return "am";
  if (PM_MERIDIEM_RE.test(token)) return "pm";
  if (locale !== undefined) {
    const periods = localeMeridiems(locale);
    if (periods !== null) {
      const lowered = token.toLowerCase();
      if (lowered === periods.am) return "am";
      if (lowered === periods.pm) return "pm";
    }
  }
  return null;
}
/** UTC 기준 일요일(2026-01-04). 요일 이름 포매팅 기준점. */
const REF_SUNDAY_YEAR = 2026;
const REF_SUNDAY_MONTH_INDEX = 0;
const REF_SUNDAY_DAY = 4;

/**
 * 절대 시각(epoch ms)을 지정한 시간대(생략 시 기기 시간대)의 연·월·일·시·분으로 푼다.
 * 서로 다른 시간대의 두 기기가 같은 순간을 어떻게 보는지 계산할 때 쓴다.
 */
export function calendarInstantParts(ms: number, timeZone?: string): CalendarInstantParts {
  if (timeZone === undefined) {
    const d = new Date(ms);
    return {
      year: d.getFullYear(),
      month: d.getMonth() + 1,
      day: d.getDate(),
      hour: d.getHours(),
      minute: d.getMinutes(),
    };
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    hourCycle: "h23",
  }).formatToParts(ms);
  const read = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === type)?.value ?? "0");
  const rawHour = read("hour");
  return {
    year: read("year"),
    month: read("month"),
    day: read("day"),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: read("minute"),
  };
}

/** 절대 시각(epoch ms)이 어느 달력 날인지. `timeZone`을 생략하면 기기 시간대다. */
export function calendarDayFromMs(ms: number, timeZone?: string): CalendarDay {
  const { year, month, day } = calendarInstantParts(ms, timeZone);
  return { year, month, day };
}

/** `YYYY-MM-DD` 문자열. */
export function calendarDayKey(day: CalendarDay): string {
  const y = String(day.year).padStart(4, "0");
  const m = String(day.month).padStart(2, "0");
  const d = String(day.day).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** `YYYY-MM-DD`를 검증해 `CalendarDay`로 바꾼다. 없는 날(`2026-02-31`, 평년 `2026-02-29`)은 `null`. */
export function parseCalendarDayKey(key: string): CalendarDay | null {
  const match = DATE_KEY_RE.exec(key);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return null;
  if (day > daysInMonth(year, month)) return null;
  return { year, month, day };
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function compareCalendarDays(a: CalendarDay, b: CalendarDay): -1 | 0 | 1 {
  if (a.year !== b.year) return a.year < b.year ? -1 : 1;
  if (a.month !== b.month) return a.month < b.month ? -1 : 1;
  if (a.day !== b.day) return a.day < b.day ? -1 : 1;
  return 0;
}

export function isSameCalendarDay(a: CalendarDay, b: CalendarDay): boolean {
  return a.year === b.year && a.month === b.month && a.day === b.day;
}

export function calendarMonthOf(day: CalendarDay): CalendarMonth {
  return { year: day.year, month: day.month };
}

export function isSameCalendarMonth(a: CalendarMonth, b: CalendarMonth): boolean {
  return a.year === b.year && a.month === b.month;
}

/** 서머타임과 무관한 순수 달력 일수 덧셈. 연말·윤년을 정확히 넘긴다. */
export function addCalendarDays(day: CalendarDay, delta: number): CalendarDay {
  const next = new Date(Date.UTC(day.year, day.month - 1, day.day + delta));
  return {
    year: next.getUTCFullYear(),
    month: next.getUTCMonth() + 1,
    day: next.getUTCDate(),
  };
}

/** 순수 달 넘기기. `2026-12 + 1 -> 2027-01`, `2026-01 - 1 -> 2025-12`. */
export function addCalendarMonths(month: CalendarMonth, delta: number): CalendarMonth {
  const next = new Date(Date.UTC(month.year, month.month - 1 + delta, 1));
  return {
    year: next.getUTCFullYear(),
    month: next.getUTCMonth() + 1,
  };
}

/** PageUp/PageDown용: 목표 달에 같은 일자가 없으면 그 달의 마지막 날로 접는다(예: 1월 31일 → 2월 28일). */
export function clampDayToMonth(day: CalendarDay, target: CalendarMonth): CalendarDay {
  return {
    year: target.year,
    month: target.month,
    day: Math.min(day.day, daysInMonth(target.year, target.month)),
  };
}

/** 0=일 .. 6=토. */
export function calendarWeekday(day: CalendarDay): number {
  return new Date(Date.UTC(day.year, day.month - 1, day.day)).getUTCDay();
}

/**
 * 기기 시간대에서 그 날의 분 단위 시작(`00:00:00.000`), 마지막 분(`23:59:00.000`),
 * 하루 끝(`23:59:59.999`) epoch ms.
 */
export function calendarDayBoundsMs(day: CalendarDay): {
  readonly startMs: number;
  readonly lastMinuteMs: number;
  readonly endMs: number;
} {
  const startMs = new Date(day.year, day.month - 1, day.day, 0, 0, 0, 0).getTime();
  const lastMinuteMs = new Date(day.year, day.month - 1, day.day, 23, 59, 0, 0).getTime();
  const endMs = new Date(day.year, day.month - 1, day.day, 23, 59, 59, 999).getTime();
  return { startMs, lastMinuteMs, endMs };
}

/**
 * 그 날에 고를 수 있는 분 단위 시각(`00:00`~`23:59`)이 하나라도 `[minAtMs, maxAtMs]` 안에 있는가.
 * 예약의 `sendAtFromInputs` · `validateSendAt`과 같은 허용 · 거절 경계를 유지한다.
 */
export function isCalendarDayInRange(day: CalendarDay, range?: CalendarRange): boolean {
  if (range === undefined) return true;
  const { startMs, lastMinuteMs } = calendarDayBoundsMs(day);
  if (range.minAtMs !== undefined && lastMinuteMs < range.minAtMs) return false;
  if (range.maxAtMs !== undefined && startMs > range.maxAtMs) return false;
  return true;
}

/** 그 달에 고를 수 있는 날이 하루라도 있는가(이전 달 · 다음 달 단추 활성 판정). */
export function isCalendarMonthInRange(month: CalendarMonth, range?: CalendarRange): boolean {
  if (range === undefined) return true;
  const firstDay: CalendarDay = { year: month.year, month: month.month, day: 1 };
  const lastDay: CalendarDay = { year: month.year, month: month.month, day: daysInMonth(month.year, month.month) };
  if (range.minAtMs !== undefined && calendarDayBoundsMs(lastDay).lastMinuteMs < range.minAtMs) {
    return false;
  }
  if (range.maxAtMs !== undefined && calendarDayBoundsMs(firstDay).startMs > range.maxAtMs) {
    return false;
  }
  return true;
}

/** 범위 안의 첫날(없으면 `null`). */
export function firstSelectableDay(range?: CalendarRange): CalendarDay | null {
  if (range?.minAtMs === undefined) return null;
  const candidate = calendarDayFromMs(range.minAtMs);
  if (isCalendarDayInRange(candidate, range)) return candidate;
  const next = addCalendarDays(candidate, 1);
  return isCalendarDayInRange(next, range) ? next : null;
}

/** 범위 안의 마지막 날(없으면 `null`). */
export function lastSelectableDay(range?: CalendarRange): CalendarDay | null {
  if (range?.maxAtMs === undefined) return null;
  const candidate = calendarDayFromMs(range.maxAtMs);
  if (isCalendarDayInRange(candidate, range)) return candidate;
  const prev = addCalendarDays(candidate, -1);
  return isCalendarDayInRange(prev, range) ? prev : null;
}

/**
 * 키보드 화살표 이동(±1일, ±7일). 범위 밖으로는 넘어가지 않고, 경계 날이 아직 남아 있으면
 * 그 경계 날에 멈춘다. 이동할 수 없으면 `null`.
 */
export function moveCalendarDay(
  current: CalendarDay,
  deltaDays: number,
  range?: CalendarRange
): CalendarDay | null {
  if (deltaDays === 0) return null;
  const target = addCalendarDays(current, deltaDays);
  if (isCalendarDayInRange(target, range)) return target;
  if (deltaDays > 0) {
    const maxDay = lastSelectableDay(range);
    if (maxDay !== null && compareCalendarDays(current, maxDay) < 0) return maxDay;
  } else {
    const minDay = firstSelectableDay(range);
    if (minDay !== null && compareCalendarDays(current, minDay) > 0) return minDay;
  }
  return null;
}

/**
 * 키보드 PageUp/PageDown 이동(±1달). 목표 달에 고를 수 있는 날이 없으면 `null`.
 * 같은 일자가 범위 밖이면 그 달 안의 가장 가까운 고를 수 있는 날(첫날 또는 마지막 날)로 접는다.
 */
export function moveCalendarMonth(
  current: CalendarDay,
  deltaMonths: number,
  range?: CalendarRange
): CalendarDay | null {
  if (deltaMonths === 0) return null;
  const targetMonth = addCalendarMonths(calendarMonthOf(current), deltaMonths);
  if (!isCalendarMonthInRange(targetMonth, range)) return null;
  const candidate = clampDayToMonth(current, targetMonth);
  if (isCalendarDayInRange(candidate, range)) return candidate;
  const minDay = firstSelectableDay(range);
  if (minDay !== null && isSameCalendarMonth(calendarMonthOf(minDay), targetMonth)) {
    return minDay;
  }
  const maxDay = lastSelectableDay(range);
  if (maxDay !== null && isSameCalendarMonth(calendarMonthOf(maxDay), targetMonth)) {
    return maxDay;
  }
  return null;
}

/**
 * 한 달의 주 격자. 앞뒤의 다른 달 날은 `outsideMonth: true`로 채우고, 모든 주는 정확히 7칸이다.
 */
export function calendarMonthWeeks(
  month: CalendarMonth,
  options: CalendarGridOptions = {}
): CalendarCell[][] {
  const weekStartsOn = options.weekStartsOn ?? 7;
  const firstDow = weekStartsOn % 7;
  const today = options.today ?? calendarDayFromMs(options.nowMs ?? Date.now());
  const firstOfMonth: CalendarDay = { year: month.year, month: month.month, day: 1 };
  const leading = (calendarWeekday(firstOfMonth) - firstDow + 7) % 7;
  const totalDays = daysInMonth(month.year, month.month);
  const lastOfMonth: CalendarDay = { year: month.year, month: month.month, day: totalDays };

  const makeCell = (day: CalendarDay, outsideMonth: boolean): CalendarCell => ({
    day,
    key: calendarDayKey(day),
    isToday: isSameCalendarDay(day, today),
    disabled: !isCalendarDayInRange(day, options.range),
    outsideMonth,
  });

  const cells: CalendarCell[] = [];
  for (let i = leading; i > 0; i -= 1) {
    cells.push(makeCell(addCalendarDays(firstOfMonth, -i), true));
  }
  for (let d = 1; d <= totalDays; d += 1) {
    cells.push(makeCell({ year: month.year, month: month.month, day: d }, false));
  }
  let trailing = 1;
  while (cells.length % 7 !== 0) {
    cells.push(makeCell(addCalendarDays(lastOfMonth, trailing), true));
    trailing += 1;
  }

  const weeks: CalendarCell[][] = [];
  for (let at = 0; at < cells.length; at += 7) {
    weeks.push(cells.slice(at, at + 7));
  }
  return weeks;
}

/** 24시간 `HH:MM` 문자열. */
export function formatTimeValue(hour: number, minute: number): string {
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/**
 * 사용자가 친 24시간(`H:MM` · `HH:MM` · `HHMM` · `H h MM`) 또는 일곱 언어의 12시간 표기
 * (예: `3:30 pm` · `오후 3:30` · `午後3:30` · `下午3:30` · `3:30 p.m.`)를 검증해 정규화된
 * `{hour, minute, value}`로 바꾼다. 모호하거나 범위를 벗어난 입력은 `null`로 거절한다.
 */
export function parseTimeValue(
  raw: string,
  options?: ParseTimeOptions
): { readonly hour: number; readonly minute: number; readonly value: string } | null {
  const normalized = normalizeTimeSpaces(raw);
  if (normalized === "") return null;

  const plainMatch = TIME_VALUE_RE.exec(normalized);
  if (plainMatch !== null) {
    const rawHour = Number(plainMatch[1]);
    const minute = Number(plainMatch[2]);
    if (minute < 0 || minute > 59) return null;
    if (rawHour === 24 && options?.hourCycle === "h24") {
      return { hour: 0, minute, value: formatTimeValue(0, minute) };
    }
    if (rawHour < 0 || rawHour > 23) return null;
    return { hour: rawHour, minute, value: formatTimeValue(rawHour, minute) };
  }

  const compactMatch = TIME_COMPACT_RE.exec(normalized);
  if (compactMatch !== null) {
    const hour = Number(compactMatch[1]);
    const minute = Number(compactMatch[2]);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
    return { hour, minute, value: formatTimeValue(hour, minute) };
  }

  const twelveMatch = TIME_12H_RE.exec(normalized);
  if (twelveMatch === null) return null;
  const prefix = twelveMatch[1]!.trim();
  const rawHour = Number(twelveMatch[2]);
  const minute = Number(twelveMatch[3]);
  const suffix = twelveMatch[4]!.trim();
  if (minute < 0 || minute > 59) return null;
  // 앞·뒤 둘 다 표지가 있거나 둘 다 비어 있으면 모호/잘못된 입력으로 거절한다.
  if ((prefix === "") === (suffix === "")) return null;
  const meridiemToken = prefix !== "" ? prefix : suffix;
  const meridiem = classifyMeridiem(meridiemToken, options?.locale);
  if (meridiem === null) return null;

  if (rawHour === 0) {
    if (options?.hourCycle !== "h11") return null;
    const hour = meridiem === "am" ? 0 : 12;
    return { hour, minute, value: formatTimeValue(hour, minute) };
  }
  if (rawHour < 1 || rawHour > 12) return null;
  const hour = meridiem === "am" ? (rawHour === 12 ? 0 : rawHour) : (rawHour === 12 ? 12 : rawHour + 12);
  return { hour, minute, value: formatTimeValue(hour, minute) };
}

/**
 * 고른 날의 시각 목록(기본 30분 간격: 00:00 ~ 23:30).
 * 서머타임 시작으로 존재하지 않는 벽시계(예: 02:00·02:30 → 03:00·03:30으로 밀림)는 중복을 막기 위해
 * 목록에서 건너뛴다. 범위 밖 시각은 `disabled: true`로 돌려준다.
 */
export function buildTimeSlots(
  day: CalendarDay,
  options: TimeSlotOptions = {}
): CalendarTimeSlot[] {
  const step = options.stepMinutes ?? 30;
  const range = options.range;
  const slots: CalendarTimeSlot[] = [];
  for (let total = 0; total < 24 * 60; total += step) {
    const hour = Math.floor(total / 60);
    const minute = total % 60;
    const resolved = new Date(day.year, day.month - 1, day.day, hour, minute, 0, 0);
    // 서머타임 시작의 빈 시각이면 건너뛴다(같은 시각이 두 번 서지 않게).
    if (resolved.getHours() !== hour || resolved.getMinutes() !== minute) continue;
    const atMs = resolved.getTime();
    const disabled =
      (range?.minAtMs !== undefined && atMs < range.minAtMs) ||
      (range?.maxAtMs !== undefined && atMs > range.maxAtMs);
    slots.push({
      value: formatTimeValue(hour, minute),
      hour,
      minute,
      atMs,
      disabled,
    });
  }
  return slots;
}

// ---- 기기 언어 날짜 형식 (`Intl.DateTimeFormat`, 손으로 적은 달 · 요일 이름 0개) ---------

function safeDateFormatter(locale: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat(locale, options);
  } catch {
    return new Intl.DateTimeFormat("en-US", options);
  }
}

/** 달 머리글(예: ko-KR `2026년 10월`, en-US `October 2026`). */
export function formatCalendarMonthHeading(month: CalendarMonth, locale: string): string {
  const sample = new Date(Date.UTC(month.year, month.month - 1, 15, 12, 0, 0));
  return safeDateFormatter(locale, {
    year: "numeric",
    month: "long",
    timeZone: "UTC",
  }).format(sample);
}

/** 7개 요일 머리글(`weekStartsOn` 차례대로). */
export function formatCalendarWeekdays(
  locale: string,
  weekStartsOn: WeekStartsOn = 7
): CalendarWeekdayHeader[] {
  const startDow = weekStartsOn % 7;
  const shortFmt = safeDateFormatter(locale, { weekday: "short", timeZone: "UTC" });
  const longFmt = safeDateFormatter(locale, { weekday: "long", timeZone: "UTC" });
  const out: CalendarWeekdayHeader[] = [];
  for (let i = 0; i < 7; i += 1) {
    const weekday = (startDow + i) % 7;
    const sample = new Date(Date.UTC(REF_SUNDAY_YEAR, REF_SUNDAY_MONTH_INDEX, REF_SUNDAY_DAY + weekday, 12, 0, 0));
    out.push({
      weekday,
      short: shortFmt.format(sample),
      long: longFmt.format(sample),
    });
  }
  return out;
}

/** 달력 날 칸의 낭독 이름(예: ko-KR `2026년 10월 23일 금요일`, en-US `Friday, October 23, 2026`). */
export function formatCalendarDayAria(day: CalendarDay, locale: string): string {
  const sample = new Date(Date.UTC(day.year, day.month - 1, day.day, 12, 0, 0));
  return safeDateFormatter(locale, {
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "long",
    timeZone: "UTC",
  }).format(sample);
}

/** 시각 목록 한 줄의 글자(예: ko-KR `오전 9:00` / en-US `9:00 AM` / fr-FR `09:00`). */
export function formatCalendarTimeSlot(
  hour: number,
  minute: number,
  locale: string,
  hourCycle?: HourCycle
): string {
  const sample = new Date(Date.UTC(REF_SUNDAY_YEAR, REF_SUNDAY_MONTH_INDEX, REF_SUNDAY_DAY, hour, minute, 0));
  const opts: Intl.DateTimeFormatOptions = {
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
    ...(hourCycle === undefined ? {} : { hourCycle }),
  };
  return safeDateFormatter(locale, opts).format(sample);
}

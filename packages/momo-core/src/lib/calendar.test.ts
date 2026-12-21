import { afterEach, describe, expect, it, vi } from "vitest";
import { SCHEDULED_MAX_LEAD_MS, SCHEDULED_MIN_LEAD_MS } from "../features/scheduled/types";
import {
  addCalendarDays,
  addCalendarMonths,
  buildTimeSlots,
  calendarDayFromMs,
  calendarDayKey,
  calendarInstantParts,
  calendarMonthWeeks,
  clampDayToMonth,
  compareCalendarDays,
  daysInMonth,
  formatCalendarDayAria,
  formatCalendarMonthHeading,
  formatCalendarTimeSlot,
  formatTimeValue,
  formatCalendarWeekdays,
  isCalendarDayInRange,
  isCalendarMonthInRange,
  moveCalendarDay,
  moveCalendarMonth,
  parseCalendarDayKey,
  parseTimeValue,
  type CalendarRange,
} from "./calendar";

// =============================================================================
// 코어 달력 셈 시험 (#6492):
//   1. 달 넘기기(연말 · 연초 · 윤년 포함)
//   2. 고를 수 있는 범위의 첫날과 마지막 날(예약 60초 ~ 120일 경계, 분 단위 마감 포함)
//   3. 30분 시각 목록 경계와 서머타임 빈 시각 건너뜀
//   4. 시간대가 다른 두 기기에서 같은 순간(UTC epoch ms → 두 시간대의 날짜·시각, TZ 전환)
//   5. 기기 언어 `Intl` 형식(손으로 적은 달 · 요일 이름 0개) · 추가 의존 0개
// =============================================================================

afterEach(() => {
  vi.unstubAllEnvs();
});

function useZone(zone: string, januaryOffsetMinutes: number): void {
  vi.stubEnv("TZ", zone);
  expect(new Date(2026, 0, 15, 12, 0).getTimezoneOffset(), `${zone}가 적용됐다`).toBe(januaryOffsetMinutes);
}

describe("달 넘기기와 날짜 셈(연말 · 윤년 포함)", () => {
  it("연말 12월에서 다음 달은 다음 해 1월, 연초 1월에서 이전 달은 전해 12월이다", () => {
    expect(addCalendarMonths({ year: 2026, month: 12 }, 1)).toEqual({ year: 2027, month: 1 });
    expect(addCalendarMonths({ year: 2027, month: 1 }, -1)).toEqual({ year: 2026, month: 12 });
    expect(addCalendarMonths({ year: 2026, month: 10 }, 4)).toEqual({ year: 2027, month: 2 });
    expect(addCalendarMonths({ year: 2026, month: 10 }, -13)).toEqual({ year: 2025, month: 9 });
  });

  it("날짜 덧셈이 연말과 윤년 2월 29일을 정확히 넘긴다", () => {
    expect(addCalendarDays({ year: 2026, month: 12, day: 31 }, 1)).toEqual({ year: 2027, month: 1, day: 1 });
    expect(addCalendarDays({ year: 2027, month: 1, day: 1 }, -1)).toEqual({ year: 2026, month: 12, day: 31 });
    expect(daysInMonth(2026, 2)).toBe(28);
    expect(daysInMonth(2028, 2)).toBe(29);
    expect(addCalendarDays({ year: 2028, month: 2, day: 28 }, 1)).toEqual({ year: 2028, month: 2, day: 29 });
    expect(addCalendarDays({ year: 2028, month: 2, day: 29 }, 1)).toEqual({ year: 2028, month: 3, day: 1 });
  });

  it("PageUp/PageDown용 일자 접기는 1월 31일을 평년 2월 28일, 윤년 2월 29일로 접는다", () => {
    expect(clampDayToMonth({ year: 2026, month: 1, day: 31 }, { year: 2026, month: 2 })).toEqual({
      year: 2026,
      month: 2,
      day: 28,
    });
    expect(clampDayToMonth({ year: 2028, month: 1, day: 31 }, { year: 2028, month: 2 })).toEqual({
      year: 2028,
      month: 2,
      day: 29,
    });
  });

  it("없는 날짜 문자열은 null로 거절하고, 윤년 2월 29일은 받는다", () => {
    expect(parseCalendarDayKey("2026-02-29")).toBeNull();
    expect(parseCalendarDayKey("2026-02-31")).toBeNull();
    expect(parseCalendarDayKey("2026-04-31")).toBeNull();
    expect(parseCalendarDayKey("2028-02-29")).toEqual({ year: 2028, month: 2, day: 29 });
    expect(calendarDayKey({ year: 2026, month: 3, day: 5 })).toBe("2026-03-05");
  });

  it("주 시작 요일(일요일=7, 월요일=1)에 따라 7열 격자가 앞뒤 다른 달 날까지 정확히 정렬된다", () => {
    // 2026-10-01은 목요일(4). 일요일 시작이면 앞 다른 달 4칸(9/27~9/30), 월요일 시작이면 앞 3칸(9/28~9/30).
    const sunWeeks = calendarMonthWeeks({ year: 2026, month: 10 }, { weekStartsOn: 7, today: { year: 2026, month: 10, day: 22 } });
    expect(sunWeeks[0]?.slice(0, 4).map((c) => c.key)).toEqual([
      "2026-09-27",
      "2026-09-28",
      "2026-09-29",
      "2026-09-30",
    ]);
    expect(sunWeeks[0]?.slice(0, 4).every((c) => c.outsideMonth)).toBe(true);
    expect(sunWeeks[0]?.[4]?.key).toBe("2026-10-01");
    expect(sunWeeks[0]?.[4]?.outsideMonth).toBe(false);
    expect(sunWeeks.every((w) => w.length === 7)).toBe(true);
    const todayCells = sunWeeks.flat().filter((c) => c.isToday);
    expect(todayCells.map((c) => c.key)).toEqual(["2026-10-22"]);

    const monWeeks = calendarMonthWeeks({ year: 2026, month: 10 }, { weekStartsOn: 1, today: { year: 2026, month: 10, day: 22 } });
    expect(monWeeks[0]?.slice(0, 3).map((c) => c.key)).toEqual([
      "2026-09-28",
      "2026-09-29",
      "2026-09-30",
    ]);
    expect(monWeeks[0]?.slice(0, 3).every((c) => c.outsideMonth)).toBe(true);
    expect(monWeeks[0]?.[3]?.key).toBe("2026-10-01");
    expect(monWeeks[0]?.[3]?.outsideMonth).toBe(false);

    // 2026-11은 일요일 시작·월요일 끝 → 뒤 다른 달 5칸(12/1~12/5)이 outsideMonth=true로 채워진다.
    const novWeeks = calendarMonthWeeks({ year: 2026, month: 11 }, { weekStartsOn: 7, today: { year: 2026, month: 10, day: 22 } });
    const lastRow = novWeeks[novWeeks.length - 1]!;
    expect(lastRow.slice(2).map((c) => c.key)).toEqual([
      "2026-12-01",
      "2026-12-02",
      "2026-12-03",
      "2026-12-04",
      "2026-12-05",
    ]);
    expect(lastRow.slice(2).every((c) => c.outsideMonth)).toBe(true);
  });
});

describe("고를 수 있는 범위의 첫날과 마지막 날 (예약 60초 ~ 120일)", () => {
  it("어제는 막히고 오늘과 120일째 날은 열리며 121일째 날은 막힌다", () => {
    useZone("Asia/Seoul", -540);
    const now = new Date("2026-10-22T14:30:00+09:00").getTime();
    const range: CalendarRange = {
      minAtMs: now + SCHEDULED_MIN_LEAD_MS,
      maxAtMs: now + SCHEDULED_MAX_LEAD_MS,
    };

    // 첫날 경계: 2026-10-21 거절, 2026-10-22 허용.
    expect(isCalendarDayInRange({ year: 2026, month: 10, day: 21 }, range)).toBe(false);
    expect(isCalendarDayInRange({ year: 2026, month: 10, day: 22 }, range)).toBe(true);

    // 마지막 날 경계(120일 뒤 = 2027-02-19 14:30): 2027-02-19 허용, 2027-02-20 거절.
    expect(isCalendarDayInRange({ year: 2027, month: 2, day: 19 }, range)).toBe(true);
    expect(isCalendarDayInRange({ year: 2027, month: 2, day: 20 }, range)).toBe(false);

    // 달 넘기기 경계: 2026-09·2027-03 막힘, 2026-10~2027-02 열림.
    expect(isCalendarMonthInRange({ year: 2026, month: 9 }, range)).toBe(false);
    expect(isCalendarMonthInRange({ year: 2026, month: 10 }, range)).toBe(true);
    expect(isCalendarMonthInRange({ year: 2027, month: 2 }, range)).toBe(true);
    expect(isCalendarMonthInRange({ year: 2027, month: 3 }, range)).toBe(false);

    // 격자의 셀 disabled가 같은 경계를 따르고, 앞뒤 다른 달 날도 범위 규칙을 그대로 따른다.
    const octCells = calendarMonthWeeks({ year: 2026, month: 10 }, { nowMs: now, range }).flat();
    expect(octCells.find((c) => c.key === "2026-09-30")?.outsideMonth).toBe(true);
    expect(octCells.find((c) => c.key === "2026-09-30")?.disabled).toBe(true);
    expect(octCells.find((c) => c.key === "2026-10-21")?.disabled).toBe(true);
    expect(octCells.find((c) => c.key === "2026-10-22")?.disabled).toBe(false);

    const novCells = calendarMonthWeeks({ year: 2026, month: 11 }, { nowMs: now, range }).flat();
    expect(novCells.find((c) => c.key === "2026-12-01")?.outsideMonth).toBe(true);
    expect(novCells.find((c) => c.key === "2026-12-01")?.disabled).toBe(false);

    const febCells = calendarMonthWeeks({ year: 2027, month: 2 }, { nowMs: now, range }).flat();
    expect(febCells.find((c) => c.key === "2027-02-19")?.disabled).toBe(false);
    expect(febCells.find((c) => c.key === "2027-02-20")?.disabled).toBe(true);
  });

  it("밤 23:58:30이면 오늘 23:59:00도 60초 미만이라 오늘이 닫히고 내일이 첫날이 된다", () => {
    useZone("Asia/Seoul", -540);
    const late = new Date("2026-10-22T23:58:30+09:00").getTime();
    const range: CalendarRange = {
      minAtMs: late + SCHEDULED_MIN_LEAD_MS,
      maxAtMs: late + SCHEDULED_MAX_LEAD_MS,
    };
    expect(isCalendarDayInRange({ year: 2026, month: 10, day: 22 }, range)).toBe(false);
    expect(isCalendarDayInRange({ year: 2026, month: 10, day: 23 }, range)).toBe(true);

    // 23:58:00이면 23:59:00이 정확히 +60초라 오늘이 아직 열린다.
    const onMinute = new Date("2026-10-22T23:58:00+09:00").getTime();
    expect(
      isCalendarDayInRange(
        { year: 2026, month: 10, day: 22 },
        { minAtMs: onMinute + SCHEDULED_MIN_LEAD_MS }
      )
    ).toBe(true);
  });

  it("키보드 이동은 범위 밖으로 넘어가지 않고 경계 날에 멈춘다", () => {
    useZone("Asia/Seoul", -540);
    const now = new Date("2026-10-22T14:30:00+09:00").getTime();
    const range: CalendarRange = {
      minAtMs: now + SCHEDULED_MIN_LEAD_MS,
      maxAtMs: now + SCHEDULED_MAX_LEAD_MS,
    };

    // 첫날에서 왼쪽·위쪽은 움직이지 않는다.
    expect(moveCalendarDay({ year: 2026, month: 10, day: 22 }, -1, range)).toBeNull();
    expect(moveCalendarDay({ year: 2026, month: 10, day: 22 }, -7, range)).toBeNull();
    // 10월 25일에서 -7일은 10월 18일(범위 밖)이므로 첫날(10월 22일)에 멈춘다.
    expect(moveCalendarDay({ year: 2026, month: 10, day: 25 }, -7, range)).toEqual({
      year: 2026,
      month: 10,
      day: 22,
    });
    // 11월 10일에서 PageUp(-1달)은 10월 10일이 범위 밖이므로 10월의 첫 선택 가능 날(10월 22일)로 접는다.
    expect(moveCalendarMonth({ year: 2026, month: 11, day: 10 }, -1, range)).toEqual({
      year: 2026,
      month: 10,
      day: 22,
    });
    // 1월 25일에서 PageDown(+1달)은 2월 25일이 범위 밖이므로 2월의 마지막 날(2월 19일)로 접는다.
    expect(moveCalendarMonth({ year: 2027, month: 1, day: 25 }, 1, range)).toEqual({
      year: 2027,
      month: 2,
      day: 19,
    });
    // 2월에서 PageDown(+1달)은 3월이 통째로 범위 밖이므로 움직이지 않는다.
    expect(moveCalendarMonth({ year: 2027, month: 2, day: 19 }, 1, range)).toBeNull();
    expect(compareCalendarDays({ year: 2026, month: 10, day: 22 }, { year: 2026, month: 10, day: 23 })).toBe(-1);
  });

  it("30분 시각 목록은 오늘 1분 미만 시각과 120일째 날 마감 뒤 시각을 흐림(disabled)으로 막는다", () => {
    useZone("Asia/Seoul", -540);
    const now = new Date("2026-10-22T14:30:00+09:00").getTime();
    const range: CalendarRange = {
      minAtMs: now + SCHEDULED_MIN_LEAD_MS,
      maxAtMs: now + SCHEDULED_MAX_LEAD_MS,
    };

    const todaySlots = buildTimeSlots({ year: 2026, month: 10, day: 22 }, { range });
    expect(todaySlots).toHaveLength(48);
    expect(todaySlots.find((s) => s.value === "14:30")?.disabled).toBe(true);
    expect(todaySlots.find((s) => s.value === "15:00")?.disabled).toBe(false);

    const lastDaySlots = buildTimeSlots({ year: 2027, month: 2, day: 19 }, { range });
    expect(lastDaySlots.find((s) => s.value === "14:30")?.disabled).toBe(false);
    expect(lastDaySlots.find((s) => s.value === "15:00")?.disabled).toBe(true);
  });
});

describe("시간대가 다른 두 기기에서 같은 순간", () => {
  it("같은 UTC 순간이 Asia/Seoul과 America/New_York에서 각자의 달력 날과 시각으로 풀린다", () => {
    // 2026-10-23T02:30:00Z → 서울 10월 23일 11:30 (+9), 뉴욕 10월 22일 22:30 (EDT -4).
    const instant = Date.UTC(2026, 9, 23, 2, 30, 0);

    expect(calendarInstantParts(instant, "Asia/Seoul")).toEqual({
      year: 2026,
      month: 10,
      day: 23,
      hour: 11,
      minute: 30,
    });
    expect(calendarInstantParts(instant, "America/New_York")).toEqual({
      year: 2026,
      month: 10,
      day: 22,
      hour: 22,
      minute: 30,
    });

    // 기기 TZ를 직접 바꿔도 같은 결과를 낸다.
    useZone("Asia/Seoul", -540);
    const seoulDay = calendarDayFromMs(instant);
    expect(seoulDay).toEqual({ year: 2026, month: 10, day: 23 });
    const seoulSlot = buildTimeSlots(seoulDay).find((s) => s.value === "11:30");
    expect(seoulSlot?.atMs).toBe(instant);

    useZone("America/New_York", 300);
    const nyDay = calendarDayFromMs(instant);
    expect(nyDay).toEqual({ year: 2026, month: 10, day: 22 });
    const nySlot = buildTimeSlots(nyDay).find((s) => s.value === "22:30");
    expect(nySlot?.atMs).toBe(instant);
  });

  it("서머타임 시작일(America/New_York 2026-03-08)의 존재하지 않는 02:00·02:30은 30분 목록에서 건너뛴다", () => {
    useZone("America/New_York", 300);
    const slots = buildTimeSlots({ year: 2026, month: 3, day: 8 });
    expect(slots).toHaveLength(46);
    expect(slots.some((s) => s.value === "02:00")).toBe(false);
    expect(slots.some((s) => s.value === "02:30")).toBe(false);
    expect(slots.some((s) => s.value === "01:30")).toBe(true);
    expect(slots.some((s) => s.value === "03:00")).toBe(true);
  });
});

describe("기기 언어 날짜 형식과 의존성 없음", () => {
  it("달 · 요일 · 날 낭독 · 시각이 Intl.DateTimeFormat에서 나오고 언어마다 다르다", () => {
    expect(formatCalendarMonthHeading({ year: 2026, month: 10 }, "ko-KR")).toBe(
      new Intl.DateTimeFormat("ko-KR", { year: "numeric", month: "long", timeZone: "UTC" }).format(
        new Date(Date.UTC(2026, 9, 15, 12))
      )
    );
    expect(formatCalendarMonthHeading({ year: 2026, month: 10 }, "en-US")).toBe("October 2026");

    const koWeekdays = formatCalendarWeekdays("ko-KR", 7);
    expect(koWeekdays).toHaveLength(7);
    expect(koWeekdays[0]?.weekday).toBe(0);
    const frWeekdays = formatCalendarWeekdays("fr-FR", 1);
    expect(frWeekdays).toHaveLength(7);
    expect(frWeekdays[0]?.weekday).toBe(1);
    expect(koWeekdays[0]?.short).not.toBe(frWeekdays[0]?.short);

    expect(formatCalendarDayAria({ year: 2026, month: 10, day: 23 }, "ko-KR")).toContain("23");
    expect(formatCalendarDayAria({ year: 2026, month: 10, day: 23 }, "en-US")).toContain("October");

    expect(formatCalendarTimeSlot(9, 0, "en-US", "h12")).toBe("9:00 AM");
    expect(formatCalendarTimeSlot(15, 30, "fr-FR", "h23")).toBe("15:30");

    expect(parseTimeValue("9:05")).toEqual({ hour: 9, minute: 5, value: "09:05" });
    expect(parseTimeValue("0001")).toEqual({ hour: 0, minute: 1, value: "00:01" });
    expect(parseTimeValue("0930")).toEqual({ hour: 9, minute: 30, value: "09:30" });
    expect(parseTimeValue("2359")).toEqual({ hour: 23, minute: 59, value: "23:59" });
    expect(parseTimeValue("24:00")).toBeNull();
    expect(parseTimeValue("12:60")).toBeNull();
    expect(parseTimeValue("2400")).toBeNull();
    expect(parseTimeValue("1260")).toBeNull();
    expect(parseTimeValue("123")).toBeNull();
    expect(parseTimeValue("12345")).toBeNull();
  });

  it("일곱 언어 모두 기기 언어의 Intl 형식과 정확히 일치한다", () => {
    const locales = ["ko-KR", "en-US", "ja-JP", "zh-Hans", "zh-Hant", "es-419", "fr-FR"] as const;
    for (const locale of locales) {
      expect(formatCalendarMonthHeading({ year: 2026, month: 10 }, locale)).toBe(
        new Intl.DateTimeFormat(locale, { year: "numeric", month: "long", timeZone: "UTC" }).format(
          new Date(Date.UTC(2026, 9, 15, 12))
        )
      );
      const weekdays = formatCalendarWeekdays(locale, 7);
      expect(weekdays).toHaveLength(7);
      expect(weekdays[0]?.short).toBe(
        new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(
          new Date(Date.UTC(2026, 0, 4, 12))
        )
      );
      expect(formatCalendarDayAria({ year: 2026, month: 10, day: 23 }, locale)).toBe(
        new Intl.DateTimeFormat(locale, {
          year: "numeric",
          month: "long",
          day: "numeric",
          weekday: "long",
          timeZone: "UTC",
        }).format(new Date(Date.UTC(2026, 9, 23, 12)))
      );
    }
  });

  it("일곱 언어 × 12시간 · 24시간 표기(h11·h12·h23·h24)를 코어 parseTimeValue로 왕복하면 같은 시각으로 돌아온다", () => {
    const locales = ["ko-KR", "en-US", "ja-JP", "zh-Hans", "zh-Hant", "es-419", "fr-FR"] as const;
    const hourCycles = ["h11", "h12", "h23", "h24"] as const;
    const samples: ReadonlyArray<readonly [number, number]> = [
      [0, 0],
      [0, 30],
      [9, 0],
      [12, 0],
      [12, 30],
      [15, 30],
      [23, 59],
    ];
    for (const locale of locales) {
      for (const hourCycle of hourCycles) {
        for (const [hour, minute] of samples) {
          const formatted = formatCalendarTimeSlot(hour, minute, locale, hourCycle);
          const expected = { hour, minute, value: formatTimeValue(hour, minute) };
          expect(
            parseTimeValue(formatted, { hourCycle, locale }),
            `${locale} ${hourCycle} "${formatted}"`
          ).toEqual(expected);
        }
      }
    }
    // 캐나다 프랑스어(h 구분자) · 스페인어(NBSP 포함 p. m.) · 사용자 직접 입력 변형도 정확히 푼다.
    expect(parseTimeValue("3:30 pm")).toEqual({ hour: 15, minute: 30, value: "15:30" });
    expect(parseTimeValue("3:30pm")).toEqual({ hour: 15, minute: 30, value: "15:30" });
    expect(parseTimeValue("12:00 am")).toEqual({ hour: 0, minute: 0, value: "00:00" });
    expect(parseTimeValue("12:00 pm")).toEqual({ hour: 12, minute: 0, value: "12:00" });
    expect(parseTimeValue("오전 9:00")).toEqual({ hour: 9, minute: 0, value: "09:00" });
    expect(parseTimeValue("오후 3:30")).toEqual({ hour: 15, minute: 30, value: "15:30" });
    expect(parseTimeValue("오후3:30")).toEqual({ hour: 15, minute: 30, value: "15:30" });
    expect(parseTimeValue("오전 12:00")).toEqual({ hour: 0, minute: 0, value: "00:00" });
    expect(parseTimeValue("오후 12:30")).toEqual({ hour: 12, minute: 30, value: "12:30" });
    expect(parseTimeValue("午前9:30")).toEqual({ hour: 9, minute: 30, value: "09:30" });
    expect(parseTimeValue("午後 3:30")).toEqual({ hour: 15, minute: 30, value: "15:30" });
    expect(parseTimeValue("上午9:05")).toEqual({ hour: 9, minute: 5, value: "09:05" });
    expect(parseTimeValue("下午3:30")).toEqual({ hour: 15, minute: 30, value: "15:30" });
    expect(parseTimeValue("3:30 p.\u202fm.", { hourCycle: "h12", locale: "es-ES" })).toEqual({
      hour: 15,
      minute: 30,
      value: "15:30",
    });
    expect(parseTimeValue("3 h 30 p.m.", { hourCycle: "h12", locale: "fr-CA" })).toEqual({
      hour: 15,
      minute: 30,
      value: "15:30",
    });
    expect(parseTimeValue("15 h 30", { hourCycle: "h23", locale: "fr-CA" })).toEqual({
      hour: 15,
      minute: 30,
      value: "15:30",
    });
  });

  it("모호하거나 잘못된 12시간 · 24시간 시각 입력은 받지 않고 null로 거절한다", () => {
    const invalidInputs = [
      "",
      "   ",
      "abc",
      "13:30 pm",
      "15:00 am",
      "오후 13:00",
      "오전 14:30",
      "0:30 pm",
      "0:30 am",
      "오전 0:00",
      "3:30 p",
      "3:30 a",
      "3:30 p.",
      "3:30 pm.",
      "3:30 a.m",
      "AM 3:30 PM",
      "오전 3:30 오후",
      "AM 3:30 AM",
      "3 pm",
      "오후 3시",
      "3:5 pm",
      "24:00",
      "24:00 pm",
      "25:00",
      "12:60 pm",
      "3:30 pm tomorrow",
      "오후 3:30에",
    ];
    for (const raw of invalidInputs) {
      expect(parseTimeValue(raw), `default reject "${raw}"`).toBeNull();
      expect(parseTimeValue(raw, { hourCycle: "h12", locale: "en-US" }), `h12 reject "${raw}"`).toBeNull();
    }
    // h11에서만 0:MM + 오전/오후가 유효하고 13:MM + 오전/오후는 여전히 거절한다.
    expect(parseTimeValue("오전 0:30", { hourCycle: "h11", locale: "ko-KR" })).toEqual({
      hour: 0,
      minute: 30,
      value: "00:30",
    });
    expect(parseTimeValue("오후 0:30", { hourCycle: "h11", locale: "ko-KR" })).toEqual({
      hour: 12,
      minute: 30,
      value: "12:30",
    });
    expect(parseTimeValue("13:30 pm", { hourCycle: "h11", locale: "en-US" })).toBeNull();
  });
});

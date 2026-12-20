import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  defaultSendAtMs,
  formatScheduledAt,
  formatScheduledClock,
  formatScheduledDate,
  initialSendAtMs,
  scheduledPresets,
  scheduledZoneLabel,
  scheduledZoneLine,
  sendAtFromInputs,
  sendAtInputs,
  sendAtProblemRef,
  utcOffsetLabel,
  validateSendAt,
  type ScheduledTimeLocale,
} from "./presets";
import { formatCalendarTimeSlot, formatTimeValue, parseTimeValue } from "../../lib/calendar";
import { SCHEDULED_MAX_LEAD_MS, SCHEDULED_MIN_LEAD_MS } from "./types";
import { SCHEDULED_COPY, type ScheduledRef } from "./copy";
import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { catalog as esCatalog } from "../../i18n/generated/es-419";
import { catalog as frCatalog } from "../../i18n/generated/fr-FR";
import { catalog as jaCatalog } from "../../i18n/generated/ja-JP";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { catalog as zhHansCatalog } from "../../i18n/generated/zh-Hans";
import { catalog as zhHantCatalog } from "../../i18n/generated/zh-Hant";
import {
  createLocaleService,
  resolveLocaleContext,
  supportedLocales,
  type MessageCatalog,
  type SupportedLocale,
} from "../../i18n";
import { createMessageCopy } from "../../testkit";

const CATALOGS: Record<SupportedLocale, MessageCatalog> = {
  "ko-KR": koCatalog,
  "en-US": enCatalog,
  "ja-JP": jaCatalog,
  "zh-Hans": zhHansCatalog,
  "zh-Hant": zhHantCatalog,
  "es-419": esCatalog,
  "fr-FR": frCatalog,
};

function makeLocale(
  locale: SupportedLocale,
  deviceLanguages: readonly string[] = [locale],
  hourCycle?: "h11" | "h12" | "h23" | "h24"
): ScheduledTimeLocale {
  return createLocaleService({
    ...resolveLocaleContext(locale, {
      languages: deviceLanguages,
      timeZone: "Asia/Seoul",
      ...(hourCycle === undefined ? {} : { hourCycle }),
    }),
    catalog: CATALOGS[locale],
    fallbackCatalog: enCatalog,
  });
}

// 문장은 사전(`scheduled.json`)에 있고 프리셋·검증은 키를 돌려준다(#6058). 단정은 예전 한국어 문장 그대로다.
const koLocale = makeLocale("ko-KR");
const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const say = (ref: ScheduledRef) => {
  const speak = ko as unknown as (key: string, values?: unknown) => string;
  return ref.values === undefined ? speak(ref.key) : speak(ref.key, ref.values);
};

// 이 파일은 서머타임이 없는 Asia/Seoul로 고정한다: 문장·경계 시험이 실행하는 기계의 시간대와 무관하다.
// 서머타임·UTC 오프셋이 다른 시간대는 `presets.tz.test.ts`가 잰다.
beforeEach(() => {
  vi.stubEnv("TZ", "Asia/Seoul");
  // 시간대 고정이 실제로 먹었는지 첫 단정으로 잰다. 안 먹었는데 초록이 나오는 시험이 되지 않게.
  expect(new Date(2026, 0, 15, 12, 0).getTimezoneOffset()).toBe(-540);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/**
 * Asia/Seoul 벽시계 시각의 에포크. **프로세스의 TZ와 무관하게** 계산한다: 모듈 상수(`NOW`)는 `beforeEach`가 TZ를
 * 고정하기 전에 만들어지고, CI는 UTC로 돌아서 지역 시각으로 만들면 9시간이 어긋난다(서울은 서머타임이 없다).
 */
function at(year: number, month: number, day: number, hour: number, minute = 0): number {
  return Date.UTC(year, month - 1, day, hour - 9, minute, 0, 0);
}

// 2026-10-22(목) 14:30. 명세 예시(「내일 오전 9:00, 10월 23일 금요일」)가 이 날을 기준으로 쓰였다.
const NOW = at(2026, 10, 22, 14, 30);

describe("formatScheduledAt: the parts of a time (UI spec 0.2)", () => {
  it("writes 오늘·내일·모레 as words and gives the spec's aria sentence for 내일", () => {
    expect(formatScheduledAt(koLocale, at(2026, 10, 22, 15), NOW)).toEqual({
      day: "오늘",
      time: "오후 3:00",
      full: "오늘 오후 3:00",
      aria: "오늘 오후 3:00, 10월 22일 목요일",
    });
    expect(formatScheduledAt(koLocale, at(2026, 10, 23, 9), NOW)).toEqual({
      day: "내일",
      time: "오전 9:00",
      full: "내일 오전 9:00",
      aria: "내일 오전 9:00, 10월 23일 금요일",
    });
    expect(formatScheduledAt(koLocale, at(2026, 10, 24, 18, 5), NOW)).toEqual({
      day: "모레",
      time: "오후 6:05",
      full: "모레 오후 6:05",
      aria: "모레 오후 6:05, 10월 24일 토요일",
    });
  });

  it("writes every other day as a date with the weekday abbreviation, never as a bare weekday", () => {
    expect(formatScheduledAt(koLocale, at(2026, 10, 26, 9), NOW)).toEqual({
      day: "10월 26일 (월)",
      time: "오전 9:00",
      full: "10월 26일 (월) 오전 9:00",
      aria: "10월 26일 월요일 오전 9:00",
    });
    // 3~6일 뒤도 「목요일 오후 3:00」처럼 요일만 쓰지 않는다.
    for (let ahead = 3; ahead <= 9; ahead += 1) {
      const full = formatScheduledAt(koLocale, at(2026, 10, 22 + ahead, 15), NOW).full;
      expect(full, `+${ahead}일`).toMatch(/^\d+월 \d+일 \([일월화수목금토]\) 오후 3:00$/);
    }
  });

  it("has no word for yesterday: a past day other than today is a date", () => {
    expect(formatScheduledAt(koLocale, at(2026, 10, 21, 9), NOW).day).toBe("10월 21일 (수)");
  });

  it("adds the year only when it differs from now's year", () => {
    expect(formatScheduledAt(koLocale, at(2027, 1, 4, 9), NOW)).toEqual({
      day: "2027년 1월 4일 (월)",
      time: "오전 9:00",
      full: "2027년 1월 4일 (월) 오전 9:00",
      aria: "2027년 1월 4일 월요일 오전 9:00",
    });
    // 내일이 새해여도 말로 쓰고, 낭독의 날짜에는 해를 싣는다.
    const newYearsEve = at(2026, 12, 31, 20);
    expect(formatScheduledAt(koLocale, at(2027, 1, 1, 9), newYearsEve)).toEqual({
      day: "내일",
      time: "오전 9:00",
      full: "내일 오전 9:00",
      aria: "내일 오전 9:00, 2027년 1월 1일 금요일",
    });
  });

  it("uses a 12-hour clock with two-digit minutes: 12시는 오후, 0시는 오전 12시", () => {
    expect(formatScheduledAt(koLocale, at(2026, 10, 23, 12), NOW).time).toBe("오후 12:00");
    expect(formatScheduledAt(koLocale, at(2026, 10, 23, 0), NOW).time).toBe("오전 12:00");
    expect(formatScheduledAt(koLocale, at(2026, 10, 23, 0, 5), NOW).time).toBe("오전 12:05");
    expect(formatScheduledAt(koLocale, at(2026, 10, 23, 13, 7), NOW).time).toBe("오후 1:07");
    expect(formatScheduledAt(koLocale, at(2026, 10, 23, 9), NOW).time).toBe("오전 9:00");
  });

  it("counts days on the calendar, not in 24-hour blocks: 00:10 tomorrow is 내일 from 23:50 tonight", () => {
    const lateTonight = at(2026, 10, 22, 23, 50);
    expect(formatScheduledAt(koLocale, at(2026, 10, 23, 0, 10), lateTonight).day).toBe("내일");
    expect(formatScheduledAt(koLocale, at(2026, 10, 22, 23, 59), at(2026, 10, 22, 0, 1)).day).toBe("오늘");
  });

  it("formats the supporting date of a preset row", () => {
    expect(formatScheduledDate(koLocale, at(2026, 10, 23, 9), NOW)).toBe("10월 23일 (금)");
    expect(formatScheduledDate(koLocale, at(2027, 2, 1, 9), NOW)).toBe("2027년 2월 1일 (월)");
  });
});

describe("scheduledPresets: 내일 오전 9:00 and 다음 주 월요일 오전 9:00", () => {
  it("offers both from a Thursday, with the time, the supporting date and the aria sentence", () => {
    const presets = scheduledPresets(koLocale, NOW);
    expect(presets.map((preset) => preset.id)).toEqual(["tomorrow", "next-monday"]);
    expect(presets.map((preset) => ko(preset.labelKey))).toEqual(["내일", "다음 주 월요일"]);
    expect(presets.map((preset) => preset.atMs)).toEqual([at(2026, 10, 23, 9), at(2026, 10, 26, 9)]);
    expect(presets.map((preset) => preset.time)).toEqual(["오전 9:00", "오전 9:00"]);
    expect(presets.map((preset) => preset.date)).toEqual(["10월 23일 (금)", "10월 26일 (월)"]);
    expect(presets[0]?.aria).toBe("내일 오전 9:00, 10월 23일 금요일");
    expect(presets[1]?.aria).toBe("다음 주 월요일 오전 9:00, 10월 26일 월요일");
  });

  it("hides 다음 주 월요일 on a Sunday: it is the same instant as 내일", () => {
    const sundayNight = at(2026, 10, 25, 23, 0);
    const presets = scheduledPresets(koLocale, sundayNight);
    expect(presets.map((preset) => preset.id)).toEqual(["tomorrow"]);
    expect(presets[0]?.atMs).toBe(at(2026, 10, 26, 9));
    // 일요일 낮에도 같다.
    expect(scheduledPresets(koLocale, at(2026, 10, 25, 8, 0)).map((preset) => preset.id)).toEqual(["tomorrow"]);
  });

  it("never picks today's 09:00 as 다음 주 월요일, even at 00:30 on a Monday", () => {
    const mondayEarly = at(2026, 10, 26, 0, 30);
    const presets = scheduledPresets(koLocale, mondayEarly);
    expect(presets.map((preset) => preset.atMs)).toEqual([at(2026, 10, 27, 9), at(2026, 11, 2, 9)]);
  });

  it("crosses a month end: Saturday 31 October is followed by Sunday 1 November and Monday 2 November", () => {
    const presets = scheduledPresets(koLocale, at(2026, 10, 31, 22, 0));
    expect(presets.map((preset) => preset.atMs)).toEqual([at(2026, 11, 1, 9), at(2026, 11, 2, 9)]);
    expect(presets.map((preset) => preset.date)).toEqual(["11월 1일 (일)", "11월 2일 (월)"]);
    // 같은 경계가 1월 31일에도 있다.
    expect(scheduledPresets(koLocale, at(2026, 1, 31, 22, 0)).map((preset) => preset.atMs)).toEqual([
      at(2026, 2, 1, 9),
      at(2026, 2, 2, 9),
    ]);
    // 달 마지막 날이 일요일이면 다음 날이 곧 월요일이다.
    expect(scheduledPresets(koLocale, at(2026, 11, 29, 22, 0)).map((preset) => preset.id)).toEqual(["tomorrow"]);
  });

  it("lands on the next calendar day at 09:00 from just before and just after midnight", () => {
    const fridayLate = at(2026, 10, 23, 23, 59);
    const fridayStart = at(2026, 10, 23, 0, 0);
    expect(scheduledPresets(koLocale, fridayLate)[0]?.atMs).toBe(at(2026, 10, 24, 9));
    expect(scheduledPresets(koLocale, fridayStart)[0]?.atMs).toBe(at(2026, 10, 24, 9));
  });

  it("counts Saturday to Monday as two local days", () => {
    const presets = scheduledPresets(koLocale, at(2026, 10, 24, 18, 0));
    expect(presets.map((preset) => preset.atMs)).toEqual([at(2026, 10, 25, 9), at(2026, 10, 26, 9)]);
  });

  it("gives a year on the supporting date when the preset lands in another year", () => {
    const presets = scheduledPresets(koLocale, at(2026, 12, 31, 20, 0));
    expect(presets[0]?.date).toBe("2027년 1월 1일 (금)");
    expect(presets[1]?.date).toBe("2027년 1월 4일 (월)");
  });
});

describe("validateSendAt: 1분 뒤부터, 120일 안에서 (ADR-0208 D2)", () => {
  it("accepts exactly 60 seconds and exactly 120 days: the server says 이상 and 이하", () => {
    expect(validateSendAt(NOW + SCHEDULED_MIN_LEAD_MS, NOW)).toBeNull();
    expect(validateSendAt(NOW + SCHEDULED_MAX_LEAD_MS, NOW)).toBeNull();
    expect(validateSendAt(at(2026, 10, 23, 9), NOW)).toBeNull();
  });

  it("refuses one millisecond inside the minute, the present and the past as soon", () => {
    expect(validateSendAt(NOW + SCHEDULED_MIN_LEAD_MS - 1, NOW)).toBe("soon");
    expect(validateSendAt(NOW, NOW)).toBe("soon");
    expect(validateSendAt(NOW - 1, NOW)).toBe("soon");
    expect(validateSendAt(at(2020, 1, 1, 9), NOW)).toBe("soon");
  });

  it("refuses one millisecond past 120 days as far", () => {
    expect(validateSendAt(NOW + SCHEDULED_MAX_LEAD_MS + 1, NOW)).toBe("far");
  });

  it("calls a missing or non-finite value invalid", () => {
    expect(validateSendAt(null, NOW)).toBe("invalid");
    expect(validateSendAt(Number.NaN, NOW)).toBe("invalid");
    expect(validateSendAt(Number.POSITIVE_INFINITY, NOW)).toBe("invalid");
  });

  it("answers each problem with the dialog's spec sentence", () => {
    expect(say(sendAtProblemRef("soon"))).toBe("1분 뒤부터 예약할 수 있어요");
    expect(say(sendAtProblemRef("far"))).toBe("120일 안에서 골라 주세요");
    expect(say(sendAtProblemRef("invalid"))).toBe("날짜와 시간을 확인해 주세요");
  });
});

describe("dialog values: 내일 오전 9:00 first, then the row's own time", () => {
  it("starts a new schedule at tomorrow 09:00, not an hour from now", () => {
    expect(defaultSendAtMs(NOW)).toBe(at(2026, 10, 23, 9));
    expect(defaultSendAtMs(NOW)).toBe(scheduledPresets(koLocale, NOW)[0]?.atMs);
  });

  it("starts 시간 바꾸기·다시 예약 at the row's sendAtMs when it can still be scheduled", () => {
    const row = at(2026, 10, 26, 15, 30);
    expect(initialSendAtMs(row, NOW)).toBe(row);
  });

  it("falls back to tomorrow 09:00 when the row's time has passed or is inside the minute", () => {
    expect(initialSendAtMs(at(2026, 10, 22, 9, 0), NOW)).toBe(at(2026, 10, 23, 9));
    expect(initialSendAtMs(NOW + 30_000, NOW)).toBe(at(2026, 10, 23, 9));
    expect(initialSendAtMs(NOW + SCHEDULED_MAX_LEAD_MS + 1, NOW)).toBe(at(2026, 10, 23, 9));
    expect(initialSendAtMs(undefined, NOW)).toBe(at(2026, 10, 23, 9));
  });

  it("turns the two input fields into the time that will actually be set, and back", () => {
    expect(sendAtFromInputs("2026-10-23", "09:00")).toBe(at(2026, 10, 23, 9));
    expect(sendAtInputs(at(2026, 10, 23, 9, 5))).toEqual({ date: "2026-10-23", time: "09:05" });
    const ms = at(2026, 12, 31, 23, 59);
    const inputs = sendAtInputs(ms);
    expect(sendAtFromInputs(inputs.date, inputs.time)).toBe(ms);
  });

  it("rejects a date that does not exist instead of rolling it into the next month", () => {
    expect(sendAtFromInputs("2026-02-31", "09:00")).toBeNull();
    expect(sendAtFromInputs("2026-04-31", "09:00")).toBeNull();
    expect(sendAtFromInputs("2026-13-01", "09:00")).toBeNull();
    expect(sendAtFromInputs("", "09:00")).toBeNull();
    expect(sendAtFromInputs("2026-10-23", "")).toBeNull();
    expect(sendAtFromInputs("2026-10-23", "25:00")).toBeNull();
  });
});

describe("the time zone line", () => {
  it("writes the zone name with the UTC offset of the chosen day", () => {
    const tomorrow = at(2026, 10, 23, 9);
    expect(utcOffsetLabel(tomorrow)).toBe("UTC+9");
    expect(scheduledZoneLabel(tomorrow)).toBe("Asia/Seoul (UTC+9)");
    expect(say(scheduledZoneLine(tomorrow))).toBe("Asia/Seoul (UTC+9) 기준이에요");
  });

  it("lets a host inject the zone name, and falls back to the offset alone without one", () => {
    const tomorrow = at(2026, 10, 23, 9);
    expect(scheduledZoneLabel(tomorrow, "Test/Zone")).toBe("Test/Zone (UTC+9)");
    expect(scheduledZoneLabel(tomorrow, "")).toBe("UTC+9");
    expect(say(scheduledZoneLine(tomorrow, ""))).toBe("UTC+9 기준이에요");
  });
});

describe("seven-locale scheduled time formatting (#6511)", () => {
  const FOREIGN_SCRIPT: Record<SupportedLocale, RegExp> = {
    "ko-KR": /[A-Za-z\u3040-\u30ff\u4e00-\u9fff]/,
    "en-US": /[가-힣\u3040-\u30ff\u4e00-\u9fff]/,
    "ja-JP": /[가-힣A-Za-z]/,
    "zh-Hans": /[가-힣A-Za-z\u3040-\u30ff]/,
    "zh-Hant": /[가-힣A-Za-z\u3040-\u30ff]/,
    "es-419": /[가-힣\u3040-\u30ff\u4e00-\u9fff]|\b(?:AM|PM)\b/,
    "fr-FR": /[가-힣\u3040-\u30ff\u4e00-\u9fff]/,
  };

  it("formats English presets and result sentences with zero Hangul even under a Korean device region", () => {
    for (const enLocale of [makeLocale("en-US"), makeLocale("en-US", ["ko-KR"])]) {
      const tomorrow = formatScheduledAt(enLocale, at(2026, 10, 23, 9), NOW);
      const later = formatScheduledAt(enLocale, at(2026, 10, 26, 15, 30), NOW);
      const nextYear = formatScheduledAt(enLocale, at(2027, 1, 4, 9), NOW);
      const presets = scheduledPresets(enLocale, NOW);

      expect(tomorrow).toEqual({
        day: "tomorrow",
        time: "9:00 AM",
        full: "tomorrow at 9:00 AM",
        aria: "tomorrow at 9:00 AM, Friday, October 23",
      });
      expect(later).toEqual({
        day: "Mon, Oct 26",
        time: "3:30 PM",
        full: "Mon, Oct 26 at 3:30 PM",
        aria: "Monday, October 26 at 3:30 PM",
      });
      expect(nextYear.day).toBe("Mon, Jan 4, 2027");
      expect(enLocale.formatMessage(SCHEDULED_COPY.dialog.preview, { when: tomorrow.full })).toBe(
        "Sends tomorrow at 9:00 AM"
      );
      expect(presets.map((preset) => enLocale.formatMessage(SCHEDULED_COPY.preset.labelTime, {
        label: enLocale.formatMessage(preset.labelKey),
        time: preset.time,
      }))).toEqual(["Tomorrow 9:00 AM", "Next Monday 9:00 AM"]);
      expect(presets.map((preset) => preset.date)).toEqual(["Fri, Oct 23", "Mon, Oct 26"]);

      const allText = [
        tomorrow.day, tomorrow.time, tomorrow.full, tomorrow.aria,
        later.day, later.time, later.full, later.aria,
        nextYear.day, nextYear.time, nextYear.full, nextYear.aria,
        ...presets.flatMap((preset) => [enLocale.formatMessage(preset.labelKey), preset.time, preset.date, preset.aria]),
      ];
      for (const value of allText) {
        expect(value).not.toMatch(/[가-힣]/);
      }
    }
  });

  it("produces zero foreign-language characters across all seven locales for every date, time, preset, and result sentence", () => {
    const samples = [
      at(2026, 10, 22, 15, 5), // 오늘
      at(2026, 10, 23, 9, 0),  // 내일
      at(2026, 10, 24, 18, 5), // 모레 / +2일
      at(2026, 10, 26, 9, 0),  // 다음 주
      at(2027, 1, 4, 9, 0),    // 다른 해
    ];

    for (const localeId of supportedLocales) {
      for (const hourCycle of [undefined, "h12" as const, "h23" as const]) {
        const locale = makeLocale(localeId, [localeId], hourCycle);
        const forbidden = FOREIGN_SCRIPT[localeId];
        for (const sample of samples) {
          const parts = formatScheduledAt(locale, sample, NOW);
          const shortDate = formatScheduledDate(locale, sample, NOW);
          const preview = locale.formatMessage(SCHEDULED_COPY.dialog.preview, { when: parts.full });
          const listWhen = locale.formatMessage(SCHEDULED_COPY.list.when, { when: parts.full });
          const status = locale.formatMessage(SCHEDULED_COPY.status.scheduled, { when: parts.full });
          const review = locale.formatMessage(SCHEDULED_COPY.review.when, { when: parts.full });
          for (const text of [parts.day, parts.time, parts.full, parts.aria, shortDate, preview, listWhen, status, review]) {
            expect(text.length, `${localeId} (${hourCycle ?? "default"})`).toBeGreaterThan(0);
            expect(text, `${localeId} (${hourCycle ?? "default"}): ${text}`).not.toMatch(forbidden);
          }
        }
        for (const preset of scheduledPresets(locale, NOW)) {
          const itemLabel = locale.formatMessage(SCHEDULED_COPY.preset.labelTime, {
            label: locale.formatMessage(preset.labelKey),
            time: preset.time,
          });
          for (const text of [itemLabel, preset.time, preset.date, preset.aria]) {
            expect(text, `${localeId} preset (${hourCycle ?? "default"}): ${text}`).not.toMatch(forbidden);
          }
        }
      }
    }
  });
});

describe("12-hour and 24-hour consistency, Intl draft clocks, and preset aria parity (#6539)", () => {
  const MERIDIEM_12H_RE = /오전|오후|\b(?:AM|PM)\b|a\.m\.|p\.m\.|午前|午後|上午|下午|matin|après-midi/i;

  it("follows locale.context.hourCycle in ko-KR: 24h device uses 09:00/15:30, 12h device uses 오전/오후", () => {
    const koH23 = makeLocale("ko-KR", ["ko-KR"], "h23");
    const koH24 = makeLocale("ko-KR", ["ko-KR"], "h24");
    const koH12 = makeLocale("ko-KR", ["ko-KR"], "h12");
    const koH11 = makeLocale("ko-KR", ["ko-KR"], "h11");

    expect(formatScheduledClock(koH23, 9, 0)).toBe("09:00");
    expect(formatScheduledClock(koH23, 15, 30)).toBe("15:30");
    expect(formatScheduledAt(koH23, at(2026, 10, 23, 9, 0), NOW)).toEqual({
      day: "내일",
      time: "09:00",
      full: "내일 09:00",
      aria: "내일 09:00, 10월 23일 금요일",
    });
    expect(formatScheduledAt(koH23, at(2026, 10, 26, 15, 30), NOW).full).toBe("10월 26일 (월) 15:30");
    expect(scheduledPresets(koH23, NOW).map((p) => p.time)).toEqual(["09:00", "09:00"]);
    expect(formatScheduledClock(koH24, 0, 0)).toBe("24:00");

    expect(formatScheduledClock(koH12, 0, 0)).toBe("오전 12:00");
    expect(formatScheduledClock(koH11, 0, 0)).toBe("오전 0:00");
    expect(formatScheduledClock(koH12, 9, 0)).toBe("오전 9:00");
    expect(formatScheduledClock(koH12, 15, 30)).toBe("오후 3:30");
  });

  it("uses Intl formatting for French and all non-Korean locales across 12h and 24h without hand-written fr-FR matin/après-midi", () => {
    const nonKorean = supportedLocales.filter((localeId) => localeId !== "ko-KR");
    const times: ReadonlyArray<readonly [number, number]> = [
      [0, 0],
      [9, 0],
      [15, 5],
      [21, 30],
    ];
    for (const localeId of nonKorean) {
      for (const hourCycle of ["h11", "h12", "h23", "h24"] as const) {
        const locale = makeLocale(localeId, [localeId], hourCycle);
        for (const [hour, minute] of times) {
          const expected = formatCalendarTimeSlot(hour, minute, locale.context.formatLocale, hourCycle);
          const actual = formatScheduledClock(locale, hour, minute);
          expect(actual, `${localeId} ${hourCycle} ${hour}:${minute}`).toBe(expected);
          if (localeId === "fr-FR") {
            expect(actual).not.toMatch(/matin|après-midi/i);
          }
        }
      }
    }
  });

  it("keeps zero 12h/24h mixing across all seven locales under both h12 and h23", () => {
    const morning = at(2026, 10, 23, 9, 0);
    const afternoon = at(2026, 10, 26, 15, 30);

    for (const localeId of supportedLocales) {
      const h12 = makeLocale(localeId, [localeId], "h12");
      const h23 = makeLocale(localeId, [localeId], "h23");

      // 24시간제: 12시간 표지 0, 15:30은 24시간 시(15) 포함, 프리셋·결과·시각 함수 일치
      const atMorning24 = formatScheduledAt(h23, morning, NOW);
      const atAfternoon24 = formatScheduledAt(h23, afternoon, NOW);
      const presets24 = scheduledPresets(h23, NOW);
      expect(atMorning24.time, `${localeId} h23 morning`).toBe(formatScheduledClock(h23, 9, 0));
      expect(atAfternoon24.time, `${localeId} h23 afternoon`).toBe(formatScheduledClock(h23, 15, 30));
      expect(presets24.every((p) => p.time === atMorning24.time), `${localeId} h23 presets`).toBe(true);
      for (const text of [
        atMorning24.time,
        atMorning24.full,
        atMorning24.aria,
        atAfternoon24.time,
        atAfternoon24.full,
        atAfternoon24.aria,
        ...presets24.flatMap((p) => [p.time, p.aria]),
      ]) {
        expect(text, `${localeId} h23 no 12h marker: ${text}`).not.toMatch(MERIDIEM_12H_RE);
      }
      expect(atAfternoon24.time, `${localeId} h23 has 15:30`).toContain("15:30");

      // 12시간제: 15:30은 24시간 시(15:30) 0, 3:30 포함, 프리셋·결과·시각 함수 일치
      const atMorning12 = formatScheduledAt(h12, morning, NOW);
      const atAfternoon12 = formatScheduledAt(h12, afternoon, NOW);
      const presets12 = scheduledPresets(h12, NOW);
      expect(atMorning12.time, `${localeId} h12 morning`).toBe(formatScheduledClock(h12, 9, 0));
      expect(atAfternoon12.time, `${localeId} h12 afternoon`).toBe(formatScheduledClock(h12, 15, 30));
      expect(presets12.every((p) => p.time === atMorning12.time), `${localeId} h12 presets`).toBe(true);
      expect(atAfternoon12.time, `${localeId} h12 no 15:30`).not.toContain("15:30");
      expect(atAfternoon12.full, `${localeId} h12 full no 15:30`).not.toContain("15:30");
      expect(atAfternoon12.time, `${localeId} h12 has 3:30`).toMatch(/0?3:30/);
      if (localeId === "ko-KR") {
        expect(atMorning12.time).toBe("오전 9:00");
        expect(atAfternoon12.time).toBe("오후 3:30");
        expect(atMorning12.time).not.toMatch(/\b(?:AM|PM)\b/);
      }
      if (localeId === "fr-FR") {
        expect(atMorning12.time).not.toMatch(/matin|après-midi/i);
        expect(atAfternoon12.time).not.toMatch(/matin|après-midi/i);
      }
    }
  });

  it("round-trips formatScheduledClock through parseTimeValue across all seven locales and hour cycles", () => {
    const hourCycles = ["h11", "h12", "h23", "h24"] as const;
    const samples: ReadonlyArray<readonly [number, number]> = [
      [0, 0],
      [0, 30],
      [9, 0],
      [12, 0],
      [15, 30],
      [23, 59],
    ];
    for (const localeId of supportedLocales) {
      for (const hourCycle of hourCycles) {
        const locale = makeLocale(localeId, [localeId], hourCycle);
        for (const [hour, minute] of samples) {
          const displayed = formatScheduledClock(locale, hour, minute);
          expect(
            parseTimeValue(displayed, {
              hourCycle: locale.context.hourCycle,
              locale: locale.context.formatLocale,
            }),
            `${localeId} ${hourCycle} "${displayed}"`
          ).toEqual({ hour, minute, value: formatTimeValue(hour, minute) });
        }
      }
    }
  });

  it("formats preset aria with consistent year inclusion and leading letter across locales", () => {
    const enLocale = makeLocale("en-US");
    const frLocale = makeLocale("fr-FR", ["fr-FR"], "h23");
    const enSameYear = scheduledPresets(enLocale, NOW);
    const frSameYear = scheduledPresets(frLocale, NOW);

    expect(enSameYear[0]?.aria).toBe("Tomorrow 9:00 AM, Friday, October 23");
    expect(enSameYear[1]?.aria).toBe("Next Monday 9:00 AM, Monday, October 26");
    expect(enSameYear[0]?.aria).not.toContain("2026");
    expect(enSameYear[1]?.aria).not.toContain("2026");

    expect(frSameYear[0]?.aria).toBe("Demain à 9:00, vendredi 23 octobre");
    expect(frSameYear[0]?.aria).not.toContain("2026");

    // 보이는 이름이 낭독 이름의 첫머리에 있어야 음성 제어가 단추를 찾는다(두 프리셋 모두).
    const koSameYear = scheduledPresets(koLocale, NOW);
    for (const preset of enSameYear) {
      expect(preset.aria.startsWith(enLocale.formatMessage(preset.labelKey))).toBe(true);
    }
    for (const preset of frSameYear) {
      expect(preset.aria.startsWith(frLocale.formatMessage(preset.labelKey))).toBe(true);
    }
    for (const preset of koSameYear) {
      expect(preset.aria.startsWith(koLocale.formatMessage(preset.labelKey))).toBe(true);
    }
    expect(enSameYear.length).toBe(2);
    expect(koSameYear.length).toBe(2);

    const newYearsEve = at(2026, 12, 31, 20, 0);
    const enCrossYear = scheduledPresets(enLocale, newYearsEve);
    const koCrossYear = scheduledPresets(koLocale, newYearsEve);
    expect(enCrossYear[0]?.aria).toBe("Tomorrow 9:00 AM, Friday, January 1, 2027");
    expect(koCrossYear[0]?.aria).toBe("내일 오전 9:00, 2027년 1월 1일 금요일");
  });
});

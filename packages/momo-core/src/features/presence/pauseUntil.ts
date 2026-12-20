import {
  customExpiryAtMs,
  localDateInputValue,
} from "./customStatus";
import type { LocaleService } from "../../i18n/context";
import type { PlainMessageKey } from "../../i18n/keys";

// 문구와 날짜·시각 템플릿은 `i18n/catalogs/<언어>/presence.json`에 있다.
type FormatMessage = LocaleService["formatMessage"];

// =============================================================================
// 알림 일시 중지·방해 금지의 기한 (ADR-0204 D2, #2899).
//
// 멈춤에는 **항상 기한이 있다.** 두 스위치(알림 일시 중지, 방해 금지)는 기한을 고르고
// 나서야 켜지고, 「직접 끌 때까지」는 고를 수 없다. 서버 계약은 그대로다
// (`dndUntilMs`, `null` = 기한 없음) — 이미 있는 기한 없는 행은 판정을 바꾸지 않고
// 화면에서 「기한 없음 · 기한 정하기」로 보일 뿐이다.
//
// 이 파일은 순수 함수와 낱말만 둔다. 폰과 웹이 같은 목록·같은 시각 계산·같은 문장을
// 쓰도록 한 곳에 있다(`presence/model.ts` 가 낱말을 코어에 두는 이유와 같다). 모든
// 함수는 `nowMs` 를 받는다 — 지금 시각을 안에서 읽지 않으니 시험이 시계를 고정한다.
//
// ## 시각은 로컬 시계로 읽는다
//
// 「내일 오전 9시」는 이 기기의 달력과 시계로 센다. 서버는 에폭 ms 만 받으므로 어느
// 시간대의 9시인지는 서버가 알 필요가 없다. 날짜를 더할 때는 `setDate` 로 하루를 더한 뒤
// `setHours` 로 9시를 맞춘다 — 24시간을 더하면 서머타임이 있는 날 8시나 10시가 된다.
//
// ## 「다음 주 월요일」 = 오늘보다 **뒤의** 첫 월요일
//
// 월요일에 고르면 7일 뒤, 일요일에 고르면 내일이다. 그래서 일요일에는 이 선택이
// 「내일 오전 9시까지」와 같은 시각이 되고, 같은 시각을 두 줄로 세우지 않으려고
// `pauseUntilOptions` 가 뒤의 것을 뺀다.
//
// ## 「내일」은 달력의 내일이다
//
// 새벽 1시에 「내일 오전 9시까지」를 고르면 32시간이다. 오늘 아침 9시를 뜻했다면 짧은
// 선택(30분·1시간·2시간) 또는 「직접 고르기」가 있다. 줄에 고른 시각이 날짜와 함께
// 보이므로(`pauseUntilHint`) 틀린 선택은 누르기 전에 읽힌다.
// =============================================================================

export type PauseUntilPreset = "30m" | "1h" | "2h" | "tomorrow" | "nextMonday";

/** 목록의 한 줄. `custom` 은 시각을 직접 고르는 길이다. */
export type PauseUntilChoice = PauseUntilPreset | "custom";

export interface PauseUntilOption {
  id: PauseUntilChoice;
  labelKey: PlainMessageKey;
}

/**
 * 기한 목록의 **차례와 낱말**. 「직접 끌 때까지」는 없다 — 목록에 넣는 순간 15일 동안
 * 풀리지 않은 일시 중지가 다시 생긴다.
 */
export const PAUSE_UNTIL_OPTIONS: readonly PauseUntilOption[] = [
  { id: "30m", labelKey: "presence.pausePreset.min30" },
  { id: "1h", labelKey: "presence.pausePreset.hour1" },
  { id: "2h", labelKey: "presence.pausePreset.hour2" },
  { id: "tomorrow", labelKey: "presence.pausePreset.tomorrow" },
  { id: "nextMonday", labelKey: "presence.pausePreset.nextMonday" },
  { id: "custom", labelKey: "presence.pausePreset.custom" },
];

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const MORNING_HOUR = 9;

/** 오늘로부터 `addDays` 일 뒤, 이 기기 시계의 오전 9시. */
function morningAtMs(nowMs: number, addDays: number): number {
  const at = new Date(nowMs);
  at.setDate(at.getDate() + addDays);
  at.setHours(MORNING_HOUR, 0, 0, 0);
  return at.getTime();
}

/** 오늘보다 뒤의 첫 월요일까지 남은 날수. 월 7 · 화 6 · … · 토 2 · 일 1. */
function daysUntilNextMonday(nowMs: number): number {
  const weekday = new Date(nowMs).getDay();
  return ((8 - weekday) % 7) || 7;
}

/** 고른 선택이 끝나는 시각(에폭 ms). `custom` 은 여기서 다루지 않는다. */
export function pauseUntilAtMs(
  preset: PauseUntilPreset,
  nowMs: number
): number {
  switch (preset) {
    case "30m":
      return nowMs + 30 * MINUTE_MS;
    case "1h":
      return nowMs + 60 * MINUTE_MS;
    case "2h":
      return nowMs + 120 * MINUTE_MS;
    case "tomorrow":
      return morningAtMs(nowMs, 1);
    case "nextMonday":
      return morningAtMs(nowMs, daysUntilNextMonday(nowMs));
  }
}

/**
 * 지금 보여 줄 기한 목록. 일요일에는 「다음 주 월요일」이 「내일」과 같은 시각이라 뺀다.
 */
export function pauseUntilOptions(nowMs: number): readonly PauseUntilOption[] {
  const sameMorning =
    pauseUntilAtMs("tomorrow", nowMs) === pauseUntilAtMs("nextMonday", nowMs);
  return sameMorning
    ? PAUSE_UNTIL_OPTIONS.filter((option) => option.id !== "nextMonday")
    : PAUSE_UNTIL_OPTIONS;
}

/** 12시간제 시계 — 한국어 「오후 9:30」, 자정은 「오전 12:05」, 정오는 「오후 12:00」. */
function clock12(formatMessage: FormatMessage, at: Date): string {
  const hour = at.getHours();
  const minute = String(at.getMinutes()).padStart(2, "0");
  const meridiem = hour < 12 ? "am" : "pm";
  const hour12 = String(hour % 12 === 0 ? 12 : hour % 12);
  return formatMessage("presence.pauseUntil.clock12", {
    meridiem,
    hour: hour12,
    minute,
  });
}

/** 이 기기 달력으로 `at` 이 `now` 보다 며칠 뒤인가(서머타임에 흔들리지 않게 날짜로 센다). */
function calendarDaysAhead(at: Date, now: Date): number {
  const atDay = Date.UTC(at.getFullYear(), at.getMonth(), at.getDate());
  const nowDay = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((atDay - nowDay) / DAY_MS);
}

/** 한국어 「10월 19일(월)」 — 해가 다르면 「2027년 1월 3일(일)」. */
function absoluteDate(formatMessage: FormatMessage, at: Date, now: Date): string {
  const month = String(at.getMonth() + 1);
  const day = String(at.getDate());
  const weekday = String(at.getDay());
  if (at.getFullYear() === now.getFullYear()) {
    return formatMessage("presence.pauseUntil.dateThisYear", {
      month,
      day,
      weekday,
    });
  }
  return formatMessage("presence.pauseUntil.dateWithYear", {
    year: String(at.getFullYear()),
    month,
    day,
    weekday,
  });
}

/**
 * 기한의 이름 — 「오후 9:30까지」. 오늘이면 시계만, 내일이면 「내일 오전 9:00까지」,
 * 그 뒤로는 날짜가 붙는다(「10월 19일(월) 오전 9:00까지」).
 *
 * 12시간제인 것은 ADR-0204 D3 이 이 줄을 「오후 9:30까지」로 적었기 때문이다. 상태 글의
 * 만료(`statusExpiryShortLabel`, 24시간제)와 다른 기능의 다른 문장이다.
 */
export function pauseUntilLabel(
  formatMessage: FormatMessage,
  atMs: number,
  nowMs: number
): string {
  const at = new Date(atMs);
  const now = new Date(nowMs);
  const ahead = calendarDaysAhead(at, now);
  const time = clock12(formatMessage, at);
  if (ahead <= 0) {
    return formatMessage("presence.pauseUntil.untilToday", { time });
  }
  if (ahead === 1) {
    return formatMessage("presence.pauseUntil.untilTomorrow", { time });
  }
  return formatMessage("presence.pauseUntil.untilDate", {
    date: absoluteDate(formatMessage, at, now),
    time,
  });
}

/**
 * 알고 있는 기한이 이미 지났는가(지금과 같은 시각도 지난 것이다). **서버에 다시 물을 때**다 —
 * 화면이 스스로 멈춤을 풀었다고 말하는 판정이 아니다. 서버는 만료 시각에 이벤트를 보내지 않고
 * (`RosterMember.dndUntilMs`), 클라이언트의 질의 캐시는 30초 동안 신선하다고 믿으므로, 기한이 지난
 * 줄은 다시 읽어야 서버의 답(`auto` / `dnd:false`)을 그린다. 서버 시계와 이 기기 시계가 다르면 지났다고
 * 본 뒤에도 서버가 아직 켜져 있다고 답할 수 있다 — 그 답이 이긴다(ADR-0204 D2·D3).
 */
export function pauseUntilElapsed(
  untilMs: number | undefined,
  nowMs: number
): boolean {
  return untilMs !== undefined && untilMs <= nowMs;
}

/** 기한 없는 행의 이름 — 「기한 없음」. */
export const PAUSE_UNTIL_NONE_LABEL_KEY = "presence.pauseUntil.none" satisfies PlainMessageKey;

/** 기한 없는 행에서 기한을 거는 길의 낱말. */
export const PAUSE_UNTIL_SET_ACTION_KEY = "presence.pauseUntil.setAction" satisfies PlainMessageKey;

/** 기한이 있는 행에서 기한을 다시 고르는 길의 낱말. */
export const PAUSE_UNTIL_CHANGE_ACTION_KEY = "presence.pauseUntil.changeAction" satisfies PlainMessageKey;

/** 알림 일시 중지가 켜져 있는 동안 스위치 줄이 말하는 것. 기한은 따로 줄이 말한다. */
export const PAUSE_ACTIVE_NOTE_KEY = "presence.pauseUntil.activeNote" satisfies PlainMessageKey;

/** ADR-0204 D2 의 줄: 「기한 없음 · 기한 정하기」. */
export const PAUSE_UNTIL_NONE_ACTION_LABEL_KEY = "presence.pauseUntil.noneActionLabel" satisfies PlainMessageKey;

/** 진행 중인 기한의 이름: 값이 있으면 「오후 9:30까지」, 없으면 「기한 없음」. */
export function pauseUntilStateLabel(
  formatMessage: FormatMessage,
  untilMs: number | undefined,
  nowMs: number
): string {
  return untilMs === undefined
    ? formatMessage(PAUSE_UNTIL_NONE_LABEL_KEY)
    : pauseUntilLabel(formatMessage, untilMs, nowMs);
}

/** 진행 중인 기한의 한 줄 안내: 값이 있으면 「지금은 오후 9:30까지예요.」, 없으면 「지금은 기한이 없어요.」. */
export function pauseUntilCurrentLabel(
  formatMessage: FormatMessage,
  untilMs: number | undefined,
  nowMs: number
): string {
  return untilMs === undefined
    ? formatMessage("presence.pauseUntil.currentNone")
    : formatMessage("presence.pauseUntil.currentUntil", {
        until: pauseUntilLabel(formatMessage, untilMs, nowMs),
      });
}

/**
 * 기한 행에 곁들이는 구체적인 끝 시각. 짧은 선택(30분·1시간·2시간)은 「오후 9:30까지」,
 * 날짜로 이름 붙은 선택은 줄 이름에 「오전 9시까지」가 이미 있으므로 날짜만 말한다 —
 * 「내일 오전 9시까지 / 내일 오전 9:00까지」처럼 같은 말을 두 번 읽히지 않는다.
 */
export function pauseUntilHint(
  formatMessage: FormatMessage,
  preset: PauseUntilPreset,
  nowMs: number
): string {
  const atMs = pauseUntilAtMs(preset, nowMs);
  if (preset === "tomorrow" || preset === "nextMonday") {
    return absoluteDate(formatMessage, new Date(atMs), new Date(nowMs));
  }
  return pauseUntilLabel(formatMessage, atMs, nowMs);
}

export type CustomPauseUntil =
  | { ok: true; atMs: number }
  | { ok: false; reason: "invalid" | "past" };

/**
 * 「직접 고르기」의 날짜(`YYYY-MM-DD`)와 시각(`HH:MM`)을 끝 시각으로 바꾼다.
 *
 * `customExpiryAtMs` 는 「2월 31일」을 3월 3일로 말없이 굴린다. 입력 칸이 만들 수 없는
 * 날짜지만, 거절이 아니라 다른 날 오전에 멈추는 쪽이 사고라서 되읽어 같은지 본다.
 * 서버는 미래가 아니면 400 이므로 지난 시각은 보내기 전에 막는다.
 */
export function customPauseUntil(
  date: string,
  time: string,
  nowMs: number
): CustomPauseUntil {
  const atMs = customExpiryAtMs(date, time);
  if (atMs === null || localDateInputValue(atMs) !== date) {
    return { ok: false, reason: "invalid" };
  }
  if (atMs <= nowMs) return { ok: false, reason: "past" };
  return { ok: true, atMs };
}

// ---- 문장 ---------------------------------------------------------------------

export const PAUSE_UNTIL_INVALID_MESSAGE_KEY = "presence.pauseUntil.invalid" satisfies PlainMessageKey;

/**
 * 연결이 끊겼을 때 기한 장이 말하는 이유. 폰은 끊긴 동안 쓰기를 잠그고(대기열에 쌓인 뮤테이션은
 * 낙관값만 칠한 채 멈췄다가 재연결 뒤에 **지난 절대 시각**으로 나가 400 으로 되돌아온다), 웹은
 * 같은 문장으로 확인을 잠근다. 두 표면이 같은 상황에 같은 말을 한다.
 */
export const PAUSE_UNTIL_OFFLINE_REASON_KEY = "presence.pauseUntil.offlineReason" satisfies PlainMessageKey;
export const PAUSE_UNTIL_PAST_MESSAGE_KEY = "presence.pauseUntil.past" satisfies PlainMessageKey;

export function customPauseUntilMessageKey(
  reason: "invalid" | "past"
): PlainMessageKey {
  return reason === "past"
    ? PAUSE_UNTIL_PAST_MESSAGE_KEY
    : PAUSE_UNTIL_INVALID_MESSAGE_KEY;
}

/** 어떤 스위치의 기한을 고르는가: 알림 일시 중지, 또는 방해 금지(알림도 함께 멈춘다). */
export type PauseUntilKind = "pause" | "dnd";

export const PAUSE_UNTIL_PAUSE_TITLE_KEY = "presence.pauseUntil.pauseTitle" satisfies PlainMessageKey;
export const PAUSE_UNTIL_DND_TITLE_KEY = "presence.pauseUntil.dndTitle" satisfies PlainMessageKey;

export const PAUSE_UNTIL_PAUSE_DESCRIPTION_KEY = "presence.pauseUntil.pauseDescription" satisfies PlainMessageKey;

export const PAUSE_UNTIL_DND_DESCRIPTION_KEY = "presence.pauseUntil.dndDescription" satisfies PlainMessageKey;

export const PAUSE_UNTIL_PAUSE_CONFIRM_LABEL_KEY = "presence.pauseUntil.pauseConfirm" satisfies PlainMessageKey;
export const PAUSE_UNTIL_DND_CONFIRM_LABEL_KEY = "presence.pauseUntil.dndConfirm" satisfies PlainMessageKey;

/**
 * 짧은 선택 줄을 읽어 주는 힌트 — 이 줄은 **누르면 곧바로 켜진다**(확인 단계가 없다).
 * 시각을 직접 정하는 「직접 고르기」 줄은 펼치기만 하므로 이 힌트를 달지 않는다.
 */
export const PAUSE_UNTIL_PAUSE_PRESET_HINT_KEY = "presence.pauseUntil.pausePresetHint" satisfies PlainMessageKey;
export const PAUSE_UNTIL_DND_PRESET_HINT_KEY = "presence.pauseUntil.dndPresetHint" satisfies PlainMessageKey;

export function pauseUntilTitleKey(kind: PauseUntilKind): PlainMessageKey {
  return kind === "dnd" ? PAUSE_UNTIL_DND_TITLE_KEY : PAUSE_UNTIL_PAUSE_TITLE_KEY;
}

export function pauseUntilDescriptionKey(kind: PauseUntilKind): PlainMessageKey {
  return kind === "dnd"
    ? PAUSE_UNTIL_DND_DESCRIPTION_KEY
    : PAUSE_UNTIL_PAUSE_DESCRIPTION_KEY;
}

export function pauseUntilConfirmLabelKey(kind: PauseUntilKind): PlainMessageKey {
  return kind === "dnd"
    ? PAUSE_UNTIL_DND_CONFIRM_LABEL_KEY
    : PAUSE_UNTIL_PAUSE_CONFIRM_LABEL_KEY;
}

export function pauseUntilPresetHintKey(kind: PauseUntilKind): PlainMessageKey {
  return kind === "dnd"
    ? PAUSE_UNTIL_DND_PRESET_HINT_KEY
    : PAUSE_UNTIL_PAUSE_PRESET_HINT_KEY;
}

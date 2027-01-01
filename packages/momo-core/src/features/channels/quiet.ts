import type { PlainMessageKey } from "../../i18n/keys";
import type { Channel } from "../../lib/api";
import { localHourOnOffsetDay } from "../reminders/presets";
import { formatScheduledAt, type ScheduledTimeLocale } from "../scheduled/presets";

// =============================================================================
// 대화 하나를 조용히 하기 (ADR-0206 D12, #4344). 얼마나: 한 시간 · 내일 아침까지 · 계속.
//
// 「내일 아침」은 기기의 시간대로 다음 날 오전 9시다. 「다시 알림」의 내일 아침과 같은 셈을 쓴다(`localHourOnOffsetDay`).
// 끝나는 때는 서버가 판정한다. 화면은 때가 지나면 목록을 다시 읽을 뿐 스스로 풀지 않는다(`nextQuietEnd`).
// =============================================================================

export const QUIET_CHOICES = ["hour", "morning", "always"] as const;
export type QuietChoice = (typeof QUIET_CHOICES)[number];

const MORNING_HOUR = 9;
const HOUR_MS = 3_600_000;

/** 고른 만큼 조용하다가 끝나는 때. 「계속」은 끝이 없다. */
export function quietUntil(choice: QuietChoice, nowMs: number): number | undefined {
  const ends: Record<QuietChoice, number | undefined> = {
    hour: nowMs + HOUR_MS,
    morning: localHourOnOffsetDay(nowMs, 1, MORNING_HOUR),
    always: undefined,
  };
  return ends[choice];
}

/** 이 대화의 조용히 하기가 끝나는 때. 알림이 켜져 있거나 「계속」이면 없다. */
export function quietUntilOf(channel: Pick<Channel, "muted" | "mutedUntilMs">): number | undefined {
  const at = channel.mutedUntilMs;
  return channel.muted && Number.isFinite(at) ? at : undefined;
}

/** 채널 한 줄의 조용히 하기만 바꾼 사본. 낙관 갱신과 되돌리기가 함께 쓴다: 두 칸은 늘 같이 움직인다. */
export function withQuiet<T extends Pick<Channel, "muted" | "mutedUntilMs">>(
  channel: T,
  muted: boolean,
  untilMs?: number
): T {
  const { mutedUntilMs: _was, ...rest } = channel;
  return { ...rest, muted, ...(muted && untilMs !== undefined ? { mutedUntilMs: untilMs } : {}) } as T;
}

/** 되돌릴 값. 그 사이 끝난 기한은 다시 걸지 않는다(서버가 지난 때를 거절한다). */
export function quietBefore(
  was: Pick<Channel, "muted" | "mutedUntilMs">,
  nowMs: number
): { muted: boolean; mutedUntilMs?: number } {
  const until = quietUntilOf(was);
  if (until === undefined) return { muted: was.muted };
  return until > nowMs ? { muted: true, mutedUntilMs: until } : { muted: false };
}

/** 가장 먼저 끝나는 조용히 하기. 없으면 `undefined`. */
export function nextQuietEnd(channels: readonly Pick<Channel, "muted" | "mutedUntilMs">[]): number | undefined {
  const ends = channels.map(quietUntilOf).filter((at): at is number => at !== undefined);
  return ends.length === 0 ? undefined : Math.min(...ends);
}

const RECHECK_MS = 60_000;
/** `setTimeout` 은 24일이 넘는 지연을 바로 실행으로 읽는다. 하루에 한 번 깨어 다시 센다. */
const LONGEST_WAIT_MS = 86_400_000;
/** 타이머가 조금 일찍 깨도 「지났다」가 참이 되는 여유. */
const SLACK_MS = 500;

/** 끝나는 때를 보고 언제 다시 볼지. 이미 지났는데도 서버가 아직 조용하다면 1분 뒤다. */
export function quietRecheckIn(endMs: number, nowMs: number): number {
  return endMs <= nowMs ? RECHECK_MS : Math.min(endMs - nowMs + SLACK_MS, LONGEST_WAIT_MS);
}

// ---- 글 ---------------------------------------------------------------------------

const CHOICE_LABEL: Readonly<Record<QuietChoice, PlainMessageKey>> = {
  hour: "channels.quiet.hour",
  morning: "channels.quiet.morning",
  always: "channels.quiet.always",
};

export interface QuietChoiceRow {
  choice: QuietChoice;
  label: string;
  /** 오른쪽의 끝나는 시각(「오전 10:41」). 「계속」에는 없다. */
  time?: string;
}

export function quietChoiceRows(locale: ScheduledTimeLocale, nowMs: number): QuietChoiceRow[] {
  return QUIET_CHOICES.map((choice) => {
    const until = quietUntil(choice, nowMs);
    return {
      choice,
      label: locale.formatMessage(CHOICE_LABEL[choice]),
      ...(until === undefined ? {} : { time: formatScheduledAt(locale, until, nowMs).time }),
    };
  });
}

/** 오늘이면 「오전 10:41」, 그 뒤면 「내일 오전 9:00」. */
function quietWhen(locale: ScheduledTimeLocale, untilMs: number, nowMs: number): string {
  const { time, full } = formatScheduledAt(locale, untilMs, nowMs);
  return new Date(untilMs).toDateString() === new Date(nowMs).toDateString() ? time : full;
}

/** 「알림 켜기」 줄의 오른쪽: 「내일 오전 9:00까지」. */
export function quietUntilLabel(locale: ScheduledTimeLocale, untilMs: number, nowMs: number): string {
  return locale.formatMessage("channels.quiet.until", { when: quietWhen(locale, untilMs, nowMs) });
}

/** 바꾼 뒤의 한 줄: 「내일 오전 9:00까지 조용해요」 · 「알림을 껐어요」 · 「알림을 켰어요」. */
export function quietReceipt(
  locale: ScheduledTimeLocale,
  next: { muted: boolean; mutedUntilMs?: number },
  nowMs: number
): string {
  if (!next.muted) return locale.formatMessage("channels.quiet.didOn");
  if (next.mutedUntilMs === undefined) return locale.formatMessage("channels.quiet.didOff");
  return locale.formatMessage("channels.quiet.didUntil", { when: quietWhen(locale, next.mutedUntilMs, nowMs) });
}

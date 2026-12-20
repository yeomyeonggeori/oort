import {uuidEq, type Message, type MessageSearchHit} from '@momo/core/lib/api';

// =============================================================================
// 대화 안 검색의 순수 규칙 (#5364 · #6028 · #7515) — 화면도 저장소도 모르는 셈만 모은다.
//
// ## 번호는 최근 결과가 1번이다
//
// 서버는 결과를 **최근 순**으로 준다(`created_at` 내림차순, 커서로 쪽을 넘긴다). 목록의 0번이 가장 최근 글이고 쪽을 더 불러오면 꼬리가
// 늘 뿐 앞 번호는 흔들리지 않는다 — 번호를 오래된 쪽에서 세면 쪽을 불러올 때마다 모든 번호가 밀린다. 그래서 위 화살표(▲)는 **더 오래된**
// 결과로 가고(번호 +1), 아래 화살표(▼)는 **더 최근** 결과로 간다(번호 −1). 대화 화면의 위쪽이 오래된 글이라는 방향과 같다.
//
// ## 분모는 서버 총수(`totalCount`)를 따른다 (#7515)
//
// 나27 계약 서버가 `totalCount` 를 주면 첫 묶음 20건에 총 204건이어도 「1 / 204」처럼 정확한 분모를 보여 준다.
// `totalCount` 가 없는 구형 서버에서는 불러온 수와 `nextCursor` 유무로 「1 / 20+」로 물러나 거짓 수를 지어내지 않는다.
// =============================================================================

/** 기기 현지 달력 하루(month: 1..12). */
export interface CalendarDay {
  year: number;
  month: number;
  day: number;
}

/** 날짜 시트의 빠른 선택 4종(#7515). */
export type SearchDatePreset = 'today' | 'yesterday' | 'last7Days' | 'last30Days';

export const SEARCH_DATE_PRESETS: readonly SearchDatePreset[] = [
  'today',
  'yesterday',
  'last7Days',
  'last30Days',
];

/** 날짜로 찾기 필터 값 — 빠른 선택 4종 · 달력 하루 · 달력 기간. */
export type SearchDateFilter =
  | {kind: 'preset'; preset: SearchDatePreset}
  | {kind: 'day'; day: CalendarDay}
  | {kind: 'range'; start: CalendarDay; end: CalendarDay};

/** 현지 시간대 기준 반열린 구간 `[fromMs, toMs)` — `fromMs` 포함, `toMs` 미포함. */
export interface DateBounds {
  fromMs: number;
  toMs: number;
}

/** epoch(ms)를 기기 현지 달력 하루로 변환한다. */
export function calendarDayFromEpoch(epochMs: number): CalendarDay {
  const value = new Date(epochMs);
  return {
    year: value.getFullYear(),
    month: value.getMonth() + 1,
    day: value.getDate(),
  };
}

/** `day` 에서 `deltaDays` 만큼 이동한 현지 달력 하루를 돌려준다. */
export function shiftCalendarDay(day: CalendarDay, deltaDays: number): CalendarDay {
  const shifted = new Date(day.year, day.month - 1, day.day + deltaDays, 12, 0, 0, 0);
  return {
    year: shifted.getFullYear(),
    month: shifted.getMonth() + 1,
    day: shifted.getDate(),
  };
}

/** 두 달력 하루를 비교한다(`a < b` 면 음수, 같으면 0, `a > b` 면 양수). */
export function compareCalendarDays(a: CalendarDay, b: CalendarDay): number {
  if (a.year !== b.year) return a.year - b.year;
  if (a.month !== b.month) return a.month - b.month;
  return a.day - b.day;
}

/** 기간의 시작·끝이 뒤집혀 와도 `start <= end` 로 정규화한다. */
export function normalizeDateRange(
  start: CalendarDay,
  end: CalendarDay,
): {start: CalendarDay; end: CalendarDay} {
  return compareCalendarDays(start, end) <= 0 ? {start, end} : {start: end, end: start};
}

function localDayStartMs(day: CalendarDay): number {
  return new Date(day.year, day.month - 1, day.day, 0, 0, 0, 0).getTime();
}

function localNextDayStartMs(day: CalendarDay): number {
  return new Date(day.year, day.month - 1, day.day + 1, 0, 0, 0, 0).getTime();
}

/**
 * 날짜 필터를 기기 현지 시간대 기준 반열린 구간 `[fromMs, toMs)` 으로 풀어낸다(#7515).
 *
 * 양끝 경계 규칙:
 * - `fromMs`: 시작일 현지 00:00:00.000 (포함, `>= fromMs`)
 * - `toMs`: 종료일 다음날 현지 00:00:00.000 (미포함, `< toMs`)
 * - `last7Days` / `last30Days` 는 오늘을 포함한 최근 7일 / 30일이다.
 */
export function resolveDateFilterBounds(filter: SearchDateFilter, nowMs: number): DateBounds {
  if (filter.kind === 'day') {
    return {
      fromMs: localDayStartMs(filter.day),
      toMs: localNextDayStartMs(filter.day),
    };
  }
  if (filter.kind === 'range') {
    const {start, end} = normalizeDateRange(filter.start, filter.end);
    return {
      fromMs: localDayStartMs(start),
      toMs: localNextDayStartMs(end),
    };
  }
  const today = calendarDayFromEpoch(nowMs);
  switch (filter.preset) {
    case 'today':
      return {
        fromMs: localDayStartMs(today),
        toMs: localNextDayStartMs(today),
      };
    case 'yesterday': {
      const yesterday = shiftCalendarDay(today, -1);
      return {
        fromMs: localDayStartMs(yesterday),
        toMs: localDayStartMs(today),
      };
    }
    case 'last7Days': {
      const start = shiftCalendarDay(today, -6);
      return {
        fromMs: localDayStartMs(start),
        toMs: localNextDayStartMs(today),
      };
    }
    case 'last30Days': {
      const start = shiftCalendarDay(today, -29);
      return {
        fromMs: localDayStartMs(start),
        toMs: localNextDayStartMs(today),
      };
    }
  }
}

/** `epochMs` 가 반열린 구간 `[bounds.fromMs, bounds.toMs)` 안에 있는지 판정한다. */
export function isInDateBounds(epochMs: number, bounds: DateBounds): boolean {
  return epochMs >= bounds.fromMs && epochMs < bounds.toMs;
}

/** `epochMs` 가 `filter` 의 시간대 양끝 경계 안에 있는지 판정한다. */
export function isInDateFilter(epochMs: number, filter: SearchDateFilter, nowMs: number): boolean {
  return isInDateBounds(epochMs, resolveDateFilterBounds(filter, nowMs));
}

/** 날짜 필터를 안정적인 문자열 키로 직렬화한다. */
export function searchDateFilterKey(filter: SearchDateFilter | null): string {
  if (filter === null) return '';
  if (filter.kind === 'preset') return `preset:${filter.preset}`;
  if (filter.kind === 'day') {
    return `day:${filter.day.year}-${filter.day.month}-${filter.day.day}`;
  }
  const {start, end} = normalizeDateRange(filter.start, filter.end);
  return `range:${start.year}-${start.month}-${start.day}..${end.year}-${end.month}-${end.day}`;
}

/** 위 화살표(더 오래된 결과)가 가는 번호. 불러온 끝이면 `null` — 다음 쪽이 있으면 부르는 쪽이 더 불러온다. */
export function olderIndex(selected: number, hitCount: number): number | null {
  return selected + 1 < hitCount ? selected + 1 : null;
}

/** 아래 화살표(더 최근 결과)가 가는 번호. 가장 최근 결과면 `null`. */
export function newerIndex(selected: number): number | null {
  return selected > 0 ? selected - 1 : null;
}

export interface SearchPosition {
  /** 사람이 읽는 번호(1부터). */
  index: number;
  /** 전체 결과 수(서버 `totalCount` 우선, 없으면 지금까지 불러온 수). */
  total: number;
  /** 정확한 총수를 모르고 뒤에 더 있을 때만 `true` (`1 / 20+`). */
  more: boolean;
}

/** 이동 막대의 「1 / 204」 또는 「1 / 20+」. 고른 결과가 없으면 막대도 없다. */
export function searchPosition(
  selected: number | null,
  hitCount: number,
  hasMore: boolean,
  totalCount?: number | null,
): SearchPosition | null {
  if (selected === null || selected < 0 || selected >= hitCount) return null;
  if (totalCount !== undefined && totalCount !== null) {
    return {index: selected + 1, total: Math.max(totalCount, hitCount), more: false};
  }
  return {index: selected + 1, total: hitCount, more: hasMore};
}

/**
 * 이 대화가 일대일(DM)인가 — 안내문의 낱말이 「이 대화」인지 「이 채널」인지 가른다(코어 `searchScopeLabel` 의 규칙: DM 은 「이 대화에서」, 채널은
 * 「이 채널에서」). 종류를 아직 모르면(채널 목록이 오기 전) 채널 쪽이 아니라 **아니다**로 답한다 — 돋보기는 종류를 알 때만 서므로 그 틈은 화면에 오지 않는다.
 */
export function isDirectConversation(kind: string | undefined): boolean {
  return kind === 'dm';
}

/**
 * 사람 시트에 보여 줄 **이 대화 멤버 목록**을 만든다(#7515).
 *
 * 채널 멤버 목록(`channelMemberIds`)이 있으면 오직 그 멤버들과 나(`selfMemberId`)만 포함한다 —
 * 대화 밖 멤버(다른 채널 멤버 · 퇴장한 과거 작성자)는 0명이다.
 * 채널 멤버 목록이 아직 도착하지 않았을 때만 `selfMemberId` 와 보조 작성자 목록을 사용한다.
 */
export function conversationMemberIds(
  channelMemberIds: readonly string[] | undefined,
  selfMemberId: string,
  fallbackAuthorIds: readonly string[] = [],
): string[] {
  const source =
    channelMemberIds !== undefined && channelMemberIds.length > 0
      ? [selfMemberId, ...channelMemberIds]
      : [selfMemberId, ...fallbackAuthorIds];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of source) {
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(id);
  }
  return result;
}

/** `epochMs` 가 현지 달력에서 `date` 와 같은 날인지 본다. */
export function isSameLocalDate(epochMs: number, date: CalendarDay): boolean {
  const value = new Date(epochMs);
  return (
    value.getFullYear() === date.year &&
    value.getMonth() + 1 === date.month &&
    value.getDate() === date.day
  );
}

/** 서버 시계 편차를 감안한 날짜 경계 여유(ms). */
const DATE_CUTOFF_SLACK_MS = 5 * 60_000;

/**
 * 지금까지 훑은 가장 오래된 글의 시각(`oldestCreatedAtMs`)이 고른 날짜/기간(`date`)의 시작을 이미 지났는가(#6028 · #7515).
 *
 * 채널 메시지는 `seq` 순으로 기록 시각이 단조 증가하므로, 가장 오래된 글이 고른 시작 시각보다 앞선 글이면 그보다 옛쪽을 더 읽어도
 * 범위 안의 글이 나올 수 없다.
 */
export function hasPassedDateFilter(
  oldestCreatedAtMs: number,
  date: SearchDateFilter,
  nowMs: number,
): boolean {
  const {fromMs} = resolveDateFilterBounds(date, nowMs);
  return oldestCreatedAtMs < fromMs - DATE_CUTOFF_SLACK_MS;
}

/** 서버 검색 결과를 사람 · 날짜 경계로 검증/좁힌다(#6028 · #7515). */
export function filterSearchHits(
  hits: readonly MessageSearchHit[],
  filters: {authorMemberId: string | null; date: SearchDateFilter | null; nowMs?: number},
): MessageSearchHit[] {
  const {authorMemberId, date, nowMs = Date.now()} = filters;
  if (authorMemberId === null && date === null) return [...hits];
  const bounds = date === null ? null : resolveDateFilterBounds(date, nowMs);
  return hits.filter(hit => {
    if (authorMemberId !== null && !uuidEq(hit.authorMemberId, authorMemberId)) return false;
    if (bounds !== null && !isInDateBounds(hit.createdAtMs, bounds)) return false;
    return true;
  });
}

/**
 * 검색어 없이 사람 · 날짜만으로 찾을 때, 이미 불러온 대화 줄을 최근 순(`seq` 내림차순) 검색 결과 모양으로 추린다(#6028 · #7515).
 * 지워진 글은 빼고, 낱말 강조는 없으므로 `matchOffset: 0` 이다.
 */
export function filterMessagesAsHits(
  messages: readonly Message[],
  channelId: string,
  filters: {authorMemberId: string | null; date: SearchDateFilter | null; nowMs?: number},
): MessageSearchHit[] {
  const {authorMemberId, date, nowMs = Date.now()} = filters;
  if (authorMemberId === null && date === null) return [];
  const bounds = date === null ? null : resolveDateFilterBounds(date, nowMs);
  const matched: MessageSearchHit[] = [];
  for (const msg of messages) {
    if (msg.deletedAtMs !== undefined && msg.deletedAtMs !== null) continue;
    if (authorMemberId !== null && !uuidEq(msg.authorMemberId, authorMemberId)) continue;
    if (bounds !== null && !isInDateBounds(msg.createdAtMs, bounds)) continue;
    matched.push({
      channelId,
      messageId: msg.id,
      seq: msg.seq,
      authorMemberId: msg.authorMemberId,
      createdAtMs: msg.createdAtMs,
      snippet: msg.body ?? '',
      matchOffset: 0,
    });
  }
  matched.sort((a, b) => b.seq - a.seq);
  return matched;
}

/** 달력 한 달(7열)의 칸 목록을 만든다. 앞뒤 빈 칸은 `null`. `weekStartsOn` 은 0(일)~6(토) 또는 ISO 7(일). */
export function buildMonthGrid(
  year: number,
  month: number,
  weekStartsOn: number,
): Array<CalendarDay | null> {
  const startDay = ((weekStartsOn % 7) + 7) % 7;
  const firstWeekday = new Date(year, month - 1, 1).getDay();
  const leading = (firstWeekday - startDay + 7) % 7;
  const daysInMonth = new Date(year, month, 0).getDate();
  const cells: Array<CalendarDay | null> = [];
  for (let i = 0; i < leading; i += 1) cells.push(null);
  for (let day = 1; day <= daysInMonth; day += 1) cells.push({year, month, day});
  while (cells.length % 7 !== 0) cells.push(null);
  return cells;
}

/** `CalendarDay` 를 같은 날 정오 epoch(ms)로 바꿔 `locale.formatDate` 에 넘긴다(서머타임 경계 회피). */
export function dateFilterToEpochMs(date: CalendarDay): number {
  return new Date(date.year, date.month - 1, date.day, 12, 0, 0, 0).getTime();
}

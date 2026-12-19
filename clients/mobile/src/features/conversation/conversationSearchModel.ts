import {uuidEq, type Message, type MessageSearchHit} from '@momo/core/lib/api';

// =============================================================================
// 대화 안 검색의 순수 규칙 (#5364 · #6028) — 화면도 저장소도 모르는 셈만 모은다.
//
// ## 번호는 최근 결과가 1번이다
//
// 서버는 결과를 **최근 순**으로 준다(`created_at` 내림차순, 커서로 쪽을 넘긴다). 목록의 0번이 가장 최근 글이고 쪽을 더 불러오면 꼬리가
// 늘 뿐 앞 번호는 흔들리지 않는다 — 번호를 오래된 쪽에서 세면 쪽을 불러올 때마다 모든 번호가 밀린다. 그래서 위 화살표(▲)는 **더 오래된**
// 결과로 가고(번호 +1), 아래 화살표(▼)는 **더 최근** 결과로 간다(번호 −1). 대화 화면의 위쪽이 오래된 글이라는 방향과 같다.
//
// ## 총 건수는 서버가 주지 않는다
//
// 서버는 한 쪽(기본 20)과 `nextCursor` 만 준다. 다 불러오기 전의 「총」은 지금까지 불러온 수이고, 뒤에 더 있다는 사실은 `+` 로 말한다
// (「1/20+」). 다 불러오면(`nextCursor` 없음) `+` 가 떨어지고 정확한 수가 된다 — 거짓 수를 지어내지 않는다.
// =============================================================================

/** 날짜로 찾기 필터 값 — 기기 현지 달력 날짜(month: 1..12). */
export interface SearchDateFilter {
  year: number;
  month: number;
  day: number;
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
  /** 지금까지 불러온 결과 수. 뒤에 더 있으면 `more` 가 참이다. */
  total: number;
  more: boolean;
}

/** 이동 막대의 「1/20+」. 고른 결과가 없으면 막대도 없다. */
export function searchPosition(
  selected: number | null,
  hitCount: number,
  hasMore: boolean,
): SearchPosition | null {
  if (selected === null || selected < 0 || selected >= hitCount) return null;
  return {index: selected + 1, total: hitCount, more: hasMore};
}

/**
 * 이 대화가 일대일(DM)인가 — 안내문의 낱말이 「이 대화」인지 「이 채널」인지 가른다(코어 `searchScopeLabel` 의 규칙: DM 은 「이 대화에서」, 채널은
 * 「이 채널에서」). 종류를 아직 모르면(채널 목록이 오기 전) 채널 쪽이 아니라 **아니다**로 답한다 — 돋보기는 종류를 알 때만 서므로 그 틈은 화면에 오지 않는다.
 */
export function isDirectConversation(kind: string | undefined): boolean {
  return kind === 'dm';
}

/** `epochMs` 가 현지 달력에서 `date` 와 같은 날인지 본다. */
export function isSameLocalDate(epochMs: number, date: SearchDateFilter): boolean {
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
 * 지금까지 훑은 가장 오래된 글의 시각(`oldestCreatedAtMs`)이 고른 날짜(`date`)의 시작(현지 00:00)을 이미 지났는가(#6028).
 *
 * 채널 메시지는 `seq` 순으로 기록 시각이 단조 증가하므로, 가장 오래된 글이 고른 날보다 앞선 날이면 그보다 옛쪽을 더 읽어도
 * 그 날의 글이 나올 수 없다.
 */
export function hasPassedDateFilter(oldestCreatedAtMs: number, date: SearchDateFilter): boolean {
  const dayStartMs = new Date(date.year, date.month - 1, date.day, 0, 0, 0, 0).getTime();
  return oldestCreatedAtMs < dayStartMs - DATE_CUTOFF_SLACK_MS;
}

/** 서버 검색 결과를 사람 · 날짜 필터로 좁힌다(서버가 아직 author/date 파라미터를 지원하지 않는 동안의 클라이언트 좁히기, #6028). */
export function filterSearchHits(
  hits: readonly MessageSearchHit[],
  filters: {authorMemberId: string | null; date: SearchDateFilter | null},
): MessageSearchHit[] {
  const {authorMemberId, date} = filters;
  if (authorMemberId === null && date === null) return [...hits];
  return hits.filter(hit => {
    if (authorMemberId !== null && !uuidEq(hit.authorMemberId, authorMemberId)) return false;
    if (date !== null && !isSameLocalDate(hit.createdAtMs, date)) return false;
    return true;
  });
}

/**
 * 검색어 없이 사람 · 날짜만으로 찾을 때, 이미 불러온 대화 줄을 최근 순(`seq` 내림차순) 검색 결과 모양으로 추린다(#6028).
 * 지워진 글은 빼고, 낱말 강조는 없으므로 `matchOffset: 0` 이다.
 */
export function filterMessagesAsHits(
  messages: readonly Message[],
  channelId: string,
  filters: {authorMemberId: string | null; date: SearchDateFilter | null},
): MessageSearchHit[] {
  const {authorMemberId, date} = filters;
  if (authorMemberId === null && date === null) return [];
  const matched: MessageSearchHit[] = [];
  for (const msg of messages) {
    if (msg.deletedAtMs !== undefined && msg.deletedAtMs !== null) continue;
    if (authorMemberId !== null && !uuidEq(msg.authorMemberId, authorMemberId)) continue;
    if (date !== null && !isSameLocalDate(msg.createdAtMs, date)) continue;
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
): Array<SearchDateFilter | null> {
  const startDay = ((weekStartsOn % 7) + 7) % 7;
  const firstWeekday = new Date(year, month - 1, 1).getDay();
  const leading = (firstWeekday - startDay + 7) % 7;
  const daysInMonth = new Date(year, month, 0).getDate();
  const cells: Array<SearchDateFilter | null> = [];
  for (let i = 0; i < leading; i += 1) cells.push(null);
  for (let day = 1; day <= daysInMonth; day += 1) cells.push({year, month, day});
  while (cells.length % 7 !== 0) cells.push(null);
  return cells;
}

/** `SearchDateFilter` 를 같은 날 정오 epoch(ms)로 바꿔 `locale.formatDate` 에 넘긴다(서머타임 경계 회피). */
export function dateFilterToEpochMs(date: SearchDateFilter): number {
  return new Date(date.year, date.month - 1, date.day, 12, 0, 0, 0).getTime();
}

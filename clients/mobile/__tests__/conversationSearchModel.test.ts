import type {Message, MessageSearchHit} from '@momo/core/lib/api';
import {
  buildMonthGrid,
  conversationMemberIds,
  filterMessagesAsHits,
  filterSearchHits,
  hasPassedDateFilter,
  isInDateFilter,
  isSameLocalDate,
  newerIndex,
  olderIndex,
  resolveDateFilterBounds,
  searchPosition,
} from '../src/features/conversation/conversationSearchModel';
import {
  AROUND_ABOVE_ROWS,
  AROUND_BELOW_ROWS,
  seekAroundPageLimit,
  seekAroundStartCursor,
} from '../src/features/conversation/jumpSeek';

// =============================================================================
// 대화 안 검색의 순수 규칙 (#5364 · #6028). 화면은 `conversationSearch.test.tsx` 가 잰다.
// =============================================================================

describe('번호 이동 — 최근 결과가 1번이다', () => {
  it('↑ 는 번호가 커지는 쪽(불러온 끝에서 null), ↓ 는 작아지는 쪽(1번에서 null)이고, 총 건수는 불러온 수 + 뒤에 더 있는지다', () => {
    expect(olderIndex(0, 3)).toBe(1);
    expect(olderIndex(2, 3)).toBeNull();
    expect(newerIndex(2)).toBe(1);
    expect(newerIndex(0)).toBeNull();
    expect(searchPosition(2, 20, true)).toEqual({index: 3, total: 20, more: true});
    expect(searchPosition(2, 3, false)).toEqual({index: 3, total: 3, more: false});
    expect(searchPosition(null, 3, false)).toBeNull();
    expect(searchPosition(3, 3, false)).toBeNull();
  });
});

describe('#6028 사람 · 날짜 좁히기 순수 규칙', () => {
  const NOV_19 = new Date(2026, 10, 19, 15, 0, 0).getTime();
  const NOV_20 = new Date(2026, 10, 20, 9, 30, 0).getTime();

  const HITS: MessageSearchHit[] = [
    {
      channelId: 'ch-1',
      messageId: 'm-3',
      seq: 3,
      authorMemberId: 'AAAAAAAA-1111-4111-8111-111111111111',
      createdAtMs: NOV_20,
      snippet: '배포 일정',
      matchOffset: 0,
    },
    {
      channelId: 'ch-1',
      messageId: 'm-2',
      seq: 2,
      authorMemberId: 'bbbbbbbb-2222-4222-8222-222222222222',
      createdAtMs: NOV_20,
      snippet: '배포 확인',
      matchOffset: 0,
    },
    {
      channelId: 'ch-1',
      messageId: 'm-1',
      seq: 1,
      authorMemberId: 'aaaaaaaa-1111-4111-8111-111111111111',
      createdAtMs: NOV_19,
      snippet: '어제 배포',
      matchOffset: 3,
    },
  ];

  it('같은 현지 날짜 판정은 연·월·일이 모두 같을 때만 참이다', () => {
    expect(isSameLocalDate(NOV_20, {year: 2026, month: 11, day: 20})).toBe(true);
    expect(isSameLocalDate(NOV_19, {year: 2026, month: 11, day: 20})).toBe(false);
  });

  it('사람 · 날짜 필터가 대소문자 다른 UUID와 현지 날짜를 정확히 좁힌다', () => {
    expect(
      filterSearchHits(HITS, {
        authorMemberId: 'aaaaaaaa-1111-4111-8111-111111111111',
        date: null,
      }).map(h => h.messageId),
    ).toEqual(['m-3', 'm-1']);

    expect(
      filterSearchHits(HITS, {
        authorMemberId: null,
        date: {kind: 'day', day: {year: 2026, month: 11, day: 20}},
      }).map(h => h.messageId),
    ).toEqual(['m-3', 'm-2']);

    expect(
      filterSearchHits(HITS, {
        authorMemberId: 'aaaaaaaa-1111-4111-8111-111111111111',
        date: {kind: 'day', day: {year: 2026, month: 11, day: 20}},
      }).map(h => h.messageId),
    ).toEqual(['m-3']);
  });

  it('검색어 없이 사람 · 날짜만 걸면 불러온 메시지를 지워진 글 제외하고 최신 순(seq 내림차순)으로 추린다', () => {
    const msgs: Message[] = [
      {
        id: 'm-10',
        channelId: 'ch-1',
        seq: 10,
        hlcTs: 10,
        hlcCount: 0,
        authorMemberId: 'aaaaaaaa-1111-4111-8111-111111111111',
        type: 'text',
        body: '첫 글',
        state: 'sent',
        createdAtMs: NOV_19,
      },
      {
        id: 'm-11',
        channelId: 'ch-1',
        seq: 11,
        hlcTs: 11,
        hlcCount: 0,
        authorMemberId: 'aaaaaaaa-1111-4111-8111-111111111111',
        type: 'text',
        body: '지운 글',
        state: 'sent',
        createdAtMs: NOV_20,
        deletedAtMs: NOV_20 + 1000,
      },
      {
        id: 'm-12',
        channelId: 'ch-1',
        seq: 12,
        hlcTs: 12,
        hlcCount: 0,
        authorMemberId: 'aaaaaaaa-1111-4111-8111-111111111111',
        type: 'text',
        body: '최근 글',
        state: 'sent',
        createdAtMs: NOV_20,
      },
    ];

    const hits = filterMessagesAsHits(msgs, 'ch-1', {
      authorMemberId: 'aaaaaaaa-1111-4111-8111-111111111111',
      date: null,
    });
    expect(hits.map(h => h.messageId)).toEqual(['m-12', 'm-10']);
  });

  it('달력 격자는 7열 배수이고 1일부터 말일까지 빠짐없이 담는다', () => {
    // 2026년 11월은 1일이 일요일이고 30일까지다.
    const sunStart = buildMonthGrid(2026, 11, 0);
    expect(sunStart.length % 7).toBe(0);
    expect(sunStart[0]).toEqual({year: 2026, month: 11, day: 1});
    const days = sunStart.filter(c => c !== null);
    expect(days).toHaveLength(30);
    expect(days[29]).toEqual({year: 2026, month: 11, day: 30});

    // 월요일 시작이면 1일(일요일) 앞에 빈 칸 6개가 선다.
    const monStart = buildMonthGrid(2026, 11, 1);
    expect(monStart.slice(0, 6)).toEqual([null, null, null, null, null, null]);
    expect(monStart[6]).toEqual({year: 2026, month: 11, day: 1});
  });

  it('날짜 경계 통과 판정은 고른 날 자정보다 여유 시간 이상 앞선 글일 때만 참이다', () => {
    const target = {kind: 'day' as const, day: {year: 2026, month: 11, day: 19}};
    const sameDayMorning = new Date(2026, 10, 19, 0, 1, 0).getTime();
    const justBeforeMidnight = new Date(2026, 10, 18, 23, 58, 0).getTime();
    const prevDayNoon = new Date(2026, 10, 18, 12, 0, 0).getTime();
    expect(hasPassedDateFilter(sameDayMorning, target, NOV_20)).toBe(false);
    expect(hasPassedDateFilter(justBeforeMidnight, target, NOV_20)).toBe(false);
    expect(hasPassedDateFilter(prevDayNoon, target, NOV_20)).toBe(true);
  });

  it('300줄 경계 밖 주변 창 계산은 목적지 아래·위 맥락을 한 쪽 크기로 잡는다', () => {
    const cursor = seekAroundStartCursor(40);
    expect(cursor).toBe(40 + AROUND_BELOW_ROWS + 1);
    expect(seekAroundPageLimit(cursor, 40)).toBe(AROUND_BELOW_ROWS + 1 + AROUND_ABOVE_ROWS);
    expect(seekAroundPageLimit(500, 40)).toBe(200);
  });
});

describe('#7515 대화 멤버 · 날짜 양끝 경계 · 서버 총수 분모', () => {
  const NOW = new Date(2026, 10, 20, 15, 30, 0, 0).getTime(); // 2026-11-20 15:30 현지

  it('이 대화 멤버 목록은 나를 포함한 채널 멤버만 남기고 대화 밖 멤버는 0명이다', () => {
    const self = '11111111-1111-4111-8111-111111111111';
    const memberA = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
    const outsider = '99999999-9999-4999-8999-999999999999';
    // channelMemberIds 가 있으면 fallbackAuthorIds 에 섞인 대화 밖 멤버는 포함되지 않는다.
    const list = conversationMemberIds([memberA, self.toUpperCase()], self, [outsider]);
    expect(list).toHaveLength(2);
    expect(list.map(id => id.toLowerCase())).toEqual([self, memberA]);
    expect(list.map(id => id.toLowerCase())).not.toContain(outsider);
  });

  it('오늘·어제·지난 7일·지난 30일·달력 기간의 양끝 경계에서 범위 밖 결과는 0건이다', () => {
    const cases = [
      {filter: {kind: 'preset' as const, preset: 'today' as const}, startDay: 20, endDay: 20},
      {filter: {kind: 'preset' as const, preset: 'yesterday' as const}, startDay: 19, endDay: 19},
      {filter: {kind: 'preset' as const, preset: 'last7Days' as const}, startDay: 14, endDay: 20},
      {filter: {kind: 'preset' as const, preset: 'last30Days' as const}, startDay: -9, endDay: 20}, // 10월 22일 ~ 11월 20일
      {
        filter: {
          kind: 'range' as const,
          start: {year: 2026, month: 11, day: 18},
          end: {year: 2026, month: 11, day: 15}, // 뒤집힌 입력도 정규화
        },
        startDay: 15,
        endDay: 18,
      },
    ];
    for (const entry of cases) {
      const bounds = resolveDateFilterBounds(entry.filter, NOW);
      const expectedFrom = new Date(2026, 10, entry.startDay, 0, 0, 0, 0).getTime();
      const expectedTo = new Date(2026, 10, entry.endDay + 1, 0, 0, 0, 0).getTime();
      expect(bounds).toEqual({fromMs: expectedFrom, toMs: expectedTo});
      // 시작 직전 1ms(범위 밖) → false, 시작 정각 → true, 끝 직전 1ms → true, 끝 정각(다음날 00:00, 범위 밖) → false.
      expect(isInDateFilter(expectedFrom - 1, entry.filter, NOW)).toBe(false);
      expect(isInDateFilter(expectedFrom, entry.filter, NOW)).toBe(true);
      expect(isInDateFilter(expectedTo - 1, entry.filter, NOW)).toBe(true);
      expect(isInDateFilter(expectedTo, entry.filter, NOW)).toBe(false);
    }
  });

  it('서버 totalCount 가 있으면 첫 묶음 20건에도 정확한 분모(204 · 12)를 쓰고 + 를 붙이지 않는다', () => {
    expect(searchPosition(0, 20, true, 204)).toEqual({index: 1, total: 204, more: false});
    expect(searchPosition(0, 12, false, 12)).toEqual({index: 1, total: 12, more: false});
    expect(searchPosition(0, 20, true, null)).toEqual({index: 1, total: 20, more: true});
  });
});

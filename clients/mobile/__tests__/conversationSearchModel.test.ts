import {signalGroupingKey} from '@momo/core/features/timeline/signal';
import type {Message, MessageSearchHit} from '@momo/core/lib/api';
import {
  buildMonthGrid,
  conversationMemberIds,
  filterMessagesAsHits,
  filterSearchHits,
  foldBody,
  foldItems,
  foldMessage,
  hasPassedDateFilter,
  isInDateFilter,
  isSameLocalDate,
  landingTop,
  newerIndex,
  olderIndex,
  resolveDateFilterBounds,
  searchPosition,
  searchTermOf,
  spreadSlide,
} from '../src/features/conversation/conversationSearchModel';
import {
  AROUND_ABOVE_ROWS,
  AROUND_BELOW_ROWS,
  seekAroundPageLimit,
  seekAroundStartCursor,
} from '../src/features/conversation/jumpSeek';
import {createSpreadStage, spreadAnchor, spreadRows} from '../src/features/conversation/searchSpread';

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

describe('#8126 접힌 대화 순수 규칙', () => {
  const ME = 'AAAAAAAA-1111-4111-8111-111111111111';
  const YOU = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
  const at = (day: number, hour: number) => new Date(2026, 11, day, hour, 0, 0).getTime();
  const hitOf = (seq: number, author: string, createdAtMs: number, over: Partial<MessageSearchHit> = {}): MessageSearchHit => ({
    channelId: 'ch',
    messageId: `MSG-${seq}`,
    seq,
    authorMemberId: author,
    createdAtMs,
    snippet: `${seq}번 배포`,
    matchOffset: 3,
    ...over,
  });
  const loadedOf = (over: Partial<Message>): Message => ({
    id: 'MSG-1',
    channelId: 'ch',
    seq: 1,
    hlcTs: 7,
    hlcCount: 0,
    authorMemberId: YOU,
    type: 'text',
    body: '배포',
    state: 'edited',
    createdAtMs: at(20, 9),
    ...over,
  });

  it('치는 중에 끝에 남은 낱자는 떼고 찾는다 — 낱자뿐인 말은 그대로다', () => {
    expect(searchTermOf('배포ㅎ')).toBe('배포');
    expect(searchTermOf(' 배포 일ㅈ')).toBe('배포 일');
    expect(searchTermOf('회의 ㄱㄱ')).toBe('회의');
    expect(searchTermOf('ㅋㅋ')).toBe('ㅋㅋ');
    expect(searchTermOf('deploy')).toBe('deploy');
    expect(searchTermOf('')).toBe('');
  });

  it('최근 순 결과를 오래된 글부터 세우고, 날이 바뀌는 자리에 날짜를 끼우고, 사람이 바뀌는 자리를 안다', () => {
    const items = foldItems(
      [hitOf(9, ME, at(21, 10)), hitOf(5, YOU, at(20, 11)), hitOf(5, YOU, at(20, 11)), hitOf(4, ME.toLowerCase(), at(20, 10)), hitOf(3, ME, at(20, 9))],
      ME,
    );
    expect(items.map(item => (item.kind === 'day' ? item.key : `${item.hit.seq}${item.mine ? '나' : '남'}${item.turns ? '↔' : ''}`))).toEqual([
      expect.stringMatching(/^day-/),
      '3나',
      '4나',
      '5남↔',
      expect.stringMatching(/^day-/),
      '9나',
    ]);
    expect(new Set(items.map(item => item.key)).size).toBe(items.length);
  });

  it('짧은 글은 그대로, 긴 글은 찾은 말 둘레만 담고 잘린 끝에만 말줄임을 단다', () => {
    const hit = hitOf(1, YOU, at(20, 9));
    expect(foldBody(hit, '배포', loadedOf({body: '오늘 **배포** 해요'}))).toBe('오늘 **배포** 해요');
    const long = `${'가'.repeat(300)}**배포**${'나'.repeat(300)}`;
    const cut = foldBody(hit, '배포', loadedOf({body: long}));
    expect(cut.startsWith('…')).toBe(true);
    expect(cut.endsWith('…')).toBe(true);
    expect(cut).toContain('배포');
    expect(cut).not.toContain('**');
    expect(Array.from(cut).length).toBeLessThanOrEqual(242);
    // 아직 안 읽은 글은 서버가 준 조각으로 선다.
    expect(foldBody(hit, '배포', undefined)).toBe('1번 배포');
    expect(foldBody(hitOf(1, YOU, at(20, 9), {snippet: `${'가'.repeat(80)}배포`, matchOffset: 80}), '배포', undefined)).toBe(
      `…${'가'.repeat(80)}배포`,
    );
    // 낱말 없이 사람 · 날짜로만 찾은 긴 글은 앞에서부터 담는다.
    expect(foldBody(hitOf(1, YOU, at(20, 9), {snippet: '다'.repeat(400)}), '', undefined)).toBe(`${'다'.repeat(160)}…`);
  });

  it('접힌 말풍선은 글과 사진만 든다 — 인용 · 답글 · 카드를 만드는 필드는 싣지 않는다', () => {
    const full = loadedOf({
      replyToId: 'x',
      rootId: 'y',
      props: {anything: 1},
      attachments: [{id: 'a1'}] as unknown as NonNullable<Message['attachments']>,
    });
    const folded = foldMessage(hitOf(1, YOU, at(20, 9)), '배포', full);
    expect(folded).toEqual({
      id: 'MSG-1',
      channelId: 'ch',
      seq: 1,
      hlcTs: 7,
      hlcCount: 0,
      authorMemberId: YOU,
      type: 'text',
      body: '배포',
      state: 'sent',
      createdAtMs: at(20, 9),
      attachments: full.attachments,
    });
    // 바깥 알림은 제 이름과 얼굴을 잃지 않는다. 인용과 답글 자리는 똑같이 덜어 낸다.
    const signal = {source: 'external_webhook', webhook_installation_id: 'w1', webhook_label: 'GitHub'};
    const alert = foldMessage(hitOf(1, YOU, at(20, 9)), '배포', loadedOf({replyToId: 'x', rootId: 'y', props: signal}));
    expect(signalGroupingKey(alert)).not.toBeNull();
    expect(alert).toMatchObject({body: '배포', props: signal});
    expect(alert).not.toHaveProperty('replyToId');
    expect(alert).not.toHaveProperty('rootId');
    // 글도 사진도 없는 카드 글은 카드 그대로다.
    const card = loadedOf({body: '', type: 'approval_request', props: {card: 1}});
    expect(foldMessage(hitOf(1, YOU, at(20, 9), {snippet: ''}), '', card)).toBe(card);
  });

  it('고른 말풍선은 누른 자리를 지키되 앞뒤가 보이는 칸 안에 선다', () => {
    const area = {top: 100, bottom: 700};
    expect(landingTop(300, 40, area)).toBe(300);
    expect(landingTop(110, 40, area)).toBe(220);
    expect(landingTop(690, 40, area)).toBe(480);
    expect(landingTop(null, 40, area)).toBe(380);
    // 칸보다 긴 말풍선은 위 20% 자리에서 시작한다.
    expect(landingTop(690, 900, area)).toBe(220);
    expect(spreadSlide(300, 200)).toBeCloseTo(22);
    expect(spreadSlide(300, 2000)).toBe(-70);
    expect(spreadSlide(900, 0)).toBe(70);
  });
});

describe('#8126 접고 펼칠 때 줄의 움직임', () => {
  const frames = (tops: Record<string, number>) => new Map(Object.entries(tops).map(([key, top]) => [key, {top, height: 40}]));

  it('양쪽에 다 보이는 줄은 그대로 미끄러지고, 새로 들어오는 줄만 옅게 시작하며, 화면 밖의 줄은 움직이지 않는다', () => {
    const {rows, shared} = spreadRows(frames({a: 100, b: 200, far: -5000}), frames({a: 100, b: 320, far: 400, off: 9000}), 700, 'b');
    expect([...shared].sort()).toEqual(['a', 'b']);
    // 제자리인 줄은 움직임이 없고, 자리를 옮긴 줄은 옛 자리에서 투명도 없이 출발한다.
    expect(rows.has('a')).toBe(false);
    expect(rows.get('b')).toEqual({from: -120, fade: false});
    // 앞에서는 화면 밖에 있던 줄은 새로 들어오는 줄이다.
    expect(rows.get('far')).toEqual({from: spreadSlide(320, 400), fade: true});
    expect(rows.has('off')).toBe(false);
  });

  it('닻은 머리띠 아래 처음 온전히 보이는 말풍선이다 — 말풍선이 없는 칸(날짜)은 닻이 아니다', () => {
    const stage = createSpreadStage();
    const at = (top: number) => ({measureLayout: (_onto: unknown, answer: (x: number, y: number, w: number, h: number) => void) => answer(0, top, 300, 40)}) as never;
    stage.list.current = {content: () => ({}) as never, offset: () => 1000, height: () => 600, scrollTo: () => {}};
    for (const [key, top] of [['day', 1100], ['cut', 1050], ['first', 1120], ['next', 1200]] as const) {
      stage.cells.set(key, at(top));
      if (key !== 'day') stage.bubbles.set(key, at(top));
    }
    expect(spreadAnchor(stage, 90)).toEqual({key: 'first', top: 120});
  });
});

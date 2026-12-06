import type {Huddle} from '@momo/core/lib/api';

import {
  HUDDLE_CAPACITY,
  RECONNECT_WINDOW_MS,
  bandKind,
  bandShownFor,
  endedLineRef,
  formatElapsed,
  huddleIsFull,
  huddleRecordFromProps,
  participantTiles,
  previewNamesRef,
  type CallView,
} from '../src/features/huddle/callModel';

// 폰 허들의 순수 판정(#2768 1단계). 화면이 그리기 전에 이미 정해지는 것: 어떤 띠인가 · 어디에 서는가 · 참가자 칸 · 기록 글.

const CH = 'cccccccc-0000-4000-8000-000000000001';
const OTHER = 'cccccccc-0000-4000-8000-000000000002';
const ME = 'aaaaaaaa-0000-4000-8000-000000000001';
const PEER = 'aaaaaaaa-0000-4000-8000-000000000002';

function huddle(count: number): Huddle {
  const ids = [ME, PEER, ...Array.from({length: 20}, (_, i) => `aaaaaaaa-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`)];
  return {
    id: 'hhhhhhhh-0000-4000-8000-000000000001',
    workspaceId: 'ws',
    channelId: CH,
    startedBy: ME,
    startedAtMs: 0,
    participants: ids.slice(0, count).map((memberId, index) => ({memberId, displayName: `참가자${index + 1}`, joinedAtMs: 0})),
  };
}

function call(over: Partial<CallView> = {}): CallView {
  return {channelId: CH, phase: 'joined', huddle: huddle(3), muted: false, listenOnly: false, route: 'iphone', ...over};
}

describe('띠의 상태 — 네 상태와 혼자 있어요', () => {
  it('상태마다 하나로 정해진다', () => {
    expect(bandKind(call({phase: 'connecting', huddle: null}))).toBe('connecting');
    expect(bandKind(call({phase: 'reconnecting'}))).toBe('reconnecting');
    expect(bandKind(call({phase: 'lost'}))).toBe('lost');
    expect(bandKind(call())).toBe('joined');
    expect(bandKind(call({huddle: huddle(1)}))).toBe('alone');
  });

  it('듣기만은 혼자 있어도 듣기만이다(누를 것이 있는 쪽이 먼저)', () => {
    expect(bandKind(call({listenOnly: true, muted: true, huddle: huddle(1)}))).toBe('listenOnly');
  });

  it('다시 연결 기다림은 15초다', () => {
    expect(RECONNECT_WINDOW_MS).toBe(15_000);
  });
});

describe('띠는 그 대화에는 안 서고 다른 곳에 선다', () => {
  it('통화가 열린 대화에서는 칩이 말하니 띠가 없다', () => {
    expect(bandShownFor(call(), CH)).toBe(false);
  });
  it('다른 대화 · 홈(열린 대화 없음)에서는 띠가 선다', () => {
    expect(bandShownFor(call(), OTHER)).toBe(true);
    expect(bandShownFor(call(), null)).toBe(true);
  });
  it('통화가 없으면 어디에도 없다', () => {
    expect(bandShownFor(null, OTHER)).toBe(false);
    expect(bandShownFor(null, null)).toBe(false);
  });
  it('대문자 UUID도 같은 대화로 읽는다', () => {
    expect(bandShownFor(call(), CH.toUpperCase())).toBe(false);
  });
});

describe('통화 화면의 참가자 칸', () => {
  it('내가 맨 앞이고, 말하는 중 · 마이크 꺼짐은 통화 서버의 말이다', () => {
    const tiles = participantTiles(
      call(),
      [
        {identity: PEER, speaking: true, micOn: true},
        {identity: ME, speaking: false, micOn: true},
      ],
      ME,
    );
    expect(tiles.map(tile => tile.memberId)[0]).toBe(ME);
    expect(tiles.find(tile => tile.memberId === PEER)).toMatchObject({speaking: true, micOff: false});
  });

  it('통화 서버가 아직 모르는 사람을 마이크 꺼짐이라고 말하지 않는다', () => {
    const tiles = participantTiles(call(), [], ME);
    expect(tiles.find(tile => tile.memberId === PEER)).toMatchObject({speaking: false, micOff: false});
  });

  it('마이크를 끈 상대는 꺼짐으로 읽힌다(대문자 identity도)', () => {
    const tiles = participantTiles(call(), [{identity: PEER.toUpperCase(), speaking: false, micOn: false}], ME);
    expect(tiles.find(tile => tile.memberId === PEER)?.micOff).toBe(true);
  });

  it('내 칸은 내가 아는 마이크 상태를 따르고 서버의 한 박자 늦은 말에 깜빡이지 않는다', () => {
    const tiles = participantTiles(call({muted: true}), [{identity: ME, speaking: true, micOn: true}], ME);
    expect(tiles[0]).toMatchObject({isSelf: true, speaking: false, micOff: true});
  });
});

describe('정원 · 기록 글 · 홈 목록', () => {
  it('15명이면 가득 찼다', () => {
    expect(HUDDLE_CAPACITY).toBe(15);
    expect(huddleIsFull(huddle(14))).toBe(false);
    expect(huddleIsFull(huddle(15))).toBe(true);
    expect(huddleIsFull(null)).toBe(false);
  });

  it('기록 글: 모르는 종류 · 더 높은 판 · 모양이 틀린 것은 null이라 기존 줄이 된다', () => {
    const live = {
      kind: 'huddle',
      v: 1,
      huddle_id: 'h',
      state: 'live',
      started_by: ME,
      started_at: '2026-12-06T01:00:00Z',
      ended_at: null,
      duration_s: null,
      participant_count: 1,
      participant_ids: [ME],
    };
    expect(huddleRecordFromProps(live)).toMatchObject({state: 'live', participantCount: 1, endedAtMs: null});
    expect(huddleRecordFromProps({...live, kind: 'other'})).toBeNull();
    expect(huddleRecordFromProps({...live, v: 2})).toBeNull();
    expect(huddleRecordFromProps({...live, state: 'paused'})).toBeNull();
    expect(huddleRecordFromProps({...live, started_at: 'not a date'})).toBeNull();
    expect(huddleRecordFromProps(undefined)).toBeNull();
  });

  it('끝난 글 한 줄: 분으로, 1분 아래는 「1분 미만」', () => {
    const base = huddleRecordFromProps({
      kind: 'huddle',
      v: 1,
      huddle_id: 'h',
      state: 'ended',
      started_by: ME,
      started_at: '2026-12-06T01:00:00Z',
      ended_at: '2026-12-06T01:32:00Z',
      duration_s: 1920,
      participant_count: 4,
    })!;
    expect(endedLineRef(base)).toEqual({key: 'mobile.huddleRecord.endedMinutes', values: {minutes: 32}});
    expect(endedLineRef({...base, durationS: 59})).toEqual({key: 'mobile.huddleRecord.endedShort'});
    expect(endedLineRef({...base, durationS: null})).toEqual({key: 'mobile.huddleRecord.endedShort'});
  });

  it('홈 미리보기의 이름: 앞의 둘만 세우고 나머지는 인원 수로 말한다', () => {
    expect(previewNamesRef({count: 0, names: []})).toEqual({key: 'huddles.participants.waiting'});
    expect(previewNamesRef({count: 1, names: ['가']})).toEqual({key: 'huddles.participants.one', values: {first: '가'}});
    expect(previewNamesRef({count: 2, names: ['가', '나']})).toEqual({key: 'huddles.participants.two', values: {first: '가', second: '나'}});
    expect(previewNamesRef({count: 15, names: ['가', '나', '다']})).toEqual({
      key: 'huddles.participants.many',
      values: {first: '가', second: '나', others: 13},
    });
  });

  it('지난 시간: 분:초, 한 시간이 넘으면 시:분:초, 거꾸로 가지 않는다', () => {
    expect(formatElapsed(0, 754_000)).toBe('12:34');
    expect(formatElapsed(0, 3_723_000)).toBe('1:02:03');
    expect(formatElapsed(10_000, 0)).toBe('00:00');
  });
});

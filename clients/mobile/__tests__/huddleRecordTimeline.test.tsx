import {makeDirectory} from '@momo/core/features/workspace/directory';
import type {Message, RosterMember} from '@momo/core/lib/api';
import {cleanup, render, screen} from '@testing-library/react-native';
import React from 'react';

import {Timeline} from '../src/features/conversation/Timeline';
import {isHuddleRecordMessage, isSystemLineMessage} from '../src/features/conversation/systemLineRows';

// 서버가 허들마다 채널에 남기는 기록 글(#2768 · ADR-0122 증보 D-H5)이 진짜 `Timeline`에서 어떻게 서는가: 통화 중 = 카드, 끝남 = 한 줄,
// 모르는 종류 · 더 높은 판 = 가운데 줄(#8126). 카드는 작성자(시작한 사람)의 말풍선이 아니라 묶음을 끊는다.

const SELF = '11111111-1111-4111-8111-111111111111';
const BASE_MS = 1_700_000_000_000;
const HUDDLE_ID = 'hhhhhhhh-0000-4000-8000-000000000001';

function member(id: string, displayName: string): RosterMember {
  return {id, workspaceId: 'ws', kind: 'human', status: 'active', displayName, handle: displayName, channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0} as RosterMember;
}
const DIRECTORY = makeDirectory([member(SELF, '참가자1')]);

function message(seq: number, over: Partial<Message> = {}): Message {
  return {id: `msg-${seq}`, channelId: 'ch', seq, hlcTs: seq, hlcCount: 0, authorMemberId: SELF, type: 'text', body: `메시지 ${seq}`, state: 'sent', createdAtMs: BASE_MS + seq * 1000, ...over};
}

function record(seq: number, props: Record<string, unknown>): Message {
  return message(seq, {type: 'system', body: '허들을 시작했습니다', props});
}

const LIVE = {kind: 'huddle', v: 1, huddle_id: HUDDLE_ID, state: 'live', started_by: SELF, started_at: '2026-12-06T01:00:00Z', ended_at: null, duration_s: null, participant_count: 1, participant_ids: [SELF]};
const ENDED = {...LIVE, state: 'ended', ended_at: '2026-12-06T01:32:00Z', duration_s: 1920, participant_count: 4};

function renderTimeline(messages: Message[]) {
  return render(<Timeline messages={messages} directory={DIRECTORY} status="ready" myMemberId="viewer" nowMs={BASE_MS + 60_000} />);
}

afterEach(cleanup);

describe('허들 기록 글이 대화 안에 서는 모양', () => {
  it('통화 중 글은 카드로, 말풍선 행이 아니다', () => {
    renderTimeline([record(1, LIVE)]);
    expect(screen.getByTestId('huddle-record-live')).toBeTruthy();
    expect(screen.queryByTestId('message-row')).toBeNull();
    expect(screen.getByText('참가자1 님이 허들을 시작했어요')).toBeTruthy();
  });

  it('끝난 글은 같은 글이 한 줄이다: 「허들 · 32분 · 참가자 4」', () => {
    renderTimeline([record(1, ENDED)]);
    expect(screen.getByTestId('huddle-record-ended')).toBeTruthy();
    expect(screen.getByText('허들 · 32분 · 참가자 4')).toBeTruthy();
    expect(screen.queryByTestId('message-row')).toBeNull();
  });

  it('모르는 종류 · 더 높은 판은 카드가 아니라 가운데 줄이다(서버 문장이 그대로 읽힌다)', () => {
    renderTimeline([record(1, {...LIVE, v: 2}), record(2, {...LIVE, kind: 'other_kind'})]);
    expect(screen.queryByTestId('huddle-record-live')).toBeNull();
    expect(screen.queryByTestId('huddle-record-ended')).toBeNull();
    expect(screen.getAllByTestId('system-line-text').map(line => line.props.children)).toEqual(['허들을 시작했습니다', '참가자1 · 허들을 시작했습니다']);
    expect(screen.queryByTestId('message-row')).toBeNull();
  });

  it('판정: 사람이 흉내 낸 글(type text)은 기록 글이 아니다', () => {
    expect(isHuddleRecordMessage(record(1, LIVE))).toBe(true);
    expect(isSystemLineMessage(record(1, LIVE))).toBe(true);
    expect(isHuddleRecordMessage(message(1, {props: LIVE}))).toBe(false);
    expect(isHuddleRecordMessage(record(1, {...LIVE, v: 2}))).toBe(false);
  });

  it('시작한 사람의 다음 글은 이름 머리를 다시 단다 — 위의 카드는 그의 말이 아니다', () => {
    renderTimeline([message(1), record(2, LIVE), message(3)]);
    expect(screen.getAllByTestId('message-row')).toHaveLength(2);
    expect(screen.getAllByTestId('message-avatar-slot')).toHaveLength(2);
  });
});

import {makeDirectory} from '@momo/core/features/workspace/directory';
import type {Message, RosterMember} from '@momo/core/lib/api';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, render, screen, waitFor} from '@testing-library/react-native';
import React from 'react';

import {listOwnHostedAgentSeatRequests} from '@momo/core/features/hostedAgents/api';
import type {HostedSeatListResult} from '@momo/core/features/hostedAgents/seatRequest';
import {SeatRequestCard} from '../src/features/conversation/SeatRequestCard';
import {Timeline} from '../src/features/conversation/Timeline';
import {hostedSeatRequestCard} from '@momo/core/features/hostedAgents/seatRequestCard';

// 채널의 「추가 요청」 카드(#7192, 시안 E-5a4). 서버(엔진 트랙)는 목 응답 — runtime-unverified. props 는 서버가 싣는 글자 그대로.

jest.mock('@momo/core/features/hostedAgents/api', () => ({
  ...jest.requireActual('@momo/core/features/hostedAgents/api'),
  listOwnHostedAgentSeatRequests: jest.fn(),
}));
const listOwn = listOwnHostedAgentSeatRequests as jest.MockedFunction<typeof listOwnHostedAgentSeatRequests>;

const REQUESTER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const AGENT = '33333333-3333-4333-8333-333333333333';
const CONN = '44444444-4444-4444-8444-444444444444';
const SEAT = '55555555-5555-4555-8555-555555555555';
const BASE_MS = 1_700_000_000_000;

function member(id: string, displayName: string, handle: string, kind: 'human' | 'agent' = 'human'): RosterMember {
  return {id, workspaceId: 'ws', kind, status: 'active', displayName, handle, channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0} as RosterMember;
}
const DIRECTORY = makeDirectory([
  member(REQUESTER, '요청자', 'req'),
  member(OTHER, '동료', 'peer'),
  member(AGENT, '도우미', 'helper', 'agent'),
]);

function seatMessage(over: {props?: Record<string, unknown>; type?: Message['type']} = {}): Message {
  return {
    id: 'msg-1', channelId: 'ch', seq: 1, hlcTs: 1, hlcCount: 0, authorMemberId: REQUESTER,
    type: over.type ?? 'system', body: '서버 본문 한 문장', state: 'sent', createdAtMs: BASE_MS,
    props: over.props ?? {source: 'server.hosted_seat_request.v1', seat_request_id: SEAT, connection_id: CONN,
      agent_member_id: AGENT, requested_by_member_id: REQUESTER, has_guests: false},
  } as Message;
}

function renderTimeline(messages: Message[], myMemberId: string, client?: QueryClient) {
  const timeline = <Timeline messages={messages} directory={DIRECTORY} status="ready" myMemberId={myMemberId} nowMs={BASE_MS + 60_000} />;
  return render(client ? <QueryClientProvider client={client}>{timeline}</QueryClientProvider> : timeline);
}

function renderCard(message: Message, viewerMemberId: string, directory = DIRECTORY) {
  const card = hostedSeatRequestCard(message);
  if (!card) throw new Error('fixture is not a card');
  const client = new QueryClient({defaultOptions: {queries: {gcTime: 0}}});
  return render(
    <QueryClientProvider client={client}>
      <SeatRequestCard card={card} directory={directory} viewerMemberId={viewerMemberId} />
    </QueryClientProvider>,
  );
}

const row = (status: 'pending' | 'approved'): HostedSeatListResult =>
  ({kind: 'ok', requests: [{seatRequestId: SEAT, channelId: 'ch', status, requestedAt: '2026-12-11T00:00:00Z', decidedAt: null}]});

afterEach(() => {
  cleanup();
  listOwn.mockReset();
});

describe('대화 안 「추가 요청」 카드', () => {
  it('판정에 맞는 글은 말풍선이 아니라 카드다 — 그 밖의 사람: 값 줄만, 상태 · 머리 · 꼬리 없음', () => {
    renderTimeline([seatMessage()], OTHER);
    expect(screen.getByTestId('seat-request-card')).toBeTruthy();
    expect(screen.queryByTestId('message-row')).toBeNull();
    expect(screen.queryByText('서버 본문 한 문장')).toBeNull();
    expect(screen.getByText('처음에는 요청자 님만')).toBeTruthy();
    expect(screen.getByText('도우미 @helper')).toBeTruthy();
    expect(screen.getByTestId('seat-request-requester')).toBeTruthy();
    expect(screen.queryByTestId('seat-request-headline')).toBeNull();
    expect(screen.queryByTestId('seat-request-status')).toBeNull();
    expect(screen.queryByTestId('seat-request-tail')).toBeNull();
    expect(screen.queryByText('승인 기다리는 중')).toBeNull();
  });

  it('판정에 맞지 않는 글(출처 다른 판 · 사람 글)은 지금처럼 행이다', () => {
    const props = {...seatMessage().props, source: 'server.hosted_seat_request.v2'};
    renderTimeline([seatMessage({props}), {...seatMessage({type: 'text'}), id: 'msg-2', seq: 2}], OTHER);
    expect(screen.queryByTestId('seat-request-card')).toBeNull();
    expect(screen.getAllByTestId('message-row')).toHaveLength(2);
  });

  it('요청한 사람: 머리 · 상태(기다리는 중) · 값 줄 셋 · 꼬리, 요청한 사람 줄은 없다', async () => {
    listOwn.mockResolvedValue(row('pending'));
    renderTimeline([seatMessage()], REQUESTER, new QueryClient({defaultOptions: {queries: {gcTime: 0, retry: false}}}));
    expect(await screen.findByText('승인 기다리는 중')).toBeTruthy();
    expect(listOwn).toHaveBeenCalledWith('ws', CONN);
    expect(screen.getByText('도우미를 이 채널에 추가해 달라고 요청했어요')).toBeTruthy();
    expect(screen.getByText('도우미 @helper · 내 개인 에이전트, oort 밖의 서비스에서 돌아요')).toBeTruthy();
    expect(screen.getByText('처음에는 나만')).toBeTruthy();
    expect(screen.getByText('읽는 범위')).toBeTruthy();
    expect(screen.getByText('내 요청은 내가 승인할 수 없어요. 이 채널의 다른 공간 관리자가 결정해요.')).toBeTruthy();
    expect(screen.queryByTestId('seat-request-requester')).toBeNull();
  });

  it('결정된 요청은 상태를 표시하고 못 읽은 목록은 상태 칸을 그리지 않는다', async () => {
    listOwn.mockResolvedValue(row('approved'));
    const first = renderCard(seatMessage(), REQUESTER);
    await waitFor(() => expect(listOwn).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.getByTestId('seat-request-headline')).toBeTruthy();
    await waitFor(() => expect(screen.getByText('승인됨')).toBeTruthy());
    first.unmount();

    listOwn.mockResolvedValue({kind: 'failed'});
    renderCard(seatMessage(), REQUESTER);
    await waitFor(() => expect(listOwn).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(screen.queryByTestId('seat-request-status')).toBeNull();
    expect(screen.getByTestId('seat-request-tail')).toBeTruthy();
  });

  it.each([OTHER, REQUESTER])('서버가 고친 상태는 늦은 대기 목록보다 우선한다 (%s)', async viewer => {
    listOwn.mockResolvedValue(row('pending'));
    renderCard(seatMessage({props: {...seatMessage().props, status: 'declined'}}), viewer);
    await act(async () => {});
    expect(screen.getByText('거부됨')).toBeTruthy();
    expect(screen.queryByTestId('seat-request-tail')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('명부에 없는 에이전트는 대체 이름으로, 게스트가 있는 채널이면 그 한 줄을 더한다', () => {
    const refresh = jest.spyOn(QueryClient.prototype, 'refetchQueries');
    const props = {...seatMessage().props, has_guests: true};
    renderCard(seatMessage({props}), OTHER, makeDirectory([member(REQUESTER, '요청자', 'req'), member(OTHER, '동료', 'peer')]));
    expect(screen.getByText('에이전트')).toBeTruthy();
    expect(refresh.mock.calls.filter(([filters]) => filters?.queryKey?.[0] === 'roster')).toHaveLength(1);
    refresh.mockRestore();
    expect(screen.getByTestId('seat-request-guests')).toBeTruthy();
    expect(screen.queryAllByText('')).toHaveLength(0);
    // 그 밖의 사람은 제공자가 있어도 내 요청 목록을 읽지 않는다.
    expect(listOwn).not.toHaveBeenCalled();
  });
});

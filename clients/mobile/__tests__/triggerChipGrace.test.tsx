// 부름이 아직 닿지 않은 동안 글 옆에는 아무것도 서지 않는다(#8092). 그리고 행의 접근성 묶음 규칙을 함께 붙든다(#4620).

import type {AgentRunProgress, Message, RosterMember} from '@momo/core/lib/api';
import {RAIL_WORD} from '@momo/core/features/agents/activityRail';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {cleanup, render, screen} from '@testing-library/react-native';
import React from 'react';

import * as progressStore from '../src/features/agents/agentRunProgressStore';
import {MessageRow, type MessageRowActions} from '../src/features/conversation/MessageRow';
import {Timeline} from '../src/features/conversation/Timeline';
import {drainRender} from './testkit';

jest.mock('../src/features/agents/MessageRunStatus', () => ({
  ...jest.requireActual('../src/features/agents/MessageRunStatus'),
  MessageRunStatus: () => null,
}));

const SELF = '11111111-1111-4111-8111-111111111111';
const BOT = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const MSG = '22222222-2222-4222-8222-222222222222';
const VIEWER = '33333333-3333-4333-8333-333333333333';
const DIRECTORY = makeDirectory(
  [
    {id: SELF, kind: 'human', displayName: '이도현', handle: 'dohyun'},
    {id: BOT, kind: 'agent', displayName: '달무리봇', handle: 'dalmuri'},
  ].map(
    entry =>
      ({
        workspaceId: 'ws',
        status: 'active',
        channelCount: 1,
        channelIds: [],
        capabilities: [],
        createdAtMs: 0,
        updatedAtMs: 0,
        ...entry,
      }) as RosterMember,
  ),
);

const request = (): Message =>
  ({
    id: MSG,
    channelId: 'ch',
    seq: 1,
    hlcTs: 1,
    hlcCount: 0,
    authorMemberId: SELF,
    type: 'text',
    body: '이번 주 일정 정리해 줘',
    state: 'sent',
    createdAtMs: Date.now() - 6 * 60_000,
  }) as Message;

const queuedRun = (waitedMs: number, extra: Partial<AgentRunProgress> = {}): AgentRunProgress =>
  ({
    id: 'run-1',
    channelId: 'ch',
    agentMemberId: BOT,
    triggerMessageId: MSG,
    status: 'queued',
    phase: 'queued',
    leaseState: 'none',
    stepCount: 0,
    ahead: [],
    createdAtMs: Date.now() - waitedMs,
    updatedAtMs: Date.now() - waitedMs,
    ...extra,
  }) as unknown as AgentRunProgress;

afterEach(async () => {
  await drainRender();
  cleanup();
  jest.restoreAllMocks();
});

function mountTimeline(run: AgentRunProgress) {
  jest.spyOn(progressStore, 'useChannelRuns').mockReturnValue([run]);
  // `nowMs`는 한 번 읽어 못 박는다 — 분 단위 시계가 아직 안 돈 화면이다.
  return render(
    <Timeline
      messages={[request()]}
      directory={DIRECTORY}
      status="ready"
      myMemberId={SELF}
      nowMs={Date.now()}
      showRollup={false}
      actions={{myMemberId: SELF} as unknown as MessageRowActions}
    />,
  );
}

// 내 글 옆에는 여느 대화처럼 시간만 선다(#8092, owner 2027-01-02). 부르는 중인 것은 이름 알약이 말하고, 화면을 못 보는 사람에게는 글의 낭독 문장이 말한다.
describe('아직 아무도 받지 않은 부름', () => {
  const spoken = () => screen.getByTestId('message-bubble').props.accessibilityLabel ?? screen.getByTestId('message-row').props.accessibilityLabel;

  it.each([['방금', 1_000], ['유예(5분)를 넘긴', 6 * 60_000]])('%s 부름: 글 옆에는 아무 표시가 없고 낭독이 「부르는 중」을 말한다', (_when, waited) => {
    mountTimeline(queuedRun(waited));
    expect(screen.queryByTestId('request-status-chip')).toBeNull();
    expect(screen.queryByText(/받기 전/)).toBeNull();
    expect(spoken()).toContain(`달무리봇: ${RAIL_WORD.received}`);
  });

  it('아무도 받지 않은 채 24시간이 지나 끝나면 표시도 낭독도 걷힌다', () => {
    const view = mountTimeline(queuedRun(60_000));
    expect(spoken()).toContain(RAIL_WORD.received);
    view.unmount();
    mountTimeline(queuedRun(24 * 60 * 60_000, {status: 'timed_out', phase: 'timed_out', endReason: 'unclaimed_expired', finishedAtMs: Date.now()}));
    expect(screen.queryByTestId('request-status-chip')).toBeNull();
    expect(spoken()).not.toContain(RAIL_WORD.received);
  });

  it('대조: 가져간 뒤 끝난 것은 지금처럼 칩이 말한다', () => {
    mountTimeline(queuedRun(60_000, {status: 'timed_out', phase: 'timed_out', endReason: 'lease_abandoned', claimedAtMs: Date.now() - 50_000, finishedAtMs: Date.now()}));
    expect(screen.getByTestId('request-status-chip')).toHaveTextContent('신호 소실');
  });
});

describe('행의 접근성 묶음 (#4620)', () => {
  const row = (runStatus: AgentRunProgress[], startsGroup: boolean, chip = true) =>
    render(
      <MessageRow
        message={request()}
        startsGroup={startsGroup}
        directory={DIRECTORY}
        chips={[]}
        nowMs={Date.now()}
        runStatus={runStatus}
        requestChip={
          chip
            ? {kind: 'working', word: '작업 중', mark: 'dot', tone: 'working', label: '달무리봇이 작업 중이에요.', runIds: ['run-1']}
            : undefined
        }
        // 남이 에이전트를 부른 글(머리 줄에 칩이 서는 글)의 눈으로 본다 — 내 글은 칩이 어느 줄에나 서서(#6187) 이어지는 행도 합치지 않는다(`phoneSideLayout.test.tsx`).
        actions={{myMemberId: VIEWER} as unknown as MessageRowActions}
      />,
    );
  const grouped = () => screen.getByTestId('message-row').props.accessible;

  it('칩이 서는 머리 행은 한 덩이로 합치지 않는다 — 칩이 따로 보조기술의 원소여야 한다', () => {
    row([queuedRun(1_000, {status: 'running', phase: 'running'})], true);
    expect(grouped()).toBe(false);
  });

  it('이어지는 행은 칩이 그려지지 않으니 칩만으로는 합침을 풀지 않는다 — 아무 단추도 없는 행이 쪼개지지 않는다', () => {
    row([queuedRun(1_000, {status: 'running', phase: 'running'})], false);
    expect(grouped()).toBe(true);
  });

  it('이어지는 행이라도 예외 줄이 설 수 있으면(대기·실패·시간 초과·취소) 합치지 않는다 — 줄 안의 설정·취소 단추가 보조기술에서 사라지지 않게', () => {
    for (const extra of [
      {status: 'queued', phase: 'queued'},
      {status: 'failed', phase: 'failed'},
      {status: 'timed_out', phase: 'timed_out'},
      {status: 'cancelled', phase: 'cancelled'},
    ] as Partial<AgentRunProgress>[]) {
      const view = row([queuedRun(1_000, extra)], false);
      expect(grouped()).toBe(false);
      view.unmount();
    }
  });
});

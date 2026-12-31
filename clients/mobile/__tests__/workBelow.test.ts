import type {ActivityRail} from '@momo/core/features/agents/activityRail';
import type {AgentRunProgress} from '@momo/core/lib/api';
import type {AgentWorkingSignal} from '@momo/core/features/agents/workingSignal';
import {renderHook} from '@testing-library/react-native';

import {createWaitingSight, railHushed, railRepeats, requestQuiet, useWorkBelow, type WorkBelow} from '../src/features/agents/workBelow';

// 1:1에서 부른 글 아래의 칸이 언제 비켜서는가 (#8126). 화면에서의 모습은 `talkOneVoice.test.tsx`가 잰다.

const COMETTO = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const HERMES = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const run = (phase: AgentRunProgress['phase'], agentMemberId = COMETTO): AgentRunProgress =>
  ({id: 'RUN-1', channelId: 'dm', agentMemberId, status: 'running', phase, leaseState: 'live', stepCount: 0, ahead: [], createdAtMs: 0, updatedAtMs: 0});
const standing: WorkBelow = {memberId: COMETTO, waits: false, sinceSeq: 5, atMs: 1_000};
const never = () => false;

describe('requestQuiet', () => {
  it('일하는 중이라고 말하는 줄만 비켜선다. 기다림 · 승인 · 멈춤 · 끝은 제자리에서 말한다', () => {
    expect(requestQuiet(run('running'), undefined, standing, never)).toBe('folded');
    expect(requestQuiet(run('running', COMETTO.toUpperCase()), undefined, standing, never)).toBe('folded');
    for (const phase of ['queued', 'claimed', 'paused', 'awaiting_approval', 'succeeded', 'failed', 'timed_out', 'cancelled'] as const) {
      expect([phase, requestQuiet(run(phase), undefined, standing, () => true)]).toEqual([phase, undefined]);
    }
  });

  it('머리와 같은 실행만 접고 승인, 실패와 다른 실행은 남긴다 #8092', () => {
    const below = {...standing, headerRunId: 'run-1'};
    for (const phase of ['queued', 'claimed'] as const) {
      expect(requestQuiet(run(phase), undefined, below, never)).toBe('folded');
      expect(requestQuiet({...run(phase), id: 'other'}, undefined, below, never)).toBeUndefined();
    }
    expect(requestQuiet(run('awaiting_approval'), undefined, below, never)).toBeUndefined();
    expect(requestQuiet(run('failed'), undefined, below, never)).toBeUndefined();
  });

  it('맨 아래 줄이 없거나 다른 에이전트의 줄이면 비켜서지 않는다', () => {
    expect(requestQuiet(run('running'), undefined, {...standing, memberId: undefined}, never)).toBeUndefined();
    expect(requestQuiet(run('running', HERMES), undefined, standing, never)).toBeUndefined();
    expect(requestQuiet(run('running'), undefined, null, never)).toBeUndefined();
  });

  it('답이 섰거나 사람을 기다리는데 기록만 일하는 중이면 빈 칸으로 선다', () => {
    expect(requestQuiet(run('running'), undefined, standing, id => id === 'RUN-1')).toBe('held');
    expect(requestQuiet(run('running'), undefined, {...standing, memberId: undefined, waits: true}, never)).toBe('held');
  });

  it('기록이 없는 짧은 답은 일이 시작될 때 와 있던 글까지만 접힌다', () => {
    expect([5, 6].map(seq => requestQuiet(undefined, {seq}, standing, never))).toEqual(['folded', undefined]);
    expect([1_000, 1_001].map(createdAtMs => requestQuiet(undefined, {createdAtMs}, standing, never))).toEqual(['folded', undefined]);
    expect(requestQuiet(undefined, {seq: 1}, {...standing, sinceSeq: null}, never)).toBeUndefined();
  });
});

describe('useWorkBelow', () => {
  const turn = (runId: string): AgentWorkingSignal => ({memberId: COMETTO, channelId: 'dm', state: 'working', source: 'run', runId, headlines: [], lastActivityAtMs: 0});
  const hook = (first: Parameters<typeof useWorkBelow>) =>
    renderHook((args: Parameters<typeof useWorkBelow>) => useWorkBelow(...args), {initialProps: first});

  it('일마다 시작한 자리를 새로 재고, 끝난 뒤에는 그 자리를 남긴다', () => {
    const {result, rerender} = hook(['dm', COMETTO, [], true, 3]);
    expect(result.current).toMatchObject({memberId: undefined, sinceSeq: null});
    rerender(['dm', COMETTO, [turn('one')], true, 4]);
    expect(result.current).toMatchObject({memberId: COMETTO, sinceSeq: 4});
    // 일하는 동안 온 글은 이 일의 부탁이 아니다.
    rerender(['dm', COMETTO, [turn('one')], true, 6]);
    expect(result.current).toMatchObject({sinceSeq: 4});
    rerender(['dm', COMETTO, [turn('two')], true, 7]);
    expect(result.current).toMatchObject({sinceSeq: 7});
    rerender(['dm', COMETTO, [], true, 8]);
    expect(result.current).toMatchObject({memberId: undefined, sinceSeq: 7});
  });

  it('다른 대화로 옮기면 앞 대화의 자리를 들고 가지 않는다. 글을 읽기 전에 들어왔으면 읽은 뒤에 잰다', () => {
    const {result, rerender} = hook(['dm', COMETTO, [turn('one')], true, 40]);
    rerender(['dm2', HERMES, [], true, 2]);
    expect(result.current).toMatchObject({memberId: undefined, sinceSeq: null});
    rerender(['dm', COMETTO, [turn('one')], true, null]);
    expect(result.current).toMatchObject({memberId: COMETTO, sinceSeq: null});
    rerender(['dm', COMETTO, [turn('one')], true, 41]);
    expect(result.current).toMatchObject({sinceSeq: 41});
  });

  it('에이전트와 둘만의 대화가 아니면 없고, 끊긴 동안에는 줄이 없다', () => {
    expect(hook(['ch', null, [turn('one')], true, 1]).result.current).toBeNull();
    expect(hook(['dm', COMETTO, [turn('one')], false, 1]).result.current).toMatchObject({memberId: undefined, waits: false});
    expect(hook(['dm', COMETTO, [{...turn('one'), state: 'awaiting_approval'}], true, 1]).result.current).toMatchObject({memberId: undefined, waits: true});
  });
});

describe('railHushed', () => {
  const idle: WorkBelow = {memberId: undefined, waits: false, sinceSeq: null, atMs: 0};
  const rail = (server: object, extra = 0) => ({extra, lead: {memberId: COMETTO, server}}) as unknown as ActivityRail;
  const ahead = rail({phase: 'queued', ours: 'mine', turnsAhead: 2});

  it('글 아래 「앞에 N건」이 보이는 동안에만 비켜선다', () => {
    expect([true, false].map(seen => railHushed(ahead, idle, seen))).toEqual([true, false]);
  });

  it('승인 · 멈춤 · 가져감 · 앞의 수가 없는 받음 · 합친 줄은 보여도 비켜서지 않는다', () => {
    const others = [
      ...(['awaiting_approval', 'paused', 'claimed'] as const).map(phase => rail({phase, turnsAhead: 2})),
      rail({phase: 'queued', turnsAhead: 0}),
      rail({phase: 'queued'}),
      rail({phase: 'queued', turnsAhead: 2}, 1),
      null,
    ];
    expect(others.map(each => railHushed(each, idle, true))).toEqual(others.map(() => false));
  });

  it('맨 아래 줄이 일하는 중이라고 말하면 비켜서고, 채널에서는 비켜서지 않는다', () => {
    expect(railHushed(rail({phase: 'running'}), standing, false)).toBe(true);
    expect(railHushed(ahead, null, true)).toBe(false);
  });
});

describe('railRepeats', () => {
  it('도는 일마다 줄이 서 있을 때만 비켜선다', () => {
    const at = (memberId: string, state: 'working' | 'awaiting_approval') => ({memberId, state});
    const rows = [{memberId: 'a'}, {memberId: 'b'}];
    expect([
      railRepeats([at('A', 'working')], rows),
      railRepeats([at('a', 'working'), at('b', 'working')], rows),
      railRepeats([at('a', 'working'), at('b', 'awaiting_approval')], rows),
      railRepeats([at('a', 'working'), at('c', 'working')], rows),
      railRepeats([], rows),
    ]).toEqual([true, true, false, false, false]);
  });
});

describe('createWaitingSight', () => {
  const line = (name: string) => name as never;

  it('보임이 바뀔 때만 깨운다: 굴리는 동안의 물음마다 화면을 다시 그리지 않는다', () => {
    const sight = createWaitingSight();
    const wake = jest.fn();
    sight.subscribe(wake);
    let shown = true;
    sight.judge(() => shown);
    expect(sight.seen()).toBe(false);
    const fall = sight.stand(line('a'));
    expect([sight.seen(), wake.mock.calls.length]).toEqual([true, 1]);
    for (let i = 0; i < 60; i += 1) sight.look();
    expect(wake).toHaveBeenCalledTimes(1);
    shown = false;
    sight.look();
    expect([sight.seen(), wake.mock.calls.length]).toEqual([false, 2]);
    shown = true;
    sight.look();
    fall();
    expect([sight.seen(), wake.mock.calls.length]).toEqual([false, 4]);
  });

  it('줄이 여럿이면 하나만 보여도 보이는 것이고, 재는 법이 없으면 안 보이는 것이다', () => {
    const sight = createWaitingSight();
    sight.stand(line('a'));
    sight.stand(line('b'));
    expect(sight.seen()).toBe(false);
    sight.judge(each => (each as unknown) === 'b');
    expect(sight.seen()).toBe(true);
  });
});

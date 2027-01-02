import type {AgentRunProgress} from '@momo/core/lib/api';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {act, cleanup, render, screen} from '@testing-library/react-native';
import React from 'react';
import {StyleSheet} from 'react-native';

import '../src/boot/polyfills';
import '../src/boot/coreHost';

import {REQUEST_SLOT_FOLD_MS} from '../src/design/motion';
import {RequestThinkingLine, REQUEST_THINKING_HEIGHT} from '../src/features/agents/RequestThinkingLine';
import {installAppClock} from './fixtures/fakeClock';
import {pinReduceMotion} from './fixtures/reduceMotion';

// 부른 글 아래의 칸은 대화의 맨 아래 줄이 말하는 동안 접힌다 (#8126). 언제 접히는지는 `talkOneVoice.test.tsx`가 화면에서 재고, 여기서는 어떻게 접히고 열리는지를 잰다.

const AGENT = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const RUN = '0199aa11-2222-7000-8000-0000000000d1';
const mockFetchEvents = jest.fn();
jest.mock('../src/session/useSession', () => ({
  ...jest.requireActual('../src/session/useSession'),
  useSession: () => ({workspaceId: '22222222-2222-4222-8222-222222222222', member: {id: '11111111-1111-4111-8111-111111111111'}}),
}));
jest.mock('@momo/core/lib/api', () => ({
  ...jest.requireActual('@momo/core/lib/api'),
  fetchAgentRunEvents: (...args: unknown[]) => mockFetchEvents(...args),
}));

const directory = makeDirectory([{id: AGENT, kind: 'agent', status: 'active', displayName: '코메토', handle: 'cometto', channelIds: [], capabilities: []} as never]);
const run = (extra: Partial<AgentRunProgress>): AgentRunProgress => ({
  id: RUN, channelId: 'dm', agentMemberId: AGENT, status: 'running', phase: 'running', leaseState: 'live', stepCount: 1, ahead: [], createdAtMs: Date.now(), updatedAtMs: Date.now(), ...extra,
});
const WAITING = {status: 'queued', phase: 'queued', turnsAhead: 1, ours: 'mine'} as const;

let client: QueryClient;
let release = () => {};
const pass = async (ms: number) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));
beforeEach(async () => {
  installAppClock();
  mockFetchEvents.mockReset().mockResolvedValue({runId: RUN, events: []});
  client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: 0}}});
  release = await pinReduceMotion(false);
});
afterEach(async () => {
  await pass(50);
  cleanup();
  client.clear();
  release();
  jest.useRealTimers();
});

const line = (props: Partial<React.ComponentProps<typeof RequestThinkingLine>>) => (
  <QueryClientProvider client={client}><RequestThinkingLine directory={directory} nowMs={Date.now()} {...props} /></QueryClientProvider>
);
const slot = () => screen.getByTestId('request-thinking-slot', {includeHiddenElements: true});
const style = () => (StyleSheet.flatten(slot().props.style) ?? {}) as {height?: number; minHeight?: number};

/** 말한 적 없는 칸은 접히면 줄 사이의 틈까지 비운다(#8092): 보낸 글이 사람끼리의 대화와 같은 자리에 앉는다. */
const NO_ROOM = {display: 'none'};

describe('칸의 접힘', () => {
  it('말하던 칸은 하던 말과 함께 접힌다. 그동안 눌리지도 읽히지도 않는다', async () => {
    const view = render(line({progress: run(WAITING)}));
    const full = style().minHeight!;
    view.rerender(line({quiet: 'folded'}));
    const seen: number[] = [];
    for (let at = 0; at < REQUEST_SLOT_FOLD_MS; at += 40) {
      await pass(40);
      if (style().height === undefined) break;
      seen.push(style().height!);
      expect(slot()).toHaveTextContent(/코메토 · 앞에 1건/);
      expect(screen.queryByTestId('request-waiting-line')).toBeNull();
      expect(slot().props.pointerEvents).toBe('none');
    }
    expect(seen.length).toBeGreaterThan(3);
    expect(seen).toEqual([...seen].sort((a, b) => b - a));
    expect(seen[0]).toBeLessThan(full);
    await pass(100);
    expect(style()).toEqual({});
    expect(slot()).toHaveTextContent('');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('빈 칸은 바로 접힌다: 줄어드는 프레임마다 목록이 끝을 다시 따라가면 글이 오르다 멈칫한다', () => {
    const view = render(line({}));
    expect(style().minHeight).toBeGreaterThanOrEqual(REQUEST_THINKING_HEIGHT);
    view.rerender(line({quiet: 'folded'}));
    expect(style()).toEqual(NO_ROOM);
  });

  it('「동작 줄이기」면 말하던 칸도 바로 접힌다', async () => {
    release();
    release = await pinReduceMotion(true);
    const view = render(line({progress: run(WAITING)}));
    view.rerender(line({quiet: 'folded'}));
    expect(style()).toEqual({});
  });

  it('여는 것은 바로다: 답과 같은 순간에 빈 칸이 서고, 곧 설 한 줄의 숫자를 미리 읽는다', async () => {
    const view = render(line({progress: run({}), quiet: 'folded'}));
    expect(style()).toEqual(NO_ROOM);
    expect(mockFetchEvents).not.toHaveBeenCalled();
    view.rerender(line({progress: run({}), quiet: 'held'}));
    expect(style()).toEqual({minHeight: expect.any(Number)});
    expect(slot()).toHaveTextContent('');
    expect(mockFetchEvents).toHaveBeenCalledTimes(1);
  });

  it.each([['말하던 칸', undefined], ['답과 함께 연 빈 칸', 'held']] as const)('%s은 한 일 없이 끝나도 보는 앞에서 접지 않는다', async (_name, quiet) => {
    const over = {status: 'succeeded', phase: 'succeeded', leaseState: 'none', finishedAtMs: Date.now()} as const;
    const view = render(line({progress: run({}), quiet}));
    const {minHeight} = style();
    expect(minHeight).toBeGreaterThanOrEqual(REQUEST_THINKING_HEIGHT);
    view.rerender(line({progress: run(over)}));
    expect(style().minHeight).toBe(minHeight);
    await pass(200);
    expect(style().minHeight).toBe(minHeight);
    expect(slot()).toHaveTextContent('');
    view.unmount();
    // 끝난 뒤에 연 글에는 빈 칸이 없다.
    render(line({progress: run(over)}));
    await pass(200);
    expect(style()).toEqual({});
  });
});

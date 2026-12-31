import {act, cleanup, fireEvent, render, screen} from '@testing-library/react-native';
import {
  ASSISTANT_CELL_RATIO,
  ASSISTANT_COLUMNS,
  ASSISTANT_LATE_MS,
  ASSISTANT_SHEETS,
  assistantLapMs,
  type AssistantMood,
} from '@momo/core/features/agents/assistantMotion';
import type {AgentBrand} from '@momo/core/features/workspace/avatar';
import React from 'react';
import {Text} from 'react-native';

import {AssistantMotion, assistantMoves} from '../src/features/agents/AssistantMotion';
import {installAppClock} from './fixtures/fakeClock';
import {pinReduceMotion} from './fixtures/reduceMotion';
import {decoded, flat, goTo, HIDDEN, installAppState, pass, spyLoops} from './fixtures/waitWorld';

// 일하는 비서 (#8092): 웹의 짝 시험은 clients/web/src/features/agents/AssistantMotion.test.tsx 이고, 그림 파일이 웹과 같은지는 거기서 잰다.

let release = () => {};
let loops: () => number[] = () => [];
beforeEach(async () => {
  installAppClock();
  installAppState();
  release = await pinReduceMotion(false);
  loops = spyLoops();
});
afterEach(() => {
  cleanup();
  release();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

const motion = (mood: AssistantMood, onDone?: () => void, brand: AgentBrand = 'dots') => (
  <AssistantMotion brand={brand} mood={mood} size={48} fallback={<Text>얼굴</Text>} onDone={onDone} />
);
const MOODS: readonly AssistantMood[] = ['calling', 'working', 'making', 'done'];
/** 보이는 모습. 그림은 창(칸 하나) 뒤에 있고, 보이는지는 그 창이 정한다. */
const shown = () =>
  MOODS.filter(mood => {
    let node = screen.queryByTestId(`assistant-sheet-${mood}`, HIDDEN);
    if (node === null) return false;
    while (flat(node.props.style).overflow !== 'hidden') node = node.parent!;
    return flat(node.props.style).opacity !== 0;
  });
const face = () => screen.queryByText('얼굴', HIDDEN) !== null;
const lap = (mood: AssistantMood) => assistantLapMs(ASSISTANT_SHEETS.dots[mood]);
const load = (mood: AssistantMood) => decoded(`assistant-sheet-${mood}`);

describe('비서의 움직임', () => {
  it('움직임이 있는 비서만이다', () => {
    expect((['muse', 'dots', 'grokbot', 'pickle', 'hermes', 'claude', null] as const).map(assistantMoves)).toEqual([true, true, true, true, true, false, false]);
  });

  it('그림이 풀리기 전에는 원래 얼굴이고, 풀리면 한 바퀴의 길이로 되풀이한다', () => {
    render(motion('calling'));
    expect([face(), shown(), loops()]).toEqual([true, [], []]);
    load('calling');
    expect([face(), shown(), loops()]).toEqual([false, ['calling'], [lap('calling')]]);
    const {width} = flat(screen.getByTestId('assistant-sheet-calling', HIDDEN).props.style);
    expect(width).toBeCloseTo(48 * ASSISTANT_CELL_RATIO * ASSISTANT_COLUMNS);
    expect(flat(screen.getByTestId('assistant-motion', HIDDEN).props.style)).toMatchObject({width: 48, height: 48, borderRadius: 12, overflow: 'hidden'});
  });

  it('모습이 바뀌면 다음 그림이 풀릴 때까지 하던 것을 하고, 그 뒤에 하나만 돈다', () => {
    const {rerender} = render(motion('calling'));
    load('calling');
    rerender(motion('working'));
    expect([shown(), loops()]).toEqual([['calling'], [lap('calling')]]);
    rerender(motion('making'));
    load('making');
    expect([shown(), loops()]).toEqual([['making'], [lap('making')]]);
    expect(screen.queryByTestId('assistant-sheet-calling', HIDDEN)).toBeNull();
  });

  it('답함은 한 번 돌고, 끝나면 한 번 알린다', async () => {
    const onDone = jest.fn();
    render(motion('done', onDone));
    load('done');
    await pass(lap('done') - 100);
    expect([onDone.mock.calls.length, loops()]).toEqual([0, []]);
    await pass(10_000);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('답함에서 다른 모습으로 넘어가는 사이에 옛 답함이 끝나도 알리지 않는다', async () => {
    const onDone = jest.fn();
    const {rerender} = render(motion('done', onDone));
    load('done');
    await pass(100);
    rerender(motion('working', onDone));
    await pass(10_000);
    expect(onDone).not.toHaveBeenCalled();
  });

  it('사이의 그림이 풀리지 않은 채 다시 답해도 처음부터 돌고 다시 알린다', async () => {
    const onDone = jest.fn();
    const {rerender} = render(motion('done', onDone));
    load('done');
    await pass(10_000);
    rerender(motion('working', onDone));
    rerender(motion('done', onDone));
    await pass(lap('done') - 100);
    expect(onDone).toHaveBeenCalledTimes(1);
    await pass(200);
    expect(onDone).toHaveBeenCalledTimes(2);
  });

  it('답함의 그림이 늦으면 오래 기다리지 않고, 뒤늦게 와도 두 번 알리지 않는다', async () => {
    const onDone = jest.fn();
    render(motion('done', onDone));
    await pass(ASSISTANT_LATE_MS - 50);
    expect(onDone).not.toHaveBeenCalled();
    await pass(50);
    load('done');
    await pass(10_000);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('그림이 풀리지 않으면 원래 얼굴이 서고 답함도 끝난다', async () => {
    const onDone = jest.fn();
    render(motion('done', onDone));
    fireEvent(screen.getByTestId('assistant-sheet-done', HIDDEN), 'error');
    expect([face(), shown()]).toEqual([true, []]);
    await pass(lap('done'));
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('하던 모습이 있어도 다음 그림이 풀리지 않으면 옛 모습을 계속하지 않고 원래 얼굴이 선다', () => {
    const {rerender} = render(motion('calling'));
    load('calling');
    rerender(motion('working'));
    fireEvent(screen.getByTestId('assistant-sheet-working', HIDDEN), 'error');
    expect([face(), shown(), loops()]).toEqual([true, [], []]);
  });

  it('「동작 줄이기」면 첫 칸이 멈춘 채 서 있고, 답함은 한 바퀴만큼 뒤에 끝난다', async () => {
    release();
    release = await pinReduceMotion(true);
    const onDone = jest.fn();
    render(motion('done', onDone));
    load('done');
    expect([shown(), loops()]).toEqual([['done'], []]);
    await pass(lap('done') - 50);
    expect(onDone).not.toHaveBeenCalled();
    await pass(50);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('움직임이 없는 비서도 답함이 끝난다', async () => {
    const onDone = jest.fn();
    render(motion('done', onDone, 'claude'));
    await pass(ASSISTANT_LATE_MS);
    expect([face(), onDone.mock.calls.length]).toEqual([true, 1]);
  });

  it('앱이 뒤에 있는 동안 멈추고, 돌아오면 다시 돈다', async () => {
    render(motion('working'));
    load('working');
    await goTo('background');
    expect(loops()).toEqual([]);
    await goTo('active');
    expect(loops()).toEqual([lap('working')]);
  });

  it('여러 번 바뀌고 내려가면 타이머도 도는 것도 남지 않는다', async () => {
    const onDone = jest.fn();
    const {rerender, unmount} = render(motion('calling', onDone));
    for (const mood of ['working', 'done', 'making', 'done', 'calling', 'done'] as const) {
      rerender(motion(mood, onDone));
      if (mood !== 'making') load(mood);
      await pass(100);
    }
    rerender(motion('done', onDone, 'pickle'));
    act(() => unmount());
    expect([jest.getTimerCount(), loops()]).toEqual([0, []]);
    await pass(10_000);
    expect(onDone).not.toHaveBeenCalled();
  });
});

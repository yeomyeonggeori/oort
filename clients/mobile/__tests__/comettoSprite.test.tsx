import {act, cleanup, fireEvent, render, screen} from '@testing-library/react-native';
import React from 'react';
import {AppState, type AppStateStatus} from 'react-native';

import {ComettoSprite as Sprite} from '../src/design/brand/ComettoSprite';
import {COMETTO_ASLEEP_FRAME, COMETTO_LINES, COMETTO_SHEETS} from '../src/design/brand/comettoMotion';
import {askPlace, botAt} from '../src/features/quickAsk/askGeometry';
import {ASK_LAYER} from '../src/design/tokens';
import {installAppClock} from './fixtures/fakeClock';
import {pinReduceMotion} from './fixtures/reduceMotion';

// 「시키기」 층에 앉는 코메토 (#8126, ADR-0179 증보 2026-12-25): 되풀이해 움직이는 하나뿐인 그림이라, 멈추는 때를 여기서 잰다.

/** 「시키기」 층이 세우는 크기 그대로. */
const ComettoSprite = (props: Omit<React.ComponentProps<typeof Sprite>, 'size'>) => <Sprite size={ASK_LAYER.bot} {...props} />;

const heard = new Set<(state: AppStateStatus) => void>();
const appState = AppState as unknown as {currentState: AppStateStatus; addEventListener: jest.Mock};
async function go(state: AppStateStatus): Promise<void> {
  appState.currentState = state;
  await act(async () => {
    for (const listener of [...heard]) listener(state);
  });
}
const pass = async (ms: number) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));
/** 지금 보이는 장: 움직임과 칸. */
const shown = () => String(screen.getByTestId(/^cometto-(?!sprite|next)/, {includeHiddenElements: true}).props.testID);
const load = (id: string | RegExp) => fireEvent(screen.getByTestId(id, {includeHiddenElements: true}), 'load');
/** `ms` 동안 보인 장들, 바뀔 때마다 하나. */
async function run(ms: number): Promise<string[]> {
  const all: string[] = [];
  for (let left = ms; left > 0; left -= 10) {
    if (all[all.length - 1] !== shown()) all.push(shown());
    await pass(10);
  }
  return all;
}
/** `ms` 동안 보인 장의 수. */
const seen = async (ms: number) => new Set(await run(ms)).size;

let release = () => {};
beforeEach(async () => {
  installAppClock();
  heard.clear();
  appState.currentState = 'active';
  appState.addEventListener.mockImplementation((_type: string, listener: (state: AppStateStatus) => void) => {
    heard.add(listener);
    return {remove: () => heard.delete(listener)};
  });
  release = await pinReduceMotion(false);
});
afterEach(() => {
  cleanup();
  release();
  jest.useRealTimers();
});

describe('코메토의 그림 재생기', () => {
  it('쉬는 동안 그림을 차례로 넘기고 되풀이한다', async () => {
    render(<ComettoSprite doing="idle" />);
    expect(shown()).toBe('cometto-idle-0');
    const lap = COMETTO_LINES.idle.reduce((sum, {ms}) => sum + ms, 0);
    const frames = await run(lap * 1.5);
    expect(frames.slice(0, 9)).toEqual([...COMETTO_LINES.idle.map(({frame}) => `cometto-idle-${frame}`), 'cometto-idle-0']);
  });

  it('앱이 화면에서 물러나 있는 동안은 한 장도 넘기지 않고, 돌아오면 이어서 돈다', async () => {
    render(<ComettoSprite doing="work" />);
    await pass(500);
    await go('inactive');
    expect(await seen(5_000)).toBe(1);
    await go('background');
    expect(await seen(5_000)).toBe(1);
    expect(jest.getTimerCount()).toBe(0);
    await go('active');
    expect(await seen(1_000)).toBeGreaterThan(3);
  });

  it('「동작 줄이기」면 되풀이도 한 번짜리도 없이 한 장으로 선다', async () => {
    release();
    release = await pinReduceMotion(true);
    const {rerender} = render(<ComettoSprite doing="idle" act={{move: 'greeting', id: 1}} />);
    expect(shown()).toBe(`cometto-idle-${COMETTO_SHEETS.idle.still}`);
    expect(await seen(5_000)).toBe(1);
    rerender(<ComettoSprite doing="work" />);
    load('cometto-next-tap');
    expect(shown()).toBe(`cometto-tap-${COMETTO_SHEETS.tap.still}`);
    expect(await seen(5_000)).toBe(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('쉬는(AI 없음 · 일시정지) 코메토는 눈을 감은 한 장이다', async () => {
    render(<ComettoSprite doing="asleep" />);
    expect(shown()).toBe(`cometto-idle-${COMETTO_ASLEEP_FRAME}`);
    expect(await seen(5_000)).toBe(1);
  });

  it('다음 움직임은 그림이 다 풀린 뒤에 바뀌고, 한 번 하고 하던 일로 돌아간다', async () => {
    const onActEnd = jest.fn();
    const {rerender} = render(<ComettoSprite doing="idle" />);
    rerender(<ComettoSprite doing="idle" act={{move: 'surprised', id: 1}} onActEnd={onActEnd} />);
    // 아직 풀리지 않았다: 빈 칸을 보이지 않고 앞의 그림이 남는다.
    await pass(300);
    expect(shown()).toMatch(/^cometto-idle-/);
    load('cometto-next-surprised');
    expect(shown()).toBe('cometto-surprised-0');
    await run(COMETTO_LINES.surprised.reduce((sum, {ms}) => sum + ms, 0) + 200);
    expect(onActEnd).toHaveBeenCalledTimes(1);
    rerender(<ComettoSprite doing="idle" act={null} onActEnd={onActEnd} />);
    load('cometto-next-idle');
    expect(shown()).toMatch(/^cometto-idle-/);
  });
});

// 확정 시안(402 × 874, 위 안전 영역 62, 자판 327)에서 잰 자리.
describe('층의 자리 — 확정 시안 ask-cometto B', () => {
  const at = (over: object) =>
    askPlace({width: 402, height: 874, top: 62, keyboard: 0, tag: 36, choosing: false, answered: false, box: 100, ...over});

  it('자판이 뜬 채로 열린 때: 코메토 150은 위에서 110, 입력칸은 자판 위 10에 선다', () => {
    const {seat, x, y, boxTop} = at({keyboard: 327});
    expect({seat, left: x - seat / 2, top: y - seat / 2, boxTop}).toEqual({seat: 150, left: 126, top: 110, boxTop: 437});
  });

  it('얼굴 줄에서 고르는 동안은 머리 알약이 없어 그만큼 올라앉는다', () => {
    const {seat, y, talkHeight, boxTop} = at({keyboard: 327, tag: 0, choosing: true});
    expect({seat, top: y - seat / 2, boxTop}).toEqual({seat: 150, top: 78, boxTop: 437});
    // 말이 이어지는 자리는 얼굴 줄이 선 만큼 짧다.
    const row = ASK_LAYER.who + ASK_LAYER.whoBottom;
    expect(talkHeight).toBe(at({keyboard: 327, tag: 0}).talkHeight - row - ASK_LAYER.whoTop);
  });

  it('작은 화면에서 시킨 뒤에 다시 고르는 동안에도 시킨 말 한 줄이 보인다', () => {
    const {seat, talkHeight} = at({width: 375, height: 667, top: 20, keyboard: 260, choosing: true});
    expect(seat).toBe(ASK_LAYER.whoSeatLeast);
    // 한 줄 말풍선(39)과 안쪽 위아래.
    expect(talkHeight).toBeGreaterThanOrEqual(39 + 2 * ASK_LAYER.talkPadY);
    // 큰 화면은 시안 그대로다.
    expect(at({keyboard: 327, choosing: true}).seat).toBe(150);
  });

  it('큰 글자로 머리 알약이 자라면 앉은 모습이 작아져 말할 자리를 내준다', () => {
    expect(at({tag: 72}).seat).toBe(150);
    const big = at({tag: 150});
    expect(big.seat).toBe(ASK_LAYER.seatAnswer);
    expect(big.talkTop + big.talkHeight).toBe(at({}).talkTop + at({}).talkHeight);
  });

  it('답하는 중: 말은 코메토 바로 아래 262부터, 입력칸은 바닥 줄에 선다', () => {
    const {seat, talkTop, boxTop} = at({});
    expect({seat, talkTop, boxTop}).toEqual({seat: 150, talkTop: 262, boxTop: 744});
  });

  it('답이 오면 코메토는 104로 작아져 맨 위로 가고, 말은 170부터 입력칸 앞까지다', () => {
    const {seat, x, y, talkTop, talkHeight, boxTop} = at({answered: true, tag: 0});
    expect({seat, left: x - seat / 2, top: y - seat / 2, talkTop}).toEqual({seat: 104, left: 149, top: 64, talkTop: 170});
    expect(talkTop + talkHeight - ASK_LAYER.talkPadY).toBe(boxTop - ASK_LAYER.talkBottom);
  });

  it('작은 화면에서는 자판과 입력칸 사이에 들어가는 만큼만 크다', () => {
    const small = {width: 375, height: 667, top: 20, keyboard: 260};
    const open = at(small);
    const answered = at({...small, answered: true, tag: 0});
    expect(open.seat).toBe(150);
    expect(answered.seat).toBe(ASK_LAYER.seatAnswerLeast);
    expect(answered.talkHeight).toBeGreaterThan(150);
    expect(open.y + open.seat / 2).toBeLessThan(open.boxTop);
  });

  it('그림 칸은 코메토의 가운데가 그 자리에 오게 놓인다', () => {
    const {x, y, scale} = botAt(201, 185, 150);
    expect(x + ASK_LAYER.bot / 2).toBe(201);
    expect(y + ASK_LAYER.bot * ASK_LAYER.botMiddle).toBeCloseTo(185);
    expect(scale * ASK_LAYER.bot * ASK_LAYER.botFigure).toBeCloseTo(150);
  });
});

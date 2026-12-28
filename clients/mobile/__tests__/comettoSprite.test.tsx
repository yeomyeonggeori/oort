import {act, cleanup, fireEvent, render, screen} from '@testing-library/react-native';
import React from 'react';
import {AppState, type AppStateStatus} from 'react-native';

import {ComettoSprite as Sprite} from '../src/design/brand/ComettoSprite';
import {COMETTO_ASLEEP_FRAME, COMETTO_LINES, COMETTO_SHEETS} from '../src/design/brand/comettoMotion';
import {askPlace} from '../src/features/quickAsk/askGeometry';
import {ASK_LAYER, ASK_PEEK} from '../src/design/tokens';
import {installAppClock} from './fixtures/fakeClock';
import {pinReduceMotion} from './fixtures/reduceMotion';

// 「시키기」 층과 하단 줄의 코메토 (#8126, ADR-0179 증보 2026-12-25 · 2026-12-28): 되풀이해 움직이는 하나뿐인 그림이라, 멈추는 때를 여기서 잰다.

/** 하단 줄의 고개가 그리는 크기 그대로. */
const ComettoSprite = (props: Omit<React.ComponentProps<typeof Sprite>, 'size'>) => <Sprite size={ASK_PEEK.sprite} {...props} />;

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
describe('층의 자리 — 확정 시안 phone-1228 1 A', () => {
  const at = (over: object) => askPlace({height: 874, top: 62, keyboard: 0, name: ASK_LAYER.name, box: 100, ...over});

  it('동그라미 62 는 안전 영역 4 아래, 이름 32 는 5 겹쳐서, 목록은 이름 8 아래, 첫 말은 188 에 선다', () => {
    const {faceY, menuTop, talkTop, boxTop} = at({keyboard: 327});
    expect({circle: faceY - ASK_LAYER.face / 2, menuTop, first: talkTop + ASK_LAYER.talkPadY, boxTop}).toEqual({circle: 66, menuTop: 163, first: 188, boxTop: 437});
  });

  it('자판이 오르면 말이 이어지는 자리의 아래만 준다 — 위쪽은 그대로다', () => {
    const [up, down] = [at({keyboard: 327}), at({})];
    expect({faceY: up.faceY, talkTop: up.talkTop, menuTop: up.menuTop}).toEqual({faceY: down.faceY, talkTop: down.talkTop, menuTop: down.menuTop});
    expect(down.talkHeight - up.talkHeight).toBe(down.boxTop - up.boxTop);
    expect(up.talkTop + up.talkHeight - ASK_LAYER.talkPadY).toBe(up.boxTop - ASK_LAYER.talkBottom);
  });

  it('작은 화면에서 자판이 올라와 있어도 목록은 자판 앞에서 끝나고, 시킨 말 한 줄이 보인다', () => {
    const small = {height: 667, top: 20, keyboard: 260};
    const {menuTop, menuHeight, talkHeight} = at(small);
    expect(menuTop + menuHeight).toBeLessThanOrEqual(667 - 260 - ASK_LAYER.menuGap);
    expect(menuHeight).toBeGreaterThan(5 * ASK_LAYER.menuRow);
    // 한 줄 말풍선(39)과 안쪽 위아래.
    expect(talkHeight).toBeGreaterThanOrEqual(39 + 2 * ASK_LAYER.talkPadY);
  });

  it('큰 글자로 이름이 자라면 그만큼 내려간다', () => {
    expect(at({name: 52}).talkTop - at({}).talkTop).toBe(20);
    expect(at({name: 52}).menuTop - at({}).menuTop).toBe(20);
  });
});

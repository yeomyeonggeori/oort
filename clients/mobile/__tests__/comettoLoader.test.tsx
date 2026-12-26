import {cleanup, fireEvent, render, screen} from '@testing-library/react-native';
import {COMETTO_LAP_MS} from '@momo/core/features/cometto/motion';
import {HOP, LEAP, ROLL_LAPS, SEAM, SIGH, STAND, SWAY, WAIT_SIZE} from '@momo/core/features/waiting/roller';
import {readdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import React from 'react';
import {ActivityIndicator, Animated} from 'react-native';

import {PrimaryButton} from '../src/design/atoms';
import {ComettoLoader} from '../src/design/brand/ComettoLoader';
import {ComettoMini} from '../src/design/brand/ComettoMini';
import {installAppClock} from './fixtures/fakeClock';
import {pinReduceMotion} from './fixtures/reduceMotion';
import {decoded, flat, goTo, HIDDEN, installAppState, pass, spyLoops} from './fixtures/waitWorld';

// =============================================================================
// 기다리는 코메토의 그림 (#8097, ADR-0179 증보): 무엇이 언제 돌고 언제 멈추나. 자리의 선 자체는 코어의 시험(`waiting/roller.test`)이 잰다.
//
// red proof (이 파일이 지키는 것)
//   - `running` 에서 `foreground` 를 빼면 → 「앱이 뒤에 있는 동안」이 붉다
//   - `running` 에서 `!reduceMotion` 을 빼면 → 「동작 줄이기」가 붉다
//   - 놀이의 차례를 바꾸거나 한 바퀴를 다 돌기 전에 바꾸면 → 「궁금 → 톡톡 둘 → 굴리기 둘」이 붉다
//   - 허락한 자리 밖에서 이 그림을 부르면(단추 · 사진 위) → 「닫힌 목록」이 붉다
// =============================================================================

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

const ROLL = COMETTO_LAP_MS.roll * ROLL_LAPS;
/** 그림은 창(칸 하나) 뒤에 있고, 보이는지는 그 창이 정한다. */
const seen = (name: string) => {
  let node = screen.queryByTestId(`wait-${name}`, HIDDEN);
  if (node === null) return false;
  while (flat(node.props.style).overflow !== 'hidden') node = node.parent!;
  return flat(node.props.style).opacity !== 0;
};
const moveNow = () => ['roll', 'curious', 'tap', 'stand'].filter(seen).join('+');
const loader = (props: Partial<React.ComponentProps<typeof ComettoLoader>> = {}) => <ComettoLoader act="roll" ink="#000000" testID="wait" {...props} />;

describe('별을 굴리는 코메토', () => {
  it('그림이 풀리기 전에는 돌지 않고, 서면 시계 하나가 굴리기와 바닥을 함께 돌린다', async () => {
    render(loader());
    expect(loops()).toEqual([]);
    decoded('wait-roll');
    expect(loops()).toEqual([ROLL]);
    expect(moveNow()).toBe('roll');
    await pass(20_000);
    expect(loops()).toEqual([ROLL]);
  });

  it('3초부터 궁금 → 톡톡 둘 → 굴리기 둘을 되풀이하고, 늘 한 바퀴를 다 돌고 바꾼다', async () => {
    const {rerender} = render(loader());
    decoded('wait-roll');
    await pass(COMETTO_LAP_MS.roll * 2);
    rerender(loader({act: 'play'}));
    decoded('wait-curious');
    // 하던 바퀴를 마저 돈다.
    await pass(COMETTO_LAP_MS.roll - 50);
    expect(moveNow()).toBe('roll');
    for (const [move, laps] of [['curious', 1], ['tap', 2], ['roll', 2], ['curious', 1]] as const) {
      await pass(100);
      expect(moveNow()).toBe(move);
      const after = {curious: 'tap', tap: 'roll', roll: 'curious'}[move];
      decoded(`wait-${after}`);
      await pass(COMETTO_LAP_MS[move] * laps - 100);
      expect(moveNow()).toBe(move);
    }
  });

  it('다음 그림이 아직 풀리지 않았으면 빈 칸을 보이지 않고 한 바퀴 더 굴린다', async () => {
    render(loader({act: 'play'}));
    decoded('wait-roll');
    await pass(COMETTO_LAP_MS.roll * 2 + 100);
    expect(moveNow()).toBe('roll');
    decoded('wait-curious');
    await pass(COMETTO_LAP_MS.roll);
    expect(moveNow()).toBe('curious');
  });

  it('앱이 뒤에 있는 동안은 도는 것이 없고, 돌아오면 다시 구른다', async () => {
    render(loader());
    decoded('wait-roll');
    for (const away of ['inactive', 'background'] as const) {
      await goTo(away);
      expect(loops()).toEqual([]);
    }
    await goTo('active');
    expect(loops()).toEqual([ROLL]);
  });

  it('끊기면 눈을 감고 별 곁에 멈춰 선다', () => {
    const {rerender} = render(loader());
    decoded('wait-roll');
    decoded('wait-stand');
    rerender(loader({act: 'off'}));
    expect(moveNow()).toBe('stand');
    expect(loops()).toEqual([]);
    // 서 있는 그림의 두 칸 가운데 눈을 감은 칸.
    expect(flat(screen.getByTestId('wait-stand', HIDDEN).props.style).transform).toEqual([{translateX: -STAND.asleep * WAIT_SIZE.hero}, {translateY: 0}]);
  });

  it('동작 줄이기: 구르지도 놀지도 뛰지도 않고 멈춘 첫 칸이 숨만 쉰다', async () => {
    release();
    release = await pinReduceMotion(true);
    const {rerender} = render(loader());
    decoded('wait-roll');
    expect(loops()).toEqual([SIGH.ms]);
    const timing = jest.mocked(Animated.timing);
    timing.mockClear();
    fireEvent(screen.getByTestId('wait', HIDDEN), 'touchStart');
    rerender(loader({act: 'play'}));
    await pass(20_000);
    expect(moveNow()).toBe('roll');
    expect(loops()).toEqual([SIGH.ms]);
    // 물러날 때도 갈 자리로 뛰어들지 않고, 서 있던 그림 그대로 옅어진다.
    decoded('wait-stand');
    rerender(loader({act: 'leave', seat: {x: 0, y: 300}}));
    expect(moveNow()).toBe('roll');
    expect(timing.mock.calls.map(([, config]) => (config as {duration?: number}).duration)).not.toEqual(expect.arrayContaining([HOP.ms]));
    expect(timing.mock.calls.map(([, config]) => (config as {duration?: number}).duration)).not.toEqual(expect.arrayContaining([LEAP.delayMs + LEAP.ms]));
    expect(loops()).toEqual([]);
  });

  it('갈 자리가 있으면 그리로 뛰어들고 내려앉았을 때 한 번 알린다', async () => {
    const onLanded = jest.fn();
    const {rerender} = render(loader({onLanded}));
    decoded('wait-roll');
    rerender(loader({act: 'leave', seat: {x: 25, y: 373}, onLanded}));
    await pass(LEAP.delayMs + LEAP.ms - 40);
    expect(onLanded).not.toHaveBeenCalled();
    await pass(200);
    expect(onLanded).toHaveBeenCalledTimes(1);
  });

  it('띠(58)는 굴리기만 한다: 놀이의 그림을 풀지도, 바꾸려고 뛰지도 않는다', async () => {
    render(loader({act: 'play', size: 'band'}));
    decoded('wait-roll');
    await pass(20_000);
    expect(moveNow()).toBe('roll');
    expect(jest.mocked(Animated.timing).mock.calls.map(([, config]) => (config as {duration?: number}).duration)).not.toContain(SEAM.ms / 2);
    expect(screen.queryByTestId('wait-curious', HIDDEN)).toBeNull();
    expect(flat(screen.getByTestId('wait', HIDDEN).props.style)).toMatchObject({width: 58, height: 58});
  });
});

describe('줄 안의 한 색 얼굴', () => {
  it('도는 동안 시계는 하나이고, 앱이 뒤로 가면 멈춘다', async () => {
    render(<ComettoMini testID="mini" />);
    expect(loops()).toEqual([SWAY.ms]);
    await goTo('background');
    expect(loops()).toEqual([]);
    await goTo('active');
    expect(loops()).toEqual([SWAY.ms]);
  });

  it('진행 중인 것이 없으면 눈을 감고 서 있다', () => {
    render(<ComettoMini still testID="mini" />);
    expect(loops()).toEqual([]);
    expect(screen.getByTestId('mini-still', HIDDEN)).toBeTruthy();
  });

  it('동작 줄이기면 기울지 않고 숨만 쉰다', async () => {
    release();
    release = await pinReduceMotion(true);
    render(<ComettoMini testID="mini" />);
    expect(screen.getByTestId('mini-sigh', HIDDEN)).toBeTruthy();
    expect(loops()).toEqual([SIGH.ms]);
  });
});

describe('서는 자리는 닫힌 목록이다 (ADR-0179 증보)', () => {
  const SRC = path.join(__dirname, '../src');
  const files = readdirSync(SRC, {recursive: true, encoding: 'utf8'}).filter(name => /\.tsx?$/.test(name));
  const users = (name: string) =>
    files.filter(file => !file.startsWith('design/brand/') && new RegExp(`from '[^']*/${name}'`).test(readFileSync(path.join(SRC, file), 'utf8'))).sort();

  it('작은 얼굴 · 큰 로더 · 당기는 로더를 부르는 파일은 이것뿐이다', () => {
    expect(users('ComettoMini')).toEqual([
      'features/connection/ShellConnectionStrip.tsx',
      'features/conversation/ConversationHeader.tsx',
      'features/conversation/ConversationSearchFold.tsx',
    ]);
    expect(users('ComettoLoader')).toEqual(['features/conversation/EntryWait.tsx', 'features/waiting/ComettoWait.tsx']);
    expect(users('ComettoWait')).toEqual(['boot/LaunchLayer.tsx', 'features/conversation/EntryWait.tsx']);
    expect(users('ComettoPull')).toEqual(['design/pullFoot.tsx', 'design/refresh.tsx']);
  });

  it('단추 안의 「하는 중」은 기기의 돌림 표시 그대로다', () => {
    render(<PrimaryButton label="저장" busy busyLabel="저장하는 중" onPress={() => {}} />);
    expect(screen.UNSAFE_getAllByType(ActivityIndicator)).toHaveLength(1);
    expect(screen.UNSAFE_queryAllByType(ComettoMini)).toHaveLength(0);
  });
});

import {WAIT_LEAVE_MS, WAIT_SHOW_MS, WAIT_SLOW_MS} from '@momo/core/features/waiting/ladder';
import {LEAP} from '@momo/core/features/waiting/roller';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react-native';
import React from 'react';
import {Pressable, Text, View} from 'react-native';

import {LaunchLayer} from '../src/boot/LaunchLayer';
import {resetLaunchForTest, useLaunchCovers, useLaunchHold, useLaunching, useLaunchSeat, type Seat} from '../src/boot/launch';
import {LAUNCH_COVER_MS} from '../src/design/motion';
import {EntryWait} from '../src/features/conversation/EntryWait';
import {useFormatMessage} from '../src/i18n/useFormatMessage';
import {installAppClock} from './fixtures/fakeClock';
import {pinReduceMotion} from './fixtures/reduceMotion';
import {decoded, driveInJs, flat, HIDDEN, pass, setOnline} from './fixtures/waitWorld';

// =============================================================================
// 앱을 켜는 기다림 하나 (#8097, `boot/launch` · `boot/LaunchLayer`). 네이티브 화면의 그림과 자리가 같은지는 `launchFrame.test` 가, 실제로 이어지는지는 시뮬레이터
// 녹화가 잰다. 여기는 언제 서고 언제 비켜나는지다.
//
// red proof (이 파일이 지키는 것)
//   - 준비된 뒤에도 앱을 가리거나 손을 막으면 → 「준비된 뒤 앱을 붙들지 않는다」가 붉다
//   - 화면마다 로더를 새로 세우면 → 「이어 붙들면 그림은 하나」가 붉다
//   - 그림이 풀릴 때까지 끝없이 기다리면 → 「0.5초가 지나면」이 붉다
//   - 켠 뒤의 다시 읽기도 켜는 것으로 세면 → 「켠 뒤에」가 붉다
//   - 「동작 줄이기」에서 뛰어들면 → 「동작 줄이기」가 붉다
//   - 알림으로 연 대화가 켜는 기다림을 이어받지 않으면 → 「켜는 코메토가 대화의 글까지」가 붉다
// =============================================================================

interface ScreenProps {
  hold?: boolean;
  framed?: boolean;
  joins?: boolean;
  retry?: (() => void) | null;
  seat?: Seat | null;
  onPress?: () => void;
}
/** 앱의 화면 하나: 기다리는 동안 붙들고, 눌리는 것 하나를 그린다. */
function Page({hold = false, framed = false, joins = false, retry = null, seat = null, onPress}: ScreenProps) {
  const speak = useFormatMessage();
  useLaunchHold(hold, {framed, joins, retry, speak});
  useLaunchSeat(seat);
  return (
    <Pressable onPress={onPress} testID="page">
      <Text>{`${useLaunching() ? '기다림' : '준비됨'} · ${useLaunchCovers() ? '덮임' : '열림'}`}</Text>
    </Pressable>
  );
}
const app = (page: ScreenProps, key = 'a') => <LaunchLayer><View testID="app"><Page key={key} {...page} /></View></LaunchLayer>;

const cometto = () => screen.queryByTestId('launch-cometto', HIDDEN);
const cover = () => screen.queryByTestId('launch-cover', HIDDEN);
const says = () => screen.getByTestId('page');
/** 앱 트리가 보이나. 그림이 풀리기 전에는 투명하다. */
const appSeen = () => {
  let node = screen.getByTestId('app', HIDDEN).parent!;
  while (flat(node.props.style).flex !== 1) node = node.parent!;
  return flat(node.props.style).opacity !== 0;
};
const tick = () => act(async () => {});

let release = () => {};
beforeEach(async () => {
  installAppClock();
  driveInJs();
  release = await pinReduceMotion(false);
});
afterEach(() => {
  cleanup();
  resetLaunchForTest();
  release();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('앱을 켤 때', () => {
  it('첫 장부터 코메토가 서 있고, 그림이 풀리면 그 장에 앱과 함께 드러난다', async () => {
    render(app({hold: true}));
    expect(cometto()).not.toBeNull();
    expect(appSeen()).toBe(false);
    decoded('launch-cometto-roll');
    await tick();
    expect(appSeen()).toBe(true);
    expect(says()).toHaveTextContent('기다림 · 덮임');
  });

  it('그림이 풀리지 않아도 0.5초가 지나면 앱을 보인다', async () => {
    render(app({hold: true}));
    await pass(480);
    expect(appSeen()).toBe(false);
    await pass(40);
    expect(appSeen()).toBe(true);
  });

  it('준비된 뒤 앱을 붙들지 않는다: 그 자리에서 보이고 눌리며, 그림은 그 위에서 0.3초 안에 사라진다', async () => {
    const onPress = jest.fn();
    const {rerender} = render(app({hold: true, framed: true}));
    decoded('launch-cometto-roll');
    await pass(2_000);
    rerender(app({onPress}));
    await tick();
    expect(says()).toHaveTextContent('준비됨 · 열림');
    expect(appSeen()).toBe(true);
    fireEvent.press(says());
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('launch').props.pointerEvents).toBe('box-none');
    expect(cometto()!.props.pointerEvents).toBe('none');
    await pass(WAIT_LEAVE_MS + 30);
    expect(cometto()).toBeNull();
    expect(screen.queryByTestId('launch')).toBeNull();
  });

  it('그림보다 앱이 먼저 준비되면 그림을 기다리지 않는다', async () => {
    const {rerender} = render(app({hold: true}));
    rerender(app({}));
    await tick();
    expect(appSeen()).toBe(true);
    await pass(WAIT_LEAVE_MS + 30);
    expect(screen.queryByTestId('launch')).toBeNull();
  });

  it('틀이 없는 화면(로그인하기 전)도 준비된 그때부터 밝은 바탕이 걷힌다', async () => {
    const {rerender} = render(app({hold: true}));
    decoded('launch-cometto-roll');
    await pass(1_000);
    rerender(app({}));
    await tick();
    expect(says()).toHaveTextContent('준비됨 · 열림');
    await pass(LAUNCH_COVER_MS + 20);
    expect(flat(cover()!.props.style).opacity).toBe(0);
  });

  it('화면이 바뀌며 이어 붙들면 그림은 하나이고, 앱의 틀이 서면 밝은 바탕을 걷는다', async () => {
    const {rerender} = render(app({hold: true}, 'words'));
    decoded('launch-cometto-roll');
    const first = cometto();
    rerender(app({hold: true}, 'session'));
    await tick();
    expect(cometto()).toBe(first);
    expect(says()).toHaveTextContent('기다림 · 덮임');
    rerender(app({hold: true, framed: true, joins: true}, 'home'));
    await tick();
    expect(cometto()).toBe(first);
    expect(says()).toHaveTextContent('기다림 · 열림');
    await pass(300);
    expect(flat(cover()!.props.style).opacity).toBe(0);
  });

  it('코메토 단추의 자리를 알면 0.46초에 그리로 뛰어들고, 내려앉을 때까지 앱은 이미 눌린다', async () => {
    const onPress = jest.fn();
    const seat = {x: 226, y: 810};
    const {rerender} = render(app({hold: true, framed: true, seat}));
    decoded('launch-cometto-roll');
    await pass(1_000);
    rerender(app({seat, onPress}));
    await tick();
    fireEvent.press(says());
    expect(onPress).toHaveBeenCalledTimes(1);
    await pass(LEAP.delayMs + LEAP.ms - 40);
    expect(cometto()).not.toBeNull();
    await pass(120);
    expect(cometto()).toBeNull();
    expect(screen.queryByTestId('launch')).toBeNull();
  });

  it('동작 줄이기: 자리를 알아도 뛰어들지 않고 0.3초 안에 옅어진다', async () => {
    release();
    release = await pinReduceMotion(true);
    const seat = {x: 226, y: 810};
    const {rerender} = render(app({hold: true, framed: true, seat}));
    decoded('launch-cometto-roll');
    await pass(1_000);
    rerender(app({seat}));
    await pass(WAIT_LEAVE_MS + 30);
    expect(screen.queryByTestId('launch')).toBeNull();
  });
});

describe('켜는 동안 하는 말', () => {
  it('오래 걸리면 느리다고 말한다', async () => {
    render(app({hold: true}));
    await pass(WAIT_SLOW_MS + 20);
    expect(screen.getByText('연결이 느려요')).toBeTruthy();
  });

  it('기기가 끊겼으면 말만 하고, 돌아와 스스로 이어지면 다시 연결됐다고 한다', async () => {
    const retry = jest.fn();
    const {rerender} = render(app({hold: true, retry}));
    decoded('launch-cometto-roll');
    await setOnline(false);
    expect(screen.getByText('오프라인이에요')).toBeTruthy();
    // 붙으면 스스로 이어진다. 누를 것이 없다.
    expect(screen.queryByTestId('restore-retry')).toBeNull();
    // 돌아온 순간과 로그인을 다시 잇기 시작하는 순간 사이에 다른 말이 끼지 않는다.
    await setOnline(true);
    expect(screen.queryByText('서버에 닿지 못했어요')).toBeNull();
    rerender(app({hold: true}));
    await tick();
    expect(screen.queryByText('오프라인이에요')).toBeNull();
    expect(screen.getByText('다시 연결됐어요')).toBeTruthy();
  });

  it('기기는 돌아왔는데 서버가 여전히 답하지 않으면 그 말로 바꾼다', async () => {
    render(app({hold: true, retry: jest.fn()}));
    decoded('launch-cometto-roll');
    await setOnline(false);
    await setOnline(true);
    await pass(1_100);
    expect(screen.getByText('서버에 닿지 못했어요')).toBeTruthy();
    expect(screen.getByTestId('restore-retry')).toBeTruthy();
  });

  it('붙어 있는데 서버가 답하지 않으면 그렇게 말하고 다시 시도를 건넨다. 다시 시도한 것을 다시 연결됐다고 하지 않는다', async () => {
    const retry = jest.fn();
    const {rerender} = render(app({hold: true, retry}));
    decoded('launch-cometto-roll');
    await pass(100);
    expect(screen.getByText('서버에 닿지 못했어요')).toBeTruthy();
    fireEvent.press(screen.getByTestId('restore-retry'));
    expect(retry).toHaveBeenCalledTimes(1);
    rerender(app({hold: true}));
    await pass(100);
    expect(screen.queryByText('서버에 닿지 못했어요')).toBeNull();
    expect(screen.queryByText('다시 연결됐어요')).toBeNull();
  });
});

describe('알림을 눌러 대화로 바로 켰을 때', () => {
  const chat = (waiting: boolean, home = false) => (
    <LaunchLayer>
      <Page key="home" hold={home} framed joins />
      <EntryWait waiting={waiting} />
    </LaunchLayer>
  );

  it('켜는 코메토가 대화의 글까지 이어 기다린다: 그림이 둘이 되거나 처음부터 다시 서지 않는다', async () => {
    const {rerender} = render(chat(true, true));
    decoded('launch-cometto-roll');
    const first = cometto();
    await pass(800);
    // 홈의 목록이 먼저 왔다. 대화의 글은 아직이다.
    rerender(chat(true));
    await pass(800);
    expect(cometto()).toBe(first);
    expect(screen.queryByTestId('timeline-cometto', HIDDEN)).toBeNull();
    rerender(chat(false));
    await pass(WAIT_LEAVE_MS + 30);
    expect(cometto()).toBeNull();
    expect(screen.queryByTestId('timeline-cometto', HIDDEN)).toBeNull();
    // 그 뒤에 여는 대화는 제 코메토가 기다린다.
    rerender(chat(true));
    await pass(WAIT_SHOW_MS + 30);
    expect(cometto()).toBeNull();
    expect(screen.getAllByTestId('timeline-cometto', HIDDEN)).toHaveLength(1);
  });
});

describe('켠 뒤에', () => {
  async function opened() {
    const view = render(app({hold: true}));
    decoded('launch-cometto-roll');
    view.rerender(app({}));
    await pass(1_000);
    expect(screen.queryByTestId('launch')).toBeNull();
    return view;
  }

  it('홈이 목록을 다시 읽는 것은 켜는 것이 아니다', async () => {
    const {rerender} = await opened();
    rerender(app({hold: true, framed: true, joins: true}));
    await pass(2_000);
    expect(screen.queryByTestId('launch')).toBeNull();
  });

  it('로그인을 다시 되살리는 기다림은 새 기다림이다: 바탕을 덮지 않고 0.3초 뒤에 선다', async () => {
    const {rerender} = await opened();
    rerender(app({hold: true}));
    await pass(WAIT_SHOW_MS - 40);
    expect(cometto()).toBeNull();
    await pass(60);
    expect(cometto()).not.toBeNull();
    expect(cover()).toBeNull();
    expect(says()).toHaveTextContent('기다림 · 열림');
  });
});

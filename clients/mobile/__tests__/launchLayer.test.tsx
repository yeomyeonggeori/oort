import {WAIT_LEAVE_MS, WAIT_SHOW_MS, WAIT_SLOW_MS} from '@momo/core/features/waiting/ladder';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react-native';
import React from 'react';
import {Pressable, Text, View} from 'react-native';

import {LaunchLayer} from '../src/boot/LaunchLayer';
import {resetLaunchForTest, useLaunchDark, useLaunchHold, useLaunching, useLaunchSeat, type Seat} from '../src/boot/launch';
import {EntryWait} from '../src/features/conversation/EntryWait';
import {useFormatMessage} from '../src/i18n/useFormatMessage';
import {installAppClock} from './fixtures/fakeClock';
import {resetSky, sky, told, turn} from './fixtures/launchSky';
import {pinReduceMotion} from './fixtures/reduceMotion';
import {decoded, driveInJs, HIDDEN, pass, setOnline} from './fixtures/waitWorld';

jest.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: (name: string) => (name === 'MomoLaunchNative' ? require('./fixtures/launchSky').skyNative : null),
  requireNativeViewManager: () => require('react-native').View,
}));

// =============================================================================
// 앱을 켜는 기다림 하나 (#8097, `boot/launch` · `boot/LaunchLayer`). 하늘과 혜성은 네이티브가 그리므로 여기는 무엇을 언제 건네는지다. 그림은
// `modules/momo-launch-native/sim-check` 가 시안의 값과 견주고, 실제로 이어지는지는 시뮬레이터 녹화가 잰다.
//
// red proof (이 파일이 지키는 것)
//   - 화면이 바뀌는 사이를 준비된 것으로 치면 → 「이어 붙들면」이 붉다
//   - 앉을 자리를 건네지 않으면 → 「앉을 자리」가 붉다
//   - 하늘이 없는 빌드에서 앱을 가리면 → 「하늘이 없는 빌드」가 붉다
//   - 켠 뒤의 다시 읽기도 켜는 것으로 세면 → 「켠 뒤에」가 붉다
//   - 알림으로 연 대화가 켜는 기다림을 이어받지 않으면 → 「대화의 글까지」가 붉다
// =============================================================================

interface ScreenProps {
  hold?: boolean;
  joins?: boolean;
  retry?: (() => void) | null;
  seat?: Seat | null;
  onPress?: () => void;
}
/** 앱의 화면 하나: 기다리는 동안 붙들고, 눌리는 것 하나를 그린다. */
function Page({hold = false, joins = false, retry = null, seat = null, onPress}: ScreenProps) {
  const speak = useFormatMessage();
  useLaunchHold(hold, {joins, retry, speak});
  useLaunchSeat(seat);
  return (
    <Pressable onPress={onPress} testID="page">
      <Text>{`${useLaunching() ? '기다림' : '준비됨'} · ${useLaunchDark() ? '하늘' : '앱'}`}</Text>
    </Pressable>
  );
}
const app = (page: ScreenProps, key = 'a') => <LaunchLayer><View testID="app"><Page key={key} {...page} /></View></LaunchLayer>;

const SEAT = {x: 201, y: 817};
const cometto = () => screen.queryByTestId('launch-cometto', HIDDEN);
const says = () => screen.getByTestId('page');
const tick = () => act(async () => {});
const words = () => told('say').at(-1) as {title: string; detail?: string; action?: string} | null | undefined;

let release = () => {};
beforeEach(async () => {
  installAppClock();
  driveInJs();
  resetSky();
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
  it('준비되면 그 장에 앉을 자리와 함께 한 번 연다. 자바스크립트는 아무것도 덮지 않는다', async () => {
    const {rerender} = render(app({hold: true, seat: SEAT}));
    await pass(300);
    expect(says()).toHaveTextContent('기다림 · 하늘');
    expect(told('open')).toEqual([]);
    rerender(app({seat: SEAT}));
    await tick();
    expect(told('open')).toEqual([SEAT]);
    expect(says()).toHaveTextContent('준비됨 · 하늘');
    expect(cometto()).toBeNull();
    await pass(3_000);
    expect(told('open')).toHaveLength(1);
  });

  it('앉을 자리가 없으면 없다고 건넨다', async () => {
    const {rerender} = render(app({hold: true}));
    rerender(app({}));
    await tick();
    expect(told('open')).toEqual([null]);
  });

  it('화면이 바뀌며 이어 붙들면 기다림은 하나다: 사이에 열지 않는다', async () => {
    const {rerender} = render(app({hold: true}, 'words'));
    rerender(app({hold: true}, 'session'));
    await tick();
    rerender(app({hold: true, joins: true}, 'home'));
    await tick();
    expect(told('open')).toEqual([]);
    rerender(app({}, 'home'));
    await tick();
    expect(told('open')).toEqual([null]);
  });

  it('상태 막대는 하늘이 그 자리에서 걷힐 때 앱의 것이 되고, 다 걷히면 끝난다', async () => {
    const {rerender} = render(app({hold: true}));
    rerender(app({}));
    await tick();
    await turn('ink');
    expect(says()).toHaveTextContent('준비됨 · 앱');
    await turn('end');
    expect(says()).toHaveTextContent('준비됨 · 앱');
  });

  it('상태 막대의 글자색과 앉을 때 울려도 되는지를 미리 건넨다: 그 순간에 묻지 않는다', async () => {
    render(app({hold: true, seat: SEAT}));
    await tick();
    expect(told('prepare')).toEqual([[true, true]]);
  });

  it('묶음만 다시 읽어 하늘이 이미 걷혀 있으면 기다리는 하늘을 두지 않는다', async () => {
    sky.up = false;
    render(app({hold: true}));
    expect(says()).toHaveTextContent('기다림 · 앱');
  });
});

describe('켜는 동안 하는 말', () => {
  it('오래 걸리면 느리다고 말한다', async () => {
    render(app({hold: true}));
    await pass(WAIT_SLOW_MS - 60);
    expect(words()).toBeNull();
    await pass(80);
    expect(words()).toMatchObject({title: '연결이 느려요'});
    expect(told('rest')).toEqual([false]);
  });

  it('기기가 끊겼으면 멈추고 말하며, 돌아와 스스로 이어지면 다시 연결됐다고 한다', async () => {
    const retry = jest.fn();
    const {rerender} = render(app({hold: true, retry}));
    await setOnline(false);
    expect(words()).toMatchObject({title: '오프라인이에요'});
    expect(told('rest').at(-1)).toBe(true);
    // 붙으면 스스로 이어진다. 누를 것이 없다.
    expect(words()!.action).toBeUndefined();
    // 돌아온 순간과 로그인을 다시 잇기 시작하는 순간 사이에 다른 말이 끼지 않는다.
    await setOnline(true);
    expect(words()!.title).not.toBe('서버에 닿지 못했어요');
    rerender(app({hold: true}));
    await tick();
    expect(words()).toMatchObject({title: '다시 연결됐어요'});
    expect(told('rest').at(-1)).toBe(false);
  });

  it('기기는 돌아왔는데 서버가 여전히 답하지 않으면 그 말로 바꾼다', async () => {
    render(app({hold: true, retry: jest.fn()}));
    await setOnline(false);
    await setOnline(true);
    await pass(1_100);
    expect(words()).toMatchObject({title: '서버에 닿지 못했어요', action: '다시 시도'});
  });

  it('붙어 있는데 서버가 답하지 않으면 다시 시도를 건네고, 하늘의 단추를 누르면 다시 시도한다', async () => {
    const retry = jest.fn();
    const {rerender} = render(app({hold: true, retry}));
    await pass(100);
    expect(words()).toMatchObject({title: '서버에 닿지 못했어요', action: '다시 시도'});
    await turn('retry');
    expect(retry).toHaveBeenCalledTimes(1);
    rerender(app({hold: true}));
    await pass(100);
    expect(words()).toBeNull();
  });
});

describe('알림을 눌러 대화로 바로 켰을 때', () => {
  const chat = (waiting: boolean, home = false) => (
    <LaunchLayer>
      <Page key="home" hold={home} joins />
      <EntryWait waiting={waiting} />
    </LaunchLayer>
  );

  it('하늘이 대화의 글까지 이어 기다리고, 대화는 제 코메토를 세우지 않는다', async () => {
    const {rerender} = render(chat(true, true));
    await pass(800);
    // 홈의 목록이 먼저 왔다. 대화의 글은 아직이다.
    rerender(chat(true));
    await pass(800);
    expect(told('open')).toEqual([]);
    expect(screen.queryByTestId('timeline-cometto', HIDDEN)).toBeNull();
    rerender(chat(false));
    await tick();
    expect(told('open')).toEqual([null]);
    await turn('end');
    await pass(WAIT_LEAVE_MS + 30);
    expect(screen.queryByTestId('timeline-cometto', HIDDEN)).toBeNull();
    // 그 뒤에 여는 대화는 제 코메토가 기다린다.
    rerender(chat(true));
    await pass(WAIT_SHOW_MS + 30);
    expect(screen.getAllByTestId('timeline-cometto', HIDDEN)).toHaveLength(1);
  });
});

describe('켠 뒤에', () => {
  async function opened() {
    const view = render(app({hold: true}));
    view.rerender(app({}));
    await tick();
    await turn('end');
    return view;
  }

  it('홈이 목록을 다시 읽는 것은 켜는 것이 아니다', async () => {
    const {rerender} = await opened();
    rerender(app({hold: true, joins: true}));
    await pass(2_000);
    expect(says()).toHaveTextContent('준비됨 · 앱');
    expect(cometto()).toBeNull();
  });

  it('로그인을 다시 되살리는 기다림은 새 기다림이다: 하늘 없이 0.3초 뒤에 코메토가 서고, 0.3초 안에 물러난다', async () => {
    const {rerender} = await opened();
    rerender(app({hold: true}));
    await pass(WAIT_SHOW_MS - 40);
    expect(cometto()).toBeNull();
    await pass(60);
    expect(cometto()).not.toBeNull();
    expect(says()).toHaveTextContent('기다림 · 앱');
    rerender(app({}));
    await pass(WAIT_LEAVE_MS + 30);
    expect(screen.queryByTestId('launch')).toBeNull();
    expect(told('open')).toHaveLength(1);
  });
});

describe('하늘이 없는 빌드', () => {
  beforeEach(() => {
    sky.up = false;
  });

  it('앱이 첫 장부터 보이고 눌린다. 하늘에는 아무 말도 하지 않는다', async () => {
    const onPress = jest.fn();
    render(app({hold: true, onPress}));
    expect(says()).toHaveTextContent('기다림 · 앱');
    fireEvent.press(says());
    expect(onPress).toHaveBeenCalledTimes(1);
    await pass(WAIT_SHOW_MS + 30);
    expect(cometto()).not.toBeNull();
    expect(screen.getByTestId('launch').props.pointerEvents).toBe('box-none');
    expect(sky.calls).toEqual([]);
  });

  it('서버가 답하지 않으면 다시 시도가 앱 위에 선다', async () => {
    const retry = jest.fn();
    render(app({hold: true, retry}));
    await pass(WAIT_SHOW_MS + 30);
    decoded('launch-cometto-roll');
    expect(screen.getByText('서버에 닿지 못했어요')).toBeTruthy();
    fireEvent.press(screen.getByTestId('restore-retry'));
    expect(retry).toHaveBeenCalledTimes(1);
  });
});

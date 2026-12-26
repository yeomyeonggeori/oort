import {act, fireEvent, screen} from '@testing-library/react-native';
import NetInfo from '@react-native-community/netinfo';
import {Animated, AppState, StyleSheet, type AppStateStatus} from 'react-native';

// 기다리는 코메토를 재는 시험들이 함께 쓰는 것 (#8097): 도는 애니메이션 세기 · 앱의 앞뒤 · 기기의 연결 · 그림이 풀린 신호.

export const HIDDEN = {includeHiddenElements: true} as const;
export const flat = (style: unknown): Record<string, unknown> => (StyleSheet.flatten(style as never) ?? {}) as Record<string, unknown>;

/** 앱 시계를 보낸다. */
export const pass = async (ms: number) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));

/** 애니메이션을 자바스크립트로 돌린다. 시험의 네이티브 드라이버는 시키는 즉시 끝났다고 답해서, 걸리는 시간도 끝난 모습도 보이지 않는다. */
export function driveInJs(made: (animation: object, ms: number) => void = () => {}): void {
  const timing = Animated.timing;
  jest.spyOn(Animated, 'timing').mockImplementation((value, config) => {
    const animation = timing(value, {...config, useNativeDriver: false});
    made(animation, (config as {duration?: number}).duration ?? 0);
    return animation;
  });
}

/** 되풀이하는 애니메이션을 센다. 돌려주는 함수는 지금 도는 것들의 한 바퀴 길이(ms)다. */
export function spyLoops(): () => number[] {
  const loops: Array<{ms: number; on: boolean}> = [];
  const spans = new WeakMap<object, number>();
  driveInJs((animation, ms) => spans.set(animation, ms));
  jest.spyOn(Animated, 'loop').mockImplementation(animation => {
    const loop = {ms: spans.get(animation) ?? 0, on: false};
    loops.push(loop);
    return {start: () => void (loop.on = true), stop: () => void (loop.on = false), reset: () => {}} as never;
  });
  return () => loops.filter(each => each.on).map(each => each.ms);
}

const appState = AppState as unknown as {currentState: AppStateStatus; addEventListener: jest.Mock};
const heard = new Set<(state: AppStateStatus) => void>();
/** 앱이 앞에 있다. 시험마다 새로 건다. */
export function installAppState(): void {
  heard.clear();
  appState.currentState = 'active';
  appState.addEventListener.mockImplementation((_type: string, listener: (state: AppStateStatus) => void) => {
    heard.add(listener);
    return {remove: () => heard.delete(listener)};
  });
}
export async function goTo(state: AppStateStatus): Promise<void> {
  appState.currentState = state;
  await act(async () => {
    for (const listener of [...heard]) listener(state);
  });
}

/** 기기의 연결. */
export async function setOnline(online: boolean): Promise<void> {
  await act(async () => {
    (NetInfo as unknown as {__emit: (state: unknown) => void}).__emit({type: online ? 'wifi' : 'none', isConnected: online, isInternetReachable: online});
  });
}

/** 그림이 다 풀렸다. 시험에는 그림을 푸는 네이티브가 없어서 대신 알린다. */
export const decoded = (testID: string) => fireEvent(screen.getByTestId(testID, HIDDEN), 'load');

import {requireOptionalNativeModule} from 'expo-modules-core';

import {darkPalette} from '../design/tokens';

// =============================================================================
// 켤 때의 밤하늘과 혜성 (#8097). 그림도 움직임도 네이티브가 그린다(`modules/momo-launch-native`): 창이 선 직후부터 맨 위에 서 있어서, 앱이 켜지며 자바스크립트가
// 가장 바쁜 때에도 끊기지 않는다. 여기는 말을 건네는 자리다: 준비됐다 · 멈췄다 · 이 말을 해라. 이 층이 없는 옛 빌드와 시험에서는 모두 아무 일도 하지 않는다.
// =============================================================================

/** 하늘이 갈라지는 동안 네이티브가 찾아 움직이는 뷰의 `nativeID`. `LaunchStage.swift` 와 같은 이름이다. */
export const LAUNCH_VIEW = {
  /** 하단 줄 전체 · 코메토 칸 · 그 안의 얼굴. */
  bar: 'launch-bar',
  button: 'launch-button',
  face: 'launch-face',
  /** 홈의 목록. 담은 줄이 차례로 자리를 잡는다. */
  rows: 'launch-rows',
} as const;

/** ink 상태 막대가 앱의 것이 됐다 · end 다 걷혔다 · retry 「다시 시도」를 눌렀다. */
export type SkyTurn = 'ink' | 'end' | 'retry';

export interface SkyWords {
  readonly title: string;
  readonly detail?: string;
  /** 단추의 낱말. */
  readonly action?: string;
}

interface SkyNative {
  standing(): boolean;
  open(seat: {x: number; y: number} | null): void;
  prepare(dark: boolean, taps: boolean): void;
  rest(on: boolean): void;
  say(words: (SkyWords & {fill: string; ink: string}) | null): void;
  dismiss(): void;
  addListener(event: 'turn', listener: (turn: {what: SkyTurn}) => void): {remove: () => void};
}

const native = requireOptionalNativeModule<SkyNative>('MomoLaunchNative');

export const launchSky = {
  /** 지금 하늘이 앱을 덮고 있다. */
  standing: (): boolean => native?.standing() ?? false,
  open: (seat: {readonly x: number; readonly y: number} | null): void => native?.open(seat === null ? null : {x: seat.x, y: seat.y}),
  /** 하늘이 걷힌 뒤 상태 막대의 글자가 어두운가 · 앉는 순간 울려도 되나. 네이티브가 제때 한다: 바로 그때 자바스크립트가 가장 바쁘다. */
  prepare: (dark: boolean, taps: boolean): void => native?.prepare(dark, taps),
  rest: (on: boolean): void => native?.rest(on),
  // 밤하늘 위라서 고른 테마가 무엇이든 어두운 쪽의 단추다.
  say: (words: SkyWords | null): void => native?.say(words && {...words, fill: darkPalette.primary, ink: darkPalette.onPrimary}),
  dismiss: (): void => native?.dismiss(),
  listen(heard: (turn: SkyTurn) => void): () => void {
    const subscription = native?.addListener('turn', ({what}) => heard(what));
    return () => subscription?.remove();
  },
};

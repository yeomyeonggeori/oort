import {useLayoutEffect, useSyncExternalStore} from 'react';

import {waitNow} from '../features/waiting/useWait';
import type {useFormatMessage} from '../i18n/useFormatMessage';
import {launchSky} from './launchSky';

// =============================================================================
// 앱을 켜는 기다림 하나 (#8097).
//
// 켜는 동안 화면은 네 번 바뀐다: 말을 준비하는 화면 → 저장된 로그인을 읽는 화면 → 로그인을 되살리는 화면 → 목록을 기다리는 홈. 저마다 로더를 세우면 네 번
// 다시 나타난다. 그래서 켤 때의 하늘은 네이티브의 층 하나(`launchSky`)가 처음부터 덮고 있고, 네 화면은 「아직 기다린다」만 말한다(`useLaunchHold`). 아무도
// 붙들지 않으면 준비된 것이다: 그 순간 하늘에 「열어도 돼요」와 코메토가 앉을 자리(`useLaunchSeat`)를 건넨다. **앱은 기다리지 않는다**: 준비된 화면은 하늘 밑에
// 이미 다 서 있고, 하늘이 갈라진 자리부터 보이고 눌린다.
// =============================================================================

/** 창 좌표. */
export interface Seat {
  readonly x: number;
  readonly y: number;
}

interface Holder {
  /** 서버가 답하지 않아 멈췄다. 사람이 다시 시도한다. */
  readonly retry: (() => void) | null;
  /** 층은 언어를 고르는 자리의 바깥에 있다. 할 말은 붙드는 화면의 언어로 한다. */
  readonly speak: ReturnType<typeof useFormatMessage> | null;
}

export interface Launch extends Holder {
  readonly id: number;
  readonly since: number;
  readonly done: boolean;
  /** 네이티브의 하늘이 이 기다림을 그린다. 앱을 켜는 기다림뿐이고, 그 뒤의 것은 자바스크립트의 코메토가 기다린다. */
  readonly sky: boolean;
  /** 상태 막대가 아직 하늘 위에 있다. */
  readonly dark: boolean;
}

let now: Launch | null = null;
let turns = 0;
let seat: Seat | null = null;
const holders: Holder[] = [];
const listeners = new Set<() => void>();

const put = (next: Launch | null) => {
  now = next;
  listeners.forEach(listener => listener());
};
const open = (sky: boolean): Launch => ({retry: null, speak: null, id: turns++, since: waitNow(), done: false, sky, dark: sky});

/** 층이 처음 설 때 한 번. 앱을 켜는 기다림은 아무도 붙들기 전에 이미 시작돼 있다: 하늘이 먼저 서 있다. */
export function beginLaunch(): void {
  if (turns === 0) now = open(launchSky.standing());
}

function hold(holder: Holder, joins: boolean): (() => void) | undefined {
  if (now === null || now.done) {
    if (joins) return undefined;
    // 하늘이 아직 걷히는 중에 새로 기다리게 되면 하늘은 하던 대로 걷히고, 이 기다림은 그 뒤의 것이다.
    now = open(false);
  }
  holders.push(holder);
  put({...now, ...holder});
  return () => {
    holders.splice(holders.indexOf(holder), 1);
    // 놓은 자리에서 곧바로 다른 화면이 이어 붙들면(같은 그리기 안) 그림도 시계도 끊기지 않는다.
    queueMicrotask(() => {
      if (holders.length > 0 || now === null || now.done) return;
      if (now.sky) launchSky.open(seat);
      put({...now, done: true});
    });
  };
}

/**
 * 기다리는 동안 붙든다. `joins` 는 이미 켜는 중일 때만 함께한다: 켠 뒤에 홈이 목록을 다시 읽는 것은 켜는 것이 아니다.
 *
 * 내용이 서는 바로 그 장에 놓는다(`useLayoutEffect`). 그린 뒤로 미루면 켜는 때는 할 일이 밀려 있어, 하늘이 선 내용을 0.15초 더 가린 뒤에야 갈라지기 시작한다.
 */
export function useLaunchHold(on: boolean, {retry = null, speak = null, joins = false}: Partial<Holder> & {joins?: boolean} = {}): void {
  useLayoutEffect(() => (on ? hold({retry, speak}, joins) : undefined), [on, retry, speak, joins]);
}

/** 하단 줄의 코메토 단추가 선 자리. 단추가 코메토가 아니거나 덮였으면 `null` 이고, 그때 혜성은 앉지 않고 지나간다. */
export function useLaunchSeat(at: Seat | null): void {
  const x = at?.x;
  const y = at?.y;
  useLayoutEffect(() => {
    seat = x === undefined || y === undefined ? null : {x, y};
    return () => {
      seat = null;
    };
  }, [x, y]);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const useLaunch = (): Launch | null => useSyncExternalStore(subscribe, () => now);
/** 켜는 그림이 아직 기다리고 있다. 그 밑의 화면은 제 로더를 세우지 않는다. */
export const useLaunching = (): boolean => useSyncExternalStore(subscribe, () => now !== null && !now.done);
/** 상태 막대가 밤하늘 위에 있다. 고른 테마가 밝아도 글자는 밝아야 읽힌다. */
export const useLaunchDark = (): boolean => useSyncExternalStore(subscribe, () => now !== null && now.dark);

/** 상태 막대의 자리에서 하늘이 걷혔다. */
export const lightLaunch = (): void => {
  if (now !== null && now.dark) put({...now, dark: false});
};
/** 다 물러났다. */
export const endLaunch = (): void => put(null);

/** 시험 이음새: 앱을 새로 켠 것처럼. */
export function resetLaunchForTest(): void {
  turns = 0;
  seat = null;
  holders.length = 0;
  put(null);
}

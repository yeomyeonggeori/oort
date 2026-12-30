import {LAND_TRACK, LEAP} from '@momo/core/features/waiting/roller';
import {useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore} from 'react';
import {Animated, Easing} from 'react-native';

import {along} from '../design/brand/clock';
import {waitNow} from '../features/waiting/useWait';
import type {useFormatMessage} from '../i18n/useFormatMessage';

// =============================================================================
// 앱을 켜는 기다림 하나 (#8097).
//
// 켜는 동안 화면은 네 번 바뀐다: 말을 준비하는 화면 → 저장된 로그인을 읽는 화면 → 로그인을 되살리는 화면 → 목록을 기다리는 홈. 저마다 로더를 세우면 코메토가 네 번
// 다시 나타난다. 그래서 그림은 앱 바깥의 층 하나(`LaunchLayer`)가 그리고, 네 화면은 「아직 기다린다」만 말한다(`useLaunchHold`). 아무도 붙들지 않으면 준비된
// 것이다: **붙드는 것은 그림뿐이고 앱은 기다리지 않는다** — 준비된 화면은 그 자리에서 이미 보이고 눌린다. 홈의 목록만 그림이 물러난 뒤에 선다
// (`useLaunchLeaving`, #8126): 큰 코메토가 글 위에 겹쳐 보이는 것보다 0.5초쯤 늦게 서는 것이 낫다.
// =============================================================================

/** 창 좌표. */
export interface Seat {
  readonly x: number;
  readonly y: number;
}

interface Holder {
  /** 앱의 틀(머리 · 하단 줄)이 이미 그 밑에 서 있다. 밝은 바탕을 걷고 틀 위에서 기다린다. */
  readonly framed: boolean;
  /** 서버가 답하지 않아 멈췄다. 사람이 다시 시도한다. */
  readonly retry: (() => void) | null;
  /** 층은 언어를 고르는 자리의 바깥에 있다. 할 말은 붙드는 화면의 언어로 한다. */
  readonly speak: ReturnType<typeof useFormatMessage> | null;
}

export interface Launch extends Holder {
  /** 0은 앱을 켜는 기다림이다: 네이티브 화면의 그림을 이어받는다. */
  readonly id: number;
  readonly since: number;
  readonly done: boolean;
  /** 물러날 때 뛰어들 자리. 준비된 순간의 값이다. */
  readonly seat: Seat | null;
}

let now: Launch | null = null;
let turns = 0;
let seat: Seat | null = null;
const holders: Holder[] = [];
const listeners = new Set<() => void>();
const landings = new Set<() => void>();

const put = (next: Launch | null) => {
  now = next;
  listeners.forEach(listener => listener());
};
const open = (): Launch => ({framed: false, retry: null, speak: null, id: turns++, since: waitNow(), done: false, seat: null});

/** 층이 처음 설 때 한 번. 앱을 켜는 기다림은 아무도 붙들기 전에 이미 시작돼 있다: 네이티브 화면이 그 첫 그림이다. */
export function beginLaunch(): void {
  if (turns === 0) now = open();
}

function hold(holder: Holder, joins: boolean): (() => void) | undefined {
  if (now === null || now.done) {
    if (joins) return undefined;
    now = open();
  }
  holders.push(holder);
  put({...now, ...holder});
  return () => {
    holders.splice(holders.indexOf(holder), 1);
    // 놓은 자리에서 곧바로 다른 화면이 이어 붙들면(같은 그리기 안) 그림도 시계도 끊기지 않는다.
    queueMicrotask(() => {
      if (holders.length === 0 && now !== null && !now.done) put({...now, done: true, seat});
    });
  };
}

/**
 * 기다리는 동안 붙든다. `joins` 는 이미 켜는 중일 때만 함께한다: 켠 뒤에 홈이 목록을 다시 읽는 것은 켜는 것이 아니다.
 *
 * 내용이 서는 바로 그 장에 놓는다(`useLayoutEffect`). 그린 뒤로 미루면 켜는 때는 할 일이 밀려 있어, 코메토가 선 내용을 0.15초 더 가린 뒤에야 비켜나기 시작한다.
 */
export function useLaunchHold(on: boolean, {framed = false, retry = null, speak = null, joins = false}: Partial<Holder> & {joins?: boolean} = {}): void {
  useLayoutEffect(() => (on ? hold({framed, retry, speak}, joins) : undefined), [on, framed, retry, speak, joins]);
}

/** 하단 줄의 코메토 단추가 선 자리. 단추가 코메토가 아니거나 덮였으면 `null` 이고, 그때는 뛰어들지 않고 옅어진다. */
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
/** 물러나는 그림이 이보다 오래 남아 있어도 목록을 더 가리지 않는다. 옅어지는 데 0.3초, 단추로 뛰어드는 데 0.46초다. */
export const LAUNCH_LEAVE_LIMIT_MS = 800;
/** 준비는 끝났고 그림이 아직 물러나는 중이다. */
export function useLaunchLeaving(): boolean {
  const leaving = useSyncExternalStore(subscribe, () => now !== null && now.done);
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!leaving) return undefined;
    const timer = setTimeout(() => setLate(true), LAUNCH_LEAVE_LIMIT_MS);
    return () => {
      clearTimeout(timer);
      setLate(false);
    };
  }, [leaving]);
  return leaving && !late;
}
/** 밝은 바탕이 화면을 덮고 있다. 고른 테마가 어두워도 상태바 글자는 어두워야 읽힌다. */
export const covers = ({id, done, framed}: Launch): boolean => id === 0 && !done && !framed;
export const useLaunchCovers = (): boolean => useSyncExternalStore(subscribe, () => now !== null && covers(now));

/** 시험 이음새: 앱을 새로 켠 것처럼. */
export function resetLaunchForTest(): void {
  turns = 0;
  seat = null;
  holders.length = 0;
  put(null);
}

/** 다 물러났다. */
export const endLaunch = (): void => put(null);
/** 뛰어든 자리에 내려앉았다. */
export const landLaunch = (): void => landings.forEach(land => land());

/** 코메토가 뛰어들면 단추의 얼굴이 한 번 부풀었다 돌아온다. */
export function useLaunchLanding(): Animated.AnimatedInterpolation<number> {
  const clock = useMemo(() => new Animated.Value(0), []);
  useEffect(() => {
    const land = () => {
      clock.setValue(0);
      Animated.timing(clock, {toValue: 1, duration: LEAP.landMs, easing: Easing.linear, isInteraction: false, useNativeDriver: true}).start();
    };
    landings.add(land);
    return () => {
      landings.delete(land);
    };
  }, [clock]);
  return useMemo(() => along(clock, LAND_TRACK), [clock]);
}

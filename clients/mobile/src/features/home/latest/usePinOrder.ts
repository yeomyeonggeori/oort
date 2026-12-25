import {useEffect, useRef, useState, type RefObject} from 'react';
import {AccessibilityInfo, Animated, AppState, type View} from 'react-native';

import {EASE_OUT, PIN_SLIDE_MS} from '../../../design/motion';
import {useFormatMessage} from '../../../i18n/useFormatMessage';
import {haptics} from '../../../lib/haptics';
import {useReduceMotionRef} from '../../../lib/useReduceMotion';
import {PRESS_MENU} from '../../conversation/pressMenuLayout';
import type {PressDragSink} from '../../conversation/useLongPress';

// =============================================================================
// 고정한 줄의 차례 바꾸기 (#8126, 확정 시안 phone-home-3): 꾹 누른 채 위아래로 끈다. 화면 읽기에서는 한 칸씩 옮기는 동작이다.
//
// - 떠서 따라오는 것은 목록 밖의 사본이고, 손이 닿은 줄은 제자리에서 보이지 않을 뿐이다. 그 줄이 움직이거나 다시 서면 손가락을 놓친다.
// - 끈 만큼은 손가락이 **처음 닿은 자리**에서 잰다. 끌기가 선 자리에서 재면 빨리 끌 때 그 앞의 만큼을 잃어, 줄이 손보다 뒤처지고 한 칸 덜 간다.
// - **목록의 차례는 놓을 때까지 그대로다.** 다른 줄은 자리만 비켜 보이고, 놓은 줄이 앉은 뒤 한 번의 그림에서 새 차례로 갈아 선다.
// - 전화가 오거나 앱이 뒤로 가거나 홈을 떠나거나 고정이 바뀌면 원래 자리로 돌아온다. 이미 놓은 뒤면 놓은 자리가 답이다.
// =============================================================================

/** 끝에 닿으면 목록이 구르는 빠르기(1ms 에 pt — 시안의 한 프레임 7) · 위쪽 끝의 폭. 아래쪽 끝은 탭바에 가리는 만큼이다. */
const ROLL = {speed: 0.42, top: 40, longestFrame: 32} as const;

/** 끈 만큼의 자리. 옆 줄 높이의 절반을 넘어야 그 자리로 간다. */
export function slotAt(from: number, count: number, moved: number, height: number): number {
  return Math.max(0, Math.min(count - 1, from + Math.round(moved / height)));
}

/** `from` 의 줄이 `to` 로 가는 동안 `at` 의 줄이 비키는 칸: 위로 하나(-1) · 아래로 하나(1) · 그대로(0). */
export function giveWay(at: number, from: number, to: number): -1 | 0 | 1 {
  if (at > from && at <= to) return -1;
  return at < from && at >= to ? 1 : 0;
}

export interface PinMover extends PressDragSink {
  /** 꾹 누르기가 섰다. `y` 는 그 줄의, `finger` 는 손가락이 처음 닿은 자리의 창 좌표다. */
  grab: (id: string, y: number, finger: number) => void;
  /** 한 칸 옮긴다(화면 읽기의 동작). */
  step: (id: string, by: -1 | 1) => void;
}

/** 떠서 손을 따라오는 줄. */
export interface CarriedPin {
  id: string;
  /** 칸 안에서 떠오른 자리. */
  top: number;
  lift: Animated.Value;
  /** 고정한 줄마다 비켜 선 만큼. */
  shifts: readonly Animated.Value[];
}

interface Held {
  id: string;
  order: string;
  rowY: number;
  /** 칸의 위아래 끝(창 좌표). */
  from: number;
  to: number;
  /** 손가락이 처음 닿은 자리. */
  finger: number;
}

interface Ride extends CarriedPin {
  ids: readonly string[];
  order: string;
  edges: {top: number; bottom: number};
  from: number;
  to: number;
  /** 손가락: 처음 닿은 자리와 지금. */
  base: number;
  y: number;
  /** 굴린 자리: 끌기가 선 때와 지금. */
  start: number;
  scroll: number;
  frame: number | null;
  frameAt: number | null;
  /** 손을 뗐다. */
  landing: boolean;
}

export interface PinOrderOptions {
  /** 고정한 줄, 보이는 차례대로. */
  ids: readonly string[];
  rowHeight: number;
  /** 탭바가 덮는 만큼. */
  clearance: number;
  /** 지금 보는 칸이다. */
  active: boolean;
  paneRef: RefObject<View | null>;
  /** 지금 굴린 자리 · 가장 아래 · 굴리기. */
  scroll: {at: () => number; most: () => number; to: (y: number) => void};
  /** 줄이 떴다(`true`) · 앉았다(`false`). */
  onCarry: (carrying: boolean) => void;
  onMove: (ids: readonly string[], id: string, to: number) => void;
}

export function usePinOrder(options: PinOrderOptions): {mover: PinMover; carried: CarriedPin | null} {
  const formatMessage = useFormatMessage();
  const reduceMotion = useReduceMotionRef();
  const [carried, setCarried] = useState<CarriedPin | null>(null);
  const latest = useRef({...options, formatMessage});
  latest.current = {...options, formatMessage};
  const [{mover, letGo}] = useState(() => {
    let held: Held | null = null;
    let ride: Ride | null = null;

    const slide = (value: Animated.Value, toValue: number, done?: () => void) => {
      if (reduceMotion.current) {
        value.setValue(toValue);
        done?.();
      } else {
        Animated.timing(value, {toValue, duration: PIN_SLIDE_MS, easing: EASE_OUT, useNativeDriver: false}).start(({finished}) => {
          if (finished) done?.();
        });
      }
    };
    const stopRolling = (at: Ride) => {
      if (at.frame !== null) cancelAnimationFrame(at.frame);
      at.frame = null;
      at.frameAt = null;
    };
    const finish = () => {
      const done = ride;
      ride = null;
      if (done === null) return;
      stopRolling(done);
      const {onMove, onCarry} = latest.current;
      if (done.landing && done.to !== done.from) onMove(done.ids, done.id, done.to);
      setCarried(null);
      onCarry(false);
    };

    const place = (at: Ride) => {
      const {rowHeight} = latest.current;
      at.lift.setValue(at.y - at.base);
      const to = slotAt(at.from, at.ids.length, at.y - at.base + at.scroll - at.start, rowHeight);
      if (to === at.to) return;
      at.to = to;
      haptics.selection();
      at.shifts.forEach((value, index) => slide(value, giveWay(index, at.from, to) * rowHeight));
    };
    const edge = (at: Ride): -1 | 0 | 1 => {
      if (at.y > at.edges.bottom && at.to < at.ids.length - 1) return 1;
      return at.y < at.edges.top && at.scroll > 0 ? -1 : 0;
    };
    const roll = (now: number) => {
      const at = ride;
      if (at === null || at.landing) return;
      at.frame = null;
      const toward = edge(at);
      const {scroll} = latest.current;
      const goal = Math.max(0, Math.min(scroll.most(), at.scroll + toward * ROLL.speed * Math.min(ROLL.longestFrame, now - (at.frameAt ?? now - 1_000 / 60))));
      at.frameAt = now;
      if (toward === 0 || goal === at.scroll) return stopRolling(at);
      at.scroll = goal;
      scroll.to(goal);
      place(at);
      at.frame = requestAnimationFrame(roll);
    };

    const pickUp = (y: number) => {
      const from = held;
      held = null;
      const {ids, scroll, clearance, onCarry} = latest.current;
      const order = ids.join();
      const at = from === null ? -1 : ids.indexOf(from.id);
      if (from === null || at < 0 || from.order !== order) return;
      const start = scroll.at();
      ride = {
        id: from.id, ids, order, from: at, to: at, base: from.finger, y, start, scroll: start, top: from.rowY - from.from, landing: false, frame: null, frameAt: null,
        edges: {top: from.from + ROLL.top, bottom: from.to - clearance},
        // 끌 때마다 새 값이다: 앉은 뒤에도 앞선 움직임이 남은 값을 다시 쓰지 않는다.
        lift: new Animated.Value(0), shifts: ids.map(() => new Animated.Value(0)),
      };
      haptics.light();
      setCarried(ride);
      onCarry(true);
      place(ride);
    };

    return {
      letGo: finish,
      mover: {
        grab: (id: string, rowY: number, finger: number) => {
          held = null;
          if (ride !== null) return;
          const {paneRef, ids} = latest.current;
          paneRef.current?.measureInWindow((_x, y, _width, height) => {
            held = {id, order: ids.join(), rowY, from: y, to: y + height, finger};
          });
        },
        move: (_x: number, y: number) => {
          if (ride === null) {
            if (held !== null && Math.abs(y - held.finger) >= PRESS_MENU.dragStart) pickUp(y);
            return;
          }
          if (ride.landing) return;
          ride.y = y;
          place(ride);
          if (ride.frame === null && edge(ride) !== 0) ride.frame = requestAnimationFrame(roll);
        },
        end: (_x: number, y: number) => {
          held = null;
          if (ride === null || ride.landing) return;
          const at = ride;
          stopRolling(at);
          // 빨리 놓으면 마지막 움직임 뒤에 더 간 만큼이 여기에만 온다.
          at.y = y;
          place(at);
          at.landing = true;
          slide(at.lift, (at.to - at.from) * latest.current.rowHeight - (at.scroll - at.start), () => {
            if (ride === at) finish();
          });
        },
        cancel: () => {
          held = null;
          if (ride !== null && !ride.landing) finish();
        },
        step: (id: string, by: -1 | 1) => {
          const {ids, onMove, formatMessage: say} = latest.current;
          const to = ids.indexOf(id) + by;
          if (!ids.includes(id) || to < 0 || to >= ids.length) return;
          haptics.selection();
          onMove(ids, id, to);
          AccessibilityInfo.announceForAccessibility(say('mobile.home.movedTo', {place: to + 1}));
        },
      } satisfies PinMover,
    };
  });

  // 고정이 바뀌거나 이 칸을 떠나거나 목록이 내려가면 놓는다.
  const order = options.ids.join();
  useEffect(() => letGo, [order, options.active, letGo]);
  useEffect(() => {
    const app = AppState.addEventListener('change', state => {
      if (state !== 'active') letGo();
    });
    return () => app.remove();
  }, [letGo]);
  return {mover, carried};
}

import {useEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {AppState, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent} from 'react-native';

import {CONFIRM_ARM_MS} from '../../design/sheetParts';

// =============================================================================
// 화면에 보인 카드만 연다 (ADR-0241 D7 「열어 본 것」). 웹은 `IntersectionObserver`로 재고, 폰은 스크롤 칸과 카드가 알린 자리로 셈한다.
// =============================================================================

/** 이만큼은 보여야 본 것으로 친다. 아래 끝에 한 줄 걸친 카드는 아직 보지 않은 것이다. */
const SHOWN = 0.3;
/** 자리가 이만큼 가만히 있은 다음에 잰다: 빠르게 지나친 카드와, 위의 카드가 자라며 밀려나는 카드를 열지 않는다. */
export const REST_MS = 80;
const NONE: ReadonlySet<string> = new Set();

interface Spot {
  y: number;
  height: number;
  movedAt: number;
}

export interface Sight {
  onLayout: (event: LayoutChangeEvent) => void;
  onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  /** 카드의 자리. 스크롤 칸의 **바로 아래**에 선 것만 넘긴다: 자리는 그 칸 안의 것이다. */
  place: (id: string, event: LayoutChangeEvent) => void;
  shows: (id: string) => boolean;
  /** 막 움직인 카드가 아니다. 윗 카드가 빠지거나 자라 손 밑으로 밀려온 카드의 누름은 버린다: 그 누름은 다른 신고를 끝내려던 것이다. */
  still: (id: string) => boolean;
  watch: (look: () => void) => () => void;
}

/** `covered`는 하단 줄이 덮는 높이다. 그 밑에 있는 것은 보이지 않는다. */
export function useSight(covered: number): Sight {
  const under = useRef(covered);
  under.current = covered;
  return useMemo(() => {
    const spots = new Map<string, Spot>();
    const looks = new Set<() => void>();
    const tell = () => looks.forEach(look => look());
    let top = 0;
    let height = 0;
    return {
      onLayout: ({nativeEvent}) => {
        height = nativeEvent.layout.height;
        tell();
      },
      onScroll: ({nativeEvent}) => {
        top = nativeEvent.contentOffset.y;
        tell();
      },
      place: (id, {nativeEvent}) => {
        const {y, height: tall} = nativeEvent.layout;
        const before = spots.get(id);
        spots.set(id, {y, height: tall, movedAt: before === undefined ? 0 : before.y === y && before.height === tall ? before.movedAt : Date.now()});
        tell();
      },
      shows: id => {
        const spot = spots.get(id);
        if (spot === undefined || spot.height <= 0) return false;
        const shown = Math.min(top + height - under.current, spot.y + spot.height) - Math.max(top, spot.y);
        return shown >= spot.height * SHOWN;
      },
      still: id => Date.now() - (spots.get(id)?.movedAt ?? 0) >= CONFIRM_ARM_MS,
      watch: look => {
        looks.add(look);
        return () => {
          looks.delete(look);
        };
      },
    };
  }, []);
}

/**
 * 한 번 연 것은 열린 채로 있다. `busy`인 동안에는 새로 열지 않고, `one`이면 맨 위의 하나만 연다: 카드의 키는 읽어야 알아서, 보이는 것을 한꺼번에
 * 열면 위의 카드가 자라며 화면 밖으로 밀려난 카드까지 열어 본 것이 된다.
 */
export function useSeen(sight: Sight, ids: readonly string[], {on, busy = false, one = false}: {on: boolean; busy?: boolean; one?: boolean}): ReadonlySet<string> {
  const [seen, setSeen] = useState(NONE);
  const all = ids.join();
  useEffect(() => {
    if (!on || busy) return undefined;
    const waiting = all.split(',').filter(id => id !== '' && !seen.has(id));
    if (waiting.length === 0) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const fresh = waiting.filter(sight.shows);
        if (fresh.length > 0) setSeen(now => new Set([...now, ...(one ? fresh.slice(0, 1) : fresh)]));
      }, REST_MS);
    };
    look();
    const stop = sight.watch(look);
    return () => {
      clearTimeout(timer);
      stop();
    };
  }, [sight, all, seen, on, busy, one]);
  return seen;
}

const follow = (tell: () => void) => {
  const watching = AppState.addEventListener('change', tell);
  return () => watching.remove();
};
const isAway = () => AppState.currentState === 'background' || AppState.currentState === 'inactive';
/** 앱이 앞에 있지 않다. 그동안 온 신고는 본 것이 아니다. */
export const useAway = (): boolean => useSyncExternalStore(follow, isAway);

import {createContext, useContext, useEffect, useRef, useSyncExternalStore} from 'react';

// =============================================================================
// 한 화면에 큰 움직임은 하나 (#8097, ADR-0179 증보 2026-12-26 §5). 웹 `comettoFloor.ts` 와 같은 규칙이다.
//
// 폰은 층으로 쌓인다: 「시키기」 층과 하단 줄의 고개가 맨 앞, 그다음 대화 · 업무 · 홈 목록이다. 움직이고 싶은 자리 가운데 가장 앞의 하나만 돌고, 나머지는 서
// 있던 장에서 멈춘다. 하단 줄에서 고개가 나와 있으면 홈 줄의 얼굴이 가만히 있는 것도 이 규칙이다.
//
// 손이 당기는 로더는 **제 화면에서** 맨 앞이다: 대화의 것(`talkPull`)은 하는 일 줄보다, 다른 화면의 것(`pull`)은 업무와 홈보다 앞이다. 대화는 늘 다른 화면을
// 덮고 서므로, 덮인 화면의 새로고침이 아직 돌아도 대화의 코메토는 멈추지 않는다.
// =============================================================================

export const TalkCovered = createContext(false);

export type ComettoPlace = 'ask' | 'talkPull' | 'talk' | 'pull' | 'card' | 'home';
/** 당겨서 새로 받는 로더의 자리. */
export type ComettoPullPlace = Extract<ComettoPlace, 'talkPull' | 'pull'>;
const LAYER: Readonly<Record<ComettoPlace, number>> = {ask: 5, talkPull: 4, talk: 3, pull: 2, card: 1, home: 0};

/** 선 차례대로. 같은 층이면 먼저 선 쪽이 돈다. */
let all: readonly {readonly place: ComettoPlace}[] = [];
const listeners = new Set<() => void>();
const top = () => all.reduce<(typeof all)[number] | null>((best, each) => (best !== null && LAYER[best.place] >= LAYER[each.place] ? best : each), null);

function settle(next: typeof all): void {
  all = next;
  listeners.forEach(listener => listener());
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** 이 자리가 지금 움직여도 되는가. `wants` 인 동안만 줄을 서고, 막 서려는 참이면 아직 모른다(`null`). */
export function useComettoFloor(place: ComettoPlace, live: boolean): boolean | null {
  const hidden = useContext(TalkCovered);
  const wants = live && !(hidden && (place === 'talk' || place === 'talkPull'));
  const mine = useRef({place}).current;
  useEffect(() => {
    if (!wants) return undefined;
    settle([...all, mine]);
    return () => settle(all.filter(each => each !== mine));
  }, [mine, wants]);
  const now = () => (!wants ? false : all.includes(mine) ? top() === mine : null);
  return useSyncExternalStore(subscribe, now, now);
}

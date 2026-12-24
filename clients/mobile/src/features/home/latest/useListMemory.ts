import {useCallback, useEffect, useRef, useState} from 'react';

import {newestOf, type HomeRow} from './homeRows';

// =============================================================================
// 대화 목록이 기억하는 둘 (#8126). 홈의 칸과 찾기의 칩 목록이 같이 쓴다.
// =============================================================================

/** 이만큼 내려가면 차례를 붙든다. */
const AWAY = 60;

export interface HeldOrder {
  ids: readonly string[];
  newest: number;
}

/** 내려가 읽는 동안의 차례(`holdOrder` 에 건넨다). 맨 위로 돌아오면 놓는다. */
export function useHeldOrder(rows: readonly HomeRow[]): {held: HeldOrder | null; hold: (scrolled: number) => void} {
  const latest = useRef(rows);
  latest.current = rows;
  const [held, setHeld] = useState<HeldOrder | null>(null);
  const hold = useCallback((scrolled: number) => {
    setHeld(known => (scrolled > AWAY ? known ?? {ids: latest.current.map(row => row.id), newest: newestOf(latest.current)} : null));
  }, []);
  return {held, hold};
}

/** 대화에 들어갔다 돌아오면 다녀온 줄이 한 번 비친다. `turn` 이 바뀔 때마다 한 번이다. */
export function useBackFlash(visible: boolean): {back: {id: string; turn: number} | null; leave: (id: string) => void} {
  const went = useRef<string | null>(null);
  const [back, setBack] = useState<{id: string; turn: number} | null>(null);
  const wasVisible = useRef(visible);
  useEffect(() => {
    const returned = visible && !wasVisible.current;
    wasVisible.current = visible;
    if (!returned || went.current === null) return;
    const id = went.current;
    went.current = null;
    setBack(known => ({id, turn: (known?.turn ?? 0) + 1}));
  }, [visible]);
  const leave = useCallback((id: string) => { went.current = id; }, []);
  return {back, leave};
}

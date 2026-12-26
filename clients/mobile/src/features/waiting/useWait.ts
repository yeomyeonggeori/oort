import {beginWait, turnWait, waitView, type WaitView} from '@momo/core/features/waiting/ladder';
import {useEffect, useState} from 'react';

/** 기다림의 시계. 벽시계는 사람이 고치거나 맞춤이 들어오면 뛰므로 쓰지 않는다. */
export const waitNow = (): number => performance.now();

/**
 * 기다림의 차례를 따라간다 (#8097). 무엇을 하고 무슨 말을 하는지는 코어(`features/waiting/ladder`)가 정하고, 여기는 소식을 건네고 타이머 하나만 건다:
 * 차례가 다음 칸으로 넘어갈 때 한 번 다시 그리고, 그 사이에는 그리지 않는다.
 */
export function useWait({since, offline, ready, carried = false}: {
  /** 기다리기 시작한 때(`waitNow`). 화면이 갈려도 시계가 이어지게 부르는 쪽이 든다. */
  since: number;
  offline: boolean;
  ready: boolean;
  /** 이미 서 있던 그림을 이어받는다. */
  carried?: boolean;
}): WaitView {
  const [wait, setWait] = useState(() => beginWait(since, {offline, carried}));
  const turned = turnWait(wait, waitNow(), {offline, ready});
  if (turned !== wait) setWait(turned);
  const view = waitView(turned, waitNow());
  const [, wake] = useState(0);
  useEffect(() => {
    if (view.next === null) return undefined;
    const timer = setTimeout(() => wake(turn => turn + 1), view.next + 1);
    return () => clearTimeout(timer);
  });
  return view;
}

import { useSyncExternalStore } from "react";

// 신호에는 때가 차야 서는 줄이 있다(15분째 아무도 맡지 않음). 인박스의 줄과 「나에게 필요한 일」의 수가 같은 분을 읽어야 한쪽만 먼저 서지 않는다(#8126).
const MINUTE = 60_000;
const minute = () => Math.floor(Date.now() / MINUTE) * MINUTE;
const tick = (notify: () => void) => {
  const timer = setInterval(notify, MINUTE / 4);
  return () => clearInterval(timer);
};
const rest = () => () => undefined;

/** 지금의 분. 신호가 없으면(`active`가 거짓) 돌지 않는다. */
export const useSignalClock = (active: boolean): number => useSyncExternalStore(active ? tick : rest, minute, minute);

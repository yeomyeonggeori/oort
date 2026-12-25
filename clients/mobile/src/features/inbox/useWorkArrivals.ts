import type {ServerWorkArrival} from '@momo/core/features/inbox/serverInbox';
import {keepArrivalPlaces, mayRelease, workArrivalKey, type ArrivalStand, type HeldArrival} from '@momo/core/features/inbox/workArrivals';
import {acceptAssignmentOf} from '@momo/core/features/projects/steps';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {AccessibilityInfo, LayoutAnimation, type LayoutAnimationConfig} from 'react-native';

import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useReduceMotionRef} from '../../lib/useReduceMotion';
import {useSession} from '../../session/useSession';
import type {WorkMoves} from '../workItemDetail/useWorkMoves';

// 인박스에 선 「나에게 온 업무」의 줄 (#8202, ADR-0236 증보 `#work-arrivals` 가8). 웹 `useWorkArrivals`와 같은 규칙이다.
//
// 줄은 화면이 보이는 동안 자리를 지키고, 여기서 받은 줄은 서버의 답에서 빠진 뒤에도 잠깐 남아 「받았어요」를 말한다. 바로 걷으면 방금 누른 자리로 다음
// 줄이 올라온다. 답이 늦으면 올 때까지 말한다. 보내는 중과 받은 것은 줄이 아니라 여기서 쥔다: 그 사이 새 승인이 위에 서면 줄이 「전체」의 셋 밖으로 밀려 사라질 수 있다.

/** 받은 줄이 「받았어요」를 말하고 걷히기까지, 적어도. 웹과 시안의 값이다. */
export const TAKEN_SAYS_MS = 1300;

/** 걷히는 줄이 접힌다. 아랫줄이 올라오는 동안과 그 바로 뒤의 누름은 단추가 받지 않는다(`CONFIRM_ARM_MS`). 동작 줄이기에서는 자리는 바로 바뀌고 줄이 옅어지기만 한다. */
const FADE: LayoutAnimationConfig = {duration: 200, delete: {type: 'easeInEaseOut', property: 'opacity'}};
const FOLD: LayoutAnimationConfig = {...FADE, update: {type: 'easeInEaseOut'}};

export interface ArrivalOnScreen extends ArrivalStand {
  /** 받기를 보내고 답을 기다린다. */
  sending: boolean;
  /** 방금 여기서 받았다. */
  taken: boolean;
  /** 서버의 답에서 이미 빠졌다. 수에 세지 않는다. */
  gone: boolean;
}

export interface WorkArrivals {
  shown: readonly ArrivalOnScreen[];
  /** 이 줄이 처음 선 때의 글을 받는다. */
  take: (stand: ArrivalStand, run: WorkMoves['run']) => Promise<void>;
}

/** `readAt`은 `rows`가 온 때다. `visible`이 거짓이면 지킨 자리와 처음 본 글을 버리고 서버의 차례대로 둔다. 인박스는 다른 탭으로 가거나 위에 다른 화면이 서도 내려가지 않는다. */
export function useWorkArrivals(rows: readonly ServerWorkArrival[], readAt: number, visible: boolean): WorkArrivals {
  const {workspaceId} = useSession();
  const formatMessage = useFormatMessage();
  const reduceMotion = useReduceMotionRef();
  const latest = useRef(readAt);
  latest.current = readAt;
  const stood = useRef<readonly ArrivalStand[]>([]);
  const [held, setHeld] = useState<ReadonlyMap<string, HeldArrival>>(() => new Map());
  const sending = useRef(new Set<string>());
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const running = timers.current;
    return () => running.forEach(clearTimeout);
  }, []);

  const shown = useMemo(() => {
    const here = new Set(rows.map(workArrivalKey));
    const left = [...held].flatMap(([key, {row}]) => (here.has(key) ? [] : [row]));
    stood.current = keepArrivalPlaces(visible ? stood.current : [], [...rows, ...left]);
    return stood.current.map((stand): ArrivalOnScreen => {
      const mine = held.get(stand.key);
      return {...stand, sending: mine !== undefined && mine.said === null, taken: mine !== undefined && mine.said !== null && sameWords(stand.row, mine.row), gone: !here.has(stand.key)};
    });
  }, [rows, held, visible]);

  const now = new Map(rows.map(row => [workArrivalKey(row), row] as const));
  const over = [...held].flatMap(([key, mine]) => (mayRelease(mine, now.get(key), readAt) ? [key] : [])).join(' ');
  const leaves = over.split(' ').some(key => key !== '' && !now.has(key));
  useEffect(() => {
    if (over === '') return;
    if (leaves && visible) LayoutAnimation.configureNext(reduceMotion.current ? FADE : FOLD);
    setHeld(prev => new Map([...prev].filter(([key]) => !over.split(' ').includes(key))));
  }, [over, leaves, visible, reduceMotion]);

  const take = useCallback(async ({key, row, firstText}: ArrivalStand, run: WorkMoves['run']) => {
    if (row.kind === 'joined' || firstText === null || sending.current.has(key)) return;
    const hold = (next: HeldArrival | null) => setHeld(prev => {
      const map = new Map(prev);
      if (next === null) map.delete(key);
      else map.set(key, next);
      return map;
    });
    sending.current.add(key);
    hold({row, said: null, over: false});
    const taken = (await run('take', () => acceptAssignmentOf(workspaceId, row.number, firstText))) !== false;
    sending.current.delete(key);
    if (!taken) return hold(null);
    const mine: HeldArrival = {row, said: latest.current, over: false};
    hold(mine);
    AccessibilityInfo.announceForAccessibility(formatMessage('workItems.flow.taken'));
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      setHeld(prev => (prev.get(key) === mine ? new Map(prev).set(key, {...mine, over: true}) : prev));
    }, TAKEN_SAYS_MS);
    timers.current.add(timer);
  }, [workspaceId, formatMessage]);
  return useMemo(() => ({shown, take}), [shown, take]);
}

/** 받은 뒤 글이 또 바뀌어 다시 온 줄이면 「받았어요」는 옛말이다. */
function sameWords(now: ServerWorkArrival, then: ServerWorkArrival): boolean {
  return now.kind !== 'joined' && then.kind !== 'joined' && (now.hasDescription === null || now.textVersion === then.textVersion);
}

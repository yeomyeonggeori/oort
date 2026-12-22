import {initialExpressionSuggestPace, stepExpressionSuggest, type ExpressionSuggestEvent, type ExpressionSuggestPace} from '@momo/core/features/expressions/suggestPace';
import type {Expression} from '@momo/core/features/expressions/types';
import {emptyExpressionUsage, recentExpressions} from '@momo/core/features/expressions/usage';
import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {WORD} from '../../lib/techWords';
import {useExpressions} from './ExpressionProvider';
import {keepSuggestMemory, keepSuggestPick, suggestIndexOf, suggestMemory} from './suggestMemory';
import {readExpressionFavorites} from './useExpressionFavorites';
import {useExpressionSuggestOn} from './useExpressionSuggestSetting';

// =============================================================================
// 치는 동안 입력창 위에 뜨는 이모티콘·GIF 추천 - 폰 (#5478 → #8110, 웹 `useExpressionSuggest.ts` #8109 의 짝).
//
// 이 훅이 가진 것은 **시계와 상태 한 벌**이다: 무엇이 언제 뜨고 지는지는 코어 `stepExpressionSuggest`(`suggestPace.ts` 머리말)가 정하는 순수 함수이고, 이 훅은 사건을 넣고
// `wakeAt` 에 한 번 깨울 뿐이다. 친 글이 기기 밖으로 나갈 길이 없다(네트워크 요청 0). 조합 신호를 보지 않으므로 한글을 조합하는 중에도 같은 때에 뜬다.
//
//   · `typed(글, 캐럿)`: 사람이 **친** 글만 넣는다(입력칸의 `onChangeText`). 초안을 꺼내거나 멘션·이모지를 넣어 바뀐 글은 자리만 맞추고 줄을 띄우지 않는다. 글이 비면(보냈거나
//     다 지웠다) 어느 길이든 바로 걷힌다.
//   · 코드가 바꾼 글은 `useLayoutEffect` 로 맞춘다: 그리는 커밋과 같은 때라, 빨리 치는 사람의 다음 글자가 먼저 들어온 뒤에 옛 글로 되돌아가 줄을 걷는 일이 없다.
//   · `enabled` 가 거짓이거나(오프라인·미리 보기가 있음·창이 열림·멘션 목록·명령·포커스 없음), 설정에서 껐거나(#5493), 방을 모르거나, 보관함을 아직 확인하지 못했으면 줄이 없다.
//     다시 켜지면 방금 친 글을 한 번 더 읽는다.
//   · 끈 뜻·안 고른 수·고른 그림은 대화의 것이라 `suggestMemory` 에 있다. 입력창이 사라졌다 돌아와도, 그 대화의 스레드에서도 같다.
//   · 보관함이 바뀌면 숨기거나 지운 그림이 떠 있는 줄에서도 바로 빠진다.
// 맞추는 상대는 서버가 확인한 목록(`items`, 꼬리표가 있다)이다 - 그리기용 `shelf` 는 꼬리표를 기기에 남기지 않는다. 즐겨찾기는 쓰는 순간에 저장소에서 읽는다(이모티콘 창의 ★ 가 따로 쥔 값이
// 바뀌어도 이 입력창이 낡은 값으로 줄을 세우지 않게).
// =============================================================================

const NONE: readonly Expression[] = [];
/** ✕ 를 되돌릴 수 있는 시간(밀리초). 웹과 같다. */
export const SUGGEST_UNDO_MS = 5000;
/** 낱말표는 처음 쓸 때 한 번 펼친다. 첫 타가 그 값을 치르지 않게 보관함이 확인된 뒤 미리 펼친다(밀리초). */
const PREPARE_AFTER_MS = 500;

export interface ExpressionSuggest {
  /** 줄에 세울 그림들(1~5개). 줄이 없으면 빈 목록이다. 같은 줄이 이어지는 동안 같은 배열이다. */
  items: readonly Expression[];
  /** 방금 ✕ 로 끈 낱말. 되돌릴 수 있는 동안만 있다. */
  muted: string | null;
  /** 사람이 친 글과 캐럿. */
  typed: (text: string, caret: number | null) => void;
  /** 줄에 손가락이 있다: 바뀌지도 사라지지도 않는다. */
  freeze: (on: boolean) => void;
  /** 「이번만 닫기」: 이 낱말까지만 닫는다. */
  close: () => void;
  /** 그림을 골랐다. 글을 바꾸기 **전에** 부른다(글이 비면 무슨 뜻으로 골랐는지 사라진다). */
  pick: (id: string) => void;
  /** ✕: 이 대화에서 이 뜻(비슷한 말까지)을 끈다. */
  mute: () => void;
  unmute: () => void;
}

export function useExpressionSuggest({
  scope,
  rootId,
  text,
  enabled,
}: {
  /** 「이 대화」 - 워크스페이스·채널. 모르면 `null` 이고 줄이 없다. */
  scope: string | null;
  /** 스레드 입력창이면 그 스레드. */
  rootId?: string;
  /** 입력칸의 지금 글(초안). */
  text: string;
  enabled: boolean;
}): ExpressionSuggest {
  const {store, items: catalog, state: shelfState, usage} = useExpressions();
  // 사람이 설정에서 정한 켬·끔(#5493). 이 기기 · 이 워크스페이스 · 이 사람 기준이라 보관함 저장소가 아는 사람 id 로 읽는다(저장소가 없으면 어차피 줄이 없다).
  const suggestOn = useExpressionSuggestOn(store?.workspaceId ?? '', store?.memberId ?? '');
  const ready = suggestOn && scope !== null && store !== null && shelfState === WORD.ready;
  const active = enabled && ready;
  const memory = `${store?.memberId ?? ''}:${scope ?? ''}`;
  const key = `${memory}:${rootId ?? ''}`;

  // 상태는 렌더 밖에 산다: 한 타마다 바뀌지만 다시 그릴 일은 줄이 바뀔 때뿐이다.
  const live = useRef<{state: ExpressionSuggestPace<Expression>; typed: boolean}>({state: initialExpressionSuggestPace(), typed: false});
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [row, setRow] = useState<{key: string; items: readonly Expression[]} | null>(null);
  const [undo, setUndo] = useState<{key: string; word: string} | null>(null);

  const show = (state: ExpressionSuggestPace<Expression>) => {
    live.current.state = state;
    const items = state.shown?.items ?? null;
    setRow(prior => (items === null ? null : prior !== null && prior.key === key && prior.items === items ? prior : {key, items}));
  };
  const step = (event: ExpressionSuggestEvent) => {
    clearTimeout(timer.current);
    const {off, ignored, pace, picked} = suggestMemory(memory);
    const use =
      store === null
        ? {picked}
        : {
            picked,
            recent: recentExpressions(usage ?? emptyExpressionUsage(store.workspaceId, store.memberId)).map(entry => entry.id),
            favorites: readExpressionFavorites(store.workspaceId, store.memberId).ids,
          };
    const {state, wakeAt} = stepExpressionSuggest({...live.current.state, off, ignored, pace}, event, suggestIndexOf(catalog), use);
    keepSuggestMemory(memory, state);
    show(state);
    if (wakeAt !== null) {
      timer.current = setTimeout(() => stepRef.current({type: 'tick', now: performance.now()}), Math.max(0, Math.ceil(wakeAt - performance.now())));
    }
  };
  // 예약해 둔 깨우기는 그때의 보관함·대화로 돈다.
  const stepRef = useRef(step);
  stepRef.current = step;

  /** 줄 없이 글의 자리만 맞춘다. */
  const hold = (next: string, caret: number | null) => {
    clearTimeout(timer.current);
    show({...live.current.state, text: next, caret, last: performance.now(), shown: null, candidate: null, frozen: false});
  };
  const feed = (next: string, caret: number | null) => {
    if (active || next.trim() === '') step({type: 'text', text: next, caret, now: performance.now()});
    else hold(next, caret);
  };

  useLayoutEffect(() => {
    live.current = {state: initialExpressionSuggestPace(), typed: false};
    setRow(null);
    setUndo(null);
    return () => clearTimeout(timer.current);
  }, [key]);

  // 코드가 바꾼 글(초안·멘션·보내기의 비우기). 사람이 친 글은 이미 `typed` 가 넣어서 여기서는 같은 글이다.
  useLayoutEffect(() => {
    if (text === live.current.state.text) return;
    live.current.typed = false;
    if (text.trim() === '') feed(text, null);
    else hold(text, null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 글이 바뀐 때에만 맞춘다
  }, [text, key]);

  useEffect(() => {
    const {state, typed} = live.current;
    if (!active) hold(state.text, state.caret);
    else if (typed && state.shown === null) {
      live.current.state = {...state, text: ''};
      feed(state.text, state.caret);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 켜지고 꺼지는 순간에만
  }, [active]);

  useEffect(() => {
    if (active && live.current.state.shown !== null) step({type: 'tick', now: performance.now()});
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 보관함이 바뀐 때에만
  }, [active, catalog]);
  // 포커스를 기다리지 않는다: 입력창을 누른 뒤에 펼치면 첫 글자들과 겹친다.
  useEffect(() => {
    if (!ready) return undefined;
    const prepare = setTimeout(() => suggestIndexOf(catalog), PREPARE_AFTER_MS);
    return () => clearTimeout(prepare);
  }, [ready, catalog]);

  useEffect(() => {
    if (undo === null) return undefined;
    const gone = setTimeout(() => setUndo(null), SUGGEST_UNDO_MS);
    return () => clearTimeout(gone);
  }, [undo]);

  return {
    items: active && row !== null && row.key === key ? row.items : NONE,
    muted: enabled && undo !== null && undo.key === key ? undo.word : null,
    typed: (next, caret) => {
      live.current.typed = true;
      feed(next, caret);
    },
    freeze: on => {
      if (live.current.state.frozen !== on) step({type: 'freeze', on, now: performance.now()});
    },
    close: () => step({type: 'close', now: performance.now()}),
    pick: id => {
      const meaning = live.current.state.shown?.meaning;
      if (meaning !== undefined) keepSuggestPick(memory, meaning, id);
      step({type: 'pick', now: performance.now()});
    },
    mute: () => {
      const word = live.current.state.shown?.keyword;
      if (word === undefined) return;
      step({type: 'mute', now: performance.now()});
      setUndo({key, word});
    },
    unmute: () => {
      setUndo(null);
      step({type: 'unmute', now: performance.now()});
    },
  };
}

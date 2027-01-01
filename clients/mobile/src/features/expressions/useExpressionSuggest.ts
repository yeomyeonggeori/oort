import {expressionsLike} from '@momo/core/features/expressions/suggestMeaning';
import {
  expressionSuggestMark,
  initialExpressionSuggestPace,
  stepExpressionSuggest,
  type ExpressionSuggestEffect,
  type ExpressionSuggestEvent,
  type ExpressionSuggestPace,
  type ExpressionSuggestShown,
} from '@momo/core/features/expressions/suggestPace';
import type {Expression} from '@momo/core/features/expressions/types';
import {emptyExpressionUsage, recentExpressions} from '@momo/core/features/expressions/usage';
import {useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {WORD} from '../../lib/techWords';
import {useExpressions} from './ExpressionProvider';
import {keepSuggestMemory, keepSuggestPick, suggestIndexOf, suggestMemory} from './suggestMemory';
import {readExpressionFavorites} from './useExpressionFavorites';
import {useExpressionSuggestOn} from './useExpressionSuggestSetting';

// =============================================================================
// 치는 동안 입력창 위에 뜨는 이모티콘·GIF 추천 - 폰 (#5478 → #8110, 웹 `useExpressionSuggest.ts` #8109 의 짝).
//
// 이 훅이 가진 것은 **시계와 상태 한 벌**이다: 무엇이 언제 뜨고 지는지, 고른 뒤 줄이 남는지, 글을 지울지 돌려줄지 보낼지는 코어 `stepExpressionSuggest`(`suggestPace.ts` 머리말)가
// 정하는 순수 함수이고, 이 훅은 사건을 넣고 `wakeAt` 에 한 번 깨울 뿐이다. 친 글이 기기 밖으로 나갈 길이 없다(네트워크 요청 0). 조합 신호를 보지 않으므로 한글을 조합하는 중에도 같은 때에 뜬다.
//
//   · `typed(글, 캐럿)`: 사람이 **친** 글만 넣는다(입력칸의 `onChangeText`). 초안을 꺼내거나 멘션·이모지를 넣어 바뀐 글은 자리만 맞추고 줄을 띄우지 않는다. 글이 비면(보냈거나
//     다 지웠다) 어느 길이든 바로 걷힌다. 고른 그림이 있으면 남는다.
//   · `pendingId`: 입력창이 쥔 고른 그림. 이모티콘 창에서 골랐거나 보냈거나 대화를 옮기면 코어에 알린다.
//   · 코드가 바꾼 글은 `useLayoutEffect` 로 맞춘다: 그리는 커밋과 같은 때라, 빨리 치는 사람의 다음 글자가 먼저 들어온 뒤에 옛 글로 되돌아가 줄을 걷는 일이 없다.
//   · `enabled` 가 거짓이거나(오프라인·멘션 목록·명령, 고른 그림이 없을 때는 창이 열림·포커스 없음도), 설정에서 껐거나(#5493), 방을 모르거나, 보관함을 아직 확인하지 못했으면 줄이 없다.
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

/** 화면에 선 줄. 이 값이 그대로면 다시 그리지 않는다. */
interface Row {
  key: string;
  shown: ExpressionSuggestShown<Expression>;
  chosen: string | null;
  text: string;
  mark: readonly [number, number] | null;
}
const sameRow = (a: Row, b: Row): boolean =>
  a.key === b.key &&
  a.chosen === b.chosen &&
  a.shown.view === b.shown.view &&
  a.shown.more === b.shown.more &&
  a.shown.words === b.shown.words &&
  a.mark?.[0] === b.mark?.[0] &&
  a.mark?.[1] === b.mark?.[1] &&
  (a.mark === null || a.text === b.text);

export interface ExpressionSuggest {
  /** 지금 줄에 선 그림들(1~5개). 줄이 없으면 빈 목록이다. 같은 줄이 이어지는 동안 같은 배열이다. */
  items: readonly Expression[];
  /** 여섯째부터가 있어 넘길 묶음이 있는가. */
  turns: boolean;
  /** 줄을 띄운 말이 글에서 차지하는 자리. 물들일 것이 없으면 `null`. */
  mark: readonly [number, number] | null;
  /** 고른 그림과 비슷한 것들(고른 것도 든다)과 그것을 부르는 말. 고른 그림이 없으면 `null`. */
  similar: {word: string; items: readonly Expression[]} | null;
  /** 방금 ✕ 로 끈 낱말. 되돌릴 수 있는 동안만 있다. */
  muted: string | null;
  /** 사람이 친 글과 캐럿. */
  typed: (text: string, caret: number | null) => void;
  /** 줄에 손가락이 있다: 바뀌지도 사라지지도 않는다. */
  freeze: (on: boolean) => void;
  /** 「이번만 닫기」: 이 낱말까지만 닫는다. */
  close: () => void;
  /** 다음 다섯. */
  turn: () => void;
  /** 그림을 눌렀다. `text` 는 누른 순간 입력칸의 글이다. 돌려받은 일(글 지우기 · 보내기)을 한다. */
  pick: (id: string, text: string) => ExpressionSuggestEffect | undefined;
  /** 고른 그림을 뺀다. 지운 글이 있으면 돌려받는다. */
  drop: () => ExpressionSuggestEffect | undefined;
  /** ✕: 이 대화에서 이 뜻(비슷한 말까지)을 끈다. */
  mute: () => void;
  unmute: () => void;
}

export function useExpressionSuggest({
  scope,
  rootId,
  text,
  enabled,
  pendingId,
}: {
  /** 「이 대화」 - 워크스페이스·채널. 모르면 `null` 이고 줄이 없다. */
  scope: string | null;
  /** 스레드 입력창이면 그 스레드. */
  rootId?: string;
  /** 입력칸의 지금 글(초안). */
  text: string;
  enabled: boolean;
  /** 입력창이 쥔 고른 그림의 id. */
  pendingId: string | null;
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
  const [row, setRow] = useState<Row | null>(null);
  const [undo, setUndo] = useState<{key: string; word: string} | null>(null);

  const show = (state: ExpressionSuggestPace<Expression>) => {
    live.current.state = state;
    const {shown, chosen} = state;
    const next = shown === null ? null : {key, shown, chosen, text: state.text, mark: expressionSuggestMark(state)};
    setRow(prior => (prior !== null && next !== null && sameRow(prior, next) ? prior : next));
  };
  const step = (event: ExpressionSuggestEvent): ExpressionSuggestEffect | undefined => {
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
    const {state, wakeAt, effect} = stepExpressionSuggest({...live.current.state, off, ignored, pace}, event, suggestIndexOf(catalog), use);
    keepSuggestMemory(memory, state);
    show(state);
    if (wakeAt !== null) {
      timer.current = setTimeout(() => stepRef.current({type: 'tick', now: performance.now()}), Math.max(0, Math.ceil(wakeAt - performance.now())));
    }
    return effect;
  };
  // 예약해 둔 깨우기는 그때의 보관함·대화로 돈다.
  const stepRef = useRef(step);
  stepRef.current = step;

  /** 글의 자리만 맞춘다. 줄을 세울 수 없는 때면 줄도 걷는다. */
  const hold = (next: string, caret: number | null) => {
    step({type: 'place', text: next, caret, rest: !active, now: performance.now()});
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

  // 고른 그림이 줄 밖에서 바뀌었다: 이모티콘 창에서 골랐거나, 보냈거나, 대화를 옮겼다.
  useLayoutEffect(() => {
    if (pendingId !== live.current.state.chosen) step({type: 'chosen', id: pendingId, now: performance.now()});
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 고른 그림이 바뀐 때에만
  }, [pendingId, key]);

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

  // 보낸 그 프레임에 줄도 함께 걷힌다: 코어에 알리는 것은 그린 뒤라 한 프레임 늦다.
  const standing = active && row !== null && row.key === key && !(row.chosen !== null && pendingId === null) ? row : null;
  const shown = standing?.shown ?? null;
  const similar = useMemo(() => {
    if (pendingId === null) return null;
    // 줄에서 고른 것이면 그 줄의 나머지까지, 창에서 고른 것이면 그 그림의 뜻으로 모은다.
    const own = shown && [...shown.items, ...shown.more];
    if (shown && own?.some(item => item.id === pendingId)) return {word: shown.words, items: own};
    const {keyword, items} = expressionsLike(suggestIndexOf(catalog), pendingId);
    return {word: keyword, items};
  }, [pendingId, shown, catalog]);
  return {
    items: shown?.view ?? NONE,
    turns: shown !== null && shown.more.length > 0,
    mark: standing !== null && standing.text === text ? standing.mark : null,
    similar,
    muted: enabled && undo !== null && undo.key === key ? undo.word : null,
    typed: (next, caret) => {
      live.current.typed = true;
      feed(next, caret);
    },
    freeze: on => {
      if (live.current.state.frozen !== on) step({type: 'freeze', on, now: performance.now()});
    },
    close: () => void step({type: 'close', now: performance.now()}),
    turn: () => void step({type: 'turn', now: performance.now()}),
    pick: (id, now) => {
      const meaning = live.current.state.shown?.meaning;
      const effect = step({type: 'pick', id, text: now, now: performance.now()});
      if (meaning !== undefined && effect?.send !== true) keepSuggestPick(memory, meaning, id);
      return effect;
    },
    drop: () => step({type: 'drop', now: performance.now()}),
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

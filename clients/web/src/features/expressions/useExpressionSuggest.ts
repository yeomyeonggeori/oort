import { useEffect, useMemo, useRef, useState } from "react";
import { initialExpressionSuggestPace } from "@momo/core/features/expressions/suggestInitial";
import type { ExpressionSuggestEvent, ExpressionSuggestPace } from "@momo/core/features/expressions/suggestPace";
import { recentExpressions } from "@momo/core/features/expressions/usage";
import type { Expression } from "@momo/core/features/expressions/types";
import { useExpressions } from "./context";
import { useExpressionSuggestOn } from "./suggestSetting";

// =============================================================================
// 치는 동안 입력창 위에 뜨는 이모티콘·GIF 추천 (#5476 → #8109). 이 훅이 가진 것은 **시계와 상태 한 벌**이다: 무엇이 언제 뜨고 지는지는 코어 `stepExpressionSuggest`
// (`suggestPace.ts` 머리말)가 정하는 순수 함수이고, 이 훅은 사건을 넣고 `wakeAt` 에 한 번 깨울 뿐이다. 친 글이 기기 밖으로 나갈 길이 없다(네트워크 요청 0).
//
//   · `typed(글, 캐럿)`: 사람이 **친** 글만 넣는다(입력칸의 `onChange`). 초안을 꺼내거나 멘션·이모지를 넣어 바뀐 글은 자리만 맞추고 줄을 띄우지 않는다. 글이 비면(보냈거나
//     다 지웠다) 어느 길이든 바로 걷힌다.
//   · `enabled` 가 거짓이거나(오프라인·이미 미리 본 그림·멘션 목록·명령), 설정에서 껐거나(#5493), 보관함이 아직 없거나 읽지 못했으면 줄이 없다. 다시 켜지면 방금 친 글을 한 번 더 읽는다.
//   · 끈 뜻·안 고른 수·고른 그림은 대화의 것이라 `suggestMemory` 에 있다. 입력창이 사라졌다 돌아와도, 그 채널의 스레드에서도 같다.
//   · 보관함이 바뀌면 숨기거나 지운 그림이 떠 있는 줄에서도 바로 빠진다.
// =============================================================================

const NONE: readonly Expression[] = [];
/** ✕ 를 되돌릴 수 있는 시간(밀리초). */
export const SUGGEST_UNDO_MS = 5000;
/** 낱말표는 처음 쓸 때 한 번 펼친다. 첫 타가 그 값을 치르지 않게 입력창이 선 뒤 한가할 때 미리 펼친다(밀리초). */
const PREPARE_AFTER_MS = 1500;

export interface ExpressionSuggest {
  /** 줄에 세울 그림들(1~5개). 줄이 없으면 빈 목록이다. 같은 줄이 이어지는 동안 같은 배열이다. */
  items: readonly Expression[];
  open: boolean;
  /** 방금 ✕ 로 끈 낱말. 되돌릴 수 있는 동안만 있다. */
  muted: string | null;
  /** 사람이 친 글과 캐럿. */
  typed: (text: string, caret: number | null) => void;
  /** 줄에 손·포인터·초점이 있다: 바뀌지도 사라지지도 않는다. */
  freeze: (on: boolean) => void;
  /** Esc: 이 낱말까지만 닫는다. */
  close: () => void;
  /** 그림을 골랐다. 글을 바꾸기 **전에** 부른다(글이 비면 무슨 뜻으로 골랐는지 사라진다). */
  pick: (id: string) => void;
  /** ✕: 이 대화에서 이 뜻(비슷한 말까지)을 끈다. */
  mute: () => void;
  unmute: () => void;
  /** 보관함에 새 그림이 들어왔다: 방금 친 글을 한 번 더 읽어, 그 말에 맞으면 줄을 세운다. */
  reread: () => void;
  wordAt: (caret?: number | null) => string;
}

export function useExpressionSuggest({
  workspaceId,
  channelId,
  rootId,
  text,
  enabled,
}: {
  workspaceId: string;
  channelId: string;
  /** 스레드 입력창이면 그 스레드. */
  rootId?: string;
  /** 입력칸의 지금 글(초안). */
  text: string;
  enabled: boolean;
}): ExpressionSuggest {
  const { store, cache, usage, favorites, failure, offline } = useExpressions();
  const suggestOn = useExpressionSuggestOn(store?.workspaceId ?? "", store?.memberId ?? "");
  // 글과 무관하게 입력창을 연 뒤 모듈 하나만 받는다. 받는 동안 친 글은 active가 될 때 다시 읽는다.
  const [engine, setEngine] = useState<typeof import("./suggestMemory") | null>(null);
  useEffect(() => {
    let disposed = false;
    void import("./suggestMemory").then((module) => {
      if (!disposed) setEngine(module);
    }, () => { /* 묶음을 못 받아도 글쓰기는 계속된다. */ });
    return () => { disposed = true; };
  }, []);
  const active = engine !== null && enabled && suggestOn && cache.version !== null && failure === null && !offline;
  const scope = `${store?.memberId ?? ""}:${workspaceId}:${channelId}`;
  const key = `${scope}:${rootId ?? ""}`;

  // 상태는 렌더 밖에 산다: 한 타마다 바뀌지만 다시 그릴 일은 줄이 바뀔 때뿐이다.
  const live = useRef<{ state: ExpressionSuggestPace<Expression>; typed: boolean }>({ state: initialExpressionSuggestPace(), typed: false });
  const timer = useRef<number | undefined>(undefined);
  const [row, setRow] = useState<{ key: string; items: readonly Expression[] } | null>(null);
  const [undo, setUndo] = useState<{ key: string; word: string } | null>(null);

  const recent = useMemo(() => recentExpressions(usage).map((entry) => entry.id), [usage]);
  const show = (state: ExpressionSuggestPace<Expression>) => {
    live.current.state = state;
    const items = state.shown?.items ?? null;
    setRow((prior) => (items === null ? null : prior !== null && prior.key === key && prior.items === items ? prior : { key, items }));
  };
  const step = (event: ExpressionSuggestEvent) => {
    window.clearTimeout(timer.current);
    if (!engine) return;
    const { off, ignored, pace, picked } = engine.suggestMemory(scope);
    const { state, wakeAt } = engine.stepExpressionSuggest({ ...live.current.state, off, ignored, pace }, event, engine.suggestIndexOf(cache.items), { picked, recent, favorites: favorites.ids });
    engine.keepSuggestMemory(scope, state);
    show(state);
    if (wakeAt !== null) timer.current = window.setTimeout(() => stepRef.current({ type: "tick", now: performance.now() }), Math.max(0, Math.ceil(wakeAt - performance.now())));
  };
  // 예약해 둔 깨우기는 그때의 보관함·대화로 돈다.
  const stepRef = useRef(step);
  stepRef.current = step;

  /** 줄 없이 글의 자리만 맞춘다. */
  const hold = (next: string, caret: number | null) => {
    window.clearTimeout(timer.current);
    show({ ...live.current.state, text: next, caret, last: performance.now(), shown: null, candidate: null, frozen: false });
  };
  const feed = (next: string, caret: number | null) => {
    if (active || (engine && next.trim() === "")) step({ type: "text", text: next, caret, now: performance.now() });
    else hold(next, caret);
  };

  useEffect(() => {
    live.current = { state: initialExpressionSuggestPace(), typed: false };
    setRow(null);
    setUndo(null);
    return () => window.clearTimeout(timer.current);
  }, [key]);

  useEffect(() => {
    if (text === live.current.state.text) return;
    live.current.typed = false;
    if (text.trim() === "") feed(text, null);
    else hold(text, null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 글이 바뀐 때에만 맞춘다
  }, [text, key]);

  useEffect(() => {
    const { state, typed } = live.current;
    if (!active) hold(state.text, state.caret);
    else if (typed && state.shown === null) {
      live.current.state = { ...state, text: "" };
      feed(state.text, state.caret);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 켜지고 꺼지는 순간에만
  }, [active]);

  useEffect(() => {
    if (!active) return undefined;
    if (live.current.state.shown !== null) step({ type: "tick", now: performance.now() });
    const prepare = window.setTimeout(() => engine.suggestIndexOf(cache.items), PREPARE_AFTER_MS);
    return () => window.clearTimeout(prepare);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 보관함이 바뀐 때에만
  }, [active, cache.items]);

  // 만든 그림이 방금 등록됐다(#8136). 글은 그대로라 새로 칠 때까지 기다리면 부탁한 말에 그 그림이 안 뜬다.
  const [again, setAgain] = useState(0);
  useEffect(() => {
    if (again === 0 || !active) return;
    const { state } = live.current;
    live.current = { state: { ...state, text: "", shown: null, held: null }, typed: true };
    feed(state.text, state.caret);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 부른 때에만
  }, [again]);

  useEffect(() => {
    if (undo === null) return undefined;
    const gone = window.setTimeout(() => setUndo(null), SUGGEST_UNDO_MS);
    return () => window.clearTimeout(gone);
  }, [undo]);

  const items = active && row !== null && row.key === key ? row.items : NONE;
  return {
    items,
    open: items.length > 0,
    muted: undo !== null && undo.key === key ? undo.word : null,
    typed: (next, caret) => {
      live.current.typed = true;
      feed(next, caret);
    },
    freeze: (on) => {
      if (live.current.state.frozen !== on) step({ type: "freeze", on, now: performance.now() });
    },
    close: () => step({ type: "close", now: performance.now() }),
    pick: (id) => {
      const meaning = live.current.state.shown?.meaning;
      if (meaning !== undefined) engine?.keepSuggestPick(scope, meaning, id);
      step({ type: "pick", now: performance.now() });
    },
    mute: () => {
      const word = live.current.state.shown?.keyword;
      if (word === undefined) return;
      step({ type: "mute", now: performance.now() });
      setUndo({ key, word });
    },
    unmute: () => {
      setUndo(null);
      step({ type: "unmute", now: performance.now() });
    },
    wordAt: (caret) => engine?.expressionWordAt(text, caret, engine.suggestIndexOf(cache.items)) ?? "",
    reread: () => setAgain((count) => count + 1),
  };
}

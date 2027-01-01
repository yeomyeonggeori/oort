import { useEffect, useRef, useState, type ChangeEvent, type CompositionEvent, type KeyboardEvent, type RefObject } from "react";
import type { ComposerKeyIntent } from "@momo/core/features/chat/composerKeys";
import type { Expression } from "@momo/core/features/expressions/types";
import { applyKeyboardModality } from "@/design/focusModality";
import type { ComposerExpressionSuggestProps, ExpressionSuggestHandle } from "./ComposerExpressionSuggest";
import { useExpressionSuggest } from "./useExpressionSuggest";

// =============================================================================
// 추천 줄과 입력칸을 잇는다 (#8109 → #8110). 채널 입력창과 스레드 입력창이 이 훅 하나를 같이 쓴다: 고르기 · 한 번 더 눌러 보내기 · 빼면 글 되돌리기 · 비슷한 것 펼치기 ·
// ↑ 로 들어가기 · 한글 조합. 글을 지울지 돌려줄지 보낼지는 코어가 정하고 여기서는 그대로 한다.
//
// 한글은 마지막 글자가 **늘 조합 중**이라 두 가지를 따로 챙긴다.
//   · ↑: 조합이 열려 있으면 조합이 끝나는 대로 줄로 옮긴다. 엔진마다 차례가 다르다 — Chromium 은 keydown 뒤에 `compositionend` 가 오고, WebKit 은 먼저 온다(그때는
//     곧바로 옮긴다). 끝났다는 신호가 안 오면 잠깐 기다렸다 옮긴다(초점이 나가면 조합도 끝난다). 일본어·중국어 조합의 ↑ 는 후보 창의 것이라 가져오지 않는다.
//   · 고르기와 보내기: 조합을 먼저 끝내고(초점을 뺐다 돌린다) 글을 지우거나 보낸다. 그러지 않으면 입력기가 마지막 글자를 빈 칸에 다시 넣는다. 그래도 늦게 오는 것은 `onChange` 가 버린다.
// =============================================================================

const HANGUL = /^[\u1100-\u11ff\u3130-\u318f\ua960-\ua97f\uac00-\ud7ff]+$/u;
/** ↑ 뒤에 조합이 끝났다는 신호를 기다리는 시간(밀리초). */
const COMPOSITION_END_WAIT_MS = 80;
/** 그림을 고르거나 보내며 지운 글을 입력기가 되살리려는 늦은 입력으로 볼 시간(밀리초). */
const LATE_COMMIT_MS = 200;

export interface ComposerSuggest {
  /** `<ComposerExpressionSuggest>` 에 그대로 넘긴다. */
  row: Omit<ComposerExpressionSuggestProps, "picked" | "gone">;
  /** 줄을 띄운 말의 자리. 입력칸이 물들인다. */
  mark: readonly [number, number] | null;
  rowRef: RefObject<ExpressionSuggestHandle>;
  /** `composerKeyIntent` 에 더할 상태. */
  keys: () => { suggestOpen: boolean; hangulComposing: boolean; pickedOpen: boolean; similarOpen: boolean };
  /** 추천 줄 · 고른 그림 · 비슷한 것의 키 뜻이면 처리하고 참. */
  handleIntent: (intent: ComposerKeyIntent) => boolean;
  /** 입력칸의 `onChange` 첫머리에서 부른다. 참이면 버릴 입력이다: 글을 바꾸지 않는다. */
  onChange: (event: ChangeEvent<HTMLTextAreaElement>) => boolean;
  /** 입력칸의 `onKeyDown` 첫머리에서 부른다. 참이면 버릴 키다: 칸에서 누르고 있는 Enter 가 입력칸으로 넘어왔다. */
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  onBlur: () => void;
  onCompositionStart: () => void;
  onCompositionUpdate: (event: CompositionEvent<HTMLTextAreaElement>) => void;
  onCompositionEnd: () => void;
  /** 이모티콘 창을 열 때 검색칸에 채울 말: 방금 친 낱말. 이모티콘이 될 만한 말이 아니면 빈 글이다. */
  wordHere: () => string;
  /** 보관함에 새 그림이 들어왔다: 방금 친 글을 다시 읽는다. */
  reread: () => void;
}

const NO_ROW: readonly Expression[] = [];

/** 말로 쓰는 동안(#8098)에는 줄이 서지 않는다: 받아 적는 글은 아직 친 글이 아니다. 이미 고른 그림의 판은 남는다(보낼 것이 안 보이면 안 된다). */
export function rowWhileListening(row: ComposerSuggest["row"], listening: boolean): ComposerSuggest["row"] {
  return listening ? { ...row, items: NO_ROW, similarOpen: false, muted: null } : row;
}

export function useComposerSuggest({
  workspaceId,
  channelId,
  rootId,
  text,
  inputRef,
  enabled,
  replaceValue,
  pending,
  setPending,
  onSend,
}: {
  workspaceId: string;
  channelId: string;
  rootId?: string;
  text: string;
  inputRef: RefObject<HTMLTextAreaElement>;
  enabled: boolean;
  /** 글·캐럿·초안을 함께 바꾸는 길(`useComposerAutocomplete`). */
  replaceValue: (next: string, caret: number) => void;
  /** 입력창 위에 미리 본 그림. */
  pending: Expression | null;
  setPending: (item: Expression | null) => void;
  /** 입력창의 보내기. 보내기 단추와 같은 문을 지난다(막힌 까닭이 있으면 보내지 않는다). */
  onSend: () => void;
}): ComposerSuggest {
  const pendingId = pending?.id ?? null;
  const suggest = useExpressionSuggest({ workspaceId, channelId, rootId, text, enabled, pendingId });
  const [similarOpen, setSimilarOpen] = useState(false);
  const rowRef = useRef<ExpressionSuggestHandle>(null);
  const composing = useRef(false);
  const hangul = useRef(false);
  /** ↑ 를 눌러 조합이 끝나기를 기다리는 중이면 그 예약. */
  const waiting = useRef<number | null>(null);
  const caret = useRef<readonly [number, number] | null>(null);
  const cleared = useRef<{ text: string; at: number } | null>(null);
  /** 칸에서 Enter 를 누른 채 입력칸으로 돌아왔다: 떼기 전의 되풀이는 보내기가 아니다. */
  const enterHeld = useRef(false);
  const openRef = useRef(false);
  // ↑ 로 들어갈 곳이 있는가: 비슷한 것을 펼치면 줄 자리에 그것이 선다.
  const enterable = suggest.open || similarOpen;
  openRef.current = enterable;

  const stopWaiting = () => {
    if (waiting.current !== null) window.clearTimeout(waiting.current);
    waiting.current = null;
  };
  useEffect(() => stopWaiting, []);
  useEffect(() => {
    if (pendingId === null) setSimilarOpen(false);
  }, [pendingId]);
  // 한 번 더 눌러 보내기는 끝난 조합의 글까지 그린 뒤에 나간다.
  const [asked, setAsked] = useState(0);
  const sendRef = useRef(onSend);
  sendRef.current = onSend;
  useEffect(() => {
    if (asked > 0) sendRef.current();
  }, [asked]);

  const enterRow = () => {
    stopWaiting();
    if (!openRef.current) return;
    // ↑ 는 글 입력 칸의 키라 모달리티 표지가 스스로 오르지 않는다: 올리지 않으면 첫 칸의 초점 링이 서지 않는다(#5602 M4).
    applyKeyboardModality(document);
    rowRef.current?.focus();
  };
  const toInput = () => {
    const input = inputRef.current;
    input?.focus();
    // 줄로 갈 때 ↑ 가 캐럿을 글 맨 앞으로 옮긴 엔진이 있어도 치던 자리로 돌아온다.
    if (input && caret.current !== null) input.setSelectionRange(...caret.current);
    caret.current = null;
  };
  const drop = () => {
    const effect = suggest.drop();
    if (effect?.text !== undefined) replaceValue(effect.text, effect.text.length);
    setPending(null);
    inputRef.current?.focus();
  };
  const showSimilar = (on: boolean) => {
    // 줄이 비켜난 자리에서는 손이 나갔다는 사건이 오지 않는다.
    suggest.freeze(false);
    setSimilarOpen(on);
    if (!on) toInput();
  };
  /** 줄과 판 안의 Esc. 입력칸의 Esc(코어 `composerKeyIntent`)와 같은 차례다: 비슷한 것 → 고른 그림 → 줄. */
  const dismiss = () => {
    if (similarOpen) return showSimilar(false);
    if (pending !== null) return drop();
    suggest.close();
    toInput();
  };

  const pick = (item: Expression, byKey: boolean) => {
    const input = inputRef.current;
    enterHeld.current = byKey;
    if (composing.current) input?.blur();
    composing.current = false;
    const now = input?.value ?? text;
    const effect = suggest.pick(item.id, now);
    caret.current = null;
    if (effect !== undefined) cleared.current = { text: now, at: performance.now() };
    if (effect?.send === true) setAsked((count) => count + 1);
    else setPending(item);
    if (effect?.text !== undefined) replaceValue(effect.text, effect.text.length);
    input?.focus();
  };

  return {
    rowRef,
    row: {
      items: suggest.items,
      turns: suggest.turns,
      muted: suggest.muted,
      similar: suggest.similar,
      similarOpen,
      onPick: pick,
      onTurn: suggest.turn,
      onDrop: drop,
      onSimilar: showSimilar,
      onMute: () => {
        suggest.mute();
        toInput();
      },
      onUnmute: () => {
        suggest.unmute();
        toInput();
      },
      onDismiss: dismiss,
      onReturn: toInput,
      onHold: suggest.freeze,
    },
    mark: suggest.mark,
    keys: () => ({ suggestOpen: enterable, hangulComposing: hangul.current, pickedOpen: pending !== null, similarOpen }),
    handleIntent: (intent) => {
      if (intent === "similar-close" || intent === "picked-drop" || intent === "suggest-dismiss") {
        dismiss();
        return true;
      }
      if (intent !== "suggest-focus") return false;
      const input = inputRef.current;
      if (input) caret.current = [input.selectionStart, input.selectionEnd];
      if (composing.current) {
        suggest.freeze(true);
        waiting.current = window.setTimeout(enterRow, COMPOSITION_END_WAIT_MS);
      } else enterRow();
      return true;
    },
    onChange: (event) => {
      const { value, selectionStart } = event.target;
      const late = cleared.current;
      if (late !== null && !composing.current && value !== "" && late.text.endsWith(value) && performance.now() - late.at < LATE_COMMIT_MS) return true;
      cleared.current = null;
      suggest.typed(value, selectionStart);
      return false;
    },
    onKeyDown: (event) => {
      if (waiting.current !== null) {
        stopWaiting();
        suggest.freeze(false);
      }
      if (!event.repeat) enterHeld.current = false;
      if (!enterHeld.current) return false;
      event.preventDefault();
      return true;
    },
    onBlur: stopWaiting,
    onCompositionStart: () => {
      composing.current = true;
      hangul.current = false;
      cleared.current = null;
    },
    onCompositionUpdate: (event) => {
      if (event.data !== "") hangul.current = HANGUL.test(event.data);
    },
    onCompositionEnd: () => {
      composing.current = false;
      if (waiting.current === null) return;
      stopWaiting();
      // 이 신호 뒤에 마지막 글자의 입력 사건이 한 번 더 올 수 있다: 그것까지 지나간 다음에 옮긴다.
      waiting.current = window.setTimeout(enterRow, 0);
    },
    wordHere: () => (enabled ? suggest.wordAt(inputRef.current?.selectionStart) : ""),
    reread: suggest.reread,
  };
}

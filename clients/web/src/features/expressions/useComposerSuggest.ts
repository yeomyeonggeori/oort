import { useEffect, useRef, type ChangeEvent, type CompositionEvent, type RefObject } from "react";
import type { ComposerKeyIntent } from "@momo/core/features/chat/composerKeys";
import { isKeywordOnlyInput } from "@momo/core/features/expressions/suggest";
import type { Expression } from "@momo/core/features/expressions/types";
import { expressionWordAt } from "@momo/core/features/expressions/suggestMeaning";
import { applyKeyboardModality } from "@/design/focusModality";
import type { ComposerExpressionSuggestProps, ExpressionSuggestHandle } from "./ComposerExpressionSuggest";
import { useExpressions } from "./context";
import { suggestIndexOf } from "./suggestMemory";
import { useExpressionSuggest } from "./useExpressionSuggest";

// =============================================================================
// 추천 줄과 입력칸을 잇는다 (#8109). 채널 입력창과 스레드 입력창이 이 훅 하나를 같이 쓴다: 고르기 · 치우면 글 되돌리기 · ↑ 로 들어가기 · 한글 조합.
//
// 한글은 마지막 글자가 **늘 조합 중**이라 두 가지를 따로 챙긴다.
//   · ↑: 조합이 열려 있으면 조합이 끝나는 대로 줄로 옮긴다. 엔진마다 차례가 다르다 — Chromium 은 keydown 뒤에 `compositionend` 가 오고, WebKit 은 먼저 온다(그때는
//     곧바로 옮긴다). 끝났다는 신호가 안 오면 잠깐 기다렸다 옮긴다(초점이 나가면 조합도 끝난다). 일본어·중국어 조합의 ↑ 는 후보 창의 것이라 가져오지 않는다.
//   · 고르기: 조합을 먼저 끝내고(초점을 뺐다 돌린다) 글을 지운다. 그러지 않으면 입력기가 마지막 글자를 빈 칸에 다시 넣는다. 그래도 늦게 오는 것은 `onChange` 가 버린다.
// =============================================================================

const HANGUL = /^[\u1100-\u11ff\u3130-\u318f\ua960-\ua97f\uac00-\ud7ff]+$/u;
/** ↑ 뒤에 조합이 끝났다는 신호를 기다리는 시간(밀리초). */
const COMPOSITION_END_WAIT_MS = 80;
/** 그림을 고르며 지운 글을 입력기가 되살리려는 늦은 입력으로 볼 시간(밀리초). */
const LATE_COMMIT_MS = 200;

export interface ComposerSuggest {
  /** `<ComposerExpressionSuggest>` 에 그대로 넘긴다. */
  row: ComposerExpressionSuggestProps;
  rowRef: RefObject<ExpressionSuggestHandle>;
  /** `composerKeyIntent` 에 더할 상태. */
  keys: () => { suggestOpen: boolean; hangulComposing: boolean };
  /** 추천 줄의 키 뜻이면 처리하고 참. */
  handleIntent: (intent: ComposerKeyIntent) => boolean;
  /** 입력칸의 `onChange` 첫머리에서 부른다. 참이면 버릴 입력이다: 글을 바꾸지 않는다. */
  onChange: (event: ChangeEvent<HTMLTextAreaElement>) => boolean;
  /** 입력칸의 `onKeyDown` 첫머리에서 부른다. */
  onKeyDown: () => void;
  onBlur: () => void;
  onCompositionStart: () => void;
  onCompositionUpdate: (event: CompositionEvent<HTMLTextAreaElement>) => void;
  onCompositionEnd: () => void;
  /** 미리 본 그림을 치운다(✕·Esc). 그 그림이 글을 바꾼 것이었으면 글이 돌아온다. */
  dismissPreview: () => void;
  /** 이모티콘 창을 열 때 검색칸에 채울 말: 방금 친 낱말. 이모티콘이 될 만한 말이 아니면 빈 글이다. */
  wordHere: () => string;
  /** 보관함에 새 그림이 들어왔다: 방금 친 글을 다시 읽는다. */
  reread: () => void;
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
}): ComposerSuggest {
  const suggest = useExpressionSuggest({ workspaceId, channelId, rootId, text, enabled });
  const { cache } = useExpressions();
  const rowRef = useRef<ExpressionSuggestHandle>(null);
  const composing = useRef(false);
  const hangul = useRef(false);
  /** ↑ 를 눌러 조합이 끝나기를 기다리는 중이면 그 예약. */
  const waiting = useRef<number | null>(null);
  const caret = useRef<readonly [number, number] | null>(null);
  const cleared = useRef<{ text: string; at: number } | null>(null);
  /** 그림으로 바꾼 글. 그 그림을 치우면 돌려놓는다. */
  const taken = useRef<{ id: string; text: string } | null>(null);
  const openRef = useRef(suggest.open);
  openRef.current = suggest.open;

  const stopWaiting = () => {
    if (waiting.current !== null) window.clearTimeout(waiting.current);
    waiting.current = null;
  };
  useEffect(() => stopWaiting, []);
  // 보냈거나 치웠거나 다른 그림으로 바꿨으면 그 글은 잊는다.
  const pendingId = pending?.id ?? null;
  useEffect(() => {
    if (taken.current !== null && taken.current.id !== pendingId) taken.current = null;
  }, [pendingId]);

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
  const dismiss = () => {
    suggest.close();
    toInput();
  };

  const pick = (item: Expression) => {
    const input = inputRef.current;
    if (composing.current) input?.blur();
    composing.current = false;
    const now = input?.value ?? text;
    suggest.pick(item.id);
    caret.current = null;
    if (isKeywordOnlyInput(now, item)) {
      taken.current = { id: item.id, text: now };
      cleared.current = { text: now, at: performance.now() };
      replaceValue("", 0);
    }
    setPending(item);
    input?.focus();
  };

  return {
    rowRef,
    row: {
      items: suggest.items,
      muted: suggest.muted,
      onPick: pick,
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
    keys: () => ({ suggestOpen: suggest.open, hangulComposing: hangul.current }),
    handleIntent: (intent) => {
      if (intent === "suggest-dismiss") {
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
      if (value.trim() !== "") taken.current = null;
      suggest.typed(value, selectionStart);
      return false;
    },
    onKeyDown: () => {
      if (waiting.current === null) return;
      stopWaiting();
      suggest.freeze(false);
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
    dismissPreview: () => {
      const back = taken.current;
      taken.current = null;
      if (back !== null && back.id === pendingId && text === "") replaceValue(back.text, back.text.length);
      setPending(null);
      inputRef.current?.focus();
    },
    wordHere: () => (enabled ? (expressionWordAt(text, inputRef.current?.selectionStart, suggestIndexOf(cache.items)) ?? "") : ""),
    reread: suggest.reread,
  };
}

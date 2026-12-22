import {EXPRESSION_SUGGEST_LIMIT} from '@momo/core/features/expressions/suggest';
import {indexExpressionSuggest, type ExpressionSuggestIndex} from '@momo/core/features/expressions/suggestMeaning';
import {initialExpressionSuggestPace, type ExpressionSuggestPace} from '@momo/core/features/expressions/suggestPace';
import type {Expression} from '@momo/core/features/expressions/types';

// =============================================================================
// 추천 줄이 입력창보다 오래 쥐는 것 둘 - 폰 (#8110, 웹 `suggestMemory.ts` #8109 의 짝).
//
//   · 대화 하나의 기억: 끈 뜻 · 내리 안 고른 수 · 그 사람 타자 간격 · 뜻마다 고른 그림. 대화를 옮기거나 스레드를 닫았다 열어도 남고, 그 대화의 스레드도 같은 대화로 친다
//     (대화에서 끈 말이 그 스레드에서 다시 뜨지 않게). 앱을 다시 켜면 풀린다. **친 글은 담지 않는다.**
//   · 보관함 색인: 같은 보관함이면 두 입력창(대화·스레드)이 하나를 나눠 쓴다.
// =============================================================================

type Kept = Pick<ExpressionSuggestPace<Expression>, 'off' | 'ignored' | 'pace'>;
interface Memory extends Kept {
  /** 뜻 → 고른 그림의 id(최근에 고른 것이 앞). */
  picked: Readonly<Record<string, readonly string[]>>;
}

const memories = new Map<string, Memory>();

export function suggestMemory(scope: string): Memory {
  const known = memories.get(scope);
  if (known) return known;
  const {off, ignored, pace} = initialExpressionSuggestPace<Expression>();
  return {off, ignored, pace, picked: {}};
}

export function keepSuggestMemory(scope: string, {off, ignored, pace}: Kept): void {
  memories.set(scope, {...suggestMemory(scope), off, ignored, pace});
}

/** 이 뜻으로 이 그림을 골랐다: 다음에 같은 뜻이면 앞에 선다. */
export function keepSuggestPick(scope: string, meaning: string, id: string): void {
  const memory = suggestMemory(scope);
  const before = (memory.picked[meaning] ?? []).filter(other => other !== id);
  memories.set(scope, {...memory, picked: {...memory.picked, [meaning]: [id, ...before].slice(0, EXPRESSION_SUGGEST_LIMIT)}});
}

const indexes = new WeakMap<readonly Expression[], ExpressionSuggestIndex<Expression>>();

export function suggestIndexOf(items: readonly Expression[]): ExpressionSuggestIndex<Expression> {
  const known = indexes.get(items);
  if (known) return known;
  const made = indexExpressionSuggest(items);
  indexes.set(items, made);
  return made;
}

/** 시험 사이에 기억을 비운다. */
export function resetSuggestMemoryForTest(): void {
  memories.clear();
}

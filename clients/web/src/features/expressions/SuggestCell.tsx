import { forwardRef } from "react";
import { ArrowUp } from "lucide-react";
import type { Expression } from "@momo/core/features/expressions/types";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { ExpressionImage } from "./ExpressionImage";

export interface ExpressionSuggestHandle {
  /** 탭 정거장(기억해 둔 단추, 처음엔 고른 그림이나 첫 그림)으로 포커스를 옮긴다. */
  focus: () => void;
}

/** 추천 줄과 「비슷한 것」의 칸 하나. 고른 칸은 테두리가 서고 작은 ↑ 가 붙는다: 한 번 더 누르면 보낸다. */
export const SuggestCell = forwardRef<HTMLButtonElement, {
  item: Expression;
  chosen: boolean;
  tabIndex: number;
  testId?: string;
  onFocus: () => void;
  /** `cell` 은 그림이 자라 나올 자리이고, `byKey` 는 Enter·Space 로 눌렀는가다. */
  onPick: (item: Expression, cell: HTMLElement, byKey: boolean) => void;
}>(function SuggestCell({ item, chosen, tabIndex, testId, onFocus, onPick }, ref) {
  const formatMessage = useFormatMessage();
  return (
    <button
      ref={ref}
      type="button"
      tabIndex={tabIndex}
      aria-pressed={chosen}
      aria-label={formatMessage(chosen ? "expressions.suggest.sendAgain" : "expressions.suggest.pick", { name: item.displayName })}
      data-testid={testId}
      data-expression-id={item.id}
      className="expression-suggest-cell motion-item-fade relative flex items-center justify-center overflow-hidden rounded-lg press hover:bg-surface-hover focus-visible:focus-ring"
      onFocus={onFocus}
      onClick={(event) => onPick(item, event.currentTarget, event.detail === 0)}
    >
      <ExpressionImage item={item} size="medium" still />
      {chosen && (
        <span aria-hidden="true" className="expression-suggest-send flex items-center justify-center rounded-full bg-signal text-on-signal ring-2 ring-surface-raised">
          <ArrowUp className="size-3" />
        </span>
      )}
    </button>
  );
});

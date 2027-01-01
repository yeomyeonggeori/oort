import { forwardRef, useImperativeHandle, useRef, useState, type KeyboardEvent } from "react";
import { Search, X } from "lucide-react";
import { isComposingEvent, suggestRowKey } from "@momo/core/features/chat/composerKeys";
import { moveGridPosition } from "@momo/core/features/expressions/gridSections";
import type { Expression } from "@momo/core/features/expressions/types";
import { IconButton } from "@/design/ui/icon-button";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { SuggestCell, type ExpressionSuggestHandle } from "./SuggestCell";

// 고른 그림과 비슷한 것 (#8110): 같은 뜻의 그림을 줄이 있던 자리에서 위로 펼친다. 칸은 추천 줄과 같은 부품이라 다른 것을 누르면 바뀌고 고른 것을 한 번 더 누르면 보낸다.
// 키보드: 탭 정거장이 하나이고 방향키로 격자를 움직인다. Esc 와 ✕ 는 접고 입력칸으로 돌아간다.

export const ComposerExpressionSimilar = forwardRef<ExpressionSuggestHandle, {
  word: string;
  items: readonly Expression[];
  chosenId: string | null;
  onPick: (item: Expression, cell: HTMLElement, byKey: boolean) => void;
  onClose: () => void;
  onDismiss: () => void;
  testId: string;
}>(function ComposerExpressionSimilar({ word, items, chosenId, onPick, onClose, onDismiss, testId }, ref) {
  const formatMessage = useFormatMessage();
  const grid = useRef<HTMLDivElement>(null);
  const [remembered, setRemembered] = useState<string | null>(null);
  const at = Math.max(0, items.findIndex((item) => item.id === (remembered ?? chosenId)));
  const cells = () => [...(grid.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
  useImperativeHandle(ref, () => ({ focus: () => cells()[at]?.focus() }));
  const itemTestId = `${testId}-item`;
  const closeTestId = `${testId}-close`;

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const plain = { key: event.key, shiftKey: event.shiftKey, metaKey: event.metaKey, ctrlKey: event.ctrlKey, altKey: event.altKey, repeat: event.repeat, composing: isComposingEvent(event.nativeEvent) };
    const intent = suggestRowKey(plain);
    if (intent?.held || intent?.dismiss) {
      event.preventDefault();
      event.stopPropagation();
      if (intent.dismiss) onDismiss();
      return;
    }
    if (!grid.current?.contains(event.target as Node)) return;
    const columns = getComputedStyle(grid.current).gridTemplateColumns.split(" ").length;
    const next = moveGridPosition([items.length], { section: 0, index: at }, event.key, columns);
    if (next === null) return;
    event.preventDefault();
    cells()[next.index]?.focus();
  };

  return (
    <section
      aria-label={formatMessage("expressions.suggest.similar")}
      data-testid={testId}
      className="expression-suggest-away motion-float-enter pointer-events-auto flex w-full flex-col rounded-2xl border border-line bg-surface-raised shadow-lg"
      onKeyDown={onKeyDown}
      onMouseDown={(event) => event.preventDefault()}
    >
      <header className="flex items-center gap-2 py-1 pr-2 pl-4">
        <Search className="size-4 shrink-0 text-ink-muted" aria-hidden="true" />
        <b className="min-w-0 flex-1 truncate text-body font-semibold text-ink">{word}</b>
        <IconButton size="sm" label={formatMessage("expressions.sheet.close")} className="tap-target text-ink-muted hover:text-ink" data-testid={closeTestId} onClick={onClose}>
          <X className="size-4" aria-hidden="true" />
        </IconButton>
      </header>
      <div ref={grid} role="group" aria-label={word} className="expression-similar-grid grid overflow-y-auto px-3 pb-3">
        {items.map((item, index) => (
          <SuggestCell key={item.id} item={item} chosen={item.id === chosenId} tabIndex={index === at ? 0 : -1} testId={itemTestId} onFocus={() => setRemembered(item.id)} onPick={onPick} />
        ))}
      </div>
    </section>
  );
});

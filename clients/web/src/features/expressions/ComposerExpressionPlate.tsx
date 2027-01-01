import { useLayoutEffect, useRef, type KeyboardEvent } from "react";
import { Search, Star, X } from "lucide-react";
import { isComposingEvent, suggestRowKey } from "@momo/core/features/chat/composerKeys";
import { isExpressionFavorite } from "@momo/core/features/expressions/favorites";
import type { Expression } from "@momo/core/features/expressions/types";
import { cn } from "@/design/lib/cn";
import { IconButton } from "@/design/ui/icon-button";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { ExpressionImage } from "./ExpressionImage";
import { useExpressions } from "./context";

// =============================================================================
// 보내려고 고른 이모티콘 (#8110, 앞 판 #5453 · #5487 의 줄 안 카드를 대신한다).
//
// 대화와 확실히 갈리는 어두운 반투명 판에 그림이 판보다 조금 크게 선다(움직임 그대로, 동작 줄이기면 멈춘 그림: `ExpressionImage`). 단추는 셋이다: ☆ 즐겨찾기 · ✕ 그림 빼기 ·
// 돋보기(비슷한 것). 글은 없고 이름은 낭독에만 있다. 대화 위에 떠 있어 서고 져도 대화와 입력창이 움직이지 않는다(자리는 `ComposerExpressionSuggest` 가 준다).
//
// 줄에서 골랐으면 그림이 그 칸에서 자란다(`from`: 누른 그림의 화면 상자). 고른 그림이 그 사이에 숨겨졌거나 지워졌으면(`gone`) 그림 자리에 한 문장이 선다 - 보내기는 막힌다.
// =============================================================================

/** 칸에서 자라는 시간(밀리초). 모션 사다리의 「보통」이다. */
const GROW_MS = 240;
const GROW_EASING = "cubic-bezier(0.23, 1, 0.32, 1)";

export function ComposerExpressionPlate({
  expression,
  gone,
  from,
  similarOpen,
  onDrop,
  onSimilar,
  onDismiss,
  testId,
}: {
  expression: Expression;
  /** 고른 표현이 더는 쓸 수 없다(숨김·삭제). 그림 대신 한 문장을 보이고 ✕ 로 치우게 한다. */
  gone: boolean;
  /** 누른 칸의 그림이 있던 자리. 한 번 쓰고 비운다. */
  from: { current: DOMRect | null };
  similarOpen: boolean;
  onDrop: () => void;
  /** 비슷한 것을 펼치고 접는다. 모을 것이 없으면 주지 않고, 그때는 단추가 없다. */
  onSimilar?: (on: boolean) => void;
  /** 판 안의 Esc. */
  onDismiss: () => void;
  testId: string;
}) {
  const formatMessage = useFormatMessage();
  const { store, favorites } = useExpressions();
  const picture = useRef<HTMLDivElement>(null);
  const favorite = isExpressionFavorite(favorites, expression.id);
  // 파생 열쇠는 JSX 밖에서 만든다: 직접 문구 장부는 JSX 표현식 안의 문자열 조각을 문구로 센다.
  const cancelTestId = `${testId}-cancel`;
  const goneTestId = `${testId}-gone`;
  const favoriteTestId = `${testId}-favorite`;
  const similarTestId = `${testId}-similar`;

  useLayoutEffect(() => {
    const start = from.current;
    from.current = null;
    const node = picture.current;
    if (start === null || node === null || typeof node.animate !== "function" || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const end = node.getBoundingClientRect();
    if (end.width === 0) return;
    const x = start.left + start.width / 2 - end.left - end.width / 2;
    const y = start.top + start.height / 2 - end.top - end.height / 2;
    node.animate([{ transform: `translate(${x}px, ${y}px) scale(${start.width / end.width})` }, { transform: "none" }], { duration: GROW_MS, easing: GROW_EASING });
  }, [expression.id, from]);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const { key, shiftKey, metaKey, ctrlKey, altKey } = event;
    if (!suggestRowKey({ key, shiftKey, metaKey, ctrlKey, altKey, composing: isComposingEvent(event.nativeEvent) })?.dismiss) return;
    event.preventDefault();
    event.stopPropagation();
    onDismiss();
  };
  return (
    <div
      role="group"
      aria-label={formatMessage("expressions.preview.group")}
      className="expression-plate motion-fast-enter pointer-events-auto relative self-center rounded-2xl"
      data-testid={testId}
      onKeyDown={onKeyDown}
      onMouseDown={(event) => event.preventDefault()}
    >
      {gone ? (
        <p role="alert" className="expression-plate-gone text-center text-meta" data-testid={goneTestId}>
          {formatMessage("expressions.sheet.unavailable")}
        </p>
      ) : (
        <div ref={picture} className="expression-plate-picture">
          <ExpressionImage key={expression.id} item={expression} size="large" />
        </div>
      )}
      {!gone && (
        <IconButton
          size="sm"
          tooltipPortal
          label={formatMessage(favorite ? "expressions.picker.favoriteRemove" : "expressions.picker.favoriteAdd")}
          aria-pressed={favorite}
          data-testid={favoriteTestId}
          className="expression-plate-button expression-hit relative"
        tooltipClassName="expression-plate-corner top-corner left-corner"
          onClick={() => store?.toggleFavorite(expression.id)}
        >
          <Star className={cn("size-4", favorite && "fill-current")} aria-hidden="true" />
        </IconButton>
      )}
      <IconButton
        size="sm"
        tooltipPortal
        label={formatMessage("expressions.preview.cancel", { name: expression.displayName })}
        data-testid={cancelTestId}
        className="expression-plate-button expression-hit relative"
        tooltipClassName="expression-plate-corner top-corner right-corner"
        onClick={onDrop}
      >
        <X className="size-4" aria-hidden="true" />
      </IconButton>
      {!gone && onSimilar !== undefined && (
        <IconButton
          size="sm"
          tooltipPortal
          label={formatMessage("expressions.suggest.similar")}
          aria-expanded={similarOpen}
          data-testid={similarTestId}
          className="expression-plate-button expression-hit relative"
        tooltipClassName="expression-plate-corner bottom-corner left-corner"
          onClick={() => onSimilar(!similarOpen)}
        >
          <Search className="size-4" aria-hidden="true" />
        </IconButton>
      )}
    </div>
  );
}

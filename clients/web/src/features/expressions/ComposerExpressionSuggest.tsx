import { forwardRef, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type PointerEvent } from "react";
import { ArrowLeftRight, X } from "lucide-react";
import { isComposingEvent, suggestRowKey } from "@momo/core/features/chat/composerKeys";
import type { Expression } from "@momo/core/features/expressions/types";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { IconButton } from "@/design/ui/icon-button";
import { moveTarget } from "@/features/attachments/trayModel";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { ComposerExpressionPlate } from "./ComposerExpressionPlate";
import { ComposerExpressionSimilar } from "./ComposerExpressionSimilar";
import { ExpressionImage } from "./ExpressionImage";
import { SuggestCell, type ExpressionSuggestHandle } from "./SuggestCell";

export type { ExpressionSuggestHandle };

// =============================================================================
// 입력창 위의 이모티콘 추천 줄과 고른 그림 (#5476 → #8109 → #8110). 폭 전체인 알약 하나에 왼쪽부터 ⇄(다음 다섯) · 그림 다섯 칸 · 세로줄 · ✕ 가 선다. 안내 글이 없다(이름은
// 낭독용 aria-label 에만). 언제 뜨고 지는지·고른 뒤 남는지는 코어 `suggestPace` 와 `useExpressionSuggest` 가, 고르기와 입력칸의 키는 `useComposerSuggest` 가 정한다.
// 이 파일이 더하는 것은 자리·크게 보기·키보드다.
//
// 고른 뒤: 그림이 줄 위의 어두운 판에 크게 서고(`ComposerExpressionPlate`) **줄은 남는다**. 다른 칸을 누르면 바로 바뀌고, 고른 칸을 한 번 더 누르면 보낸다. 돋보기를 누르면 줄이 있던
// 자리에서 비슷한 것이 펼쳐진다(`ComposerExpressionSimilar`).
//
// 자리: 입력창 한 벌(독)의 **첫 자식**인 높이 0 의 `relative` 상자 위에 절대 위치로 선다(#5489 H1). 흐름에 자리를 먹지 않아 줄과 판이 서고 져도 입력창과 대화가 0px 움직이고,
// 독 안의 다른 줄(레일·예약 배너·링크 카드)을 덮지 않는다. 좌우는 입력 카드의 가장자리다(`expressions.css`). ⇄ 가 없을 때도 그 자리를 비워 두어 칸과 ✕ 가 늘 같은 곳에 선다.
//
// 크게 보기: 줄의 그림은 멈춰 있고, 포인터를 올려 두거나 초점이 가면 그 위에 크게 움직인다(동작 줄이기에서는 멈춘 그림: `ExpressionImage`). 보기만 하는 것이라 누를 수도
// 읽을 것도 없다(`inert`). 고른 그림이 이미 크게 서 있으면 뜨지 않는다. **가만히 있던 포인터 밑에 줄이 뜬 것은 올린 것이 아니다**: 줄이 뜬 뒤 포인터가 움직였을 때부터 센다.
//
// ✕ 는 이 대화에서 비슷한 말까지 끈다. 5초 동안 「되돌리기」가 같은 자리에 선다(계속 쳐도 남는다).
//
// 키보드: 줄은 도구줄이고 탭 정거장이 하나다(로빙, 처음은 고른 그림이나 첫 그림). ← → Home End 로 움직이고, Enter 는 그 단추 누르기, ↓ 는 입력칸으로, Esc 는 고른 그림 빼기 다음
// 줄 닫기다. 키 이름은 코어 `suggestRowKey` 가 읽는다. 포커스가 입력창 밖으로 나가면 줄은 CSS 로 물러났다가 돌아오면 다시 선다. 고른 그림은 남는다: 보낼 것이 안 보이면 안 된다.
// =============================================================================

export interface ComposerExpressionSuggestProps {
  /** 지금 줄에 선 그림들(1~5). */
  items: readonly Expression[];
  /** 넘길 묶음이 더 있다. */
  turns: boolean;
  /** 보내려고 고른 그림. 없으면 `null`. */
  picked: Expression | null;
  /** 고른 그림을 더는 쓸 수 없다(숨김·삭제). */
  gone: boolean;
  /** 고른 그림과 비슷한 것. */
  similar: { word: string; items: readonly Expression[] } | null;
  similarOpen: boolean;
  /** 방금 끈 낱말(되돌릴 수 있는 동안). */
  muted: string | null;
  /** 그림을 눌렀다. 고른 칸이면 보내기다. `byKey`: Enter·Space 로 눌렀다. */
  onPick: (item: Expression, byKey: boolean) => void;
  /** ⇄: 다음 다섯. */
  onTurn: () => void;
  /** 판의 ✕: 고른 그림을 뺀다. */
  onDrop: () => void;
  onSimilar: (on: boolean) => void;
  onMute: () => void;
  onUnmute: () => void;
  /** Esc. */
  onDismiss: () => void;
  /** ↓: 줄을 닫지 않고 입력칸으로 돌아간다. */
  onReturn: () => void;
  /** 줄에 손·초점이 있다/없다. */
  onHold: (on: boolean) => void;
}

const NONE: readonly Expression[] = [];
/** 올려 둔 것으로 보기까지(밀리초). 지나가는 포인터에 크게 보기가 번쩍이지 않는다. 이미 보고 있으면 옆 칸은 바로다. */
const PEEK_DELAY_MS = 220;
/** 포인터가 이만큼 움직여야 사람이 움직인 것이다(px). */
const POINTER_SLOP = 3;
/** 지는 움직임이 끝났다는 신호가 안 올 때 걷는 시간(밀리초). */
const LEAVE_FALLBACK_MS = 400;

export const ComposerExpressionSuggest = forwardRef<ExpressionSuggestHandle, ComposerExpressionSuggestProps & { testId?: string }>(function ComposerExpressionSuggest(
  { items, turns, picked, gone, similar, similarOpen, muted, onPick, onTurn, onDrop, onSimilar, onMute, onUnmute, onDismiss, onReturn, onHold, testId = "composer-expression-suggest" },
  ref
) {
  const formatMessage = useFormatMessage();
  const turnStop = useId();
  const muteStop = useId();
  const anchor = useRef<HTMLDivElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const stops = useRef(new Map<string, HTMLButtonElement>());
  const [remembered, setRemembered] = useState<string | null>(null);
  const [peeked, setPeeked] = useState<string | null>(null);
  const peekTimer = useRef<number | undefined>(undefined);
  /** 누른 칸의 그림이 있던 자리. 판의 그림이 여기서 자란다. */
  const from = useRef<DOMRect | null>(null);
  const panel = useRef<ExpressionSuggestHandle>(null);
  const pointer = useRef<{ x: number; y: number; moved: boolean } | null>(null);

  // 줄이 지는 동안에는 마지막 그림이 그대로 서서 옅어진다(누를 수 없고 낭독에서도 빠진다).
  const [held, setHeld] = useState<readonly Expression[]>(items);
  if (items.length > 0 && items !== held) setHeld(items);
  const open = items.length > 0;
  const leaving = !open && held.length > 0;
  const shown = open ? items : held;

  const ids = [...(turns ? [turnStop] : []), ...shown.map((item) => item.id), muteStop];
  const chosenId = picked?.id ?? null;
  const stop = [remembered, chosenId].find((id) => id !== null && ids.includes(id)) ?? shown[0]?.id ?? muteStop;
  const unfolded = similarOpen && similar !== null && picked !== null;
  const peek = open && picked === null ? (items.find((item) => item.id === peeked) ?? null) : null;
  // 파생 열쇠는 JSX 밖에서 만든다: 직접 문구 장부는 JSX 표현식 안의 문자열 조각을 문구로 센다.
  const rowTestId = open ? testId : undefined;
  const itemTestId = open ? `${testId}-item` : undefined;
  const muteTestId = open ? `${testId}-mute` : undefined;
  const anchorTestId = `${testId}-anchor`;
  const undoTestId = `${testId}-undo`;
  const turnTestId = open ? `${testId}-turn` : undefined;
  const similarTestId = `${testId}-similar`;
  const plateTestId = testId.replace(/suggest$/u, "preview");
  const motion = open ? "motion-float-enter" : "motion-float-exit";
  const register = (id: string) => (node: HTMLButtonElement | null) => {
    if (node) stops.current.set(id, node);
    else stops.current.delete(id);
  };

  useImperativeHandle(ref, () => ({
    focus: () => {
      if (panel.current) panel.current.focus();
      else stops.current.get(stop)?.focus();
    },
  }));
  const pick = (item: Expression, cell: HTMLElement, byKey: boolean) => {
    from.current = cell.querySelector(".expression-image")?.getBoundingClientRect() ?? null;
    stopPeek();
    onPick(item, byKey);
  };

  const stopPeek = () => {
    window.clearTimeout(peekTimer.current);
    setPeeked(null);
  };
  useEffect(() => () => window.clearTimeout(peekTimer.current), []);

  useLayoutEffect(() => {
    const node = row.current;
    if (!node) return undefined;
    node.inert = leaving;
    if (!leaving) return undefined;
    pointer.current = null;
    window.clearTimeout(peekTimer.current);
    setPeeked(null);
    setRemembered(null);
    // 초점이 줄 안에 있는데 줄이 졌으면(연결이 끊김 따위) 입력칸이 받는다.
    if (node.contains(document.activeElement)) onReturn();
    const gone = window.setTimeout(() => setHeld(NONE), LEAVE_FALLBACK_MS);
    return () => window.clearTimeout(gone);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 지기 시작하는 순간에만
  }, [leaving]);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const intent = suggestRowKey({
      key: event.key,
      shiftKey: event.shiftKey,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      repeat: event.repeat,
      composing: isComposingEvent(event.nativeEvent),
    });
    if (intent === null) return;
    event.preventDefault();
    event.stopPropagation();
    if (intent.held) return;
    if (intent.dismiss) return onDismiss();
    if (intent.toInput) return onReturn();
    const at = ids.find((id) => stops.current.get(id) === event.target) ?? stop;
    if (intent.move === undefined) return;
    const target = moveTarget(ids, at, intent.move);
    if (target !== null) stops.current.get(target)?.focus();
  };

  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    if (event.pointerType !== "mouse" || !open) return;
    const at = (pointer.current ??= { x: event.clientX, y: event.clientY, moved: false });
    if (!at.moved && Math.hypot(event.clientX - at.x, event.clientY - at.y) < POINTER_SLOP) return;
    const first = !at.moved;
    at.moved = true;
    if (first) onHold(true);
    const over = (event.target as Element).closest<HTMLElement>("[data-expression-id]")?.dataset.expressionId ?? null;
    if (over === null) return stopPeek();
    if (over === peeked) return;
    window.clearTimeout(peekTimer.current);
    if (peeked !== null) setPeeked(over);
    else peekTimer.current = window.setTimeout(() => setPeeked(over), PEEK_DELAY_MS);
  };
  const onPointerLeave = () => {
    pointer.current = null;
    stopPeek();
    if (!row.current?.contains(document.activeElement)) onHold(false);
  };
  const onFocus = (event: FocusEvent<HTMLElement>) => {
    onHold(true);
    window.clearTimeout(peekTimer.current);
    setPeeked((event.target as HTMLElement).dataset.expressionId ?? null);
  };
  const onBlur = (event: FocusEvent<HTMLElement>) => {
    if (row.current?.contains(event.relatedTarget)) return;
    stopPeek();
    if (pointer.current?.moved !== true) onHold(false);
  };

  if (shown.length === 0 && muted === null && picked === null) return null;
  return (
    <div ref={anchor} className="expression-suggest-anchor relative" data-testid={anchorTestId} data-dock-bare="" data-picked={picked !== null || undefined}>
      <div className="pointer-events-none absolute bottom-full left-0 mb-2 flex w-full flex-col items-start gap-2">
        {muted !== null && (
          <div
            data-testid={undoTestId}
            className="expression-suggest-away motion-float-enter pointer-events-auto flex h-control-lg max-w-full items-center gap-1 rounded-full border border-line bg-surface-raised pr-1 pl-4 text-body shadow-lg"
            onMouseDown={(event) => event.preventDefault()}
          >
            <span role="status" className="min-w-0 truncate">
              {formatMessage("expressions.suggest.muted", { word: muted })}
            </span>
            <Button type="button" variant="ghost" size="sm" onClick={onUnmute}>
              {formatMessage("expressions.suggest.unmute")}
            </Button>
          </div>
        )}
        {picked !== null && (
          <ComposerExpressionPlate
            expression={picked}
            gone={gone}
            from={from}
            similarOpen={unfolded}
            onDrop={onDrop}
            onDismiss={onDismiss}
            onSimilar={similar !== null && similar.items.length > 1 ? onSimilar : undefined}
            testId={plateTestId}
          />
        )}
        {unfolded && (
          <ComposerExpressionSimilar ref={panel} word={similar.word} items={similar.items} chosenId={chosenId} onPick={pick} onClose={() => onSimilar(false)} onDismiss={onDismiss} testId={similarTestId} />
        )}
        {shown.length > 0 && !unfolded && (
          // 줄 한 벌이 한 컨트롤이다: 누른 단추가 입력칸의 캐럿과 선택을 뺏지 않게 마우스를 누르는 순간의 포커스 이동을 막는다(멘션 목록 행과 같은 규율).
          <div
            ref={row}
            role="toolbar"
            aria-label={formatMessage("expressions.suggest.group")}
            aria-orientation="horizontal"
            aria-hidden={leaving || undefined}
            data-testid={rowTestId}
            className={cn(
              "expression-suggest-row expression-suggest-away flex w-full items-center rounded-full border border-line bg-surface-raised px-1 shadow-lg",
              open && "pointer-events-auto",
              motion
            )}
            onKeyDown={onKeyDown}
            onMouseDown={(event) => event.preventDefault()}
            onPointerMove={onPointerMove}
            onPointerLeave={onPointerLeave}
            onFocus={onFocus}
            onBlur={onBlur}
            onAnimationEnd={(event) => {
              if (leaving && event.target === event.currentTarget) setHeld(NONE);
            }}
          >
            <span className="expression-suggest-end">
              {turns && (
                <IconButton
                  ref={register(turnStop)}
                  tabIndex={stop === turnStop ? 0 : -1}
                  label={formatMessage("expressions.suggest.next")}
                  data-testid={turnTestId}
                  className="expression-hit relative text-ink-muted hover:text-ink"
                  onFocus={() => setRemembered(turnStop)}
                  onClick={onTurn}
                >
                  <ArrowLeftRight className="size-4" aria-hidden="true" />
                </IconButton>
              )}
            </span>
            <div className="flex min-w-0 flex-1 items-center justify-center">
              {shown.map((item) => (
                <SuggestCell
                  key={item.id}
                  ref={register(item.id)}
                  item={item}
                  chosen={item.id === chosenId}
                  tabIndex={stop === item.id ? 0 : -1}
                  testId={itemTestId}
                  onFocus={() => setRemembered(item.id)}
                  onPick={pick}
                />
              ))}
            </div>
            <span aria-hidden="true" className="expression-suggest-rule shrink-0 bg-line-strong" />
            <span className="expression-suggest-end">
              <IconButton
                ref={register(muteStop)}
                size="sm"
                tabIndex={stop === muteStop ? 0 : -1}
                label={formatMessage("expressions.suggest.muteSimilar")}
                data-testid={muteTestId}
                className="expression-hit relative bg-surface-hover text-ink"
                onFocus={() => setRemembered(muteStop)}
                onClick={onMute}
              >
                <X className="size-4" aria-hidden="true" />
              </IconButton>
            </span>
          </div>
        )}
      </div>
      {peek !== null && <Peek item={peek} anchor={anchor} cell={stops.current.get(peek.id)} testId={`${testId}-peek`} />}
    </div>
  );
});

/** 크게 보기. 칸의 바로 위 가운데에 서고 입력 카드의 좌우를 넘지 않는다. */
function Peek({ item, anchor, cell, testId }: { item: Expression; anchor: { readonly current: HTMLElement | null }; cell: HTMLElement | undefined; testId: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [readyId, setReadyId] = useState<string | null>(null);
  const ready = readyId === item.id;
  useLayoutEffect(() => {
    const node = box.current;
    if (!node) return;
    node.inert = true;
    if (!anchor.current || !cell) return;
    const base = anchor.current.getBoundingClientRect();
    const at = cell.getBoundingClientRect();
    const middle = at.left - base.left + at.width / 2 - node.offsetWidth / 2;
    node.style.left = `${Math.max(0, Math.min(base.width - node.offsetWidth, middle))}px`;
    node.style.bottom = `${base.bottom - at.top}px`;
  }, [anchor, cell]);
  return (
    <div ref={box} aria-hidden="true" data-testid={testId} data-ready={ready || undefined} className="expression-peek pointer-events-none absolute mb-3 rounded-2xl border border-line bg-surface-raised p-card shadow-lg motion-fast-enter">
      {/* 움직이는 원본이 오기 전에는 이미 받은 멈춘 그림이 같은 자리에 선다: 빈 카드가 번쩍이지 않는다. */}
      {!ready && <ExpressionImage key={`still:${item.id}`} item={item} size="medium" still />}
      <ExpressionImage key={item.id} item={item} size="large" onReady={() => setReadyId(item.id)} />
    </div>
  );
}

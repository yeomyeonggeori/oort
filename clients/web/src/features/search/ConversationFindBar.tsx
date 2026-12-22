import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ChevronDown, ChevronUp, Loader2, Search, X } from "lucide-react";
import {
  isComposingEvent,
  isWithinJustComposedWindow,
} from "@momo/core/features/chat/composerKeys";
import { SEARCH_MIN_CHARS } from "@momo/core/features/search/searchModel";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { useEscapeLayer } from "@/design/ui/escapeLayer";
import { IconButton } from "@/design/ui/icon-button";
import { Input } from "@/design/ui/input";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import type { FindController } from "./findController";

// =============================================================================
// 머리 아래에 서는 찾기 줄 (#6676, QA 시안 12-09 Q3 ①): 입력 · 「n / 전체」 · ↑ ↓ · 닫기. 대화와 스레드가 같은 부품이다.
//
//   - Enter · ↑ = 더 오래된 결과, Shift+Enter · ↓ = 더 최근 결과.
//   - Esc는 캐럿이 이 줄 안에 있을 때만 이 줄의 것이다(`useEscapeLayer`). 조합 중인 Esc는 공용 `Input`이 조합 취소로 쓴다.
//   - 끝에 닿은 단추는 `disabled`가 아니라 `aria-disabled`다: 누르던 단추가 초점을 잃으면 다음 Enter · Esc가 갈 곳이 없다.
// =============================================================================

const TEXT = {
  channel: { region: "search.find.openLabel", placeholder: "search.find.placeholderChannel" },
  dm: { region: "search.find.openLabel", placeholder: "search.find.placeholderDm" },
  thread: { region: "search.find.threadLabel", placeholder: "search.find.placeholderThread" },
} as const;

export function ConversationFindBar({
  scope,
  find,
}: {
  scope: keyof typeof TEXT;
  find: FindController;
}) {
  const formatMessage = useFormatMessage();
  const inputRef = useRef<HTMLInputElement>(null);
  const composedAt = useRef<number | null>(null);
  const [focusWithin, setFocusWithin] = useState(false);
  useEscapeLayer(focusWithin, find.close);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [find.focusNonce]);

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (isComposingEvent(event.nativeEvent)) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "Enter") {
      event.preventDefault();
      // WebKit은 조합을 끝낸 Enter를 조합이 끝난 **뒤의** 키로 준다. 그 Enter는 낱말을 맺은 것이지 옮기라는 말이 아니다.
      if (isWithinJustComposedWindow(composedAt.current, Date.now())) return;
      if (event.shiftKey) find.newer();
      else find.older();
    } else if (event.key === "ArrowUp" && !event.shiftKey) {
      event.preventDefault();
      find.older();
    } else if (event.key === "ArrowDown" && !event.shiftKey) {
      event.preventDefault();
      find.newer();
    }
  }

  const { phase, position, trouble } = find;
  const busy = phase === "searching" || find.moving;
  const placeholder = formatMessage(TEXT[scope].placeholder);
  const step = (label: string, enabled: boolean, run: () => void, testId: string, icon: ReactNode) => (
    <IconButton
      size="md"
      label={label}
      tooltipSide="bottom"
      aria-disabled={!enabled || undefined}
      onClick={() => enabled && run()}
      data-testid={testId}
      className="rounded-md text-ink-muted aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:bg-transparent"
    >
      {icon}
    </IconButton>
  );

  return (
    <div
      role="search"
      aria-label={formatMessage(TEXT[scope].region)}
      data-testid="find-bar"
      data-find-scope={scope}
      // 대화의 넓은 창에서는 머리 · 입력창과 같은 24 선에 선다(`timeline-inset`). 스레드 판의 머리는 16이다.
      className={cn("border-b border-line", scope !== "thread" && "timeline-inset")}
      onFocus={() => setFocusWithin(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusWithin(false);
      }}
    >
      <div className="flex flex-col gap-1 px-4 py-2">
      <div className="flex items-center gap-1">
        <div className="relative min-w-0 flex-1">
          <Search
            className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-ink-muted"
            aria-hidden="true"
          />
          <Input
            ref={inputRef}
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={find.query}
            onChange={(event) => find.setQuery(event.target.value)}
            onKeyDown={onKeyDown}
            onKeyUp={() => {
              composedAt.current = null;
            }}
            onCompositionEnd={() => {
              composedAt.current = Date.now();
            }}
            aria-label={placeholder}
            placeholder={placeholder}
            className="ps-8"
            data-testid="find-input"
          />
        </div>
        <div
          role="status"
          className="flex shrink-0 items-center gap-1 px-1 text-meta text-ink-muted"
          data-testid="find-status"
          data-phase={phase}
        >
          {busy && (
            <>
              <Loader2 className="size-4 spinner-busy" aria-hidden="true" data-testid="find-busy" />
              <span className="sr-only">
                {formatMessage(find.moving ? "search.find.seeking" : "search.find.loading")}
              </span>
            </>
          )}
          {phase === "tooShort" && formatMessage("search.find.shortHint", { count: SEARCH_MIN_CHARS })}
          {phase === "empty" && formatMessage("search.find.empty")}
          {position !== null && (
            <>
              <span aria-hidden="true" data-numeric data-testid="find-position">
                {formatMessage(
                  position.more ? "search.find.positionMore" : "search.find.position",
                  { index: String(position.index), total: String(position.total) }
                )}
              </span>
              <span className="sr-only">
                {formatMessage(
                  position.more ? "search.find.positionSpokenMore" : "search.find.positionSpoken",
                  { index: String(position.index), total: String(position.total) }
                )}
              </span>
            </>
          )}
        </div>
        {step(formatMessage("search.find.older"), find.canOlder, find.older, "find-older", (
          <ChevronUp className="size-4" aria-hidden="true" />
        ))}
        {step(formatMessage("search.find.newer"), find.canNewer, find.newer, "find-newer", (
          <ChevronDown className="size-4" aria-hidden="true" />
        ))}
        {step(formatMessage("search.find.close"), true, find.close, "find-close", (
          <X className="size-4" aria-hidden="true" />
        ))}
      </div>
      {trouble !== null && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 text-meta text-ink-muted"
          data-testid="find-trouble"
          data-trouble={trouble}
        >
          <span className="break-keep">{formatMessage(`search.find.${trouble}`)}</span>
          {(trouble === "error" || trouble === "seekFailed") && (
            <Button variant="secondary" size="sm" onClick={find.retry} data-testid="find-retry">
              {formatMessage("search.find.retry")}
            </Button>
          )}
        </div>
      )}
      </div>
    </div>
  );
}

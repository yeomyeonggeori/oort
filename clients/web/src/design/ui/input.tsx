import * as React from "react";
import {
  isComposingEvent,
  isWithinJustComposedWindow,
} from "@momo/core/features/chat/composerKeys";
import { cn } from "@/design/lib/cn";

interface InputCompositionState {
  composing: boolean;
  compositionEndedAt: number | null;
  escaped: boolean;
}

const inputCompositionStates = new WeakMap<HTMLInputElement, InputCompositionState>();
const escapeEventNow = new WeakMap<KeyboardEvent, number>();
let mountedInputCount = 0;
let escapeGuardInstalled = false;

/**
 * 한 번의 Esc 디스패치에서 층(`escapeLayer`)과 `Input` 가드가 같은 시각을 보게 묶는다(#6526).
 *
 * 두 리스너가 각자 `Date.now()`를 읽으면 창 경계(`JUST_COMPOSED_WINDOW_MS - 1` → `JUST_COMPOSED_WINDOW_MS`)에서
 * 층은 창 안으로 보고 물러나고 `Input`은 창 밖으로 보고 물러나 둘 다 처리하지 않는 틈이 생긴다.
 */
function nowForEscapeEvent(event: KeyboardEvent): number {
  const cached = escapeEventNow.get(event);
  if (cached !== undefined) return cached;
  const now = Date.now();
  escapeEventNow.set(event, now);
  return now;
}

/**
 * 공용 `Input`의 조합 중 Esc 가드 (#6127).
 *
 * 한글 등 입력기 조합 중에 Esc를 누르면 조합만 취소되고, 이 칸을 감싼 대화 상자·팝오버는
 * 닫히지 않아야 한다. Radix `DismissableLayer`는 `ownerDocument` 캡처 단계에서 Esc를 받으므로
 * `<input>`의 React `onKeyDown`에서 막으면 이미 늦다. `window` 캡처 단계에서 먼저 보고
 * 전파만 끊는다(`preventDefault`는 부르지 않아 입력기의 조합 취소는 그대로 돈다).
 * `stopImmediatePropagation`은 `stopPropagation`을 품으므로 한 줄이면 된다 — 둘을 같이 적으면
 * 한 줄을 지워도 시험이 안 깨지는 군더더기가 된다.
 *
 * 두 엔진 순서를 모두 덮는다(`composerKeys.ts`와 같은 이유):
 *   - Chromium/Gecko: `keydown(Escape, isComposing=true)` → `compositionend` → `keyup`
 *   - WebKit(Tauri WKWebView): `compositionend` → `keydown(Escape, isComposing=false)` → `keyup`
 */
/**
 * 지금 Esc 키 이벤트가 공용 `Input`의 IME 조합 취소용인가 (#6474).
 *
 * `window` 캡처 리스너가 둘 이상(`escapeLayer` · `Input` 가드) 붙을 때는 등록 순서에
 * 따라 층 리스너가 먼저 돌 수 있다. 층 리스너가 이 순수 조회 술어를 먼저 물어보면 어느
 * 쪽이 먼저 등록됐든 결과가 같다: `Input` 가드가 먼저면 전파를 끊고, 층 리스너가 먼저면
 * 물러난 뒤 `Input` 가드가 표지를 정리하며 전파를 끊는다.
 */
export function inputOwnsComposingEscape(event: KeyboardEvent): boolean {
  if (event.key !== "Escape") return false;
  const target = event.target;
  if (typeof HTMLInputElement === "undefined" || !(target instanceof HTMLInputElement)) {
    return false;
  }
  const state = inputCompositionStates.get(target);
  if (!state) return false;
  return (
    isComposingEvent(event) ||
    state.composing ||
    isWithinJustComposedWindow(state.compositionEndedAt, nowForEscapeEvent(event))
  );
}

function handleWindowKeyDownCapture(event: KeyboardEvent): void {
  const target = event.target;
  if (!(target instanceof HTMLInputElement)) return;
  const state = inputCompositionStates.get(target);
  if (!state) return;

  if (event.key !== "Escape") {
    state.compositionEndedAt = null;
    return;
  }

  if (isComposingEvent(event) || state.composing) {
    if (state.composing) state.escaped = true;
    state.compositionEndedAt = null;
    event.stopImmediatePropagation();
    return;
  }

  if (isWithinJustComposedWindow(state.compositionEndedAt, nowForEscapeEvent(event))) {
    state.compositionEndedAt = null;
    event.stopImmediatePropagation();
    return;
  }

  state.compositionEndedAt = null;
}

function registerInputCompositionGuard(node: HTMLInputElement): () => void {
  inputCompositionStates.set(node, {
    composing: false,
    compositionEndedAt: null,
    escaped: false,
  });
  mountedInputCount += 1;
  if (!escapeGuardInstalled && typeof window !== "undefined") {
    window.addEventListener("keydown", handleWindowKeyDownCapture, true);
    escapeGuardInstalled = true;
  }
  return () => {
    inputCompositionStates.delete(node);
    mountedInputCount = Math.max(0, mountedInputCount - 1);
    if (escapeGuardInstalled && mountedInputCount === 0 && typeof window !== "undefined") {
      window.removeEventListener("keydown", handleWindowKeyDownCapture, true);
      escapeGuardInstalled = false;
    }
  };
}

// `tap-target` (goal P3 1-4). `--spacing-control`은 32px이고 그 값은 옳다 —
// 포인터에게 32px 칸은 정확한 밀도이고, 그 토큰을 44px로 올리면 설정·에이전트
// 허브의 폼이 데스크탑에서 한 화면에 들어가지 않는다. 그래서 토큰이 아니라 **이
// 컨트롤**이 폭에 따라 자란다: `tap-target`은 600px 미만에서만 min-block-size를
// 44px로 세우므로(tokens.css) 넓은 창의 기하는 한 px도 움직이지 않는다.
//
// 입력 칸이 첫 번째인 이유: 로그인은 폰에서 가장 먼저 만나는 화면이고, 거기서
// 잘못 눌린 칸은 "이 앱은 내 손가락을 못 받는다"는 첫인상이 된다. WCAG 2.5.8
// AA(24×24)는 32px도 통과하지만 Apple HIG의 44pt는 통과하지 못한다.
//
// 새벽하늘 (ADR-0189 D6, DS2-1 #2713): 3:1 테두리(--line-strong)가 남는 유일한
// 컨트롤이 이 텍스트 입력 그릇이다. 기하는 시안 A 사이드바 검색 `.a-search`의
// 높이 36을 따르고, 반경은 웹 사다리의 「행·입력」 14다(시안 값 12는 사다리 밖).
export const Input = React.forwardRef<
  HTMLInputElement,
  React.InputHTMLAttributes<HTMLInputElement>
>(
  (
    {
      className,
      type,
      onCompositionStart,
      onCompositionEnd,
      onKeyUp,
      onBlur,
      onPointerDown,
      onClick,
      ...props
    },
    ref
  ) => {
    const localRef = React.useRef<HTMLInputElement | null>(null);

    React.useEffect(() => {
      const node = localRef.current;
      if (!node) return;
      return registerInputCompositionGuard(node);
    }, []);

    const setRef = React.useCallback(
      (node: HTMLInputElement | null) => {
        localRef.current = node;
        if (typeof ref === "function") {
          ref(node);
        } else if (ref) {
          ref.current = node;
        }
      },
      [ref]
    );

    const clearJustComposed = () => {
      const state = localRef.current ? inputCompositionStates.get(localRef.current) : undefined;
      if (state) state.compositionEndedAt = null;
    };

    return (
      <input
        type={type}
        ref={setRef}
        className={cn(
          "tap-target flex h-field w-full rounded-lg border border-line-strong bg-transparent px-3 py-1 text-label text-ink transition-colors placeholder:text-ink-muted focus-visible:focus-ring disabled:cursor-not-allowed disabled:opacity-50",
          className
        )}
        onCompositionStart={(event) => {
          const state = inputCompositionStates.get(event.currentTarget);
          if (state) {
            state.composing = true;
            state.compositionEndedAt = null;
            state.escaped = false;
          }
          onCompositionStart?.(event);
        }}
        onCompositionEnd={(event) => {
          const state = inputCompositionStates.get(event.currentTarget);
          if (state) {
            state.composing = false;
            if (state.escaped) {
              state.escaped = false;
              state.compositionEndedAt = null;
            } else {
              state.compositionEndedAt = Date.now();
            }
          }
          onCompositionEnd?.(event);
        }}
        onKeyUp={(event) => {
          clearJustComposed();
          onKeyUp?.(event);
        }}
        onBlur={(event) => {
          const state = inputCompositionStates.get(event.currentTarget);
          if (state) {
            state.composing = false;
            state.compositionEndedAt = null;
            state.escaped = false;
          }
          onBlur?.(event);
        }}
        onPointerDown={(event) => {
          clearJustComposed();
          onPointerDown?.(event);
        }}
        onClick={(event) => {
          clearJustComposed();
          onClick?.(event);
        }}
        {...props}
      />
    );
  }
);
Input.displayName = "Input";

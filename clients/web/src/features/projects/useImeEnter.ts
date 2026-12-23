import { useRef, type KeyboardEvent } from "react";
import { isComposingEvent, isWithinJustComposedWindow } from "@momo/core/features/chat/composerKeys";

/**
 * 한글을 짓는 동안의 Enter를 가린다 (고르는 창 · 새 업무 줄과 같은 규칙). 크로미엄은 조합 중 표시가 붙은 Enter를, WebKit(맥 앱)은 조합이
 * 끝난 뒤 평범한 Enter를 보내므로 둘 다 글자를 확정한 것으로 본다. `handlers`를 입력 칸에 펴고, 글쇠마다 `owns(event)`를 먼저 묻는다.
 */
export function useImeEnter() {
  const composedAt = useRef<number | null>(null);
  return {
    handlers: {
      onCompositionStart: () => { composedAt.current = null; },
      onCompositionEnd: () => { composedAt.current = Date.now(); },
      onKeyUp: () => { composedAt.current = null; },
    },
    owns: (event: KeyboardEvent): boolean => {
      const owned = isComposingEvent(event.nativeEvent)
        || (event.key === "Enter" && isWithinJustComposedWindow(composedAt.current, Date.now()));
      composedAt.current = null;
      return owned;
    },
  };
}

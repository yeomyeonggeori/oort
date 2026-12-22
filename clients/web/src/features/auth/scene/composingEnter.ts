import { useRef, type CompositionEvent, type KeyboardEvent } from "react";
import {
  isComposingEvent,
  isWithinJustComposedWindow,
} from "@momo/core/features/chat/composerKeys";

/**
 * 한글 입력을 확정하는 Enter가 폼을 보내지 않게 한다 (#8155). 표시 이름처럼 한글을 치는 칸에서 WebKit(맥 앱)은
 * `compositionend` 다음에 평범한 Enter를 보내므로 `isComposing`만 보면 새 나간다: 공용 `Input`의 Esc 가드와 같은
 * 두 엔진 순서를 덮는다. 막는 것은 그 한 번의 Enter뿐이고 글자 확정은 그대로 된다. 단추 위의 Enter는 건드리지 않는다.
 */
export function useComposingEnterGuard() {
  const endedAt = useRef<number | null>(null);
  return {
    onCompositionStart: () => {
      endedAt.current = null;
    },
    onCompositionEnd: (_event: CompositionEvent) => {
      endedAt.current = Date.now();
    },
    onKeyDown: (event: KeyboardEvent) => {
      if (event.key !== "Enter" || !(event.target instanceof HTMLInputElement)) return;
      const committing =
        isComposingEvent(event.nativeEvent) || isWithinJustComposedWindow(endedAt.current, Date.now());
      endedAt.current = null;
      if (committing) event.preventDefault();
    },
  };
}

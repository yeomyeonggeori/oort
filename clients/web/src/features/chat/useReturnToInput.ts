import { useEffect, useRef, type RefObject } from "react";

/** 잠긴 칸이 풀리면(누른 「차단 풀기」가 사라진다) 초점이 글 칸으로 돌아온다. 그사이 다른 곳에 초점이 갔으면 빼앗지 않는다. */
export function useReturnToInput(locked: boolean, input: RefObject<HTMLTextAreaElement | null>): void {
  const was = useRef(locked);
  useEffect(() => {
    if (was.current && !locked && document.activeElement === document.body) input.current?.focus();
    was.current = locked;
  }, [locked, input]);
}

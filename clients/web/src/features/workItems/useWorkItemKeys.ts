import { useEffect, useRef } from "react";

const isTyping = (t: EventTarget | null) => t instanceof HTMLElement && t.closest("input, textarea, select, [contenteditable='true']") !== null;

/** 상세의 S(상태) · A(담당). 입력 칸 안 · 수정 키와 함께는 먹지 않는다(목록의 C와 같은 규칙). */
export function useWorkItemKeys(handlers: { status: () => void; assignee: () => void }) {
  const ref = useRef(handlers);
  ref.current = handlers;
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return;
      const key = e.key.toLowerCase();
      if (key !== "s" && key !== "a") return;
      e.preventDefault();
      (key === "s" ? ref.current.status : ref.current.assignee)();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

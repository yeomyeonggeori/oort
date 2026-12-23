import { useEffect, useRef } from "react";
import { keyPlatformOf } from "@momo/core/features/workbench/keymap";
import { isModalOverlayOpen, shouldFindInConversation } from "@/app/keyboardShortcuts";
import { globalShortcutsHeld } from "@/app/globalShortcutHold";

const platform = () => keyPlatformOf(navigator.platform || navigator.userAgent);

/** 툴팁에 적는 자판 칩. */
export function findKeycaps(): readonly string[] {
  return [platform() === "mac" ? "⌘" : "Ctrl", "F"];
}

/** 이 키가 ⌘F(그 밖의 플랫폼은 Ctrl+F)이고 지금 찾기를 열어도 되는가. */
export function isFindKey(event: KeyboardEvent): boolean {
  return (
    !globalShortcutsHeld() &&
    shouldFindInConversation(event, platform(), { overlayOpen: isModalOverlayOpen() })
  );
}

/**
 * 창 어디에서 눌러도 이 표면의 찾기를 연다 (#6676). 버블 단계라, 스레드 판이 제 안에서 눌린 키를 먼저 가져가면
 * (`preventDefault`) 대화는 받지 않는다.
 */
export function useFindShortcut(enabled: boolean, onFind: () => void): void {
  const onFindRef = useRef(onFind);
  onFindRef.current = onFind;
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isFindKey(event)) return;
      event.preventDefault();
      onFindRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enabled]);
}

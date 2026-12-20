import { useEffect, useRef } from "react";
import {
  HUDDLE_MUTE_SHORTCUT,
  HUDDLE_TOGGLE_SHORTCUT,
  isModalOverlayOpen,
} from "@/app/keyboardShortcuts";
import { globalShortcutsHeld } from "@/app/globalShortcutHold";
import { useCreateChannelOpen } from "@/features/channels/useCreateChannel";
import { useAddChannelMemberOpen } from "@/features/channels/useAddChannelMember";
import { useAgentProfileOpen } from "@/features/routing/useAgentProfile";
import { useAddWorkspaceOpen } from "@/features/workspace/useAddWorkspace";
import { useHuddleToggle } from "./useHuddleToggle";

/**
 * ⌘/Ctrl+Shift+H 시작 · 참가 · 나가기, ⌘/Ctrl+Shift+Space 마이크 끄고 켜기 (#2766). 셸에 하나. 아무것도 그리지 않는다.
 *
 * - **입력창에 초점이 있어도 듣는다.** 창에 **캡처 단계**로 걸고 `preventDefault`를 불러, Space가 글자가 되거나 입력 칸의 기본 동작으로
 *   새지 않게 한다(컴포저가 자기 keydown에서 먼저 가져가는 일도 막는다).
 * - IME 조합 중 · 키를 누르고 있는 반복은 건너뛴다(나가기가 시작으로 되돌아가는 연타 방지).
 * - 설정 › 단축키의 키 입력 칸(`[data-testid="shortcut-capture"]`) 안에서는 시작 · 참가 · 나가기 · 마이크 모두 건너뛴다:
 *   다른 동작에 키를 지정하려다 통화가 끊기거나 시작되지 않게 한다.
 * - 시작 · 참가는 열린 모달(`isModalOverlayOpen`, `useSidebarShortcut`과 공용)이나 폼 다이얼로그가 떠 있거나 한 번만 보이는 값이
 *   떠 있을 때 물러선다. **나가기와 마이크는 모달 위에서도 물러서지 않는다**: 통화 중에는 어디서든 끊고 끌 수 있어야 한다.
 * - 터미널(`.xterm`)에서는 macOS의 ⌘ 조합만 가져간다: 그 밖의 Ctrl 조합은 PTY로 갈 키다.
 */
export function HuddleHotkeys() {
  const toggle = useHuddleToggle();
  const createChannelOpen = useCreateChannelOpen();
  const addMemberOpen = useAddChannelMemberOpen();
  const agentProfileOpen = useAgentProfileOpen();
  const addWorkspaceOpen = useAddWorkspaceOpen();
  const formDialogOpen =
    createChannelOpen || addMemberOpen || agentProfileOpen || addWorkspaceOpen;
  // 핸들러는 한 번만 걸고 최신 값을 ref로 읽는다: 통화 상태가 바뀔 때마다 창 리스너를 다시 걸지 않는다.
  const latest = useRef({ toggle, formDialogOpen });
  latest.current = { toggle, formDialogOpen };

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.isComposing || event.repeat) return;
      const wantsToggle = HUDDLE_TOGGLE_SHORTCUT.matches(event);
      const wantsMute = !wantsToggle && HUDDLE_MUTE_SHORTCUT.matches(event);
      if (!wantsToggle && !wantsMute) return;
      const target = event.target as Element | null;
      const hasClosest = target !== null && typeof target.closest === "function";
      if (hasClosest && target.closest('[data-testid="shortcut-capture"]') !== null) {
        return;
      }
      if (hasClosest && target.closest(".xterm") !== null && !event.metaKey) {
        return;
      }
      const { toggle: current, formDialogOpen: dialogOpen } = latest.current;
      if (wantsMute) {
        if (!current.canMute) return;
        event.preventDefault();
        current.toggleMute();
        return;
      }
      if (current.action === null) return;
      if (
        current.action !== "leave" &&
        (dialogOpen || isModalOverlayOpen() || globalShortcutsHeld())
      ) {
        return;
      }
      event.preventDefault();
      current.run();
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);
  return null;
}

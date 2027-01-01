import { useCallback } from "react";
import {
  huddleControlShown,
  huddleIsFull,
} from "@momo/core/features/huddles/huddleModel";
import { useOpenHuddleChannel } from "./huddleChannelStore";
import { useOptionalHuddleSession } from "./huddleSession";

// =============================================================================
// 허들 단축키와 ⌘K 명령이 같이 읽는 「지금 할 일」 (#2766).
//
// 단축키(⌘/Ctrl+Shift+H)와 팔레트 줄(「허들 시작 · 참가 · 나가기」)은 같은 일을 하므로 판단도 한 곳이다:
//   · 통화 중(연결 중 포함)이면 → 나가기(연결 중이면 그만두기). 통화는 셸에 하나라서 어느 채널을 보고 있든 같다.
//   · 아니면 열린 채널의 허들이 이미 서 있으면 → 참가, 없으면 → 시작.
//   · 할 일이 없는 때는 `action: null`이다: 통화를 쥔 셸이 아니다 · 열린 채널이 없거나 아직 못 읽었다 · 서버에 허들이 없다(머리가 단추를 그리지
//     않는 때와 같은 `huddleControlShown`) · 오프라인 · 새 말을 할 수 없는 1:1이다 · 방이 가득 찼다(참가 단추가 잠기는 때와 같다).
// 머리의 단추를 누를 수 있는 때와 이 값이 있는 때는 늘 같다 — 누를 수 없는 곳에서 키만 통화를 시작하지 않는다.
// =============================================================================

export type HuddleToggleAction = "start" | "join" | "leave";

export interface HuddleToggle {
  action: HuddleToggleAction | null;
  run: () => void;
  /** 통화 중이고 마이크를 끄고 켤 수 있다(붙은 뒤). */
  canMute: boolean;
  toggleMute: () => void;
}

export function useHuddleToggle(): HuddleToggle {
  const call = useOptionalHuddleSession();
  const open = useOpenHuddleChannel();
  const session = call?.session ?? null;

  let action: HuddleToggleAction | null = null;
  if (call !== null) {
    if (session !== null) {
      action = "leave";
    } else if (
      open !== null &&
      open.status === "ready" &&
      !(open.active === null && open.refreshing) &&
      !open.offline &&
      !open.locked &&
      huddleControlShown({ joined: open.joined, status: open.status }) &&
      !(open.active !== null && huddleIsFull(open.active.participants.length))
    ) {
      action = open.active !== null ? "join" : "start";
    }
  }

  const run = useCallback(() => {
    if (call === null || action === null) return;
    if (action === "leave") {
      if (call.session?.phase === "connecting") call.cancel();
      else void call.leave();
      return;
    }
    if (open === null) return;
    void call.startOrJoin(open.channelId, open.active);
  }, [call, action, open]);

  const canMute = session !== null && session.phase !== "connecting";
  const toggleMute = useCallback(() => {
    if (call === null || !canMute) return;
    void call.toggleMicrophone();
  }, [call, canMute]);

  return { action, run, canMute, toggleMute };
}

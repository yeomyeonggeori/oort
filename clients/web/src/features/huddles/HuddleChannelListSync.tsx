import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useSession } from "@/app/session";

// =============================================================================
// 사이드바의 「통화 중」 표지를 살아 있게 한다 (#2766, ADR-0122 증보 D-H6).
//
// 채널 줄의 `active_huddle`은 채널 목록(`GET …/channels`)이 싣는 값이다. 목록에는 폴링이 없어서 허들이 서고 · 사람이 들고 나고 · 끝나도
// 그 값은 다음에 목록을 읽을 때까지 그대로였다. 서버는 채널의 허들 수명 프레임을 방 구독과 **같은 모양으로 내 개인 채널에도** 보낸다
// (그 채널의 살아 있는 활성 멤버에게만, 비공개 채널의 허들이 비멤버에게 새지 않는다): 채널마다 방을 구독하지 않아도 그 신호 하나로
// 사이드바 전체가 안다. 프레임은 무효화 신호일 뿐이라 여기서 인원을 세지 않고 목록을 다시 읽는다(서버가 센 값이 정본).
//
// - 신호가 몰려도(참가 · 나가기가 잇따를 때) 250ms로 합쳐 한 번만 읽는다.
// - 다시 붙을 때(`onResync`)도 한 번 읽는다: 끊긴 동안의 신호는 다시 오지 않을 수 있다. 처음 붙을 때의 한 번은 앱이 막 연 목록과 겹치므로
//   건너뛴다 — 그 한 번이 첫 연결인지 되살아난 연결인지는 구독이 말해 주지 않아, 이 마운트의 **첫 `onResync`만** 첫 연결로 본다.
// - 개인 채널 구독은 인박스 · 예약 메시지 · 읽음 동기화와 **나눠 쓴다**(refcount): 소켓은 늘지 않는다.
// - 옛 서버 · 폰처럼 이 구독이 없는 런타임은 아무 일도 하지 않는다(목록은 자기 갱신 그대로).
//
// 아무것도 그리지 않는다.
// =============================================================================

const DEBOUNCE_MS = 250;

export function HuddleChannelListSync() {
  const { session, workspaceId, realtime } = useSession();
  const client = useQueryClient();
  const selfId = session.member.id;

  useEffect(() => {
    if (!realtime?.subscribeHuddleSignals) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let firstResync = true;
    const refresh = () => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void client.invalidateQueries({ queryKey: ["channels", workspaceId] });
      }, DEBOUNCE_MS);
    };
    const off = realtime.subscribeHuddleSignals(selfId, {
      onSignal: refresh,
      onResync: () => {
        if (firstResync) {
          firstResync = false;
          return;
        }
        refresh();
      },
    });
    return () => {
      off();
      if (timer !== null) clearTimeout(timer);
    };
  }, [realtime, selfId, workspaceId, client]);

  return null;
}

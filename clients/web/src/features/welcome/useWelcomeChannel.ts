import { useMemo } from "react";
import { useChannels } from "@/features/workspace/useWorkspace";
import { isDefaultWelcomeChannel } from "./welcomeKickoff";

/**
 * 첫 대화 채널 id(기본 환영 채널, 없으면 첫 채널, 목록이 아직 없으면 ""). 온보딩을 끝내거나
 * 건너뛴 뒤 앱이 처음 설 자리다(#6725 · #6816). 「내 컴퓨터의 에이전트」 장과 온보딩 틀이 같이 쓴다.
 */
export function useWelcomeChannelId(workspaceId: string): string {
  const { groups } = useChannels(workspaceId);
  return useMemo(() => {
    const channel =
      groups.channels.find((candidate) =>
        isDefaultWelcomeChannel({ kind: candidate.kind, name: candidate.name })
      ) ??
      groups.channels[0] ??
      null;
    return channel?.id ?? "";
  }, [groups.channels]);
}

/** 첫 대화 채널로 가는 주소 조각(`#/c/<id>`, 채널을 모르면 `#/`). */
export function welcomeChannelHash(channelId: string): string {
  return `#${channelId === "" ? "/" : `/c/${channelId}`}`;
}

import { useCallback, useContext, useRef, useState } from "react";
import { agentInviteStart, type AgentInvite } from "@momo/core/features/hostedAgents/agentInvite";
import { getAgentInvite } from "@momo/core/features/hostedAgents/api";
import { uuidEq } from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import type { DialogFocusTarget } from "@/design/ui/dialog";
import { AgentInviteOpenContext } from "@/features/channels/useAddChannelMember";
import { useChannels, useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import type { AgentInviteChannel } from "./AgentInviteDialog";
import { hostedWorkspaceQuery } from "./hostedCredentialScope";

/** 이미 만든 초대 하나를 지금 읽어, 그 창을 열 재료로 준다. 연결 목록은 어느 초대인지만 안다. */
export function useInviteReader() {
  const { workspaceId } = useSession();
  const formatMessage = useFormatMessage();
  const { groups } = useChannels(workspaceId);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const reading = useRef(false);
  const read = useCallback(
    async (inviteId: string): Promise<{ invite: AgentInvite; channel: AgentInviteChannel } | null> => {
      if (reading.current) return null;
      reading.current = true;
      setBusy(true);
      setFailed(false);
      const answer = await getAgentInvite(workspaceId, inviteId);
      reading.current = false;
      setBusy(false);
      setFailed(answer.kind !== "ok");
      if (answer.kind !== "ok") return null;
      const { invite } = answer;
      const name = groups.channels.find((channel) => uuidEq(channel.id, invite.channelId))?.name;
      return { invite, channel: { id: invite.channelId, name: name ?? formatMessage("inbox.source.channelUnknown") } };
    },
    [formatMessage, groups.channels, workspaceId]
  );
  return { read, busy, failed };
}

/**
 * 채널 밖에서 뮤즈를 데려오는 문(#8092): AI › 외부 연결의 「개인 비서」와 「에이전트 만들기」. 창은 셸에 한 벌만 있는 그 초대 창이다. 서버가 초대를
 * 받지 않거나, 아직 모르거나, 셸 밖이면 닫혀 있다.
 */
export function useMuseInvite() {
  const { workspaceId, session } = useSession();
  const openInvite = useContext(AgentInviteOpenContext);
  const { data: channels } = useChannels(workspaceId);
  const { directory, isPending } = useDirectory(workspaceId);
  const invitesOpen = useGuardedCachedQuery(hostedWorkspaceQuery(workspaceId)).data?.agentInvitesEnabled === true;
  const reader = useInviteReader();
  return {
    open: invitesOpen && openInvite !== null,
    /** 채널과 명부를 아직 못 읽었으면 `null`이다. */
    start: channels === undefined || isPending ? null : agentInviteStart(channels, directory.members, session.member.id),
    busy: reader.busy,
    failed: reader.failed,
    bring: (channel: AgentInviteChannel, again: { displayName: string; handle: string } | null, opener: DialogFocusTarget | null) =>
      openInvite?.({ launch: { mode: "new", kind: "muse", channel, ...(again && { again }) }, opener }),
    reopen: async (inviteId: string, opener: DialogFocusTarget | null) => {
      const found = await reader.read(inviteId);
      if (found !== null) openInvite?.({ launch: { mode: "open", ...found }, opener });
    },
  };
}

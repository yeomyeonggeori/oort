import { createContext, useContext, useState } from "react";
import { useNavigate } from "react-router-dom";
import { fetchWorkspace } from "@momo/core/features/settings/api";
import { newGroupDmDraft, type GroupDmDraft } from "@momo/core/features/directory/groupDm";
import type { Channel, RosterMember } from "@momo/core/lib/api";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { workspaceIdentityKey } from "@/features/workspace/useWorkspace";

export function useGroupDmEnabled(workspaceId: string, enabled: boolean) {
  const workspace = useGuardedCachedQuery({
    queryKey: workspaceIdentityKey(workspaceId),
    queryFn: () => fetchWorkspace(workspaceId),
    enabled,
    retry: false,
  });
  return workspace.data?.groupDmEnabled === true;
}

export interface DraftEntry {
  draft: GroupDmDraft;
  sending: boolean;
}

/** 초안은 이 세션에서만 열어요. 서버의 채널 목록과 구독에는 넣지 않아요. */
export function useGroupDrafts() {
  const navigate = useNavigate();
  const [entries, setEntries] = useState<DraftEntry[]>([]);
  const [sent, setSent] = useState<{ draftId: string; channelId: string }>();
  return {
    entries, sent,
    start(recipients: RosterMember[], selfId: string) {
      const draft = newGroupDmDraft(recipients, selfId, () => crypto.randomUUID());
      setEntries(current => [{ draft, sending: false }, ...current]);
      navigate(draftPath(draft));
    },
    update(draft: GroupDmDraft, sending = false) {
      setEntries(current => current.map(entry => entry.draft.clientRequestId === draft.clientRequestId
        ? { draft, sending } : entry));
    },
    finish(draft: GroupDmDraft, channelId: string) {
      // 초안이 먼저 사라져도 열려 있던 화면은 방으로 옮겨요.
      setSent({ draftId: draft.clientRequestId, channelId });
      setEntries(current => current.filter(entry => entry.draft.clientRequestId !== draft.clientRequestId));
    },
  };
}

export const GroupDmContext = createContext<ReturnType<typeof useGroupDrafts> | null>(null);
export const useGroupConversations = () => useContext(GroupDmContext);
export const draftPath = (draft: GroupDmDraft) => `/new-conversation/${draft.clientRequestId}`;

/** 얼굴과 이름에만 쓰는 값이에요. 승인 전 에이전트는 명단에 넣지 않아요. */
export function draftLabelChannel(draft: GroupDmDraft, workspaceId: string, selfId: string): Channel {
  return {
    id: draft.clientRequestId, workspaceId, kind: "dm", isGroup: true, muted: false,
    memberIds: [selfId, ...draft.recipients.filter(member => member.kind === "human").map(member => member.id)],
  };
}

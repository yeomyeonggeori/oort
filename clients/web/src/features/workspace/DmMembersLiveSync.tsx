import { useEffect } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { uuidEq, type Channel } from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import { openChannelIdInWorkspace, openTimelineFor } from "@/features/sidebar/dmLeaveStore";

// =============================================================================
// 개인 채널의 `dm.members.changed` 신호가 오면 대화 목록을 다시 읽는다 (#8126).
//
// - 신호가 몰려도 250ms로 합쳐 `["channels", workspaceId]`를 한 번만 다시 읽는다.
// - 그 대화를 열어 두었으면 방 안의 가운데 줄(`dm_agent_membership`)과 같은 묶음
//   (`["roster", workspaceId]` · `["dm-agent-seats", workspaceId, channelId]`)도 같은 창으로 합쳐 한 번만 다시 읽는다.
// - 다시 붙을 때(`onResync`)는 첫 연결을 건너뛰어 앱을 막 열 때 두 번 읽지 않고, 다시 붙은 뒤에만
//   `HuddleChannelListSync`와 같은 합치기 창으로 한 번만 다시 읽는다.
// - 개인 채널 구독은 인박스 · 허들 · 읽음 동기화와 나눠 쓴다(소켓 구독이 늘지 않는다).
//
// 아무것도 그리지 않는다.
// =============================================================================

const DEBOUNCE_MS = 250;

interface PendingRefresh {
  timer: ReturnType<typeof setTimeout>;
  owners: Set<symbol>;
  includeChannels: boolean;
  includeRoster: boolean;
  seatChannelIds: Set<string>;
}

const pendingByClient = new WeakMap<QueryClient, Map<string, PendingRefresh>>();

function enqueueRefresh(
  client: QueryClient,
  workspaceId: string,
  owner: symbol,
  options: { includeChannels?: boolean; includeRoster?: boolean; seatChannelId?: string }
): void {
  let byWorkspace = pendingByClient.get(client);
  if (!byWorkspace) {
    byWorkspace = new Map();
    pendingByClient.set(client, byWorkspace);
  }
  const prev = byWorkspace.get(workspaceId);
  if (prev) clearTimeout(prev.timer);
  const owners = prev?.owners ?? new Set<symbol>();
  owners.add(owner);
  const includeChannels = (prev?.includeChannels ?? false) || options.includeChannels === true;
  const includeRoster = (prev?.includeRoster ?? false) || options.includeRoster === true;
  const seatChannelIds = prev?.seatChannelIds ?? new Set<string>();
  if (options.seatChannelId !== undefined) seatChannelIds.add(options.seatChannelId);

  const timer = setTimeout(() => {
    const current = byWorkspace.get(workspaceId);
    if (!current || current.timer !== timer) return;
    byWorkspace.delete(workspaceId);
    if (byWorkspace.size === 0) pendingByClient.delete(client);
    if (current.includeChannels) {
      void client.invalidateQueries({ queryKey: ["channels", workspaceId] });
    }
    if (current.includeRoster) {
      void client.invalidateQueries({ queryKey: ["roster", workspaceId] });
    }
    for (const channelId of current.seatChannelIds) {
      void client.invalidateQueries({ queryKey: ["dm-agent-seats", workspaceId, channelId] });
    }
  }, DEBOUNCE_MS);

  byWorkspace.set(workspaceId, { timer, owners, includeChannels, includeRoster, seatChannelIds });
}

/** `["channels", workspaceId]`(선택으로 명부 · 열린 DM 에이전트 자리 포함) 다시 읽기를 250ms 창으로 합친다. */
export function scheduleWorkspaceChannelsRefresh(
  client: QueryClient,
  workspaceId: string,
  owner: symbol,
  options: { includeRoster?: boolean; seatChannelId?: string } = {}
): void {
  enqueueRefresh(client, workspaceId, owner, { includeChannels: true, ...options });
}

/** 열린 DM의 에이전트 자리 다시 읽기를 같은 250ms 창으로 합친다. */
export function scheduleDmSeatsRefresh(
  client: QueryClient,
  workspaceId: string,
  channelId: string,
  owner: symbol
): void {
  enqueueRefresh(client, workspaceId, owner, { seatChannelId: channelId });
}

/** 이 부품이 걸었던 다시 읽기 예약을 거둔다. 다른 예약이 남아 있으면 창은 유지된다. */
export function cancelWorkspaceChannelsRefresh(
  client: QueryClient,
  workspaceId: string,
  owner: symbol
): void {
  const byWorkspace = pendingByClient.get(client);
  const current = byWorkspace?.get(workspaceId);
  if (!current) return;
  current.owners.delete(owner);
  if (current.owners.size > 0) return;
  clearTimeout(current.timer);
  byWorkspace?.delete(workspaceId);
  if (byWorkspace?.size === 0) pendingByClient.delete(client);
}

export function DmMembersLiveSync() {
  const { session, workspaceId, realtime } = useSession();
  const client = useQueryClient();
  const selfId = session.member.id;

  useEffect(() => {
    if (!realtime?.subscribeDmMembers) return;
    const owner = Symbol("dm-members-live-sync");
    let firstResync = true;
    const off = realtime.subscribeDmMembers(selfId, {
      onSignal: (channelId) => {
        const open = openTimelineFor(workspaceId, channelId);
        scheduleWorkspaceChannelsRefresh(
          client,
          workspaceId,
          owner,
          open !== null ? { includeRoster: true, seatChannelId: open.channelId } : undefined
        );
      },
      onResync: () => {
        if (firstResync) {
          firstResync = false;
          return;
        }
        const openId = openChannelIdInWorkspace(workspaceId);
        const openChannel =
          openId === null
            ? undefined
            : client
                .getQueryData<Channel[]>(["channels", workspaceId])
                ?.find((channel) => uuidEq(channel.id, openId));
        scheduleWorkspaceChannelsRefresh(
          client,
          workspaceId,
          owner,
          openId !== null && openChannel?.kind === "dm"
            ? { includeRoster: true, seatChannelId: openId }
            : undefined
        );
      },
    });
    return () => {
      off();
      cancelWorkspaceChannelsRefresh(client, workspaceId, owner);
    };
  }, [realtime, selfId, workspaceId, client]);

  return null;
}

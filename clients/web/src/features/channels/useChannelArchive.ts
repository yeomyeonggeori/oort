import { useCallback, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { archiveChannel, ApiError, CHANNEL_LIST_MAX_LIMIT, listArchivedChannels, unarchiveChannel, uuidEq, type Channel } from "@momo/core/lib/api";
import { channelArchiveFailure, readChannelArchiveSwitch, type ChannelArchiveFailure } from "@momo/core/features/channels/archive";
import { sortArchivedChannels } from "@momo/core/features/channels/archivedChannels";
import { upsertChannel } from "@momo/core/features/directory/model";
import { pruneLeftChannelFromInboxCache } from "@/features/inbox/inboxCache";
import { useLocaleService } from "@/i18n/useLocaleService";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";

// 채널 보관 (ADR-0229 R19 · R20 · R22, #8100). 보관한 채널은 서버의 기본 목록에서 빠지고 `include_archived=true` 에만 지금 멤버에게 온다.
// 실시간 신호는 없다: 다른 사람은 다음 목록 조회에서 안다. 보관 스위치가 꺼진 서버도 이미 보관된 채널은 준다. 그래서 스위치는 따로 묻는다.

/** 채널 목록 열쇠 아래에 두지 않는다: 목록을 무효화할 때마다 다시 물으면 채널 고치기와 함께 쓰는 한도를 먹는다. */
const archiveSwitchKey = (workspaceId: string) => ["channel-archive-switch", workspaceId.toLowerCase()] as const;

/**
 * 이 서버가 보관을 켜 두었는가(#8126 v0.1.50 화면 검수 H1). 「채널 보관」 · 「되살리기」는 `on` 일 때만 선다: 눌러도 늘 실패하는 줄을 세우지 않는다.
 * `unknown` 은 서버가 답하지 못한 것(한도 · 끊김)이다. `wanted` 가 거짓이면 묻지 않는다.
 */
export function useChannelArchiveSwitch(workspaceId: string, wanted: boolean): "checking" | "on" | "off" | "unknown" {
  const query = useGuardedCachedQuery({
    queryKey: archiveSwitchKey(workspaceId),
    queryFn: ({ signal }) => readChannelArchiveSwitch(workspaceId, signal),
    enabled: wanted && workspaceId !== "",
    retry: false,
    staleTime: 5 * 60_000,
    keepPrevious: true,
  });
  return query.data ?? (query.isError ? "unknown" : "checking");
}

/** 채널 목록 열쇠의 아래라, 목록을 무효화하는 모든 길이 함께 다시 읽는다. */
export const archivedChannelsQueryKey = (workspaceId: string) => ["channels", workspaceId, "archived"] as const;

/** 내가 멤버인 보관된 채널, 이름순. 권한이 거절되면 받아 둔 이름도 걷힌다. */
export function useArchivedChannels(workspaceId: string) {
  const { context } = useLocaleService();
  const query = useGuardedCachedQuery({
    queryKey: archivedChannelsQueryKey(workspaceId),
    queryFn: ({ signal }) => listArchivedChannels(workspaceId, { limit: CHANNEL_LIST_MAX_LIMIT, signal }),
    enabled: workspaceId !== "",
    keepPrevious: true,
  });
  const locale = context.messageLocale;
  const channels = useMemo(() => sortArchivedChannels(query.data ?? [], locale), [query.data, locale]);
  return { channels, pending: query.isPending };
}

export interface ChannelArchiveHandle {
  pending: boolean;
  failure: ChannelArchiveFailure | null;
  /** 되었으면 참. 목록은 서버가 답한 뒤에만 바뀐다. */
  archive: (channelId: string) => Promise<boolean>;
  restore: (channelId: string, name?: string) => Promise<boolean>;
  clearFailure: () => void;
}

export function useChannelArchive(workspaceId: string): ChannelArchiveHandle {
  const client = useQueryClient();
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<ChannelArchiveFailure | null>(null);

  const run = useCallback(
    async (act: () => Promise<void>): Promise<boolean> => {
      if (inFlight.current) return false;
      inFlight.current = true;
      setPending(true);
      setFailure(null);
      try {
        await act();
        for (const key of ["channels", "channel-browse", "read-state"]) void client.invalidateQueries({ queryKey: [key, workspaceId] });
        return true;
      } catch (error) {
        const refused = channelArchiveFailure(error);
        setFailure(refused);
        // 그 사이 스위치가 꺼졌을 수 있다. 다시 물어 꺼졌으면 줄이 사라진다.
        if (refused.kind === "unavailable") void client.invalidateQueries({ queryKey: archiveSwitchKey(workspaceId) });
        return false;
      } finally {
        inFlight.current = false;
        setPending(false);
      }
    },
    [client, workspaceId]
  );
  const list = useCallback(
    (change: (channels: Channel[]) => Channel[]) =>
      client.setQueryData<Channel[]>(["channels", workspaceId], (current) => (current ? change(current) : current)),
    [client, workspaceId]
  );

  const archive = useCallback(
    (channelId: string) =>
      run(async () => {
        await archiveChannel(workspaceId, channelId);
        // 보관 목록에 먼저 선 뒤에 채널 목록에서 뺀다. 거꾸로면 열어 둔 채널이 잠깐 「모르는 채널」이 되어 화면이 바뀐다.
        await client.refetchQueries({ queryKey: archivedChannelsQueryKey(workspaceId) });
        list((channels) => channels.filter((c) => !uuidEq(c.id, channelId)));
        pruneLeftChannelFromInboxCache(client, workspaceId, channelId);
      }),
    [run, list, client, workspaceId]
  );
  const restore = useCallback(
    (channelId: string, name?: string) =>
      run(async () => {
        try {
          const channel = await unarchiveChannel(workspaceId, channelId, name === undefined ? {} : { name });
          list((channels) => upsertChannel(channels, channel));
        } catch (error) {
          // 그 사이 남이 되살렸다. 목록을 다시 읽으면 된다.
          if (!(error instanceof ApiError && error.code === "channel_not_archived")) throw error;
        }
      }),
    [run, list, workspaceId]
  );
  const clearFailure = useCallback(() => setFailure(null), []);
  return { pending, failure, archive, restore, clearFailure };
}

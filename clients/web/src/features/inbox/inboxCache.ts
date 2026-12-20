import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import type { ServerInboxPage } from "@momo/core/features/inbox/serverInbox";
import { omitChannelSignalsFromPage } from "@momo/core/features/inbox/signalInbox";
import { uuidEq } from "@momo/core/lib/api";

/**
 * 채널을 떠난 직후 이전 받은함 캐시에 남은 해당 채널의 신호·항목을 즉시 빼고 다시 읽는다(#7471 보안 수리).
 *
 * 채널 나가기가 서버에서 확정된 뒤(`onSuccess` · 404)에만 부른다. 진행 중이던 이전 받은함 조회가
 * 비공개 채널 신호를 캐시에 되돌려 쓰지 않도록 취소한 뒤 캐시를 정리하고 재조회한다.
 */
export function pruneLeftChannelFromInboxCache(
  client: QueryClient,
  workspaceId: string,
  channelId: string
): void {
  void client.cancelQueries({ queryKey: ["inbox", workspaceId] });
  client.setQueriesData<InfiniteData<ServerInboxPage>>(
    { queryKey: ["inbox", workspaceId] },
    (data) =>
      data === undefined || !Array.isArray(data.pages)
        ? data
        : {
            ...data,
            pages: data.pages.map((page) => {
              const prunedSignals = omitChannelSignalsFromPage(page, channelId);
              const nextItems = Array.isArray(prunedSignals.items)
                ? prunedSignals.items.filter((item) => !uuidEq(item.channel.id, channelId))
                : prunedSignals.items;
              return nextItems === prunedSignals.items
                ? prunedSignals
                : { ...prunedSignals, items: nextItems };
            }),
          }
  );
  void client.invalidateQueries({ queryKey: ["inbox", workspaceId] });
}

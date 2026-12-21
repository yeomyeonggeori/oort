import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "@/app/session";
import {
  hostedSeatRequestsQueryKey,
  listOwnHostedAgentSeatRequests,
  requestHostedAgentSeat,
} from "@momo/core/features/hostedAgents/api";
import type { HostedSeatSendResult } from "@momo/core/features/hostedAgents/seatRequest";

// =============================================================================
// 채널 앉히기 요청의 웹 훅 둘 (ADR-0162 증보 13 PX2 · ADR-0229 R91, #7184).
//
// 전송 · 해석은 코어(`requestHostedAgentSeat` · `listOwnHostedAgentSeatRequests`)가 하고, 둘 다
// 던지지 않고 닫힌 결과를 돌려준다. 그래서 react-query 의 성공 · 실패가 아니라 결과의 `kind`로 가른다:
// 보내기는 「새로 보냄」 · 「이미 기다리는 요청」일 때만 내 요청 읽기를 무효화하고, 읽기의 `data`는
// `ok` · `notFound` · `failed` 가운데 하나다(`isError`는 서지 않는다). key 는 코어의 함수 그대로다.
// =============================================================================

export type HostedSeatSent = Extract<HostedSeatSendResult, { kind: "sent" } | { kind: "alreadyPending" }>;

export function seatRequestSucceeded(result: HostedSeatSendResult): result is HostedSeatSent {
  return result.kind === "sent" || result.kind === "alreadyPending";
}

export function useSendHostedSeatRequest() {
  const { workspaceId, session } = useSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ connectionId, channelId }: { connectionId: string; channelId: string }) =>
      requestHostedAgentSeat(workspaceId, connectionId, channelId),
    onSuccess: (result, { connectionId }) => {
      if (!seatRequestSucceeded(result)) return;
      void client.invalidateQueries({
        queryKey: hostedSeatRequestsQueryKey(workspaceId, session.member.id, connectionId),
      });
    },
  });
}

/** 내가 이 연결로 보낸 요청(새것부터 최대 50줄). 연결을 모르면(`null`) 읽지 않는다. */
export function useOwnHostedSeatRequests(connectionId: string | null) {
  const { workspaceId, session } = useSession();
  return useQuery({
    queryKey: hostedSeatRequestsQueryKey(workspaceId, session.member.id, connectionId ?? ""),
    queryFn: () => listOwnHostedAgentSeatRequests(workspaceId, connectionId ?? ""),
    enabled: connectionId !== null,
    retry: false,
  });
}

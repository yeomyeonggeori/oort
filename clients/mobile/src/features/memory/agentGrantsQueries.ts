import {
  agentTeamMemoryGrantsQueryKey,
  grantAgentTeamMemory,
  listAgentTeamMemoryGrants,
  revokeAgentTeamMemory,
} from '@momo/core/features/memory/agentGrantsApi';
import type {
  AgentTeamMemoryGrant,
  AgentTeamMemoryGrantMutation,
} from '@momo/core/features/memory/agentGrantsModel';
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query';

// =============================================================================
// React Query hooks for per-agent team-memory grants on phone (#7411).
// All wire calls go through `@momo/core/features/memory/agentGrantsApi`.
// =============================================================================

export function useAgentTeamMemoryGrants(workspaceId: string, enabled: boolean) {
  return useQuery<AgentTeamMemoryGrant[]>({
    queryKey: agentTeamMemoryGrantsQueryKey(workspaceId),
    queryFn: () => listAgentTeamMemoryGrants(workspaceId),
    enabled,
    retry: false,
  });
}

function replaceGrantInCache(
  client: ReturnType<typeof useQueryClient>,
  workspaceId: string,
  updated: AgentTeamMemoryGrant,
): void {
  client.setQueryData<AgentTeamMemoryGrant[]>(
    agentTeamMemoryGrantsQueryKey(workspaceId),
    previous =>
      previous
        ? previous.map(item => (item.agentId === updated.agentId ? updated : item))
        : previous,
  );
}

export function useGrantAgentTeamMemory(workspaceId: string) {
  const client = useQueryClient();
  return useMutation<AgentTeamMemoryGrantMutation, unknown, string>({
    mutationFn: agentId => grantAgentTeamMemory(workspaceId, agentId),
    onSuccess: result => {
      replaceGrantInCache(client, workspaceId, result.grant);
      void client.invalidateQueries({
        queryKey: agentTeamMemoryGrantsQueryKey(workspaceId),
      });
    },
  });
}

export function useRevokeAgentTeamMemory(workspaceId: string) {
  const client = useQueryClient();
  return useMutation<AgentTeamMemoryGrantMutation, unknown, string>({
    mutationFn: agentId => revokeAgentTeamMemory(workspaceId, agentId),
    onSuccess: result => {
      replaceGrantInCache(client, workspaceId, result.grant);
      void client.invalidateQueries({
        queryKey: agentTeamMemoryGrantsQueryKey(workspaceId),
      });
    },
  });
}

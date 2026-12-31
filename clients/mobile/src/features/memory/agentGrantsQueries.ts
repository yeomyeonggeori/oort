import {agentTeamMemoryGrantsQueryKey, listAgentTeamMemoryGrants} from '@momo/core/features/memory/agentGrantsApi';
import {replaceListedGrant, saveGrantChange, isGrantConflict, type GrantChange} from '@momo/core/features/memory/agentGrantPage';
import type {AgentGrantList} from '@momo/core/features/memory/agentGrantsModel';
import {projectQueryKeys} from '@momo/core/features/projects/api';
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query';

export function useAgentTeamMemoryGrants(workspaceId: string, enabled: boolean) {
  return useQuery({
    queryKey: agentTeamMemoryGrantsQueryKey(workspaceId),
    queryFn: () => listAgentTeamMemoryGrants(workspaceId),
    enabled,
    retry: false,
  });
}

export function useChangeAgentMemory(workspaceId: string) {
  const client = useQueryClient();
  const key = agentTeamMemoryGrantsQueryKey(workspaceId);
  return useMutation({
    mutationFn: (change: GrantChange) => saveGrantChange(workspaceId, change),
    retry: false,
    networkMode: 'always',
    onSuccess: result => {
      client.setQueryData<AgentGrantList>(key, prev =>
        'grant' in result ? replaceListedGrant(prev, result.grant) : prev && {...prev, agentDefault: result},
      );
    },
    onSettled: (_, error) => {
      if (error && !isGrantConflict(error)) return;
      void client.invalidateQueries({queryKey: ['inbox', workspaceId]});
      void client.invalidateQueries({queryKey: projectQueryKeys.confirmations(workspaceId)});
      return client.invalidateQueries({queryKey: key});
    },
  });
}

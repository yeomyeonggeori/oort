import {getAgentDmDelivery} from '@momo/core/features/hostedAgents/api';
import {parseAgentDmDelivery, type AgentDmDelivery} from '@momo/core/features/hostedAgents/dmApproval';

/** 1:1의 입력칸이 묻는 답. 안내 문장 · 바로 시키기 · 방의 문(`roomDoor.tsx`)이 한 답을 나눠 쓴다. */
export const DM_DELIVERY = 'agent-dm-delivery';
export const dmDeliveryKey = (workspaceId: string, channelId: string) => [DM_DELIVERY, workspaceId, channelId.toLowerCase()] as const;
export const readDmDelivery = async (workspaceId: string, channelId: string): Promise<AgentDmDelivery | null> =>
  parseAgentDmDelivery(await getAgentDmDelivery(workspaceId, channelId));

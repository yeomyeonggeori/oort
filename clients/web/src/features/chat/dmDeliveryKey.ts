/** 1:1의 입력칸이 묻는 답의 열쇠. 가리기의 공급자(첫 묶음)도 읽어서 작은 파일로 둔다. */
export const DM_DELIVERY = "agent-dm-delivery";
export const dmDeliveryQueryKey = (workspaceId: string, channelId: string) => [DM_DELIVERY, workspaceId, channelId] as const;

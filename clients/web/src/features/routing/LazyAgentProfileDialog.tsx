import { lazyDialog } from "@/features/common/lazyDialog";

/** 에이전트의 모델 설정 창은 처음 열 때 받는다(#8029): 채널을 여는 데는 필요 없다. */
export const AgentProfileDialog = lazyDialog(() => import("./AgentProfileDialog").then((m) => m.AgentProfileDialog), {
  isOpen: (props) => props.agentMemberId !== null,
  close: (props) => props.onOpenChange(false),
});

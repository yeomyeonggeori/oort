import { lazyDialog } from "@/features/common/lazyDialog";

/** 에이전트 초대 창은 멤버 추가 창이나 화면 위 띠에서 처음 열 때 받는다(#8092): 채널을 여는 데는 필요 없다. */
export const AgentInviteDialog = lazyDialog(() => import("./AgentInviteDialog").then((m) => m.AgentInviteDialog), {
  isOpen: (props) => props.launch !== null,
  close: (props) => props.onClose(),
});

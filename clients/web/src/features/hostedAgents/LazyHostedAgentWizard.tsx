import { lazyDialog } from "@/features/common/lazyDialog";

/** 에이전트 연결 창은 채널의 「에이전트 넣기」에서 처음 열 때 받는다(#8029): 채널을 여는 데는 필요 없다. */
export const HostedAgentWizard = lazyDialog(() => import("./HostedAgentWizard").then((m) => m.HostedAgentWizard), {
  isOpen: (props) => props.open,
  close: (props) => props.onOpenChange(false),
});

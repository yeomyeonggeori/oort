import { lazyDialog } from "@/features/common/lazyDialog";

/** 결정 무대는 카드를 크게 열 때 받아요(#8029). 채널을 여는 데는 필요 없어요. */
export const DecisionStage = lazyDialog(() => import("./DecisionStage").then((m) => m.DecisionStage), {
  isOpen: (props) => props.open,
  close: (props) => props.onClose(),
});

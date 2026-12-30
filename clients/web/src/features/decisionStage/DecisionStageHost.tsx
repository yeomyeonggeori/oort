import { useSyncExternalStore } from "react";
import { DecisionStage } from "./LazyDecisionStage";
import { closeDecisionStage, decisionStageSnapshot, subscribeDecisionStage } from "./openDecisionStage";

/** 셸 한 곳에 둬요. 카드·칩은 openDecisionStage만 부르면 돼요. */
export function DecisionStageHost() {
  const snapshot = useSyncExternalStore(subscribeDecisionStage, decisionStageSnapshot, () => null);
  if (!snapshot) return null;
  return <DecisionStage
    key={snapshot.ticket}
    request={snapshot.request}
    open={snapshot.open}
    onClose={() => closeDecisionStage(snapshot.ticket)}
  />;
}

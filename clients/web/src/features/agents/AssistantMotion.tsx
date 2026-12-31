import type { ReactElement, ReactNode } from "react";
import type { AgentBrand } from "@momo/core/features/workspace/avatar";

// #8092 재생기를 합칠 때 이 파일만 교체한다.
export type AssistantMood = "calling" | "working" | "making" | "done";

export function assistantMoves(brand: AgentBrand | null): boolean {
  return brand === "muse";
}

export function AssistantMotion(props: {
  brand: AgentBrand;
  mood: AssistantMood;
  size: number;
  fallback: ReactNode;
  onDone?: () => void;
}): ReactElement {
  return <>{props.fallback}</>;
}

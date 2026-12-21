import { createElement } from "react";
import { Loader2 } from "lucide-react";
import type { AiPillTone } from "@momo/core/features/settings/aiLinkPill";
import type { StatusChipTone } from "@/design/ui/status-chip";

// 코어 판정의 알약 톤(`aiLinkPill`) → 공용 상태 칩의 뜻 (시안 10 H8 · H9, #6752). `run`(진행 중)은 에이전트 뜻의 칩이다.
export const AI_PILL_CHIP_TONE: Record<AiPillTone, StatusChipTone> = {
  ok: "ok",
  warn: "warn",
  bad: "danger",
  mute: "neutral",
  run: "agent",
};

/** 진행 중(`run`) 칩은 옛 알약처럼 돌림 표시를 앞에 싣는다(낱말이 뜻을 말하고 돌림은 덧붙임). */
export function aiPillChipIcon(tone: AiPillTone) {
  return tone === "run" ? createElement(Loader2, { "aria-hidden": "true", className: "spinner-busy" }) : undefined;
}

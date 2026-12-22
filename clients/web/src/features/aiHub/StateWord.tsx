import type { ReactNode } from "react";
import type { AiPillTone } from "@momo/core/features/settings/aiLinkPill";
import { StatusChip } from "@/design/ui/status-chip";
import { AI_PILL_CHIP_TONE, aiPillChipIcon } from "./tools/toolCardTone";

/**
 * AI 화면의 상태 한 낱말(#8108). 뜻이 있는 색(됨 · 챙길 것 · 위험 · 진행 중)만 상태 칩이고, 보통(`mute`)은 그릇 없는 글자다:
 * 「설치 안 됨」 · 「회수됨」 · 「꺼짐」이 옆의 좋은 소식보다 먼저 눈에 띄지 않는다.
 */
export function StateWord({ tone, children, testId }: { tone: AiPillTone; children: ReactNode; testId?: string }) {
  if (tone === "mute") {
    return (
      <span className="whitespace-nowrap text-meta text-ink-muted" data-tone="mute" data-testid={testId}>
        {children}
      </span>
    );
  }
  return (
    <StatusChip tone={AI_PILL_CHIP_TONE[tone]} data-tone={tone} icon={aiPillChipIcon(tone)} testId={testId}>
      {children}
    </StatusChip>
  );
}

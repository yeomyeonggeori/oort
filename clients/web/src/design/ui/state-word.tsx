import type { ReactNode } from "react";
import { Loader2 } from "lucide-react";
import type { AiPillTone } from "@momo/core/features/settings/aiLinkPill";
import { StatusChip, type StatusChipTone } from "./status-chip";

// 코어 판정의 톤(`aiLinkPill`) → 공용 상태 칩의 뜻 (시안 10 H8 · H9, #6752). `run`(진행 중)은 에이전트 뜻의 칩이다.
const CHIP_TONE: Record<Exclude<AiPillTone, "mute">, StatusChipTone> = {
  ok: "ok",
  warn: "warn",
  bad: "danger",
  run: "agent",
};

/**
 * 줄마다 서는 상태 한 낱말(#8108). 뜻이 있는 색(됨 · 챙길 것 · 위험 · 진행 중)만 상태 칩이고, 보통(`mute`)은 그릇 없는 글자다:
 * 「설치 안 됨」 · 「회수됨」 · 「꺼짐」이 옆의 좋은 소식보다 먼저 눈에 띄지 않는다. AI 화면과 설정이 함께 쓴다.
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
    <StatusChip
      tone={CHIP_TONE[tone]}
      data-tone={tone}
      // 진행 중은 돌림 표시를 앞에 싣는다(낱말이 뜻을 말하고 돌림은 덧붙임).
      icon={tone === "run" ? <Loader2 aria-hidden="true" className="spinner-busy" /> : undefined}
      testId={testId}
    >
      {children}
    </StatusChip>
  );
}

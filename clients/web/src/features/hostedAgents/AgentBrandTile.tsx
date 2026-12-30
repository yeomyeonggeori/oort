import { Bot } from "lucide-react";
import {
  resolveVerifiedBrandBadge,
  type VerifiedAgentBrandBadge,
} from "@momo/core/features/hostedAgents/quickAdd";
import dotsLogo from "@/assets/brand/agents/dots.png";
import grokbotLogo from "@/assets/brand/agents/grokbot.png";
import hermesLogo from "@/assets/brand/agents/hermes.png";
import museLogo from "@/assets/brand/agents/muse.png";
import pickleLogo from "@/assets/brand/agents/pickle.png";
import { cn } from "@/design/lib/cn";

// =============================================================================
// 초대 카드 · 제품 안내용 에이전트 로고 타일 (시안 I2 · I5-5, #7506).
//
// 공식 출처와 사용 조건이 확인되어 번들에 포함된 로고 파일만 등록한다.
// 이름 · 핸들 · 로컬 앱 감지만으로 로고를 붙이지 않는다 — 서버가 내려준 닫힌
// `verifiedBrandBadge` enum 과 번들 표 둘 다 일치할 때만 그림을 그린다.
// 엔진은 증명된 일반 팀 연결에도 배지를 항상 `null`로 내려주므로(ADR-0162:1757),
// 배지는 로고 표시 근거로만 쓰며 빠른 추가 허용 여부는 서버 자격 판정이 보장한다.
// 확인되지 않았거나 일반 연결은 Lucide `Bot` 기본 아이콘(`bg-agent-soft text-agent`)이다.
// =============================================================================

const VERIFIED_WEB_BRAND_LOGOS: Partial<Record<VerifiedAgentBrandBadge, string>> = {
  grokbot: grokbotLogo,
  muse: museLogo,
  dots: dotsLogo,
  pickle: pickleLogo,
  hermes: hermesLogo,
};

export function AgentBrandTile({
  verifiedBrandBadge,
  size = "md",
  logoRegistry = VERIFIED_WEB_BRAND_LOGOS,
  testId = "agent-brand-tile",
}: {
  verifiedBrandBadge: VerifiedAgentBrandBadge | null | undefined;
  /** md = 40×40 (I2 카드), sm = 32×32 (I5-5 제품 안내). */
  size?: "md" | "sm";
  /** 시험에서 검증된 번들 로고 주입용(기본은 앱 번들 표). */
  logoRegistry?: Partial<Record<VerifiedAgentBrandBadge, string>>;
  testId?: string;
}) {
  const verified = resolveVerifiedBrandBadge(verifiedBrandBadge);
  const src = verified ? logoRegistry[verified] : undefined;
  const tileClass = size === "sm" ? "size-8 rounded-md" : "size-control-lg rounded-md";
  const iconClass = size === "sm" ? "size-4" : "size-6";

  if (src) {
    return (
      <span
        data-testid={testId}
        data-brand-kind="verified"
        data-brand-id={verified}
        aria-hidden="true"
        className={cn(
          "grid shrink-0 place-items-center overflow-hidden border border-line",
          verified === "hermes" ? "bg-agent-brand-plate" : "bg-surface",
          tileClass
        )}
      >
        <img src={src} alt="" className="size-full object-cover" />
      </span>
    );
  }

  return (
    <span
      data-testid={testId}
      data-brand-kind="default"
      aria-hidden="true"
      className={cn(
        "grid shrink-0 place-items-center bg-agent-soft text-agent",
        tileClass
      )}
    >
      <Bot className={iconClass} aria-hidden="true" />
    </span>
  );
}

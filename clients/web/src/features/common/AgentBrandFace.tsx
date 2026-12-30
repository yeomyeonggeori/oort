import { useState, type ReactNode } from "react";
import type { AgentBrand } from "@momo/core/features/workspace/avatar";
import muse from "@/assets/brand/agents/muse.png";
import dots from "@/assets/brand/agents/dots.png";
import grokbot from "@/assets/brand/agents/grokbot.png";
import pickle from "@/assets/brand/agents/pickle.png";
import hermes from "@/assets/brand/agents/hermes.png";
import { resolveToolLogo } from "@/features/aiHub/tools/toolLogoCatalog";

// =============================================================================
// 에이전트 얼굴의 공식 표시 (#8170, ADR-0193 D28 증보 2026-12-22).
//
// 어느 표시인지는 코어 `agentBrandFace`가 실행 정보와 사람이 고른 제품으로 정한다(이름 · 핸들은 근거가 아니다). 이 부품은 아바타
// 상자 **안쪽**만 그린다: 상자의 크기 · 둥근 사각 틀은 부르는 아바타의 것이고, 채움은 `AGENT_BRAND_SURFACE`다.
// 네 비서의 정사각 그림은 배경과 함께 상자를 채운다. 못 뜨면 부른 쪽의 이니셜이 선다.
//
//   hermes  앱 아이콘 그림 하나로 상자를 채운다. 모서리가 투명한 검은 그림이라 어두운 화면에서도 같은 흰 판 위에 앉는다
//   claude  표식이라 둘레에 빈자리를 둔다. 코딩 도구 표(`toolLogoCatalog`)의 같은 파일
//
// 출처 · 판 · 받은 날 · 사용 조건: `legal/THIRD_PARTY_NOTICES.md` 「Agent face marks (#8170)」 · 「Coding tool marks」.
// 장식이다: 상자가 `aria-hidden`이고 이름은 곁의 글자가 말한다.
// =============================================================================

/** 공식 표시가 서는 상자의 채움. 에이전트 단 색 위에 남의 표시를 얹지 않는다. */
export const AGENT_BRAND_SURFACE: Record<AgentBrand, string> = {
  muse: "border border-avatar-edge bg-surface text-agent",
  dots: "border border-avatar-edge bg-surface text-agent",
  grokbot: "border border-avatar-edge bg-surface text-agent",
  pickle: "border border-avatar-edge bg-surface text-agent",
  hermes: "border border-avatar-edge bg-agent-brand-plate text-agent",
  claude: "border border-avatar-edge bg-surface text-agent",
};

const ART: Record<AgentBrand, { src: string | null; className: string }> = {
  muse: { src: muse, className: "block size-full object-cover" },
  dots: { src: dots, className: "block size-full object-cover" },
  grokbot: { src: grokbot, className: "block size-full object-cover" },
  pickle: { src: pickle, className: "block size-full object-cover" },
  hermes: { src: hermes, className: "block size-full object-cover" },
  claude: { src: resolveToolLogo("claude")?.light ?? null, className: "agent-brand-mark block object-contain" },
};

export function AgentBrandFace({ brand, fallback }: { brand: AgentBrand; fallback: ReactNode }) {
  const [failed, setFailed] = useState(false);
  const { src, className } = ART[brand];
  if (failed || src === null) return <>{fallback}</>;
  return (
    <img
      src={src}
      alt=""
      draggable={false}
      className={className}
      data-testid="agent-brand-face"
      data-brand={brand}
      onError={() => setFailed(true)}
    />
  );
}

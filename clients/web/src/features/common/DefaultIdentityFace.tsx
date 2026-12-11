import { useState, type ReactNode } from "react";
import type { BrandFace } from "@momo/core/features/workspace/avatar";
import badge from "@/assets/brand/kometto-badge.png";
import { OortMark } from "@/design/brand/OortMark";

// 기본 신원(코메토)의 얼굴 그림 (#6826, ADR-0201 증보 2026-12-10 KM14).
//
// 어느 그림인지는 코어 `defaultIdentityFace`가 그 자리의 실제 한 변으로 정한다(32 이상 배지,
// 미만 작은 마크). 이 부품은 아바타 상자 **안쪽**만 그린다 — 상자(크기 · 둥근 사각 틀 · agent
// 채움 · 테두리)는 부르는 아바타의 것 그대로라, 그림이 뜨기 전이나 못 떴을 때도 자리의 크기가
// 변하지 않는다.
//
//   badge  K6 배지 래스터(`KomettoMark`와 같은 파일). 늘이지 않고(`object-contain`, 1:1) 색 · 테두리 ·
//          그림자를 더하지 않는다. 못 뜨면 부른 쪽이 넘긴 지금의 이니셜(`fallback`)이 선다.
//   mark   C2-04 작은 마크(`OortMark` small, 인라인 SVG라 「못 뜸」이 없다). 색은 상자의 글자색
//          (`text-agent`)을 물려받는다 — 앱 안 락업과 같은 `currentColor` 규칙.
//
// 장식이다: 상자가 `aria-hidden`이고, 이름과 「에이전트」는 곁의 글자가 말한다.
export function DefaultIdentityFace({
  face,
  fallback,
}: {
  face: BrandFace;
  /** 배지가 못 떴을 때 서는 것 — 지금 규칙의 이니셜. */
  fallback: ReactNode;
}) {
  const [failed, setFailed] = useState(false);
  if (face === "mark") {
    return (
      <span className="flex size-full items-center justify-center" data-testid="default-identity-mark">
        <OortMark className="size-full" />
      </span>
    );
  }
  if (failed) return <>{fallback}</>;
  return (
    <img
      src={badge}
      alt=""
      draggable={false}
      className="size-full object-contain"
      data-testid="default-identity-badge"
      onError={() => setFailed(true)}
    />
  );
}

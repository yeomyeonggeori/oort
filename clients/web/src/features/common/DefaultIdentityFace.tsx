import { useState, type ReactNode } from "react";
import type { BrandFace } from "@momo/core/features/workspace/avatar";
import { ComettoPicture } from "@/design/brand/ComettoPicture";

// 기본 신원(코메토)의 얼굴 그림 (#6826, 새 그림 #8179).
//
// 이 부품은 아바타 상자 **안쪽**만 그린다. 상자(크기 · 둥근 사각 틀 · agent 채움 · 테두리)는 부르는 아바타의
// 것 그대로라, 그림이 뜨기 전이나 못 떴을 때도 자리의 크기가 변하지 않는다. 못 뜨면 부른 쪽이 넘긴
// 이니셜(`fallback`)이 선다.
//
// 코어 `defaultIdentityFace`의 두 이름(`badge` 32 이상 · `mark` 32 미만)은 폰이 아직 다른 그림으로 쓴다. 웹에서는
// 둘 다 새 얼굴이다: 새 얼굴은 16에서도 눈이 읽혀서 작은 자리에 고리를 세울 까닭이 없어졌다.
//
// 줄마다 서는 얼굴이라 움직이지 않고, 자든 깨어 있든 같은 얼굴이다(ADR-0201 KM14-4). 장식이다: 상자가
// `aria-hidden`이고, 이름과 「에이전트」는 곁의 글자가 말한다.
export function DefaultIdentityFace({
  face,
  fallback,
  px = 32,
}: {
  face: BrandFace;
  /** 그림이 못 떴을 때 서는 것 — 지금 규칙의 이니셜. */
  fallback: ReactNode;
  /** 상자의 한 변. 64부터는 얼굴 대신 가슴 위가 서므로, 그만큼 큰 상자(프로필 카드)만 넘긴다. */
  px?: number;
}) {
  const [failed, setFailed] = useState(false);
  if (failed) return <>{fallback}</>;
  return <ComettoPicture px={px} testId={`default-identity-${face}`} onError={() => setFailed(true)} />;
}

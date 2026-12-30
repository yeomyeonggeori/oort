export const VERIFIED_AGENT_BRAND_BADGES = [
  "grokbot",
  "muse",
  "dots",
  "pickle",
  "hermes",
] as const;
export type VerifiedAgentBrandBadge = (typeof VERIFIED_AGENT_BRAND_BADGES)[number];

/**
 * 공식 출처와 사용 조건이 확인된 제품 식별자만 통과시킨다.
 * 이름 · 핸들 · 로컬 감지 결과는 여기로 넘기지 않으며, 모르는 값은 모두 `null`(기본 아이콘)이다.
 */
export function resolveVerifiedBrandBadge(raw: unknown): VerifiedAgentBrandBadge | null {
  if (typeof raw !== "string") return null;
  return (VERIFIED_AGENT_BRAND_BADGES as readonly string[]).includes(raw)
    ? (raw as VerifiedAgentBrandBadge)
    : null;
}

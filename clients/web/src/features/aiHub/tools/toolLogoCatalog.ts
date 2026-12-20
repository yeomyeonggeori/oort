import { LOCAL_TOOL_IDS, type LocalToolId } from "@momo/core/features/hostedAgents/detect";

// 코딩 도구 공식 표식 닫힌 표(ADR-0193 온보딩 3판 D28, #7818).
// 출처 · 판 · 라이선스 정본: `legal/THIRD_PARTY_NOTICES.md` 「Coding tool marks (ADR-0193 D28)」.
// 출처와 사용 조건을 확인하지 못한 파일은 넣지 않는다(`null`이면 글자 표식으로 돌아간다).

export interface ToolLogoAsset {
  readonly viewBox: string;
  readonly paths: readonly string[];
  readonly fillRule?: "nonzero" | "evenodd";
  readonly source: { readonly origin: string; readonly version: string; readonly license: string };
}

export type ToolLogoRegistry = Readonly<Record<LocalToolId, ToolLogoAsset | null>>;

export const VERIFIED_TOOL_LOGOS: ToolLogoRegistry = {
  claude: null,
  codex: null,
  grok: null,
  antigravity: null,
};

export function isLocalToolId(value: string | undefined): value is LocalToolId {
  return typeof value === "string" && (LOCAL_TOOL_IDS as readonly string[]).includes(value);
}

export function resolveToolLogo(
  tool: string | undefined,
  registry: ToolLogoRegistry = VERIFIED_TOOL_LOGOS
): ToolLogoAsset | null {
  if (!isLocalToolId(tool)) return null;
  const asset = registry[tool];
  if (!asset || asset.paths.length === 0 || asset.viewBox.trim() === "") return null;
  return asset;
}

/** ADR-0193 수용 기준 17 대조용: 지원 대상 넷 중 공식 표식이 빠진 식별자 목록. */
export function missingOfficialToolLogos(
  registry: ToolLogoRegistry = VERIFIED_TOOL_LOGOS
): LocalToolId[] {
  return LOCAL_TOOL_IDS.filter((id) => resolveToolLogo(id, registry) === null);
}

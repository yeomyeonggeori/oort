import type { HostedPresetId } from "@momo/core/features/hostedAgents/presets";

/**
 * 에이전트 허브 원클릭이 마법사에 넘기는 시드. 단계 기계는 바꾸지 않고
 * identity 프리필과 (가능할 때) 첫 발급만 대신 밟는다.
 *
 * 비밀값은 여기 없다. 발급 응답은 마법사 안에서만 산다.
 */
export interface HostedWizardLaunch {
  presetId: HostedPresetId;
  displayName: string;
  handle: string;
  connectionId?: string;
  autoAdvance?: "create" | "regenerate";
  /** 저절로 채운 이름의 번호(1 = 번호 없음). 서버에서 겹치면 다음 번호로 다시 묻는다. 없으면 겹침을 그대로 말한다. */
  seedNumber?: number;
  /** 연결을 시작한 채널. 승인 화면에 골라져 있고, 끝나면 그 채널로 간다(#8037). */
  startChannelId?: string;
}

/**
 * 재발급 런치는 입력이다. 렌더 라벨(`memberNameParts` / 없는-이름 문구)을
 * 시드에 넣으면 위저드 `agentLabel` 이 그 문구를 고유명사로 쓴다 (H-R2-1).
 * 빈 이름은 빈 문자열로 남긴다.
 */
export function regenerateLaunchFromMember(input: {
  displayName?: string | null;
  handle?: string | null;
  connectionId: string;
  presetId: HostedPresetId;
}): HostedWizardLaunch {
  return {
    presetId: input.presetId,
    displayName: input.displayName ?? "",
    handle: input.handle ?? "",
    connectionId: input.connectionId,
    autoAdvance: "regenerate",
  };
}

/**
 * 원클릭 자동 발급을 지금 쏠지, 기다릴지, 영구히 내릴지.
 *
 * 열림 시점에 온라인이어야 무장한다. 유예됐거나 시드와 다른 초안이면
 * 무장 해제하고, 발급은 푸터 버튼이 이어받는다.
 */
export type AutoAdvanceDecision =
  | "fire-create"
  | "fire-regenerate"
  | "disarm"
  | "wait";

export function initialAutoAdvanceArmed(
  launch: HostedWizardLaunch | null,
  offline: boolean
): boolean {
  return launch?.autoAdvance !== undefined && !offline;
}

export function decideAutoAdvance(input: {
  armed: boolean;
  offline: boolean;
  autoAdvance: HostedWizardLaunch["autoAdvance"];
  draftReady: boolean;
  draftMatchesSeed: boolean;
  hasConnectionId: boolean;
}): AutoAdvanceDecision {
  if (!input.armed) return "wait";
  if (input.offline) return "disarm";
  if (input.autoAdvance === "create") {
    if (!input.draftReady) return "wait";
    if (!input.draftMatchesSeed) return "disarm";
    return "fire-create";
  }
  if (input.autoAdvance === "regenerate") {
    if (!input.hasConnectionId) return "wait";
    return "fire-regenerate";
  }
  return "wait";
}

import type { LocaleService } from "../../i18n";
import type { PlainMessageKey } from "../../i18n/keys";
import type { MemoryNotice } from "../memory/model";

// =============================================================================
// AI 화면 「기억」 탭 · 개요 「기억」 카드 상태 판정 모델 (ADR-0196 D12 증보 · ADR-0198 증보 3).
//
// 기억 고지 응답(`GET /v1/workspaces/{ws}/memory/notice`, 모든 활성 사람 멤버가 읽음)에서
// 팀 기억의 상태 칩(켜짐 · 멈춤 · 꺼짐), 「요약 쉬는 중」 칩, 탭 이름 옆 점, 맨 위 까닭 띠를
// 한 순수 함수로 판정한다. 서버 · DB · 공개 API 변경 없이 웹 화면의 세 자리(개요 카드 ·
// 탭 점 · 기억 화면 머리)가 늘 같은 답을 쓰게 한다.
//
// 운영자가 아닌 멤버 화면에는 키 · 모델 · 호스트 값을 노출하지 않는다(`resolveAiMemorySummaryAi`).
// =============================================================================

export const AI_MEMORY_BROWSER_PATH = "/memory";
export const AI_MEMORY_SETTINGS_PATH = "/settings?section=memory";

export type AiMemoryTeamState = "on" | "paused" | "off";
export type AiMemoryChipTone = "ok" | "warn" | "neutral";

export interface AiMemoryChipSpec {
  readonly kind: "state" | "summaryPaused";
  readonly labelKey: PlainMessageKey;
  readonly tone: AiMemoryChipTone;
}

export interface AiMemoryStatusVerdict {
  /** 팀 기억 상태: 켜짐(`on`) · 멈춤(`paused`) · 꺼짐(`off`). */
  readonly teamState: AiMemoryTeamState;
  /** 팀 기억이 켜져 있고 멈추지 않았는데 요약 AI가 비어 있는 상태(「요약 쉬는 중」). */
  readonly summaryPaused: boolean;
  /** 개요 카드 · 기억 화면 머리에 세우는 칩 목록. */
  readonly chips: readonly AiMemoryChipSpec[];
  /** 「기억」 탭 이름 옆 챙길 것 점 표시 여부. */
  readonly showTabDot: boolean;
  /** 점이 섰을 때 낭독 이름에 붙이는 사전 키(점 없으면 null). */
  readonly tabDotLabelKey: PlainMessageKey | null;
  /** 기억 화면 맨 위 까닭 띠 표시 여부. */
  readonly showSummaryBanner: boolean;
  /** 까닭 띠 문장 사전 키(띠 없으면 null). */
  readonly summaryBannerKey: PlainMessageKey | null;
}

const STATE_CHIP_BY_TEAM_STATE: Readonly<Record<AiMemoryTeamState, AiMemoryChipSpec>> = {
  on: { kind: "state", labelKey: "aiHub.memory.chipOn", tone: "ok" },
  paused: { kind: "state", labelKey: "aiHub.memory.chipPaused", tone: "warn" },
  off: { kind: "state", labelKey: "aiHub.memory.chipOff", tone: "neutral" },
};

const SUMMARY_PAUSED_CHIP: AiMemoryChipSpec = {
  kind: "summaryPaused",
  labelKey: "aiHub.memory.chipSummaryPaused",
  tone: "warn",
};

/**
 * 기억 고지 응답 하나에서 칩 · 탭 점 · 맨 위 까닭 띠를 판정한다.
 *
 * 6조합 표 (켜짐 · 멈춤 · 꺼짐 × 요약 있음 · 없음):
 * - 켜짐  + 요약 있음 → 칩 `[켜짐]`                  · 점 없음 · 띠 없음
 * - 켜짐  + 요약 없음 → 칩 `[켜짐, 요약 쉬는 중]`    · 점 있음 · 띠 있음
 * - 멈춤  + 요약 있음 → 칩 `[멈춤]`                  · 점 없음 · 띠 없음
 * - 멈춤  + 요약 없음 → 칩 `[멈춤]`                  · 점 없음 · 띠 없음
 * - 꺼짐  + 요약 있음 → 칩 `[꺼짐]`                  · 점 없음 · 띠 없음
 * - 꺼짐  + 요약 없음 → 칩 `[꺼짐]`                  · 점 없음 · 띠 없음
 */
export function judgeAiMemoryStatus(
  notice: Pick<MemoryNotice, "enabled" | "paused" | "summary">
): AiMemoryStatusVerdict {
  const teamState: AiMemoryTeamState = !notice.enabled ? "off" : notice.paused ? "paused" : "on";
  const summaryPaused = teamState === "on" && !notice.summary.configured;
  const stateChip = STATE_CHIP_BY_TEAM_STATE[teamState];
  return {
    teamState,
    summaryPaused,
    chips: summaryPaused ? [stateChip, SUMMARY_PAUSED_CHIP] : [stateChip],
    showTabDot: summaryPaused,
    tabDotLabelKey: summaryPaused ? "aiHub.memory.chipSummaryPaused" : null,
    showSummaryBanner: summaryPaused,
    summaryBannerKey: summaryPaused ? "aiHub.memory.bannerSummaryUnset" : null,
  };
}

/** 「무엇이 기억되나」 네 줄의 사전 키. */
export const AI_MEMORY_WHAT_IS_REMEMBERED_KEYS: readonly PlainMessageKey[] = [
  "aiHub.memory.whatChannelSummaries",
  "aiHub.memory.whatConfirmedItems",
  "aiHub.memory.whatDmExcluded",
  "aiHub.memory.whatControlsInSettings",
];

export type AiMemorySummaryAiView =
  | { readonly kind: "plain"; readonly key: PlainMessageKey }
  | {
      readonly kind: "providerAndModel";
      readonly key: "aiHub.memory.summaryAiProviderAndModel";
      readonly provider: string;
      readonly model: string;
    }
  | {
      readonly kind: "providerDefaultModel";
      readonly key: "aiHub.memory.summaryAiProviderDefaultModel";
      readonly provider: string;
    }
  | { readonly kind: "modelOnly"; readonly model: string };

/**
 * 「요약에 쓰는 AI」 한 줄의 표현을 고른다.
 *
 * 권한 경계(fail-closed): 운영자(`isOperator === true`)로 확인된 경우에만 제공자 · 모델 이름을
 * 돌려준다. 운영자가 아니거나 아직 확인 전이면 요약 설정 여부만 말하고 모델 · 키 · 호스트 값은
 * 일절 넘기지 않는다.
 */
export function resolveAiMemorySummaryAi(
  summary: MemoryNotice["summary"],
  isOperator: boolean
): AiMemorySummaryAiView {
  if (!summary.configured) {
    return { kind: "plain", key: "aiHub.memory.summaryAiUnset" };
  }
  if (!isOperator) {
    return { kind: "plain", key: "aiHub.memory.summaryAiConfiguredMember" };
  }
  const provider = summary.provider?.name?.trim() || null;
  const model = summary.modelId?.trim() || null;
  if (provider !== null && model !== null) {
    return { kind: "providerAndModel", key: "aiHub.memory.summaryAiProviderAndModel", provider, model };
  }
  if (provider !== null) {
    return { kind: "providerDefaultModel", key: "aiHub.memory.summaryAiProviderDefaultModel", provider };
  }
  if (model !== null) {
    return { kind: "modelOnly", model };
  }
  return { kind: "plain", key: "aiHub.memory.summaryAiConfigured" };
}

/** `resolveAiMemorySummaryAi` 결과를 현재 로케일 문자열로 푼다. */
export function formatAiMemorySummaryAi(
  summary: MemoryNotice["summary"],
  isOperator: boolean,
  formatMessage: LocaleService["formatMessage"]
): string {
  const view = resolveAiMemorySummaryAi(summary, isOperator);
  if (view.kind === "plain") return formatMessage(view.key);
  if (view.kind === "providerAndModel") {
    return formatMessage(view.key, { provider: view.provider, model: view.model });
  }
  if (view.kind === "providerDefaultModel") {
    return formatMessage(view.key, { provider: view.provider });
  }
  return view.model;
}

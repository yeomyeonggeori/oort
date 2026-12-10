import type { AiMemoryStatusVerdict } from "@momo/core/features/ai/aiHubMemoryModel";
import type { LocalHarnessId } from "@momo/core/features/hostedAgents/detect";
import type { AccountsInput } from "./aiHubOverviewModel";

// =============================================================================
// AI 개요 맨 위 「챙길 것」 카드의 줄 판정 (시안 10 H2 추천 가, ADR-0196 D12 증보 · ADR-0198 증보 3).
//
// 지금 손봐야 할 것만 줄로 세운다. 줄이 0이면 카드도 0이다(조용한 화면은 비어 있다).
// 새 서버 호출은 없다: 기억 탭이 쓰는 판정(`judgeAiMemoryStatus`)과 이 기기의 내 도구 감지만 읽는다.
//
// 줄은 두 종류다.
// - `summaryUnset`: 기억 판정의 「요약 쉬는 중」(`summaryPaused`)과 같은 값. 탭의 점 · 기억 화면 머리의
//   칩과 한 판정이라, 그 판정이 바뀌면 이 줄도 함께 바뀐다. 운영자에게만 행동(「AI 고르기」)이 붙는다.
// - `toolLoginExpired`: 이 기기에 설치된 내 도구 가운데 로그인이 풀린 것(`needs_login`) 하나마다 한 줄.
//   브라우저(`web`)와 감지 전(`probes === null`) · 알 수 없음(`unknown`) · 설치 안 됨은 줄을 세우지 않는다.
//   이 기기의 감지만 읽으므로 다른 멤버의 도구 상태는 읽지 않는다.
// =============================================================================

export type AiHubAttentionRow =
  | {
      readonly kind: "summaryUnset";
      /** 운영자면 `pickAi`(「모델과 키」로 감), 운영자가 아니면 행동 없이 글만. */
      readonly action: "pickAi" | null;
    }
  | {
      readonly kind: "toolLoginExpired";
      readonly tool: LocalHarnessId;
    };

export interface AiHubAttentionInput {
  /** 기억 탭 칸의 판정. 팀 기억을 싣지 않거나 아직 못 읽었으면 null(줄 0). */
  readonly memory: Pick<AiMemoryStatusVerdict, "summaryPaused"> | null;
  /** 서버 운영자로 확인됐는지(`GET /v1/provider/link` 200). 확인 전 · 403은 false. */
  readonly isOperator: boolean;
  /** 이 기기의 내 도구 감지. 브라우저는 `web`. */
  readonly tools: AccountsInput;
}

/**
 * 여섯 조합 표 (요약 있음 · 없음 × 도구 로그인됨 · 풀림 · 알 수 없음, 데스크탑 · 운영자):
 * - 요약 있음 + 로그인됨     → []
 * - 요약 있음 + 풀림         → [도구 로그인 풀림]
 * - 요약 있음 + 알 수 없음   → []
 * - 요약 없음 + 로그인됨     → [요약 빔]
 * - 요약 없음 + 풀림         → [요약 빔, 도구 로그인 풀림]
 * - 요약 없음 + 알 수 없음   → [요약 빔]
 */
export function judgeAiHubAttention(input: AiHubAttentionInput): AiHubAttentionRow[] {
  const rows: AiHubAttentionRow[] = [];
  if (input.memory?.summaryPaused === true) {
    rows.push({ kind: "summaryUnset", action: input.isOperator ? "pickAi" : null });
  }
  if (input.tools.kind === "desktop" && input.tools.probes !== null) {
    for (const probe of input.tools.probes) {
      if (probe.installed && probe.auth === "needs_login") {
        rows.push({ kind: "toolLoginExpired", tool: probe.id });
      }
    }
  }
  return rows;
}

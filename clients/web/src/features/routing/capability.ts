// =============================================================================
// 이 서버가 무엇을 할 수 있는가 (ADR-0134, MOMO-626).
//
// 이 화면은 서버 두 세대 앞에 동시에 선다. 그래서 "지원한다"는 말은 한 덩어리가
// 아니라 **서로 다른 사실들**이고, 여기서는 그것을 따로 판정한다. 하나로
// 뭉쳐 두면 한쪽 사실로 다른 쪽을 잠그게 되고, 그것이 R1 리뷰가 잡은 B1·B2다.
//
//   ① 모델 축 (agent_profile.model_pref)
//      ADR-0131 D2. **모든 세대의 서버가 가지고 있다.** PUT profile은 modelPref를
//      받고(momowebqa 실측 200), 멘션 run은 그 값을 실제로 쓴다
//      (MessageRoutes.resolveProfileModel). 그래서 모델 편집은 이 파일의 어떤
//      프로브 결과로도 잠기지 않는다. 여기에 판정 함수가 없는 이유가 그것이다.
//
//   ② effort 축 (provider×model 표 + agent_profile.effort_pref)
//      ADR-0134 D2/D3. 프로브는 `GET /v1/provider/effort-table` 하나다. 부작용이
//      없고, 테넌트 행을 읽지 않으며, 자격증명을 담지 않는다(ADR-0004). 이 경로가
//      있으면 그 서버에는 effort 축이 올라가 있다(MOMO-621).
//
// 메시지 한 건의 `routing`은 묻지 않는다: 새 앱은 그 칸을 보내지 않고, 모델은 에이전트 화면에서만 바꾼다(ADR-0134 증보 2026-12-28).
//
// 판정의 규칙은 모두 같다: **못 물어본 것과 아니라고 들은 것은 다른 사실이다.**
// 404/405/501만 "없다"로 읽고, 401/403/네트워크/모르는 모양은 "확인하지 못했다"로
// 남긴다. 그리고 어느 쪽으로도 확정되지 않으면 컨트롤은 잠긴 채로 둔다(fail
// closed): 적용되지 않을지도 모르는 선택을 받아 두는 것이 이 표면에서 가장 나쁜
// 실패다.
//
// 배운 판정은 react-query 캐시가 아니라 모듈 스토어에 둔다. 프로브 결과는 서버가
// 준 데이터지만 이 판정은 "우리가 방금 거절당했다"는 클라이언트 사실이고, 쿼리
// 무효화로 지워지면 안 되기 때문이다. 대신 **서버 주소+워크스페이스로 범위를 건다**:
// 로그아웃하고 다른 서버로 들어간 사람에게 앞 서버의 판정을 물려주면, 그 화면은
// 아무도 말한 적 없는 사실을 말하게 된다(R1 M5).
// =============================================================================

import { useCallback, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ApiError,
  fetchAgentAllowedModels,
  fetchEffortTable,
} from "@momo/core/lib/api";
import type { MessageService } from "@momo/core/i18n/types";
import { NetworkError, networkErrorMessage } from "@momo/core/lib/http";
import { apiBase } from "@/lib/serverBase";
import { useSession } from "@/app/session";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { parseEffortTable, type EffortTable } from "@momo/core/features/routing/routingModel";

export type RoutingSupport = "checking" | "ready" | "absent" | "unknown";

/** One request serves both readers below; TanStack dedupes on this key. */
function useAllowedModelsQuery(agentMemberId: string | null) {
  const { workspaceId } = useSession();
  const key = agentMemberId?.toLowerCase() ?? null;
  return useQuery({
    queryKey: ["routing", "allowed-models", workspaceId.toLowerCase(), key],
    queryFn: ({ signal }) =>
      fetchAgentAllowedModels(workspaceId, agentMemberId as string, signal),
    enabled: agentMemberId !== null,
    retry: false,
    staleTime: 30_000,
    retryOnMount: false,
    refetchOnWindowFocus: false,
  });
}

/**
 * An agent-specific allow-list is additive capability data: a missing old
 * endpoint, malformed 200 body, or transient failure all mean "not received",
 * not an empty model policy. Callers keep the broad, explained fallback then.
 */
export function useAllowedAgentModels(agentMemberId: string | null): readonly string[] | null {
  return useAllowedModelsQuery(agentMemberId).data ?? null;
}

// ---- ③ 에이전트 편집 축 (프로필 쓰기 · 일시정지) -------------------------------
//
// 앞의 둘과 같은 이유로 따로 판정한다. ①의 모델 편집과 ②의
// effort 표는 **읽기**에 대한 사실이지만, 허브의 [프로필 변경 저장]과 [에이전트
// 일시정지]는 `PUT …/agents/{a}/profile`과 `PUT …/agents/{a}/pause`를 부른다.
// 그 둘이 없는 서버가 지금 실재한다: B5.2가 `POST …/agents`와 `GET …/profile`만
// 올렸고(diff matrix D-4), 편집 표면은 B5.3a의 것이다.
//
// 그 서버에서 허브는 이렇게 거짓말을 했다. `GET profile`이 404를 답하면 훅은
// 그것을 "아직 프로필이 없다"로 읽고(useAgentProfile: 같은 경로의 PUT이 upsert
// 이므로 옳은 독법이다) 폼을 빈 초안으로 연다. ②의 effort 표는 B4.2 이후 200이라
// 강도 선택기까지 열린다(B4 diff §10.4가 이 뒤집힘을 예고해 뒀다). 그래서 화면은
// "변경을 저장하면 프로필이 만들어집니다"라고 약속하고, 누르면 404를 받는다.
// 프로브 하나가 없어서가 아니라, **쓰기 표면에 대해 아무도 묻지 않아서** 생긴
// 거짓말이다.
//
// 물음은 `GET …/agents/{a}/allowed-models`다. 이 경로를 고른 이유는 취향이 아니라
// 실측이다: Swift는 세 라우트를 한 `AgentProfileRoutes.add(to:)`에 함께 걸고
// (`get allowed-models` · `put profile` · `put pause`), B5.3a 패킷도 그 셋을 한
// 항목으로 연다. 즉 이 읽기가 있다는 것은 그 쓰기들이 있다는 것과 같은 사실이고,
// 읽기라서 부작용이 없다. 프로필 GET은 이 물음에 쓸 수 없다 — B5.2 서버에도
// 있으므로 두 세대를 가르지 못한다.
//
// 판정 규칙은 이 파일의 나머지와 같다: 404/405/501만 "없다"로 읽고, 그 밖은
// "확인하지 못했다"로 남기며, 확정되지 않으면 쓰기 컨트롤은 잠긴다.

/** 편집 표면이 없는 서버의 표준 문장. */
export const AGENT_EDIT_UNSUPPORTED_REASON =
  "이 서버는 아직 에이전트 프로필 편집과 일시정지를 지원하지 않아요.";

const AGENT_EDIT_UNKNOWN_REASON =
  "이 서버가 에이전트 프로필 편집을 받는지 확인하지 못했어요.";

const AGENT_EDIT_FORBIDDEN_REASON =
  "이 계정으로는 이 에이전트의 설정을 읽을 수 없어 편집 가능 여부를 확인하지 못했어요.";

export interface AgentEditingCapability {
  support: RoutingSupport;
  /** 잠긴 이유. ready면 null. */
  reason: string | null;
  /** 서버를 새로 올렸을 때 새로고침 없이 회복하는 경로. */
  recheck: () => void;
}

/** 프로브의 답을 판정으로. 순수 함수라 단위 테스트가 계약을 고정한다. */
export function verdictFromAgentEditProbe(
  formatMessage: MessageService["formatMessage"],
  error: unknown
): CapabilityVerdict {
  if (error instanceof ApiError) {
    if (error.status === 404 || error.status === 405 || error.status === 501) {
      return { support: "absent", reason: AGENT_EDIT_UNSUPPORTED_REASON };
    }
    if (error.status === 401 || error.status === 403) {
      return { support: "unknown", reason: AGENT_EDIT_FORBIDDEN_REASON };
    }
    return {
      support: "unknown",
      reason: `${AGENT_EDIT_UNKNOWN_REASON} ${unsettledAnswerClause(error.status)}`,
    };
  }
  if (error instanceof NetworkError) {
    return { support: "unknown", reason: networkErrorMessage(formatMessage, error) };
  }
  return { support: "unknown", reason: AGENT_EDIT_UNKNOWN_REASON };
}

export function useAgentEditingCapability(
  agentMemberId: string | null
): AgentEditingCapability {
  const formatMessage = useFormatMessage();
  const query = useAllowedModelsQuery(agentMemberId);
  const recheck = useCallback(() => {
    void query.refetch();
  }, [query]);

  if (agentMemberId === null) {
    return { support: "unknown", reason: AGENT_EDIT_UNKNOWN_REASON, recheck };
  }
  if (query.isPending) return { support: "checking", reason: null, recheck };
  if (query.error) {
    const verdict = verdictFromAgentEditProbe(formatMessage, query.error);
    return { support: verdict.support, reason: verdict.reason, recheck };
  }
  // A 200 whose body this client cannot use is still a 200: the route is
  // mounted, so the writes beside it are too. The unusable list is the allow-list
  // reader's problem (it falls back to the broad picker), not this verdict's.
  return { support: "ready", reason: null, recheck };
}

export interface CapabilityVerdict {
  support: Exclude<RoutingSupport, "checking">;
  /** 사용자에게 보여줄 사유. ready면 null. */
  reason: string | null;
}

/** effort 축 absent 판정의 표준 문장. 표면마다 뒤에 자기 결과를 한 문장 덧붙인다. */
export const UNSUPPORTED_REASON =
  "이 서버에서는 아직 추론 강도를 정할 수 없어요.";

const UNREADABLE_REASON =
  "서버가 보낸 모델·추론 강도 표를 읽지 못했어요. 서버 버전을 확인하세요.";

const FORBIDDEN_REASON =
  "이 계정으로는 모델·추론 강도 표를 읽을 수 없어 지원 여부를 확인하지 못했어요.";

/**
 * 서버가 답은 했지만 그 답이 기능 유무에 대한 진술이 아닐 때, 사람에게 할 말.
 *
 * **서버가 준 영어 원문은 붙이지 않는다**(R2 M1). `error.message`를 한국어 문장
 * 사이에 끼우면 화면에 "…확인하지 못했습니다. internal error 확인될 때까지…"가
 * 그대로 렌더된다: 문장이 아니라 로그 조각이고, 이 파일이 `noteRoutingUnsupported`
 * 에서 스스로 세운 규칙("원문이 필요한 사람은 네트워크 탭을 본다")과도 어긋난다.
 * 대신 상태 코드를 사람이 판단할 수 있는 세 갈래로 접어서 말한다.
 */
function unsettledAnswerClause(status: number): string {
  if (status === 429) return "요청이 잦아 서버가 이번 물음을 받지 않았어요.";
  if (status >= 500) return "서버가 오류로 답했어요.";
  return "서버가 이 물음을 받지 않았어요.";
}

/** 200 본문을 판정으로. 모르는 모양은 absent가 아니라 unknown이다. */
export function verdictFromBody(raw: unknown): {
  verdict: CapabilityVerdict;
  table: EffortTable | null;
} {
  const table = parseEffortTable(raw);
  if (table === null) {
    return {
      verdict: { support: "unknown", reason: UNREADABLE_REASON },
      table: null,
    };
  }
  return { verdict: { support: "ready", reason: null }, table };
}

/**
 * 프로브가 던진 오류를 판정으로.
 *
 * 404/405/501만 "없다"로 읽는다. 이 세 개는 라우터가 그 경로를 모른다는 서버의
 * 직접 답이다. 401/403은 권한 이야기이고, NetworkError는 아무도 답하지 않은
 * 것이라(lib/http) 둘 다 기능 유무에 대한 진술이 아니다.
 */
export function verdictFromError(
  formatMessage: MessageService["formatMessage"],
  error: unknown
): CapabilityVerdict {
  if (error instanceof ApiError) {
    if (error.status === 404 || error.status === 405 || error.status === 501) {
      return { support: "absent", reason: UNSUPPORTED_REASON };
    }
    if (error.status === 401 || error.status === 403) {
      return { support: "unknown", reason: FORBIDDEN_REASON };
    }
    return {
      support: "unknown",
      reason: `지원 여부를 확인하지 못했어요. ${unsettledAnswerClause(error.status)}`,
    };
  }
  if (error instanceof NetworkError) {
    return { support: "unknown", reason: networkErrorMessage(formatMessage, error) };
  }
  return { support: "unknown", reason: "지원 여부를 확인하지 못했어요." };
}

/**
 * 프로필 쓰기가 "이 서버는 그 필드를 모른다"고 거절당한 것인가.
 *
 * 400 가운데 **모양 거절만** 골라낸다. 서버의 closed-world 디코더는 모르는 키를
 * "unknown … field"로 답하고(AgentProfileInput / CreateAgentRunRequest /
 * RunRoutingInput), 정당한 게이트 거절은 "routing.model is not in
 * workspace.settings.allowed_agent_models"처럼 다른 문장이다. 후자까지 capability
 * 강등으로 읽으면, 허용목록 밖 모델을 한 번 고른 것 때문에 기능 전체가 없는
 * 것처럼 화면이 바뀐다.
 *
 * 404는 **여기에 들어오지 않는다**(R1 M3). 이 판정을 쓰는 유일한 호출자는 프로필
 * PUT이고, 그 경로의 404는 "그 사이에 에이전트가 사라졌다"는 뜻이지 "이 서버에
 * effort 축이 없다"는 뜻이 아니다. 경로 자체가 없는 서버는 effort-table 프로브가
 * 이미 404로 답한다.
 */
export function isUnknownFieldRejection(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  return error.status === 400 && /unknown/i.test(error.message);
}

// ---- 서버 한 대에 대해 배운 것 ------------------------------------------------

/**
 * 판정의 범위. 주소가 바뀌면 다른 서버이고, 워크스페이스가 바뀌면 허용목록과
 * 에이전트가 다르다. 둘 중 하나만 달라도 앞서 배운 것은 이 화면의 사실이 아니다.
 */
export function routingScope(workspaceId: string): string {
  return `${apiBase()}|${workspaceId.toLowerCase()}`;
}

interface ServerFacts {
  scope: string;
  /** 프로필 effort 쓰기가 모양 거절을 당했다. */
  effortWriterAbsent: boolean;
}

let facts: ServerFacts | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

/**
 * effort를 실은 프로필 쓰기가 모양 거절을 당했다. 그 사실을 이 서버에 대해 기억한다.
 *
 * 스토어는 항상 새 객체로 갈아 끼운다: `useSyncExternalStore`는 스냅샷을 `Object.is`로 비교해서
 * 같은 참조면 렌더를 건너뛴다. 서버가 준 영어 원문은 그대로 화면에 올리지 않는다(사람에게는 표준
 * 문장을, 원문이 필요한 사람은 네트워크 탭을 본다).
 */
export function noteRoutingUnsupported(scope: string): void {
  if (facts !== null && facts.scope === scope && facts.effortWriterAbsent) return;
  facts = { scope, effortWriterAbsent: true };
  emit();
}

/** 지금까지 배운 사유. 훅 밖에서도 읽을 수 있어야 판정이 한 벌로 남는다. */
export function learnedRoutingReason(scope: string): string | null {
  if (facts === null || facts.scope !== scope) return null;
  return facts.effortWriterAbsent ? UNSUPPORTED_REASON : null;
}

/** 테스트용. 프로덕션 경로에서는 호출하지 않는다. */
export function resetLearnedRoutingSupport(): void {
  facts = null;
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function snapshot(): ServerFacts | null {
  return facts;
}

// ---- effort 축 --------------------------------------------------------------

export interface RoutingCapability {
  support: RoutingSupport;
  table: EffortTable | null;
  reason: string | null;
  /** 다시 물어본다. 서버를 새로 올렸을 때 새로고침 없이 회복하는 경로. */
  recheck: () => void;
}

/**
 * 프로브 한 번, 세션 내내 공유. staleTime을 무한대로 두는 이유는 이것이
 * 데이터가 아니라 서버의 형상이기 때문이다: 채널을 옮길 때마다 다시 물어볼
 * 값이 아니고, 바뀌었다면 [다시 확인]이 있다.
 */
export function useRoutingCapability(): RoutingCapability {
  const { workspaceId } = useSession();
  const formatMessage = useFormatMessage();
  const scope = routingScope(workspaceId);
  const state = useSyncExternalStore(subscribe, snapshot, snapshot);
  const query = useQuery({
    queryKey: ["routing", "effort-table", scope],
    queryFn: async ({ signal }) => fetchEffortTable(signal),
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
    // 실패도 답이다. 기본값은 오류가 난 쿼리를 새 구독자가 붙을 때마다 다시
    // 던지는데, 이 프로브에서는 그것이 곧 채널을 옮기고 다이얼로그를 열 때마다
    // 404를 다시 받는다는 뜻이다(momowebqa 실측: 한 페이지에서 3회). 서버의
    // 형상은 그렇게 자주 바뀌지 않고, 바뀌었을 때의 회복 경로는 [다시 확인]이다.
    retryOnMount: false,
    refetchOnWindowFocus: false,
  });

  const recheck = useCallback(() => {
    void query.refetch();
  }, [query]);

  const learned =
    state !== null && state.scope === scope && state.effortWriterAbsent;
  if (learned) {
    return { support: "absent", table: null, reason: UNSUPPORTED_REASON, recheck };
  }
  if (query.isPending) {
    return { support: "checking", table: null, reason: null, recheck };
  }
  if (query.error) {
    const verdict = verdictFromError(formatMessage, query.error);
    return { support: verdict.support, table: null, reason: verdict.reason, recheck };
  }
  const { verdict, table } = verdictFromBody(query.data);
  return { support: verdict.support, table, reason: verdict.reason, recheck };
}

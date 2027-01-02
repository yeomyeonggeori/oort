import { ApiError, authedResponse } from "../../lib/api";
import { fetchWithDeadline, type HttpResponse } from "../../lib/http";
import type { HostedSeatInboxRow } from "../inbox/serverInbox";
import { bool, num, record, responseRecord, WireShapeError } from "../../lib/wire";
import { bindCredential, credentialUrl } from "../../lib/requestBinding";
import type { HostedConfirmApproval } from "./approval";
import { DOORBELL_REGISTER_TIMEOUT_MS } from "./doorbell";
import {
  parseHostedConnection,
  type HostedAgentConnection,
  type HostedInvocationScope,
  type SubscriptionHarnessWire,
} from "./model";
import type { OauthApproveRequest, OauthDenyRequest } from "./oauthConsent";
import {
  parseHostedSeatList,
  parseHostedSeatSend,
  parseHostedSeatWithdraw,
  type HostedSeatListResult,
  type HostedSeatSendResult,
  type HostedSeatWithdrawResult,
} from "./seatRequest";
import {
  buildAgentInviteCreateBody,
  parseAgentInviteAnswer,
  parseAgentInviteList,
  parseAgentInviteWithCode,
  type AgentInviteClassification,
  type AgentInviteDraft,
  type AgentInviteListResult,
  type AgentInviteResult,
  type AgentInviteWithCodeResult,
} from "./agentInvite";
import {
  parseQuickAddApprove,
  parseQuickAddList,
  type QuickAddApproveResult,
  type QuickAddListResult,
  type VerifiedAgentBrandBadge,
} from "./quickAdd";

// =============================================================================
// REST client for hosted agent connections (ADR-0162 HAP-E3, openapi `agents`).
//
//   GET  /v1/workspaces/{ws}/members/me/personal-external-registration    registration
//   POST /v1/workspaces/{ws}/hosted-agent-connections                       create
//   GET  /v1/workspaces/{ws}/hosted-agent-connections                       list
//   GET  /v1/workspaces/{ws}/hosted-agent-connections/{id}                  get
//   POST …/{id}/pairing-challenge/regenerate                                regenerate
//   POST …/{id}/confirm                                                     confirm
//   POST …/{id}/disconnect                                                  disconnect
//   POST …/{id}/cleanup-artifacts/{artifactId}/acknowledge                  acknowledge
//   POST …/{id}/disconnect/complete                                         complete
//   PUT  …/{id}/doorbell                                                    register doorbell (ADR-0171)
//   DELETE …/{id}/doorbell                                                  unregister doorbell
//   GET/PUT/DELETE …/{id}/dm-approvals[/{channel}]                          1:1 DM 승인 (#2915)
//   GET  /v1/workspaces/{ws}/channels/{channel}/agent-dm-delivery           DM 전달 상태 (#2891)
//   POST …/{id}/seat-requests                                               채널 앉히기 요청 (R91)
//   GET  …/{id}/seat-requests                                               내 앉히기 요청 (R97)
//
// 아래 셋은 HAP-UX2(#1362)가 열었다. 앞선 다섯과 한 파일에 사는 이유는 자격증명
// 경계가 같기 때문이다 — 다만 방향이 반대다: 앞의 셋이 원문을 **받아** 오는 반면
// 해제 셋은 아무 비밀값도 오가지 않는다. 그래서 `cache: "no-store"` 도 셋에는
// 없다. 없는 이유를 적어 두지 않으면 다음 사람이 「일관성」으로 붙인다.
//
// ## 비밀값 경계 (features/webhooks/api.ts 와 같은 규율, 같은 이유)
//
// 다섯 중 셋이 본문에 원문 비밀값을 싣는다(create·regenerate 는 pairing 값,
// confirm 은 active 자격증명). 서버는 그 셋에 `Cache-Control: no-store` 를 강제하고
// 해시만 보관한다. 클라이언트가 지켜야 할 두 가지를 여기서 지킨다:
//
//   1. 그 셋은 `cache: "no-store"` 로 보낸다. 서버가 안 들겠다는 본문을 브라우저
//      HTTP 캐시에 들라고 요청하지 않는다.
//   2. **이 파일은 아무것도 로그하지 않는다.** 실패에 `console.warn(error)` 한 줄이
//      들어가면 일회성 자격증명이 화면보다 오래 사는 devtools 버퍼로 간다.
//
// 목록·조회 응답에는 비밀값이 없고(openapi), `./model` 의 파서가 필드를 하나씩
// 다시 지으므로 서버가 그 약속을 어겨도 화면에 닿지 않는다.
// =============================================================================

async function hostedRequest(
  path: string,
  init: RequestInit = {},
  timeoutMs?: number
): Promise<unknown> {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json");
  headers.set("Accept", "application/json");
  const bound = bindCredential();
  if (bound.token) headers.set("Authorization", `Bearer ${bound.token}`);
  const res = await fetchWithDeadline(credentialUrl(bound, path), { ...init, headers }, timeoutMs);
  if (!res.ok) {
    // 화면은 `hostedFailureMessage` 로 한국어를 짓고, 이 문자열은
    // 진단용으로 오류에만 남는다.
    const body = res.jsonOrNull<{ error?: { message?: string; code?: string } }>();
    // `error.code`는 서버가 이름 붙인 거절(예: claude_subscription_agent_paused)이다.
    // 문장은 다시 쓰일 수 있지만 코드는 그렇지 않다 — 화면은 코드로 가른다(#3389).
    const code = typeof body?.error?.code === "string" ? body.error.code : undefined;
    throw new ApiError(res.status, body?.error?.message ?? `HTTP ${res.status}`, code, res.retryAfterSeconds);
  }
  return responseRecord(res.json<unknown>());
}

export function personalExternalRegistrationQueryKey(workspaceId: string, memberId: string) {
  return ["hosted-agents", "personal-external-registration", workspaceId, memberId] as const;
}

export async function getMyPersonalExternalRegistration(workspaceId: string): Promise<boolean> {
  const response = await hostedRequest(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/members/me/personal-external-registration`
  );
  const canRegister = bool(response, "canRegister");
  if (canRegister === undefined) throw new WireShapeError();
  return canRegister;
}

function collection(workspaceId: string): string {
  return `/v1/workspaces/${encodeURIComponent(workspaceId)}/hosted-agent-connections`;
}

function connection(workspaceId: string, connectionId: string): string {
  return `${collection(workspaceId)}/${encodeURIComponent(connectionId)}`;
}

export interface CreateHostedConnectionInput {
  product?: "dots";
  displayName: string;
  handle: string;
  authMode: string;
  /**
   * ADR-0193 D4 (#2815). 구독 경로 합류는 `owner_only` + `subscriptionHarness`
   * 둘을 함께 보낸다(하나만 오면 서버 400). 서버 킬 스위치가 꺼져 있으면 409.
   * 팀 에이전트 경로는 둘 다 생략한다(서버 기본 `workspace`).
   */
  invocationScope?: HostedInvocationScope;
  subscriptionHarness?: SubscriptionHarnessWire;
  /** ADR-0162 증보 18. 「나만」을 고른 때에만 `"personal"`을 싣는다. */
  classification?: AgentInviteClassification;
}

/**
 * 201. 전용 agent member, `paused=true` 프로필, `pairing_pending` 커넥션, pairing
 * 값이 한 transaction 으로 생긴다. 기존 agent 에 덧붙이는 경로는 v0 에 없다.
 */
export function createHostedConnection(
  workspaceId: string,
  input: CreateHostedConnectionInput
): Promise<unknown> {
  return hostedRequest(collection(workspaceId), {
    method: "POST",
    cache: "no-store",
    body: JSON.stringify(input),
  });
}

export interface RegisterSubscriptionAgentInput {
  harness: SubscriptionHarnessWire;
  /** 이 설치의 임의 id(앱이 만든다, 8-64자). 호출자·하네스와 함께 멱등 키다. */
  deviceId: string;
  deviceLabel?: string;
  /** 사람이 이름을 직접 고쳤을 때만. 생략하면 서버가 `<이름>-claude` 기본값과 -2… 를 정한다. */
  handle?: string;
  displayName?: string;
}

/**
 * 로그인 직후 대행 등록(ADR-0193 D15, #3392). 201(새로)/200(재사용). 연결 값은
 * 새로 만들었을 때만 오고 한 번만 나간다. 409 `subscription_agents_disabled`·
 * `claude_subscription_agent_paused`는 `ApiError.code`로 가른다(D6·D17).
 * 이 파일은 아무것도 로그하지 않는다(위 비밀값 경계).
 */
export function registerSubscriptionAgent(
  workspaceId: string,
  input: RegisterSubscriptionAgentInput
): Promise<unknown> {
  return hostedRequest(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/subscription-agents/register`,
    { method: "POST", cache: "no-store", body: JSON.stringify(input) }
  );
}

/** 비밀값 없는 목록. human owner/admin 이 아니면 403 이다. */
export function listHostedConnections(workspaceId: string): Promise<unknown> {
  return hostedRequest(collection(workspaceId));
}

/** 비밀값 없는 단건. 마법사와 빠른 추가 복구 재확인이 상태·승인 채널을 이걸로 따라간다. */
export function getHostedConnection(
  workspaceId: string,
  connectionId: string
): Promise<unknown> {
  return hostedRequest(connection(workspaceId, connectionId), { cache: "no-store" });
}

// Do not forward server text or JSON excerpts from this flow.
function oauthConnectionFailure(error: unknown): never {
  if (error instanceof ApiError) {
    throw new ApiError(error.status, `HTTP ${error.status}`, error.code, error.retryAfterSeconds);
  }
  if (error instanceof SyntaxError) throw new WireShapeError();
  throw error;
}

/** ADR-0162 OA1. Keep the 201 deadline on the connection for subsequent reads. */
export async function createHostedOauthConnection(
  workspaceId: string,
  { displayName, handle, classification, product }: Pick<CreateHostedConnectionInput, "displayName" | "handle" | "classification" | "product">
) {
  const wire = await createHostedConnection(workspaceId, {
    displayName,
    handle,
    authMode: "oauth",
    product,
    ...(classification === "personal" ? { classification: "personal" } : {}),
  }).catch(oauthConnectionFailure);
  const connection = parseHostedConnection(wire);
  const authorizationExpiresAtMs = num(wire, "authorizationExpiresAtMs");
  if (
    connection.authMode !== "oauth" ||
    connection.status !== "pairing_pending" ||
    authorizationExpiresAtMs === undefined ||
    !Number.isSafeInteger(authorizationExpiresAtMs)
  ) {
    throw new WireShapeError();
  }
  return { connection: { ...connection, authorizationExpiresAtMs }, authorizationExpiresAtMs };
}

/** One instance per open connection, shared by manual and scheduled checks. */
export function hostedOauthChecker(workspaceId: string, initial: HostedAgentConnection) {
  let deadline = initial.authorizationExpiresAtMs;
  let pending: Promise<HostedAgentConnection> | undefined;
  async function read() {
    const wire = await getHostedConnection(workspaceId, initial.id).catch(oauthConnectionFailure);
    const next = parseHostedConnection(wire);
    if (next.id !== initial.id || next.authMode !== "oauth") throw new WireShapeError();
    if (next.status !== "pairing_pending") return next;
    deadline = next.authorizationExpiresAtMs ?? deadline;
    return deadline === undefined ? next : { ...next, authorizationExpiresAtMs: deadline };
  }
  return () => {
    pending ??= read().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}

/**
 * 200. 앞선 값(과 이미 발급된 자격증명)을 무효화하고 새 pairing 값을 하나 준다.
 * 활성 커넥션에는 409 다.
 */
export function regenerateHostedPairing(
  workspaceId: string,
  connectionId: string
): Promise<unknown> {
  return hostedRequest(
    `${connection(workspaceId, connectionId)}/pairing-challenge/regenerate`,
    { method: "POST", cache: "no-store" }
  );
}

/**
 * 201. 사람의 승인을 저장하고 active 자격증명을 한 번 발급한다.
 *
 * 이 응답이 오더라도 커넥션은 아직 `detected` 다. 활성은 provider 가 그 자격증명으로
 * 증명에 성공한 뒤에 온다(`./model` 머리말).
 */
export function confirmHostedConnection(
  workspaceId: string,
  connectionId: string,
  approval: HostedConfirmApproval
): Promise<unknown> {
  return hostedRequest(`${connection(workspaceId, connectionId)}/confirm`, {
    method: "POST",
    cache: "no-store",
    body: JSON.stringify(approval),
  });
}

// ---- 해제 (HAP-E6 / #1362) --------------------------------------------------

/** 사람이 따로 이름 붙여 추적하려는 provider 항목 하나. 비밀값이 아니다. */
export interface HostedCleanupSeed {
  kind: string;
  externalRef: string;
}

/**
 * 200. 한 transaction 으로 자격증명 폐기 + `cleanup_pending` 전이 + 전용 멤버
 * pause + 진행 중이던 작업 정리 + 6종 정리 목록 씨앗.
 *
 * 이미 `cleanup_pending` 인 연결에 다시 보내면 `startedNow: false` 로 답하고
 * 아무것도 다시 쓰지 않는다. 다만 `artifacts` 로 새 항목을 주면 목록에 **병합**
 * 한다. 그래서 이 함수 하나가 「해제 시작」과 「목록 복원」 둘 다의 경로다.
 */
export function disconnectHostedConnection(
  workspaceId: string,
  connectionId: string,
  artifacts: readonly HostedCleanupSeed[] = []
): Promise<unknown> {
  return hostedRequest(`${connection(workspaceId, connectionId)}/disconnect`, {
    method: "POST",
    body: JSON.stringify(artifacts.length > 0 ? { artifacts } : {}),
  });
}

/**
 * 200. 정리 항목 하나에 관측을, 그리고 원한다면 처분 하나를 기록한다.
 *
 * 본문에 `source` 를 실을 칸이 **없다**. 서버는 이 경로로 들어온 모든 확인을
 * `manual` 로 쓰고, `server_verified` 는 자기가 폐기한 자격증명에만 붙인다.
 * 여기에 칸을 만드는 순간 클라이언트가 자기 주장을 서버의 사실로 승격시킬 수
 * 있게 되고, 그 값은 이 흐름에서 유일하게 "oort 가 직접 확인했다"는 뜻이다.
 */
export function acknowledgeHostedCleanupArtifact(
  workspaceId: string,
  connectionId: string,
  artifactId: string,
  body: { currentStatus: string; disposition?: string; evidence?: string }
): Promise<unknown> {
  return hostedRequest(
    `${connection(workspaceId, connectionId)}/cleanup-artifacts/${encodeURIComponent(
      artifactId
    )}/acknowledge`,
    { method: "POST", body: JSON.stringify(body) }
  );
}

/**
 * 200. terminal `disconnected` 로의 전이. 필수 항목이 하나라도 미해결이면 409 이고,
 * 서버가 자기 쪽 폐기(자격증명 0개·전용 멤버 pause)를 되읽지 못해도 409 다.
 *
 * 이미 끝난 전이를 다시 부르면 `disconnectedNow: false` 로 답하고 감사 기록을
 * 남기지 않는다.
 */
export function completeHostedDisconnect(
  workspaceId: string,
  connectionId: string
): Promise<unknown> {
  return hostedRequest(
    `${connection(workspaceId, connectionId)}/disconnect/complete`,
    { method: "POST" }
  );
}

// ---- 도어벨 (ADR-0171 / WD-2) -----------------------------------------------
//
// PUT 본문에 운영자 Bearer 가 실린다. 서버는 응답에 마스킹만 남기고
// `Cache-Control: no-store` 를 강제한다. 그래서 이 둘도 `cache: "no-store"` 로
// 보낸다. 이 파일은 아무것도 로그하지 않는다는 규율이 여기서도 그대로다.

export interface RegisterHostedDoorbellInput {
  url: string;
  secret: string;
}

/** 200. 같은 URL 로 다시 보내면 교체·재봉인되고 발화 시각은 초기화된다. */
export function registerHostedDoorbell(
  workspaceId: string,
  connectionId: string,
  input: RegisterHostedDoorbellInput
): Promise<unknown> {
  return hostedRequest(`${connection(workspaceId, connectionId)}/doorbell`, {
    method: "PUT",
    cache: "no-store",
    body: JSON.stringify(input),
  }, DOORBELL_REGISTER_TIMEOUT_MS);
}

/** 200. 미등록이면 JSON 404, 게이트 닫힘이면 본문 없는 404. */
export function unregisterHostedDoorbell(
  workspaceId: string,
  connectionId: string
): Promise<unknown> {
  return hostedRequest(`${connection(workspaceId, connectionId)}/doorbell`, {
    method: "DELETE",
    cache: "no-store",
  });
}

// ---- 공간의 신호 스위치 (ADR-0162 증보 12 EV8, #8092) ------------------------

/** 공간의 신호가 켜져 있는가. 관리자만 읽는다(그 밖은 403). `installEnabled`가 거짓이면 이 서버가 신호를 쓰지 않아 켤 것도 없다. */
export async function getAgentPortEvents(workspaceId: string): Promise<{ enabled: boolean; installEnabled: boolean }> {
  return eventsSwitchFromWire(await hostedRequest(eventsSwitchPath(workspaceId)));
}

/** 공간의 신호를 켠다. 끄는 길은 이 화면에 없다: 끄면 이 공간의 모든 구독이 끝난다. */
export async function turnOnAgentPortEvents(workspaceId: string): Promise<{ enabled: boolean; installEnabled: boolean }> {
  return eventsSwitchFromWire(
    await hostedRequest(eventsSwitchPath(workspaceId), { method: "PUT", body: JSON.stringify({ enabled: true }) })
  );
}

const eventsSwitchPath = (workspaceId: string) => `/v1/workspaces/${encodeURIComponent(workspaceId)}/agent-port-events`;

function eventsSwitchFromWire(wire: unknown): { enabled: boolean; installEnabled: boolean } {
  const row = responseRecord(wire);
  if (typeof row.enabled !== "boolean") throw new WireShapeError();
  return { enabled: row.enabled, installEnabled: row.installEnabled === true };
}

// ---- 1:1 DM 승인 (ADR-0162 증보 2 / #2915) -----------------------------------
//
// 비밀값이 오가지 않는다. 응답은 방 id·멤버 id·상태 단어뿐이고, 서버가
// `Cache-Control: no-store` 를 붙이는 것은 승인 상태가 캐시에서 되살아나지 않게
// 하려는 것이라 요청도 같은 방향으로 보낸다.

/** 200. 소유자·워크스페이스 관리자만 읽는다(그 밖은 403). */
export function getHostedDmApprovals(
  workspaceId: string,
  connectionId: string
): Promise<unknown> {
  return hostedRequest(`${connection(workspaceId, connectionId)}/dm-approvals`, {
    cache: "no-store",
  });
}

/** 200. 소유자만(403). 구독으로 쓰는 에이전트의 타인 DM·소유자 DM은 409, 1:1 DM 아님은 422. */
export function setHostedDmApproval(
  workspaceId: string,
  connectionId: string,
  channelId: string,
  approve: boolean
): Promise<unknown> {
  return hostedRequest(
    `${connection(workspaceId, connectionId)}/dm-approvals/${encodeURIComponent(channelId)}`,
    { method: approve ? "PUT" : "DELETE", cache: "no-store" }
  );
}

/**
 * 200. 이 DM에서 지금 말하면 에이전트에게 전달되는지(#2891 컴포저 힌트).
 * 내가 사람 멤버인 에이전트 1:1 DM이 아니면 `state: null`.
 */
export function getAgentDmDelivery(
  workspaceId: string,
  channelId: string
): Promise<unknown> {
  return hostedRequest(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/agent-dm-delivery`,
    { cache: "no-store" }
  );
}

// ---- OAuth resource-owner consent (HAP-E7 / #1368, HAP-UX4 / #1369) ---------
//
// 세 경로 전부 인가 결정을 다룬다. 그래서 셋 다 `cache: "no-store"` 로 보낸다 —
// preview 는 candidate 를, decision 응답은 provider 로 갈 code 를 담은 redirectTo 를
// 싣고, 어느 것도 두 번째 브라우저에 재생돼서는 안 된다(서버도 모든 OAuth 응답에
// `no-store` 를 강제한다). 이 파일은 아무것도 로그하지 않는다는 규율이 여기서도
// 그대로다: request 봉투와 redirectTo 는 devtools 버퍼로 새지 않는다.
//
// 화면에 닿는 유일한 상태 복원 열쇠는 서버가 서명한 opaque `request` 봉투 하나이고
// (#1369 보안 척추), 그것은 URL 에서 읽혀 여기 본문/쿼리로만 흐른다.

function oauthCollection(workspaceId: string): string {
  return `/v1/workspaces/${encodeURIComponent(
    workspaceId
  )}/oauth/authorization-requests`;
}

/**
 * consent 화면이 그릴 사실을 서버에서 되받는다. `request` 봉투를 제시하면 서버가
 * client·redirect·resource·issuer·요청 scope·만료·묶을 수 있는 연결(candidate)을
 * 돌려준다. 만료·위조·재생·타 워크스페이스·비관리자·OAuth 비활성은 전부 같은
 * 404 다(non-enumerable).
 */
export function previewHostedOauthConsent(
  workspaceId: string,
  requestId: string
): Promise<unknown> {
  return hostedRequest(
    `${oauthCollection(workspaceId)}/preview?request=${encodeURIComponent(
      requestId
    )}`,
    { cache: "no-store" }
  );
}

/**
 * 사람의 승인을 기록하고, 서버가 provider 의 등록된 redirect 로 갈 곳(redirectTo)을
 * 돌려준다. 중복·재요청은 서버가 409 로 답한다(단 하나의 terminal decision).
 */
export function approveHostedOauthConsent(
  workspaceId: string,
  body: OauthApproveRequest
): Promise<unknown> {
  return hostedRequest(`${oauthCollection(workspaceId)}/approve`, {
    method: "POST",
    cache: "no-store",
    body: JSON.stringify(body),
  });
}

/**
 * 거부를 기록한다. 연결은 그대로 `pairing_pending` 에 남고 아무 권한도 열리지
 * 않는다. 서버는 access_denied redirect 를 돌려준다.
 */
export function denyHostedOauthConsent(
  workspaceId: string,
  body: OauthDenyRequest
): Promise<unknown> {
  return hostedRequest(`${oauthCollection(workspaceId)}/deny`, {
    method: "POST",
    cache: "no-store",
    body: JSON.stringify(body),
  });
}

// ---- 다시 깨우기 (ADR-0200 D4 / S4 #3743) -----------------------------------

/** 202. 깨우는 요청이 접수됐다(전달이 아니다). 다음에 깨울 수 있는 때가 함께 온다. */
export interface HostedDoorbellRing {
  requestedAtMs: number;
  nextAllowedAtMs: number;
}

/**
 * 429. 연결당 60초 쿨다운과 시간당 5회 한도에 걸렸다. `retryAfterSeconds`가 서버가
 * 준 다음 가능 시각까지의 초다. 그 숫자를 클라이언트가 계산하지 않는다.
 */
export class DoorbellRingLimitedError extends ApiError {
  readonly retryAfterSeconds: number;
  constructor(retryAfterSeconds: number) {
    super(429, "ring limited");
    this.name = "DoorbellRingLimitedError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * 「다시 깨우기」: 도어벨 수동 ring **요청**. 권한은 워크스페이스 owner/admin·연결을 만든
 * 사람·에이전트 소유자이고, 그 밖과 모르는 연결은 같은 404다. 게이트
 * (`MOMO_DOORBELL_ENABLED`)가 닫혀도 본문 없는 404다. 409는 활성 연결이 아니거나 도어벨이
 * 등록돼 있지 않다는 뜻이다.
 */
export async function ringHostedDoorbell(
  workspaceId: string,
  connectionId: string
): Promise<HostedDoorbellRing> {
  const headers = new Headers();
  headers.set("Content-Type", "application/json");
  headers.set("Accept", "application/json");
  const bound = bindCredential();
  if (bound.token) headers.set("Authorization", `Bearer ${bound.token}`);
  const res = await fetchWithDeadline(
    credentialUrl(bound, `${connection(workspaceId, connectionId)}/doorbell/ring`),
    { method: "POST", headers }
  );
  if (res.status === 429) {
    const body = res.jsonOrNull<{ retryAfterSeconds?: unknown }>();
    const seconds =
      typeof body?.retryAfterSeconds === "number" && body.retryAfterSeconds >= 1
        ? Math.ceil(body.retryAfterSeconds)
        : 60;
    throw new DoorbellRingLimitedError(seconds);
  }
  if (!res.ok) {
    const body = res.jsonOrNull<{ error?: { message?: string; code?: string } }>();
    const code = typeof body?.error?.code === "string" ? body.error.code : undefined;
    throw new ApiError(res.status, body?.error?.message ?? `HTTP ${res.status}`, code);
  }
  const body = responseRecord(res.json<unknown>());
  const requestedAtMs = num(body, "requestedAtMs");
  const nextAllowedAtMs = num(body, "nextAllowedAtMs");
  if (requestedAtMs === undefined || nextAllowedAtMs === undefined) {
    throw new WireShapeError();
  }
  return { requestedAtMs, nextAllowedAtMs };
}

// ---- 채널 앉히기 요청 (ADR-0162 증보 13 PX2 · ADR-0229 R91 · R97) ------------
// 둘 다 던지지 않고 닫힌 결과(`./seatRequest`)를 돌려준다. 201 · 200 을 가르려고 상태와 상관없이
// 답을 받는 공용 길(`authedResponse` — 401 한 번 회전 · 만료 선언)을 쓴다. `no-store`, 로그 0.

/** 웹 · 폰의 연결 목록 key 와 글자 그대로 같다. 훅은 각 클라이언트가 둔다(ADR-0137 D3). */
export function hostedConnectionsQueryKey(workspaceId: string) {
  return ["hosted-agents", "connections", workspaceId] as const;
}

/** 답이 부르는 사람마다 다르다(자기 요청만) — 그래서 멤버 id 도 key 에 든다. */
export function hostedSeatRequestsQueryKey(workspaceId: string, memberId: string, connectionId: string) {
  return ["hosted-agents", "seat-requests", workspaceId, memberId, connectionId] as const;
}

async function seatExchange(path: string, init: RequestInit): Promise<HttpResponse | null> {
  try {
    return await authedResponse(path, { ...init, cache: "no-store" });
  } catch {
    return null;
  }
}

/** A missing response is not proof of either outcome. Never retry this POST automatically. */
export async function decideHostedAgentSeat(workspaceId: string, row: HostedSeatInboxRow, approve: boolean): Promise<
  "hostedAgents.seat.unknown" | "hostedAgents.seat.denied" | "hostedAgents.seat.gone" |
  "hostedAgents.seat.conflict" | "hostedAgents.seat.uncertain" |
  "hostedAgents.entry.statusApproved" | "hostedAgents.entry.statusDeclined"
> {
  if (approve && !row.read) return "hostedAgents.seat.unknown";
  const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/hosted-seat-requests/${encodeURIComponent(row.seatRequestId)}/decision`;
  const res = await seatExchange(path, { method: "POST", body: JSON.stringify({ approve }) });
  if (res?.status === 403 || res?.status === 401) return "hostedAgents.seat.denied";
  if (res?.status === 404) return "hostedAgents.seat.gone";
  if (res?.status === 409) return "hostedAgents.seat.conflict";
  const body = record(res?.jsonOrNull());
  if (res?.status !== 200 || body?.seatRequestId !== row.seatRequestId ||
      body.status !== (approve ? "approved" : "declined")) return "hostedAgents.seat.uncertain";
  return approve ? "hostedAgents.entry.statusApproved" : "hostedAgents.entry.statusDeclined";
}

/** POST …/seat-requests, 본문은 `{channelId}` 하나. */
export async function requestHostedAgentSeat(
  workspaceId: string,
  connectionId: string,
  channelId: string
): Promise<HostedSeatSendResult> {
  const path = `${connection(workspaceId, connectionId)}/seat-requests`;
  const res = await seatExchange(path, { method: "POST", body: JSON.stringify({ channelId }) });
  return res === null ? { kind: "failed" } : parseHostedSeatSend(res.status, res.jsonOrNull(), channelId);
}

/** GET …/seat-requests — 새것부터 최대 50줄. */
export async function listOwnHostedAgentSeatRequests(
  workspaceId: string,
  connectionId: string
): Promise<HostedSeatListResult> {
  const res = await seatExchange(`${connection(workspaceId, connectionId)}/seat-requests`, { method: "GET" });
  return res === null ? { kind: "failed" } : parseHostedSeatList(res.status, res.jsonOrNull(), connectionId);
}

/**
 * POST …/seat-requests/{seatRequestId}/withdraw — 내 대기 요청 거두기(I3-Q1).
 * 서버 경로가 아직 없으면(404/405/501) `{ kind: "unsupported" }`를 돌려주며,
 * 모든 클라이언트의 요청 거두기 호출은 이 함수 한 곳에 모은다.
 */
export async function withdrawHostedAgentSeatRequest(
  workspaceId: string,
  connectionId: string,
  seatRequestId: string
): Promise<HostedSeatWithdrawResult> {
  const path = `${connection(workspaceId, connectionId)}/seat-requests/${encodeURIComponent(
    seatRequestId
  )}/withdraw`;
  const res = await seatExchange(path, { method: "POST" });
  return res === null
    ? { kind: "failed" }
    : parseHostedSeatWithdraw(res.status, res.jsonOrNull(), seatRequestId);
}

// ---- 채널 팀 에이전트 빠른 추가 (ADR-0162 증보 17 · #7505 / #7506) ----------
// 둘 다 던지지 않고 닫힌 결과(`./quickAdd`)를 돌려준다. `cache: "no-store"`, 로그 0.
// previewToken 은 POST 본문 `{"previewToken": ...}` 외에 어디에도 쓰지 않는다.

/** 채널별 팀 에이전트 빠른 추가 후보 목록 키. 방을 바꾸면 키가 달라져 이전 응답과 섞이지 않는다. */
export function hostedTeamQuickAddQueryKey(workspaceId: string, channelId: string) {
  return ["hosted-agents", "quick-add", workspaceId, channelId] as const;
}

function quickAddCollection(workspaceId: string, channelId: string): string {
  return `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/hosted-team-agents`;
}

/** GET …/channels/{channel}/hosted-team-agents/addable — 공간 관리자 전용. */
export async function listAddableHostedTeamAgents(
  workspaceId: string,
  channelId: string
): Promise<QuickAddListResult> {
  const res = await seatExchange(`${quickAddCollection(workspaceId, channelId)}/addable`, {
    method: "GET",
  });
  return res === null ? { kind: "failed" } : parseQuickAddList(res.status, res.jsonOrNull(), channelId);
}

// ---- 미리 승인한 초대 (ADR-0162 증보 18 · #8079 / #8153) -------------------
// 던지지 않고 닫힌 결과(`./agentInvite`)를 돌려준다. `cache: "no-store"`, 로그 0.
// 만들기와 새로 복사의 답에만 코드가 있다. 부르는 쪽은 그 답을 쿼리 · mutation 캐시에 두지 않는다.

export function agentInvitesQueryKey(workspaceId: string, channelId: string) {
  return ["hosted-agents", "agent-invites", workspaceId, channelId] as const;
}

function inviteCollection(workspaceId: string): string {
  return `/v1/workspaces/${encodeURIComponent(workspaceId)}/agent-invites`;
}

/**
 * 기본 초대는 `approvedScopes`를 싣지 않는다. 옛 서버는 여덟을 받지 않는다(`isFullAccessInviteRefused`). 「내 비서예요」도 고른 때에만
 * 싣는다(`isMyAssistantInviteRefused`).
 */
export async function createAgentInvite(
  workspaceId: string,
  channelId: string,
  draft: AgentInviteDraft & { product?: VerifiedAgentBrandBadge },
  fullAccess = false,
  isMyAssistant = false,
  classification?: AgentInviteClassification
): Promise<AgentInviteWithCodeResult> {
  const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/agent-invites`;
  const body = JSON.stringify(buildAgentInviteCreateBody(draft, { fullAccess, isMyAssistant, classification, product: draft.product }));
  const res = await seatExchange(path, { method: "POST", body });
  return res === null ? { kind: "failed" } : parseAgentInviteWithCode(res.status, res.jsonOrNull());
}

export async function listAgentInvites(workspaceId: string, channelId: string): Promise<AgentInviteListResult> {
  const path = `${inviteCollection(workspaceId)}?channelId=${encodeURIComponent(channelId)}`;
  const res = await seatExchange(path, { method: "GET" });
  return res === null ? { kind: "failed" } : parseAgentInviteList(res.status, res.jsonOrNull());
}

export async function getAgentInvite(workspaceId: string, inviteId: string): Promise<AgentInviteResult> {
  const res = await seatExchange(`${inviteCollection(workspaceId)}/${encodeURIComponent(inviteId)}`, { method: "GET" });
  return res === null ? { kind: "failed" } : parseAgentInviteAnswer(res.status, res.jsonOrNull());
}

/** 본문이 없다. 이미 끝난 초대는 같은 답이다. */
export async function cancelAgentInvite(workspaceId: string, inviteId: string): Promise<AgentInviteResult> {
  const path = `${inviteCollection(workspaceId)}/${encodeURIComponent(inviteId)}/cancel`;
  const res = await seatExchange(path, { method: "POST" });
  return res === null ? { kind: "failed" } : parseAgentInviteAnswer(res.status, res.jsonOrNull());
}

/** 제품을 고르지 않았으면 본문 없이 새로 복사해 앞의 선택을 유지한다. */
export async function renewAgentInvite(workspaceId: string, inviteId: string, product?: VerifiedAgentBrandBadge): Promise<AgentInviteWithCodeResult> {
  const path = `${inviteCollection(workspaceId)}/${encodeURIComponent(inviteId)}/renew`;
  const res = await seatExchange(path, { method: "POST", body: product ? JSON.stringify({ product }) : undefined });
  return res === null ? { kind: "failed" } : parseAgentInviteWithCode(res.status, res.jsonOrNull());
}

/** POST …/channels/{channel}/hosted-team-agents/{connection}/approve — 닫힌 1키 본문. */
export async function approveHostedTeamAgentQuickAdd(
  workspaceId: string,
  channelId: string,
  connectionId: string,
  previewToken: string
): Promise<QuickAddApproveResult> {
  const path = `${quickAddCollection(workspaceId, channelId)}/${encodeURIComponent(connectionId)}/approve`;
  const res = await seatExchange(path, {
    method: "POST",
    body: JSON.stringify({ previewToken }),
  });
  return res === null
    ? { kind: "failed" }
    : parseQuickAddApprove(res.status, res.jsonOrNull(), channelId, connectionId);
}

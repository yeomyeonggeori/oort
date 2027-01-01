// =============================================================================
// REST client for the settings shell (R-1 §5 / MOMO-601).
//
// Every endpoint below already exists on the server and was verified against
// momowebqa before this file was written; the response types are transcribed
// from the Swift DTOs, not guessed:
//   server/Sources/MomoServer/Routes/ProviderLinkRoutes.swift   (link + test)
//   server/Sources/MomoServer/Routes/WorkTierPolicyRoutes.swift (tier policy)
//   server/Sources/MomoServer/Routes/WorkHostRoutes.swift       (host registry)
//   server/Sources/MomoServer/Routes/WorkspaceRoutes.swift      (create/read)
//   server/Sources/MomoServer/Routes/InviteRoutes.swift         (invites)
//
// The transport is duplicated here rather than added to src/lib/api.ts on
// purpose: four P1 wave2 tickets edit clients/web in parallel and the shared
// client is the file most likely to collide. It reuses the shared ApiError and
// the in-memory access token, so there is still exactly one auth path.
//
// ADR-0004 boundary held on the client too: the bearer is only ever written
// (PUT body). Nothing here reads it back, and the GET response deliberately
// carries just a boolean plus a 4-character tail.
// =============================================================================

import { ApiError } from "../../lib/api";
import { fetchWithDeadline } from "../../lib/http";
import { absoluteApiBase } from "../../runtime/host";
import { bindCredential, credentialUrl } from "../../lib/requestBinding";
import { arrayField, responseRecord } from "../../lib/wire";
import { parseRoleLabels, type RoleLabels } from "../directory/model";
import { resolveVerifiedBrandBadge, type VerifiedAgentBrandBadge } from "../hostedAgents/brand";
import {
  parseWorkspaceDefaultAppearance,
  type WorkspaceDefaultAppearance,
} from "../../design/workspaceDefaultAppearance";

// Same deadline as the shared client (MOMO-609): settings is where someone
// re-points a device at another server, so an address that answers nothing has
// to surface here as an error with a retry, not as a section that never loads.
//
// Exported for the settings modules that live in their OWN file to keep two
// parallel workers off one hot file (./eventSubscriptions.ts, #1202). That is a
// different thing from the duplication note above: a sibling settings module
// reuses this transport rather than growing a second one, so there is still one
// auth path and one deadline for the whole shell.
export async function settingsRequest<T>(
  path: string,
  init: RequestInit = {}
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json");
  const bound = bindCredential();
  if (bound.token) headers.set("Authorization", `Bearer ${bound.token}`);
  const res = await fetchWithDeadline(credentialUrl(bound, path), { ...init, headers });
  if (!res.ok) {
    const body = res.jsonOrNull<{ error?: { message?: string; code?: unknown } }>();
    // `error.code` rides along (#3042): a refusal the panel has to answer with a
    // next action (체인 409 `key_required_for_new_origin`) is named by its code,
    // because the message is the server's to reword.
    const code = body?.error?.code;
    throw new ApiError(
      res.status,
      body?.error?.message ?? `HTTP ${res.status}`,
      typeof code === "string" && code !== "" ? code : undefined
    );
  }
  return responseRecord(res.json<unknown>()) as T;
}

/**
 * The API origin a new member has to point their client at. An empty base means
 * same-origin relative paths (the dev/preview proxy), so the browser origin is
 * the honest answer for the invite deep link; a server chosen on the connect
 * screen (MOMO-604) wins over both.
 */
export function resolveServerBaseUrl(): string {
  return absoluteApiBase();
}

// --- AI 연결: GET/PUT/DELETE /v1/provider/link, POST /v1/provider/link/test --

/** `momo.provider_link.v0`. `source` is "database" once an operator saves. */
export interface ProviderLink {
  schema: string;
  configured: boolean;
  source: string;
  mode: string;
  baseUrl: string;
  endpointLabel: string;
  bearerConfigured: boolean;
  /** Last 4 characters of the stored bearer. Absent unless source=database. */
  bearerLast4?: string;
  keyExpiresAtMs?: number | null;
  availability: string;
  keyConfigured: boolean;
  /** 저장된 키 연결의 와이어(서버 GET이 준다, #2872). OAuth·환경값이면 없다. */
  format?: ProviderFormat;
  updatedAtMs?: number;
  updatedBy?: string;
  diagnostics: string[];
}

/**
 * One hop as the probe found it (`ProviderChainProbeDTO`, MOMO-622).
 *
 * `disposition` is what a REAL turn would do with this outcome, which is a
 * different question from `ok`: a 4xx hop is not ok AND does not fall over,
 * because retrying a caller error on the next provider spends a second budget
 * on the same guaranteed failure. The panel has to say which of the two it is
 * or an operator reads every red row as "the cascade will handle it".
 */
export interface ProviderChainProbe {
  position: number;
  source: string;
  mode: string;
  endpointLabel: string;
  enabled: boolean;
  ok: boolean;
  /** Machine label, not user copy. */
  reason?: string;
  /** `ok` | `fall_over` | `propagate` | `skipped`. */
  disposition: string;
  /**
   * What the dial actually saw (#2960, OpenAPI `ProviderProbeDetail`). Present
   * only when the hop was dialled; a server built before #2960 never sends it.
   * Every number is one the provider stated. Read through
   * `teamKeyForm.teamProbeDetail`, which drops any field of the wrong type.
   */
  probe?: ProviderProbeDetail;
}

/** `ProviderRateLimit`: the provider's own rate-limit headers. No window is carried. */
export interface ProviderRateLimit {
  source: "x-ratelimit" | "anthropic-ratelimit";
  requestsLimit?: number;
  requestsRemaining?: number;
  tokensLimit?: number;
  tokensRemaining?: number;
}

/** `ProviderKeyCredit.limitReset`: 한도가 다시 차는 주기(#8108). */
export type ProviderKeyCreditLimitReset = "daily" | "weekly" | "monthly";

/** `ProviderKeyCredit`: OpenRouter `GET /key` (credits). `limit: null` = no cap. */
export interface ProviderKeyCredit {
  limit: number | null;
  limitRemaining: number | null;
  usage: number | null;
  /** #3886: 이 키가 이번 달(UTC) 쓴 크레딧. */
  usageMonthly?: number;
  isFreeTier?: boolean;
  /** #8108: 한도가 다시 차는 주기. 없으면 생략. */
  limitReset?: ProviderKeyCreditLimitReset;
  /** #8108: 키 만료 시각(epoch ms). 없으면 생략. */
  expiresAtMs?: number;
}

/** #3886: OpenRouter `GET /credits`. 관리 키로 확인했을 때만 온다(계정 전체 숫자). */
export interface ProviderAccountCredit {
  totalCredits: number;
  totalUsage: number;
}

/** `ProviderProbeDetail` (#2960). */
export interface ProviderProbeDetail {
  outcome: "ok" | "rejected" | "unreachable" | "rate_limited" | "no_credit" | "unknown";
  method: "models" | "key";
  httpStatus?: number;
  latencyMs: number;
  modelCount?: number;
  rateLimit?: ProviderRateLimit;
  retryAfterSeconds?: number;
  credit?: ProviderKeyCredit;
  accountCredit?: ProviderAccountCredit;
  /** `/credits`가 이 키를 거절했다: 일반 키라서 계정 전체 잔액은 읽을 수 없다. */
  accountCreditNeedsManagementKey?: boolean;
  probedAtMs: number;
  /** The link's last report reused inside the server's 20 s window. */
  cached: boolean;
}

/**
 * `momo.provider_link.test.v0`. `reason` is a machine label, not user copy.
 *
 * The first seven fields are the MOMO-572 contract and describe POSITION 0, so
 * they keep their exact old meaning. `cascadeOk` and `entries` are the ADR-0135
 * D1 extension and are OPTIONAL here for the same reason they are additive on
 * the wire: a server built before the chain landed answers the old body, and
 * the panel must read that as "this server has no chain", never as an empty
 * chain (which would be a claim, and a false one).
 */
export interface ProviderLinkTest {
  schema: string;
  ok: boolean;
  reason?: string;
  source: string;
  mode: string;
  endpointLabel: string;
  checkedAtMs: number;
  /** At least one hop in the cascade could serve a turn right now. */
  cascadeOk?: boolean;
  /** Per-hop probe results in attempt order, position 0 first. */
  entries?: ProviderChainProbe[];
}

/**
 * The `oauth` half of a PUT body (`PutProviderOAuthRequest`, ADR-0147 결정 1).
 *
 * Write-only in exactly the sense the bearer is: `refreshToken` and
 * `accessToken` go up and nothing brings them back. Field names mirror the
 * Codex CLI's `auth.json` `tokens` object so an operator moves a grant across
 * without translating, and `idToken` is deliberately ABSENT — the server
 * refuses it by name, because it is a login-flow identity assertion rather than
 * a call credential. Turning a pasted document into this shape belongs to the
 * surface that owns the paste box (`features/settings/oauthGrant.ts` in the web
 * client), not to the transport.
 */
export interface ProviderOAuthInput {
  refreshToken: string;
  accessToken?: string;
  /** Absolute deadline, epoch ms. Absent means "refresh reactively on a 401". */
  expiresAtMs?: number;
  accountId?: string;
  /** Whose subscription this is, for the ADR-0147 attribution label. */
  accountLabel?: string;
  clientId?: string;
  tokenEndpoint?: string;
}

/**
 * Closed-world PUT body: the server rejects any other key with a 400
 * (`PutProviderLinkRequest`, `#[serde(deny_unknown_fields)]`).
 *
 * `bearer` and `oauth` are both optional and exactly one must be present — a
 * link carries one credential, and a body naming both is refused rather than
 * resolved by picking a winner, because picking silently would store the
 * credential the operator did not mean to store. `mode` is optional for the
 * same kind of reason: absent means `external-hermes`, since configuring a link
 * at all is choosing the external boundary, and an unknown value is a 400
 * rather than a quiet downgrade to a mock.
 *
 * This used to be three REQUIRED fields under a comment asserting the world was
 * closed at three. It was closed at four from the moment ADR-0147 landed on the
 * server; only the comment had not moved. That gap was not academic — the
 * 2026-08-04 registration went through a browser console snippet because the
 * panel had no way to express a grant.
 */
export interface ProviderLinkInput {
  baseUrl: string;
  bearer?: string;
  mode?: string;
  oauth?: ProviderOAuthInput;
  /**
   * #2872: `openai`(없으면 이것) 또는 `anthropic`. `bearer`와만 뜻이 있다:
   * Anthropic 콘솔 키는 Messages 와이어로 봉인된다.
   */
  format?: ProviderFormat;
}

/** #2872 `ProviderFormat`: 키 기반 연결이 말하는 와이어. */
export type ProviderFormat = "openai" | "anthropic";

export function fetchProviderLink(): Promise<ProviderLink> {
  return settingsRequest<ProviderLink>("/v1/provider/link");
}

export function putProviderLink(input: ProviderLinkInput): Promise<ProviderLink> {
  return settingsRequest<ProviderLink>("/v1/provider/link", {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export function deleteProviderLink(): Promise<ProviderLink> {
  return settingsRequest<ProviderLink>("/v1/provider/link", {
    method: "DELETE",
  });
}

export function testProviderLink(): Promise<ProviderLinkTest> {
  return settingsRequest<ProviderLinkTest>("/v1/provider/link/test", {
    method: "POST",
  });
}

// --- 한도·남은 크레딧: GET /v1/provider/limits, PUT …/limits/budget (#3886) ---
//
// 운영자 전용. 이 응답의 달러는 **oort 추정**이다(usage_ledger 토큰 × model_pricing):
// 공급사가 밝힌 잔액이 아니다. Anthropic·OpenAI는 일반 API 키로 읽는 잔액 API가 없다.

export type LimitsCompany = "anthropic" | "openai" | "xai" | "openrouter";

export interface ProviderSpendEstimate {
  /** 단가가 있는 실행만의 추정 합계(micro-USD). */
  microUsd: number;
  runs: number;
  promptTokens: number;
  completionTokens: number;
  /** 단가가 없는 모델의 실행: 횟수에만 들고 달러에는 없다. */
  unpricedRuns: number;
  unpricedModels: string[];
}

export interface ProviderCompanyLimits {
  company: LimitsCompany;
  /** 운영자가 적은 월 크레딧(micro-USD). 없으면 생략. */
  monthlyBudgetMicroUsd?: number;
  budgetUpdatedAtMs?: number;
  spendEstimate: ProviderSpendEstimate;
}

export interface ProviderLimits {
  schema: string;
  monthStartMs: number;
  computedAtMs: number;
  companies: ProviderCompanyLimits[];
}

export function fetchProviderLimits(): Promise<ProviderLimits> {
  return settingsRequest<ProviderLimits>("/v1/provider/limits");
}

/** `monthlyBudgetUsd: null`은 지운다. */
export function putProviderBudget(company: LimitsCompany, monthlyBudgetUsd: number | null): Promise<ProviderLimits> {
  return settingsRequest<ProviderLimits>("/v1/provider/limits/budget", {
    method: "PUT",
    body: JSON.stringify({ company, monthlyBudgetUsd }),
  });
}

// --- 프로바이더 체인: GET/PUT/DELETE /v1/provider/link/chain ------------------
//
// ADR-0135 D1 (MOMO-622), transcribed from ProviderLinkChainRoutes.swift.
//
// Two boundaries this client must not blur, both enforced by the server:
//   1. GET returns the WHOLE cascade including position 0, but position 0 is
//      the legacy `provider_link` singleton and PUT here rejects it with a 400.
//      The head is edited through PUT /v1/provider/link and nowhere else.
//   2. PUT replaces every fallback hop at once. `bearer` is write-only and may
//      be omitted to keep the key already stored AT THAT POSITION, so a hop's
//      position is its identity: moving a base URL to another position without
//      re-typing its key would pair it with a different provider's credential.
//      Positions of stored rows are therefore never rewritten by this client.

/** `ProviderChainEntryDTO`. Carries a masked 4-char tail, never a bearer. */
export interface ProviderChainEntry {
  /** 0 is the provider link singleton; fallback hops start at 1. */
  position: number;
  /** `provider_link` | `environment` | `chain`. */
  source: string;
  mode: string;
  baseUrl: string;
  endpointLabel: string;
  enabled: boolean;
  bearerConfigured: boolean;
  bearerLast4?: string;
  keyExpiresAtMs?: number | null;
  updatedAtMs?: number;
  updatedBy?: string;
}

/** `momo.provider_link.chain.v0`. */
export interface ProviderChain {
  schema: string;
  /** The whole cascade in attempt order, position 0 first. */
  entries: ProviderChainEntry[];
  /** Configured fallback hops (everything beyond position 0). */
  fallbackCount: number;
  /**
   * Hops a real turn would actually attempt: enabled AND usable, POSITION 0
   * INCLUDED. `ProviderCascade.attemptable` filters the whole plan and the plan
   * starts at the head, so two live fallbacks behind a live head answer 3, not
   * 2. Any sentence built from this number has to say so, or it reads as a
   * count of fallbacks and contradicts `fallbackCount` in the same breath.
   *
   * Optional, and absent means absent: it is a derived number, so a body that
   * omits it leaves this panel with nothing to say about attempts rather than
   * with a zero it would go on to state as a fact.
   */
  attemptableCount?: number;
  /**
   * 1-based indexes, in the order the server sent them, of entries this client
   * could not read. Absent when every entry parsed.
   *
   * It exists because dropping such an entry is not a display problem, it is a
   * DESTRUCTIVE one: `PUT /v1/provider/link/chain` replaces every fallback hop
   * at once, so a hop that never reached the draft is a hop the next save
   * deletes from the server along with the key stored at its position. A chain
   * carrying this is therefore read-only until the server answers something
   * this client can read in full.
   */
  unreadable?: number[];
}

/** Closed-world PUT entry: any other key is a 400 by contract. */
export interface ProviderChainEntryInput {
  position: number;
  baseUrl: string;
  /** Omit to keep the bearer already stored at this position. */
  bearer?: string;
  mode?: string;
  enabled?: boolean;
}

// All three answer the same body, and all three return it UNTYPED on purpose,
// shaped by `parseProviderChain` (./chainModel) exactly as the usage summary is
// shaped by `parseUsageSummary`.
//
// The reason is a measured crash, not caution. This route does not exist on the
// server yet, so anything in front of it that answers 200 with a different body
// (a proxy, a dev catch-all, a later schema) hands back an object with no
// `entries`. Trusting the type annotation there threw inside render and took the
// whole 설정 route down with it, which is a far worse answer than "this server
// sent something this panel cannot read".
export function fetchProviderChain(): Promise<unknown> {
  return settingsRequest<unknown>("/v1/provider/link/chain");
}

export function putProviderChain(
  entries: ProviderChainEntryInput[]
): Promise<unknown> {
  return settingsRequest<unknown>("/v1/provider/link/chain", {
    method: "PUT",
    body: JSON.stringify({ entries }),
  });
}

export function deleteProviderChain(): Promise<unknown> {
  return settingsRequest<unknown>("/v1/provider/link/chain", {
    method: "DELETE",
  });
}

// --- 티어 정책: GET/PUT /v1/workspaces/:ws/work-tier-policy[/me] ------------
//
// ADR-0125 D11 policy ledger, transcribed from WorkTierPolicyRoutes.swift.
// Two scopes share one shape: `/me` is the signed-in member's override and the
// bare path is the workspace default (owner/admin only, 403 otherwise).
// `inherited: true` means no member row exists and the workspace default is the
// value in force, so the panel says that instead of implying a saved override.

export type WorkTierScope = "member" | "workspace";

/** `WorkTierPolicyDTO`. `mode` is t1_only | ask | auto; nothing else validates. */
export interface WorkTierPolicy {
  workspaceId: string;
  /** Absent on the workspace default row. Server casing varies: use uuidEq. */
  memberId?: string;
  mode: string;
  /** Only ever set in auto mode: "cloud" or a lower-cased work host id. */
  autoTarget?: string;
  inherited: boolean;
  updatedAtMs?: number;
}

/** Closed-world PUT body. autoTarget outside auto mode is a 400 by contract. */
export interface WorkTierPolicyInput {
  mode: string;
  autoTarget?: string;
}

function tierPolicyPath(workspaceId: string, scope: WorkTierScope): string {
  const base = `/v1/workspaces/${encodeURIComponent(workspaceId)}/work-tier-policy`;
  return scope === "member" ? `${base}/me` : base;
}

export async function fetchWorkTierPolicy(
  workspaceId: string,
  scope: WorkTierScope
): Promise<WorkTierPolicy> {
  const res = await settingsRequest<{ workTierPolicy: WorkTierPolicy }>(
    tierPolicyPath(workspaceId, scope)
  );
  return (res.workTierPolicy && typeof res.workTierPolicy === "object")
    ? res.workTierPolicy
    : Promise.reject(new Error("서버 응답을 읽지 못했어요. 다시 시도하세요."));
}

export async function putWorkTierPolicy(
  workspaceId: string,
  scope: WorkTierScope,
  input: WorkTierPolicyInput
): Promise<WorkTierPolicy> {
  const res = await settingsRequest<{ workTierPolicy: WorkTierPolicy }>(
    tierPolicyPath(workspaceId, scope),
    { method: "PUT", body: JSON.stringify(input) }
  );
  return (res.workTierPolicy && typeof res.workTierPolicy === "object")
    ? res.workTierPolicy
    : Promise.reject(new Error("서버 응답을 읽지 못했어요. 다시 시도하세요."));
}

// --- 등록된 호스트: GET /v1/workspaces/:ws/work-hosts -----------------------

/**
 * `WorkHostDTO`. The registry is a poll, not a realtime event: `online` is
 * computed by the server from a 90 second heartbeat window, so the client never
 * decides liveness on its own clock.
 *
 * `publicKey` is in the payload and is deliberately never rendered: it is the
 * host's signing identity, not something an operator acts on, and a settings
 * row is not a key dump. Revoked rows stay in the list (the server does not
 * filter them), which is why the panel has a 해지됨 state.
 *
 * Someone else's personal host (`scope=member`, owner is not the viewer) is
 * presence only (ADR-0188 증보, #3583): `displayName` is a generic "<owner>의 맥",
 * and `publicKey`/`capabilities` are absent. Nothing reads them off such a row.
 */
export interface WorkHost {
  id: string;
  workspaceId: string;
  scope: string;
  ownerMemberId: string;
  type: string;
  displayName: string;
  /** 남의 개인 호스트(`scope=member`, 주인이 내가 아님) 행에는 없다(ADR-0188 증보, #3583). */
  publicKey?: string;
  /** `publicKey`와 같다. 남의 개인 호스트 행에는 없다. */
  capabilities?: Record<string, boolean>;
  lastSeenAtMs?: number;
  revokedAtMs?: number;
  createdAtMs: number;
  online: boolean;
}

export async function listWorkHosts(workspaceId: string): Promise<WorkHost[]> {
  const res = await settingsRequest<{ workHosts: WorkHost[] }>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/work-hosts`
  );
  return arrayField<WorkHost>(res, "workHosts") ?? [];
}

/**
 * `DELETE /v1/workspaces/:ws/work-hosts/:host` — the owner (or an admin)
 * revokes a host. Idempotent on the server. The first revoke tells the owner's
 * devices (ADR-0188 D2, #2778).
 */
export async function revokeWorkHost(
  workspaceId: string,
  hostId: string
): Promise<void> {
  await settingsRequest<unknown>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/work-hosts/${encodeURIComponent(hostId)}`,
    { method: "DELETE" }
  );
}

// --- 워크스페이스: POST /v1/workspaces, GET /v1/workspaces/:ws -------------

export interface CreatedWorkspace {
  schema: string;
  /** Server-side UUIDs arrive upper-cased; compare with uuidEq, never ===. */
  workspaceId: string;
  slug: string;
  name: string;
}

/** 이 서버가 초대 만들기에서 받는 `classification` 값(ADR-0162 증보 18). */
export type AgentInviteClassificationCapability = "team" | "personal";

function parseAgentInviteClassifications(
  value: unknown
): AgentInviteClassificationCapability[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: AgentInviteClassificationCapability[] = [];
  for (const item of value) {
    if ((item === "team" || item === "personal") && !out.includes(item)) {
      out.push(item);
    }
  }
  return out.length > 0 ? out : undefined;
}

/** 서버가 받는 비서 제품만 남긴다(ADR-0193 D28). 칸이 없는 옛 서버는 `undefined`다. */
function parseHostedAgentProducts(value: unknown): VerifiedAgentBrandBadge[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const known = value.flatMap((item) => resolveVerifiedBrandBadge(item) ?? []);
  return known.length > 0 ? [...new Set(known)] : undefined;
}

export interface WorkspaceIdentity {
  id: string;
  slug: string;
  name: string;
  updatedAtMs: number;
  /**
   * The workspace avatar content path with an immutable version token
   * (`/v1/workspaces/{ws}/avatar/content?v={media}`), or absent when there is no
   * avatar (ADR-0161 D5). The rail renders it (via `fetchWorkspaceAvatar`, since
   * `<img src>` cannot carry the bearer) and falls back to the name initial. The
   * `?v` changes on replacement, so a cache is never stale.
   */
  avatarUrl?: string;
  /**
   * Display-only role name overrides from GET /v1/workspaces/{ws}.
   * Missing, null, or a non-object is `{}` (Korean defaults). The settings
   * bag is never on this response.
   */
  roleLabels: RoleLabels;
  /**
   * Member-readable projection of `settings.welcome_agent_member_id`.
   * Null when unset (first active agent is resolved at kickoff).
   */
  welcomeAgentMemberId: string | null;
  /**
   * Effective welcome prompt. Empty string when the server omitted it.
   */
  welcomePrompt: string;
  /**
   * ADR-0193 D6 (#2815, openapi `WorkspaceDto.subscriptionAgentsEnabled`). 서버
   * 킬 스위치. **부재는 false다**: 이 필드를 모르는 서버는 `owner_only`를 기록하지
   * 못하므로, 그 서버에 구독 경로로 합류시키면 팀 전체가 부르는 구독으로 쓰는 에이전트가
   * 생긴다(D4 위반). 그래서 참으로 명시된 경우만 켬이다.
   */
  subscriptionAgentsEnabled: boolean;
  /** 미리 승인한 에이전트 초대를 이 서버가 받는가(ADR-0162 증보 18). 참으로 명시된 때만 켬이다. */
  agentInvitesEnabled?: boolean;
  /** 서버가 그룹 대화 만들기와 이름 바꾸기를 열었을 때만 참이에요. */
  groupDmEnabled?: boolean;
  /** 초대 만들기에서 고를 수 있는 분류 목록(ADR-0162 증보 18). `personal`이 있을 때만 고르개를 세운다. */
  agentInviteClassifications?: AgentInviteClassificationCapability[];
  /** 초대 · 연결에 실어 보낼 수 있는 비서 제품(ADR-0193 D28). 여기 없는 값을 보내면 옛 서버는 초대를 거절한다. */
  hostedAgentProducts?: VerifiedAgentBrandBadge[];
  /** 이 서버가 앱이 꺼진 횟수를 받는가(ADR-0238 증보 1). 참으로 명시된 때만 켬이고, 칸이 없는 옛 서버는 받지 않음이다. */
  appRunsEnabled?: boolean;
  /** 이 서버를 둔 사람의 문의처(ADR-0241 6절). 적어 두지 않은 서버와 옛 서버에는 없다. 쓰는 쪽이 `contactUrl`로 거른다. */
  operatorContactUrl?: string;
  /**
   * Member-readable projection of `workspace.settings.default_appearance`
   * (ADR-0174 증보 2026-11-30 W2, #6656). Omitted when unset or empty.
   */
  defaultAppearance?: WorkspaceDefaultAppearance;
}

export function createWorkspace(
  slug: string,
  name: string
): Promise<CreatedWorkspace> {
  return settingsRequest<CreatedWorkspace>("/v1/workspaces", {
    method: "POST",
    body: JSON.stringify({ slug, name }),
  });
}

export async function fetchWorkspace(
  workspaceId: string
): Promise<WorkspaceIdentity> {
  const res = await settingsRequest<{ workspace: WorkspaceIdentity }>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}`
  );
  if (!res.workspace || typeof res.workspace !== "object") {
    throw new Error("서버 응답을 읽지 못했어요. 다시 시도하세요.");
  }
  const workspace = res.workspace;
  const raw = workspace as WorkspaceIdentity & {
    roleLabels?: unknown;
    welcomeAgentMemberId?: unknown;
    welcomePrompt?: unknown;
    subscriptionAgentsEnabled?: unknown;
    agentInvitesEnabled?: unknown;
    agentInviteClassifications?: unknown;
    hostedAgentProducts?: unknown;
    appRunsEnabled?: unknown;
    defaultAppearance?: unknown;
  };
  const defaultAppearance = parseWorkspaceDefaultAppearance(raw.defaultAppearance);
  const agentInviteClassifications = parseAgentInviteClassifications(raw.agentInviteClassifications);
  const hostedAgentProducts = parseHostedAgentProducts(raw.hostedAgentProducts);
  const normalized: WorkspaceIdentity = {
    ...workspace,
    roleLabels: parseRoleLabels(raw.roleLabels),
    welcomeAgentMemberId:
      typeof raw.welcomeAgentMemberId === "string" ? raw.welcomeAgentMemberId : null,
    welcomePrompt: typeof raw.welcomePrompt === "string" ? raw.welcomePrompt : "",
    subscriptionAgentsEnabled: raw.subscriptionAgentsEnabled === true,
  };
  if (raw.groupDmEnabled !== true) delete normalized.groupDmEnabled;
  if (raw.agentInvitesEnabled === true) normalized.agentInvitesEnabled = true;
  else delete normalized.agentInvitesEnabled;
  if (agentInviteClassifications) normalized.agentInviteClassifications = agentInviteClassifications;
  else delete normalized.agentInviteClassifications;
  if (hostedAgentProducts) normalized.hostedAgentProducts = hostedAgentProducts;
  else delete normalized.hostedAgentProducts;
  if (raw.appRunsEnabled === true) normalized.appRunsEnabled = true;
  else delete normalized.appRunsEnabled;
  if (defaultAppearance) normalized.defaultAppearance = defaultAppearance;
  else delete normalized.defaultAppearance;
  return normalized;
}

/**
 * PATCH /v1/workspaces/{ws} — rename (ADR-0185 E1 / #2331).
 * Body `{name, updatedAtMs}`. Slug is immutable. Stale `updatedAtMs` is 409.
 */
export async function renameWorkspace(
  workspaceId: string,
  name: string,
  updatedAtMs: number
): Promise<WorkspaceIdentity> {
  const res = await settingsRequest<{ workspace: WorkspaceIdentity }>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}`,
    { method: "PATCH", body: JSON.stringify({ name, updatedAtMs }) }
  );
  if (!res.workspace || typeof res.workspace !== "object") {
    throw new Error("서버 응답을 읽지 못했어요. 다시 시도하세요.");
  }
  const workspace = res.workspace;
  const raw = workspace as WorkspaceIdentity & {
    roleLabels?: unknown;
    welcomeAgentMemberId?: unknown;
    welcomePrompt?: unknown;
    subscriptionAgentsEnabled?: unknown;
    agentInvitesEnabled?: unknown;
    agentInviteClassifications?: unknown;
    hostedAgentProducts?: unknown;
    appRunsEnabled?: unknown;
    defaultAppearance?: unknown;
  };
  const defaultAppearance = parseWorkspaceDefaultAppearance(raw.defaultAppearance);
  const agentInviteClassifications = parseAgentInviteClassifications(raw.agentInviteClassifications);
  const hostedAgentProducts = parseHostedAgentProducts(raw.hostedAgentProducts);
  const normalized: WorkspaceIdentity = {
    ...workspace,
    roleLabels: parseRoleLabels(raw.roleLabels),
    welcomeAgentMemberId:
      typeof raw.welcomeAgentMemberId === "string" ? raw.welcomeAgentMemberId : null,
    welcomePrompt: typeof raw.welcomePrompt === "string" ? raw.welcomePrompt : "",
    subscriptionAgentsEnabled: raw.subscriptionAgentsEnabled === true,
  };
  if (raw.groupDmEnabled !== true) delete normalized.groupDmEnabled;
  if (raw.agentInvitesEnabled === true) normalized.agentInvitesEnabled = true;
  else delete normalized.agentInvitesEnabled;
  if (agentInviteClassifications) normalized.agentInviteClassifications = agentInviteClassifications;
  else delete normalized.agentInviteClassifications;
  if (hostedAgentProducts) normalized.hostedAgentProducts = hostedAgentProducts;
  else delete normalized.hostedAgentProducts;
  if (raw.appRunsEnabled === true) normalized.appRunsEnabled = true;
  else delete normalized.appRunsEnabled;
  if (defaultAppearance) normalized.defaultAppearance = defaultAppearance;
  else delete normalized.defaultAppearance;
  return normalized;
}

/**
 * PATCH /v1/workspaces/{ws}/settings — top-level merge. `role_labels` is
 * replaced whole: omit a role key to drop that override, `null` deletes the
 * key (every default restored). Other settings keys are left untouched.
 * `welcome_agent_member_id` / `welcome_prompt` are additive (ADR-0181).
 */
export function patchWorkspaceSettings(
  workspaceId: string,
  body: {
    role_labels?: RoleLabels | null;
    welcome_agent_member_id?: string | null;
    welcome_prompt?: string;
    default_appearance?: WorkspaceDefaultAppearance | null;
  }
): Promise<unknown> {
  return settingsRequest<unknown>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/settings`,
    {
      method: "PATCH",
      body: JSON.stringify(body),
    }
  );
}

// --- 초대: GET/POST /v1/workspaces/:ws/invites ------------------------------

export interface InviteCode {
  id: string;
  workspaceId: string;
  /** Last 6 characters of the code. The code itself is returned only once. */
  codePreview: string;
  role: string;
  maxUses: number;
  usedCount: number;
  expiresAtMs: number;
  revokedAtMs?: number;
  revokedBy?: string;
  revocationReason?: string;
  createdBy: string;
  createdAtMs: number;
  updatedAtMs: number;
}

/** The only response that ever carries the raw code (server stores a hash). */
export interface CreatedInvite {
  invite: InviteCode;
  code: string;
  /** This server draws `GET /join`, so its address can be handed out as it is (ADR-0243 D11). Absent on older servers and while the switch is off. */
  joinPage?: boolean;
  /** The address the operator says this server is reached at (https). It goes before the one this device uses (ADR-0243 D1). */
  publicBaseUrl?: string;
}

export interface InviteInput {
  role: string;
  maxUses: number;
  /** Absent = seven days by the server's own clock. */
  expiresAtMs?: number;
  /** The words of the card a messenger draws. Names and the day are on it only when both are sent (ADR-0243 D2). */
  locale?: string;
  timeZone?: string;
}

export async function listInvites(workspaceId: string): Promise<InviteCode[]> {
  const res = await settingsRequest<{ invites: InviteCode[] }>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/invites?limit=20`
  );
  return arrayField<InviteCode>(res, "invites") ?? [];
}

export function createInvite(
  workspaceId: string,
  input: InviteInput
): Promise<CreatedInvite> {
  return settingsRequest<CreatedInvite>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/invites`,
    { method: "POST", body: JSON.stringify(input) }
  );
}

// --- 사용량: GET /v1/workspaces/:ws/usage/summary ---------------------------

/**
 * Workspace usage summary (AX-7 1층, MOMO-616).
 *
 * Contract: docs/planning/handoffs/2026-07-25-usage-summary-contract.md, shared
 * with the engine ticket MOMO-615. Every workspace member may read it, so there
 * is no operator gate here; a 403 would still land on the shared error path.
 *
 * The body is returned untyped on purpose and shaped by `parseUsageSummary`
 * (./usageModel), which is where the contract is pinned and unit tested.
 */
export function fetchUsageSummary(
  workspaceId: string,
  query: { from: string; to: string; bucket: string }
): Promise<unknown> {
  const params = new URLSearchParams({
    from: query.from,
    to: query.to,
    bucket: query.bucket,
  });
  return settingsRequest<unknown>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/usage/summary?${params.toString()}`
  );
}

// --- 구독 잔여량: GET /v1/provider/quota-snapshots --------------------------

/**
 * Provider quota snapshots (ADR-0135 D2, MOMO-628).
 *
 * Contract: server/Sources/MomoServer/Routes/ProviderQuotaSnapshotRoutes.swift
 * (track/engine, ENGINE_HANDOFF X-14). The path carries no workspace segment
 * and no query: the snapshots are instance-global telemetry, one latest row per
 * (provider_ref, window), and membership is checked from the bearer rather than
 * from the URL. Any active workspace member may read it, same convention as the
 * usage summary.
 *
 * Only the WRITE side is scoped to an agent credential (`provider:quota:write`),
 * which is the half that keeps ADR-0004 intact: the adapter holding the provider
 * credential probes and posts numbers, and this client only ever reads them.
 *
 * Untyped on purpose and shaped by `parseQuotaSnapshots` (./quotaModel), where
 * the contract is pinned and unit tested against the fixtures.
 */
export function fetchProviderQuotaSnapshots(): Promise<unknown> {
  return settingsRequest<unknown>("/v1/provider/quota-snapshots");
}

// --- 워크스페이스 도구 프로필: GET /v1/workspaces/{ws}/work-tool-profiles ----

export interface WorkToolProfileSummary {
  readonly toolKey: string;
  readonly enabled: boolean;
}

/**
 * Read the workspace's tool profiles (ADR-0130 D3 · ADR-0193 D24 step 7).
 * On the current server (`routes/work_tool_profiles.rs`), human admins/owners
 * receive every row (`enabled: true|false`) and non-admin members receive 403.
 */
export async function fetchWorkToolProfiles(
  workspaceId: string
): Promise<WorkToolProfileSummary[]> {
  const res = await settingsRequest<unknown>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/work-tool-profiles`,
    { cache: "no-store" }
  );
  const rows = arrayField(res, "workToolProfiles");
  if (rows === null) return [];
  const profiles: WorkToolProfileSummary[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const record = row as Record<string, unknown>;
    if (typeof record.toolKey !== "string" || typeof record.enabled !== "boolean") continue;
    profiles.push({ toolKey: record.toolKey, enabled: record.enabled });
  }
  return profiles;
}

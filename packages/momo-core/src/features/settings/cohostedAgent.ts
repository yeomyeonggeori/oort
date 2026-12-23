// =============================================================================
// 같은 서버 에이전트(Hermes) 감지·연결 (#3883 서버 / ADR-0203).
//
// Wire contract: `GET /v1/workspaces/{ws}/cohosted-agent` (네트워크 없음),
// `POST …/probe` (선언된 호스트에 고정 GET 두 번, 요청하면 세 번째 `/v1/toolsets`),
// `POST …/connect` (에이전트 멤버 생성 + `operator_env` 핀, 채널·도구 권한 없음).
//
// Rules this file holds:
//   1. 보이지 않는 것이 기본이다. 403(운영자 아님)·404(이 서버에 길이 없음)·선언 없음은
//      모두 `hidden` 이고, 화면은 아무것도 그리지 않는다(ADR-0203 D1·D3).
//   2. 잠금 확인 전에는 「연결할 수 있다」고 암시하지 않는다(Q2 (b)): 체크리스트 안내만.
//   3. 도구 잠금은 운영자의 선언이다. 문장은 oort가 확인했다고 말하지 않는다(D6-5).
//   4. `/v1/toolsets` 는 주의 신호일 뿐 증명이 아니다(`proof:false`).
//   5. 서버 답에서 키·본문은 오지 않는다. 이 파일은 분류 낱말과 숫자만 읽는다.
//   6. `environment`(서버가 부팅 때 알아낸 플랫폼, 로그인 중계가 켜졌는지)는 안내 문구를 고르는
//      값일 뿐이다(ADR-0203 증보 2026-10-25 F2). 없거나(옛 서버) 객체가 아니거나(깨진 답) 허용 목록
//      밖이면(미래 서버) **그 필드만** 「모름」으로 접고 상태 읽기 전체는 버리지 않는다. 문자열은
//      그대로 넘기지 않는다: 열거형 낱말만 통과한다.
// =============================================================================

import type { PlainMessageKey } from "../../i18n/keys";
import { ApiError } from "../../lib/api";
import { bool, num, record, str } from "../../lib/wire";
import { settingsRequest } from "./api";

export type Declaration = "not_declared" | "key_missing" | "url_refused" | "ready";
export type ProbeState =
  | "not_declared"
  | "key_missing"
  | "url_refused"
  | "ok"
  | "rejected"
  | "unreachable"
  | "rate_limited"
  | "unknown";
export type ToolsetsSignal =
  | "not_checked"
  | "unavailable"
  | "unreadable"
  | "none_listed"
  | "dangerous_listed";

/** 서버가 부팅 때 env에서 접은 플랫폼. `compose`는 「Railway 신호가 없다」이지 docker compose를 확인한 것이 아니다. */
export type HostPlatform = "railway" | "compose" | "unknown";
/** 로그인 중계 라우트가 쓰는 판정과 같은 값(`on`/`off`). `unknown`은 서버가 말해 주지 않은 때의 「모름」(로그인을 시작해 409로 안다). */
export type LoginRelayFact = "on" | "off" | "unknown";

/** 안내 문구를 고르는 환경 사실. 권한·연결 가능 판정에 쓰지 않는다. */
export interface CohostedEnvironment {
  readonly platform: HostPlatform;
  readonly loginRelay: LoginRelayFact;
}

export interface CohostedStatus {
  readonly declaration: Declaration;
  readonly endpointLabel: string | null;
  /** 운영자 본인의 선언. oort가 확인한 값이 아니다. */
  readonly toolsLockAttested: boolean;
  readonly connectable: boolean;
  readonly connectedAgentId: string | null;
  /** 항상 있다: 서버가 안 보냈거나 읽을 수 없으면 필드마다 `unknown`. */
  readonly environment: CohostedEnvironment;
}

export interface CohostedProbe {
  readonly state: ProbeState;
  readonly endpointLabel: string | null;
  readonly requestsSent: number;
  readonly modelCount: number | null;
  readonly toolsLockAttested: boolean;
  readonly toolsets: ToolsetsSignal;
  readonly toolsetsListed: readonly string[];
  readonly connectable: boolean;
  readonly connectedAgentId: string | null;
}

export interface CohostedConnected {
  readonly agentId: string;
  readonly displayName: string;
  readonly handle: string;
}

const DECLARATIONS: readonly Declaration[] = ["not_declared", "key_missing", "url_refused", "ready"];
const STATES: readonly ProbeState[] = [
  "not_declared",
  "key_missing",
  "url_refused",
  "ok",
  "rejected",
  "unreachable",
  "rate_limited",
  "unknown",
];
const SIGNALS: readonly ToolsetsSignal[] = [
  "not_checked",
  "unavailable",
  "unreadable",
  "none_listed",
  "dangerous_listed",
];

const PLATFORMS: readonly HostPlatform[] = ["railway", "compose", "unknown"];
const RELAY_WORDS: readonly Exclude<LoginRelayFact, "unknown">[] = ["on", "off"];

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[]): T | null {
  return allowed.find((candidate) => candidate === value) ?? null;
}

/** 필드 단위로 접는다. 허용 목록에 있는 낱말만 통과하고, 나머지는 「모름」이다. */
function environmentFromWire(value: unknown): CohostedEnvironment {
  return {
    platform: oneOf(str(value, "platform"), PLATFORMS) ?? "unknown",
    loginRelay: oneOf(str(value, "loginRelay"), RELAY_WORDS) ?? "unknown",
  };
}

export function statusFromWire(value: unknown): CohostedStatus | null {
  const body = record(value);
  if (!body || str(body, "schema") !== "momo.cohosted_agent.status.v0") return null;
  const declaration = oneOf(str(body, "declaration"), DECLARATIONS);
  const attested = bool(body, "toolsLockAttested");
  const connectable = bool(body, "connectable");
  if (declaration === null || attested === undefined || connectable === undefined) return null;
  return {
    declaration,
    endpointLabel: str(body, "endpointLabel") ?? null,
    toolsLockAttested: attested,
    connectable,
    connectedAgentId: str(body, "connectedAgentId") ?? null,
    environment: environmentFromWire(body.environment),
  };
}

export function probeFromWire(value: unknown): CohostedProbe | null {
  const body = record(value);
  if (!body || str(body, "schema") !== "momo.cohosted_agent.probe.v0") return null;
  const state = oneOf(str(body, "state"), STATES);
  const requests = num(body, "requestsSent");
  const attested = bool(body, "toolsLockAttested");
  const connectable = bool(body, "connectable");
  const toolsets = record(body.toolsets);
  const signal = oneOf(str(toolsets, "signal"), SIGNALS);
  if (state === null || requests === undefined || attested === undefined || connectable === undefined) {
    return null;
  }
  const listed = Array.isArray(toolsets?.listed)
    ? toolsets.listed.filter((name): name is string => typeof name === "string")
    : [];
  return {
    state,
    endpointLabel: str(body, "endpointLabel") ?? null,
    requestsSent: requests,
    modelCount: num(body, "modelCount") ?? null,
    toolsLockAttested: attested,
    toolsets: signal ?? "not_checked",
    toolsetsListed: listed,
    connectable,
    connectedAgentId: str(body, "connectedAgentId") ?? null,
  };
}

/** 읽기 결과. `hidden` 이면 카드를 그리지 않는다. */
export type CohostedRead =
  | { readonly kind: "ready"; readonly status: CohostedStatus }
  | { readonly kind: "hidden" }
  | { readonly kind: "unknown" }
  /** 아무도 답하지 않았다(늦음 · 끊김). 운영자인지도 모르므로 「없음」도 「오류」도 아니다(#8182). */
  | { readonly kind: "unreachable" };

function path(workspaceId: string, tail = ""): string {
  return `/v1/workspaces/${encodeURIComponent(workspaceId)}/cohosted-agent${tail}`;
}

export async function fetchCohostedStatus(workspaceId: string): Promise<CohostedRead> {
  try {
    const status = statusFromWire(await settingsRequest<unknown>(path(workspaceId)));
    if (status === null) return { kind: "unknown" };
    return status.declaration === "not_declared" ? { kind: "hidden" } : { kind: "ready", status };
  } catch (error) {
    // 403: 운영자가 아니다. 404/405: 이 서버에는 길이 없다. 둘 다 「없음」이다.
    if (error instanceof ApiError && (error.status === 403 || error.status === 404 || error.status === 405)) {
      return { kind: "hidden" };
    }
    // 서버가 답했는데 읽을 수 없거나 5xx 이면 운영자에게 보이는 오류다. 답이 없었으면(연결 끊김·시간 초과) 모른다고 말한다:
    // 「없음」으로 접으면 이미 보이던 카드와 로그인 단추가 느린 답 하나에 사라진다(#8182).
    return { kind: error instanceof ApiError ? "unknown" : "unreachable" };
  }
}

export async function probeCohosted(workspaceId: string, checkToolsets: boolean): Promise<CohostedProbe> {
  const parsed = probeFromWire(
    await settingsRequest<unknown>(path(workspaceId, "/probe"), {
      method: "POST",
      body: JSON.stringify({ checkToolsets }),
    })
  );
  if (parsed === null) throw new ApiError(502, "unreadable probe answer");
  return parsed;
}

export async function connectCohosted(workspaceId: string): Promise<CohostedConnected> {
  const body = record(
    await settingsRequest<unknown>(path(workspaceId, "/connect"), { method: "POST", body: "{}" })
  );
  const agentId = str(body, "agentId");
  if (!body || str(body, "schema") !== "momo.cohosted_agent.connect.v0" || agentId === undefined) {
    throw new ApiError(502, "unreadable connect answer");
  }
  return {
    agentId,
    displayName: str(body, "displayName") ?? "Hermes",
    handle: str(body, "handle") ?? "hermes",
  };
}

// ---- 문장 ------------------------------------------------------------------------

export const COHOSTED_COPY = {
  title: "같은 서버의 Hermes",
  /** 잠금 확인 전: 연결할 수 있다는 암시 없이 체크리스트만. */
  checklistLead:
    "같은 서버에 Hermes를 올렸다면, 먼저 도구 잠금 체크리스트를 따라 주세요. 터미널·코드 실행·브라우저 도구를 끄고, oort 비밀값을 주지 않고, 공개 주소를 열지 않는 것이 조건이에요.",
  checklistLink: "체크리스트 보기",
  checklistAfterHead: "체크리스트를 따랐다면 서버에 ",
  checklistEnv: "OORT_COHOSTED_AGENT_TOOLS_LOCKED=1",
  checklistAfterTail: "을 넣어 선언해 주세요.",
  /** 카드의 한 줄. 어디의 Hermes인지는 카드 제목이 말하고, 나머지 안내는 「자세히」 안에 접는다. */
  found: "찾았어요. 연결하면 Hermes 에이전트가 생겨요.",
  /** 처음 한 번 창의 한 줄. 찾았다는 말은 창 제목이 한다. */
  foundDetail: "연결하면 Hermes 에이전트가 생겨요.",
  foundMore: "채널에는 넣지 않고 도구 권한도 주지 않아요. 평소처럼 채널에 초대해 쓰세요.",
  moreSummary: "자세히",
  /** 처음 한 번만 묻는 창(#4113). */
  promptTitle: "같은 서버에서 Hermes를 찾았어요. 연결할까요?",
  promptConnect: "연결하기",
  promptLater: "나중에",
  connect: "Hermes 연결하기",
  connecting: "연결 중",
  attestNote:
    "도구 잠금은 운영자님이 서버에 직접 선언한 값이에요. oort가 Hermes의 도구를 확인한 것이 아니에요.",
  finding: "같은 서버의 Hermes를 찾는 중이에요.",
  retry: "다시 찾기",
  connected: "Hermes 연결됨",
  /** 연결에 성공한 순간 한 번 뜨는 알림(카드 버튼·처음 한 번 창 모두). */
  connectedNotice: "Hermes를 연결했어요",
  openAgent: "에이전트 보기",
  /** 운영자와 Hermes의 DM을 열거나(없으면 만들어) 그리로 간다(#4141). */
  openDm: "대화 열기",
  toolsetsNone: "Hermes가 위 세 도구를 목록에 올리지 않았어요. 참고용이에요. 꺼졌다는 증명은 아니에요.",
  offline: "연결이 끊긴 동안에는 찾거나 연결할 수 없어요.",
} as const;

/** 처음 한 번 창에서 「나중에」 안내로 카드 자리를 말하는 사전 키(ADR-0203 증보 2026-12-05, #6554). */
export const COHOSTED_PROMPT_LATER_NOTE_KEY: PlainMessageKey = "aiHub.cohosted.promptLaterNote";

/**
 * Hermes에 남는 대화 기록 안내(ADR-0203 D7). 지우는 곳은 서버가 말한 배포 자리로 고른다(F7): Railway라고 답한 서버에서만
 * Railway를 말한다(#8153).
 */
export function cohostedHistoryNoteKey(platform: HostPlatform): PlainMessageKey {
  return platform === "railway" ? "aiHub.hermes.historyRailway" : "aiHub.hermes.historyOther";
}

const TOOLSET_NAME_KEYS: Readonly<Record<string, PlainMessageKey>> = {
  terminal: "aiHub.hermes.toolTerminal",
  code_execution: "aiHub.hermes.toolCodeExecution",
  browser: "aiHub.hermes.toolBrowser",
};

/**
 * 프로브가 도구 목록에서 본 이름을 사람 말로. 목록에 있다는 뜻일 뿐 켜져 있다는 뜻이 아니다(`proof:false`, D6-5): 화면은 켜졌다고
 * 말하지 않는다(#8153). 모르는 이름은 버린다.
 */
export function cohostedToolsetNameKeys(listed: readonly string[]): readonly PlainMessageKey[] {
  return listed.flatMap((name) => (Object.hasOwn(TOOLSET_NAME_KEYS, name) ? [TOOLSET_NAME_KEYS[name]!] : []));
}

export function probeLine(state: ProbeState, status: CohostedStatus | null): string | null {
  switch (state) {
    case "ok":
      return null;
    case "rejected":
      return "Hermes가 키를 받아 주지 않았어요. 서버의 HERMES_API_KEY가 Hermes의 API_SERVER_KEY와 같은지 확인해 주세요.";
    case "unreachable":
      return "Hermes에 닿지 않았어요. 주소(HERMES_BASE_URL)와 Hermes 서비스가 켜져 있는지 확인해 주세요.";
    case "rate_limited":
      return "너무 자주 찾았어요. 잠시 뒤에 다시 찾아 주세요.";
    case "key_missing":
      return "서버에 HERMES_API_KEY가 없어요. Hermes의 API_SERVER_KEY와 같은 값을 넣어 주세요.";
    case "url_refused":
      return `HERMES_BASE_URL${status?.endpointLabel ? ` (${status.endpointLabel})` : ""}를 이 서버가 부를 수 없어요. 내부 주소는 AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK=1과 AGENT_PROVIDER_LOCAL_HOSTS에 호스트 이름이 필요해요.`;
    case "unknown":
      return "Hermes가 예상과 다르게 답했어요. 주소 끝이 /v1인지 확인해 주세요.";
    case "not_declared":
      return null;
  }
}

export function connectErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case "cohosted_tools_lock_not_attested":
        return "도구 잠금 선언(OORT_COHOSTED_AGENT_TOOLS_LOCKED)이 서버에 없어 연결하지 않았어요.";
      case "cohosted_agent_not_reachable":
        return "Hermes가 지금 답하지 않아 연결하지 않았어요. 다시 찾은 뒤 시도해 주세요.";
      case "cohosted_agent_already_connected":
        return "이 워크스페이스에는 이미 Hermes가 연결돼 있어요.";
      case "cohosted_agent_handle_taken":
        return "hermes라는 핸들을 쓰는 멤버가 이미 있어요. 그 멤버 이름을 바꾼 뒤 다시 시도해 주세요.";
      case "cohosted_agent_not_ready":
        return "서버의 Hermes 설정이 아직 준비되지 않았어요.";
      default:
        break;
    }
    if (error.status === 403) return "같은 서버의 Hermes는 이 서버의 운영자만 연결할 수 있어요.";
    if (error.status === 429) return "너무 자주 시도했어요. 잠시 뒤에 다시 시도해 주세요.";
  }
  return "연결하지 못했어요. 잠시 뒤에 다시 시도해 주세요.";
}

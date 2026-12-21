import type { MessageRef, MessageService, PlainMessageKey } from "@momo/core/i18n";
import {
  HOSTED_AGENT_PORT_AUDIENCE,
  HOSTED_AUTH_MODE,
  type HostedAgentConnection,
  type HostedConnectionStatus,
} from "@momo/core/features/hostedAgents/model";
import {
  hostedPreset,
  type HostedPresetId,
} from "@momo/core/features/hostedAgents/presets";
import { FIRST_AGENT_CAPTURE_NAMES } from "./fixtures/captureNames";

// =============================================================================
// 로그인 뒤 「첫 에이전트 연결」 퍼널의 카드·감지 계약 (#2216).
//
// 화면 문장은 여기 한 곳. 티켓 id·파일 이름·플래그 이름은 화면 텍스트가 아니다.
// 감지 판정은 서버 status 만 본다. 클라가 「연결됨」을 먼저 말하지 않는다.
// =============================================================================

/**
 * 로그인 뒤 first-run 순서(#6725). 온보딩(이 스테이지가 든 단계 목록)이 앱보다 먼저이고,
 * 킥오프는 그 다음 웰컴 채널에서 돈다. 폰 연결은 게이트 단계가 아니라 첫 대화 채널
 * 카드다(#2818, ADR-0193 D7).
 */
export const FIRST_AGENT_STAGE_ORDER = [
  "first-agent",
  "kickoff",
] as const;

export type FirstAgentStageId = (typeof FIRST_AGENT_STAGE_ORDER)[number];

export const DETECT_INITIAL_MS = 2_000;
export const DETECT_MAX_DELAY_MS = 30_000;
export const DETECT_CAP_MS = 5 * 60_000;

export const FIRST_AGENT_RETRY_LABEL_KEY = "common.action.retry";
export const FIRST_AGENT_REENTRY_LABEL_KEY = "onboarding.firstAgent.reentry";
export const FIRST_AGENT_REENTRY_HREF = "/ai/external";
export const FIRST_AGENT_AI_HREF = "/ai/accounts";

export const FIRST_AGENT_HEADING_ID = "first-agent-heading";
export const FIRST_AGENT_OFFLINE_REASON_ID = "first-agent-offline-reason";
export const FIRST_AGENT_ERROR_REASON_ID = "first-agent-error-reason";

export const FIRST_AGENT_DETECTING_WAIT_KEY =
  "onboarding.firstAgent.detecting";

export const FIRST_AGENT_CHANNEL_PENDING_KEY =
  "onboarding.firstAgent.channelPending";

export const FIRST_AGENT_LIST_ERROR_KEY = "onboarding.aiConnectList.error";

export const FIRST_AGENT_RECHECKING_KEY = "onboarding.firstAgent.rechecking";

export const FIRST_AGENT_OPENAI_DETAIL_KEY =
  "onboarding.firstAgent.openAiDetail";

/** Claude Code 줄: 고르면 생기는 일. generic 프리셋의 「원격 MCP 서버를 등록」. */
export const FIRST_AGENT_CLAUDE_DETAIL_KEY =
  "onboarding.firstAgent.claudeDetail";

/** Codex 줄: 고르면 생기는 일. generic 단계의 「MCP 커넥터」·「원격 서버를 추가」. */
export const FIRST_AGENT_CODEX_DETAIL_KEY =
  "onboarding.firstAgent.codexDetail";

export type FirstAgentCardId =
  | "claude-code"
  | "codex"
  | "grok"
  | "openai-compat";

export interface FirstAgentCard {
  id: FirstAgentCardId;
  labelKey: PlainMessageKey;
  detail: MessageRef<
    | typeof FIRST_AGENT_CLAUDE_DETAIL_KEY
    | typeof FIRST_AGENT_CODEX_DETAIL_KEY
    | typeof FIRST_AGENT_OPENAI_DETAIL_KEY
    | "onboarding.firstAgent.grokDetail"
  >;
  /** Agent Port 위저드 프리셋. OpenAI 호환은 AI이라 없다. */
  presetId: HostedPresetId | null;
  displayName?: string;
  handle: string;
}

function grokPreset() {
  return hostedPreset("grok");
}

export const FIRST_AGENT_CARDS: readonly FirstAgentCard[] = [
  {
    id: "claude-code",
    labelKey: "onboarding.firstAgent.claudeLabel",
    detail: { key: FIRST_AGENT_CLAUDE_DETAIL_KEY },
    presetId: "generic",
    displayName: "Claude Code",
    handle: "claude-code",
  },
  {
    id: "codex",
    labelKey: "onboarding.firstAgent.codexLabel",
    detail: { key: FIRST_AGENT_CODEX_DETAIL_KEY },
    presetId: "generic",
    displayName: "Codex",
    handle: "codex",
  },
  {
    id: "grok",
    labelKey: "onboarding.firstAgent.grokLabel",
    detail: {
      key: "onboarding.firstAgent.grokDetail",
      values: { note: grokPreset().unverifiedNote ?? "" },
    },
    presetId: "grok",
    displayName: grokPreset().label,
    handle: "grokbot",
  },
  {
    id: "openai-compat",
    labelKey: "onboarding.firstAgent.openAiLabel",
    detail: { key: FIRST_AGENT_OPENAI_DETAIL_KEY },
    presetId: null,
    handle: "openai-compat",
  },
];

export function firstAgentCard(id: FirstAgentCardId): FirstAgentCard {
  return (
    FIRST_AGENT_CARDS.find((card) => card.id === id) ?? FIRST_AGENT_CARDS[0]!
  );
}

/**
 * 그 도구에서 지금 할 일. `routine`/`provider` 는 그 프리셋이 쓰는 낱말일
 * 때만 따른다. 감지는 서버 상태만 따른다는 문장은 여기 주석이지 화면 문장이
 * 아니다.
 */
export function firstAgentDetectingDetail(
  formatMessage: MessageService["formatMessage"],
  cardId: FirstAgentCardId | null
): string {
  if (cardId === "grok") {
    return grokPreset().steps[0] ?? formatMessage(FIRST_AGENT_DETECTING_WAIT_KEY);
  }
  if (cardId === "claude-code" || cardId === "codex") {
    const card = firstAgentCard(cardId);
    return formatMessage("onboarding.firstAgent.runHarness", { name: formatMessage(card.labelKey) });
  }
  return formatMessage("onboarding.firstAgent.runOnAgent");
}

export type DetectDelay = number | "cap";

/**
 * 다음 hosted get 까지의 대기. 경과가 상한이면 `"cap"`.
 * 상한을 빼면 이 함수는 숫자를 계속 돌려 무한 폴링이 된다.
 */
export function nextDetectDelayMs(elapsedMs: number, attempt: number): DetectDelay {
  if (elapsedMs >= DETECT_CAP_MS) return "cap";
  const delay = Math.min(
    DETECT_INITIAL_MS * 2 ** Math.max(0, attempt),
    DETECT_MAX_DELAY_MS
  );
  return delay;
}

export function isHostedDetected(status: HostedConnectionStatus): boolean {
  return status === "detected" || status === "active";
}

export type LiveHostedStatus = HostedConnectionStatus;

/**
 * 자동 통과는 감지 규칙과 같다. `pairing_pending` 은 자격만 발급된 상태라
 * 접속이 없는 사람에게 이 퍼널을 다시 보여야 한다.
 */
export function countsTowardAutoPass(status: HostedConnectionStatus): boolean {
  return isHostedDetected(status);
}

export function shouldAutoPass(
  connections: readonly { status: HostedConnectionStatus }[],
  providerConfigured = false
): boolean {
  if (providerConfigured) return true;
  return connections.some((row) => countsTowardAutoPass(row.status));
}

export type FirstAgentStep =
  | "cards"
  | "issuing"
  /** 구독 합류 ①: 연결 명령 한 줄(#2814). 감지는 여기서부터 돈다. */
  | "connect"
  | "detecting"
  | "cap-exceeded"
  | "mention"
  /** [지금은 건너뛰기] 뒤 코메토 졸림 한 화면(#2814). */
  | "skipped"
  | "done";

export type FirstAgentCapturePose =
  | "cards"
  | "one-time"
  | "detecting"
  | "cap-exceeded"
  | "done"
  | "loading"
  | "offline"
  | "error"
  // AI 연결 D4 (#2814). 구독 줄 알약 다섯·킬 스위치·웹·합류 세 상태·건너뛰기.
  | "sub-probing"
  | "sub-ready"
  | "sub-install"
  | "sub-polling"
  | "sub-recheck"
  | "server-off"
  | "web"
  | "sub-connect"
  | "sub-waiting"
  | "sub-cap"
  | "sub-joined"
  // 서버가 Claude 구독만 닫아 둔 목록(#3695).
  | "sub-paused"
  // 관리자가 아닌 멤버의 AI 연결 안내(#3697).
  | "non-admin"
  // 서버에 개인 에이전트 라우트가 없을 때의 목록(#3713).
  | "sub-unavailable"
  | "skipped"
  // 로그인 모달 세 상태 (#2816).
  | "login-waiting"
  | "login-connected"
  | "login-failed";

export const FIRST_AGENT_CAPTURE_POSES: readonly FirstAgentCapturePose[] = [
  "cards",
  "one-time",
  "detecting",
  "cap-exceeded",
  "done",
  "loading",
  "offline",
  "error",
  "sub-probing",
  "sub-ready",
  "sub-install",
  "sub-polling",
  "sub-recheck",
  "server-off",
  "web",
  "sub-connect",
  "sub-waiting",
  "sub-cap",
  "sub-joined",
  "sub-paused",
  "non-admin",
  "sub-unavailable",
  "skipped",
  "login-waiting",
  "login-connected",
  "login-failed",
];

export function parseFirstAgentCapturePose(
  raw: string | null
): FirstAgentCapturePose | null {
  return FIRST_AGENT_CAPTURE_POSES.find((pose) => pose === raw) ?? null;
}

export function readFirstAgentCapturePoseFromLocation(): FirstAgentCapturePose | null {
  if (import.meta.env.MODE !== "design") return null;
  const hash = typeof window === "undefined" ? "" : window.location.hash;
  const query = hash.includes("?")
    ? hash.slice(hash.indexOf("?"))
    : typeof window === "undefined"
      ? ""
      : window.location.search;
  return parseFirstAgentCapturePose(new URLSearchParams(query).get("firstAgent"));
}

/** 캡처 전용 1회용 값. 제품 발급 경로의 비밀과 섞이지 않는다. */
export function firstAgentCaptureSecret(): string {
  if (import.meta.env.MODE !== "design") return "";
  return "momo_pair_v1.capture.once-only-fixture-do-not-repeat";
}

export function firstAgentCaptureAgent(): {
  agentMemberId: string;
  displayName: string;
  handle: string;
} {
  if (import.meta.env.MODE !== "design") {
    return { agentMemberId: "", displayName: "", handle: "" };
  }
  return {
    agentMemberId: "019f9a01-0000-7000-8000-000000000404",
    displayName: FIRST_AGENT_CAPTURE_NAMES.detected,
    handle: "kim-intern",
  };
}

/** 캡처 `done` 픽스처. 명부의 그 에이전트 id 를 싣는다. 제품 경로는 쓰지 않는다. */
export function firstAgentCaptureDetected(
  pose: FirstAgentCapturePose | null = null
): HostedAgentConnection | null {
  if (import.meta.env.MODE !== "design") return null;
  if (pose !== "done" && pose !== "sub-joined") return null;
  const agent = firstAgentCaptureAgent();
  return {
    id: "019f9a01-0000-7000-8000-0000000005c1",
    agentMemberId: agent.agentMemberId,
    status: "detected",
    authMode: HOSTED_AUTH_MODE,
    audience: HOSTED_AGENT_PORT_AUDIENCE,
    approvedChannelIds: [],
    approvedScopes: [],
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
  };
}

/** 캡처 `sub-*` 픽스처: 구독 합류 화면의 이름·연결 값. 제품 경로는 쓰지 않는다. */
export function firstAgentCaptureSubscription(): {
  agentDisplayName: string;
  agentHandle: string;
  endpoint: string;
  credential: string;
} {
  if (import.meta.env.MODE !== "design") {
    return { agentDisplayName: "", agentHandle: "", endpoint: "", credential: "" };
  }
  return {
    agentDisplayName: FIRST_AGENT_CAPTURE_NAMES.subscription,
    agentHandle: "jihu-claude",
    endpoint: "https://oort-team.example.com/v1/mcp/agent-port",
    credential: "momo_pair_v1.capture.once-only-fixture-do-not-repeat",
  };
}

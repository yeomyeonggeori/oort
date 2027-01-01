import type { PlainMessageKey } from "../../i18n/keys";
import type { MessageService } from "../../i18n/types";
import { uuidEq, type AgentProfile, type AgentRunStatus, type AgentRunSummary, type MembershipRole, type RosterMember } from "../../lib/api";
import { isPlaceholderModel } from "../routing/routingModel";
import { isStaleSignal, type AgentWorkingSignal } from "./workingSignal";

// =============================================================================
// 에이전트 허브 model: which roster rows are agents, what one agent is doing,
// and the labels a person reads before mentioning it.
//
// Moved here from `clients/web/src/features/agentHub/model.ts` by goal RN-A1,
// rule for rule. The phone lists the same agents and must not answer 상태·모델
// with different words than the desktop does; `clients/web` imports these names
// from the core now and its own tests still pin them from there.
// =============================================================================

/**
 * 에이전트 상세의 탭들.
 *
 * `connection` 은 호스티드 연결의 수명(연결 해제와 정리 확인)이 사는 자리다
 * (HAP-UX2 / #1362). 그 일이 연결 마법사가 아니라 여기 있는 이유는 시간 규모가
 * 다르기 때문이다 — 연결을 만드는 것은 한 번에 끝나는 흐름이고, 해제는 provider
 * 설정을 오가며 며칠에 걸쳐 확인하는 장부다.
 */
export type AgentHubSection = "profile" | "history" | "connection";

export function normalizedId(value: string): string {
  return value.toLowerCase();
}

export function agentMembers(members: readonly RosterMember[]): RosterMember[] {
  return [...members]
    .filter((member) => member.kind === "agent")
    .sort((left, right) => left.displayName.localeCompare(right.displayName, "ko"));
}

export function signalsForAgent(
  signals: ReadonlyMap<string, AgentWorkingSignal>,
  agentMemberId: string,
  nowMs: number
): AgentWorkingSignal[] {
  const target = normalizedId(agentMemberId);
  return [...signals.values()]
    .filter(
      (signal) =>
        normalizedId(signal.memberId) === target &&
        !isStaleSignal(signal, nowMs)
    )
    .sort((left, right) => {
      if (left.state !== right.state) return left.state === "working" ? -1 : 1;
      return (left.startedAtMs ?? Number.POSITIVE_INFINITY) -
        (right.startedAtMs ?? Number.POSITIVE_INFINITY);
    });
}

export function mergeRunPages(
  pages: readonly { runs: readonly AgentRunSummary[] }[]
): AgentRunSummary[] {
  const byId = new Map<string, AgentRunSummary>();
  for (const page of pages) {
    for (const run of page.runs) {
      const key = normalizedId(run.id);
      if (!byId.has(key)) byId.set(key, { ...run, id: key });
    }
  }
  return [...byId.values()];
}

const RUN_STATUS_KEYS: Readonly<Record<AgentRunStatus, PlainMessageKey>> = {
  queued: "sidebar.now.queued",
  running: "timeline.requestWord.executing",
  awaiting_approval: "sidebar.now.awaitingApproval",
  paused: "timeline.runPhase.pausedCompact",
  succeeded: "timeline.runPhase.succeeded",
  failed: "timeline.requestWord.failed",
  cancelled: "timeline.runPhase.cancelled",
  timed_out: "timeline.runPhase.timedOut",
};

export function runStatusLabel(
  status: AgentRunStatus,
  formatMessage: MessageService["formatMessage"],
  endReason?: string
): string {
  if (status === "cancelled" && endReason === "stayed_quiet") {
    return formatMessage("timeline.runPhase.stayedQuiet");
  }
  return formatMessage(RUN_STATUS_KEYS[status]);
}

// ---- 프로필 카드: 모델 · 추론 강도 · 상태 ------------------------------------
//
// Three facts a person checks before they mention an agent, and each of them can
// be UNKNOWN rather than absent. The distinction is the whole point of these
// three functions: "기본값 사용"과 "확인하지 못함"은 다른 말이고, 후자를 전자로
// 적으면 화면이 서버가 한 적 없는 말을 하게 된다.

/** What this agent is running now. `null` profile = 아직 읽지 못한 상태. `follows` = 고른 모델이 없을 때의 글(`modelFollowLabel`). */
export function effectiveModelLabel(
  profile: AgentProfile | null,
  agent: RosterMember,
  follows: string
): string {
  const inherited = agent.agentModel?.trim() ?? "";
  const preferred = profile?.modelPref?.trim() ?? "";
  if (!isPlaceholderModel(preferred)) return preferred;
  if (inherited === "") return "지정된 모델 없음";
  return isPlaceholderModel(inherited) ? follows : `${inherited} (에이전트 기본)`;
}

/**
 * 추론 강도. `effortPref`가 없는 것은 두 가지 뜻일 수 있다 — 고르지 않았거나,
 * 이 서버가 그 축을 모르거나. 후자를 아는 것은 capability 판정뿐이라, 이 함수는
 * 그 판정을 인자로 받는다.
 */
export function effectiveEffortLabel(
  profile: AgentProfile | null,
  effortAxisReady: boolean
): string {
  const effort = profile?.effortPref?.trim() ?? "";
  if (effort !== "") return effort;
  if (!effortAxisReady) return "이 서버에는 추론 강도 축이 없음";
  return "모델 기본값";
}

/**
 * 상태 한 단어. 순서가 곧 정확도다: 멤버십 정지가 프로필의 일시정지를 이기고,
 * 프로필을 읽지 못한 상태는 "활성"이라고 말하지 않는다.
 *
 * 명부가 `paused`를 실어 주면(goal SRV-R2) 그것이 프로필 읽기보다 앞선다 —
 * 같은 `agent_profile.paused` 컬럼인데 게이트가 없고 이미 손에 있어서, 기다릴
 * 것도 실패할 것도 없기 때문이다. 그 필드가 없는 서버에서만 아래 세 갈래로
 * 떨어진다.
 */
export function lifecycleLabel(
  agent: RosterMember,
  profile: AgentProfile | null,
  profilePending: boolean,
  profileFailed: boolean,
  formatMessage: MessageService["formatMessage"]
): string {
  if (agent.status !== "active") {
    return formatMessage("directory.agentLifecycle.disabled");
  }
  if (agent.paused !== undefined) {
    return agent.paused
      ? formatMessage("directory.agentLifecycle.paused")
      : formatMessage("directory.agentLifecycle.active");
  }
  if (profilePending) {
    return formatMessage("directory.agentLifecycle.checking");
  }
  if (profileFailed) {
    return formatMessage("directory.agentLifecycle.checkFailed");
  }
  return profile?.paused
    ? formatMessage("directory.agentLifecycle.paused")
    : formatMessage("directory.agentLifecycle.active");
}

// 개인 에이전트 역할별 노출 · 읽기 경계 (ADR-0229 D1 · R03 · R04, #7815)
export interface AgentViewer { id: string; kind: "human" | "agent"; role?: MembershipRole }
export type PersonalAgentFacts = Pick<RosterMember, "classification" | "classificationStatus" | "brain" | "callableBy" | "executionPlace"> & { personalAgent?: unknown };

export function isPersonalAgent(agent: PersonalAgentFacts): boolean {
  if (agent.classificationStatus === "pending") return false;
  if (agent.classification === "personal") return true;
  if (agent.classification === "team") return false;
  return agent.brain === "subscription" || agent.brain === "personal_key" ||
    agent.callableBy === "owner_only" || agent.callableBy === "owner" ||
    agent.executionPlace === "local_machine" || agent.personalAgent != null;
}

/** 활성 비게스트 사람 주인만 참(미확정 · 게스트 · 비주인 관리자는 fail-closed). */
export function isPersonalAgentOwner(viewer: AgentViewer | null | undefined, agent: Pick<RosterMember, "ownerHumanId" | "owner">): boolean {
  if (!viewer || viewer.kind !== "human") return false;
  if (viewer.role !== "owner" && viewer.role !== "admin" && viewer.role !== "member") return false;
  return uuidEq(agent.ownerHumanId ?? agent.owner?.id, viewer.id);
}

/**
 * 이름을 바꿀 수 있는 사람: 그 에이전트의 소유자이거나 워크스페이스 owner/admin(개인 에이전트는 주인만).
 * 서버(`PATCH /agents/{agent}`, ADR-0186 증보 V4)와 같은 판정이다. 서버가 최종 판정이므로 이것은 고치는
 * 길을 보일지 정하는 것일 뿐 권한의 근거가 아니다.
 */
export function canEditAgentIdentity(
  viewer: AgentViewer,
  agent: PersonalAgentFacts & Pick<RosterMember, "ownerHumanId" | "owner">
): boolean {
  if (viewer.kind !== "human") return false;
  if (isPersonalAgent(agent)) return isPersonalAgentOwner(viewer, agent);
  if (viewer.role === "owner" || viewer.role === "admin") return true;
  return uuidEq(agent.ownerHumanId, viewer.id);
}

export function canReadAgentPrivateSettings(viewer: AgentViewer | null | undefined, agent: PersonalAgentFacts & Pick<RosterMember, "ownerHumanId" | "owner">): boolean {
  return !isPersonalAgent(agent) || isPersonalAgentOwner(viewer, agent);
}

export function canManageAgentConnection(viewer: AgentViewer | null | undefined, agent: PersonalAgentFacts & Pick<RosterMember, "ownerHumanId" | "owner">, mayManageTeam: boolean): boolean {
  return isPersonalAgent(agent) ? isPersonalAgentOwner(viewer, agent) : mayManageTeam;
}

/**
 * 개인 에이전트 주인 화면의 「에이전트 재개」 잠금 판정 (ADR-0229 D1-3 · R05 · R06, #7996).
 *
 * - 개인 에이전트가 아니거나 일시정지 상태가 아니면 잠그지 않는다(`null`).
 * - 서버가 `pausedByAdmin: true`를 주면 관리자 중지(`"admin_paused"`): 주인 재개는 409이므로 잠근다.
 * - 서버가 `pausedByAdmin` 불리언 구분값을 주지 않으면(`undefined` 등) 확인 전까지 잠근다(`"unverified"`).
 * - 서버가 명시적으로 `pausedByAdmin: false`를 준 경우에만 주인 재개를 연다(`null`).
 */
export type PersonalAgentResumeLock = "admin_paused" | "unverified";

export function personalAgentResumeLock(
  agent: PersonalAgentFacts,
  profile: Pick<AgentProfile, "paused" | "pausedByAdmin"> | null | undefined,
  rosterPaused?: boolean
): PersonalAgentResumeLock | null {
  if (!isPersonalAgent(agent)) return null;
  const paused = profile ? profile.paused === true : rosterPaused === true;
  if (!paused) return null;
  if (profile?.pausedByAdmin === true) return "admin_paused";
  if (profile?.pausedByAdmin === false) return null;
  return "unverified";
}

export function personalAgentResumeLockReasonKey(lock: PersonalAgentResumeLock): PlainMessageKey {
  return lock === "admin_paused"
    ? "directory.agentPause.adminPausedReason"
    : "directory.agentPause.unverifiedReason";
}

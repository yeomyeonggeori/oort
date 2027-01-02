import { runAsleep } from "./asleep";
import type { MessageService } from "../../i18n/types";
import type { PlainMessageKey } from "../../i18n/keys";
import type {
  AgentRunPhase,
  AgentRunProgress,
} from "../../lib/api";
import { ongoingSpan, runTookText, runWorkingText } from "./runDuration";
import type {
  AgentTurnState,
  AgentWorkingSignal,
  ServerRunFacts,
} from "./workingSignal";

// =============================================================================
// runPhase: 서버가 파생해 내려준 run 상태(ADR-0200 D1)를 사람의 낱말로 옮기는
// 순수 함수들. 두 클라이언트(웹·폰)와 모든 표면(사이드바 알약, 컴포저 활동 줄,
// 작업 패널 머리)이 같은 말을 하도록 한 곳에 둔다.
//
// 이 모듈은 아무것도 추정하지 않는다. 입력이 서버의 `phase`·`leaseState`·
// `endReason`이고, 출력은 그것의 번역이다. 그래서 「신호 소실」이라는 낱말은
// **서버가 `lease_abandoned`로 끝냈다고 알릴 때만** 나온다. 이전에는 클라이언트
// 시계(`now − lastActivity > 90s`)가 그 낱말을 정했고, 에이전트가 11분 뒤에
// 정상적으로 가져가는 run을 55초에 소실로 그렸다.
//
// 상태 어휘(owner 결재, ADR-0200 · ADR-0245 CQ7-8): 앞에 n건 / 가져감 / 진행 단계 / 승인 대기 /
// 끝(사유). 「승인 대기」는 #3751이 카드·알약에 이미 쓴 낱말 그대로다.
// =============================================================================

/** 아직 끝나지 않은 phase. 끝난 run은 신호를 세우지 않는다. */
export function isOpenRunPhase(phase: AgentRunPhase): boolean {
  return (
    phase === "queued" ||
    phase === "claimed" ||
    phase === "running" ||
    phase === "awaiting_approval" ||
    phase === "paused"
  );
}

/**
 * 서버가 `running`이라고 말하는가: 에이전트가 **지금** 일한다. 진행 점과 계획의 「지금 단계」를 세울 자격이다
 * (가져감·승인 대기·일시 정지는 열려 있어도 일하는 중이 아니다). 웹이 낱말을 직접 적지 않도록 코어가 비교한다.
 */
export function isRunningPhase(phase: AgentRunPhase): boolean {
  return phase === "running";
}

/** 아직 아무도 가져가지 않은 요청인가. 에이전트가 알릴 것이 아직 없다. */
export function isQueuedPhase(phase: AgentRunPhase): boolean {
  return phase === "queued";
}

/** 열린 phase를 턴 상태로. 끝난 phase는 null. */
export function turnStateOfPhase(phase: AgentRunPhase): AgentTurnState | null {
  switch (phase) {
    case "queued":
    case "claimed":
      return "queued";
    case "running":
      return "working";
    case "awaiting_approval":
    case "paused":
      return "awaiting_approval";
    default:
      return null;
  }
}

/** 서버 응답 한 줄에서 표면이 읽는 사실만 뽑는다. */
export function serverFactsOf(progress: AgentRunProgress): ServerRunFacts {
  return {
    phase: progress.phase,
    leaseState: progress.leaseState,
    queuedAtMs: progress.createdAtMs,
    ...(progress.queuePosition !== undefined
      ? { queuePosition: progress.queuePosition }
      : {}),
    ...(progress.aheadTotal !== undefined ? { aheadTotal: progress.aheadTotal } : {}),
    ...(progress.turnsAhead !== undefined ? { turnsAhead: progress.turnsAhead } : {}),
    ...(progress.waitingReason !== undefined ? { waitingReason: progress.waitingReason } : {}),
    ...(progress.ours !== undefined ? { ours: progress.ours } : {}),
    ...(progress.claimedAtMs !== undefined ? { claimedAtMs: progress.claimedAtMs } : {}),
    ...(progress.latestStage !== undefined ? { latestStage: progress.latestStage } : {}),
    ...(progress.lastEventAtMs !== undefined
      ? { lastEventAtMs: progress.lastEventAtMs }
      : {}),
    ...(progress.approvalId !== undefined ? { approvalId: progress.approvalId } : {}),
    ...(progress.approvalExpiresAtMs !== undefined
      ? { approvalExpiresAtMs: progress.approvalExpiresAtMs }
      : {}),
    ...(progress.endReason !== undefined ? { endReason: progress.endReason } : {}),
    ...(progress.startedAtMs !== undefined ? { startedAtMs: progress.startedAtMs } : {}),
    ...(progress.finishedAtMs !== undefined
      ? { finishedAtMs: progress.finishedAtMs }
      : {}),
    ...(progress.system === true ? { system: true as const } : {}),
  };
}

/**
 * 서버 판정 한 줄을 열린 턴 신호로. 끝난 run은 null이다.
 *
 * `lastActivityAtMs`는 서버가 마지막으로 알려 준 시각이다. 정렬과 병합의 기준일
 * 뿐 만료 기준이 아니다(`isStaleSignal`은 `server`가 있으면 시계를 보지 않는다).
 * `startedAtMs`는 **진행이 실제로 시작된 시각**만 쓴다. 대기한 시간을 작업 중
 * 시계로 세지 않는다.
 */
export function signalFromProgress(
  progress: AgentRunProgress
): AgentWorkingSignal | null {
  const state = turnStateOfPhase(progress.phase);
  // 자고 있는 비서는 부르는 중이 아니다(#8092): 그 부름은 글 아래의 한 줄이 말하고 입력창 위에는 서지 않는다.
  if (state === null || runAsleep(progress)) return null;
  const facts = serverFactsOf(progress);
  const headline =
    state === "working" && progress.latestStage !== undefined
      ? progress.latestStage.trim()
      : "";
  return {
    memberId: progress.agentMemberId,
    channelId: progress.channelId,
    state,
    source: "run",
    runId: progress.id,
    ...(progress.startedAtMs !== undefined && state === "working"
      ? { startedAtMs: progress.startedAtMs }
      : {}),
    headlines: headline === "" ? [] : [headline],
    lastActivityAtMs:
      progress.lastEventAtMs ?? progress.claimedAtMs ?? progress.updatedAtMs,
    server: facts,
  };
}

// ---- 낱말 ------------------------------------------------------------------

/**
 * 경과를 「n분」으로. 1분 미만이면 undefined다: 「0분」이나 「방금째」 같은 숫자를
 * 지어내지 않고, 부르는 쪽이 그 문장 조각을 통째로 뺀다.
 */
export function elapsedSpan(sinceMs: number, nowMs: number): string | undefined {
  const parts = elapsedParts(sinceMs, nowMs);
  if (parts === undefined) return undefined;
  switch (parts.unit) {
    case "minute":
      return `${parts.count}분`;
    case "hour":
      return `${parts.count}시간`;
    case "day":
      return `${parts.count}일`;
  }
}

/** 1분 단위 경과의 숫자와 단위. 사전 키로 문장을 짓는 표면(#5686 채널 멤버 패널)이 읽는다. */
export interface ElapsedParts {
  unit: "minute" | "hour" | "day";
  count: number;
}

/**
 * `elapsedSpan`의 숫자 판: 같은 문턱(1분 미만은 없음, 60분부터 시간, 24시간부터 일)으로 단위와 숫자만 준다.
 * 낱말은 부르는 쪽이 사전 키로 고른다. 두 함수가 문턱을 따로 들지 않도록 `elapsedSpan`이 이것을 읽는다.
 */
export function elapsedParts(sinceMs: number, nowMs: number): ElapsedParts | undefined {
  const minutes = Math.floor(Math.max(0, nowMs - sinceMs) / 60_000);
  if (minutes < 1) return undefined;
  if (minutes < 60) return { unit: "minute", count: minutes };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { unit: "hour", count: hours };
  return { unit: "day", count: Math.floor(hours / 24) };
}

export const RUN_PHASE_PAUSED = "일시 정지";

/** 요청 고리의 낱말 정본. 칩·카드·인박스가 그대로 읽어요. */
export const REQUEST_WORD = {
  thinking: "생각 중",
  approval: "승인 필요",
  executing: "실행 중",
  done: "끝",
  declined: "거부",
  expired: "만료",
  failed: "실패",
  cancelled: "취소",
} as const;

export type RequestWordKey = keyof typeof REQUEST_WORD;

/**
 * 요청 고리 낱말의 사전 키 정본. 승인 필요는 사이드바 카드·채널 줄·허브·폰과 같은
 * 키(`sidebar.now.awaitingApproval`)를 읽어 표면마다 같은 낱말로 말한다.
 */
export const REQUEST_WORD_KEYS: Readonly<Record<RequestWordKey, PlainMessageKey>> = {
  thinking: "timeline.requestWord.thinking",
  approval: "sidebar.now.awaitingApproval",
  executing: "timeline.requestWord.executing",
  done: "timeline.requestWord.done",
  declined: "timeline.requestWord.declined",
  expired: "timeline.requestWord.expired",
  failed: "timeline.requestWord.failed",
  cancelled: "timeline.requestWord.cancelled",
};

/** 요청 고리의 낱말. */
export function requestWord(
  state: RequestWordKey,
  formatMessage: MessageService["formatMessage"]
): string {
  return formatMessage(REQUEST_WORD_KEYS[state]);
}

export const APPROVAL_EXPIRED_SENTENCE_KEY = "timeline.agentCard.approvalExpiryNote";

export function approvalEndState(code: string | undefined): "declined" | "expired" | null {
  if (code === "approval_rejected") return "declined";
  if (code === "approval_expired") return "expired";
  return null;
}

/** 서버가 쓴 닫힌 종료 코드 → 사람의 문장. 모르는 코드는 문장을 만들지 않는다. */
const END_REASON_TEXT: Record<string, string> = {
  approval_rejected: "거부됐어요",
  unclaimed_expired: "아무도 가져가지 않아 끝냈어요",
  // ADR-0200 증보 3 E4(#4284): 초인종이 닿았는데 가져가지 않아 30분 뒤 서버가 끝낸 run.
  woken_not_collected: "깨웠지만 가져가지 않아 끝냈어요",
  lease_abandoned: "가져간 에이전트가 오래 응답하지 않아 서버가 끝냈어요",
  agent_error: "에이전트가 오류로 끝냈어요",
  cancelled_by_member: "멤버가 취소했어요",
  // 서버의 사람 중단 경로가 쓰는 코드(`routes/agent_runs.rs` CANCEL_ERROR_CODE).
  human_cancelled: "사람이 중단했어요",
};

/** 종료 사유 문장. 모르는 코드(서버가 클라보다 앞서감)는 undefined다. */
export function endReasonText(code: string | undefined, formatMessage: MessageService["formatMessage"]): string | undefined {
  if (code === undefined) return undefined;
  if (code === "approval_expired") return formatMessage(APPROVAL_EXPIRED_SENTENCE_KEY);
  if (code === "stayed_quiet") return formatMessage("timeline.runPhase.stayedQuiet");
  return END_REASON_TEXT[code];
}

/** 서버가 정말로 「소식 끊김」이라고 알렸는가. 「신호 소실」의 유일한 근거다. */
export function isSignalLostByServer(facts: ServerRunFacts): boolean {
  return facts.endReason === "lease_abandoned";
}

/**
 * 내 차례 앞에 남은 일의 수. 서버가 세어 주지 않은 run은 undefined다 — 화면이 짐작하지 않는다.
 *
 * 「n번째」가 아니라 「앞에 n건」으로 말한다(ADR-0245 CQ7-8, owner 2026-12-24): 번호표가 아니라 어림이고, 첫째가
 * 「앞에 0건」이 되지 않게 0은 부르는 쪽이 다른 말(「대기 중」 · 「답하는 중」)로 받는다.
 */
export function queuedAhead(
  facts: Pick<ServerRunFacts, "turnsAhead" | "aheadTotal" | "queuePosition">
): number | undefined {
  if (facts.turnsAhead !== undefined) return facts.turnsAhead;
  if (facts.aheadTotal !== undefined) return facts.aheadTotal;
  return facts.queuePosition === undefined ? undefined : Math.max(0, facts.queuePosition - 1);
}

/**
 * 내가 부탁한 일이 우리 워커의 줄에서 기다리는 동안의 낱말, 「앞에 n건」(ADR-0245 CQ7). 서버가 준 수가 0이거나 없으면 null이고, 그 자리는
 * 지금 하던 말을 그대로 한다. 입력칸 위의 줄 · 부른 글 아래의 줄 · 「시키기」가 이 함수 하나를 읽어 같은 순간에 같은 수를 말한다.
 *
 * 바깥 에이전트의 순번은 여기서 말하지 않는다. 그 수가 서던 자리(`runPhaseLabel`)는 전과 같다.
 */
export function turnsAheadWord(
  facts: Pick<ServerRunFacts, "phase" | "turnsAhead"> | null | undefined,
  formatMessage: MessageService["formatMessage"]
): string | null {
  const ahead = facts?.phase === "queued" ? (facts.turnsAhead ?? 0) : 0;
  return ahead > 0 ? formatMessage("sidebar.now.queuedAhead", { count: ahead }) : null;
}

/**
 * 한 낱말 라벨. 알약·헤더 칩이 이 문자열을 그대로 쓴다.
 *
 *   queued              앞에 n건 (다음 차례이거나 서버가 세지 않았으면 대기 중)
 *   claimed             가져감
 *   running             작업 중
 *   awaiting_approval   승인 대기
 *   paused              일시 정지
 *   끝                  완료 / 실패 / 취소됨 / 시간 초과, 서버가 소식 끊김으로
 *                       끝냈으면 신호 소실
 */
export function runPhaseLabel(
  facts: ServerRunFacts,
  formatMessage: MessageService["formatMessage"]
): string {
  const approvalEnd = !isOpenRunPhase(facts.phase) ? approvalEndState(facts.endReason) : null;
  if (approvalEnd !== null) return requestWord(approvalEnd, formatMessage);
  switch (facts.phase) {
    case "queued": {
      const ahead = queuedAhead(facts) ?? 0;
      return ahead > 0
        ? formatMessage("sidebar.now.queuedAhead", { count: ahead })
        : formatMessage("sidebar.now.queued");
    }
    case "claimed":
      return formatMessage("sidebar.now.claimed");
    case "running":
      // 사이드바 알약·컴포저 줄이 이미 쓰는 「작업 중」과 같은 낱말이다. 같은
      // 상태를 표면마다 다른 낱말로 부르면 사람이 둘을 다른 상태로 읽는다
      // (design-review U1 M-3). 에이전트가 보고한 단계는 근거 줄이 말한다.
      return formatMessage("sidebar.now.working");
    case "awaiting_approval":
      return requestWord("approval", formatMessage);
    case "paused":
      return formatMessage("timeline.memberPanel.phasePaused");
    case "succeeded":
      return formatMessage("timeline.runPhase.succeeded");
    case "failed":
      return requestWord("failed", formatMessage);
    case "cancelled":
      return facts.endReason === "stayed_quiet"
        ? formatMessage("timeline.runPhase.stayedQuiet")
        : formatMessage("timeline.runPhase.cancelled");
    case "timed_out":
      return isSignalLostByServer(facts)
        ? formatMessage("timeline.runPhase.signalLost")
        : formatMessage("timeline.runPhase.timedOut");
  }
}

/**
 * 라벨 옆에 붙는 한 줄(근거). 서버가 알려 준 사실만 쓴다.
 *
 *   queued   「n초째 기다려요」(초부터 센다). 앞에 남은 수는 라벨이 이미 말하므로 되풀이하지 않는다.
 *   claimed  「n분 전에 가져감」, lease가 만료됐으면 「가져간 뒤 n분째 소식이 없어요」
 *   running  「12분째 · 마지막 보고 1분 전」(`runDuration.runWorkingText`)
 *   끝       「3분 12초 걸림」 + 종료 사유 문장(`runDuration.runTookText`)
 *
 * lease 만료는 「끊김」이 아니다. 에이전트는 돌아올 수 있으므로 「소식이 없어요」
 * 까지만 말한다(ADR-0200 D1).
 *
 * `minutesOnly`: 초 시계가 없는 표면(폰 기록 시트, #4658)용이다. 1분이 안 된 구간은 「40초째」 대신 「방금 들어왔어요」·
 * 「방금 시작」·「마지막 보고 방금」으로 말한다. 시계 없이 그린 초 숫자는 다음에 다시 그릴 때까지 그대로 서서 거짓이 된다.
 * 끝난 run의 길이(`runTookText`)는 변하지 않으므로 이 옵션과 무관하다.
 *
 * `sayAhead`: 곁의 낱말이 앞에 남은 수를 말하지 않는 자리(「아직 못 봤어요」 · 낱말 없는 상태 줄)에서만 여기에 덧붙인다.
 */
export function runPhaseDetail(
  facts: ServerRunFacts,
  nowMs: number,
  formatMessage: MessageService["formatMessage"],
  options: { sayAhead?: boolean; minutesOnly?: boolean } = {}
): string | undefined {
  switch (facts.phase) {
    case "queued": {
      const parts: string[] = [];
      // 초부터 말한다(#3824): 보낸 지 10초 된 요청에 아무 말도 없으면 사람은 요청이
      // 닿았는지부터 의심한다.
      // 1초가 안 됐으면 「1초 미만째」가 아니라 「방금 들어왔어요」다.
      const waited = ongoingSpan(nowMs - facts.queuedAtMs, options.minutesOnly === true);
      parts.push(waited === undefined ? "방금 들어왔어요" : `${waited}째 기다려요`);
      const ahead = options.sayAhead === true ? queuedAhead(facts) ?? 0 : 0;
      if (ahead > 0) parts.push(formatMessage("sidebar.now.queuedAhead", { count: ahead }));
      return parts.join(" · ");
    }
    case "claimed": {
      const since = facts.lastEventAtMs ?? facts.claimedAtMs;
      if (facts.leaseState === "stale") {
        const span = since === undefined ? undefined : elapsedSpan(since, nowMs);
        return span === undefined
          ? "가져간 뒤 소식이 없어요"
          : `가져간 뒤 ${span}째 소식이 없어요`;
      }
      const span =
        facts.claimedAtMs === undefined
          ? undefined
          : elapsedSpan(facts.claimedAtMs, nowMs);
      return span === undefined ? undefined : `${span} 전에 가져감`;
    }
    case "running":
      // 「12분째 · 마지막 보고 1분 전」(#3824). 모르는 시각은 「모름」이다.
      return runWorkingText(facts, nowMs, options.minutesOnly === true);
    case "awaiting_approval":
    case "paused":
      return undefined;
    default: {
      // 「3분 12초 걸림 · 멤버가 취소했어요」. 사유는 닫힌 코드일 때만 붙는다.
      const reason =
        facts.phase === "cancelled" && facts.endReason === "stayed_quiet"
          ? undefined
          : endReasonText(facts.endReason, formatMessage);
      const took = runTookText(facts);
      return reason === undefined ? took : `${took} · ${reason}`;
    }
  }
}

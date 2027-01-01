import type { MessageService } from "../../i18n/types";
import type { AgentRunProgress } from "../../lib/api";
import { approvalWaitingLine, requestBundleState, runBundleSnapshot } from "../timeline/requestBundle";
import { decidesInLine, type ChannelAsk } from "../approvals/channelAsks";
import { mentionTokenAt } from "../routing/mentionSyntax";
import { railWord } from "./activityRail";
import { railStageLabel } from "./workTimeline";
import type { RunException } from "./runException";
import { approvalEndState, endReasonText, isOpenRunPhase, requestWord, runPhaseLabel, serverFactsOf } from "./runPhase";
import { isUncollected, uncollectedWord } from "./runWaiting";
import { runReportDurationText } from "./workReport";

// =============================================================================
// 부른 글 아래 한 장 (#8075, 시안 W2): 맡긴 일 하나가 누가 · 지금 · 정할 것으로 선다. 판정과 낱말만 있고 그림은 표면의 몫이다.
//
// ## 언제 서나
//
// 짧은 답에는 서지 않는다. 서는 신호는 업무가 저절로 생기는 신호(ADR-0222 증보 2026-12-22 K1)와 같다: 시작 보고 **다음의** 단계,
// 걸음이 둘 이상인 계획, 사람에게 물은 것. 오래 걸렸다는 이유만으로는 서지 않는다. 여기에 사람이 움직여야 하는 예외(아직 받지
// 않았어요 · 실패 · 시간 초과)를 더한다 — 예외 줄이 이 장으로 합쳐졌다.
//
// 「시작 보고」는 낱말로 가르지 않는다(에이전트가 첫 단계 이름을 정한다). `stepCount`가 단계 보고의 수다: 바깥 연결은 단계 하나에
// 하나씩 쓰고(서버 `record_stage_in_tx`) 수령 때의 시작 보고가 그 첫째다. 수령(`claimedAtMs`)이 없는 팀 AI 작업은 첫 단계부터 친다.
// =============================================================================

/** 서버 사실만으로 「장이 설 일」인가. run이 이어지거나 끝나도 거짓으로 되돌아가지 않는다. */
export function requestCardEarned(run: AgentRunProgress): boolean {
  if (runBundleSnapshot(run) !== undefined) return true;
  if (run.phase === "awaiting_approval" || run.phase === "paused") return true;
  const plan = planCountsOf(run);
  if (plan !== undefined && plan.total >= 2) return true;
  if ((run.latestStage?.trim() ?? "") === "") return false;
  return run.claimedAtMs === undefined || run.stepCount >= 2;
}

/**
 * 지금 장이 서는가. 예외로 선 장을 계속 세워 두는 일(대기 → 가져감)은 표면이 기억한다. 우리 워커의 줄에서 기다리는 run에는 서지 않는다:
 * 시작하면 그 줄이 목록에서 빠져 장도 함께 사라진다.
 */
export function requestCardStands(run: AgentRunProgress, nowMs: number): boolean {
  if (run.ours !== undefined) return false;
  return (
    requestCardEarned(run) ||
    run.phase === "failed" ||
    run.phase === "timed_out" ||
    isUncollected(serverFactsOf(run), nowMs)
  );
}

export interface PlanCounts {
  done: number;
  total: number;
}

/** 진행 읽기의 계획 수(#8072가 싣는다). 그 칸을 모르는 서버 · 앱에서는 없다. */
export function planCountsOf(run: AgentRunProgress): PlanCounts | undefined {
  const { planDone, planTotal } = run as { planDone?: unknown; planTotal?: unknown };
  return typeof planDone === "number" && typeof planTotal === "number" && planTotal >= 1 && planDone >= 0 && planDone <= planTotal
    ? { done: planDone, total: planTotal }
    : undefined;
}

/** 부른 글의 첫 줄에서 앞머리 멘션을 뺀 것. 남는 글이 없으면 없다. */
export function requestCardTitle(body: string | null | undefined): string | undefined {
  const line = (body ?? "").split("\n").map((part) => part.trim()).find((part) => part !== "");
  if (line === undefined) return undefined;
  let rest = line;
  for (let token = mentionTokenAt(rest, 0); token !== null; token = mentionTokenAt(rest, 0)) {
    // 조사가 붙은 멘션(「@hermes에게」)은 문장의 일부다: 떼면 남은 글이 깨진다.
    if (token.end < rest.length && !/[\s,:]/u.test(rest[token.end]!)) break;
    rest = rest.slice(token.end).replace(/^[\s,:]+/u, "");
  }
  return rest === "" ? undefined : rest;
}

export interface RequestCardAsk {
  approvalId: string;
  question: string;
  mine: boolean;
  /** 이 장에서 바로 승인 · 거부할 수 있다. 거짓이면 카드를 열어서 결정한다. */
  inline: boolean;
  deciderMemberId?: string;
}

/**
 * 이 run이 지금 묻고 있는 것. 입력창 위 줄과 같은 물음(`channelAsks`)이 있으면 그 답을 그대로 읽어 두 자리가 다른 말을 하지 않는다.
 * 원장이 아직 못 따라왔으면 진행의 `bundle`로 읽는다.
 */
export function requestCardAsk(
  run: AgentRunProgress,
  asks: readonly ChannelAsk[],
  viewer: { id: string; kind: "human" | "agent" } | null,
  nowMs: number,
  formatMessage: MessageService["formatMessage"]
): RequestCardAsk | null {
  const bundle = runBundleSnapshot(run);
  if (bundle?.approvalId === undefined) return null;
  if (requestBundleState({ ...bundle, run, nowMs, expiresAtMs: run.approvalExpiresAtMs }) !== "approval") return null;
  const id = bundle.approvalId.toLowerCase();
  const known = asks.find((ask) => ask.approvalId.toLowerCase() === id);
  const mine = known?.mine ?? (viewer?.kind === "human" && bundle.canDecide === true);
  return {
    approvalId: bundle.approvalId,
    question: known?.question ?? bundle.intent ?? formatMessage("timeline.requestBundle.approvalRequest"),
    mine,
    inline: mine && (known?.inline ?? decidesInLine(bundle)),
    ...(known?.deciderMemberId !== undefined ? { deciderMemberId: known.deciderMemberId } : {}),
  };
}

export type RequestCardState =
  | "waiting" | "working" | "ask" | "someoneElse" | "paused"
  | "uncollected" | "wake_failed" | "failed" | "timed_out" | "declined" | "expired" | "stopped" | "cancelled" | "done";

export type RequestCardTone = "neutral" | "warn" | "danger" | "ok";

export interface RequestCardModel {
  state: RequestCardState;
  /** 오른쪽 위 한 낱말. */
  word: string;
  tone: RequestCardTone;
  /** 「지금」 한 줄. 할 말이 없으면 없다(지어내지 않는다). */
  line?: string;
  /** 그 줄이 에이전트가 스스로 알린 말이다: 「에이전트 보고」와 함께 그린다. */
  reported: boolean;
  plan?: PlanCounts;
  /** 「12분」. 1분이 안 됐거나 시작 시각을 모르면 없다. */
  elapsed?: string;
  /** 서버가 아직 열린 run이라고 말한다. */
  open: boolean;
}

const TONE: Readonly<Record<RequestCardState, RequestCardTone>> = {
  waiting: "neutral", working: "neutral", ask: "warn", someoneElse: "neutral", paused: "neutral",
  uncollected: "warn", wake_failed: "warn", failed: "danger", timed_out: "warn", declined: "neutral",
  expired: "warn", stopped: "neutral", cancelled: "neutral", done: "ok",
};

const MINUTE_MS = 60_000;

function stateOf(
  run: AgentRunProgress,
  { ask, exception, settled, nowMs }: Pick<RequestCardContext, "ask" | "exception" | "settled" | "nowMs">
): RequestCardState {
  if (ask !== null) return ask.mine ? "ask" : "someoneElse";
  if (settled === "rejected") return "declined";
  if (exception !== null) return exception.kind;
  const bundle = runBundleSnapshot(run);
  const bundleState = bundle && requestBundleState({ ...bundle, run, nowMs, expiresAtMs: run.approvalExpiresAtMs });
  if (bundleState === "declined" || bundleState === "expired") return bundleState;
  switch (run.phase) {
    case "queued":
      return "waiting";
    case "claimed":
    case "running":
      return "working";
    case "awaiting_approval":
      // 방금 승인해서 물음이 걷혔고 서버가 아직 따라오는 중이면 이어서 일하는 것이다.
      return settled === "approved" ? "working" : "someoneElse";
    case "paused":
      return "paused";
    case "succeeded":
      return "done";
    case "failed":
      return approvalEndState(run.endReason) ?? "failed";
    case "timed_out":
      return approvalEndState(run.endReason) ?? "timed_out";
    case "cancelled":
      return approvalEndState(run.endReason) ?? (run.endReason === "human_cancelled" ? "stopped" : "cancelled");
  }
}

function wordOf(state: RequestCardState, run: AgentRunProgress, formatMessage: MessageService["formatMessage"]): string {
  switch (state) {
    case "waiting":
    case "wake_failed":
      return railWord("received", formatMessage);
    case "working":
      return formatMessage("timeline.workLog.inProgress");
    case "ask":
      return formatMessage("timeline.ask.needsReply");
    case "someoneElse":
      return formatMessage("sidebar.now.stepWaiting");
    case "uncollected":
      return uncollectedWord(formatMessage);
    case "declined":
    case "expired":
      return requestWord(state, formatMessage);
    case "stopped":
      return formatMessage("timeline.requestCard.stopped");
    case "paused":
    case "failed":
    case "timed_out":
    case "cancelled":
    case "done":
      return runPhaseLabel(serverFactsOf(run), formatMessage);
  }
}

export interface RequestCardContext {
  nowMs: number;
  formatMessage: MessageService["formatMessage"];
  ask: RequestCardAsk | null;
  exception: RunException | null;
  /** 이 화면에서 방금 한 결정(서버의 진행이 따라오기 전). */
  settled?: "approved" | "rejected";
}

export function requestCardModel(run: AgentRunProgress, context: RequestCardContext): RequestCardModel {
  const { ask, exception, formatMessage, nowMs } = context;
  const state = stateOf(run, context);
  const open = isOpenRunPhase(run.phase);
  const stage = railStageLabel(run.latestStage?.trim() ?? "", formatMessage, !open);
  const plan = planCountsOf(run);
  let line: string | undefined;
  let reported = false;
  if (ask !== null) line = ask.question;
  else if (exception !== null) line = exception.reason;
  else if (stage !== "") {
    // 끝난 일의 마지막 단계는 「지금」이 아니다.
    line = open ? stage : formatMessage("timeline.requestCard.lastStage", { stage });
    reported = true;
  } else if (state === "failed" || state === "timed_out" || state === "expired") line = endReasonText(run.endReason, formatMessage);
  const spentMs = run.startedAtMs === undefined ? 0 : (open ? nowMs : (run.finishedAtMs ?? run.startedAtMs)) - run.startedAtMs;
  return {
    state,
    word: wordOf(state, run, formatMessage),
    tone: TONE[state],
    ...(line !== undefined ? { line } : {}),
    reported,
    ...(plan !== undefined ? { plan } : {}),
    ...(spentMs >= MINUTE_MS ? { elapsed: runReportDurationText(spentMs, formatMessage) } : {}),
    open,
  };
}

/** 경과 글자가 다음에 바뀌는 시각. 열린 일에만 있다. */
export function nextElapsedAtMs(run: AgentRunProgress, nowMs: number): number | null {
  if (!isOpenRunPhase(run.phase) || run.startedAtMs === undefined) return null;
  const spent = Math.max(0, nowMs - run.startedAtMs);
  return run.startedAtMs + (Math.floor(spent / MINUTE_MS) + 1) * MINUTE_MS;
}

/** 남이 결정할 물음의 한 줄: 누구를 기다리는지만 말한다. */
export function requestCardWaitingLine(formatMessage: MessageService["formatMessage"], ask: RequestCardAsk, nameFor: (memberId: string) => string | undefined): string | null {
  if (ask.deciderMemberId === undefined) return approvalWaitingLine(formatMessage);
  const name = nameFor(ask.deciderMemberId);
  // 결정할 사람이 관리자가 아닌데 이름도 못 풀면 「관리자」를 세우지 않는다.
  return name === undefined ? null : approvalWaitingLine(formatMessage, name);
}

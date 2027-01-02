import { runAsleep } from "./asleep";
import type { MessageService } from "../../i18n/types";
import { runBundleSnapshot, requestBundleState, REQUEST_BUNDLE_CHIP_KIND, type RequestBundleSnapshot } from "../timeline/requestBundle";
import type { AgentRunProgress } from "../../lib/api";
import { RAIL_WORD, railWord } from "./activityRail";
import { UNCLAIMED_END_REASONS } from "./runException";
import { approvalEndState, isOpenRunPhase, REQUEST_WORD, requestWord, runPhaseLabel, serverFactsOf, turnsAheadWord } from "./runPhase";
import { agentLabel, turnHubSentence, type AgentNameLookup } from "./turnCopy";

// =============================================================================
// 트리거 메시지의 상태 칩 (#4619, #4577 권장 B).
//
// 에이전트를 부른 사람의 메시지 머리 줄(시각 옆)에 **크기가 고정된** 칩 하나가 선다:
//
//   가져감 → 작업 중         시간 초과 ◷      실패 ✕      승인 대기
//
// **아직 아무도 받지 않은 일은 칩이 없다**(#8092, owner 2027-01-02): 내 글 옆에는 여느 대화처럼 시간만 선다. 부르는 중인 것은 위쪽 이름 알약이
// 말하고, 화면을 못 보는 사람에게는 글의 낭독 문장이 말한다(`callingSentence`). 아무도 받지 않은 채 끝난 일(`UNCLAIMED_END_REASONS`)도 칩이 없다:
// 끝났다는 글과 예외 줄이 이미 말한다.
//
// **성공으로 끝난 일은 칩이 없다**(#5382, owner 11-05 결정: 답함 태그는 필요 없다): 모든 run이 성공이면
// `triggerChip`은 null이다. 채널의 답은 트리거 아래 「답글 N개」 줄이, DM의 답은 바로 아래 메시지가 말해서 「답함 ✓」은 같은
// 말을 겹쳐 했다. 요청 묶음의 「끝」은 같은 종류의 성공이라 함께 뺐다. 사람이 봐야 할 상태(작업 중·승인 대기·실패 등)는
// 그대로 남는다.
//
// 칩은 문장 행(「받았어요 → 깨우는 신호 보냄 → 가져감 → …」)의 자리를 대신한다. 한 낱말이라
// 행 높이가 변하지 않고, 상태가 바뀌어도 칩의 크기는 그대로다(크기는 표면의 몫, 낱말은 이 모델의
// 몫). 칩이 서고 지는 것도 행의 높이를 건드리지 않는다. 이 칩의 글자에도 **초 단위 숫자가 없다**: 경과는 말하지 않는다.
//
// 낱말은 레일(`activityRail`)과 같은 것이다. 레일은 채널 단위로 「지금 누가 일하나」를, 칩은
// 메시지 단위로 「내가 부른 일이 어디까지 갔나」를 말하고, 두 자리가 같은 상태를 다른 낱말로
// 부르지 않는다. 칩이 더 갖는 낱말은 끝난 뒤의 실패·시간 초과뿐이다(「시간 초과」·「신호 소실」은 같은 행의 예외 줄이 쓰는
// `runPhaseLabel`의 낱말 그대로다).
//
// **서버가 일을 끝내지 못한 것(시간 초과·신호 소실)은 오류가 아니다**(ADR-0132: 부재를 오류로 올리지 않는다). 가져간 뒤
// 서버가 `timed_out`으로 끝낸 run은 경고 톤과 시계 표지로 말하고 위험 톤·가위표는 서버가 `failed`로 끝낸 것에만 쓴다. 신호 소실은
// 일을 끝내 놓고 소식만 끊긴 경우일 수 있어 「실패」는 거짓일 수 있고, 같은 행의 줄이 이미 구체 낱말로 말하므로 칩도 같은 말을 한다
// (교차 시험이 둘의 낱말을 함께 붙든다).
//
// 한 메시지가 여러 에이전트를 불렀으면 **가장 사람에게 급한 상태 하나**가 칩이 된다
// (실패 > 만료 > 거부 > 시간 초과 > 승인 대기 > 작업 중 > 가져감). 성공한 run은 칩에 세지 않으므로
// 하나라도 다른 상태가 있으면 그 상태의 칩이고, 전부 성공이면 칩이 없다. 취소는 사람이 직접 한 일이라 알릴 새 소식이
// 아니므로 성공처럼 칩에 세지 않는다.
// =============================================================================

export const TRIGGER_CHIP_KINDS = [
  "claimed", "working", "approval",
  "timed_out", "failed", "declined", "expired",
] as const;
export type TriggerChipKind = (typeof TRIGGER_CHIP_KINDS)[number];

/**
 * 칩 글자 곁의 표지. 모양이 뜻을 말한다(색에만 기대지 않는다): 점(작업 중)·시계(시간 초과·신호
 * 소실)·가위표(실패). 주의와 오류는 색만 다르지 않고 저마다 자기 모양을 갖는다.
 */
export type TriggerChipMark = "none" | "dot" | "clock" | "cross" | "ban";

/** 칩 그릇의 톤. 표면이 토큰 클래스에 매긴다. */
export type TriggerChipTone = "muted" | "working" | "warn" | "danger";

export const CHIP_WORD_FAILED = REQUEST_WORD.failed;
/** 가져간 뒤 서버가 시간 초과로 끝냈다. 예외 줄의 머리말과 **같은 함수의 같은 낱말**이다. */
export const CHIP_WORD_TIMED_OUT = "시간 초과";
/** 가져간 에이전트의 소식이 오래 끊겨 서버가 끝냈다(`lease_abandoned`). */
export const CHIP_WORD_SIGNAL_LOST = "신호 소실";

/** 급한 순서(클수록 앞). 성공은 칩이 없으므로 순서에 없다. */
const PRIORITY: Readonly<Record<TriggerChipKind, number>> = {
  failed: 9,
  expired: 8,
  declined: 7,
  timed_out: 6,
  approval: 4,
  working: 3,
  claimed: 2,
};

const MARK: Readonly<Record<TriggerChipKind, TriggerChipMark>> = {
  claimed: "none",
  working: "dot",
  approval: "none",
  timed_out: "clock",
  failed: "cross",
  expired: "clock",
  declined: "ban",
};

/**
 * 칩이 입을 수 있는 (낱말, 표지) 조합 전부. 표면이 칩의 폭을 **가장 넓은 낱말에 맞춰 고정**할 때
 * 쓴다(낱말이 바뀌어도 칩의 크기가 변하지 않게). 승인 대기는 일시 정지 낱말도 입는다.
 */
export function triggerChipFaces(
  formatMessage: MessageService["formatMessage"],
  /** 승인을 기다리는 칩의 낱말을 표면이 바꿨으면 그 낱말들(`approvalWordFor`). */
  approvalWords: readonly string[] = [railWord("approval", formatMessage)]
): readonly { word: string; mark: TriggerChipMark }[] {
  return [
    { word: railWord("claimed", formatMessage), mark: MARK.claimed },
    { word: railWord("working", formatMessage), mark: MARK.working },
    ...approvalWords.map((word) => ({ word, mark: MARK.approval })),
    { word: railWord("paused", formatMessage), mark: MARK.approval },
    { word: requestWord("expired", formatMessage), mark: MARK.expired },
    { word: requestWord("declined", formatMessage), mark: MARK.declined },
    { word: formatMessage("timeline.runPhase.timedOut"), mark: MARK.timed_out },
    { word: formatMessage("timeline.runPhase.signalLost"), mark: MARK.timed_out },
    { word: requestWord("failed", formatMessage), mark: MARK.failed },
  ];
}

export const TRIGGER_CHIP_FACES: readonly { word: string; mark: TriggerChipMark }[] = [
  { word: RAIL_WORD.claimed, mark: MARK.claimed },
  { word: RAIL_WORD.working, mark: MARK.working },
  { word: RAIL_WORD.approval, mark: MARK.approval },
  { word: RAIL_WORD.paused, mark: MARK.approval },
  { word: REQUEST_WORD.expired, mark: MARK.expired },
  { word: REQUEST_WORD.declined, mark: MARK.declined },
  { word: CHIP_WORD_TIMED_OUT, mark: MARK.timed_out },
  { word: CHIP_WORD_SIGNAL_LOST, mark: MARK.timed_out },
  { word: CHIP_WORD_FAILED, mark: MARK.failed },
];

const TONE: Readonly<Record<TriggerChipKind, TriggerChipTone>> = {
  claimed: "muted",
  working: "working",
  approval: "warn",
  timed_out: "warn",
  failed: "danger",
  expired: "warn",
  declined: "muted",
};

/** 메시지 한 건: 이동에는 id와 seq가 함께 필요하다. 묶음 카드로 가는 닻(`bundleTarget`)이 쓴다. */
export interface AnswerRef {
  id: string;
  seq: number;
}

export interface TriggerChip {
  kind: TriggerChipKind;
  /** 칩의 한 낱말. */
  word: string;
  mark: TriggerChipMark;
  tone: TriggerChipTone;
  /** 보조기술 문장. 숫자가 없다. */
  label: string;
  /** 묶음 카드로 가는 닻. */
  bundleTarget?: AnswerRef;
  /** 칩이 말하는 run들. */
  runIds: readonly string[];
}

export interface TriggerChipContext {
  /** 서버 읽기 확장이 아직 없는 표면도 카드의 공개 묶음을 건넬 수 있어요. */
  bundleFor?: (run: AgentRunProgress) => RequestBundleSnapshot | undefined;
  bundleTargetFor?: (run: AgentRunProgress) => AnswerRef | undefined;
  /** 승인을 기다리는 run의 낱말을 표면이 정한다(웹 #8075). 생략하면 공용 낱말이다(폰). */
  approvalWordFor?: (run: AgentRunProgress) => string;
  formatMessage: MessageService["formatMessage"];
}

function bundleOf(run: AgentRunProgress, context: TriggerChipContext): RequestBundleSnapshot | undefined {
  return context.bundleFor?.(run) ?? runBundleSnapshot(run);
}

/** 이 run이 말하는 칩 상태. null이면 칩에 세지 않는다(아직 아무도 받지 않음·성공으로 끝남·사람이 직접 취소). */
function kindOf(
  run: AgentRunProgress,
  nowMs: number,
  context: TriggerChipContext
): TriggerChipKind | null {
  const bundle = bundleOf(run, context);
  if (bundle !== undefined) {
    const state = requestBundleState({ ...bundle, run, nowMs });
    // 전달·생존은 묶음 상태로 승격하지 않아요. 승인 종결만 그 낱말을 대체해요.
    if (!(run.phase === "timed_out" && !["declined", "expired", "cancelled"].includes(state)) &&
        !(["queued", "claimed"].includes(run.phase) && state === "thinking")) {
      return REQUEST_BUNDLE_CHIP_KIND[state];
    }
  }
  const approvalEnd = !isOpenRunPhase(run.phase) ? approvalEndState(run.endReason) : null;
  if (approvalEnd !== null) return approvalEnd;
  switch (run.phase) {
    case "queued":
      return null;
    case "claimed":
      return "claimed";
    case "running":
      return "working";
    case "awaiting_approval":
    case "paused":
      return "approval";
    case "succeeded":
      // 성공으로 끝난 일은 칩이 없다(#5382): 답은 「답글 N개」 줄이나 바로 아래 메시지가 말한다.
      return null;
    case "failed":
      return "failed";
    case "timed_out":
      // 아무도 가져가지 않아 끝난 것은 칩이 없고, 가져간 뒤의 것은 시간 초과·신호 소실이다.
      return run.endReason !== undefined && UNCLAIMED_END_REASONS.has(run.endReason) ? null : "timed_out";
    case "cancelled":
      return null;
  }
}

function wordOf(kind: TriggerChipKind, run: AgentRunProgress, context: TriggerChipContext): string {
  const { formatMessage } = context;
  switch (kind) {
    case "claimed":
      return railWord("claimed", formatMessage);
    case "working":
      return railWord("working", formatMessage);
    // 승인 대기와 일시 정지는 서버의 phase가 낱말을 정한다(`runPhaseLabel`).
    case "approval":
      if (context.approvalWordFor !== undefined && run.phase !== "paused") return context.approvalWordFor(run);
      return bundleOf(run, context) !== undefined
        ? requestWord("approval", formatMessage)
        : runPhaseLabel(serverFactsOf(run), formatMessage);
    case "declined":
      return requestWord("declined", formatMessage);
    case "expired":
      return requestWord("expired", formatMessage);
    case "timed_out":
      // 줄의 머리말(`runException`)과 같은 함수: 소식이 끊겨 끝난 것만 「신호 소실」이다.
      return runPhaseLabel(serverFactsOf(run), formatMessage);
    case "failed":
      return requestWord("failed", formatMessage);
  }
}

/** 이 run들의 에이전트. 하나면 그 이름, 여럿이면 「이름 외 N명」이다. */
function whoOf(
  group: readonly AgentRunProgress[],
  nameFor: AgentNameLookup,
  formatMessage: MessageService["formatMessage"]
): string {
  const names: string[] = [];
  for (const run of group) {
    const label = agentLabel(nameFor(run.agentMemberId));
    if (!names.includes(label)) names.push(label);
  }
  return names.length > 1
    ? formatMessage("timeline.triggerChip.whoOthers", { name: names[0]!, count: names.length - 1 })
    : (names[0] ?? "");
}

/**
 * 아직 아무도 받지 않은 부름의 낭독 문장(#8092). 화면에는 칩이 서지 않으므로 글의 낭독 문장에 붙인다. 열린 부름이 없으면 undefined다.
 * `runs`는 그 글이 일으킨 run이다.
 */
export function callingSentence(
  runs: readonly AgentRunProgress[],
  nameFor: AgentNameLookup,
  formatMessage: MessageService["formatMessage"]
): string | undefined {
  const calling = runs.filter((run) => run.phase === "queued" && !runAsleep(run));
  return calling.length === 0
    ? undefined
    : `${whoOf(calling, nameFor, formatMessage)}: ${turnsAheadWord(serverFactsOf(calling[0]!), formatMessage) ?? railWord("received", formatMessage)}`;
}

/** 칩 하나의 보조기술 문장. */
function labelOf(
  kind: TriggerChipKind,
  group: readonly AgentRunProgress[],
  nameFor: AgentNameLookup,
  formatMessage: MessageService["formatMessage"]
): string {
  const who = whoOf(group, nameFor, formatMessage);
  const facts = serverFactsOf(group[0]!);
  switch (kind) {
    case "claimed":
      return turnHubSentence(who, "queued", { ...facts, phase: "claimed" }, formatMessage);
    case "working":
      return turnHubSentence(who, "working", facts, formatMessage);
    case "approval":
      return turnHubSentence(who, "awaiting_approval", facts, formatMessage);
    case "declined":
      return formatMessage("timeline.triggerChip.labelDeclined", { who });
    case "expired":
      return formatMessage("timeline.triggerChip.labelExpired", { who });
    case "timed_out":
      return formatMessage("timeline.triggerChip.labelTimedOut", {
        who,
        status: runPhaseLabel(facts, formatMessage),
      });
    case "failed":
      return formatMessage("timeline.triggerChip.labelFailed", { who });
  }
}

/**
 * 한 메시지가 일으킨 run들 → 칩 하나. 칩에 올릴 run이 없으면(run이 없거나 전부 성공·취소) null이다.
 * 성공한 run은 칩에 세지 않는다: 다른 상태의 run이 하나라도 있으면 그 상태가 칩이 된다(#5382).
 * `runs`는 먼저 생긴 것이 앞이다(`runsByTriggerMessage`).
 */
export function triggerChip(
  runs: readonly AgentRunProgress[],
  nameFor: AgentNameLookup,
  nowMs: number,
  context: TriggerChipContext
): TriggerChip | null {
  const classified: { run: AgentRunProgress; kind: TriggerChipKind }[] = [];
  for (const run of runs) {
    const kind = kindOf(run, nowMs, context);
    if (kind !== null) classified.push({ run, kind });
  }
  if (classified.length === 0) return null;
  let top = classified[0]!.kind;
  for (const entry of classified) {
    if (PRIORITY[entry.kind] > PRIORITY[top]) top = entry.kind;
  }
  const group = classified.filter((entry) => entry.kind === top).map((e) => e.run);
  const bundleTarget = bundleOf(group[0]!, context) !== undefined ? context.bundleTargetFor?.(group[0]!) : undefined;
  return {
    kind: top,
    word: wordOf(top, group[0]!, context),
    mark: MARK[top],
    tone: TONE[top],
    label: labelOf(top, group, nameFor, context.formatMessage),
    ...(bundleTarget !== undefined ? { bundleTarget } : {}),
    runIds: group.map((run) => run.id),
  };
}

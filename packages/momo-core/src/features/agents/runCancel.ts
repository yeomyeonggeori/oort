import type { MessageService } from "../../i18n/types";
import { ApiError, type AgentRunCancelResult } from "../../lib/api";
import { NetworkError, networkErrorMessage } from "../../lib/http";
import type { ServerRunFacts } from "./workingSignal";

// =============================================================================
// 「멈춰라」 — what a human's stop actually does, and what it does not (goal
// RN-C1, ADR-0132 D1, server route landed by SRV-C2 / #989).
//
// Pure. `lib/api.ts` owns the request; this file owns every sentence and every
// reading of an answer, so the phone and any later client cannot disagree about
// what a 409 means.
//
// ## Why the confirm is ONE step and not the approval's ceremony
//
// An approval is irreversible in the direction that matters: saying yes lets an
// agent do a thing to the world, and no second tap un-does it. A cancel is
// irreversible too — the run ends where it stands and its partial work is not
// resumed — but it is the *recoverable* kind: the thing you lost is a request
// you can make again. So it gets exactly one confirm step, and the sentence has
// to carry that difference rather than borrowing the approval's weight. A
// warning that sounds heavier than the act teaches people to ignore warnings.
//
// The one thing the sentence must NOT do is imply everything stops. It does not:
// linked work sessions keep running, and the response says so in two fields.
// =============================================================================

/**
 * The confirm sentence: the question in the button's own words (#8126), then two
 * facts. Both facts are load-bearing and neither may be dropped: the first is the
 * loss (this run ends here, its partial work is not resumed), the second is the
 * reason this is not an approval-sized decision.
 */
export const CANCEL_CONFIRM_SENTENCE =
  "이 작업을 그만할까요? 하던 일은 여기서 끝나요. 같은 일은 다시 시킬 수 있어요.";

/**
 * The confirm sentence, plus what it does NOT reach when the agent has more than
 * one run open in this channel (2R M3).
 *
 * `mergeAgentWorkingSignals` folds concurrent runs into one line and keeps the
 * EARLIEST run's id, which is the id this button carries. So with two runs open
 * the stop lands on one of them and the 작업 중 badge stays lit afterwards. The
 * first cut said nothing about that, and a stop whose visible effect is nothing
 * reads as a broken button — the reader's next move is to press it again, on a
 * run that is already cancelled.
 *
 * Naming the number is the whole fix. It is not a warning and it does not ask
 * for a second decision: it is the sentence that makes the badge's survival
 * legible in advance, so the person can decide whether one is what they meant.
 */
export function cancelConfirmSentence(runCount: number | undefined): string {
  if (runCount === undefined || runCount <= 1) return CANCEL_CONFIRM_SENTENCE;
  return `${CANCEL_CONFIRM_SENTENCE} 이 에이전트는 이 대화에서 실행 ${runCount}개를 하고 있고, 그중 가장 먼저 시작한 하나만 멈춰요.`;
}

/**
 * 첫 탭(묻는 단추)과 두 번째 탭(보내는 단추)의 낱말. 작업 세션 · 「내 업무」 · 요청 카드의 단추도 같은 말이다(#8126 26번).
 */
export const CANCEL_ACTION_LABEL = "그만하기";

/** While the request is out. */
export const CANCEL_BUSY_LABEL = "멈추는 중";

/**
 * What happened, in one shape.
 *
 * `alreadyOver` is deliberately NOT an error arm. A 409 means the run reached a
 * terminal state on its own between the moment the badge was drawn and the
 * moment the person tapped — the thing they wanted (this run is not running) is
 * TRUE. Drawing that in red with a retry tells them to fight a race they already
 * won, and the retry can only ever answer 409 again.
 */
export type CancelOutcome =
  | { kind: "cancelled"; sentence: string }
  | { kind: "alreadyOver"; sentence: string }
  | { kind: "error"; sentence: string };

/**
 * The receipt. It names WHO, states what stopped, and states what did not.
 *
 * The name is not decoration (2R M2). This sentence lands under a list that can
 * hold three agents' turns at once, so an unattributed 「멈췄어요」 sits
 * directly beneath whichever line happens to be there and reads as a statement
 * about that one. The reader would be told that the agent still working has
 * stopped.
 *
 * `workSessionsTerminated` is `false` on this server and the linked ids are
 * listed precisely so a client can say the second half out loud. A receipt that
 * said only 「멈췄어요」 while a terminal kept running would be the same shape
 * of lie as a pause notice that claimed to kill a running job — which is the
 * sentence this very goal is here to correct.
 */
export function cancelReceipt(
  result: AgentRunCancelResult,
  agentName: string
): string {
  // 「의」는 받침에 따라 갈리지 않는 유일한 조사라 표를 거치지 않는다 —
  // `attachParticle`에 없는 것이 누락이 아니라, 고를 것이 없기 때문이다.
  const subject = `${agentName}의`;
  const linked = result.linkedWorkSessionIds.length;
  if (result.workSessionsTerminated) {
    return `${subject} 실행을 멈췄어요. 연결된 작업 세션도 함께 끝났어요.`;
  }
  if (linked === 0) return `${subject} 실행을 멈췄어요.`;
  return `${subject} 실행을 멈췄어요. 이 실행에 연결된 작업 세션 ${linked}개는 계속 돌아요. 세션은 데스크탑에서 멈출 수 있어요.`;
}

/** 200 → the receipt, as an outcome. */
export function cancelSucceeded(
  result: AgentRunCancelResult,
  agentName: string,
  wording: CancelWording = STOP_WORDING
): CancelOutcome {
  return { kind: "cancelled", sentence: wording.receipt(result, agentName) };
}

/**
 * Which terminal state a 409 is reporting, if it said.
 *
 * The server does not answer a bare conflict — it answers `agent run is already
 * {status}` with the db label, and its own comment says why in as many words:
 * *"already succeeded" is not "stopped"*, and answering as if it were would tell
 * a person their stop worked when what really happened is that the agent
 * finished first (`routes/agent_runs.rs` cancel, :298-300 / :380-385).
 *
 * `cancelled` is deliberately absent from this table. A run already cancelled
 * never reaches a 409 at all — that is the idempotent 200 path, which answers
 * with the same body and writes nothing.
 *
 * Matching on the message is a soft read, so it fails soft: an unrecognised or
 * reworded message falls through to the plain sentence rather than to a guess.
 * The fact worth having is WHICH ending, and the fact we must never invent is
 * the same one.
 */
const TERMINAL_ENDINGS: ReadonlyArray<[string, string]> = [
  ["succeeded", "에이전트가 먼저 마쳤어요."],
  ["timed_out", "시간이 초과돼 끝나 있었어요."],
  ["failed", "실패로 끝나 있었어요."],
];

export function alreadyOverSentence(message: string): string {
  const lowered = message.toLowerCase();
  for (const [label, ending] of TERMINAL_ENDINGS) {
    if (lowered.includes(label)) return `이 실행은 이미 끝났어요. ${ending}`;
  }
  return "이 실행은 이미 끝났어요.";
}

/**
 * Why the stop did not land, as a sentence the reader can act on.
 *
 * Same grammar as `pauseFailureCopy` one file over — name the act that failed,
 * then the one thing about this server that explains it — and the same rule: no
 * status code reaches the screen.
 *
 * The two arms worth reading twice:
 *
 *   409  The run is already terminal in some state other than cancelled. That is
 *        not a failure of anything; it is the answer — and WHICH terminal state
 *        it is matters, so the sentence names it (`alreadyOverSentence`).
 *   404  Two different servers answer 404 here and this client cannot tell them
 *        apart from the status alone: one has the route and does not have that
 *        run, the other does not have the route at all. So the sentence states
 *        BOTH readings instead of picking the one that sounds better, which is
 *        the same rule `unreadableAnswerOutcome` follows for approvals.
 */
export function cancelFailureOutcome(
  formatMessage: MessageService["formatMessage"],
  error: unknown
): CancelOutcome {
  return cancelFailureOutcomeWith(formatMessage, error, STOP_FAILURE_WORDS);
}

/**
 * 실패 문장의 낱말. 문장의 짜임(어느 상태 코드가 어느 문장인가)은 「그만하기」와 「취소」가 같고
 * 동작·대상의 낱말만 다르다(#4285): 「취소」 버튼 뒤에 「멈추지 못했어요」가 서면 사람은 방금
 * 누른 것과 다른 일이 실패했다고 읽는다. 409(`alreadyOver`)는 실패가 아니라 답이라 두 한 벌이
 * 같은 말을 한다.
 */
export interface CancelFailureWords {
  forbidden: string;
  gone: string;
  tooMany: string;
  server: string;
  /** 보내지 못했다. 아무것도 나가지 않았으므로 그 사실을 대상의 낱말로 말한다. */
  network: (message: string) => string;
  other: string;
}

/** 「그만하기」의 실패 문장 여섯 개. 요청 카드와 폰의 작업 세션도 「멈추지 못했어요」라고 말한다. */
const STOP_FAILURE_WORDS: CancelFailureWords = {
  forbidden: "멈추지 못했어요. 이 실행이 있는 채널의 멤버만 멈출 수 있어요.",
  gone: "멈추지 못했어요. 그 실행이 이미 없어졌거나, 이 서버가 멈추는 요청을 아직 받지 않아요.",
  tooMany: "멈추지 못했어요. 요청이 너무 잦아요. 잠시 뒤에 다시 해 주세요.",
  server: "멈추지 못했어요. 서버가 오류로 답했어요.",
  network: (message) => `멈추지 못했어요. ${message} 실행은 그대로예요.`,
  other: "멈추지 못했어요. 잠시 뒤에 다시 해 주세요.",
};

/**
 * 읽는 규칙은 하나이고 낱말만 받는다. 상태 코드를 화면에 올리지 않고, 409는 오류가 아닌 답으로
 * 읽는다(`cancelFailureOutcome`의 주석).
 */
export function cancelFailureOutcomeWith(
  formatMessage: MessageService["formatMessage"],
  error: unknown,
  words: CancelFailureWords
): CancelOutcome {
  if (error instanceof ApiError) {
    if (error.status === 409) {
      return {
        kind: "alreadyOver",
        sentence: alreadyOverSentence(error.message),
      };
    }
    if (error.status === 401 || error.status === 403) {
      return { kind: "error", sentence: words.forbidden };
    }
    if (error.status === 404 || error.status === 405) {
      return { kind: "error", sentence: words.gone };
    }
    if (error.status === 429) {
      return { kind: "error", sentence: words.tooMany };
    }
    if (error.status >= 500) {
      return { kind: "error", sentence: words.server };
    }
  }
  if (error instanceof NetworkError) {
    // The run is untouched — nothing was sent, so nothing half-happened. Saying
    // so is what stops someone from assuming it stopped anyway.
    return { kind: "error", sentence: words.network(networkErrorMessage(formatMessage, error)) };
  }
  return { kind: "error", sentence: words.other };
}

// ---- 아직 아무도 가져가지 않은 요청의 말 (#4285) ------------------------------
//
// 같은 호출(`POST …/agent-runs/{run}/cancel`)이고 같은 규칙(채널의 사람 멤버만, 한 겹의
// 확인, 409는 오류가 아니라 답)이다. 달라지는 것은 **낱말뿐**이다. 아직 시작하지 않은 일에
// 「그만하기」는 하던 것을 그만둔다는 말이라 거짓이다: 이 요청은 에이전트가 받은 적이 없고
// 취소하면 그냥 끝난다. 그래서 `queued`(아무도 가져가지 않음)인 run은 「취소」로 말한다.
// 가져간(`claimed`) 뒤부터는 에이전트가 일을 잡았으므로 「그만하기」다.
//
// 두 낱말을 컨트롤마다 고르게 하면 같은 run이 홈 카드에서는 「취소」, 대화 아래에서는
// 「그만하기」가 된다. 그래서 고르는 규칙(`cancelWordingFor`)과 문장을 한 벌로 묶어 둔다.

/** 컨트롤이 쓰는 낱말·문장 한 벌. `STOP_WORDING`이 「그만하기」다. */
export interface CancelWording {
  /** 첫 탭(묻는 단추). */
  action: string;
  /** 두 번째 탭(보내는 단추). */
  commit: string;
  /** 보내는 동안. */
  busy: string;
  /** 보조기술이 첫 탭에서 읽는 이름. 이 탭은 보내지 않고 묻는다는 것을 이름이 말한다. */
  armName: string;
  /** 첫 탭의 보조기술 힌트. 라벨이 행동을 약속하지 않고 힌트가 「물어요」를 말한다. */
  armHint: string;
  /** 「그대로 두기」의 보조기술 이름. */
  dismissName: string;
  /** 확인을 접는 단추의 보이는 낱말. 없으면 「그대로 두기」. */
  keep?: string;
  /** 첫 탭이 확인 줄로 바뀐 것을 화면을 보지 않는 사람에게 알리는 한 문장. */
  announce: (consequence: string) => string;
  /** 확인 문장. 한 줄에 합쳐진 동시 실행이 둘 이상이면 그 사실을 미리 말한다. */
  consequence: (runCount: number | undefined) => string;
  /** 200 뒤의 영수증. */
  receipt: (result: AgentRunCancelResult, agentName: string) => string;
  /**
   * 실패·거절을 읽은 문장. 상태 코드와 문장의 짜임은 같고 동작·대상의 낱말만 한 벌을 따른다 —
   * 「취소」 버튼 뒤에 「멈추지 못했어요」가 서지 않는다. 409는 실패가 아니라 답이라 같다.
   */
  failure: (formatMessage: MessageService["formatMessage"], error: unknown) => CancelOutcome;
  /** 컨트롤이 선 영역의 이름(웹의 랜드마크). 버튼이 말하는 동작과 같은 낱말이다. */
  regionName: string;
}

/** 「그만하기」. 돌고 있는(가져간) 실행에 쓴다. */
export const STOP_WORDING: CancelWording = {
  action: CANCEL_ACTION_LABEL,
  commit: CANCEL_ACTION_LABEL,
  busy: CANCEL_BUSY_LABEL,
  armName: `${CANCEL_ACTION_LABEL}, 확인 필요`,
  armHint: "누르면 그만할지 물어요.",
  dismissName: "그만하지 않기",
  // 확인 문장이 이미 묻는 말로 시작한다.
  announce: (consequence) => consequence,
  consequence: cancelConfirmSentence,
  receipt: cancelReceipt,
  failure: cancelFailureOutcome,
  regionName: "작업 그만하기",
};

/** 아직 아무도 가져가지 않은 요청의 확인 문장. */
export const CANCEL_UNTAKEN_CONFIRM_SENTENCE =
  "취소하면 이 요청은 여기서 끝나요. 같은 일은 다시 시킬 수 있어요.";

/**
 * 확인 문장에 합쳐진 동시 요청의 수를 덧붙인다. 합쳐진 줄이 「대기」인 것은 모두 대기일 때뿐이고
 * (`mergeAgentWorkingSignals`: 일하는 run이 하나라도 있으면 줄이 일하는 쪽으로 합쳐진다), 그때
 * 줄이 쥔 run은 줄의 맨 앞(`queuePosition`이 가장 작은 것)이다.
 */
export function cancelUntakenConfirmSentence(runCount: number | undefined): string {
  if (runCount === undefined || runCount <= 1) return CANCEL_UNTAKEN_CONFIRM_SENTENCE;
  return `${CANCEL_UNTAKEN_CONFIRM_SENTENCE} 이 에이전트는 이 대화에서 요청 ${runCount}개가 기다리고 있고, 그중 맨 앞의 하나만 취소해요.`;
}

/**
 * 영수증. 가져간 적 없는 run에는 이어진 작업 세션이 없으므로 요청을 취소했다고만 말한다. 그래도
 * 세션이 이어져 있다면(서버가 그렇게 답했다면) 「그만하기」의 영수증이 그 사실을 말한다 — 답이 말한 것을
 * 줄이지 않는다.
 */
export function cancelUntakenReceipt(
  result: AgentRunCancelResult,
  agentName: string
): string {
  if (result.workSessionsTerminated || result.linkedWorkSessionIds.length > 0) {
    return cancelReceipt(result, agentName);
  }
  return `${agentName}의 요청을 취소했어요.`;
}

/**
 * 아직 아무도 가져가지 않은 요청의 실패 문장. 대상은 「실행」이 아니라 「요청」이고(영수증과 같은
 * 낱말), 「요청이 너무 잦아요」는 이 자리에서 사람이 보낸 요청과 헷갈려 「전송」으로 말한다.
 */
export const UNTAKEN_FAILURE_WORDS: CancelFailureWords = {
  forbidden: "취소하지 못했어요. 이 요청이 있는 채널의 멤버만 취소할 수 있어요.",
  gone: "취소하지 못했어요. 그 요청이 이미 없어졌거나, 이 서버가 요청 취소를 아직 받지 않아요.",
  tooMany: "취소하지 못했어요. 전송이 너무 잦아요. 잠시 뒤에 다시 해 주세요.",
  server: "취소하지 못했어요. 서버가 오류로 답했어요.",
  network: (message) => `취소하지 못했어요. ${message} 요청은 그대로예요.`,
  other: "취소하지 못했어요. 잠시 뒤에 다시 해 주세요.",
};

/** 아직 아무도 가져가지 않은 요청의 「취소」. */
export const UNTAKEN_WORDING: CancelWording = {
  action: "취소",
  commit: "취소 확정",
  busy: "취소 중",
  armName: "요청 취소, 확인 필요",
  armHint: "누르면 취소할지 물어요.",
  dismissName: "취소하지 않기",
  announce: (consequence) => `${consequence} 취소할지 물어요.`,
  consequence: cancelUntakenConfirmSentence,
  receipt: cancelUntakenReceipt,
  failure: (formatMessage, error) =>
    cancelFailureOutcomeWith(formatMessage, error, UNTAKEN_FAILURE_WORDS),
  regionName: "요청 취소",
};

/**
 * 어느 낱말을 쓰는가: 서버가 「아무도 가져가지 않았다」(`queued`)고 답한 run만 「취소」다.
 * 서버가 모르는 run(관리형·옛 서버)은 알 수 없으므로 「그만하기」다.
 */
export function cancelWordingFor(
  facts: Pick<ServerRunFacts, "phase"> | null | undefined
): CancelWording {
  return facts?.phase === "queued" ? UNTAKEN_WORDING : STOP_WORDING;
}

/** 요청을 거두는 낱말 한 벌을 보는 사람의 언어로. `waiting`은 아직 아무도 안 가져간 부름이다. */
export function stopWording(formatMessage: MessageService["formatMessage"], waiting = false): CancelWording {
  const other = formatMessage(waiting ? "timeline.agentRail.retry" : "timeline.requestCard.stopFailed");
  const words = {
    forbidden: formatMessage("timeline.requestCard.stopForbidden"),
    gone: other, tooMany: other, server: other, network: () => other, other,
  };
  const action = formatMessage(waiting ? "timeline.agentRail.cancel" : "timeline.requestCard.stop");
  const confirm = formatMessage(waiting ? "timeline.agentRail.cancelConfirm" : "timeline.requestCard.stopConfirm");
  const keep = formatMessage("timeline.requestCard.stopKeep");
  return {
    action,
    commit: action,
    busy: formatMessage("timeline.requestCard.stopBusy"),
    armName: waiting ? confirm : formatMessage("timeline.requestCard.stopAsk"),
    armHint: confirm,
    dismissName: keep,
    keep,
    announce: (consequence) => consequence,
    consequence: () => confirm,
    // 이어진 작업 세션은 멈추지 않는다: 그 사실은 줄이지 않는다.
    receipt: (result, name) =>
      result.linkedWorkSessionIds.length === 0 || result.workSessionsTerminated
        ? formatMessage(waiting ? "timeline.agentRail.cancelled" : "timeline.requestCard.stopReceipt", { name })
        : formatMessage("timeline.requestCard.stopReceiptLinked", { name, count: result.linkedWorkSessionIds.length }),
    failure: (format, error) => {
      const outcome = cancelFailureOutcomeWith(format, error, words);
      return outcome.kind === "alreadyOver" ? { ...outcome, sentence: formatMessage("timeline.requestCard.stopOver") } : outcome;
    },
    regionName: action,
  };
}

/** 자고 있는 비서의 부름을 거두는 단추(#8092). 첫 누름이 묻는 것은 같고, 단추가 「부르기 취소」라고 말한다. */
export function cancelCallWording(formatMessage: MessageService["formatMessage"]): CancelWording {
  const action = formatMessage("timeline.agentRail.cancelCall");
  return { ...stopWording(formatMessage, true), action, commit: action, armName: action, regionName: action };
}

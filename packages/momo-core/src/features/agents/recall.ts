import type { PlainMessageKey } from "../../i18n/keys";
import { ApiError, authedResponse, uuidEq, type AgentRunProgress } from "../../lib/api";
import { num, record, str } from "../../lib/wire";

// =============================================================================
// 「다시 부르기」 (ADR-0162 증보 27, #8092). 아직 아무도 안 가져간 부름 하나를 그 비서에게 한 번 더 알린다. 새 글도 새 실행도 생기지 않는다.
//
// 누가 · 언제 누를 수 있는지는 서버가 진행 답의 두 칸(`canRecall` · `recallAtMs`)으로 말한다. 여기서는 그 말과 이 기기가 방금 받은 답을 합쳐
// 단추를 세울지, 무슨 말을 할지, 언제 다시 그릴지만 정한다. 웹과 폰이 이 함수 하나를 쓴다.
//
// 두 칸이 한 번도 오지 않은 서버는 이 길을 모르는 서버다. 거기서는 두 화면이 예전 길(초인종 연결의 관리자)을 그대로 쓴다.
// =============================================================================

/** 다시 부른 뒤 서버가 다음 때를 말하지 않았을 때 쉬는 시간. 서버의 가장 짧은 한도와 같다. */
const DEFAULT_WAIT_MS = 60_000;
/** 그 부름에는 더 할 일이 없다는 답을 받은 뒤 단추를 걷어 두는 시간. 진행을 다시 읽는 한 박자이고, 그 뒤에는 서버의 새 말을 따른다. */
const REREAD_MS = 30_000;

/** 거절된 다시 부르기. `code`는 서버의 말 그대로이고, `waitMs`는 너무 이르다는 답(429)에만 있다. */
export class RecallRefusedError extends ApiError {
  constructor(status: number, message: string, code: string | undefined, readonly waitMs?: number) {
    super(status, message, code);
    this.name = "RecallRefusedError";
  }
}

/** 부름 하나를 다시 알린다. 돌려주는 값은 같은 비서를 다음에 부를 수 있을 때까지의 시간이다(두 시계가 달라도 맞게 간격만 쓴다). */
export async function recallAgentRun(workspaceId: string, runId: string): Promise<{ waitMs: number }> {
  const res = await authedResponse(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/agent-runs/${encodeURIComponent(runId)}/recall`,
    { method: "POST" }
  );
  const body = res.jsonOrNull<unknown>();
  if (!res.ok) {
    const error = record(body)?.error;
    const seconds = num(body, "retryAfterSeconds") ?? res.retryAfterSeconds;
    throw new RecallRefusedError(
      res.status,
      str(error, "message") ?? `HTTP ${res.status}`,
      str(error, "code"),
      res.status !== 429 ? undefined : seconds !== undefined && seconds > 0 ? Math.ceil(seconds) * 1000 : DEFAULT_WAIT_MS
    );
  }
  const from = num(body, "requestedAtMs");
  const next = num(body, "nextAllowedAtMs");
  // 접수된 것은 접수된 것이다. 다음 때를 못 읽었다고 실패로 말하지 않는다.
  return { waitMs: from === undefined || next === undefined ? DEFAULT_WAIT_MS : Math.max(0, next - from) };
}

/** 이 기기가 마지막으로 받은 답. `untilMs`까지 단추를 걷는다. */
export interface RecallAnswer {
  kind: "sent" | "soon" | "taken" | "unreachable" | "failed";
  runId: string;
  untilMs: number;
}

/** 한도는 비서마다 하나다: 이 답의 쉬는 시간은 같은 비서의 다른 부름에도 걸리고, 화면이 내려갔다 와도 잊지 않는다. */
export const restsAgent = (answer: RecallAnswer): boolean => answer.kind === "sent" || answer.kind === "soon";

export const recallSent = (runId: string, answer: { waitMs: number }, nowMs: number): RecallAnswer => ({
  kind: "sent", runId, untilMs: nowMs + answer.waitMs,
});

export function recallRefused(runId: string, error: unknown, nowMs: number): RecallAnswer {
  const failed: RecallAnswer = { kind: "failed", runId, untilMs: 0 };
  if (!(error instanceof ApiError)) return failed;
  if (error instanceof RecallRefusedError && error.waitMs !== undefined) return { kind: "soon", runId, untilMs: nowMs + error.waitMs };
  if (error.code === "run_not_waiting") return { kind: "taken", runId, untilMs: nowMs + REREAD_MS };
  // 권한이 바뀌었거나(403) 부름이 없어졌으면(404) 다시 눌러도 같다.
  if (error.code === "agent_not_reachable" || error.status === 403 || error.status === 404) {
    return { kind: "unreachable", runId, untilMs: nowMs + REREAD_MS };
  }
  return failed;
}

type RecallRow = Pick<AgentRunProgress, "phase" | "canRecall" | "recallAtMs">;
const carries = (run: RecallRow): boolean => run.canRecall === true || run.recallAtMs !== undefined;

/** 이 답을 준 서버가 새 길을 아는가. 한 번이라도 참이면 그 서버는 안다(스토어가 기억한다). */
export const servesRecall = (runs: readonly RecallRow[]): boolean => runs.some(carries);

/**
 * 줄을 이끄는 비서의 부름 가운데 다시 부를 하나. 여럿이면 줄은 맨 앞의 것을 말하는데, 그것이 동료의 부름이고 내 것은 뒤에 있을 수 있다.
 */
export function recallTarget(
  runs: readonly AgentRunProgress[],
  lead: { memberId: string; runId?: string }
): AgentRunProgress | undefined {
  const shown = runs.find((run) => uuidEq(run.id, lead.runId));
  if (shown !== undefined && carries(shown)) return shown;
  return runs.find((run) => run.phase === "queued" && uuidEq(run.agentMemberId, lead.memberId) && carries(run)) ?? shown;
}

export interface RecallView {
  /** 지금 단추를 세운다. */
  offer: boolean;
  /** 단추 자리의 한 줄. 말할 것이 없으면 없다. */
  note?: { key: PlainMessageKey; failed: boolean };
  /** 시간만으로 달라지는 다음 순간. 없으면 시계도 없다. */
  redrawAtMs: number | null;
}

/** 가져간 뒤라는 답(`taken`)은 실패가 아니라 말이 없다. */
const NOTES: Readonly<Partial<Record<RecallAnswer["kind"], PlainMessageKey>>> = {
  sent: "timeline.agentRail.sent",
  soon: "timeline.agentRail.retry",
  unreachable: "chat.dmAgents.notCallable",
  failed: "chat.dmAgents.callFailed",
};

/** 지금 단추를 세울까, 무슨 말을 할까, 언제 다시 그릴까. */
export function recallView(run: RecallRow & Pick<AgentRunProgress, "id">, answer: RecallAnswer | null, nowMs: number): RecallView {
  const mine = answer !== null && uuidEq(answer.runId, run.id);
  // 방금 받은 답이 진행 답보다 새것이다: 다시 읽기 전의 줄은 아직 「지금 됨」이라고 말한다.
  const held = answer !== null && (mine || restsAgent(answer)) && answer.untilMs > nowMs ? answer.untilMs : 0;
  const from = run.phase !== "queued" || !carries(run) ? null : Math.max(held, run.canRecall ? 0 : (run.recallAtMs ?? 0));
  const said = mine && (held > 0 || answer.kind === "failed") ? NOTES[answer.kind] : undefined;
  const note = said && { key: said, failed: answer?.kind === "failed" || answer?.kind === "unreachable" };
  return {
    offer: from !== null && from <= nowMs,
    ...(note === undefined ? {} : { note }),
    // 말이 걷히는 때가 단추가 서는 때보다 늦지 않다.
    redrawAtMs: held > 0 ? held : from !== null && from > nowMs ? from : null,
  };
}

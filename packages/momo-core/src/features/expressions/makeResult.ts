import type { AgentRunSummary, Message } from "../../lib/api";
import type { PlainMessageKey } from "../../i18n/keys";
import { expressionFailureKey } from "./cardCopy";
import { readExpressionApproval } from "./cards";
import type { ExpressionDraft } from "./types";

// =============================================================================
// 부탁한 이모티콘이 어떻게 됐는가 (#8136). 순수 모듈이다.
//
// 그림을 만들 수 있는 에이전트인지 미리 알려 주는 신호가 없으므로, 화면은 **일어난 일**만 말한다. 근거는 셋뿐이다: 보낸 메시지가 부른 실행,
// 그 실행이 남긴 카드, 그 실행이 남긴 글. 시간이 오래 지났다는 것은 근거가 아니다.
// =============================================================================

export type MakeResult =
  /** 보냈다. 이 메시지가 부른 실행을 아직 못 봤다. */
  | { kind: "sent" }
  /** 아직 시작하지 않았고, 그 에이전트가 먼저 받은 일이 안 끝났다. */
  | { kind: "waiting" }
  | { kind: "making" }
  /** 여기서 바로 등록할 수 있는 그림 한 장. */
  | { kind: "ready"; approvalId: string; draft: ExpressionDraft & { state: "ready" } }
  /** 그림은 왔지만 대화의 카드에서 정해야 한다(여러 장, 사람 얼굴, 직접 올려야 하는 후보). */
  | { kind: "arrived" }
  | { kind: "failed"; reasonKey: PlainMessageKey | null }
  /** 카드 없이 글로 답했다. */
  | { kind: "answered" }
  /** 그 카드는 이미 정해졌다(대화에서 등록했거나 거절했거나 시간이 지났다). */
  | { kind: "settled" };

const same = (a: unknown, b: string): boolean => typeof a === "string" && a.toLowerCase() === b.toLowerCase();
const record = (value: unknown): Record<string, unknown> => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const EXPRESSION_ACTION = "expression.create";
const ENDED = new Set<AgentRunSummary["status"]>(["succeeded", "failed", "cancelled", "timed_out"]);

/**
 * `runs`는 **그 에이전트의** 실행 목록이다(`fetchAgentRunSummaries`). 부탁은 멘션 실행이라 채널의 실행 목록(`fetchAgentRuns`, 맡긴 작업만)과 진행 읽기
 * (바깥 연결만)에는 나오지 않는다. 요약 행에는 에이전트 id 가 없다: 그 에이전트로 좁히는 일은 목록의 주소가 이미 했다.
 */
export function readMakeResult(ask: { messageId: string; agentId: string }, runs: readonly Pick<AgentRunSummary, "id" | "status" | "triggerMessageId" | "createdAtMs">[], messages: readonly Message[]): MakeResult {
  const run = runs.find((entry) => same(entry.triggerMessageId, ask.messageId));
  if (run === undefined) return { kind: "sent" };
  const written = messages.filter((message) => same(message.authorMemberId, ask.agentId) && message.state !== "deleted" && same(record(message.props).run_id, run.id));
  const card = written.find((message) => message.type === "approval_request");
  if (card !== undefined) {
    const props = record(card.props);
    // 결정되거나 기한이 지난 카드에도 서버가 코드를 적는다(`approval_rejected` …). 실패는 아는 실패 코드일 때만이다.
    const reasonKey = expressionFailureKey(props.code);
    if (reasonKey !== null) return { kind: "failed", reasonKey };
    const action = record(props.action);
    if (action.id !== EXPRESSION_ACTION) return { kind: "arrived" };
    if (props.status !== "pending") return { kind: "settled" };
    const approvalId = props.approval_id;
    const candidates = readExpressionApproval(action.expression)?.candidates ?? [];
    const [draft] = candidates;
    return typeof approvalId === "string" && candidates.length === 1 && draft.state === "ready" && draft.subjectMemberId === null
      ? { kind: "ready", approvalId, draft }
      : { kind: "arrived" };
  }
  // 「만드는 중」은 정말 도는 동안만이다(카드가 막 서는 찰나도 여기다). 줄을 선 까닭은 앞선 실행이 보일 때만 말한다.
  if (run.status === "queued") return { kind: runs.some((entry) => entry !== run && !ENDED.has(entry.status) && entry.createdAtMs <= run.createdAtMs) ? "waiting" : "sent" };
  if (run.status === "paused") return { kind: "sent" };
  if (!ENDED.has(run.status)) return { kind: "making" };
  return written.some((message) => message.type === "text" && (message.body ?? "").trim() !== "") ? { kind: "answered" } : { kind: "failed", reasonKey: null };
}

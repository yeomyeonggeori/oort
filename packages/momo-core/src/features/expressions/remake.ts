import type { AgentRun, Message } from "../../lib/api";

// =============================================================================
// 카드에서 「다시 만들기」 (#8136). 카드는 부탁한 글을 싣지 않으므로 그 실행이 가리키는 메시지를 읽어 되찾는다. 순수 모듈이다.
// =============================================================================

export interface RemakeSource {
  agentId: string;
  /** 부탁한 글 그대로. */
  body: string;
  /** 말만으로 부탁했는가. 아니면 사진이 든 부탁이라 사진 없이 다시 보낼 수 없다. */
  words: boolean;
}

const record = (value: unknown): Record<string, unknown> => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const same = (a: string | undefined, b: string | undefined): boolean => a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();

/** 그 실행을 부른 메시지의 순번. 순번으로 한 통만 읽는다. */
export function triggerSeqOf(run: AgentRun): number | null {
  const seq = record(run.input?.source).message_seq;
  return typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0 ? seq : null;
}

/** 내가 쓴 부탁이고 그 글이 남아 있을 때만 되찾는다. */
export function remakeSourceOf(run: AgentRun, message: Message | undefined, viewerId: string): RemakeSource | null {
  const body = message?.body ?? "";
  if (message === undefined || message.state === "deleted" || body.trim() === "" || !same(message.id, run.triggerMessageId) || !same(message.authorMemberId, viewerId)) return null;
  return { agentId: run.agentMemberId, body, words: record(message.props).expressionMake === true };
}

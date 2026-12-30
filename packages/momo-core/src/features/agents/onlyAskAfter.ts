import { uuidEq, type Message } from "../../lib/api";

/**
 * 에이전트와 단둘인 대화에서, 상대의 마지막 글 뒤에 사람의 글이 꼭 하나일 때만 그것이 부탁이다(#8097).
 * 실행 신호가 어느 글의 것인지 말하지 않는 동안에만 쓴다. 둘이 넘으면 짝을 짓지 않는다.
 */
export function onlyAskAfter(messages: readonly Message[], agentId: string): Message | undefined {
  const last = messages.reduce(
    (seq, m) => (uuidEq(m.authorMemberId, agentId) ? Math.max(seq, m.seq) : seq),
    -1
  );
  const asks = messages.filter((m) => m.seq > last && m.state !== "deleted" && m.type === "text");
  return asks.length === 1 ? asks[0] : undefined;
}

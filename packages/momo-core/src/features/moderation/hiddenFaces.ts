import type { Message, ThreadRollup } from "../../lib/api";
import type { HiddenVerdict } from "./hidden";

/** 서버가 글의 번호를 짓는 때와 `createdAtMs`를 적는 때의 틈(같은 거래 안이라 몇 초를 넘지 않는다). */
const CLOCK_SLACK_MS = 60_000;

/** 글의 번호에 적힌 때(서버는 `uuidv7()`로 짓는다). 그 꼴이 아니면 언제의 글인지 모른다. */
const writtenAt = (id: string): number | null => (id[14] === "7" ? parseInt(id.slice(0, 8) + id.slice(9, 13), 16) : null);

/**
 * 스레드 요약의 얼굴에서 가린 답글을 쓴 사람을 뺀다(ADR-0241 D5). 가리지 않은 답글도 쓴 사람은 남고, 답글 수는 그대로다.
 *
 * 서버의 요약에는 얼굴이 어느 글에서 왔는지가 없다. 그래서 앱이 든 답글(`replies`)로 정하고, 답글을 다 들지 못한 스레드에는 신고한 글이
 * 있을지 모른다: 아직 찾지 못한 신고한 글(`unfound`)이 첫 글과 마지막 답글 사이에 쓰였으면, 보이는 답글이 있는 사람만 세운다.
 */
export function withoutHiddenFaces<Reply extends Pick<Message, "id" | "authorMemberId">>(
  root: Pick<Message, "createdAtMs">,
  rollup: ThreadRollup,
  replies: readonly Reply[],
  verdictOf: (messageId: string, reply: Reply) => HiddenVerdict,
  unfound: readonly string[] = [],
  /** 차단한 사람과 그 개인 에이전트. 얼굴 자체가 그 사람이라 어느 답글에서 왔는지 몰라도 뺀다. */
  blocked?: ReadonlySet<string>
): ThreadRollup {
  const shown = new Set<string>();
  const hidden = new Set<string>();
  for (const reply of replies) (verdictOf(reply.id, reply) === null ? shown : hidden).add(reply.authorMemberId.toLowerCase());
  const maybeHere = unfound.some((id) => {
    const at = writtenAt(id);
    return at === null || (at >= root.createdAtMs - CLOCK_SLACK_MS && at <= rollup.lastReplyAtMs + CLOCK_SLACK_MS);
  });
  const participantIds = rollup.participantIds?.filter((raw) => {
    const id = raw.toLowerCase();
    if (blocked?.has(id)) return false;
    return shown.has(id) || (!hidden.has(id) && !maybeHere);
  });
  return { ...rollup, participantIds };
}

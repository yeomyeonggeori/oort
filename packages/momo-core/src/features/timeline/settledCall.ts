import type { Message } from "../../lib/api";
import { STREAM_PROPS_KEY } from "./streamStop";

/** 서버가 일의 끝과 한 트랜잭션에서 쓰는 답의 표지. 사람과 에이전트는 이 칸을 채우지 못한다(서버가 지운다). */
const SETTLING_SOURCES: ReadonlySet<unknown> = new Set([
  "agent_worker.final_text.v0",
  "team_ai",
  "hermes_gateway",
]);

/**
 * 이 글이 **일을 끝낸 답**이면 부른 글의 id(소문자), 아니면 `null`.
 *
 * 1:1에서는 답이 곧 끝이라, 부른 글의 👀는 이 답과 함께 떨어진다. 서버는 둘을 한 트랜잭션에 적지만 알림은 둘로 온다. 화면이 답을 그리는 그때
 * 👀도 함께 떼려고 묻는다(#8126). 쓰는 중인 답 · 다시 해 보려고 멈춰 둔 답 · 에이전트가 일하면서 적은 글은 끝이 아니다.
 */
export function settledCallId(message: Message): string | null {
  if (message.type !== "text" || message.state === "deleted") return null;
  if (typeof message.replyToId !== "string" || message.replyToId === "") return null;
  if (!SETTLING_SOURCES.has(message.props?.["source"])) return null;
  const stream = message.props?.[STREAM_PROPS_KEY];
  if (stream && typeof stream === "object") {
    const { streaming, provisional } = stream as Record<string, unknown>;
    if (streaming === true || provisional === true) return null;
  }
  return message.replyToId.toLowerCase();
}

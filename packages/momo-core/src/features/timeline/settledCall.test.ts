import { describe, expect, it } from "vitest";
import type { Message } from "../../lib/api";
import { settledCallId } from "./settledCall";

const CALL = "0199EEEE-0000-7000-8000-000000000001";
const answer = (over: Partial<Message> = {}, props: Record<string, unknown> = { source: "team_ai" }): Message => ({
  id: "0199eeee-0000-7000-8000-000000000002", channelId: "c", seq: 2, hlcTs: 2, hlcCount: 0, authorMemberId: "a",
  type: "text", body: "정리했어요", state: "sent", createdAtMs: 2, replyToId: CALL, props, ...over,
});

describe("settledCallId — 일을 끝낸 답이 가리키는 부른 글 (#8126)", () => {
  it.each(["agent_worker.final_text.v0", "team_ai", "hermes_gateway"])("%s: 부른 글의 id를 소문자로", (source) => {
    expect(settledCallId(answer({}, { source }))).toBe(CALL.toLowerCase());
  });

  it("다 쓴 답은 끝이고, 쓰는 중이거나 다시 해 보려고 멈춘 답은 끝이 아니다", () => {
    const streamed = (marker: Record<string, unknown>) => settledCallId(answer({}, { source: "agent_worker.final_text.v0", "momo.stream": { rev: 3, ...marker } }));
    expect(streamed({ streaming: false })).toBe(CALL.toLowerCase());
    expect(streamed({ streaming: true })).toBeNull();
    expect(streamed({ streaming: false, provisional: true })).toBeNull();
  });

  it("표지가 없는 글(에이전트가 일하면서 적은 것) · 가리키는 글이 없는 답 · 지운 글 · 실패를 알리는 줄은 끝이 아니다", () => {
    for (const message of [answer({}, {}), answer({}, { source: "prime" }), answer({ props: undefined }), answer({ replyToId: undefined }), answer({ state: "deleted" }), answer({ type: "system" })]) {
      expect(settledCallId(message)).toBeNull();
    }
  });
});

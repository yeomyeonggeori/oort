import { describe, expect, it } from "vitest";
import type { AgentRun, Message } from "../../lib/api";
import { buildMakeRequest, withMakeNote } from "./make";
import { remakeSourceOf, triggerSeqOf } from "./remake";

const RUN = { id: "r1", agentMemberId: "a1", triggerMessageId: "m1", input: { source: { message_seq: 3 } } } as unknown as AgentRun;
const ASK = { id: "M1", authorMemberId: "ME", body: "만들어 주세요", state: "sent", props: { expressionMake: true } } as unknown as Message;

describe("카드에서 다시 만들기", () => {
  it("내가 쓴 그 부탁만 되찾고, 말만으로 한 부탁인지는 서버의 표시로 안다", () => {
    expect(triggerSeqOf(RUN)).toBe(3);
    expect(remakeSourceOf(RUN, ASK, "me")).toEqual({ agentId: "a1", body: "만들어 주세요", words: true });
    for (const props of [undefined, {}, { expressionMake: "true" }]) expect(remakeSourceOf(RUN, { ...ASK, props } as Message, "me")?.words).toBe(false);
    for (const other of [undefined, { ...ASK, id: "m2" }, { ...ASK, authorMemberId: "you" }, { ...ASK, state: "deleted" }, { ...ASK, body: " " }]) expect(remakeSourceOf(RUN, other as Message | undefined, "me")).toBeNull();
    for (const input of [undefined, {}, { source: { message_seq: "3" } }]) expect(triggerSeqOf({ ...RUN, input } as AgentRun)).toBeNull();
  });
  it("바라는 점은 마지막 줄 하나로 잇고, 다시 만들 때마다 쌓이지 않는다", () => {
    const body = buildMakeRequest({ photo: false, name: "배고파", tags: [], presets: ["bounce"], size: 360 });
    expect(withMakeNote(body, "  ")).toBe(body);
    const once = withMakeNote(body, "밥그릇에\n숟가락도");
    expect(once).toBe(`${body}\n- 요청: 밥그릇에 숟가락도`);
    expect(withMakeNote(once, "더 크게")).toBe(`${body}\n- 요청: 더 크게`);
  });
});

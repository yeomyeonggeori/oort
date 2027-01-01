import { describe, expect, it } from "vitest";
import type { Message } from "../../lib/api";
import { onlyAskAfter } from "./onlyAskAfter";

const ME = "00000000-0000-7000-8000-000000000101";
const AGENT = "00000000-0000-7000-8000-000000000301";
const say = (seq: number, authorMemberId: string, over: Partial<Message> = {}) =>
  ({ id: `m${seq}`, seq, authorMemberId, type: "text", state: "sent", body: `글 ${seq}`, ...over }) as Message;

describe("onlyAskAfter", () => {
  it("상대의 마지막 글 뒤에 하나뿐인 글을 부탁으로 본다", () => {
    expect(onlyAskAfter([say(1, ME), say(2, AGENT), say(3, ME)], AGENT)?.id).toBe("m3");
    expect(onlyAskAfter([say(1, ME)], AGENT)?.id).toBe("m1");
  });

  it("둘이 넘거나 지워졌거나 카드뿐이면 짝을 짓지 않는다", () => {
    expect(onlyAskAfter([say(1, AGENT), say(2, ME), say(3, ME)], AGENT)).toBeUndefined();
    expect(onlyAskAfter([say(1, AGENT), say(2, ME, { state: "deleted" })], AGENT)).toBeUndefined();
    expect(onlyAskAfter([say(1, AGENT), say(2, ME, { type: "approval_request" })], AGENT)).toBeUndefined();
    expect(onlyAskAfter([say(1, ME), say(2, AGENT)], AGENT)).toBeUndefined();
  });
});

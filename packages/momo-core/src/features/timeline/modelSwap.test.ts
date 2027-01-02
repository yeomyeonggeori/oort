import { describe, expect, it } from "vitest";
import { catalog } from "../../i18n/generated/ko-KR";
import { createMessageService } from "../../i18n/service";
import { modelSwapText } from "./modelSwap";

const ko = createMessageService({ messageLocale: "ko-KR", catalog }).formatMessage;
const anthropic = "Anthropic (Claude)";
const base = {
  asked: "claude-fable-5-2", asked_label: "Claude Fable 5.2", asked_company: anthropic,
  answered: "claude-opus-5-6", answered_label: "Claude Opus 5.6", answered_company: anthropic, reason: "model_busy",
};
const say = (over: Record<string, unknown> = {}, state = "sent") =>
  modelSwapText(ko, { state, props: { model_swap: { ...base, ...over } } } as never, "agent");
const same = { asked: base.answered, asked_label: base.answered_label, reason: "key_changed" };

describe("다른 모델이나 회사가 답한 글의 한 줄", () => {
  it("까닭마다 다른 말, 숫자 뒤의 조사까지", () => {
    expect(say()).toBe("Fable 5.2가 지금 바빠서 Opus 5.6이 답했어요");
    expect(say({ reason: "model_gone" })).toBe("Fable 5.2를 이제 쓸 수 없어서 Opus 5.6이 답했어요");
    expect(say({ reason: "key_changed", answered: "gpt-5.5", answered_label: "GPT-5.5", answered_company: "OpenAI" })).toBe("Fable 5.2 대신 GPT-5.5가 답했어요");
  });
  it("모르는 까닭이 와도 줄은 선다", () => {
    expect(say({ reason: "something_new" })).toBe("Fable 5.2 대신 Opus 5.6이 답했어요");
    expect(say({ reason: undefined })).toBe("Fable 5.2 대신 Opus 5.6이 답했어요");
  });
  it("모델이 같고 회사만 바뀌면 회사로 말한다", () => {
    expect(say({ ...same, answered_company: "OpenAI" })).toBe("이 답은 OpenAI로 보냈어요");
    expect(say({ ...same, asked_company: "OpenRouter" })).toBe("이 답은 Anthropic으로 보냈어요");
    expect(say({ ...same, answered_company: null })).toBe("이 답은 다른 곳으로 보냈어요");
  });
  it("이름이 없으면 번호로 말하고, 읽을 것이 없으면 줄이 없다", () => {
    expect(say({ asked_label: undefined, answered_label: undefined })).toBe("Fable 5.2가 지금 바빠서 Opus 5.6이 답했어요");
    expect(say({ answered: undefined, answered_label: null })).toBeNull();
    for (const swap of [undefined, null, "x", []]) expect(modelSwapText(ko, { state: "sent", props: { model_swap: swap } } as never, "agent")).toBeNull();
  });
  it("지운 글과 사람이 쓴 글에는 서지 않는다", () => {
    expect(say({}, "deleted")).toBeNull();
    expect(modelSwapText(ko, { state: "sent", props: { model_swap: base } } as never, "human")).toBeNull();
  });
});

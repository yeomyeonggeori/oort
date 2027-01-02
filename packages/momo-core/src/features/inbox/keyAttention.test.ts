import { describe, expect, it } from "vitest";
import { catalog } from "../../i18n/generated/ko-KR";
import { createMessageService } from "../../i18n/service";
import { ApiError } from "../../lib/api";
import { providerKeysFromWire } from "../settings/providerKeys";
import { keyAttentionCard, keyAttentionQuery } from "./keyAttention";

const ko = createMessageService({ messageLocale: "ko-KR", catalog }).formatMessage;
const card = (attention: unknown[]) =>
  keyAttentionCard(ko, providerKeysFromWire({
    schema: "momo.provider.keys.v0", relayEnabled: true, models: [], attention,
    keys: [{ id: "a", linkPosition: 0, company: "anthropic", label: "", endpointLabel: "", status: "rejected", editable: true }],
  }));
const gone = { kind: "model_gone", modelId: "claude-opus-5", label: "Claude Opus 5", roles: [], agentMemberIds: [] };

describe("운영자 카드", () => {
  it("한 장이 말할 것과 갈 곳", () => {
    expect(card([])).toBeNull();
    expect(card([{ kind: "key_rejected", keyId: "a" }])).toEqual({ title: "Anthropic 키가 거절됐어요", action: "aiHub.teamKeys.changeKey", anchor: "ai-key-a" });
    expect(card([{ kind: "key_no_credit", keyId: "a" }])!.title).toBe("Anthropic 키의 크레딧이 떨어졌어요");
    expect(card([gone])).toMatchObject({ title: "고른 모델 Claude Opus 5가 없어졌어요", anchor: "ai-models-card-title" });
  });
  it("둘 이상이어도 한 장이고, 모르는 종류와 사라진 키는 세지 않는다", () => {
    expect(card([{ kind: "key_rejected", keyId: "a" }, gone, { kind: "later" }, { kind: "key_rejected", keyId: "z" }])!.title).toBe("팀의 AI에 확인할 것이 2개 있어요");
    expect(card([{ kind: "later" }])).toBeNull();
  });
  it("운영자가 아니거나 403 · 404를 받았으면 묻지 않는다", () => {
    const cache = (error: unknown) => ({ getQueryState: () => ({ error }) });
    expect(keyAttentionQuery(cache(null), false).enabled).toBe(false);
    expect(keyAttentionQuery(cache(null), true).enabled).toBe(true);
    for (const status of [403, 404]) expect(keyAttentionQuery(cache(new ApiError(status, "no")), true).enabled).toBe(false);
    expect(keyAttentionQuery(cache(new ApiError(500, "no")), true).enabled).toBe(true);
  });
});

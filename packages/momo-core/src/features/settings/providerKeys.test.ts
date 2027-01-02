import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, type AgentProfile } from "../../lib/api";
import { catalog } from "../../i18n/generated/ko-KR";
import { createMessageService } from "../../i18n/service";
import {
  addProviderKey,
  agentModelErrorKey,
  agentModelState,
  isLegacyKeysServer,
  isStaleKeysError,
  keyCheckedText,
  keyCompanyName,
  keysLeadText,
  modelChoices,
  modelNotes,
  movedKeyOrder,
  onlyFirstKeyNote,
  orderProviderKeys,
  providerKeysFromWire,
  saveAgentModel,
  withKeyOrder,
  type ProviderKeys,
} from "./providerKeys";

const ko = createMessageService({ messageLocale: "ko-KR", catalog }).formatMessage;
const NOW = new Date(2027, 0, 2, 12).getTime();

const wireKey = (id: string, over: Record<string, unknown> = {}) => ({
  id, linkPosition: 0, company: "anthropic", label: "Anthropic (Claude)", endpointLabel: "https://api.anthropic.com/v1",
  format: "anthropic", last4: "k3Qa", enabled: true, editable: true, status: "ok", reason: null, statusAtMs: NOW,
  retryAtMs: null, inUse: false, keyExpiresAtMs: null, modelsReadAtMs: NOW, modelsPartial: false, ...over,
});
const wire = (keys: unknown[], over: Record<string, unknown> = {}) => ({
  schema: "momo.provider.keys.v0", relayEnabled: true, keys, models: [], attention: [], ...over,
});
const list = (keys: unknown[], over: Record<string, unknown> = {}): ProviderKeys => providerKeysFromWire(wire(keys, over));
const openai = { linkPosition: 3, company: "openai", label: "OpenAI", endpointLabel: "https://api.openai.com/v1" };

describe("읽기", () => {
  it("모르는 상태는 「잘 돼요」가 아니라 확인 못 한 것이다", () => {
    expect(list([wireKey("a", { status: "fine" })]).keys[0]).toMatchObject({ status: "unknown", reason: "unexpected" });
  });
  it("읽지 못한 줄이 있으면 빈 목록이나 짧은 목록으로 읽지 않는다", () => {
    expect(() => list([wireKey("a"), { company: "openai" }])).toThrow();
    expect(() => providerKeysFromWire({ schema: "momo.provider.keys.v0" })).toThrow();
    expect(() => providerKeysFromWire({ schema: "other", keys: [] })).toThrow();
  });
  it("서버 설정의 키와 바꿀 수 있는지 모르는 키에는 단추를 주지 않는다", () => {
    expect(list([wireKey("environment"), wireKey("b", { editable: undefined })]).keys.map((key) => key.editable)).toEqual([false, false]);
  });
  it("회사 이름은 짧게, 다른 곳은 주소 이름으로", () => {
    const [a, b] = list([wireKey("a"), wireKey("b", { company: "other", label: "llm.example.test", endpointLabel: "https://llm.example.test/v1" })]).keys;
    expect([keyCompanyName(a!), keyCompanyName(b!)]).toEqual(["Anthropic", "llm.example.test"]);
  });
});

describe("처음 여는 404와 그 뒤의 404", () => {
  it("번호를 못 찾은 404는 옛 서버가 아니라 바뀐 목록이다", () => {
    expect(isLegacyKeysServer(new ApiError(404, "no"))).toBe(true);
    expect(isLegacyKeysServer(new ApiError(404, "no", "provider_key_not_found"))).toBe(false);
    expect(isLegacyKeysServer(new ApiError(403, "no"))).toBe(false);
    expect(isStaleKeysError(new ApiError(404, "no", "provider_key_not_found"))).toBe(true);
    expect(isStaleKeysError(new ApiError(409, "no", "provider_key_order_stale"))).toBe(true);
    expect(isStaleKeysError(new ApiError(409, "no", "provider_keys_full"))).toBe(false);
  });
});

describe("목록 위의 한 줄", () => {
  const lead = (keys: unknown[], relayEnabled = true) => keysLeadText(ko, list(keys, { relayEnabled }));
  const ok = wireKey("a", { inUse: true });
  const bad = wireKey("a", { status: "rejected" });
  it("시안의 글 그대로", () => {
    expect(lead([ok])).toBe("키를 더 넣으면 앞의 키가 안 될 때 이어받아요.");
    expect(lead([ok, wireKey("b")])).toBe("위에서부터 써요. 앞의 키가 안 되면 다음 키가 이어받아요.");
    expect(lead([bad, wireKey("b", { inUse: true })])).toBe("첫 키가 거절돼서 지금은 2번 키로 답하고 있어요.");
    expect(lead([{ ...bad, inUse: true }])).toBe("키가 거절돼서 에이전트가 답하지 못해요. 키를 바꿔 주세요.");
  });
  it("이어받기가 꺼져 있으면 어느 모양에서도 「이어받아요」라고 하지 않는다", () => {
    for (const keys of [[ok], [ok, wireKey("b")], [bad, wireKey("b", { inUse: true })], [{ ...bad, inUse: true }, wireKey("b")], []]) {
      expect(lead(keys, false) ?? "").not.toContain("이어받");
    }
    expect(lead([bad, wireKey("b", { inUse: true })], false)).toBe("지금은 2번 키로 답하고 있어요.");
  });
  it("「지금은 첫 키만 써요」는 첫 키가 정말 쓰일 때 둘째 줄에만", () => {
    const first = list([ok, wireKey("b"), wireKey("c")], { relayEnabled: false });
    expect([0, 1, 2].map((at) => onlyFirstKeyNote(first, at))).toEqual([false, true, false]);
    expect(onlyFirstKeyNote(list([wireKey("a"), wireKey("b", { inUse: true })], { relayEnabled: false }), 1)).toBe(false);
    expect(onlyFirstKeyNote(list([ok, wireKey("b")]), 1)).toBe(false);
  });
});

describe("확인한 때", () => {
  const text = (over: object) => keyCheckedText(ko, { status: "ok", reason: null, statusAtMs: NOW, ...over }, NOW);
  it("방금 · 오늘 · 어제 · 날짜, 거절은 거절이라고 말한다", () => {
    expect(text({})).toBe("방금 확인");
    expect(text({ statusAtMs: NOW - 3_600_000 })).toBe("오늘 확인");
    expect(text({ statusAtMs: NOW - 86_400_000 })).toBe("어제 확인");
    expect(text({ statusAtMs: NOW - 5 * 86_400_000 })).toBe("12월 28일 확인");
    expect(text({ status: "rejected" })).toBe("방금 거절");
    expect(text({ status: "unknown", reason: "not_checked" })).toBeNull();
  });
});

describe("차례", () => {
  const keys = list([wireKey("environment"), wireKey("a"), wireKey("b"), wireKey("c")]);
  it("저장된 키의 번호만 싣고, 서버 설정의 키는 제자리에 남는다", () => {
    expect(movedKeyOrder(keys.keys, "c", "a")).toEqual(["c", "a", "b"]);
    expect(movedKeyOrder(keys.keys, "a", "environment")).toBeNull();
    expect(withKeyOrder(keys, ["c", "a", "b"]).keys.map((key) => key.id)).toEqual(["environment", "c", "a", "b"]);
  });
});

describe("모델", () => {
  const model = (id: string, company: string, keyIds: string[], over = {}) => ({ id, label: id, company, keyIds, isNew: false, firstSeenAtMs: NOW, ...over });
  it("「가장 똑똑해요」는 한 회사에 하나, 모르는 모델에는 말이 없다", () => {
    const notes = modelNotes([
      { id: "claude-opus-5-6", company: "anthropic" }, { id: "claude-opus-5", company: "anthropic" }, { id: "claude-sonnet-5-6", company: "anthropic" },
      { id: "claude-haiku-5-5", company: "anthropic" }, { id: "gpt-5.6", company: "openai" }, { id: "house-model", company: "other" },
    ]);
    expect([...notes].map(([id, key]) => `${id}:${ko(key as never)}`)).toEqual([
      "claude-opus-5-6:가장 똑똑해요", "claude-sonnet-5-6:두루 좋아요", "claude-haiku-5-5:빠르고 값이 싸요", "gpt-5.6:두루 좋아요",
    ]);
    const withFable = modelNotes([{ id: "claude-fable-5-2", company: "anthropic" }, { id: "claude-opus-5-6", company: "anthropic" }]);
    expect([...withFable.keys()]).toEqual(["claude-fable-5-2"]);
  });
  it("저장할 자리는 목록의 차례가 아니라 그 키의 자리다", () => {
    const choices = modelChoices(ko, list([wireKey("b", openai), wireKey("a")], { models: [model("claude-opus-5-6", "anthropic", ["a"]), model("gpt-5.6", "openai", ["b"], { isNew: true })] }), null);
    expect(choices.map(({ id, group, note, linkPosition }) => [id, group, note, linkPosition])).toEqual([
      ["gpt-5.6", "OpenAI", "새로 나왔어요 · 두루 좋아요", 3],
      ["claude-opus-5-6", "Anthropic", "가장 똑똑해요", 0],
    ]);
  });
  it("거절된 키의 모델은 까닭과 함께 서고, 고른 모델은 목록에서 사라져도 남는다", () => {
    const keys = list([wireKey("a", { status: "rejected" })], {
      models: [model("claude-opus-5-6", "anthropic", ["a"])],
      attention: [{ kind: "model_gone", modelId: "claude-opus-5", label: "Claude Opus 5", roles: ["team_agent"], agentMemberIds: [] }],
    });
    const [gone, blocked] = modelChoices(ko, keys, "claude-opus-5");
    expect(gone).toMatchObject({ label: "Claude Opus 5", blocked: "없어진 모델이에요. 다른 모델을 골라 주세요.", linkPosition: null });
    expect(blocked!.blocked).toBe("키가 거절돼서 지금은 못 써요");
    expect(modelChoices(ko, keys, "gpt-5")[0]!.blocked).toBe("지금 키의 모델 목록에 없어요");
  });
});

describe("보내는 것", () => {
  afterEach(() => vi.unstubAllGlobals());
  function server(...replies: [number, unknown][]) {
    const calls: { method: string; path: string; body: unknown }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ method: init.method ?? "GET", path: new URL(String(url), "http://x.test").pathname, body: init.body ? JSON.parse(String(init.body)) : undefined });
      const [status, body] = replies.shift() ?? [200, wire([])];
      return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    }));
    return calls;
  }
  const profile = (over: object = {}): AgentProfile => ({
    agentMemberId: "g", workspaceId: "w", instructions: "짧게 답해요", enabledTools: ["card_suggest"], triggers: { mention: true, schedule: { every: "day" } },
    effortPref: "high", modelPref: "claude-sonnet-5-6", modelSource: "agent", modelOnly: false, paused: false, version: 3, updatedBy: "m", updatedAtMs: 1, ...over,
  });

  it("키 더하기: 아는 회사는 이름만, 다른 곳은 주소와 꼴까지", async () => {
    const calls = server();
    const key = crypto.randomUUID();
    await addProviderKey({ company: "openai" }, key);
    await addProviderKey({ company: "other", baseUrl: "https://llm.example.test/v1" }, key);
    await orderProviderKeys(["b", "a"]);
    expect(calls.map((call) => call.body)).toEqual([
      { company: "openai", key },
      { company: "other", baseUrl: "https://llm.example.test/v1", format: "openai", key },
      { keyIds: ["b", "a"] },
    ]);
  });
  it("에이전트의 모델을 바꿔도 지시문 · 도구 · 예약이 그대로 되돌아간다", async () => {
    const calls = server([200, { profile: profile() }], [200, { profile: profile() }]);
    await saveAgentModel("w", "g", { model: "claude-opus-5-6" });
    expect(calls[1]).toMatchObject({
      method: "PUT",
      body: {
        instructions: "짧게 답해요", enabledTools: ["card_suggest"], triggers: { mention: true, schedule: { every: "day" } },
        effortPref: "high", modelPref: "claude-opus-5-6", modelSource: "agent",
      },
    });
    expect(calls[1]!.body).not.toHaveProperty("modelOnly");
    expect(calls[1]!.body).not.toHaveProperty("model");
  });
  it("팀 기본 따라가기는 고른 이름을 지우고, 스위치만 바꾸면 모델은 그대로다", async () => {
    const calls = server([200, { profile: profile() }], [200, { profile: profile() }], [200, { profile: profile() }], [200, { profile: profile() }]);
    await saveAgentModel("w", "g", { model: null });
    await saveAgentModel("w", "g", { only: true });
    expect(calls[1]!.body).toMatchObject({ modelSource: "instance_default" });
    expect(calls[1]!.body).not.toHaveProperty("modelPref");
    expect(calls[3]!.body).toMatchObject({ modelPref: "claude-sonnet-5-6", modelOnly: true });
    expect(calls[3]!.body).not.toHaveProperty("modelSource");
  });
  it("프로필이 말하는 모델", () => {
    expect(agentModelState(profile(), { agentModel: "x" })).toEqual({ model: "claude-sonnet-5-6", only: false });
    expect(agentModelState(profile({ modelSource: "instance_default" }), { agentModel: "x" }).model).toBeNull();
    expect(agentModelState(profile({ modelPref: undefined, modelOnly: undefined }), { agentModel: "team-ai-default" })).toEqual({ model: null, only: null });
    expect(agentModelState(null, { agentModel: "gpt-5.6", brain: "team_key" })).toEqual({ model: "gpt-5.6", only: null });
    expect(agentModelState(null, { agentModel: "gpt-5.6", brain: "instance_default" }).model).toBeNull();
  });
  it("프로필이 없는 에이전트는 저장이 곧 만들기다", async () => {
    const calls = server([404, { error: { message: "agent profile not found" } }], [200, { profile: profile() }]);
    await saveAgentModel("w", "g", { model: "gpt-5.6" });
    expect(calls[1]!.body).toEqual({ instructions: "", enabledTools: [], triggers: { mention: true }, modelPref: "gpt-5.6", modelSource: "agent" });
  });
  it("받지 않는 모델의 400은 다른 모델을 고르라고 말한다", () => {
    expect(ko(agentModelErrorKey(new ApiError(400, "modelPref is not allowed")) as never)).toBe("이 에이전트에게는 쓸 수 없는 모델이에요. 다른 모델을 골라 주세요.");
    expect(agentModelErrorKey(new ApiError(400, "effortPref is not supported by the model"))).toBe("aiHub.keyList.agentEffort");
  });
});

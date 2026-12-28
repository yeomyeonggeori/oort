import { describe, expect, it } from "vitest";
import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { loadMessageCatalog } from "../../i18n";
import { createMessageCopy } from "../../testkit/i18n";
import {
  CONNECT_PROMPT_CONNECTOR_HEAD,
  CONNECT_PROMPT_ROUTINE_HEAD,
  CONNECT_PROMPT_SECRET_MASK,
  buildConnectPrompt,
  buildSwapPrompt,
  connectPromptSection,
} from "./connectPrompt";
import type { HostedPresetId } from "./presets";
import { HOSTED_ROUTINE_TEMPLATE } from "./presets";

const PAIRING = "pair_SECRET_0123456789abcdef";
const ACTIVE = "act_SECRET_fedcba9876543210";
const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const en = createMessageCopy({ messageLocale: "en-US", catalog: enCatalog });
const base = {
  endpoint: "https://oort.example.test/v1/mcp/agent-port",
  routineLabel: "Oort Inbox: acme / grokbot",
};
const connect = (presetId: HostedPresetId, copy = ko) =>
  buildConnectPrompt({ ...base, presetId, pairingCredential: PAIRING }, copy);
const swap = (copy = ko) => buildSwapPrompt({ ...base, activeCredential: ACTIVE }, copy);

describe.each(["generic", "grok"] as const)("연결 프롬프트 한 덩어리 (%s, #3773 · #8037)", (presetId) => {
  it("연결 값은 커넥터 구획에 정확히 한 번 나오고 routine 구획에는 없다 (ADR-0162 D4)", () => {
    const prompt = connect(presetId).value;
    expect(prompt.split(PAIRING).length - 1).toBe(1);
    expect(connectPromptSection(prompt, ko(CONNECT_PROMPT_CONNECTOR_HEAD))).toContain(PAIRING);
    const routine = connectPromptSection(prompt, ko(CONNECT_PROMPT_ROUTINE_HEAD));
    expect(routine).not.toBe("");
    expect(routine).not.toContain(PAIRING);
    expect(routine).not.toMatch(/Bearer|Authorization/);
  });

  it("주소와 routine 이름·지시문이 한 덩어리에 모두 있다", () => {
    const prompt = connect(presetId).value;
    expect(prompt).toContain(base.endpoint);
    expect(prompt).toContain(base.routineLabel);
    expect(prompt).toContain(HOSTED_ROUTINE_TEMPLATE);
  });

  it("비밀을 URL 질의로 싣지 않는다", () => {
    const prompt = connect(presetId).value;
    expect(prompt).not.toMatch(/\?[^\s]*=/);
    expect(prompt).not.toContain(`${base.endpoint}?`);
  });

  it("미리보기는 비밀을 마스크로 대신하고 구조는 같다", () => {
    const { value, preview } = connect(presetId);
    expect(preview).not.toContain(PAIRING);
    expect(preview.split(CONNECT_PROMPT_SECRET_MASK).length - 1).toBe(1);
    expect(preview.replace(CONNECT_PROMPT_SECRET_MASK, PAIRING)).toBe(value);
  });

  it("routine 구획에 초인종 안내를 지금 언어로 포함한다 (#7467)", () => {
    for (const copy of [ko, en]) {
      const hint = copy("settings.doorbell.connectPromptHint");
      const { value, preview } = connect(presetId, copy);
      for (const text of [value, preview]) {
        expect(connectPromptSection(text, copy(CONNECT_PROMPT_ROUTINE_HEAD))).toContain(hint);
      }
    }
  });
});

describe("종류와 언어", () => {
  it("routine이 있는지 모르는 에이전트에게만 없을 때 할 일을 적는다", () => {
    const fallback = ko("hostedAgents.prompt.noRoutine");
    expect(connect("generic").value).toContain(fallback);
    expect(connect("grok").value).not.toContain(fallback);
  });

  it("교체 덩어리는 새 자격증명만 담고 처음 연결 값을 되풀이하지 않는다", () => {
    const { value, preview } = swap();
    expect(value.split(ACTIVE).length - 1).toBe(1);
    expect(value).not.toContain(PAIRING);
    expect(preview).not.toContain(ACTIVE);
    expect(connectPromptSection(value, ko(CONNECT_PROMPT_ROUTINE_HEAD))).not.toContain(ACTIVE);
  });

  it("비밀에 치환 기호가 들어 있어도 글자 그대로 들어간다", () => {
    const odd = "a$&b$1c$$";
    expect(
      buildSwapPrompt({ ...base, activeCredential: odd }, ko).value.split(odd).length - 1
    ).toBe(1);
  });

  it("영어 글에는 한글이 없고, 어느 글에도 em-dash가 없다", () => {
    for (const text of [connect("generic", en).value, connect("grok", en).value, swap(en).value]) {
      expect(text).not.toMatch(/[가-힣]/);
    }
    for (const copy of [ko, en]) {
      for (const text of [connect("generic", copy).value, connect("grok", copy).value, swap(copy).value]) {
        expect(text).not.toMatch(/[—–]/);
      }
    }
  });

  it("일곱 언어의 지시문이 모두 같은 도구 이름을 부르고 한 줄이다", async () => {
    // 낱말 규칙은 한국어 정본에서 잠근다(presets.test.ts). 번역에서는 옮기면 안 되는 이름을 잠근다.
    for (const locale of ["ko-KR", "en-US", "ja-JP", "zh-Hans", "zh-Hant", "es-419", "fr-FR"] as const) {
      const copy = createMessageCopy({ messageLocale: locale, catalog: await loadMessageCatalog(locale) });
      const task = copy("hostedAgents.prompt.task");
      for (const name of ["oort inbox", "claim", "oort_run_event", "stage", "oort_run_complete", "body"]) {
        expect(task, `${locale} ${name}`).toContain(name);
      }
      // 답 자리의 새 규칙은 두 번 말한다: 사람이 둘 이하인 대화에는 넣지 않고, 몇 사람인지 모르면 넣지 않는다(#8097).
      expect(task.split("rootId"), locale).toHaveLength(3);
      expect(task, locale).not.toContain("1:1");
      expect(task, locale).not.toMatch(/\n/);
    }
  });
});

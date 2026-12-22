import { describe, expect, it } from "vitest";
import {
  AI_DEFAULT_UNSET_LABEL,
  resolveRow,
  type AiDefaultRowId,
  type AiDefaultsInput,
  type AiDefaultsTeamKey,
} from "../settings/aiDefaults";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import type { MessageKey } from "../../i18n/generated/messages";
import { createMessageCopy } from "../../testkit";
import {
  AI_HUB_DEFAULT_ROWS,
  AI_TEAM_AGENT_ROW_NAME_KO,
  AI_TEAM_KEYS_KEYS,
  aiDefaultFeatureRow,
  defaultAiUnsetSentence as unsetKey,
  findLegacyTerms,
  teamKeyCompany,
  teamKeyFeatureUses,
  teamKeyLogoTool,
  teamKeyUsedByAgents,
} from "./aiHubModel";

// 문장은 사전에 있다(#6831). 제품과 같은 한국어 생성물로 키를 풀어 예전과 같은 문장을 단정한다.
const koCopy = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const ko = (key: string, values?: unknown) => (koCopy as (k: MessageKey, v?: unknown) => string)(key as MessageKey, values);
const koFm = koCopy as unknown as Parameters<typeof teamKeyCompany>[0];
const defaultAiUnsetSentence = (...args: Parameters<typeof unsetKey>) => ko(unsetKey(...args));
const usesKo = (...args: Parameters<typeof teamKeyFeatureUses>) => teamKeyFeatureUses(...args).map((key) => ko(key));

// AIH-6 (#3400): 「고르지 않으면」 문장이 코어 판정(resolveRow)과 서버 코드가 실제로 하는 일에서
// 어긋나지 않는지 고정한다.

const PRESENT: AiDefaultsTeamKey = { status: "present", name: "https://api.anthropic.com/v1", failed: false, modelCount: null };
const STATES: Record<AiDefaultsTeamKey["status"], AiDefaultsTeamKey> = {
  present: PRESENT,
  absent: { status: "absent" },
  mock: { status: "mock" },
  hidden: { status: "hidden" },
  loading: { status: "loading" },
  error: { status: "error" },
};

function input(teamKey: AiDefaultsTeamKey): AiDefaultsInput {
  return { accounts: [], teamKey, browserTab: false };
}

describe("기본 AI 표의 「고르지 않으면」 문장은 코어 판정과 같은 말을 한다", () => {
  it("여섯 줄이 코어 행 전부를 덮고 순서에 중복이 없다", () => {
    const ids = AI_HUB_DEFAULT_ROWS.map((row) => row.rowId).sort();
    expect(ids).toEqual(["appCommand", "guardrail", "localTerminal", "remoteWork", "summary", "teamAgent"]);
  });

  it("개인 줄: 코어가 말하는 기본값 동작이 문장에 들어 있다", () => {
    const localResolved = resolveRow("localTerminal", {}, input(PRESENT));
    expect(localResolved.state).toBe("ok");
    expect(localResolved.using).toBe(AI_DEFAULT_UNSET_LABEL.localTerminal);
    expect(defaultAiUnsetSentence("localTerminal", "present")).toContain(AI_DEFAULT_UNSET_LABEL.localTerminal);

    const remoteResolved = resolveRow("remoteWork", {}, input(PRESENT));
    expect(remoteResolved.state).toBe("ok");
    expect(remoteResolved.using).toBe(AI_DEFAULT_UNSET_LABEL.remoteWork);
    expect(defaultAiUnsetSentence("remoteWork", "present")).toBe("매번 어떤 계정을 쓸지 물어봐요.");
  });

  it("앱 명령: 코어가 막으면(팀 키 없음) 문장도 쓸 수 없다고 말한다", () => {
    for (const status of ["absent", "mock"] as const) {
      expect(resolveRow("appCommand", {}, input(STATES[status])).state).toBe("blocked");
      expect(defaultAiUnsetSentence("appCommand", status)).toContain("쓸 수 없어요");
    }
    expect(resolveRow("appCommand", {}, input(PRESENT)).state).toBe("ok");
    expect(defaultAiUnsetSentence("appCommand", "present")).toContain("팀 API 키");
  });

  it("팀 에이전트: 키가 없으면 코어처럼 답할 수 없거나 예시 답변, 내 구독은 쓰지 않는다", () => {
    const absent = resolveRow("teamAgent", {}, input(STATES.absent));
    expect(absent.state).toBe("blocked");
    expect(defaultAiUnsetSentence("teamAgent", "absent")).toContain("답할 수 없어요");
    const mock = resolveRow("teamAgent", {}, input(STATES.mock));
    expect(mock.using).toBe("예시 답변");
    expect(defaultAiUnsetSentence("teamAgent", "mock")).toContain("예시 답변");
    for (const status of ["absent", "mock", "present"] as const) {
      expect(defaultAiUnsetSentence("teamAgent", status)).toContain("내 구독은 쓰지 않아요");
    }
    // 키가 있으면 팀 API 키로 답한다.
    expect(defaultAiUnsetSentence("teamAgent", "present")).toContain("목록 맨 위의 팀 API 키");
  });

  it("첫 인사 · 채널 요약: 키가 없으면 코어 문장과 같고, 키가 있어도 채널 요약은 돌지 않는다고 말한다", () => {
    const coreAbsent = resolveRow("summary", {}, input(STATES.absent));
    expect(coreAbsent.state).toBe("fallback");
    const sentence = defaultAiUnsetSentence("summary", "absent");
    expect(sentence).toContain("요약은 만들지 않아요");
    expect(sentence).toContain("정해진 문구");
    const withKey = defaultAiUnsetSentence("summary", "present");
    expect(withKey).toContain("첫 인사는 목록 맨 위의 팀 API 키로");
    expect(withKey).toContain("채널 요약은 여기서 AI를 고를 때까지 만들지 않아요");
    // 채널 요약이 팀 키로 답한다는 말이 어디에도 없다.
    expect(withKey).not.toMatch(/채널 요약[^.]*팀 API 키로 (답|만들|나)/);
  });

  it("모르는 상태(hidden·loading·error)에서는 키가 있다 없다를 단정하지 않는다", () => {
    for (const status of ["hidden", "loading", "error"] as const) {
      expect(defaultAiUnsetSentence("teamAgent", status)).not.toContain("없어");
      expect(defaultAiUnsetSentence("summary", status)).not.toContain("없어");
    }
  });
});

describe("키 표의 보조 계산", () => {
  it("회사 이름: 아는 주소만 이름을 붙이고 모르는 주소는 주소 그대로", () => {
    expect(teamKeyCompany(koFm, "https://api.anthropic.com/v1")).toEqual({ name: "Anthropic", models: "Claude 모델" });
    expect(teamKeyCompany(koFm, "https://api.openai.com/v1")).toEqual({ name: "OpenAI", models: "GPT 모델" });
    expect(teamKeyCompany(koFm, "https://api.x.ai/v1")).toEqual({ name: "xAI", models: null });
    expect(teamKeyCompany(koFm, "https://gateway.corp.example/v1")).toEqual({ name: "gateway.corp.example", models: null });
  });

  it("회사 표식: 정해진 주소의 호스트로만 고르고, 표식이 없는 회사와 비슷한 주소는 null 이다(#8030)", () => {
    expect(teamKeyLogoTool("https://api.anthropic.com/v1")).toBe("claude");
    expect(teamKeyLogoTool("https://api.x.ai/v1")).toBe("grok");
    for (const url of [
      "https://api.openai.com/v1",
      "https://openrouter.ai/api/v1",
      "https://api.anthropic.com.corp.example/v1",
      "https://gateway.corp.example/api.x.ai/v1",
      "",
    ]) {
      expect(teamKeyLogoTool(url), url).toBeNull();
    }
  });

  it("쓰는 곳: 맨 위 키는 고르지 않은 기능을 모두 받고, 채널 요약은 고른 자리에서만 돈다", () => {
    expect(usesKo(0, { teamAgent: null, summary: null })).toEqual([
      "말로 앱 설정 바꾸기",
      "팀 에이전트의 답",
      "첫 인사",
    ]);
    expect(usesKo(1, { teamAgent: null, summary: null })).toEqual([]);
    expect(usesKo(1, { teamAgent: 1, summary: 1 })).toEqual(["팀 에이전트의 답", "첫 인사", "채널 요약"]);
    // 줄을 다른 자리로 옮기면 맨 위 키는 그 기능을 잃는다.
    expect(usesKo(0, { teamAgent: 1, summary: 1 })).toEqual(["말로 앱 설정 바꾸기"]);
    expect(usesKo(0, { teamAgent: 0, summary: 0 })).toContain("채널 요약");
  });
});

describe("사전으로 옮긴 문장 (#6831)", () => {
  it("쓰는 에이전트 줄은 예전처럼 둘까지 이름을 대고 나머지는 수로 말한다", () => {
    expect(teamKeyUsedByAgents([])).toBeNull();
    const line = (names: string[]) => {
      const ref = teamKeyUsedByAgents(names)!;
      return ko(ref.key, ref.values);
    };
    expect(line(["oort"])).toBe("@oort");
    expect(line(["oort", "hermes"])).toBe("@oort, @hermes");
    expect(line(["oort", "hermes", "a", "b"])).toBe("@oort, @hermes 외 2명");
  });

  it("다음 단계 카드가 부르는 줄 이름(한국어 다리)은 표의 줄 이름과 같다", () => {
    expect(ko(aiDefaultFeatureRow("teamAgent").featureKey)).toBe(AI_TEAM_AGENT_ROW_NAME_KO);
  });
});

describe("문구 규칙", () => {
  it("옛 말·줄표·티켓 번호가 없다", () => {
    const rows: AiDefaultRowId[] = AI_HUB_DEFAULT_ROWS.map((row) => row.rowId);
    const texts: string[] = [];
    const walk = (value: unknown) => {
      if (typeof value === "string") texts.push(value);
      else if (typeof value === "object" && value !== null) Object.values(value).forEach(walk);
    };
    walk(AI_TEAM_KEYS_KEYS);
    for (let i = 0; i < texts.length; i += 1) texts[i] = ko(texts[i]!);
    for (const row of AI_HUB_DEFAULT_ROWS) texts.push(ko(row.featureKey), ko(row.hintKey), ko(row.servesTextKey));
    expect(texts).toContain("아직 팀 API 키가 없어요. 팀 에이전트가 답하려면 API 키가 필요해요.");
    for (const id of rows) {
      for (const status of Object.keys(STATES) as AiDefaultsTeamKey["status"][]) texts.push(defaultAiUnsetSentence(id, status));
    }
    for (const text of texts) {
      expect(findLegacyTerms(text), text).toEqual([]);
      expect(text, text).not.toMatch(/[—–]/);
      expect(text, text).not.toMatch(/#\d{3,}/);
    }
  });
});

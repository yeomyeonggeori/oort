import { describe, expect, it } from "vitest";
import { createMessageService } from "../../i18n";
import { catalog as enUS } from "../../i18n/generated/en-US";
import { catalog as koKR } from "../../i18n/generated/ko-KR";
import { LOCAL_TOOL_IDS, type LocalToolProbe } from "../hostedAgents/detect";
import {
  CODING_TOOL_TOKEN_ENV_VAR,
  codingToolsCardState,
  ONBOARDING_CODING_TOOL_LIST,
  ONBOARDING_CODING_TOOLS,
} from "./codingTools";

const SECRET_LIKE_PATTERNS: readonly { name: string; re: RegExp }[] = [
  { name: "oort dev token prefix", re: /\boort_(?:dev|pat|tok|secret|key)_[A-Za-z0-9_-]+/i },
  { name: "api key prefix", re: /\b(?:sk|pk|xai|ghp|gho|pat)-[A-Za-z0-9_-]{8,}/ },
  { name: "inline bearer secret", re: /Bearer\s+(?!\$\{OORT_TOKEN\})[A-Za-z0-9._~+/-]{8,}/ },
  { name: "jwt shape", re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ },
  { name: "cli header flag with secret", re: /(?:^|\s)(?:-H|--header)\s/ },
  { name: "password assignment", re: /(?:password|passwd|secret|token)\s*=\s*['"]?[A-Za-z0-9_-]{6,}/i },
];

describe("온보딩 O3 코딩 도구 단일 표 (#7438)", () => {
  it("도구 목록은 LOCAL_TOOL_IDS 네 줄 그대로이고 모든 공식 설치 안내 주소가 https다", () => {
    expect(ONBOARDING_CODING_TOOL_LIST.map((item) => item.id)).toEqual([...LOCAL_TOOL_IDS]);
    for (const id of LOCAL_TOOL_IDS) {
      expect(ONBOARDING_CODING_TOOLS[id].guideUrl).toMatch(/^https:\/\//);
    }
  });

  it("확인된 도구(claude · codex)만 복사 키를 갖고 미확인 도구(grok · antigravity)는 null이다", () => {
    expect(ONBOARDING_CODING_TOOLS.claude.copy).toEqual({
      commandKey: "onboarding.access.commandClaude",
      promptKey: "onboarding.access.promptWithoutCli",
    });
    expect(ONBOARDING_CODING_TOOLS.codex.copy).toEqual({
      commandKey: "onboarding.access.commandCodex",
      promptKey: "onboarding.access.promptWithoutCli",
    });
    expect(ONBOARDING_CODING_TOOLS.grok.copy).toBeNull();
    expect(ONBOARDING_CODING_TOOLS.antigravity.copy).toBeNull();
  });

  it("복사되는 글(도구 넷 × 명령 · 프롬프트 × 한국어 · 영어) 어디에도 비밀 값 모양이 0건이다", () => {
    const services = [
      { locale: "ko-KR", svc: createMessageService({ messageLocale: "ko-KR", catalog: koKR }) },
      { locale: "en-US", svc: createMessageService({ messageLocale: "en-US", catalog: enUS }) },
    ] as const;

    let checkedTexts = 0;
    for (const id of LOCAL_TOOL_IDS) {
      const copy = ONBOARDING_CODING_TOOLS[id].copy;
      if (copy === null) continue;
      for (const { locale, svc } of services) {
        const command = svc.formatMessage(copy.commandKey);
        const prompt = svc.formatMessage(copy.promptKey, { envVar: CODING_TOOL_TOKEN_ENV_VAR });
        for (const text of [command, prompt]) {
          checkedTexts += 1;
          for (const rule of SECRET_LIKE_PATTERNS) {
            expect(text, `${id}/${locale} matched ${rule.name}`).not.toMatch(rule.re);
          }
          expect(text, `${id}/${locale} references OORT_TOKEN env var only`).toContain("OORT_TOKEN");
        }
      }
    }
    // claude · codex × (command · prompt) × (ko · en) = 8건 검사됨을 보장.
    expect(checkedTexts).toBe(8);
  });

  it("카드 상태 판정: 브라우저 · 찾는 중 · 못 읽음 · 넷 다 없음 · 됨을 가른다", () => {
    const noneInstalled: LocalToolProbe[] = LOCAL_TOOL_IDS.map((id) => ({
      id,
      installed: false,
      auth: "unknown",
    }));
    const oneInstalled: LocalToolProbe[] = LOCAL_TOOL_IDS.map((id) => ({
      id,
      installed: id === "claude",
      auth: "unknown",
    }));

    expect(
      codingToolsCardState({ desktop: false, scanning: false, failed: false, probes: null })
    ).toBe("browser");
    expect(
      codingToolsCardState({ desktop: true, scanning: true, failed: false, probes: null })
    ).toBe("scanning");
    expect(
      codingToolsCardState({ desktop: true, scanning: false, failed: true, probes: null })
    ).toBe("error");
    expect(
      codingToolsCardState({ desktop: true, scanning: false, failed: false, probes: null })
    ).toBe("error");
    expect(
      codingToolsCardState({ desktop: true, scanning: false, failed: false, probes: noneInstalled })
    ).toBe("empty");
    expect(
      codingToolsCardState({ desktop: true, scanning: false, failed: false, probes: oneInstalled })
    ).toBe("ready");
  });
});

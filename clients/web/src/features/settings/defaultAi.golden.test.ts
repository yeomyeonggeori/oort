import { describe, expect, it } from "vitest";
import { defaultAiFromWire, type TeamDefaultAiRow } from "@momo/core/features/settings/defaultAi";
import golden from "../../../../../docs/api/provider-default-ai.golden.json";

// 서버는 고르지 않은 줄에도 실제로 쓰는 것을 담아 답한다(#8097, ADR-0196 증보 2026-12-28). `isDefault`를 모르는 앱, 곧 이미
// 깔린 0.1.53도 그 줄을 「정해져 있음」으로 읽어야 한다. 읽는 함수는 0.1.53과 같은 코어의 `defaultAiFromWire`다. 골든은 코어
// 패키지 밖의 파일이라 웹 시험이 읽는다(`ambientMessage.golden.test.ts`와 같다). 서버 쪽 짝은 `routes/provider_default_ai.rs`다.

const HEAD: TeamDefaultAiRow = {
  linkPosition: 0,
  endpointLabel: "https://api.openai.com/v1",
  linkResolved: true,
  modelId: "gpt-6.2-sol",
};

describe("고르지 않은 기본 AI의 답을 앱이 읽는 법", () => {
  it("아무도 고르지 않아도 두 줄이 정해져 있다: 맨 위 팀 API 키와 실제로 나가는 모델 이름", () => {
    expect(defaultAiFromWire(golden.nothingPicked)).toEqual({ teamAgent: HEAD, summary: HEAD });
  });

  it("모르는 게이트웨이면 연결만 정해져 있고 모델 이름은 비어 있다", () => {
    const gateway: TeamDefaultAiRow = { ...HEAD, endpointLabel: "https://gateway.example/v1", modelId: null };
    expect(defaultAiFromWire(golden.nothingPickedOnAGateway)).toEqual({ teamAgent: gateway, summary: gateway });
  });

  it("팀 에이전트만 골랐으면 요약도 그 줄로 정해져 있다", () => {
    const picked: TeamDefaultAiRow = { ...HEAD, modelId: "gpt-5.4-codex" };
    expect(defaultAiFromWire(golden.onlyTheTeamAgentPicked)).toEqual({ teamAgent: picked, summary: picked });
  });
});

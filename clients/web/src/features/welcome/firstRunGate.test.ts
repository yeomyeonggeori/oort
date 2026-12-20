// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from "vitest";
import { FIRST_AGENT_STAGE_ORDER } from "./firstAgent";
import { markFreshSignup, clearFreshSignup } from "./freshSignup";
import {
  decideFirstRun,
  decideFirstRunForSession,
  firstRunStageOrder,
  holdKickoffForFreshSignup,
  peekKickoffSettled,
  resetKickoffHoldForTests,
  settleKickoffHold,
} from "./firstRunGate";
import { clearAllFirstAgentMarkers, writeFirstAgentMarker } from "./firstAgentStore";
import { clearOnboardingFlowStep, writeOnboardingFlowStep } from "./onboardingFlowStore";
import {
  clearPhoneLinkCardForTests,
  markPhoneLinkCardPending,
  readPhoneLinkCard,
} from "./phoneLinkCardStore";

const WS = "00000000-0000-7000-8000-000000000001";
const MEMBER = "00000000-0000-7000-8000-000000000101";

describe("first-run 게이트 순서", () => {
  beforeEach(() => {
    clearFreshSignup();
    resetKickoffHoldForTests();
    clearAllFirstAgentMarkers();
    clearOnboardingFlowStep();
  });

  it("렌더 순서는 온보딩(첫 에이전트) → 킥오프 홀드 → 앱이다(#6725, 폰은 게이트 단계가 아니다, #2818)", () => {
    expect(firstRunStageOrder()).toEqual(FIRST_AGENT_STAGE_ORDER);
    expect(firstRunStageOrder()).toEqual(["first-agent", "kickoff"]);
    expect(firstRunStageOrder()).not.toContain("phone-link");
    // 가입 직후(킥오프 홀드와 온보딩이 둘 다 걸림): 온보딩이 먼저 — 앱이 잠깐 보였다가 덮이지 않는다.
    expect(
      decideFirstRun({ kickoffSettled: false, firstAgentPending: true })
    ).toBe("first-agent");
    // 온보딩을 끝낸 뒤: 앱이 서고 킥오프는 그 안에서 돈다.
    expect(
      decideFirstRun({ kickoffSettled: false, firstAgentPending: false })
    ).toBe("kickoff-hold");
    expect(
      decideFirstRun({ kickoffSettled: true, firstAgentPending: true })
    ).toBe("first-agent");
    expect(
      decideFirstRun({ kickoffSettled: true, firstAgentPending: false })
    ).toBe("app");
  });

  it("멈춘 장이 남아 있으면 그 장의 표지와 상관없이 온보딩이 선다(이어 하기, #6725)", () => {
    expect(decideFirstRunForSession({ workspaceId: WS })).toBe("app");
    writeFirstAgentMarker(WS, "done");
    writeOnboardingFlowStep("local-agent");
    expect(decideFirstRunForSession({ workspaceId: WS })).toBe("first-agent");
    clearOnboardingFlowStep();
    expect(decideFirstRunForSession({ workspaceId: WS })).toBe("app");
  });

  it("폰 카드가 pending 이어도 첫 에이전트 뒤에는 곧장 앱이다(ADR-0193 D7)", () => {
    markPhoneLinkCardPending(WS);
    expect(readPhoneLinkCard(WS)).toBe("pending");
    expect(decideFirstRunForSession({ workspaceId: WS })).toBe("app");
    clearPhoneLinkCardForTests(WS);
  });

  it("홀드는 settle 전까지 앱을 연다", () => {
    markFreshSignup({ workspaceId: WS, memberId: MEMBER });
    holdKickoffForFreshSignup();
    expect(peekKickoffSettled()).toBe(false);
    settleKickoffHold();
    expect(peekKickoffSettled()).toBe(true);
  });
});

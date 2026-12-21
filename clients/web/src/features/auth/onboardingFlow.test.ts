import { describe, expect, it } from "vitest";
import {
  initialOnboarding,
  initialOwnerOnboardingStage,
  nextOwnerOnboardingStage,
  ownerOnboardingProgressLabel,
  ownerOnboardingTotalSteps,
  OWNER_ONBOARDING_MOUNTED,
  OWNER_ONBOARDING_STAGES,
  resolveOwnerOnboardingStage,
  transitionFor,
} from "./onboardingFlow";

describe("onboarding first step (ADR-0193 D7)", () => {
  it("opens on D0 when nothing is stored and no link opened the window", () => {
    expect(
      initialOnboarding({ hasStoredServer: false, hasInvitePrefill: false })
    ).toBe("welcome");
  });

  it("skips D0 onto D1 when a server is already stored", () => {
    expect(
      initialOnboarding({ hasStoredServer: true, hasInvitePrefill: false })
    ).toBe("sign-in");
  });

  it("skips D0 onto D1′ when an invite link opened the window, stored server or not", () => {
    expect(
      initialOnboarding({ hasStoredServer: true, hasInvitePrefill: true })
    ).toBe("join");
    expect(
      initialOnboarding({ hasStoredServer: false, hasInvitePrefill: true })
    ).toBe("join");
  });
});

describe("owner onboarding stages (ADR-0185)", () => {
  // 2026-12-10 증보(ADR-0185 §5-2 해석, #6840): 「전체 스텝」은 들어오기 안의 첫 주인 단계 수다.
  // 초대 · 팀 AI는 첫 대화의 시작 카드로 내려가 그 수는 1이다. 옛 「= 3」 단정이 재던 것(단계 표 · 카운터 ·
  // 첫 단계 · 다음 단계)을 같은 함수로 새 값에서 다시 잰다.
  it("totalSteps_is_1: 들어오기 안의 첫 주인 단계는 워크스페이스 · 내 이름 하나", () => {
    expect(ownerOnboardingTotalSteps()).toBe(1);
    expect(OWNER_ONBOARDING_STAGES).toHaveLength(1);
    expect(OWNER_ONBOARDING_STAGES).toEqual(["workspace-profile"]);
    expect(ownerOnboardingProgressLabel("workspace-profile")).toBe("1/1");
    expect(initialOwnerOnboardingStage()).toBe("workspace-profile");
    expect(OWNER_ONBOARDING_MOUNTED).toEqual(["workspace-profile"]);
    expect(resolveOwnerOnboardingStage(null)).toBe("workspace-profile");
    expect(nextOwnerOnboardingStage("workspace-profile")).toBeNull();
  });

  it("초대 · 팀 AI는 단계 목록에 없다(시작 카드로 내려감) — 옛 표지 값은 단계로 읽히지 않는다", () => {
    expect(OWNER_ONBOARDING_STAGES as readonly string[]).not.toContain("invite");
    expect(OWNER_ONBOARDING_STAGES as readonly string[]).not.toContain("team-ai");
    expect(OWNER_ONBOARDING_MOUNTED as readonly string[]).not.toContain("invite");
    expect(OWNER_ONBOARDING_MOUNTED as readonly string[]).not.toContain("team-ai");
    // 앞 판이 남긴 대기 표지가 「invite」여도 S1(첫 단계)로 접힌다 — 화면 전체의 초대 장은 다시 서지 않는다.
    expect(resolveOwnerOnboardingStage("invite")).toBe("workspace-profile");
    expect(resolveOwnerOnboardingStage("team-ai")).toBe("workspace-profile");
  });
});


describe("onboarding transitions (ADR-0193 D11)", () => {
  it("uses mask-reveal out of D0 and back into it", () => {
    expect(transitionFor("welcome", "sign-in", false)).toEqual({
      effect: "mask-reveal-down",
      direction: "forward",
    });
    expect(transitionFor("welcome", "join", false)).toEqual({
      effect: "mask-reveal-down",
      direction: "forward",
    });
    expect(transitionFor("sign-in", "welcome", false)).toEqual({
      effect: "mask-reveal-up",
      direction: "backward",
    });
  });

  it("uses line-slide between D1 and D1′", () => {
    expect(transitionFor("join", "sign-in", false).effect).toBe("line-slide");
    expect(transitionFor("sign-in", "join", false).effect).toBe("line-slide");
  });

  it("drops motion when the person asked for less of it, and on a no-op move", () => {
    expect(transitionFor("welcome", "sign-in", true).effect).toBe("none");
    expect(transitionFor("sign-in", "join", true).effect).toBe("none");
    expect(transitionFor("join", "join", false).effect).toBe("none");
  });
});

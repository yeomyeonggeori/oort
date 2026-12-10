// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";
import {
  clearOwnerOnboardingFlag,
  clearOwnerOnboardingPending,
  finishOwnerOnboardingInvite,
  hasOwnerOnboardingFlag,
  hasOwnerOnboardingSettingsDoor,
  markOwnerOnboardingPending,
  ownerOnboardingIsPending,
  ownerOnboardingShouldMount,
  OWNER_ONBOARDING_KEY,
  readOwnerOnboardingStage,
  recordOwnerOnboardingSettingsSave,
  resetOwnerOnboardingLoadState,
} from "./ownerOnboardingStore";
import { readS1Draft, writeS1Draft } from "./s1Draft";

afterEach(() => {
  clearOwnerOnboardingPending();
});

describe("owner onboarding pending flags", () => {
  // 2026-12-10 증보(#6840): 초대 · 팀 AI 단계가 첫 대화의 시작 카드로 내려가 표지는 S1 하나다. 옛 시험이
  // 재던 「claim이 표지를 찍는다 · S1을 끝내면 대기가 풀린다 · 끝냄이 이번 실행을 닫는다」를 새 꼴로 잰다.
  it("starts with the S1 flag only; finishing S1 clears pending", () => {
    expect(ownerOnboardingIsPending()).toBe(false);
    markOwnerOnboardingPending();
    expect(ownerOnboardingIsPending()).toBe(true);
    expect(readOwnerOnboardingStage()).toBe("workspace-profile");
    expect(hasOwnerOnboardingFlag("workspace-profile")).toBe(true);
    expect(sessionStorage.getItem(OWNER_ONBOARDING_KEY)).toBe(
      JSON.stringify({ "workspace-profile": true })
    );
    clearOwnerOnboardingFlag("workspace-profile");
    finishOwnerOnboardingInvite();
    expect(ownerOnboardingIsPending()).toBe(false);
    expect(readOwnerOnboardingStage()).toBeNull();
    expect(sessionStorage.getItem(OWNER_ONBOARDING_KEY)).toBeNull();
  });

  it("finishing the claim path keeps a skipped S1 for the next load", () => {
    markOwnerOnboardingPending();
    finishOwnerOnboardingInvite();
    expect(hasOwnerOnboardingFlag("workspace-profile")).toBe(true);
    expect(readOwnerOnboardingStage()).toBe("workspace-profile");
    expect(ownerOnboardingShouldMount()).toBe(false);
    resetOwnerOnboardingLoadState();
    expect(ownerOnboardingShouldMount()).toBe(true);
  });

  it("flags an older build left (invite · team-ai) do not re-open onboarding and drop on the next write", () => {
    // 앞 판: S1을 끝내고 초대 장에서 앱을 껐다.
    sessionStorage.setItem(OWNER_ONBOARDING_KEY, JSON.stringify({ invite: true, "team-ai": true }));
    expect(readOwnerOnboardingStage()).toBeNull();
    expect(ownerOnboardingIsPending()).toBe(false);
    expect(ownerOnboardingShouldMount()).toBe(false);
    // 앞 판: S1을 건너뛰고 초대 장에 있었다 → S1만 다시 묻는다.
    sessionStorage.setItem(
      OWNER_ONBOARDING_KEY,
      JSON.stringify({ "workspace-profile": true, invite: true, "team-ai": true })
    );
    expect(readOwnerOnboardingStage()).toBe("workspace-profile");
    finishOwnerOnboardingInvite();
    expect(sessionStorage.getItem(OWNER_ONBOARDING_KEY)).toBe(
      JSON.stringify({ "workspace-profile": true })
    );
  });

  it("legacy string values still resume the matching stage", () => {
    sessionStorage.setItem(OWNER_ONBOARDING_KEY, "workspace-profile");
    expect(readOwnerOnboardingStage()).toBe("workspace-profile");
    expect(hasOwnerOnboardingFlag("workspace-profile")).toBe(true);
    // 내려간 단계의 옛 글자 값은 단계가 아니다.
    sessionStorage.setItem(OWNER_ONBOARDING_KEY, "invite");
    expect(readOwnerOnboardingStage()).toBeNull();
  });

  it("clears workspace-profile only after both settings doors succeed", () => {
    markOwnerOnboardingPending();
    recordOwnerOnboardingSettingsSave("workspace");
    expect(hasOwnerOnboardingFlag("workspace-profile")).toBe(true);
    expect(hasOwnerOnboardingSettingsDoor("workspace")).toBe(true);
    recordOwnerOnboardingSettingsSave("profile");
    expect(hasOwnerOnboardingFlag("workspace-profile")).toBe(false);
  });

  it("does not write settings flags when onboarding is not pending (N-R3-2)", () => {
    recordOwnerOnboardingSettingsSave("profile");
    expect(sessionStorage.getItem(OWNER_ONBOARDING_KEY)).toBeNull();
    expect(hasOwnerOnboardingSettingsDoor("profile")).toBe(false);
  });

  it("drops leftover settings-door flags when S1 completes (N-R3-2 residue)", () => {
    markOwnerOnboardingPending();
    recordOwnerOnboardingSettingsSave("profile");
    expect(hasOwnerOnboardingSettingsDoor("profile")).toBe(true);
    clearOwnerOnboardingFlag("workspace-profile");
    expect(hasOwnerOnboardingSettingsDoor("profile")).toBe(false);
    expect(sessionStorage.getItem(OWNER_ONBOARDING_KEY)).toBeNull();
  });

  it("both settings doors succeeding remove the door flags from the marker", () => {
    markOwnerOnboardingPending();
    recordOwnerOnboardingSettingsSave("workspace");
    recordOwnerOnboardingSettingsSave("profile");
    expect(hasOwnerOnboardingFlag("workspace-profile")).toBe(false);
    expect(hasOwnerOnboardingSettingsDoor("workspace")).toBe(false);
    expect(hasOwnerOnboardingSettingsDoor("profile")).toBe(false);
    expect(sessionStorage.getItem(OWNER_ONBOARDING_KEY)).toBeNull();
  });

  it("settings save clears the matching S1 draft fields (H-R3-1)", () => {
    markOwnerOnboardingPending();
    writeS1Draft({
      workspaceName: "여명거리",
      displayName: "한지후",
      handle: "jihu",
    });
    recordOwnerOnboardingSettingsSave("profile");
    expect(readS1Draft()).toEqual({
      workspaceName: "여명거리",
      displayName: "",
      handle: "",
    });
    recordOwnerOnboardingSettingsSave("workspace");
    expect(readS1Draft()).toBeNull();
    expect(hasOwnerOnboardingFlag("workspace-profile")).toBe(false);
  });
});

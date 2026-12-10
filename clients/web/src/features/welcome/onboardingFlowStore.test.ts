// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoginResponse } from "@momo/core/lib/api";
import { applyLogin, clearSession } from "@/lib/session";
import { clearDurableForCurrentAccount } from "@/features/onboarding/durableSlot";
import {
  clearAllFirstAgentMarkers,
  firstAgentIsPending,
  markFirstAgentPending,
  resetFirstAgentPendingMemory,
  writeFirstAgentMarker,
} from "./firstAgentStore";
import { peekFreshSignup } from "./freshSignup";
import { recordLoginFirstRun } from "./freshSignupFirstRun";
import { decideFirstRunForSession } from "./firstRunGate";
import {
  clearOnboardingFlowStep,
  markOnboardingSeenOnThisDevice,
  ONBOARDING_DEVICE_SEEN_SLOT,
  onboardingSeenOnThisDevice,
  readOnboardingFlowStep,
  shouldOfferOnboardingAfterLogin,
  writeOnboardingFlowStep,
} from "./onboardingFlowStore";
import { readPhoneLinkCard } from "./phoneLinkCardStore";

// =============================================================================
// 들어온 뒤 온보딩의 저장 (#6725): 이어 하기 · 계정마다 따로 · 이 기기의 「본 것」 표지 ·
// 맥 앱 로그인 규칙 · 막힌 저장소.
// =============================================================================

const WS = "00000000-0000-7000-8000-000000000001";
const WS2 = "00000000-0000-7000-8000-000000000002";
const ME = "00000000-0000-7000-8000-000000000101";
const OTHER = "00000000-0000-7000-8000-000000000102";

function sessionFor(memberId: string, workspaceId = WS): LoginResponse {
  return {
    accessToken: "test-only-not-a-credential",
    refreshToken: "test-only-not-a-credential",
    member: { id: memberId, workspaceId, kind: "human", displayName: "한지후", handle: "demo" },
    realtimeWebSocketUrl: "ws://test.invalid/connection/websocket",
  };
}

function login(memberId: string, workspaceId = WS): LoginResponse {
  const response = sessionFor(memberId, workspaceId);
  applyLogin(response);
  return response;
}

/** 앱 종료 → 재실행: 탭 단위 저장소는 사라지고 localStorage만 남는다. */
function restartApp(): void {
  sessionStorage.clear();
  resetFirstAgentPendingMemory();
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  clearAllFirstAgentMarkers();
});

afterEach(() => {
  vi.restoreAllMocks();
  clearOnboardingFlowStep();
  clearAllFirstAgentMarkers();
  clearSession();
  localStorage.clear();
  sessionStorage.clear();
});

describe("이어 하기 — 멈춘 장 (#6725)", () => {
  it("재시작 뒤에도 멈춘 장이 남고, 계정을 바꾸면 앞 계정의 값이 보이지 않는다", () => {
    login(ME);
    writeOnboardingFlowStep("local-agent");
    restartApp();
    expect(readOnboardingFlowStep()).toBe("local-agent");

    // 다른 계정(같은 워크스페이스의 다른 사람 · 다른 워크스페이스)에는 보이지 않는다.
    login(OTHER);
    expect(readOnboardingFlowStep()).toBeNull();
    expect(decideFirstRunForSession({ workspaceId: WS })).toBe("app");
    login(ME, WS2);
    expect(readOnboardingFlowStep()).toBeNull();

    // 원래 계정으로 돌아오면 그대로다.
    login(ME);
    expect(readOnboardingFlowStep()).toBe("local-agent");
    expect(decideFirstRunForSession({ workspaceId: WS })).toBe("first-agent");
  });

  it("끝냄 · 건너뜀 표지는 워크스페이스마다 따로다", () => {
    login(ME);
    markFirstAgentPending(WS);
    writeFirstAgentMarker(WS, "skipped");
    expect(firstAgentIsPending(WS)).toBe(false);
    login(ME, WS2);
    markFirstAgentPending(WS2);
    expect(firstAgentIsPending(WS2)).toBe(true);
  });

  it("로그아웃(이 기기에서 내 흔적 지우기)은 멈춘 장을 지우지만 이 기기의 「본 것」 표지는 남긴다", () => {
    login(ME);
    writeOnboardingFlowStep("local-agent");
    markOnboardingSeenOnThisDevice();
    clearDurableForCurrentAccount();
    expect(readOnboardingFlowStep()).toBeNull();
    expect(localStorage.getItem(ONBOARDING_DEVICE_SEEN_SLOT)).toBe("1");
    expect(onboardingSeenOnThisDevice()).toBe(true);
  });
});

describe("이미 계정이 있는 사람의 로그인 규칙 (#6725)", () => {
  it("맥 앱 + 이 기기에 표지 없음일 때만 선다", () => {
    expect(shouldOfferOnboardingAfterLogin({ desktop: true, seenOnThisDevice: false })).toBe(true);
    expect(shouldOfferOnboardingAfterLogin({ desktop: true, seenOnThisDevice: true })).toBe(false);
    expect(shouldOfferOnboardingAfterLogin({ desktop: false, seenOnThisDevice: false })).toBe(false);
    expect(shouldOfferOnboardingAfterLogin({ desktop: false, seenOnThisDevice: true })).toBe(false);
  });

  it("맥 앱 로그인 성공 · 표지 없음 → 온보딩 대기 표지 하나만(가입 직후의 폰 카드 · 킥오프는 없다)", () => {
    const session = login(ME);
    expect(recordLoginFirstRun(session, { desktop: true })).toBe(true);
    expect(firstAgentIsPending(WS)).toBe(true);
    expect(decideFirstRunForSession({ workspaceId: WS })).toBe("first-agent");
    expect(peekFreshSignup()).toBeNull();
    expect(readPhoneLinkCard(WS)).toBeNull();
  });

  it("이 기기에 「본 것」 표지가 있으면 맥 앱 로그인에도 서지 않는다", () => {
    const session = login(ME);
    markOnboardingSeenOnThisDevice();
    expect(recordLoginFirstRun(session, { desktop: true })).toBe(false);
    expect(firstAgentIsPending(WS)).toBe(false);
    expect(decideFirstRunForSession({ workspaceId: WS })).toBe("app");
  });

  it("브라우저 로그인에는 서지 않는다", () => {
    const session = login(ME);
    expect(recordLoginFirstRun(session, { desktop: false })).toBe(false);
    expect(firstAgentIsPending(WS)).toBe(false);
  });
});

describe("저장소를 못 쓸 때 (#6725)", () => {
  it("대기 표지를 쓰지 못해도 이번 실행에서는 온보딩이 서고, 끝내면 내려간다", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "QuotaExceededError");
    });
    markFirstAgentPending(WS);
    expect(firstAgentIsPending(WS)).toBe(true);
    expect(decideFirstRunForSession({ workspaceId: WS })).toBe("first-agent");
    // 다른 워크스페이스에는 새지 않는다.
    expect(firstAgentIsPending(WS2)).toBe(false);
    // 「본 것」 표지도 쓰지 못한다: 다음 로그인에서 다시 설 수 있다.
    markOnboardingSeenOnThisDevice();
    expect(onboardingSeenOnThisDevice()).toBe(false);

    writeFirstAgentMarker(WS, "skipped");
    expect(firstAgentIsPending(WS)).toBe(false);
  });

  it("계정을 바꾸면 이번 실행 몫의 대기 표지도 비운다", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "QuotaExceededError");
    });
    markFirstAgentPending(WS);
    expect(firstAgentIsPending(WS)).toBe(true);
    resetFirstAgentPendingMemory();
    expect(firstAgentIsPending(WS)).toBe(false);
  });
});

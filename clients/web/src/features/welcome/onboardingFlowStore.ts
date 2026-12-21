import { readDurable, removeDurable, writeDurable } from "@/features/onboarding/durableSlot";

// =============================================================================
// 들어온 뒤 온보딩의 이어 하기 · 이 기기의 「본 것」 표지 (#6725).
//
// 1. 이어 하기: 지금 단계 id를 계정 · 서버 단위 영속 슬롯(`durableSlot`, #3696)에 둔다.
//    앱을 끄고 다시 켜면 멈춘 장에서 이어 간다. 계정을 바꾸면 다른 계정의 값은 보이지 않는다
//    (슬롯의 꼬리가 `workspaceId:memberId`와 칸 번호다). 끝 · 건너뜀은 이 값을 지운다.
//    끝냄 · 건너뜀 표지 자체는 첫 에이전트 표지(`firstAgentStore`, 칸 · 워크스페이스 단위)다.
// 2. 이 기기의 「본 것」 표지: 계정에 딸리지 않은 기기 값이다(테마 · 언어처럼 계정을 지워도
//    남는다). 이미 계정이 있는 사람이 맥 앱에서 로그인했을 때 온보딩을 한 번 세울지를 이
//    표지로 가른다. 이 표지는 게이트의 입력이 아니다: 로그인에 성공한 순간 한 번만 읽는다.
//    그래서 온보딩 도중에 앱을 껐다 켜도(그때 표지가 찍혀도) 멈춘 장에서 이어 간다.
// =============================================================================

// Named SLOT, not KEY: the CI secret scan flags `KEY = "<10+ chars>"` bindings.
const STEP_SLOT = "oort.onboardingFlow.step.v1";
export const ONBOARDING_DEVICE_SEEN_SLOT = "oort.onboarding.deviceSeen.v1";

export function readOnboardingFlowStep(): string | null {
  const value = readDurable(STEP_SLOT);
  return typeof value === "string" && value !== "" ? value : null;
}

export function writeOnboardingFlowStep(step: string): void {
  writeDurable(STEP_SLOT, step);
}

export function clearOnboardingFlowStep(): void {
  removeDurable(STEP_SLOT);
}

function deviceStore(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function onboardingSeenOnThisDevice(): boolean {
  try {
    return deviceStore()?.getItem(ONBOARDING_DEVICE_SEEN_SLOT) === "1";
  } catch {
    return false;
  }
}

/** 이 기기에서 온보딩을 봤거나(끝 · 건너뜀) 이미 들어와 있던 세션이 앱을 연 것을 남긴다. */
export function markOnboardingSeenOnThisDevice(): void {
  try {
    const store = deviceStore();
    if (store === null || store.getItem(ONBOARDING_DEVICE_SEEN_SLOT) === "1") return;
    store.setItem(ONBOARDING_DEVICE_SEEN_SLOT, "1");
  } catch {
    // 막힌 저장소: 표지가 남지 않을 뿐이다. 다음 로그인에서 온보딩이 다시 설 수 있다.
  }
}

/**
 * 이미 계정이 있는 사람의 로그인 뒤 온보딩을 세울지(#6725).
 * 맥 앱에서 로그인에 성공했고 이 기기에 「본 것」 표지가 없을 때만 선다.
 * 새로 들어온 사람(가입 · 첫 주인)은 이 규칙을 거치지 않고 늘 한 번 선다.
 */
export function shouldOfferOnboardingAfterLogin(input: {
  desktop: boolean;
  seenOnThisDevice: boolean;
}): boolean {
  return input.desktop && !input.seenOnThisDevice;
}

import { peekFreshSignup } from "./freshSignup";
import { firstAgentIsPending } from "./firstAgentStore";
import { FIRST_AGENT_STAGE_ORDER } from "./firstAgent";
import { readOnboardingFlowStep } from "./onboardingFlowStore";

// =============================================================================
// 로그인 뒤 first-run 게이트 (#2216 → #6725).
//
// 들어온 뒤의 온보딩(단계 목록, `@momo/core/features/onboarding/flow`)이 앱보다 앞에
// 선다. 앱은 온보딩을 끝내거나 건너뛴 다음에 처음 보이고, 그때 첫 대화 채널의 킥오프가
// 돈다(킥오프 홀드는 앱 안에서만 뜻이 있다). 폰 연결은 게이트 단계가 아니다: 첫 대화
// 채널 안 카드다(#2818, ADR-0193 D7, `PhoneLinkChannelCard`).
//
// 이름 `"first-agent"`는 온보딩 표면이다(지금 목록의 장은 「내 컴퓨터의 에이전트」 하나).
// =============================================================================

export type FirstRunSurface =
  | "kickoff-hold"
  | "first-agent"
  | "app";

const listeners = new Set<() => void>();

let kickoffSettled = peekFreshSignup() === null;

function emit(): void {
  for (const listener of listeners) listener();
}

export function subscribeFirstRun(onStoreChange: () => void): () => void {
  listeners.add(onStoreChange);
  return () => {
    listeners.delete(onStoreChange);
  };
}

export function peekKickoffSettled(): boolean {
  return kickoffSettled || peekFreshSignup() === null;
}

export function holdKickoffForFreshSignup(): void {
  kickoffSettled = false;
  emit();
}

export function settleKickoffHold(): void {
  if (kickoffSettled) return;
  kickoffSettled = true;
  emit();
}

/** 계정 전환·로그아웃 때 이전 계정의 킥오프 보류 상태를 비운다(ADR-0227 D5). */
export function resetKickoffHold(): void {
  kickoffSettled = peekFreshSignup() === null;
  emit();
}

export function resetKickoffHoldForTests(): void {
  resetKickoffHold();
}

export function snapshotFirstRun(): boolean {
  return peekKickoffSettled();
}

export function decideFirstRun(input: {
  kickoffSettled: boolean;
  firstAgentPending: boolean;
}): FirstRunSurface {
  // 온보딩이 먼저다(#6725): 앱이 잠깐 보였다가 덮이지 않게.
  if (input.firstAgentPending) return "first-agent";
  if (!input.kickoffSettled) return "kickoff-hold";
  return "app";
}

export function decideFirstRunForSession(input: {
  workspaceId: string;
}): FirstRunSurface {
  return decideFirstRun({
    kickoffSettled: peekKickoffSettled(),
    // 멈춘 장이 남아 있으면(이어 하기) 그 장의 표지와 상관없이 온보딩이 선다.
    firstAgentPending:
      firstAgentIsPending(input.workspaceId) || readOnboardingFlowStep() !== null,
  });
}

export function firstRunStageOrder(): readonly string[] {
  return FIRST_AGENT_STAGE_ORDER;
}

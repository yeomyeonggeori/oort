import type { LoginResponse } from "@momo/core/lib/api";
import { markFirstAgentPending } from "./firstAgentStore";
import { markFreshSignup } from "./freshSignup";
import { holdKickoffForFreshSignup } from "./firstRunGate";
import { onboardingSeenOnThisDevice, shouldOfferOnboardingAfterLogin } from "./onboardingFlowStore";
import { markPhoneLinkCardPending } from "./phoneLinkCardStore";
import { markStartCardsPending } from "./startCardsStore";
import { IS_TAURI } from "@/lib/env";

// =============================================================================
// first-run 마커 기록 (#2301). 이미 계정이 있는 사람의 맥 앱 로그인도 여기서(#6725).
//
// 로그인 뒤 first-run 이 읽는 마커는 넷이고(폰 연결 카드는 게이트가 아니라 첫 대화
// 채널이 읽는다, #2818), 쓰는 곳은
// invite-join(ConnectPage)과 셀프호스트 claim(ClaimPage) 둘이다. 두 경로가 이
// 파일의 함수 하나를 부른다 — claim 이 markFreshSignup 하나만 찍어 kickoff-hold ·
// first-agent · phone-link 가 전부 스킵됐던 결함이 다시 갈라지지 않게. 순서는
// invite-join 이 처음 찍던 순서 그대로다.
// =============================================================================

/**
 * 모든 join 이 찍는 pending 둘: 폰 연결 카드(ADR-0180 D7 → ADR-0193 D7, 게이트가
 * 아니라 첫 대화 채널 카드) · 첫 에이전트(#2216).
 */
export function recordFirstRunPending(workspaceId: string): void {
  markPhoneLinkCardPending(workspaceId);
  markFirstAgentPending(workspaceId);
}

/**
 * 멤버가 새로 생긴 세션(invite-join `createdMember` · claim)이 찍는 넷.
 * 킥오프 홀드는 fresh-signup 마커와 짝이다 — `peekKickoffSettled()` 가 마커
 * 부재를 settled 로 읽으므로 홀드만 걸면 게이트는 홀드를 보지 못한다.
 */
export function recordFreshSignupFirstRun(session: LoginResponse): void {
  recordFirstRunPending(session.member.workspaceId);
  // 첫 대화의 시작 카드(#6840, ADR-0193 D26)는 새로 들어온 사람에게만 선다. 같은 링크로 다시 들어온
  // 기존 멤버(`createdMember=false`)와 로그인만 한 사람은 이 길을 지나지 않는다.
  markStartCardsPending(session.member.workspaceId);
  markFreshSignup({
    workspaceId: session.member.workspaceId,
    memberId: session.member.id,
  });
  holdKickoffForFreshSignup();
}

/**
 * 이미 계정이 있는 사람의 로그인 성공(#6725). 맥 앱이고 이 기기에 「본 것」 표지가 없을
 * 때만 온보딩 대기 표지 하나를 찍는다(가입 직후의 넷과 달리 폰 카드 · 킥오프는 없다).
 * 이미 로그인돼 있던 세션의 복원은 이 길을 지나지 않는다.
 *
 * @returns 규칙이 열렸는가(이 워크스페이스를 이미 끝냈거나 건너뛰었으면 대기 표지는 그대로 없다).
 */
export function recordLoginFirstRun(
  session: LoginResponse,
  env: { desktop: boolean } = { desktop: IS_TAURI }
): boolean {
  if (
    !shouldOfferOnboardingAfterLogin({
      desktop: env.desktop,
      seenOnThisDevice: onboardingSeenOnThisDevice(),
    })
  ) {
    return false;
  }
  markFirstAgentPending(session.member.workspaceId);
  return true;
}

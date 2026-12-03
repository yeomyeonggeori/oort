import { isDefaultWelcomeChannel } from "./welcomeKickoff";

// =============================================================================
// 「폰에서도」 채널 카드의 문장과 마운트 조건 (#2818, ADR-0193 D7).
// 컴포넌트는 `PhoneLinkChannelCard.tsx`, 상태 저장소는 `phoneLinkCardStore.ts`.
// 코메토의 말은 해요체 한 문장이고, 건너뛰기 문장은 재진입 위치를 말한다(D11).
// =============================================================================

export const PHONE_LINK_CARD_KEYS = {
  title: "connect.phoneLinkCard.title",
  detail: "connect.phoneLinkCard.detail",
  create: "connect.phoneLinkCard.create",
  later: "onboarding.inviteStage.later",
  openTitle: "connect.phoneLinkCard.openTitle",
  linkedTitle: "connect.phoneLinkCard.linkedTitle",
  linkedDetail: "connect.phoneLinkCard.linkedDetail",
  close: "common.action.close",
  settingsLink: "connect.phoneLinkCard.settingsLink",
} as const;

export const PHONE_LINK_SETTINGS_HREF = "/settings?section=devices";

/**
 * 마운트 여부는 ChatShell이 이 함수로 정한다: 첫 대화 채널
 * (기본 공개 채널)이고 킥오프가 끝났을 때만. 카드 자기 상태(대기·접힘·닫힘)는
 * 이 기기의 저장소가 정한다.
 */
export function shouldMountPhoneLinkCard(input: {
  channel: { kind?: string; name?: string } | null | undefined;
  kickoffPhase: string;
  kickoffSettled: boolean;
}): boolean {
  if (!input.channel) return false;
  if (!isDefaultWelcomeChannel(input.channel)) return false;
  // 킥오프 띠가 서 있는 동안(stage·backstop·exiting)과 그 판정 전(hold)에는
  // 서지 않는다. 오프너가 먼저다(이슈 Acceptance 「오프너 뒤」).
  return input.kickoffPhase === "hidden" && input.kickoffSettled;
}

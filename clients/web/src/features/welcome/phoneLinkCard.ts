// =============================================================================
// 「폰에서도」 채널 카드의 문장과 마운트 조건 (#2818, ADR-0193 D7).
// 컴포넌트는 `PhoneLinkChannelCard.tsx`, 상태 저장소는 `phoneLinkCardStore.ts`. 카드는 첫 대화의
// 「시작 카드」 묶음(`StartCards.tsx`, #6840 ADR-0193 D26) 안에 서고, 묶음이 서는 채널은
// `startCardsModel.ts`의 `shouldMountStartCards`가 정한다.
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

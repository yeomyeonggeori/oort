import {
  INVITE_CREATE_BUSY_KEY,
  INVITE_CREATE_LABEL_KEY,
} from "@/features/settings/inviteLabels";

// 코메토의 말(ADR-0193 D11 해요체 한 문장, brief D3). 발급 전은 대기, 발급 뒤는 기쁨.
export const S2_TITLE_KEY = "onboarding.inviteStage.title";
export const S2_DETAIL_KEY = "onboarding.inviteStage.detail";
export const S2_ISSUED_LINE_KEY = "onboarding.inviteStage.issued";
export const S2_TROUBLE_LINE_KEY = "onboarding.inviteStage.trouble";
/** 발급 카드 안의 작은 글씨(brief D3: 「해시만 보관」 문장은 카드 안으로 내린다). */
export const S2_CODE_NOTE_KEY =
  "onboarding.inviteStage.codeNote";
export const S2_PRIMARY_LABEL_KEY = INVITE_CREATE_LABEL_KEY;
export const S2_PRIMARY_BUSY_KEY = INVITE_CREATE_BUSY_KEY;
export const S2_SKIP_LABEL_KEY = "onboarding.inviteStage.later";
export const S2_SKIP_SENTENCE_KEY =
  "onboarding.inviteStage.skipNote";
export const S2_CONTINUE_LABEL_KEY = "auth.navigation.continue";
export const S2_OFFLINE_NOTE_ID = "onboarding-s2-offline-note";
export const S2_ISSUE_ERROR_ID = "onboarding-s2-issue-error";

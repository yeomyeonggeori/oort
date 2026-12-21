import type { MessageRef } from "@momo/core/i18n";

// 코메토의 말(ADR-0193 D11 해요체 한 문장, 시안 D2). 폼 라벨·오류는 합니다체 그대로다.
export const S1_TITLE_KEY = "onboarding.workspaceProfile.title";
export const S1_DETAIL_KEY = "onboarding.workspaceProfile.detail";
/** 이름 저장이 실패했을 때(당황). 배너의 합니다체 문장이 사정을 말한다. */
export const S1_TROUBLE_LINE_KEY = "onboarding.workspaceProfile.troubleLine";
/** 다른 곳에서 이름이 먼저 바뀌었을 때(409). 배너가 두 선택지를 말한다. */
export const S1_STALE_LINE_KEY = "onboarding.workspaceProfile.staleLine";
export const S1_PRIMARY_LABEL_KEY = "onboarding.workspaceProfile.saveName";
export const S1_PRIMARY_BUSY_KEY = "common.state.saving";
export const S1_PRIMARY_RETRY_KEY = "common.action.retry";
export const S1_SKIP_LABEL_KEY = "onboarding.workspaceProfile.skip";
/** 시드 이름이 남아 다시 뜬 S1(#3714)에만. 누르면 이 계정·서버에서 다시 묻지 않는다. */
export const S1_ACCEPT_DEFAULT_LABEL_KEY = "onboarding.workspaceProfile.acceptDefault";
/** 영속 선택이라 무엇이 그대로 남는지를 이름으로 말한다(#3714 design-review H1). */
export function s1AcceptDefaultNote(currentName: string | undefined): MessageRef<
  "onboarding.workspaceProfile.keepDefaultNote" | "onboarding.workspaceProfile.keepNamedDefaultNote"
> {
  const name = currentName?.trim() ?? "";
  return name === ""
    ? { key: "onboarding.workspaceProfile.keepDefaultNote" }
    : { key: "onboarding.workspaceProfile.keepNamedDefaultNote", values: { name } };
}
export const S1_REENTRY_KEY =
  "onboarding.workspaceProfile.reentry";
export const S1_FAILURE_KEY =
  "onboarding.workspaceProfile.saveFailed";
export const S1_KEEP_THEIRS_KEY = "onboarding.workspaceProfile.keepTheirs";
export const S1_KEEP_MINE_KEY = "onboarding.workspaceProfile.keepMine";
export const S1_OFFLINE_NOTE_ID = "onboarding-s1-offline-note";
export const S1_HANDLE_ERROR_ID = "onboarding-s1-handle-error";
export const S1_WORKSPACE_ERROR_ID = "onboarding-s1-workspace-error";
export const S1_DISPLAY_ERROR_ID = "onboarding-s1-display-error";
export const S1_STALE_MESSAGE_ID = "onboarding-s1-stale-message";
export const SEED_WORKSPACE_NAME = "momo Demo Workspace";
export const SEED_HANDLE = "demo";

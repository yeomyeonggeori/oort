/**
 * 웹 모달 공용 틀(`DialogContent` · `DialogBody`) ESLint 규칙의 줄어드는 허용 목록 (#7627).
 *
 * 이 목록은 **기존 미이관 파일만** 담는다. 새 파일을 더하지 않고, 화면 이관이 끝난 파일은
 * 이 목록에서 뺀다. `dialogContract.test.ts`가 목록의 모든 파일이 실제로 존재하고 아직
 * 규칙 위반 상태임을 검증하므로, 이관 뒤 목록을 비우지 않으면 시험이 빨개진다.
 */
export const DIALOG_MODAL_BODY_LEGACY_FILES = [
  "src/features/aiHub/CreateAgentFlow.tsx",
  "src/features/aiHub/ExternalPresetPicker.tsx",
  "src/features/directory/MemberProfileDialog.tsx",
  "src/features/github/ChannelGithubDialog.tsx",
  "src/features/hostedAgents/OauthConnectDialog.tsx",
  "src/features/hostedAgents/SeatRequestDialog.tsx",
  "src/features/memory/AgentTeamMemoryGrantDialog.tsx",
  "src/features/memory/ChannelMemoryDialog.tsx",
  "src/features/memory/ItemHistory.tsx",
  "src/features/memory/MemoryItemDetailPane.tsx",
  "src/features/memory/MemoryReceiptInspector.tsx",
  "src/features/plugins/PluginSection.tsx",
  "src/features/releaseNotes/ReleaseNotesDialog.tsx",
  "src/features/reminders/RemindDialog.tsx",
  "src/features/reminders/RemindersPanel.tsx",
  "src/features/scheduled/ScheduleDialog.tsx",
  "src/features/scheduled/ScheduledRowDialogs.tsx",
  "src/features/settings/AddSubscriptionDialog.tsx",
  "src/features/settings/CohostedAgentCard.tsx",
  "src/features/settings/LeaveWorkspaceDialog.tsx",
  "src/features/settings/PauseUntilDialog.tsx",
  "src/features/settings/appearance/MyThemesBody.tsx",
  "src/features/settings/appearance/ShareThisSettingDialog.tsx",
  "src/features/settings/appearance/ThisSettingBody.tsx",
  "src/features/sidebar/DmClosedList.tsx",
  "src/features/sidebar/ProfileCard.tsx",
  "src/features/sidebar/SetStatusDialog.tsx",
  "src/features/sidebar/SidebarSectionDialogs.tsx",
  "src/features/timeline/MessageActions.tsx",
  "src/features/timeline/UnfurlCards.tsx",
  "src/features/welcome/PersonalAgentAliasDialog.tsx",
  "src/features/welcome/harnessLogin/HarnessLoginDialog.tsx",
  "src/features/workItems/NewWorkItemDialog.tsx",
  "src/features/workbench/local/LocalTerminalDock.tsx",
  "src/features/workbench/local/share/ShareDialog.tsx",
];

/**
 * 원시 `role="dialog"` / `role="alertdialog"` 직접 작성의 줄어드는 허용 목록 (#7627).
 * `AgentTeamMemoryGrantDialog`는 시안 G2 전용 구성이라 기존 예외로 남긴다.
 */
export const DIALOG_RAW_ROLE_LEGACY_FILES = [
  "src/features/memory/AgentTeamMemoryGrantDialog.tsx",
];

/** 규칙이 이름으로 겨누는 컴포넌트(`DialogContent` · `DialogBody`)가 정의된 파일. */
export const DIALOG_PRIMITIVES_FILE = "src/design/ui/dialog.tsx";

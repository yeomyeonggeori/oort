/**
 * 웹 모달 공용 틀(`DialogContent` · `DialogBody`) ESLint 규칙의 줄어드는 허용 목록 (#7627).
 *
 * 이 목록은 **기존 미이관 파일만** 담는다. 새 파일을 더하지 않고, 화면 이관이 끝난 파일은
 * 이 목록에서 뺀다. `dialogContract.test.ts`가 목록의 모든 파일이 실제로 존재하고 아직
 * 규칙 위반 상태임을 검증하므로, 이관 뒤 목록을 비우지 않으면 시험이 빨개진다.
 */
export const DIALOG_MODAL_BODY_LEGACY_FILES = [
  "src/features/memory/AgentTeamMemoryGrantDialog.tsx",
  "src/features/plugins/PluginSection.tsx",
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

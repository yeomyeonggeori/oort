import { devAccessErrorMessage } from "@momo/core/features/auth/devAccessModel";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import type { AttachBlock, AttachReach } from "@/lib/tauriRepoAttach";
import type { useFormatMessage } from "@/i18n/useFormatMessage";
import type { AttachEnd } from "./useRepoAttach";

// 붙이기의 말 (#8080). 셸은 까닭의 이름만 주고 글은 사전에 있다. 이름이 늘면 여기서 컴파일이 멈춘다.

const BLOCKED: Record<AttachBlock, PlainMessageKey> = {
  no_tool: "workItems.attach.blockNoTool",
  move_app: "workItems.attach.blockMoveApp",
  reopen_app: "workItems.attach.blockReopenApp",
  no_claude: "workItems.attach.blockNoClaude",
  server: "workItems.attach.blockServer",
  folder_is_home: "workItems.attach.blockHome",
  folder_outside_home: "workItems.attach.blockOutside",
  folder_name: "workItems.attach.blockName",
  folder_undated: "workItems.attach.blockUndated",
  folder_unusable: "workItems.attach.blockUnusable",
  list_unreadable: "workItems.attach.blockList",
  other_project: "workItems.attach.blockOther",
  other_account: "workItems.attach.blockAccount",
  old_entry: "workItems.attach.blockOldEntry",
  notes_unwritable: "workItems.attach.blockNotes",
};
export const blockedKey = (reason: AttachBlock | null | undefined): PlainMessageKey => (reason ? BLOCKED[reason] ?? "workItems.attach.noAnswer" : "workItems.attach.noAnswer");

/** 저장소 어디서나 통하면 말할 것이 없다. */
export const REACHED: Record<AttachReach, PlainMessageKey | null> = {
  repository: null,
  below: "workItems.attach.reachBelow",
  plain: "workItems.attach.reachPlain",
  worktree: "workItems.attach.reachWorktree",
};

/** 시작하지 못한 까닭. 돌기 시작한 것과 스스로 그만둔 것은 줄과 칸이 말하므로 `null`이다. */
export function unstartedWords(end: AttachEnd, formatMessage: ReturnType<typeof useFormatMessage>): string | null {
  switch (end.outcome) {
    case "refused": {
      const said = devAccessErrorMessage(end.failure, "create");
      return formatMessage(said.key, said.values as never);
    }
    case "blocked":
      return formatMessage(blockedKey(end.reason));
    case "busy":
      return formatMessage("workItems.attach.busy");
    case "failed":
    case "unknown":
    case "needs_value":
      return formatMessage("workItems.attach.noAnswer");
    default:
      return null;
  }
}

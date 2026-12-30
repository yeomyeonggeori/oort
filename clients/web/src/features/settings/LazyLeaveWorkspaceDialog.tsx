import { lazyDialog } from "@/features/common/lazyDialog";

/** 워크스페이스 나가기를 확인하는 창은 메뉴에서 처음 열 때 받는다(#8029). */
export const LeaveWorkspaceDialog = lazyDialog(() => import("./LeaveWorkspaceDialog").then((m) => m.LeaveWorkspaceDialog), {
  isOpen: (props) => props.open,
  close: (props) => props.onOpenChange(false),
});

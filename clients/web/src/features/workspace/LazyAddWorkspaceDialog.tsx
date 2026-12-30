import { lazyDialog } from "@/features/common/lazyDialog";

/** 워크스페이스를 더하는 창은 처음 열 때 받는다(#8029). 레일의 +에 마우스나 초점이 오면 미리 받는다. */
export const AddWorkspaceDialog = lazyDialog(() => import("./AddWorkspaceDialog").then((m) => m.AddWorkspaceDialog), {
  isOpen: (props) => props.open,
  close: (props) => props.onOpenChange(false),
});

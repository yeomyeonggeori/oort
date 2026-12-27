import { lazyDialog } from "@/features/common/lazyDialog";

/** 상태 메시지 창은 프로필 메뉴에서 처음 열 때 받는다(#8029). */
export const SetStatusDialog = lazyDialog(() => import("./SetStatusDialog").then((m) => m.SetStatusDialog), {
  isOpen: (props) => props.open,
  close: (props) => props.onOpenChange(false),
});

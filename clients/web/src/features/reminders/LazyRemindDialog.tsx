import { lazyDialog } from "@/features/common/lazyDialog";

/** 다시 알림 창은 처음 열 때 받는다(#8029): 달력이 함께 온다. */
export const RemindDialog = lazyDialog(() => import("./RemindDialog").then((m) => m.RemindDialog), {
  isOpen: (props) => props.open,
  close: (props) => props.onOpenChange(false),
});

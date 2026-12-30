import { lazyDialog } from "@/features/common/lazyDialog";

/** 보낼 시각을 고르는 창은 처음 열 때 받는다(#8029): 달력이 함께 온다. */
export const ScheduleDialog = lazyDialog(() => import("./ScheduleDialog").then((m) => m.ScheduleDialog), {
  isOpen: (props) => props.open,
  close: (props) => props.onOpenChange(false),
});

import { lazyDialog } from "@/features/common/lazyDialog";

/** 방해 금지 기한을 고르는 창은 프로필 메뉴에서 처음 열 때 받는다(#8029). */
export const PresenceDndDialog = lazyDialog(() => import("./PresenceDndDialog").then((m) => m.PresenceDndDialog), {
  isOpen: (props) => props.open,
  close: (props) => props.onOpenChange(false),
});

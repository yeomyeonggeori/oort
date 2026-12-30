import { lazyDialog } from "@/features/common/lazyDialog";

/** 멤버 추가 창은 채널이 선 뒤 한가할 때 받아 두고, 그 전에 열면 그때 받는다(#8092): 채널을 여는 데는 필요 없다. */
export const AddChannelMemberDialog = lazyDialog(
  () => import("./AddChannelMemberDialog").then((m) => m.AddChannelMemberDialog),
  {
    isOpen: (props) => props.target !== null,
    close: (props) => props.onOpenChange(false),
  }
);

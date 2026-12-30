import { lazyDialog } from "@/features/common/lazyDialog";

// 채널 머리에서 여는 두 창(멤버 · 주제)은 처음 열 때 받는다(#8029).

const load = () => import("./ChannelContextControls");

export const ChannelMemberDialog = lazyDialog(() => load().then((m) => m.ChannelMemberDialog), {
  isOpen: (props) => props.open,
  close: (props) => props.onOpenChange(false),
});
export const ChannelTopicDialog = lazyDialog(() => load().then((m) => m.ChannelTopicDialog), {
  isOpen: (props) => props.open,
  close: (props) => props.onOpenChange(false),
});

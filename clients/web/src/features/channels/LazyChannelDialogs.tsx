import { lazyScreen } from "@/features/common/lazyScreen";
import { lazyDialog } from "@/features/common/lazyDialog";

// 채널 머리와 사이드바에서 여는 창은 처음 열 때 받는다(#8029).

const load = () => import("./ChannelContextControls");

export const ChannelMemberDialog = lazyDialog(() => load().then((m) => m.ChannelMemberDialog), {
  isOpen: (props) => props.open,
  close: (props) => props.onOpenChange(false),
});
export const ChannelTopicDialog = lazyDialog(() => load().then((m) => m.ChannelTopicDialog), {
  isOpen: (props) => props.open,
  close: (props) => props.onOpenChange(false),
});

export const ChannelPreviewScreen = lazyScreen(() => import("./ChannelPreviewScreen").then((m) => m.ChannelPreviewScreen));

export const ChannelMemoryDialog = lazyDialog(() => import("@/features/memory/ChannelMemoryDialog").then((m) => m.ChannelMemoryDialog), {
  isOpen: (props) => props.open,
  close: (props) => props.onOpenChange(false),
});

export const RenameChannelDialog = lazyDialog(() => import("./RenameChannelDialog").then((m) => m.RenameChannelDialog), {
  isOpen: (props) => props.open,
  close: (props) => props.onOpenChange(false),
});

export const PinListMenu = lazyDialog(() => import("@/features/timeline/PinListMenu").then((m) => m.PinListMenu), {
  isOpen: (props) => props.open,
  close: (props) => props.onOpenChange(false),
});

export const CreateChannelDialog = lazyDialog(() => import("./CreateChannelDialog").then((m) => m.CreateChannelDialog), {
  isOpen: (props) => props.open,
  close: (props) => props.onOpenChange(false),
});

export const ChannelBrowseDialog = lazyDialog(() => import("./ChannelBrowseDialog").then((m) => m.ChannelBrowseDialog), {
  isOpen: (props) => props.target !== null,
  close: (props) => props.close(),
});

export const NewDmDialog = lazyDialog(() => import("@/features/directory/NewDmDialog").then((m) => m.NewDmDialog), {
  isOpen: (props) => props.open,
  close: (props) => props.onOpenChange(false),
});

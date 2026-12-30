import { lazyDialog } from "@/features/common/lazyDialog";

/** 이모티콘 고르개는 처음 열 때 받는다(#8029). 입력창에 마우스나 초점이 오면 미리 받는다. */
export const EmojiPickerDialog = lazyDialog(() => import("./EmojiPickerDialog").then((m) => m.EmojiPickerDialog), {
  isOpen: (props) => props.open,
  close: (props) => props.onOpenChange(false),
});

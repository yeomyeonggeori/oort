import { lazyDialog } from "@/features/common/lazyDialog";

/** 프로필 창은 처음 열 때 받는다(#8029): 채널을 여는 데는 필요 없다. 셸이 한가할 때 미리 받아 둔다(`AppShell`). */
export const MemberProfileDialog = lazyDialog(() => import("./MemberProfileDialog").then((m) => m.MemberProfileDialog), {
  isOpen: ({ target }) => target !== null,
  close: ({ close }) => close(),
});

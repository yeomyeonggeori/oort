import { lazyDialog } from "@/features/common/lazyDialog";

/** 채널에서 닷츠를 데려오는 창. 채널을 여는 데는 필요 없어서 처음 열 때 받는다(#8092). AI 화면은 제 묶음에 이미 들고 있다. */
export const OauthConnectDialog = lazyDialog(() => import("./OauthConnectDialog").then((m) => m.OauthConnectDialog), {
  isOpen: (props) => props.open,
  close: (props) => props.onOpenChange(false),
});

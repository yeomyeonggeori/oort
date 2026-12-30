import { lazyDialog } from "@/features/common/lazyDialog";
import { closeGetApp, useGetAppOpen } from "./getAppStore";

/** 창의 속(QR · 그림 · 움직임)은 처음 열 때 받는다: 첫 묶음과 채널까지 가는 길에 실리지 않는다(#8029). */
const GetAppDialog = lazyDialog(() => import("./GetAppDialog").then((m) => m.GetAppDialog), {
  isOpen: ({ open }) => open,
  close: closeGetApp,
});

/** 「앱 받기」 창이 서는 자리 하나 (#8092). 로그인 앞에도 서야 하고 서랍이 닫혀도 남아야 해서 앱 바깥에 선다(`main.tsx`). */
export function GetAppHost() {
  return <GetAppDialog open={useGetAppOpen()} />;
}

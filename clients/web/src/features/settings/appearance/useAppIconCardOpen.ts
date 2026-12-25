import { useNarrowWindow } from "@/design/wallpaper/runtime";
import { isMacDesktop } from "@/lib/tauri";

/** 「앱 아이콘」 카드가 서는가: 맥 앱에서만, 창이 폰 폭이 아닐 때만(#8158). 독이 있는 곳이 맥뿐이다. */
export function useAppIconCardOpen(): boolean {
  const narrow = useNarrowWindow();
  return isMacDesktop() && !narrow;
}

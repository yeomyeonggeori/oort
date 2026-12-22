import { createLazyPart } from "@/lib/lazyPart";
import type { QuickSwitcherPaletteProps } from "./QuickSwitcherPalette";

/** ⌘K 칸의 속. 채널이 선 뒤 한가할 때 받아 두고(`OFTEN_OPENED`), 그 전에 열면 그때 받는다. */
export const quickSwitcherPart = createLazyPart<QuickSwitcherPaletteProps>(() =>
  import("./QuickSwitcherPalette").then((m) => m.QuickSwitcherPalette)
);

import { useCallback, useState, type ReactNode } from "react";
import { ChannelBrowseDialog } from "@/features/channels/LazyChannelDialogs";
import { ChannelBrowseOpenContext, ChannelBrowseOpenStateContext, type ChannelBrowseTarget } from "./useChannelBrowse";

/**
 * 셸에 한 벌만 있는 둘러보기 창. 문(사이드바 +, ⌘K)은 여는 동사만 받는다. 열려 있는 동안에만 패널을 마운트한다 — 이전에
 * 친 거르기 말과 실패가 다음 열기로 따라오지 않고, 목록은 열 때마다 새로 읽는다.
 */
export function ChannelBrowseProvider({ children }: { children: ReactNode }) {
  const [target, setTarget] = useState<ChannelBrowseTarget | null>(null);
  const open = target !== null;
  const openBrowse = useCallback((next?: ChannelBrowseTarget) => setTarget(next ?? {}), []);
  const close = useCallback(() => setTarget(null), []);

  return (
    <ChannelBrowseOpenContext.Provider value={openBrowse}>
      <ChannelBrowseOpenStateContext.Provider value={open}>{children}</ChannelBrowseOpenStateContext.Provider>
      <ChannelBrowseDialog target={target} close={close} />
    </ChannelBrowseOpenContext.Provider>
  );
}

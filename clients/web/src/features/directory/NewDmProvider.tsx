import { useCallback, useRef, useState, type ReactNode } from "react";
import { NewDmDialog } from "@/features/channels/LazyChannelDialogs";
import { useRestoreFocusOnClose, type DialogFocusTarget } from "@/design/ui/dialog";
import { NewDmOpenContext, NewDmOpenStateContext } from "./useNewDm";
import { GroupDmContext, useGroupDrafts } from "./groupConversations";

/** 셸이 들고 있는 새 DM 모달 하나. 열려 있는 동안에만 패널을 마운트한다(검색어·실패가 따라오지 않게). */
export function NewDmProvider({ children, groupDmEnabled = false }: { children: ReactNode; groupDmEnabled?: boolean }) {
  const drafts = useGroupDrafts();
  const [open, setOpen] = useState(false);
  const openerRef = useRef<DialogFocusTarget | null>(null);
  const busyRef = useRef(false);
  useRestoreFocusOnClose(open, openerRef);
  const openNewDm = useCallback((opener?: DialogFocusTarget | null) => {
    openerRef.current = opener ?? null;
    setOpen(true);
  }, []);
  const onOpenChange = useCallback((next: boolean) => {
    if (!next && busyRef.current) return;
    setOpen(next);
  }, []);
  return (
    <GroupDmContext.Provider value={groupDmEnabled ? drafts : null}>
      <NewDmOpenContext.Provider value={openNewDm}>
        <NewDmOpenStateContext.Provider value={open}>{children}</NewDmOpenStateContext.Provider>
        <NewDmDialog open={open} onOpenChange={onOpenChange} groupDmEnabled={groupDmEnabled} opener={openerRef.current} busyRef={busyRef} />
      </NewDmOpenContext.Provider>
    </GroupDmContext.Provider>
  );
}

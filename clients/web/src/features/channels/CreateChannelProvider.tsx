import { useCallback, useRef, useState, type ReactNode } from "react";
import { CreateChannelDialog } from "@/features/channels/LazyChannelDialogs";
import { restoreDialogOpenerFocus, type DialogFocusTarget } from "@/design/ui/dialog";
import { CreateChannelOpenContext, CreateChannelOpenStateContext } from "./useCreateChannel";
import { useOpenAddChannelMember, type AddChannelMemberTarget } from "./useAddChannelMember";
import type { ChannelDraft } from "./CreateChannelDialog";

/**
 * Holds the one dialog for the whole signed-in shell and hands its entry points
 * the verb that opens it (sidebar header +, empty workspace, ⌘K 팔레트).
 *
 * 셸의 「멤버 추가」 provider 안에 있어야 한다(#5784): 채널을 만들면 그 창을 이어서 연다. 밖에 두면 여는 동사가 없어
 * 렌더에서 바로 던진다 — 조용히 안 뜨는 쪽보다 낫다(`AppShell.tsx` 의 순서, 시험이 소스로 잰다).
 */
export function CreateChannelProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<ChannelDraft>({ kind: "public", name: "", topic: "" });
  const openerRef = useRef<DialogFocusTarget | null>(null);
  const openAddMember = useOpenAddChannelMember();
  const openCreate = useCallback((opener?: DialogFocusTarget | null) => {
    openerRef.current = opener ?? null;
    setOpen(true);
  }, []);
  const onOpenChange = useCallback((next: boolean) => {
    setOpen(next);
    if (next) return;
    const opener = openerRef.current;
    queueMicrotask(() => {
      restoreDialogOpenerFocus(opener);
    });
  }, []);
  // 만들기 창을 닫고 「멤버 추가」를 연다. 캐럿은 여기서 돌려주지 않고, 이 창을 열었던 자리를 「멤버 추가」에 넘겨 그 창이 닫힐
  // 때 그리로 돌아가게 한다 — 사람에게는 만들기에서 멤버 추가까지가 한 걸음이다.
  const onCreated = useCallback(
    (target: AddChannelMemberTarget) => {
      setOpen(false);
      openAddMember({ ...target, opener: openerRef.current });
    },
    [openAddMember]
  );
  return (
    <CreateChannelOpenContext.Provider value={openCreate}>
      {/* 열림 상태는 별도 컨텍스트다. 셸의 전역 단축키가 모달 위에서 발화하지
          않으려면 이 값을 읽어야 하고(R2 M4), verb만 쓰는 진입점 셋은 이
          상태 변화로 다시 그릴 이유가 없다. */}
      <CreateChannelOpenStateContext.Provider value={open}>
        {children}
      </CreateChannelOpenStateContext.Provider>
      <CreateChannelDialog
        open={open}
        onOpenChange={onOpenChange}
        onCreated={onCreated}
        draft={draft}
        setDraft={setDraft}
        opener={openerRef.current}
      />
    </CreateChannelOpenContext.Provider>
  );
}

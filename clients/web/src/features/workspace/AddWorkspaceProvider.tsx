import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { releaseInvite } from "@/features/auth/heldInvite";
import { useJoinPrefill } from "@/features/auth/useJoinPrefill";
import { restoreDialogOpenerFocus, type DialogFocusTarget } from "@/design/ui/dialog";
import { absoluteApiBase } from "@/lib/serverBase";
import type { WorkspaceDraft } from "./AddWorkspaceDialog";
import { joinTargetFromSignedInLink, type JoinTarget } from "./joinHandoff";
import { AddWorkspaceDialog } from "./LazyAddWorkspaceDialog";
import { AddWorkspaceOpenContext, AddWorkspaceOpenStateContext } from "./useAddWorkspace";

const EMPTY_DRAFT: WorkspaceDraft = { name: "", slug: "" };

/**
 * Holds the one 워크스페이스 추가 dialog for the signed-in shell and hands the
 * rail's [+] the verb that opens it. The open-state rides its own context so the
 * shell's window-level shortcuts can step back over the modal (R2 M4).
 */
export function AddWorkspaceProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<WorkspaceDraft>(EMPTY_DRAFT);
  const [link, setLink] = useState<{ target: JoinTarget; seq: number } | null>(null);
  const openerRef = useRef<DialogFocusTarget | null>(null);
  const openAdd = useCallback((opener?: DialogFocusTarget | null) => {
    openerRef.current = opener ?? null;
    setLink(null);
    setOpen(true);
  }, []);
  // 로그인한 채 받은 참여 링크(웹의 페이지 주소 · 데스크탑의 oort:// 링크, ADR-0227 D8 · I-9): 스스로 더하거나 바꾸거나
  // 덮어쓰지 않는다. 이 창을 확인 걸음으로 열 뿐이고, 사람이 「계속」을 눌러야 참여 걸음으로 간다. 읽는 길은 로그인
  // 화면과 같은 `useJoinPrefill`이다(주소창의 코드는 읽는 순간 지우고, 이 창이 열려 있는 동안은 새로 고쳐도 다시 선다).
  const prefill = useJoinPrefill();
  useEffect(() => {
    const target = joinTargetFromSignedInLink(prefill, absoluteApiBase());
    if (!target) return;
    openerRef.current = null;
    setLink((previous) => ({ target, seq: (previous?.seq ?? 0) + 1 }));
    setOpen(true);
  }, [prefill]);
  const onOpenChange = useCallback((next: boolean) => {
    setOpen(next);
    if (next) return;
    // 확인 창을 닫으면 그 초대를 놓은 것이다: 새로 고쳐도 다시 묻지 않는다(ADR-0243 D9).
    releaseInvite();
    setLink(null);
    const opener = openerRef.current;
    queueMicrotask(() => {
      restoreDialogOpenerFocus(opener);
    });
  }, []);
  return (
    <AddWorkspaceOpenContext.Provider value={openAdd}>
      <AddWorkspaceOpenStateContext.Provider value={open}>
        {children}
      </AddWorkspaceOpenStateContext.Provider>
      <AddWorkspaceDialog
        open={open}
        onOpenChange={onOpenChange}
        draft={draft}
        setDraft={setDraft}
        opener={openerRef.current}
        initialLink={link?.target ?? null}
        linkSeq={link?.seq ?? 0}
      />
    </AddWorkspaceOpenContext.Provider>
  );
}

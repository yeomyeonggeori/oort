import { useMutation } from "@tanstack/react-query";
import { blockMember, blockRefusalKey, unblockMember } from "@momo/core/features/moderation/blocks";
import { useSession } from "@/app/session";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useHidden } from "./hiddenContext";

export interface Block {
  block(): void;
  unblock(): void;
  busy: boolean;
  /** 방금 누른 것이 안 됐을 때의 한 줄. */
  error: string | null;
}

/**
 * 한 사람을 차단하고 푼다 (ADR-0241 D6). 프로필 · 글의 메뉴 · 신고한 뒤 · 1:1의 칸 · 설정이 모두 이 길 하나다.
 *
 * 1:1의 문은 목록이 바뀐 것을 보고 스스로 다시 묻는다(`roomDoor.ts`). 끊긴 채 누른 것은 바로 안 됐다고 한다(`networkMode`): 이어진 뒤에
 * 혼자 나가면 안 되는 일이다.
 */
export function useBlock(memberId: string, onDone?: (blocked: boolean) => void): Block {
  const { workspaceId } = useSession();
  const { setBlock } = useHidden();
  const t = useFormatMessage();
  const on = useMutation({
    networkMode: "always",
    mutationFn: () => blockMember(workspaceId, memberId),
    onSuccess: (block) => {
      setBlock(memberId, block);
      onDone?.(true);
    },
  });
  const off = useMutation({
    networkMode: "always",
    mutationFn: () => unblockMember(workspaceId, memberId),
    onSuccess: () => {
      setBlock(memberId, null);
      onDone?.(false);
    },
  });
  const busy = on.isPending || off.isPending;
  return {
    block() {
      if (busy) return;
      off.reset();
      on.mutate();
    },
    unblock() {
      if (busy) return;
      on.reset();
      off.mutate();
    },
    busy,
    error: on.error ? t(blockRefusalKey(on.error)) : off.error ? t("moderation.block.undoFailed") : null,
  };
}

import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { markProjectSeen, projectQueryKeys } from "@momo/core/features/projects/api";
import { useSession } from "@/app/session";
import { useWorkConfirmations } from "@/features/inbox/useWorkConfirmations";

/**
 * 지금 연 프로젝트를 열어 보았다 (#8202, ADR-0236 증보 `#work-arrivals` 가8). 인박스에 「프로젝트에 들어왔어요」가 서 있을 때만 서버에 한 번 알리고,
 * 끝나면(이제 볼 수 없다는 404여도) 인박스를 다시 읽어 줄을 걷는다. 화면을 연 뒤에 온 줄도 걷힌다.
 */
export function useProjectSeen(opened: readonly (string | undefined)[]) {
  const { workspaceId } = useSession();
  const client = useQueryClient();
  const { arrivals } = useWorkConfirmations();
  const waiting = new Set(arrivals.flatMap((row) => (row.kind === "joined" ? [row.projectId.toLowerCase()] : [])));
  const unseen = [...new Set(opened.flatMap((id) => (id === undefined || !waiting.has(id.toLowerCase()) ? [] : [id.toLowerCase()])))].join(" ");
  // 글자로 견준다: 알리지 못해 줄이 남아 있어도 다시 읽을 때마다 되풀이해 보내지 않는다. 줄이 빠지거나 화면을 다시 열면 새로 센다.
  useEffect(() => {
    const reread = () => void client.invalidateQueries({ queryKey: projectQueryKeys.confirmations(workspaceId) });
    for (const id of unseen.split(" ").filter(Boolean)) markProjectSeen(workspaceId, id).then(reread, reread);
  }, [unseen, workspaceId, client]);
}

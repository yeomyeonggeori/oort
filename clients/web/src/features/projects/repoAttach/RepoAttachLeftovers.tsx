import { useEffect } from "react";
import { useSession } from "@/app/session";
import { useOffline } from "@/features/common/useOffline";
import { isMacDesktop } from "@/lib/tauri";

/**
 * 붙이다 만 연결을 같은 사람이 로그인했을 때 끊는다(#8080, ADR-0190 D3-n). 맥 앱에서만 일하고 아무것도 그리지 않는다. 저장소를 붙이거나
 * 떼는 명령은 돌리지 않는다.
 */
export function RepoAttachLeftovers() {
  const { workspaceId, session } = useSession();
  const memberId = session.member.id;
  const offline = useOffline();
  useEffect(() => {
    if (offline || !isMacDesktop()) return;
    void import("./repoAttach").then(({ endWrittenDown }) => endWrittenDown({ workspaceId, memberId }));
  }, [offline, workspaceId, memberId]);
  return null;
}

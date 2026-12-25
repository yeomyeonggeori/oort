import type { ReactNode } from "react";
import {
  serverSurface,
  type SurfaceId,
} from "@momo/core/features/capabilities/serverSurfaces";
import { SidebarDrawerToggle } from "@/app/SidebarDrawerToggle";
import { TryOnHeadSlot } from "@/features/settings/appearance/TryOnHeadSlot";
import { useSession } from "@/app/session";
import { LoadFailureNote } from "@/features/common/LoadFailureBox";
import { loadCauseOf } from "@/features/common/loadFailure";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import { useWorkHosts } from "@/features/work/useWorkSessions";
import { SurfaceUnavailableRoute } from "./SurfaceUnavailable";
import {
  WORK_HOST_PRESENCE_POLL_MS,
  useSurfaceProvidedWhileOpen,
  useWorkHostPresence,
} from "./useSurfaceProvided";

/**
 * 표면이 제공될 때만 자식을 그린다 (#2780).
 *
 * 세션 공급자 안쪽에서만 판정할 수 있으므로(호스트 목록은 워크스페이스마다 다르다),
 * 공급자를 여는 셸 본문이 직접 훅을 부르지 않고 이 문을 둔다.
 *
 * 이미 서 있던 자식은 호스트가 오프라인이 돼도 유예 동안 남는다(#2893).
 */
export function SurfaceGate({
  surface,
  children,
}: {
  surface: SurfaceId;
  children: ReactNode;
}) {
  return useSurfaceProvidedWhileOpen(surface) ? <>{children}</> : null;
}

/**
 * 라우트 전체를 표면 판정 뒤에 둔다.
 *
 * - 제공되면 자식을 그린다.
 * - 호스트 목록이 아직 오지 않았으면 머리(제목·서랍 손잡이)만 그리고 본문은
 *   비운다. 첫 프레임에 「호스트가 없습니다」를 보였다가 곧바로 화면을 바꾸면,
 *   링크로 들어온 사람은 없다는 말을 먼저 읽는다.
 * - 목록을 읽지 못했으면 「없다」가 아니라 「읽지 못했다」고 말하고 다시 시도를
 *   준다. 서버가 아프거나 연결이 끊긴 것을 호스트가 없는 것으로 말하면 거짓이다.
 * - 목록을 읽었고 온라인 호스트가 없으면 이유를 말하는 빈 상태로 간다.
 * - 이미 열려 있던 화면은 호스트가 오프라인이 돼도 유예 동안 남는다(#2893).
 */
export function SurfaceRoute({
  surface,
  children,
}: {
  surface: SurfaceId;
  children: ReactNode;
}) {
  const provided = useSurfaceProvidedWhileOpen(surface);
  const presence = useWorkHostPresence();
  if (provided) return <>{children}</>;
  if (presence === "absent" || presence === "present") {
    return <SurfaceUnavailableRoute surface={surface} />;
  }
  return <SurfaceRouteShell surface={surface} presence={presence} />;
}

function SurfaceRouteShell({
  surface,
  presence,
}: {
  surface: SurfaceId;
  presence: "unknown" | "error";
}) {
  const { workspaceId } = useSession();
  const hosts = useWorkHosts(workspaceId, WORK_HOST_PRESENCE_POLL_MS);
  const { label } = serverSurface(surface);
  return (
    <div
      className="flex min-w-0 flex-1 flex-col"
      data-testid={
        presence === "error" ? "surface-route-error" : "surface-route-pending"
      }
      data-surface={surface}
    >
      <header className="flex items-center justify-between gap-3 border-b border-line px-4 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <SidebarDrawerToggle />
          <h1 className="text-title font-semibold">{label}</h1>
        </div>
        <TryOnHeadSlot />
      </header>
      <div
        className="min-h-0 flex-1 overflow-y-auto"
        aria-busy={presence === "unknown" ? true : undefined}
      >
        {presence === "error" && (
          // 호스트 목록을 한 번도 받지 못했다: 「호스트가 없다」가 아니라 못 읽었다고, 원인(오프라인 / 서버에 닿지 못함 / 그 밖)과 함께 말한다(#5279 B).
          <LoadFailureNote
            titleKey={CONNECTION_KEYS.loadWorkHostsTitle}
            cause={loadCauseOf(hosts.error)}
            onRetry={() => void hosts.refetch()}
            actionBusy={hosts.isFetching}
            testId="surface-route-error-banner"
          />
        )}
      </div>
    </div>
  );
}

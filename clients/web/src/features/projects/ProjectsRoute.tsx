import { useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useSession } from "@/app/session";
import { SidebarDrawerToggle } from "@/app/SidebarDrawerToggle";
import { Button } from "@/design/ui/button";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { useOffline } from "@/features/common/useOffline";
import { useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { NewProject } from "./NewProject";
import { composeState, projectPath, projectTeamPath } from "./paths";
import { ProjectHome } from "./ProjectHome";
import { ProjectPage } from "./ProjectPage";
import { useProjectsRail, useProjectViews } from "./useProjects";
import { useWorkEdits } from "./useWorkEdits";

// Reading this as: the 「업무」 surface when this person has projects, for internal team users on web + Tauri, density 7/10, motion 0/10.
//
// 프로젝트 화면의 바깥 (#8202, ADR-0236). 읽기 · 실시간 · 고치기를 한 벌로 쥐고 첫 화면과 프로젝트 목록이 나눠 쓴다. 기능이 없는 서버와
// 게스트는 여기까지 오지 않는다(`useProjectsEntry`).

/** 글을 치거나 창이 열린 동안의 글쇠는 그 자리의 것이다. */
const busyWithKeys = (target: EventTarget | null) =>
  target instanceof Element && target.closest("input, textarea, select, [contenteditable='true'], [role='menu'], [role='dialog'], [role='listbox']") !== null;

export function ProjectsRoute() {
  const formatMessage = useFormatMessage();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const { workspaceId, session } = useSession();
  const me = session.member.id;
  const { directory } = useDirectory(workspaceId);
  const offline = useOffline();
  const wanted = params.get("project");
  const { views, archived, opened: view, failed, partial, busy, retry } = useProjectViews(workspaceId, wanted);
  useProjectsRail(workspaceId, views);
  const edits = useWorkEdits(workspaceId, me);
  const ctx = { me, directory, edits };
  const [picking, setPicking] = useState(false);
  const [newSignal, setNewSignal] = useState(0);
  const [creating, setCreating] = useState(false);
  const [opener, setOpener] = useState<HTMLElement | null>(null);

  const only = views?.length === 1 ? views[0]!.project.id : null;
  const onNew = () => {
    if (view !== undefined) setNewSignal((n) => n + 1);
    else if (only !== null) navigate(projectPath(only), { state: composeState });
    else if (views?.length === 0) setCreating(true);
    else setPicking(true);
  };
  const latestNew = useRef(onNew);
  latestNew.current = onNew;
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.code !== "KeyC" || event.isComposing || event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented || busyWithKeys(event.target)) return;
      event.preventDefault();
      latestNew.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const lost = views !== undefined && wanted !== null && view === undefined;
  if (views === undefined || lost) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="projects-route">
        <header className="admin-head-edge shrink-0 bg-pane">
          <div className="work-head-row"><SidebarDrawerToggle /><h1 className="truncate text-title font-bold text-ink">{formatMessage("workItems.nav.title")}</h1></div>
        </header>
        <div className="work-ground">
          {!failed && !lost ? <Skeleton ready={false} rows={6} className="p-2" /> : (
            <div className="work-home">
              <div className="work-card work-state-card" role="alert">
                {formatMessage(lost ? "workItems.project.notFound" : "workItems.error.load")}
                {lost ? <Button size="sm" variant="secondary" className="tap-target" onClick={() => navigate("/work")}>{formatMessage("workItems.project.back")}</Button>
                  : <Button size="sm" variant="secondary" className="tap-target" busy={busy} onClick={retry}>{formatMessage("workItems.error.retry")}</Button>}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  const notices = (
    <>
      {offline ? <InlineBanner variant="band" tone="neutral" message={formatMessage("workItems.offline.lastList")} testId="projects-offline" /> : null}
      {partial && !offline ? (
        <InlineBanner variant="band" message={formatMessage("workItems.project.partial")} actionLabel={formatMessage("workItems.error.retry")} onAction={retry} actionBusy={busy} testId="projects-partial" />
      ) : null}
    </>
  );
  if (view !== undefined) {
    return <ProjectPage key={view.project.id} view={view} views={views} tab={params.get("tab") === "team" ? "team" : "list"} ctx={ctx} notices={notices} newSignal={newSignal} />;
  }
  const at = params.get("view");
  return (
    <>
      <ProjectHome
        views={views}
        archived={archived}
        tab={at === "now" ? "active" : at === "people" ? "people" : "overview"}
        person={params.get("person")}
        ctx={ctx}
        picking={picking}
        onPicking={(open) => (open && only !== null ? onNew() : setPicking(open))}
        onCreate={(from) => { setOpener(from); setCreating(true); }}
        notices={notices}
      />
      <NewProject open={creating} opener={opener} onOpenChange={setCreating} onMade={(id) => navigate(projectTeamPath(id))} />
    </>
  );
}

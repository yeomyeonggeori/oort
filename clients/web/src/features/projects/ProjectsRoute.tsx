import { useEffect, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useSession } from "@/app/session";
import { SidebarDrawerToggle } from "@/app/SidebarDrawerToggle";
import { Button } from "@/design/ui/button";
import { IconButton } from "@/design/ui/icon-button";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { useOffline } from "@/features/common/useOffline";
import { TryOnHeadSlot } from "@/features/settings/appearance/TryOnHeadSlot";
import { useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { NewProject } from "./NewProject";
import { composeState, itemOf, itemPath, projectPath, projectTeamPath } from "./paths";
import { ProjectHome } from "./ProjectHome";
import { ProjectPage } from "./ProjectPage";
import { useProjectSeen } from "./useProjectSeen";
import { flowsOf, useProjectsRail, useProjectViews } from "./useProjects";
import { useWorkEdits } from "./useWorkEdits";
import { useWorkMoves, type StepsRead } from "./useWorkSteps";
import { useCloseDetail, WorkDetail } from "./WorkDetail";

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
  const { search, state } = useLocation();
  const { workspaceId, session } = useSession();
  const me = session.member.id;
  const { directory } = useDirectory(workspaceId);
  const offline = useOffline();
  const wanted = params.get("project");
  const { views, archived, opened: view, failed, partial, busy, retry } = useProjectViews(workspaceId, wanted);
  useProjectsRail(workspaceId, views);
  const edits = useWorkEdits(workspaceId, me);
  const moves = useWorkMoves(workspaceId);
  const number = itemOf(params);
  const closeDetail = useCloseDetail(number);
  const ctx = { me, directory, edits, moves, workspaceId, itemPath: (n: number) => itemPath(search, n), open: number };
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
  // 판은 어느 화면에서나 그 곁에 선다. 번호는 공간에 하나뿐이라 내가 든 프로젝트에서 찾는다.
  const pool = view === undefined ? views ?? [] : [view, ...(views ?? [])];
  const found = number === null ? undefined : pool.flatMap((v) => [...edits.shown(v.work ?? []), ...(v.done ?? [])].filter((i) => i.number === number).map((item) => ({ item, view: v })))[0];
  // 업무만 연 주소(`?item=`)에서도 그 프로젝트를 열어 본 것이고, 한눈에만 열면 아니다. 들어온 줄을 눌러 왔는데 그 사이 빠졌으면 서버의 404를 듣고 줄을 걷는다.
  useProjectSeen([lost ? wanted : view?.project.id, found?.view.project.id]);
  if (views === undefined || lost) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="projects-route">
        <header className="admin-head-edge shrink-0 bg-pane">
          <div className="work-head-row"><SidebarDrawerToggle /><h1 className="truncate text-title font-semibold text-ink">{formatMessage("workItems.nav.title")}</h1><span className="flex-1" /><TryOnHeadSlot /></div>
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

  /** `read`는 화면마다 따로 읽은 단계 줄이다. 둘 다 못 읽어도 한 줄로 말하고, 누르면 함께 다시 읽는다. */
  const notices = (read?: StepsRead) => (
    <>
      {offline ? <InlineBanner variant="band" tone="neutral" message={formatMessage("workItems.offline.lastList")} testId="projects-offline" /> : null}
      {(partial || (read?.failed.size ?? 0) > 0) && !offline ? (
        <InlineBanner variant="band" message={formatMessage("workItems.project.partial")} actionLabel={formatMessage("workItems.error.retry")} onAction={() => { retry(); read?.retry(); }} actionBusy={busy || (read?.reading.size ?? 0) > 0} testId="projects-partial" />
      ) : null}
    </>
  );
  const reading = !partial && pool.some((v) => v.work === undefined || v.done === undefined);
  const panel = number === null ? null : found ? (
    <WorkDetail key={number} item={found.item} view={found.view} ctx={ctx} returning={(state as { returning?: unknown } | null)?.returning === true} onClose={closeDetail} />
  ) : (
    <aside className="work-detail" data-testid="work-detail-missing">
      <div className="work-detail-top"><span className="flex-1" /><IconButton size="sm" label={formatMessage("workItems.icon.close")} tooltipSide="bottom" className="tap-target text-ink-muted" onClick={closeDetail}><X aria-hidden="true" /></IconButton></div>
      <div className="work-detail-body">{reading ? <Skeleton ready={false} rows={5} /> : <p role="alert" className="text-label text-ink-muted">{formatMessage("workItems.detail.notFound")}</p>}</div>
    </aside>
  );
  const beside = (page: ReactNode) => <div className="work-beside">{page}{panel}</div>;
  if (view !== undefined) {
    const tab = params.get("tab");
    return beside(<ProjectPage key={view.project.id} view={view} views={views} tab={tab === "team" || (tab === "flow" && flowsOf(view)) ? tab : "list"} ctx={ctx} notices={notices} newSignal={newSignal} />);
  }
  const at = params.get("view");
  return beside(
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

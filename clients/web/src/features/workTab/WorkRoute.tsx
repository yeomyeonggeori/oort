import { useCallback, useEffect, useRef, useState } from "react";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import {
  AGENT_PANE_PARAM,
  agentPaneSessionOf,
  isMyWorkTab,
  workViewOf,
} from "@momo/core/features/workbench/workTab";
import { SurfaceRoute } from "@/features/capabilities/SurfaceGate";
import { WorkConsoleRoute } from "@/features/workConsole/WorkConsoleRoute";
import { ConnectedTerminalDock } from "@/features/workbench/agent/ConnectedTerminalDock";
import { WorkJobsRoute } from "@/features/workTab/jobs/WorkJobsRoute";
import { MyWorkWebNotice } from "@/features/workTab/MyWorkWebNotice";
import { isDesktop } from "@/lib/tauri";
import { WORK_ITEMS_LEDGER_ENABLED } from "@momo/core/features/workItems/model";
import { legacyWorkItemsSearch } from "@momo/core/features/workItems/filterParams";
import { WorkItemsRoute } from "@/features/workItems/WorkItemsRoute";
import { useSession } from "@/app/session";
import { lazyScreen } from "@/features/common/lazyScreen";
import { Skeleton } from "@/features/common/States";
import { projectAddress } from "@/features/projects/paths";
import { useProjectsEntry } from "@/features/projects/useProjects";

/** 프로젝트 화면은 볼 프로젝트가 있는 사람만 받는다(#8202). */
const ProjectPanesRoute = lazyScreen(() => import("@/features/projects/ProjectPanesRoute").then((m) => m.ProjectPanesRoute));
const ProjectsRoute = lazyScreen(() => import("@/features/projects/ProjectsRoute").then((m) => m.ProjectsRoute));

// Reading this as: 작업 탭 라우트(`/work`) for internal team users on web+Tauri,
// density 7/10, motion 0/10.
//
// ADR-0202 D6 (U1 #3842): 사이드바 「작업」 한 줄이 이 라우트를 채운다.
//
// - `/work`(옛 `?view=team`·`?view=mine` 포함) → 결과 중심 「작업」 화면. 「내 것 / 팀 전체」는
//   화면의 필터다(`?who=`, 옛 `?view=team`은 「팀 전체」).
// - 데스크탑 `?view=terminals` → 이 기기의 터미널 격자(옛 「내 작업」 본문). 셸이 이 동안 도크를
//   내리고 앱 사이드바를 레일로 접는다(AppShell). 웹은 터미널 레인이 없다는 설명 상태.
// - 세션 링크 `?session=`, `?view=console` → 작업 콘솔(진입점은 숨겼고 주소는 그대로 열린다).
//   콘솔은 여전히 내가 쓸 수 있는 온라인 호스트가 있을 때만 선다(#2780, #2893).
// - 볼 프로젝트가 있으면(#8202, ADR-0236) `/work` · `?project=` · `?view=now`는 프로젝트 화면이다. 그 밖의 주소와, 기능이 없는 서버 ·
//   든 프로젝트가 없는 사람은 지금 화면 그대로다. 지금 화면은 `?who=`로 늘 열린다. 프로젝트 화면이 있는 공간에서는 그것이 「채널 업무」다.
// - 옛 팀 보드 화면(`TeamBoardRoute`)은 코드로 남는다(D6 「숨김 = 진입점만」). 서랍은 새 화면이 쓴다.

/** `/work`를 열었을 때: 프로젝트 화면이거나 지금 화면이다. 묻는 동안의 뼈대는 이 화면 묶음을 받을 때의 뼈대와 같다. */
function WorkEntry({ asked }: { asked: boolean }) {
  const { workspaceId } = useSession();
  const entry = useProjectsEntry(workspaceId, asked);
  // 서 있던 지금 화면이 프로젝트 화면으로 바뀔 때는 묶음을 다 받은 뒤에 바꾼다. 두 화면 사이에 뼈대가 번쩍이지 않는다.
  const [stood, setStood] = useState(entry);
  const swaps = stood === "jobs" && entry === "projects";
  useEffect(() => {
    if (!swaps) return setStood(entry);
    let here = true;
    const swap = () => { if (here) setStood(entry); };
    // 받지 못했으면 그 화면이 스스로 다시 받기를 권한다.
    void ProjectsRoute.preload().then(swap, swap);
    return () => { here = false; };
  }, [swaps, entry]);
  const shown = swaps ? "jobs" : entry;
  // 화면이 통째로 바뀌면 거기 있던 초점도 사라진다. 문서 처음으로 떨어졌으면 새 화면의 제목이 받는다. 새 화면은 뼈대의 제목부터 세우고
  // 다 읽으면 갈아 끼우므로, 사람이 무엇을 누르기 전까지는 다시 선 제목이 이어받는다.
  const root = useRef<HTMLDivElement>(null);
  const before = useRef(shown);
  const held = useRef(false);
  if (before.current !== shown) held.current = root.current?.contains(document.activeElement) === true;
  useEffect(() => {
    const box = root.current;
    if (before.current === shown) return;
    before.current = shown;
    if (!held.current || box === null) return;
    const land = () => {
      const heading = box.querySelector("h1");
      if (!heading || document.activeElement !== document.body) return;
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    };
    const watch = new MutationObserver(land);
    const stop = () => {
      watch.disconnect();
      for (const act of ["pointerdown", "keydown"]) window.removeEventListener(act, stop, true);
    };
    for (const act of ["pointerdown", "keydown"]) window.addEventListener(act, stop, true);
    watch.observe(box, { childList: true, subtree: true });
    land();
    return stop;
  }, [shown]);
  return (
    <div ref={root} className="contents">
      {shown === "projects" ? <ProjectsRoute /> : shown === "jobs" ? <WorkJobsRoute /> : <div className="min-w-0 flex-1"><Skeleton ready={false} rows={6} className="p-4" /></div>}
    </div>
  );
}

/** 프로젝트 화면이 받지 않는 주소의 지금 화면. 「업무」가 프로젝트 화면인지는 적어 둔 것이 아니라 서버의 답을 따른다: 꺼진 뒤에는 돌아갈 곳이 없다. */
function ChannelWork() {
  const { workspaceId } = useSession();
  return <WorkJobsRoute besideProjects={useProjectsEntry(workspaceId, false) === "projects"} />;
}

/** 지금 화면에서 카드 서랍을 닫아 `/work`만 남은 자리는 여전히 지금 화면이다. 서랍을 닫았는데 다른 화면이 나오지 않게 한다. */
function useClosedCard(location: { key: string; search: string }): boolean {
  const last = useRef({ key: location.key, search: location.search, closed: false });
  if (last.current.key !== location.key) {
    const hadCard = new URLSearchParams(last.current.search).has("card");
    last.current = { key: location.key, search: location.search, closed: hadCard && location.search === "" };
  }
  return last.current.closed;
}

export function WorkRoute() {
  const location = useLocation();
  const navigate = useNavigate();
  const view = workViewOf(location.search);
  const desktop = isDesktop();
  const closedCard = useClosedCard(location);

  // 세션 링크(`/work?session=`)로 온 콘솔은 `view=console`을 붙여 둔다.
  // 콘솔이 목록으로 돌아가며 `session`만 지우면 주소가 `/work`, 곧 데스크탑은 격자·웹은
  // 설명 상태가 되어 사람은 콘솔 목록 대신 다른 화면에 떨어진다(#3334).
  const needsConsoleView =
    view === "console" && !new URLSearchParams(location.search).has("view");
  useEffect(() => {
    if (!needsConsoleView) return;
    const params = new URLSearchParams(location.search);
    params.set("view", "console");
    navigate({ pathname: location.pathname, search: `?${params.toString()}` }, { replace: true });
  }, [needsConsoleView, location.pathname, location.search, navigate]);

  // 작업 권한 요청 배너가 연 A 세션(#5595, `agentPanePath`). 격자가 그 칸을 열면 주소에서 지운다.
  const agentSession = desktop ? agentPaneSessionOf(location.search) : null;
  const agentSessionOpened = useCallback(() => {
    const params = new URLSearchParams(location.search);
    params.delete(AGENT_PANE_PARAM);
    navigate({ pathname: location.pathname, search: `?${params.toString()}` }, { replace: true });
  }, [location.pathname, location.search, navigate]);

  if (view === "jobs") {
    if (new URLSearchParams(location.search).get("view") === "panes") return <ProjectPanesRoute />;
    // 업무 원장(#7271 · #7292, 기능 표시 뒤): `/work`는 업무 목록이다. 옛 주소(`view=team|mine` · `who=`)는 업무 목록의
    // 같은 탭으로 옮긴다(주소를 바꿔 씀 — 뒤로 가기에 옛 주소가 남지 않는다). 표시가 꺼져 있으면 옛 화면 그대로다.
    // 세션 카드 깊은 링크(`?card=` — 사이드바 팀 세션 · 터미널 공유 링크)는 옛 화면의 서랍이 받는다. 업무 목록에는 그 서랍이 없다.
    if (!WORK_ITEMS_LEDGER_ENABLED || new URLSearchParams(location.search).has("card")) {
      const address = closedCard ? "none" : projectAddress(location.search, location.state);
      return address === "none" ? <ChannelWork /> : <WorkEntry asked={address === "asked"} />;
    }
    const moved = legacyWorkItemsSearch(location.search);
    return moved === null ? <WorkItemsRoute /> : <Navigate replace to={{ pathname: location.pathname, search: moved }} />;
  }
  // 셸과 **같은 함수**로 판정한다: 셸이 도크를 내리는 바로 그때만 격자를 그린다.
  if (isMyWorkTab(location.pathname, location.search, desktop)) {
    return (
      <ConnectedTerminalDock
        presentation="tab"
        openAgentSession={agentSession}
        onAgentSessionOpened={agentSessionOpened}
      />
    );
  }
  // 웹의 터미널 격자 주소(#3334): 로컬 터미널 레인이 없다는 이유와 「작업」으로 가는 길.
  if (view === "terminals") return <MyWorkWebNotice />;
  return (
    <SurfaceRoute surface="workConsole">
      <WorkConsoleRoute />
    </SurfaceRoute>
  );
}

import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Laptop, Layers, Lock, Power } from "lucide-react";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { resolveDockKey } from "@momo/core/features/workbench/keymap";
import { TryOnHeadSlot } from "@/features/settings/appearance/TryOnHeadSlot";
import { listProjectWork, projectQueryKeys } from "@momo/core/features/projects/api";
import { splitProposals } from "@momo/core/features/projects/work";
import type { Project } from "@momo/core/features/projects/model";
import { useSession } from "@/app/session";
import { SidebarDrawerToggle } from "@/app/SidebarDrawerToggle";
import { TryOnHeadSlot } from "@/features/settings/appearance/TryOnHeadSlot";
import { Button } from "@/design/ui/button";
import { ConfirmDialog } from "@/design/ui/confirm-dialog";
import { lazyScreen } from "@/features/common/lazyScreen";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { localPaneSlot, openLocalPane } from "@/features/workbench/local/runningPanes";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { PaneIdentity, PaneStatus, ToolMark } from "./PaneParts";
import { panesPath, projectPath } from "./paths";
import { execution } from "./usePaneStops";
import { useProjectPanes, type PaneModel, type PaneRow } from "./useProjectPanes";

const Terminal = lazyScreen(() => import("@/features/workbench/local/LocalTerminalPane").then((m) => m.LocalTerminalPane));

export function ProjectPanesRoute() {
  const model = useProjectPanes();
  const [params] = useSearchParams();
  const format = useFormatMessage();
  if (!model || model.denied) return <Navigate to="/work" replace />;
  const projectId = params.get("project");
  const project = model.projects.find((p) => p.id === projectId);
  const pane = model.panes.find((p) => p.id === params.get("pane") && p.projectId === projectId);
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {model.error ? <InlineBanner variant="band" message={format("workItems.panes.loadError")} actionLabel={format("workItems.error.retry")} actionBusy={model.busy} onAction={model.refresh} />
        : model.offline ? <InlineBanner variant="band" tone="neutral" message={format("workItems.offline.lastList")} /> : null}
      {!model.ready ? <div className="work-head-row"><SidebarDrawerToggle />{!model.error && <Skeleton ready={false} rows={2} />}<TryOnHeadSlot className="ms-auto" /></div>
        : pane ? <OpenPane key={execution(pane)} pane={pane} model={model} project={project} />
        : params.has("pane") ? <Navigate replace to={project ? panesPath(project.id) : "/work"} />
        : project ? <Overview key={project.id} project={project} panes={model.filtered.filter((p) => p.projectId === project.id)} />
        : <div className="work-head-row"><SidebarDrawerToggle /><p>{format("workItems.project.notFound")}</p>
          <Link className="rounded-md px-2 py-1 text-label press-instant-fill hover:bg-surface-hover focus-visible:focus-ring" to="/work">{format("workItems.project.back")}</Link><TryOnHeadSlot className="ms-auto" /></div>}
    </div>
  );
}

function Overview({ project, panes }: { project: Project; panes: PaneRow[] }) {
  const format = useFormatMessage();
  const { workspaceId } = useSession();
  const work = useGuardedCachedQuery({
    queryKey: projectQueryKeys.work(workspaceId, project.id),
    queryFn: () => listProjectWork(workspaceId, project.id),
    refetchOnMount: "always",
  });
  const row = "pane-link press-instant-fill hover:bg-surface-hover focus-visible:focus-ring";
  return (
    <section className="work-ground" data-testid="pane-overview">
      <div className="work-home pane-contents">
        <header className="flex items-center gap-2">
          <SidebarDrawerToggle />
          <h1 className="min-w-0 truncate text-title font-semibold text-ink">{project.name}</h1>
          {project.personalOwnerId ? <Lock className="size-4 shrink-0 text-icon" role="img" aria-label={format("workItems.panes.personal")} /> : null}
          <TryOnHeadSlot className="ms-auto" />
        </header>
        {panes.length ? (
          <ul className="work-card overflow-hidden" aria-label={format("workItems.panes.open")}>
            {panes.map((p) => (
              <li key={p.id}>
                <Link className={row} to={panesPath(project.id, p.id)} data-offline={p.offline ? "" : undefined}>
                  <ToolMark panes={[p]} size="large" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{p.label}</span>
                    <span className="flex min-w-0 items-center gap-1 text-meta text-ink-muted"><Laptop className="size-3 shrink-0" aria-hidden="true" /><span className="truncate">{p.hostAlias}</span></span>
                  </span>
                  <PaneStatus mode="row" panes={[p]} />
                  <ChevronRight className="size-4 shrink-0 text-icon" aria-hidden="true" />
                </Link>
              </li>
            ))}
          </ul>
        ) : <p className="text-label text-ink-muted">{format("workItems.panes.none")}</p>}
        <div className="work-card overflow-hidden">
          <Link className={row} to={projectPath(project.id)}>
            <span className="grid size-8 place-items-center text-icon"><Layers className="size-4" aria-hidden="true" /></span>
            <span className="min-w-0 flex-1 truncate">{format("workItems.nav.title")}</span>
            {work.data && <span className="text-label text-ink-muted" data-numeric="">{splitProposals(work.data).work.length}</span>}
            <ChevronRight className="size-4 shrink-0 text-icon" aria-hidden="true" />
          </Link>
        </div>
      </div>
    </section>
  );
}

function OpenPane({ pane, model, project }: { pane: PaneRow; model: PaneModel; project?: Project }) {
  const format = useFormatMessage();
  const [asking, ask] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const header = useRef<HTMLElement>(null);
  const slot = pane.here ? localPaneSlot(pane.id) : undefined;
  const running = pane.state === "running";
  const canStop = running && !pane.offline && (pane.here || !model.offline);
  useEffect(() => {
    if (!canStop) ask(false);
  }, [canStop]);
  useEffect(() => {
    if (pane.here) openLocalPane(pane.id);
  }, [pane.here, pane.id]);
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="pane-open" aria-label={pane.label}>
      <header ref={header} tabIndex={-1} className="focus-visible:focus-ring admin-head-edge flex flex-wrap items-center gap-2 px-4 py-3">
        <SidebarDrawerToggle />
        <PaneIdentity pane={pane} />
        <TryOnHeadSlot />
        {pane.here || !model.offline ? <PaneStatus mode="detail" panes={[pane]} /> : null}
        {pane.offline && !model.offline ? (
          <Button size="sm" variant="secondary" className="tap-target" busy={model.busy} onClick={model.refresh}>{format("workItems.panes.reconnect")}</Button>
        ) : canStop ? (
          <Button ref={opener} size="sm" variant="ghost" className="tap-target text-danger" onClick={() => ask(true)} data-testid="pane-stop">
            <Power aria-hidden="true" />{format("workItems.panes.stop")}
          </Button>
        ) : null}
        <TryOnHeadSlot className="ms-auto" />
      </header>
      {project && <Link className="mx-2 mt-1 flex min-h-control max-w-full items-center gap-1 self-start rounded-md px-2 text-meta text-ink-muted press-instant-fill hover:bg-surface-hover focus-visible:focus-ring"
        to={panesPath(project.id)}><ChevronLeft className="size-4 shrink-0" aria-hidden="true" /><span className="truncate">{project.name}</span></Link>}
      {pane.failed && <p className="px-4 py-2 text-label text-danger" role="alert">{format("workItems.panes.stopError")}</p>}
      {slot !== undefined ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-pane-id={pane.id} onKeyDown={(event) => {
          event.stopPropagation();
          if (resolveDockKey(event, "mac")?.type === "toggle-dock") {
            event.preventDefault();
            (opener.current ?? header.current)?.focus();
          }
        }}>
          <Terminal pane={{ id: slot, index: 1, focused: true, maximized: true }} platform="mac" keep existingOnly restartable={false} label={pane.label} />
        </div>
      ) : !pane.offline && !model.offline ? <p className="break-words p-4 text-label text-ink-muted">{format("workItems.panes.where", { device: pane.hostAlias })}</p> : null}
      <ConfirmDialog open={asking && canStop} opener={opener.current} onOpenChange={ask} tone="destructive" testId="pane-confirm"
        subject={<PaneIdentity pane={pane} full />} title={format("workItems.panes.question")} description={format("workItems.panes.effect")}
        cancelLabel={format("workItems.create.cancel")} confirmLabel={format("workItems.panes.stop")} busyLabel={format("workItems.panes.stopping")}
        onConfirm={() => { ask(false); if (canStop) void model.stop(pane); }} />
    </section>
  );
}

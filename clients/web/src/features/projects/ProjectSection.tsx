import { useRef, useState } from "react";
import { Check, ChevronDown, ChevronRight, FolderPlus, FolderTree, Laptop, Lock, MonitorSmartphone, Pencil, Plus } from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import type { Project } from "@momo/core/features/projects/model";
import type { ProjectGroup } from "@momo/core/features/projects/panes";
import { useShellNav } from "@/app/shellNav";
import { Button } from "@/design/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/design/ui/dropdown-menu";
import { Tooltip } from "@/design/ui/tooltip";
import { IconButton } from "@/design/ui/icon-button";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { SidebarSection } from "@/features/sidebar/SidebarRow";
import { sidebarSectionListId } from "@/features/sidebar/sidebarSectionModel";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { NewProject } from "./NewProject";
import { PaneStatus, ToolMark } from "./PaneParts";
import { panesPath } from "./paths";
import { ProjectGroupDialog } from "./ProjectGroupDialog";
import { useProjectPanes, type PaneModel, type PaneRow } from "./useProjectPanes";

// Reading this as: the project sidebar for web + Tauri, density 7/10, motion 1/10.
export function ProjectSection() {
  const model = useProjectPanes();
  if (!model || model.denied || (!model.available && !model.error)) return null;
  return <Section model={model} />;
}

function Section({ model }: { model: PaneModel }) {
  const format = useFormatMessage();
  const { pathname, search } = useLocation();
  const params = new URLSearchParams(search);
  const selected = pathname === "/work" && params.get("view") === "panes";
  const paneId = selected ? params.get("pane") : null;
  const projectId = selected ? params.get("project") : null;
  const [collapsed, setCollapsed] = useState(false);
  const { filtered, projects, device, groups, ready, error, offline, saving, writeError } = model;
  const byProject = new Map<string | null, PaneRow[]>();
  for (const p of filtered) {
    const rows = byProject.get(p.projectId) ?? [];
    rows.push(p);
    byProject.set(p.projectId, rows);
  }
  const visible = projects.filter((p) => device === null || byProject.has(p.id));
  const remaining = new Map(visible.map((p) => [p.id, p]));
  const rowClass = "pane-link press-instant-fill hover:bg-surface-hover focus-visible:focus-ring";
  const paneLink = (p: PaneRow) => (
    <li key={p.id}>
      <Link data-sidebar-row="" to={panesPath(p.projectId, p.id)} className={rowClass} aria-current={p.id === paneId ? "page" : undefined}
        data-child={p.projectId ? "" : undefined} data-offline={p.offline ? "" : undefined}>
        <ToolMark panes={[p]} size={p.projectId ? "child" : "row"} />
        <span className="min-w-0 flex-1 truncate">{p.label}</span>
        <PaneStatus panes={[p]} />
      </Link>
    </li>
  );
  const projectLink = (project: Project) => {
    const panes = byProject.get(project.id) ?? [];
    const single = panes.length === 1 ? panes[0] : undefined;
    const current = projectId === project.id;
    const expanded = current && panes.length > 1;
    return (
      <li key={project.id}>
        <Link data-sidebar-row="" className={rowClass} to={panesPath(project.id, single?.id)} data-testid={`pane-project-${project.id}`}
          aria-current={current && (!paneId || single?.id === paneId) ? "page" : undefined}
          aria-expanded={panes.length > 1 ? expanded : undefined}>
          <ToolMark panes={panes} />
          <span className="flex min-w-0 flex-1 items-center gap-1">
            <span className="truncate">{project.name}</span>
            {project.personalOwnerId ? <Lock className="size-3 shrink-0 text-icon" role="img" aria-label={format("workItems.panes.personal")} /> : null}
          </span>
          <PaneStatus panes={panes} />
        </Link>
        {expanded ? <ul className="pl-4">{panes.map(paneLink)}</ul> : null}
      </li>
    );
  };
  const loose = byProject.get(null) ?? [];
  return (
    <SidebarSection title={format("workItems.project.title")} sectionId="projects" collapsed={collapsed}
      onCollapsedChange={setCollapsed} wrapList={false} persistentActions action={ready ? <Actions model={model} /> : null}>
      <div id={sidebarSectionListId("projects")}>
        {offline ? <p className="px-2 text-meta text-ink-muted">{format("workItems.offline.lastList")}</p>
          : error ? <InlineBanner message={format("workItems.panes.loadError")} actionLabel={format("workItems.error.retry")} actionBusy={model.busy} onAction={model.refresh} />
          : writeError ? <p role="alert" className="px-2 text-meta text-danger">{format("workItems.write.failed")}</p> : null}
        {!ready && !error ? <Skeleton ready={false} rows={2} /> : null}
        {ready && groups.map((group) => {
          const members = group.projectIds.flatMap((id) => {
            const p = remaining.get(id);
            remaining.delete(id);
            return p ?? [];
          });
          if (device !== null && !members.length) return null;
          const Arrow = group.collapsed ? ChevronRight : ChevronDown;
          return (
            <section key={group.id}>
              <Button variant="ghost" size="sm" className="tap-target max-w-full gap-1 px-2 text-meta font-medium text-ink-muted"
                data-sidebar-row="" aria-expanded={!group.collapsed} disabled={offline || saving}
                onClick={() => void model.save(group.id, { clientRequestId: crypto.randomUUID(), collapsed: !group.collapsed })}>
                <span className="truncate">{group.name}</span><Arrow className="size-3" aria-hidden="true" />
              </Button>
              {!group.collapsed ? <ul>{members.map(projectLink)}</ul> : null}
            </section>
          );
        })}
        {ready && remaining.size > 0 ? <ul>{Array.from(remaining.values(), projectLink)}</ul> : null}
        {ready && loose.length > 0 ? <ul className="mt-1">{loose.map(paneLink)}</ul> : null}
        {ready && !visible.length && !loose.length ? <p className="px-2 py-1 text-meta text-ink-muted">{format(device === null ? "workItems.panes.empty" : "workItems.panes.none")}</p> : null}
      </div>
    </SidebarSection>
  );
}

function Actions({ model }: { model: PaneModel }) {
  const format = useFormatMessage();
  const { closeDrawer } = useShellNav();
  const navigate = useNavigate();
  const { device, devices, select, groups } = model;
  const [dialog, setDialog] = useState<"project" | "new" | ProjectGroup | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const all = format("workItems.panes.all");
  const deviceName = device === null ? all : devices.get(device)!;
  const Device = device === null ? MonitorSmartphone : Laptop;
  const close = () => setDialog(null);
  return (
    <>
      <DropdownMenu>
        <Tooltip label={deviceName} side="bottom">
          <DropdownMenuTrigger asChild>
            <IconButton size="xs" className="tap-target text-icon" tooltip={false} label={deviceName} data-testid="pane-devices">
              <Device aria-hidden="true" />
            </IconButton>
          </DropdownMenuTrigger>
        </Tooltip>
        <DropdownMenuContent align="end" className="max-w-menu-available max-h-menu-available overscroll-contain">
          <DropdownMenuRadioGroup value={device ?? "all"} onValueChange={(id) => select(id === "all" ? null : id)}>
            {[[null, all] as const, ...devices].map(([id, name]) => (
              <DropdownMenuRadioItem key={id ?? "all"} value={id ?? "all"} className="h-auto min-h-control py-1">
                {id === null ? <MonitorSmartphone aria-hidden="true" /> : <Laptop aria-hidden="true" />}
                <span className="min-w-0 flex-1 break-words">{name}</span>
                {id !== null && model.panes.some((p) => p.hostId === id && p.offline) ? <span className="text-meta text-ink-muted">{format("workItems.panes.off")}</span> : null}
                {device === id ? <Check aria-hidden="true" /> : null}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <DropdownMenu>
        <Tooltip label={format("workItems.panes.add")} side="bottom">
          <DropdownMenuTrigger asChild>
            <IconButton ref={opener} size="xs" className="tap-target text-icon" tooltip={false} label={format("workItems.panes.add")} data-testid="pane-add">
              <Plus aria-hidden="true" />
            </IconButton>
          </DropdownMenuTrigger>
        </Tooltip>
        <DropdownMenuContent align="end" className="max-w-menu-available max-h-menu-available overscroll-contain">
          <DropdownMenuItem onSelect={() => setDialog("project")}><FolderPlus aria-hidden="true" />{format("workItems.project.create")}</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setDialog("new")}><FolderTree aria-hidden="true" />{format("workItems.panes.newGroup")}</DropdownMenuItem>
          {groups.length ? <DropdownMenuSeparator /> : null}
          {groups.map((g) => <DropdownMenuItem key={g.id} onSelect={() => setDialog(g)}><Pencil aria-hidden="true" />
            <span className="truncate">{g.name} · {format("workItems.panes.editGroup")}</span>
          </DropdownMenuItem>)}
        </DropdownMenuContent>
      </DropdownMenu>
      <NewProject open={dialog === "project"} onOpenChange={close} opener={opener.current} onMade={(id) => {
        select(null);
        navigate(panesPath(id));
        closeDrawer();
      }} />
      {dialog && dialog !== "project" ? <ProjectGroupDialog group={dialog === "new" ? null : dialog} model={model} opener={opener.current} close={close} /> : null}
    </>
  );
}

import { useState, type ReactNode } from "react";
import { ChevronRight, Plus } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { localDay, nextMilestone, type Project } from "@momo/core/features/projects/model";
import { holderNow } from "@momo/core/features/projects/steps";
import { activeWork, countWork, progressOf, splitProposals, workStateOf } from "@momo/core/features/projects/work";
import { WORK_STATE_KEY } from "@momo/core/features/workItems/workState";
import { SidebarDrawerToggle } from "@/app/SidebarDrawerToggle";
import { Button } from "@/design/ui/button";
import { ProgressBar } from "@/design/ui/group-head";
import { Picker } from "@/design/ui/picker";
import { SegmentedControl } from "@/design/ui/segmented-control";
import { UnderlineTabs } from "@/design/ui/underline-tabs";
import { TryOnHeadSlot } from "@/features/settings/appearance/TryOnHeadSlot";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useLocaleService } from "@/i18n/useLocaleService";
import { CHANNEL_WORK_PATH, composeState, PEOPLE_PATH, projectPath } from "./paths";
import { flowsOf, type ProjectView } from "./useProjects";
import { heldSteps, needsSteps, useWorkSteps, type StepsOf, type StepsRead } from "./useWorkSteps";
import { holderAcross, useHolderName } from "./workWords";
import { Decisions } from "./Decisions";
import { People } from "./People";
import { ActiveWorkList, type WorkListContext } from "./WorkList";

// Reading this as: the overview of several projects at once for internal team users on web + Tauri, density 7/10, motion 0/10.
//
// 업무의 첫 화면 (#8202, 확정 화면 3판 「한눈에」 · 「하고 있는 일」). 수는 업무를 다 읽은 뒤에만 선다. 확정 화면에 있지만 서버가 주지 않는
// 것(에이전트의 「지금」 한 줄, 오늘 끝남)은 짐작으로 채우지 않고 두지 않는다. 단계를 모르는 옛 서버에서는 결정 대기 · 막힘 · 진척도 서지 않는다.

const DAY = { month: "long", day: "numeric" } as const;
/** 한 줄에 서는 덩어리 수. 넘으면 날짜가 있는 것이 먼저다. */
const MILESTONES = 4;

/** 이 프로젝트에서 지금 도는 업무 하나. 줄의 한 마디다. */
const doingOf = (view: ProjectView, me: string) => activeWork(view.work ?? [], me).find((i) => workStateOf(i, me) === "doing");

function ProjectRow({ view, ctx, flows, steps }: { view: ProjectView; ctx: WorkListContext; flows: boolean; steps: StepsOf }) {
  const formatMessage = useFormatMessage();
  const { formatDate } = useLocaleService();
  const holderName = useHolderName(ctx.directory);
  const { project, detail, work } = view;
  const now = new Date();
  const counts = work === undefined ? null : countWork(work, ctx.me);
  const progress = work === undefined || view.done === undefined ? null : progressOf(work, view.done);
  const share = (id: string) => progress?.get(id.toLowerCase());
  // 다 끝난 덩어리의 날짜는 다음 날짜가 아니다.
  const next = nextMilestone((detail?.milestones ?? []).filter((m) => { const s = share(m.id); return !s || s.done < s.total; }), now);
  const left = next === null ? "" : formatMessage("workItems.project.daysLeft", { days: next.days });
  const milestones = [...(detail?.milestones ?? [])]
    .sort((a, b) => (detail!.milestones.length > MILESTONES ? Number(b.dueDate !== null) - Number(a.dueDate !== null) : 0))
    .slice(0, MILESTONES);
  // 지금 도는 업무 하나와 그것을 하는 쪽. 이름은 프로젝트를 볼 수 있는 사람이 이미 목록에서 보는 것이다.
  const doing = doingOf(view, ctx.me);
  const holder = doing === undefined ? null : holderAcross(holderNow(doing, steps.get(doing.number)), ctx.me, ctx.directory);
  const doer = holder === null ? undefined : holderName(holder);
  const stuck = work === undefined ? undefined : activeWork(work, ctx.me).find((i) => workStateOf(i, ctx.me) === "blocked");
  const line: ReactNode = stuck ? <><b data-work-state="blocked">{formatMessage(WORK_STATE_KEY.blocked)}</b>{stuck.title}</>
    : project.paused ? formatMessage("workItems.project.paused")
    : doing ? [doer, doing.title].filter(Boolean).join(", ")
      : work !== undefined && splitProposals(work).work.length > 0 ? formatMessage("workItems.project.nothingActive")
        : project.goal ?? "";
  const count = (state: "needsReply" | "blocked" | "doing") => (
    <span
      className="project-count"
      data-numeric=""
      data-tone={(counts?.[state] ?? 0) > 0 && state !== "doing" ? state : undefined}
      data-zero={counts !== null && counts[state] === 0 ? "" : undefined}
    >
      {counts?.[state] === undefined ? null : <><span className="project-count-name">{formatMessage(WORK_STATE_KEY[state])}</span>{counts[state]}</>}
    </span>
  );
  return (
    <li className="project-row" data-project={project.id}>
      <Link to={projectPath(project.id)} aria-label={project.name} className="project-open press-instant-fill focus-visible:focus-ring" />
      <span className="project-name">
        <b className="truncate">{project.name}</b>
        <span className="work-now">{line}</span>
      </span>
      <span className="project-milestones">
        {milestones.map((m) => {
          const s = share(m.id);
          return (
            <span key={m.id}>
              <span className="truncate">{m.name}</span>
              {s ? <ProgressBar done={s.done} total={s.total} label={formatMessage("workItems.group.progress", s)} /> : null}
            </span>
          );
        })}
      </span>
      {count("needsReply")}
      {flows ? count("blocked") : null}
      {count("doing")}
      <span className="project-date">
        {next === null ? null : (
          <>
            <b data-numeric="">{formatDate(localDay(next.milestone.dueDate!)!, DAY)}</b>
            <span className="truncate">{[next.milestone.name, left].join(", ")}</span>
          </>
        )}
      </span>
    </li>
  );
}

function Overview({ views, steps, ctx }: { views: readonly ProjectView[]; steps: StepsOf; ctx: WorkListContext }) {
  const formatMessage = useFormatMessage();
  const flows = views.some(flowsOf);
  return (
    <section className="work-home">
      <Decisions views={views} ctx={ctx} />
      <div>
        <h2 className="work-section-name">{formatMessage("workItems.project.title")}</h2>
        <ul className="work-card project-rows" data-flows={flows ? "" : undefined} data-testid="project-rows">
          <li className="project-row" data-head="" aria-hidden="true">
            <span />
            <span>{formatMessage(flows ? "workItems.flow.progress" : "workItems.property.milestone")}</span>
            <span className="project-count">{formatMessage(WORK_STATE_KEY.needsReply)}</span>
            {flows ? <span className="project-count">{formatMessage(WORK_STATE_KEY.blocked)}</span> : null}
            <span className="project-count">{formatMessage(WORK_STATE_KEY.doing)}</span>
            <span className="project-date">{formatMessage("workItems.project.nextDate")}</span>
          </li>
          {views.map((view) => <ProjectRow key={view.project.id} view={view} ctx={ctx} flows={flows} steps={steps} />)}
        </ul>
      </div>
    </section>
  );
}

function Active({ views, steps, ctx }: { views: readonly ProjectView[]; steps: StepsOf; ctx: WorkListContext }) {
  const formatMessage = useFormatMessage();
  const [by, setBy] = useState<"project" | "mixed">("project");
  const rowsOf = (view: ProjectView) => activeWork(ctx.edits.shown(view.work ?? []), ctx.me).map((item) => ({ item, view }));
  // 섞은 목록의 차례도 우선순위 · 상태 · 만든 차례다. 프로젝트마다 이미 선 차례를 한 번에 다시 세운다.
  const all = views.flatMap(rowsOf);
  const order = new Map(activeWork(all.map((r) => r.item), ctx.me).map((item, i) => [item.id, i]));
  const groups = by === "mixed"
    ? [{ view: null, rows: [...all].sort((a, b) => order.get(a.item.id)! - order.get(b.item.id)!) }]
    : views.map((view) => ({ view, rows: rowsOf(view) })).filter((g) => g.rows.length > 0);
  const loading = views.some((v) => v.work === undefined);
  return (
    <div className="work-stack">
      <div className="work-list">
        <SegmentedControl
          legend={formatMessage("workItems.viewBar.groupBy")}
          className="justify-self-start"
          value={by}
          onValueChange={setBy}
          options={[
            { value: "project", label: formatMessage("workItems.project.groupByProject") },
            { value: "mixed", label: formatMessage("workItems.project.mixed") },
          ]}
        />
      </div>
      {all.length > 0 ? (
        <ActiveWorkList
          groups={groups}
          steps={steps}
          ctx={ctx}
          head={(view, count) => (
            <div className="group-head" data-open="">
              <h2>
                <Link to={projectPath(view.project.id)} className="group-head-name press-instant-fill hover:bg-surface-hover focus-visible:focus-ring">
                  <span className="truncate">{view.project.name}</span>
                  <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-icon" />
                </Link>
              </h2>
              <span className="flex-1" />
              <span data-numeric="" className="shrink-0 text-meta text-ink-muted">{formatMessage("workItems.group.count", { count })}</span>
            </div>
          )}
        />
      ) : loading ? null : <div className="work-card work-state-card">{formatMessage("workItems.project.nothingActive")}</div>}
    </div>
  );
}

/** 보관한 프로젝트. 접혀 있고, 여는 이름뿐이다. 다시 꺼내는 길은 서버에 없다(ADR-0236 D1). */
function Archived({ projects }: { projects: readonly Project[] }) {
  const formatMessage = useFormatMessage();
  const [open, setOpen] = useState(false);
  return (
    <section>
      <Button size="sm" variant="ghost" aria-expanded={open} className="project-fold tap-target font-normal text-ink-muted" onClick={() => setOpen(!open)}>
        {formatMessage("workItems.project.archivedCount", { count: projects.length })}
        <ChevronRight aria-hidden="true" />
      </Button>
      {open ? (
        <ul className="work-card mt-2">
          {projects.map((p) => (
            <li key={p.id} className="project-archived">
              <Link to={projectPath(p.id)} className="truncate press-instant-fill hover:bg-surface-hover focus-visible:focus-ring">{p.name}</Link>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

export function ProjectHome({ views, archived, tab, person, ctx, picking, onPicking, onCreate, notices }: {
  views: readonly ProjectView[];
  archived: readonly Project[];
  tab: "overview" | "active" | "people";
  /** 「사람」에서 한 사람만 볼 때. */
  person: string | null;
  ctx: WorkListContext;
  /** 새 업무를 어느 프로젝트에 둘지 고르는 창. 글쇠 C도 이 창을 연다. */
  picking: boolean;
  onPicking: (open: boolean) => void;
  /** 누른 단추를 넘긴다: 창을 닫으면 초점이 그리로 돌아간다(WebKit은 누른 단추에 초점을 주지 않는다). */
  onCreate: (opener: HTMLElement) => void;
  notices: (read?: StepsRead) => ReactNode;
}) {
  const formatMessage = useFormatMessage();
  const navigate = useNavigate();
  const title = formatMessage("workItems.nav.title");
  // 쥔 쪽은 목록에 없어 필요한 줄만 따로 읽는다. 「한눈에」는 프로젝트마다 한 마디에 드는 하나뿐이고, 못 읽으면 이름 없이 선다.
  const items = views.flatMap((v) => v.work ?? []);
  const read = useWorkSteps(tab === "active" ? needsSteps(activeWork(items, ctx.me)) : heldSteps(tab === "people" ? items : views.flatMap((v) => doingOf(v, ctx.me) ?? [])));
  const { steps } = read;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="projects-route">
      <header className="admin-head-edge shrink-0 bg-pane">
        <div className="work-head-row">
          <SidebarDrawerToggle />
          <h1 className="me-auto min-w-0 truncate text-title font-bold text-ink">{title}</h1>
          <TryOnHeadSlot />
          <Button asChild size="sm" variant="ghost" className="tap-target"><Link to={CHANNEL_WORK_PATH}>{formatMessage("workItems.project.channelWork")}</Link></Button>
          {views.length === 0 ? null : <Button size="sm" variant="secondary" className="project-new tap-target" onClick={(e) => onCreate(e.currentTarget)}>{formatMessage("workItems.project.create")}</Button>}
          {views.length === 0 ? null : <Picker
            label={formatMessage("workItems.project.title")}
            width="sm"
            align="end"
            open={picking}
            onOpenChange={onPicking}
            items={views.map(({ project }) => ({ id: project.id, label: project.name }))}
            value={[]}
            onPick={(id) => navigate(projectPath(id), { state: composeState })}
            trigger={
              <Button size="sm" aria-label={formatMessage("workItems.list.new")} className="project-new-work tap-target" aria-keyshortcuts="C">
                <Plus aria-hidden="true" /><span>{formatMessage("workItems.list.new")}</span>
              </Button>
            }
          />}
        </div>
        {views.length === 0 ? null : <div className="work-head-tabs">
          <UnderlineTabs
            label={title}
            activeId={tab}
            items={[
              { id: "overview", label: formatMessage("workItems.project.tabOverview"), to: "/work" },
              { id: "active", label: formatMessage("workItems.project.tabActive"), to: "/work?view=now" },
              { id: "people", label: formatMessage("workItems.project.tabPeople"), to: PEOPLE_PATH },
            ]}
          />
        </div>}
      </header>
      {notices(tab === "overview" ? undefined : read)}
      <div className="work-ground">
        <div className="work-stack gap-6">
          {views.length === 0 ? (
            <div className="work-home">
              <div className="work-card work-state-card">
                {formatMessage("workItems.project.noProjects")}
                <Button size="sm" className="project-new tap-target" onClick={(e) => onCreate(e.currentTarget)}>{formatMessage("workItems.project.create")}</Button>
              </div>
            </div>
          ) : tab === "active" ? <Active views={views} steps={steps} ctx={ctx} />
            : tab === "people" ? <People views={views} steps={steps} ctx={ctx} person={person} />
              : <Overview views={views} steps={steps} ctx={ctx} />}
          {archived.length > 0 && (tab === "overview" || views.length === 0) ? <div className="work-home"><Archived projects={archived} /></div> : null}
        </div>
      </div>
    </div>
  );
}

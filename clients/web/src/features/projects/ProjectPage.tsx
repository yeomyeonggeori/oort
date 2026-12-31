import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ChevronDown, Ellipsis, Plus } from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { archiveProject, removeProjectMember } from "@momo/core/features/projects/api";
import { isLastLead } from "@momo/core/features/projects/model";
import { holderNow } from "@momo/core/features/projects/steps";
import { countWork, filterWork, pickOf, splitProposals, WORK_GROUPINGS, type WorkGrouping, type WorkLook } from "@momo/core/features/projects/work";
import { WORK_PRIORITIES, WORK_PRIORITY_KEY, WORK_STATE_KEY } from "@momo/core/features/workItems/workState";
import { memberFor } from "@momo/core/features/workspace/directory";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import type { RosterMember } from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import { SidebarDrawerToggle } from "@/app/SidebarDrawerToggle";
import { Button } from "@/design/ui/button";
import { ConfirmDialog } from "@/design/ui/confirm-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/design/ui/dropdown-menu";
import { IconButton } from "@/design/ui/icon-button";
import { Picker } from "@/design/ui/picker";
import { UnderlineTabs } from "@/design/ui/underline-tabs";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { MemberFaces } from "@/features/common/MemberFaces";
import { Skeleton } from "@/features/common/States";
import { TryOnHeadSlot } from "@/features/settings/appearance/TryOnHeadSlot";
import { PriorityMark } from "@/features/workItems/WorkMarks";
import { WorkViewBar, type WorkFilterItem } from "@/features/workItems/WorkViewBar";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { projectFlowPath, projectPath, projectTeamPath } from "./paths";
import { ProjectSettings } from "./ProjectSettings";
import { ProjectTeam, RemoveConfirm, useLeave } from "./ProjectTeam";
import { readProjectLook, writeProjectLook } from "./projectMemory";
import { flowsOf, type ProjectView } from "./useProjects";
import { useProjectWrite } from "./useProjectWrite";
import { heldSteps, needsSteps, useWorkSteps, type StepsRead } from "./useWorkSteps";
import { WorkFlowTab } from "./WorkFlowTab";
import { ProjectWorkList, type WorkListContext } from "./WorkList";

// Reading this as: one project's open work, grouped and filtered in place, for internal team users on web + Tauri, density 8/10,
// motion 1/10.
//
// 프로젝트의 목록과 흐름 (#8202, 확정 화면 3판 「목록」 · 「흐름」). 덩어리가 있으면 덩어리로, 없으면 상태로 묶는 것이 기본이다.

const GROUPING_KEY = {
  milestone: "workItems.property.milestone",
  stage: "workItems.property.stage",
  state: "workItems.field.status",
  priority: "workItems.property.priority",
  agent: "workItems.property.agent",
} as const satisfies Record<WorkGrouping, PlainMessageKey>;

/** `group`이 비면 고르지 않은 것이라 프로젝트에 맞는 기본이 선다. */
interface Look extends WorkLook { group: WorkGrouping | null }
const NONE = { quick: null, query: "", picked: [] } as const satisfies WorkLook;
const ALL: Look = { ...NONE, group: null };

/** 마지막에 쓰던 묶기와 거르기(프로젝트마다, 이 기기). 찾던 글은 기억하지 않는다. 모르는 값은 버린다. */
function readLook(id: string): Look {
  const saved = readProjectLook(id) as Partial<Look> | null | undefined;
  return {
    ...ALL,
    quick: saved?.quick === "needsReply" || saved?.quick === "blocked" || saved?.quick === "doing" ? saved.quick : null,
    group: WORK_GROUPINGS.find((g) => g === saved?.group) ?? null,
    picked: Array.isArray(saved?.picked) ? saved.picked.filter((p) => typeof p === "string") : [],
  };
}

export function ProjectPage({ view, views, tab: requested, ctx, notices, newSignal }: {
  view: ProjectView;
  tab: "list" | "flow" | "team";
  views: readonly ProjectView[];
  ctx: WorkListContext;
  notices: (read: StepsRead) => ReactNode;
  /** 글쇠 C를 누를 때마다 커진다. */
  newSignal: number;
}) {
  const formatMessage = useFormatMessage();
  const navigate = useNavigate();
  const { project, detail } = view;
  const personal = Boolean(project.personalOwnerId || detail?.project.personalOwnerId);
  const tab = personal && requested === "team" ? "list" : requested;
  const asked = (useLocation().state as { newWork?: unknown } | null)?.newWork === true;
  const [look, setLook] = useState(() => readLook(project.id));
  const [composing, setComposing] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const back = useRef<string | null>(null);

  const change = useCallback((next: Partial<Look>) => setLook((prev) => ({ ...prev, ...next })), []);
  useEffect(() => {
    writeProjectLook(project.id, { quick: look.quick, group: look.group, picked: look.picked });
  }, [project.id, look.quick, look.group, look.picked]);

  const flows = flowsOf(view);
  const milestones = detail?.milestones ?? [];
  const known = look.group !== null && (flows || (look.group !== "milestone" && look.group !== "stage")) ? look.group : null;
  // 새 업무 줄이 「맡길 수 있음」에 선 동안에는 묶기를 바꾸지 않는다: 첫 업무가 생기며 기본이 덩어리로 바뀌면 치던 줄이 사라진다.
  const group: WorkGrouping = composing === "ready" ? "state" : known ?? (flows && milestones.length > 0 ? "milestone" : "state");
  // 새 업무 줄은 덩어리로 묶었으면 그 덩어리(말하지 않았으면 덩어리 없음)에, 아니면 「맡길 수 있음」 끝에 선다. 친 업무가 거르기에 가려지지
  // 않게 거르기를 풀고, 새 업무의 자리가 없는 묶기면 상태로 묶는다.
  const archived = project.archived;
  const compose = useCallback((home?: string) => {
    if (archived) return;
    const by = group === "milestone" ? group : "state";
    change({ ...NONE, ...(group === by ? {} : { group: by }) });
    setComposing(by === "state" ? "ready" : home ?? "");
  }, [archived, change, group]);
  const seen = useRef(newSignal);
  useEffect(() => {
    if (newSignal === seen.current) return;
    seen.current = newSignal;
    compose();
    if (tab !== "list") navigate(projectPath(project.id));
  }, [newSignal, compose, tab, navigate, project.id]);
  useEffect(() => {
    if (!asked) return;
    compose();
    navigate(projectPath(project.id), { replace: true, state: null });
  }, [asked, compose, navigate, project.id]);
  // 새 업무 줄을 닫으면 초점은 그 줄을 다시 여는 단추로 간다.
  useEffect(() => {
    if (composing !== null || back.current === null) return;
    const at = back.current;
    back.current = null;
    const again = [...(root.current?.querySelectorAll<HTMLElement>("[data-new-work]") ?? [])];
    (again.find((b) => b.dataset.newWork === at) ?? again[0])?.focus();
  });

  const membersOf = (kind: "human" | "agent") =>
    (detail?.members ?? []).filter((m) => m.kind === kind).map((m) => memberFor(ctx.directory, m.memberId)).filter((m): m is RosterMember => m !== null);
  const people = membersOf("human");
  const agents = membersOf("agent");
  const replyWord = formatMessage(WORK_STATE_KEY.needsReply);
  const teamWord = formatMessage("workItems.project.tabTeam");
  const names = (members: readonly RosterMember[]) => members.map((m) => m.displayName).join(", ");

  const work = view.work === undefined ? undefined : ctx.edits.shown(splitProposals(view.work).work);
  const filters: WorkFilterItem[] = [
    ...WORK_PRIORITIES.map((p) => ({ id: pickOf("priority", p), label: formatMessage(WORK_PRIORITY_KEY[p]), group: formatMessage("workItems.property.priority"), lead: <PriorityMark priority={p} />, chip: <PriorityMark priority={p} /> })),
    ...([["assignee", people, "workItems.field.assignee"], ["agent", agents, "workItems.property.agent"]] as const).flatMap(([kind, members, group]) =>
      members.map((m) => ({ id: pickOf(kind, m.id), label: m.displayName, group: formatMessage(group), lead: <MemberAvatar member={m} size="sm" />, chip: <MemberAvatar member={m} size="2xs" /> }))),
  ];
  // 프로젝트에서 빠진 사람으로 거르던 기억은 버린다: 고를 수 없는 값이 조용히 목록을 비우지 않게.
  const picked = detail === undefined ? look.picked : look.picked.filter((id) => filters.some((f) => f.id === id));
  // 앞 업무의 이름과 쥔 쪽은 목록에 없어, 그것이 필요한 줄만 따로 읽는다. 목록과 흐름과 거르기가 나눠 쓴다. 「사람과 에이전트」는 내 프로젝트 모두에서 쥔 쪽만 본다.
  const read = useWorkSteps(tab === "team" ? heldSteps([view, ...views.filter((v) => v.project.id !== project.id)].flatMap((v) => v.work ?? [])) : work === undefined ? [] : needsSteps(work));
  const { steps } = read;
  const shown = work === undefined ? [] : filterWork(work, { ...look, picked }, ctx.me, steps);
  const drafting = ctx.edits.drafts.some((d) => d.projectId === project.id);
  const filtered = look.quick !== null || look.query !== "" || picked.length > 0;
  // 에이전트로 거르는데 누가 쥐었는지 모르는 업무가 있으면 「맞는 업무가 없어요」라고 하지 않는다.
  const unsure = picked.some((id) => id.startsWith("agent:")) && (work ?? []).some((i) => holderNow(i, steps.get(i.number)) === undefined);
  const empty = work !== undefined && shown.length === 0 && !unsure;
  const none = empty && composing === null && !drafting && (filtered || (view.done?.length ?? 0) === 0);

  return (
    <div ref={root} className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="project-page">
      <header className="admin-head-edge shrink-0 bg-pane">
        <div className="work-head-row">
          <SidebarDrawerToggle />
          <IconButton size="sm" label={formatMessage("workItems.project.back")} tooltipSide="bottom" className="tap-target text-ink-muted" onClick={() => navigate("/work")}>
            <ArrowLeft aria-hidden="true" />
          </IconButton>
          <h1 className="min-w-0 max-w-full">
            <Picker
              label={formatMessage("workItems.project.title")}
              width="sm"
              items={views.map((v) => {
                const waiting = v.work === undefined ? 0 : countWork(v.work, ctx.me).needsReply;
                return { id: v.project.id, label: v.project.name, note: waiting > 0 ? [replyWord, waiting].join(" ") : undefined };
              })}
              value={[project.id]}
              onPick={(id) => navigate(projectPath(id))}
              trigger={
                <Button variant="ghost" size="sm" className="tap-target max-w-full px-2 text-title">
                  <span className="truncate">{project.name}</span>
                  <ChevronDown aria-hidden="true" className="text-icon" />
                </Button>
              }
            />
          </h1>
          {archived ? <span className="work-tag">{formatMessage("workItems.project.archivedTag")}</span> : null}
          <span className="work-goal">{project.goal}</span>
          <TryOnHeadSlot />
          {!personal && (people.length > 0 || agents.length > 0) ? (
            <Link to={projectTeamPath(project.id)} aria-label={[teamWord, names([...people, ...agents])].join(", ")} className="project-faces press-instant-fill hover:bg-surface-hover focus-visible:focus-ring">
              <MemberFaces members={people} max={3} />
              <MemberFaces members={agents} max={4} />
            </Link>
          ) : null}
          {detail === undefined ? null : <ProjectMenu view={{ ...view, detail }} me={ctx.me} />}
        </div>
        <div className="work-head-tabs">
          <UnderlineTabs
            label={project.name}
            activeId={tab}
            items={[
              { id: "list", label: formatMessage("workItems.nav.title"), to: projectPath(project.id) },
              ...(flows ? [{ id: "flow" as const, label: formatMessage("workItems.flow.tab"), to: projectFlowPath(project.id) }] : []),
              ...(personal ? [] : [{ id: "team" as const, label: teamWord, to: projectTeamPath(project.id) }]),
            ]}
          />
        </div>
      </header>
      {notices(read)}
      {tab === "team" ? (
        <div className="work-ground">{detail === undefined ? <Skeleton ready={false} rows={6} className="p-2" /> : <ProjectTeam view={{ ...view, detail }} views={views} steps={steps} ctx={ctx} />}</div>
      ) : <div className="work-ground">
        <div className="work-stack">
          <div className="work-list">
            <WorkViewBar
              counts={work === undefined ? {} : countWork(work, ctx.me)}
              quick={look.quick}
              onQuick={(quick) => change({ quick })}
              query={look.query}
              onQuery={(query) => change({ query })}
              filters={filters}
              picked={picked}
              onPicked={(next) => change({ picked: next })}
              onClear={() => change(NONE)}
              groups={tab === "flow" ? [] : WORK_GROUPINGS.filter((g) => flows || (g !== "milestone" && g !== "stage")).map((g) => ({ id: g, label: formatMessage(GROUPING_KEY[g]) }))}
              group={group}
              onGroup={(next) => { setComposing(null); change({ group: next as WorkGrouping }); }}
              onNew={archived ? undefined : () => { compose(); if (tab === "flow") navigate(projectPath(project.id)); }}
            />
          </div>
          {work === undefined || (tab === "flow" && detail === undefined) || (unsure && shown.length === 0 && read.failed.size === 0) ? <Skeleton ready={false} rows={6} className="p-2" /> : tab === "flow" ? (
            shown.length === 0 ? null : <WorkFlowTab view={{ ...view, detail: detail! }} items={shown} steps={steps} ctx={ctx} filtered={filtered} />
          ) : (
            <ProjectWorkList
              view={view}
              items={shown}
              by={group}
              filtered={filtered}
              steps={steps}
              composing={composing}
              onCompose={compose}
              onCloseComposer={() => { back.current = composing; setComposing(null); }}
              ctx={ctx}
            />
          )}
          {none || (tab === "flow" && empty) ? (
            <div className="work-list">
              <div className="work-card work-state-card">
                {formatMessage(work.length === 0 ? "workItems.project.empty" : "workItems.project.noMatch")}
                {work.length === 0 ? archived ? null : (
                  <Button size="sm" className="tap-target" onClick={() => compose()} data-new-work=""><Plus aria-hidden="true" />{formatMessage("workItems.list.new")}</Button>
                ) : (
                  <Button size="sm" variant="secondary" className="tap-target" onClick={() => change(NONE)}>{formatMessage("workItems.viewBar.clear")}</Button>
                )}
              </div>
            </div>
          ) : null}
        </div>
      </div>}
    </div>
  );
}

/** 프로젝트의 일. 이끄는 사람에게는 설정과 보관이, 누구에게나 나가기가 선다. 보관한 뒤에는 연결 기록을 읽을 수만 있다. */
function ProjectMenu({ view, me }: { view: ProjectView & { detail: NonNullable<ProjectView["detail"]> }; me: string }) {
  const formatMessage = useFormatMessage();
  const { workspaceId } = useSession();
  const { project, detail } = view;
  const write = useProjectWrite(workspaceId, project.id);
  const leave = useLeave(project.id);
  const [asking, setAsking] = useState<"settings" | "archive" | "leave" | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const canEdit = project.myRole === "lead" && !project.archived;
  const close = () => { setAsking(null); write.clear(); };
  const archiveError = write.failure("archive");
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <IconButton ref={opener} size="sm" tooltip={false} label={formatMessage("workItems.project.moreOf", { name: project.name })} className="tap-target ms-auto text-ink-muted">
            <Ellipsis aria-hidden="true" />
          </IconButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {canEdit || (project.myRole === "lead" && detail.newsChannel?.linked) ? <DropdownMenuItem onSelect={() => setAsking("settings")}>{formatMessage("workItems.project.settings")}</DropdownMenuItem> : null}
          {canEdit ? <DropdownMenuItem onSelect={() => setAsking("archive")}>{formatMessage("workItems.project.archive")}</DropdownMenuItem> : null}
          {isLastLead(detail, me)
            ? canEdit ? null : <DropdownMenuItem disabled>{formatMessage("workItems.project.lastLead")}</DropdownMenuItem>
            : <DropdownMenuItem onSelect={() => setAsking("leave")}>{formatMessage("workItems.project.leave")}</DropdownMenuItem>}
        </DropdownMenuContent>
      </DropdownMenu>
      <ProjectSettings detail={detail} opener={opener.current} open={asking === "settings"} onOpenChange={(open) => { if (!open) close(); }} />
      <ConfirmDialog
        open={asking === "archive"}
        onOpenChange={(open) => { if (!open) close(); }}
        opener={opener.current}
        tone="destructive"
        title={formatMessage("workItems.project.archiveTitle")}
        description={formatMessage("workItems.project.archiveBody")}
        confirmLabel={formatMessage("workItems.project.archive")}
        busyLabel={formatMessage("workItems.project.saving")}
        cancelLabel={formatMessage("workItems.create.cancel")}
        busy={write.busy("archive")}
        error={archiveError === null ? null : formatMessage(archiveError)}
        onConfirm={async () => { if (await write.run("archive", () => archiveProject(workspaceId, project.id))) close(); }}
        testId="project-archive"
      />
      <RemoveConfirm
        asking={asking === "leave" ? { name: "", me: true } : null}
        archived={project.archived}
        busy={write.busy("leave")}
        opener={opener.current}
        error={write.failure("leave")}
        onClose={close}
        onConfirm={async () => { if (await write.run("leave", () => removeProjectMember(workspaceId, project.id, me))) leave(); }}
      />
    </>
  );
}

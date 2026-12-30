import { useRef, useState, type ReactNode } from "react";
import { ChevronDown, Ellipsis, Plus, Terminal } from "lucide-react";
import { flushSync } from "react-dom";
import { Link, useNavigate } from "react-router-dom";
import { addProjectMember, removeProjectMember, setProjectRole, setStageHandler } from "@momo/core/features/projects/api";
import { AGENTS_START_STAGES, isLastLead, PROJECT_SEATS, type ProjectDetail, type ProjectMember, type ProjectStage, type StageHandler } from "@momo/core/features/projects/model";
import { stoppedByStageChange, workOfMember } from "@momo/core/features/projects/work";
import { memberFor } from "@momo/core/features/workspace/directory";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { uuidEq, type RosterMember } from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import { Button } from "@/design/ui/button";
import { ConfirmDialog } from "@/design/ui/confirm-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/design/ui/dropdown-menu";
import { IconButton } from "@/design/ui/icon-button";
import { Picker, type PickerItem } from "@/design/ui/picker";
import { Switch } from "@/design/ui/switch";
import { lazyScreen } from "@/features/common/lazyScreen";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { rememberSettingsOpener } from "@/features/settings/settingsFocus";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { isMacDesktop } from "@/lib/tauri";
import { projectToolsPath } from "./paths";
import type { ProjectView } from "./useProjects";
import { useForgetProject, useProjectWrite } from "./useProjectWrite";
import { useStacked } from "./useStacked";
import type { StepsOf } from "./useWorkSteps";
import type { WorkListContext } from "./WorkList";
import { connectionToolName } from "./workWords";

// Reading this as: a project's agents, people and who takes each stage, for internal team users on web + Tauri, density 7/10,
// motion 1/10.
//
// 「사람과 에이전트」 (#8202, 확정 화면 3판, ADR-0236 D3 ~ D5). 저장 단추가 없다: 바꾸면 그 자리에서 간다. 이끄는 사람만 바꾸고 다른 멤버는
// 읽는다. 보관한 프로젝트에서는 **빼기와 나가기만** 남는다.
// 확정 화면은 한 단계에 여럿을 세우지만 서버는 하나만 받는다: 「비는 쪽」이거나, 정한 하나다. 단계를 사람 ↔ 에이전트로 바꾸는 것은 열지
// 않는다(기다리는 확인이 되돌려지는 큰 바꾸기라 따로 물어야 한다).

/** 맥 앱에서만 받는다. */
const MyComputer = lazyScreen(() => import("./repoAttach/MyComputer").then((m) => m.MyComputer), { waiting: null });

const active = (m: RosterMember) => m.status === "active";
const ANY = "any";
const ASSIGNEE = "assignee";

export function ProjectTeam({ view, views, steps, ctx }: { view: ProjectView & { detail: ProjectDetail }; views: readonly ProjectView[]; steps: StepsOf; ctx: WorkListContext }) {
  const formatMessage = useFormatMessage();
  const { workspaceId } = useSession();
  const { project, detail } = view;
  const write = useProjectWrite(workspaceId, project.id);
  const lead = project.myRole === "lead";
  const canEdit = lead && !project.archived;
  const failureAt = (at: string): ReactNode => {
    const key = write.failure(at);
    return key === null ? null : <p role="alert" className="project-failed">{formatMessage(key)}</p>;
  };
  const add = (memberId: string) => write.run(memberId, () => addProjectMember(workspaceId, project.id, memberId), "workItems.project.cannotAdd");
  const seat = (memberId: string) => detail.members.find((m) => uuidEq(m.memberId, memberId));
  // 켜고 끌 수 없는 사람과 보관한 프로젝트에는 든 에이전트만 선다.
  const agents = agentsOf(ctx, detail).filter((a) => canEdit || seat(a.id) !== undefined);
  const shared = { detail, write, failureAt, canEdit, ctx };
  // 「내 컴퓨터」가 서나. 맥 앱에서는 셸과 서버가 아니라고 할 때까지 선다고 본다: 읽는 사이에 차례와 링크가 바뀌어 보이지 않게.
  const onMac = isMacDesktop();
  const [mine, setMine] = useState(onMac);
  // 읽는 차례와 Tab 차례는 보이는 차례다(#8126): 좁아서 한 줄로 쌓이면 단계 · 사람이 에이전트보다 먼저 선다. 「내 컴퓨터」가 서면 에이전트와 그것이 앞이다
  // (#8080): 붙이는 칸이 곁에 서면 화면이 좁아지는데, 그때 방금 누른 줄이 보여야 한다.
  const box = useRef<HTMLDivElement>(null);
  const stagesFirst = useStacked(box) && !mine;
  const left = (
    <div key="agents" className="project-team-side">
      <section>
        <h2 className="work-section-name">{formatMessage("workItems.project.agents")}</h2>
        <ul className="work-card project-seats">
          {agents.length === 0 ? <li className="text-code text-ink-muted">{formatMessage("workItems.project.noneNow")}</li> : null}
          {agents.map((agent) => {
            const own = seat(agent.id);
            return (
              <li key={agent.id} data-off={own === undefined ? "" : undefined}>
                <MemberAvatar member={agent} size="md" off={own === undefined || !own.available} />
                <span className="grid min-w-0 flex-1">
                  <b className="truncate">{agent.displayName}</b>
                  <Doing agent={agent} seat={own} view={view} views={views} steps={steps} ctx={ctx} />
                  {failureAt(agent.id)}
                </span>
                {canEdit ? (
                  <Switch
                    checked={own !== undefined}
                    disabled={write.busy(agent.id)}
                    aria-label={formatMessage("workItems.project.useAgent", { name: agent.displayName })}
                    onCheckedChange={(on) => void (on ? add(agent.id) : write.remove(own?.memberId ?? agent.id))}
                  />
                ) : null}
              </li>
            );
          })}
          {/* 내 도구를 이 프로젝트에 잇는 길. 연결은 사람마다의 것이라 이끄는 사람이 아니어도 선다. */}
          {project.archived || mine ? null : (
            <li>
              <Button asChild size="sm" variant="ghost" className="tap-target font-normal text-ink-muted">
                <Link to={projectToolsPath(project.id)} data-testid="project-tools" onClick={(event) => rememberSettingsOpener(event.currentTarget)}>
                  <Terminal aria-hidden="true" />
                  {formatMessage("settings.navD.sectionDevTools")}
                </Link>
              </Button>
            </li>
          )}
        </ul>
      </section>
      {onMac ? <MyComputer key={project.id} project={project} isGuest={memberFor(ctx.directory, ctx.me)?.role === "guest"} work={view.work} steps={steps} onStands={setMine} /> : null}
    </div>
  );
  const right = (
    <div key="stages" className="project-team-side project-team-right">
      <section>
        <div className="flex items-baseline gap-2">
          <h2 className="work-section-name">{formatMessage("workItems.project.stages")}</h2>
          {lead ? null : <span className="ms-auto text-meta text-ink-muted">{formatMessage("workItems.project.leadOnly")}</span>}
        </div>
        <ol className="work-card project-stages">
          {detail.stages.map((stage) => <Stage key={stage.id} stage={stage} projectId={project.id} work={view.work} steps={steps} {...shared} />)}
        </ol>
      </section>
      <People view={view} lead={lead} {...shared} />
    </div>
  );
  return (
    <div ref={box} className="project-team" data-stacked={stagesFirst ? "" : undefined} data-mine={mine ? "" : undefined} data-testid="project-team">
      {stagesFirst ? [right, left] : [left, right]}
    </div>
  );
}

/** 넣을 수 있는 에이전트와 이미 든 에이전트. 켜고 꺼도 자리가 옮겨지지 않게 이름 차례다. 부를 수 없는 것은 서버가 넣을 때 거절한다. */
function agentsOf(ctx: WorkListContext, detail: ProjectDetail): RosterMember[] {
  const inside = new Set(detail.members.map((m) => m.memberId.toLowerCase()));
  return ctx.directory.members
    .filter((m) => m.kind === "agent" && (active(m) || inside.has(m.id.toLowerCase())))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
}

/** 그 에이전트가 지금 하는 일. 바쁜지는 에이전트에게만 보인다(ADR-0236 D10). 내가 볼 수 있는 프로젝트의 업무만 센다. */
function Doing({ agent, seat, view, views, steps, ctx }: { agent: RosterMember; seat: ProjectMember | undefined; view: ProjectView; views: readonly ProjectView[]; steps: StepsOf; ctx: WorkListContext }) {
  const formatMessage = useFormatMessage();
  const words = (() => {
    if (seat !== undefined && !seat.available) return formatMessage("workItems.project.agentUnavailable");
    if (views.some((v) => v.work === undefined)) return "";
    const read = [view, ...views.filter((v) => v.project.id !== view.project.id)].map((v) => ({ v, ...workOfMember(v.work ?? [], agent.id, "agent", ctx.me, steps) }));
    const held = read.flatMap(({ v, now }) => now.map((item) => ({ item, v })));
    const first = held[0];
    // 누가 쥐었는지 읽지 못한 업무가 있으면 「비어 있어요」라고 하지 않는다.
    if (first === undefined) return read.some((r) => r.unread) ? "" : formatMessage(AGENTS_START_STAGES ? "workItems.project.idle" : "workItems.project.agentCannotStart");
    const title = first.v.project.id === view.project.id ? first.item.title : [first.v.project.name, first.item.title].join(", ");
    return held.length === 1 ? title : formatMessage("workItems.project.busyWith", { title, count: held.length - 1 });
  })();
  return <span className="truncate text-meta text-ink-muted">{words}</span>;
}

type Shared = {
  detail: ProjectDetail;
  write: ReturnType<typeof useProjectWrite>;
  failureAt: (at: string) => ReactNode;
  canEdit: boolean;
  ctx: WorkListContext;
};

function Stage({ stage, projectId, work, steps, detail, write, failureAt, canEdit, ctx }: Shared & { stage: ProjectStage; projectId: string; work: ProjectView["work"]; steps: StepsOf }) {
  const formatMessage = useFormatMessage();
  const { workspaceId } = useSession();
  const { handler } = stage;
  const person = handler.kind === "person";
  const inside = (kind: "human" | "agent") => detail.members.filter((m) => m.kind === kind).flatMap((m) => {
    const member = memberFor(ctx.directory, m.memberId);
    return member === null ? [] : [{ seat: m, member }];
  });
  const face = (member: RosterMember, off = false) => <MemberAvatar member={member} size="sm" off={off} />;
  const nameOf = (id: string) => memberFor(ctx.directory, id)?.displayName ?? formatMessage("workItems.person.unknown");
  const items: PickerItem[] = person
    ? [
        { id: ASSIGNEE, label: formatMessage("workItems.project.itsAssignee") },
        ...inside("human").map(({ seat, member }): PickerItem => ({
          id: member.id, label: member.displayName, lead: face(member, !seat.available),
          locked: seat.available ? undefined : formatMessage("workItems.project.personUnavailable"),
        })),
      ]
    : [
        { id: ANY, label: formatMessage("workItems.project.anySide") },
        ...agentsOf(ctx, detail).map((member): PickerItem => {
          const seat = detail.members.find((m) => uuidEq(m.memberId, member.id));
          if (!AGENTS_START_STAGES) return { id: member.id, label: member.displayName, lead: face(member, seat?.available === false), locked: formatMessage("workItems.project.agentCannotStart") };
          return {
            id: member.id, label: member.displayName, lead: face(member, seat?.available === false),
            locked: seat === undefined ? formatMessage("workItems.project.notInProject") : seat.available ? undefined : formatMessage("workItems.project.agentUnavailable"),
            unlock: seat === undefined ? formatMessage("workItems.project.addAndAssign") : undefined,
          };
        }),
      ];
  const named = handler.kind === "agent" || (handler.kind === "person" && handler.memberId !== null) ? handler.memberId : null;
  const label = handler.kind === "connection"
    ? formatMessage("workItems.project.toolOf", { name: nameOf(handler.ownerMemberId), tool: connectionToolName(handler.tool) })
    : named !== null ? nameOf(named)
      : formatMessage(person ? "workItems.project.itsAssignee" : "workItems.project.anySide");
  const value = handler.kind === "connection" ? [] : [named ?? (person ? ASSIGNEE : ANY)].map((id) => items.find((i) => i.id.toLowerCase() === id.toLowerCase())?.id ?? id);
  const stuck = handler.kind === "agent" && !AGENTS_START_STAGES ? "workItems.project.agentCannotStart"
    : stage.available || handler.kind === "any" ? null
      : person ? "workItems.project.nobodyConfirms" : "workItems.project.nobodyTakes";
  // 하던 일이 멈추는 바꾸기는 먼저 묻는다. 멈출 것이 없으면 묻지 않는다. `stops`가 null이면 몇 개인지 모른다. 물음이 열려 있는 동안에도 도구가
  // 업무를 가져가거나 놓으므로, 묻는 말은 연 때의 수가 아니라 지금의 수다.
  const [asking, setAsking] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const stops = person ? 0 : stoppedByStageChange(work, stage.id, steps);
  const pick = (id: string) => {
    if (stops === 0 || value.includes(id)) return void change(id);
    write.clear();
    setAsking(id);
  };
  const change = (id: string) => {
    const next: StageHandler = id === ANY ? { kind: "any" } : person ? { kind: "person", memberId: id === ASSIGNEE ? null : id } : { kind: "agent", memberId: id };
    return write.run(stage.id, async () => {
      // 「넣고 맡기기」는 두 걸음이다. 넣기가 되고 맡기기가 안 되면 에이전트는 들어 있고 단계는 앞의 것이다. 실패는 이 단계에 선다.
      if (next.kind === "agent" && !detail.members.some((m) => uuidEq(m.memberId, next.memberId))) await addProjectMember(workspaceId, projectId, next.memberId);
      return setStageHandler(workspaceId, projectId, stage.id, next);
    }, "workItems.project.cannotAdd");
  };
  const chip = (
    <>
      {named !== null ? <MemberAvatar member={memberFor(ctx.directory, named)} size="xs" off={!stage.available} /> : null}
      <span className="truncate">{label}</span>
    </>
  );
  return (
    <li data-person={person ? "" : undefined}>
      <span className="grid min-w-0">
        <b className="truncate">{stage.name}</b>
        {person ? <span className="text-meta text-ink-muted">{formatMessage("workItems.project.peopleOnly")}</span> : null}
      </span>
      <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        {canEdit ? (
          <Picker
            label={stage.name}
            width={person ? "sm" : "md"}
            items={items}
            value={value}
            onPick={pick}
            trigger={
              <Button ref={trigger} size="sm" variant="ghost" busy={write.busy(stage.id)} aria-label={[stage.name, label].join(", ")} className="project-handler tap-target">
                {chip}
                <ChevronDown aria-hidden="true" className="text-icon" />
              </Button>
            }
          />
        ) : <span className="project-handler" data-still="">{chip}</span>}
        {/* 비는 쪽은 아직 아무도 없어도 정한 대로다. 정한 하나가 못 맡을 때만 말한다. */}
        {stuck ? <span className="text-meta text-danger">{formatMessage(stuck)}</span> : null}
        {failureAt(stage.id)}
      </span>
      <ConfirmDialog
        open={asking !== null}
        onOpenChange={(open) => { if (!open) { setAsking(null); write.clear(); } }}
        opener={trigger.current}
        title={formatMessage("workItems.project.changeTitle")}
        description={stops ? formatMessage("workItems.project.changeStops", { count: stops }) : formatMessage("workItems.project.changeMayStop")}
        confirmLabel={formatMessage("workItems.project.change")}
        busyLabel={formatMessage("workItems.project.saving")}
        cancelLabel={formatMessage("workItems.create.cancel")}
        busy={write.busy(stage.id)}
        error={write.failure(stage.id) === null ? null : formatMessage(write.failure(stage.id)!)}
        onConfirm={async () => { if (asking !== null && await change(asking)) setAsking(null); }}
        testId="project-stage-change"
      />
    </li>
  );
}

function People({ view, lead, detail, write, failureAt, canEdit, ctx }: Shared & { view: ProjectView; lead: boolean }) {
  const formatMessage = useFormatMessage();
  const { workspaceId } = useSession();
  const { project } = view;
  const people = detail.members.filter((m) => m.kind === "human");
  const [asking, setAsking] = useState<{ id: string; name: string; me: boolean } | null>(null);
  // 닫힌 뒤 초점이 갈 자리. 그만두면 누른 단추로, 빼서 그 줄이 사라졌으면 이 자리의 이름으로 간다.
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  const triggers = useRef(new Map<string, HTMLElement | null>());
  const heading = useRef<HTMLHeadingElement>(null);
  const leave = useLeave(project.id);
  const inside = new Set(people.map((m) => m.memberId.toLowerCase()));
  const outside = ctx.directory.members
    .filter((m) => m.kind === "human" && active(m) && m.role !== "guest" && !inside.has(m.id.toLowerCase()))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
  return (
    <section>
      <h2 ref={heading} tabIndex={-1} className="work-section-name focus-visible:focus-ring">{formatMessage("workItems.project.tabPeople")}</h2>
      <ul className="work-card project-seats">
        {people.map((seat) => {
          const member = memberFor(ctx.directory, seat.memberId);
          const name = member?.displayName ?? formatMessage("workItems.person.unknown");
          const me = uuidEq(seat.memberId, ctx.me);
          const last = isLastLead(detail, seat.memberId);
          const role = (next: "lead" | "member") => void write.run(seat.memberId, () => setProjectRole(workspaceId, project.id, seat.memberId, next));
          const sub = seat.available ? (seat.role === "lead" ? formatMessage("workItems.project.lead") : "") : formatMessage("workItems.project.personUnavailable");
          return (
            <li key={seat.memberId}>
              <MemberAvatar member={member} size="md" off={!seat.available} />
              <span className="grid min-w-0 flex-1">
                <b className="truncate">{name}</b>
                {sub === "" ? null : <span className="text-meta text-ink-muted">{sub}</span>}
                {failureAt(seat.memberId)}
              </span>
              {lead || me ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <IconButton ref={(node) => { triggers.current.set(seat.memberId, node); }} size="sm" tooltip={false} busy={write.busy(seat.memberId)} label={formatMessage("workItems.project.moreOf", { name })} className="tap-target text-ink-muted">
                      <Ellipsis aria-hidden="true" />
                    </IconButton>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {/* 하나 남은 이끄는 사람은 내리지도 빼지도 못한다. 누르고 거절당하게 두지 않고 까닭을 줄로 세운다. */}
                    {last ? <DropdownMenuItem disabled>{formatMessage("workItems.project.lastLead")}</DropdownMenuItem> : (
                      <>
                        {canEdit && seat.available ? (
                          <DropdownMenuItem onSelect={() => role(seat.role === "lead" ? "member" : "lead")}>
                            {formatMessage(seat.role === "lead" ? "workItems.project.makeMember" : "workItems.project.makeLead")}
                          </DropdownMenuItem>
                        ) : null}
                        <DropdownMenuItem onSelect={() => { setOpener(triggers.current.get(seat.memberId) ?? null); setAsking({ id: seat.memberId, name, me }); }}>
                          {formatMessage(me ? "workItems.project.leave" : "workItems.project.remove")}
                        </DropdownMenuItem>
                      </>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </li>
          );
        })}
        {canEdit && outside.length > 0 ? (
          <li>
            <Picker
              label={formatMessage("workItems.project.addPerson")}
              width="sm"
              items={outside.map((m) => ({ id: m.id, label: m.displayName, lead: <MemberAvatar member={m} size="sm" /> }))}
              value={[]}
              onPick={(id) => void write.run("add", () => addProjectMember(workspaceId, project.id, id), "workItems.project.cannotAdd")}
              trigger={
                <Button size="sm" variant="ghost" busy={write.busy("add")} disabled={detail.members.length >= PROJECT_SEATS} className="tap-target font-normal text-ink-muted">
                  <Plus aria-hidden="true" />
                  {formatMessage(detail.members.length >= PROJECT_SEATS ? "workItems.project.full" : "workItems.project.addPerson")}
                </Button>
              }
            />
            {failureAt("add")}
          </li>
        ) : null}
      </ul>
      <RemoveConfirm
        asking={asking}
        archived={project.archived}
        busy={asking !== null && write.busy(asking.id)}
        opener={opener}
        error={asking === null ? null : write.failure(asking.id)}
        onClose={() => { setAsking(null); write.clear(); }}
        onConfirm={async () => {
          if (asking === null) return;
          const { id, me } = asking;
          if (!(await (me ? write.run(id, () => removeProjectMember(workspaceId, project.id, id)) : write.remove(id)))) return;
          // 확인 창은 닫히는 그림에 새 자리를 읽지 않는다. 자리를 먼저 그린 뒤 닫는다.
          flushSync(() => setOpener(heading.current));
          setAsking(null);
          if (me) leave();
        }}
      />
    </section>
  );
}

/** 나간 뒤: 목록에서 바로 빼고 첫 화면으로. */
export function useLeave(projectId: string) {
  const { workspaceId } = useSession();
  const navigate = useNavigate();
  const forget = useForgetProject(workspaceId);
  return () => {
    navigate("/work");
    forget(projectId);
  };
}

/** 빼기와 나가기의 확인. 보관한 프로젝트에는 다시 넣을 수 없어 그 말을 누르기 전에 한다(ADR-0236 D3). */
export function RemoveConfirm({ asking, archived, busy, error, opener, onClose, onConfirm }: {
  asking: { name: string; me: boolean } | null;
  archived: boolean;
  busy: boolean;
  error: PlainMessageKey | null;
  opener: HTMLElement | null;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const formatMessage = useFormatMessage();
  const me = asking?.me === true;
  return (
    <ConfirmDialog
      open={asking !== null}
      onOpenChange={(open) => { if (!open) onClose(); }}
      opener={opener}
      tone="destructive"
      title={me ? formatMessage("workItems.project.leaveTitle") : formatMessage("workItems.project.removeTitle", { name: asking?.name ?? "" })}
      description={formatMessage(me ? "workItems.project.leaveBody" : "workItems.project.removeBody")}
      warning={archived ? formatMessage(me ? "workItems.project.leaveForGood" : "workItems.project.noReturn") : undefined}
      confirmLabel={formatMessage(me ? "workItems.project.leave" : "workItems.project.remove")}
      busyLabel={formatMessage("workItems.project.saving")}
      cancelLabel={formatMessage("workItems.create.cancel")}
      busy={busy}
      error={error === null ? null : formatMessage(error)}
      onConfirm={onConfirm}
      testId="project-remove"
    />
  );
}

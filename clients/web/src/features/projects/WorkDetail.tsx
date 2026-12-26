import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { ArrowRight, CalendarDays, ChevronRight, CornerDownLeft, Ellipsis, Maximize2, Minimize2, X } from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { AGENTS_START_STAGES, localDay, type StageHandler } from "@momo/core/features/projects/model";
import { chooseStageHandler, historyOf, holderNow, moveToStage, redactStep, releaseStep, sentBackTo, setWorkNeed, type WorkStep, type WorkSteps } from "@momo/core/features/projects/steps";
import { awaitsTaking, changedSince, followersOf, priorityOf, reachOfMove, readWords, splitProposals, workStateOf } from "@momo/core/features/projects/work";
import { actorOf, STEP_OUTCOME_KEY } from "@momo/core/features/projects/words";
import type { WorkItem } from "@momo/core/features/workItems/model";
import { WORK_PRIORITY_KEY, WORK_STATE_KEY, type WorkPriority } from "@momo/core/features/workItems/workState";
import { memberFor } from "@momo/core/features/workspace/directory";
import { uuidEq } from "@momo/core/lib/api";
import { projectQueryKeys } from "@momo/core/features/projects/api";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/design/ui/button";
import { Calendar } from "@/design/ui/calendar";
import { ConfirmDialog } from "@/design/ui/confirm-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/design/ui/dropdown-menu";
import { IconButton } from "@/design/ui/icon-button";
import { Picker, type PickerItem } from "@/design/ui/picker";
import { Popover, PopoverContent, PopoverTrigger } from "@/design/ui/popover";
import { WorkStateMark } from "@/design/ui/work-state-mark";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { EmptyMemberFace } from "@/features/common/MemberFaces";
import { ComettoSpot, wearsCometto, type ComettoTurn } from "@/features/agents/ComettoSpot";
import { Skeleton } from "@/features/common/States";
import { ToolReport } from "@/features/workItems/ToolReport";
import { useToolReport } from "@/features/workItems/useToolReport";
import { PriorityMark, StageTicks } from "@/features/workItems/WorkMarks";
import { WorkProperty, WorkPropertyTable } from "@/features/workItems/WorkPropertyTable";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useLocaleService } from "@/i18n/useLocaleService";
import { itemPath, projectPath } from "./paths";
import type { ProjectView } from "./useProjects";
import { putToolReport } from "./useWorkEdits";
import { needsSteps, useWorkLinks, useWorkSteps } from "./useWorkSteps";
import { NoteWords, SETTLED_KEY, WorkConfirm, WorkLinks } from "./WorkConfirm";
import { FIELD_KEY, usePeopleItems, usePriorityItems, type WorkListContext } from "./WorkList";
import { takeable, WorkTake } from "./WorkTake";
import { WorkText } from "./WorkText";
import { isPersonStage, mayAssign, moveLock, stageOf, useHandlerName, useHolderName, useNames, useNowWords } from "./workWords";

// Reading this as: one work item beside the list it came from (properties, its way through the stages, the confirmation, the handover
// notes) for internal team users on web + Tauri, density 8/10, motion 1/10.
//
// 업무 상세 (#8202, 확정 화면 3판 「상세」, ADR-0236 D5 ~ D8). 값이 곧 단추이고, 할 수 없는 값은 까닭을 말한다. 저장 단추는 없다.
// 확정 화면에 있지만 서버가 주지 않는 것(물음 · 전후 그림 · 시험 수 · 걸린 시간 · 터미널 · 멈추기)은 두지 않는다.

const DAY = { month: "short", day: "numeric" } as const;
/** 업무는 맡긴 일이다. */
const HANDED: ComettoTurn = { state: "working", server: { phase: "running", leaseState: "none", queuedAtMs: 0 } };
const END = "end";
const BY_FLOW = "flow";
const ANY = "any";
/** 속성 표에서 한 일의 실패만 표 아래에 선다. 확인의 실패는 확인 자리가 말한다. */
const HERE: ReadonlySet<string> = new Set(["move", "handler", "need"]);

function WorkPath({ item, view, steps, ctx }: { item: WorkItem; view: ProjectView; steps: WorkSteps | undefined; ctx: WorkListContext }) {
  const handlerName = useHandlerName(ctx.directory);
  const holderName = useHolderName(ctx.directory);
  const nameOf = useNames(ctx.directory);
  const stages = view.detail?.stages ?? [];
  const at = item.status === "done" ? stages.length : stages.findIndex((s) => uuidEq(s.id, item.flow?.stageId ?? ""));
  const stopped = item.flow?.halt != null;
  return (
    <ol className="work-path">
      {stages.map((stage, i) => {
        const past = i < at || (i === at && stopped);
        const now = i === at && !stopped;
        const did = past ? steps?.steps.find((s) => uuidEq(s.stageId, stage.id) && (s.outcome === "handed_on" || s.outcome === "skipped")) : undefined;
        const open = now ? steps?.steps.find((s) => s.outcome === "open") : undefined;
        const planned = steps?.choices.get(stage.id.toLowerCase()) ?? stage.handler;
        const plannedId = planned.kind === "agent" ? planned.memberId : planned.kind === "person" ? planned.memberId ?? item.assigneeMemberId : null;
        const id = past ? (did ? actorOf(did) : null) : now ? item.flow?.reviewerMemberId ?? open?.holderMemberId ?? plannedId : plannedId;
        // 도구가 쥐었거나 넘긴 단계다. 그 주인이 한 일이라고 적지 않는다.
        const held = past ? did?.person === false && did.holderMemberId : now && !item.flow?.reviewerMemberId && open?.holderMemberId;
        const name = id !== null ? (held ? holderName(id) : nameOf(id)) : past ? "" : handlerName(planned);
        return (
          <li key={stage.id} data-at={past ? "past" : now ? "now" : undefined} data-person={isPersonStage(stage) ? "" : undefined} aria-current={now ? "step" : undefined}>
            <span className="work-path-face">
              {id !== null ? <MemberAvatar member={memberFor(ctx.directory, id)} size="md" /> : past ? <i /> : <EmptyMemberFace kind={isPersonStage(stage) ? "human" : "agent"} />}
            </span>
            <b>{stage.name}</b>
            <span className="max-w-full truncate">{name}</span>
          </li>
        );
      })}
    </ol>
  );
}

function History({ steps, item, view, ctx, first }: {
  steps: WorkSteps; item: WorkItem; view: ProjectView; ctx: WorkListContext;
  /** 맨 위 쪽지를 펼쳐 둔다. 확인 자리가 이미 그것을 보이고 있으면 접는다. */
  first: boolean;
}) {
  const formatMessage = useFormatMessage();
  const { formatDate } = useLocaleService();
  const nameOf = useNames(ctx.directory);
  const holderName = useHolderName(ctx.directory);
  const client = useQueryClient();
  const rows = historyOf(steps.steps);
  const [folded, setFolded] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [asking, setAsking] = useState<WorkStep | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const opener = useRef<HTMLButtonElement | null>(null);
  if (rows.length === 0) return null;
  const lead = view.project.myRole === "lead";
  const is = (id: string | null) => id !== null && uuidEq(id, ctx.me);
  const mayRedact = (s: WorkStep) => !s.redacted && (Object.keys(s.note).length > 0 || s.reason !== null) && (lead || is(item.assigneeMemberId) || is(s.endedByMemberId) || is(s.holderMemberId));
  const hide = async () => {
    if (asking === null || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await redactStep(ctx.workspaceId, item.number, asking.id);
      setAsking(null);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
      void client.invalidateQueries({ queryKey: projectQueryKeys.item(ctx.workspaceId, item.number) });
    }
  };
  return (
    <section>
      <h3 className="work-section-name">{formatMessage("workItems.flow.history")}</h3>
      <ul className="work-notes">
        {rows.map((step, i) => {
          const says = step.redacted || step.reason !== null || Object.keys(step.note).length > 0;
          const open = says && (folded.get(step.id) ?? (first && i === 0));
          const actor = actorOf(step);
          const who = actor === null ? "" : !step.person && step.holderMemberId !== null ? holderName(actor) : nameOf(actor);
          // 까닭이 있는 되돌림은 서버가 닫은 줄이다. 아무도 돌려보내지 않았으니 「되돌림」이라고 하지 않고 무슨 일이었는지 말한다.
          const Mark = step.outcome === "returned" && step.reasonCode === null ? CornerDownLeft : ArrowRight;
          const outcome = formatMessage(step.reasonCode === null ? STEP_OUTCOME_KEY[step.outcome] : step.reasonCode === "flow_changed" ? "workItems.flow.flowChanged" : "workItems.flow.reviewerChanged");
          const head = (
            <>
              {actor === null ? null : <MemberAvatar member={memberFor(ctx.directory, actor)} size="xs" />}
              {who === "" ? null : <span className="truncate">{who}</span>}
              <span className="work-note-meta">{step.stageName}</span>
              <Mark aria-hidden="true" className="size-3 shrink-0 text-icon" />
              <span className="work-note-meta">{outcome}</span>
              <span className="flex-1" />
              {step.endedAtMs === null ? null : <span className="work-note-meta">{formatDate(step.endedAtMs, DAY)}</span>}
              {says ? <ChevronRight aria-hidden="true" className="work-note-fold" /> : null}
            </>
          );
          return (
            <li key={step.id}>
              <div className="flex items-center">
                {says ? (
                  <Button size="sm" variant="ghost" aria-expanded={open} className="work-note-head tap-target" onClick={() => setFolded((prev) => new Map(prev).set(step.id, !open))}>{head}</Button>
                ) : <span className="work-note-head">{head}</span>}
                {mayRedact(step) ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <IconButton size="sm" tooltip={false} label={formatMessage("workItems.project.moreOf", { name: step.stageName })} className="tap-target text-ink-muted" onPointerDown={(e) => { opener.current = e.currentTarget; }} onKeyDown={(e) => { opener.current = e.currentTarget; }}>
                        <Ellipsis aria-hidden="true" />
                      </IconButton>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onSelect={() => { setFailed(false); setAsking(step); }}>{formatMessage("workItems.flow.redact")}</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : null}
              </div>
              {open ? (
                <div className="work-note-body">
                  {step.reason === null || step.redacted ? null : <p>{step.reason}</p>}
                  <NoteWords step={step} />
                  {step.agentReport && !step.redacted && Object.keys(step.note).length > 0 ? <span className="work-tag">{formatMessage("workItems.origin.agentReport")}</span> : null}
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
      <ConfirmDialog
        open={asking !== null}
        onOpenChange={(open) => { if (!open) setAsking(null); }}
        opener={opener.current}
        tone="destructive"
        title={formatMessage("workItems.flow.redactTitle")}
        description={formatMessage("workItems.flow.redactBody")}
        confirmLabel={formatMessage("workItems.flow.redact")}
        busyLabel={formatMessage("workItems.project.saving")}
        cancelLabel={formatMessage("workItems.create.cancel")}
        busy={busy}
        error={failed ? formatMessage("workItems.write.failed") : null}
        onConfirm={() => void hide()}
        testId="work-redact"
      />
    </section>
  );
}

function DateProperty({ name, value, locked, busy, onPick }: { name: string; value: string | null; locked?: string; busy: boolean; onPick: (date: string | null) => void }) {
  const formatMessage = useFormatMessage();
  const { formatDate } = useLocaleService();
  const [open, setOpen] = useState(false);
  const day = value === null ? null : localDay(value);
  const pick = (next: string | null) => { setOpen(false); onPick(next); };
  return (
    <WorkProperty name={name} value={day === null ? undefined : formatDate(day, DAY)} lead={<CalendarDays aria-hidden="true" className="size-4 shrink-0 text-icon" />} locked={locked} busy={busy}>
      {(trigger) => (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>{trigger}</PopoverTrigger>
          <PopoverContent align="end" className="grid w-auto gap-2">
            <Calendar value={value ?? ""} onValueChange={pick} gridLabel={name} prevMonthLabel={formatMessage("common.calendar.prevMonth")} nextMonthLabel={formatMessage("common.calendar.nextMonth")} />
            {value === null ? null : <Button type="button" size="sm" variant="ghost" onClick={() => pick(null)}>{formatMessage("workItems.project.clearDate")}</Button>}
          </PopoverContent>
        </Popover>
      )}
    </WorkProperty>
  );
}

function Properties({ item, view, steps, ctx }: { item: WorkItem; view: ProjectView; steps: WorkSteps | undefined; ctx: WorkListContext }) {
  const formatMessage = useFormatMessage();
  const nameOf = useNames(ctx.directory);
  const handlerName = useHandlerName(ctx.directory);
  const holderName = useHolderName(ctx.directory);
  const people = usePeopleItems(ctx);
  const priorities = usePriorityItems();
  const { me, edits, moves, directory, workspaceId } = ctx;
  const { project, detail } = view;
  const lead = project.myRole === "lead";
  const closed = project.archived ? formatMessage("workItems.project.archivedNow") : item.status === "done" ? formatMessage(WORK_STATE_KEY.done) : undefined;
  const failure = edits.failure(item.id);
  const moveFailure = moves.failure(item.number);
  const priority = priorityOf(item);
  const assignee = item.assigneeMemberId;
  const milestone = detail?.milestones.find((m) => item.milestoneId && uuidEq(m.id, item.milestoneId));
  const owned = { ...item, projectId: project.id };
  const stages = detail?.stages ?? [];
  const stage = stageOf(detail, item.flow?.stageId);
  const person = stage !== undefined && isPersonStage(stage);
  const at = stages.findIndex((s) => s === stage);
  const reach = reachOfMove(item, stages.map((s) => ({ id: s.id, person: isPersonStage(s) })));
  const first = formatMessage("workItems.flow.confirmFirst");
  const stageLock = project.archived ? closed : (() => { const key = moveLock(item, me, lead); return key === null ? undefined : formatMessage(key); })();
  const ticks = stages.map((s) => ({ person: isPersonStage(s) }));
  const stageItems: PickerItem[] = [
    ...stages.map((s, i): PickerItem => ({ id: s.id, label: s.name, lead: <StageTicks stages={ticks} at={i} />, locked: i >= reach.stages ? first : undefined })),
    ...(item.status === "done" ? [] : [{ id: END, label: formatMessage(WORK_STATE_KEY.done), lead: <StageTicks stages={ticks} at={stages.length} />, locked: reach.end ? undefined : first }]),
  ];
  const chosen = stage === undefined ? undefined : steps?.choices.get(stage.id.toLowerCase());
  const handler = chosen ?? stage?.handler;
  const handlerId = item.flow?.reviewerMemberId ?? holderNow({ ...item, doerMemberId: null }, steps) ?? (handler?.kind === "agent" ? handler.memberId : handler?.kind === "person" ? handler.memberId ?? assignee : null);
  const seats = (kind: "human" | "agent"): PickerItem[] => (detail?.members ?? []).filter((m) => m.kind === kind).flatMap((m) => {
    const member = memberFor(directory, m.memberId);
    return member === null ? [] : [{
      id: m.memberId, label: member.displayName, lead: <MemberAvatar member={member} size="sm" off={!m.available} />,
      locked: kind === "agent" && !AGENTS_START_STAGES ? formatMessage("workItems.project.agentCannotStart")
        : m.available ? undefined : formatMessage(kind === "agent" ? "workItems.project.agentUnavailable" : "workItems.project.personUnavailable"),
    }];
  });
  const handlerItems: PickerItem[] = [
    ...(chosen ? [{ id: BY_FLOW, label: formatMessage("workItems.flow.byFlow") }] : []),
    ...(person ? seats("human") : [{ id: ANY, label: formatMessage("workItems.project.anySide") }, ...seats("agent")]),
  ];
  const choose = (id: string) => {
    const next: StageHandler | null = id === BY_FLOW ? null : id === ANY ? { kind: "any" } : person ? { kind: "person", memberId: id } : { kind: "agent", memberId: id };
    void moves.run(owned, "handler", () => chooseStageHandler(workspaceId, item.number, stage!.id, next));
  };
  const needs = steps?.needs ?? [];
  const waiting = needs.filter((n) => n.state !== "done");
  const others = splitProposals(view.work ?? []).work.filter((i) => i.number !== item.number);
  const needItems: PickerItem[] = [
    ...needs.filter((n) => !others.some((i) => i.number === n.number)).map((n) => ({
      id: String(n.number), label: n.title, lead: <WorkStateMark state={n.state === "done" ? "done" : "waiting"} />, note: n.state === "cancelled" ? formatMessage("workItems.state.cancelled") : undefined,
    })),
    ...others.map((i) => ({ id: String(i.number), label: i.title, lead: <WorkStateMark state={workStateOf(i, me)} /> })),
  ];
  const busy = edits.busy(item.id);
  return (
    <>
      <WorkPropertyTable failed={failure ? { name: formatMessage(FIELD_KEY[failure.field]), onRetry: failure.again } : undefined}>
        <WorkProperty name={formatMessage("workItems.field.assignee")} value={assignee === null ? undefined : nameOf(assignee)} lead={assignee === null ? undefined : <MemberAvatar member={memberFor(directory, assignee)} size="xs" />} busy={busy}
          locked={closed ?? (mayAssign(item, me, lead) ? undefined : formatMessage(item.flow?.reviewerMemberId && assignee && uuidEq(assignee, me) ? "workItems.project.leadOnly" : "workItems.flow.steersOnly"))}>
          {(trigger) => <Picker label={formatMessage("workItems.field.assignee")} width="sm" items={people(view)} value={assignee === null ? [] : [assignee.toLowerCase()]} onPick={(id) => edits.edit(project.id, item, { assigneeMemberId: id })} trigger={trigger} />}
        </WorkProperty>
        {stage === undefined || item.status === "done" ? <span className="work-property" /> : (
          <WorkProperty name={formatMessage(person ? "workItems.flow.reviewer" : "workItems.property.agent")} value={handlerId !== null ? (person ? nameOf(handlerId) : holderName(handlerId)) : handler ? handlerName(handler) : undefined}
            lead={handlerId === null ? undefined : <MemberAvatar member={memberFor(directory, handlerId)} size="xs" />} busy={moves.busy(item.number) === "handler"}
            locked={closed ?? (person && !lead ? formatMessage("workItems.project.leadOnly") : undefined)}>
            {(trigger) => <Picker label={formatMessage(person ? "workItems.flow.reviewer" : "workItems.property.agent")} width={person ? "sm" : "md"} align="end" items={handlerItems} value={[handlerId !== null ? handlerItems.find((i) => uuidEq(i.id, handlerId))?.id ?? "" : ANY]} onPick={choose} trigger={trigger} />}
          </WorkProperty>
        )}
        <WorkProperty name={formatMessage("workItems.property.stage")} value={item.status === "done" ? formatMessage(WORK_STATE_KEY.done) : stage?.name} busy={moves.busy(item.number) === "move"} locked={stageLock}>
          {(trigger) => <Picker label={formatMessage("workItems.property.stage")} width="sm" items={stageItems} value={[item.status === "done" ? END : stages[at]?.id ?? ""]} onPick={(id) => { if (id !== stage?.id || item.status === "done" || item.flow?.halt != null) void moves.run(owned, "move", () => moveToStage(workspaceId, item.number, id === END ? null : id)); }} trigger={trigger} />}
        </WorkProperty>
        <WorkProperty name={formatMessage("workItems.property.priority")} value={priority === "none" ? undefined : formatMessage(WORK_PRIORITY_KEY[priority])} lead={<PriorityMark priority={priority} />} busy={busy} locked={closed}>
          {(trigger) => <Picker label={formatMessage("workItems.property.priority")} width="sm" align="end" items={priorities} value={[priority]} onPick={(id) => edits.edit(project.id, item, { priority: id as WorkPriority })} trigger={trigger} />}
        </WorkProperty>
        <WorkProperty name={formatMessage("workItems.property.milestone")} value={milestone?.name} busy={busy} locked={closed}>
          {(trigger) => (
            <Picker label={formatMessage("workItems.property.milestone")} width="sm" items={(detail?.milestones ?? []).map((m) => ({ id: m.id, label: m.name }))} value={milestone ? [milestone.id] : []}
              onPick={(id) => edits.edit(project.id, item, { milestoneId: id })} clear={milestone ? { label: formatMessage("workItems.flow.noMilestone"), onClear: () => edits.edit(project.id, item, { milestoneId: null }) } : undefined} trigger={trigger} />
          )}
        </WorkProperty>
        <DateProperty name={formatMessage("workItems.property.date")} value={item.dueDate ?? null} busy={busy} locked={closed} onPick={(dueDate) => edits.edit(project.id, item, { dueDate })} />
        {steps === undefined ? null : (
          <WorkProperty wide name={formatMessage("workItems.property.predecessors")} value={needs.length === 0 ? undefined : needs.map((n) => n.title).join(", ")} busy={moves.busy(item.number) === "need"} locked={closed}>
            {(trigger) => <Picker label={formatMessage("workItems.property.predecessors")} multiple items={needItems} value={needs.map((n) => String(n.number))} onPick={(id) => void moves.run(owned, "need", () => setWorkNeed(workspaceId, item.number, Number(id), !needs.some((n) => String(n.number) === id)))} trigger={trigger} />}
          </WorkProperty>
        )}
      </WorkPropertyTable>
      {waiting.some((n) => n.state === "cancelled") ? <p className="text-code text-danger">{formatMessage("workItems.flow.cancelledNeed")}</p> : null}
      {moveFailure && HERE.has(moveFailure.kind) ? <p role="alert" className="text-code text-danger">{formatMessage(moveFailure.key)}</p> : null}
    </>
  );
}

/**
 * 「놓기」 (ADR-0236 D8). 연결이 끊겨도 쥔 단계는 저절로 풀리지 않아, 담당과 이끄는 사람이 앱에서 놓는다. 물을 때 보고 있던 줄만
 * 놓는다: 창이 떠 있는 동안 도구가 넘겼으면 다음 단계의 쥠에는 닿지 않는다.
 */
function Release({ item, ctx, may, panel }: { item: WorkItem & { projectId: string }; ctx: WorkListContext; may: boolean; panel: RefObject<HTMLElement> }) {
  const formatMessage = useFormatMessage();
  const { moves, workspaceId } = ctx;
  const [asking, setAsking] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const stepId = item.flow?.stepId ?? null;
  const failure = moves.failure(item.number);
  const release = async () => {
    if (asking !== null && (await moves.run(item, "release", () => releaseStep(workspaceId, item.number, asking)))) setAsking(null);
  };
  // 놓으면 단추가 사라진다. 초점은 판이 받는다.
  const landing = { get isConnected() { return true; }, focus: () => (button.current ?? panel.current)?.focus({ preventScroll: true }) };
  return (
    <>
      {may && stepId !== null ? (
        <Button ref={button} size="sm" variant="secondary" className="work-release tap-target" onClick={() => { moves.dismiss(item.number); setAsking(stepId); }} data-testid="work-release">
          {formatMessage("workItems.flow.release")}
        </Button>
      ) : null}
      <ConfirmDialog
        open={asking !== null}
        onOpenChange={(open) => { if (!open) setAsking(null); }}
        opener={landing as unknown as HTMLElement}
        title={formatMessage("workItems.flow.releaseTitle")}
        description={formatMessage("workItems.flow.releaseBody")}
        confirmLabel={formatMessage("workItems.flow.release")}
        busyLabel={formatMessage("workItems.project.saving")}
        cancelLabel={formatMessage("workItems.create.cancel")}
        busy={moves.busy(item.number) === "release"}
        error={failure?.kind === "release" ? formatMessage(failure.key) : null}
        lockedReason={moves.offline ? formatMessage("workItems.offline.writeLater") : undefined}
        onConfirm={() => void release()}
        testId="work-release-confirm"
      />
    </>
  );
}

/** 이 업무가 끝나면 시작할 것들. 열린 업무에만 선다: 끝난 업무의 뒤는 이미 풀려 있어 목록에서 알 수 없다. */
function Following({ item, view, ctx }: { item: WorkItem; view: ProjectView; ctx: WorkListContext }) {
  const formatMessage = useFormatMessage();
  const work = splitProposals(view.work ?? []).work;
  const blocked = needsSteps(work).filter((i) => i.flow?.blocked && i.number !== item.number);
  const { steps } = useWorkSteps(blocked);
  const next = followersOf(blocked, new Map([...steps].map(([n, s]) => [n, s.needs]))).get(item.number) ?? [];
  if (next.length === 0) return null;
  return (
    <section>
      <h3 className="work-section-name">{formatMessage("workItems.flow.following")}</h3>
      <ul className="work-following">
        {next.map(({ item: after, others }) => (
          <li key={after.id}>
            <Link to={ctx.itemPath(after.number)} className="press-instant-fill hover:bg-surface-hover focus-visible:focus-ring">
              <WorkStateMark state={workStateOf(after, ctx.me)} named />
              <span className="truncate">{after.title}</span>
              {others.length > 0 ? <span className="work-note-meta truncate">{formatMessage("workItems.flow.alsoNeeds", { names: others.join(", ") })}</span> : null}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function WorkDetail({ item, view, ctx, returning, onClose }: { item: WorkItem; view: ProjectView; ctx: WorkListContext; returning: boolean; onClose: () => void }) {
  const formatMessage = useFormatMessage();
  const nowWords = useNowWords(ctx);
  const box = useRef<HTMLElement>(null);
  const [wide, setWide] = useState(false);
  const owned = { ...item, projectId: view.project.id };
  const read = useWorkSteps([owned]);
  const links = useWorkLinks([owned]).get(item.number);
  const steps = read.steps.get(item.number);
  const client = useQueryClient();
  const report = useToolReport(item, ctx.me, {
    linesKey: projectQueryKeys.toolLines(ctx.workspaceId, item.number, view.project.id),
    settle: (left) => putToolReport(client, ctx.workspaceId, view.project.id, item.number, left),
  });
  const state = workStateOf(item, ctx.me);
  const proposal = item.proposal === true;
  const { archived } = view.project;
  // 받을 글은 판을 연 때의 글이다. 여기서 내가 고쳐 저장한 글은 내가 읽은 글이다.
  const [seen, setSeen] = useState(() => readWords([item]));
  const reread = () => {
    box.current?.querySelector(".work-words")?.scrollIntoView?.({ block: "start" });
    box.current?.focus({ preventScroll: true });
    setSeen(readWords([item]));
  };
  // 담당을 바꾸는 중에는 묻지 않는다: 아직 서버가 정하지 않은 담당이다.
  const takes = !archived && (proposal ? takeable([item]).length > 0 : awaitsTaking(item, ctx.me) && !ctx.edits.busy(item.id));
  const settled = takes ? null : ctx.moves.settled(item);
  const refused = takes ? ctx.moves.failure(item.number) : null;
  const waitsConfirm = item.flow?.reviewerMemberId != null && item.status !== "done";
  const answers = !archived && (waitsConfirm || (item.flow?.halt === "ask" && state === "needsReply"));
  const milestone = view.detail?.milestones.find((m) => item.milestoneId && uuidEq(m.id, item.milestoneId));
  const steers = view.project.myRole === "lead" || (item.assigneeMemberId !== null && uuidEq(item.assigneeMemberId, ctx.me));
  // 인박스의 「수정 요청이 왔어요」를 누르고 온 사람이 까닭을 이력에서 찾지 않는다.
  const sentBack = archived || steps === undefined ? null : sentBackTo(ctx.me, item, steps.steps);
  const releasable = !archived && item.flow?.held === true && steers;
  // 판이 열리면 초점이 판으로 온다. 「수정 요청」으로 왔으면 까닭 칸이 이미 받았다.
  useEffect(() => {
    if (!returning) box.current?.focus({ preventScroll: true });
    // 여는 순간 한 번만.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.number]);
  // 답하면 누른 단추가 사라진다. 초점이 문서 밖으로 떨어지지 않게 판이 받는다.
  useEffect(() => {
    if ((settled !== null || refused !== null) && document.activeElement === document.body) box.current?.focus({ preventScroll: true });
  }, [settled, refused]);
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    // 고르는 창과 확인 창은 문서 끝에 그려지지만 React로는 이 안이다. 그 안의 Esc는 그것의 것이다.
    if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing || !event.currentTarget.contains(event.target as Node)) return;
    event.preventDefault();
    onClose();
  };
  const crumb = [view.project.name, milestone?.name].filter(Boolean).join(", ");
  // 코메토가 쥔 업무면 그가 이 칸에서 일한다(#8097). 쥔 쪽은 단계 줄을 읽은 뒤에만 안다.
  const byCometto = state === "doing" && wearsCometto(memberFor(ctx.directory, holderNow(item, steps) ?? ""));
  let now: ReactNode = nowWords(item, { plain: true, needs: steps?.needs });
  if (item.status === "done") now = formatMessage(WORK_STATE_KEY.done);
  // 확인이나 받기가 「지금」 자리를 대신해도, 내 도구가 남긴 줄은 내가 지울 수 있어야 한다(ADR-0236 D8). 남에게는 서지 않는다.
  const mineOnly = <ToolReport key={`report-${item.number}`} report={report} panel={box} box="mine" />;
  return (
    <aside ref={box} tabIndex={-1} aria-label={item.title} className="work-detail" data-wide={wide ? "" : undefined} data-testid="work-detail" onKeyDown={onKeyDown}>
      <div className="work-detail-top">
        <Link to={projectPath(view.project.id)} className="work-crumb press-instant-fill hover:bg-surface-hover focus-visible:focus-ring">{crumb}</Link>
        <span className="flex-1" />
        <IconButton size="sm" label={formatMessage(wide ? "workItems.flow.narrow" : "workItems.flow.widen")} tooltipSide="bottom" className="work-widen text-ink-muted" onClick={() => setWide(!wide)}>
          {wide ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}
        </IconButton>
        <IconButton size="sm" label={formatMessage("workItems.icon.close")} tooltipSide="bottom" className="tap-target text-ink-muted" onClick={onClose}><X aria-hidden="true" /></IconButton>
      </div>
      <div className="work-detail-body">
        <WorkText key={item.number} item={item} view={view} ctx={ctx} panel={box} onSaved={(saved) => setSeen(readWords([saved]))}>
          {sentBack === null ? null : (
            <section className="work-confirm" data-testid="work-sent-back">
              <header>
                <MemberAvatar member={memberFor(ctx.directory, sentBack.endedByMemberId!)} size="md" />
                <b>{formatMessage("workItems.flow.sentBack")}</b>
              </header>
              {sentBack.reason === null || sentBack.redacted ? null : <p>{sentBack.reason}</p>}
            </section>
          )}
          {takes ? <WorkTake item={item} projectId={view.project.id} ctx={ctx} changed={changedSince(seen, [item]).length > 0} onReread={reread} /> : null}
        </WorkText>
        {/* 받기 전의 제안에는 단계도 맡는 쪽도 없다. 글과 받기만 선다. */}
        {proposal ? null : <>
        <Properties item={item} view={view} steps={steps} ctx={ctx} />
        {view.detail && item.flow ? <WorkPath item={item} view={view} steps={steps} ctx={ctx} /> : null}
        {settled ? <p role="status" className="text-code text-ink-muted">{formatMessage(SETTLED_KEY[settled])}</p> : null}
        {answers ? (
          <>
            <WorkConfirm key={item.number} item={item} projectId={view.project.id} detail={view.detail} steps={steps} links={links} ctx={ctx} returning={returning} />
            {mineOnly}
          </>
        ) : (
          <>
            {/* 아직 받지 않은 업무에 「맡길 수 있어요」는 맞지 않는다. 위의 받기가 지금을 말한다. 되돌아온 업무는 위의 까닭이 지금이다(#8126). */}
            {(takes || sentBack !== null) && state === "ready" ? mineOnly : <section>
              <h3 className="work-section-name">{formatMessage("workItems.project.now")}</h3>
              <div className="work-detail-now" data-cometto={byCometto ? "" : undefined}>
                {byCometto ? <ComettoSpot place="card" turn={HANDED} face={null} /> : <WorkStateMark state={state} />}
                <span>{now ?? formatMessage(WORK_STATE_KEY[state])}</span>
                <Release key={item.number} item={owned} ctx={ctx} panel={box} may={releasable} />
                <ToolReport key={`report-${item.number}`} report={report} panel={box} />
              </div>
            </section>}
            {links ? <WorkLinks links={links} /> : null}
          </>
        )}
        {read.failed.has(item.number) || report.failed ? (
          <p role="alert" className="flex items-center gap-2 text-code text-danger">
            {formatMessage("workItems.project.partial")}
            <Button size="sm" variant="ghost" className="tap-target" onClick={() => { read.retry(); if (report.failed) report.retry(); }}>{formatMessage("workItems.error.retry")}</Button>
          </p>
        ) : null}
        {read.failed.has(item.number) ? null : steps === undefined ? (item.flow ? <Skeleton ready={false} rows={2} /> : null) : <History steps={steps} item={item} view={view} ctx={ctx} first={!answers} />}
        {item.status === "done" ? null : <Following item={item} view={view} ctx={ctx} />}
        </>}
      </div>
    </aside>
  );
}

/** 판을 닫고, 열었던 줄로 초점을 돌려준다. */
export function useCloseDetail(number: number | null) {
  const navigate = useNavigate();
  const { search } = useLocation();
  const back = useRef<number | null>(null);
  useEffect(() => {
    if (number !== null || back.current === null) return;
    const row = document.querySelector<HTMLElement>(`[data-work-open="${back.current}"]`);
    back.current = null;
    row?.focus();
  }, [number]);
  return () => {
    back.current = number;
    navigate(itemPath(search, null));
  };
}

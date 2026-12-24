import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ChevronRight, Loader2, Plus, RotateCw, X } from "lucide-react";
import { Link } from "react-router-dom";
import { isComposingEvent } from "@momo/core/features/chat/composerKeys";
import { HolderShort } from "./HolderShort";
import { flowsOf, type ProjectView } from "./useProjects";
import { useImeEnter } from "./useImeEnter";
import type { WorkDraft, WorkEdits, WorkField } from "./useWorkEdits";
import type { StepsOf, WorkMoves } from "./useWorkSteps";
import { takeable, TakeProposals } from "./WorkTake";
import { holderAcross, mayAssign, stageOf, useHolderName, useNowWords, useProposer } from "./workWords";
import { localDay } from "@momo/core/features/projects/model";
import { holderNow, type WorkSteps } from "@momo/core/features/projects/steps";
import { groupWork, HOLDER_UNREAD, priorityOf, progressOf, readWords, splitProposals, workStateOf, type ReadWords, type WorkGrouping } from "@momo/core/features/projects/work";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import type { WorkItem } from "@momo/core/features/workItems/model";
import { WORK_PRIORITIES, WORK_PRIORITY_KEY, WORK_STATE_KEY, type WorkPriority, type WorkState } from "@momo/core/features/workItems/workState";
import { memberFor, type Directory } from "@momo/core/features/workspace/directory";
import { uuidEq } from "@momo/core/lib/api";
import { takesFinalForm } from "@momo/core/lib/koreanParticle";
import { Button } from "@/design/ui/button";
import { GroupHead } from "@/design/ui/group-head";
import { IconButton } from "@/design/ui/icon-button";
import { Input } from "@/design/ui/input";
import { Picker, type PickerItem } from "@/design/ui/picker";
import { WorkStateMark } from "@/design/ui/work-state-mark";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { EmptyMemberFace } from "@/features/common/MemberFaces";
import { PriorityMark } from "@/features/workItems/WorkMarks";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useLocaleService } from "@/i18n/useLocaleService";

// Reading this as: the grouped list of a project's open work, and the cross-project list of what is running, for internal team
// users on web + Tauri, density 8/10, motion 1/10.
//
// 줄 어디를 눌러도 업무의 판이 곁에 열리고, 바꿀 수 있는 칸(우선순위 · 담당)만 그 위의 단추다. 글쇠: ↑ ↓ · J K로 줄을 옮기고, Enter로 열고,
// R이 우선순위, P가 담당을 연다.
// 한글 자판에서도 같은 자리의 글쇠가 되도록 글자가 아니라 자리(`code`)를 본다.

export interface WorkListContext {
  me: string;
  directory: Directory;
  edits: WorkEdits;
  workspaceId: string;
  moves: WorkMoves;
  /** 지금 화면 곁에 이 업무의 판을 여는 주소. */
  itemPath: (number: number) => string;
  /** 판이 열린 업무. */
  open: number | null;
}
const DAY = { month: "long", day: "numeric" } as const;
type Menu = { id: string; kind: "priority" | "assignee" } | null;

export const FIELD_KEY = {
  priority: "workItems.property.priority",
  milestone: "workItems.property.milestone",
  date: "workItems.property.date",
  assignee: "workItems.field.assignee",
} as const satisfies Record<WorkField, PlainMessageKey>;

export function usePriorityItems(): PickerItem[] {
  const formatMessage = useFormatMessage();
  return WORK_PRIORITIES.map((p, i) => ({ id: p, label: formatMessage(WORK_PRIORITY_KEY[p]), lead: <PriorityMark priority={p} />, digit: i + 1 }));
}

export function usePeopleItems({ me, directory }: Pick<WorkListContext, "me" | "directory">) {
  const formatMessage = useFormatMessage();
  return (view: ProjectView): PickerItem[] =>
    (view.detail?.members ?? []).filter((m) => m.kind === "human").flatMap((m) => {
      const member = memberFor(directory, m.memberId);
      if (member === null) return [];
      return [{ id: m.memberId.toLowerCase(), label: member.displayName, lead: <MemberAvatar member={member} size="sm" />, note: uuidEq(m.memberId, me) ? formatMessage("workItems.picker.meBadge") : undefined }];
    });
}

function WorkRow({ item, view, ctx, grouped, mixed, across = false, staged = false, steps, tab, menu, setMenu, onPicked }: {
  item: WorkItem; view: ProjectView; ctx: WorkListContext; grouped: boolean; mixed: boolean; tab: boolean;
  /** 프로젝트를 넘나드는 판의 줄. */
  across?: boolean;
  /** 단계의 열이 있다. */
  staged?: boolean;
  /** 앞 업무의 이름과 쥔 쪽. 필요한 줄만 읽는다. */
  steps?: WorkSteps;
  menu: Menu; setMenu: (menu: Menu) => void;
  /** 고른 값이 줄을 다른 묶음으로 옮길 수 있다. 그때 초점이 줄을 따라가게 알린다. */
  onPicked: () => void;
}) {
  const formatMessage = useFormatMessage();
  const nowWords = useNowWords(ctx);
  const people = usePeopleItems(ctx);
  const priorities = usePriorityItems();
  const { directory, me, edits } = ctx;
  const state = workStateOf(item, me);
  const now = nowWords(item, { quiet: grouped, needs: steps?.needs });
  const priority = priorityOf(item);
  const failure = edits.failure(item.id);
  const nameOf = (id: string) => memberFor(directory, id)?.displayName ?? formatMessage("workItems.person.unknown");
  const holder = holderNow(item, steps) ?? null;
  const doer = across ? holderAcross(holder, me, directory) : holder;
  const assignee = item.assigneeMemberId;
  const assigneeName = assignee === null ? formatMessage("workItems.property.empty") : nameOf(assignee);
  const assigneeWord = formatMessage("workItems.field.assignee");
  const face = assignee === null ? <EmptyMemberFace size="xs" /> : <MemberAvatar member={memberFor(directory, assignee)} size="xs" />;
  // 담당은 지금 담당과 이끄는 사람만 바꾼다(ADR-0236 D13). 그 밖의 사람과 보관한 프로젝트에서는 단추가 아니라 얼굴이다.
  const archived = view.project.archived;
  const canAssign = !archived && mayAssign(item, me, view.project.myRole === "lead");
  const open = (kind: "priority" | "assignee") => ({
    open: menu?.id === item.id && menu.kind === kind,
    onOpenChange: (next: boolean) => setMenu(next ? { id: item.id, kind } : null),
  });
  const priorityName = formatMessage("workItems.property.priority");
  const priorityValue = formatMessage(WORK_PRIORITY_KEY[priority]);
  const priorityLabel = [item.title, priorityName, priorityValue].join(", ");
  return (
    <li className="work-row" data-work-item={item.number} data-picked={ctx.open === item.number ? "" : undefined} aria-busy={edits.busy(item.id) || undefined}>
      <Link to={ctx.itemPath(item.number)} aria-label={item.title} tabIndex={tab ? 0 : -1} data-work-row="" data-work-open={item.number} className="project-open press-instant-fill focus-visible:focus-ring" />
      <span className="work-row-priority">
        {archived ? <span role="img" aria-label={[priorityName, priorityValue].join(", ")} className="grid size-control-sm place-items-center"><PriorityMark priority={priority} /></span> : <Picker
          {...open("priority")}
          label={formatMessage("workItems.property.priority")}
          width="sm"
          items={priorities}
          value={[priority]}
          onPick={(id) => { onPicked(); edits.edit(view.project.id, item, { priority: id as WorkPriority }); }}
          trigger={
            <IconButton size="sm" tooltip={false} label={priorityLabel} tabIndex={tab ? 0 : -1} className="tap-target">
              <PriorityMark priority={priority} />
            </IconButton>
          }
        />}
      </span>
      <span className="work-row-state"><WorkStateMark state={state} named /></span>
      <span className="work-row-name" data-wide={now === null && failure === null ? "" : undefined}>{item.title}</span>
      {failure !== null ? (
        <span role="alert" className="work-row-failed">
          <span className="min-w-0 truncate">
            {formatMessage("workItems.property.saveFailed", (() => {
              const name = formatMessage(FIELD_KEY[failure.field]);
              return { name, josa: takesFinalForm(name) ? "final" : "other" } as const;
            })())}
          </span>
          <Button size="sm" variant="ghost" className="tap-target" onClick={failure.again}>
            <RotateCw aria-hidden="true" />
            {formatMessage("workItems.error.retry")}
          </Button>
          <IconButton size="sm" tooltip={false} label={formatMessage("workItems.icon.close")} className="tap-target" onClick={() => edits.dismiss(item.id)}>
            <X aria-hidden="true" />
          </IconButton>
        </span>
      ) : now !== null ? <span className="work-now">{now}</span> : null}
      {staged ? <span className="work-row-stage">{stageOf(view.detail, item.flow?.stageId)?.name}</span> : null}
      {mixed ? <span className="work-tag">{view.project.name}</span> : null}
      <span className="work-row-assignee">
        {canAssign ? (
          <Picker
            {...open("assignee")}
            label={assigneeWord}
            width="sm"
            align="end"
            items={people(view)}
            value={assignee === null ? [] : [assignee.toLowerCase()]}
            onPick={(id) => { onPicked(); edits.edit(view.project.id, item, { assigneeMemberId: id }); }}
            trigger={
              <IconButton size="sm" tooltip={false} label={[item.title, assigneeWord, assigneeName].join(", ")} tabIndex={tab ? 0 : -1} className="tap-target">
                {face}
              </IconButton>
            }
          />
        ) : <span role="img" aria-label={[assigneeWord, assigneeName].join(", ")}>{face}</span>}
      </span>
      <span className="work-row-agent">
        {doer === null ? null : (
          <>
            <MemberAvatar member={memberFor(directory, doer)} size="xs" />
            <HolderShort id={doer} me={me} directory={directory} />
          </>
        )}
      </span>
    </li>
  );
}

/** 보내는 중이거나 보내지 못한 새 업무. 보내지 못하면 친 이름을 지킨 채 그 줄에서 다시 한다. */
function DraftRow({ draft, edits }: { draft: WorkDraft; edits: WorkEdits }) {
  const formatMessage = useFormatMessage();
  return (
    <li className="work-row" data-new="" aria-busy={!draft.failed || undefined}>
      <span className="work-row-priority grid place-items-center"><PriorityMark priority={draft.priority} /></span>
      <span className="work-row-state">{draft.failed ? null : <Loader2 aria-hidden="true" className="spinner-busy size-4" />}</span>
      <span className="work-row-name" data-wide={draft.failed ? undefined : ""}>{draft.title}</span>
      {draft.failed ? (
        <span role="alert" className="work-row-failed">
          <span className="min-w-0 truncate">{formatMessage("workItems.create.failed")}</span>
          <Button size="sm" variant="ghost" className="tap-target" onClick={() => edits.retryDraft(draft)}>
            <RotateCw aria-hidden="true" />
            {formatMessage("workItems.error.retry")}
          </Button>
          <IconButton size="sm" tooltip={false} label={formatMessage("workItems.icon.close")} className="tap-target" onClick={() => edits.dropDraft(draft.key)}>
            <X aria-hidden="true" />
          </IconButton>
        </span>
      ) : null}
    </li>
  );
}

/**
 * 새 업무 줄. 이름을 치고 Enter, 이어서 또. 우선순위와 담당은 다음 업무에도 이어진다. 한글을 짓는 동안의 Enter는 글자를 확정할 뿐이다.
 */
function Composer({ view, ctx, milestoneId, onClose }: { view: ProjectView; ctx: WorkListContext; milestoneId: string | null; onClose: () => void }) {
  const formatMessage = useFormatMessage();
  const people = usePeopleItems(ctx);
  const priorities = usePriorityItems();
  const [title, setTitle] = useState("");
  const [priority, setPriority] = useState<WorkPriority>("none");
  const [assignee, setAssignee] = useState(ctx.me);
  const ime = useImeEnter();
  const row = useRef<HTMLLIElement>(null);
  const sent = ctx.edits.drafts.length;
  useEffect(() => {
    row.current?.scrollIntoView?.({ block: "nearest" });
  }, [sent, view.work?.length]);
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (ime.owns(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (event.key === "Enter") {
      event.preventDefault();
      const name = title.trim();
      if (name === "") return;
      setTitle("");
      ctx.edits.create({ projectId: view.project.id, title: name, priority, assigneeMemberId: assignee, milestoneId });
    }
  };
  const priorityWord = formatMessage("workItems.property.priority");
  const priorityValue = formatMessage(WORK_PRIORITY_KEY[priority]);
  const assigneeWord = formatMessage("workItems.field.assignee");
  const assigneeName = memberFor(ctx.directory, assignee)?.displayName ?? "";
  const nameWord = formatMessage("workItems.project.newName");
  return (
    <li ref={row} className="work-row" data-new="">
      <span className="work-row-priority">
        <Picker
          label={priorityWord}
          width="sm"
          items={priorities}
          value={[priority]}
          onPick={(id) => setPriority(id as WorkPriority)}
          trigger={
            <IconButton size="sm" tooltip={false} label={[priorityWord, priorityValue].join(", ")} className="tap-target">
              <PriorityMark priority={priority} />
            </IconButton>
          }
        />
      </span>
      <span className="work-row-state"><WorkStateMark state="ready" /></span>
      <Input
        autoFocus
        maxLength={200}
        aria-label={nameWord}
        placeholder={nameWord}
        value={title}
        onChange={(event) => setTitle(event.target.value)}
        {...ime.handlers}
        onKeyDown={onKeyDown}
        className="work-new-name h-control border-0 bg-transparent px-0 text-label"
        data-testid="project-work-new"
      />
      <span className="work-row-assignee">
        <Picker
          label={assigneeWord}
          width="sm"
          align="end"
          items={people(view)}
          value={[assignee.toLowerCase()]}
          onPick={setAssignee}
          trigger={
            <IconButton size="sm" tooltip={false} label={[assigneeWord, assigneeName].join(", ")} className="tap-target">
              <MemberAvatar member={memberFor(ctx.directory, assignee)} size="xs" />
            </IconButton>
          }
        />
      </span>
      <span className="work-row-agent justify-end">
        <IconButton size="sm" tooltip={false} label={formatMessage("workItems.icon.close")} className="tap-target" onClick={onClose}>
          <X aria-hidden="true" />
        </IconButton>
      </span>
    </li>
  );
}

/** 줄 사이를 글쇠로 다니는 상자. 고른 값이 줄을 다른 묶음으로 옮겨도 초점이 그 줄을 따라간다. */
function useRowKeys(order: readonly WorkItem[]) {
  const root = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<number | null>(null);
  const [menu, setMenu] = useState<Menu>(null);
  const follow = useRef<number | null>(null);
  const followTo = useCallback((number: number) => { follow.current = number; }, []);
  const stop = (number: number) => root.current?.querySelector<HTMLElement>(`[data-work-item="${number}"] [data-work-row]`);
  useEffect(() => {
    const number = follow.current;
    if (number === null || menu !== null) return;
    const lost = document.activeElement === null || document.activeElement === document.body;
    if (!lost) return;
    follow.current = null;
    stop(number)?.focus({ preventScroll: false });
  });
  const rowOf = (target: EventTarget | null) => {
    const row = target instanceof Element ? target.closest("[data-work-item]") : null;
    return row === null ? undefined : order.find((i) => i.number === Number(row.getAttribute("data-work-item")));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // 고르는 창은 문서 끝에 그려지지만 React로는 이 안이다. 창 안의 글쇠는 창의 것이다.
    if (!(event.target instanceof Element) || !event.currentTarget.contains(event.target) || event.target.closest("input")) return;
    if (isComposingEvent(event.nativeEvent) || event.metaKey || event.ctrlKey || event.altKey) return;
    const item = rowOf(event.target);
    if (item === undefined) return;
    const at = order.indexOf(item);
    const go = (to: number) => {
      event.preventDefault();
      const next = order[Math.min(order.length - 1, Math.max(0, to))];
      if (next) { setActive(next.number); stop(next.number)?.focus(); }
    };
    if (event.code === "ArrowDown" || event.code === "KeyJ") go(at + 1);
    else if (event.code === "ArrowUp" || event.code === "KeyK") go(at - 1);
    else if (event.code === "Home") go(0);
    else if (event.code === "End") go(order.length - 1);
    else if (event.code === "KeyR" || event.code === "KeyP") {
      event.preventDefault();
      setMenu({ id: item.id, kind: event.code === "KeyR" ? "priority" : "assignee" });
    }
  };
  const first = order.some((i) => i.number === active) ? active : order[0]?.number;
  return {
    /** 이 업무의 줄이 설 때 초점을 준다. 초점이 이미 다른 곳에 있으면 하지 않는다. */
    follow: followTo,
    box: { ref: root, onKeyDown, onFocus: (event: { target: EventTarget }) => { follow.current = null; const item = rowOf(event.target); if (item) setActive(item.number); } },
    row: (item: WorkItem) => ({ tab: item.number === first, menu, setMenu, onPicked: () => { follow.current = item.number; } }),
  };
}

function Columns({ mixed, staged }: { mixed?: boolean; staged?: boolean }) {
  const formatMessage = useFormatMessage();
  return (
    <div className="work-columns" aria-hidden="true">
      <span /><span />
      <span>{formatMessage("workItems.nav.title")}</span>
      <span>{formatMessage("workItems.project.now")}</span>
      {staged ? <span className="work-row-stage">{formatMessage("workItems.property.stage")}</span> : null}
      {mixed ? <span>{formatMessage("workItems.project.title")}</span> : null}
      <span className="work-column-assignee">{formatMessage("workItems.field.assignee")}</span>
      <span>{formatMessage("workItems.property.agent")}</span>
    </div>
  );
}

/** 끝난 업무. 이름만 선다. 언제 누가 끝냈는지는 말하지 않는다. */
function DoneRow({ item, ctx }: { item: WorkItem; ctx: WorkListContext }) {
  return (
    <li className="work-row" data-work-item={item.number} data-picked={ctx.open === item.number ? "" : undefined}>
      <Link to={ctx.itemPath(item.number)} aria-label={item.title} data-work-open={item.number} className="project-open press-instant-fill focus-visible:focus-ring" />
      <span />
      <span className="work-row-state"><WorkStateMark state="done" named /></span>
      <span className="work-row-name font-normal text-ink-muted" data-wide="">{item.title}</span>
    </li>
  );
}

export function ProjectWorkList({ view, items, by, filtered, composing, onCompose, onCloseComposer, steps, ctx }: {
  view: ProjectView;
  /** 거른 뒤의 업무(제안은 빠진다). */
  items: readonly WorkItem[];
  by: WorkGrouping;
  /** 거르는 동안에는 진척과 끝난 업무를 그리지 않는다: 남은 줄과 수가 어긋난다. */
  filtered: boolean;
  /** 새 업무 줄이 선 묶음. 상태로 묶었으면 늘 「맡길 수 있음」이다. */
  composing: string | null;
  onCompose: (home?: string) => void;
  steps: StepsOf;
  onCloseComposer: () => void;
  ctx: WorkListContext;
}) {
  const formatMessage = useFormatMessage();
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const [proposalsOpen, setProposalsOpen] = useState(false);
  const [taking, setTaking] = useState<ReadWords | null>(null);
  const takeOpener = useRef<HTMLButtonElement>(null);
  const proposerName = useProposer(ctx.directory);
  const holderName = useHolderName(ctx.directory);
  const { me, edits } = ctx;
  const drafts = edits.drafts.filter((d) => uuidEq(d.projectId, view.project.id));
  const { formatDate } = useLocaleService();
  const milestones = view.detail?.milestones ?? [];
  const stages = view.detail?.stages ?? [];
  const staged = flowsOf(view) && by !== "stage";
  const groups = groupWork(items, by, me, steps, by === "milestone" ? milestones.map((m) => m.id) : stages.map((s) => s.id));
  const progress = progressOf(view.work ?? [], view.done ?? []);
  const doneIn = (key: string) => (by === "milestone" && !filtered ? (view.done ?? []).filter((i) => (i.milestoneId?.toLowerCase() ?? "") === key) : []);
  // 새 업무가 서는 묶음: 상태로 묶었으면 「맡길 수 있음」, 덩어리로 묶었으면 그 덩어리. 비어 있어도 치는 동안에는 선다.
  const homeOf = (milestoneId: string | null) => (by === "state" ? "ready" : by === "milestone" ? milestoneId?.toLowerCase() ?? "" : null);
  const homes = new Set([...(composing === null ? [] : [composing]), ...drafts.map((d) => homeOf(d.milestoneId))]);
  if (by === "milestone") {
    // 다 끝난 덩어리와 새 업무를 치는 빈 덩어리도 제 차례에 선다.
    const extra = [...milestones.map((m) => m.id.toLowerCase()), ""].filter((key) => !groups.some((g) => g.key === key) && (homes.has(key) || doneIn(key).length > 0));
    groups.push(...extra.map((key) => ({ key, items: [] })));
    const at = (key: string) => { const i = milestones.findIndex((m) => m.id.toLowerCase() === key); return i < 0 ? milestones.length : i; };
    groups.sort((a, b) => at(a.key) - at(b.key));
  } else if (by === "state" && homes.has("ready") && !groups.some((g) => g.key === "ready")) groups.push({ key: "ready", items: [] });
  const isOpen = (key: string) => !folded.has(key) || composing === key;
  const draftsIn = (key: string) => drafts.filter((d) => homeOf(d.milestoneId) === key);
  // 만들지 못한 업무의 줄은 제 묶음이 안 보여도 남는다: 친 이름과 다시 하기가 말없이 사라지지 않게.
  const stranded = drafts.filter((d) => d.failed && !groups.some((g) => g.key === homeOf(d.milestoneId) && isOpen(g.key)));
  const keys = useRowKeys(groups.flatMap((g) => (isOpen(g.key) ? g.items : [])));
  const proposals = splitProposals(view.work ?? []).proposals;
  const offered = view.project.archived ? [] : takeable(proposals);
  const { follow } = keys;
  const first = taking === null ? undefined : [...taking.keys()][0];
  // 받고 나면 누른 단추가 사라진다. 초점은 받은 첫 업무의 줄로 간다.
  const closeTaking = useCallback(() => { setTaking(null); if (first !== undefined) follow(first); }, [first, follow]);
  const nameOf = (key: string) =>
    by === "state" ? formatMessage(WORK_STATE_KEY[key as WorkState])
      : by === "priority" ? formatMessage(WORK_PRIORITY_KEY[key as WorkPriority])
        : by === "milestone" ? milestones.find((m) => m.id.toLowerCase() === key)?.name ?? formatMessage("workItems.flow.noMilestone")
        : by === "stage" ? stages.find((s) => s.id.toLowerCase() === key)?.name ?? formatMessage("workItems.flow.noStage")
        : key === "" ? formatMessage("workItems.property.empty")
          : key === HOLDER_UNREAD ? formatMessage("workItems.flow.holderUnread") : holderName(key);
  const [doneOpen, setDoneOpen] = useState<ReadonlySet<string>>(new Set());
  const flip = (key: string) => (prev: ReadonlySet<string>) => {
    const next = new Set(prev);
    if (!next.delete(key)) next.add(key);
    return next;
  };
  const toggle = (key: string) => setFolded(flip(key));
  return (
    <div className="work-list" data-staged={staged ? "" : undefined} data-testid="project-work-list" {...keys.box}>
      {proposals.length > 0 ? (
        <section className="work-card">
          <GroupHead
            headingLevel={2}
            name={formatMessage("workItems.project.proposals", { count: proposals.length })}
            open={proposalsOpen}
            onToggle={() => setProposalsOpen(!proposalsOpen)}
            meta={[...new Set(proposals.map(proposerName))].join(", ")}
            actionsSteady
            actions={offered.length === 0 ? undefined : (
              <Button ref={takeOpener} size="sm" variant="secondary" className="tap-target" onClick={() => { ctx.moves.dismiss(...offered.map((i) => i.number)); setTaking(readWords(offered)); }}>
                {formatMessage(offered.length > 1 ? "workItems.flow.takeAll" : "workItems.flow.take")}
              </Button>
            )}
          />
          {proposalsOpen ? (
            <ul className="work-rows">
              {proposals.map((item) => (
                <li key={item.id} className="work-row" data-picked={ctx.open === item.number ? "" : undefined}>
                  <Link to={ctx.itemPath(item.number)} aria-label={item.title} data-work-open={item.number} className="project-open press-instant-fill focus-visible:focus-ring" />
                  <span />
                  <span className="work-row-state"><WorkStateMark state="ready" /></span>
                  <span className="work-row-name">{item.title}</span>
                  <span className="work-now">{proposerName(item)}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}
      <TakeProposals opened={taking} proposals={proposals} projectId={view.project.id} ctx={ctx} opener={takeOpener.current} onClose={closeTaking} />
      {stranded.length > 0 ? (
        <section className="work-card">
          <ul className="work-rows">{stranded.map((draft) => <DraftRow key={draft.key} draft={draft} edits={edits} />)}</ul>
        </section>
      ) : null}
      {groups.length > 0 ? <Columns staged={staged} /> : null}
      {groups.map((group) => {
        const open = isOpen(group.key);
        const isHome = group.key === "ready" ? by === "state" : by === "milestone";
        const of = (state: WorkState) => group.items.filter((i) => workStateOf(i, me) === state).length;
        const ended = doneIn(group.key);
        const milestone = by === "milestone" ? milestones.find((m) => m.id.toLowerCase() === group.key) : undefined;
        const day = milestone?.dueDate ? localDay(milestone.dueDate) : null;
        return (
          <section key={group.key} className="work-card">
            <GroupHead
              headingLevel={2}
              name={nameOf(group.key)}
              open={open}
              onToggle={() => toggle(group.key)}
              count={group.items.length}
              meta={day === null ? undefined : formatDate(day, DAY)}
              progress={by === "milestone" && !filtered && view.done !== undefined ? progress.get(group.key) : undefined}
              alerts={by === "state" ? undefined : { needsReply: of("needsReply"), blocked: of("blocked") }}
            />
            {open ? (
              <ul className="work-rows">
                {group.items.map((item) => <WorkRow key={item.id} item={item} view={view} ctx={ctx} grouped={by === "state"} mixed={false} staged={staged} steps={steps.get(item.number)} {...keys.row(item)} />)}
                {isHome ? draftsIn(group.key).map((draft) => <DraftRow key={draft.key} draft={draft} edits={edits} />) : null}
                {composing === group.key ? <Composer key={group.key} view={view} ctx={ctx} milestoneId={milestone?.id ?? null} onClose={onCloseComposer} /> : null}
                {ended.length > 0 || (isHome && composing !== group.key && !view.project.archived) ? (
                  <li className="flex flex-wrap items-center ps-4">
                    {ended.length > 0 ? (
                      <Button size="sm" variant="ghost" aria-expanded={doneOpen.has(group.key)} className="project-fold tap-target font-normal text-ink-muted" onClick={() => setDoneOpen(flip(group.key))}>
                        <WorkStateMark state="done" />
                        {formatMessage("workItems.flow.ended", { count: ended.length })}
                        <ChevronRight aria-hidden="true" />
                      </Button>
                    ) : null}
                    {isHome && composing !== group.key && !view.project.archived ? (
                      <Button size="sm" variant="ghost" className="tap-target font-normal text-ink-muted" onClick={() => onCompose(group.key)} data-new-work={group.key}>
                        <Plus aria-hidden="true" />
                        {formatMessage("workItems.nav.title")}
                      </Button>
                    ) : null}
                  </li>
                ) : null}
                {doneOpen.has(group.key) ? ended.map((item) => <DoneRow key={item.id} item={item} ctx={ctx} />) : null}
              </ul>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}

/** 「하고 있는 일」: 프로젝트를 넘나들어 지금 도는 업무. 묶거나, 한 목록으로 섞는다. */
export function ActiveWorkList({ groups, steps, ctx, head }: {
  groups: readonly { view: ProjectView | null; rows: readonly { item: WorkItem; view: ProjectView }[] }[];
  /** 쥔 쪽. */
  steps: StepsOf;
  ctx: WorkListContext;
  /** 프로젝트마다 서는 묶음의 머리. */
  head: (view: ProjectView, count: number) => ReactNode;
}) {
  const mixed = groups.length === 1 && groups[0]!.view === null;
  const keys = useRowKeys(groups.flatMap((g) => g.rows.map((r) => r.item)));
  return (
    <div className="work-list" data-mixed={mixed ? "" : undefined} {...keys.box}>
      <Columns mixed={mixed} />
      {groups.map(({ view, rows }) => (
        <section key={view?.project.id ?? "all"} className="work-card">
          {view === null ? null : head(view, rows.length)}
          <ul className="work-rows">
            {rows.map((r) => <WorkRow key={r.item.id} item={r.item} view={r.view} ctx={ctx} grouped={false} mixed={mixed} across steps={steps.get(r.item.number)} {...keys.row(r.item)} />)}
          </ul>
        </section>
      ))}
    </div>
  );
}

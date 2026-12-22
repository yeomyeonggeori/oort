import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Loader2, Plus, RotateCw, X } from "lucide-react";
import { isComposingEvent, isWithinJustComposedWindow } from "@momo/core/features/chat/composerKeys";
import type { ProjectView } from "./useProjects";
import type { WorkDraft, WorkEdits } from "./useWorkEdits";
import { groupWork, priorityOf, splitProposals, workStateOf, type WorkGrouping } from "@momo/core/features/projects/work";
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

// Reading this as: the grouped list of a project's open work, and the cross-project list of what is running, for internal team
// users on web + Tauri, density 8/10, motion 1/10.
//
// 줄은 아직 열리지 않는다: 업무 하나를 여는 판은 이 PR에 없다. 그래서 줄 전체를 누를 수 있는 것처럼 꾸미지 않고, 바꿀 수 있는 칸(우선순위 ·
// 담당)만 단추다. 글쇠는 그 줄의 우선순위 단추에서 받는다: ↑ ↓ · J K로 줄을 옮기고, R이 우선순위, P가 담당을 연다.
// 한글 자판에서도 같은 자리의 글쇠가 되도록 글자가 아니라 자리(`code`)를 본다.

export interface WorkListContext {
  me: string;
  directory: Directory;
  edits: WorkEdits;
}
type Menu = { id: string; kind: "priority" | "assignee" } | null;

function usePriorityItems(): PickerItem[] {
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

/** 「지금」 칸의 말. 상태로 묶은 목록에서는 묶음 이름이 이미 말하므로 승인을 기다리는 줄만 말한다. */
function useNowWords() {
  const formatMessage = useFormatMessage();
  return (item: WorkItem, state: WorkState, grouped: boolean): ReactNode => {
    if (item.dots.approvalRequested) {
      const waiting = formatMessage("workItems.row.awaitingApproval");
      return state === "needsReply" && !grouped ? <><b>{formatMessage(WORK_STATE_KEY.needsReply)}</b>{waiting}</> : waiting;
    }
    if (grouped) return null;
    if (state === "doing") return formatMessage("workItems.project.nowDoing");
    return state === "ready" ? formatMessage("workItems.project.nowReady") : null;
  };
}

function WorkRow({ item, view, ctx, grouped, mixed, tab, menu, setMenu, onPicked }: {
  item: WorkItem; view: ProjectView; ctx: WorkListContext; grouped: boolean; mixed: boolean; tab: boolean;
  menu: Menu; setMenu: (menu: Menu) => void;
  /** 고른 값이 줄을 다른 묶음으로 옮길 수 있다. 그때 초점이 줄을 따라가게 알린다. */
  onPicked: () => void;
}) {
  const formatMessage = useFormatMessage();
  const nowWords = useNowWords();
  const people = usePeopleItems(ctx);
  const priorities = usePriorityItems();
  const { directory, me, edits } = ctx;
  const state = workStateOf(item, me);
  const now = nowWords(item, state, grouped);
  const priority = priorityOf(item);
  const failure = edits.failure(item.id);
  const nameOf = (id: string) => memberFor(directory, id)?.displayName ?? formatMessage("workItems.person.unknown");
  const assignee = item.assigneeMemberId;
  const assigneeName = assignee === null ? formatMessage("workItems.property.empty") : nameOf(assignee);
  const assigneeWord = formatMessage("workItems.field.assignee");
  const face = assignee === null ? <EmptyMemberFace size="xs" /> : <MemberAvatar member={memberFor(directory, assignee)} size="xs" />;
  // 담당은 지금 담당과 이끄는 사람만 바꾼다(ADR-0236 D13). 그 밖의 사람에게는 단추가 아니라 얼굴이다.
  const canAssign = view.project.myRole === "lead" || (assignee !== null && uuidEq(assignee, me));
  const open = (kind: "priority" | "assignee") => ({
    open: menu?.id === item.id && menu.kind === kind,
    onOpenChange: (next: boolean) => setMenu(next ? { id: item.id, kind } : null),
  });
  const priorityName = formatMessage("workItems.property.priority");
  const priorityValue = formatMessage(WORK_PRIORITY_KEY[priority]);
  const priorityLabel = [item.title, priorityName, priorityValue].join(", ");
  return (
    <li className="work-row" data-work-item={item.number} aria-busy={edits.busy(item.id) || undefined}>
      <span className="work-row-priority">
        <Picker
          {...open("priority")}
          label={formatMessage("workItems.property.priority")}
          width="sm"
          items={priorities}
          value={[priority]}
          onPick={(id) => { onPicked(); edits.edit(view.project.id, item, { priority: id as WorkPriority }); }}
          trigger={
            <IconButton size="sm" tooltip={false} label={priorityLabel} tabIndex={tab ? 0 : -1} data-work-row="" className="tap-target">
              <PriorityMark priority={priority} />
            </IconButton>
          }
        />
      </span>
      <span className="work-row-state"><WorkStateMark state={state} named /></span>
      <span className="work-row-name" data-wide={now === null && failure === null ? "" : undefined}>{item.title}</span>
      {failure !== null ? (
        <span role="alert" className="work-row-failed">
          <span className="min-w-0 truncate">
            {formatMessage("workItems.property.saveFailed", (() => {
              const name = failure.field === "priority" ? priorityName : assigneeWord;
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
        {item.doerMemberId === null ? null : (
          <>
            <MemberAvatar member={memberFor(directory, item.doerMemberId)} size="xs" />
            <span className="max-w-full truncate">{nameOf(item.doerMemberId)}</span>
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
 * 새 업무 줄. 이름을 치고 Enter, 이어서 또. 우선순위와 담당은 다음 업무에도 이어진다.
 * 한글을 짓는 동안의 Enter는 글자를 확정할 뿐이다: 크로미엄은 조합 중 표시가 붙은 Enter를, WebKit(맥 앱)은 조합이 끝난 뒤 평범한
 * Enter를 보내므로 둘 다 막는다(고르는 창과 같은 규칙).
 */
function Composer({ view, ctx, onClose }: { view: ProjectView; ctx: WorkListContext; onClose: () => void }) {
  const formatMessage = useFormatMessage();
  const people = usePeopleItems(ctx);
  const priorities = usePriorityItems();
  const [title, setTitle] = useState("");
  const [priority, setPriority] = useState<WorkPriority>("none");
  const [assignee, setAssignee] = useState(ctx.me);
  const composedAt = useRef<number | null>(null);
  const row = useRef<HTMLLIElement>(null);
  const sent = ctx.edits.drafts.length;
  useEffect(() => {
    row.current?.scrollIntoView?.({ block: "nearest" });
  }, [sent, view.work?.length]);
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const committing = isComposingEvent(event.nativeEvent)
      || (event.key === "Enter" && isWithinJustComposedWindow(composedAt.current, Date.now()));
    composedAt.current = null;
    if (committing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (event.key === "Enter") {
      event.preventDefault();
      const name = title.trim();
      if (name === "") return;
      setTitle("");
      ctx.edits.create({ projectId: view.project.id, title: name, priority, assigneeMemberId: assignee });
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
        onCompositionStart={() => { composedAt.current = null; }}
        onCompositionEnd={() => { composedAt.current = Date.now(); }}
        onKeyUp={() => { composedAt.current = null; }}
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
    box: { ref: root, onKeyDown, onFocus: (event: { target: EventTarget }) => { follow.current = null; const item = rowOf(event.target); if (item) setActive(item.number); } },
    row: (item: WorkItem) => ({ tab: item.number === first, menu, setMenu, onPicked: () => { follow.current = item.number; } }),
  };
}

function Columns({ mixed }: { mixed?: boolean }) {
  const formatMessage = useFormatMessage();
  return (
    <div className="work-columns" aria-hidden="true">
      <span /><span />
      <span>{formatMessage("workItems.nav.title")}</span>
      <span>{formatMessage("workItems.project.now")}</span>
      {mixed ? <span>{formatMessage("workItems.project.title")}</span> : null}
      <span className="work-column-assignee">{formatMessage("workItems.field.assignee")}</span>
      <span>{formatMessage("workItems.property.agent")}</span>
    </div>
  );
}

export function ProjectWorkList({ view, items, by, composing, onCompose, onCloseComposer, ctx }: {
  view: ProjectView;
  /** 거른 뒤의 업무(제안은 빠진다). */
  items: readonly WorkItem[];
  by: WorkGrouping;
  composing: boolean;
  onCompose: () => void;
  onCloseComposer: () => void;
  ctx: WorkListContext;
}) {
  const formatMessage = useFormatMessage();
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const [proposalsOpen, setProposalsOpen] = useState(false);
  const { me, directory, edits } = ctx;
  const drafts = edits.drafts.filter((d) => uuidEq(d.projectId, view.project.id));
  const groups = groupWork(items, by, me);
  // 새 업무가 서는 묶음. 비어 있어도 치는 동안에는 선다.
  const home = "ready";
  if (by === "state" && (composing || drafts.length > 0) && !groups.some((g) => g.key === home)) groups.push({ key: home, items: [] });
  const isOpen = (key: string) => !folded.has(key) || (composing && by === "state" && key === home);
  // 만들지 못한 업무의 줄은 제 묶음이 안 보여도 남는다: 친 이름과 다시 하기가 말없이 사라지지 않게.
  const stranded = by === "state" && isOpen(home) ? [] : drafts.filter((d) => d.failed);
  const keys = useRowKeys(groups.flatMap((g) => (isOpen(g.key) ? g.items : [])));
  const proposals = splitProposals(view.work ?? []).proposals;
  const nameOf = (key: string) =>
    by === "state" ? formatMessage(WORK_STATE_KEY[key as WorkState])
      : by === "priority" ? formatMessage(WORK_PRIORITY_KEY[key as WorkPriority])
        : key === "" ? formatMessage("workItems.property.empty")
          : memberFor(directory, key)?.displayName ?? formatMessage("workItems.person.unknown");
  const toggle = (key: string) => setFolded((prev) => {
    const next = new Set(prev);
    if (!next.delete(key)) next.add(key);
    return next;
  });
  return (
    <div className="work-list" data-testid="project-work-list" {...keys.box}>
      {proposals.length > 0 ? (
        <section className="work-card">
          <GroupHead
            headingLevel={2}
            name={formatMessage("workItems.project.proposals", { count: proposals.length })}
            open={proposalsOpen}
            onToggle={() => setProposalsOpen(!proposalsOpen)}
          />
          {proposalsOpen ? (
            <ul className="work-rows">
              {proposals.map((item) => (
                <li key={item.id} className="work-row"><span /><span className="work-row-state"><WorkStateMark state="ready" /></span><span className="work-row-name" data-wide="">{item.title}</span></li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}
      {stranded.length > 0 ? (
        <section className="work-card">
          <ul className="work-rows">{stranded.map((draft) => <DraftRow key={draft.key} draft={draft} edits={edits} />)}</ul>
        </section>
      ) : null}
      {groups.length > 0 ? <Columns /> : null}
      {groups.map((group) => {
        const open = isOpen(group.key);
        const isHome = by === "state" && group.key === home;
        const waiting = group.items.filter((i) => workStateOf(i, me) === "needsReply").length;
        return (
          <section key={group.key} className="work-card">
            <GroupHead
              headingLevel={2}
              name={nameOf(group.key)}
              open={open}
              onToggle={() => toggle(group.key)}
              count={group.items.length}
              alerts={by === "state" ? undefined : { needsReply: waiting }}
            />
            {open ? (
              <ul className="work-rows">
                {group.items.map((item) => <WorkRow key={item.id} item={item} view={view} ctx={ctx} grouped={by === "state"} mixed={false} {...keys.row(item)} />)}
                {isHome ? drafts.map((draft) => <DraftRow key={draft.key} draft={draft} edits={edits} />) : null}
                {isHome && composing ? <Composer view={view} ctx={ctx} onClose={onCloseComposer} /> : null}
                {isHome && !composing ? (
                  <li>
                    <Button size="sm" variant="ghost" className="tap-target ms-4 font-normal text-ink-muted" onClick={onCompose} data-new-work="">
                      <Plus aria-hidden="true" />
                      {formatMessage("workItems.nav.title")}
                    </Button>
                  </li>
                ) : null}
              </ul>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}

/** 「하고 있는 일」: 프로젝트를 넘나들어 지금 도는 업무. 묶거나, 한 목록으로 섞는다. */
export function ActiveWorkList({ groups, ctx, head }: {
  groups: readonly { view: ProjectView | null; rows: readonly { item: WorkItem; view: ProjectView }[] }[];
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
            {rows.map((r) => <WorkRow key={r.item.id} item={r.item} view={r.view} ctx={ctx} grouped={false} mixed={mixed} {...keys.row(r.item)} />)}
          </ul>
        </section>
      ))}
    </div>
  );
}

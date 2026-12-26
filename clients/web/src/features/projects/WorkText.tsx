import { useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { Pencil, Plus } from "lucide-react";
import { flushSync } from "react-dom";
import { updateWorkItem, type WorkItemEdit } from "@momo/core/features/workItems/api";
import { DESCRIPTION_MAX, descriptionToSend, mayReword, TITLE_MAX, titleToSend } from "@momo/core/features/projects/work";
import type { WorkItem } from "@momo/core/features/workItems/model";
import { uuidEq } from "@momo/core/lib/api";
import { Button } from "@/design/ui/button";
import { IconButton } from "@/design/ui/icon-button";
import { Input } from "@/design/ui/input";
import { useArrivalGuard } from "@/features/common/arrivalGuard";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useImeEnter } from "./useImeEnter";
import type { WordsDraft } from "./useWorkEdits";
import type { ProjectView } from "./useProjects";
import type { WorkListContext } from "./WorkList";
import { useNames } from "./workWords";

// Reading this as: the title and description of one work item, read and rewritten in place, for internal team users on web + Tauri,
// density 7/10, motion 0/10.
//
// 업무의 글 (#8202, ADR-0236 D13). 이끄는 사람 · 담당 · 등록한 사람만 고친다. 글은 끌어서 고를 수 있어야 해서 누르는 자리로 만들지 않고,
// 고치기 단추가 제자리에서 칸으로 바꾼다.
//
// - 서버는 글의 판을 받지 않아 나중에 온 저장이 이긴다. 그래서 손댄 칸만 보내고, 그 칸을 남이 먼저 바꿨으면 바뀐 글을 보인 뒤에 저장하게 한다.
// - 보내는 동안에는 더 쓸 수 없다. 저장되면 칸이 닫혀, 그 사이 쓴 글이 말없이 사라지기 때문이다.
// - 담당이 아닌 사람이 고치면 담당은 다시 받아야 한다(D8). 누르기 전에 말한다.

type Field = keyof WordsDraft;

/** `children`은 글 바로 아래의 되돌린 까닭과 받는 자리다. 고치는 동안에는 저장된 글이 화면에 없어 서지 않는다: 받는 것은 화면에 있던 글이다(D8). */
export function WorkText({ item, view, ctx, panel, onSaved, children }: { item: WorkItem; view: ProjectView; ctx: WorkListContext; panel: RefObject<HTMLElement>; onSaved: (saved: WorkItem) => void; children: ReactNode }) {
  const formatMessage = useFormatMessage();
  const { edits, me } = ctx;
  const may = !view.project.archived && mayReword(item, me, view.project.myRole === "lead");
  const [editing, setEditing] = useState<Field | null>(() => (edits.words(item.id) === null ? null : "title"));
  const pencil = useRef<HTMLButtonElement>(null);
  const close = () => {
    edits.keepWords(item.id, null);
    // 칸이 사라진다. 단추를 다시 그린 뒤 초점을 돌려준다.
    flushSync(() => setEditing(null));
    (pencil.current ?? panel.current)?.focus({ preventScroll: true });
  };
  if (may && editing !== null) return <WordsForm item={item} view={view} ctx={ctx} first={editing} onSaved={onSaved} onClose={close} />;
  const add = formatMessage("workItems.flow.addWords");
  return (
    <>
      <div className="work-words">
        <h2>{item.title}</h2>
        {may ? (
          <IconButton ref={pencil} size="sm" label={formatMessage("workItems.flow.editWords")} tooltipSide="bottom" className="tap-target text-ink-muted" onClick={() => setEditing("title")} data-testid="work-words-edit">
            <Pencil aria-hidden="true" />
          </IconButton>
        ) : null}
      </div>
      {item.description ? <p className="work-detail-words">{item.description}</p> : may ? (
        <Button size="sm" variant="ghost" className="work-words-add tap-target font-normal text-ink-muted" onClick={() => setEditing("description")} data-testid="work-words-add">
          <Plus aria-hidden="true" />
          {add}
        </Button>
      ) : null}
      {children}
    </>
  );
}

function WordsForm({ item, view, ctx, first, onSaved, onClose }: { item: WorkItem; view: ProjectView; ctx: WorkListContext; first: Field; onSaved: (saved: WorkItem) => void; onClose: () => void }) {
  const formatMessage = useFormatMessage();
  const nameOf = useNames(ctx.directory);
  const ime = useImeEnter();
  const { edits, moves, me, workspaceId } = ctx;
  const [draft, setDraft] = useState<WordsDraft>(() => edits.words(item.id) ?? {});
  const now = { title: item.title, description: item.description ?? "" };
  const change = (field: Field, text: string) => {
    const next = { ...draft, [field]: { text, from: draft[field]?.from ?? now[field] } };
    if (text === now[field]) delete next[field];
    setDraft(next);
    edits.keepWords(item.id, Object.keys(next).length === 0 ? null : next);
  };
  const title = draft.title === undefined ? now.title : titleToSend(draft.title.text);
  const description = draft.description === undefined ? item.description ?? null : descriptionToSend(draft.description.text);
  const patch: WorkItemEdit = { ...(title !== now.title ? { title } : {}), ...(description !== (item.description ?? null) ? { description } : {}) };
  const same = Object.keys(patch).length === 0;
  /** 내가 손댄 칸을 그 사이 남이 바꿨다. */
  const moved = (["title", "description"] as const).filter((field) => draft[field] !== undefined && draft[field].from !== now[field]);
  const busy = moves.busy(item.number);
  const failure = moves.failure(item.number);
  const assignee = item.assigneeMemberId;
  const asksAgain = assignee !== null && !uuidEq(assignee, me) && item.flow?.assigneeAccepted === true;
  const save = async () => {
    if (title === "" || moves.offline || busy !== null) return;
    if (same) return onClose();
    const send = async () => {
      const saved = await updateWorkItem(workspaceId, item.number, patch);
      if (saved !== null) onSaved(saved);
      return saved;
    };
    if (await moves.run({ ...item, projectId: view.project.id }, "words", send)) onClose();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (ime.owns(event)) {
      if (event.key === "Enter" && event.currentTarget instanceof HTMLInputElement) event.preventDefault();
      if (event.key === "Escape") event.stopPropagation();
      return;
    }
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void save();
    }
    if (event.key !== "Escape") return;
    // 고친 글이 있으면 Esc로 버리지 않는다. 버리는 것은 「취소」다.
    event.preventDefault();
    event.stopPropagation();
    if (same) onClose();
  };
  const cancel = () => { moves.dismiss(item.number); onClose(); };
  const titleName = formatMessage("workItems.create.titleField");
  const descriptionName = formatMessage("workItems.flow.words");
  return (
    <form className="work-words-form" onSubmit={(event: FormEvent) => { event.preventDefault(); void save(); }} data-testid="work-words-form">
      <Input autoFocus={first === "title"} aria-label={titleName} placeholder={titleName} maxLength={TITLE_MAX} readOnly={busy === "words"} value={draft.title?.text ?? now.title}
        onChange={(e) => change("title", e.target.value)} {...ime.handlers} onKeyDown={onKeyDown} data-testid="work-words-title" />
      <textarea autoFocus={first === "description"} aria-label={descriptionName} placeholder={descriptionName} rows={5} maxLength={DESCRIPTION_MAX} readOnly={busy === "words"} value={draft.description?.text ?? now.description}
        onChange={(e) => change("description", e.target.value)} {...ime.handlers} onKeyDown={onKeyDown} data-testid="work-words-description"
        className="w-full resize-y rounded-lg border border-line-strong bg-transparent px-3 py-2 text-body text-ink placeholder:text-ink-muted focus-visible:focus-ring" />
      {moved.length > 0 ? (
        <div role="alert" className="work-words-moved" data-testid="work-words-moved">
          <b>{formatMessage("workItems.flow.wordsMoved")}</b>
          {moved.map((field) => <p key={field}>{now[field] === "" ? formatMessage("workItems.flow.wordsEmptied") : now[field]}</p>)}
        </div>
      ) : null}
      {asksAgain ? <p className="text-meta text-ink-muted">{formatMessage("workItems.flow.wordsAskAgain", { name: nameOf(assignee) })}</p> : null}
      <div>
        {moves.offline ? <span className="text-meta text-ink-muted">{formatMessage("workItems.offline.writeLater")}</span>
          : failure?.kind === "words" ? <span role="alert" className="text-meta text-danger">{formatMessage(failure.key)}</span> : null}
        <span className="flex-1" />
        <Button type="button" size="sm" variant="ghost" className="tap-target" disabled={busy === "words"} onClick={cancel}>{formatMessage("workItems.create.cancel")}</Button>
        <SaveWords key={moved.map((field) => now[field]).join("\n")} moved={moved.length > 0} busy={busy === "words"} disabled={moves.offline || title === "" || same} />
      </div>
    </form>
  );
}

/** 남의 글이 막 바뀌어 보인 순간의 누름은 받지 않는다. 그때는 부르는 쪽이 `key`로 새로 세운다. */
function SaveWords({ moved, busy, disabled }: { moved: boolean; busy: boolean; disabled: boolean }) {
  const formatMessage = useFormatMessage();
  const guard = useArrivalGuard();
  return (
    <span className="contents" onPointerDownCapture={moved ? guard.onPointerDownCapture : undefined} onClickCapture={moved ? guard.onClickCapture : undefined}>
      <Button type="submit" size="sm" data-decision="yes" className="tap-target" busy={busy} disabled={disabled} data-testid="work-words-save">{formatMessage("common.action.save")}</Button>
    </span>
  );
}

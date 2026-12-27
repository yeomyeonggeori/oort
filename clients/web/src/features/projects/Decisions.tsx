import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { handedNote } from "@momo/core/features/projects/steps";
import { confirmsNow, decisionsOf, waitsForMe, workStateOf } from "@momo/core/features/projects/work";
import type { WorkItem } from "@momo/core/features/workItems/model";
import { memberFor } from "@momo/core/features/workspace/directory";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { WorkStateMark } from "@/design/ui/work-state-mark";
import { useMovedGuard } from "@/features/common/arrivalGuard";
import { useFoldAway } from "@/features/common/useFoldAway";
import { MEMBER_AVATAR_SIZE_CLASS, MemberAvatar } from "@/features/common/MemberAvatar";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { OpenRow } from "./OpenRow";
import { CHANNEL_WORK_PATH, returningState } from "./paths";
import { flowsOf, type ProjectView } from "./useProjects";
import { useWorkSteps } from "./useWorkSteps";
import { DecideButtons, SETTLED_KEY, ShortEvidence } from "./WorkConfirm";
import type { WorkListContext } from "./WorkList";
import { TakeHere } from "./WorkTake";
import { stageOf, useNowWords } from "./workWords";

// Reading this as: what waits for my answer across my projects, answered in place, for internal team users on web + Tauri, density 7/10,
// motion 0/10.
//
// 「처리할 일」 (#8202, 확정 화면 3판 「한눈에」). 내가 답해야 이어지는 업무만 선다. 한 번 선 줄은 답한 뒤에도, 남이 바꿔 내 차례가 아니게 된
// 뒤에도 이 화면을 떠날 때까지 제자리에 남는다: 줄이 빠지면 다음 줄의 「승인」이 방금 누른 자리로 올라온다. 에이전트의 승인 요청은 확인이 아니라서 여기서 누르지 못하고, 답하는 자리로 보낸다.

const FEW = 6;

/** 「처리할 일」의 한 줄. 업무의 첫 화면과 인박스가 함께 쓴다. 줄을 누르면 업무가 열리고, 답하는 단추는 `children`이다. */
export function AskRow({ number, title, whole = false, project, to, pending, faces, words, says, note, folding = false, className, children }: {
  /** 들어간 프로젝트의 줄에는 업무가 없다. */
  number?: number; title: string;
  /** 제목을 줄이지 않는다. 받는 것은 화면에 있던 글이다. */
  whole?: boolean;
  /** 제목이 곧 프로젝트의 이름이면 꼬리표가 없다. */
  project?: string; to: string;
  /** 아직 내 답을 기다린다. */
  pending: boolean;
  /** 누군지 아직 읽는 중이면 undefined다: 얼굴 하나의 자리만 비워 둔다. 비었으면 자리도 없다. */
  faces: readonly ComponentProps<typeof MemberAvatar>["member"][] | undefined; words: ReactNode;
  /** 줄의 이름에 함께 읽을 말. 줄만 듣고도 무슨 일인지 안다. */
  says?: string;
  /** 이름 바로 아래에 이어지는 글. */
  note?: ReactNode;
  /** 할 말을 다 하고 접히는 줄이다. */
  folding?: boolean;
  className?: string; children: ReactNode;
}) {
  const box = useFoldAway<HTMLLIElement>(folding);
  return (
    <li ref={box} className={cn("work-ask", folding && "fold-away", className)} data-work-item={number ?? ""} data-settled={pending ? undefined : ""}>
      <OpenRow to={to} aria-label={[title, project, says].filter(Boolean).join(", ")} data-work-open={number ?? ""} />
      {faces?.length === 0 ? null : <span className="member-faces" aria-hidden="true">{faces?.map((member, i) => <MemberAvatar key={i} member={member} size="pair" />) ?? <span className={MEMBER_AVATAR_SIZE_CLASS.pair} />}</span>}
      <span className="work-ask-name">
        <b className={whole ? undefined : "truncate"}>{title}</b>
        <span className="truncate">{words}</span>
        {note}
      </span>
      {project === undefined ? null : <span className="work-tag">{project}</span>}
      {children}
    </li>
  );
}

export function Decisions({ views, ctx }: { views: readonly ProjectView[]; ctx: WorkListContext }) {
  const formatMessage = useFormatMessage();
  const nowWords = useNowWords(ctx);
  const navigate = useNavigate();
  const [more, setMore] = useState(false);
  const projectOf = new Map(views.flatMap((v) => (v.work ?? []).map((i) => [i.number, v] as const)));
  const doneOf = new Map(views.flatMap((v) => (v.done ?? []).map((i) => [i.number, { item: i, view: v }] as const)));
  const waiting = decisionsOf(views.flatMap((v) => v.work ?? []), ctx.me);
  const kept = useRef<number[]>([]);
  const fixed = useRef(false);
  const known = views.every((v) => v.work !== undefined);
  const news = waiting.map((i) => i.number);
  // 프로젝트마다 따로 온다. 다 온 그리기까지는 온 차례가 아니라 정한 차례(답할 것 먼저)로 세우고, 그 뒤로는 자리를 지킨다.
  kept.current = fixed.current ? [...kept.current, ...news.filter((n) => !kept.current.includes(n))] : [...news, ...kept.current.filter((n) => !news.includes(n))];
  fixed.current ||= known;
  const items = new Map(views.flatMap((v) => (v.work ?? []).map((i) => [i.number, i] as const)));
  const last = useRef(new Map<number, { item: WorkItem; view: ProjectView }>());
  const rows = kept.current.flatMap((number) => {
    const item = items.get(number);
    const view = projectOf.get(number);
    const found = item && view ? { item, view } : doneOf.get(number);
    if (found) last.current.set(number, found);
    // 끝난 목록이 아직 오지 않은 사이에도 답한 줄은 제자리에 선다. 프로젝트를 잃었으면 받아 둔 것도 쓰지 않는다.
    const row = found ?? last.current.get(number);
    if (!row || !views.some((v) => v.project.id === row.view.project.id)) return [];
    const pending = found !== undefined && waitsForMe(row.item, ctx.me);
    // 확인할 사람이면서 아직 받지 않은 담당일 수 있다. 확인이 먼저고, 승인한 뒤에도 받을 것이 남는다.
    return [{ ...row, pending, taking: pending && workStateOf(row.item, ctx.me) !== "needsReply" }];
  });
  const shown = more ? rows : rows.slice(0, FEW);
  const { steps, failed } = useWorkSteps(shown.filter((r) => r.pending && (confirmsNow(r.item, ctx.me) || r.item.flow?.halt === "ask")).map((r) => ({ ...r.item, projectId: r.view.project.id })));
  // 답하면 누른 단추가 사라진다. 초점은 답한 줄에 남는다.
  const list = useRef<HTMLUListElement>(null);
  // 답한 줄이 낮아지면 아랫줄의 단추가 손 밑으로 올라온다. 움직인 바로 뒤의 누름은 받지 않는다.
  const moved = useMovedGuard(list);
  const pressed = useRef<{ number: number; taking: boolean } | null>(null);
  const answered = shown.find((r) => r.item.number === pressed.current?.number && (!r.pending || (r.taking && !pressed.current.taking)))?.item.number ?? null;
  useEffect(() => {
    if (answered === null) return;
    pressed.current = null;
    if (document.activeElement === document.body) list.current?.querySelector<HTMLElement>(`[data-work-open="${answered}"]`)?.focus();
  }, [answered]);
  // 단계를 모르는 서버에는 확인이 없다. 승인 요청만으로 이 자리를 세우지 않는다.
  if (!views.some(flowsOf)) return null;
  const count = rows.filter((r) => r.pending).length;
  return (
    <section data-testid="work-decisions">
      <h2 className="work-section-name">
        {formatMessage("workItems.flow.decisions")}
        {count > 0 ? <span data-numeric="" className="ms-2 font-normal text-ink-muted">{count}</span> : null}
      </h2>
      {rows.length === 0 ? (known ? <p className="px-1 text-label text-ink-muted">{formatMessage("workItems.project.noneNow")}</p> : null) : (
        <ul ref={list} className="work-card work-asks" onPointerDownCapture={moved.onPointerDownCapture} onClickCapture={(event) => {
          moved.onClickCapture(event);
          const row = event.target instanceof Element ? event.target.closest("[data-work-item]") : null;
          const number = Number(row?.getAttribute("data-work-item"));
          if (row) pressed.current = { number, taking: shown.some((r) => r.item.number === number && r.taking) };
        }}>
          {shown.map(({ item, view, pending, taking }) => {
            const mine = steps.get(item.number);
            const note = mine ? handedNote(mine.steps) : null;
            const agent = note?.holderMemberId ?? item.doerMemberId;
            const mark = pending && !taking ? null : ctx.moves.settled(item);
            // 받은 뒤 글이 또 바뀌었으면 「받았어요」는 옛말이다.
            const settled = taking && mark === "taken" ? null : mark;
            const stage = stageOf(view.detail, item.flow?.stageId);
            const approval = pending && !taking && item.flow?.reviewerMemberId == null && item.flow?.halt !== "ask";
            const path = ctx.itemPath(item.number);
            return (
              <AskRow
                key={item.number}
                number={item.number}
                title={item.title}
                whole={taking || settled === "taken"}
                project={view.project.name}
                to={path}
                pending={pending}
                faces={[item.assigneeMemberId, ...(agent ? [agent] : [])].map((id) => (id ? memberFor(ctx.directory, id) : null))}
                words={settled ? formatMessage(SETTLED_KEY[settled]) : !pending && item.status === "done" ? formatMessage("workItems.workState.done") : taking ? formatMessage("workItems.flow.notTaken") : [item.flow?.reviewerMemberId ? undefined : stage?.name, nowWords(item, { plain: true })].filter(Boolean).join(", ")}
              >
                {!pending ? (
                  settled === null ? null : <span className="work-ask-after"><WorkStateMark state={item.status === "done" ? "done" : workStateOf(item, ctx.me)} /><span className="work-now">{item.status === "done" ? formatMessage("workItems.workState.done") : nowWords(item, { plain: true })}</span></span>
                ) : (
                  <>
                    <span className="work-ask-why">{taking ? (item.description ? <span className="work-now">{item.description}</span> : null) : approval ? null : <ShortEvidence note={note} failed={failed.has(item.number)} />}</span>
                    {/* 다 와서 차례가 굳으면 단추를 새로 세운다. 자리가 옮겨진 줄로 내려오던 누름은 받지 않는다. */}
                    {taking ? <TakeHere key={String(known)} item={item} projectId={view.project.id} ctx={ctx} /> : approval ? <Button asChild size="sm" variant="ghost" className="tap-target justify-self-end"><Link to={CHANNEL_WORK_PATH}>{formatMessage("workItems.flow.openInChannel")}</Link></Button>
                      : <DecideButtons key={`${item.flow?.stepId ?? "ask"} ${known}`} item={item} projectId={view.project.id} ctx={ctx} size="sm" onReturn={() => navigate(path, { state: returningState })} />}
                  </>
                )}
              </AskRow>
            );
          })}
          {rows.length > shown.length ? (
            <li className="p-1">
              <Button size="sm" variant="ghost" className="tap-target font-normal text-ink-muted" onClick={() => setMore(true)}>
                {formatMessage("workItems.project.more")}
                <ChevronRight aria-hidden="true" />
              </Button>
            </li>
          ) : null}
        </ul>
      )}
    </section>
  );
}

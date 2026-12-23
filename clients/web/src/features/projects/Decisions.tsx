import { useEffect, useRef, useState } from "react";
import { ChevronRight, TriangleAlert } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { handedNote } from "@momo/core/features/projects/steps";
import { confirmsNow, decisionsOf, workStateOf } from "@momo/core/features/projects/work";
import type { WorkItem } from "@momo/core/features/workItems/model";
import { memberFor } from "@momo/core/features/workspace/directory";
import { Button } from "@/design/ui/button";
import { WorkStateMark } from "@/design/ui/work-state-mark";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { CHANNEL_WORK_PATH, returningState } from "./paths";
import { flowsOf, type ProjectView } from "./useProjects";
import { useWorkSteps } from "./useWorkSteps";
import { DecideButtons, SETTLED_KEY, ShortEvidence } from "./WorkConfirm";
import type { WorkListContext } from "./WorkList";
import { stageOf, useNowWords } from "./workWords";

// Reading this as: what waits for my answer across my projects, answered in place, for internal team users on web + Tauri, density 7/10,
// motion 0/10.
//
// 「결정 대기」 (#8202, 확정 화면 3판 「한눈에」). 내가 답해야 이어지는 업무만 선다. 한 번 선 줄은 답한 뒤에도, 남이 바꿔 내 차례가 아니게 된
// 뒤에도 이 화면을 떠날 때까지 제자리에 남는다: 줄이 빠지면 다음 줄의 「승인」이 방금 누른 자리로 올라온다. 에이전트의 승인 요청은 확인이 아니라서 여기서 누르지 못하고, 답하는 자리로 보낸다.

const FEW = 6;

export function Decisions({ views, ctx }: { views: readonly ProjectView[]; ctx: WorkListContext }) {
  const formatMessage = useFormatMessage();
  const nowWords = useNowWords(ctx);
  const navigate = useNavigate();
  const [more, setMore] = useState(false);
  const projectOf = new Map(views.flatMap((v) => (v.work ?? []).map((i) => [i.number, v] as const)));
  const doneOf = new Map(views.flatMap((v) => (v.done ?? []).map((i) => [i.number, { item: i, view: v }] as const)));
  const waiting = decisionsOf(views.flatMap((v) => v.work ?? []), ctx.me);
  const kept = useRef<number[]>([]);
  for (const item of waiting) if (!kept.current.includes(item.number)) kept.current.push(item.number);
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
    const pending = found !== undefined && workStateOf(row.item, ctx.me) === "needsReply";
    return [{ ...row, pending }];
  });
  const shown = more ? rows : rows.slice(0, FEW);
  const { steps, failed } = useWorkSteps(shown.filter((r) => r.pending && (confirmsNow(r.item, ctx.me) || r.item.flow?.halt === "ask")).map((r) => ({ ...r.item, projectId: r.view.project.id })));
  // 답하면 누른 단추가 사라진다. 초점은 답한 줄에 남는다.
  const list = useRef<HTMLUListElement>(null);
  const pressed = useRef<number | null>(null);
  const answered = shown.find((r) => r.item.number === pressed.current && !r.pending)?.item.number ?? null;
  useEffect(() => {
    if (answered === null) return;
    pressed.current = null;
    if (document.activeElement === document.body) list.current?.querySelector<HTMLElement>(`[data-work-open="${answered}"]`)?.focus();
  }, [answered]);
  const known = views.every((v) => v.work !== undefined);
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
        <ul ref={list} className="work-card work-asks" onClickCapture={(event) => {
          const row = event.target instanceof Element ? event.target.closest("[data-work-item]") : null;
          if (row) pressed.current = Number(row.getAttribute("data-work-item"));
        }}>
          {shown.map(({ item, view, pending }) => {
            const mine = steps.get(item.number);
            const note = mine ? handedNote(mine.steps) : null;
            const agent = note?.holderMemberId ?? item.doerMemberId;
            const settled = pending ? null : ctx.moves.settled(item);
            const stage = stageOf(view.detail, item.flow?.stageId);
            const approval = pending && item.flow?.reviewerMemberId == null && item.flow?.halt !== "ask";
            const path = ctx.itemPath(item.number);
            return (
              <li key={item.number} className="work-ask" data-work-item={item.number} data-settled={pending ? undefined : ""}>
                <Link to={path} aria-label={[item.title, view.project.name].join(", ")} data-work-open={item.number} className="project-open press-instant-fill focus-visible:focus-ring" />
                <span className="member-faces" aria-hidden="true">
                  <MemberAvatar member={item.assigneeMemberId ? memberFor(ctx.directory, item.assigneeMemberId) : null} size="pair" />
                  {agent ? <MemberAvatar member={memberFor(ctx.directory, agent)} size="pair" /> : null}
                </span>
                <span className="work-ask-name">
                  <b className="truncate">{item.title}</b>
                  <span className="truncate">{settled ? formatMessage(SETTLED_KEY[settled]) : !pending && item.status === "done" ? formatMessage("workItems.workState.done") : [item.flow?.reviewerMemberId ? undefined : stage?.name, nowWords(item, { plain: true })].filter(Boolean).join(", ")}</span>
                </span>
                <span className="work-tag">{view.project.name}</span>
                {!pending ? (
                  settled === null ? null : <span className="work-ask-after"><WorkStateMark state={item.status === "done" ? "done" : workStateOf(item, ctx.me)} /><span className="work-now">{item.status === "done" ? formatMessage("workItems.workState.done") : nowWords(item, { plain: true })}</span></span>
                ) : (
                  <>
                    <span className="work-ask-why">{approval ? null : failed.has(item.number) ? <span className="work-proof"><TriangleAlert aria-hidden="true" /><span className="truncate">{formatMessage("workItems.project.partial")}</span></span> : <ShortEvidence steps={mine} />}</span>
                    {approval ? <Button asChild size="sm" variant="ghost" className="tap-target justify-self-end"><Link to={CHANNEL_WORK_PATH}>{formatMessage("workItems.flow.openInChannel")}</Link></Button>
                      : <DecideButtons key={item.flow?.stepId ?? "ask"} item={item} projectId={view.project.id} ctx={ctx} size="sm" onReturn={() => navigate(path, { state: returningState })} />}
                  </>
                )}
              </li>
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

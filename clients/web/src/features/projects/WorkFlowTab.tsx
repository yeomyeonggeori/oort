import type { KeyboardEvent } from "react";
import { CornerDownRight } from "lucide-react";
import { Link } from "react-router-dom";
import { localDay, type ProjectDetail } from "@momo/core/features/projects/model";
import { holderNow } from "@momo/core/features/projects/steps";
import { followersOf, groupWork, progressOf, workStateOf } from "@momo/core/features/projects/work";
import type { WorkItem } from "@momo/core/features/workItems/model";
import { memberFor } from "@momo/core/features/workspace/directory";
import { uuidEq } from "@momo/core/lib/api";
import { ProgressBar } from "@/design/ui/group-head";
import { WorkStateMark } from "@/design/ui/work-state-mark";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useLocaleService } from "@/i18n/useLocaleService";
import { HolderShort } from "./HolderShort";
import type { ProjectView } from "./useProjects";
import type { StepsOf } from "./useWorkSteps";
import type { WorkListContext } from "./WorkList";
import { isPersonStage, useHandlerName, useNames, useNowWords } from "./workWords";

// Reading this as: every running item on its way through the project's stages, and what starts after it, for internal team users on
// web + Tauri, density 7/10, motion 0/10.
//
// 「흐름」 (#8202, 확정 화면 3판). 단계가 열이고, 지금 쥔 쪽의 얼굴이 제 단계에 선다. 오른쪽은 이것이 끝나면 시작할 업무다. 걸린 시간은 서버가
// 남에게 주지 않아 열이 없다. 아무도 쥐지 않은 단계에는 얼굴 대신 큰 점만 선다: 목록이 이 업무만의 맡는 쪽을 주지 않아 이름을 짐작하지 않는다.

const DAY = { month: "long", day: "numeric" } as const;
type After = { item: WorkItem; others: string[] };

export function WorkFlowTab({ view, items, steps, ctx, filtered }: {
  view: ProjectView & { detail: ProjectDetail };
  /** 거른 뒤의 열린 업무. */
  items: readonly WorkItem[];
  steps: StepsOf;
  ctx: WorkListContext;
  /** 거르는 동안에는 진척이 뜻이 없다. */
  filtered: boolean;
}) {
  const formatMessage = useFormatMessage();
  const { formatDate } = useLocaleService();
  const nowWords = useNowWords(ctx);
  const handlerName = useHandlerName(ctx.directory);
  const nameOf = useNames(ctx.directory);
  const { stages, milestones } = view.detail;
  const needs = new Map([...steps].map(([n, s]) => [n, s.needs]));
  const after = followersOf(items, needs);
  // 도는 업무의 오른쪽에 선 것은 제 줄로 또 서지 않는다. 두 겹까지만 오른쪽에 서고, 그 뒤는 제 줄이다: 사라지는 업무가 없게.
  const running = items.filter((i) => workStateOf(i, ctx.me) !== "waiting" || !i.flow?.blocked);
  const under = new Set<number>();
  for (const root of running) for (const next of after.get(root.number) ?? []) under.add(next.item.number);
  const nested = new Map<string, After[]>();
  for (const root of running) for (const next of after.get(root.number) ?? []) {
    const deep = (after.get(next.item.number) ?? []).filter((d) => !under.has(d.item.number));
    for (const d of deep) under.add(d.item.number);
    if (deep.length > 0) nested.set([root.number, next.item.number].join(), deep);
  }
  const lanes = items.filter((i) => !under.has(i.number) || running.includes(i));
  const progress = progressOf(view.work ?? [], view.done ?? []);
  const groups = groupWork(lanes, "milestone", ctx.me, steps, milestones.map((m) => m.id));
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey || !(event.target instanceof Element)) return;
    const by = event.code === "ArrowDown" || event.code === "KeyJ" ? 1 : event.code === "ArrowUp" || event.code === "KeyK" ? -1 : 0;
    if (by === 0) return;
    const all = [...event.currentTarget.querySelectorAll<HTMLElement>(".work-lane > .project-open")];
    const at = all.indexOf(event.target.closest("[data-work-item]")?.querySelector<HTMLElement>(":scope > .project-open") ?? all[0]!);
    event.preventDefault();
    all[Math.min(all.length - 1, Math.max(0, at + by))]?.focus();
  };
  const nextRow = (next: After, deep: After[]) => {
    const { item, others } = next;
    return (
      <li key={item.number}>
        <Link to={ctx.itemPath(item.number)} className="work-next-open press-instant-fill hover:bg-surface-hover focus-visible:focus-ring">
          {item.assigneeMemberId ? <MemberAvatar member={memberFor(ctx.directory, item.assigneeMemberId)} size="xs" /> : null}
          <span className="truncate">{item.title}</span>
        </Link>
        {others.length > 0 ? <span className="work-next-more truncate">{formatMessage("workItems.flow.alsoNeeds", { names: others.join(", ") })}</span> : null}
        {deep.map((d) => (
          <span key={d.item.number} className="work-next-deep">
            <CornerDownRight aria-hidden="true" />
            <Link to={ctx.itemPath(d.item.number)} className="work-next-open press-instant-fill hover:bg-surface-hover focus-visible:focus-ring"><span className="truncate">{d.item.title}</span></Link>
          </span>
        ))}
      </li>
    );
  };
  return (
    <div className="work-list work-flow" data-testid="work-flow" onKeyDown={onKeyDown}>
      <div className="work-lane work-lane-head" aria-hidden="true">
        <span />
        <span>{formatMessage("workItems.project.now")}</span>
        <span className="work-track">
          {stages.map((s) => <span key={s.id} className="work-stop"><b className="truncate">{s.name}</b><span className="truncate">{handlerName(s.handler, true)}</span></span>)}
        </span>
        <span>{formatMessage("workItems.flow.then")}</span>
      </div>
      {groups.map((group) => {
        const milestone = milestones.find((m) => m.id.toLowerCase() === group.key);
        const count = progress.get(group.key);
        const day = milestone?.dueDate ? localDay(milestone.dueDate) : null;
        const name = milestone?.name ?? formatMessage(milestones.length === 0 ? "workItems.nav.title" : "workItems.flow.noMilestone");
        return (
          <section key={group.key} className="work-card" aria-label={name}>
            <div className="group-head" data-open="">
              <h2 className="px-2 text-body font-semibold text-ink">{name}</h2>
              {day === null ? null : <span className="group-head-meta">{formatDate(day, DAY)}</span>}
              <span className="flex-1" />
              {filtered || count === undefined || view.done === undefined ? null : (
                <span className="group-head-progress"><ProgressBar done={count.done} total={count.total} /><span data-numeric="">{formatMessage("workItems.group.progress", count)}</span></span>
              )}
            </div>
            <ul>
              {group.items.map((item) => {
                const state = workStateOf(item, ctx.me);
                const at = stages.findIndex((s) => uuidEq(s.id, item.flow?.stageId ?? ""));
                const stopped = item.flow?.halt != null;
                const holder = item.flow?.reviewerMemberId ?? (item.flow?.held ? holderNow(item, steps.get(item.number)) : null);
                const next = after.get(item.number) ?? [];
                return (
                  <li key={item.number} className="work-lane" data-work-item={item.number} data-picked={ctx.open === item.number ? "" : undefined}>
                    <Link to={ctx.itemPath(item.number)} aria-label={[item.title, stages[at]?.name].filter(Boolean).join(", ")} data-work-open={item.number} className="project-open press-instant-fill focus-visible:focus-ring" />
                    <WorkStateMark state={state} named />
                    <span className="grid min-w-0"><span className="work-row-name">{item.title}</span><span className="work-now">{nowWords(item, { needs: needs.get(item.number) })}</span></span>
                    <span className="work-track" aria-hidden="true">
                      {stages.map((s, i) => {
                        const now = i === at && !stopped;
                        return (
                          <span key={s.id} className="work-stop" data-at={i < at || (i === at && stopped) ? "past" : now ? "now" : undefined} data-person={isPersonStage(s) ? "" : undefined}>
                            {now && holder ? <><MemberAvatar member={memberFor(ctx.directory, holder)} size="sm" />{item.flow?.reviewerMemberId ? <span className="truncate">{nameOf(holder)}</span> : <HolderShort id={holder} me={ctx.me} directory={ctx.directory} />}</> : <i />}
                          </span>
                        );
                      })}
                    </span>
                    <ul className="work-next">{next.length === 0 ? null : <li className="work-next-word">{formatMessage("workItems.flow.then")}</li>}{next.map((n) => nextRow(n, nested.get([item.number, n.item.number].join()) ?? []))}</ul>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

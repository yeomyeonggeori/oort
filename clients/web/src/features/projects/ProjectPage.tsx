import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ChevronDown, Plus } from "lucide-react";
import { useLocation, useNavigate } from "react-router-dom";
import { countWork, filterWork, pickOf, splitProposals, WORK_GROUPINGS, type WorkGrouping, type WorkLook } from "@momo/core/features/projects/work";
import { WORK_PRIORITIES, WORK_PRIORITY_KEY, WORK_STATE_KEY } from "@momo/core/features/workItems/workState";
import { memberFor } from "@momo/core/features/workspace/directory";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import type { RosterMember } from "@momo/core/lib/api";
import { SidebarDrawerToggle } from "@/app/SidebarDrawerToggle";
import { Button } from "@/design/ui/button";
import { IconButton } from "@/design/ui/icon-button";
import { Picker } from "@/design/ui/picker";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { MemberFaces } from "@/features/common/MemberFaces";
import { Skeleton } from "@/features/common/States";
import { TryOnHeadSlot } from "@/features/settings/appearance/TryOnHeadSlot";
import { PriorityMark } from "@/features/workItems/WorkMarks";
import { WorkViewBar, type WorkFilterItem } from "@/features/workItems/WorkViewBar";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { projectPath } from "./paths";
import type { ProjectView } from "./useProjects";
import { ProjectWorkList, type WorkListContext } from "./WorkList";

// Reading this as: one project's open work, grouped and filtered in place, for internal team users on web + Tauri, density 8/10,
// motion 1/10.
//
// 프로젝트의 목록 (#8202, 확정 화면 3판 「목록」). 확정 화면의 기본 묶기는 덩어리지만 서버가 아직 업무의 덩어리를 주지 않아 상태로 묶는다.

const GROUPING_KEY = {
  state: "workItems.field.status",
  priority: "workItems.property.priority",
  agent: "workItems.property.agent",
} as const satisfies Record<WorkGrouping, PlainMessageKey>;

interface Look extends WorkLook { group: WorkGrouping }
const ALL: Look = { quick: null, query: "", picked: [], group: "state" };

const lookKey = (id: string) => `oort.work.look.${id.toLowerCase()}`;
/** 마지막에 쓰던 묶기와 거르기(프로젝트마다, 이 기기). 찾던 글은 기억하지 않는다. 모르는 값은 버린다. */
function readLook(id: string): Look {
  try {
    const saved = JSON.parse(window.localStorage.getItem(lookKey(id)) ?? "null") as Partial<Look> | null;
    return {
      ...ALL,
      quick: saved?.quick === "needsReply" || saved?.quick === "doing" ? saved.quick : null,
      group: WORK_GROUPINGS.find((g) => g === saved?.group) ?? "state",
      picked: Array.isArray(saved?.picked) ? saved.picked.filter((p) => typeof p === "string") : [],
    };
  } catch {
    return ALL;
  }
}

export function ProjectPage({ view, views, ctx, notices, newSignal }: {
  view: ProjectView;
  views: readonly ProjectView[];
  ctx: WorkListContext;
  notices: ReactNode;
  /** 글쇠 C를 누를 때마다 커진다. */
  newSignal: number;
}) {
  const formatMessage = useFormatMessage();
  const navigate = useNavigate();
  const { project, detail } = view;
  const asked = (useLocation().state as { newWork?: unknown } | null)?.newWork === true;
  const [look, setLook] = useState(() => readLook(project.id));
  const [composing, setComposing] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const back = useRef(false);

  const change = useCallback((next: Partial<Look>) => setLook((prev) => ({ ...prev, ...next })), []);
  useEffect(() => {
    try {
      window.localStorage.setItem(lookKey(project.id), JSON.stringify({ quick: look.quick, group: look.group, picked: look.picked }));
    } catch {
      // 기억은 편의다.
    }
  }, [project.id, look.quick, look.group, look.picked]);

  // 새 업무 줄은 「맡길 수 있음」 묶음 끝에 선다. 친 업무가 거르기에 가려지지 않게 거르기를 풀고 상태로 묶는다.
  const compose = useCallback(() => {
    change({ ...ALL });
    setComposing(true);
  }, [change]);
  const seen = useRef(newSignal);
  useEffect(() => {
    if (newSignal === seen.current) return;
    seen.current = newSignal;
    compose();
  }, [newSignal, compose]);
  useEffect(() => {
    if (!asked) return;
    compose();
    navigate(projectPath(project.id), { replace: true, state: null });
  }, [asked, compose, navigate, project.id]);
  // 새 업무 줄을 닫으면 초점은 그 줄을 다시 여는 단추로 간다.
  useEffect(() => {
    if (composing || !back.current) return;
    back.current = false;
    root.current?.querySelector<HTMLElement>("[data-new-work]")?.focus();
  });

  const membersOf = (kind: "human" | "agent") =>
    (detail?.members ?? []).filter((m) => m.kind === kind).map((m) => memberFor(ctx.directory, m.memberId)).filter((m): m is RosterMember => m !== null);
  const people = membersOf("human");
  const agents = membersOf("agent");
  const replyWord = formatMessage(WORK_STATE_KEY.needsReply);
  const names = (members: readonly RosterMember[]) => members.map((m) => m.displayName).join(", ");

  const work = view.work === undefined ? undefined : ctx.edits.shown(splitProposals(view.work).work);
  const filters: WorkFilterItem[] = [
    ...WORK_PRIORITIES.map((p) => ({ id: pickOf("priority", p), label: formatMessage(WORK_PRIORITY_KEY[p]), group: formatMessage("workItems.property.priority"), lead: <PriorityMark priority={p} />, chip: <PriorityMark priority={p} /> })),
    ...([["assignee", people, "workItems.field.assignee"], ["agent", agents, "workItems.property.agent"]] as const).flatMap(([kind, members, group]) =>
      members.map((m) => ({ id: pickOf(kind, m.id), label: m.displayName, group: formatMessage(group), lead: <MemberAvatar member={m} size="sm" />, chip: <MemberAvatar member={m} size="2xs" /> }))),
  ];
  // 프로젝트에서 빠진 사람으로 거르던 기억은 버린다: 고를 수 없는 값이 조용히 목록을 비우지 않게.
  const picked = detail === undefined ? look.picked : look.picked.filter((id) => filters.some((f) => f.id === id));
  const shown = work === undefined ? [] : filterWork(work, { ...look, picked }, ctx.me);
  const drafting = ctx.edits.drafts.some((d) => d.projectId === project.id);
  const none = work !== undefined && shown.length === 0 && !composing && !drafting;

  return (
    <div ref={root} className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="project-page">
      <header className="admin-head-edge shrink-0 bg-pane">
        <div className="work-head-row">
          <SidebarDrawerToggle />
          <IconButton size="sm" label={formatMessage("workItems.project.back")} tooltipSide="bottom" className="tap-target text-ink-muted" onClick={() => navigate("/work")}>
            <ArrowLeft aria-hidden="true" />
          </IconButton>
          <h1 className="min-w-0 shrink-0 max-w-full">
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
          <span className="work-goal">{project.goal}</span>
          <TryOnHeadSlot />
          {people.length > 0 ? <MemberFaces members={people} max={3} label={names(people)} /> : null}
          {agents.length > 0 ? <MemberFaces members={agents} max={4} label={names(agents)} /> : null}
        </div>
      </header>
      {notices}
      <div className="work-ground">
        <div className="work-stack">
          <div className="work-list">
            <WorkViewBar
              counts={work === undefined ? {} : countWork(work, ctx.me)}
              quick={look.quick}
              onQuick={(quick) => change({ quick: quick === "blocked" ? null : quick })}
              query={look.query}
              onQuery={(query) => change({ query })}
              filters={filters}
              picked={picked}
              onPicked={(next) => change({ picked: next })}
              onClear={() => change({ quick: null, query: "", picked: [] })}
              groups={WORK_GROUPINGS.map((g) => ({ id: g, label: formatMessage(GROUPING_KEY[g]) }))}
              group={look.group}
              onGroup={(group) => { setComposing(false); change({ group: group as WorkGrouping }); }}
              onNew={compose}
            />
          </div>
          {work === undefined ? <Skeleton ready={false} rows={6} className="p-2" /> : (
            <ProjectWorkList
              view={view}
              items={shown}
              by={look.group}
              composing={composing}
              onCompose={compose}
              onCloseComposer={() => { back.current = true; setComposing(false); }}
              ctx={ctx}
            />
          )}
          {none ? (
            <div className="work-list">
              <div className="work-card work-state-card">
                {formatMessage(work.length === 0 ? "workItems.project.empty" : "workItems.project.noMatch")}
                {work.length === 0 ? (
                  <Button size="sm" className="tap-target" onClick={compose} data-new-work=""><Plus aria-hidden="true" />{formatMessage("workItems.list.new")}</Button>
                ) : (
                  <Button size="sm" variant="secondary" className="tap-target" onClick={() => change({ quick: null, query: "", picked: [] })}>{formatMessage("workItems.viewBar.clear")}</Button>
                )}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

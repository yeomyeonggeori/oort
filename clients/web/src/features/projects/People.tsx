import { useState } from "react";
import { ArrowLeft, ChevronDown, ChevronRight } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { holderNow } from "@momo/core/features/projects/steps";
import { workOfMember, workStateOf } from "@momo/core/features/projects/work";
import type { WorkItem } from "@momo/core/features/workItems/model";
import { WORK_STATE_KEY } from "@momo/core/features/workItems/workState";
import { memberFor } from "@momo/core/features/workspace/directory";
import type { RosterMember } from "@momo/core/lib/api";
import { Button } from "@/design/ui/button";
import { IconButton } from "@/design/ui/icon-button";
import { Picker } from "@/design/ui/picker";
import { SegmentedControl } from "@/design/ui/segmented-control";
import { WorkStateMark } from "@/design/ui/work-state-mark";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useLocaleService } from "@/i18n/useLocaleService";
import { PEOPLE_PATH, personPath } from "./paths";
import type { ProjectView } from "./useProjects";
import type { StepsOf } from "./useWorkSteps";
import type { WorkListContext } from "./WorkList";
import { holderAcross, useHolderName, useNowWords } from "./workWords";

// Reading this as: who holds what now and next, across the projects I am in, for internal team users on web + Tauri, density 7/10,
// motion 0/10.
//
// 「사람」 (#8202, owner 2026-12-22). 꼴은 ADR-0236 「표시만」 증보 S9가 정한다: 담당으로 묶은 업무의 이름 · 프로젝트 · 하고 있는 일과 예정만,
// 가나다순. **시각 · 날짜 · 개수 · 합계 · 순위는 두지 않는다** — 「더 보기」도 몇 개인지 말하지 않는다. 확정 화면과 다른 둘(예정의 날짜, 나를
// 맨 앞에)은 그래서다. 내가 멤버인 프로젝트의 업무만 모이고, 에이전트는 하는 쪽으로 같은 꼴이다.

const FEW = 5;
type Kind = "human" | "agent";
let last: Kind = "human";

export function People({ views, steps, ctx, person }: { views: readonly ProjectView[]; steps: StepsOf; ctx: WorkListContext; person: string | null }) {
  const formatMessage = useFormatMessage();
  const { context } = useLocaleService();
  const navigate = useNavigate();
  const [kind, setKind] = useState<Kind>(last);
  const rosterOf = (of: Kind): RosterMember[] => {
    const ids = new Set(views.flatMap((v) => (v.detail?.members ?? []).filter((m) => m.kind === of).map((m) => m.memberId.toLowerCase())));
    return [...ids].map((id) => memberFor(ctx.directory, id)).filter((m): m is RosterMember => m !== null)
      .sort((a, b) => a.displayName.localeCompare(b.displayName, context.formatLocale));
  };
  const one = person === null ? undefined : [...rosterOf("human"), ...rosterOf("agent")].find((m) => m.id.toLowerCase() === person.toLowerCase());
  if (one !== undefined) {
    const same = rosterOf(one.kind === "agent" ? "agent" : "human");
    return (
      <div className="work-home">
        <div className="flex items-center gap-1">
          <IconButton
            size="sm"
            label={formatMessage(one.kind === "agent" ? "workItems.project.everyAgent" : "workItems.project.everyone")}
            className="tap-target text-ink-muted"
            onClick={() => { last = one.kind === "agent" ? "agent" : "human"; setKind(last); navigate(PEOPLE_PATH); }}
          >
            <ArrowLeft aria-hidden="true" />
          </IconButton>
          <h2 className="min-w-0">
            <Picker
              label={formatMessage(one.kind === "agent" ? "workItems.property.agent" : "workItems.project.tabPeople")}
              width="sm"
              value={[one.id]}
              onPick={(id) => navigate(personPath(id))}
              items={same.map((m) => ({ id: m.id, label: m.displayName, lead: <MemberAvatar member={m} size="sm" /> }))}
              trigger={
                <Button variant="ghost" size="sm" className="tap-target h-auto max-w-full gap-3 px-2 py-1 text-title">
                  <MemberAvatar member={one} size="md" />
                  <span className="truncate">{one.displayName}</span>
                  <ChevronDown aria-hidden="true" className="text-icon" />
                </Button>
              }
            />
          </h2>
        </div>
        <div className="work-card"><Both member={one} views={views} steps={steps} ctx={ctx} full /></div>
      </div>
    );
  }
  return (
    <div className="work-home work-people">
      <SegmentedControl
        legend={formatMessage("workItems.project.tabPeople")}
        className="justify-self-start"
        value={kind}
        onValueChange={(next) => { last = next; setKind(next); }}
        options={[
          { value: "human", label: formatMessage("workItems.project.tabPeople") },
          { value: "agent", label: formatMessage("workItems.project.agents") },
        ]}
      />
      {rosterOf(kind).map((member) => (
        <section key={member.id} className="work-card" data-person={member.id}>
          <div className="group-head work-person-head" data-open="">
            <h2>
              <Link to={personPath(member.id)} className="group-head-name press-instant-fill hover:bg-surface-hover focus-visible:focus-ring">
                <MemberAvatar member={member} size="pair" />
                <span className="truncate">{member.displayName}</span>
                <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-icon" />
              </Link>
            </h2>
          </div>
          <Both member={member} views={views} steps={steps} ctx={ctx} />
        </section>
      ))}
    </div>
  );
}

function Both({ member, views, steps, ctx, full = false }: { member: RosterMember; views: readonly ProjectView[]; steps: StepsOf; ctx: WorkListContext; full?: boolean }) {
  const formatMessage = useFormatMessage();
  const kind: Kind = member.kind === "agent" ? "agent" : "human";
  const projectOf = new Map(views.flatMap((v) => (v.work ?? []).map((i) => [i.id, v.project.name] as const)));
  const { now, next, unread } = workOfMember(views.flatMap((v) => v.work ?? []), member.id, kind, ctx.me, steps);
  // 다 읽지 못했으면 「없어요」라고 말하지 않는다. 누가 쥐었는지 모르는 업무가 하나라도 있으면 이 에이전트의 것일 수 있다.
  const all = views.every((v) => v.work !== undefined) && !unread;
  const side = { projectOf, member, kind, steps, ctx, full, all };
  return (
    <div className="work-both">
      <Side {...side} name={formatMessage("workItems.project.tabActive")} none={formatMessage("workItems.project.noneNow")} items={now} />
      {/* 다음에 어느 에이전트가 맡을지는 서버가 목록에 주지 않는다. 모르는 것을 「예정이 없어요」라고 하지 않고, 있을 때만 세운다. */}
      {kind === "agent" && next.length === 0 ? null : <Side {...side} name={formatMessage("workItems.group.planned")} none={formatMessage("workItems.project.nonePlanned")} items={next} />}
    </div>
  );
}

function Side({ name, none, items, projectOf, member, kind, steps, ctx, full, all }: {
  name: string; none: string; items: readonly WorkItem[]; projectOf: ReadonlyMap<string, string>; member: RosterMember; kind: Kind;
  steps: StepsOf; ctx: WorkListContext; full: boolean; all: boolean;
}) {
  const formatMessage = useFormatMessage();
  const nowWords = useNowWords(ctx);
  const holderName = useHolderName(ctx.directory);
  const [more, setMore] = useState(false);
  const shown = full || more ? items : items.slice(0, FEW);
  const label = [member.displayName, name].join(", ");
  return (
    <section aria-label={label}>
      <h3 className="px-2 pb-1 text-meta text-ink-muted">{name}</h3>
      {items.length === 0 ? (all ? <p className="px-2 pb-2 text-code text-ink-muted">{none}</p> : null) : (
        <ul>
          {shown.map((item) => {
            const state = workStateOf(item, ctx.me);
            const words = nowWords(item, { quiet: true });
            const otherId = kind === "human" ? holderAcross(holderNow(item, steps.get(item.number)), ctx.me, ctx.directory) : item.assigneeMemberId;
            const other = otherId === null ? null : memberFor(ctx.directory, otherId);
            return (
              <li key={item.id} className="work-held" data-work-item={item.number} data-picked={ctx.open === item.number ? "" : undefined}>
                <Link to={ctx.itemPath(item.number)} aria-label={item.title} data-work-open={item.number} className="project-open press-instant-fill focus-visible:focus-ring" />
                <WorkStateMark state={state} named />
                <span className="grid min-w-0">
                  <span className="work-row-name">{item.title}</span>
                  {words === null ? null : <span className="work-now">{state === "needsReply" || state === "blocked" ? <b data-work-state={state}>{formatMessage(WORK_STATE_KEY[state])}</b> : null}{words}</span>}
                </span>
                <span className="work-tag">{projectOf.get(item.id)}</span>
                {other === null ? <span /> : <span role="img" aria-label={kind === "human" ? holderName(other.id) : other.displayName}><MemberAvatar member={other} size="sm" /></span>}
              </li>
            );
          })}
          {items.length > shown.length ? (
            <li>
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

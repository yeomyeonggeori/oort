import type { ReactNode } from "react";
import { Bot, CalendarDays, ChevronRight, GitPullRequest, Hash, Radio, Terminal, X } from "lucide-react";
import { Link } from "react-router-dom";
import { IconButton } from "@/design/ui/icon-button";
import { StatusChip } from "@/design/ui/status-chip";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { InlineBanner } from "@/features/common/States";
import { GithubExternalLink } from "@/features/github/GithubExternalLink";
import { safeHttpsUrl } from "@momo/core/features/github/model";
import { useLocaleService } from "@/i18n/useLocaleService";
import { REQUEST_MARKER_KEY, requestMarker, type ClaimCard } from "@momo/core/features/workItems/cards";
import { dotLabelKeys, linkTagKey, originTagKey, WORK_ITEM_STATUS_KEY, type WorkItem } from "@momo/core/features/workItems/model";
import { memberFor, type Directory } from "@momo/core/features/workspace/directory";
import type { MessageKey } from "@momo/core/i18n/generated/messages";
import type { PlainMessageKey } from "@momo/core/i18n";
import { uuidEq } from "@momo/core/lib/api";
import { takesFinalForm } from "@momo/core/lib/koreanParticle";
import { LINK_STATUS_KEY, LINK_STATUS_TONE, RUN_STATE, type DetailLink, type DetailRun, type WorkItemDetailExtras } from "./workItemDetailModel";

// Reading this as: 업무 상세(`/work/{number}`, 읽기만) for internal team users on web+Tauri, density 7/10, motion 0/10.
// 시안 W7(본문 + 오른쪽 칸) · W10(인계 대기 노란 줄) · W12(담당 없는 업무의 허락 카드). 쓰기 단추(더하기 · 확인 ·
// 허락 · 담당 정하기)는 다음 칸이 붙인다. 에이전트가 쓴 글은 믿지 않는 일반 텍스트로만 그린다(D3).

const DAY = { month: "long", day: "numeric" } as const;
/** 코어 표가 넓은 `MessageKey`로 내주는 열쇠(상태 · 점 · 꼬리표)는 모두 값 없는 열쇠다. */
const plain = (key: MessageKey) => key as PlainMessageKey;
const CARD = "flex min-w-0 items-center gap-2 rounded-md border border-line bg-surface px-3 py-2 text-label";

export function WorkItemDetail({ item, extras, directory, selfMemberId, channelName, onClose, now }: {
  item: WorkItem; extras: WorkItemDetailExtras; directory: Directory; selfMemberId: string;
  channelName: string | null; onClose: () => void;
  /** 「지금」. 스스로 읽는 것이라 부르는 쪽이 넣는다. */
  now?: ReactNode;
}) {
  const { formatMessage, formatDate } = useLocaleService();
  const day = (ms: number) => formatDate(ms, DAY);
  // 명부에 없는 멤버(공간을 떠난 사람 등)는 빈 이름 대신 사전 낱말 하나로 그린다.
  const known = (id: string) => (memberFor(directory, id)?.displayName.trim() ?? "") !== "";
  const nameOf = (id: string) => (known(id) ? memberFor(directory, id)!.displayName : formatMessage("workItems.person.unknown"));
  const person = (id: string, left = false) => {
    const name = nameOf(id);
    const label = !known(id) ? name : left ? formatMessage("workItems.person.left", { name })
      : uuidEq(id, selfMemberId) ? formatMessage("workItems.person.me", { name }) : name;
    return (
      <span className="flex min-w-0 items-center gap-2">
        <MemberAvatar member={memberFor(directory, id)} size="sm" />
        <span className="truncate">{label}</span>
      </span>
    );
  };
  const muted = (key: PlainMessageKey) => <span className="text-ink-muted">{formatMessage(key)}</span>;
  const marker = requestMarker({
    startedFrom: extras.startedFrom ?? item.startedFrom ?? null,
    createdVia: item.createdVia,
    requesterIsAgent: memberFor(directory, item.requestedByMemberId)?.kind === "agent",
    onBehalfOfMemberId: item.onBehalfOfMemberId,
  });
  const people = item.participants;
  const firstName = people.length > 0 ? nameOf(people.at(0)!.memberId) : "";
  return (
    <section className="@container flex min-h-0 min-w-0 flex-1 flex-col bg-pane" data-testid="work-item-detail" aria-labelledby="work-item-title">
      <header className="flex items-center gap-3 border-b border-line px-4 py-3">
        <nav className="flex min-w-0 items-center gap-1 text-label text-ink-muted" aria-label={formatMessage("workItems.detail.crumbLabel", { number: String(item.number) })}>
          <span>{formatMessage("workItems.nav.title")}</span>
          <ChevronRight className="size-4" aria-hidden="true" />
          <span className="font-semibold text-ink" data-numeric="">{item.number}</span>
        </nav>
        <span className="flex-1" />
        <IconButton label={formatMessage("workItems.icon.close")} size="sm" tooltipSide="bottom" onClick={onClose} data-testid="work-item-close">
          <X className="size-4" aria-hidden="true" />
        </IconButton>
      </header>
      {item.pendingHandoff && (
        <InlineBanner variant="band" tone="warn" className="mx-4 mt-3" message={formatMessage("workItems.handoff.assigneeLeft")} testId="work-item-handoff" />
      )}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto @xl:flex-row">
        <div className="min-w-0 flex-1 px-6 py-4">
          <h1 id="work-item-title" className="break-keep text-title font-semibold text-ink">{item.title}</h1>
          {extras.description && <p className="mt-2 whitespace-pre-wrap break-keep text-label text-ink">{extras.description}</p>}
          {item.assigneeMemberId === null && extras.claim && <ClaimNotice claim={extras.claim} agentName={nameOf(extras.claim.agentMemberId)} day={day} />}
          {now}
          {extras.links.length > 0 && (
            <Section title={formatMessage("workItems.section.links")} count={extras.links.length} testId="work-item-links">
              {extras.links.map((link) => <LinkRow key={link.id} link={link} day={day} />)}
            </Section>
          )}
          <Section title={formatMessage("workItems.section.relatedRuns")} count={extras.runs.length} testId="work-item-runs">
            {extras.runs.length === 0
              ? <li className="text-label text-ink-muted">{formatMessage("workItems.section.relatedRunsEmpty")}</li>
              : extras.runs.map((run) => <RunRow key={run.runId} run={run} agent={memberFor(directory, run.agentMemberId)} agentName={nameOf(run.agentMemberId)} day={day} />)}
          </Section>
        </div>
        <aside className="w-full shrink-0 border-t border-line px-3 py-3 @xl:w-work-item-props @xl:border-l @xl:border-t-0">
          <div className="flex flex-col gap-1 text-label" data-testid="work-item-props">
          <dl className="flex flex-col gap-1">
            <Prop k={formatMessage("workItems.field.status")} testId="prop-status">
              <span>{formatMessage(plain(WORK_ITEM_STATUS_KEY[item.status]))}</span>
              {dotLabelKeys(item.dots).map((key) => (
                <span key={key} role="img" aria-label={formatMessage(plain(key))}
                  className={key === "workItems.dot.approvalRequested" ? "size-tab-dot rounded-full bg-warn" : "size-tab-dot rounded-full bg-ink-muted"} />
              ))}
            </Prop>
            <Prop k={formatMessage("workItems.field.due")} testId="prop-due">
              {extras.dueMs === null ? muted("workItems.field.dueNone") : <><CalendarDays className="size-4 text-ink-muted" aria-hidden="true" />{day(extras.dueMs)}</>}
            </Prop>
            <Prop k={formatMessage("workItems.field.assignee")} testId="prop-assignee">
              {item.assigneeMemberId === null ? muted("workItems.field.assigneeNone") : person(item.assigneeMemberId, item.pendingHandoff)}
            </Prop>
            <Prop k={formatMessage("workItems.field.doer")} testId="prop-doer">
              {item.doerMemberId === null ? muted("workItems.field.doerNone") : person(item.doerMemberId)}
            </Prop>
            <Prop k={formatMessage("workItems.field.participants")} testId="prop-participants">
              {people.length === 0 ? muted("workItems.field.participantsNone") : (
                <>
                  <span className="flex shrink-0 -space-x-1">
                    {people.slice(0, 3).map((p) => <MemberAvatar key={p.memberId} member={memberFor(directory, p.memberId)} size="sm" className="ring-2 ring-pane" />)}
                  </span>
                  <span className="truncate">{people.length === 1 ? firstName
                    : formatMessage("workItems.field.participantsMore", { name: firstName, count: people.length - 1 })}</span>
                </>
              )}
            </Prop>
          </dl>
          <div role="separator" className="my-2 h-px bg-line" />
          <dl className="flex flex-col gap-1">
            <Prop k={formatMessage("workItems.field.request")} testId="prop-request">
              <span className="flex min-w-0 flex-col" data-marker={marker.kind}>
                <span className="flex items-center gap-1">
                  {marker.kind === "signal" && <Radio className="size-4 shrink-0 text-ink-muted" aria-hidden="true" />}
                  {marker.kind === "cli" && <Terminal className="size-4 shrink-0 text-ink-muted" aria-hidden="true" />}
                  {marker.kind === "agentOpened" && <Bot className="size-4 shrink-0 text-ink-muted" aria-hidden="true" />}
                  {marker.kind === "onBehalf"
                    ? formatMessage("workItems.request.onBehalf", { name: nameOf(marker.memberId) })
                    : formatMessage(plain(REQUEST_MARKER_KEY[marker.kind]))}
                </span>
                {marker.kind === "signal" && item.assigneeMemberId !== null && (
                  <span className="text-meta text-ink-muted">{formatMessage("workItems.request.signalAssignee", { name: nameOf(item.assigneeMemberId) })}</span>
                )}
              </span>
            </Prop>
            {item.homeChannelId !== null && (
              <Prop k={formatMessage("workItems.field.channel")} testId="prop-channel">
                <Hash className="size-4 text-ink-muted" aria-hidden="true" /><span className="truncate">{channelName ?? ""}</span>
              </Prop>
            )}
            {item.createdAtMs !== null && (
              <Prop k={formatMessage("workItems.field.createdAt")} testId="prop-created">{day(item.createdAtMs)}</Prop>
            )}
          </dl>
          </div>
        </aside>
      </div>
    </section>
  );
}

function Prop({ k, testId, children }: { k: string; testId: string; children: ReactNode }) {
  return (
    <div className="flex min-h-control items-center gap-2 px-2" data-testid={testId}>
      <dt className="w-work-item-key shrink-0 text-ink-muted">{k}</dt>
      <dd className="flex min-w-0 flex-wrap items-center gap-2">{children}</dd>
    </div>
  );
}

function Section({ title, count, testId, children }: { title: string; count: number; testId: string; children: ReactNode }) {
  return (
    <section className="mt-6" data-testid={testId}>
      <h2 className="mb-2 flex items-center gap-2 text-label font-semibold text-ink">
        {title}<span className="font-medium text-ink-muted" data-numeric="">{count}</span>
      </h2>
      <ul className="flex flex-col gap-2">{children}</ul>
    </section>
  );
}

/** 꼬리표: 「에이전트 보고」만 에이전트 옅은 색 칩, 「GitHub 기준」 · 「에이전트가 붙인 링크」는 흐린 글자(시안 W7). */
function OriginTag({ tagKey }: { tagKey: MessageKey | null }) {
  const { formatMessage } = useLocaleService();
  if (tagKey === null) return null;
  if (tagKey === "workItems.origin.agentReport") return <StatusChip tone="agent" data-tag={tagKey}>{formatMessage(plain(tagKey))}</StatusChip>;
  return <span className="shrink-0 whitespace-nowrap text-meta text-ink-muted" data-tag={tagKey}>{formatMessage(plain(tagKey))}</span>;
}

function LinkRow({ link, day }: { link: DetailLink; day: (ms: number) => string }) {
  const { formatMessage } = useLocaleService();
  const prUrl = link.kind === "pr" ? safeHttpsUrl(link.url) : null;
  if (link.kind === "signal") {
    return (
      <li>
        <Link to={link.path} className={`${CARD} hover:bg-surface-hover active:bg-surface-pressed focus-visible:focus-ring`} data-testid="work-item-link-signal">
          <Radio className="size-4 shrink-0 text-ink-muted" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{formatMessage("workItems.link.signal", { title: link.title })}</span>
          <span className="shrink-0 text-meta text-ink-muted">{formatMessage("workItems.link.signalMeta", { channel: link.channelName, date: day(link.atMs) })}</span>
        </Link>
      </li>
    );
  }
  return (
    <li className={CARD} data-testid="work-item-link-pr">
      <GitPullRequest className="size-4 shrink-0 text-ink-muted" aria-hidden="true" />
      {prUrl === null ? (
        <span className="min-w-0 flex-1 truncate">{formatMessage("workItems.link.pr", { number: String(link.number), title: link.title })}</span>
      ) : (
        <GithubExternalLink href={prUrl} className="min-w-0 flex-1 truncate rounded-sm hover:underline focus-visible:focus-ring">
          {formatMessage("workItems.link.pr", { number: String(link.number), title: link.title })}
        </GithubExternalLink>
      )}
      <StatusChip tone={LINK_STATUS_TONE[link.status]}>{formatMessage(LINK_STATUS_KEY[link.status])}</StatusChip>
      <OriginTag tagKey={linkTagKey(link)} />
    </li>
  );
}

function RunRow({ run, agent, agentName, day }: { run: DetailRun; agent: ReturnType<typeof memberFor>; agentName: string; day: (ms: number) => string }) {
  const { formatMessage } = useLocaleService();
  const state = RUN_STATE[run.state];
  return (
    <li className={CARD} data-testid="work-item-run">
      <MemberAvatar member={agent} size="sm" />
      <span className="min-w-0 flex-1 truncate">{formatMessage("workItems.run.title", { agent: agentName, title: run.title })}</span>
      <StatusChip tone={state.tone}>{formatMessage(state.key)}</StatusChip>
      {run.step && <span className="shrink-0 text-meta text-ink-muted" data-numeric="">{formatMessage("workItems.run.step", run.step)}</span>}
      {run.step && <OriginTag tagKey={originTagKey(run.stepOrigin)} />}
      {!run.step && run.atMs !== null && <span className="shrink-0 text-meta text-ink-muted">{day(run.atMs)}</span>}
    </li>
  );
}

/** 「제가 맡아도 될까요?」(H3) — 서버가 띄운 카드가 있을 때만. 「허락 · 아니요」는 쓰기 칸이 붙인다. */
function ClaimNotice({ claim, agentName, day }: { claim: ClaimCard; agentName: string; day: (ms: number) => string }) {
  const { formatMessage } = useLocaleService();
  return (
    <div className="mt-4 flex flex-col gap-2 rounded-2xl bg-surface p-4 shadow-sm" data-testid="work-item-claim">
      <p className="text-meta font-semibold text-ink-muted">
        {formatMessage("workItems.claim.title", { agent: agentName, josa: takesFinalForm(agentName) ? "final" : "other" })}
      </p>
      <p className="break-keep text-body font-semibold text-ink">{formatMessage("workItems.claim.question")}</p>
      <p className="break-keep text-label text-ink-muted">{formatMessage("workItems.claim.detail")}</p>
      {claim.expiresAtMs !== null && <p className="text-meta text-ink-muted">{formatMessage("workItems.card.until", { date: day(claim.expiresAtMs) })}</p>}
    </div>
  );
}

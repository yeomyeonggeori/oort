import { AgentUsageLine, HiddenAgentUsage } from "@/features/settings/AgentUsage";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { Bot, ChevronRight, Lock } from "lucide-react";
import { ApiError, getRosterMeta, type RosterAgentSectionId, type RosterMember } from "@momo/core/lib/api";
import { parseRosterSectionParam } from "@momo/core/features/ai/agentRosterView";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { Card } from "@/design/ui/card";
import { StatusChip, type StatusChipTone } from "@/design/ui/status-chip";
import {
  AI_AGENTS_PANE_KEYS as KEYS,
  aiHubSection,
  glossaryEntry,
} from "@momo/core/features/ai/aiHubModel";
import { memberFor } from "@momo/core/features/workspace/directory";
import { useSession } from "@/app/session";
import { canCreateAgentNow } from "@/features/agentHub/createModel";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { EmptyInvite, InlineBanner, Skeleton } from "@/features/common/States";
import { useOffline } from "@/features/common/useOffline";
import { hostedListQuery } from "@/features/hostedAgents/hostedCredentialScope";
import { useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import {
  agentSectionViews,
  type AgentStatusTone,
  type AgentStatusView,
  type AgentTableRow,
} from "./aiAgentsModel";
import { CreateAgentFlow } from "./CreateAgentFlow";

// 관리 화면 줄(시안 10 H6 · H9): 줄 높이 바닥 52(얼굴 32 + 위아래 8 · 두 층 글 22 + 18), 좌우 14(`px-card`),
// 이름 14 / 600 · 보조 12 흐림. 줄 사이는 카드 안의 옅은 선 하나다.
const TH = "whitespace-nowrap px-card py-2 text-left text-meta font-normal text-ink-muted";
const TD = "break-keep px-0 py-1 align-middle text-body text-ink group-data-wide:px-card group-data-wide:py-2";

/** 표의 세 톤 가운데 뜻이 있는 둘만 칩이다. 보통(`mute`)은 그릇 없는 글자로 열에 선다(#8108). */
const CHIP_TONE: Record<Exclude<AgentStatusTone, "mute">, StatusChipTone> = { ok: "ok", warn: "warn" };

/** 좁은 폭에서 표가 카드로 접힐 때만 보이는 칸 이름. 넓은 폭에서는 표 머리가 말한다. */
function CellLabel({ children }: { children: string }) {
  return (
    <span aria-hidden="true" data-cell-label className="block text-timestamp text-ink-muted group-data-wide:hidden">
      {children}
    </span>
  );
}

function StatusCell({ status }: { status: AgentStatusView | null }) {
  const formatMessage = useFormatMessage();
  if (!status) return <span className="shrink-0 whitespace-nowrap text-meta text-ink-muted">{formatMessage(KEYS.statusUnknown)}</span>;
  return (
    <div className="flex min-w-0 flex-col items-start gap-1">
      {/* `data-tone` 은 표의 세 톤(ok · warn · mute)을 그대로 남긴다: 칩의 뜻(`data-status-chip`)과 따로 읽는 시험이 있다. */}
      {status.tone === "mute" ? (
        <span className="shrink-0 whitespace-nowrap text-body text-ink-muted" data-tone="mute">{status.label}</span>
      ) : (
        <StatusChip tone={CHIP_TONE[status.tone]} data-tone={status.tone}>
          {status.label}
        </StatusChip>
      )}
      {status.detail && <span className="max-w-pane-md break-keep text-meta text-ink-muted">{status.detail}</span>}
    </div>
  );
}

function CallableCell({ row }: { row: AgentTableRow }) {
  const formatMessage = useFormatMessage();
  const { callable, lockedForViewer } = row.labels;
  if (callable === null) return <span className="text-meta text-ink-muted">{formatMessage(KEYS.unknownBrain)}</span>;
  // 한 사람만 부를 수 있으면 자물쇠(시안 10 H6). 호박색은 「내가」 부를 수 없을 때만이다.
  if (lockedForViewer) {
    return (
      <StatusChip tone="warn" data-tone="warn" icon={<Lock aria-hidden="true" />}>
        {callable}
        <span className="sr-only"> · {formatMessage(KEYS.locked)}</span>
      </StatusChip>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-body text-ink" data-tone="mute">
      {row.classification.callableBy === "owner" && (
        <Lock aria-hidden="true" className="size-3 shrink-0 text-ink-muted" />
      )}
      {callable}
    </span>
  );
}

function AgentRow({
  row,
  member,
  highlighted,
}: {
  row: AgentTableRow;
  member: RosterMember | null;
  highlighted: boolean;
}) {
  const formatMessage = useFormatMessage();
  const { labels } = row;
  const metaParts = [row.ownerLabel, row.executionPlaceLabel].filter(
    (part): part is string => Boolean(part)
  );
  // 줄 전체가 링크 하나다(시안 10 H6): 이름 링크의 `after` 상자가 줄(`relative`)을 덮는다. 칸의 글은 표 칸으로
  // 그대로 읽히고, 누르는 곳은 어디든 그 에이전트를 사이드바 「에이전트」 화면에서 연다.
  return (
    <tr
      role="row"
      className={cn(
        "relative grid grid-cols-2 gap-x-4 px-card py-2 row-hover group-data-wide:table-row group-data-wide:px-0 group-data-wide:py-0",
        highlighted && "bg-accent-soft"
      )}
      data-testid={`ai-agent-row-${row.handle}`}
      data-agent-id={row.id}
      data-agent-section={row.section}
      data-just-created={highlighted || undefined}
      data-locked={labels.lockedForViewer || undefined}
      data-callable-allowed={row.callableAllowedForViewer ? "true" : "false"}
    >
      <th scope="row" role="rowheader" className={`${TD} col-span-2 pb-2 text-left font-normal group-data-wide:col-auto`}>
        <div className="flex min-w-0 items-center gap-3">
          <MemberAvatar member={member} size="md" />
          <div className="flex min-w-0 flex-col group-data-wide:min-w-name-floor">
            <Link
              to={`/agents?agent=${encodeURIComponent(row.id)}`}
              data-agent-link={row.id}
              data-testid={`ai-agent-link-${row.handle}`}
              className="break-keep text-label font-semibold text-ink press after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:focus-ring group-data-wide:whitespace-nowrap"
            >
              {row.name}
            </Link>
            <span className="text-meta text-ink-muted [overflow-wrap:anywhere]">@{row.handle}</span>
            {metaParts.length > 0 && (
              <span
                className="break-keep text-meta text-ink-muted"
                data-testid={`ai-agent-meta-${row.handle}`}
              >
                {metaParts.join(" · ")}
              </span>
            )}
            {row.workSummary && (
              <span
                className="break-keep text-meta text-ink-muted"
                data-testid={`ai-agent-work-${row.handle}`}
              >
                {row.workSummary}
              </span>
            )}
          </div>
        </div>
      </th>
      <td role="cell" className={`${TD} group-data-wide:whitespace-nowrap`} data-testid={`ai-agent-brain-${row.handle}`}>
        <CellLabel>{formatMessage(KEYS.columns.brain)}</CellLabel>
        {labels.brain ?? <span className="text-meta text-ink-muted">{formatMessage(KEYS.unknownBrain)}</span>}
      </td>
      <td role="cell" className={TD} data-testid={`ai-agent-callable-${row.handle}`}>
        <CellLabel>{formatMessage(KEYS.columns.callable)}</CellLabel>
        <CallableCell row={row} />
      </td>
      <td role="cell" className={`${TD} group-data-wide:whitespace-nowrap`} data-testid={`ai-agent-cost-${row.handle}`}>
        <CellLabel>{formatMessage(KEYS.columns.cost)}</CellLabel>
        {labels.cost ?? <span className="text-meta text-ink-muted">{formatMessage(KEYS.unknownBrain)}</span>}
        <AgentUsageLine agentId={row.id} compact />
      </td>
      <td role="cell" className={`${TD} col-span-2 group-data-wide:col-auto`} data-testid={`ai-agent-status-${row.handle}`}>
        <CellLabel>{formatMessage(KEYS.columns.status)}</CellLabel>
        <div className="flex min-w-0 items-center justify-between gap-2">
          <StatusCell status={row.status} />
          <ChevronRight aria-hidden="true" data-row-chevron="" className="size-4 shrink-0 text-ink-muted" />
        </div>
      </td>
    </tr>
  );
}

/**
 * 「에이전트」 구획 (AIH-7, #3428). 에이전트마다 쓰는 AI · 부를 수 있는 사람 · 비용 · 상태를 한 표로 본다.
 * 칸의 문장은 전부 core `aiAgentLabels` 가 만든다(서버 값 → 라벨). 만들기는 종류를 고르는 창(`CreateAgentFlow`).
 */
/**
 * 이 폭(px) 이상일 때 표로, 아니면 칸 이름을 단 두 칸 격자로 접는다. 상태 칸이 칩과 짧은 설명 한 줄이 되어
 * (시안 10 H6) 앞 네 열(한 줄) 약 560px에 상태 칸 약 160px이면 선다.
 */
const TABLE_MIN_WIDTH = 720;

/**
 * 창이 아니라 표 영역의 실제 폭으로 접는다(사이드바가 열려 있으면 같은 창 폭도 영역 폭이 다르다).
 * `overflowing` 은 표 모양인데도 넘칠 때만 true: 그때만 스크롤 영역이 키보드 정차점이다.
 */
function usePaneLayout() {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const [state, setState] = useState({ wide: false, overflowing: false });
  useLayoutEffect(() => {
    if (!el) return;
    const measure = () => {
      const wide = el.clientWidth >= TABLE_MIN_WIDTH;
      const overflowing = el.scrollWidth > el.clientWidth + 1;
      setState((prev) => (prev.wide === wide && prev.overflowing === overflowing ? prev : { wide, overflowing }));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [el]);
  return { setEl, ...state };
}

export function AiAgentsPane() {
  const { workspaceId, session } = useSession();
  const offline = useOffline();
  const directory = useDirectory(workspaceId);
  const hosted = useGuardedCachedQuery(hostedListQuery(workspaceId));
  const formatMessage = useFormatMessage();
  // 개요 · 화면 머리의 「에이전트 만들기」가 `?create=1` 로 와서 고르는 창을 바로 연다. 이 탭에 이미 서 있을 때
  // 머리 단추를 눌러도 열리도록 주소의 `create` 를 읽은 뒤 지운다(같은 주소로 다시 와도 또 열린다).
  const [params, setParams] = useSearchParams();
  const [choosing, setChoosing] = useState(() => params.get("create") === "1");
  const createAsked = params.get("create") === "1";
  useEffect(() => {
    if (!createAsked) return;
    const button = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (button && button !== document.body) setOpener(button);
    setChoosing(true);
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete("create");
        return next;
      },
      { replace: true }
    );
  }, [createAsked, setParams]);
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  const openChooser = (button: HTMLElement) => {
    setOpener(button);
    setChoosing(true);
  };
  const entry = glossaryEntry(aiHubSection("agents").glossaryId);
  const layout = usePaneLayout();
  // 방금 만든 에이전트 줄: 명부가 새로 오면 그 줄의 이름으로 포커스를 옮기고 잠깐 칠한다.
  const [createdId, setCreatedId] = useState<string | null>(null);

  const viewerRole = directory.isError
    ? undefined
    : memberFor(directory.directory, session.member.id)?.role;
  const mayCreate = canCreateAgentNow(
    !directory.isPending && !directory.isError,
    session.member.kind,
    viewerRole
  );
  const rosterForbidden =
    directory.isError && directory.error instanceof ApiError && directory.error.status === 403;
  const activeSection: RosterAgentSectionId | null = parseRosterSectionParam(params.get("section"));
  const setSection = (next: RosterAgentSectionId | null) => {
    setParams(
      (prev) => {
        const updated = new URLSearchParams(prev);
        if (next === null) updated.delete("section");
        else updated.set("section", next);
        return updated;
      },
      { replace: true }
    );
  };
  const sectionTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  // 연결 목록은 소유자·관리자만 읽는다. 못 읽어도 서버가 brain 을 직접 준 행은 그대로 읽는다.
  const sections =
    directory.isPending || directory.isError
      ? []
      : agentSectionViews(
          formatMessage,
          directory.directory.members,
          hosted.isPending || hosted.isError ? null : (hosted.data ?? null),
          session.member.id,
          {
            workspaceId,
            viewerRole,
            serverMeta: getRosterMeta(directory.data),
          }
        );
  const allRows = sections.flatMap((section) => section.rows);
  const selectedSection = activeSection
    ? (sections.find((section) => section.section === activeSection) ?? null)
    : null;
  const visibleSections =
    activeSection === null
      ? sections.filter((section) => section.status === "ok" && section.rows.length > 0)
      : selectedSection && selectedSection.status === "ok" && selectedSection.rows.length > 0
        ? [selectedSection]
        : [];
  const rows = visibleSections.flatMap((section) => section.rows);

  const sectionTabs: Array<{
    id: RosterAgentSectionId | "all";
    label: string;
    count: number | null;
    forbidden: boolean;
  }> = [
    { id: "all", label: formatMessage("aiHub.agents.sectionAll"), count: allRows.length, forbidden: false },
    ...sections.map((section) => ({
      id: section.section,
      label: section.label,
      count: section.status === "ok" ? section.count : null,
      forbidden: section.status === "forbidden",
    })),
  ];

  const handleSectionKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
    const total = sectionTabs.length;
    if (total === 0) return;
    let target: number | null = null;
    if (event.key === "ArrowRight") target = (index + 1) % total;
    else if (event.key === "ArrowLeft") target = (index - 1 + total) % total;
    else if (event.key === "Home") target = 0;
    else if (event.key === "End") target = total - 1;
    if (target === null) return;
    event.preventDefault();
    const nextTab = sectionTabs[target];
    if (!nextTab) return;
    setSection(nextTab.id === "all" ? null : nextTab.id);
    sectionTabRefs.current[target]?.focus();
  };

  const membersById = new Map(
    (directory.isPending || directory.isError ? [] : directory.directory.members)
      .filter((m) => !m.workspaceId || m.workspaceId.toLowerCase() === workspaceId.toLowerCase())
      .map((m) => [m.id.toLowerCase(), m])
  );

  const createdRowReady = createdId !== null && allRows.some((r) => r.id.toLowerCase() === createdId);
  useEffect(() => {
    if (!createdRowReady) return;
    // 만들기 창이 닫히며 여는 단추로 포커스를 돌려주고 난 뒤에 옮긴다.
    const focus = window.setTimeout(() => {
      document.querySelector<HTMLElement>(`[data-agent-link="${createdId}"]`)?.focus();
    }, 400);
    const clear = window.setTimeout(() => setCreatedId(null), 3000);
    return () => {
      window.clearTimeout(focus);
      window.clearTimeout(clear);
    };
  }, [createdRowReady, createdId]);

  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="ai-hub-pane-agents">
      <HiddenAgentUsage workspaceId={workspaceId} suppressHiddenCount />
      {/* 주 단추 「에이전트 만들기」는 화면 머리 하나뿐이다(같은 `?create=1` 로 이 창을 연다). */}
      <h2 className="sr-only">{formatMessage(entry.termKey)}</h2>

      {offline && <InlineBanner tone="neutral" message={formatMessage(KEYS.offline)} testId="ai-agents-offline" />}

      {!directory.isPending && !directory.isError && (
        <div
          role="tablist"
          aria-label={formatMessage("aiHub.agents.sectionsNavLabel")}
          className="flex min-w-0 flex-wrap items-center gap-1"
          data-testid="ai-agents-sections-nav"
        >
          {sectionTabs.map((tab, index) => {
            const selected = (activeSection ?? "all") === tab.id;
            return (
              <Button
                key={tab.id}
                ref={(el) => {
                  sectionTabRefs.current[index] = el;
                }}
                type="button"
                role="tab"
                size="sm"
                variant={selected ? "secondary" : "ghost"}
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                onClick={() => setSection(tab.id === "all" ? null : tab.id)}
                onKeyDown={(event) => handleSectionKeyDown(index, event)}
                data-testid={`ai-agents-section-tab-${tab.id}`}
                data-section-status={tab.forbidden ? "forbidden" : "ok"}
                className="max-w-full whitespace-nowrap"
              >
                <span>{tab.label}</span>
                {tab.count !== null && (
                  <span className="text-meta text-ink-muted" data-numeric>
                    {tab.count}
                  </span>
                )}
              </Button>
            );
          })}
        </div>
      )}

      {directory.isPending ? (
        <div role="status" aria-live="polite" data-testid="ai-agents-loading">
          <span className="sr-only">{formatMessage(KEYS.loading)}</span>
          <Skeleton ready={false} rows={4} className="py-3" />
        </div>
      ) : rosterForbidden ? (
        <Card
          role="status"
          className="flex min-w-0 flex-col items-start gap-2 px-card py-control-sm"
          data-testid="ai-agents-forbidden"
        >
          <span
            aria-hidden="true"
            className="flex size-admin-hero-avatar shrink-0 items-center justify-center rounded-md bg-surface-muted text-ink [&_svg]:size-4"
          >
            <Lock />
          </span>
          <p className="break-keep text-label font-semibold text-ink">
            {formatMessage("aiHub.agents.rosterForbiddenTitle")}
          </p>
          <p className="break-keep text-meta text-ink-muted">
            {formatMessage("aiHub.agents.rosterForbiddenDetail")}
          </p>
        </Card>
      ) : directory.isError ? (
        <InlineBanner
          message={formatMessage(KEYS.error)}
          actionLabel={formatMessage(KEYS.retry)}
          onAction={() => void directory.refetch()}
          testId="ai-agents-error"
        />
      ) : selectedSection && selectedSection.status === "forbidden" ? (
        <Card
          role="status"
          className="flex min-w-0 flex-col items-start gap-2 px-card py-control-sm"
          data-testid="ai-agents-section-forbidden"
          data-section={selectedSection.section}
        >
          <span
            aria-hidden="true"
            className="flex size-admin-hero-avatar shrink-0 items-center justify-center rounded-md bg-surface-muted text-ink [&_svg]:size-4"
          >
            <Lock />
          </span>
          <p className="break-keep text-label font-semibold text-ink">{selectedSection.label}</p>
          <p className="break-keep text-meta text-ink-muted">
            {formatMessage("aiHub.agents.sectionForbidden")}
          </p>
        </Card>
      ) : selectedSection && selectedSection.rows.length === 0 ? (
        <Card
          role="status"
          className="flex min-w-0 flex-col items-start gap-2 px-card py-control-sm"
          data-testid="ai-agents-section-empty"
          data-section={selectedSection.section}
        >
          <span
            aria-hidden="true"
            className="flex size-admin-hero-avatar shrink-0 items-center justify-center rounded-md bg-surface-muted text-ink [&_svg]:size-4"
          >
            <Bot />
          </span>
          <p className="break-keep text-label font-semibold text-ink">{selectedSection.label}</p>
          <p className="break-keep text-meta text-ink-muted">
            {formatMessage("aiHub.agents.sectionEmpty")}
          </p>
        </Card>
      ) : rows.length === 0 ? (
        // 빈 상태 카드(시안 10 H6 · H9): 아이콘 칸 44 · 한 줄 · 주 단추 하나. 위아래 28은 `py-control-sm`(28) 자를 빌린다.
        <Card className="flex min-w-0 flex-col items-start gap-3 px-card py-control-sm" data-testid="ai-agents-empty-card">
          <span
            aria-hidden="true"
            className="flex size-admin-hero-avatar shrink-0 items-center justify-center rounded-md bg-surface-muted text-ink [&_svg]:size-4"
          >
            <Bot />
          </span>
          <EmptyInvite
            headline={formatMessage(KEYS.empty)}
            detail={mayCreate ? formatMessage(KEYS.emptyCanCreate) : formatMessage(KEYS.emptyCannotCreate)}
            actions={
              mayCreate ? (
                <Button
                  type="button"
                  size="sm"
                  className="tap-target"
                  onClick={(event) => openChooser(event.currentTarget)}
                  disabled={offline}
                  data-testid="ai-agents-empty-create"
                >
                  {formatMessage(KEYS.create.button)}
                </Button>
              ) : undefined
            }
            className="p-0"
            testId="ai-agents-empty"
          />
        </Card>
      ) : (
        // 한 카드 안의 줄 표(시안 10 H6). 표가 폭보다 넓으면 이 상자 안에서만 가로로 민다(문서는 넘치지 않는다).
        <Card className="min-w-0 overflow-hidden" data-testid="ai-agents-card">
        <div
          ref={layout.setEl}
          className="group min-w-0 overflow-x-auto focus-visible:focus-ring"
          data-wide={layout.wide || undefined}
          role="region"
          aria-label={formatMessage(KEYS.tableLabel)}
          // 가로로 미는 영역은 키보드로 닿아야 한다. 밀 것이 없으면 정차점도 아니다.
          tabIndex={layout.overflowing ? 0 : undefined}
          data-overflowing={layout.overflowing || undefined}
        >
          <table role="table" className="block w-full border-collapse group-data-wide:table" data-testid="ai-agents-table">
            <caption className="sr-only">{formatMessage(KEYS.tableLabel)}</caption>
            <thead role="rowgroup" className="sr-only group-data-wide:not-sr-only group-data-wide:table-header-group">
              <tr role="row" className="border-b border-line">
                <th scope="col" role="columnheader" className={TH}>{formatMessage(KEYS.columns.agent)}</th>
                <th scope="col" role="columnheader" className={TH}>{formatMessage(KEYS.columns.brain)}</th>
                <th scope="col" role="columnheader" className={TH}>{formatMessage(KEYS.columns.callable)}</th>
                <th scope="col" role="columnheader" className={TH}>{formatMessage(KEYS.columns.cost)}</th>
                <th scope="col" role="columnheader" className={TH}>{formatMessage(KEYS.columns.status)}</th>
              </tr>
            </thead>
            {visibleSections.map((section) => (
              <tbody
                key={section.section}
                role="rowgroup"
                aria-label={section.label}
                data-testid={`ai-agents-section-group-${section.section}`}
                data-section-status={section.status}
                className="block divide-y divide-line group-data-wide:table-row-group"
              >
                {/* 여러 묶음이 함께 설 때만 이름이 선다. 한 묶음만 고르면 위의 고른 단추가 이미 말한다(#8108). */}
                {activeSection === null && visibleSections.length > 1 && (
                  <tr role="row" className="block group-data-wide:table-row" data-section-head={section.section}>
                    <th
                      scope="rowgroup"
                      role="rowheader"
                      colSpan={5}
                      className="block px-card pb-1 pt-3 text-left text-body font-bold text-ink group-data-wide:table-cell"
                    >
                      {section.label}
                    </th>
                  </tr>
                )}
                {section.rows.map((row) => (
                  <AgentRow
                    key={row.id}
                    row={row}
                    member={membersById.get(row.id.toLowerCase()) ?? null}
                    highlighted={createdId !== null && row.id.toLowerCase() === createdId}
                  />
                ))}
              </tbody>
            ))}
          </table>
        </div>
        </Card>
      )}

      <CreateAgentFlow open={choosing} onOpenChange={setChoosing} mayCreate={mayCreate}
        opener={opener}
        onCreated={(created) => setCreatedId(created.id.toLowerCase())}
      />
    </div>
  );
}

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Link, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { Activity, Bot, ChevronDown, ChevronLeft, ChevronRight, GitPullRequest, Inbox, LayoutGrid, Send, Server, Sparkles } from "lucide-react";
import { Button } from "@/design/ui/button";
import { Card } from "@/design/ui/card";
import { CardHead } from "@/design/ui/card-head";
import { PermissionIndicator } from "@/design/ui/permission-indicator";
import { StatusChip, type StatusChipTone } from "@/design/ui/status-chip";
import {
  AI_EXTERNAL_BASE_PATH,
  AI_EXTERNAL_KEYS as KEYS,
  AI_EXTERNAL_LINKS,
  AI_EXTERNAL_ROWS,
  AI_HUB_OVERVIEW_KEYS,
  aiExternalRow,
  aiHubSection,
  glossaryEntry,
  type AiExternalRow,
  type AiExternalRowId,
} from "@momo/core/features/ai/aiHubModel";
import { isSurfaceProvided } from "@momo/core/features/capabilities/serverSurfaces";
import { PluginSection } from "@/features/plugins/PluginSection";
import { AgentCredentialsSection } from "@/features/settings/AgentCredentialsSection";
import { EventSubscriptionSection } from "@/features/settings/EventSubscriptionSection";
import { ServerStatusSection } from "@/features/settings/ServerStatusSection";
import { SectionHeadingContext } from "@/features/settings/SettingsFields";
import { WebhookSection } from "@/features/settings/WebhookSection";
import { GithubPane } from "@/features/github/GithubPane";
import { PersonalAssistantsList } from "@/features/hostedAgents/PersonalAssistantsList";
import { PERSONAL_ASSISTANTS_COPY } from "@momo/core/features/hostedAgents/personalAssistants";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import type { AppsRead, ChipTone, ExternalInput, Read } from "./aiHubOverviewModel";
import { useAppsRead, useExternalReads } from "./useAiHubOverview";

// =============================================================================
// 「외부 연결」 구획 (AIH-8, #3438, 플랜 §2·§7, 시안 panel-external).
//
// 첫 화면은 다섯 줄의 목차다(이름 · 한 문장 · 개수 · 열기). 줄을 열면 /ai/external/<줄> 에서 지금
// 있는 구획 본문(PluginSection · WebhookSection · EventSubscriptionSection · AgentCredentialsSection)이
// 그대로 선다. 본문 로직을 복제하지 않고, 본문이 그리던 제목·설명만 `SectionHeadingContext` 로 접어
// 이 머리가 대신 말한다. 편집 권한은 본문이 서버 답(403)으로 정한다: 소유자·관리자는 편집, 그 밖은
// 읽기(OperatorNotice). 이 화면은 역할 이름으로 컨트롤을 열고 닫지 않는다.
// 호스티드 봇 초대는 본문이 따로 없고 「에이전트 만들기」의 같은 선택 창으로 간다.
// =============================================================================

interface PaneProps {
  offline: boolean;
  workspaceId: string;
  memberId: string;
}

function PaneHead() {
  const entry = glossaryEntry(aiHubSection("external").glossaryId);
  const formatMessage = useFormatMessage();
  // 머리(시안 10 H7): 설명 한 줄 + 권한 표시(자물쇠). 탭 이름이 제목을 말하므로 제목은 보조기술에만 둔다.
  return (
    <div className="flex min-w-0 flex-col gap-1" data-testid="ai-hub-pane-external">
      <h2 className="sr-only">{formatMessage(entry.termKey)}</h2>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <p className="min-w-0 max-w-2xl break-keep text-label text-ink-muted" data-testid="ai-external-description">
          {formatMessage("aiHub.overview.externalDescription")}
        </p>
        <PermissionIndicator scope="workspaceAdmin" testId="ai-external-permission" />
      </div>
    </div>
  );
}

const CHIP_TONE: Record<ChipTone, StatusChipTone> = { ok: "ok", warn: "warn", signal: "neutral", neutral: "neutral" };

function countChip(
  row: AiExternalRow,
  read: AppsRead | null,
  formatMessage: ReturnType<typeof useFormatMessage>
): { text: string; tone: ChipTone } | null {
  if (read === null || read.state === "absent" || row.countKey === null) return null;
  if (read.state === "ok") return { text: formatMessage(row.countKey, { count: read.value }), tone: "neutral" };
  if (read.state === "denied") return { text: formatMessage(AI_HUB_OVERVIEW_KEYS.chip.operatorOnly), tone: "neutral" };
  if (read.state === "error") return { text: formatMessage(AI_HUB_OVERVIEW_KEYS.chip.readFailed), tone: "warn" };
  return null;
}

function readFor(id: AiExternalRowId, input: ExternalInput, hostedBots: Read<number>): AppsRead | null {
  // 「GitHub 알림」 줄은 세는 것이 없다(`countKey: null`): 칩도 읽기도 없다.
  if (id === "github") return null;
  return id === "hostedBotInvite" ? hostedBots : input[id];
}

function CountChip({ row, read }: { row: AiExternalRow; read: AppsRead | null }) {
  const formatMessage = useFormatMessage();
  const chip = countChip(row, read, formatMessage);
  if (!chip) return null;
  return (
    <StatusChip tone={CHIP_TONE[chip.tone]} numeric testId={`ai-external-chip-${row.id}`}>
      {chip.text}
    </StatusChip>
  );
}

/** 네 갈래 카드와 GitHub 줄이 같은 「열기」를 쓴다: 조용한 단추 + 상세 주소. 돌아오면 이 단추로 초점이 돌아온다. */
function OpenLink({ row, titleId, restoreFocus }: { row: AiExternalRow; titleId: string; restoreFocus: boolean }) {
  const formatMessage = useFormatMessage();
  const to = row.path ?? AI_EXTERNAL_LINKS.inviteHref;
  const linkId = `ai-external-open-id-${row.id}`;
  const linkRef = useRef<HTMLAnchorElement>(null);
  // 상세에서 「‹ 외부 연결」로 돌아오면 방금 연 줄의 열기에 포커스를 돌려준다.
  useEffect(() => {
    if (restoreFocus) linkRef.current?.focus({ preventScroll: false });
  }, [restoreFocus]);
  return (
    <Button asChild variant="ghost" size="sm" className="tap-target">
      <Link ref={linkRef} id={linkId} to={to} aria-labelledby={`${linkId} ${titleId}`} data-testid={`ai-external-open-${row.id}`}>
        {formatMessage(KEYS.open)}
        <ChevronRight aria-hidden="true" />
      </Link>
    </Button>
  );
}

const CARD_ICON: Partial<Record<AiExternalRowId, ReactNode>> = {
  apps: <LayoutGrid aria-hidden="true" />,
  incoming: <Inbox aria-hidden="true" />,
  outgoing: <Send aria-hidden="true" />,
  externalAgents: <Bot aria-hidden="true" />,
};

/** 네 갈래 구획 카드(시안 10 H7): 아이콘 칸 · 이름 · 수 칩 · 한 줄 설명(옛 이름은 끝에 작게) · 조용한 「열기」. */
function BranchCard({
  row,
  read,
  restoreFocus,
}: {
  row: AiExternalRow;
  read: AppsRead | null;
  restoreFocus: boolean;
}) {
  const formatMessage = useFormatMessage();
  const titleId = `ai-external-row-title-${row.id}`;
  return (
    <li className="flex min-w-0">
      <Card
        role="group"
        aria-labelledby={titleId}
        className="flex min-w-0 flex-1 flex-col gap-admin-card-gap p-card"
        data-testid={`ai-external-row-${row.id}`}
        data-external-kind="card"
      >
        <CardHead
          icon={CARD_ICON[row.id]}
          title={formatMessage(row.titleKey)}
          titleId={titleId}
          as="h3"
          chip={<CountChip row={row} read={read} />}
        />
        <p className="break-keep text-label text-ink-muted">
          {formatMessage(row.summaryKey)}
          {row.legacyKey && (
            <span className="ms-1 text-meta text-ink-muted" data-testid={`ai-external-legacy-${row.id}`}>
              {formatMessage(row.legacyKey)}
            </span>
          )}
        </p>
        <div className="mt-auto flex items-center justify-end">
          <OpenLink row={row} titleId={titleId} restoreFocus={restoreFocus} />
        </div>
      </Card>
    </li>
  );
}

/** 카드 아래 줄 목록의 한 줄: 아이콘 칸 · 이름과 한 줄 · 끝 칸(칩 · 조용한 단추). 줄 높이 바닥 52 · 좌우 14. */
function LineRow({
  testId,
  icon,
  titleId,
  title,
  summary,
  trailing,
  after,
}: {
  testId: string;
  icon: ReactNode;
  titleId: string;
  title: string;
  summary: string;
  trailing: ReactNode;
  after?: ReactNode;
}) {
  return (
    <li className="flex min-w-0 flex-col" data-testid={testId} data-external-kind="row">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 px-card py-2">
        <span
          aria-hidden="true"
          className="flex size-admin-tile shrink-0 items-center justify-center rounded-md bg-surface-muted text-ink [&_svg]:size-4"
        >
          {icon}
        </span>
        <div className="flex min-w-0 flex-1 basis-pane-sm flex-col">
          <h3 id={titleId} className="break-keep text-label font-semibold text-ink">
            {title}
          </h3>
          <p className="break-keep text-meta text-ink-muted">{summary}</p>
        </div>
        <div className="ms-auto flex shrink-0 items-center gap-2">{trailing}</div>
      </div>
      {after}
    </li>
  );
}

/**
 * 「개인 비서」 줄(시안 10 H7): 지금 목록이 한 줄로 접히고, 열면 지금 목록 그대로 선다. 호스티드 봇 초대(에이전트 만들기의
 * 같은 선택 창)는 같은 일이라 이 줄 안에 둔다: 수 칩은 봇 수, 펼친 안쪽 끝에 초대로 가는 조용한 단추가 선다.
 */
function AssistantsRow({ hostedBots, restoreFocus }: { hostedBots: Read<number>; restoreFocus: boolean }) {
  const formatMessage = useFormatMessage();
  const invite = aiExternalRow("hostedBotInvite");
  const [open, setOpen] = useState(restoreFocus);
  const regionId = useId();
  const toggleId = useId();
  const titleId = "ai-external-row-title-assistants";
  const inviteTitleId = `ai-external-row-title-${invite.id}`;
  const pairing = isSurfaceProvided("hostedAgentPairing");
  return (
    <LineRow
      testId="ai-external-row-assistants"
      icon={<Sparkles aria-hidden="true" />}
      titleId={titleId}
      title={PERSONAL_ASSISTANTS_COPY.title}
      summary={PERSONAL_ASSISTANTS_COPY.lead}
      trailing={
        <>
          <CountChip row={invite} read={hostedBots} />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="tap-target"
            id={toggleId}
            aria-expanded={open}
            aria-controls={regionId}
            aria-labelledby={`${toggleId} ${titleId}`}
            onClick={() => setOpen((v) => !v)}
            data-testid="ai-external-assistants-toggle"
          >
            {open ? formatMessage("aiHub.external.collapse") : formatMessage(KEYS.open)}
            <ChevronDown aria-hidden="true" className={open ? "rotate-180" : undefined} />
          </Button>
        </>
      }
      after={
        open ? (
          <div id={regionId} className="flex min-w-0 flex-col gap-3 px-card pb-3" data-testid="ai-external-assistants-region">
            {pairing && <PersonalAssistantsList headless />}
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <p id={inviteTitleId} className="min-w-0 flex-1 basis-pane-sm break-keep text-meta text-ink-muted">
                {formatMessage(invite.summaryKey)}
              </p>
              <OpenLink row={invite} titleId={inviteTitleId} restoreFocus={false} />
            </div>
          </div>
        ) : null
      }
    />
  );
}

function ServerStatusEntryRow({ restoreFocus }: { restoreFocus: boolean }) {
  const formatMessage = useFormatMessage();
  const titleId = "ai-external-row-title-serverStatus";
  const linkId = "ai-external-open-id-serverStatus";
  const linkRef = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (restoreFocus) linkRef.current?.focus({ preventScroll: false });
  }, [restoreFocus]);
  return (
    <LineRow
      testId="ai-external-row-server-status"
      icon={<Activity aria-hidden="true" />}
      titleId={titleId}
      title={formatMessage("serverStatus.entry.title")}
      summary={formatMessage("serverStatus.entry.summary")}
      trailing={
        <>
          <StatusChip tone="neutral" testId="ai-external-chip-server-status">
            {formatMessage("serverStatus.entry.operatorBadge")}
          </StatusChip>
          <Button asChild variant="ghost" size="sm" className="tap-target">
            <Link
              ref={linkRef}
              id={linkId}
              to={`${AI_EXTERNAL_BASE_PATH}/status`}
              aria-labelledby={`${linkId} ${titleId}`}
              data-testid="ai-external-open-server-status"
            >
              {formatMessage(KEYS.open)}
              <ChevronRight aria-hidden="true" />
            </Link>
          </Button>
        </>
      }
    />
  );
}

function Index() {
  const { input, hostedBots, operatorAllowed } = useExternalReads({
    checkInstallationOperator: true,
  });
  const formatMessage = useFormatMessage();
  const from = (useLocation().state as { from?: string } | null)?.from;
  // 서버가 앱 목록을 싣지 않으면(#3860) 「앱」 카드는 접힌다: 열면 접힌 화면만 만나는 진입점은 세우지 않는다.
  // 같은 서버가 「읽지 못했어요」를 말하는 것도 거짓이라 칩도 함께 빠진다.
  const cards = AI_EXTERNAL_ROWS.filter(
    (row) =>
      (row.id === "apps" || row.id === "incoming" || row.id === "outgoing" || row.id === "externalAgents") &&
      (row.id !== "apps" || input.apps.state !== "absent")
  );
  const github = aiExternalRow("github");
  const githubTitleId = `ai-external-row-title-${github.id}`;
  const codeHostTitleId = "ai-external-row-title-codeHost";
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PaneHead />
      <ul
        className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2"
        aria-label={formatMessage(glossaryEntry("externalConnection").termKey)}
        data-testid="ai-external-cards"
      >
        {cards.map((row) => (
          <BranchCard
            key={row.id}
            row={row}
            read={readFor(row.id, input, hostedBots)}
            restoreFocus={from === row.id}
          />
        ))}
      </ul>
      <Card className="min-w-0 overflow-hidden">
        <ul
          className="flex min-w-0 flex-col divide-y divide-line"
          aria-label={formatMessage("aiHub.external.listLabel")}
          data-testid="ai-external-rows"
        >
          {/* 서버가 GitHub 알림을 싣지 않으면 막다른 진입점을 세우지 않는다(#3955). */}
          {isSurfaceProvided("githubNotifications") && (
            <LineRow
              testId={`ai-external-row-${github.id}`}
              icon={<GitPullRequest aria-hidden="true" />}
              titleId={githubTitleId}
              title={formatMessage(github.titleKey)}
              summary={formatMessage(github.summaryKey)}
              trailing={<OpenLink row={github} titleId={githubTitleId} restoreFocus={from === github.id} />}
            />
          )}
          <AssistantsRow hostedBots={hostedBots} restoreFocus={from === "hostedBotInvite"} />
          <LineRow
            testId="ai-external-code-host"
            icon={<Server aria-hidden="true" />}
            titleId={codeHostTitleId}
            title={formatMessage("aiHub.external.codeHostTitle")}
            summary={formatMessage("aiHub.external.codeHostSummary")}
            trailing={
              <Button asChild variant="ghost" size="sm" className="tap-target">
                <Link
                  to={AI_EXTERNAL_LINKS.codeHostHref}
                  data-testid="ai-external-code-host-link"
                  aria-describedby={codeHostTitleId}
                >
                  {formatMessage(KEYS.codeHostAction)}
                  <ChevronRight aria-hidden="true" />
                </Link>
              </Button>
            }
          />
          {/* 설치 운영자 1명에게만 서버 상태 줄을 세운다(ADR-0234 · #7472). */}
          {operatorAllowed === true && (
            <ServerStatusEntryRow restoreFocus={from === "serverStatus"} />
          )}
        </ul>
      </Card>
    </div>
  );
}

function DetailHead({ row, quiet = false }: { row: AiExternalRow; quiet?: boolean }) {
  const formatMessage = useFormatMessage();
  const headingRef = useRef<HTMLHeadingElement>(null);
  // 상세로 들어오면 포커스를 제목으로 옮겨 화면이 바뀐 것을 읽어 준다(설정 셸의 headingRef와 같은 방식).
  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true });
  }, []);
  return (
    <div className="mb-6 flex min-w-0 flex-col gap-1" data-testid={`ai-external-detail-${row.id}`}>
      <Link
        to={AI_EXTERNAL_BASE_PATH}
        state={{ from: row.id }}
        data-testid="ai-external-back"
        className="tap-target mb-2 inline-flex items-center gap-1 self-start text-meta text-ink-muted press hover:text-ink focus-visible:focus-ring"
      >
        <ChevronLeft aria-hidden="true" className="size-4" />
        {formatMessage(KEYS.back)}
      </Link>
      <h2 ref={headingRef} tabIndex={-1} className="break-keep text-display font-bold text-ink">
        {formatMessage(row.titleKey)}
        {row.detailLegacyKey && (
          <span className="ml-2 text-body font-normal text-ink-muted">({formatMessage(row.detailLegacyKey)})</span>
        )}
      </h2>
      {/* quiet: 서버가 이 구획을 싣지 않으면 머리말의 설명 줄도 접는다. 설명은 현재형으로 약속하는데
          본문이 바로 아래에서 부정하면 화면이 스스로를 반박한다. 제목과 돌아가기는 남는다. */}
      {!quiet && row.detailKeys.map((key) => (
        <p key={key} className="max-w-2xl break-keep text-body text-ink-muted">
          {formatMessage(key)}
        </p>
      ))}
    </div>
  );
}

function Detail({
  id,
  quiet = false,
  children,
}: {
  id: AiExternalRowId;
  quiet?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col" data-testid={`ai-hub-external-${id}`}>
      <DetailHead row={aiExternalRow(id)} quiet={quiet} />
      {/* 상세 넷의 속은 그대로이고 구획 카드의 면만 입는다(시안 10 H7). */}
      <Card className="min-w-0 p-card" data-testid={`ai-external-detail-card-${id}`}>
        <SectionHeadingContext.Provider value={false}>{children}</SectionHeadingContext.Provider>
      </Card>
    </div>
  );
}

/** 앱 상세. 서버가 앱 목록을 싣지 않으면(접힌 줄로 직접 들어온 경우) 머리말 설명은 서지 않는다. */
function AppsDetail({ offline }: { offline: boolean }) {
  const apps = useAppsRead();
  return (
    <Detail id="apps" quiet={apps.state === "absent"}>
      <PluginSection offline={offline} />
    </Detail>
  );
}

function ServerStatusDetail({ offline }: { offline: boolean }) {
  const formatMessage = useFormatMessage();
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true });
  }, []);
  return (
    <div className="flex min-w-0 flex-col" data-testid="ai-hub-external-server-status">
      <div className="mb-6 flex min-w-0 flex-col gap-1" data-testid="ai-external-detail-server-status">
        <Link
          to={AI_EXTERNAL_BASE_PATH}
          state={{ from: "serverStatus" }}
          data-testid="ai-external-back"
          className="tap-target mb-2 inline-flex items-center gap-1 self-start text-meta text-ink-muted press hover:text-ink focus-visible:focus-ring"
        >
          <ChevronLeft aria-hidden="true" className="size-4" />
          {formatMessage(KEYS.back)}
        </Link>
        <h2 ref={headingRef} tabIndex={-1} className="break-keep text-display font-bold text-ink">
          {formatMessage("serverStatus.entry.title")}
        </h2>
        <p className="max-w-2xl break-keep text-body text-ink-muted">
          {formatMessage("serverStatus.entry.detailLead")}
        </p>
      </div>
      <Card className="min-w-0 p-card" data-testid="ai-external-detail-card-server-status">
        <SectionHeadingContext.Provider value={false}>
          <ServerStatusSection offline={offline} />
        </SectionHeadingContext.Provider>
      </Card>
    </div>
  );
}

export function AiExternalPane({ offline, workspaceId, memberId }: PaneProps) {
  return (
    <Routes>
      <Route index element={<Index />} />
      <Route path="apps" element={<AppsDetail offline={offline} />} />
      <Route
        path="github"
        element={
          <Detail id="github" quiet={!isSurfaceProvided("githubNotifications")}>
            <GithubPane workspaceId={workspaceId} memberId={memberId} offline={offline} />
          </Detail>
        }
      />
      <Route
        path="incoming"
        element={
          <Detail id="incoming">
            <WebhookSection workspaceId={workspaceId} memberId={memberId} offline={offline} />
          </Detail>
        }
      />
      <Route
        path="outgoing"
        element={
          <Detail id="outgoing">
            <EventSubscriptionSection workspaceId={workspaceId} offline={offline} />
          </Detail>
        }
      />
      <Route
        path="agents"
        element={
          <Detail id="externalAgents">
            <AgentCredentialsSection offline={offline} />
          </Detail>
        }
      />
      <Route path="status" element={<ServerStatusDetail offline={offline} />} />
      <Route path="*" element={<Navigate to={AI_EXTERNAL_BASE_PATH} replace />} />
    </Routes>
  );
}
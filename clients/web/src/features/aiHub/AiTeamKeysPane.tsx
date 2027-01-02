import { useEffect, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, ChevronRight, KeyRound, MoreHorizontal, Plus, SlidersHorizontal } from "lucide-react";
import { Button } from "@/design/ui/button";
import { Card } from "@/design/ui/card";
import { CardHead } from "@/design/ui/card-head";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/design/ui/dropdown-menu";
import { IconButton } from "@/design/ui/icon-button";
import { PermissionIndicator } from "@/design/ui/permission-indicator";
import { Tooltip } from "@/design/ui/tooltip";
import { cn } from "@/design/lib/cn";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useLocaleService } from "@/i18n/useLocaleService";
import { memoryKeys, useMemoryNotice } from "@/features/memory/useMemory";
import { judgeAiMemoryStatus } from "@momo/core/features/ai/aiHubMemoryModel";
import { isSurfaceProvided, serverSaysAbsent } from "@momo/core/features/capabilities/serverSurfaces";
import { InlineBanner, Skeleton } from "@/features/common/States";
import {
  AI_TEAM_KEYS_KEYS,
  AI_TEAM_FEATURE_KEYS,
  teamKeyUsedByAgents,
  aiHubSection,
  glossaryEntry,
  teamKeyCompany,
  teamKeyFeatureUses,
  teamKeyOperatorOnlyNotice,
} from "@momo/core/features/ai/aiHubModel";
import {
  deleteProviderLink,
  fetchProviderChain,
  fetchProviderLink,
  testProviderLink,
  type ProviderChainEntry,
  type ProviderLink,
  type ProviderLinkTest,
} from "@momo/core/features/settings/api";
import { parseProviderChain } from "@momo/core/features/settings/chainModel";
import { isLegacyTeamLink, linkPill, PROBE_NOT_RUN } from "@momo/core/features/settings/aiLinkPill";
import { teamLinkAffectedAgents } from "@momo/core/features/settings/teamLinkImpact";
import {
  fetchProviderDefaultAi,
  probeModelLists,
  putProviderDefaultAi,
  teamDefaultSaveMessage,
  type TeamDefaultAiInput,
  type TeamDefaultRowId,
} from "@momo/core/features/settings/defaultAi";
import type { AiDefaultsTeamKey } from "@momo/core/features/settings/aiDefaults";
import {
  describeKeyExpiry,
  keyCreditLimitText,
  limitsCompanyOf,
} from "@momo/core/features/settings/keyLimits";
import { teamProbeDetail, teamProbeDetailAt, type TeamProbeDetail } from "@momo/core/features/settings/teamKeyForm";
import { errorMessageKey, isOperatorDenied, maskedBearer, providerSourceLabel } from "@momo/core/features/settings/model";
import {
  isLoopbackProviderRefusal,
  isLoopbackProviderUrl,
  loopbackProviderGuidance,
} from "@momo/core/features/settings/chainModel";
import { hostedListQuery } from "@/features/hostedAgents/hostedCredentialScope";
import { useOpenDm } from "@/features/directory/useOpenDm";
import { useChannels, useDirectory } from "@/features/workspace/useWorkspace";
import { useSubscriptionEntryState } from "@/features/welcome/SubscriptionAgentEntry";
import { IS_TAURI } from "@/lib/env";
import { AiDefaultsTable, type TeamDefaultsState } from "@/features/settings/AiDefaultsTable";
import { AiLinkChain } from "@/features/settings/AiLinkChain";
import { LoopbackRefusalBanner, ProbeAnswer } from "@/features/settings/AiLinkSection";
import { AiOfflineBanner, AiPill, TeamKeyLogo } from "@/features/settings/aiAccountsParts";
import { myAccountsBrowserTab } from "@/features/settings/aiMyAccountsModel";
import { formatMoment } from "@/features/settings/oauthGrant";
import { TeamAiLimitsSection } from "@/features/settings/TeamAiLimitsSection";
import { TeamKeyForm } from "@/features/settings/TeamKeyForm";
import { TeamUnlinkDialog } from "@/features/settings/TeamUnlinkDialog";
import { PersonalKeysOperatorSection } from "./PersonalKeysOperatorSection";
import { KeyConsoleLink } from "./KeyConsoleLink";
import { KeyListPane } from "./teamKeys/KeyListPane";
import { useProviderKeys } from "./teamKeys/useProviderKeys";
import { TeamAiHelperCard } from "./TeamAiHelperCard";
import { TeamAiNextStepCard } from "./TeamAiNextStepCard";
import { BlockedReason, type BlockedFrame } from "@/features/common/BlockedReason";

// =============================================================================
// 「모델과 키」 탭 (AIH-6, #3400, 플랜 §8-6 · 시안 10 H4, #6741).
//
// 카드 차례(문서 차례 그대로): ① 「무엇에 어느 AI를 쓰나」 표(기능마다 어떤 AI로, 고르지 않으면
// 무슨 일이 일어나는지 — 「팀 모두」 / 「나만」 묶음) ② 팀 AI 키(넣어 둔 키 표: AI 회사 · 키 · 쓰는 곳 · 상태)
// ③ 같은 서버의 Hermes(라우트가 넘긴 자리, ADR-0203 증보 2026-12-05) ④ 다음 걸음 · 도우미 · 한도 ·
// 「개인 API 키」(운영자 발급·회수, #3469). ④는 속을 그대로 두고 면만 구획 카드다.
//
// 「첫 인사 · 채널 요약」 줄의 「요약 쉬는 중」은 기억 탭 · 탭의 점과 같은 판정(`judgeAiMemoryStatus`)을 읽는다:
// 기억 고지(모든 사람 멤버가 읽음)라 운영자가 아닌 멤버도 같은 사실을 본다. 새 요청은 없다(라우트와 같은 캐시).
//
// 새 API는 없다. 쿼리 키와 함수는 AI(`AiLinkSection`)과 같아서 두 화면이 같은
// 캐시를 본다. 폼(`TeamKeyForm`)·끊기 확인(`TeamUnlinkDialog`)·확인 결과(`ProbeAnswer`)도 같은
// 부품이다. 운영자인지는 서버 답(`GET /v1/provider/link` 200 / 403)이 정하고, 이 화면은
// 역할 이름으로 편집 컨트롤을 열지 않는다.
//
// 비운영자는 키의 있고 없음도 보지 못한다(서버가 403이다): 연결됨/없음을 지어내지 않고
// 운영자에게 요청하는 길만 보인다. 표의 행은 저장된 연결이다. 시안의 「OpenAI · 추가 안 됨」
// 같은 가짜 행은 없다: 지금 서버에서 그 버튼은 맨 위 키를 바꾸는 일이라서다.
// =============================================================================

const OFFLINE_NOTE_ID = "ai-team-keys-offline-note";
const OFFLINE_REASON: BlockedFrame = "changeAiLink";
const COLS = "@lg:grid-cols-[minmax(0,1.3fr)_minmax(0,0.8fr)_minmax(0,1.4fr)_minmax(0,1.1fr)]";

function loopbackHint(error: unknown, url: string): string | null {
  return isLoopbackProviderUrl(url) && isLoopbackProviderRefusal(error) ? loopbackProviderGuidance() : null;
}

/** 줄의 날짜(「9월 27일」). */
function shortDate(formatMessage: ReturnType<typeof useFormatMessage>, ms: number): string {
  const date = new Date(ms);
  return formatMessage("aiHub.teamKeys.shortDate", { month: date.getMonth() + 1, day: date.getDate() });
}

interface PaneProps {
  offline: boolean;
  workspaceId: string;
  memberId: string;
  /**
   * 셋째 카드 자리: 같은 서버의 Hermes(ADR-0203 증보 2026-12-05). 보일지는 라우트(`showsCohostedHermesInAiHubTab`)와
   * 카드 자신(서버 답: 운영자가 아니면 그리지 않음)이 정한다. 이 탭은 자리만 준다.
   */
  cohosted?: ReactNode;
}

/**
 * 키를 한 목록으로 주는 서버의 운영자는 새 화면(#8099)을, 그 길을 모르는 옛 서버와 운영자가 아닌 사람은 앞의 화면을 본다. 옛 서버인지는
 * 처음 여는 읽기의 404만 말한다.
 */
export function AiTeamKeysPane(props: PaneProps) {
  const { offline, workspaceId, cohosted = null } = props;
  const handle = useProviderKeys(offline);
  const summaryResting = useSummaryResting(workspaceId);
  const browserTab = myAccountsBrowserTab(useSubscriptionEntryState(), IS_TAURI);
  if (handle.legacy || isOperatorDenied(handle.query.error)) return <OneKeyPane {...props} />;
  return (
    <KeyListPane handle={handle} offline={offline} workspaceId={workspaceId} browserTab={browserTab} summaryResting={summaryResting}>
      {(link) => (
        <>
          {cohosted}
          <PaneRest offline={offline} workspaceId={workspaceId} link={link} />
        </>
      )}
    </KeyListPane>
  );
}

/** 「요약 쉬는 중」(시안 10 H4): 기억 탭 · 탭의 점과 한 판정. 기억을 싣지 않는 서버에서는 서지 않는다. */
function useSummaryResting(workspaceId: string): boolean {
  const provided = isSurfaceProvided("teamMemory");
  const notice = useMemoryNotice(workspaceId, provided);
  return provided && !serverSaysAbsent(notice.error) && notice.data !== undefined && judgeAiMemoryStatus(notice.data).summaryPaused;
}

/** 앞의 화면: 맨 위 키 하나와 예비 키. */
function OneKeyPane({ offline, workspaceId, memberId, cohosted = null }: PaneProps) {
  const { hash } = useLocation();
  useEffect(() => {
    if (hash !== "#ai-team-keys-card-title") return;
    const heading = document.getElementById("ai-team-keys-card-title");
    // 제목이 아니라 그 카드를 올린다. 제목에 맞추면 옆의 그림과 카드 모서리가 위에서 잘린다.
    heading?.closest('[data-testid="ai-hub-pane-teamKeys"]')?.scrollIntoView({ block: "start" });
    heading?.setAttribute("tabindex", "-1");
    heading?.focus({ preventScroll: true });
  }, [hash]);
  const client = useQueryClient();
  const localeService = useLocaleService();
  const { formatMessage } = localeService;
  const keysEntry = glossaryEntry(aiHubSection("teamKeys").glossaryId);
  const summaryResting = useSummaryResting(workspaceId);
  const browserTab = myAccountsBrowserTab(useSubscriptionEntryState(), IS_TAURI);
  const linkQuery = useQuery({ queryKey: ["settings", "provider-link"], queryFn: fetchProviderLink, retry: false });
  const operator = linkQuery.isSuccess;
  const denied = linkQuery.isError && isOperatorDenied(linkQuery.error);
  const operatorAnswer: boolean | null = operator ? true : denied ? false : null;
  const link = linkQuery.data;

  const chainQuery = useQuery({
    queryKey: ["settings", "provider-link-chain"],
    queryFn: fetchProviderChain,
    retry: false,
    enabled: operator,
  });
  const chain = chainQuery.isSuccess ? parseProviderChain(chainQuery.data) : null;
  const hops: ProviderChainEntry[] = chain ? chain.entries.filter((entry) => entry.position >= 1) : [];
  const defaultAiKey = ["settings", "provider-default-ai"];
  const defaultAi = useQuery({ queryKey: defaultAiKey, queryFn: fetchProviderDefaultAi, retry: false, enabled: operator });

  const directory = useDirectory(workspaceId);
  const hosted = useQuery(hostedListQuery(workspaceId));
  const channels = useChannels(workspaceId);

  const [editing, setEditing] = useState(false);
  const [probe, setProbe] = useState<ProviderLinkTest | null>(null);
  const [justSaved, setJustSaved] = useState(false);
  const [unlinkOpen, setUnlinkOpen] = useState(false);
  const [chainOpen, setChainOpen] = useState(false);
  const [chainPending, setChainPending] = useState(false);
  const addRef = useRef<HTMLButtonElement>(null);
  // 「키 바꾸기 · 연결 끊기」는 ⋯ 메뉴 안에 있다: 폼이 닫히거나 끊기 창이 닫히면 초점은 ⋯ 단추로 돌아온다.
  const moreRef = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);

  useEffect(() => {
    if (wasEditing.current && !editing) (moreRef.current ?? addRef.current)?.focus({ preventScroll: true });
    wasEditing.current = editing;
  }, [editing]);

  const invalidate = () => client.invalidateQueries({ queryKey: ["settings", "provider-link"] });
  const check = useMutation({
    mutationFn: testProviderLink,
    onSuccess: (result) => setProbe(result),
  });
  const unlink = useMutation({
    mutationFn: deleteProviderLink,
    onSuccess: () => {
      setProbe(null);
      setUnlinkOpen(false);
      void invalidate();
      void client.invalidateQueries({ queryKey: ["settings", "provider-link-chain"] });
    },
  });
  const [teamSaveError, setTeamSaveError] = useState<TeamDefaultsState["saveError"]>(null);
  const saveTeamDefault = useMutation({
    mutationFn: (vars: { rowId: TeamDefaultRowId; input: TeamDefaultAiInput | null }) =>
      putProviderDefaultAi(vars.rowId, vars.input),
    onMutate: () => setTeamSaveError(null),
    onSuccess: (value) => {
      if (value) client.setQueryData(defaultAiKey, value);
      else void client.invalidateQueries({ queryKey: defaultAiKey });
      // 요약 줄을 고르거나 비우면 기억 고지(`summary.configured`)도 바뀐다: 「요약 쉬는 중」 칩 · 띠 · 탭의 점이 곧바로 따라가게.
      void client.invalidateQueries({ queryKey: memoryKeys.notice(workspaceId) });
    },
    onError: (error, vars) => {
      setTeamSaveError({ rowId: vars.rowId, message: teamDefaultSaveMessage(error) });
      if (isOperatorDenied(error)) void client.invalidateQueries({ queryKey: defaultAiKey });
    },
  });

  const configured = link?.configured === true;
  const hasRow = link ? configured || (link.keyConfigured && link.availability !== "mock") : false;
  const legacy = link ? isLegacyTeamLink(link) : false;
  const failed = probe !== null && !probe.ok && probe.reason !== PROBE_NOT_RUN;
  const busy = unlink.isPending || check.isPending;
  const checkLocked = offline || (busy && !check.isPending);
  const unlinkLocked = offline || (busy && !unlink.isPending);
  const pill = link ? linkPill({ link, offline, probe, checking: check.isPending }) : null;
  // 끊기 창 제목도 표와 같은 이름(회사)으로 부른다. 모르는 주소는 주소 이름 그대로.
  const rowName = link ? teamKeyCompany(formatMessage, link.baseUrl).name : "";

  // 기본 AI 표가 읽는 팀 키 사실: AI과 같은 판정.
  const defaultsTeamKey: AiDefaultsTeamKey = linkQuery.isPending
    ? { status: "loading" }
    : linkQuery.isError
      ? denied
        ? { status: "hidden" }
        : { status: "error" }
      : !link
        ? { status: "loading" }
        : hasRow
          ? {
              status: "present",
              name: link.endpointLabel,
              failed,
              modelCount: teamProbeDetail(probe)?.modelCount ?? null,
            }
          : link.availability === "mock"
            ? { status: "mock" }
            : { status: "absent" };
  const teamDefaults: TeamDefaultsState = {
    status: !operator
      ? denied
        ? "hidden"
        : "loading"
      : defaultAi.isPending
        ? "loading"
        : defaultAi.isError
          ? isOperatorDenied(defaultAi.error)
            ? "hidden"
            : "error"
          : defaultAi.data
            ? "ready"
            : "error",
    value: defaultAi.data ?? null,
    links: probeModelLists(probe),
    pending: saveTeamDefault.isPending ? saveTeamDefault.variables : null,
    saveError: teamSaveError,
    offline,
    onChoose: (rowId, input) => saveTeamDefault.mutate({ rowId, input }),
  };

  // 쓰는 곳: 팀 줄이 가리키는 위치에서 계산한다(고르지 않으면 맨 위 키).
  const positions = defaultAi.data
    ? {
        teamAgent: defaultAi.data.teamAgent?.linkPosition ?? null,
        summary: defaultAi.data.summary?.linkPosition ?? null,
      }
    : null;
  const defaultsKnown = defaultAi.isSuccess && positions !== null;
  const agents = teamLinkAffectedAgents({
    roster: directory.data,
    hostedAgentIds: hosted.isSuccess ? hosted.data.map((row) => row.agentMemberId) : null,
    channels: (channels.data ?? []).map((channel) => ({ id: channel.id, name: channel.name ?? "" })),
  });

  function onSaved() {
    setEditing(false);
    setProbe(null);
    setJustSaved(true);
    void invalidate();
    void client.invalidateQueries({ queryKey: ["settings", "provider-link-chain"] });
    check.mutate();
  }

  const showAdd = operator && link !== undefined && !hasRow && !editing;
  const nowMs = Date.now();

  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="ai-team-keys">
      {offline && <AiOfflineBanner />}

      {/* ① 무엇에 어느 AI를 쓰나 — 이 탭의 첫 카드(시안 10 H4). */}
      <Card
        role="group"
        aria-labelledby="ai-team-defaults-title"
        className="flex min-w-0 flex-col gap-admin-card-gap p-card"
        data-testid="ai-defaults"
      >
        <CardHead
          icon={<SlidersHorizontal aria-hidden="true" />}
          title={formatMessage("aiHub.modelsKeys.tableTitle")}
          titleId="ai-team-defaults-title"
        />
        <AiDefaultsTable
          variant="hub"
          teamKey={defaultsTeamKey}
          operator={operatorAnswer}
          browserTab={browserTab}
          team={teamDefaults}
          summaryResting={summaryResting}
        />
      </Card>

      {/* ② 팀 AI 키 — 카드 제목은 용어집 낱말 그대로(ADR-0198 증보 3). */}
      <Card
        role="group"
        aria-labelledby="ai-team-keys-card-title"
        className="flex min-w-0 scroll-mt-4 flex-col gap-admin-card-gap p-card"
        data-testid="ai-hub-pane-teamKeys"
      >
        <CardHead
          icon={<KeyRound aria-hidden="true" />}
          title={formatMessage(keysEntry.termKey)}
          titleId="ai-team-keys-card-title"
          trailing={
            showAdd ? (
              <Button
                ref={addRef}
                type="button"
                size="sm"
                className="tap-target"
                onClick={() => setEditing(true)}
                data-testid="ai-team-add"
              >
                <Plus aria-hidden="true" />
                {formatMessage(AI_TEAM_KEYS_KEYS.addKey)}
              </Button>
            ) : (
              <PermissionIndicator scope="operator" canChange={operatorAnswer} testId="ai-team-keys-permission" />
            )
          }
        />
        <p className="max-w-2xl break-keep text-label text-ink-muted">{formatMessage(keysEntry.meaningKey)}</p>
        {linkQuery.isPending ? (
          <Skeleton ready={false} rows={3} className="py-3" />
        ) : denied ? (
          <NonOperatorNotice workspaceId={workspaceId} memberId={memberId} />
        ) : linkQuery.isError ? (
          <InlineBanner
            message={formatMessage(errorMessageKey(linkQuery.error))}
            actionLabel={formatMessage("aiHub.teamKeys.retry")}
            onAction={() => void linkQuery.refetch()}
            testId="ai-team-keys-error"
          />
        ) : link ? (
          <div className="flex min-w-0 flex-col" data-testid="ai-team-keys-table">
            <div
              className={cn("hidden gap-3 border-b border-line px-2 py-2 text-meta text-ink-muted", hasRow && "@lg:grid", COLS)}
              aria-hidden="true"
            >
              <span>{formatMessage(AI_TEAM_KEYS_KEYS.columns.company)}</span>
              <span>{formatMessage(AI_TEAM_KEYS_KEYS.columns.key)}</span>
              <span>{formatMessage(AI_TEAM_KEYS_KEYS.columns.usedBy)}</span>
              <span>{formatMessage(AI_TEAM_KEYS_KEYS.columns.status)}</span>
            </div>
            <ul className="flex min-w-0 flex-col" aria-label={formatMessage(AI_TEAM_KEYS_KEYS.keysHeading)}>
              {hasRow ? (
                <KeyRow
                  testId="ai-link-row"
                  baseUrl={link.baseUrl}
                  company={teamKeyCompany(formatMessage, link.baseUrl)}
                  keyText={
                    legacy
                      ? formatMessage("aiHub.teamKeys.legacyKey")
                      : configured
                        ? maskedBearer(link.bearerLast4)
                        : providerSourceLabel(link.source)
                  }
                  keyMono={configured && !legacy}
                  savedText={
                    configured && link.updatedAtMs
                      ? formatMessage("aiHub.teamKeys.savedAt", { date: shortDate(formatMessage, link.updatedAtMs) })
                      : null
                  }
                  uses={usesFor(formatMessage, 0, positions, defaultsKnown, agents, directory.isPending || hosted.isPending)}
                  limits={
                    legacy ? null : (
                      <KeyLimitsLine
                        testId="ai-link-limits"
                        baseUrl={link.baseUrl}
                        detail={!offline ? teamProbeDetailAt(probe, 0) : null}
                        nowMs={nowMs}
                      />
                    )
                  }
                  status={
                    <>
                      {pill && <AiPill tone={pill.tone}>{pill.text}</AiPill>}
                      {/* 아직 확인하지 않은 것은 아래 「연결 확인」 단추가 말한다. */}
                      {probe && !offline && probe.reason !== PROBE_NOT_RUN && (
                        <span className="text-timestamp text-ink-muted" data-testid="ai-team-keys-checked">
                          {formatMessage("aiHub.teamKeys.checkedAt", {
                            time: formatMoment(probe.checkedAtMs, localeService.context.formatLocale),
                          })}
                        </span>
                      )}
                    </>
                  }
                  actions={
                    editing ? null : (
                      <>
                        {/* 키 줄 밖에 서는 단추는 「연결 확인」 하나다. 바꾸기 · 끊기는 ⋯ 메뉴 안(시안 10 H4). */}
                        {!legacy && (
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            aria-disabled={checkLocked || undefined}
                            aria-busy={check.isPending || undefined}
                            aria-describedby={offline ? OFFLINE_NOTE_ID : undefined}
                            className={cn("tap-target", checkLocked && "opacity-50")}
                            onClick={() => {
                              if (checkLocked || check.isPending) return;
                              setJustSaved(false);
                              check.mutate();
                            }}
                            data-testid="ai-link-check"
                          >
                            {check.isPending
                              ? formatMessage("aiHub.teamKeys.checking")
                              : probe && probe.reason !== PROBE_NOT_RUN
                                ? formatMessage("aiHub.teamKeys.recheck")
                                : formatMessage("aiHub.teamKeys.checkConnection")}
                          </Button>
                        )}
                        {(!legacy || configured) && (
                          <DropdownMenu>
                            <Tooltip label={formatMessage("aiHub.modelsKeys.keyMore")} side="bottom">
                              <DropdownMenuTrigger asChild>
                                <IconButton
                                  ref={moreRef}
                                  size="sm"
                                  variant="ghost"
                                  label={formatMessage("aiHub.modelsKeys.keyMore")}
                                  tooltip={false}
                                  className="tap-target rounded-md"
                                  data-testid="ai-link-row-more"
                                >
                                  <MoreHorizontal className="size-4" aria-hidden="true" />
                                </IconButton>
                              </DropdownMenuTrigger>
                            </Tooltip>
                            <DropdownMenuContent align="end" data-testid="ai-link-row-menu">
                              {!legacy && (
                                <DropdownMenuItem
                                  disabled={offline}
                                  aria-describedby={offline ? OFFLINE_NOTE_ID : undefined}
                                  onSelect={() => {
                                    if (!offline) setEditing(true);
                                  }}
                                  data-testid="ai-link-edit"
                                >
                                  {configured ? formatMessage("aiHub.teamKeys.changeKey") : formatMessage(AI_TEAM_KEYS_KEYS.addKey)}
                                </DropdownMenuItem>
                              )}
                              {configured && (
                                <DropdownMenuItem
                                  tone="danger"
                                  disabled={unlinkLocked}
                                  aria-describedby={offline ? OFFLINE_NOTE_ID : undefined}
                                  onSelect={() => {
                                    if (unlinkLocked) return;
                                    unlink.reset();
                                    setUnlinkOpen(true);
                                  }}
                                  data-testid="ai-link-unlink"
                                >
                                  {formatMessage("aiHub.teamKeys.disconnect")}
                                </DropdownMenuItem>
                              )}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        )}
                      </>
                    )
                  }
                />
              ) : (
                <li className="flex flex-col gap-1 px-2 py-3 text-body text-ink" data-testid="ai-link-empty">
                  <span>{formatMessage(hops.length > 0 ? AI_TEAM_KEYS_KEYS.emptyTopLine : AI_TEAM_KEYS_KEYS.emptyLine)}</span>
                  <span className="text-meta text-ink-muted">
                    {link.availability === "mock" ? formatMessage(AI_TEAM_KEYS_KEYS.mockLine) : formatMessage(AI_TEAM_KEYS_KEYS.noAnswerLine)}
                  </span>
                </li>
              )}
              {hops.map((hop) => (
                <KeyRow
                  key={hop.position}
                  testId="ai-team-hop-row"
                  baseUrl={hop.baseUrl}
                  company={teamKeyCompany(formatMessage, hop.baseUrl)}
                  keyText={hop.bearerConfigured ? maskedBearer(hop.bearerLast4) : formatMessage(AI_TEAM_KEYS_KEYS.keyNone)}
                  keyMono={hop.bearerConfigured}
                  savedText={
                    hop.updatedAtMs
                      ? formatMessage("aiHub.teamKeys.savedAt", { date: shortDate(formatMessage, hop.updatedAtMs) })
                      : null
                  }
                  order={formatMessage(AI_TEAM_KEYS_KEYS.fallbackBadge)}
                  uses={usesFor(formatMessage, hop.position, positions, defaultsKnown, agents, directory.isPending || hosted.isPending)}
                  status={
                    <AiPill tone={hop.enabled ? "ok" : "mute"}>
                      {formatMessage(hop.enabled ? "aiHub.teamKeys.hopOn" : "aiHub.teamKeys.hopOff")}
                    </AiPill>
                  }
                  limits={
                    hop.bearerConfigured ? (
                      <KeyLimitsLine
                        testId="ai-team-hop-limits"
                        baseUrl={hop.baseUrl}
                        detail={!offline ? teamProbeDetailAt(probe, hop.position) : null}
                        nowMs={nowMs}
                      />
                    ) : null
                  }
                  actions={null}
                />
              ))}
            </ul>

            {editing && (
              <section
                className="mt-3 flex min-w-0 flex-col gap-3 rounded-lg border border-line bg-surface p-4"
                aria-labelledby="ai-team-keys-form-title"
                data-testid="ai-team-keys-form"
              >
                <h4 id="ai-team-keys-form-title" className="text-body font-bold text-ink">
                  {configured ? formatMessage("aiHub.teamKeys.changeKey") : formatMessage("aiHub.teamKeys.addTeamKey")}
                </h4>
                <TeamKeyForm
                  link={link}
                  offline={offline}
                  offlineNoteId={OFFLINE_NOTE_ID}
                  currentFailed={failed}
                  onCancel={() => setEditing(false)}
                  onSaved={onSaved}
                  surface="settings"
                  saveErrorHint={loopbackHint}
                  testIdPrefix="ai-link"
                />
              </section>
            )}

            {offline && (
              <p id={OFFLINE_NOTE_ID} className="break-keep pt-2 text-meta text-ink-muted" data-testid="ai-link-offline">
                <BlockedReason frame={OFFLINE_REASON} />
              </p>
            )}
            {!editing && !offline && check.isError &&
              (loopbackHint(check.error, link.baseUrl) ? (
                <LoopbackRefusalBanner error={check.error} url={link.baseUrl} />
              ) : (
                <p className="pt-2 text-meta text-danger" role="alert">
                  {formatMessage(errorMessageKey(check.error))}
                </p>
              ))}
            {!editing && !offline && probe && !check.isPending && (
              <div className="mt-3 flex min-w-0 flex-col gap-2">
                <ProbeAnswer probe={probe} link={link} chainPending={chainPending} justSaved={justSaved} numbersElsewhere />
              </div>
            )}

            <div className="flex min-w-0 flex-col gap-3 pt-3">
              <button
                type="button"
                aria-expanded={chainOpen}
                aria-controls="ai-team-keys-chain"
                onClick={() => setChainOpen((open) => !open)}
                className="tap-target press inline-flex w-max items-center gap-2 rounded-md px-2 py-1 text-meta font-semibold text-ink-muted hover:bg-surface-hover focus-visible:focus-ring"
                data-testid="ai-team-chain-toggle"
              >
                <ChevronRight className={cn("size-4 shrink-0 transition-transform", chainOpen && "rotate-90")} aria-hidden="true" />
                {formatMessage(AI_TEAM_KEYS_KEYS.chainToggle)}
              </button>
              {chainOpen && (
                <div id="ai-team-keys-chain" className="min-w-0">
                  <AiLinkChain
                    offline={offline}
                    onSaved={() => {
                      setProbe(null);
                      void client.invalidateQueries({ queryKey: ["settings", "provider-link-chain"] });
                    }}
                    onPendingChange={setChainPending}
                  />
                </div>
              )}
            </div>

            {configured && (
              <TeamUnlinkDialog
                open={unlinkOpen}
                onOpenChange={(open) => {
                  if (!open && unlink.isPending) return;
                  setUnlinkOpen(open);
                }}
                opener={moreRef}
                workspaceId={workspaceId}
                rowName={rowName}
                legacy={legacy}
                busy={unlink.isPending}
                offline={offline}
                error={unlink.isError ? formatMessage(errorMessageKey(unlink.error)) : null}
                onConfirm={() => {
                  if (unlink.isPending || offline) return;
                  unlink.mutate();
                }}
              />
            )}
          </div>
        ) : null}
      </Card>

      {/* ③ 같은 서버의 Hermes — 라우트가 이 탭에 넘긴 자리. */}
      {cohosted}

      <PaneRest offline={offline} workspaceId={workspaceId} link={!denied && !linkQuery.isError && !linkQuery.isPending ? link : undefined} />
    </div>
  );
}

/** ④ 나머지: 속은 그대로, 면만 구획 카드. 두 화면이 함께 쓴다. */
function PaneRest({ offline, workspaceId, link }: { offline: boolean; workspaceId: string; link: ProviderLink | undefined }) {
  const navigate = useNavigate();
  const formatMessage = useFormatMessage();
  return (
    <>
      <TeamAiNextStepCard workspaceId={workspaceId} offline={offline} />
      <TeamAiHelperCard workspaceId={workspaceId} />
      <TeamAiLimitsSection workspaceId={workspaceId} offline={offline} />

      {link && (
        <PersonalKeysOperatorSection workspaceId={workspaceId} offline={offline} link={link} />
      )}

      {/* ADR-0228 D5: 금고(L5)는 설정 › 보안에 두고 AI 화면에서 잇는다. */}
      <Card className="flex min-w-0 flex-wrap items-center justify-between gap-2 p-card">
        <span className="break-keep text-body font-semibold text-ink">
          {formatMessage("settings.navD.sectionSecurity")}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="tap-target"
          onClick={() => navigate("/settings?section=security")}
          data-testid="ai-team-keys-open-security-vault"
        >
          {formatMessage("settings.security.openFromAiHub")}
          <ArrowUpRight aria-hidden="true" />
        </Button>
      </Card>
    </>
  );
}

/** 이 키가 쓰이는 곳: 기능 이름과 대답하는 팀 에이전트. 읽지 못한 것은 아는 척하지 않는다. */
function usesFor(
  formatMessage: ReturnType<typeof useFormatMessage>,
  position: number,
  positions: { teamAgent: number | null; summary: number | null } | null,
  known: boolean,
  agents: ReturnType<typeof teamLinkAffectedAgents>,
  loading: boolean
): { features: string[] | null; agents: string | null } {
  if (!known) return { features: null, agents: null };
  const featureKeys = teamKeyFeatureUses(position, positions);
  const answersAsTeamAgent = featureKeys.includes(AI_TEAM_FEATURE_KEYS.teamAgent);
  const features = featureKeys.map((key) => formatMessage(key));
  const usedBy = agents === null ? null : teamKeyUsedByAgents(agents.map((agent) => agent.name));
  return {
    features,
    agents: !answersAsTeamAgent
      ? null
      : loading
        ? ""
        : agents === null
          ? formatMessage(AI_TEAM_KEYS_KEYS.agentsUnknown)
          : usedBy
            ? formatMessage(usedBy.key, usedBy.values as never)
            : "",
  };
}

function KeyRow({
  testId,
  baseUrl,
  company,
  keyText,
  keyMono,
  savedText,
  order = null,
  uses,
  status,
  actions,
  limits = null,
}: {
  testId: string;
  /** 회사 표식을 고르는 저장된 주소(#8030). */
  baseUrl: string;
  company: { name: string; models: string | null };
  keyText: string;
  keyMono: boolean;
  savedText: string | null;
  /** 맨 위 키가 아닐 때의 차례(「예비」). 맨 위 키는 자리가 말한다. */
  order?: string | null;
  uses: { features: string[] | null; agents: string | null };
  status: React.ReactNode;
  actions: React.ReactNode;
  /** 키 줄 아래의 콘솔 링크 한 줄(#4110). */
  limits?: React.ReactNode;
}) {
  const formatMessage = useFormatMessage();
  return (
    <li className="flex min-w-0 flex-col gap-2 border-b border-line px-2 py-3" data-testid={testId}>
      <div className={cn("grid min-w-0 grid-cols-1 gap-2 @lg:items-start @lg:gap-3", COLS)}>
        <div className="flex min-w-0 items-start gap-2" data-testid={`${testId}-company`}>
          <TeamKeyLogo baseUrl={baseUrl} />
          <span className="flex min-w-0 flex-col">
            <span className="break-keep text-body font-semibold text-ink [overflow-wrap:anywhere]">{company.name}</span>
            {(company.models || order) && (
              <span className="text-meta text-ink-muted">{[order, company.models].filter(Boolean).join(" · ")}</span>
            )}
          </span>
        </div>
        <div className="flex min-w-0 flex-col">
          <span className={cn("text-body text-ink", keyMono && "font-mono")} data-numeric={keyMono || undefined}>
            {keyText}
          </span>
          {savedText && <span className="text-timestamp text-ink-muted">{savedText}</span>}
        </div>
        <div className="flex min-w-0 flex-col gap-1 text-meta" data-testid={`${testId}-uses`}>
          {uses.features === null ? (
            <span className="text-ink-muted">{formatMessage(AI_TEAM_KEYS_KEYS.usedByUnknown)}</span>
          ) : uses.features.length === 0 ? (
            <span className="text-ink-muted">{formatMessage(AI_TEAM_KEYS_KEYS.usedByNobody)}</span>
          ) : (
            <span className="break-keep text-ink">{uses.features.join(" · ")}</span>
          )}
          {uses.agents && <span className="break-keep text-ink-muted">{uses.agents}</span>}
        </div>
        <div className="flex min-w-0 flex-col items-start gap-1">{status}</div>
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      {limits}
    </li>
  );
}

/** 키 줄 아래의 한도 자리: 콘솔 링크 곁에 남은 크레딧 · 한도 주기 · 만료일을 짧게 붙인다(#8108). 값이 없으면 아무것도 세우지 않는다. */
function KeyLimitsLine({
  testId,
  baseUrl,
  detail,
  nowMs,
}: {
  testId: string;
  baseUrl: string;
  detail: TeamProbeDetail | null;
  nowMs: number;
}) {
  const localeService = useLocaleService();
  const company = limitsCompanyOf(baseUrl);
  const limitText = keyCreditLimitText(detail, localeService);
  const expiry = describeKeyExpiry(detail?.creditExpiresAtMs, nowMs, localeService);
  if (company === null && limitText === null && expiry === null) return null;
  if (limitText === null && expiry === null) {
    return <KeyConsoleLink testId={testId} baseUrl={baseUrl} />;
  }
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid={`${testId}-row`}>
      {company !== null && <KeyConsoleLink testId={testId} baseUrl={baseUrl} />}
      {limitText !== null && (
        <span className="text-meta text-ink-muted" data-testid={`${testId}-reset`}>
          {limitText}
        </span>
      )}
      {expiry !== null &&
        (expiry.tone === "mute" ? (
          <span className="text-meta text-ink-muted" data-testid={`${testId}-expiry`}>
            {expiry.text}
          </span>
        ) : (
          <span data-testid={`${testId}-expiry`}>
            <AiPill tone={expiry.tone}>{expiry.text}</AiPill>
          </span>
        ))}
    </div>
  );
}

/** 비운영자: 서버가 키를 보여 주지 않는다(403). 있다 없다를 지어내지 않고 요청 길만 둔다. */
function NonOperatorNotice({ workspaceId, memberId }: { workspaceId: string; memberId: string }) {
  const formatMessage = useFormatMessage();
  const directory = useDirectory(workspaceId);
  const { openDm, pendingMemberId, error } = useOpenDm();
  const operators = (directory.data ?? []).filter(
    (member) => member.kind === "human" && member.status === "active" && member.id !== memberId && member.role === "owner"
  );
  const first = operators[0];
  const notice = teamKeyOperatorOnlyNotice(operators.length === 1 ? first.displayName : null);
  return (
    <div className="flex min-w-0 flex-col gap-3" role="status" data-testid="operator-notice">
      <p className="break-keep text-body text-ink" data-testid="ai-team-keys-readonly">
        {formatMessage(notice.key, notice.values as never)}
      </p>
      <div className="flex min-w-0 flex-col gap-2">
        <span className="text-meta font-semibold text-ink-muted">{formatMessage(AI_TEAM_KEYS_KEYS.requestHeading)}</span>
        {operators.length === 0 ? (
          <span className="break-keep text-meta text-ink-muted">{formatMessage(AI_TEAM_KEYS_KEYS.requestNoOperator)}</span>
        ) : (
          <div className="flex flex-wrap gap-2">
            {operators.slice(0, 3).map((member) => (
              <Button
                key={member.id}
                type="button"
                variant="secondary"
                size="sm"
                className="tap-target"
                aria-busy={pendingMemberId === member.id || undefined}
                onClick={() => void openDm(member)}
                data-testid="ai-team-keys-request"
              >
                {formatMessage("aiHub.teamKeys.requestDm", { name: member.displayName })}
              </Button>
            ))}
          </div>
        )}
        {error && (
          <span className="text-meta text-danger" role="alert">
            {error.message}
          </span>
        )}
        <span className="break-keep text-meta text-ink-muted">{formatMessage(AI_TEAM_KEYS_KEYS.requestHint)}</span>
      </div>
    </div>
  );
}

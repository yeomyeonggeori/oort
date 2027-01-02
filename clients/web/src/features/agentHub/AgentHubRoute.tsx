import { AgentUsageLine, HiddenAgentUsage } from "@/features/settings/AgentUsage";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { AI_AGENTS_PANE_KEYS, AI_HUB_NAV_KEYS } from "@momo/core/features/ai/aiHubModel";
import { Activity, Bot, Clock, Layers, Loader2 } from "lucide-react";
import { useSession } from "@/app/session";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { AgentIdentityCard, type TeamProfileChangeNoticeView } from "./AgentIdentityCard";
import { SidebarDrawerToggle } from "@/app/SidebarDrawerToggle";
import { TryOnHeadSlot } from "@/features/settings/appearance/TryOnHeadSlot";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFacts,
  DialogFooter,
  DialogHeader,
} from "@/design/ui/dialog";
import { StatusChip as UiStatusChip } from "@/design/ui/status-chip";
import { EmptyInvite, InlineBanner, Skeleton } from "@/features/common/States";
import { LoadFailureBox } from "@/features/common/LoadFailureBox";
import { loadCauseOf } from "@/features/common/loadFailure";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import { useOffline } from "@/features/common/useOffline";
import {
  useAgentWorkingSignals,
  useTickingNow,
} from "@/features/agents/agentWorkingSignal";
import { AgentTurnBadge } from "@/features/agents/AgentTurnBadge";
import { AgentLivenessBar, AgentLivenessLabel } from "@/features/agents/AgentLivenessLabel";
import { turnHubSentence, turnWord } from "@/features/agents/turnCopy";
import { openWorkPanel } from "@/features/agents/workLogStore";
import type { AgentWorkingSignal } from "@momo/core/features/agents/workingSignal";
import {
  memberFor,
  useDirectory,
  type Directory,
} from "@/features/workspace/useWorkspace";
import {
  useAgentEditingCapability,
  useAllowedAgentModels,
  useRoutingCapability,
} from "@/features/routing/capability";
import { RoutingFields } from "@/features/routing/RoutingFields";
import { useModelFollow } from "@/features/routing/useModelFollow";
import {
  INHERIT_DRAFT,
  agentEffortInheritLabel,
  agentModelInheritLabel,
  draftEquals,
  draftFromProfile,
  effectiveModel,
  effortsForModel,
  knownAgentModels,
  modelOptions,
  type RoutingDraft,
} from "@momo/core/features/routing/routingModel";
import {
  readAgentProfile,
  useAgentProfile,
} from "@/features/routing/useAgentProfile";
import {
  fetchAgentRunDetail,
  fetchAgentRunSummaries,
  isPersonalAgentAdminPausedError,
  putAgentPause,
  uuidEq,
  type AgentProfile,
  type AgentRun,
  type AgentRunSummary,
  type RosterMember,
} from "@momo/core/lib/api";
import { agentAiHeading, outsideModelLine } from "@momo/core/features/agents/agentModelLine";
import { agentOwnerBadge } from "@momo/core/features/agents/agentOwner";
import { dmListedAgent } from "@momo/core/features/agents/dmAdmission";
import { isDefaultIdentity } from "@momo/core/features/workspace/avatar";
import {
  agentMembers,
  canManageAgentConnection,
  canEditAgentIdentity,
  canReadAgentPrivateSettings,
  effectiveEffortLabel,
  effectiveModelLabel,
  lifecycleLabel,
  mergeRunPages,
  normalizedId,
  personalAgentResumeLock,
  personalAgentResumeLockReasonKey,
  runStatusLabel,
  signalsForAgent,
  type AgentHubSection,
  type AgentViewer,
} from "@momo/core/features/agents/hubModel";
import { agentOwnerNotificationsScopeKey, canReadTeamProfileChangedNotice, createAgentOwnerNotificationsReader, isTeamProfileNoticeCandidate, selectTeamProfileChangedNotification, type AgentOwnerNotificationsReader } from "@momo/core/features/agents/ownerNotifications";
import { isAgentTeamMemoryGrantsAbsent } from "@momo/core/features/memory/agentGrantsModel";
import { useAgentTeamMemoryGrant } from "@/features/memory/useMemory";
import { useOpenDm } from "@/features/directory/useOpenDm";
import { AgentChannelsSection } from "./AgentChannelsSection";
import { AgentProviderPinSection } from "./AgentProviderPinSection";
import { EnabledToolsSection } from "./EnabledToolsSection";
import { RunReportSection } from "./RunReportSection";
import { StatusChip } from "./StatusChip";
import { networkErrorMessage } from "@momo/core/lib/http";
import { askedBy, useHiddenText } from "@/features/moderation/useHiddenText";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useAgentToolCatalog } from "./useAgentToolCatalog";
import { toolsProfilePut } from "./enabledToolsModel";
import { canCreateAgentNow } from "./createModel";
import { agentBrainLabel, rosterStatusView } from "@/features/aiHub/aiAgentsModel";
import { CreateAgentFlow } from "@/features/aiHub/CreateAgentFlow";
import { GrokBotInvite } from "@/features/hostedAgents/GrokBotInvite";
import { HostedAgentWizard } from "@/features/hostedAgents/HostedAgentWizard";
import { HostedConnectionSection } from "@/features/hostedAgents/HostedConnectionSection";
import { HOSTED_LIST_REFRESH_MS, hostedListQuery } from "@/features/hostedAgents/hostedCredentialScope";
import { hasFullHostedAccess } from "@momo/core/features/hostedAgents/model";
import { canViewTeamQuickAdd } from "@momo/core/features/hostedAgents/quickAdd";
import { hostedConnectionForAgent } from "@momo/core/features/hostedAgents/seatRequest";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import type { HostedWizardLaunch } from "@/features/hostedAgents/hostedWizardLaunch";
import {
  isSurfaceProvided,
  type SurfaceId,
} from "@momo/core/features/capabilities/serverSurfaces";
import { BlockedReason, useBlockedReason } from "@/features/common/BlockedReason";

/**
 * 허브의 탭 셋과 각 탭이 서 있는 서버 표면 (goal B12).
 *
 * 프로필은 표면을 적지 않는다: 그 탭의 읽기/쓰기는 이 서버에 있고, 편집 가능
 * 여부는 이미 자기 프로브가 판정한다(features/routing/capability.ts ④).
 * 이력은 이 서버에 경로가 없으면 열자마자 오류라서 표면으로 접는다. (예전 메모리 탭은
 * #3170에서 없어졌다: 팀 기억은 `/memory` 브라우저가 맡는다.)
 */
const SECTIONS: {
  id: AgentHubSection;
  label: string;
  surface?: SurfaceId;
  /** 소유자·관리자에게만 서는 탭인가. */
  operatorOnly?: boolean;
}[] = [
  { id: "profile", label: "프로필" },
  { id: "history", label: "이력", surface: "agentRunHistory" },
  // 연결 탭은 호스티드 연결의 **수명**이 사는 자리다: 해제와 정리 확인
  // (HAP-UX2 / #1362). 그 세 경로는 전부 human owner/admin 을 요구하므로 그 밖의
  // 멤버에게 세우면 열자마자 403 이고, 그것은 "미제공"이 아니라 "고장"으로 읽힌다.
  //
  // 호스티드 연결이 없는 에이전트에게도 탭이 서는 것은 의도다. 로스터를 넘길
  // 때마다 탭이 생겼다 사라지면 그 자리가 무엇인지 배울 수 없고, 열었을 때의 빈
  // 상태가 "이 에이전트는 이 워크스페이스가 직접 실행한다"는 답을 준다.
  {
    id: "connection",
    label: "연결",
    surface: "hostedAgentPairing",
    operatorOnly: true,
  },
];

/** 이 서버에서 실제로 답이 오는 탭만. */
const VISIBLE_SECTIONS = SECTIONS.filter(
  (item) => item.surface === undefined || isSurfaceProvided(item.surface)
);

/**
 * 이 서버가 호스티드 연결 라우트를 싣고 있는가 (goal B12 의 이중 방어 (a)).
 *
 * 없는 서버에 붙었을 때 진입점을 세우면 사람은 다이얼로그를 열어 목록 404 를
 * 마주하고, 그것은 "미제공"이 아니라 "고장"으로 읽힌다. 표가 틀린 경우는
 * 마법사 안에서 `serverSaysAbsent` 로 접힌다.
 */
const hostedPairingProvided = isSurfaceProvided("hostedAgentPairing");

const DATE_TIME = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "medium",
  timeStyle: "short",
});

function profileKey(workspaceId: string, agentMemberId: string) {
  return [
    "agent-profile",
    normalizedId(workspaceId),
    normalizedId(agentMemberId),
  ] as const;
}

function AgentHubLoading({
  message,
  rows,
  className,
}: {
  message: string;
  rows: number;
  className?: string;
}) {
  return (
    <div role="status">
      <span className="sr-only">{message}</span>
      <Skeleton ready={false} rows={rows} className={className} />
    </div>
  );
}

function AgentListRow({
  agent,
  profile,
  profilePending,
  profileFailed,
  selected,
  signals,
  live,
  onSelect,
  viewerId,
  owner,
}: {
  agent: RosterMember;
  profile: AgentProfile | null;
  profilePending: boolean;
  profileFailed: boolean;
  selected: boolean;
  signals: ReturnType<typeof signalsForAgent>;
  live: boolean;
  onSelect: () => void;
  viewerId: string;
  /** 주인의 이름. 팀이 함께 쓰는 에이전트에는 없다(#8092). */
  owner: string | null;
}) {
  const formatMessage = useFormatMessage();
  const current = signals[0];
  // 「AI」 표와 같은 우선순위: 문의 중·맥 꺼짐 같은 서버 사유가 있으면 「활성」보다 앞선다.
  const server = rosterStatusView(formatMessage, agent, viewerId);
  // 「활성」은 사전 키로 푼 낱말과 견준다(화면 언어가 바뀌어도 같은 판정, #6831).
  const serverSpecific = server !== null && server.label !== formatMessage(AI_AGENTS_PANE_KEYS.active);
  const lifecycle = serverSpecific
    ? server.label
    : lifecycleLabel(agent, profile, profilePending, profileFailed, formatMessage);
  // 뜻이 있는 색에만 그릇이 선다. 보통 상태는 글자다(#8108).
  const lifecycleTone =
    serverSpecific && server.tone !== "mute"
      ? server.tone
      : lifecycle === formatMessage("directory.agentLifecycle.active")
        ? "ok"
        : null;
  return (
    <li className="border-b border-line">
      <button
        type="button"
        onClick={onSelect}
        aria-current={selected ? "page" : undefined}
        className={cn(
          "flex w-full items-start gap-3 px-4 py-3 text-left focus-visible:focus-ring",
          "row-wash",
          selected && "row-wash-selected"
        )}
        data-testid="agent-hub-agent-row"
        data-agent-id={normalizedId(agent.id)}
      >
        <MemberAvatar member={agent} size="md" />
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-body font-medium text-ink">
              {agent.displayName}
            </span>
            {lifecycleTone === null ? (
              <span className="shrink-0 whitespace-nowrap text-timestamp text-ink-muted">{lifecycle}</span>
            ) : (
              <StatusChip tone={lifecycleTone}>{lifecycle}</StatusChip>
            )}
          </span>
          <span className="truncate text-meta text-ink-muted" data-testid="agent-hub-row-line">
            @{agent.handle}
            {owner !== null && ` · ${owner}`}
          </span>
          {/* 「활성」은 증명이 한 번 성공했다는 뜻이다. 지금 응답하는지는 이 라벨이 따로
              말한다(ADR-0200 D4): 목록에서 두 낱말이 한 행에 나란히 서야 혼동되지 않는다. */}
          <AgentLivenessLabel agentId={agent.id} />
          <AgentUsageLine agentId={agent.id} compact />
          {current && (
            <span className="flex items-center gap-1">
              <AgentTurnBadge
                state={current.state}
                text={turnWord(current.state, current.server, formatMessage)}
                label={turnHubSentence(agent.displayName, current.state, current.server, formatMessage)}
                live={live}
                testId="agent-hub-current-work"
              />
              {signals.length > 1 && (
                <span className="text-timestamp text-ink-muted" data-numeric>
                  {signals.length}개 채널
                </span>
              )}
            </span>
          )}
        </span>
      </button>
    </li>
  );
}

export function AgentHubRoute() {
  const formatMessage = useFormatMessage();
  const { workspaceId, connStatus, session } = useSession();
  const offline = useOffline();
  const railLive = connStatus === "connected";
  const directoryQuery = useDirectory(workspaceId);
  const viewer = useMemo(
    () => ({ id: session.member.id, kind: session.member.kind, role: memberFor(directoryQuery.directory, session.member.id)?.role }),
    [directoryQuery.directory, session.member.id, session.member.kind]
  );
  const agents = useMemo(
    () => agentMembers(directoryQuery.directory.members),
    [directoryQuery.directory.members]
  );
  const profiles = useQueries({
    queries: agents.map((agent) => ({
      queryKey: profileKey(workspaceId, agent.id),
      queryFn: () => readAgentProfile(workspaceId, agent.id),
      enabled: canReadAgentPrivateSettings(viewer, agent),
      staleTime: 30_000,
      retry: false,
    })),
  });
  const profileByAgent = useMemo(
    () =>
      new Map(
        agents.map((agent, index) => [
          normalizedId(agent.id),
          canReadAgentPrivateSettings(viewer, agent)
            ? {
                data: profiles[index]?.data ?? null,
                pending: profiles[index]?.isPending ?? true,
                failed: profiles[index]?.isError ?? false,
              }
            : { data: null, pending: false, failed: false },
        ])
      ),
    [agents, profiles, viewer]
  );
  // `/agents?agent=<id>` 로 오면 그 에이전트를 먼저 연다(「AI」 표의 이름 링크).
  const [searchParams, setSearchParams] = useSearchParams();
  const [selectedId, setSelectedId] = useState<string | null>(() => searchParams.get("agent")?.toLowerCase() ?? null);
  const [section, setSection] = useState<AgentHubSection>("profile");
  const [creating, setCreating] = useState(false);
  const [createOpener, setCreateOpener] = useState<HTMLElement | null>(null);
  // 호스티드 연결은 「에이전트 만들기」와 **다른 물건**이라 다른 버튼이다: 하나는
  // 이 워크스페이스가 실행할 에이전트를 만들고, 하나는 남이 실행 중인 에이전트를
  // 들인다. 한 다이얼로그의 탭으로 합치면 만들기 폼 위에 pairing 상태가 얹히고,
  // 되돌릴 수 없는 값(연결 값)이 되돌릴 수 있는 폼과 같은 Esc 를 나눠 갖는다.
  const [pairing, setPairing] = useState(false);
  const [pairingOpener, setPairingOpener] = useState<HTMLButtonElement | null>(null);
  const [wizardLaunch, setWizardLaunch] = useState<HostedWizardLaunch | null>(
    null
  );
  const allSignals = useAgentWorkingSignals();
  const dm = useOpenDm();
  // 만들 수 없는 사람에게 [만들기]를 내주지 않는다: `routes::agents::create`는
  // human + owner/admin을 요구하므로 그 밖의 모든 시도는 403으로 끝난다. 명부가
  // 아직 오지 않은 동안에는 아무 말도 하지 않는다 — 한 프레임 보여 줬다 거두는
  // 제안이 한 박자 늦게 도착하는 제안보다 나쁘다(MOMO-614 R2 M5).
  const rosterSettled = !directoryQuery.isPending;
  const mayCreate = canCreateAgentNow(
    rosterSettled,
    session.member.kind,
    memberFor(directoryQuery.directory, session.member.id)?.role
  );
  // This clock expires remembered signals even while the rail is down. Color
  // certainty is handled separately by AgentTurnBadge's `live` input.
  const nowMs = useTickingNow(allSignals.size > 0);

  const selected = agents.find((agent) => uuidEq(agent.id, selectedId ?? undefined)) ?? null;
  const sections = VISIBLE_SECTIONS.filter(
    (item) => item.operatorOnly !== true || (selected ? canManageAgentConnection(viewer, selected, mayCreate) : mayCreate)
  );
  const activeSection = sections.some((item) => item.id === section)
    ? section
    : "profile";

  useEffect(() => {
    setSelectedId((current) => {
      // 명부가 오기 전(비어 있음)에는 고르지 않는다: `?agent=` 로 온 선택을 지우면 첫 줄로 바뀐다.
      if (agents.length === 0) return current;
      if (
        current !== null &&
        agents.some((agent) => uuidEq(agent.id, current))
      ) {
        return current;
      }
      return agents[0] ? normalizedId(agents[0].id) : null;
    });
  }, [agents]);

  return (
    <div
      className="@container flex min-w-0 flex-1 flex-col"
      data-testid="agent-hub-route"
    >
      <header className="border-b border-line px-4 py-2">
        <div className="flex w-full flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex min-w-0 items-center gap-2">
              <SidebarDrawerToggle />
              <h1 className="text-title font-semibold text-ink">에이전트</h1>
            </div>
            <p className="text-meta text-ink-muted">
              워크스페이스 에이전트를 만들고, 상태와 기억, 작업 이력을 한 곳에서
              봐요.{" "}
              <Link
                to="/ai/agents"
                className="underline underline-offset-4 press focus-visible:focus-ring"
                data-testid="agent-hub-to-ai"
              >
                {formatMessage(AI_HUB_NAV_KEYS.agentsPageLine)}
              </Link>
            </p>
          </div>
          {/* 머리 행동이 셋이 되며(#2870) 폰 폭에서 줄을 넘긴다. */}
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <TryOnHeadSlot />
            {!directoryQuery.isPending && !directoryQuery.isError && (
              <span className="text-meta text-ink-muted" data-numeric>
                {agents.length}명
              </span>
            )}
            {mayCreate && hostedPairingProvided && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={(event) => {
                  setWizardLaunch(null);
                  setPairingOpener(event.currentTarget);
                  setPairing(true);
                }}
                data-testid="agent-hub-hosted-pairing"
              >
                {formatMessage("hostedAgents.wizard.title")}
              </Button>
            )}
            {mayCreate && (
              <Button
                type="button"
                size="sm"
                onClick={(event) => {
                  setCreateOpener(event.currentTarget);
                  setCreating(true);
                }}
                data-testid="agent-hub-create"
              >
                에이전트 만들기
              </Button>
            )}
          </div>
        </div>
      </header>

      {offline && (
        <InlineBanner
          tone="neutral"
          message={<BlockedReason frame="keepViewChangeLater" />}
          testId="agent-hub-offline"
        />
      )}

      {mayCreate && hostedPairingProvided && (
        <GrokBotInvite
          mayCreate={mayCreate}
          offline={offline}
          members={directoryQuery.directory.members}
          onLaunch={(next, opener) => {
            setWizardLaunch(next);
            setPairingOpener(opener);
            setPairing(true);
          }}
        />
      )}

      <div className="agent-hub-layout">
        <aside className="agent-hub-roster">
          <HiddenAgentUsage workspaceId={workspaceId} />
          {directoryQuery.isPending && agents.length === 0 ? (
            <AgentHubLoading
              message="에이전트 목록을 불러오는 중이에요."
              rows={5}
              className="p-4"
            />
          ) : directoryQuery.isError && agents.length === 0 ? (
            <LoadFailureBox
              titleKey={CONNECTION_KEYS.loadAgentRosterTitle}
              cause={loadCauseOf(directoryQuery.error)}
              onRetry={() => void directoryQuery.refetch()}
              testId="agent-hub-roster-error"
            />
          ) : agents.length === 0 ? (
            <EmptyInvite
              headline="이 워크스페이스에는 에이전트가 없어요"
              detail={
                mayCreate
                  ? "에이전트를 만들고 채널에 넣으면 그 채널에서 멘션할 수 있어요."
                  : "에이전트는 워크스페이스 소유자나 관리자가 만들 수 있어요."
              }
              actions={
                mayCreate ? (
                  <Button
                    size="sm"
                    onClick={(event) => {
                      setCreateOpener(event.currentTarget);
                      setCreating(true);
                    }}
                  >
                    에이전트 만들기
                  </Button>
                ) : (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void directoryQuery.refetch()}
                  >
                    목록 다시 불러오기
                  </Button>
                )
              }
              testId="agent-hub-empty"
            />
          ) : (
            <ul>
              {agents.map((agent) => {
                const state = profileByAgent.get(normalizedId(agent.id));
                return (
                  <AgentListRow
                    key={normalizedId(agent.id)}
                    agent={agent}
                    profile={state?.data ?? null}
                    profilePending={state?.pending ?? true}
                    profileFailed={state?.failed ?? false}
                    selected={uuidEq(agent.id, selectedId ?? undefined)}
                    signals={signalsForAgent(allSignals, agent.id, nowMs)}
                    live={railLive}
                    onSelect={() => {
                      setSelectedId(normalizedId(agent.id));
                      // `?agent=` 로 열렸다면 주소도 따라간다(기록을 쌓지 않고 바꾼다).
                      if (searchParams.has("agent")) {
                        setSearchParams({ agent: normalizedId(agent.id) }, { replace: true });
                      }
                    }}
                    viewerId={session.member.id}
                    owner={agentOwnerBadge(
                      agent,
                      directoryQuery.directory,
                      session.member.id,
                      formatMessage("hostedAgents.invite.scopePersonal")
                    )}
                  />
                );
              })}
            </ul>
          )}
        </aside>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {selected && (
            <>
              <div className="border-b border-line px-4 py-2">
                {/* 이름이 이름-바닥보다 좁아지기 전에 탭이 다음 줄로 내려간다(#8057). */}
                <div className="flex w-full flex-wrap items-center justify-between gap-x-3 gap-y-1">
                  <div className="min-w-name-floor flex-1">
                    <h2 className="truncate text-title font-semibold text-ink">
                      {selected.displayName}
                    </h2>
                    <p className="truncate text-meta text-ink-muted">
                      @{selected.handle}
                    </p>
                    {/* 지금 살아 있는가(ADR-0200 D4)와 다시 깨우기. 「활성」 같은 연결
                        상태와 다른 사실이다. */}
                    <AgentUsageLine agentId={selected.id} />
                    <AgentLivenessBar
                      key={normalizedId(selected.id)}
                      agentId={selected.id}
                      className="pt-1"
                    />
                  </div>
                  {/* 1:1을 여는 길은 어느 에이전트에게나 머리에 있다(#8126). 동료의 개인 에이전트처럼 내가 부를 수 없으면 서지 않는다. */}
                  {dmListedAgent(selected, session.member.id) && (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      className="shrink-0"
                      disabled={offline}
                      busy={dm.pendingMemberId === selected.id}
                      onClick={() => void dm.openDm(selected)}
                      data-testid="agent-hub-open-dm"
                    >
                      {formatMessage("aiHub.hero.openDm")}
                    </Button>
                  )}
                  <nav
                    className="shrink-0"
                    aria-label={`${selected.displayName} 상세`}
                  >
                    <ul className="flex gap-1 whitespace-nowrap">
                      {sections.map((item) => (
                        <li key={item.id} className="shrink-0">
                          <button
                            type="button"
                            onClick={() => setSection(item.id)}
                            aria-current={
                              activeSection === item.id ? "page" : undefined
                            }
                            className={cn(
                              "rounded-sm px-3 py-1 text-body press focus-visible:focus-ring",
                              activeSection === item.id
                                ? "bg-accent-soft text-ink active:bg-surface-pressed"
                                : "text-ink-muted hover:bg-surface-hover"
                            )}
                            data-testid={`agent-hub-tab-${item.id}`}
                          >
                            {item.label}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </nav>
                </div>
                {dm.error !== null && uuidEq(dm.error.memberId, selected.id) && (
                  <InlineBanner
                    message={dm.error.message}
                    actionLabel={formatMessage("directory.profile.retry")}
                    onAction={() => void dm.openDm(selected)}
                    separator={false}
                    testId="agent-hub-open-dm-error"
                  />
                )}
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto">
                {activeSection === "profile" && (
                  <AgentProfileSection
                    key={normalizedId(selected.id)}
                    agent={selected}
                    directory={directoryQuery.directory}
                    offline={offline}
                    signals={signalsForAgent(allSignals, selected.id, nowMs)}
                    live={railLive}
                  />
                )}
                {activeSection === "history" && (
                  <AgentHistorySection
                    key={normalizedId(selected.id)}
                    agent={selected}
                    onOpenProfile={() => setSection("profile")}
                  />
                )}
                {activeSection === "connection" && (
                  <HostedConnectionSection
                    key={normalizedId(selected.id)}
                    agentMemberId={normalizedId(selected.id)}
                    agentLabel={selected.displayName}
                    offline={offline}
                  />
                )}
              </div>
            </>
          )}
        </div>
      </div>

      <CreateAgentFlow
        open={creating}
        onOpenChange={setCreating}
        mayCreate={mayCreate}
        opener={createOpener}
        // 만든 뒤 그 에이전트를 연다. 방금 만든 것이 화면에 없으면 만든 것이
        // 아니고, 다음 행동(채널에 넣기)이 바로 그 판에 있다.
        onCreated={(created) => {
          setSelectedId(normalizedId(created.id));
          setSection("profile");
        }}
      />

      <HostedAgentWizard
        open={pairing}
        onOpenChange={(open) => {
          setPairing(open);
          if (!open) setWizardLaunch(null);
        }}
        opener={pairingOpener}
        launch={wizardLaunch}
      />
    </div>
  );
}

function useTeamProfileChangedNotice(workspaceId: string, viewer: AgentViewer, agent: RosterMember): TeamProfileChangeNoticeView {
  const candidate = isTeamProfileNoticeCandidate(viewer, agent);
  const grantQuery = useAgentTeamMemoryGrant(workspaceId, agent.id, candidate);
  const eligible = canReadTeamProfileChangedNotice(viewer, agent, grantQuery.data);
  const scopeKey = agentOwnerNotificationsScopeKey(workspaceId, agent.id, viewer.id);
  const readerRef = useRef<AgentOwnerNotificationsReader | null>(null);
  if (readerRef.current === null) readerRef.current = createAgentOwnerNotificationsReader({ scopeKey });
  const reader = readerRef.current;
  const state = useSyncExternalStore(reader.subscribe, reader.getState, reader.getState);
  useEffect(() => {
    if (!eligible) { reader.purgeScope(`blocked:${scopeKey}`); return; }
    void reader.read(workspaceId, { agentMemberId: agent.id, viewerMemberId: viewer.id });
    return () => { reader.purgeScope(); };
  }, [eligible, reader, scopeKey, workspaceId, agent.id, viewer.id]);
  if (!candidate) return { status: "hidden" };
  if (grantQuery.isPending) return { status: "loading" };
  if (grantQuery.isError) {
    if (grantQuery.denied || isAgentTeamMemoryGrantsAbsent(grantQuery.error)) return { status: "hidden" };
    return { status: "error", retry: () => { void grantQuery.refetch(); } };
  }
  if (!eligible) return { status: "hidden" };
  if (state.scopeKey !== scopeKey || state.status === "checking") return { status: "loading" };
  if (state.status === "denied") return { status: "hidden" };
  if (state.status === "error") return { status: "error", retry: () => { void grantQuery.refetch().then((r) => { if (!r?.isError) void reader.read(workspaceId, { agentMemberId: agent.id, viewerMemberId: viewer.id }); }); } };
  const notice = selectTeamProfileChangedNotification(state.data, agent.id, viewer.id);
  return notice ? { status: "ready", summaryLine: notice.summaryLine } : { status: "empty" };
}

function AgentProfileSection({
  agent,
  directory,
  offline,
  signals,
  live,
}: {
  agent: RosterMember;
  directory: Directory;
  offline: boolean;
  signals: ReturnType<typeof signalsForAgent>;
  live: boolean;
}) {
  const { workspaceId, session } = useSession();
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  const pauseLockReasonId = useId();
  const viewerRow = memberFor(directory, session.member.id);
  const viewer = { id: session.member.id, kind: session.member.kind, role: viewerRow?.status === "active" ? viewerRow.role : undefined };
  const profileChangeNotice = useTeamProfileChangedNotice(workspaceId, viewer, agent);
  // 「쓰는 AI」의 근거. 「에이전트」 표와 같은 질문 · 같은 캐시다. 못 읽으면(소유자 · 관리자가 아님) 명부가 말한 것만 쓴다.
  const hosted = useGuardedCachedQuery({ ...hostedListQuery(workspaceId), refetchInterval: HOSTED_LIST_REFRESH_MS });
  const canReadPrivate = canReadAgentPrivateSettings(viewer, agent);
  const privateTargetId = canReadPrivate ? agent.id : null;
  const handle = useAgentProfile(privateTargetId);
  const catalogQuery = useAgentToolCatalog(canReadPrivate);
  const routingCapability = useRoutingCapability();
  const allowedModels = useAllowedAgentModels(privateTargetId);
  const savedDraft = handle.profile
    ? draftFromProfile(handle.profile)
    : handle.missing
      ? INHERIT_DRAFT
      : null;
  const [draft, setDraft] = useState<RoutingDraft | null>(null);
  const [instructions, setInstructions] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const currentDraft = draft ?? savedDraft;
  const currentInstructions =
    instructions ?? handle.profile?.instructions ?? (handle.missing ? "" : null);
  const instructionBytes =
    currentInstructions === null
      ? 0
      : new TextEncoder().encode(currentInstructions).length;
  const dirty =
    currentDraft !== null &&
    savedDraft !== null &&
    currentInstructions !== null &&
    (!draftEquals(currentDraft, savedDraft) ||
      currentInstructions !== (handle.profile?.instructions ?? ""));

  const pauseMutation = useMutation({
    mutationFn: (paused: boolean) =>
      putAgentPause(workspaceId, agent.id, paused),
    onSuccess: (profile) => {
      client.setQueryData(profileKey(workspaceId, agent.id), profile);
    },
    onError: (error) => {
      if (isPersonalAgentAdminPausedError(error)) {
        client.setQueryData<AgentProfile>(
          profileKey(workspaceId, agent.id),
          (prev) => (prev ? { ...prev, paused: true, pausedByAdmin: true } : prev)
        );
        void client.invalidateQueries({ queryKey: profileKey(workspaceId, agent.id) });
      }
    },
  });

  const table = routingCapability.table;
  const inheritedModel = agent.agentModel ?? "";
  const modelFollows = useModelFollow(agent, viewer.role);
  const models = modelOptions(
    table,
    inheritedModel,
    knownAgentModels(directory.members.filter((m) => m.kind !== "agent" || canReadAgentPrivateSettings(viewer, m))),
    allowedModels
  );
  const modelForEfforts =
    currentDraft === null
      ? inheritedModel
      : effectiveModel(currentDraft, inheritedModel);
  const effortReady =
    routingCapability.support === "ready" && routingCapability.table !== null;
  // 이 서버가 프로필 쓰기와 일시정지를 실제로 받는가(capability.ts ④). 확정된
  // ready가 아니면 쓰기 컨트롤은 잠긴다: 읽을 수 있다는 사실이 저장할 수 있다는
  // 뜻은 아니고, 여기가 그 둘이 갈라지는 유일한 화면이다.
  const editing = useAgentEditingCapability(privateTargetId);
  const editable = editing.support === "ready";
  // 막은 원인(기기 오프라인 · 서버에 닿지 못함)을 말한다(#5260).
  const offlineEditReason = useBlockedReason("changeIt");
  const editDisabledReason = offline
    ? offlineEditReason
    : editing.support === "checking"
      ? "이 서버가 프로필 편집을 받는지 확인 중이에요."
      : (editing.reason ?? null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (
      currentDraft === null ||
      currentInstructions === null ||
      handle.saving ||
      offline ||
      !editable ||
      !dirty
    ) {
      return;
    }
    if (instructionBytes > 8_192) {
      setLocalError("지시문은 UTF-8 기준 8KB 이하로 줄여야 해요.");
      return;
    }
    setLocalError(null);
    const input = {
      instructions: currentInstructions,
      enabledTools: handle.profile?.enabledTools ?? [],
      triggers: handle.profile?.triggers ?? { mention: true as const },
      ...(currentDraft.model === null ? {} : { modelPref: currentDraft.model }),
      ...(currentDraft.effort === null
        ? {}
        : { effortPref: currentDraft.effort }),
    };
    const result = await handle.replace(input);
    if (result.effortUnsupported) {
      setDraft({ model: currentDraft.model, effort: null });
    }
  }

  // 프로필 카드는 지시문·모델 프로필과 다른 줄기(명부)에서 온다. 프로필을 불러오는
  // 중이거나 못 불러와도 이름과 사진은 보이고 바꿀 수 있어야 한다(#3821).
  const identityCard = (
    <AgentIdentityCard
      agent={agent}
      canEdit={canEditAgentIdentity(
        {
          id: session.member.id,
          kind: session.member.kind,
          role: memberFor(directory, session.member.id)?.role,
        },
        agent
      )}
      offline={offline}
      ownerName={
        isDefaultIdentity(agent)
          ? null
          : (memberFor(directory, agent.ownerHumanId)?.displayName ?? agent.owner?.displayName)
      }
      brainLabel={
        hosted.isPending
          ? undefined
          : agentBrainLabel(formatMessage, agent, hosted.data ?? null, session.member.id)
      }
      profileChangeNotice={profileChangeNotice}
    />
  );

  if (canReadPrivate && handle.isPending) {
    return (
      <div className="flex flex-col gap-6 p-4">
        {identityCard}
        <AgentHubLoading
          message="에이전트 프로필을 불러오는 중이에요."
          rows={6}
        />
      </div>
    );
  }
  if (canReadPrivate && (handle.error || currentDraft === null || currentInstructions === null)) {
    return (
      <div className="flex flex-col gap-6 p-4">
        {identityCard}
        <LoadFailureBox
          titleKey={CONNECTION_KEYS.loadAgentProfileTitle}
          cause={loadCauseOf(handle.error)}
          onRetry={handle.refetch}
          testId="agent-hub-profile-error"
        />
      </div>
    );
  }

  const adminPausedRefused =
    isPersonalAgentAdminPausedError(pauseMutation.error) &&
    (handle.profile === null || handle.profile.paused);
  const profilePaused =
    adminPausedRefused || (handle.profile ? handle.profile.paused : agent.paused === true);
  const resumeLock = adminPausedRefused
    ? "admin_paused"
    : personalAgentResumeLock(agent, handle.profile, agent.paused);
  const resumeLocked = resumeLock !== null;
  const resumeLockReason = resumeLock
    ? formatMessage(personalAgentResumeLockReasonKey(resumeLock))
    : null;
  const pausePending = pauseMutation.isPending;
  const currentWork = signals[0];
  const owner = memberFor(directory, agent.ownerHumanId);
  const connection = hostedConnectionForAgent(hosted.data ?? [], agent.id);
  const outsideModel = outsideModelLine(formatMessage, agent, connection?.subscriptionHarness);

  return (
    <div className="flex flex-col gap-6 p-4">
      {identityCard}
      {canReadPrivate && handle.missing && (
        <InlineBanner
          tone="neutral"
          separator={false}
          message={
            editable
              ? "아직 저장된 프로필이 없어요. 변경을 저장하면 프로필이 만들어져요."
              : "아직 저장된 프로필이 없어요."
          }
          testId="agent-hub-profile-empty"
        />
      )}
      {/* 편집 표면이 없거나 확인되지 않은 서버에서는 그 사실을 먼저 말한다.
          이 배너가 없던 동안 화면은 "저장하면 만들어져요"라고 약속하고 404를
          돌려줬다 — 프로필 읽기가 200을 답한다는 사실만으로 쓰기까지 있다고
          가정한 결과다(capability.ts ④).

          `checking`에는 아무 배너도 띄우지 않는다: 아직 결론이 아닌 상태를
          띄우면 프로필을 열 때마다 배너가 한 번 깜빡인다. 그동안 컨트롤은
          잠겨 있고, 그 이유는 상자 옆 사유가 말한다. 오프라인도 여기 오지
          않는다 — 라우트 상단 배너가 이미 그 사실을 말하고 있고, 같은 사실을
          두 번 말하면 둘 중 하나는 반드시 낡는다. */}
      {canReadPrivate && (editing.support === "absent" || editing.support === "unknown") && (
        <InlineBanner
          tone={editing.support === "absent" ? "neutral" : "error"}
          separator={false}
          message={
            editing.support === "absent"
              ? `${editing.reason ?? ""} 프로필 편집과 일시정지는 서버를 올린 뒤에 할 수 있어요. 채널 배치는 지금도 돼요.`.trim()
              : (editing.reason ?? "이 서버가 프로필 편집을 받는지 확인하지 못했어요.")
          }
          {...(editing.support === "unknown"
            ? { actionLabel: "다시 확인", onAction: editing.recheck }
            : {})}
          testId="agent-hub-edit-unsupported"
        />
      )}
      {canReadPrivate && pauseMutation.isError && !adminPausedRefused && (
        <InlineBanner
          separator={false}
          message="에이전트 상태를 바꾸지 못했어요. 연결을 확인하고 다시 시도하세요."
          testId="agent-hub-pause-error"
        />
      )}

      <section className="flex flex-col gap-3">
        <div>
          <h3 className="text-body font-semibold text-ink">상태</h3>
          {canReadPrivate && (
            <p className="text-meta text-ink-muted">
              일시정지하면 새 멘션과 작업이 이 에이전트로 전달되지 않아요.
            </p>
          )}
        </div>
        {/* 프로필 카드: 멘션하기 전에 확인하는 다섯 가지를 한 판에 둔다. 값이
            없는 칸은 비워 두지 않고 왜 없는지 말한다(model.ts의 세 함수). */}
        <dl className="flex flex-col gap-2 text-body" data-testid="agent-hub-profile-card">
          <div className="grid grid-cols-3 gap-2">
            <dt className="min-w-0 text-ink-muted">{formatMessage("directory.hubDetail.status")}</dt>
            <dd
              className="col-span-2 min-w-0 text-ink"
              data-testid="agent-hub-lifecycle"
            >
              {lifecycleLabel(agent, canReadPrivate ? handle.profile : null, false, false, formatMessage)}
            </dd>
          </div>
          {canReadPrivate && outsideModel === null && (<>
          <div className="grid grid-cols-3 gap-2">
            <dt className="min-w-0 text-ink-muted">{formatMessage("directory.hubDetail.model")}</dt>
            <dd
              className="col-span-2 min-w-0 break-words text-ink"
              data-testid="agent-hub-model-summary"
            >
              {effectiveModelLabel(handle.profile, agent, modelFollows)}
            </dd>
          </div>
          <div className="grid grid-cols-3 gap-2">
            <dt className="min-w-0 text-ink-muted">추론 강도</dt>
            <dd
              className="col-span-2 min-w-0 text-ink"
              data-testid="agent-hub-effort-summary"
            >
              {effectiveEffortLabel(handle.profile, effortReady)}
            </dd>
          </div>
          </>)}
          {/* 팀이 함께 쓰는 코메토에는 주인이 없다(#8092). */}
          {!isDefaultIdentity(agent) && (
          <div className="grid grid-cols-3 gap-2">
            <dt className="min-w-0 text-ink-muted">관리 주체</dt>
            <dd
              className="col-span-2 min-w-0 text-ink"
              data-testid="agent-hub-owner-summary"
            >
              {owner ? `${owner.displayName} (@${owner.handle})` : (agent.owner?.displayName ?? "확인할 수 없음")}
            </dd>
          </div>
          )}
          <div className="grid grid-cols-3 gap-2">
            <dt className="min-w-0 text-ink-muted">현재 작업</dt>
            <dd
              className="col-span-2 min-w-0 text-ink"
              data-testid="agent-hub-work-summary"
            >
              {currentWork ? (
                <CurrentWorkValue
                  agentName={agent.displayName}
                  work={currentWork}
                  live={live}
                />
              ) : (
                "현재 확인된 작업 없음"
              )}
            </dd>
          </div>
        </dl>
        {canReadPrivate && (
        <div className="flex flex-col items-start gap-2">
          <Button
            type="button"
            variant={profilePaused ? "default" : "outline"}
            size="sm"
            className="self-start"
            disabled={offline || !editable || resumeLocked}
            aria-busy={pausePending || undefined}
            aria-describedby={resumeLockReason ? pauseLockReasonId : undefined}
            onClick={() => {
              if (!pausePending && !resumeLocked) pauseMutation.mutate(!profilePaused);
            }}
            data-testid="agent-hub-pause"
          >
            {pausePending && <Loader2 aria-hidden="true" className="spinner-busy" />}
            {pausePending
              ? profilePaused
                ? "재개 중"
                : "일시정지 중"
              : profilePaused
                ? "에이전트 재개"
                : "에이전트 일시정지"}
          </Button>
          {resumeLockReason && (
            <p
              id={pauseLockReasonId}
              role="status"
              className="text-meta text-ink-muted"
              data-testid="agent-hub-pause-lock-reason"
              data-lock-kind={resumeLock}
            >
              {resumeLockReason}
            </p>
          )}
        </div>
        )}
      </section>

      {canReadPrivate && currentDraft !== null && currentInstructions !== null && (
        <>
      <AgentChannelsSection agent={agent} isAdmin={canViewTeamQuickAdd(viewer.role)} offline={offline} />

      <form onSubmit={submit} className="flex flex-col gap-6">
        <section className="flex flex-col gap-3">
          <div>
            <h3 className="text-body font-semibold text-ink">지시문</h3>
            <p className="text-meta text-ink-muted">
              이 에이전트가 답변과 작업에서 따를 워크스페이스 지시예요.
            </p>
          </div>
          <label htmlFor="agent-hub-instructions" className="sr-only">
            에이전트 지시문
          </label>
          <textarea
            id="agent-hub-instructions"
            value={currentInstructions}
            onChange={(event) => {
              setInstructions(event.target.value);
              setLocalError(null);
              handle.clearFailure();
            }}
            rows={7}
            disabled={offline || !editable}
            className={cn(
              "w-full resize-y rounded-sm border border-line-strong bg-transparent px-3 py-2 text-body text-ink placeholder:text-ink-muted focus-visible:focus-ring",
              // Offline dims the SURFACE, not the text. The house rule for a
              // disabled control is opacity-50, but here that also greys the
              // cached instructions the offline banner promises you can still
              // read. Dropping the dimming entirely (design-review 2R High)
              // made this the only control in the client that looks operable
              // while disabled. Muting the field's ground and border keeps the
              // "not now" signal where it belongs and leaves the words legible.
              "disabled:cursor-not-allowed disabled:border-line disabled:bg-surface-hover disabled:opacity-100"
            )}
            placeholder="답변 방식, 검증 기준, 작업 경계를 적어요."
            data-testid="agent-hub-instructions"
          />
          <p
            className={cn(
              "text-meta",
              instructionBytes > 8_192 ? "text-danger" : "text-ink-muted"
            )}
            data-numeric
          >
            UTF-8 {instructionBytes.toLocaleString("ko-KR")} / 8,192 bytes
          </p>
        </section>

        <section className="flex flex-col gap-3" data-testid="agent-hub-ai">
          <h3 className="text-body font-semibold text-ink">{agentAiHeading(formatMessage, agent)}</h3>
          {/* 모델은 에이전트의 것이라 바꾸는 곳은 여기 하나다. 밖에서 붙은 에이전트는 고르는 칸 대신 누가 정하는지만 말한다(ADR-0134 증보 2026-12-28). */}
          {outsideModel !== null ? (
            <p className="text-body text-ink-muted" data-testid="agent-hub-model-outside">{outsideModel}</p>
          ) : (
          <RoutingFields
            idPrefix="agent-hub-routing"
            table={table}
            models={models}
            allowedModelsReceived={allowedModels !== null}
            inheritedModel={inheritedModel}
            modelInheritLabel={agentModelInheritLabel(inheritedModel, modelFollows)}
            effortInheritLabel={agentEffortInheritLabel(
              table ? effortsForModel(table, modelForEfforts).defaultEffort : null
            )}
            draft={currentDraft}
            onChange={(next) => {
              setDraft(next);
              setLocalError(null);
              handle.clearFailure();
            }}
            modelDisabled={offline || !editable}
            modelDisabledReason={editDisabledReason}
            effortDisabled={!effortReady || offline || !editable}
            effortDisabledReason={
              // 두 축 모두 없는 서버에서 강도 상자가 말해야 하는 것은 강도
              // 이야기가 아니라 "여기서는 아무것도 저장되지 않는다"이다. 쓰기
              // 표면 판정이 먼저 서는 이유가 그것이다.
              !editable
                ? editDisabledReason
                : routingCapability.reason ??
                  "이 서버가 추론 강도 변경을 지원하는지 확인 중이에요."
            }
            modelError={
              handle.failure?.field === "model"
                ? handle.failure.message
                : null
            }
          />
          )}
        </section>

        {(localError ||
          (handle.failure !== null && handle.failure.field !== "model")) && (
          <p role="alert" className="text-body text-danger">
            {localError ?? handle.failure?.message}
          </p>
        )}
        <Button
          type="submit"
          size="sm"
          className="self-start"
          disabled={offline || !editable || !dirty || instructionBytes > 8_192}
          aria-busy={handle.saving || undefined}
          data-testid="agent-hub-profile-save"
        >
          {handle.saving && <Loader2 aria-hidden="true" className="spinner-busy" />}
          {handle.saving ? "저장 중" : "프로필 변경 저장"}
        </Button>
      </form>

      <EnabledToolsSection
        catalog={
          catalogQuery.data?.kind === "ready" ? catalogQuery.data.tools : null
        }
        catalogStatus={
          catalogQuery.isPending
            ? "loading"
            : (catalogQuery.data?.kind ?? "absent")
        }
        catalogMessage={
          catalogQuery.data?.kind === "forbidden"
            ? catalogQuery.data.message
            : catalogQuery.data?.kind === "unknown"
              ? catalogQuery.data.reasonRef
                ? networkErrorMessage(formatMessage, catalogQuery.data.reasonRef)
                : catalogQuery.data.message
              : null
        }
        enabledTools={handle.profile?.enabledTools ?? []}
        emptyLabel={
          handle.profile
            ? "허용된 도구 없음"
            : "프로필이 없어 별도 제한이 저장되지 않음"
        }
        offline={offline}
        editable={editable}
        editDisabledReason={editDisabledReason}
        onRetryCatalog={() => {
          void catalogQuery.refetch();
        }}
        save={async (tools) => {
          const built = toolsProfilePut(handle.profile, tools);
          if (!built.ok) {
            return {
              ok: false as const,
              forbidden: false,
              message: built.message,
            };
          }
          const result = await handle.replace(built.input);
          if (result.ok) return { ok: true as const };
          return {
            ok: false as const,
            forbidden: result.forbidden,
            message: result.forbidden
              ? "이 계정으로는 이 에이전트의 도구 허용을 바꿀 수 없어요."
              : (handle.failure?.message ??
                "도구 허용을 저장하지 못했어요. 연결을 확인하고 다시 시도하세요."),
          };
        }}
      />

      {/* #3875: 운영자에게만. 서버가 403/404 를 답하면 아무것도 그리지 않는다. 밖에서 붙은 에이전트에는 우리 연결이 닿지 않는다. */}
      {outsideModel === null && <AgentProviderPinSection agent={agent} offline={offline} />}
        </>
      )}

      <PermissionsSection
        agent={agent}
        fullAccess={connection?.status === "active" && hasFullHostedAccess(connection.approvedScopes)}
      />

      {canReadPrivate && (
      <section className="flex flex-col gap-2 border-t border-line pt-4">
        <h3 className="text-body font-semibold text-ink">예약 작업</h3>
        <p className="text-body text-ink-muted" data-testid="agent-hub-schedule">
          {handle.profile?.triggers.schedule === undefined
            ? "예약된 작업이 없어요. 예약 실행기는 아직 구현되지 않았어요."
            : "예약 정보가 저장되어 있어요. 실행기는 아직 구현되지 않았어요."}
        </p>
      </section>
      )}
    </div>
  );
}

/**
 * 「현재 작업」 값 한 칸, 그리고 작업 패널 진입점 ② (goal WEB-WP1).
 *
 * run을 특정하지 못한 신호는 배지 그대로 둔다: 열 run이 없는데 버튼을 내주면
 * 눌러도 아무 일이 없고, 그런 컨트롤은 고장 난 버튼으로 읽힌다.
 */
function CurrentWorkValue({
  agentName,
  work,
  live,
}: {
  agentName: string;
  work: AgentWorkingSignal;
  live: boolean;
}) {
  const formatMessage = useFormatMessage();
  const badge = (
    <AgentTurnBadge
      state={work.state}
      text={turnWord(work.state, work.server, formatMessage)}
      label={turnHubSentence(agentName, work.state, work.server, formatMessage)}
      live={live}
    />
  );
  const runId = work.runId;
  if (runId === undefined) return badge;
  return (
    <button
      type="button"
      onClick={(event) =>
        openWorkPanel(
          {
            runId,
            memberId: work.memberId,
            channelId: work.channelId,
            origin: "hub",
            // 패널이 자기 힘으로는 얻을 수 없는 값(여는 프레임은 run id가 알려지기
            // 전에 지나간다). 레일이 봤다면 여기서 넘겨준다.
            ...(work.startedAtMs !== undefined
              ? { startedAtMs: work.startedAtMs }
              : {}),
          },
          // 닫을 때 캐럿이 돌아올 자리(WebKit은 클릭으로 포커스를 주지 않는다).
          event.currentTarget
        )
      }
      // 배지의 접근성 문장이 통째로 이름이 되면 오프라인일 때 두 문장으로 늘어난다.
      // 이 컨트롤의 이름은 이 컨트롤이 하는 일이다.
      aria-label={`${agentName} 에이전트의 진행 과정 열기`}
      data-testid="agent-hub-work-open"
      className="flex items-center gap-1 rounded-sm text-left press hover:bg-surface-hover focus-visible:focus-ring"
    >
      {badge}
      <span className="text-timestamp text-ink-muted">진행 과정 보기</span>
    </button>
  );
}

function PermissionsSection({
  agent,
  fullAccess,
}: {
  agent: RosterMember;
  /** 여덟 권한을 모두 받은 바깥 연결이다(ADR-0162 증보 20). */
  fullAccess: boolean;
}) {
  const formatMessage = useFormatMessage();
  return (
    <section className="flex flex-col gap-3 border-t border-line pt-4">
      <div>
        <h3 className="text-body font-semibold text-ink">권한</h3>
        <p className="text-meta text-ink-muted">
          서버가 공개한 capability예요. 앱 권한은 설정에서 봐요.
        </p>
      </div>
      <dl className="flex flex-col gap-3 text-body">
        <div className="flex flex-col gap-1">
          <dt className="text-ink-muted">공개 capability</dt>
          <dd className="flex flex-wrap gap-1" data-testid="agent-hub-capabilities">
            {fullAccess && <span className="text-ink">{formatMessage("hostedAgents.invite.accessFull")}</span>}
            {agent.capabilities.length === 0 ? (
              !fullAccess && <span className="text-ink">공개된 capability 없음</span>
            ) : (
              agent.capabilities.map((capability) => (
                <StatusChip key={capability}>{capability}</StatusChip>
              ))
            )}
          </dd>
        </div>
      </dl>
      {/* 앱 표면은 진입점을 감추지 않고 **서버의 답으로** 접는다 (goal B12,
          이중 방어 (b)). 이 링크가 데려가는 패널은 앱 목록을 못 받으면 그
          자리에서 이유를 말하므로, 여기서 미리 판정할 필요가 없다. 정적 판정은
          사이드바의 작업 흐름처럼 **일급 목적지**에만 쓴다: 설정의 한 줄과
          달리 그것은 셸의 상시 네비게이션이고, 죽은 채로 서 있는 값이 다르다. */}
      <Button variant="secondary" size="sm" className="self-start" asChild>
        <Link to="/ai/external">AI의 외부 연결에서 권한 보기</Link>
      </Button>
    </section>
  );
}

function AgentHistorySection({
  agent,
  onOpenProfile,
}: {
  agent: RosterMember;
  onOpenProfile: () => void;
}) {
  const { workspaceId } = useSession();
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [opener, setOpener] = useState<HTMLButtonElement | null>(null);
  const query = useInfiniteQuery({
    queryKey: [
      "agent-run-history",
      normalizedId(workspaceId),
      normalizedId(agent.id),
    ],
    queryFn: ({ pageParam }) =>
      fetchAgentRunSummaries(
        workspaceId,
        agent.id,
        typeof pageParam === "string" ? pageParam : undefined
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    retry: false,
  });
  const runs = query.data ? mergeRunPages(query.data.pages) : [];

  return (
    <div className="flex flex-col">
      {query.isPending ? (
        <AgentHubLoading
          message="에이전트 작업 이력을 불러오는 중이에요."
          rows={6}
          className="p-4"
        />
      ) : query.isError ? (
        <LoadFailureBox
          titleKey={CONNECTION_KEYS.loadAgentHistoryTitle}
          cause={loadCauseOf(query.error)}
          onRetry={() => void query.refetch()}
          testId="agent-history-error"
        />
      ) : runs.length === 0 ? (
        <EmptyInvite
          headline="표시할 작업 이력이 없어요"
          detail="현재 참여 중인 채널에서 이 에이전트가 실행한 작업이 생기면 최신순으로 표시돼요."
          actions={
            <Button variant="secondary" size="sm" onClick={onOpenProfile}>
              프로필 보기
            </Button>
          }
          testId="agent-history-empty"
        />
      ) : (
        <>
          <ul data-testid="agent-history-list">
            {runs.map((run) => (
              <HistoryRow
                key={run.id}
                run={run}
                onOpen={(button) => {
                  setOpener(button);
                  setSelectedRunId(run.id);
                }}
              />
            ))}
          </ul>
          {query.hasNextPage && (
            <div className="p-4">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                aria-busy={query.isFetchingNextPage || undefined}
                onClick={() => {
                  if (!query.isFetchingNextPage) void query.fetchNextPage();
                }}
                data-testid="agent-history-more"
              >
                {query.isFetchingNextPage && (
                  <Loader2 aria-hidden="true" className="spinner-busy" />
                )}
                {query.isFetchingNextPage ? "불러오는 중" : "더 보기"}
              </Button>
            </div>
          )}
        </>
      )}

      {selectedRunId && (
        <AgentRunDetailDialog
          workspaceId={workspaceId}
          runId={selectedRunId}
          summaryEndReason={runs.find((run) => run.id === selectedRunId)?.endReason}
          agentName={agent.displayName}
          opener={opener}
          onClose={() => setSelectedRunId(null)}
        />
      )}
    </div>
  );
}

function HistoryRow({
  run,
  onOpen,
}: {
  run: AgentRunSummary;
  onOpen: (button: HTMLButtonElement) => void;
}) {
  const formatMessage = useFormatMessage();
  const hiddenText = useHiddenText();
  const live =
    run.status === "running" ||
    run.status === "queued" ||
    run.status === "awaiting_approval";
  return (
    <li className="border-b border-line">
      <button
        type="button"
        onClick={(event) => onOpen(event.currentTarget)}
        className="flex w-full items-start justify-between gap-3 px-4 py-3 text-left row-wash focus-visible:focus-ring"
        data-testid="agent-history-row"
        data-run-id={run.id}
      >
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body font-medium text-ink">
            {hiddenText(run.triggerMessageId, run.triggerSummary ?? "제목이 기록되지 않은 실행", askedBy(run))}
          </span>
          <span className="mt-1 block text-meta text-ink-muted">
            {DATE_TIME.format(run.createdAtMs)}
          </span>
        </span>
        <StatusChip
          tone={
            run.status === "awaiting_approval"
              ? "warn"
              : live
                ? "agent"
                : "neutral"
          }
        >
          {runStatusLabel(run.status, formatMessage, run.endReason)}
        </StatusChip>
      </button>
    </li>
  );
}

function AgentRunDetailDialog({
  workspaceId,
  runId,
  summaryEndReason,
  agentName,
  opener,
  onClose,
}: {
  workspaceId: string;
  runId: string;
  summaryEndReason?: string;
  agentName?: string;
  opener: HTMLButtonElement | null;
  onClose: () => void;
}) {
  const query = useQuery({
    queryKey: [
      "agent-run-detail",
      normalizedId(workspaceId),
      normalizedId(runId),
    ],
    queryFn: () => fetchAgentRunDetail(workspaceId, runId),
    retry: false,
  });
  return (
    <Dialog open onOpenChange={(open) => {
      if (!open) onClose();
    }}>
      <DialogContent opener={opener} data-testid="agent-run-detail-dialog">
        <DialogHeader
          icon={<Bot aria-hidden="true" />}
          iconTone="agent"
          title="작업 상세"
          chip={
            agentName ? (
              <UiStatusChip
                tone="agent"
                className="max-w-full whitespace-normal break-keep [overflow-wrap:anywhere]"
                testId="agent-run-detail-agent"
              >
                {agentName}
              </UiStatusChip>
            ) : undefined
          }
          description="이 작업의 실행 상태와 기록된 작업 요약을 봐요."
          showClose
          onClose={onClose}
        />
        <DialogBody scrollClassName={query.data ? undefined : "pb-6"}>
          {query.isPending ? (
            <AgentHubLoading
              message="작업 상세를 불러오는 중이에요."
              rows={5}
            />
          ) : query.isError ? (
            <LoadFailureBox
              titleKey={CONNECTION_KEYS.loadAgentRunTitle}
              cause={loadCauseOf(query.error)}
              onRetry={() => void query.refetch()}
              testId="agent-run-detail-error"
            />
          ) : (
            <RunDetail run={query.data} summaryEndReason={summaryEndReason} />
          )}
        </DialogBody>
        {query.data && (
          <DialogFooter>
            <Button variant="secondary" asChild>
              <Link to={`/c/${query.data.channelId}`} onClick={onClose}>
                채널 열기
              </Link>
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}

function RunDetail({ run, summaryEndReason }: { run: AgentRun; summaryEndReason?: string }) {
  const formatMessage = useFormatMessage();
  const hiddenText = useHiddenText();
  // 부른 글이 가린 글이면 제목 자리에 「가린 글」만 서고 설명은 없다(ADR-0241 D5). 상태와 때는 그대로다.
  const title = hiddenText(
    run.triggerMessageId,
    typeof run.input?.title === "string"
      ? run.input.title
      : typeof run.input?.prompt === "string"
        ? run.input.prompt
        : "제목이 기록되지 않은 실행",
    askedBy(run)
  );
  const written = typeof run.input?.brief === "string" ? run.input.brief : null;
  const brief = hiddenText(run.triggerMessageId, written, askedBy(run)) === written ? written : null;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="min-w-0">
        <p className="break-keep text-body font-medium text-ink [overflow-wrap:anywhere]">{title}</p>
        {brief && (
          <p className="mt-1 whitespace-pre-wrap break-keep text-body text-ink-muted [overflow-wrap:anywhere]">
            {brief}
          </p>
        )}
      </div>
      <DialogFacts
        data-testid="agent-run-detail-facts"
        items={[
          {
            key: "status",
            icon: <Activity aria-hidden="true" />,
            label: formatMessage("directory.hubDetail.status"),
            value: runStatusLabel(run.status, formatMessage, run.endReason ?? summaryEndReason),
          },
          {
            key: "started",
            icon: <Clock aria-hidden="true" />,
            label: formatMessage("directory.hubDetail.started"),
            value: (
              <span data-numeric="">
                {DATE_TIME.format(run.startedAtMs ?? run.createdAtMs)}
              </span>
            ),
          },
          {
            key: "steps",
            icon: <Layers aria-hidden="true" />,
            label: "단계",
            value: (
              <span data-numeric="">
                {run.stepCount} / {run.maxSteps}
              </span>
            ),
          },
          {
            key: "finished",
            icon: <Clock aria-hidden="true" />,
            label: "종료",
            value:
              run.finishedAtMs === undefined ? (
                "아직 종료되지 않음"
              ) : (
                <span data-numeric="">{DATE_TIME.format(run.finishedAtMs)}</span>
              ),
            muted: run.finishedAtMs === undefined,
          },
        ]}
      />
      <RunReportSection output={run.output} />
    </div>
  );
}

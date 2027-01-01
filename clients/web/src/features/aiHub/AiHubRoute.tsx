import { Plus, User } from "lucide-react";
import { Link, Route, Routes, useLocation } from "react-router-dom";
import { Button } from "@/design/ui/button";
import { UnderlineTabs, type UnderlineTabItem } from "@/design/ui/underline-tabs";
import { SidebarDrawerToggle } from "@/app/SidebarDrawerToggle";
import { TryOnHeadSlot } from "@/features/settings/appearance/TryOnHeadSlot";
import { useSession } from "@/app/session";
import {
  AI_HUB_COPY,
  AI_HUB_TABS_NAV_LABEL_KEY,
  aiHubSection,
  aiHubTabs,
  resolveAiHubTab,
  showsCohostedHermesInAiHubTab,
  type AiHubTabId,
} from "@momo/core/features/ai/aiHubModel";
import { judgeAiMemoryStatus } from "@momo/core/features/ai/aiHubMemoryModel";
import {
  isSurfaceProvided,
  serverSaysAbsent,
} from "@momo/core/features/capabilities/serverSurfaces";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { canCreateAgentNow } from "@/features/agentHub/createModel";
import { isTeamMemoryAdminRole } from "@momo/core/features/memory/agentGrantsModel";
import { AGENT_MEMORY_PATH, AgentTeamMemoryGrantsSection } from "@/features/memory/AgentTeamMemoryGrantsSection";
import { useMemoryNotice } from "@/features/memory/useMemory";
import { useDirectory } from "@/features/workspace/useWorkspace";
import { memberFor } from "@momo/core/features/workspace/directory";
import { Skeleton } from "@/features/common/States";
import { useOffline } from "@/features/common/useOffline";
import { CohostedAgentCard } from "@/features/settings/CohostedAgentCard";
import { AiHubAttentionCard } from "./AiHubAttention";
import { AiHubOverview } from "./AiHubOverview";
import { AiAccountsPane } from "./AiAccountsPane";
import { AiAgentsPane } from "./AiAgentsPane";
import { AiExternalPane } from "./AiExternalPane";
import { AiMemoryPane } from "./AiMemoryPane";
import { AiTeamKeysPane } from "./AiTeamKeysPane";

/**
 * 「AI」 허브 (AIH-3, #3393; 한 줄 밑줄 탭 · Hermes 카드 자리 · 기억 들머리는
 * ADR-0198 증보 3 · ADR-0203 증보 2026-12-05 · ADR-0196 D12 증보, #6554 · #6622;
 * 바탕 · 머리와 개요 다시 그리기는 시안 10 H2 · H9, #6625).
 *
 * 탭은 한 줄(`UnderlineTabs`): 개요 · 에이전트 · 모델과 키 · 외부 연결 · 기억 ┊ 내 도구(오른쪽 끝, 구분선과 사람 아이콘).
 * 서버가 팀 기억을 싣지 않으면 「기억」 탭이 접혀 다섯 칸이 되고 `/ai/memory`는 개요로 돌아간다.
 */
export function AiHubRoute() {
  const { workspaceId, session } = useSession();
  const formatMessage = useFormatMessage();
  const offline = useOffline();
  const directory = useDirectory(workspaceId);
  const role = directory.isPending ? undefined : memberFor(directory.directory, session.member.id)?.role;
  const mayCreate = canCreateAgentNow(!directory.isPending, session.member.kind, role);
  const pane = { offline, workspaceId, memberId: session.member.id };
  const memorySurfaceProvided = isSurfaceProvided("teamMemory");
  const memoryNotice = useMemoryNotice(workspaceId, memorySurfaceProvided);
  const memoryAvailable = memorySurfaceProvided && !serverSaysAbsent(memoryNotice.error);
  const memoryVerdict =
    memoryAvailable && memoryNotice.data ? judgeAiMemoryStatus(memoryNotice.data) : null;
  const { pathname, hash, state } = useLocation();
  const activeTab = resolveAiHubTab(pathname, { memoryProvided: memoryAvailable });
  const visibleTabs = aiHubTabs({ memoryProvided: memoryAvailable });
  const mainTabs: UnderlineTabItem<AiHubTabId>[] = visibleTabs
    .filter((tab) => tab.slot === "main")
    .map((tab) => ({
      id: tab.id,
      to: tab.path,
      label: formatMessage(tab.labelKey),
      // 「요약 쉬는 중」은 「기억」과 「모델과 키」(요약 AI를 고르는 표가 있는 곳, 시안 10 H4) 두 탭에 점으로 선다. 같은 판정이다.
      attention:
        tab.id === "memory"
          ? memoryVerdict?.showTabDot === true
          : tab.id === "teamKeys"
            ? memoryVerdict?.summaryPaused === true
            : undefined,
      attentionLabel:
        (tab.id === "memory" || tab.id === "teamKeys") && memoryVerdict?.tabDotLabelKey
          ? formatMessage(memoryVerdict.tabDotLabelKey)
          : undefined,
      testId: `ai-hub-tab-${tab.id}`,
    }));
  const trailingSpec = visibleTabs.find((tab) => tab.slot === "trailing");
  const trailingTab: UnderlineTabItem<AiHubTabId> | undefined = trailingSpec
    ? {
        id: trailingSpec.id,
        to: trailingSpec.path,
        label: formatMessage(trailingSpec.labelKey),
        Icon: User,
        testId: `ai-hub-tab-${trailingSpec.id}`,
      }
    : undefined;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-ground" data-testid="ai-hub-route">
      <header
        data-testid="ai-hub-header"
        className="admin-head-edge flex min-w-0 shrink-0 flex-col gap-admin-head-gap border-b-0 bg-pane px-admin-body pt-3"
      >
        <div
          data-testid="ai-hub-title-row"
          className="flex min-h-control min-w-0 items-center justify-between gap-2"
        >
          <div className="flex min-w-0 items-center gap-2">
            <SidebarDrawerToggle />
            <h1 className="truncate text-title font-semibold text-ink">{AI_HUB_COPY.name}</h1>
          </div>
          <TryOnHeadSlot className="ms-auto" />
          {mayCreate ? (
            <Button asChild size="sm" className="shrink-0" data-testid="ai-hub-create-agent">
              <Link to={`${aiHubSection("agents").path}?create=1`}>
                <Plus aria-hidden="true" />
                {formatMessage("aiHub.overview.createAgent")}
              </Link>
            </Button>
          ) : null}
        </div>
        <UnderlineTabs
          label={formatMessage(AI_HUB_TABS_NAV_LABEL_KEY)}
          items={mainTabs}
          trailing={trailingTab}
          activeId={activeTab}
          testId="ai-hub-tabs"
        />
      </header>
      <div
        data-testid="ai-hub-body"
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto bg-ground p-admin-body"
      >
        <div
          data-testid="ai-hub-content"
          className="@container mx-auto flex w-full max-w-admin-max min-w-0 flex-col gap-4"
        >
          {/* 개요 맨 위 「챙길 것」(시안 10 H2, #6742): 탭의 점과 같은 기억 판정을 넘긴다. 줄이 0이면 아무것도 서지 않는다. */}
          {activeTab === "overview" ? <AiHubAttentionCard memoryVerdict={memoryVerdict} /> : null}
          {/* 같은 서버의 Hermes(ADR-0203 증보 2026-12-05, #6554): 개요 머리와 「모델과 키」 두 곳에만 세운다.
              운영자가 아니거나 서버에 선언이 없으면 아무것도 그리지 않는다. 처음 한 번 창도 여기서 뜬다.
              개요는 맨 위, 「모델과 키」는 표 · 키 다음 셋째 자리(시안 10 H4, #6741)라 그 탭에는 자리로 넘긴다. */}
          {activeTab === "overview" && showsCohostedHermesInAiHubTab(activeTab) ? (
            <CohostedAgentCard variant="overview" offline={offline} workspaceId={workspaceId} />
          ) : null}
          <Routes>
            <Route index element={<AiHubOverview />} />
            <Route path="accounts" element={<AiAccountsPane />} />
            <Route
              path="team-keys"
              element={
                <AiTeamKeysPane
                  {...pane}
                  cohosted={
                    showsCohostedHermesInAiHubTab(activeTab) ? (
                      <CohostedAgentCard surface="card" offline={offline} workspaceId={workspaceId} />
                    ) : null
                  }
                />
              }
            />
            <Route path="agents" element={<AiAgentsPane />} />
            <Route path="external/*" element={<AiExternalPane {...pane} />} />
            {memoryAvailable ? (
              <Route
                path="memory"
                element={
                  hash === "#agent-grants" && directory.isPending ? (
                    <Skeleton ready={false} rows={4} />
                  ) : hash === "#agent-grants" && isTeamMemoryAdminRole(role) ? (
                    <AgentTeamMemoryGrantsSection
                      key={workspaceId}
                      workspaceId={workspaceId}
                      role={role}
                      directory={directory.directory}
                      offline={offline}
                      fromAsk={state?.fromAgentAsk === true}
                    />
                  ) : (
                    <AiMemoryPane
                      offline={offline}
                      workspaceId={workspaceId}
                      memberId={session.member.id}
                      grantsPath={isTeamMemoryAdminRole(role) ? AGENT_MEMORY_PATH : undefined}
                    />
                  )
                }
              />
            ) : null}
            <Route path="*" element={<AiHubOverview />} />
          </Routes>
        </div>
      </div>
    </div>
  );
}

import { User } from "lucide-react";
import { Route, Routes, useLocation } from "react-router-dom";
import { UnderlineTabs, type UnderlineTabItem } from "@/design/ui/underline-tabs";
import { SidebarDrawerToggle } from "@/app/SidebarDrawerToggle";
import { useSession } from "@/app/session";
import {
  AI_HUB_COPY,
  AI_HUB_TABS_NAV_LABEL_KEY,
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
import { useMemoryNotice } from "@/features/memory/useMemory";
import { useDirectory } from "@/features/workspace/useWorkspace";
import { memberFor } from "@momo/core/features/workspace/directory";
import { useOffline } from "@/features/common/useOffline";
import { CohostedAgentCard } from "@/features/settings/CohostedAgentCard";
import { AiHubOverview } from "./AiHubOverview";
import { AiAccountsPane } from "./AiAccountsPane";
import { AiAgentsPane } from "./AiAgentsPane";
import { AiExternalPane } from "./AiExternalPane";
import { AiMemoryPane } from "./AiMemoryPane";
import { AiTeamKeysPane } from "./AiTeamKeysPane";

/**
 * 「AI」 허브 (AIH-3, #3393; 한 줄 밑줄 탭 · Hermes 카드 자리 · 기억 들머리는
 * ADR-0198 증보 3 · ADR-0203 증보 2026-12-05 · ADR-0196 D12 증보).
 *
 * 탭은 한 줄(`UnderlineTabs`): 개요 · 에이전트 · 모델과 키 · 외부 연결 · 기억 ┊ 내 도구(오른쪽 끝, 구분선과 사람 아이콘).
 * 서버가 팀 기억을 싣지 않으면 「기억」 탭이 접혀 다섯 칸이 되고 `/ai/memory`는 개요로 돌아간다.
 */
export function AiHubRoute() {
  const { workspaceId, session } = useSession();
  const formatMessage = useFormatMessage();
  const offline = useOffline();
  const directory = useDirectory(workspaceId);
  const mayCreate = canCreateAgentNow(
    !directory.isPending,
    session.member.kind,
    memberFor(directory.directory, session.member.id)?.role
  );
  const pane = { offline, workspaceId, memberId: session.member.id };
  const memorySurfaceProvided = isSurfaceProvided("teamMemory");
  const memoryNotice = useMemoryNotice(workspaceId, memorySurfaceProvided);
  const memoryAvailable = memorySurfaceProvided && !serverSaysAbsent(memoryNotice.error);
  const memoryVerdict =
    memoryAvailable && memoryNotice.data ? judgeAiMemoryStatus(memoryNotice.data) : null;
  const { pathname } = useLocation();
  const activeTab = resolveAiHubTab(pathname, { memoryProvided: memoryAvailable });
  const visibleTabs = aiHubTabs({ memoryProvided: memoryAvailable });
  const mainTabs: UnderlineTabItem<AiHubTabId>[] = visibleTabs
    .filter((tab) => tab.slot === "main")
    .map((tab) => ({
      id: tab.id,
      to: tab.path,
      label: formatMessage(tab.labelKey),
      attention: tab.id === "memory" ? memoryVerdict?.showTabDot === true : undefined,
      attentionLabel:
        tab.id === "memory" && memoryVerdict?.tabDotLabelKey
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
    <div className="flex min-w-0 flex-1 flex-col" data-testid="ai-hub-route">
      <header className="flex min-w-0 flex-col pt-2">
        <div className="flex min-w-0 items-center gap-2 px-4 pb-1">
          <SidebarDrawerToggle />
          <h1 className="text-body font-semibold text-ink">{AI_HUB_COPY.name}</h1>
        </div>
        <UnderlineTabs
          label={formatMessage(AI_HUB_TABS_NAV_LABEL_KEY)}
          items={mainTabs}
          trailing={trailingTab}
          activeId={activeTab}
          className="px-4"
          testId="ai-hub-tabs"
        />
      </header>
      <div className="flex min-w-0 flex-1 flex-col gap-6 overflow-y-auto p-4 sm:p-6">
        {/* 같은 서버의 Hermes(ADR-0203 증보 2026-12-05): 개요 머리와 「모델과 키」 두 곳에만 세운다.
            운영자가 아니거나 서버에 선언이 없으면 아무것도 그리지 않는다. 처음 한 번 창도 여기서 뜬다. */}
        {showsCohostedHermesInAiHubTab(activeTab) ? (
          <CohostedAgentCard offline={offline} workspaceId={workspaceId} />
        ) : null}
        <Routes>
          <Route index element={<AiHubOverview mayCreateAgent={mayCreate} />} />
          <Route path="accounts" element={<AiAccountsPane />} />
          <Route path="team-keys" element={<AiTeamKeysPane {...pane} />} />
          <Route path="agents" element={<AiAgentsPane />} />
          <Route path="external/*" element={<AiExternalPane {...pane} />} />
          {memoryAvailable ? (
            <Route
              path="memory"
              element={<AiMemoryPane offline={offline} workspaceId={workspaceId} />}
            />
          ) : null}
          <Route path="*" element={<AiHubOverview mayCreateAgent={mayCreate} />} />
        </Routes>
      </div>
    </div>
  );
}

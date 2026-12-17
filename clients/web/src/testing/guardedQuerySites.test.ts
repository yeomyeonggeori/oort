import ts from 'typescript';
import {expect, it} from 'vitest';
import {fileURLToPath} from 'node:url';
import {readdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';

// Freeze each existing caller and its call count. A new screen uses useGuardedQuery.
const raw = new Set(['useQuery', 'useInfiniteQuery']);

function calls(path: string, code: string): string[] {
  if (!/use(?:Infinite)?Query/.test(code)) return [];
  const file = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true);
  const names = new Map([...raw].map(name => [name, name]));
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const item of bindings.elements) {
      if (item.propertyName && raw.has(item.propertyName.text)) {
        names.set(item.name.text, item.propertyName.text);
      }
    }
  }

  function resolveHook(target: ts.Expression): string | undefined {
    if (ts.isParenthesizedExpression(target) || ts.isNonNullExpression(target) || ts.isAsExpression(target)) {
      return resolveHook(target.expression);
    }
    if (ts.isIdentifier(target)) return names.get(target.text);
    const name = ts.isPropertyAccessExpression(target) ? target.name.text
      : ts.isElementAccessExpression(target) && ts.isStringLiteralLike(target.argumentExpression)
        ? target.argumentExpression.text : undefined;
    return name && raw.has(name) ? name : undefined;
  }

  const hits: string[] = [];
  function visit(node: ts.Node, owner: string): void {
    if (ts.isFunctionDeclaration(node) && node.name) owner = node.name.text;
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isArrowFunction(node.initializer)) {
      owner = node.name.getText(file);
    }
    if (ts.isBindingElement(node) && node.propertyName && ts.isIdentifier(node.name)) {
      const key = ts.isComputedPropertyName(node.propertyName) ? node.propertyName.expression : node.propertyName;
      const name = ts.isStringLiteralLike(key) ? key.text
        : ts.isIdentifier(node.propertyName) ? node.propertyName.text : undefined;
      if (name && raw.has(name)) names.set(node.name.text, name);
    }
    if (ts.isExportSpecifier(node) && !node.isTypeOnly && !node.parent.parent.isTypeOnly) {
      const name = (node.propertyName ?? node.name).text;
      const hook = names.get(name);
      if (hook) hits.push('<export>.' + hook);
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const hook = resolveHook(node.initializer);
      if (hook) names.set(node.name.text, hook);
    }
    if (ts.isCallExpression(node)) {
      const hook = resolveHook(node.expression);
      if (hook) hits.push(owner + '.' + hook);
    }
    ts.forEachChild(node, child => visit(child, owner));
  }
  visit(file, '<module>');
  return hits;
}

function scan(root: string, rel = ''): string[] {
  return readdirSync(join(root, rel), {withFileTypes: true}).flatMap(entry => {
    const path = join(rel, entry.name);
    if (entry.isDirectory()) {
      return ['__tests__', 'testing'].includes(entry.name) ? [] : scan(root, path);
    }
    if (!/\.[cm]?[jt]sx?$/.test(path) || /\.(test|spec|d)\.[cm]?[jt]sx?$/.test(path)) return [];
    const hits = calls(path, readFileSync(join(root, path), 'utf8'));
    return hits.length ? [path + ' ' + hits.join(' ')] : [];
  });
}

it('counts aliases and namespace calls but ignores comments and guarded hooks', () => {
  expect(calls('new.tsx', `
    import {useQuery as read} from '@tanstack/react-query';
    function Screen() {
      // useInfiniteQuery()
      useGuardedQuery({});
      read({});
      rq.useInfiniteQuery({});
      rq['useQuery']({});
      const {useQuery: lookup} = rq;
      const more = rq.useInfiniteQuery;
      lookup({});
      (more)({});
    }
  `)).toEqual([
    'Screen.useQuery', 'Screen.useInfiniteQuery', 'Screen.useQuery',
    'Screen.useQuery', 'Screen.useInfiniteQuery',
  ]);
});

it('rejects raw re-exports and static string or template keys', () => {
  expect(calls('bridge.ts', `
    export {useQuery as useRaw} from '@tanstack/react-query';
    import {useInfiniteQuery as more} from '@tanstack/react-query';
    export {more as load};
  `)).toEqual(['<export>.useQuery', '<export>.useInfiniteQuery']);
  expect(calls('screen.ts', `
    const {'useQuery': read, [\`useInfiniteQuery\`]: more, ['useQuery']: lookup} = rq;
    read(); more(); lookup(); rq[\`useQuery\`]();
  `)).toEqual(['<module>.useQuery', '<module>.useInfiniteQuery', '<module>.useQuery', '<module>.useQuery']);
});

it('allows guarded exports, type exports and unrelated keys', () => {
  expect(calls('safe.ts', `
    export {useGuardedQuery as read} from './guarded';
    export type {useQuery} from './types';
    const {'useQueryClient': client, [\`useGuardedQuery\`]: safe} = rq;
    client(); safe(); rq[\`useQueryClient\`]();
  `)).toEqual([]);
});

it('limits raw queries to existing callers', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  expect(scan(root).sort()).toEqual([
    'app/QuickSwitcher.tsx QuickSwitcher.useQuery QuickSwitcher.useQuery',
    'features/agentHub/AgentHubRoute.tsx AgentHistorySection.useInfiniteQuery AgentRunDetailDialog.useQuery',
    'features/agentHub/AgentProviderPinSection.tsx PinPicker.useQuery PinPicker.useQuery PinPicker.useQuery',
    'features/agentHub/useAgentToolCatalog.ts useAgentToolCatalog.useQuery',
    'features/agents/MessageRunStatus.tsx RunExceptionRow.useQuery',
    'features/agents/WakeAgentButton.tsx WakeAgentButton.useQuery',
    'features/agents/useAgentLiveness.ts useAgentLiveness.useQuery',
    'features/agents/useRunLedger.ts useRunLedger.useQuery',
    'features/aiHub/AiAgentsPane.tsx AiAgentsPane.useQuery',
    'features/aiHub/AiHubAttention.tsx AiHubAttentionCard.useQuery',
    'features/aiHub/AiMemoryPane.tsx AiMemoryPane.useQuery',
    'features/aiHub/AiTeamKeysPane.tsx AiTeamKeysPane.useQuery AiTeamKeysPane.useQuery AiTeamKeysPane.useQuery AiTeamKeysPane.useQuery',
    'features/aiHub/CreateAgentFlow.tsx CreateAgentFlow.useQuery',
    'features/aiHub/MyPersonalKeysSection.tsx MyPersonalKeysSection.useQuery',
    'features/aiHub/PersonalKeysOperatorSection.tsx PersonalKeysOperatorSection.useQuery',
    'features/aiHub/TeamAiHelperCard.tsx TeamAiHelperCard.useQuery TeamAiHelperCard.useQuery',
    'features/aiHub/TeamAiNextStepCard.tsx TeamAiNextStepCard.useQuery TeamAiNextStepCard.useQuery TeamAiNextStepCard.useQuery TeamAiNextStepCard.useQuery',
    'features/aiHub/tools/MyToolsPane.tsx MyToolsPane.useQuery',
    'features/aiHub/useAiHubOverview.ts useAppsRead.useQuery useExternalReads.useQuery useExternalReads.useQuery useExternalReads.useQuery useAiHubOverview.useQuery useAiHubOverview.useQuery',
    'features/aiHub/useOverviewTools.ts useOverviewToolsInput.useQuery',
    'features/channels/ChannelBrowseDialog.tsx ChannelBrowsePanel.useInfiniteQuery',
    'features/channels/ChannelPreviewScreen.tsx ChannelPreviewScreen.useQuery',
    'features/channels/useChannelMemberNow.ts useChannelMemberNow.useQuery',
    'features/chat/AiConnectCard.tsx AiConnectSuggestion.useQuery TeamSection.useQuery',
    'features/chat/useDmDeliveryHint.ts useDmDeliveryHint.useQuery',
    'features/chat/usePersonalCall.ts useCallReadiness.useQuery useCallReadiness.useQuery useCallReadiness.useQuery',
    'features/cliLogin/CliConsentRoute.tsx ConsentBody.useQuery',
    'features/github/githubQueries.ts useGithubOverview.useQuery useGithubAppStatus.useQuery useUnlinkedInstallations.useQuery',
    'features/hostedAgents/DmApprovalSection.tsx DmApprovalSection.useQuery',
    'features/hostedAgents/ExternalAgentDoor.tsx Door.useQuery',
    'features/hostedAgents/FirstMentionOnboarding.tsx FirstMentionOnboarding.useQuery',
    'features/hostedAgents/GrokBotInvite.tsx GrokBotInvite.useQuery',
    'features/hostedAgents/HostedAgentWizard.tsx HostedWizardBody.useQuery HostedWizardBody.useQuery HostedWizardBody.useQuery',
    'features/hostedAgents/HostedConnectionSection.tsx HostedConnectionSection.useQuery HostedConnectionSection.useQuery',
    'features/hostedAgents/OAuthConsentRoute.tsx ConsentBody.useQuery ConsentBody.useQuery',
    'features/hostedAgents/PersonalAssistantsList.tsx PersonalAssistantsList.useQuery',
    'features/hostedAgents/SeatRequestDialog.tsx SeatRequestPanel.useQuery',
    'features/hostedAgents/personalRegistration.ts useExternalAgentEntry.useQuery',
    'features/hostedAgents/seatRequests.ts useOwnHostedSeatRequests.useQuery',
    'features/inbox/InboxDetail.tsx useContextMessages.useQuery',
    'features/inbox/useInbox.ts useApprovalPage.useQuery',
    'features/inbox/useMailbox.ts useInboxSurface.useQuery useMailbox.useInfiniteQuery',
    'features/memory/useMemory.ts useMemorySettings.useQuery useMemoryNotice.useQuery useMissedDigests.useQuery useMemoryReceipt.useQuery useRunProposals.useQuery useEvidenceMessages.useQuery useMemoryItemList.useInfiniteQuery useMemoryItem.useQuery useMemoryItemEvents.useQuery useDecisionTimelineItems.useInfiniteQuery useAgentTeamMemoryGrants.useQuery',
    'features/notifications/useServerPause.ts useServerPause.useQuery',
    'features/onboarding/OwnerOnboarding.tsx OwnerOnboarding.useQuery',
    'features/onboarding/TeamAiStage.tsx TeamAiStage.useQuery',
    'features/plugins/PluginAppLogin.tsx PluginAppLogin.useQuery PluginAppLogin.useQuery',
    'features/plugins/PluginSection.tsx PluginSection.useQuery PluginSection.useQuery',
    'features/plugins/useInstallAvailability.ts useInstallAvailability.useQuery',
    'features/reminders/useReminders.ts useReminders.useQuery',
    'features/routing/AgentProfileDialog.tsx AgentUsageFact.useQuery',
    'features/routing/capability.ts useAllowedModelsQuery.useQuery useRoutingCapability.useQuery',
    'features/routing/useAgentProfile.ts useAgentProfile.useQuery',
    'features/routing/useExecutionTier.ts useExecutionTierAxis.useQuery',
    'features/scheduled/useScheduled.ts useScheduled.useQuery',
    'features/search/useMessageSearch.ts useMessageSearch.useInfiniteQuery',
    'features/settings/AgentCredentialsSection.tsx AgentCredentialsSection.useQuery',
    'features/settings/AgentInitiativeSetting.tsx AgentInitiativeSetting.useQuery AgentInitiativeSetting.useQuery',
    'features/settings/AgentUsage.tsx useAgentUsage.useQuery',
    'features/settings/AiLinkChain.tsx AiLinkChain.useQuery',
    'features/settings/AiLinkSection.tsx TeamBoard.useQuery TeamBoard.useQuery',
    'features/settings/AiMyAccountsSection.tsx MyAccountRows.useQuery',
    'features/settings/CohostedAgentCard.tsx CohostedAgentCard.useQuery CardBody.useQuery OverviewHeroBody.useQuery OverviewHeroBody.useQuery',
    'features/settings/CohostedModelSection.tsx useCohostedModels.useQuery',
    'features/settings/DevAccessList.tsx DevAccessList.useQuery',
    'features/settings/DevAccessSection.tsx DevAccessSection.useQuery',
    'features/settings/DeviceKeysBlock.tsx DeviceKeysBlock.useQuery DeviceKeysBlock.useQuery PhoneKeyRow.useQuery',
    'features/settings/EventSubscriptionSection.tsx EventSubscriptionSection.useQuery',
    'features/settings/InviteSection.tsx InviteSection.useQuery InviteSection.useQuery',
    'features/settings/LinkedDevicesList.tsx LinkedDevicesList.useQuery',
    'features/settings/MemberRegistrationSetting.tsx MemberRegistrationSetting.useQuery MemberRegistrationSetting.useQuery',
    'features/settings/ModelLoginPanel.tsx ModelLoginPanel.useQuery CohostedModelLogin.useQuery',
    'features/settings/NotificationRulesSection.tsx NotificationRulesSection.useQuery',
    'features/settings/PhoneDelayRow.tsx PhoneDelayRow.useQuery',
    'features/settings/ProviderQuotaBlock.tsx ProviderQuotaBlock.useQuery',
    'features/settings/TeamAiLimitsSection.tsx TeamAiLimitsSection.useQuery',
    'features/settings/TeamAiSetting.tsx TeamAiSetting.useQuery TeamAiSetting.useQuery',
    'features/settings/TeamUnlinkDialog.tsx TeamUnlinkDialogOpen.useQuery',
    'features/settings/ThisMacHostBlock.tsx ThisMacHostBlock.useQuery',
    'features/settings/UsageSection.tsx UsageSection.useQuery',
    'features/settings/WebhookDetailPanel.tsx WebhookDetailPanel.useQuery',
    'features/settings/WebhookSection.tsx WebhookSection.useQuery WebhookSection.useQuery WebhookSection.useQuery',
    'features/settings/WorkspaceSection.tsx WorkspaceUnfurlSetting.useQuery WorkspaceSection.useQuery',
    'features/settings/workHostsQuery.ts useWorkHosts.useQuery',
    'features/settings/workTierPolicy.tsx MyTierPolicySection.useQuery WorkspaceTierPolicySection.useQuery',
    'features/sidebar/PauseBanner.tsx PauseBanner.useQuery',
    'features/sidebar/Sidebar.tsx Sidebar.useQuery',
    'features/sidebar/useSidebarPrefs.ts useSidebarPrefs.useQuery',
    'features/timeline/TeamAiDelegationTail.tsx useRunSpent.useQuery',
    'features/timeline/ThreadPanel.tsx ThreadPanelFrame.useQuery ThreadPanelFrame.useQuery',
    'features/timeline/appsTail.ts useAppsTailContext.useQuery useAppsTailContext.useQuery useAppNotice.useQuery',
    'features/welcome/FirstAgentStage.tsx FirstAgentStage.useQuery FirstAgentStage.useQuery',
    'features/welcome/StartCards.tsx AiCardAction.useQuery',
    'features/welcome/SubscriptionAgentEntry.tsx useSubscriptionEntryState.useQuery',
    'features/welcome/useOnboardingCallReadiness.ts useOnboardingCallReadiness.useQuery useOnboardingCallReadiness.useQuery useOnboardingCallReadiness.useQuery useOnboardingCallReadiness.useQuery useOnboardingCallReadiness.useQuery useOnboardingCallReadiness.useQuery',
    'features/work/signedWork.ts useHumanControlSigning.useQuery usePermissionPreviewGate.useQuery',
    'features/work/useWorkSessions.ts useWorkSessions.useQuery useWorkHosts.useQuery useSessionEvents.useQuery useChannelSessionReports.useQuery useSessionVerification.useQuery',
    'features/workItems/WorkItemActivity.tsx WorkItemActivity.useInfiniteQuery',
    'features/workItems/WorkItemDetailRoute.tsx WorkItemDetailRoute.useQuery',
    'features/workItems/WorkItemMenus.tsx useRights.useQuery',
    'features/workItems/WorkItemsRoute.tsx useWorkItemPages.useInfiniteQuery',
    'features/workTab/jobs/useWorkJobs.ts useWorkJobsList.useInfiniteQuery',
    'features/workTab/teamBoard/useTeamBoard.ts useTeamBoardList.useInfiniteQuery useTeamBoardItem.useQuery',
    'features/workspace/useWorkspace.ts useRoleLabels.useQuery useDirectory.useQuery useChannels.useQuery useReadStates.useQuery',
    'features/workstreams/useWorkstreams.ts useWorkstreams.useQuery useWorkstream.useQuery useWorkstreamRuns.useQuery useSessionWorkstream.useQuery',
  ]);
});

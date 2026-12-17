import * as ts from 'typescript';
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
  const root = join(__dirname, '../src');
  const app = calls('App.tsx', readFileSync(join(root, '../App.tsx'), 'utf8'));
  expect(app).toEqual([]);
  expect(scan(root).sort()).toEqual([
    'features/agents/AgentUsage.tsx useAgentUsage.useQuery',
    'features/agents/MessageRunStatus.tsx QueuedExceptionRow.useQuery',
    'features/agents/RequestThinkingLine.tsx ThinkingBody.useQuery',
    'features/agents/RunLedgerSheet.tsx SheetBody.useQuery',
    'features/agents/queries.ts useAgentProfile.useQuery useAllowedAgentModels.useQuery useWorkSessions.useQuery useWorkHosts.useQuery',
    'features/agents/useAgentLiveness.ts useAgentLiveness.useQuery',
    'features/aiConnect/AiConnectCard.tsx AiConnectTeamSection.useQuery',
    'features/channelBrowse/useChannelBrowse.ts useChannelBrowseList.useInfiniteQuery useHomeBrowseCandidates.useQuery useChannelPreviewQuery.useQuery',
    'features/conversation/AiConnectSuggestion.tsx AiConnectSuggestion.useQuery',
    'features/conversation/appsTail.ts useAppsTailContext.useQuery useAppsTailContext.useQuery useAppNotice.useQuery',
    'features/conversation/useDmDeliveryHint.ts useDmDeliveryHint.useQuery',
    'features/conversation/usePendingApprovals.ts usePendingApprovalLedger.useQuery usePendingApprovalLedgerKeeper.useQuery',
    'features/deviceKey/useDeviceKey.ts useDeviceKey.useQuery useDeviceKey.useQuery',
    'features/hostedAgents/queries.ts useHostedConnections.useQuery useHostedConnection.useQuery useRegistrationEnabled.useQuery useOwnHostedSeatRequests.useQuery',
    'features/inbox/useInbox.ts useNeedsAction.useQuery',
    'features/inbox/useMailbox.ts useInboxSurface.useQuery useMailbox.useInfiniteQuery',
    'features/memory/agentGrantsQueries.ts useAgentTeamMemoryGrants.useQuery',
    'features/memory/queries.ts useMemorySettings.useQuery useMissedDigests.useQuery useRunMemoryReceipt.useQuery useRunMemoryProposals.useQuery useProposalEvidenceText.useQuery',
    'features/plugins/queries.ts usePluginCatalog.useQuery usePluginDetail.useQuery',
    'features/profile/TeamAiHelperSettings.tsx useTeamAiHelperEntry.useQuery TeamAiHelperSettingsPage.useQuery',
    'features/profile/TeamAiLimitsSettings.tsx TeamAiLimitsSettingsPage.useQuery',
    'features/profile/devTools.ts useDevAccessPolicy.useQuery useMyDevCredentials.useQuery',
    'features/profile/selfStatus.ts usePauseNotifications.useQuery usePushKinds.useQuery',
    'features/search/useSearchWiring.ts useSearchWiring.useInfiniteQuery',
    'features/webhooks/queries.ts useIncomingAddresses.useQuery useIncomingAddressReceipts.useQuery useOutgoingNotifications.useQuery useOutgoingNotificationDeliveries.useQuery',
    'features/work/SignedWorkControls.tsx useSigningFlag.useQuery usePermissionPreviewGate.useQuery',
    'features/work/jobs/useWorkJobs.ts useWorkJobsList.useInfiniteQuery',
    'features/work/queries.ts useWorkSessionEvents.useQuery',
    'features/work/teamBoard/useTeamBoard.ts useTeamBoardList.useInfiniteQuery useTeamBoardItem.useQuery',
    'features/workItemDetail/useWorkItemDetail.ts useWorkItem.useQuery useWorkItemEvents.useQuery',
    'features/workItems/useWorkItems.ts useWorkItemsGroup.useInfiniteQuery',
    'features/workspace/queries.ts useRoleLabels.useQuery useWorkspaceIdentity.useQuery useDirectory.useQuery useChannels.useQuery useReadStates.useQuery',
    'shell/AskMacSheet.tsx SheetBody.useQuery',
  ]);
});

import {projectQueryKeys} from '@momo/core/features/projects/api';
import {
  canStopPane, isPaneChange, listProjectGroups, mergePanes, paneProjects, paneView, readPanes, saveOrderedGroup, stopPane,
  type GroupChange, type PaneRow,
} from '@momo/core/features/projects/panes';
import {execution, PaneStops} from '@momo/core/features/projects/paneStops';
import {useQueryClient} from '@tanstack/react-query';
import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {AppState} from 'react-native';

import {DeviceKeyError} from '../../deviceKey/native';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {haptics} from '../../lib/haptics';
import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {useRealtime} from '../../realtime/RealtimeProvider';
import {boundRequest} from '../../session/boundSend';
import {useSession} from '../../session/useSession';
import {agentKeys, useWorkHosts} from '../agents/queries';
import {useOnline} from '../inbox/useOnline';
import {useProjectList} from '../workItems/useWorkItems';
import {phoneStopSignature} from './phoneStop';

const reading = {retry: false, keepPrevious: true, refetchOnWindowFocus: false} as const;

// Lives above the pager so leaving a detail or switching tabs cannot discard a stop.
export function useProjectPanes(enabled: boolean) {
  const {workspaceId: ws, member} = useSession();
  const me = member.id;
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  const {rail, subscriptionsWanted, status} = useRealtime();
  const online = useOnline();
  const {stops, paneKey, groupKey} = useMemo(() => ({
    stops: new PaneStops(), paneKey: ['project-panes', ws, me], groupKey: ['project-groups', ws, me],
  }), [ws, me]);
  const remote = useGuardedCachedQuery({
    ...reading, enabled, queryKey: paneKey, refetchOnMount: 'always',
    queryFn: async () => ({...await readPanes(ws), readAt: performance.now()}),
  });
  const available = enabled && remote.data !== undefined && !remote.denied;
  const list = useProjectList({enabled: available});
  const groups = useGuardedCachedQuery({
    ...reading, enabled: available, queryKey: groupKey, queryFn: () => listProjectGroups(ws),
  });
  const offered = available && !list.denied && !groups.denied;
  const projects = useMemo(() => offered ? paneProjects(list.data ?? [], me) : [], [offered, list.data, me]);
  const source = remote.data?.panes;
  const merged = useMemo(() => offered && source ? mergePanes(source, [], new Set(projects.map(p => p.id))) : [], [offered, projects, source]);
  const hosts = useWorkHosts(ws, merged.length > 0, 30_000);
  const refreshPanes = useCallback(() => {
    void client.invalidateQueries({queryKey: paneKey});
  }, [client, paneKey]);
  const [verifiedAt, setVerifiedAt] = useState(0);
  const refresh = useCallback(() => {
    const askedAt = Date.now();
    void client.invalidateQueries({queryKey: paneKey}, {throwOnError: true}).then(() => {
      if ((client.getQueryState(paneKey)?.dataUpdatedAt ?? 0) >= askedAt) setVerifiedAt(askedAt);
    }).catch(() => {});
    for (const queryKey of [projectQueryKeys.list(ws), groupKey, agentKeys.workHosts(ws)]) {
      void client.invalidateQueries({queryKey});
    }
  }, [client, paneKey, groupKey, ws]);

  const snapshot = useSyncExternalStore(stops.subscribe, stops.snapshot);
  useEffect(() => stops.reconcile(merged, source, hosts.dataUpdatedAt, verifiedAt),
    [stops, snapshot, merged, source, hosts.dataUpdatedAt, verifiedAt]);
  useEffect(() => stops.watch(refreshPanes), [stops, snapshot, refreshPanes]);
  const [selection, select] = useState<string | null>(null);
  const view = paneView(stops.visible(merged), hosts.data, selection);
  const waiting = view.panes.some(p => p.state !== 'running');
  useEffect(() => {
    if (!waiting || !online) return;
    const poll = setInterval(() => {
      if (AppState.currentState === 'active') refreshPanes();
    }, 10_000);
    return () => clearInterval(poll);
  }, [waiting, online, refreshPanes]);

  useEffect(() => {
    if (!offered || !subscriptionsWanted || !rail?.subscribePersonal) return;
    return rail.subscribePersonal(me, {
      onFrame: frame => { if (isPaneChange(frame)) refreshPanes(); },
      onResync: refresh,
    });
  }, [offered, subscriptionsWanted, rail, me, refresh, refreshPanes]);
  const last = useRef(status);
  useEffect(() => {
    if (enabled && last.current !== 'connected' && status === 'connected') refresh();
    last.current = status;
  }, [enabled, status, refresh]);
  useEffect(() => {
    if (!enabled) return;
    const sub = AppState.addEventListener('change', state => { if (state === 'active') refresh(); });
    return () => sub.remove();
  }, [enabled, refresh]);

  const [saving, setSaving] = useState(false);
  const [writeError, setWriteError] = useState(false);
  const writing = useRef(false);
  const save = async (id: string | null, change: GroupChange) => {
    if (writing.current || !online || !groups.data || !offered) return false;
    writing.current = true;
    setSaving(true);
    setWriteError(false);
    try {
      await saveOrderedGroup(ws, groups.data, id, change, boundRequest());
      await groups.refetch();
      return true;
    } catch {
      setWriteError(true);
      void groups.refetch();
      return false;
    } finally {
      writing.current = false;
      setSaving(false);
    }
  };

  // A biometric prompt can outlive the selection, its permissions, or even the account.
  const live = useRef<{panes: PaneRow[]; source: typeof source} | null>(null);
  useLayoutEffect(() => {
    live.current = online ? {panes: view.panes, source} : null;
    return () => { live.current = null; };
  }, [view.panes, source, online]);
  const pending = useRef<string | null>(null);
  const [signing, setSigning] = useState<string | null>(null);
  const [signError, setSignError] = useState<string | null>(null);
  const stop = async (pane: PaneRow) => {
    const key = execution(pane);
    if (pending.current || !remote.data || !canStopPane(pane, !online)) return;
    pending.current = key;
    setSigning(key);
    setSignError(null);
    haptics.event('deleteConfirmed');
    try {
      const ask = boundRequest();
      const clientRequestId = crypto.randomUUID();
      const humanSignature = await phoneStopSignature(ws, me, pane, clientRequestId, remote.data, ask, formatMessage('workItems.panes.question'));
      const target = live.current?.panes.find(p => execution(p) === key && p.hostId === pane.hostId && p.projectId === pane.projectId);
      // Activity received during the prompt predates the stop, so it cannot confirm it.
      const version = live.current?.source?.find(p => execution(p) === key)?.version;
      if (!target || version === undefined || !canStopPane(target, false)) return;
      const result = await stops.submit(target, version, () => stopPane(ws, target.id,
        {generation: target.generation, clientRequestId}, {ask, humanSignature}), refreshPanes);
      if (result === 'failed') haptics.warning();
    } catch (error) {
      if (error instanceof DeviceKeyError && error.code === 'DEVICE_KEY_CANCELLED') return;
      setSignError(key);
      haptics.warning();
    } finally {
      pending.current = null;
      setSigning(null);
    }
  };

  return {
    ...view, offered, projects, groups: groups.data ?? [], select, online, refresh, save, saving, writeError, stop, signing, signError,
    ready: offered && list.data !== undefined && groups.data !== undefined,
    busy: remote.isFetching || hosts.isFetching || list.isFetching || groups.isFetching,
    error: remote.isError || list.isError || groups.isError,
  };
}
export type PhoneProjects = ReturnType<typeof useProjectPanes>;

import { createContext, createElement, Fragment, lazy, Suspense, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { projectQueryKeys } from "@momo/core/features/projects/api";
import { isPaneChange, listPanes, listProjectGroups, mergePanes, paneDevices, saveProjectGroup, type GroupChange } from "@momo/core/features/projects/panes";
import { useSession } from "@/app/session";
import { useOffline } from "@/features/common/useOffline";
import { useWorkHosts, WORK_HOSTS_QUERY_KEY } from "@/features/settings/workHostsQuery";
import { useLocalPanes } from "@/features/workbench/local/runningPanes";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { usePaneStops } from "./usePaneStops";
import { useProjectList } from "./useProjects";

const paneKey = (ws: string, me: string) => ["project-panes", ws, me] as const;
const groupKey = (ws: string, me: string) => ["project-groups", ws, me] as const;
const reading = { retry: false, keepPrevious: true, refetchOnWindowFocus: "always" } as const;

function usePaneModel(enabled: boolean) {
  const { workspaceId: ws, session, realtime, connStatus } = useSession();
  const me = session.member.id;
  const client = useQueryClient();
  const offline = useOffline();
  const local = useLocalPanes();
  const remote = useGuardedCachedQuery({
    ...reading, enabled, queryKey: paneKey(ws, me), queryFn: () => listPanes(ws),
    refetchOnMount: "always",
    refetchInterval: (q) => q.state.data?.some((p) => p.state !== "running") ? 30_000 : false,
  });
  // Gate the rest on GET /panes. Older servers need no project or host probes.
  const available = enabled && remote.data !== undefined;
  const list = useProjectList(ws, available);
  const groups = useGuardedCachedQuery({
    ...reading, enabled: available, queryKey: groupKey(ws, me), queryFn: () => listProjectGroups(ws),
  });
  const denied = !enabled || remote.denied || list.query.denied || groups.denied;
  const projects = denied ? [] : (list.projects ?? []).filter((p) => !p.archived && (!p.personalOwnerId || p.personalOwnerId === me));
  const allowed = new Set(projects.map((p) => p.id));
  const merged = available && !denied ? mergePanes(remote.data, local, allowed) : [];
  const hosts = useWorkHosts(ws, merged.some((p) => !p.here));
  // Presence only, never registry names, keys or other devices in the chooser.
  const down = new Set(hosts.data?.filter((h) => h.online === false || h.revokedAtMs != null).map((h) => h.id));
  const refreshPanes = useCallback(() => {
    void client.invalidateQueries({ queryKey: paneKey(ws, me) });
  }, [client, ws, me]);
  const [resyncAt, setResyncAt] = useState(0);
  const refresh = useCallback(() => {
    setResyncAt(Date.now());
    refreshPanes();
    for (const queryKey of [projectQueryKeys.list(ws), groupKey(ws, me), WORK_HOSTS_QUERY_KEY(ws)]) {
      void client.invalidateQueries({ queryKey });
    }
  }, [refreshPanes, client, ws, me]);
  const verifiedAt = remote.isSuccess && remote.dataUpdatedAt >= resyncAt ? resyncAt : 0;
  const { stop, visible } = usePaneStops(ws, merged, remote.data, refreshPanes, hosts.dataUpdatedAt, verifiedAt);
  const devices = paneDevices(visible);
  const panes = visible.map((p) => ({
    ...p,
    hostAlias: devices.get(p.hostId ?? "")!,
    offline: !p.here && (p.refused || down.has(p.hostId ?? "")),
  }));

  const [selection, select] = useState<string | null>(null);
  const device = selection !== null && devices.has(selection) ? selection : null;
  const filtered = device === null ? panes : panes.filter((p) => (p.hostId ?? "") === device);

  useEffect(() => {
    if (!available || !realtime?.subscribePersonal) return;
    return realtime.subscribePersonal(me, {
      onFrame: (frame) => { if (isPaneChange(frame)) refreshPanes(); },
      onResync: refresh,
    });
  }, [available, realtime, me, refresh, refreshPanes]);
  const last = useRef(connStatus);
  useEffect(() => {
    if (enabled && last.current !== "connected" && connStatus === "connected") refresh();
    last.current = connStatus;
  }, [enabled, connStatus, refresh]);

  const [saving, setSaving] = useState(false);
  const [writeError, setWriteError] = useState(false);
  const save = async (id: string | null, change: GroupChange) => {
    if (saving || offline || !groups.data || denied) return false;
    setSaving(true);
    setWriteError(false);
    try {
      const moved = await saveProjectGroup(ws, id, change);
      // Position is per group. Move the intervening rows too so no ties remain.
      if (change.position !== undefined) {
        const rest = groups.data.filter((g) => g.id !== moved);
        for (const [i, group] of rest.entries()) {
          const position = i < change.position ? i : i + 1;
          if (position !== group.position) {
            await saveProjectGroup(ws, group.id, { position, clientRequestId: crypto.randomUUID() });
          }
        }
      }
      await groups.refetch();
      return true;
    } catch {
      setWriteError(true);
      void groups.refetch();
      return false;
    } finally {
      setSaving(false);
    }
  };

  return {
    available: available && !denied, denied, projects, groups: groups.data ?? [], panes, filtered, device, devices, select,
    ready: available && list.projects !== undefined && groups.data !== undefined,
    error: remote.isError || list.query.isError || groups.isError,
    busy: remote.isFetching || hosts.isFetching || list.query.isFetching || groups.isFetching,
    offline, stop, refresh, save, saving, writeError,
  };
}

export type PaneModel = ReturnType<typeof usePaneModel>;
export type PaneRow = PaneModel["panes"][number];
const Context = createContext<PaneModel | null>(null);
export const useProjectPanes = () => useContext(Context);

export function ProjectPanesProvider({ children, enabled = true }: { children: ReactNode; enabled?: boolean }) {
  const value = usePaneModel(enabled);
  return createElement(Context.Provider, { value }, children);
}

// Keep the bridge mounted in the shell, even while the project or work tab
// owns the one display surface for this PTY.
const LocalPanesBridge = lazy(() => import("../workbench/agent/ConnectedTerminalDock")
  .then((m) => ({ default: m.LocalPanesBridge })));

export function ProjectDockSlot({ children, localTerminal = false }: { children: ReactNode; localTerminal?: boolean }) {
  const { pathname, search } = useLocation();
  const params = new URLSearchParams(search);
  const model = useProjectPanes();
  const attached = pathname === "/work" && params.get("view") === "panes" && model?.ready &&
    model.panes.some((p) => p.here && p.id === params.get("pane") && p.projectId === params.get("project"));
  return createElement(Fragment, null,
    localTerminal && createElement(Suspense, { fallback: null }, createElement(LocalPanesBridge)),
    !attached && children,
  );
}

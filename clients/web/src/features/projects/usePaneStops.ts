import { useEffect, useState, useSyncExternalStore } from "react";
import { stopPane, type RemotePane, type RunningPane } from "@momo/core/features/projects/panes";
import { execution, PaneStops } from "@momo/core/features/projects/paneStops";
import { endLocalPane } from "@/features/workbench/local/runningPanes";

export { execution };

export function usePaneStops(ws: string, panes: readonly RunningPane[], remote: readonly RemotePane[] | undefined,
  refresh: () => void, hostsUpdated: number, verifiedAt: number) {
  const [stops] = useState(() => new PaneStops());
  const snapshot = useSyncExternalStore(stops.subscribe, stops.snapshot);
  useEffect(() => stops.reconcile(panes, remote, hostsUpdated, verifiedAt), [stops, snapshot, panes, remote, hostsUpdated, verifiedAt]);
  useEffect(() => stops.watch(refresh), [stops, snapshot, refresh]);

  const stop = (pane: RunningPane) => {
    const version = pane.here ? undefined : remote?.find((p) => execution(p) === execution(pane))?.version;
    return stops.submit(pane, version, async () => {
      if (pane.here) return await endLocalPane(pane.id) === "ended" ? "ended" : "failed";
      return stopPane(ws, pane.id, { generation: pane.generation, clientRequestId: crypto.randomUUID() });
    }, refresh);
  };
  return { stop, visible: stops.visible(panes) };
}

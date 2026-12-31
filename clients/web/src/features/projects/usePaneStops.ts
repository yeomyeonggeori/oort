import { useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "@momo/core/lib/api";
import { PANE_STOP_MS, stopPane, type RemotePane, type RunningPane } from "@momo/core/features/projects/panes";
import { endLocalPane } from "@/features/workbench/local/runningPanes";

export const execution = (pane: RunningPane) => pane.id + "/" + pane.generation;

type Stop = { state: "stopping" | "checking"; until: number; version?: number }
  | { state: "ended" | "failed" | "offline" };

export function usePaneStops(ws: string, panes: readonly RunningPane[], remote: readonly RemotePane[] | undefined,
  refresh: () => void, hostsUpdated: number, verifiedAt: number) {
  // The shell owns deadlines, including those first seen on another device.
  // Reading the same row again must not restart its 30 seconds.
  const [stops, setStops] = useState(new Map<string, Stop>());
  const inFlight = useRef(new Set<string>());
  const versions = useMemo(() => new Map(remote?.map((p) => [execution(p), p.version])), [remote]);
  const offlineAt = useRef(new Map<string, number>());
  const update = (key: string, value: Stop) => setStops((old) => new Map(old).set(key, value));

  useEffect(() => {
    const next = new Map(stops);
    const live = new Set(panes.map(execution));
    let changed = false;
    for (const [key, stop] of stops) {
      if (!live.has(key) || (stop.state === "offline" && hostsUpdated > (offlineAt.current.get(key) ?? 0))) {
        next.delete(key);
        offlineAt.current.delete(key);
        changed = true;
      }
    }
    for (const pane of panes) {
      const key = execution(pane);
      const stop = stops.get(key);
      if (pane.state === "stopping" && stop?.state !== "stopping" && stop?.state !== "checking" && stop?.state !== "ended") {
        next.set(key, { state: "stopping", until: Date.now() + PANE_STOP_MS });
        changed = true;
      } else if ((stop?.state === "stopping" || stop?.state === "checking") && pane.state !== "stopping") {
        // A running row from before submission cannot acknowledge a stop.
        const newer = stop.version !== undefined && (versions.get(key) ?? 0) > stop.version;
        // If a stop never arrived, the server's version can stay unchanged. A fresh
        // running row on a post-expiry reconnect also resolves that uncertainty.
        const reconnected = !pane.here && stop.state === "checking" && verifiedAt >= stop.until;
        if (pane.state === "checking" || newer || reconnected || (stop.version === undefined && !inFlight.current.has(key))) {
          next.delete(key);
          changed = true;
        }
      }
    }
    if (changed) setStops(next);
  }, [panes, stops, versions, hostsUpdated, verifiedAt]);

  useEffect(() => {
    let first = Infinity;
    for (const stop of stops.values()) if (stop.state === "stopping") first = Math.min(first, stop.until);
    if (!Number.isFinite(first)) return;
    const timer = setTimeout(() => {
      setStops((old) => {
        const next = new Map(old);
        for (const [key, stop] of old) {
          if (stop.state === "stopping" && stop.until <= Date.now()) next.set(key, { ...stop, state: "checking" });
        }
        return next;
      });
      refresh();
    }, Math.max(0, first - Date.now()));
    return () => clearTimeout(timer);
  }, [stops, refresh]);

  const stop = async (pane: RunningPane) => {
    const key = execution(pane);
    if (pane.state !== "running" || inFlight.current.has(key)) return;
    inFlight.current.add(key);
    const until = Date.now() + PANE_STOP_MS;
    const version = pane.here ? undefined : versions.get(key);
    update(key, { state: "stopping", until, version });
    try {
      if (pane.here) {
        const result = await endLocalPane(pane.id);
        update(key, { state: result === "ended" ? "ended" : "failed" });
      } else {
        const receipt = await stopPane(ws, pane.id, { generation: pane.generation, clientRequestId: crypto.randomUUID() });
        setStops((old) => {
          const current = old.get(key);
          return current?.state === "stopping"
            ? new Map(old).set(key, { ...current, until: Math.min(until, Date.now() + receipt.expiresInMs) }) : old;
        });
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && error.code === "pane_offline") {
        offlineAt.current.set(key, Date.now());
        update(key, { state: "offline" });
      } else if (pane.here || (error instanceof ApiError && error.status >= 400 && error.status < 500)) {
        update(key, { state: "failed" });
      }
      // A lost receipt may still have reached the host. Keep observing, never replay it.
    } finally {
      inFlight.current.delete(key);
      refresh();
    }
  };

  return {
    stop,
    visible: panes.flatMap((pane) => {
      const status = stops.get(execution(pane))?.state;
      if (status === "ended") return [];
      const state: RunningPane["state"] = pane.state === "checking" || status === "checking" ? "checking"
        : status === "stopping" ? "stopping" : pane.state;
      return [{ ...pane, state, refused: status === "offline", failed: status === "failed" }];
    }),
  };
}

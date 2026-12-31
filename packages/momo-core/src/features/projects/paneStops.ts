import { ApiError } from "../../lib/api";
import { PANE_STOP_MS, type ObservedPane, type RemotePane, type RunningPane } from "./panes";

export const execution = (pane: RunningPane) => pane.id + "/" + pane.generation;
type Stop = { state: "stopping" | "checking"; until: number; version?: number }
  | { state: "ended" | "failed" } | { state: "offline"; at: number };
type Result = "ended" | "failed" | "cancelled" | { expiresInMs: number };

/** One subscription per signed-in shell. Neither navigation nor list refresh restarts a deadline. */
export class PaneStops {
  private stops = new Map<string, Stop>();
  private inFlight = new Set<string>();
  private listeners = new Set<() => void>();
  snapshot = (): ReadonlyMap<string, Stop> => this.stops;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(key: string, value?: Stop) {
    this.stops = new Map(this.stops);
    if (value) this.stops.set(key, value);
    else this.stops.delete(key);
    this.listeners.forEach((notify) => notify());
  }

  reconcile(panes: readonly RunningPane[], remote: readonly RemotePane[] | undefined, hostsUpdated: number, verifiedAt: number) {
    const live = new Set(panes.map(execution));
    const versions = new Map(remote?.map((p) => [execution(p), p.version]));
    for (const [key, stop] of this.stops) {
      if (!live.has(key) || (stop.state === "offline" && hostsUpdated > stop.at)) this.update(key);
    }
    for (const pane of panes) {
      const key = execution(pane);
      const stop = this.stops.get(key);
      if (pane.state === "stopping" && stop?.state !== "stopping" && stop?.state !== "checking" && stop?.state !== "ended") {
        this.update(key, { state: "stopping", until: Date.now() + PANE_STOP_MS });
      } else if ((stop?.state === "stopping" || stop?.state === "checking") && pane.state !== "stopping") {
        // A stale running row cannot acknowledge a stop. After expiry, a reconnect
        // also resolves a lost request whose version never advanced.
        const newer = stop.version !== undefined && (versions.get(key) ?? 0) > stop.version;
        const reconnected = !pane.here && stop.state === "checking" && verifiedAt >= stop.until;
        if (pane.state === "checking" || newer || reconnected || (stop.version === undefined && !this.inFlight.has(key))) {
          this.update(key);
        }
      }
    }
  }

  watch(refresh: () => void) {
    let first = Infinity;
    for (const stop of this.stops.values()) if (stop.state === "stopping") first = Math.min(first, stop.until);
    if (!Number.isFinite(first)) return;
    const timer = setTimeout(() => {
      for (const [key, stop] of this.stops) {
        if (stop.state === "stopping" && stop.until <= Date.now()) this.update(key, { ...stop, state: "checking" });
      }
      refresh();
    }, Math.max(0, first - Date.now()));
    return () => clearTimeout(timer);
  }

  async submit(pane: RunningPane, version: number | undefined, send: () => Promise<Result>, refresh: () => void) {
    const key = execution(pane);
    const status = this.stops.get(key)?.state;
    if (pane.state !== "running" || this.inFlight.has(key) || (status && status !== "failed")) return;
    this.inFlight.add(key);
    const pending: Stop = { state: "stopping", until: Date.now() + PANE_STOP_MS, version };
    this.update(key, pending);
    try {
      const result = await send();
      // A late receipt must not overwrite a newer observation.
      if (this.stops.get(key) === pending) {
        if (result === "cancelled") this.update(key);
        else if (typeof result === "string") this.update(key, { state: result });
        else this.update(key, { ...pending, until: Math.min(pending.until, Date.now() + result.expiresInMs) });
      }
      return result === "failed" ? "failed" : undefined;
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && error.code === "pane_offline") {
        this.update(key, { state: "offline", at: Date.now() });
        return "failed";
      }
      if (pane.here || (error instanceof ApiError && error.status >= 400 && error.status < 500)) {
        this.update(key, { state: "failed" });
        return "failed";
      }
      // A lost receipt may still have reached the host. Observe, never replay it.
    } finally {
      this.inFlight.delete(key);
      refresh();
    }
  }

  visible(panes: readonly RunningPane[]): ObservedPane[] {
    return panes.flatMap((pane) => {
      const status = this.stops.get(execution(pane))?.state;
      if (status === "ended") return [];
      const state = pane.state === "checking" || status === "checking" ? "checking"
        : status === "stopping" ? "stopping" : pane.state;
      return [{ ...pane, state, refused: status === "offline", failed: status === "failed" }];
    });
  }
}

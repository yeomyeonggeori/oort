import { authedRequest } from "../../lib/api";
import { arrayField, bool, num, record, str, stringArrayField, WireShapeError } from "../../lib/wire";

// ADR-0250 D1 · D9. A pane is one execution. It never carries terminal output.
export type PaneTool = "claude_code" | "codex" | "shell";
export type PaneActivity = "working" | "needs_input" | "done" | "failed" | null;
export interface RunningPane {
  id: string;
  generation: string;
  tool: PaneTool;
  label: string;
  projectId: string | null;
  hostId: string | null;
  hostAlias: string;
  here: boolean;
  state: "running" | "stopping" | "checking";
  activity: PaneActivity;
  startedAtMs: number;
}
export interface RemotePane extends RunningPane {
  here: false;
  hostId: string;
  version: number;
}
export interface ProjectGroup {
  id: string;
  name: string;
  position: number;
  collapsed: boolean;
  projectIds: string[];
}
export type GroupChange = Partial<Omit<ProjectGroup, "id">> & { clientRequestId: string };
export const PANE_STOP_MS = 30_000;
export const isPaneChange = (frame: unknown) => str(frame, "type") === "project_pane.changed";

const root = (ws: string) => `/v1/workspaces/${encodeURIComponent(ws)}`;
function required<T>(value: T | undefined | null): T {
  if (value == null || value === "") throw new WireShapeError();
  return value;
}

/** A word this version does not know says nothing rather than failing the list. */
function activityOf(row: unknown): PaneActivity {
  const value = str(row, "activity");
  return value === "working" || value === "needs_input" || value === "done" || value === "failed" ? value : null;
}

function fromWire(row: unknown): RemotePane {
  const tool = str(row, "tool");
  const state = str(row, "state");
  if (tool !== "claude_code" && tool !== "codex" && tool !== "shell") throw new WireShapeError();
  if (state !== "running" && state !== "stopping" && state !== "checking") throw new WireShapeError();
  return {
    id: required(str(row, "id")), generation: required(str(row, "generation")),
    projectId: record(row)?.projectId === null ? null : required(str(row, "projectId")),
    hostId: required(str(row, "hostId")), hostAlias: required(str(row, "hostAlias")),
    label: required(str(row, "label")), tool, state, startedAtMs: required(num(row, "startedAtMs")),
    version: required(num(row, "version")), here: false, activity: activityOf(row),
  };
}

export async function listPanes(ws: string, projectId?: string): Promise<RemotePane[]> {
  const prefix = projectId === undefined ? "" : `/projects/${encodeURIComponent(projectId)}`;
  const response = await authedRequest(`${root(ws)}${prefix}/panes`);
  return required(arrayField(response.json<unknown>(), "panes")).map(fromWire);
}

export async function listProjectGroups(ws: string): Promise<ProjectGroup[]> {
  const response = await authedRequest(`${root(ws)}/project-groups`);
  return required(arrayField(response.json<unknown>(), "groups")).map((row) => ({
    id: required(str(row, "id")), name: required(str(row, "name")),
    position: required(num(row, "position")), collapsed: required(bool(row, "collapsed")),
    projectIds: required(stringArrayField(row, "projectIds")),
  })).sort((a, b) => a.position - b.position);
}

async function write(path: string, method: "POST" | "PATCH", body: unknown) {
  return (await authedRequest(path, {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  })).json<unknown>();
}

export async function saveProjectGroup(ws: string, id: string | null, input: GroupChange): Promise<string> {
  const { clientRequestId, name, position, collapsed, projectIds } = input;
  if (id === null && !name?.trim()) throw new WireShapeError();
  const path = `${root(ws)}/project-groups${id === null ? "" : "/" + encodeURIComponent(id)}`;
  const result = await write(path, id === null ? "POST" : "PATCH", { clientRequestId, name, position, collapsed, projectIds });
  return required(str(result, "id"));
}

/** Receipt only. An execution disappears from the authoritative list after the host confirms exit. */
export async function stopPane(ws: string, id: string, input: { clientRequestId: string; generation: string }) {
  const { clientRequestId, generation } = input;
  const receipt = await write(`${root(ws)}/panes/${encodeURIComponent(id)}/stop`, "POST", { clientRequestId, generation });
  // The remaining time, not the server's clock: this device's clock may be wrong.
  return { nonce: required(str(receipt, "nonce")), expiresInMs: required(num(receipt, "expiresInMs")) };
}

export function mergePanes(remote: readonly RemotePane[], local: readonly RunningPane[], allowed: ReadonlySet<string>): RunningPane[] {
  const byId = new Map<string, RunningPane>();
  for (const pane of [...remote, ...local]) byId.set(pane.id, pane);
  return [...byId.values()].filter((p) => p.projectId === null || allowed.has(p.projectId))
    .sort((a, b) => b.startedAtMs - a.startedAtMs || a.id.localeCompare(b.id));
}

export function paneActivity(panes: readonly RunningPane[]): PaneActivity {
  if (panes.some((p) => p.activity === "needs_input")) return "needs_input";
  if (panes.some((p) => p.activity === "failed")) return "failed";
  if (panes.some((p) => p.activity === "working")) return "working";
  return panes.length && panes.every((p) => p.activity === "done") ? "done" : null;
}

/** Distinguish equal aliases without disclosing a device id, even if the list reorders. */
export function paneDevices(panes: readonly RunningPane[]): Map<string, string> {
  const devices = new Map<string, string>();
  for (const pane of panes) {
    const id = pane.hostId ?? "";
    if (pane.here || !devices.has(id)) devices.set(id, pane.hostAlias);
  }
  const aliases = new Map<string, string[]>();
  for (const [id, name] of devices) {
    const same = aliases.get(name) ?? [];
    same.push(id);
    aliases.set(name, same);
  }
  for (const [name, same] of aliases) {
    if (same.length < 2) continue;
    let n = 1;
    for (const id of same.sort()) {
      while (aliases.has(`${name} (${n})`)) n++;
      devices.set(id, `${name} (${n++})`);
    }
  }
  return devices;
}

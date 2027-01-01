import type { Project } from "./model";
import { authedRequest, type HumanSignatureRequest, type JsonRequest, type WorkHost } from "../../lib/api";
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
  return (await readPanes(ws, projectId)).panes;
}

export async function readPanes(ws: string, projectId?: string) {
  const prefix = projectId === undefined ? "" : `/projects/${encodeURIComponent(projectId)}`;
  const response = await authedRequest(`${root(ws)}${prefix}/panes`);
  const body = response.json<unknown>();
  return { panes: required(arrayField(body, "panes")).map(fromWire), serverTimeMs: num(body, "serverTimeMs") };
}

export async function listProjectGroups(ws: string): Promise<ProjectGroup[]> {
  const response = await authedRequest(`${root(ws)}/project-groups`);
  return required(arrayField(response.json<unknown>(), "groups")).map((row) => ({
    id: required(str(row, "id")), name: required(str(row, "name")),
    position: required(num(row, "position")), collapsed: required(bool(row, "collapsed")),
    projectIds: required(stringArrayField(row, "projectIds")),
  })).sort((a, b) => a.position - b.position);
}

async function write(path: string, method: "POST" | "PATCH", body: unknown, ask?: JsonRequest) {
  const init = { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  return ask ? ask<unknown>(path, init) : (await authedRequest(path, init)).json<unknown>();
}

export async function saveProjectGroup(ws: string, id: string | null, input: GroupChange, ask?: JsonRequest): Promise<string> {
  const { clientRequestId, name, position, collapsed, projectIds } = input;
  if (id === null && !name?.trim()) throw new WireShapeError();
  const path = `${root(ws)}/project-groups${id === null ? "" : "/" + encodeURIComponent(id)}`;
  const result = await write(path, id === null ? "POST" : "PATCH", { clientRequestId, name, position, collapsed, projectIds }, ask);
  return required(str(result, "id"));
}

/** Receipt only. An execution disappears from the authoritative list after the host confirms exit. */
export async function stopPane(ws: string, id: string, input: { clientRequestId: string; generation: string },
  options?: { ask: JsonRequest; humanSignature?: HumanSignatureRequest }) {
  const { clientRequestId, generation } = input;
  const receipt = await write(`${root(ws)}/panes/${encodeURIComponent(id)}/stop`, "POST", {
    clientRequestId, generation, humanSignature: options?.humanSignature,
  }, options?.ask);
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

export function paneProjects(projects: readonly Project[], me: string) {
  return projects.filter((p) => !p.archived && (!p.personalOwnerId || p.personalOwnerId === me));
}

export type ObservedPane = RunningPane & { failed: boolean; refused: boolean };
export type PaneRow = ObservedPane & { offline: boolean };

/** Only presence comes from the registry. Build the chooser after both access checks. */
export function paneView(visible: ObservedPane[], hosts: readonly Pick<WorkHost, "id" | "online" | "revokedAtMs">[] | undefined, selection: string | null) {
  const down = new Set(hosts?.filter((h) => h.online === false || h.revokedAtMs != null).map((h) => h.id));
  const devices = paneDevices(visible);
  const panes = visible.map((p) => ({
    ...p, hostAlias: devices.get(p.hostId ?? "")!,
    offline: !p.here && (p.refused || down.has(p.hostId ?? "")),
  }));
  const device = selection !== null && devices.has(selection) ? selection : null;
  const filtered = device === null ? panes : panes.filter((p) => (p.hostId ?? "") === device);
  return { devices, device, panes, filtered };
}

export function paneSections({ filtered, projects, groups, device }: {
  filtered: PaneRow[]; projects: Project[]; groups: ProjectGroup[]; device: string | null;
}) {
  const byProject = new Map<string | null, PaneRow[]>();
  for (const pane of filtered) {
    const rows = byProject.get(pane.projectId) ?? [];
    rows.push(pane);
    byProject.set(pane.projectId, rows);
  }
  const visible = projects.filter((p) => device === null || byProject.has(p.id));
  const rest = new Map(visible.map((p) => [p.id, p]));
  const sections = groups.flatMap((group) => {
    const members = group.projectIds.flatMap((id) => {
      const p = rest.get(id);
      rest.delete(id);
      return p ?? [];
    });
    return device !== null && !members.length ? [] : [{ group, members }];
  });
  const loose = byProject.get(null) ?? [];
  return { sections, remaining: [...rest.values()], loose, byProject, empty: !visible.length && !loose.length };
}

export function paneStatus(panes: PaneRow[], detail = false) {
  if (!panes.length) return null;
  const state = panes.length === 1 ? panes[0]?.state : undefined;
  if (state === "checking" || state === "stopping") return state;
  const active = panes.filter((p) => !p.offline);
  if (!active.length) return "off";
  return paneActivity(active) ?? (detail ? "running" : null);
}

export const canStopPane = (pane: PaneRow, offline: boolean) =>
  pane.state === "running" && !pane.offline && (pane.here || !offline);

export async function saveOrderedGroup(ws: string, groups: ProjectGroup[], id: string | null, change: GroupChange, ask?: JsonRequest) {
  const moved = await saveProjectGroup(ws, id, change, ask);
  if (change.position === undefined) return;
  // Position is per group. Move the intervening rows too so no ties remain.
  const rest = groups.filter((g) => g.id !== moved);
  for (const [i, group] of rest.entries()) {
    const position = i < change.position ? i : i + 1;
    if (position !== group.position) {
      await saveProjectGroup(ws, group.id, { position, clientRequestId: crypto.randomUUID() }, ask);
    }
  }
}

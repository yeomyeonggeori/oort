// ADR-0250. Only the native session number crosses into the registry.
// The dock id is a reusable layout slot. It is never a remote stop target.
import { useSyncExternalStore } from "react";
import { fetchSigningContext, listDeviceKeys } from "@momo/core/features/auth/deviceKeys";
import { currentAccountClaim, getAccessToken, getAuthExpired, getPersistedSession, subscribeSession } from "@/lib/session";
import { invoke, isMacDesktop, listenForPaneCheck } from "@/lib/tauri";
import type { LocalSessions } from "./localSessions";
import type { PaneShare } from "./share/paneShare";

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

type NativePane = RunningPane & { session: number };
const empty: readonly RunningPane[] = [];
const listeners = new Set<() => void>();
let snapshot = empty;
let revision = Date.now() * 1000;
let current: { open: (id: string) => void; refresh: () => void; slots: Map<string, string> } | undefined;

function ownerNow() {
  if (!getAccessToken() || getAuthExpired()) return null;
  const claim = currentAccountClaim();
  const member = getPersistedSession()?.member;
  return claim && member?.id === claim.memberId && member.workspaceId === claim.workspaceId ? claim : null;
}

function publish(next: readonly RunningPane[]) {
  if (JSON.stringify(snapshot) === JSON.stringify(next)) return;
  snapshot = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useLocalPanes(): readonly RunningPane[] {
  return useSyncExternalStore(subscribe, () => snapshot, () => empty);
}

export function openLocalPane(id: string): void {
  current?.open(id);
}

async function request<T>(action: Record<string, unknown>): Promise<T> {
  const owner = ownerNow();
  if (!current || !owner || !isMacDesktop()) throw new Error("no_pane");
  return invoke<T>("work_host_panes", { owner, action });
}

function change(action: Record<string, unknown>) {
  void request(action).then(() => current?.refresh()).catch(() => {});
}

export function renameLocalPane(id: string, label: string): void {
  change({ kind: "rename", id, label });
}

export function placeLocalPane(id: string, projectId: string | null): void {
  change({ kind: "place", id, projectId });
}

// The "starting" share state has already excluded this session from sync.
// Native code also waits for any in-flight registration and its withdrawal.
export async function prepareLocalPaneShare(session: number): Promise<void> {
  if (!isMacDesktop()) return;
  const owner = ownerNow();
  await request({ kind: "prepareShare", session });
  if (JSON.stringify(owner) !== JSON.stringify(ownerNow())) throw new Error("no_owner");
}

export function renameLocalHost(label: string): void {
  change({ kind: "alias", label });
}

export async function endLocalPane(id: string): Promise<"ended" | "running"> {
  const result = await request<unknown>({ kind: "end", id });
  current?.refresh();
  if (result !== "ended" && result !== "running") throw new Error("unconfirmed");
  return result;
}

// Hidden is a property of the dock slot, including restarts in that slot.
// Keep it separate from closing the dock or temporarily covering it.
const hidden = new Set<string>();
const hiddenKey = (slot: string) => `oort.pane.hidden.${slot}`;
function isHidden(slot: string): boolean {
  if (hidden.has(slot)) return true;
  try {
    return window.localStorage.getItem(hiddenKey(slot)) === "1";
  } catch {
    return true;
  }
}
export function setLocalPaneHidden(slot: string, hide: boolean): void {
  if (hide) hidden.add(slot);
  else hidden.delete(slot);
  try {
    if (hide) window.localStorage.setItem(hiddenKey(slot), "1");
    else window.localStorage.removeItem(hiddenKey(slot));
  } catch {
    // A failed preference read keeps this slot out of the remote list.
  }
  current?.refresh();
}

export function connectLocalPanes(sessions: LocalSessions, share: PaneShare, goTo: (slot: string) => void) {
  if (!isMacDesktop()) return () => {};
  let closed = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let previous = "";
  const slots = new Map<string, string>();
  const eligible = (withdraw?: number[]) => {
    const map = new Map<number, string>();
    for (const [slot, view] of sessions.getSnapshot()) {
      if (view.phase !== "running" || (view.program.kind !== "shell" && view.program.kind !== "harness")) continue;
      const session = sessions.ptyIdOf(slot);
      if (session === null) continue;
      if (isHidden(slot) || share.getState(slot).kind !== "off") withdraw?.push(session);
      else map.set(session, slot);
    }
    return map;
  };

  function sync(force = false) {
    if (closed) return;
    const owner = ownerNow();
    // A closed slot also disappears from the map. Only an explicit hide
    // or share withdraws it. For a close, Rust waits for the PTY exit.
    const withdraw: number[] = [];
    const map = owner ? eligible(withdraw) : new Map<number, string>();
    const ids = [...map.keys()];
    const key = JSON.stringify([owner, ids, withdraw]);
    if (previous === key && !force) return;
    if (key !== previous) {
      previous = key;
      slots.clear();
      publish(empty);
    }
    if (ids.length && !timer) timer = setInterval(refresh, 2000);
    if (!ids.length && timer) {
      clearInterval(timer);
      timer = undefined;
    }
    const stamp = ++revision;
    void invoke<NativePane[]>("work_host_panes", {
      owner, action: { kind: "sync", sessions: ids, withdraw, revision: stamp },
    }).then((rows) => {
      if (closed || revision !== stamp) return;
      slots.clear();
      const next: RunningPane[] = [];
      for (const { session, ...pane } of rows) {
        const slot = map.get(session);
        if (slot === undefined || sessions.ptyIdOf(slot) !== session) continue;
        slots.set(pane.id, slot);
        next.push(pane);
      }
      publish(next);
    }).catch(() => {
      if (!closed && revision === stamp) {
        publish(empty);
        // Removing the last visible session stops the regular refresh.
        // Retry a failed hide even if there are no other PTYs to sync.
        if (owner && !timer) timer = setInterval(refresh, 2000);
      }
    });
  }
  function refresh() { sync(true); }
  function changed() { sync(); }
  const proof = listenForPaneCheck(async (session, signed) => {
    const owner = ownerNow();
    if (closed || !owner || !eligible().has(session)) return null;
    if (!signed) return { owner };
    const [{ instanceId }, keys] = await Promise.all([
      fetchSigningContext(owner.workspaceId), listDeviceKeys(owner.workspaceId),
    ]);
    if (closed || JSON.stringify(owner) !== JSON.stringify(ownerNow()) || !eligible().has(session)) return null;
    return { owner, trust: { instanceId, keys: keys.map((k) => ({
      id: k.id, workspaceId: k.workspaceId, memberId: k.memberId, publicKey: k.publicKey,
      alg: k.alg, state: k.state, canInstruct: k.canInstruct, lineageLive: k.lineageLive, revokedAtMs: k.revokedAtMs,
    })) } };
  }).catch(() => () => {});
  current = { slots, refresh, open(id) {
    const slot = slots.get(id);
    if (slot !== undefined) goTo(slot);
  } };
  const unsub = [sessions.subscribe(changed), share.subscribe(changed), subscribeSession(changed)];
  sync();
  return () => {
    closed = true;
    unsub.forEach((stop) => stop());
    clearInterval(timer);
    void proof.then((off) => off());
    if (current?.slots !== slots) return;
    current = undefined;
    publish(empty);
    // A dock-to-tab remount keeps the same PTYs. Do not retire their ids.
    queueMicrotask(() => {
      if (!current) void invoke("work_host_panes", {
        owner: ownerNow(), action: { kind: "sync", sessions: [], withdraw: [], revision: ++revision },
      }).catch(() => {});
    });
  };
}

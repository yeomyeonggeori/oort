// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LocalSessions } from "./localSessions";
import type { PaneShare } from "./share/paneShare";
import {
  connectLocalPanes, endLocalPane, openLocalPane, placeLocalPane, prepareLocalPaneShare, renameLocalPane, setLocalPaneHidden,
  useLocalPanes, type RunningPane,
} from "./runningPanes";

const fake = vi.hoisted(() => ({
  mac: true, signedIn: true,
  invoke: vi.fn(), session: () => {}, check: async (_session: number, _signed: boolean): Promise<unknown> => null,
  claim: { workspaceId: "workspace", memberId: "member", generation: "one", origin: "https://example.org", slot: 1 },
}));
vi.mock("@/lib/tauri", () => ({
  isMacDesktop: () => fake.mac,
  invoke: fake.invoke,
  listenForPaneCheck: async (check: typeof fake.check) => { fake.check = check; return () => {}; },
}));
vi.mock("@/lib/session", () => ({
  currentAccountClaim: () => fake.claim,
  getAccessToken: () => fake.signedIn,
  getAuthExpired: () => !fake.signedIn,
  getPersistedSession: () => ({ member: { workspaceId: "workspace", id: "member" } }),
  subscribeSession: (fn: () => void) => { fake.session = fn; return () => {}; },
}));
vi.mock("@momo/core/features/auth/deviceKeys", () => ({
  fetchSigningContext: async () => ({ instanceId: "installation" }),
  listDeviceKeys: async () => [{ id: "key", label: "private", state: "revoked", lineageLive: false }],
}));

let disconnect: () => void;
const go = vi.fn();
let changeShare: () => void;
let sharing: boolean;
const sessions = {
  getSnapshot: () => new Map(["shell","harness","login","remoteLogin","logout","shell"].map((kind,i) => [
    String(i), { phase: "running", program: { kind }, cwd: "/tmp/folder", title: "private", command: "echo marker" },
  ])),
  ptyIdOf: (slot: string) => 10 + Number(slot),
  subscribe: () => () => {},
} as unknown as LocalSessions;
const share = {
  getState: (slot: string) => ({ kind: slot === "5" && sharing ? "starting" : "off" }),
  subscribe: (fn: () => void) => { changeShare = fn; return () => {}; },
} as unknown as PaneShare;

beforeEach(() => {
  vi.useFakeTimers();
  fake.mac = fake.signedIn = sharing = true;
  fake.invoke.mockReset().mockImplementation(async (_name, {action}) =>
    action.kind === "end" ? "running" : (action.sessions ?? []).map((session: number) => ({ id: "pane-" + session, session }))
  );
  go.mockClear();
  setLocalPaneHidden("1", true);
});
afterEach(() => {
  disconnect?.();
  setLocalPaneHidden("1", false);
  vi.useRealTimers();
});

it("selects only live personal sessions and immediately fences sharing and logout", async () => {
  disconnect = connectLocalPanes(sessions, share, go);
  await Promise.resolve();
  const last = () => fake.invoke.mock.calls.at(-1)![1];
  expect(last().action.sessions).toEqual([10]);
  expect(last().action.withdraw).toEqual([11, 15]);
  expect(JSON.stringify(last())).not.toMatch(/private|folder|echo marker|title|command/);
  openLocalPane("pane-10");
  expect(go).toHaveBeenCalledWith("0");
  expect(await fake.check(11, false)).toBeNull();
  expect(await fake.check(15, false)).toBeNull();
  expect(await fake.check(10, true)).toMatchObject({ trust: { instanceId: "installation", keys: [{ state: "revoked" }] } });
  sharing = false;
  changeShare();
  expect(last().action.sessions).toEqual([10, 15]);
  setLocalPaneHidden("1", false);
  expect(last().action.sessions).toEqual([10, 11, 15]);
  fake.signedIn = false;
  fake.session();
  expect(last()).toMatchObject({ owner: null, action: { sessions: [] } });
  expect(await fake.check(10, false)).toBeNull();
  const afterLogout = fake.invoke.mock.calls.length;
  await vi.advanceTimersByTimeAsync(6000);
  expect(fake.invoke).toHaveBeenCalledTimes(afterLogout);
});

it("sends explicit edits and resolves only a confirmed native outcome", async () => {
  disconnect = connectLocalPanes(sessions, share, go);
  renameLocalPane("pane-10", "검토");
  placeLocalPane("pane-10", null);
  expect(fake.invoke.mock.calls.slice(1,3).map(([, args]) => args.action)).toEqual([
    { kind: "rename", id: "pane-10", label: "검토" }, { kind: "place", id: "pane-10", projectId: null },
  ]);
  expect(await endLocalPane("pane-10")).toBe("running");
  fake.invoke.mockResolvedValueOnce(undefined);
  await expect(endLocalPane("pane-10")).rejects.toThrow("unconfirmed");
});

it("keeps a browser snapshot empty and sends no request", () => {
  fake.mac = false;
  disconnect = connectLocalPanes(sessions, share, go);
  let rows: readonly RunningPane[] | undefined;
  function Probe() { rows = useLocalPanes(); return null; }
  const root = createRoot(document.createElement("div"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    act(() => root.render(createElement(Probe)));
    expect(rows).toEqual([]);
    expect(fake.invoke).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("waits for native withdrawal and rejects a share if the account changed while waiting", async () => {
  disconnect = connectLocalPanes(sessions, share, go);
  await Promise.resolve();
  fake.invoke.mockImplementationOnce(async () => { fake.signedIn = false; });
  await expect(prepareLocalPaneShare(15)).rejects.toThrow("no_owner");
  expect(fake.invoke.mock.calls.at(-1)?.[1].action).toEqual({ kind: "prepareShare", session: 15 });
});

it("retries an undelivered hide even after the last visible session disappears", async () => {
  disconnect = connectLocalPanes(sessions, share, go);
  await Promise.resolve();
  fake.invoke.mockRejectedValueOnce(new Error("offline"));
  try {
    setLocalPaneHidden("0", true);
    await vi.advanceTimersByTimeAsync(4000);
    const calls = fake.invoke.mock.calls.filter(([, args]) => args.action.sessions.length === 0);
    expect(calls).toHaveLength(2);
  } finally {
    setLocalPaneHidden("0", false);
  }
});

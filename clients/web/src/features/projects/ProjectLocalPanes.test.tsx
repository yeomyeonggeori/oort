// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Link, MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@momo/core/lib/api";
import { ShellNavProvider } from "@/app/shellNav";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { ConnectedTerminalDock } from "../workbench/agent/ConnectedTerminalDock";
import { resetDockStateForTest } from "../workbench/local/dockState";
import { createLocalSessions, type LocalSessions } from "../workbench/local/localSessions";
import { useLocalShareSource } from "../workbench/local/share/useLocalShareSource";
import type { PaneShare } from "../workbench/local/share/paneShare";
import { ProjectPanesRoute } from "./ProjectPanesRoute";
import { ProjectDockSlot, ProjectPanesProvider } from "./useProjectPanes";

const fake = vi.hoisted(() => ({
  changed: () => {}, listen: vi.fn(), invoke: vi.fn(), request: vi.fn(), send: vi.fn(), create: vi.fn(),
  owner: { workspaceId: "ws", memberId: "me", slot: 1, generation: "one", origin: "https://example.org" },
}));
let sessions: LocalSessions;
let share: PaneShare;
let client: QueryClient;
const pane = { id: "registered-id", generation: "run", projectId: "shop", tool: "shell", label: "셸",
  state: "running", activity: null, hostId: "mac", hostAlias: "맥", startedAtMs: 1, version: 1 };
vi.mock("../workbench/local/localSessions", async (load) => ({ ...await load<object>(), localSessions: () => sessions }));
vi.mock("../workbench/agent/agentPaneSource", () => ({ useAgentPaneSource: () => undefined }));
vi.mock("@/lib/serverBase", async (load) => ({ ...await load<object>(), absoluteApiBase: () => fake.owner.origin }));
vi.mock("@/lib/session", async (load) => ({
  ...await load<object>(), currentAccountClaim: () => fake.owner, getAccessToken: () => true, getAuthExpired: () => false,
  getPersistedSession: () => ({ member: { workspaceId: "ws", id: fake.owner.memberId } }),
  subscribeSession: (fn: () => void) => { fake.changed = fn; return () => {}; },
}));
vi.mock("@/lib/tauri", async (load) => ({
  ...await load<object>(), isMacDesktop: () => true, invoke: fake.invoke, listenForPaneCheck: fake.listen,
  readWorkbenchGit: async () => ({ outcome: "unknown" }), detectLocalHarnesses: async () => [], harnessProfileList: async () => [],
  desktopWorkHost: { share: fake.send, status: async () => ({
    sidecar: true, running: true, registered: { hostId: "mac", serverUrl: fake.owner.origin, workspaceId: "ws" },
  }) },
}));
vi.mock("@momo/core/lib/api", async (load) => ({ ...await load<object>(), authedRequest: fake.request, createLocalWorkSession: fake.create }));
vi.mock("@momo/core/features/settings/api", async (load) => ({ ...await load<object>(), listWorkHosts: async () => [] }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));
vi.mock("@/features/workspace/useWorkspace", async (load) => ({ ...await load<object>(), useChannels: () => ({ groups: { channels: [] } }) }));
vi.mock("@/app/session", async (load) => ({ ...await load<object>(), useSession: () => ({
  workspaceId: "ws", session: { member: { id: fake.owner.memberId } }, connStatus: "connected",
}) }));
// Exercise the actual dock, terminal attachment, project route, and share controller.
// jsdom has no canvas. Give the terminal runtime an identifiable DOM surface.
vi.mock("../workbench/local/localTerminalRuntime", () => {
  const off = () => ({ dispose() {} });
  class Terminal {
    cols = 80;
    rows = 24;
    options = {};
    open(host: HTMLElement) {
      const box = document.createElement("div");
      box.className = "xterm";
      box.append(Object.assign(document.createElement("textarea"), { className: "xterm-helper-textarea" }));
      host.append(box);
    }
    focus() {}
    dispose() {}
    loadAddon() {}
    write() {}
    resize() {}
    attachCustomKeyEventHandler() {}
    onData = off;
    onBinary = off;
    onResize = off;
  }
  return { Terminal, FitAddon: class { proposeDimensions() {} } };
});

const spawn = vi.fn(async () => 71);
const check = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  HTMLElement.prototype.scrollIntoView = () => {};
  resetDockStateForTest({ open: true });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  fake.owner = { ...fake.owner, memberId: "me", generation: crypto.randomUUID() };
  sessions = createLocalSessions({
    pty: { spawn, write: async () => {}, resize: async () => {}, kill: async () => {}, ack: async () => {} },
    loadMirror: async () => ({ create: () => ({ mirror: {
      cols: 80, rows: 24, write: (_d, cb) => cb?.(), resize() {}, dispose() {}, onTitleChange: () => ({ dispose() {} }),
    }, serialize: () => "" }) }),
    storage: () => null,
  });
  fake.listen.mockImplementation(async (proof) => { check.mockImplementation(proof); return () => {}; });
  fake.invoke.mockImplementation(async (_, { action }) => {
    if (action.kind === "end") return "ended";
    await new Promise((resolve) => setTimeout(resolve, 5));
    return action.sessions?.includes(71) ? [{ ...pane, here: true, session: 71 }] : [];
  });
  fake.create.mockResolvedValue({ id: "card", channelId: "team" });
  fake.send.mockResolvedValue(undefined);
  fake.request.mockImplementation(async (path: string) => {
    if (path.endsWith("/panes")) return { json: () => ({ panes: [pane] }) };
    if (path.includes("/projects?")) return { json: () => ({ projects: path.includes("archived") ? [] : [{ id: "shop", name: "가게" }] }) };
    if (path.endsWith("/project-groups")) return { json: () => ({ groups: [] }) };
    throw Error(path);
  });
});
afterEach(() => {
  cleanup();
  client.clear();
  vi.unstubAllGlobals();
});
function Source() {
  share = useLocalShareSource().share;
  return null;
}
async function mount() {
  const locale = await koreanLocale();
  function page() {
    return <LocaleProvider locale={locale}><QueryClientProvider client={client}><MemoryRouter>
      <ShellNavProvider value={{ isMobile: false, drawerOpen: false, openDrawer: vi.fn(), closeDrawer: vi.fn() }}>
        <ProjectPanesProvider key={fake.owner.generation}>
          <Source />
          <Link to="/work?view=panes&project=shop&pane=registered-id">프로젝트에서 열기</Link>
          <Link to="/">대화</Link>
          <ProjectDockSlot localTerminal><ConnectedTerminalDock /></ProjectDockSlot>
          <Routes><Route path="/work" element={<ProjectPanesRoute />} /><Route path="/" element={null} /></Routes>
        </ProjectPanesProvider>
      </ShellNavProvider>
    </MemoryRouter></QueryClientProvider></LocaleProvider>;
  }
  const view = render(page());
  await waitFor(() => expect(check.getMockImplementation()).toBeTruthy());
  await waitFor(() => expect(lastSync().sessions).toEqual([71]));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  return (owner: typeof fake.owner) => { fake.owner = owner; act(() => fake.changed()); view.rerender(page()); };
}
function lastSync() {
  return fake.invoke.mock.calls.filter(([, args]) => args.action.kind === "sync").at(-1)?.[1].action;
}
it("opens the same PTY from a project, returns it to the dock and stops it once", async () => {
  await mount();
  const box = document.querySelector(".dock-pane .xterm");
  expect(box).toBeTruthy();
  const open = () => fireEvent.click(screen.getByText("프로젝트에서 열기"));
  open();
  const page = await screen.findByTestId("pane-open");
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  expect(fake.listen).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(page.querySelector(".xterm")).toBe(box));
  const input = page.querySelector("textarea")!;
  input.focus();
  fireEvent.keyDown(input, { code: "Tab" });
  expect(document.activeElement).toBe(input);
  fireEvent.keyDown(input, { code: "Backquote", ctrlKey: true });
  expect(document.activeElement).toBe(screen.getByTestId("pane-stop"));
  expect(await check(71, false)).toEqual({ owner: fake.owner });
  fireEvent.click(screen.getByText("대화"));
  await waitFor(() => expect(document.querySelector(".dock-pane .xterm")).toBe(box));
  open();
  fireEvent.click(await screen.findByTestId("pane-stop"));
  const confirm = await screen.findByTestId("pane-confirm-confirm");
  await waitFor(() => expect(confirm.getAttribute("data-armed")).toBe("true"));
  fireEvent.click(confirm);
  await waitFor(() => expect(fake.invoke.mock.calls.filter(([, args]) => args.action.kind === "end").map(([, args]) => args.action.id)).toEqual([pane.id]));
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(fake.listen).toHaveBeenCalledTimes(1);
});
it("keeps a shared PTY out across accounts until unshare succeeds", async () => {
  const switchTo = await mount();
  const me = fake.owner;
  const slot = [...sessions.getSnapshot().keys()][0]!;
  await act(async () => { expect(await share.share(slot, "team")).toEqual({ ok: true }); });
  expect(lastSync().withdraw).toEqual([71]);
  switchTo({ ...me, memberId: "other", generation: "other" });
  expect(share.getState(slot).kind).toBe("off");
  fake.invoke.mockClear();
  switchTo(me);
  expect(fake.invoke.mock.calls.some(([, args]) => args.action.sessions?.includes(71))).toBe(false);
  expect(lastSync().withdraw).toEqual([71]);
  expect(await check(71, false)).toBeNull();
  fake.send.mockRejectedValueOnce(new Error("offline"));
  await act(async () => { expect((await share.unshare(slot)).ok).toBe(false); });
  expect(lastSync().sessions).toEqual([]);
  await act(async () => { expect((await share.unshare(slot)).ok).toBe(true); });
  expect(lastSync().sessions).toEqual([71]);
});
it("hides and restores the running slot from the existing terminal menu", async () => {
  await mount();
  const menu = () => fireEvent.keyDown(screen.getByTestId("local-terminal-jump"), { key: "Enter" });
  menu();
  fireEvent.click(await screen.findByRole("menuitem", { name: "목록에서 숨기기" }));
  expect(lastSync().withdraw).toEqual([71]);
  menu();
  fireEvent.click(await screen.findByRole("menuitem", { name: "목록에 보이기" }));
  expect(lastSync().sessions).toEqual([71]);
  expect(spawn).toHaveBeenCalledTimes(1);
});
it("an unavailable list keeps the original channel share and no visibility item", async () => {
  fake.request.mockRejectedValue(new ApiError(404, "gone"));
  await mount();
  fireEvent.keyDown(screen.getByTestId("local-terminal-jump"), { key: "Enter" });
  expect(await screen.findByRole("menuitem", { name: "채널에 공유" })).toBeTruthy();
  expect(screen.queryByText("목록에서 숨기기")).toBeNull();
  const slot = [...sessions.getSnapshot().keys()][0]!;
  await act(async () => { expect(await share.share(slot, "team")).toEqual({ ok: true }); });
  expect(fake.create).toHaveBeenCalledTimes(1);
});


it("never offers to show a hidden PTY while it is shared", async () => {
  await mount();
  const menu = () => fireEvent.keyDown(screen.getByTestId("local-terminal-jump"), { key: "Enter" });
  menu();
  fireEvent.click(await screen.findByRole("menuitem", { name: "목록에서 숨기기" }));
  const slot = [...sessions.getSnapshot().keys()][0]!;
  await act(async () => { expect(await share.share(slot, "team")).toEqual({ ok: true }); });
  menu();
  expect(await screen.findByRole("menuitem", { name: "공유 끄기" })).toBeTruthy();
  expect(screen.queryByText("목록에 보이기")).toBeNull();
  fireEvent.click(screen.getByRole("menuitem", { name: "공유 끄기" }));
  await waitFor(() => expect(share.getState(slot).kind).toBe("off"));
  menu();
  fireEvent.click(await screen.findByRole("menuitem", { name: "목록에 보이기" }));
  expect(lastSync().sessions).toEqual([71]);
});

// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@momo/core/lib/api";
import type { RunningPane } from "@momo/core/features/projects/panes";
import { ShellNavProvider } from "@/app/shellNav";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { ProjectSection } from "./ProjectSection";
import { ProjectPanesRoute } from "./ProjectPanesRoute";
import { ProjectDockSlot, ProjectPanesProvider } from "./useProjectPanes";

const mock = vi.hoisted(() => ({ request: vi.fn(), local: vi.fn(), open: vi.fn(), end: vi.fn(), hosts: vi.fn() }));
vi.mock("@momo/core/lib/api", async (load) => ({ ...await load<object>(), authedRequest: mock.request }));
vi.mock("@momo/core/features/settings/api", async (load) => ({ ...await load<object>(), listWorkHosts: mock.hosts }));
vi.mock("@/features/workbench/local/runningPanes", () => ({ useLocalPanes: mock.local, localPaneSlot: () => "slot-1", openLocalPane: mock.open, endLocalPane: mock.end }));
vi.mock("@/features/workbench/local/LocalTerminalPane", () => ({ LocalTerminalPane: () => <div data-testid="attached" /> }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));
vi.mock("@/app/session", async (load) => ({ ...await load<object>(), useSession: () => session }));
let personal: { onFrame: (frame: unknown) => void; onResync: () => void };
const session = {
  workspaceId: "ws", session: { member: { id: "me" } }, connStatus: "connected",
  realtime: { subscribePersonal: (_id: string, handlers: typeof personal) => { personal = handlers; return () => {}; } },
};
const signal = () => act(() => personal.onFrame({ type: "project_pane.changed", payload: { pane_id: "one", version: 3 } }));
const pane = {
  id: "one", generation: "first", tool: "codex", label: "결제 확인", hostId: "home", hostAlias: "맥북",
  projectId: "shop", state: "running", startedAtMs: 1, version: 1,
} as const;
let panes: (Omit<RunningPane, "here" | "activity"> & { version: number })[];
let refusal: number | null;
let stopError: boolean;
let projects: { id: string; name: string; personalOwnerId?: string }[];
let groups: { id: string; name: string; collapsed: boolean; position: number; projectIds: string[] }[];
const stops = () => mock.request.mock.calls.filter(([path]) => path.endsWith("/stop"));
const reads = () => mock.request.mock.calls.filter(([path]) => path.endsWith("/panes")).length;
let client: QueryClient;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  refusal = null;
  stopError = false;
  projects = [{ id: "shop", name: "가게", personalOwnerId: "me" }];
  groups = [{ id: "g", name: "내 일", collapsed: false, position: 0, projectIds: ["shop"] }];
  panes = [pane];
  mock.local.mockReturnValue([]);
  mock.hosts.mockResolvedValue([]);
  mock.request.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path.endsWith("/panes")) {
      if (refusal) throw new ApiError(refusal, "gone");
      return { json: () => ({ panes }) };
    }
    if (path.endsWith("/stop")) {
      if (stopError) throw new ApiError(409, "offline", "pane_offline");
      return { json: () => ({ nonce: "receipt", expiresAtMs: Date.now() + 3_600_000, expiresInMs: 30_000 }) };
    }
    if (path.includes("/projects?")) return { json: () => ({ projects: path.includes("archived") ? [] : projects }) };
    if (path.endsWith("/projects") && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      const project = { id: "new", name: body.name, personalOwnerId: body.personal ? "me" : undefined };
      projects = [project, ...projects];
      return { json: () => ({ project, members: [], stages: [], milestones: [] }) };
    }
    if (path.endsWith("/project-groups") && !init) return { json: () => ({ groups }) };
    if (path.includes("/project-groups")) {
      const body = JSON.parse(String(init?.body));
      const id = init?.method === "POST" ? "made" : path.split("/").at(-1)!;
      if (init?.method === "POST") groups = [...groups, { id, collapsed: false, ...body }];
      else groups = groups.map((g) => g.id === id ? { ...g, ...body } : g);
      return { json: () => ({ id }) };
    }
    if (path.includes("/work-items?")) return { json: () => ({ workItems: [], counts: { open: 0 } }) };
    throw Error(path);
  });
});
afterEach(() => {
  cleanup();
  client.clear();
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

async function mount() {
  return render(
    <LocaleProvider locale={await koreanLocale()}>
      <QueryClientProvider client={client}><MemoryRouter>
        <ShellNavProvider value={{ isMobile: false, drawerOpen: false, openDrawer: vi.fn(), closeDrawer: vi.fn() }}>
          <ProjectPanesProvider>
            <ProjectSection />
            <ProjectDockSlot><div data-testid="dock" /></ProjectDockSlot>
            <Routes><Route path="/work" element={<ProjectPanesRoute />} /><Route path="/" element={null} /></Routes>
          </ProjectPanesProvider>
        </ShellNavProvider>
      </MemoryRouter></QueryClientProvider>
    </LocaleProvider>
  );
}
async function open() {
  await mount();
  fireEvent.click(await screen.findByTestId("pane-project-shop"));
  return screen.findByTestId("pane-open");
}
async function confirm() {
  fireEvent.click(screen.getByTestId("pane-stop"));
  const button = await screen.findByTestId("pane-confirm-confirm");
  await waitFor(() => expect(button.getAttribute("data-armed")).toBe("true"));
  fireEvent.click(button);
}

it("hides even local panes on 404 and never reads the other lists", async () => {
  refusal = 404;
  mock.local.mockReturnValue([{ ...pane, here: true }]);
  await mount();
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(reads()).toBe(1);
  expect(mock.request).toHaveBeenCalledTimes(1);
  expect(screen.queryByText("프로젝트")).toBeNull();
});

it("expands multiple panes, links the same work, filters by host id, and writes a fold without replacing membership", async () => {
  panes.push({ ...pane, id: "two", label: "배송", hostId: "second" }, { ...pane, projectId: null, id: "free", label: "미리보기" });
  await mount();
  fireEvent.click(await screen.findByTestId("pane-project-shop"));
  const overview = within(await screen.findByTestId("pane-overview"));
  expect(overview.getByText("업무").closest("a")?.getAttribute("href")).toBe("/work?project=shop");
  expect(overview.queryByText("기록")).toBeNull();
  expect(screen.getAllByText("배송")).toHaveLength(2);
  expect(screen.getByText("미리보기")).toBeTruthy();
  fireEvent.keyDown(screen.getByTestId("pane-devices"), { key: "Enter" });
  const choices = await screen.findAllByRole("menuitemradio", { name: /맥북 \(\d\)/ });
  expect(choices.map((c) => c.textContent)).toEqual(["맥북 (1)", "맥북 (2)"]);
  fireEvent.click(choices[0]!);
  await waitFor(() => expect(screen.queryByText("배송")).toBeNull());
  fireEvent.click(screen.getByText("내 일"));
  await waitFor(() => expect(screen.queryByTestId("pane-project-shop")).toBeNull());
  const call = mock.request.mock.calls.find(([url]) => url.endsWith("/project-groups/g"))!;
  expect(JSON.parse(call[1].body)).toEqual({ collapsed: true, clientRequestId: expect.any(String) });
});

it("deduplicates by id, opens the local session, and waits for its actual exit", async () => {
  mock.local.mockReturnValue([{ ...pane, label: "로컬", here: true, activity: "needs_input", hostId: null }]);
  let finish!: (v: string) => void;
  mock.end.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  const page = await open();
  expect(await screen.findByTestId("attached")).toBeTruthy();
  expect(mock.open).toHaveBeenCalledWith(pane.id);
  expect(screen.queryByTestId("dock")).toBeNull();
  expect(within(page).getByText("로컬")).toBeTruthy();
  await confirm();
  expect(mock.end).toHaveBeenCalledWith(pane.id);
  expect(stops()).toHaveLength(0);
  expect(within(page).getByText("끄는 중")).toBeTruthy();
  await act(async () => finish("ended"));
  expect(await screen.findByTestId("pane-overview")).toBeTruthy();
  expect(screen.getByText("켜 둔 것이 없어요.")).toBeTruthy();
});

it("cancels without sending, then keeps a remote pane until a fresh list confirms exit", async () => {
  const page = await open();
  expect(screen.queryByTestId("attached")).toBeNull();
  expect(within(page).getByText("맥북에서 열려 있어요.")).toBeTruthy();
  fireEvent.click(screen.getByTestId("pane-stop"));
  const modal = within(await screen.findByRole("alertdialog"));
  expect(modal.getAllByRole("button")).toHaveLength(2);
  fireEvent.click(modal.getByText("취소"));
  expect(stops()).toHaveLength(0);
  await confirm();
  expect(stops()).toHaveLength(1);
  expect(JSON.parse(stops()[0]![1].body)).toEqual({ generation: pane.generation, clientRequestId: expect.any(String) });
  await waitFor(() => expect(within(page).getByText("끄는 중")).toBeTruthy());
  panes = [];
  signal();
  expect(await screen.findByTestId("pane-overview")).toBeTruthy();
  expect(screen.queryByText(pane.label)).toBeNull();
});

it("confirms again after a generation change and clears metadata after access is lost", async () => {
  await open();
  fireEvent.click(screen.getByTestId("pane-stop"));
  expect(await screen.findByRole("alertdialog")).toBeTruthy();
  panes = [{ ...pane, generation: "second", label: "다시 켬" }];
  signal();
  expect(await screen.findByText("다시 켬")).toBeTruthy();
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(stops()).toHaveLength(0);
  projects = [];
  act(() => personal.onResync());
  await waitFor(() => expect(screen.queryByText("다시 켬")).toBeNull());
  expect(screen.queryByTestId("pane-project-shop")).toBeNull();
});

it("never queues a remote stop for an offline host", async () => {
  stopError = true;
  await open();
  await confirm();
  const reconnect = await screen.findByText("다시 연결");
  expect(screen.queryByTestId("pane-stop")).toBeNull();
  mock.hosts.mockResolvedValue([{ id: pane.hostId, online: false }]);
  fireEvent.click(reconnect);
  await waitFor(() => expect(mock.hosts.mock.calls.length).toBeGreaterThan(1));
  expect(stops()).toHaveLength(1);
  expect(screen.queryByTestId("pane-stop")).toBeNull();
});

it("waits on a lost receipt, then accepts the same live generation on reconnect without replaying", async () => {
  const page = await open();
  fireEvent.click(screen.getByTestId("pane-stop"));
  const button = await screen.findByTestId("pane-confirm-confirm");
  await waitFor(() => expect(button.getAttribute("data-armed")).toBe("true"));
  vi.useFakeTimers();
  mock.request.mockRejectedValueOnce(new TypeError("disconnected"));
  fireEvent.click(button);
  await act(async () => { await vi.advanceTimersByTimeAsync(30_100); });
  expect(within(page).getByText("끝났는지 확인하고 있어요")).toBeTruthy();
  act(() => personal.onResync());
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(within(page).queryByTestId("pane-stop")).toBeTruthy();
  expect(stops()).toHaveLength(1);
});

it("re-reads a stop first seen elsewhere at 30s even across signals, then recovers on resync", async () => {
  await open();
  vi.useFakeTimers();
  panes = [{ ...pane, state: "stopping", version: 2 }];
  signal();
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(screen.getAllByText("끄는 중").length).toBeGreaterThan(0);
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  signal();
  await act(async () => { await vi.advanceTimersByTimeAsync(19_900); });
  const before = reads();
  expect(screen.getAllByText("끄는 중").length).toBeGreaterThan(0);
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(reads()).toBeGreaterThan(before);
  expect(screen.getAllByText("끝났는지 확인하고 있어요").length).toBeGreaterThan(0);
  panes = [{ ...pane, version: 3 }];
  act(() => personal.onResync());
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(screen.getByTestId("pane-stop")).toBeTruthy();
});

it("creates a personal project from the empty state", async () => {
  projects = [];
  groups = [];
  panes = [];
  await mount();
  expect(await screen.findByText("프로젝트가 없어요.")).toBeTruthy();
  fireEvent.keyDown(screen.getByTestId("pane-add"), { key: "Enter" });
  fireEvent.click(await screen.findByText("새 프로젝트"));
  fireEvent.change(await screen.findByTestId("new-project-name"), { target: { value: "정리" } });
  fireEvent.click(screen.getByRole("switch", { name: "개인" }));
  fireEvent.click(screen.getByTestId("new-project-submit"));
  const page = await screen.findByTestId("pane-overview");
  expect(within(page).getByLabelText("개인")).toBeTruthy();
  expect(within(page).getByText("업무").closest("a")?.getAttribute("href")).toBe("/work?project=new");
  expect(projects[0]?.personalOwnerId).toBe("me");
});

it("adds a group and changes its name, projects and position", async () => {
  await mount();
  fireEvent.keyDown(await screen.findByTestId("pane-add"), { key: "Enter" });
  fireEvent.click(await screen.findByText("새 묶음"));
  const create = within(await screen.findByTestId("pane-group-dialog"));
  fireEvent.change(create.getByRole("textbox"), { target: { value: "디자인" } });
  fireEvent.click(create.getByRole("button", { name: "만들기" }));
  await waitFor(() => expect(screen.queryByTestId("pane-group-dialog")).toBeNull());
  fireEvent.keyDown(screen.getByTestId("pane-add"), { key: "Enter" });
  fireEvent.click(await screen.findByText(/디자인.*묶음 고치기/));
  const edit = within(await screen.findByTestId("pane-group-dialog"));
  fireEvent.change(edit.getByRole("textbox"), { target: { value: "그림" } });
  fireEvent.click(edit.getByRole("button", { name: "위로" }));
  fireEvent.click(edit.getByRole("switch", { name: "가게" }));
  fireEvent.click(edit.getByRole("button", { name: "저장" }));
  await waitFor(() => expect(groups.find((g) => g.id === "made")).toMatchObject({ name: "그림", position: 0, projectIds: ["shop"] }));
  expect(groups.find((g) => g.id === "g")?.position).toBe(1);
});

it("shows reconnect for a known offline host without sending a stop, including after another device goes away", async () => {
  mock.hosts.mockResolvedValue([{ id: pane.hostId, online: false }]);
  panes.push({ ...pane, id: "other", projectId: null, hostId: "z", label: "새 글" });
  const page = await open();
  expect(await within(page).findByText("다시 연결")).toBeTruthy();
  expect(within(page).getByText("맥북 (1)")).toBeTruthy();
  expect(screen.queryByTestId("pane-stop")).toBeNull();
  panes = [pane];
  signal();
  await within(page).findByText("맥북");
  expect(stops()).toHaveLength(0);
});

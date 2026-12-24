// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Link, MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@momo/core/lib/api";
import { projectQueryKeys } from "@momo/core/features/projects/api";

// 켜고 끈 뒤 처음 누른 「업무」 (#8202). 지난번에 적어 둔 답과 서버의 새 답이 다를 때 그 자리에서 맞는 화면으로 바뀌는지, 바뀌는 사이에 빈 뼈대가
// 번쩍이지 않는지를 잰다. 프로젝트 화면 묶음은 이 파일이 놓아 줄 때까지 도착하지 않는다.

const chunk = vi.hoisted(() => {
  const box = { arrive: () => {}, wait: Promise.resolve() };
  box.wait = new Promise<void>((resolve) => { box.arrive = resolve; });
  return box;
});
/** 진짜 화면처럼, 업무를 다 읽을 때까지는 뼈대의 제목이고 다 읽으면 통째로 갈아 끼운다. */
const page = vi.hoisted(() => ({ read: (): void => {} }));
vi.mock("@/features/projects/ProjectsRoute", async () => {
  await chunk.wait;
  const { useState } = await import("react");
  const ProjectsRoute = () => {
    const [read, setRead] = useState(false);
    page.read = () => setRead(true);
    return read ? <div data-testid="projects"><h1>한눈에</h1><button>새 업무</button></div> : <section data-testid="projects"><h1>프로젝트 화면</h1></section>;
  };
  return { ProjectsRoute };
});
vi.mock("@/features/workTab/jobs/WorkJobsRoute", () => ({
  WorkJobsRoute: ({ besideProjects = false }: { besideProjects?: boolean }) => <div data-testid="jobs" data-beside={String(besideProjects)}><h1>지금 화면</h1><button>팀 전체</button></div>,
}));
vi.mock("@/features/workbench/agent/ConnectedTerminalDock", () => ({ ConnectedTerminalDock: () => null }));
vi.mock("@/features/workConsole/WorkConsoleRoute", () => ({ WorkConsoleRoute: () => null }));
vi.mock("@/app/session", async (orig) => ({ ...(await orig<object>()), useSession: () => ({ workspaceId: "ws", session: { member: { id: "me" } } }) }));
vi.mock("@/features/workspace/useWorkspace", () => ({ useDirectory: () => ({ directory: { members: [{ id: "me", kind: "human", role: "member" }], byId: new Map() }, isPending: false }) }));
const server = vi.hoisted(() => ({ on: true, answer: (): Promise<unknown> => Promise.resolve([]) }));
vi.mock("@momo/core/features/projects/api", async (orig) => ({ ...(await orig<object>()), listProjects: () => server.answer() }));

const { projectHintKey } = await import("@/features/projects/projectMemory");
const { WorkRoute } = await import("./WorkRoute");

const project = { id: "p1", name: "결제 새로 짓기", archived: false };
let client: QueryClient;
const seen: string[] = [];
let watch: MutationObserver;
function open(entry = "/work") {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[entry]}><Link to="/work">사이드바의 업무</Link><WorkRoute /></MemoryRouter></QueryClientProvider>);
  const now = () => (screen.queryByTestId("projects") ? "projects" : screen.queryByTestId("jobs") ? "jobs" : "empty");
  seen.length = 0;
  seen.push(now());
  watch = new MutationObserver(() => { if (seen[seen.length - 1] !== now()) seen.push(now()); });
  watch.observe(document.body, { childList: true, subtree: true });
  return view;
}
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

beforeEach(() => {
  window.localStorage.clear();
  server.answer = () => (server.on ? Promise.resolve([project]) : Promise.reject(new ApiError(404, "not found")));
});
afterEach(() => { watch.disconnect(); cleanup(); });

it("전에 지금 화면을 본 기기도, 서버가 켜졌다고 답하면 그 자리에서 프로젝트 화면이 된다. 묶음을 받는 동안 빈 화면이 끼지 않는다", async () => {
  server.on = true;
  window.localStorage.setItem(projectHintKey("ws"), "0");
  open();
  await settle();
  // 답은 왔고 묶음은 아직이다.
  expect(client.getQueryData(projectQueryKeys.list("ws"))).toEqual([project]);
  expect(screen.getByTestId("jobs").dataset.beside).toBe("false");
  // 바뀌면 사라질 단추에 초점이 있었다. 문서 처음으로 떨어지지 않고 새 화면의 제목으로 간다.
  screen.getByRole("button", { name: "팀 전체" }).focus();
  await act(async () => { chunk.arrive(); });
  await screen.findByTestId("projects");
  expect(document.activeElement?.textContent).toBe("프로젝트 화면");
  act(() => page.read());
  await waitFor(() => expect(document.activeElement?.textContent).toBe("한눈에"));
  expect(seen).toEqual(["jobs", "projects"]);
  expect(window.localStorage.getItem(projectHintKey("ws"))).toBe("1");
});

it("전에 프로젝트 화면을 본 기기도, 서버가 꺼졌다고 답하면 그 자리에서 지금 화면이 된다", async () => {
  server.on = false;
  window.localStorage.setItem(projectHintKey("ws"), "1");
  open();
  await screen.findByTestId("jobs");
  expect(seen).toEqual(["projects", "jobs"]);
  expect(window.localStorage.getItem(projectHintKey("ws"))).toBe("0");
});

it("답이 없는 동안에는 적어 둔 화면이고, 한 번 답을 들은 뒤에는 잠깐의 실패로 화면이 바뀌지 않는다", async () => {
  window.localStorage.setItem(projectHintKey("ws"), "0");
  server.answer = () => new Promise(() => {});
  open();
  await settle();
  expect(seen).toEqual(["jobs"]);
  watch.disconnect();
  cleanup();
  server.answer = () => Promise.resolve([project]);
  open();
  await screen.findByTestId("projects");
  server.answer = () => Promise.reject(new TypeError("network"));
  await act(async () => { await client.invalidateQueries({ queryKey: projectQueryKeys.list("ws") }); });
  await settle();
  expect(seen).toEqual(["jobs", "projects"]);
});

it("바뀔 때 초점이 다른 자리나 문서 처음에 있었으면 옮기지 않고, 사람이 무엇을 누른 뒤에도 옮기지 않는다", async () => {
  server.on = true;
  const swapped = async (focus: () => void) => {
    window.localStorage.setItem(projectHintKey("ws"), "0");
    open();
    focus();
    await screen.findByTestId("projects");
  };
  const link = () => screen.getByRole("link", { name: "사이드바의 업무" });
  await swapped(() => link().focus());
  expect(document.activeElement).toBe(link());
  watch.disconnect();
  cleanup();
  await swapped(() => {});
  act(() => page.read());
  await settle();
  expect(document.activeElement).toBe(document.body);
  watch.disconnect();
  cleanup();
  await swapped(() => screen.getByRole("button", { name: "팀 전체" }).focus());
  expect(document.activeElement?.textContent).toBe("프로젝트 화면");
  fireEvent.pointerDown(document.body);
  act(() => page.read());
  await settle();
  expect(document.activeElement).toBe(document.body);
});

it("지금 화면에 서 있는 동안 켜졌으면, 「업무」를 다시 누를 때 프로젝트 화면이 된다. 서 있기만 해서는 묻지 않는다", async () => {
  server.on = false;
  open();
  await screen.findByTestId("jobs");
  let asked = 0;
  server.on = true;
  server.answer = () => { asked += 1; return Promise.resolve([project]); };
  await settle();
  expect(asked).toBe(0);
  fireEvent.click(screen.getByRole("link", { name: "사이드바의 업무" }));
  await screen.findByTestId("projects");
  expect(asked).toBe(1);
  // 이미 프로젝트 화면이면 다시 누른 것으로 목록을 더 묻지 않는다.
  fireEvent.click(screen.getByRole("link", { name: "사이드바의 업무" }));
  await settle();
  expect(asked).toBe(1);
});

it("「채널 업무」 주소는 프로젝트 화면이 있어도 그대로이고, 돌아갈 「업무」가 있는지는 적어 둔 것이 아니라 서버의 답을 따른다", async () => {
  for (const [on, hint] of [[true, "0"], [false, "1"]] as const) {
    server.on = on;
    window.localStorage.setItem(projectHintKey("ws"), hint);
    open("/work?who=mine");
    // 답이 오기 전에는 적어 둔 것이다.
    expect(screen.getByTestId("jobs").dataset.beside).toBe(String(hint === "1"));
    await waitFor(() => expect(screen.getByTestId("jobs").dataset.beside).toBe(String(on)));
    expect(new Set(seen)).toEqual(new Set(["jobs"]));
    watch.disconnect();
    cleanup();
  }
});

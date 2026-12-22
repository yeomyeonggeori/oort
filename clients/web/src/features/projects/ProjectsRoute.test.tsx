// @vitest-environment jsdom

import { createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";

// 프로젝트 화면 (#8202). 깨지면 조용히 틀리는 것만 잰다: 기능이 없는 서버 · 권한을 잃음 · 시각 없는 프레임 · 새 업무의 요청 키.
// 가짜 서버는 HTTP 자리(`authedRequest`)에 서고, 모양은 서버의 시험(`projects_pg.rs` · `project_work_items_pg.rs`)과 DTO에서 옮겼다.

const ME = "0190aaaa-0000-7000-8000-000000000001";
const P1 = "0190cccc-0000-7000-8000-000000000001";
const P2 = "0190cccc-0000-7000-8000-000000000002";
const server = {
  on: true,
  projects: [] as { id: string; name: string }[],
  items: {} as Record<string, Record<string, unknown>[]>,
  createFails: false,
  created: [] as Record<string, unknown>[],
};
const project = (p: { id: string; name: string }) => ({
  id: p.id, name: p.name, goal: null, state: "active", maxActiveSteps: 10, paused: false, myRole: "member",
  createdByMemberId: ME, createdAtMs: 1_790_000_000_000, archivedAtMs: null,
});
const work = (number: number, projectId: string, title: string, activity = "none") => ({
  createdVia: null, closedVia: null, id: `0190bbbb-0000-7000-8000-${String(number).padStart(12, "0")}`, number, title, projectId, state: "open",
  assigneeMemberId: ME, requestedByMemberId: ME, onBehalfOfMemberId: ME, createdByMemberId: ME, createdAtMs: 1_790_000_000_000,
  openStatus: "planned", activity,
});
const notFound = () => new ApiError(404, "not found");
const answer = (path: string, init?: { method?: string; body?: string }): unknown => {
  const url = new URL(path, "http://server.test");
  if (init?.method === "POST" && url.pathname.endsWith("/work-items")) {
    const body = JSON.parse(init.body!) as Record<string, unknown>;
    server.created.push(body);
    if (server.createFails) throw new TypeError("network");
    const { activity: _none, ...item } = work(90 + server.created.length, String(body.projectId), String(body.title));
    return { workItem: item };
  }
  const one = /\/projects\/([^/]+)$/.exec(url.pathname)?.[1];
  if (url.pathname.includes("/projects")) {
    if (!server.on) throw notFound();
    if (one === undefined) return { projects: server.projects.map(project), nextCursor: null };
    const found = server.projects.find((p) => p.id === one);
    if (!found) throw notFound();
    return { project: project(found), members: [{ memberId: ME, kind: "human", role: "member", available: true, connectionsBlocked: false, addedByMemberId: ME, joinedAtMs: 1 }], stages: [], milestones: [] };
  }
  // 볼 수 없는 프로젝트로 거르면 서버는 404가 아니라 빈 목록을 준다.
  const id = url.searchParams.get("project")!;
  const rows = server.projects.some((p) => p.id === id) ? server.items[id] ?? [] : [];
  return { workItems: rows, counts: { open: rows.length, done: 0 } };
};
vi.mock("@momo/core/lib/api", async (orig) => ({
  ...(await orig<object>()),
  authedRequest: async (path: string, init?: { method?: string; body?: string }) => {
    const body = answer(path, init);
    return { json: () => body };
  },
}));

const personal = { member: "", onFrame: (_frame: unknown) => {}, onResync: () => {} };
const realtime = {
  subscribePersonal: (member: string, handlers: { onFrame: (frame: unknown) => void; onResync: () => void }) => {
    Object.assign(personal, handlers, { member });
    return () => undefined;
  },
};
vi.mock("@/app/session", async (orig) => ({ ...(await orig<object>()), useSession: () => ({ workspaceId: "ws", session: { member: { id: ME } }, realtime }) }));
const me = { id: ME, kind: "human", displayName: "한지후", handle: "jihu", status: "active" } as RosterMember;
vi.mock("@/features/workspace/useWorkspace", () => ({ useDirectory: () => ({ directory: makeDirectory([me]) }) }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));
vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));
vi.mock("@/features/settings/appearance/TryOnHeadSlot", () => ({ TryOnHeadSlot: () => null }));
vi.mock("@/features/workTab/jobs/WorkJobsRoute", () => ({ WorkJobsRoute: () => createElement("div", { "data-testid": "jobs" }) }));
vi.mock("@/features/workbench/agent/ConnectedTerminalDock", () => ({ ConnectedTerminalDock: () => null }));
vi.mock("@/features/workConsole/WorkConsoleRoute", () => ({ WorkConsoleRoute: () => null }));

const { WorkRoute } = await import("@/features/workTab/WorkRoute");

let client: QueryClient;
function open(entry = "/work") {
  client = new QueryClient();
  return render(createElement(QueryClientProvider, { client },
    createElement(MemoryRouter, { initialEntries: [entry] },
      createElement(Routes, null, createElement(Route, { path: "/work", element: createElement(WorkRoute) })))));
}
const cached = () => JSON.stringify(client.getQueryCache().getAll().map((q) => q.state.data ?? null));

beforeEach(() => {
  window.localStorage.clear();
  Object.assign(server, {
    on: true, createFails: false, created: [],
    projects: [{ id: P1, name: "결제 새로 짓기" }, { id: P2, name: "겨울 소식지" }],
    items: { [P1]: [work(1, P1, "카드 등록 화면", "approval"), work(2, P1, "결제 승인 서버", "working")], [P2]: [work(3, P2, "여는 글")] },
  });
});
afterEach(cleanup);

describe("프로젝트 화면 (#8202)", () => {
  it("기능이 없는 서버(404)와 든 프로젝트가 없는 사람은 지금 화면 그대로다", async () => {
    server.on = false;
    open();
    await screen.findByTestId("jobs");
    cleanup();
    Object.assign(server, { on: true, projects: [] });
    window.localStorage.clear();
    open();
    await screen.findByTestId("jobs");
    expect(screen.queryByTestId("projects-route")).toBeNull();
  });

  it("옛 주소와 카드 링크는 프로젝트가 있어도 지금 화면이다", async () => {
    for (const entry of ["/work?who=mine", "/work?view=team", "/work?card=s1"]) {
      open(entry);
      await screen.findByTestId("jobs");
      cleanup();
    }
  });

  it("프로젝트에서 빠지면 이름 · 수 · 받아 둔 업무가 모두 걷힌다", async () => {
    open(`/work?project=${P1.toUpperCase()}`);
    await screen.findByText("카드 등록 화면");
    expect(cached()).toContain("카드 등록 화면");
    server.projects = server.projects.filter((p) => p.id !== P1);
    act(() => personal.onResync());
    await waitFor(() => expect(screen.queryByText("카드 등록 화면")).toBeNull());
    expect(document.body.textContent).not.toContain("결제 새로 짓기");
    await waitFor(() => expect(cached()).not.toMatch(/카드 등록 화면|결제 새로 짓기/));
  });

  it.each([
    ["하나뿐인 프로젝트에서 빠지면", () => { server.projects = []; }],
    ["서버가 기능을 끄면", () => { server.on = false; }],
  ])("%s 지금 화면으로 돌아가고 받아 둔 것도 남지 않는다", async (_name, lose) => {
    // 이때는 프로젝트 화면이 통째로 사라진다. 지우는 일이 그 화면 안에만 있으면 함께 사라져 아무것도 지우지 못한다.
    server.projects = server.projects.slice(0, 1);
    open(`/work?project=${P1}`);
    await screen.findByText("카드 등록 화면");
    lose();
    act(() => personal.onResync());
    await screen.findByTestId("jobs");
    await waitFor(() => expect(cached()).not.toMatch(/카드 등록 화면|결제 새로 짓기/));
  });

  it("만들지 못한 업무는 묶기를 바꾸거나 묶음을 접어도 그 이름과 다시 하기가 남는다", async () => {
    server.createFails = true;
    open(`/work?project=${P1}`);
    await screen.findByText("카드 등록 화면");
    fireEvent.keyDown(document.body, { code: "KeyC", key: "c" });
    const input = await screen.findByTestId("project-work-new");
    fireEvent.change(input, { target: { value: "환불 처리 서버" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByRole("alert");
    fireEvent.keyDown(input, { key: "Escape" });
    fireEvent.click(screen.getByText("환불 처리 서버").closest("section")!.querySelector("button[aria-expanded='true']")!);
    expect(screen.getByText("환불 처리 서버")).not.toBeNull();
    expect(screen.getByRole("alert").querySelector("button")).not.toBeNull();
  });

  it("시각이 없는 프레임이 내 개인 채널로 오면 그 프로젝트를 다시 읽는다", async () => {
    open(`/work?project=${P1}`);
    await screen.findByText("카드 등록 화면");
    expect(personal.member).toBe(ME);
    server.items[P1]!.push(work(4, P1, "부분 환불"));
    act(() => personal.onFrame({ type: "work_item.changed", v: 1, payload: { project_id: P1.toUpperCase(), work_item_id: "x", work_item_number: 4 } }));
    await screen.findByText("부분 환불");
  });

  it("새 업무: 한글을 짓는 Enter는 만들지 않고, 실패한 것을 다시 보내도 요청 키가 같다", async () => {
    open(`/work?project=${P1}`);
    await screen.findByText("카드 등록 화면");
    fireEvent.keyDown(document.body, { code: "KeyC", key: "ㅊ" });
    const input = await screen.findByTestId("project-work-new");
    fireEvent.change(input, { target: { value: "환불 처리 서버" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    // WebKit: 조합이 끝난 바로 뒤의 평범한 Enter.
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(server.created).toEqual([]);
    server.createFails = true;
    fireEvent.keyUp(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Enter" });
    const alert = await screen.findByRole("alert");
    server.createFails = false;
    fireEvent.click(alert.querySelector("button")!);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(server.created).toHaveLength(2);
    expect(server.created[0]).toMatchObject({ title: "환불 처리 서버", projectId: P1 });
    expect(server.created[1]).toEqual(server.created[0]);
  });
});

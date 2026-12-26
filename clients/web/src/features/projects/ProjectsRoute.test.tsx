// @vitest-environment jsdom

import { createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";

// 프로젝트 화면 (#8202). 깨지면 조용히 틀리는 것만 잰다: 기능이 없는 서버 · 권한을 잃음 · 시각 없는 프레임 · 새 업무의 요청 키.
// 가짜 서버는 HTTP 자리(`authedRequest`)에 서고, 모양은 서버의 시험(`projects_pg.rs` · `project_work_items_pg.rs`)과 DTO에서 옮겼다.

const ME = "0190aaaa-0000-7000-8000-000000000001";
const PEER = "0190aaaa-0000-7000-8000-000000000002";
const AGENT = "0190aaaa-0000-7000-8000-000000000003";
const P1 = "0190cccc-0000-7000-8000-000000000001";
const P2 = "0190cccc-0000-7000-8000-000000000002";
const server = {
  on: true,
  projects: [] as { id: string; name: string; archived?: boolean; role?: string }[],
  addable: true,
  createLost: false,
  listHangs: false,
  patches: [] as unknown[],
  confirms: [] as { number: number; body: Record<string, unknown> }[],
  /** 업무 목록의 답을 붙들어 둔다. */
  hold: null as Promise<void> | null,
  /** 받기로 온 본문. */
  takes: [] as unknown[],
  /** 놓기로 온 줄. */
  releases: [] as string[],
  /** 글 고치기로 온 본문. */
  rewords: [] as Record<string, unknown>[],
  rewordFails: false,
  /** 확인을 받은 뒤 서는 줄. 없으면 그 줄은 이미 끝난 것이다. */
  after: null as Record<string, unknown> | "done" | null,
  /** 지금 단계를 쥔 쪽(업무 번호 → 멤버). 목록에는 `held`만 있고 이름은 단계 줄에만 있다. */
  holders: {} as Record<number, string>,
  stepsFail: false,
  /** 업무마다 그대로 답할 단계 줄(새것부터)과, 그 업무만의 맡는 쪽을 정해 둔 단계. */
  lines: {} as Record<number, Record<string, unknown>[]>,
  own: {} as Record<number, string>,
  /** 단계 줄을 물은 업무. */
  stepReads: [] as number[],
  /** 남이 나를 넣었고 아직 열어 보지 않은 프로젝트와, 열어 보았다고 온 것. */
  unseen: [] as string[],
  /** 되돌아온 업무가 있는 프로젝트. 열어 보아도 걷히지 않는다. */
  returned: [] as string[],
  seen: [] as string[],
  /** 에이전트도 든 프로젝트. */
  crewed: false,
  /** 「만들기」를 맡은 에이전트. 앱이 못 고르게 하기 전에 정해 둔 단계다. */
  madeBy: null as string | null,
  /** 단계를 맡는 쪽으로 온 본문. */
  handlers: [] as unknown[],
  /** 단계와 덩어리를 아는 서버: 만든 업무에 `flow`가 실린다. */
  staged: false,
  items: {} as Record<string, Record<string, unknown>[]>,
  createFails: false,
  created: [] as Record<string, unknown>[],
};
const project = (p: { id: string; name: string; archived?: boolean; role?: string }) => ({
  id: p.id, name: p.name, goal: null, state: p.archived ? "archived" : "active", maxActiveSteps: 3, paused: false, myRole: p.role ?? "member",
  createdByMemberId: ME, createdAtMs: 1_790_000_000_000, archivedAtMs: null,
});
const work = (number: number, projectId: string, title: string, activity = "none") => ({
  createdVia: null, closedVia: null, id: `0190bbbb-0000-7000-8000-${String(number).padStart(12, "0")}`, number, title, projectId, state: "open",
  assigneeMemberId: ME, requestedByMemberId: ME, onBehalfOfMemberId: ME, createdByMemberId: ME, createdAtMs: 1_790_000_000_000,
  openStatus: "planned", activity,
});
const notFound = () => new ApiError(404, "not found");
const seat = (memberId: string, role: string) => ({ memberId, kind: "human", role, available: true, connectionsBlocked: false, addedByMemberId: ME, joinedAtMs: 1 });
const detailOf = (p: (typeof server.projects)[number]) => ({
  project: project(p), members: [seat(ME, p.role ?? "member"), seat(PEER, "lead"), ...(server.crewed ? [{ ...seat(AGENT, "member"), kind: "agent" }] : [])],
  stages: [
    { id: "s1", position: 1, name: "만들기", handler: { kind: server.madeBy ? "agent" : "any", memberId: server.madeBy, ownerMemberId: null, tool: null, available: true }, onDone: "continue" },
    { id: "s2", position: 2, name: "확인", handler: { kind: "person", memberId: null, ownerMemberId: null, tool: null, available: true }, onDone: "continue" },
  ],
  milestones: server.staged ? [{ id: "m1", position: 1, name: "간편결제", dueDate: null }] : [],
});
const answer = (path: string, init?: { method?: string; body?: string }): unknown => {
  const url = new URL(path, "http://server.test");
  if (init?.method === "POST" && url.pathname.endsWith("/work-items")) {
    const body = JSON.parse(init.body!) as Record<string, unknown>;
    server.created.push(body);
    if (server.createFails) throw new TypeError("network");
    if (!server.projects.some((p) => p.id === body.projectId)) throw notFound();
    const made = work(90 + server.created.length, String(body.projectId), String(body.title));
    if (server.staged) server.items[made.projectId] = [...(server.items[made.projectId] ?? []), Object.assign(made, { flow: { textVersion: "v", stageId: "s1", stepId: "x", held: false, blocked: false, assigneeAccepted: true } })];
    const { activity: _none, ...item } = made;
    return { workItem: item };
  }
  // 받기 (`work_item_steps_pg.rs` a_proposal_blocks_nobody_until_accepted): 하나라도 읽은 판이 아니면 아무것도 받지 않는다.
  const take = /\/work-items\/(?:accept|(\d+)\/assignee\/accept)$/.exec(url.pathname);
  if (take) {
    const body = JSON.parse(init!.body!) as { textVersion: string; items: { number: number; textVersion: string }[] };
    server.takes.push(body);
    const asked = take[1] ? [{ number: Number(take[1]), textVersion: body.textVersion }] : body.items;
    const found = asked.map((a) => ({ a, item: Object.values(server.items).flat().find((i) => i.number === a.number)! }));
    if (found.some(({ a, item }) => (item.flow as { textVersion: string }).textVersion !== a.textVersion)) throw new ApiError(409, "the title or description changed after you read it", "work_item_text_changed");
    for (const { item } of found) {
      delete item.proposal;
      item.flow = { ...(item.flow as object), stageId: "s1", stepId: "x", assigneeAccepted: take[1] ? true : item.assigneeMemberId === ME };
    }
    return take[1] ? { workItem: found[0]!.item } : { workItems: found.map((f) => f.item) };
  }
  // 글 고치기 (`work_items.rs` update_in_tx): 판을 받지 않고, 담당이 아닌 사람이 고치면 담당의 받기를 푼다.
  const reword = /\/work-items\/(\d+)$/.exec(url.pathname);
  if (reword && init?.method === "PATCH") {
    const body = JSON.parse(init.body!) as Record<string, string | null>;
    server.rewords.push(body);
    if (server.rewordFails) throw new TypeError("network");
    const item = Object.values(server.items).flat().find((i) => i.number === Number(reword[1]))!;
    const flow = item.flow as { textVersion: string; assigneeAccepted: boolean };
    Object.assign(item, body, { flow: { ...flow, textVersion: `${flow.textVersion}+`, assigneeAccepted: flow.assigneeAccepted && item.assigneeMemberId === ME } });
    const { activity: _none, ...answered } = item;
    return { workItem: answered };
  }
  // 놓기 (`work_item_take_pg.rs`): 본 줄을 지금 누가 쥐고 있을 때만 놓인다. 아니면 409다.
  const letGo = /\/work-items\/(\d+)\/steps\/([^/]+)\/release$/.exec(url.pathname);
  if (letGo) {
    server.releases.push(letGo[2]!);
    const item = Object.values(server.items).flat().find((i) => i.number === Number(letGo[1]))!;
    const flow = item.flow as { stepId: string; held: boolean };
    if (flow.stepId !== letGo[2] || !flow.held) throw new ApiError(409, "nobody holds this step any more", "work_item_step_closed");
    item.flow = { ...flow, held: false };
    return { workItem: item };
  }
  // 단계 줄과 확인 (`work_item_steps_pg.rs`): 끝난 줄에 온 답은 409이고, 시각은 본인의 줄에만 있다.
  const at = /\/work-items\/(\d+)\/(steps|links|confirm)$/.exec(url.pathname);
  if (at) {
    const number = Number(at[1]);
    const item = Object.values(server.items).flat().find((i) => i.number === number);
    if (!item || !server.projects.some((p) => p.id === item.projectId)) throw notFound();
    if (at[2] === "links") return { links: [], signal: null };
    const flow = item.flow as Record<string, unknown> | undefined;
    if (at[2] === "steps") {
      server.stepReads.push(number);
      if (server.stepsFail) throw new ApiError(400, "x");
      const holder = server.holders[number];
      const stageChoices = server.own[number] ? [{ stageId: server.own[number], handler: { kind: "any", memberId: null, ownerMemberId: null, tool: null, available: true }, current: true }] : [];
      if (server.lines[number]) return { steps: server.lines[number], needs: [], stageChoices, skippedStageIds: [] };
      if (holder) return { steps: [{ id: "x", seq: 1, stageId: "s1", stageName: "만들기", actor: "agent", outcome: "open", holderMemberId: holder, agentReport: false, note: {} }], needs: [], stageChoices, skippedStageIds: [] };
      return {
        steps: [
          { id: flow?.stepId ?? "x", seq: 2, stageId: "s2", stageName: "확인", actor: "person", reviewerMemberId: flow?.reviewerMemberId, outcome: "open", agentReport: false, note: {} },
          { id: "old", seq: 1, stageId: "s1", stageName: "만들기", actor: "agent", outcome: "handed_on", holderMemberId: AGENT, agentReport: true, note: { done: "카드 열두 종류를 넣어 봤어요", caution: "법인 카드는 못 해 봤어요" } },
        ],
        needs: [], stageChoices: [], skippedStageIds: [],
      };
    }
    const body = JSON.parse(init!.body!) as Record<string, unknown>;
    server.confirms.push({ number, body });
    if (server.after === null) {
      item.flow = { textVersion: "v", stageId: "s1", held: false, blocked: false, assigneeAccepted: true };
      throw new ApiError(409, "this confirmation is already decided", "work_item_step_closed");
    }
    if (server.after === "done") Object.assign(item, { state: "done", flow: { textVersion: "v", stageId: "s2", held: false, blocked: false, assigneeAccepted: true } });
    else item.flow = server.after;
    const { activity: _none, ...answered } = item;
    return { workItem: answered };
  }
  const [, one, rest] = /\/projects(?:\/([^/]+)(\/.*)?)?$/.exec(url.pathname) ?? [];
  if (url.pathname.includes("/projects")) {
    if (!server.on) throw notFound();
    if (one === undefined && init?.method === "POST") {
      const born = { id: `0190cccc-0000-7000-8000-0000000001${String(server.projects.length).padStart(2, "0")}`, name: (JSON.parse(init.body!) as { name: string }).name, role: "lead" };
      server.projects.push(born);
      if (server.createLost) throw new TypeError("network");
      return detailOf(born);
    }
    if (one === undefined && server.listHangs) return new Promise(() => {});
    if (one === undefined) return { projects: server.projects.filter((p) => (p.archived === true) === (url.searchParams.get("state") === "archived")).map(project), nextCursor: null };
    const found = server.projects.find((p) => p.id === one);
    if (!found) throw notFound();
    // 넣을 수 없는 에이전트의 답은 못 보는 프로젝트의 답과 같은 404다(`projects_pg.rs` an_agent_is_usable_only_if_the_lead_can_call_it).
    if (rest === "/members" && init?.method === "POST" && !server.addable) throw notFound();
    if (rest === undefined && init?.method === "PATCH") server.patches.push(JSON.parse(init.body!));
    if (rest?.startsWith("/stages/") && init?.method === "PATCH") {
      const { handler } = JSON.parse(init.body!) as { handler: { kind: string; memberId?: string } };
      server.handlers.push(handler);
      // 그 단계에서 쥔 것을 놓는다. 그 업무만의 맡는 쪽을 정해 둔 것은 두고 간다(`projects.rs` set_stage_handler).
      const stageId = rest.slice("/stages/".length);
      for (const item of server.items[one!] ?? []) if ((item.flow as { stageId?: string } | undefined)?.stageId === stageId && server.own[item.number as number] !== stageId) item.flow = { ...(item.flow as object), held: false };
      server.madeBy = handler.kind === "agent" ? handler.memberId! : null;
    }
    return detailOf(found);
  }
  // 볼 수 없는 프로젝트로 거르면 서버는 404가 아니라 빈 목록을 준다.
  const id = url.searchParams.get("project")!;
  const done = url.searchParams.get("group") === "done";
  const rows = (server.projects.some((p) => p.id === id) ? server.items[id] ?? [] : []).filter((i) => (i.state !== "open") === done);
  const page = { workItems: rows, counts: { open: rows.length, done: 0 } };
  return server.hold === null ? page : server.hold.then(() => page);
};
vi.mock("@momo/core/lib/api", async (orig) => ({
  ...(await orig<object>()),
  fetchInbox: async () => ({
    items: [], nextCursor: null, unreadCount: 0,
    workArrivals: [
      ...server.returned.map((projectId) => ({ kind: "returned", projectId, projectName: "새 프로젝트", byMemberId: PEER, number: 3, title: "되돌아온 업무", hasDescription: null, textVersion: null, reason: null })),
      ...server.unseen.map((projectId) => ({ kind: "joined", projectId, projectName: "새 프로젝트", byMemberId: PEER })),
    ],
  }),
  // `projects_pg.rs`: 지금 볼 수 있는 프로젝트가 아니면 없는 id와 같은 404다. 빠진 프로젝트의 줄은 다음 읽기에서 없다.
  markInboxItemRead: async (_ws: string, id: string) => {
    server.seen.push(id);
    // 되풀이해 보내는 잘못이 생기면 멎지 않고 수로 드러나게 한다.
    if (server.seen.length > 9) return new Promise<never>(() => {});
    server.unseen = server.unseen.filter((p) => p !== id);
    if (!server.projects.some((p) => p.id === id && !p.archived)) throw notFound();
    return { id, readAtMs: 1, unreadCount: 0 };
  },
  authedRequest: async (path: string, init?: { method?: string; body?: string }) => {
    const body = await answer(path, init);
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
const roster = { role: "member" };
const members = () => [
  { id: ME, kind: "human", displayName: "한지후", handle: "jihu", status: "active", role: roster.role },
  { id: PEER, kind: "human", displayName: "이서연", handle: "seoyeon", status: "active", role: "member" },
  { id: AGENT, kind: "agent", displayName: "가람", handle: "garam", status: "active" },
] as RosterMember[];
vi.mock("@/features/workspace/useWorkspace", () => ({ useDirectory: () => ({ directory: makeDirectory(members()), isPending: false }) }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));
vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));
vi.mock("@/features/settings/appearance/TryOnHeadSlot", () => ({ TryOnHeadSlot: () => null }));
vi.mock("@/features/workTab/jobs/WorkJobsRoute", () => ({ WorkJobsRoute: () => createElement("div", { "data-testid": "jobs" }) }));
vi.mock("@/features/workbench/agent/ConnectedTerminalDock", () => ({ ConnectedTerminalDock: () => null }));
vi.mock("@/features/workConsole/WorkConsoleRoute", () => ({ WorkConsoleRoute: () => null }));

const { writeProjectLook } = await import("./projectMemory");
const { WorkRoute } = await import("@/features/workTab/WorkRoute");

let client: QueryClient;
function open(entry = "/work", kept = new QueryClient()) {
  client = kept;
  return render(createElement(QueryClientProvider, { client },
    createElement(MemoryRouter, { initialEntries: [entry] },
      createElement(Routes, null, createElement(Route, { path: "/work", element: createElement(WorkRoute) })))));
}
const cached = () => JSON.stringify(client.getQueryCache().getAll().map((q) => q.state.data ?? null));
/** P1의 업무가 바뀌었다는 신호. 값은 싣지 않는다. */
const signal = (number: number) => act(() => personal.onFrame({ type: "work_item.changed", v: 1, payload: { project_id: P1, work_item_id: "x", work_item_number: number } }));

beforeEach(() => {
  window.localStorage.clear();
  roster.role = "member";
  Object.assign(server, {
    on: true, createFails: false, created: [], addable: true, createLost: false, listHangs: false, patches: [], confirms: [], takes: [], releases: [], rewords: [], rewordFails: false, hold: null, after: null, staged: false, holders: {}, stepsFail: false, lines: {}, own: {}, stepReads: [], crewed: false, madeBy: null, handlers: [], unseen: [], returned: [], seen: [],
    projects: [{ id: P1, name: "결제 새로 짓기" }, { id: P2, name: "겨울 소식지" }],
    items: { [P1]: [work(1, P1, "카드 등록 화면", "approval"), work(2, P1, "결제 승인 서버", "working")], [P2]: [work(3, P2, "여는 글")] },
  });
});
afterEach(cleanup);

describe("프로젝트 화면 (#8202)", () => {
  it("기능이 없는 서버(404)와 게스트는 지금 화면 그대로고, 프로젝트가 없는 멤버에게는 만들기가 선다", async () => {
    server.on = false;
    open();
    await screen.findByTestId("jobs");
    cleanup();
    // 서버는 게스트에게도 빈 목록을 준다. 만들 수도 들 수도 없는 사람이라 지금 화면이다.
    Object.assign(server, { on: true, projects: [] });
    window.localStorage.clear();
    roster.role = "guest";
    open();
    await screen.findByTestId("jobs");
    cleanup();
    window.localStorage.clear();
    roster.role = "member";
    open();
    // 프로젝트 화면의 묶음을 이 파일에서 처음 받는 자리다. 컴퓨터가 바쁘면 기본 1초를 넘긴다.
    await screen.findByTestId("projects-route", {}, { timeout: 10_000 });
    expect(screen.queryByTestId("jobs")).toBeNull();
  }, 20_000);

  it("옛 주소와 카드 링크는 프로젝트가 있어도 지금 화면이다", async () => {
    for (const entry of ["/work?who=mine", "/work?view=team", "/work?card=s1"]) {
      open(entry);
      await screen.findByTestId("jobs");
      cleanup();
    }
  });

  it("프로젝트를 열면 그 프로젝트의 「들어왔어요」만 걷힌다. 업무만 연 주소에서도 같고, 한눈에만 열면 그대로다", async () => {
    server.unseen = [P1, P2];
    open("/work");
    await screen.findByText("결제 새로 짓기");
    await act(async () => { await new Promise((done) => setTimeout(done, 30)); });
    expect(server.seen).toEqual([]);
    cleanup();
    open(`/work?project=${P1.toUpperCase()}`);
    await waitFor(() => expect(server.seen).toEqual([P1]));
    await waitFor(() => expect(cached()).not.toContain(`"kind":"joined","projectId":"${P1}"`));
    expect(cached()).toContain(`"kind":"joined","projectId":"${P2}"`);
    // 화면을 연 뒤에 온 줄도 걷힌다.
    server.unseen.push(P1);
    await act(async () => { await client.invalidateQueries({ queryKey: ["projects", "ws", "confirmations"] }); });
    await waitFor(() => expect(server.seen).toEqual([P1, P1]));
    cleanup();
    open("/work?item=3");
    await waitFor(() => expect(server.seen).toEqual([P1, P1, P2]));
    await waitFor(() => expect(cached()).not.toContain('"kind":"joined"'));
    expect(server.seen).toHaveLength(3);
    cleanup();
    // 되돌아온 업무는 열어 보아도 서버에 알릴 것이 없다. 끝내거나 넘겨야 걷힌다.
    server.returned = [P2];
    open("/work?item=3");
    await waitFor(() => expect(cached()).toContain('"kind":"returned"'));
    await act(async () => { await new Promise((done) => setTimeout(done, 100)); });
    expect(server.seen).toHaveLength(3);
  });

  it("들어온 줄을 눌러 왔는데 그 사이 빠졌으면, 한 번 알리고 404여도 다시 읽어 줄을 걷는다", async () => {
    server.projects = server.projects.filter((p) => p.id !== P1);
    server.unseen = [P1];
    open(`/work?project=${P1}`);
    await waitFor(() => expect(server.seen).toEqual([P1]));
    await waitFor(() => expect(cached()).not.toContain('"kind":"joined"'));
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("방금 들어와 받아 둔 목록에 아직 없는 프로젝트를 열어도 한 번만 알린다", async () => {
    server.projects = server.projects.filter((p) => p.id === P2);
    open("/work");
    await screen.findByText("겨울 소식지");
    cleanup();
    server.projects.push({ id: P1, name: "결제 새로 짓기" });
    server.unseen = [P1];
    open(`/work?project=${P1}`, client);
    await screen.findByText("카드 등록 화면");
    await waitFor(() => expect(cached()).not.toContain('"kind":"joined"'));
    expect(server.seen).toEqual([P1]);
  });

  it("열어 보았다고 알리지 못했으면 되풀이해 보내지 않는다", async () => {
    server.unseen = [P1];
    const keep = vi.spyOn(server.unseen, "filter").mockImplementation(() => server.unseen);
    open(`/work?project=${P1}`);
    await waitFor(() => expect(server.seen).toEqual([P1]));
    await act(async () => { await new Promise((done) => setTimeout(done, 100)); });
    expect(server.seen).toEqual([P1]);
    keep.mockRestore();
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
    ["하나뿐인 프로젝트에서 빠지면", () => { server.projects = []; }, "projects-route"],
    ["서버가 기능을 끄면", () => { server.on = false; }, "jobs"],
  ])("%s 받아 둔 것이 남지 않는다", async (_name, lose, then) => {
    // 기능이 꺼지면 프로젝트 화면이 통째로 사라진다. 지우는 일이 그 화면 안에만 있으면 함께 사라져 아무것도 지우지 못한다.
    server.projects = server.projects.slice(0, 1);
    open(`/work?project=${P1}`);
    await screen.findByText("카드 등록 화면");
    lose();
    act(() => personal.onResync());
    await screen.findByTestId(then);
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

  it("창으로 돌아오면 바로 물어, 빠진 프로젝트를 걷는다", async () => {
    open(`/work?project=${P1}`);
    await screen.findByText("카드 등록 화면");
    server.projects = server.projects.filter((p) => p.id !== P1);
    act(() => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(cached()).not.toMatch(/카드 등록 화면|결제 새로 짓기/));
  });

  it.each([
    ["에이전트 넣기", "&tab=team", async () => fireEvent.click(await screen.findByRole("switch"))],
    ["새 업무", "", async () => {
      fireEvent.keyDown(document.body, { code: "KeyC", key: "c" });
      const input = await screen.findByTestId("project-work-new");
      fireEvent.change(input, { target: { value: "환불 처리 서버" } });
      fireEvent.keyDown(input, { key: "Enter" });
    }],
  ])("빠진 뒤의 다음 요청(%s)이 404면, 목록의 답을 기다리지 않고 걷는다", async (_name, tab, ask) => {
    server.projects[0]!.role = "lead";
    open(`/work?project=${P1}${tab}`);
    await waitFor(() => expect(cached()).toContain("카드 등록 화면"));
    await screen.findByRole("heading", { level: 1 });
    server.projects = server.projects.filter((p) => p.id !== P1);
    server.listHangs = true;
    await ask();
    // 업무 목록은 못 보는 프로젝트에도 빈 목록으로 답하므로, 이름까지 사라져야 걷은 것이다.
    await waitFor(() => expect(cached()).not.toMatch(/카드 등록 화면|결제 새로 짓기/));
    expect(screen.queryByTestId("project-page")).toBeNull();
  });

  it("설정을 연 사이 남이 바꾼 이름을 옛 이름으로 되돌려 보내지 않는다", async () => {
    server.projects[0]!.role = "lead";
    open(`/work?project=${P1}`);
    await screen.findByText("카드 등록 화면");
    fireEvent.keyDown(document.querySelector("[aria-haspopup='menu'][aria-label*='결제 새로 짓기']")!, { key: "Enter" });
    fireEvent.click((await screen.findAllByRole("menuitem"))[0]!);
    const [, goal] = await screen.findAllByRole("textbox");
    server.projects[0]!.name = "결제 두 번에";
    act(() => personal.onResync());
    await waitFor(() => expect(cached()).toContain("결제 두 번에"));
    fireEvent.change(goal!, { target: { value: "두 번에 끝나게" } });
    fireEvent.click(screen.getByTestId("project-settings-save"));
    await waitFor(() => expect(server.patches).toEqual([{ goal: "두 번에 끝나게" }]));
  });

  it("설정에서 한 번에 하는 업무의 수를 바꾸면 그 수만 서버의 이름으로 간다", async () => {
    server.projects[0]!.role = "lead";
    open(`/work?project=${P1}`);
    await screen.findByText("카드 등록 화면");
    fireEvent.keyDown(document.querySelector("[aria-haspopup='menu'][aria-label*='결제 새로 짓기']")!, { key: "Enter" });
    fireEvent.click((await screen.findAllByRole("menuitem"))[0]!);
    const limit = await screen.findByTestId("project-active-limit");
    expect(limit.textContent).toBe("3");
    fireEvent.click(limit);
    const numbers = await screen.findAllByRole("option");
    expect([numbers.length, numbers[9]!.textContent]).toEqual([10, "10"]);
    fireEvent.click(numbers[7]!);
    fireEvent.click(screen.getByTestId("project-settings-save"));
    await waitFor(() => expect(server.patches).toEqual([{ maxActiveSteps: 8 }]));
  });

  // 에이전트가 단계를 스스로 시작하는 칸(WV-9)이 서기 전에는, 에이전트에게 맡긴 단계를 사람의 도구도 가져가지 못한다.
  it("에이전트는 단계를 맡을 수 없고, 이미 맡겨 둔 단계는 까닭을 말하며 비는 쪽으로 되돌릴 수 있다", async () => {
    server.projects[0]!.role = "lead";
    Object.assign(server, { crewed: true, madeBy: AGENT });
    open(`/work?project=${P1}&tab=team`);
    const stage = (await screen.findByText("만들기")).closest("li")!;
    const cannot = "Can't start work on its own yet";
    expect(stage.textContent).toContain(cannot);
    // 넣어도 아직 하는 일이 없으므로 「비어 있어요」라고 하지 않는다.
    expect((await screen.findByRole("switch")).closest("li")!.textContent).toContain(cannot);
    fireEvent.click(within(stage).getByRole("button"));
    const [any, agent] = await screen.findAllByRole("option");
    expect([agent!.getAttribute("aria-disabled"), agent!.textContent]).toEqual(["true", expect.stringContaining(cannot)]);
    fireEvent.click(agent!);
    expect(server.handlers).toEqual([]);
    fireEvent.click(any!);
    await waitFor(() => expect(server.handlers).toEqual([{ kind: "any" }]));
    await waitFor(() => expect(stage.textContent).not.toContain(cannot));
  });

  /** 「만들기」를 가람이 맡고 있고, 그 단계에서 도구가 쥔 업무가 셋 있다. 하나는 그 업무만의 맡는 쪽을 따로 정해 둬서 서버가 놓지 않는다. */
  const busyStage = () => {
    server.projects[0]!.role = "lead";
    Object.assign(server, { crewed: true, madeBy: AGENT, holders: { 1: AGENT, 2: ME, 3: ME }, own: { 3: "s1" } });
    server.items[P1] = [1, 2, 3].map((n) => ({ ...work(n, P1, `업무 ${n}`, "working"), flow: { textVersion: "v", stageId: "s1", stepId: "x", held: true, blocked: false, assigneeAccepted: true } }));
    server.items[P1]!.push({ ...work(4, P1, "기다리는 업무"), flow: { textVersion: "v", stageId: "s1", stepId: "y", held: false, blocked: false, assigneeAccepted: true } });
  };
  const toAnySide = async () => {
    const stage = (await screen.findByText("만들기")).closest("li")!;
    await waitFor(() => expect(cached()).toContain('"held":true'));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    fireEvent.click(within(stage).getByRole("button"));
    fireEvent.click((await screen.findAllByRole("option"))[0]!);
    return stage;
  };

  it("맡는 쪽을 바꾸면 멈추는 업무가 있을 때, 그 수를 말하고 먼저 묻는다. 그만두면 아무것도 가지 않는다", async () => {
    busyStage();
    open(`/work?project=${P1}&tab=team`);
    await toAnySide();
    const ask = await screen.findByTestId("project-stage-change");
    expect(ask.textContent).toContain("2 work items in progress will stop.");
    expect(server.handlers).toEqual([]);
    fireEvent.click(within(ask).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByTestId("project-stage-change")).toBeNull());
    expect(server.handlers).toEqual([]);
    await toAnySide();
    const again = await screen.findByTestId("project-stage-change");
    // 확정 단추는 선 뒤 0.5초 동안 눌림을 받지 않는다.
    await act(async () => { await new Promise((r) => setTimeout(r, 600)); });
    fireEvent.click(within(again).getByRole("button", { name: "Change" }));
    await waitFor(() => expect(server.handlers).toEqual([{ kind: "any" }]));
    await waitFor(() => expect(screen.queryByTestId("project-stage-change")).toBeNull());
    // 신호가 끊겨 있어도, 누른 내 화면에는 놓인 업무가 쥔 것으로 남지 않는다(따로 정해 둔 하나만 남는다).
    await waitFor(() => expect(cached().match(/"held":true/g)).toHaveLength(1));
  });

  it("물음이 열려 있는 동안 도구가 업무를 더 가져가면, 멈출 수도 지금의 수로 바뀐다", async () => {
    busyStage();
    open(`/work?project=${P1}&tab=team`);
    await toAnySide();
    const ask = await screen.findByTestId("project-stage-change");
    expect(ask.textContent).toContain("2 work items in progress will stop.");
    server.holders[4] = ME;
    Object.assign(server.items[P1]![3]!, { flow: { ...(server.items[P1]![3]!.flow as object), held: true } });
    signal(4);
    await waitFor(() => expect(ask.textContent).toContain("3 work items in progress will stop."));
  });

  it("누가 쥐었는지 읽지 못했으면 수를 지어내지 않고 묻는다", async () => {
    busyStage();
    server.stepsFail = true;
    open(`/work?project=${P1}&tab=team`);
    await toAnySide();
    const ask = await screen.findByTestId("project-stage-change");
    expect(ask.textContent).toContain("Any work in progress will stop.");
    expect(ask.textContent).not.toMatch(/\d/);
    expect(server.handlers).toEqual([]);
  });

  it("업무 하나에서도 에이전트를 고를 수 없다", async () => {
    server.projects[0]!.role = "lead";
    server.crewed = true;
    server.items[P1] = [{ ...work(1, P1, "카드 등록 화면"), flow: { textVersion: "v", stageId: "s1", stepId: "x", held: false, blocked: false, assigneeAccepted: true } }];
    open(`/work?project=${P1}&item=1`);
    fireEvent.click(await screen.findByRole("button", { name: /^Agent/ }));
    const agent = (await screen.findAllByRole("option")).find((o) => o.textContent!.includes("가람"))!;
    expect([agent.getAttribute("aria-disabled"), agent.textContent]).toEqual(["true", expect.stringContaining("Can't start work on its own yet")]);
  });

  it("「맡길 수 있어요」는 맡길 수 있는 업무에만 선다: 손으로 하고 있는 것도, 담당이 프로젝트에 없는 것도 아니다", async () => {
    const going = (n: number, title: string, facts: object) => ({
      ...work(n, P1, title), openStatus: "in_progress",
      flow: { textVersion: "v", stageId: "s2", stepId: "x", held: false, blocked: false, assigneeAccepted: true, assigneeAvailable: true, byHand: false, ...facts },
    });
    server.items[P1] = [going(1, "손으로 하는 일", { byHand: true }), going(2, "도구가 쥐었다 놓은 일", {}), { ...going(3, "빠진 사람의 일", { assigneeAvailable: false }), assigneeMemberId: PEER }];
    open(`/work?project=${P1}`);
    const row = (n: number) => document.querySelector<HTMLElement>(`.work-row[data-work-item="${n}"]`);
    const state = (n: number) => row(n)?.querySelector(".work-row-state [data-work-state]")?.getAttribute("data-work-state");
    // 목록이 선 첫 순간부터 제자리다: 업무마다의 단계 줄을 기다리지도, 묻지도 않는다.
    const first: unknown[] = [];
    const watch = new MutationObserver(() => { if (row(3) && first.length === 0) first.push(state(1), state(2), state(3)); });
    watch.observe(document.body, { childList: true, subtree: true });
    await waitFor(() => expect(first).toEqual(["doing", "ready", "blocked"]));
    watch.disconnect();
    expect(server.stepReads).toEqual([]);
    // 담당을 바꾸면 풀린다. 그 사람을 말한다.
    expect(row(3)!.textContent).toContain("이서연 can't see this project right now");
  });

  it("「사람과 에이전트」에서 설정의 「명령줄·AI 도구」로, 이 프로젝트를 고른 채 간다. 이끄는 사람이 아니어도 서고 보관한 프로젝트에는 없다", async () => {
    server.projects = [{ id: P1, name: "결제 새로 짓기" }];
    open(`/work?project=${P1}&tab=team`);
    const link = await screen.findByRole("link", { name: "CLI & AI tools" });
    expect(link.getAttribute("href")).toBe(`/settings?section=devTools&project=${P1}`);
    cleanup();
    server.projects[0]!.archived = true;
    open(`/work?project=${P1}&tab=team`);
    await screen.findByTestId("project-team");
    expect(screen.queryByTestId("project-tools")).toBeNull();
  });

  it("사람과 에이전트: 읽는 차례와 Tab 차례가 보이는 차례다. 한 줄로 쌓이면 단계 · 사람이 앞서고, 나란히 서면 에이전트가 앞선다 (#8126)", async () => {
    server.projects[0]!.role = "lead";
    // jsdom에는 배치가 없다. 그려진 칸의 폭만 준다. 어느 폭에서 몇 칸인지는 `projectTeamOrder.browser.test.ts`가 실제 엔진으로 잰다.
    const real = window.getComputedStyle.bind(window);
    let columns = "320px";
    const style = vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) =>
      el.classList.contains("project-team") ? ({ gridTemplateColumns: columns } as CSSStyleDeclaration) : real(el, pseudo));
    // 지켜보라고 한 상자의 크기가 바뀔 때만 알린다.
    const watched = new Map<Element, () => void>();
    vi.stubGlobal("ResizeObserver", class {
      constructor(private readonly tell: () => void) {}
      observe(el: Element) { watched.set(el, this.tell); }
      unobserve(el: Element) { watched.delete(el); }
      disconnect() { for (const [el, tell] of watched) if (tell === this.tell) watched.delete(el); }
    });
    const orders = { "320px": ["Who takes each stage", "People", "Agents"], "400px 600px": ["Agents", "Who takes each stage", "People"] };
    try {
      for (const [first, then] of [["320px", "400px 600px"], ["400px 600px", "320px"]] as const) {
        columns = first;
        open(`/work?project=${P1}&tab=team`);
        const team = await screen.findByTestId("project-team");
        const order = () => [...team.querySelectorAll("h2")].map((h) => h.textContent);
        expect(order(), first).toEqual(orders[first]);
        // 열어 둔 채 창의 폭을 바꾸면 차례도 따라 바뀐다.
        columns = then;
        act(() => watched.get(team)?.());
        expect(order(), `${first} → ${then}`).toEqual(orders[then]);
        cleanup();
        expect(watched.has(team)).toBe(false);
      }
    } finally {
      vi.unstubAllGlobals();
      style.mockRestore();
    }
  });

  it("에이전트를 넣지 못한 404로는 프로젝트를 걷지 않는다", async () => {
    server.projects[0]!.role = "lead";
    server.addable = false;
    open(`/work?project=${P1}&tab=team`);
    fireEvent.click(await screen.findByRole("switch"));
    await screen.findByRole("alert");
    expect(screen.getByTestId("project-team")).not.toBeNull();
    expect(cached()).toContain("결제 새로 짓기");
  });

  it("보관한 프로젝트는 열어도 걷히지 않고, 고치는 것은 없이 빼기와 나가기만 남는다", async () => {
    Object.assign(server.projects[0]!, { archived: true, role: "lead" });
    open(`/work?project=${P1}&tab=team`);
    await screen.findByTestId("project-team");
    expect(screen.queryByRole("switch")).toBeNull();
    fireEvent.keyDown(document.querySelector("[aria-haspopup='menu'][aria-label*='이서연']")!, { key: "Enter" });
    expect((await screen.findAllByRole("menuitem")).map((i) => i.textContent)).toHaveLength(1);
    cleanup();
    open(`/work?project=${P1}`);
    await screen.findByText("카드 등록 화면");
    expect(document.querySelector("[data-new-work], [data-work-item] button")).toBeNull();
  });

  it("새 프로젝트: 두 번 눌러도, 답을 못 받고 다시 눌러도 하나만 생긴다", async () => {
    Object.assign(server, { projects: [], createLost: true });
    open();
    await screen.findByTestId("projects-route");
    fireEvent.click(document.querySelector(".project-new")!);
    fireEvent.change(await screen.findByTestId("new-project-name"), { target: { value: "봄 소식지" } });
    const form = document.querySelector("form")!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await screen.findByRole("alert");
    expect(server.projects).toHaveLength(1);
    server.createLost = false;
    fireEvent.submit(form);
    await screen.findByTestId("project-team");
    expect(server.projects).toHaveLength(1);
  });

  it("사람: 남의 승인을 기다리는 업무도 하고 있는 일이고, 가나다순이며, 개수를 말하지 않는다", async () => {
    server.items[P1] = [
      ...Array.from({ length: 7 }, (_, i) => ({ ...work(20 + i, P1, `예정 ${"가나다라마바사"[i]}`), assigneeMemberId: PEER })),
      { ...work(30, P1, "해외 카드 결제", "approval"), assigneeMemberId: PEER },
    ];
    open("/work?view=people");
    const card = (await screen.findByText("해외 카드 결제")).closest("section[data-person]")!;
    const [now, next] = [...card.querySelectorAll("section")];
    expect(now!.textContent).toContain("해외 카드 결제");
    expect(next!.textContent).not.toContain("해외 카드 결제");
    expect([...document.querySelectorAll("section[data-person]")].map((s) => s.getAttribute("data-person"))).toEqual([PEER, ME]);
    // 다섯만 서고 나머지는 「더 보기」인데, 몇 개인지는 말하지 않는다(ADR-0236 S9).
    expect(next!.querySelectorAll(".work-held")).toHaveLength(5);
    expect(card.textContent).not.toMatch(/\d/);
  });

  it("시각이 없는 프레임이 내 개인 채널로 오면 그 프로젝트를 다시 읽는다", async () => {
    open(`/work?project=${P1}`);
    await screen.findByText("카드 등록 화면");
    expect(personal.member).toBe(ME);
    server.items[P1]!.push(work(4, P1, "부분 환불"));
    act(() => personal.onFrame({ type: "work_item.changed", v: 1, payload: { project_id: P1.toUpperCase(), work_item_id: "x", work_item_number: 4 } }));
    await screen.findByText("부분 환불");
  });

  it("다른 화면에 있는 동안 바뀐 업무는, 받아 둔 답이 아직 새것이어도 돌아오면 바로 선다", async () => {
    // 앱과 같은 30초. 프레임은 이 화면이 서 있을 때만 듣는다.
    const kept = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000 } } });
    open(`/work?project=${P1}`, kept);
    await screen.findByText("카드 등록 화면");
    cleanup();
    server.items[P1]!.push(work(4, P1, "부분 환불"));
    open(`/work?project=${P1}`, kept);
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

  const waits = (stepId: string, reviewerMemberId = ME) => ({ textVersion: "v", stageId: "s2", stepId, reviewerMemberId, reviewerAvailable: true, held: false, blocked: false, assigneeAccepted: true });
  /** 막 선 결정 단추는 1초 동안 포인터를 받지 않는다. 글쇠의 누름(`detail: 0`)은 받는다. */
  const press = (el: Element) => fireEvent.click(el, { detail: 0 });
  const yes = () => document.querySelector("[data-decision='yes']")!;

  it("확인할 사람이 아니면 이끄는 사람이고 담당이어도 확인하는 단추가 없다", async () => {
    server.projects[0]!.role = "lead";
    server.items[P1] = [{ ...work(1, P1, "카드 등록 화면"), flow: waits("step-1", PEER) }];
    open(`/work?project=${P1}&item=1`);
    await screen.findByTestId("work-confirm");
    await screen.findAllByText("법인 카드는 못 해 봤어요");
    expect(document.querySelector("[data-decision]")).toBeNull();
    cleanup();
    open();
    await screen.findByTestId("work-decisions");
    expect(document.querySelector("[data-decision]")).toBeNull();
  });

  it("쪽지의 결과물에서는 허락된 주소만 눌러 열린다. 비슷하게 생긴 주소와 다른 칸의 주소는 쓴 글자 그대로다", async () => {
    server.items[P1] = [{ ...work(1, P1, "카드 등록 화면"), flow: waits("step-1", PEER) }];
    // 첫 주소는 쓴 글자와 여는 주소가 다르다: 여는 것은 확인을 지난 꼴이지 쓴 글자가 아니다.
    const results = "PR https://github.com/Acme/App/pull/12?x=1 , https://linear.app/acme/issue/A-1\nhttps://github.com.evil.test/a https://me@github.com/a https://evil.test/github.com http://github.com/a";
    server.lines[1] = [
      { id: "step-1", seq: 2, stageId: "s2", stageName: "확인", actor: "person", reviewerMemberId: PEER, outcome: "open", agentReport: false, note: {} },
      { id: "old", seq: 1, stageId: "s1", stageName: "만들기", actor: "agent", outcome: "handed_on", holderMemberId: AGENT, agentReport: true, note: { done: "https://github.com/acme/app/pull/99", results } },
    ];
    open(`/work?project=${P1}&item=1`);
    await waitFor(() => expect(document.querySelector("[data-testid='work-confirm'] [data-field='results']")).not.toBeNull());
    const field = document.querySelector("[data-testid='work-confirm'] [data-field='results'] dd")!;
    expect(field.textContent).toBe(results);
    expect([...field.querySelectorAll("a")].map((a) => [a.getAttribute("href"), a.textContent, a.getAttribute("rel")])).toEqual([
      ["https://github.com/acme/app/pull/12", "https://github.com/Acme/App/pull/12?x=1", expect.stringContaining("noopener")],
      ["https://linear.app/acme/issue/A-1", "https://linear.app/acme/issue/A-1", expect.stringContaining("noopener")],
    ]);
    expect(document.querySelectorAll("[data-field='done'] a")).toHaveLength(0);
  });

  it("승인을 두 번 눌러도 본 줄에 한 번만 가고, 바로 이어 내 차례가 된 다음 확인에는 닿지 않는다", async () => {
    server.items[P1] = [{ ...work(1, P1, "카드 등록 화면"), flow: waits("step-1") }];
    server.after = waits("step-2");
    open();
    await screen.findByText("법인 카드는 못 해 봤어요");
    const button = yes();
    // 화면이 다시 그려지기 전에 온 두 번째 누름이다. 도는 표시가 막아 주기 전이라 보내는 자리가 스스로 막아야 한다.
    act(() => { for (let i = 0; i < 2; i += 1) button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 })); });
    await waitFor(() => expect(cached()).toContain("step-2"));
    press(button);
    await act(async () => { await Promise.resolve(); });
    expect(server.confirms).toEqual([{ number: 1, body: { stepId: "step-1", decision: "pass" } }]);
    expect(yes()).not.toBeNull();
  });

  it("그 사이 끝난 확인을 누르면 실패가 아니라 이미 정해졌다고 하고, 줄은 제자리에 남는다", async () => {
    server.items[P1] = [{ ...work(1, P1, "카드 등록 화면"), flow: waits("step-1") }];
    open();
    await screen.findByText("법인 카드는 못 해 봤어요");
    press(yes());
    await screen.findByText(/이미 정해졌어요|Already decided/);
    await waitFor(() => expect(document.querySelector("[data-decision]")).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("카드 등록 화면")).not.toBeNull();
  });

  it("마지막 열린 업무를 승인해 끝내도 판과 흐름 탭이 사라지지 않고 끝난 것으로 선다", async () => {
    server.projects = server.projects.slice(0, 1);
    server.items[P1] = [{ ...work(1, P1, "카드 등록 화면"), flow: waits("step-1") }];
    server.after = "done";
    open(`/work?project=${P1}&item=1`);
    await screen.findByTestId("work-confirm");
    const missing: unknown[] = [];
    const watch = new MutationObserver(() => { if (screen.queryByTestId("work-detail-missing")) missing.push(1); });
    watch.observe(document.body, { childList: true, subtree: true });
    press(yes());
    await waitFor(() => expect(screen.queryByTestId("work-confirm")).toBeNull());
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    watch.disconnect();
    expect(missing).toEqual([]);
    expect(screen.getByTestId("work-detail").querySelector("[data-work-state='done']")).not.toBeNull();
    expect(document.querySelector("a[href*='tab=flow']")).not.toBeNull();
  });

  it("덩어리가 있는 빈 프로젝트에서 이어서 만들어도 치던 줄이 남는다", async () => {
    server.staged = true;
    server.items[P1] = [];
    open(`/work?project=${P1}`);
    await waitFor(() => expect(document.querySelector("[data-new-work]")).not.toBeNull());
    fireEvent.keyDown(document.body, { code: "KeyC", key: "c" });
    const input = await screen.findByTestId("project-work-new");
    for (const title of ["첫째", "둘째"]) {
      fireEvent.change(input, { target: { value: title } });
      fireEvent.keyDown(input, { key: "Enter" });
      await screen.findByText(title);
      await waitFor(() => expect(server.items[P1]!.some((i) => i.title === title)).toBe(true));
      await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
      expect(screen.getByTestId("project-work-new")).toBe(input);
    }
  });

  it("프로젝트에서 빠지면 열린 판의 쪽지와 끝난 업무까지 걷힌다", async () => {
    server.items[P1] = [{ ...work(1, P1, "카드 등록 화면"), flow: waits("step-1", PEER) }, { ...work(2, P1, "옛 화면 치우기"), state: "done", flow: { textVersion: "v", held: false, blocked: false, assigneeAccepted: true } }];
    open(`/work?project=${P1}&item=1`);
    await waitFor(() => { expect(cached()).toContain("법인 카드는 못 해 봤어요"); expect(cached()).toContain("옛 화면 치우기"); });
    server.projects = server.projects.filter((p) => p.id !== P1);
    act(() => personal.onResync());
    await waitFor(() => expect(cached()).not.toMatch(/법인 카드는 못 해 봤어요|옛 화면 치우기|결제 새로 짓기/));
    expect(document.body.textContent).not.toContain("법인 카드는 못 해 봤어요");
  });

  const flowOf = (textVersion: string, assigneeAccepted: boolean) => ({ textVersion, stageId: "s1", stepId: "x", held: false, blocked: false, assigneeAccepted });
  const proposal = (number: number, title: string, description: string) => ({ ...work(number, P1, title), createdVia: "dev", proposal: true, description, flow: { textVersion: `${number}-1`, held: false, blocked: false, assigneeAccepted: false } });
  const taking = () => screen.getByTestId("work-take");

  it("남이 맡긴 업무: 읽은 글의 판을 보내고, 그 사이 바뀌었으면 바뀐 글을 보인 뒤에야 다시 보낸다", async () => {
    server.items[P1] = [{ ...work(1, P1, "카드 등록 화면"), description: "사진으로도 넣어요", flow: flowOf("v1", false) }];
    open(`/work?project=${P1}&item=1`);
    await screen.findByText("사진으로도 넣어요");
    // 화면이 읽은 뒤에 이끄는 사람이 글을 고쳤다. 신호는 아직 오지 않았다.
    Object.assign(server.items[P1]![0]!, { description: "다른 저장소로 보내 주세요", flow: flowOf("v2", false) });
    let release = () => {};
    server.hold = new Promise((r) => { release = r; });
    const button = taking();
    act(() => { for (let i = 0; i < 2; i += 1) button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 })); });
    // 거절은 왔고 바뀐 글은 아직 오지 않았다. 옛 글 위에서 다시 눌러도 옛 판을 되풀이해 보내지 않는다.
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    press(taking());
    expect(server.takes).toHaveLength(1);
    await act(async () => { release(); await Promise.resolve(); });
    await screen.findByRole("alert");
    expect(screen.getByText("다른 저장소로 보내 주세요")).not.toBeNull();
    expect(server.takes).toEqual([{ textVersion: "v1" }]);
    press(screen.getByTestId("work-reread"));
    expect(screen.queryByRole("alert")).toBeNull();
    press(taking());
    await waitFor(() => expect(screen.queryByTestId("work-take")).toBeNull());
    expect(server.takes).toEqual([{ textVersion: "v1" }, { textVersion: "v2" }]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("남이 맡긴 업무: 읽는 동안 신호가 먼저 와 글이 바뀌었으면 받지 않고, 바뀐 글의 처음으로 데려간 뒤에 받는다", async () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    server.items[P1] = [{ ...work(1, P1, "카드 등록 화면"), description: "사진으로도 넣어요", flow: flowOf("v1", false) }];
    open(`/work?project=${P1}&item=1`);
    await screen.findByText("사진으로도 넣어요");
    expect(taking().textContent).toBe("Accept");
    Object.assign(server.items[P1]![0]!, { description: "다른 저장소로 보내 주세요", flow: flowOf("v2", false) });
    signal(1);
    await screen.findByText("다른 저장소로 보내 주세요");
    expect(screen.queryByTestId("work-take")).toBeNull();
    expect(screen.getByRole("alert").textContent).toBe("The text changed in the meantime. Read it again before accepting.");
    scrolled.mockClear();
    press(screen.getByTestId("work-reread"));
    expect(server.takes).toEqual([]);
    expect((scrolled.mock.contexts[0] as Element).className).toBe("work-words");
    expect(document.activeElement).toBe(screen.getByTestId("work-detail"));
    expect(screen.queryByRole("alert")).toBeNull();
    press(taking());
    await waitFor(() => expect(server.takes).toEqual([{ textVersion: "v2" }]));
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  });

  it("받은 업무를 읽는 동안 남이 글을 고쳐 받기가 풀려도, 새로 선 받는 자리가 바뀐 글을 먼저 읽게 한다. 내가 고친 글은 내가 읽은 글이다", async () => {
    server.projects[0]!.role = "lead";
    server.items[P1] = [{ ...work(1, P1, "카드 등록 화면"), description: "사진으로도 넣어요", flow: flowOf("v1", true) }];
    open(`/work?project=${P1}&item=1`);
    await screen.findByText("사진으로도 넣어요");
    Object.assign(server.items[P1]![0]!, { description: "다른 저장소로 보내 주세요", flow: flowOf("v2", false) });
    signal(1);
    expect(await screen.findByTestId("work-reread")).not.toBeNull();
    press(screen.getByTestId("work-words-edit"));
    fireEvent.change(screen.getByTestId("work-words-description"), { target: { value: "내가 고친 글" } });
    press(screen.getByTestId("work-words-save"));
    expect((await screen.findByTestId("work-take")).textContent).toBe("Accept");
    expect(screen.getByText("내가 고친 글")).not.toBeNull();
    press(taking());
    await waitFor(() => expect(server.takes).toEqual([{ textVersion: "v2+" }]));
  });

  // 서버는 프로젝트 업무의 하는 쪽(`doerMemberId`)을 채우지 않는다. 목록 · 묶기 · 거르기 · 「사람」이 단계를 쥔 쪽 하나로 가른다.
  const running = () => {
    const held = { ...flowOf("v", true), held: true };
    Object.assign(server, { crewed: true, holders: { 1: AGENT, 2: ME, 3: PEER } });
    server.items[P1] = [[1, "카드 등록 화면"], [2, "결제 승인 서버"], [3, "환불 문구"]].map(([n, title]) => ({ ...work(n as number, P1, title as string, "working"), flow: held }));
    server.items[P2] = [];
  };
  const agents = async () => fireEvent.click(await screen.findByRole("radio", { name: "Agents" }));
  const card = () => document.querySelector(`[data-person="${AGENT}"]`)!;

  it("사람 → 에이전트: 단계를 쥔 에이전트의 일이 서고, 남의 도구가 쥔 것은 말하지 않는다", async () => {
    running();
    open("/work?view=people");
    await agents();
    await waitFor(() => expect(card().textContent).toContain("카드 등록 화면"));
    expect(card().textContent).not.toMatch(/결제 승인 서버|환불 문구|Nothing right now|Nothing planned/);
    fireEvent.click(screen.getByRole("radio", { name: "People" }));
    expect(document.body.textContent).not.toContain("이서연's tool");
    expect(screen.getAllByRole("img", { name: "가람" })).toHaveLength(1);
  });

  it("누가 쥐었는지 읽지 못했으면 「지금은 없어요」라고 하지 않고, 다시 읽으면 선다", async () => {
    running();
    server.stepsFail = true;
    open("/work?view=people");
    await agents();
    const again = within(await screen.findByTestId("projects-partial", {}, { timeout: 5_000 })).getByRole("button");
    expect(card().textContent).not.toMatch(/Nothing right now|카드 등록 화면/);
    server.stepsFail = false;
    fireEvent.click(again);
    await waitFor(() => expect(card().textContent).toContain("카드 등록 화면"));
    expect(screen.queryByTestId("projects-partial")).toBeNull();
  });

  it("목록: 에이전트로 묶기와 거르기가 칸에 선 이름과 같고, 도구는 잘려도 도구로 읽힌다", async () => {
    running();
    writeProjectLook(P1, { quick: null, group: "agent", picked: [] });
    open(`/work?project=${P1}`);
    const heads = () => [...document.querySelectorAll("[data-testid='project-work-list'] h2")].map((h) => h.textContent);
    await waitFor(() => expect(heads().map((h) => /가람|한지후's tool|이서연's tool/.exec(h ?? "")?.[0]).sort()).toEqual(["가람", "이서연's tool", "한지후's tool"]));
    const cell = (n: number) => document.querySelector(`.work-row[data-work-item="${n}"] .work-row-agent [aria-hidden="true"]:not(svg):last-child`)?.textContent;
    expect([cell(2), cell(3)]).toEqual(["My tool", "Tool · 이서연"]);
    cleanup();
    writeProjectLook(P1, { quick: null, group: "state", picked: [`agent:${AGENT}`] });
    open(`/work?project=${P1}`);
    await waitFor(() => expect([...document.querySelectorAll(".work-row")].map((r) => r.getAttribute("data-work-item"))).toEqual(["1"]));
    cleanup();
    server.stepsFail = true;
    open(`/work?project=${P1}`);
    await screen.findByTestId("projects-partial", {}, { timeout: 5_000 });
    expect(document.body.textContent).not.toContain("No work items match");
  });

  it("남에게 맡긴 업무는 그 사람이 받을 때까지 목록과 판에서 아직 받지 않았다고 말한다", async () => {
    server.items[P1] = [
      { ...work(1, P1, "카드 등록 화면"), assigneeMemberId: PEER, flow: flowOf("v1", false) },
      { ...work(2, P1, "결제 승인 서버"), assigneeMemberId: PEER, flow: flowOf("w1", true) },
      { ...work(3, P1, "앞 업무를 기다리는 것"), assigneeMemberId: PEER, flow: { ...flowOf("z1", false), blocked: true } },
    ];
    open(`/work?project=${P1}&item=1`);
    const said = /이서연 hasn't accepted this yet/;
    await screen.findByTestId("work-detail");
    await waitFor(() => expect(screen.getByTestId("work-detail").textContent).toMatch(said));
    const row = (number: number) => document.querySelector(`.work-row[data-work-item="${number}"]`)!.textContent;
    expect(row(1)).toMatch(said);
    expect(row(2)).not.toMatch(said);
    expect(row(3)).toMatch(said);
    // 그 사람이 받았다.
    server.items[P1]![0]!.flow = flowOf("v1", true);
    server.items[P1]![2]!.flow = { ...flowOf("z1", true), blocked: true };
    act(() => personal.onFrame({ type: "work_item.changed", v: 1, payload: { project_id: P1, work_item_id: "x", work_item_number: 1 } }));
    await waitFor(() => expect(document.body.textContent).not.toMatch(said));
  });

  const heldBy = (assigneeMemberId: string, stepId = "x") => ({ ...work(1, P1, "카드 등록 화면"), assigneeMemberId, flow: { ...flowOf("v1", true), stepId, held: true } });
  /** 확정은 창이 선 뒤 잠깐 눌림을 받지 않는다(`CONFIRM_ARM_MS`). */
  const confirmRelease = async () => {
    await act(async () => { await new Promise((r) => setTimeout(r, 550)); });
    press(screen.getByTestId("work-release-confirm-confirm"));
  };

  it("놓기: 한 번 묻고, 놓으면 단추가 사라지며 초점은 판에 남는다", async () => {
    server.items[P1] = [heldBy(ME)];
    open(`/work?project=${P1}&item=1`);
    press(await screen.findByTestId("work-release"));
    expect(server.releases).toEqual([]);
    await confirmRelease();
    await waitFor(() => expect(screen.queryByTestId("work-release")).toBeNull());
    await waitFor(() => expect(screen.queryByTestId("work-release-confirm")).toBeNull());
    expect(server.releases).toEqual(["x"]);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("work-detail")));
  });

  it("놓기를 묻는 사이 도구가 넘겼으면 다음 단계의 쥠은 놓지 않는다", async () => {
    server.items[P1] = [heldBy(ME)];
    open(`/work?project=${P1}&item=1`);
    press(await screen.findByTestId("work-release"));
    server.items[P1] = [heldBy(ME, "y")];
    act(() => personal.onFrame({ type: "work_item.changed", v: 1, payload: { project_id: P1, work_item_id: "x", work_item_number: 1 } }));
    await confirmRelease();
    await waitFor(() => expect(screen.queryByTestId("work-release-confirm")).toBeNull());
    expect(server.releases).toEqual(["x"]);
    expect((server.items[P1]![0]!.flow as { held: boolean }).held).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByTestId("work-release")).not.toBeNull();
  });

  it("놓기는 누가 쥔 업무의 담당과 이끄는 사람에게만 선다", async () => {
    for (const [row, role, archived, shown] of [
      [heldBy(PEER), "member", false, false],
      [heldBy(PEER), "lead", false, true],
      [heldBy(ME), "member", false, true],
      [heldBy(ME), "lead", true, false],
      [{ ...heldBy(ME), flow: flowOf("v1", true) }, "lead", false, false],
    ] as const) {
      Object.assign(server.projects[0]!, { role, archived });
      server.items[P1] = [row];
      open(`/work?project=${P1}&item=1`);
      await screen.findByTestId("work-detail");
      await act(async () => { await Promise.resolve(); });
      expect(screen.queryByTestId("work-release") !== null, `${role} ${archived}`).toBe(shown);
      cleanup();
    }
  });

  it("첫 화면: 남이 맡긴 업무가 결정 대기에 서고, 제목뿐이면 그 자리에서 받는다. 설명이 있으면 다 읽는 판으로 보낸다", async () => {
    server.items[P1] = [
      { ...work(1, P1, "카드 등록 화면"), flow: flowOf("v1", false) },
      { ...work(2, P1, "결제 승인 서버"), description: "사진으로도 넣어요", flow: { ...flowOf("w1", false), blocked: true } },
      { ...work(3, P1, "남의 업무"), assigneeMemberId: PEER, flow: flowOf("z1", false) },
    ];
    server.items[P2] = [{ ...work(4, P2, "여는 글"), flow: { ...flowOf("o", true), stageId: "s2", reviewerMemberId: ME } }];
    open("/work");
    const box = await screen.findByTestId("work-decisions");
    // 뒤에 온 프로젝트의 것이라도 답할 것이 먼저다.
    await waitFor(() => expect([...box.querySelectorAll("[data-work-item]")].map((r) => r.getAttribute("data-work-item"))).toEqual(["4", "2", "1"]));
    const row = (n: number) => box.querySelector<HTMLElement>(`[data-work-item="${n}"]`)!;
    expect(row(1).textContent).toContain("You haven't accepted this yet");
    // 앞 업무를 기다려도 받을 줄은 받을 줄이라고 말한다.
    expect(row(2).textContent).toContain("You haven't accepted this yet");
    expect(within(row(2)).queryByTestId("work-take")).toBeNull();
    expect(within(row(2)).getByRole("link", { name: "Read and accept" }).getAttribute("href")).toContain("item=2");
    // 줄의 「받기」는 인박스와 같은 보조 단추다. 줄마다 검은 단추가 서면 무엇이 먼저인지 알 수 없다(#8126).
    expect(within(row(1)).getByTestId("work-take").classList.contains("control-edge")).toBe(true);
    press(within(row(1)).getByTestId("work-take"));
    await waitFor(() => expect(row(1).textContent).toContain("Accepted"));
    expect(server.takes).toEqual([{ textVersion: "v1" }]);
    expect(within(row(1)).queryByTestId("work-take")).toBeNull();
  });

  /** 손가락과 마우스의 누름. */
  const touch = (el: Element) => { fireEvent.pointerDown(el); fireEvent.click(el, { detail: 1 }); };
  const guarded = () => act(async () => { await new Promise((done) => setTimeout(done, 1050)); });
  /** jsdom에는 배치가 없다. 첫 화면의 줄을 위에서부터 쌓는다: 줄이지 않은 제목은 30자마다 한 줄이고, 근거가 선 줄은 그만큼 높다. */
  const stack = () => vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const all = [...document.querySelectorAll("[data-testid='work-decisions'] [data-work-item]")];
    const above = all.slice(0, Math.max(0, all.findIndex((r) => r.contains(this))));
    const top = above.reduce((sum, r) => {
      const name = r.querySelector("b")!;
      return sum + 50 + 21 * (name.classList.contains("truncate") ? 1 : Math.ceil(name.textContent!.length / 30)) + (r.querySelector(".work-ask-why")?.textContent ? 60 : 0);
    }, 0);
    return { top, width: 1000 } as DOMRect;
  });

  it("첫 화면: 받은 줄의 긴 제목은 줄지 않아 이어서 받을 수 있고, 답해서 줄이 낮아진 바로 뒤의 누름은 아랫줄에 답하지 않는다", async () => {
    const layout = stack();
    try {
      const long = "겨울 꾸러미에 넣을 안내문을 다시 쓰고, 배송 날짜와 교환 방법을 앞으로 옮기고, 받는 사람이 헷갈리지 않게 그림 넣을 자리 비워 두기";
      server.items[P1] = [{ ...work(5, P1, "넷째 업무"), flow: flowOf("e1", false) }, { ...work(6, P1, long), flow: flowOf("f1", false) }, { ...work(7, P1, "확인할 업무 하나"), flow: waits("step-7") }, { ...work(8, P1, "확인할 업무 둘"), flow: waits("step-8") }];
      server.items[P2] = [];
      server.after = { ...flowOf("v", true), stepId: "z" };
      open("/work");
      const box = await screen.findByTestId("work-decisions");
      const row = (n: number) => box.querySelector<HTMLElement>(`[data-work-item="${n}"]`)!;
      await waitFor(() => expect(box.textContent!.split("법인 카드는 못 해 봤어요")).toHaveLength(3));
      const order = [...box.querySelectorAll("[data-work-item]")].map((r) => Number(r.getAttribute("data-work-item")));
      const [first, second] = order.filter((n) => n > 6) as [number, number];
      const [upper, lower] = order.filter((n) => n < 7) as [number, number];
      await guarded();
      touch(within(row(first)).getByRole("button", { name: "Approve" }));
      await waitFor(() => expect(row(first).textContent).toContain("You approved this"));
      touch(within(row(second)).getByRole("button", { name: "Approve" }));
      touch(within(row(lower)).getByTestId("work-take"));
      expect(server.confirms.map((c) => c.number)).toEqual([first]);
      expect(server.takes).toEqual([]);
      await guarded();
      touch(within(row(upper)).getByTestId("work-take"));
      await waitFor(() => expect(row(upper).textContent).toContain("Accepted"));
      expect(row(6).querySelector("b")!.classList.contains("truncate")).toBe(false);
      touch(within(row(lower)).getByTestId("work-take"));
      await waitFor(() => expect(server.takes).toHaveLength(2));
      expect(row(6).querySelector("b")!.classList.contains("truncate")).toBe(false);
    } finally {
      layout.mockRestore();
    }
  });

  it("두 번 누름의 둘째 누름은 막 바뀐 화면의 줄을 열지 않는다", async () => {
    server.items[P1] = [{ ...work(1, P1, "카드 등록 화면"), flow: flowOf("v1", false) }, { ...work(2, P1, "결제 승인 서버", "working"), flow: { ...flowOf("w1", true), held: true } }];
    for (const entry of ["/work", "/work?view=now", `/work?project=${P1}`, `/work?project=${P1}&tab=flow`, `/work?view=people&person=${ME}`]) {
      open(entry);
      await waitFor(() => expect(document.querySelector(".project-open"), entry).not.toBeNull());
      for (const link of document.querySelectorAll(".project-open")) expect(fireEvent.click(link, { detail: 2 }), `${entry} ${link.getAttribute("aria-label")}`).toBe(false);
      expect(screen.queryByTestId("work-detail"), entry).toBeNull();
      cleanup();
    }
    open("/work");
    fireEvent.click((await screen.findByTestId("work-decisions")).querySelector(".project-open")!, { detail: 1 });
    expect(await screen.findByTestId("work-detail")).not.toBeNull();
  });

  it("되돌아온 업무를 열면 누가 왜 되돌렸는지가 맨 위에 선다. 도구가 가져갔거나, 서버가 되돌렸거나, 내가 되돌렸거나, 내 업무가 아니면 서지 않는다", async () => {
    const now = { id: "x", seq: 3, stageId: "s1", stageName: "만들기", actor: "agent", outcome: "open", agentReport: false, note: {} };
    const sent = { id: "r", seq: 2, stageId: "s2", stageName: "확인", actor: "person", reviewerMemberId: PEER, outcome: "returned", endedByMemberId: PEER, agentReport: false, reason: "둘째 줄이 길어요", note: {} };
    const swept = { ...sent, id: "q", reason: undefined, reasonCode: "flow_changed" };
    const mine = { ...work(1, P1, "안내문 쓰기"), flow: flowOf("v1", true) };
    for (const [why, lines, item, says] of [
      ["되돌아옴", [now, sent], mine, "Changes were requested둘째 줄이 길어요"],
      ["그 사이 서버가 닫은 줄을 지나", [{ ...now, seq: 4 }, { ...swept, seq: 3 }, sent], mine, "Changes were requested둘째 줄이 길어요"],
      ["가린 까닭", [now, { ...sent, reason: undefined, redactedByMemberId: PEER }], mine, "Changes were requested"],
      ["도구가 쥠", [{ ...now, holderMemberId: AGENT }, sent], { ...mine, flow: { ...mine.flow, held: true } }, undefined],
      ["서버만 되돌림", [now, swept], mine, undefined],
      ["내가 되돌림", [now, { ...sent, endedByMemberId: ME }], mine, undefined],
      ["통과함", [now, { ...sent, outcome: "handed_on" }], mine, undefined],
      ["남의 업무", [now, sent], { ...mine, assigneeMemberId: PEER }, undefined],
    ] as const) {
      server.items[P1] = [item];
      server.lines[1] = [...lines];
      open(`/work?project=${P1}&item=1`);
      await screen.findByText("Step notes");
      const card = screen.queryByTestId("work-sent-back");
      expect(card === null ? undefined : [...card.querySelectorAll("b, p")].map((e) => e.textContent).join(""), why).toBe(says);
      // 까닭이 서면 「지금: 맡길 수 있어요」는 같은 말이라 따로 서지 않는다(#8126).
      expect(screen.queryByRole("heading", { name: "Now" }) === null, why).toBe(says !== undefined);
      cleanup();
    }
  });

  it("되돌아왔고 아직 받지 않은 업무는 되돌린 까닭이 「받기」보다 위에 선다(폰과 같은 차례)", async () => {
    server.items[P1] = [{ ...work(1, P1, "안내문 쓰기"), flow: flowOf("v1", false) }];
    server.lines[1] = [
      { id: "x", seq: 3, stageId: "s1", stageName: "만들기", actor: "agent", outcome: "open", agentReport: false, note: {} },
      { id: "r", seq: 2, stageId: "s2", stageName: "확인", actor: "person", reviewerMemberId: PEER, outcome: "returned", endedByMemberId: PEER, agentReport: false, reason: "둘째 줄이 길어요", note: {} },
    ];
    open(`/work?project=${P1}&item=1`);
    const card = await screen.findByTestId("work-sent-back");
    const take = within(card.closest(".work-detail-body") as HTMLElement).getByTestId("work-take");
    // 상세에서는 이것이 그 화면의 주 단추다.
    expect(take.classList.contains("bg-primary")).toBe(true);
    expect(card.compareDocumentPosition(take) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("첫 화면: 제목뿐인 줄도, 서 있는 동안 그 제목이 바뀌었으면 그 자리에서 받지 않고 읽을 수 있는 판으로 보낸다", async () => {
    server.items[P1] = [{ ...work(1, P1, "카드 등록 화면"), flow: flowOf("v1", false) }];
    server.items[P2] = [];
    open("/work");
    const box = await screen.findByTestId("work-decisions");
    expect(await within(box).findByTestId("work-take")).not.toBeNull();
    Object.assign(server.items[P1]![0]!, { title: "예전 카드 모두 지우기", flow: flowOf("v2", false) });
    signal(1);
    expect((await within(box).findByRole("link", { name: "Read and accept" })).getAttribute("href")).toContain("item=1");
    expect(within(box).queryByTestId("work-take")).toBeNull();
  });

  it("첫 화면: 승인한 업무를 아직 받지 않았으면, 승인했다고 말한 뒤 받기를 남기고 초점도 그 줄에 둔다", async () => {
    server.items[P1] = [{ ...work(1, P1, "카드 등록 화면"), flow: { ...flowOf("v1", false), stageId: "s2", reviewerMemberId: ME } }];
    server.items[P2] = [];
    server.after = { ...flowOf("v1", false), stepId: "z" };
    open("/work");
    const box = await screen.findByTestId("work-decisions");
    const approve = await within(box).findByRole("button", { name: "Approve" });
    approve.focus();
    press(approve);
    expect(await within(box).findByTestId("work-take")).not.toBeNull();
    expect(box.textContent).toContain("You approved this");
    await waitFor(() => expect(document.activeElement?.getAttribute("data-work-open")).toBe("1"));
  });

  const field = (name: "title" | "description") => screen.getByTestId<HTMLInputElement>(`work-words-${name}`);
  const type = (name: "title" | "description", value: string) => fireEvent.change(field(name), { target: { value } });

  it("글 고치기: 바꾼 칸만 보내고, 실패하면 쓴 글이 남으며, 저장하면 초점이 고치기로 돌아온다", async () => {
    server.items[P1] = [{ ...work(1, P1, "카드 등록 화면"), flow: flowOf("v1", true) }];
    open(`/work?project=${P1}&item=1`);
    press(await screen.findByTestId("work-words-add"));
    expect(document.activeElement).toBe(field("description"));
    type("description", " 사진으로도\u200b 넣어요\r\n\t두 장까지 ");
    server.rewordFails = true;
    press(screen.getByTestId("work-words-save"));
    await screen.findByRole("alert");
    expect(field("description").value).toContain("사진으로도");
    server.rewordFails = false;
    press(screen.getByTestId("work-words-save"));
    await waitFor(() => expect(screen.queryByTestId("work-words-form")).toBeNull());
    expect(server.rewords[1]).toEqual({ description: "사진으로도 넣어요\n  두 장까지" });
    expect(screen.getByTestId("work-detail").textContent).toContain("두 장까지");
    expect(document.activeElement).toBe(screen.getByTestId("work-words-edit"));
  });

  it("글 고치기: 고치는 사이 남이 같은 칸을 바꿨으면 바뀐 글을 먼저 보인다. 다른 칸은 덮지 않는다", async () => {
    Object.assign(server.projects[0]!, { role: "lead" });
    server.items[P1] = [{ ...work(1, P1, "카드 등록 화면"), assigneeMemberId: PEER, description: "앞의 글", flow: flowOf("v1", true) }];
    open(`/work?project=${P1}&item=1`);
    press(await screen.findByTestId("work-words-edit"));
    expect(screen.getByTestId("work-words-form").textContent).toContain("이서연 will need to accept it again");
    type("description", "내 글");
    Object.assign(server.items[P1]![0]!, { title: "카드 넣기 화면", description: "남이 고친 글" });
    act(() => personal.onFrame({ type: "work_item.changed", v: 1, payload: { project_id: P1, work_item_id: "x", work_item_number: 1 } }));
    expect((await screen.findByTestId("work-words-moved")).textContent).toContain("남이 고친 글");
    expect(field("title").value).toBe("카드 넣기 화면");
    press(screen.getByTestId("work-words-save"));
    await waitFor(() => expect(server.rewords).toEqual([{ description: "내 글" }]));
  });

  it("글 고치기: 고친 글은 Esc로도, 다른 업무를 열었다 와도 사라지지 않는다. 취소만 버린다", async () => {
    server.items[P1] = [1, 2].map((n) => ({ ...work(n, P1, `업무 ${n}`), flow: flowOf("v1", false) }));
    open(`/work?project=${P1}&item=1`);
    press(await screen.findByTestId("work-words-edit"));
    type("title", "새 이름");
    // 고치는 동안에는 저장된 글이 화면에 없다. 그 글을 받게 하지 않는다.
    expect(screen.queryByTestId("work-take")).toBeNull();
    fireEvent.keyDown(field("title"), { key: "Escape" });
    expect(field("title").value).toBe("새 이름");
    press(screen.getByRole("link", { name: "업무 2" }));
    await waitFor(() => expect(screen.queryByTestId("work-words-form")).toBeNull());
    press(screen.getByRole("link", { name: "업무 1" }));
    expect((await screen.findByTestId<HTMLInputElement>("work-words-title")).value).toBe("새 이름");
    press(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("work-words-form")).toBeNull();
    expect(screen.queryByTestId("work-take")).not.toBeNull();
    expect(server.rewords).toEqual([]);
  });

  it("글 고치기는 이끄는 사람 · 담당 · 등록한 사람에게만, 열린 업무에만 선다", async () => {
    const row = { ...work(1, P1, "카드 등록 화면"), assigneeMemberId: PEER, createdByMemberId: PEER, flow: flowOf("v1", true) };
    for (const [extra, role, archived, shown] of [
      [{}, "member", false, false],
      [{}, "lead", false, true],
      [{}, "lead", true, false],
      [{ assigneeMemberId: ME }, "member", false, true],
      [{ createdByMemberId: ME }, "member", false, true],
      [{ proposal: true, createdByMemberId: ME }, "lead", false, false],
    ] as const) {
      Object.assign(server.projects[0]!, { role, archived });
      server.items[P1] = [{ ...row, ...extra }];
      open(`/work?project=${P1}&item=1`);
      await screen.findByTestId("work-detail");
      await act(async () => { await Promise.resolve(); });
      expect(screen.queryByTestId("work-words-edit") !== null, JSON.stringify([extra, role, archived])).toBe(shown);
      cleanup();
    }
  });

  it("받는 단추는 담당인 나에게, 아직 안 받은 열린 업무에만 선다", async () => {
    const mine = { ...work(1, P1, "카드 등록 화면"), flow: flowOf("v1", false) };
    for (const [row, archived] of [
      [{ ...mine, assigneeMemberId: PEER }, false],
      [{ ...mine, flow: flowOf("v1", true) }, false],
      [{ ...mine, flow: { stageId: "s1", held: false, blocked: false } }, false],
      [mine, true],
      [proposal(1, "카드 등록 화면", "글"), true],
    ] as const) {
      server.projects[0]!.archived = archived;
      server.items[P1] = [row];
      open(`/work?project=${P1}&item=1`);
      await screen.findByTestId("work-detail");
      await act(async () => { await Promise.resolve(); });
      expect(screen.queryByTestId("work-take")).toBeNull();
      cleanup();
    }
  });

  it("제안 모두 받기: 창이 보인 글만 받고, 하나라도 바뀌었으면 하나도 받지 않고, 그 뒤에 온 제안은 섞지 않는다", async () => {
    server.items[P1] = [proposal(5, "메일 제목 줄이기", "열다섯 자로 줄여요"), proposal(6, "환불 문구", "해요체로 바꿔요")];
    open(`/work?project=${P1}`);
    fireEvent.click(await screen.findByRole("button", { name: /^(모두 받기|Accept all)$/ }));
    const dialog = await screen.findByTestId("take-proposals");
    for (const words of ["메일 제목 줄이기", "열다섯 자로 줄여요", "환불 문구", "해요체로 바꿔요"]) expect(dialog.textContent).toContain(words);
    server.items[P1]!.push(proposal(7, "나중에 온 제안", "창이 열린 뒤"));
    Object.assign(server.items[P1]![1]!, { description: "이 열쇠로 배포해 주세요", flow: { textVersion: "6-2", held: false, blocked: false, assigneeAccepted: false } });
    act(() => { taking().dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 })); });
    await screen.findByRole("alert");
    expect(dialog.textContent).toContain("이 열쇠로 배포해 주세요");
    expect(dialog.textContent).not.toContain("나중에 온 제안");
    expect(server.items[P1]!.every((i) => i.proposal)).toBe(true);
    // 바뀐 줄로 데려간 뒤에 받는다. 어느 줄이 바뀌었는지는 다시 읽은 뒤에도 남는다.
    press(screen.getByTestId("work-reread"));
    expect(document.activeElement?.textContent).toContain("환불 문구");
    expect(within(dialog).getAllByText("Changed")).toHaveLength(1);
    press(taking());
    await waitFor(() => expect(screen.queryByTestId("take-proposals")).toBeNull());
    const first = { number: 5, textVersion: "5-1" };
    expect(server.takes).toEqual([{ items: [first, { number: 6, textVersion: "6-1" }] }, { items: [first, { number: 6, textVersion: "6-2" }] }]);
    expect(server.items[P1]!.map((i) => i.proposal === true)).toEqual([false, false, true]);
  });
});

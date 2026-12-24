// @vitest-environment jsdom

import { createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type RosterMember } from "@momo/core/lib/api";
import { projectQueryKeys } from "@momo/core/features/projects/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";

// 도구가 남긴 줄을 업무의 「지금」에서 보고 지운다 (#8080, 확정 시안 A).
// 가짜 서버는 HTTP 자리에 서고, 규칙은 서버의 시험에서 옮겼다(`work_item_report_pg.rs`): 업무에는 지금 담당의 마지막 글만, 시각은 쓴 본인에게만.
// 기록의 첫 쪽에는 부른 사람의 줄만 오래된 것부터, 지우기는 내 `note`만 되고 남의 줄과 없는 줄은 같은 404다. 쓰기의 답에는 한 줄이 없다.

const ME = "0190aaaa-0000-7000-8000-000000000001";
const PEER = "0190aaaa-0000-7000-8000-000000000002";
const P1 = "0190cccc-0000-7000-8000-000000000001";
const DAY = 86_400_000;
interface Line { id: string; by: string; kind: string; text?: string; createdAtMs: number }
const NOW = Date.UTC(2026, 11, 24, 14, 41);
const mineLines = (): Line[] => [
  { id: "l0", by: ME, kind: "status", createdAtMs: NOW - 2 * DAY },
  { id: "l1", by: ME, kind: "note", text: "카드 목록을 불러오는 길을 붙였어요", createdAtMs: NOW - 2 * DAY },
  { id: "l2", by: ME, kind: "note", text: "카드가 없을 때의 화면을 만들었어요", createdAtMs: NOW - 60 * 60_000 },
  { id: "l3", by: ME, kind: "link", createdAtMs: NOW - 1000 },
  { id: "l4", by: ME, kind: "note", text: "비밀 https://example.com/token\n둘째 줄", createdAtMs: NOW },
];
const flow = (extra: object = {}) => ({ textVersion: "v", stageId: "s1", stepId: "x", held: false, blocked: false, assigneeAccepted: true, ...extra });
const server = {
  lines: [] as Line[], item: {} as Record<string, unknown>, archived: false,
  /** 목록의 답을 붙들어 둔다. */
  hold: null as Promise<void> | null,
  linesFail: false, removeFails: null as unknown,
  asked: [] as string[],
};
const itemWire = (fromList: boolean) => {
  const latest = server.lines.filter((l) => l.by === server.item.assigneeMemberId && l.kind === "note").at(-1);
  return { ...server.item, ...(fromList && latest ? { toolReport: { text: latest.text, ...(latest.by === ME ? { reportedAtMs: latest.createdAtMs } : {}) } } : {}) };
};
const seat = (memberId: string) => ({ memberId, kind: "human", role: "member", available: true, connectionsBlocked: false, addedByMemberId: ME, joinedAtMs: 1 });
const answer = async (path: string, init?: { method?: string; body?: string }): Promise<unknown> => {
  const url = new URL(path, "http://server.test");
  const { pathname } = url;
  server.asked.push(`${init?.method ?? "GET"} ${pathname}`);
  const line = /\/work-items\/1\/tool-reports\/(.+)$/.exec(pathname);
  if (line && init?.method === "DELETE") {
    if (server.removeFails) throw server.removeFails;
    if (!server.lines.some((l) => l.id === line[1] && l.by === ME && l.kind === "note")) throw new ApiError(404, "line not found");
    server.lines = server.lines.filter((l) => l.id !== line[1]);
    return null;
  }
  if (pathname.endsWith("/work-items/1/events")) {
    if (server.linesFail) throw new ApiError(400, "x");
    const own = server.lines.filter((l) => l.by === ME).map(({ by: _by, ...l }) => l);
    return { events: [], nextCursor: null, ...(own.length ? { toolReports: own } : {}) };
  }
  if (pathname.endsWith("/links")) return { links: [], signal: null };
  if (pathname.endsWith("/steps")) return { steps: [], needs: [], stageChoices: [], skippedStageIds: [] };
  const sent = init?.body ? JSON.parse(init.body) as Record<string, unknown> : {};
  if (pathname.endsWith("/work-items/1/assignee")) {
    server.item.assigneeMemberId = sent.memberId;
    return { workItem: itemWire(false) };
  }
  if (pathname.endsWith("/work-items/1") && init?.method === "PATCH") {
    Object.assign(server.item, sent);
    return { workItem: itemWire(false) };
  }
  const project = {
    id: P1, name: "결제 새로 짓기", goal: null, state: server.archived ? "archived" : "active", maxActiveSteps: 3, paused: false, myRole: "member",
    createdByMemberId: ME, createdAtMs: 1, archivedAtMs: null,
  };
  if (pathname.endsWith("/projects")) return { projects: server.archived === (url.searchParams.get("state") === "archived") ? [project] : [], nextCursor: null };
  if (pathname.endsWith(`/projects/${P1}`)) {
    const stage = (id: string, position: number, name: string, kind: string) => ({ id, position, name, handler: { kind, memberId: null, ownerMemberId: null, tool: null, available: true }, onDone: "continue" });
    return { project, members: [seat(ME), seat(PEER)], stages: [stage("s1", 1, "만들기", "any"), stage("s2", 2, "검토", "person")], milestones: [] };
  }
  if (!pathname.endsWith("/work-items")) return {};
  const rows = [itemWire(true)].filter((i) => (server.item.state !== "open") === (url.searchParams.get("group") === "done") && i !== null);
  if (server.hold) await server.hold;
  return { workItems: rows, counts: { open: rows.length, done: 0 } };
};
vi.mock("@momo/core/lib/api", async (orig) => ({
  ...(await orig<object>()),
  authedRequest: async (path: string, init?: { method?: string; body?: string }) => {
    const body = await answer(path, init);
    return { json: () => body };
  },
}));
const personal = { onFrame: (_frame: unknown) => {}, onResync: () => {} };
const realtime = { subscribePersonal: (_member: string, handlers: object) => { Object.assign(personal, handlers); return () => undefined; } };
vi.mock("@/app/session", async (orig) => ({ ...(await orig<object>()), useSession: () => ({ workspaceId: "ws", session: { member: { id: ME } }, realtime }) }));
vi.mock("@/features/workspace/useWorkspace", () => ({
  useDirectory: () => ({
    directory: makeDirectory([
      { id: ME, kind: "human", displayName: "한지후", handle: "jihu", status: "active", role: "member" },
      { id: PEER, kind: "human", displayName: "이서연", handle: "seoyeon", status: "active", role: "member" },
    ] as RosterMember[]),
    isPending: false,
  }),
}));
const net = vi.hoisted(() => ({ offline: false }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => net.offline }));
vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));
vi.mock("@/features/settings/appearance/TryOnHeadSlot", () => ({ TryOnHeadSlot: () => null }));
vi.mock("@/features/workTab/jobs/WorkJobsRoute", () => ({ WorkJobsRoute: () => null }));
vi.mock("@/features/workbench/agent/ConnectedTerminalDock", () => ({ ConnectedTerminalDock: () => null }));
vi.mock("@/features/workConsole/WorkConsoleRoute", () => ({ WorkConsoleRoute: () => null }));
const { WorkRoute } = await import("@/features/workTab/WorkRoute");

let client: QueryClient;
async function open() {
  client = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000 } } });
  render(createElement(QueryClientProvider, { client },
    createElement(MemoryRouter, { initialEntries: [`/work?project=${P1}&item=1`] },
      createElement(Routes, null, createElement(Route, { path: "/work", element: createElement(WorkRoute) })))));
  await screen.findByTestId("work-detail");
}
const cached = () => JSON.stringify(client.getQueryCache().getAll().map((q) => q.state.data ?? null));
const report = () => screen.queryByTestId("work-report");
const words = () => [...document.querySelectorAll(".work-report .work-detail-words")].map((p) => p.textContent);
const mores = () => within(screen.getByTestId("work-report")).getAllByRole("button", { name: "More for Agent report" });
const readsOf = (tail: string) => server.asked.filter((a) => a === `GET /v1/workspaces/ws/work-items/1/${tail}`).length;
/** 내 줄까지 읽은 뒤. 업무의 한 줄은 그 전에 먼저 선다. */
const ready = () => waitFor(() => expect(mores().length).toBeGreaterThan(0));
const ask = async (nth: number) => {
  fireEvent.keyDown(mores()[nth]!, { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
  return screen.findByTestId("work-report-delete");
};
/** 확정은 창이 선 뒤 잠깐 눌림을 받지 않는다(`CONFIRM_ARM_MS`). */
const confirm = async () => {
  await act(async () => { await new Promise((r) => setTimeout(r, 550)); });
  fireEvent.click(screen.getByTestId("work-report-delete-confirm"));
};

beforeEach(() => {
  window.localStorage.clear();
  vi.useFakeTimers({ toFake: ["Date"], now: NOW + 60_000 });
  net.offline = false;
  Object.assign(server, {
    lines: mineLines(), archived: false, hold: null, linesFail: false, removeFails: null, asked: [],
    item: {
      createdVia: null, closedVia: null, id: "0190bbbb-0000-7000-8000-000000000001", number: 1, title: "저장한 카드로 바로 결제", projectId: P1, state: "open", openStatus: "in_progress",
      assigneeMemberId: ME, requestedByMemberId: ME, onBehalfOfMemberId: ME, createdByMemberId: ME, createdAtMs: 1, flow: flow(),
    },
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("도구가 남긴 줄 (#8080)", () => {
  it("내 업무: 마지막 줄과 시각이 서고, 앞서 남긴 줄은 눌러야 최근 것부터 선다. 상태와 링크는 세지 않는다", async () => {
    const complaints = vi.spyOn(console, "error");
    await open();
    await ready();
    expect(words()).toEqual(["비밀 https://example.com/token\n둘째 줄"]);
    expect(report()!.textContent).toContain("Agent report");
    expect(report()!.textContent).toContain("2:41");
    const fold = within(report()!).getByRole("button", { name: "2 earlier lines" });
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(fold);
    expect(words().slice(1)).toEqual(["카드가 없을 때의 화면을 만들었어요", "카드 목록을 불러오는 길을 붙였어요"]);
    expect(mores()).toHaveLength(3);
    // 오늘 것은 시각만, 지난 날 것은 날짜까지.
    const times = [...report()!.querySelectorAll("li .work-note-meta")].map((t) => t.textContent);
    expect(times[0]).toMatch(/^1:41/);
    expect(times[1]).toMatch(/Dec 22/);
    expect(complaints).not.toHaveBeenCalled();
    complaints.mockRestore();
  });

  it("도구의 글은 링크가 되지 않고, 줄바꿈은 적힌 대로다", async () => {
    await open();
    await ready();
    expect(report()!.querySelector("a")).toBeNull();
    expect(report()!.querySelector(".work-detail-words")!.textContent).toContain("\n");
  });

  it("동료의 업무: 글과 꼬리표뿐이다. 시각 · 수 · 펼치기 · 지우기가 없고, 줄을 묻지도 않는다", async () => {
    server.item.assigneeMemberId = PEER;
    server.lines = mineLines().map((l) => ({ ...l, by: PEER }));
    await open();
    await waitFor(() => expect(report()).not.toBeNull());
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(report()!.textContent).toBe("비밀 https://example.com/token\n둘째 줄Agent report");
    expect(report()!.querySelector("button")).toBeNull();
    expect(readsOf("events")).toBe(0);
  });

  it("값이 없는 서버: 「지금」은 표시와 글뿐이고, 새로 묻는 것도 없다", async () => {
    server.lines = [];
    await open();
    await waitFor(() => expect(readsOf("steps")).toBe(1));
    expect(report()).toBeNull();
    const now = document.querySelector(".work-detail-now")!;
    expect([...now.children].map((c) => c.tagName.toLowerCase())).toEqual(["svg", "span"]);
    expect(readsOf("events")).toBe(0);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("지우기: 한 번 더 묻고, 지우면 바로 앞의 줄이 지금이 된다. 지운 글은 받아 둔 것에도 없고 초점은 판에 남는다", async () => {
    await open();
    await ready();
    let release = () => {};
    server.hold = new Promise((r) => { release = r; });
    await ask(0);
    expect(server.asked.some((a) => a.startsWith("DELETE"))).toBe(false);
    await confirm();
    await waitFor(() => expect(screen.queryByTestId("work-report-delete")).toBeNull());
    // 목록의 답은 아직 오지 않았다.
    expect(server.asked.filter((a) => a.startsWith("DELETE"))).toEqual(["DELETE /v1/workspaces/ws/work-items/1/tool-reports/l4"]);
    expect(words()).toEqual(["카드가 없을 때의 화면을 만들었어요"]);
    expect(within(report()!).getByRole("button", { name: "1 earlier line" })).not.toBeNull();
    expect(cached()).not.toContain("비밀");
    await waitFor(() => expect(screen.getByTestId("work-detail").contains(document.activeElement)).toBe(true));
    await act(async () => { release(); await Promise.resolve(); });
    await waitFor(() => expect(words()).toEqual(["카드가 없을 때의 화면을 만들었어요"]));
  });

  it("앞서 남긴 줄도 지우고, 지금은 그대로다", async () => {
    await open();
    await ready();
    fireEvent.click(within(report()!).getByRole("button", { name: "2 earlier lines" }));
    await ask(1);
    await confirm();
    await waitFor(() => expect(words()).toEqual(["비밀 https://example.com/token\n둘째 줄", "카드 목록을 불러오는 길을 붙였어요"]));
    expect(server.lines.map((l) => l.id)).toEqual(["l0", "l1", "l3", "l4"]);
  });

  it("하나뿐인 줄을 지우면, 목록의 답이 늦어도 아무것도 남지 않는다", async () => {
    server.lines = mineLines().slice(-1);
    await open();
    await ready();
    server.hold = new Promise(() => {});
    await ask(0);
    await confirm();
    await waitFor(() => expect(report()).toBeNull());
    expect(cached()).not.toContain("비밀");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("work-detail")));
  });

  it("지우지 못하면 그 자리에서 말하고 줄은 남는다. 다시 누르면 지운다", async () => {
    await open();
    await ready();
    server.removeFails = new ApiError(500, "x");
    await ask(0);
    await confirm();
    expect((await screen.findByTestId("work-report-delete-error")).textContent).toContain("Couldn't delete it. Try again.");
    expect(words()[0]).toContain("비밀");
    server.removeFails = null;
    fireEvent.click(screen.getByTestId("work-report-delete-confirm"));
    await waitFor(() => expect(words()).toEqual(["카드가 없을 때의 화면을 만들었어요"]));
  });

  it("다른 기기에서 이미 지운 줄(404)은 지운 것이다", async () => {
    await open();
    await ready();
    server.lines = server.lines.filter((l) => l.id !== "l4");
    await ask(0);
    await confirm();
    await waitFor(() => expect(screen.queryByTestId("work-report-delete")).toBeNull());
    expect(words()).toEqual(["카드가 없을 때의 화면을 만들었어요"]);
  });

  it("오프라인이면 지우기가 잠기고 까닭을 말한다", async () => {
    await open();
    await ready();
    net.offline = true;
    const box = await ask(0);
    await confirm();
    expect(box.textContent).toContain("Available once you're connected");
    expect(server.asked.some((a) => a.startsWith("DELETE"))).toBe(false);
  });

  it("보관한 프로젝트와 끝난 업무에서도 지운다", async () => {
    for (const change of [() => { server.archived = true; }, () => { server.archived = false; server.lines = mineLines(); Object.assign(server.item, { state: "done", flow: flow({ stepId: null }) }); }]) {
      change();
      await open();
      await ready();
      await ask(0);
      await confirm();
      await waitFor(() => expect(words()).toEqual(["카드가 없을 때의 화면을 만들었어요"]));
      cleanup();
    }
  });

  it("확인이 「지금」을 대신해도 내 줄은 서고, 동료에게는 서지 않는다", async () => {
    server.item.flow = flow({ stageId: "s2", reviewerMemberId: PEER });
    await open();
    await ready();
    expect(words()[0]).toContain("비밀");
    cleanup();
    server.item.assigneeMemberId = PEER;
    server.lines = mineLines().map((l) => ({ ...l, by: PEER }));
    await open();
    await waitFor(() => expect(readsOf("steps")).toBe(2));
    expect(report()).toBeNull();
  });

  it("내 줄을 읽지 못하면 업무의 한 줄은 두고 다시 하게 한다", async () => {
    server.linesFail = true;
    await open();
    const alert = await screen.findByRole("alert");
    expect(words()[0]).toContain("비밀");
    expect(within(report()!).queryByRole("button")).toBeNull();
    server.linesFail = false;
    fireEvent.click(within(alert).getByRole("button"));
    await ready();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("업무가 새 시각을 가져오면 내 줄을 한 번만 다시 읽는다", async () => {
    await open();
    await ready();
    expect(readsOf("events")).toBe(1);
    server.lines.push({ id: "l5", by: ME, kind: "note", text: "시험을 돌려요", createdAtMs: NOW + 30_000 });
    // 한 줄 보고는 신호를 보내지 않는다. 목록을 다시 읽을 때 온다.
    await act(async () => { await client.invalidateQueries({ queryKey: projectQueryKeys.work("ws", P1) }); });
    await waitFor(() => expect(words()).toEqual(["시험을 돌려요"]));
    expect(readsOf("events")).toBe(2);
  });

  it("우선순위를 고쳐도 줄이 깜빡이지 않고, 담당을 바꾸면 앞 담당의 줄은 바로 빠진다", async () => {
    await open();
    await ready();
    server.hold = new Promise(() => {});
    const pick = async (property: RegExp, option: RegExp) => {
      fireEvent.click(within(screen.getByTestId("work-detail")).getAllByRole("button", { name: property })[0]!);
      fireEvent.click(await screen.findByRole("option", { name: option }));
    };
    await pick(/^Priority/, /High/);
    await waitFor(() => expect(server.item.priority).toBe("high"));
    await waitFor(() => expect(within(screen.getByTestId("work-detail")).getAllByRole("button", { name: /^Priority/ })[0]!.textContent).toContain("High"));
    expect(words()[0]).toContain("비밀");
    await pick(/^Assignee/, /이서연/);
    // 서버의 답을 기다리지 않는다.
    expect(report()).toBeNull();
    await waitFor(() => expect(server.item.assigneeMemberId).toBe(PEER));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(report()).toBeNull();
  });
});

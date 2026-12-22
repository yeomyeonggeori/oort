// @vitest-environment jsdom

import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkItem } from "@momo/core/features/workItems/model";

// 업무 목록(#7271): 탭 · 묶음 · 줄 · 점 · 네 상태 · 키보드. 줄의 값(점 · 함께)은 서버가 아직 싣지 않아 모형을 바로 만든다.

const env = { offline: false, reduced: false };
const NAMES: Record<string, string> = { me: "Person A", other: "Person B", a1: "Agent 1", a2: "Agent 2", a3: "Agent 3", a4: "Agent 4" };
type Handlers = { onWorkItem?: (frame: unknown) => void; onResync: () => void };
const rail = { handlers: [] as Handlers[] };
const realtime = { subscribeWorkSession: (_ws: string, _ch: string, h: Handlers) => (rail.handlers.push(h), () => undefined) };
const list = vi.hoisted(() => vi.fn());
vi.mock("@momo/core/features/workItems/api", async (orig) => ({ ...(await orig<object>()), listWorkItems: list }));
vi.mock("@momo/core/features/workspace/directory", async (orig) => ({
  ...(await orig<object>()),
  memberFor: (_d: unknown, id: string) => (NAMES[id.toLowerCase()] ? { displayName: NAMES[id.toLowerCase()] } : undefined),
}));
vi.mock("@/app/session", () => ({ useSession: () => ({ workspaceId: "ws", session: { member: { id: "ME" } }, realtime }) }));
vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));
vi.mock("@/features/workspace/useWorkspace", () => ({ useDirectory: () => ({ directory: {} }), useChannels: () => ({ groups: { channels: [{ id: "c1" }] } }) }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => env.offline }));
vi.mock("@/design/hooks/usePrefersReducedMotion", () => ({ usePrefersReducedMotion: () => env.reduced }));

const { WorkItemsRoute } = await import("./WorkItemsRoute");

const item = (number: number, o: Partial<WorkItem> = {}): WorkItem => ({
  id: `w${number}`, number, title: `T${number}`, homeChannelId: "c", status: "planned", assigneeMemberId: "me",
  doerMemberId: null, requestedByMemberId: "me", onBehalfOfMemberId: "me", createdAtMs: 0, closedAtMs: null,
  pendingHandoff: false, participants: [], dots: { inProgress: false, approvalRequested: false }, ...o,
});
const agent = (memberId: string) => ({ memberId, kind: "agent" as const });
const seen = { search: "", path: "" };
function Probe() {
  const loc = useLocation();
  seen.search = loc.search;
  seen.path = loc.pathname;
  return null;
}
function mount(entry: string | { pathname: string; state: unknown }, items: WorkItem[] | "pending" | "error", done: WorkItem[] = [], doneNext: string | null = null) {
  list.mockReset();
  rail.handlers = [];
  if (items === "pending") list.mockReturnValue(new Promise(() => {}));
  else if (items === "error") list.mockRejectedValue(new Error("x"));
  else
    list.mockImplementation((_ws: string, opts: { group?: string }) =>
      Promise.resolve(opts.group === "done" ? { items: done, nextCursor: doneNext, doneCount: done.length } : { items, nextCursor: null, doneCount: done.length }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrap = (c: ReactNode) => createElement(QueryClientProvider, { client }, createElement(MemoryRouter, { initialEntries: [entry] }, createElement(Probe), c));
  return render(wrap(createElement(WorkItemsRoute)));
}
const row = (n: number) => screen.queryByTestId(`work-item-row-${n}`);
const param = (k: string) => new URLSearchParams(seen.search).get(k);

afterEach(() => {
  cleanup();
  env.offline = false;
  env.reduced = false;
});

describe("업무 목록 (#7271)", () => {
  it("내 작업은 서버 보기 mine으로 읽고, 줄 왼쪽은 번호뿐이며 완료는 접혔다가 펼칠 때 group=done으로 따로 읽는다", async () => {
    mount("/work", [item(145), item(142, { status: "inProgress" })], [item(120, { status: "done" }), item(119, { status: "cancelled" })]);
    await screen.findByTestId("work-item-row-145");
    expect(row(142)).not.toBeNull();
    expect(list).toHaveBeenCalledTimes(1);
    expect(list.mock.calls[0]![1]).toMatchObject({ view: "mine", group: undefined });
    expect(row(145)!.firstElementChild!.textContent).toBe("145");
    expect(row(145)!.querySelector("svg")).toBeNull();
    const fold = screen.getByTestId("work-items-fold");
    const group = screen.getByTestId("work-items-fold-group") as HTMLDetailsElement;
    expect(group.open).toBe(false);
    expect(fold.textContent).toContain("2");
    expect(row(120)).toBeNull();
    fireEvent.click(fold);
    await waitFor(() => expect(group.open).toBe(true));
    await screen.findByTestId("work-item-row-120");
    expect(fold.querySelector(".lucide-chevron-up")).not.toBeNull();
    expect(list.mock.calls.at(-1)![1]).toMatchObject({ view: "mine", group: "done" });
    expect(row(119)!.textContent).toContain("Cancelled");
  });

  it("팀 작업: 담당 이름(나 표시) · 담당 없음 표시 하나 · 함께하는 에이전트 최대 셋과 넘친 수", async () => {
    mount("/work?tab=team", [item(146, { assigneeMemberId: "other", participants: ["a1", "a2", "a3", "a4"].map(agent) }), item(145), item(151, { assigneeMemberId: null })]);
    await screen.findByTestId("work-item-row-146");
    expect(list.mock.calls[0]![1]).toMatchObject({ view: "team" });
    expect(row(146)!.querySelector('[data-testid="work-item-assignee"]')!.textContent).toBe("Person B");
    expect(row(145)!.querySelector('[data-testid="work-item-assignee"]')!.textContent).toBe("Person A (you)");
    expect(row(151)!.textContent).toContain("Unassigned · an agent is asking");
    expect(row(151)!.querySelector('[data-testid="work-item-assignee"]')).toBeNull();
    const agents = row(146)!.querySelector('[data-testid="work-item-agents"]')!;
    expect(agents.querySelectorAll('[data-testid="member-avatar"]')).toHaveLength(3);
    expect([...agents.querySelectorAll(".sr-only")].map((n) => n.textContent)).toEqual(["Agent 1", "Agent 2", "Agent 3"]);
    expect(agents.textContent).toMatch(/\+1$/);
  });

  it("점: 진행 중은 깜빡이고 승인 요청은 주의 색 · 낭독 이름이 둘을 가르며, 연결이 없거나 동작 줄이기면 멈춘다", async () => {
    const items = [item(1, { dots: { inProgress: true, approvalRequested: false } }), item(2, { dots: { inProgress: true, approvalRequested: true } }), item(3)];
    mount("/work", items);
    const dots = (n: number) => row(n)!.querySelector('[data-testid="work-item-dots"]')!;
    await screen.findByTestId("work-item-row-1");
    expect(dots(1).getAttribute("data-state")).toBe("run");
    expect(dots(1).textContent).toBe("In progress");
    expect(dots(1).querySelectorAll(".responding-dot")).toHaveLength(3);
    expect(dots(2).getAttribute("data-state")).toBe("ask");
    expect(dots(2).textContent).toBe("In progressApproval requested");
    expect(dots(2).querySelectorAll(".bg-warn")).toHaveLength(3);
    expect(dots(3).getAttribute("data-state")).toBe("idle");
    expect(dots(3).children).toHaveLength(0);
    cleanup();
    env.offline = true;
    mount("/work", items);
    await screen.findByTestId("work-item-row-1");
    expect(dots(1).querySelectorAll(".responding-dot")).toHaveLength(0);
    expect(screen.getByTestId("work-items-offline")).not.toBeNull();
    expect(screen.getByTestId("work-items-write-blocked").textContent).toContain("offline");
    expect(screen.queryByTestId("work-items-new")).toBeNull();
    cleanup();
    env.offline = false;
    env.reduced = true;
    mount("/work", items);
    await screen.findByTestId("work-item-row-1");
    expect(dots(1).querySelectorAll(".responding-dot")).toHaveLength(0);
  });

  it("네 상태: 불러오는 중은 회색 막대, 오류는 한 줄 + 다시 시도, 빈 목록은 한 줄 + 새 업무", async () => {
    mount("/work", "pending");
    expect(screen.getByTestId("work-items-loading").querySelectorAll("li")).toHaveLength(6);
    cleanup();
    mount("/work", "error");
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    cleanup();
    mount("/work", []);
    const empty = await screen.findByTestId("work-items-empty");
    expect(empty.textContent).toContain("You have no work items.");
    expect(empty.querySelector('[data-testid="work-items-new"]')).not.toBeNull();
  });

  it("키보드: 줄에서 j/k로 옮기고 Enter는 상세 주소(/work/{n})로 간다", async () => {
    mount("/work", [item(3), item(2), item(1)]);
    await screen.findByTestId("work-item-row-3");
    row(3)!.focus();
    fireEvent.keyDown(document.activeElement!, { key: "j" });
    fireEvent.keyDown(document.activeElement!, { key: "j" });
    expect(document.activeElement).toBe(row(1));
    fireEvent.keyDown(document.activeElement!, { key: "k" });
    expect(document.activeElement).toBe(row(2));
    expect(row(2)!.getAttribute("href")).toBe("/work/2");
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    expect(seen.path).toBe("/work/2");
  });

  it("상세에서 돌아오면(state.workItemFocus) 그 줄에 초점이 서고 Tab 정차도 그 줄이다", async () => {
    mount({ pathname: "/work", state: { workItemFocus: 2 } }, [item(3), item(2), item(1)]);
    await screen.findByTestId("work-item-row-2");
    await waitFor(() => expect(document.activeElement).toBe(row(2)));
    expect(row(2)!.tabIndex).toBe(0);
    expect(row(3)!.tabIndex).toBe(-1);
  });

  it("C는 새 업무를 연다(연결이 없으면 열지 않음)", async () => {
    mount("/work", [item(3)]);
    await screen.findByTestId("work-item-row-3");
    fireEvent.keyDown(window, { key: "c" });
    expect(param("compose")).toBe("1");
    cleanup();
    env.offline = true;
    mount("/work", [item(3)]);
    await screen.findByTestId("work-item-row-3");
    fireEvent.keyDown(window, { key: "c" });
    expect(param("compose")).toBeNull();
  });

  it("줄 밖에서 온 Enter와 수정 키 조합은 목록이 가로채지 않는다", async () => {
    mount("/work", [item(3), item(2)], [item(1, { status: "done" })]);
    await screen.findByTestId("work-item-row-3");
    row(3)!.focus();
    fireEvent.keyDown(row(3)!, { key: "j" });
    const fold = screen.getByTestId("work-items-fold");
    fold.focus();
    expect(fireEvent.keyDown(fold, { key: "Enter" })).toBe(true);
    expect(seen.path).toBe("/work");
    row(2)!.focus();
    expect(fireEvent.keyDown(row(2)!, { key: "k", ctrlKey: true })).toBe(true);
    expect(fireEvent.keyDown(row(2)!, { key: "k", metaKey: true })).toBe(true);
    expect(document.activeElement).toBe(row(2));
  });

  it("초점 줄이 사라져도 Tab 정차는 늘 하나: 첫 줄로 돌아간다", async () => {
    mount("/work?tab=team", [item(9, { assigneeMemberId: "other" }), item(8)]);
    await screen.findByTestId("work-item-row-9");
    row(9)!.focus();
    fireEvent.keyDown(row(9)!, { key: "j" });
    expect(document.activeElement).toBe(row(8));
    list.mockResolvedValue({ items: [item(5), item(4)], nextCursor: null, doneCount: 0 });
    fireEvent.click(screen.getByTestId("work-items-tab-mine"));
    await screen.findByTestId("work-item-row-5");
    const stops = screen.getAllByRole("link").filter((b) => b.dataset.workItemRow !== undefined && b.tabIndex === 0);
    expect(stops).toEqual([row(5)]);
  });

  it("완료는 첫 쪽만 읽고 「더 보기」로 다음 쪽을 읽는다", async () => {
    mount("/work", [item(9)], [item(1, { status: "done" })], "next-1");
    await screen.findByTestId("work-item-row-9");
    fireEvent.click(screen.getByTestId("work-items-fold"));
    await screen.findByTestId("work-item-row-1");
    await new Promise((r) => setTimeout(r, 20));
    const doneCalls = () => list.mock.calls.filter((c) => (c[1] as { group?: string }).group === "done");
    expect(doneCalls()).toHaveLength(1);
    fireEvent.click(screen.getByTestId("work-items-done-more"));
    await waitFor(() => expect(doneCalls()).toHaveLength(2));
    expect(doneCalls()[1]![1]).toMatchObject({ cursor: "next-1" });
  });

  it("실시간: 번호가 든 업무 프레임은 목록을 다시 읽고, 번호 없는 프레임은 읽지 않는다", async () => {
    mount("/work", [item(9)]);
    await screen.findByTestId("work-item-row-9");
    expect(rail.handlers.length).toBeGreaterThan(0);
    const before = list.mock.calls.length;
    rail.handlers.at(-1)!.onWorkItem!({ type: "work_item.changed", payload: {} });
    await new Promise((r) => setTimeout(r, 20));
    expect(list.mock.calls.length).toBe(before);
    rail.handlers.at(-1)!.onWorkItem!({ type: "work_item.event", payload: { work_item_number: 9 } });
    await waitFor(() => expect(list.mock.calls.length).toBe(before + 1));
  });

});

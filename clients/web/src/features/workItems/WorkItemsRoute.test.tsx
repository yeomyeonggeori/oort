// @vitest-environment jsdom

import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkItem } from "@momo/core/features/workItems/model";

// 업무 목록(#7271): 탭 · 묶음 · 줄 · 점 · 네 상태 · 키보드. 줄의 값(점 · 함께)은 서버가 아직 싣지 않아 모형을 바로 만든다.

const env = { offline: false, reduced: false };
const NAMES: Record<string, string> = { me: "Seoyeon", jiho: "Jiho", a1: "Grok", a2: "Hermes", a3: "Muse", a4: "Kite" };
const list = vi.hoisted(() => vi.fn());
vi.mock("@momo/core/features/workItems/api", async (orig) => ({ ...(await orig<object>()), listWorkItems: list }));
vi.mock("@momo/core/features/workspace/directory", async (orig) => ({
  ...(await orig<object>()),
  memberFor: (_d: unknown, id: string) => (NAMES[id.toLowerCase()] ? { displayName: NAMES[id.toLowerCase()] } : undefined),
}));
vi.mock("@/app/session", () => ({ useSession: () => ({ workspaceId: "ws", session: { member: { id: "ME" } } }) }));
vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));
vi.mock("@/features/workspace/useWorkspace", () => ({ useDirectory: () => ({ directory: {} }) }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => env.offline }));
vi.mock("@/design/hooks/usePrefersReducedMotion", () => ({ usePrefersReducedMotion: () => env.reduced }));

const { WorkItemsRoute } = await import("./WorkItemsRoute");

const item = (number: number, o: Partial<WorkItem> = {}): WorkItem => ({
  id: `w${number}`, number, title: `T${number}`, homeChannelId: "c", status: "planned", assigneeMemberId: "me",
  doerMemberId: null, requestedByMemberId: "me", onBehalfOfMemberId: "me", createdAtMs: 0, closedAtMs: null,
  pendingHandoff: false, participants: [], dots: { inProgress: false, approvalRequested: false }, ...o,
});
const agent = (memberId: string) => ({ memberId, kind: "agent" as const });
const seen = { search: "" };
function Probe() {
  seen.search = useLocation().search;
  return null;
}
function mount(entry: string, items: WorkItem[] | "pending" | "error", done: WorkItem[] = []) {
  list.mockReset();
  if (items === "pending") list.mockReturnValue(new Promise(() => {}));
  else if (items === "error") list.mockRejectedValue(new Error("x"));
  else
    list.mockImplementation((_ws: string, opts: { group?: string }) =>
      Promise.resolve(opts.group === "done" ? { items: done, nextCursor: null, doneCount: done.length } : { items, nextCursor: null, doneCount: done.length }));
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
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(fold.textContent).toContain("2");
    expect(row(120)).toBeNull();
    fireEvent.click(fold);
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    expect(fold.querySelector(".lucide-chevron-up")).not.toBeNull();
    await screen.findByTestId("work-item-row-120");
    expect(list.mock.calls.at(-1)![1]).toMatchObject({ view: "mine", group: "done" });
    expect(row(119)!.textContent).toContain("Cancelled");
  });

  it("팀 작업: 담당 이름(나 표시) · 담당 없음 표시 하나 · 함께하는 에이전트 최대 셋과 넘친 수", async () => {
    mount("/work?tab=team", [item(146, { assigneeMemberId: "jiho", participants: ["a1", "a2", "a3", "a4"].map(agent) }), item(145), item(151, { assigneeMemberId: null })]);
    await screen.findByTestId("work-item-row-146");
    expect(list.mock.calls[0]![1]).toMatchObject({ view: "team" });
    expect(row(146)!.querySelector('[data-testid="work-item-assignee"]')!.textContent).toBe("Jiho");
    expect(row(145)!.querySelector('[data-testid="work-item-assignee"]')!.textContent).toBe("Seoyeon (you)");
    expect(row(151)!.textContent).toContain("Unassigned · an agent is asking");
    expect(row(151)!.querySelector('[data-testid="work-item-assignee"]')).toBeNull();
    const agents = row(146)!.querySelector('[data-testid="work-item-agents"]')!;
    expect(agents.querySelectorAll("svg")).toHaveLength(3);
    expect(agents.textContent).toBe("GrokHermesMuse+1");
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
    expect(dots(3).textContent).toBe("");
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

  it("키보드: j/k로 줄을 옮기고 Enter는 상세 주소, Esc는 돌아오며 C는 새 업무(연결이 없으면 열지 않음)", async () => {
    mount("/work", [item(3), item(2), item(1)]);
    await screen.findByTestId("work-item-row-3");
    const listEl = screen.getByTestId("work-items-list");
    fireEvent.keyDown(listEl, { key: "j" });
    fireEvent.keyDown(listEl, { key: "j" });
    expect(document.activeElement).toBe(row(2));
    fireEvent.keyDown(listEl, { key: "k" });
    expect(document.activeElement).toBe(row(3));
    fireEvent.keyDown(listEl, { key: "Enter" });
    expect(param("item")).toBe("3");
    fireEvent.keyDown(listEl, { key: "Escape" });
    expect(param("item")).toBeNull();
    fireEvent.keyDown(window, { key: "c" });
    expect(param("compose")).toBe("1");
    cleanup();
    env.offline = true;
    mount("/work", [item(3)]);
    await screen.findByTestId("work-item-row-3");
    fireEvent.keyDown(window, { key: "c" });
    expect(param("compose")).toBeNull();
  });
});

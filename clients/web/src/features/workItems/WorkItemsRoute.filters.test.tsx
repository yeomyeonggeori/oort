// @vitest-environment jsdom

import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkItem } from "@momo/core/features/workItems/model";

// 업무 목록 ②(#7292): 거르기(W4) · 눈 단추 활동 보기(W1b) · 팀 빈 화면. 메뉴는 늘 펼친 판으로 바꿔 고르는 길만 잰다.

const CH = "0b5a7c2e-0000-4000-8000-00000000c001";
const ME = "0b5a7c2e-0000-4000-8000-0000000000a1";
const OTHER = "0b5a7c2e-0000-4000-8000-0000000000b2";
const NAMES: Record<string, string> = { [ME]: "Person A", [OTHER]: "Person B" };
type Handlers = { onWorkItem?: (frame: unknown) => void; onResync: () => void };
const rail = { handlers: [] as Handlers[] };
const realtime = { subscribeWorkSession: (_ws: string, _ch: string, h: Handlers) => (rail.handlers.push(h), () => undefined) };
const list = vi.hoisted(() => vi.fn());
const jobsHook = vi.hoisted(() => vi.fn());
vi.mock("@momo/core/features/workItems/api", async (orig) => ({ ...(await orig<object>()), listWorkItems: list }));
vi.mock("@momo/core/features/workspace/directory", async (orig) => ({
  ...(await orig<object>()),
  memberFor: (_d: unknown, id: string) => (NAMES[id] ? { displayName: NAMES[id] } : undefined),
}));
vi.mock("@momo/core/features/workbench/workJobs", async (orig) => ({
  ...(await orig<object>()),
  workJobRow: (item: { sessionId: string; label: string }) => ({ id: item.sessionId, title: item.label, agentName: "Agent 1", statusLabel: "Done", durationText: null }),
}));
vi.mock("@/features/workTab/jobs/useWorkJobs", () => ({ useWorkJobsList: jobsHook }));
vi.mock("@/app/session", () => ({ useSession: () => ({ workspaceId: "ws", session: { member: { id: ME } }, realtime }) }));
vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));
vi.mock("@/features/workspace/useWorkspace", () => ({
  useDirectory: () => ({
    isPending: false,
    directory: { members: [
      { id: OTHER, kind: "human", status: "active", displayName: "Person B" },
      { id: ME, kind: "human", status: "active", displayName: "Person A" },
      { id: "0b5a7c2e-0000-4000-8000-0000000000c3", kind: "agent", status: "active", displayName: "Agent 1" },
      { id: "0b5a7c2e-0000-4000-8000-0000000000d4", kind: "human", status: "suspended", displayName: "Person D" },
    ] },
  }),
  useChannels: () => ({ isPending: false, groups: { channels: [{ id: CH, name: "support" }] } }),
}));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));
vi.mock("@/design/hooks/usePrefersReducedMotion", () => ({ usePrefersReducedMotion: () => false }));
vi.mock("@/design/ui/dropdown-menu", async () => {
  const React = await import("react");
  const pass = (role?: string) =>
    ({ children, onSelect, disabled, layout: _l, asChild: _a, ...rest }: { children?: ReactNode; onSelect?: () => void; disabled?: boolean } & Record<string, unknown>) =>
      React.createElement("div", { ...rest, ...(role ? { role } : {}), ...(disabled ? { "aria-disabled": "true" } : {}), ...(onSelect ? { onClick: onSelect } : {}) }, children);
  return {
    DropdownMenu: pass(), DropdownMenuTrigger: pass(), DropdownMenuContent: pass("menu"), DropdownMenuItem: pass("menuitem"),
    DropdownMenuRadioGroup: pass("group"), DropdownMenuRadioItem: pass("menuitemradio"), DropdownMenuSub: pass(),
    DropdownMenuSubTrigger: pass("menuitem"), DropdownMenuSubContent: pass("menu"),
  };
});

const { WorkItemsRoute } = await import("./WorkItemsRoute");

const item = (number: number, o: Partial<WorkItem> = {}): WorkItem => ({
  id: `w${number}`, number, title: `T${number}`, homeChannelId: CH, status: "planned", assigneeMemberId: ME,
  doerMemberId: null, requestedByMemberId: ME, onBehalfOfMemberId: ME, createdAtMs: 0, closedAtMs: null,
  pendingHandoff: false, participants: [], dots: { inProgress: false, approvalRequested: false }, ...o,
});
const seen = { search: "" };
function Probe() {
  seen.search = useLocation().search;
  return null;
}
type JobFixture = { sessionId: string; label: string; source?: "run" | "session"; homeChannel?: { id: string }; state?: string; phase?: string | null };
const jobs = { items: [] as JobFixture[], state: "ready" as "ready" | "loading" | "error" };
const jobsRefetch = vi.fn();
const doneRead = { mode: "ready" as "ready" | "loading" | "error" };
function mount(entry: string, items: WorkItem[], done: WorkItem[] = []) {
  list.mockReset();
  rail.handlers = [];
  list.mockImplementation((_ws: string, opts: { group?: string }) =>
    opts.group === "done" && doneRead.mode === "loading" ? new Promise(() => undefined)
    : opts.group === "done" && doneRead.mode === "error" ? Promise.reject(new Error("boom"))
    : Promise.resolve(opts.group === "done" ? { items: done, nextCursor: null, doneCount: done.length } : { items, nextCursor: null, doneCount: done.length }));
  jobsHook.mockImplementation((ws: string) => ({
    items: ws === "" ? [] : jobs.items,
    data: jobs.state === "ready" ? {} : undefined,
    isPending: jobs.state === "loading",
    isError: jobs.state === "error",
    refetch: jobsRefetch,
    hasNextPage: false, isFetchingNextPage: false, fetchNextPage: vi.fn(),
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrap = (c: ReactNode) => createElement(QueryClientProvider, { client }, createElement(MemoryRouter, { initialEntries: [entry] }, createElement(Probe), c));
  return render(wrap(createElement(WorkItemsRoute)));
}
const row = (n: number) => screen.queryByTestId(`work-item-row-${n}`);
const param = (k: string) => new URLSearchParams(seen.search).get(k);
const openCalls = () => list.mock.calls.filter((c) => (c[1] as { group?: string }).group !== "done").map((c) => c[1] as Record<string, unknown>);
const doneCalls = () => list.mock.calls.filter((c) => (c[1] as { group?: string }).group === "done");

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  cleanup();
  jobs.items = [];
  jobs.state = "ready";
  doneRead.mode = "ready";
  jobsRefetch.mockReset();
});

describe("업무 목록 거르기 (#7292, 시안 W4)", () => {
  it("팀 작업: 거르기 넷을 서버 이름으로 보내고 칩이 서며, 「모두 지우기」가 주소와 질의에서 지운다", async () => {
    mount(`/work?tab=team&doer=agent&dot=approval&channel=${CH}&assignee=${ME}`, [item(5)]);
    await screen.findByTestId("work-item-row-5");
    expect(openCalls()[0]).toMatchObject({ view: "team", doer: "agent", dot: "approval", channel: CH, assignee: ME });
    for (const k of ["assignee", "doer", "channel", "dot"]) expect(screen.getByTestId(`work-items-chip-${k}`)).not.toBeNull();
    expect(screen.getByTestId("work-items-chip-channel").textContent).toContain("#support");
    fireEvent.click(screen.getByTestId("work-items-filter-clear"));
    await waitFor(() => expect(openCalls().at(-1)).not.toHaveProperty("doer"));
    for (const k of ["assignee", "doer", "channel", "dot"]) {
      expect(param(k)).toBeNull();
      expect(openCalls().at(-1)).not.toHaveProperty(k);
    }
    expect(param("tab")).toBe("team");
    expect(screen.queryByTestId("work-items-filter-chips")).toBeNull();
  });

  it("모르는 값 · 모르는 ID · 정지된 사람은 서버에 보내지 않고 칩도 서지 않는다", async () => {
    mount("/work?tab=team&doer=robot&dot=none&channel=nope&assignee=0b5a7c2e-0000-4000-8000-0000000000d4", [item(5)]);
    await screen.findByTestId("work-item-row-5");
    const sent = openCalls()[0]!;
    for (const k of ["assignee", "doer", "channel", "dot"]) expect(sent).not.toHaveProperty(k);
    expect(screen.queryByTestId("work-items-filter-chips")).toBeNull();
  });

  it("담당은 팀 작업에서만: 내 작업 주소의 담당은 보내지 않고 메뉴의 담당 줄은 까닭과 함께 잠긴다", async () => {
    mount(`/work?assignee=${OTHER}&doer=person`, [item(5)]);
    await screen.findByTestId("work-item-row-5");
    expect(openCalls()[0]).toMatchObject({ view: "mine", doer: "person" });
    expect(openCalls()[0]).not.toHaveProperty("assignee");
    expect(screen.getByTestId("work-items-filter-assignee-locked").getAttribute("aria-disabled")).toBe("true");
    expect(screen.queryByTestId(`work-items-filter-assignee-${OTHER}`)).toBeNull();
    cleanup();
    mount(`/work?tab=team&assignee=${OTHER}`, [item(5)]);
    await screen.findByTestId("work-item-row-5");
    // 팀 작업: 활성 사람만, 나는 맨 위에 「(나)」로. 에이전트 · 정지된 사람은 담당 후보가 아니다.
    const options = screen.getAllByRole("menuitemradio").filter((el) => el.dataset.testid?.startsWith("work-items-filter-assignee-"));
    expect(options.map((el) => el.textContent)).toEqual(["Person A (you)", "Person B"]);
    // 팀 → 내 작업으로 옮기면 주소의 담당도 지운다.
    fireEvent.click(screen.getByTestId("work-items-tab-mine"));
    await waitFor(() => expect(param("assignee")).toBeNull());
  });

  it("내 작업 주소에 링크로 들어온 담당은 주소에서 지운다(팀 탭을 눌러도 걸리지 않는다)", async () => {
    mount(`/work?assignee=${OTHER}&doer=person`, [item(5)]);
    await screen.findByTestId("work-item-row-5");
    await waitFor(() => expect(param("assignee")).toBeNull());
    expect(param("doer")).toBe("person");
    fireEvent.click(screen.getByTestId("work-items-tab-team"));
    await waitFor(() => expect(param("tab")).toBe("team"));
    expect(param("assignee")).toBeNull();
    expect(screen.queryByTestId("work-items-chip-assignee")).toBeNull();
  });

  it("남을 담당으로 거른 팀 보기는 완료 묶음을 읽지 않고 접힘도 없다 · 나로 거르면 그대로 있다", async () => {
    mount(`/work?tab=team&assignee=${OTHER}`, [item(5, { assigneeMemberId: OTHER })], [item(1, { status: "done" })]);
    await screen.findByTestId("work-item-row-5");
    expect(screen.queryByTestId("work-items-fold")).toBeNull();
    fireEvent.click(screen.getByTestId("work-items-activity-toggle"));
    // 활동 보기가 켜져 읽기 열쇠가 바뀐 뒤(작업 읽기가 열쇠를 받은 뒤)에도 완료 묶음은 읽지 않는다 — 고정 대기 없이 켜진 증거를 기다린다.
    await waitFor(() => expect(screen.getByTestId("work-items-activity-toggle").getAttribute("aria-pressed")).toBe("true"));
    await waitFor(() => expect(jobsHook.mock.calls.at(-1)![0]).toBe("ws"));
    expect(doneCalls()).toHaveLength(0);
    cleanup();
    window.localStorage.clear();
    mount(`/work?tab=team&assignee=${ME}`, [item(5)], [item(1, { status: "done" })]);
    await screen.findByTestId("work-item-row-5");
    expect(screen.getByTestId("work-items-fold")).not.toBeNull();
  });

  it("메뉴에서 고르면 주소에 서고, 고른 줄을 다시 고르면 풀린다", async () => {
    mount("/work", [item(5)]);
    await screen.findByTestId("work-item-row-5");
    fireEvent.click(screen.getByTestId("work-items-filter-doer-agent"));
    await waitFor(() => expect(param("doer")).toBe("agent"));
    await waitFor(() => expect(openCalls().at(-1)).toMatchObject({ doer: "agent" }));
    fireEvent.click(screen.getByTestId("work-items-filter-doer-agent"));
    await waitFor(() => expect(param("doer")).toBeNull());
    fireEvent.click(screen.getByTestId(`work-items-filter-channel-${CH}`));
    await waitFor(() => expect(param("channel")).toBe(CH));
  });

  it("빈 팀 작업은 한 줄 + 새 업무, 거른 목록이 비면 빈 화면 대신 묶음 머리와 칩이 선다", async () => {
    mount("/work?tab=team", []);
    const empty = await screen.findByTestId("work-items-empty");
    expect(empty.textContent).toContain("Your team has no work items.");
    expect(empty.querySelector('[data-testid="work-items-new"]')).not.toBeNull();
    cleanup();
    mount("/work?tab=team&doer=agent", []);
    await screen.findByTestId("work-items-list");
    expect(screen.queryByTestId("work-items-empty")).toBeNull();
    expect(screen.getByTestId("work-items-chip-doer")).not.toBeNull();
  });

  it("실시간: 업무 프레임은 거른 목록을 같은 거르기로 다시 읽는다", async () => {
    mount("/work?dot=working", [item(9)]);
    await screen.findByTestId("work-item-row-9");
    const before = openCalls().length;
    rail.handlers.at(-1)!.onWorkItem!({ type: "work_item.changed", payload: { work_item_number: 9 } });
    await waitFor(() => expect(openCalls().length).toBe(before + 1));
    expect(openCalls().at(-1)).toMatchObject({ view: "mine", dot: "working" });
  });

  it("열린 메뉴 안의 c(글자 찾기)는 새 업무를 열지 않는다", async () => {
    mount("/work", [item(5)]);
    await screen.findByTestId("work-item-row-5");
    fireEvent.keyDown(screen.getByTestId("work-items-filter-doer-agent"), { key: "c" });
    expect(param("compose")).toBeNull();
    fireEvent.keyDown(window, { key: "c" });
    expect(param("compose")).toBe("1");
  });
});

describe("눈 단추 활동 보기 (#7292, 시안 W1b)", () => {
  const items = () => [
    item(3, { status: "inProgress", dots: { inProgress: true, approvalRequested: false } }),
    item(2, { dots: { inProgress: false, approvalRequested: true } }),
    item(1),
  ];
  const done = () => [item(9, { status: "done", closedAtMs: Date.now() - 86_400_000 * 2 }), item(8, { status: "cancelled" })];
  const bucket = (b: string) => screen.queryByTestId(`work-items-activity-${b}`);
  const numbers = (b: string) => [...bucket(b)!.querySelectorAll("[data-work-item-row]")].map((el) => Number((el as HTMLElement).dataset.workItemRow));

  it("눈 단추는 이 기기에 기억되고, 켜면 하는 중 · 끝남으로 읽으며 완료 묶음을 펼치지 않아도 읽는다", async () => {
    mount("/work", items(), done());
    await screen.findByTestId("work-item-row-3");
    const toggle = screen.getByTestId("work-items-activity-toggle");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(doneCalls()).toHaveLength(0);
    expect(jobsHook.mock.calls.at(-1)![0]).toBe("");
    fireEvent.click(toggle);
    await screen.findByTestId("work-items-activity");
    expect(window.localStorage.getItem("oort.workItems.activityView")).toBe("on");
    await waitFor(() => expect(numbers("finished")).toEqual([9, 8]));
    expect(doneCalls()).toHaveLength(1);
    expect(jobsHook.mock.calls.at(-1)![0]).toBe("ws");
    cleanup();
    mount("/work", items(), done());
    await screen.findByTestId("work-items-activity");
    expect(screen.getByTestId("work-items-activity-toggle").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByTestId("work-items-activity-toggle"));
    expect(window.localStorage.getItem("oort.workItems.activityView")).toBe("off");
    await screen.findByTestId("work-items-list");
  });

  it("묶음: 서버 점이 켜진 업무만 하는 중(큰 번호 위), 승인 요청 아래에 서버 사실 한 줄, 닫힌 업무는 날짜 없이 끝남, 아무 일 없는 예정은 빠진다", async () => {
    window.localStorage.setItem("oort.workItems.activityView", "on");
    mount("/work", items(), done());
    await screen.findByTestId("work-items-activity");
    await waitFor(() => expect(numbers("finished")).toEqual([9, 8]));
    expect(numbers("doing")).toEqual([3, 2]);
    expect(row(2)!.querySelector('[data-testid="work-item-sub"]')).not.toBeNull();
    expect(row(3)!.querySelector('[data-testid="work-item-sub"]')).toBeNull();
    expect(row(1)).toBeNull();
    for (const b of ["yesterday", "thisWeek", "earlier"]) expect(bucket(b)).toBeNull();
    // 사람이 하는 업무 · run 시각이 없는 업무에는 시간을 그리지 않는다(H8).
    expect(screen.queryByTestId("work-item-meta")).toBeNull();
  });

  it("j/k는 활동 순서를 따른다", async () => {
    window.localStorage.setItem("oort.workItems.activityView", "on");
    mount("/work", items(), done());
    await waitFor(() => expect(row(8)).not.toBeNull());
    row(3)!.focus();
    for (const want of [2, 9, 8]) {
      fireEvent.keyDown(document.activeElement!, { key: "j" });
      expect(document.activeElement).toBe(row(want));
    }
  });

  it("업무 없는 작업은 맨 아래 접혀 서고 펼치면 지금 「작업」 줄을 보인다", async () => {
    window.localStorage.setItem("oort.workItems.activityView", "on");
    jobs.items = [{ sessionId: "r1", label: "Run one" }, { sessionId: "r2", label: "Run two" }];
    mount("/work?tab=team", items());
    await screen.findByTestId("work-items-activity");
    const group = screen.getByTestId("work-items-runs-group") as HTMLDetailsElement;
    expect(group.open).toBe(false);
    expect(screen.getByTestId("work-items-runs-fold").textContent).toContain("2");
    expect(screen.queryByTestId("work-items-run-r1")).toBeNull();
    expect(jobsHook.mock.calls.at(-1)).toEqual(["ws", "team"]);
    fireEvent.click(screen.getByTestId("work-items-runs-fold"));
    await screen.findByTestId("work-items-run-r1");
    expect(screen.getByTestId("work-items-run-r2").textContent).toContain("Run two");
    const last = screen.getByTestId("work-items-activity").lastElementChild;
    expect(last).toBe(group);
  });

  // #7292 M-1: 「업무 없는 작업」 줄에도 거르기가 닿는다(서버가 업무 번호를 실기 전까지 닫힌 사실로).
  it("업무 없는 작업 묶음에도 거르기가 닿는다: 하는 쪽 · 채널 · 점 · 담당", async () => {
    window.localStorage.setItem("oort.workItems.activityView", "on");
    const OTHER_CH = "0b5a7c2e-0000-4000-8000-00000000c002";
    jobs.items = [
      { sessionId: "run-a", label: "Run A", source: "run", homeChannel: { id: CH }, state: "running", phase: "awaiting_approval" },
      { sessionId: "run-b", label: "Run B", source: "run", homeChannel: { id: OTHER_CH }, state: "running" },
      { sessionId: "sess-c", label: "Session C", source: "session", homeChannel: { id: CH }, state: "running" },
    ];
    const shown = async (entry: string) => {
      mount(entry, items());
      await screen.findByTestId("work-items-activity");
      const fold = screen.queryByTestId("work-items-runs-fold");
      if (fold === null) return [];
      fireEvent.click(fold);
      const rows = () => [...screen.getByTestId("work-items-runs-group").querySelectorAll("[data-testid^='work-items-run-']")].map((el) => el.getAttribute("data-testid"));
      await waitFor(() => expect(rows().length).toBeGreaterThan(0));
      return rows();
    };
    expect(await shown("/work")).toEqual(["work-items-run-run-a", "work-items-run-run-b", "work-items-run-sess-c"]);
    cleanup();
    expect(await shown("/work?doer=agent")).toEqual(["work-items-run-run-a", "work-items-run-run-b"]);
    cleanup();
    expect(await shown("/work?doer=person")).toEqual(["work-items-run-sess-c"]);
    cleanup();
    expect(await shown(`/work?channel=${CH}`)).toEqual(["work-items-run-run-a", "work-items-run-sess-c"]);
    cleanup();
    expect(await shown("/work?dot=approval")).toEqual(["work-items-run-run-a"]);
    cleanup();
    expect(await shown(`/work?tab=team&assignee=${ME}`)).toEqual([]);
  });

  // #7292 M-4: 완료 · 작업 읽기가 오는 중이거나 실패하면 빈 화면 · 빠진 「끝남」으로 보이지 않는다.
  it("완료 업무 읽기가 오는 중이면 자리 표시, 실패하면 오류 줄(다시 읽기), 그동안 「관련 작업이 없어요」는 서지 않는다", async () => {
    window.localStorage.setItem("oort.workItems.activityView", "on");
    doneRead.mode = "loading";
    mount("/work", []);
    await screen.findByTestId("work-items-finished-loading");
    expect(screen.queryByTestId("work-items-activity-empty")).toBeNull();
    cleanup();
    doneRead.mode = "error";
    mount("/work", []);
    const banner = await screen.findByTestId("work-items-finished-error");
    expect(screen.queryByTestId("work-items-activity-empty")).toBeNull();
    const callsBefore = doneCalls().length;
    fireEvent.click(banner.querySelector("button")!);
    await waitFor(() => expect(doneCalls().length).toBeGreaterThan(callsBefore));
  });

  it("작업 읽기가 오는 중이면 자리 표시, 실패하면 오류 줄(다시 읽기)이 서고 빈 안내는 서지 않는다", async () => {
    window.localStorage.setItem("oort.workItems.activityView", "on");
    jobs.state = "loading";
    mount("/work", []);
    await screen.findByTestId("work-items-runs-loading");
    expect(screen.queryByTestId("work-items-activity-empty")).toBeNull();
    cleanup();
    jobs.state = "error";
    mount("/work", []);
    const banner = await screen.findByTestId("work-items-runs-error");
    expect(screen.queryByTestId("work-items-activity-empty")).toBeNull();
    fireEvent.click(banner.querySelector("button")!);
    expect(jobsRefetch).toHaveBeenCalledTimes(1);
  });

  it("다 읽혔는데 아무것도 없으면 그때만 「관련 작업이 없어요」", async () => {
    window.localStorage.setItem("oort.workItems.activityView", "on");
    mount("/work", []);
    await screen.findByTestId("work-items-activity-empty");
  });
});

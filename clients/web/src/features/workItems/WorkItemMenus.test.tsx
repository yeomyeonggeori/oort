// @vitest-environment jsdom

import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ApiError, type RosterMember } from "@momo/core/lib/api";
import type { WorkItem } from "@momo/core/features/workItems/model";
import { makeDirectory } from "@momo/core/features/workspace/directory";

// 업무 바꾸기 메뉴(#7272, 시안 W9 · W10): 권한 없는 사람에게 닫기는 눌리지 않고(음성), 담당 · 관리자에게는 열린다(양성).
// 담당 고르개는 집 채널의 사람만, 인계 대기의 「담당 정하기」는 서버 canReassign일 때만.

const env = { offline: false, me: "ME", canReassign: false };
const api = vi.hoisted(() => ({ close: vi.fn(), assign: vi.fn(), handoffs: vi.fn() }));
vi.mock("@momo/core/features/workItems/api", async (orig) => ({ ...(await orig<object>()), closeWorkItem: api.close, setWorkItemAssignee: api.assign }));
vi.mock("@momo/core/features/workItems/write", async (orig) => ({ ...(await orig<object>()), listWorkItemHandoffs: api.handoffs }));
vi.mock("@/app/session", () => ({ useSession: () => ({ workspaceId: "ws", session: { member: { id: env.me } } }) }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => env.offline }));
const person = (id: string, o: Partial<RosterMember> = {}) => ({
  id, workspaceId: "ws", kind: "human", status: "active", displayName: id, handle: id, role: "member", channelCount: 1, channelIds: ["c1"], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...o,
}) as RosterMember;
const roster = [
  person("me"), person("as"), person("boss", { role: "admin" }), person("guest", { role: "guest" }),
  person("bot", { kind: "agent" }), person("away", { channelIds: ["c2"] }),
];
vi.mock("@/features/workspace/useWorkspace", () => ({
  useDirectory: () => ({ directory: makeDirectory(roster) }),
  useChannels: () => ({ groups: { channels: [{ id: "c1", name: "product", kind: "public" }], dms: [] } }),
}));

const { WorkItemAssigneeMenu, WorkItemHandoffBand, WorkItemParticipantMenu, WorkItemStatusMenu } = await import("./WorkItemMenus");

beforeAll(() => {
  HTMLElement.prototype.scrollIntoView = () => undefined;
  HTMLElement.prototype.hasPointerCapture = () => false;
  HTMLElement.prototype.releasePointerCapture = () => undefined;
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
});
afterEach(() => {
  cleanup();
  Object.assign(env, { offline: false, me: "ME", canReassign: false });
  api.close.mockReset();
  api.assign.mockReset();
  api.handoffs.mockReset();
});

const item = (o: Partial<WorkItem> = {}): WorkItem => ({
  id: "w7", number: 7, title: "T", homeChannelId: "C1", status: "planned", assigneeMemberId: "AS",
  doerMemberId: null, requestedByMemberId: "AS", onBehalfOfMemberId: "AS", createdAtMs: 0, closedAtMs: null,
  pendingHandoff: false, participants: [], dots: { inProgress: false, approvalRequested: false }, ...o,
});
function mount(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(createElement(QueryClientProvider, { client }, node));
}
const trigger = createElement("button", { type: "button" }, "open");
const status = (w: WorkItem) => mount(createElement(WorkItemStatusMenu, { item: w, open: true, onOpenChange: () => {}, children: trigger }));
const row = (id: string) => screen.getByTestId(`work-item-status-${id}`);
const locked = (el: HTMLElement) => el.hasAttribute("data-disabled");

describe("상태 메뉴 (#7272)", () => {
  it("담당도 관리자도 아닌 멤버: 완료 · 취소 줄은 흐리게 서고 눌러도 · 3을 눌러도 닫히지 않는다", async () => {
    status(item());
    expect(locked(row("done"))).toBe(true);
    expect(locked(row("cancel"))).toBe(true);
    await act(async () => {
      fireEvent.click(row("done"));
      fireEvent.click(row("cancel"));
      fireEvent.keyDown(screen.getByTestId("work-item-status-menu"), { key: "3" });
    });
    expect(api.close).not.toHaveBeenCalled();
    expect(screen.queryByTestId("work-item-menu-error")).toBeNull();
  });

  it("담당은 완료(3), 관리자는 취소하기 — 줄마다 아이콘, 취소하기는 구분선 아래 맨 끝이고 확인 창을 거친다", async () => {
    env.me = "as";
    api.close.mockResolvedValue(null);
    status(item());
    await act(async () => void fireEvent.keyDown(screen.getByTestId("work-item-status-menu"), { key: "3" }));
    expect(api.close).toHaveBeenLastCalledWith("ws", 7, "done");
    cleanup();
    env.me = "boss";
    status(item());
    const items = screen.getAllByRole("menuitem");
    expect(items.at(-1)).toBe(row("cancel"));
    expect(items.every((el) => el.querySelector("svg") !== null)).toBe(true);
    await act(async () => void fireEvent.click(row("cancel")));
    expect(api.close).toHaveBeenCalledTimes(1);
    const confirm = await screen.findByTestId("work-item-cancel-confirm");
    expect(confirm.getAttribute("role")).toBe("alertdialog");
    expect(document.activeElement).toBe(screen.getByTestId("work-item-cancel-confirm-cancel"));
    await act(async () => void (await new Promise((r) => setTimeout(r, 550))));
    await act(async () => void fireEvent.click(screen.getByTestId("work-item-cancel-confirm-confirm")));
    expect(api.close).toHaveBeenLastCalledWith("ws", 7, "cancelled");
    expect(api.close).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId("work-item-cancel-confirm")).toBeNull();
  });

  it("취소 확인 창에서 「그대로 두기」를 누르면 닫히지 않는다", async () => {
    env.me = "boss";
    status(item());
    await act(async () => void fireEvent.click(row("cancel")));
    fireEvent.click(await screen.findByTestId("work-item-cancel-confirm-cancel"));
    expect(screen.queryByTestId("work-item-cancel-confirm")).toBeNull();
    expect(api.close).not.toHaveBeenCalled();
  });

  it("서버가 거절하면 메뉴 머리에 이유 한 줄", async () => {
    env.me = "as";
    api.close.mockRejectedValue(new ApiError(409, "closed"));
    status(item());
    await act(async () => void fireEvent.click(row("done")));
    expect(screen.getByTestId("work-item-menu-error").textContent).toBe("This work item is already closed.");
  });

  it("연결이 없으면 줄 대신 「연결되면 할 수 있어요」", () => {
    env.offline = true;
    env.me = "as";
    status(item());
    expect(screen.getByTestId("work-item-menu-offline").textContent).toBe("Available once you're connected");
    expect(screen.queryByTestId("work-item-status-done")).toBeNull();
  });
});

describe("담당 고르개 · 인계 대기 (#7272)", () => {
  it("집 채널의 게스트 아닌 사람만 서고, 담당이 고르면 바뀐다 · 권한 없는 멤버는 흐리게", async () => {
    env.me = "as";
    api.assign.mockResolvedValue(null);
    mount(createElement(WorkItemAssigneeMenu, { item: item(), open: true, onOpenChange: () => {}, children: trigger }));
    const ids = screen.getAllByRole("menuitem").map((el) => el.dataset.testid);
    expect(ids).toEqual(["work-item-assignee-as", "work-item-assignee-boss", "work-item-assignee-me"]);
    fireEvent.change(screen.getByRole("textbox", { name: "Find people" }), { target: { value: "BO" } });
    expect(screen.getAllByRole("menuitem").map((el) => el.dataset.testid)).toEqual(["work-item-assignee-boss"]);
    fireEvent.change(screen.getByRole("textbox", { name: "Find people" }), { target: { value: "" } });
    await act(async () => void fireEvent.click(screen.getByTestId("work-item-assignee-me")));
    expect(api.assign).toHaveBeenCalledWith("ws", 7, "me");
    cleanup();
    env.me = "me";
    mount(createElement(WorkItemAssigneeMenu, { item: item(), open: true, onOpenChange: () => {}, children: trigger }));
    expect(locked(screen.getByTestId("work-item-assignee-boss"))).toBe(true);
    await act(async () => void fireEvent.click(screen.getByTestId("work-item-assignee-boss")));
    expect(api.assign).toHaveBeenCalledTimes(1);
  });

  it("「담당 정하기」는 서버가 다시 맡길 수 있다고 한 사람에게만", async () => {
    api.handoffs.mockImplementation(async () => [{ workItemNumber: 7, canReassign: env.canReassign }]);
    const onSet = vi.fn();
    env.canReassign = true;
    mount(createElement(WorkItemHandoffBand, { item: item({ pendingHandoff: true }), onSetAssignee: onSet }));
    fireEvent.click(await screen.findByRole("button", { name: "Set assignee" }));
    expect(onSet).toHaveBeenCalledTimes(1);
    expect(api.handoffs).toHaveBeenCalledWith("ws", "C1");
    cleanup();
    env.canReassign = false;
    mount(createElement(WorkItemHandoffBand, { item: item({ pendingHandoff: true }), onSetAssignee: onSet }));
    await act(async () => {});
    expect(screen.getByTestId("work-item-handoff").textContent).toContain("The assignee left the workspace.");
    expect(screen.queryByRole("button", { name: "Set assignee" })).toBeNull();
  });

  it("채널 없는 업무(#8084)는 인계를 묻지 않고, 담당 고르개에 사람도 「#의 사람」 머리말도 없다", async () => {
    env.me = "boss";
    mount(createElement(WorkItemAssigneeMenu, { item: item({ homeChannelId: null, pendingHandoff: true }), open: true, onOpenChange: () => {}, children: trigger }));
    await act(async () => {});
    expect(api.handoffs).not.toHaveBeenCalled();
    expect(screen.queryAllByRole("menuitem")).toEqual([]);
    expect(screen.getByTestId("work-item-assignee-menu").textContent).toBe("");
    cleanup();
    mount(createElement(WorkItemAssigneeMenu, { item: item(), open: true, onOpenChange: () => {}, children: trigger }));
    expect(screen.getByTestId("work-item-assignee-menu").textContent).toContain("#product");
  });

  it("「함께」 더하기는 서버 길이 없는 동안 그리지 않는다(트리거째)", () => {
    mount(createElement(WorkItemParticipantMenu, { item: item(), onAdd: async () => {}, children: trigger }));
    expect(screen.queryByText("open")).toBeNull();
  });
});

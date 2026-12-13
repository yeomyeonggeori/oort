// @vitest-environment jsdom

import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation, useSearchParams } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ApiError, type RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";

// 새 업무 창 — 고치기 표시를 켠 갈래(#7272): 만들기 → 고치기 두 걸음에서 고치기가 실패해도 둘째 업무가 생기지 않고, 닫았다 열면 다시 만들 수 있다.

const env = { offline: false, member: "ME" };
const create = vi.hoisted(() => vi.fn());
vi.mock("@momo/core/features/workItems/api", async (orig) => ({ ...(await orig<object>()), createWorkItem: create }));
const patch = vi.hoisted(() => vi.fn());
vi.mock("@momo/core/features/workItems/write", async (orig) => ({ ...(await orig<object>()), WORK_ITEM_EDIT_ENABLED: true, updateWorkItem: patch }));
vi.mock("@/app/session", () => ({ useSession: () => ({ workspaceId: "ws", session: { member: { id: env.member } } }) }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => env.offline }));
const me = { id: "me", workspaceId: "ws", kind: "human", status: "active", displayName: "Me", handle: "me", role: "member", channelCount: 2, channelIds: ["C1", "c2"], capabilities: [], createdAtMs: 0, updatedAtMs: 0 } satisfies RosterMember;
vi.mock("@/features/workspace/useWorkspace", () => ({
  useDirectory: () => ({ directory: makeDirectory([me, { ...me, id: "other" }, { ...me, id: "third" }]) }),
  useChannels: () => ({ groups: { channels: [{ id: "c1", name: "product", kind: "public" }, { id: "c2", name: "ops", kind: "public" }, { id: "c9", name: "outside", kind: "public" }], dms: [] } }),
}));

const { NewWorkItemDialog } = await import("./NewWorkItemDialog");

beforeAll(() => {
  HTMLElement.prototype.scrollIntoView = () => undefined;
  HTMLElement.prototype.hasPointerCapture = () => false;
  HTMLElement.prototype.releasePointerCapture = () => undefined;
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
});
afterEach(() => {
  cleanup();
  env.offline = false;
  env.member = "ME";
  create.mockReset();
  patch.mockReset();
});

const seen = { search: "" };
function Probe() {
  seen.search = useLocation().search;
  const [, setParams] = useSearchParams();
  return createElement("button", { type: "button", onClick: () => setParams({ compose: "1", channel: "c1" }) }, "reopen");
}
function mount(entry: string) {
  const client = new QueryClient();
  const wrap = (c: ReactNode) => createElement(QueryClientProvider, { client }, createElement(MemoryRouter, { initialEntries: [entry] }, createElement(Probe), c));
  return render(wrap(createElement(NewWorkItemDialog)));
}
const title = () => screen.getByTestId("new-work-item-title");
const cmdEnter = () => fireEvent.keyDown(title(), { key: "Enter", metaKey: true });

describe("새 업무 창 · 고치기 표시 켬 (#7272)", () => {
  it("설명을 쓰면 만든 뒤 고치기로 싣고, 고치기가 실패하면 이유만 보이며 다시 눌러도 만들지 않는다", async () => {
    create.mockResolvedValue({ number: 41 });
    patch.mockRejectedValueOnce(new ApiError(500, "x"));
    mount("/work?compose=1&channel=c1");
    fireEvent.change(title(), { target: { value: "x" } });
    fireEvent.change(screen.getByTestId("new-work-item-description"), { target: { value: " 설명 " } });
    await act(async () => void cmdEnter());
    expect(patch).toHaveBeenCalledWith("ws", 41, { description: "설명" });
    expect(screen.getByTestId("new-work-item-error").textContent).toBe("Couldn't make the change. Try again.");
    await act(async () => void cmdEnter());
    expect(create).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(new URLSearchParams(seen.search).has("compose")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "reopen" }));
    fireEvent.change(title(), { target: { value: "y" } });
    await act(async () => void cmdEnter());
    expect(create).toHaveBeenCalledTimes(2);
  });
});

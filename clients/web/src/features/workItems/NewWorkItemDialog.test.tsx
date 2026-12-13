// @vitest-environment jsdom

import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation, useSearchParams } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ApiError, type RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";

// 새 업무 창(#7272, 시안 W11): 주소가 열고 닫는다 · ⌘↵ 두 번 = 만들기 한 번 · 연결 없음 · 서버 거절 · 고르지 않은 채널.

const env = { offline: false, member: "ME" };
const create = vi.hoisted(() => vi.fn());
vi.mock("@momo/core/features/workItems/api", async (orig) => ({ ...(await orig<object>()), createWorkItem: create }));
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
});

const seen = { search: "" };
function Probe() {
  seen.search = useLocation().search;
  const [, setParams] = useSearchParams();
  return createElement("button", { type: "button", onClick: () => setParams({ compose: "1", channel: "c2" }) }, "reopen");
}
function mount(entry: string) {
  const client = new QueryClient();
  const wrap = (c: ReactNode) => createElement(QueryClientProvider, { client }, createElement(MemoryRouter, { initialEntries: [entry] }, createElement(Probe), c));
  return render(wrap(createElement(NewWorkItemDialog)));
}
const title = () => screen.getByTestId("new-work-item-title");
const cmdEnter = () => fireEvent.keyDown(title(), { key: "Enter", metaKey: true });
const has = (k: string) => new URLSearchParams(seen.search).has(k);

describe("새 업무 창 (#7272)", () => {
  it("compose 주소가 열고, 지금 보던 채널이 기본이며, ⌘↵ 두 번은 만들기 한 번이고 끝나면 닫힌다", async () => {
    let finish: (v: unknown) => void = () => {};
    create.mockReturnValue(new Promise((r) => (finish = r)));
    mount("/work?compose=1&channel=c1");
    expect(screen.getByTestId("new-work-item-channel").textContent).toContain("product");
    expect(screen.getByTestId("new-work-item-status").textContent).toBe("Planned");
    expect(document.activeElement).toBe(title());
    fireEvent.change(title(), { target: { value: "  업무 하나  " } });
    cmdEnter();
    cmdEnter();
    fireEvent.click(screen.getByTestId("new-work-item-submit"));
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith("ws", { title: "업무 하나", homeChannelId: "c1" });
    await act(async () => finish(null));
    expect(has("compose")).toBe(false);
    expect(has("channel")).toBe(false);
    expect(screen.queryByTestId("new-work-item")).toBeNull();
  });

  it("오른쪽 위 X의 낭독 이름은 「닫기」이고 누르면 주소에서 창이 지워진다(만들기 0)", () => {
    mount("/work?compose=1&channel=c1");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(has("compose")).toBe(false);
    expect(create).not.toHaveBeenCalled();
  });

  it("고른 채널이 없거나 내가 없는 채널이면 만들기가 잠긴다", () => {
    env.member = "OTHER";
    mount("/work?compose=1&channel=c9");
    expect(screen.getByTestId("new-work-item-channel").textContent).toBe("Channel");
    fireEvent.change(title(), { target: { value: "x" } });
    cmdEnter();
    expect(screen.getByTestId("new-work-item-submit")).toHaveProperty("disabled", true);
    expect(create).not.toHaveBeenCalled();
  });

  it("주소에 채널이 없으면 이 탭에서 마지막으로 만든 채널이 기본이다(사람마다 따로)", async () => {
    env.member = "THIRD";
    create.mockResolvedValue(null);
    const first = mount("/work?compose=1&channel=c2");
    fireEvent.change(title(), { target: { value: "x" } });
    await act(async () => void cmdEnter());
    first.unmount();
    mount("/work?compose=1");
    expect(screen.getByTestId("new-work-item-channel").textContent).toContain("ops");
    cleanup();
    env.member = "OTHER";
    mount("/work?compose=1");
    expect(screen.getByTestId("new-work-item-channel").textContent).toBe("Channel");
  });

  it("만드는 중에 창을 닫았다 열어도 같은 업무가 둘 생기지 않고, 앞 요청의 끝이 새 창을 닫지 않는다", async () => {
    let finish: (v: unknown) => void = () => {};
    create.mockReturnValueOnce(new Promise((r) => (finish = r)));
    mount("/work?compose=1&channel=c2");
    fireEvent.change(title(), { target: { value: "first" } });
    cmdEnter();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("button", { name: "reopen" }));
    fireEvent.change(title(), { target: { value: "second" } });
    cmdEnter();
    expect(create).toHaveBeenCalledTimes(1);
    await act(async () => finish(null));
    expect(has("compose")).toBe(true);
    expect((title() as HTMLInputElement).value).toBe("second");
    create.mockResolvedValueOnce(null);
    await act(async () => void cmdEnter());
    expect(create).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenLastCalledWith("ws", { title: "second", homeChannelId: "c2" });
  });

  it("연결이 없으면 만들기 자리에 「연결되면 할 수 있어요」이고 ⌘↵도 보내지 않는다", () => {
    env.offline = true;
    mount("/work?compose=1&channel=c2");
    fireEvent.change(title(), { target: { value: "x" } });
    cmdEnter();
    expect(screen.queryByTestId("new-work-item-submit")).toBeNull();
    expect(screen.getByTestId("new-work-item-offline").textContent).toBe("Available once you're connected");
    expect(create).not.toHaveBeenCalled();
  });

  it("서버가 거절하면 그 자리에 이유 한 줄, 창은 남고 다시 누르면 다시 보낸다", async () => {
    create.mockRejectedValueOnce(new ApiError(403, "no"));
    mount("/work?compose=1&channel=c2");
    fireEvent.change(title(), { target: { value: "x" } });
    await act(async () => void cmdEnter());
    expect(screen.getByTestId("new-work-item-error").textContent).toBe("You don't have permission to change this work item.");
    expect(has("compose")).toBe(true);
    create.mockResolvedValueOnce(null);
    await act(async () => void cmdEnter());
    expect(create).toHaveBeenCalledTimes(2);
  });
});

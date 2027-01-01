// @vitest-environment jsdom
// 조용히 하기(#4344, 확정 시안 2장 A): 얼마나를 고르고, 한 줄로 듣고, 되돌리고, 끝나는 때에 목록이 따라온다.
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel } from "@momo/core/lib/api";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { useChannelActions, type ChannelActions } from "./channelActions";
import { QuietReceiptLine } from "./QuietReceiptLine";
import { clearQuietReceipt } from "./quietReceiptStore";
import { QuietEndsSync } from "./useQuietEnds";

const put = vi.hoisted(() => vi.fn());
const list = vi.hoisted(() => vi.fn());
vi.mock("@momo/core/lib/api", async (original) => ({
  ...(await original<typeof import("@momo/core/lib/api")>()),
  setChannelNotificationPref: put,
  listChannels: list,
}));

const NOW = new Date(2027, 0, 1, 9, 41).getTime();
const MORNING = new Date(2027, 0, 2, 9).getTime();
const KEY = ["channels", "ws"];
let ko: AppLocale;
let root: Root;
let host: HTMLElement;
let client: QueryClient;
let actions!: ChannelActions;

beforeAll(async () => {
  ko = await koreanLocale();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  put.mockReset().mockResolvedValue(true);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  act(() => clearQuietReceipt());
  client.clear();
  host.remove();
  vi.useRealTimers();
});

const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));
const row = () => client.getQueryData<Channel[]>(KEY)![0];
const said = () => host.querySelector('[data-testid="quiet-receipt"]')?.textContent ?? null;
const undo = () => host.querySelector<HTMLButtonElement>('[data-testid="quiet-receipt-undo"]');

function Probe() {
  const { data } = useQuery<Channel[]>({ queryKey: KEY, queryFn: list, enabled: false });
  actions = useChannelActions({
    workspaceId: "ws", channel: data![0], title: "one", selfMemberId: "me", selfRole: "owner", onActionSucceeded: () => undefined,
  });
  return null;
}
function mount(channel: Partial<Channel> = {}, body: ReactElement = createElement("div", null, createElement(Probe), createElement(QuietReceiptLine))) {
  client.setQueryData<Channel[]>(KEY, [{ id: "c1", workspaceId: "ws", kind: "public", name: "one", muted: false, ...channel }]);
  act(() =>
    root.render(
      createElement(LocaleProvider, {
        locale: ko,
        children: createElement(MemoryRouter, null, createElement(QueryClientProvider, { client }, body)),
      })
    )
  );
}

describe("조용히 하기", () => {
  it("고른 만큼 서버에 싣고, 끝나는 때를 말하고, 되돌리면 켜진다", async () => {
    mount();
    act(() => actions.quiet("morning"));
    await settle();
    expect(put).toHaveBeenLastCalledWith("ws", "c1", true, MORNING);
    expect(row()).toMatchObject({ muted: true, mutedUntilMs: MORNING });
    expect(said()).toContain("내일 오전 9:00까지 조용해요");
    act(() => undo()!.click());
    await settle();
    expect(put).toHaveBeenLastCalledWith("ws", "c1", false, undefined);
    expect(row()).toMatchObject({ muted: false });
    expect(row().mutedUntilMs).toBeUndefined();
    expect(said()).toBeNull();
  });

  it("「계속」에는 끝나는 때가 없고, 켠 것을 되돌리면 남은 기한이 돌아온다", async () => {
    mount();
    act(() => actions.quiet("always"));
    await settle();
    expect(put).toHaveBeenLastCalledWith("ws", "c1", true, undefined);
    expect(said()).toContain("알림을 껐어요");

    act(() => client.setQueryData<Channel[]>(KEY, [{ ...row(), muted: true, mutedUntilMs: MORNING }]));
    act(() => actions.run("mute"));
    await settle();
    expect(put).toHaveBeenLastCalledWith("ws", "c1", false, undefined);
    act(() => undo()!.click());
    await settle();
    expect(put).toHaveBeenLastCalledWith("ws", "c1", true, MORNING);
    expect(row()).toMatchObject({ muted: true, mutedUntilMs: MORNING });
  });

  it("실패하면 앞 상태가 기한까지 돌아오고, 했다고 말하지 않는다", async () => {
    mount({ muted: true, mutedUntilMs: MORNING });
    put.mockRejectedValueOnce(new Error("offline"));
    act(() => actions.run("mute"));
    await settle();
    expect(row()).toMatchObject({ muted: true, mutedUntilMs: MORNING });
    expect(actions.error).not.toBeNull();
    expect(said()).toBeNull();
  });

  it("그 한 줄은 5초 뒤 사라지고, 가리키는 동안은 남는다", async () => {
    mount();
    act(() => actions.quiet("hour"));
    await settle();
    const line = host.querySelector('[data-testid="quiet-receipt"]')!;
    act(() => void line.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })));
    await act(async () => void (await vi.advanceTimersByTimeAsync(20_000)));
    expect(said()).not.toBeNull();
    act(() => void line.dispatchEvent(new MouseEvent("pointerout", { bubbles: true })));
    await act(async () => void (await vi.advanceTimersByTimeAsync(5_001)));
    expect(said()).toBeNull();
  });
});

describe("끝나는 때", () => {
  it("그때 목록을 한 번 다시 읽는다. 그 전에는 묻지 않는다", async () => {
    const end = NOW + 3_600_000;
    list.mockReset().mockResolvedValue([{ id: "c1", workspaceId: "ws", kind: "public", name: "one", muted: false }]);
    mount({ muted: true, mutedUntilMs: end }, createElement(QuietEndsSync, { workspaceId: "ws" }));
    await act(async () => void (await vi.advanceTimersByTimeAsync(3_599_000)));
    expect(list).not.toHaveBeenCalled();
    await act(async () => void (await vi.advanceTimersByTimeAsync(2_000)));
    expect(list).toHaveBeenCalledTimes(1);
    expect(row().muted).toBe(false);
  });
});

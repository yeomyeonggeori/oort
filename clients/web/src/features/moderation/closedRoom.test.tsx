// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within as inside } from "@testing-library/react";
import { Route, Routes, useNavigate } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "@momo/core/testkit";
import type { Message, RosterMember } from "@momo/core/lib/api";
import { ChatShell } from "@/features/chat/ChatShell";
import { LockedDock } from "@/features/chat/LazyLockedDock";
import { DOOR_WAIT_MS } from "@/features/chat/roomDoor";
import { HuddleSessionProvider } from "@/features/huddles/huddleSession";
import { OpenAgentProfileContext } from "@/features/routing/useAgentProfile";
import { ThreadPanel } from "@/features/timeline/LazyThreadPanel";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { HiddenProvider } from "./HiddenProvider";
import { HiddenRow } from "./hiddenParts";
import { hiding, installDom, leaks, LOUD, MARK, ME, messageId, PEER, quietClient, roster, say, session, within, WS } from "./hiddenTestKit";

// 막힌 1:1 (ADR-0241 D6 · D11, 9절 「막힌 1:1」). 대화 화면 · 스레드 · 보내기 줄까지 제품의 길 그대로이고, 서버와 가상 목록만 가짜다.

vi.mock("react-virtuoso", async () => ({ Virtuoso: (await import("./hiddenTestKit")).FlatVirtuoso }));
vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));
vi.mock("@/features/channels/useCreateChannel", async (importOriginal) => ({ ...(await importOriginal<object>()), useOpenCreateChannel: () => () => undefined }));
vi.mock("@/features/channels/useAddChannelMember", async (importOriginal) => ({ ...(await importOriginal<object>()), useOpenAddChannelMember: () => () => undefined }));

type Reply = { status: number; body: unknown };
const DM = "00000000-0000-7000-8000-000000000301";
const OTHER = "00000000-0000-7000-8000-000000000302";
const ok = (body: unknown): Reply => ({ status: 200, body });
const refuse = (status: number, code: string): Reply => ({ status, body: { error: { code, message: "x" } } });
const delivery = (canSend?: boolean) => ok({ agentMemberId: null, ownerMemberId: null, state: null, ...(canSend === undefined ? {} : { canSend }) });
const TOOLBAR = ["toolbar-reply", "toolbar-react-more", "toolbar-edit"];
const LOCKED = "지금은 메시지를 보낼 수 없어요";

let ko: AppLocale;
let server: {
  door: (channelId: string) => Reply | Promise<Reply>;
  blocks: () => Reply;
  send: () => Reply;
  unblock: () => Reply | Promise<Reply>;
  members: RosterMember[];
  messages: Message[];
  pins: unknown[];
};
let calls: string[];
beforeAll(async () => {
  installDom();
  ko = await koreanLocale();
  await Promise.all([HiddenRow.preload(), LockedDock.preload(), ThreadPanel.preload()]);
});
beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  localStorage.clear();
  sessionStorage.clear();
  calls = [];
  server = {
    door: () => delivery(true),
    blocks: () => ok({ blocks: [] }),
    send: () => refuse(409, "dm_unavailable"),
    unblock: () => ({ status: 204, body: null }),
    members: roster,
    messages: [say(1, ME, "내 글", { channelId: DM, thread: { reply_count: 1, last_reply_seq: 9, last_reply_at: 1 } }), say(2, LOUD, MARK.body, { channelId: DM })],
    pins: [],
  };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input), "http://oort.test");
    const method = init?.method ?? "GET";
    calls.push(`${method} ${pathname.replace(`/v1/workspaces/${WS}`, "")}`);
    const room = /\/channels\/([^/]+)\//.exec(pathname)?.[1] ?? "";
    const answer = async (): Promise<Reply> => {
      if (pathname.endsWith("/agent-dm-delivery")) return server.door(room);
      if (method === "DELETE" && pathname.includes("/blocks/")) return server.unblock();
      if (pathname.endsWith("/members/me/blocks")) return server.blocks();
      if (pathname.endsWith("/reports/mine")) return ok({ reports: [] });
      if (pathname.endsWith("/roster")) return ok({ members: server.members });
      if (pathname.endsWith("/channels")) return ok({ channels: [DM, OTHER].map((id) => ({ id, workspaceId: WS, kind: "dm", muted: false, memberIds: [ME, id === DM ? LOUD : PEER] })) });
      if (method === "POST" && pathname.endsWith("/messages")) return server.send();
      if (pathname.endsWith("/huddles/active")) return ok({});
      if (pathname.endsWith("/replies")) return ok({ messages: [], hasMore: false });
      if (pathname.endsWith("/pins")) return ok({ pins: server.pins });
      if (pathname.endsWith("/messages")) return ok({ messages: room.toLowerCase() === DM ? server.messages : [], hasMore: false });
      return refuse(404, "not_found");
    };
    const { status, body } = await answer();
    return new Response(body === null ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }));
});
afterEach(() => {
  for (const watch of watches.splice(0)) watch.disconnect();
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const settle = (ms = 0) => act(async () => { await new Promise((done) => setTimeout(done, ms)); });
const by = (id: string) => screen.getByTestId(id);
const asked = (part: string) => calls.filter((call) => call.includes(part)).length;
/** 개인 통로. 어느 기기에서든 차단하거나 풀면 신호가 온다. */
let personal: { onFrame(frame: unknown): void } | null = null;
const signal = () => act(() => personal!.onFrame({ type: "moderation.changed" }));
let rail: { onMessage(event: unknown): void }[] = [];
/** 상대의 새 글이 실시간으로 온다. */
const arrive = (seq: number) => act(() => {
  const { id, createdAtMs, body } = say(seq, LOUD, "이제 돼요");
  for (const on of rail) on.onMessage({ type: "message.new", v: 1, ts: Date.now(), seq, payload: { id, channel_id: DM, seq, type: "text", body, author_member_id: LOUD, hlc_ts: createdAtMs, hlc_count: 0, created_at_ms: createdAtMs, state: "sent" } });
});
const watches: MutationObserver[] = [];
let go!: (path: string) => void;
function Go() {
  go = useNavigate();
  return null;
}
async function open(room = DM) {
  rail = [];
  const subscribeChannel = (_ws: string, channelId: string, on: (typeof rail)[number]) => {
    if (channelId.toLowerCase() === DM) rail.push(on);
    return () => undefined;
  };
  const subscribePersonal = (_id: string, on: typeof personal) => {
    if (on !== null && "onResync" in on) personal ??= on;
    return () => undefined;
  };
  personal = null;
  const realtime = new Proxy({}, { get: (_to, name) => (name === "subscribeChannel" ? subscribeChannel : name === "subscribePersonal" ? subscribePersonal : () => () => undefined) }) as never;
  render(within(
    <OpenAgentProfileContext.Provider value={() => undefined}>
      <HiddenProvider>
        <HuddleSessionProvider workspaceId={WS} realtime={realtime}>
          <Go />
          <Routes><Route path="/c/:channelId" element={<ChatShell />} /></Routes>
        </HuddleSessionProvider>
      </HiddenProvider>
    </OpenAgentProfileContext.Provider>,
    { locale: ko, value: hiding([]), client: quietClient(), route: `/c/${room}`, sessionValue: { ...session, realtime } }
  ));
  await waitFor(() => expect(asked("/agent-dm-delivery")).toBeGreaterThan(0));
  await settle(5);
}
const dock = () => by("composer-locked");
const input = () => screen.queryByTestId("composer-input") as HTMLTextAreaElement | null;
const blockedByMe = () => ok({ blocks: [{ memberId: LOUD, blockedAtMs: 1 }] });
/** 이제부터 그 칸이 한 번이라도 섰는지 본다. */
function watchFor(id: string): () => boolean {
  let seen = false;
  const look = () => { seen ||= screen.queryByTestId(id) !== null; };
  const watch = new MutationObserver(look);
  watch.observe(document.body, { subtree: true, childList: true });
  watches.push(watch);
  return () => seen;
}
/** 다른 창에 갔다가 돌아온다. */
function leaveAndReturn() {
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  act(() => { window.dispatchEvent(new Event("blur")); });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  act(() => { window.dispatchEvent(new Event("focus")); });
}
async function menu(seq: number) {
  fireEvent.contextMenu(await waitFor(() => { const row = document.querySelector(`[data-testid="timeline-message"][data-seq="${seq}"]`); expect(row).not.toBeNull(); return row!; }));
  const list = await screen.findByRole("menu");
  return inside(list).getAllByRole("menuitem").map((item) => item.dataset.testid ?? item.closest<HTMLElement>("[data-testid]")?.dataset.testid);
}
const type = (text: string) => {
  fireEvent.change(input()!, { target: { value: text } });
  fireEvent.keyDown(input()!, { key: "Enter" });
};

describe("막힌 쪽", () => {
  beforeEach(() => { server.door = () => delivery(false); });

  it("잠긴 칸에 한 문장뿐이다: 글 칸 · 첨부 · 이모티콘 · 보내기가 없고, 까닭도 말하지 않는다", async () => {
    await open();
    await waitFor(() => expect(dock().textContent).toBe(LOCKED));
    expect(dock().querySelectorAll("button, textarea, input")).toHaveLength(0);
    expect(input()).toBeNull();
    expect(document.body.textContent).not.toContain("차단");
    // 옛 글과 이름은 그대로다.
    expect(leaks()).toEqual(expect.arrayContaining([MARK.body, MARK.name]));
  });

  it("떠나거나 멈춘 사람과의 1:1도 글자까지 같은 칸이다", async () => {
    server.members = roster.filter((member) => member.id !== LOUD);
    await open();
    await waitFor(() => expect(dock().textContent).toBe(LOCKED));
  });

  it("메뉴에서 답장 · 인용 · 반응 · 고치기 · 고정하기가 빠지고, 지우기 · 복사는 남는다", async () => {
    await open();
    await waitFor(() => dock());
    const mine = await menu(1);
    for (const gone of ["quote", "edit", "pin"]) expect(mine, gone).not.toContain(`context-${gone}`);
    expect(mine).toEqual(expect.arrayContaining(["context-copy", "context-delete"]));
    // 길게 눌러도 답글 · 반응 · 고치기가 없는 방에서 그렇게 하라고 알려 주지 않는다.
    expect(screen.queryByTestId("long-press-hint")).toBeNull();
    for (const gone of TOOLBAR) expect(screen.queryAllByTestId(gone), gone).toHaveLength(0);
    expect(by("huddle-start").getAttribute("aria-disabled")).toBe("true");
    expect(by("huddle-start").getAttribute("aria-label")).toBe("허들 시작");
  });

  it("같은 메뉴가 열린 방에서는 모두 있다", async () => {
    server.door = () => delivery(true);
    await open();
    await waitFor(() => expect(input()).not.toBeNull());
    expect(await menu(1)).toEqual(expect.arrayContaining(["context-quote", "context-edit", "context-pin", "context-copy", "context-delete"]));
    expect(screen.queryByTestId("long-press-hint")).not.toBeNull();
    for (const id of TOOLBAR) expect(screen.queryAllByTestId(id).length, id).toBeGreaterThan(0);
    expect(by("huddle-start").getAttribute("aria-disabled")).toBeNull();
  });

  it("고정돼 있던 글은 고정 풀기만 남는다", async () => {
    server.pins = [{ messageId: messageId(2), channelId: DM, seq: 2, authorMemberId: LOUD, type: "text", state: "sent", body: "x", createdAtMs: 1, pinnedBy: ME, pinnedAtMs: 1 }];
    await open();
    await waitFor(() => dock());
    await settle(5);
    await menu(2);
    expect(by("context-pin").textContent).toBe("고정 해제하기");
  });

  it("스레드의 답글 칸도 같다", async () => {
    await open();
    fireEvent.click(await screen.findByRole("button", { name: /답글 1/ }));
    await waitFor(() => expect(by("thread-composer-locked").textContent).toBe(LOCKED));
    expect(screen.queryByTestId("thread-composer")).toBeNull();
  });

  it("잠긴 방에 새 글이 오면 다시 묻는다: 상대가 풀었다는 뜻이다. 열린 방에서는 묻지 않는다", async () => {
    await open();
    await waitFor(() => dock());
    await screen.findByText(MARK.body);
    await settle(5);
    const before = asked("/agent-dm-delivery");
    expect(before).toBe(1);
    server.door = () => delivery(true);
    arrive(3);
    await waitFor(() => expect(input()).not.toBeNull());
    expect(asked("/agent-dm-delivery")).toBe(before + 1);
    arrive(4);
    await settle(5);
    expect(asked("/agent-dm-delivery")).toBe(before + 1);
  });
});

describe("차단한 쪽", () => {
  beforeEach(() => {
    server.blocks = blockedByMe;
    server.door = () => delivery(false);
  });

  it("칸 자리에 「○○ 님을 차단했어요」와 「차단 풀기」가 서고, 옛 글은 가리지 않는다", async () => {
    await open();
    await waitFor(() => expect(by("door-mine").textContent).toBe(`${MARK.name} 님을 차단했어요차단 풀기`));
    expect(document.body.textContent).not.toContain(LOCKED);
    expect(document.body.textContent).toContain(MARK.body);
    expect(screen.queryByTestId("hidden-message")).toBeNull();
  });

  it("막힌 동안에는 에이전트를 더하는 단추가 없고, 풀면 열린 칸과 함께 돌아온다", async () => {
    await open();
    await waitFor(() => by("door-unblock"));
    expect(screen.queryByTestId("dm-agents-plus")).toBeNull();
    const menu = async () => {
      fireEvent.keyDown(by("channel-title-menu"), { key: "Enter" });
      await waitFor(() => by("channel-title-menu-content"));
      const has = screen.queryByTestId("open-add-agent") !== null;
      fireEvent.keyDown(by("channel-title-menu-content"), { key: "Escape" });
      await waitFor(() => expect(screen.queryByTestId("channel-title-menu-content")).toBeNull());
      return has;
    };
    expect(await menu()).toBe(false);
    server.door = () => delivery(true);
    server.blocks = () => ok({ blocks: [] });
    fireEvent.click(by("door-unblock"));
    await waitFor(() => expect(input()).not.toBeNull());
    await waitFor(() => by("dm-agents-plus"));
    expect(await menu()).toBe(true);
    expect(calls).toContain(`DELETE /members/me/blocks/${LOUD}`);
  });

  it("서로 차단했으면, 나만 풀었을 때 열린 칸을 거치지 않고 잠긴 칸이 선다", async () => {
    await open();
    await waitFor(() => by("door-unblock"));
    const opened = watchFor("composer-input");
    server.blocks = () => ok({ blocks: [] });
    fireEvent.click(by("door-unblock"));
    await waitFor(() => expect(dock().textContent).toBe(LOCKED));
    await settle(5);
    expect(opened()).toBe(false);
  });

  it("다른 기기에서 풀면 신호로 열린 칸이 돌아오고, 그사이 까닭 없는 잠긴 칸이 스치지 않는다", async () => {
    await open();
    await waitFor(() => by("door-unblock"));
    const flashed = watchFor("door-locked");
    server.door = () => delivery(true);
    server.blocks = () => ok({ blocks: [] });
    signal();
    await waitFor(() => expect(input()).not.toBeNull());
    expect(flashed()).toBe(false);
  });

  it("푸는 도중에 신호가 먼저 와도 잠긴 칸이 스치지 않는다. 문이 답할 때까지 단추는 바쁘다", async () => {
    const answer = createDeferred<Reply>(), door = createDeferred<Reply>();
    await open();
    await waitFor(() => by("door-unblock"));
    const flashed = watchFor("door-locked");
    server.unblock = () => answer.promise;
    server.blocks = () => ok({ blocks: [] });
    server.door = () => door.promise;
    fireEvent.click(by("door-unblock"));
    signal();
    await settle(5);
    await act(async () => answer.resolve({ status: 204, body: null }));
    await settle(5);
    expect(by("door-unblock").getAttribute("aria-busy")).toBe("true");
    await act(async () => door.resolve(delivery(true)));
    await waitFor(() => expect(input()).not.toBeNull());
    expect(flashed()).toBe(false);
  });

  it("다른 방에서 풀었으면 그 1:1을 다시 열 때 옛 답으로 잠긴 채 시작하지 않는다", async () => {
    await open();
    await waitFor(() => by("door-unblock"));
    act(() => go(`/c/${OTHER}`));
    server.blocks = () => ok({ blocks: [] });
    server.door = () => delivery(true);
    signal();
    await settle(5);
    const flashed = watchFor("door-locked");
    act(() => go(`/c/${DM}`));
    await waitFor(() => expect(input()).not.toBeNull());
    await settle(5);
    expect(flashed()).toBe(false);
  });

  it("못 풀었으면 그렇다고 말하고 그대로다", async () => {
    server.unblock = () => refuse(500, "internal");
    await open();
    await waitFor(() => by("door-unblock"));
    fireEvent.click(by("door-unblock"));
    await waitFor(() => expect(by("door-error").textContent).toBe("차단을 풀지 못했어요"));
    expect(by("door-mine")).not.toBeNull();
  });
});

describe("쓰다가 막혔을 때", () => {
  it("거절(409)을 받으면 칸이 잠기고, 쓰던 글이 「보내지 못한 글」로 남아 복사할 수 있다. 줄로는 남지 않는다", async () => {
    const written = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: written } });
    await open();
    await waitFor(() => expect(input()).not.toBeNull());
    server.door = () => delivery(false);
    type("내일 두 시에 볼까요?");
    await waitFor(() => expect(by("door-unsent").textContent).toContain("내일 두 시에 볼까요?"));
    expect(by("door-unsent").textContent).toContain("보내지 못한 글");
    expect(by("door-locked").textContent).toBe(LOCKED);
    expect(by("timeline-virtuoso").textContent).not.toContain("내일 두 시에 볼까요?");
    fireEvent.click(by("door-copy"));
    await waitFor(() => expect(written).toHaveBeenCalledWith("내일 두 시에 볼까요?"));
  });

  it("풀리면 남긴 글이 칸으로 돌아온다", async () => {
    await open();
    await waitFor(() => expect(input()).not.toBeNull());
    server.door = () => delivery(false);
    type("내일 두 시에 볼까요?");
    await waitFor(() => by("door-unsent"));
    server.door = () => delivery(true);
    leaveAndReturn();
    await waitFor(() => expect(input()?.value).toBe("내일 두 시에 볼까요?"));
  });
});

describe("언제 묻나", () => {
  it("답이 늦으면 1초 동안 자리만 지키고, 그 뒤에는 열린 칸으로 시작했다가 답이 오면 잠근다", async () => {
    const late = createDeferred<Reply>();
    server.door = () => late.promise;
    await open();
    const shell = () => document.querySelector("[data-composer-shell]")!;
    await waitFor(() => expect(input()).not.toBeNull());
    expect(shell().classList.contains("opacity-0")).toBe(true);
    await settle(DOOR_WAIT_MS);
    expect(shell().classList.contains("opacity-0")).toBe(false);
    await act(async () => late.resolve(delivery(false)));
    await waitFor(() => expect(dock().textContent).toBe(LOCKED));
  });

  it("지난번에 잠겨 있던 방은 다시 열면 답을 기다리지 않고 잠긴 채 시작한다. 열 때마다 묻는다", async () => {
    server.door = (room) => delivery(room.toLowerCase() !== DM);
    await open();
    await waitFor(() => dock());
    act(() => go(`/c/${OTHER}`));
    await waitFor(() => expect(input()).not.toBeNull());
    const before = asked(`${DM}/agent-dm-delivery`);
    server.door = () => new Promise(() => undefined);
    act(() => go(`/c/${DM}`));
    expect(dock().textContent).toBe(LOCKED);
    await waitFor(() => expect(asked(`${DM}/agent-dm-delivery`)).toBe(before + 1));
  });

  it("답에 그 칸이 없거나(옛 서버) 길이 없으면(404) 열려 있다", async () => {
    for (const answer of [delivery(), refuse(404, "not_found")]) {
      server.door = () => answer;
      await open();
      await waitFor(() => expect(input()).not.toBeNull());
      await settle(5);
      expect(screen.queryByTestId("composer-locked")).toBeNull();
      expect(document.querySelector("[data-composer-shell]")!.classList.contains("opacity-0")).toBe(false);
      cleanup();
    }
  });
});

// @vitest-environment jsdom

import { act, useState } from "react";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel, Message, RosterMember } from "@momo/core/lib/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { quickSwitcherPart } from "@/app/quickSwitcherPart";
import { QuickSwitcher } from "@/app/QuickSwitcher";
import type { RealtimeHandle } from "@/lib/realtime";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { writeStoredSend } from "@/features/chat/draftStore";
import { resetAskAgentsForTest } from "./askAgentStore";
import { QuickAskConversation } from "./LazyQuickAskConversation";

// 「찾거나 시키기」 (#8125): 시킨 말이 정확히 한 번 나가는가, 어느 ↵가 시키고 어느 ↵가 가는가, 승인은 그 카드에서만 정해지는가.
// 서버와 실시간만 가짜이고 보내기 줄 · 타임라인 · 승인 카드는 제품의 것이다.

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const COMETTO = "00000000-0000-7000-8000-000000000102";
const HELPER = "00000000-0000-7000-8000-000000000103";
const DESIGN = "00000000-0000-7000-8000-000000000201";
const DM = "00000000-0000-7000-8000-000000000202";
const APPROVAL = "00000000-0000-7000-8000-000000000301";

const world = vi.hoisted(() => ({
  members: [] as unknown[],
  history: [] as unknown[],
  opened: 0,
  /** 1:1이 이번에 생겼다. */
  created: false,
  sent: [] as string[],
  decided: [] as boolean[],
  openDm: null as null | (() => Promise<void>),
  /** 코메토를 부르는 길(#8164)을 아는 서버인가, 그리고 그 답. */
  seat: null as null | (() => Promise<unknown>),
}));

const message = (seq: number, authorMemberId: string, body: string, extra: Partial<Message> = {}): Message =>
  ({
    id: `00000000-0000-7000-8000-${String(900000 + seq).padStart(12, "0")}`, channelId: DM, seq, hlcTs: seq, hlcCount: 0,
    authorMemberId, type: "text", body, state: "sent", createdAtMs: Date.now(), ...extra,
  }) as Message;

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    openDirectMessage: async () => {
      world.opened += 1;
      await world.openDm?.();
      return { created: world.created, channel: { id: DM, workspaceId: WS, kind: "dm", muted: false, memberIds: [ME, COMETTO] } };
    },
    fetchMessages: async (_ws: string, _channel: string, query: { limit?: number; after?: number } = {}) => ({
      messages: query.after !== undefined ? [] : (world.history as Message[]).slice(-(query.limit ?? 50)),
    }),
    sendMessage: async (_ws: string, _channel: string, _key: string, body: string) => {
      world.sent.push(body);
      const sent = message(world.history.length + 1, ME, body);
      world.history.push(sent);
      return sent;
    },
    authedRequest: async (path: string, init: RequestInit = {}) => {
      if (!path.endsWith("/default-identity") || world.seat === null) throw new actual.ApiError(404, path);
      if (init.method !== "POST") throw new actual.ApiError(405, "probe");
      const body = await world.seat();
      return { status: 200, json: () => body };
    },
    fetchReadStates: async () => [],
    updateReadState: async () => ({}),
  };
});

vi.mock("@momo/core/features/timeline/approvalDecision", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/timeline/approvalDecision")>()),
  decideApproval: async (_ws: string, _id: string, approve: boolean) => {
    world.decided.push(approve);
    return { kind: "error", errorCode: "stub" };
  },
}));

const channels: Channel[] = [{ id: DESIGN, workspaceId: WS, kind: "public", name: "디자인", muted: false }];
vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/workspace/useWorkspace")>();
  return {
    ...actual,
    useChannels: () => ({ isPending: false, isSuccess: true, isError: false, data: channels, groups: { channels, dms: [] }, refetch: () => undefined }),
    useDirectory: () => ({ directory: actual.makeDirectory(world.members as RosterMember[]), isPending: false, refetch: () => undefined }),
  };
});
vi.mock("@/features/channels/useCreateChannel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/channels/useCreateChannel")>()),
  useOpenCreateChannel: () => () => undefined,
}));
vi.mock("@/features/routing/useAgentProfile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/routing/useAgentProfile")>()),
  useOpenAgentProfile: () => () => undefined,
}));
vi.mock("@/features/directory/useNewDm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/directory/useNewDm")>()),
  useOpenNewDm: () => () => undefined,
}));
vi.mock("@/features/drafts/useDraftsPanel", () => ({ useDraftsPanel: () => ({ showNav: false }) }));

function member(id: string, extra: Partial<RosterMember>): RosterMember {
  return {
    id, workspaceId: WS, kind: "agent", status: "active", displayName: id, handle: id.slice(-3),
    channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...extra,
  } as RosterMember;
}
const me = (role: RosterMember["role"]) => member(ME, { kind: "human", displayName: "한지후", handle: "jihu", role });
const cometto = (extra: Partial<RosterMember> = {}) =>
  member(COMETTO, { displayName: "코메토", handle: "cometto", defaultIdentity: true, asleep: false, paused: false, classification: "team", ...extra });

type Listener = { onMessage?: (event: unknown) => void };
const listeners = new Set<Listener>();
const realtime = new Proxy({}, {
  get: (_target, name) => (...args: unknown[]) => {
    if (name !== "subscribeChannel") return () => undefined;
    const listener = args[2] as Listener;
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
}) as RealtimeHandle;

async function arrive(row: Message) {
  world.history.push(row);
  await act(async () => {
    for (const listener of [...listeners]) {
      listener.onMessage?.({
        type: "message.new", v: 1, ts: Date.now(),
        payload: {
          id: row.id, channel_id: row.channelId, seq: row.seq, type: row.type, body: row.body, props: row.props,
          author_member_id: row.authorMemberId, hlc_ts: row.hlcTs, hlc_count: 0, created_at_ms: row.createdAtMs,
        },
      });
    }
  });
}

let ko: AppLocale;
let path = "";
function Where() {
  const location = useLocation();
  path = location.pathname + location.search;
  return null;
}
function Host() {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" data-testid="reopen" onClick={() => setOpen(true)} />
      <QuickSwitcher open={open} onOpenChange={setOpen} actionsResponse={null} />
      <Where />
    </>
  );
}
const session: SessionContextValue = {
  session: {
    accessToken: "access", refreshToken: "refresh",
    member: { id: ME, workspaceId: WS, kind: "human", displayName: "한지후", handle: "jihu" },
    realtimeWebSocketUrl: "wss://example.test/connection/websocket",
  },
  workspaceId: WS, realtime, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
};

function open(members: RosterMember[]) {
  world.members = members;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <LocaleProvider locale={ko}>
      <QueryClientProvider client={client}>
        <SessionProvider value={session}>
          <OpenMemberProfileContext.Provider value={() => undefined}>
            <MemoryRouter initialEntries={[`/c/${DESIGN}`]}><Host /></MemoryRouter>
          </OpenMemberProfileContext.Provider>
        </SessionProvider>
      </QueryClientProvider>
    </LocaleProvider>
  );
}

const input = (view: ReturnType<typeof open>) => view.getByTestId("quick-switcher-input") as HTMLInputElement;
const type = (view: ReturnType<typeof open>, value: string) => fireEvent.change(input(view), { target: { value } });
const enter = (view: ReturnType<typeof open>, init: Record<string, unknown> = {}) => fireEvent.keyDown(input(view), { key: "Enter", ...init });
const picked = () => document.querySelector<HTMLElement>('[cmdk-item][aria-selected="true"]');

beforeAll(async () => {
  await quickSwitcherPart.preload();
  ko = await koreanLocale();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView = () => undefined;
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  await QuickAskConversation.preload();
});
beforeEach(() => {
  localStorage.clear(); sessionStorage.clear(); resetAskAgentsForTest(); listeners.clear();
  Object.assign(world, { history: [], opened: 0, created: false, sent: [], decided: [], openDm: null, seat: null });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }));
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("offline in tests")));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("이름은 가고 문장은 시킨다", () => {
  it("채널 이름을 치고 ↵ → 그 채널로 가고 아무것도 보내지 않는다", async () => {
    const view = open([me("owner"), cometto()]);
    type(view, "디자인");
    await waitFor(() => expect(picked()?.textContent).toContain("디자인"));
    enter(view);
    await waitFor(() => expect(path).toBe(`/c/${DESIGN}`));
    expect(world.opened).toBe(0);
  });

  it("채널 이름으로 시작해도 문장이면 시키는 줄이 골라져 있고, ↵ 한 번에 한 번 나간다", async () => {
    const view = open([me("owner"), cometto()]);
    type(view, "디자인 채널 만들어 줘");
    await waitFor(() => expect(picked()?.dataset.testid).toBe("switcher-ask"));
    enter(view);
    await waitFor(() => expect(world.sent).toEqual(["디자인 채널 만들어 줘"]));
    expect(world.opened).toBe(1);
    expect(path).toBe(`/c/${DESIGN}`);
    expect(input(view).value).toBe("");
  });

  it("처음 여는 1:1이면 명부를 바로 다시 읽는다: 앞에 남은 수도 일하는 것도 명부가 아는 방만 듣는다", async () => {
    const reread = vi.spyOn(QueryClient.prototype, "invalidateQueries");
    const roster = () => reread.mock.calls.filter(([filter]) => filter?.queryKey?.[0] === "roster").length;
    for (const created of [false, true]) {
      world.created = created;
      world.sent = [];
      const view = open([me("owner"), cometto()]);
      type(view, "배포");
      enter(view, { metaKey: true });
      await waitFor(() => expect(world.sent).toEqual(["배포"]));
      expect(roster()).toBe(created ? 1 : 0);
      cleanup();
    }
    reread.mockRestore();
  });

  it("⌘↵는 짧은 말도 시킨다", async () => {
    const view = open([me("owner"), cometto()]);
    type(view, "배포");
    enter(view, { metaKey: true });
    await waitFor(() => expect(world.sent).toEqual(["배포"]));
  });

  it("한글을 확정하는 ↵와 누르고 있는 ↵는 보내지 않는다", async () => {
    const view = open([me("owner"), cometto()]);
    type(view, "디자인 채널 만들어 줘");
    await waitFor(() => expect(picked()?.dataset.testid).toBe("switcher-ask"));
    enter(view, { isComposing: true, keyCode: 229 });
    enter(view, { repeat: true });
    fireEvent.compositionStart(input(view));
    fireEvent.compositionEnd(input(view));
    enter(view); // WebKit: 조합이 끝난 바로 뒤의 같은 Enter
    await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
    expect(world.opened).toBe(0);
  });
});

describe("답과 확인이 그 칸 안에 선다", () => {
  async function askForChannel() {
    world.history = [message(1, ME, "옛날에 시킨 일"), message(2, COMETTO, "옛 답")];
    const view = open([me("owner"), cometto()]);
    type(view, "디자인 채널 만들어 줘");
    await waitFor(() => expect(picked()?.dataset.testid).toBe("switcher-ask"));
    enter(view);
    await waitFor(() => expect(listeners.size).toBeGreaterThan(0));
    await waitFor(() => expect(view.getAllByTestId("quick-ask-said").map((node) => node.textContent)).toEqual(["디자인 채널 만들어 줘"]));
    return view;
  }

  it("시킨 뒤의 글만 보이고, 답이 오면 기다리는 줄이 사라진다", async () => {
    const view = await askForChannel();
    expect(view.getByTestId("quick-ask-waiting")).toBeTruthy();
    await arrive(message(4, COMETTO, "이름은 무엇으로 할까요"));
    const log = view.getByTestId("quick-ask-conversation");
    expect(log.textContent).toContain("이름은 무엇으로 할까요");
    expect(log.textContent).not.toContain("옛 답");
    expect(view.queryByTestId("quick-ask-waiting")).toBeNull();
  });

  it("이 대화에 남아 있던 옛 못 보낸 글은 서지 않고, 기다리는 줄도 가리지 않는다", async () => {
    const old = (clientMsgId: string, body: string) =>
      writeStoredSend(WS, {
        row: { clientMsgId, channelId: DM, authorMemberId: ME, body, createdAtMs: Date.now() - 60_000, sinceSeq: 2, status: "failed" },
        kind: null, atMs: Date.now() - 60_000,
      });
    expect(old("old-1", "디자인 채널 만들어 줘") && old("old-2", "못 보낸 옛 글")).toBe(true);
    const view = await askForChannel();
    await waitFor(() => expect(world.sent).toEqual(["디자인 채널 만들어 줘"]));
    await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
    const log = view.getByTestId("quick-ask-conversation");
    expect(log.textContent).not.toContain("못 보낸 옛 글");
    expect(view.getAllByTestId("quick-ask-said")).toHaveLength(1);
    expect(view.getByTestId("quick-ask-waiting")).toBeTruthy();
  });

  it("이어서 친 말은 이름과 같아도 가지 않고 같은 대화로 나간다", async () => {
    const view = await askForChannel();
    await arrive(message(4, COMETTO, "이름은 무엇으로 할까요"));
    type(view, "디자인");
    enter(view);
    await waitFor(() => expect(world.sent).toEqual(["디자인 채널 만들어 줘", "디자인"]));
    expect(world.opened).toBe(1);
    expect(view.getByTestId("quick-ask-conversation")).toBeTruthy();
  });

  it("승인 카드는 그 단추로만 정해진다: 입력칸의 ↵ · y는 승인이 아니다", async () => {
    const view = await askForChannel();
    await arrive(message(4, COMETTO, "채널 만들기", {
      type: "approval_request",
      props: {
        approval_id: APPROVAL, status: "pending", title: "채널 만들기", action_type: "workspace_action", channel_id: DM, decision_mode: "inline",
        action: { id: "channel.create", rows: [{ label: "채널", value: "디자인" }], required_role: "admin" },
      },
    } as Partial<Message>));
    const approve = await view.findByTestId("approval-approve");
    fireEvent.keyDown(input(view), { key: "y" });
    enter(view);
    expect(world.decided).toEqual([]);
    // 카드 단추에 선 Enter를 팔레트가 가로채지 않는다(막으면 브라우저가 단추를 누르지 않는다).
    expect(fireEvent.keyDown(approve, { key: "Enter" })).toBe(true);
    fireEvent.click(approve);
    await waitFor(() => expect(world.decided).toEqual([true]));
    expect(world.sent).toHaveLength(1);
  });
});

describe("닫힘과 실패", () => {
  it("대화를 여는 사이 칸을 닫아도 글은 나가고, 다시 열면 처음부터다", async () => {
    let go = () => undefined as void;
    world.openDm = () => new Promise<void>((done) => { go = done; });
    const view = open([me("owner"), cometto()]);
    type(view, "디자인 채널 만들어 줘");
    await waitFor(() => expect(picked()?.dataset.testid).toBe("switcher-ask"));
    enter(view);
    await waitFor(() => expect(world.opened).toBe(1));
    fireEvent.keyDown(input(view), { key: "Escape" });
    fireEvent.click(view.getByTestId("reopen"));
    await act(async () => go());
    await waitFor(() => expect(world.sent).toEqual(["디자인 채널 만들어 줘"]));
    expect(view.queryByTestId("quick-ask-conversation")).toBeNull();
    expect(view.getAllByTestId("switcher-ask-starter").length).toBeGreaterThan(0);
  });

  it("대화를 열지 못하면 까닭을 말하고 쓴 말을 돌려놓는다", async () => {
    world.openDm = () => Promise.reject(new TypeError("network"));
    const view = open([me("owner"), cometto()]);
    type(view, "디자인 채널 만들어 줘");
    enter(view, { metaKey: true });
    await view.findByTestId("switcher-ask-error");
    expect(input(view).value).toBe("디자인 채널 만들어 줘");
    expect(world.sent).toEqual([]);
  });
});

describe("시킬 상대가 없을 때", () => {
  it("부르는 길을 아는 서버면 그 줄이 「코메토 부르기」이고, 부른 뒤 다음 걸음이 그 줄에 선다 (#8182)", async () => {
    world.seat = async () => {
      world.members = [me("owner"), cometto({ asleep: true })];
      return { outcome: "seated", agentMemberId: COMETTO, displayName: "코메토", handle: "cometto", teamKey: "missing" };
    };
    const view = open([me("owner")]);
    const row = await view.findByTestId("switcher-call-cometto");
    expect(row.textContent).toBe("코메토 부르기");
    expect(view.queryByTestId("switcher-ask-seat")).toBeNull();
    fireEvent.click(row);
    await waitFor(() => expect(view.getByTestId("switcher-call-cometto").textContent).toBe("코메토가 왔어요.AI 붙이기"));
    expect(view.queryByTestId("switcher-ask-resting")).toBeNull();
    fireEvent.click(view.getByTestId("switcher-call-cometto"));
    await waitFor(() => expect(path).toBe("/ai/team-keys"));
  });

  it("코메토가 없으면 관리자는 정하러 가고, 멤버에게는 시키기가 없다", async () => {
    const admin = open([me("admin")]);
    expect(admin.queryAllByTestId("switcher-ask-starter")).toEqual([]);
    expect(input(admin).placeholder).toBe("채널, 사람, 설정으로 이동");
    fireEvent.click(await admin.findByTestId("switcher-ask-seat"));
    await waitFor(() => expect(path).toBe("/ai"));
    cleanup();
    const plain = open([me("member")]);
    expect(plain.queryByTestId("switcher-ask-seat")).toBeNull();
    type(plain, "디자인 채널 만들어 줘");
    expect(plain.queryByTestId("switcher-ask")).toBeNull();
  });

  it("잠든 코메토에게는 보낼 수 없고, 바꿀 수 있는 사람에게만 길이 있다", () => {
    const plain = open([me("member"), cometto({ asleep: true })]);
    expect(plain.getByTestId("switcher-ask-resting").getAttribute("aria-disabled")).toBe("true");
    type(plain, "디자인 채널 만들어 줘");
    enter(plain, { metaKey: true });
    expect(world.opened).toBe(0);
    cleanup();
    const admin = open([me("owner"), cometto({ asleep: true })]);
    fireEvent.click(admin.getByTestId("switcher-ask-resting"));
    expect(path).toBe("/ai/team-keys");
  });

  it("다른 팀 에이전트를 고르면 그 이름으로 바뀌고 기억한다", () => {
    localStorage.setItem(`momo.quick-ask.agent.v1:${WS}:${ME}`, HELPER);
    const view = open([me("owner"), cometto(), member(HELPER, { displayName: "헬퍼", classification: "team" })]);
    expect(view.getByTestId("quick-ask-agent").getAttribute("aria-label")).toContain("헬퍼");
    type(view, "디자인 채널 만들어 줘");
    expect(view.getByTestId("switcher-ask").textContent).toContain("헬퍼에게 시키기");
  });
});

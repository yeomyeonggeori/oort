// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { AgentInviteOpenContext, type AgentInviteRequest } from "@/features/channels/useAddChannelMember";
import { InviteReuseBand } from "@/features/hostedAgents/InviteReuseBand";
import { hostedListQueryKey, hostedWorkspaceQuery } from "@/features/hostedAgents/hostedCredentialScope";
import { InviteNoticesLiveSync, useAnswerInviteReuse } from "@/features/hostedAgents/useInviteNotices";
import { TabTitleCount } from "@/features/notifications/TabTitleCount";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { InboxRoute } from "./InboxRoute";

// 초대한 사람에게 가는 두 알림(#8079, 시안 A): 「들어왔어요」는 인박스의 한 줄, 「두 번 쓰였어요」는 답해야 내려가는 띠.
// 서버를 `fetch` 자리에서 흉내 낸다. 요청이 0인지까지 이 시험이 센다.

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const HERMES = "00000000-0000-7000-8000-0000000003d1";
const CHANNEL = "00000000-0000-7000-8000-0000000002a1";
const note = (n: number) => `00000000-0000-7000-8000-0000000004a${n}`;
const invite = (n: number) => `00000000-0000-7000-8000-0000000006e${n}`;
const NOW = Date.now();

type Row = Record<string, unknown> & { id: string };
const row = (n: number, action: string, over: Record<string, unknown> = {}): Row => ({
  id: note(n), workspaceId: WS, agentMemberId: HERMES, actorMemberId: HERMES, action, auditLogId: note(9), summaryLine: "x",
  createdAtMs: NOW - n * 60_000, inviteId: invite(n), channelId: CHANNEL, ...over,
});

const server = {
  /** `agentInvitesEnabled`. `undefined`면 옛 서버처럼 칸이 없다. */
  enabled: true as boolean | undefined,
  role: "owner",
  notices: [] as Row[],
  /** 읽음 POST의 답. */
  readStatus: 204,
  inviteStatus: 200,
  linkStatus: 200,
  chainStatus: 200,
  expires: undefined as number | undefined,
  /** 키 목록의 답. 없으면 그 길을 모르는 옛 서버다. */
  keys: undefined as unknown,
  workspaceStatus: 200,
  lines: [] as Record<string, unknown>[],
  calls: [] as string[],
};
const noticeCalls = () => server.calls.filter((call) => call.includes("agent-owner-notifications"));
const reads = () => noticeCalls().filter((call) => call.startsWith("POST ")).map((call) => call.split("/").at(-2));

const reply = (body: unknown, status = 200) =>
  new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const member = (id: string, displayName: string, handle: string, role: string, over: Record<string, unknown> = {}) => ({
  id, workspaceId: WS, kind: "human", status: "active", role, displayName, handle, channelCount: 1, channelIds: [CHANNEL], capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...over,
});

async function answer(input: unknown, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input), "http://oort.test");
  const path = url.pathname;
  server.calls.push(`${init.method ?? "GET"} ${path}`);
  const key = { baseUrl: "https://openrouter.ai/api/v1", bearerLast4: "abcd", keyExpiresAtMs: server.expires };
  if (path === "/v1/provider/link") return reply(key, server.linkStatus);
  if (path === "/v1/provider/keys") return server.keys === undefined ? reply({}, 404) : reply(server.keys);
  if (path === "/v1/provider/link/chain") return reply({ entries: [
    { ...key, enabled: true, position: 0 }, { ...key, enabled: true, position: 1 },
  ] }, server.chainStatus);
  if (path.endsWith("/read") && path.includes("agent-owner-notifications")) {
    if (server.readStatus !== 204) return reply({ error: { code: "x", message: "x" } }, server.readStatus);
    const held = server.notices.find((one) => path.includes(one.id));
    if (held) held.readAtMs ??= NOW;
    return reply(null, 204);
  }
  if (path.endsWith("/agent-owner-notifications")) return reply({ notifications: server.notices.map((one) => ({ ...one })) });
  if (/\/agent-invites\/[^/]+$/.test(path)) {
    if (server.inviteStatus !== 200) return reply({ error: { code: "x", message: "x" } }, server.inviteStatus);
    return reply({ invite: {
      id: path.split("/").at(-1), connectionId: note(8), agentMemberId: HERMES, channelId: CHANNEL, status: "entered",
      invitedByMemberId: ME, createdAtMs: NOW, expiresAtMs: NOW, reusedAtMs: NOW,
    } });
  }
  if (path.endsWith("/messages")) return reply({ messages: server.lines });
  if (path.endsWith("/roster")) {
    return reply({ members: [member(ME, "한지후", "jihu", server.role), member(HERMES, "Hermes", "hermes", "member", { kind: "agent", paused: false })] });
  }
  if (path.endsWith("/channels")) return reply({ channels: [{ id: CHANNEL, workspaceId: WS, kind: "public", name: "general", muted: false }] });
  if (path.endsWith(`/workspaces/${WS}`)) {
    if (server.workspaceStatus !== 200) return reply({ error: { message: "x" } }, server.workspaceStatus);
    return reply({ workspace: {
      id: WS, slug: "s", name: "새벽팀", updatedAtMs: 1, roleLabels: {}, welcomeAgentMemberId: null, welcomePrompt: "", subscriptionAgentsEnabled: false,
      ...(server.enabled === undefined ? {} : { agentInvitesEnabled: server.enabled }),
    } });
  }
  return reply({});
}

vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));
vi.mock("@/features/reminders/useReminders", () => ({
  useReminders: () => ({ isLoading: false, isError: false, data: { reminders: [] }, dataUpdatedAt: 1, refetch: () => undefined }),
}));
vi.mock("./useWorkConfirmations", () => ({ useWorkConfirmations: () => ({ rows: [], arrivals: [], signals: [], notices: [], readAt: 0, isPending: false, isError: false, refetch: () => undefined }) }));
vi.mock("./workConfirmMoves", () => ({ useWorkConfirmMoves: () => ({}) }));
const markAll = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("./useMailbox", () => ({
  useMailbox: () => ({
    source: "server", serverUnreadCount: 0, hasMore: false, isFetchingMore: false, moreError: false, failure: null, fetchMore: () => undefined,
    entries: [], isLoading: false, error: false, tasksAbsent: false, ledgerAnswered: true, capped: false, updatedAtMs: 1, refetch: () => undefined,
  }),
  useMailboxReadActions: () => ({ markRead: () => undefined, markUnread: () => undefined, markAllRead: markAll }),
}));
vi.mock("./useInbox", async (original) => ({
  ...(await original<typeof import("./useInbox")>()),
  useNeedsAction: () => ({ items: [], isLoading: false, error: false, absent: false, updatedAtMs: 1, refetch: () => undefined }),
  useMentionCount: () => 0,
  useUnreadMentionChannels: () => [],
}));

let root: Root | null = null;
let host: HTMLElement;
let client: QueryClient;
let personal: { onFrame: (data: unknown) => void; onResync: () => void } | null = null;
/** 듣고 있는 채널로 온 글. */
let room: { onMessage: (event: unknown) => void } | null = null;
let where = "";
const opened: AgentInviteRequest[] = [];
let answerReuse: ReturnType<typeof useAnswerInviteReuse> | null = null;

const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 20)); });
const until = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i += 1) await settle();
  expect(check()).toBe(true);
};
const at = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const rows = () => [...host.querySelectorAll<HTMLElement>('[data-testid="mailbox-row"][data-kind="arrival"]')];
/** 나에게 필요한 일의 수. 메뉴의 배지와 같은 셈(`useNeedsMeCount`)을 탭 제목에서 읽는다: 인박스 제목 곁에는 수가 없다(#8126). */
const count = () => /^\((.+?)\)/.exec(document.title)?.[1] ?? null;
const press = (id: string) => act(async () => { at(id)!.click(); });

function Where() {
  const location = useLocation();
  where = location.pathname + location.search + location.hash;
  answerReuse = useAnswerInviteReuse();
  return null;
}

async function mount(path = "/inbox") {
  const session = {
    session: { accessToken: "a", refreshToken: "r", member: { id: ME, workspaceId: WS, kind: "human", displayName: "한지후", handle: "jihu" }, realtimeWebSocketUrl: "wss://example.test" },
    workspaceId: WS,
    realtime: {
      subscribePersonal: (_: string, on: typeof personal) => { personal = on; return () => { personal = null; }; },
      subscribeChannel: (_: string, __: string, on: typeof room) => { room = on; return () => { room = null; }; },
    },
    connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
  } as unknown as SessionContextValue;
  // 앱의 처음 값과 같다(`app/queryClient.ts`): 창으로 돌아올 때 다시 읽는 것은 그렇게 말한 읽기뿐이다.
  client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  root = createRoot(host);
  const page = createElement(MemoryRouter, { initialEntries: [path] },
    createElement(Where), createElement(InviteNoticesLiveSync), createElement(InviteReuseBand), createElement(TabTitleCount), createElement(InboxRoute));
  const tree = createElement(AgentInviteOpenContext.Provider, { value: (request) => { opened.push(request); } }, page);
  const korean = await koreanLocale();
  act(() => root!.render(createElement(LocaleProvider, { locale: korean, children: createElement(QueryClientProvider, { client }, createElement(SessionProvider, { value: session }, tree)) })));
  await settle();
}
const again = async () => {
  act(() => root?.unmount());
  client.clear();
  await mount();
};
const signal = (action = "invite_entered", type = "agent.owner_notified") => act(() => personal!.onFrame({ type, v: 1, payload: { action } }));

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  Object.assign(server, { linkStatus: 200, chainStatus: 200, expires: undefined, keys: undefined, enabled: true, role: "owner", notices: [], readStatus: 204, inviteStatus: 200, workspaceStatus: 200, lines: [], calls: [] });
  opened.length = 0;
  markAll.mockClear();
  vi.stubGlobal("fetch", vi.fn(answer));
});
afterEach(() => {
  act(() => root?.unmount());
  client.clear();
  host.remove();
  focusManager.setFocused(undefined);
  vi.unstubAllGlobals();
});

describe("인박스의 「초대를 받고 들어왔어요」 (#8079)", () => {
  it("서버의 줄 하나가 화면의 줄 하나이고 수에 1을 더하며, 새로 열어도 그대로다", async () => {
    server.notices = [row(1, "invite_entered")];
    await mount();
    await until(() => rows().length === 1 && rows()[0]!.textContent!.includes("#general"));
    expect(rows()[0]!.textContent).toContain("Hermes");
    expect(rows()[0]!.textContent).toContain("초대를 받고 들어왔어요");
    expect(rows()[0]!.dataset.unread).toBe("true");
    expect(count()).toBe("1");
    expect(at("inbox-empty")).toBeNull();
    expect(at("agent-invite-reuse-band")).toBeNull();
    await again();
    await until(() => rows().length === 1);
  });

  it("전체와 안 읽음에만 선다", async () => {
    server.notices = [row(1, "invite_entered"), row(2, "invite_entered", { readAtMs: NOW })];
    await mount("/inbox?filter=unread");
    await until(() => rows().length === 1);
    act(() => root?.unmount());
    await mount("/inbox?filter=mention");
    await until(() => count() === "1");
    expect(rows()).toHaveLength(0);
    act(() => root?.unmount());
    await mount();
    // 읽은 줄은 다른 항목처럼 점 없이 남는다.
    await until(() => rows().length === 2);
    expect(rows().map((one) => one.dataset.unread)).toEqual(["true", "false"]);
  });

  it("누르면 읽음이 되고 그 채널의 도착 줄로 간다", async () => {
    server.notices = [row(1, "invite_entered")];
    server.lines = [
      { id: note(7), channelId: CHANNEL, seq: 7, authorMemberId: HERMES, type: "text", body: "안녕하세요", state: "sent", hlcTs: 1, hlcCount: 0, createdAtMs: NOW },
      { id: note(6), channelId: CHANNEL, seq: 6, authorMemberId: ME, type: "system", body: "x", state: "sent", hlcTs: 1, hlcCount: 0, createdAtMs: NOW,
        props: { source: "server.agent_invite.v1", agent_member_id: HERMES, invited_by_member_id: ME, agent_invite_id: invite(1) } },
    ];
    await mount();
    await until(() => rows().length === 1);
    await act(async () => { rows()[0]!.click(); });
    await until(() => where === `/c/${CHANNEL}?msg=${note(6)}&seq=6`);
    expect(reads()).toEqual([note(1)]);
  });

  it("도착 줄을 못 찾아도 채널은 연다", async () => {
    server.notices = [row(1, "invite_entered")];
    await mount();
    await until(() => rows().length === 1);
    await act(async () => { rows()[0]!.click(); });
    await until(() => where === `/c/${CHANNEL}`);
  });

  it("받는 사람은 서버가 정한다: 서버가 주지 않은 사람에게는 0줄이다", async () => {
    await mount();
    await until(() => at("inbox-empty") !== null);
    expect(rows()).toHaveLength(0);
    expect(count()).toBeNull();
    expect(at("agent-invite-reuse-band")).toBeNull();
  });

  it.each([false, undefined])("초대를 꺼 둔 서버와 옛 서버(%s)에는 묻지도 세우지도 않는다", async (enabled) => {
    server.enabled = enabled;
    server.notices = [row(1, "invite_entered"), row(2, "invite_reused")];
    await mount();
    await until(() => at("inbox-empty") !== null);
    signal();
    act(() => { personal!.onResync(); personal!.onResync(); });
    act(() => { window.dispatchEvent(new Event("focus")); });
    await act(async () => { await new Promise((done) => setTimeout(done, 400)); });
    expect(noticeCalls()).toEqual([]);
    expect(rows()).toHaveLength(0);
    expect(at("agent-invite-reuse-band")).toBeNull();
  });

  it("들어오면 신호로 바로 서고, 다른 기기에서 읽은 것도 같은 신호로 물러선다", async () => {
    await mount();
    await until(() => at("inbox-empty") !== null);
    server.notices = [row(1, "invite_entered")];
    signal();
    await until(() => rows().length === 1);
    expect(count()).toBe("1");
    server.notices[0]!.readAtMs = NOW;
    signal();
    await until(() => rows()[0]!.dataset.unread === "false");
    expect(count()).toBeNull();
    const before = noticeCalls().length;
    signal("profile_changed");
    await act(async () => { await new Promise((done) => setTimeout(done, 400)); });
    expect(noticeCalls()).toHaveLength(before);
  });

  it("소켓이 늦게 처음 이어지면, 그 사이 생긴 것을 신호 없이도 읽는다", async () => {
    await mount();
    await until(() => at("inbox-empty") !== null);
    expect(noticeCalls()).toHaveLength(1);
    server.notices = [row(1, "invite_entered"), row(2, "invite_reused")];
    act(() => personal!.onResync());
    await until(() => rows().length === 1 && at("agent-invite-reuse-band") !== null);
  });

  it("도착 줄이 실시간으로 서면 누구의 화면이든 명부와 연결 목록을 바로 다시 읽는다", async () => {
    server.role = "admin";
    await mount();
    await until(() => at("inbox-empty") !== null && room !== null);
    client.setQueryData(hostedListQueryKey(WS), { connections: [], oauthAvailable: false });
    const rosterReads = () => server.calls.filter((call) => call.endsWith("/roster")).length;
    const before = rosterReads();
    const line = (type: string, props: Record<string, unknown>) =>
      act(async () => { room!.onMessage({ type, v: 1, payload: { id: note(6), channel_id: CHANNEL, seq: 6, type: "system", author_member_id: ME, props } }); });
    const arrival = { source: "server.agent_invite.v1", agent_member_id: HERMES, invited_by_member_id: ME, agent_invite_id: invite(1) };
    await line("message.new", { kind: "agent_run_cancelled" });
    await line("message.edited", arrival);
    await settle();
    expect(rosterReads()).toBe(before);
    expect(client.getQueryState(hostedListQueryKey(WS))!.isInvalidated).toBe(false);
    await line("message.new", arrival);
    await until(() => rosterReads() === before + 1);
    expect(client.getQueryState(hostedListQueryKey(WS))!.isInvalidated).toBe(true);
  });

  it("읽음을 적지 못하면 다시 안 읽음으로 선다", async () => {
    server.notices = [row(1, "invite_entered")];
    server.readStatus = 500;
    await mount();
    await until(() => rows().length === 1);
    await press("mark-all-read");
    await press("mark-all-confirm");
    await until(() => reads().length === 1);
    await until(() => at("inbox-read-error") !== null && rows()[0]!.dataset.unread === "true");
  });
});

describe("화면 위 띠 「같은 초대가 한 번 더 쓰였어요」 (#8079)", () => {
  it("모두 읽음은 들어왔어요만 읽고 띠는 남는다", async () => {
    server.notices = [row(1, "invite_entered"), row(2, "invite_reused")];
    await mount();
    await until(() => rows().length === 1 && at("agent-invite-reuse-band") !== null);
    // 띠는 인박스의 줄도 수도 아니다.
    expect(count()).toBe("1");
    await press("mark-all-read");
    await press("mark-all-confirm");
    await until(() => count() === null);
    expect(markAll).toHaveBeenCalledTimes(1);
    expect(reads()).toEqual([note(1)]);
    expect(at("agent-invite-reuse-band")).not.toBeNull();
    await again();
    await until(() => at("agent-invite-reuse-band") !== null);
    expect(at("agent-invite-reuse-band")!.textContent).toContain("같은 초대가 한 번 더 쓰였어요");
  });

  it("오래된 것부터 하나씩 서고, 답한 것이 내려가면 다음 것이 선다", async () => {
    server.notices = [row(1, "invite_reused"), row(2, "invite_reused")];
    await mount();
    await until(() => at("agent-invite-reuse-band") !== null);
    const check = () => act(async () => { at("agent-invite-reuse-band")!.querySelector("button")!.click(); });
    await check();
    await until(() => opened.length === 1);
    expect(opened[0]!.launch).toMatchObject({ mode: "open", invite: { id: invite(2) }, channel: { id: CHANNEL, name: "general" } });
    // 창을 연 것만으로는 읽은 것이 아니다.
    expect(reads()).toEqual([]);
    act(() => answerReuse!({ inviteId: invite(2) }));
    await until(() => reads().length === 1);
    expect(reads()).toEqual([note(2)]);
    await check();
    await until(() => opened.length === 2);
    expect(opened[1]!.launch).toMatchObject({ invite: { id: invite(1) } });
    act(() => answerReuse!({ agentMemberId: HERMES }));
    await until(() => at("agent-invite-reuse-band") === null);
  });

  it("답하거나 내보내면 그 에이전트의 들어왔어요도 읽은 것이 되고, 다른 에이전트의 것은 남는다", async () => {
    const other = { agentMemberId: ME, actorMemberId: ME };
    for (const about of [{ agentMemberId: HERMES }, { inviteId: invite(1) }]) {
      server.calls = [];
      server.notices = [row(1, "invite_entered"), row(2, "invite_reused", { inviteId: invite(1) }), row(3, "invite_entered", other)];
      await mount();
      await until(() => count() === "2" && at("agent-invite-reuse-band") !== null);
      act(() => answerReuse!(about));
      await until(() => at("agent-invite-reuse-band") === null && count() === "1");
      await until(() => reads().length === 2);
      expect([...reads()].sort()).toEqual([note(1), note(2)]);
      act(() => root?.unmount());
    }
  });

  it("공간 읽기가 한 번 실패해도 띠와 줄이 남는다", async () => {
    server.notices = [row(1, "invite_entered"), row(2, "invite_reused")];
    await mount();
    await until(() => rows().length === 1 && at("agent-invite-reuse-band") !== null);
    server.workspaceStatus = 500;
    const { queryKey } = hostedWorkspaceQuery(WS);
    await act(async () => { await client.invalidateQueries({ queryKey }); });
    await until(() => client.getQueryState(queryKey)!.status === "error");
    await settle();
    expect(at("agent-invite-reuse-band")).not.toBeNull();
    expect(rows()).toHaveLength(1);
    expect(reads()).toEqual([]);
  });

  it("앱을 열 때 공간을 못 읽었으면 창으로 돌아올 때 띠가 선다", async () => {
    server.notices = [row(1, "invite_reused")];
    server.workspaceStatus = 500;
    await mount();
    await until(() => client.getQueryState(hostedWorkspaceQuery(WS).queryKey)?.status === "error");
    expect(noticeCalls()).toEqual([]);
    server.workspaceStatus = 200;
    act(() => { window.dispatchEvent(new Event("visibilitychange")); });
    await until(() => at("agent-invite-reuse-band") !== null);
  });

  it("알림이 화면에 닿기 전에 답해도 읽은 것이 되고, 꺼 둔 서버에는 그때도 묻지 않는다", async () => {
    await mount();
    await until(() => at("inbox-empty") !== null);
    server.notices = [row(1, "invite_reused"), row(2, "invite_reused")];
    act(() => answerReuse!({ inviteId: invite(1) }));
    await until(() => reads().length === 1);
    expect(reads()).toEqual([note(1)]);
    // 답하지 않은 것은 그대로 띠로 선다.
    await until(() => at("agent-invite-reuse-band") !== null);
    act(() => root?.unmount());
    Object.assign(server, { enabled: false, calls: [] });
    await mount();
    await until(() => at("inbox-empty") !== null);
    act(() => answerReuse!({ agentMemberId: HERMES }));
    await settle();
    expect(noticeCalls()).toEqual([]);
  });

  it("초대를 읽지 못하면 띠가 그렇게 말하고 남는다", async () => {
    server.notices = [row(1, "invite_reused")];
    server.inviteStatus = 500;
    await mount();
    await until(() => at("agent-invite-reuse-band") !== null);
    await act(async () => { at("agent-invite-reuse-band")!.querySelector("button")!.click(); });
    await until(() => at("agent-invite-reuse-band")!.textContent!.includes("지금은 확인할 수 없어요"));
    expect(opened).toEqual([]);
  });

  it("그 사이 관리자가 아니게 된 사람에게는 답할 수 없는 띠를 세우지 않는다", async () => {
    server.notices = [row(1, "invite_reused")];
    server.role = "member";
    await mount();
    await until(() => noticeCalls().length > 0);
    await settle();
    expect(at("agent-invite-reuse-band")).toBeNull();
  });
});

describe("설치 팀 키 만료 안내", () => {
  const card = () => at("inbox-key-expiry");
  const calls = () => server.calls.filter(call => call.includes("/provider/link"));
  const resume = async () => {
    act(() => { focusManager.setFocused(false); focusManager.setFocused(true); });
    await settle();
  };

  it("운영자의 두 키를 한 장으로 세고 팀 키로 간다. 교체 뒤에는 수도 내려간다", async () => {
    server.role = "member";
    server.expires = Date.now() + 86_400_000;
    await mount();
    await until(() => !!card() && count() === "1");
    expect(card()?.textContent).toBe("팀 API 키 2개가 곧 끝나요키 바꾸기");
    expect(card()?.querySelectorAll("button")).toHaveLength(1);
    expect(at("inbox-tab-task")?.textContent).toContain("1");
    await press("inbox-tab-task");
    expect(card()).toBeTruthy();
    expect(calls()).toEqual(["GET /v1/provider/link", "GET /v1/provider/link/chain"]);
    await act(async () => { card()!.querySelector("button")!.click(); });
    expect(where).toBe("/ai/team-keys#ai-team-keys-card-title");
    server.expires = undefined;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["settings", "provider-link"] });
      await client.invalidateQueries({ queryKey: ["settings", "provider-link-chain"] });
    });
    await until(() => !card() && count() === null);
    expect(calls()).toHaveLength(4);
  });

  it.each(["linkStatus", "chainStatus"] as const)("공간 주인도 %s 403이면 보지 못하고 돌아와도 거절된 요청을 반복하지 않는다", async field => {
    server[field] = 403;
    server.expires = 1;
    await mount();
    const path = field === "linkStatus" ? "/v1/provider/link" : "/v1/provider/link/chain";
    await until(() => calls().includes("GET " + path));
    await settle();
    await resume();
    expect(calls().filter(call => call === "GET " + path)).toHaveLength(1);
    if (field === "linkStatus") expect(calls()).toHaveLength(1);
    expect(card()).toBeNull();
    expect(count()).toBeNull();
  });

  it("거절된 키는 만료보다 먼저, 같은 자리에 한 장이고 누르면 그 키의 줄로 간다 (#8099)", async () => {
    server.expires = 1;
    server.keys = {
      schema: "momo.provider.keys.v0", relayEnabled: false, models: [], attention: [{ kind: "key_rejected", keyId: "k1" }],
      keys: [{ id: "k1", linkPosition: 0, company: "openrouter", label: "OpenRouter", endpointLabel: "https://openrouter.ai/api/v1", status: "rejected", enabled: true, editable: true, inUse: true }],
    };
    await mount();
    await until(() => card()?.textContent === "OpenRouter 키가 거절됐어요키 바꾸기");
    expect(document.querySelectorAll('[data-testid="inbox-key-expiry"]')).toHaveLength(1);
    expect(count()).toBe("1");
    await act(async () => { card()!.querySelector("button")!.click(); });
    expect(where).toBe("/ai/team-keys#ai-key-k1");
  });

  it("운영자가 아니면 키 목록을 묻지도 않는다 (#8099)", async () => {
    server.linkStatus = 403;
    await mount();
    await until(() => calls().length === 1);
    await settle();
    expect(server.calls.filter((call) => call.endsWith("/provider/keys"))).toEqual([]);
    expect(card()).toBeNull();
  });

  it("옛 서버는 조용하고 앱으로 돌아오면 다시 읽는다", async () => {
    await mount();
    await until(() => calls().length === 2);
    expect(card()).toBeNull();
    server.expires = 1;
    await resume();
    await until(() => !!card());
    server.linkStatus = 403;
    await resume();
    await until(() => !card() && count() === null);
  });
});

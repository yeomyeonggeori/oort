// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { TabTitleCount } from "@/features/notifications/TabTitleCount";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { InboxRoute } from "./InboxRoute";

// 에이전트가 든 대화는 인박스에 한 줄이고, 그 줄을 열어 두고 보는 동안 온 답은 안 읽음으로 남지 않는다(#8126).
// 서버를 `fetch` 자리에서 흉내 낸다: 읽은 자리를 올리면 서버가 그 앞의 항목을 모두 읽음으로 채운다(ADR-0199 D3).

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const YUN = "00000000-0000-7000-8000-000000000102";
const COMETTO = "00000000-0000-7000-8000-000000000301";
const TALK = "00000000-0000-7000-8000-000000000401";
const WITH_YUN = "00000000-0000-7000-8000-000000000402";
const ROOM = "00000000-0000-7000-8000-000000000201";
const NOW = Date.now();
const mid = (channel: string, seq: number) => `${channel.slice(0, -4)}${channel === TALK ? "a" : "b"}${String(seq).padStart(3, "0")}`;

interface Said { channel: string; seq: number; by: string; text: string }
const server = { asides: {} as Record<string, unknown>, said: [] as Said[], readTo: new Map<string, number>(), puts: [] as Record<string, unknown>[], itemReads: 0 };
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const member = (id: string, displayName: string, kind: string, role = "member") => ({
  id, workspaceId: WS, kind, status: "active", role, displayName, handle: displayName, channelCount: 1, channelIds: [TALK, WITH_YUN], capabilities: [], createdAtMs: 0, updatedAtMs: 0,
});
const isRead = (one: Said) => one.seq <= (server.readTo.get(one.channel) ?? 0);
const readState = (channel: string) => {
  const rows = server.said.filter((one) => one.channel === channel);
  return { channel_id: channel, last_read_seq: server.readTo.get(channel) ?? 0, latest_seq: Math.max(0, ...rows.map((one) => one.seq)), unread_count: rows.filter((one) => !isRead(one)).length, mention_count: 0 };
};

async function answer(input: unknown, init: RequestInit = {}): Promise<Response> {
  const { pathname: path } = new URL(String(input), "http://oort.test");
  const channel = /\/channels\/([^/]+)\//.exec(path)?.[1];
  if (/\/inbox\/[^/]+\/read$/.test(path)) { server.itemReads += 1; return reply({ id: path.split("/").at(-2), readAt: new Date(NOW).toISOString(), unreadCount: 0 }); }
  if (path.endsWith("/inbox")) {
    const items = [...server.said].sort((a, b) => b.seq - a.seq).map((one) => ({
      id: mid(one.channel, one.seq).replace("8000", "9000"), kind: "reply_to_me", reasons: ["reply_to_me", "dm"], channel: { id: one.channel, name: null, kind: "dm" },
      message: { id: mid(one.channel, one.seq), seq: one.seq, authorMemberId: one.by, preview: one.text, deleted: false }, actorMemberId: one.by,
      createdAt: new Date(NOW - (100 - one.seq) * 60_000).toISOString(), readAt: isRead(one) ? new Date(NOW).toISOString() : null,
    }));
    return reply({ items, nextCursor: null, unreadCount: items.filter((one) => one.readAt === null).length, ...server.asides });
  }
  if (channel !== undefined && path.endsWith("/read-state") && init.method === "PUT") {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    server.puts.push({ channel, ...body });
    server.readTo.set(channel, Math.max(server.readTo.get(channel) ?? 0, Number(body.last_read_seq)));
    return reply(readState(channel));
  }
  if (path.endsWith("/read-state")) return reply({ read_states: [readState(TALK), readState(WITH_YUN)] });
  if (channel !== undefined && path.endsWith("/messages")) {
    return reply({ messages: server.said.filter((one) => one.channel === channel).map((one) => ({ id: mid(one.channel, one.seq), channelId: one.channel, seq: one.seq, authorMemberId: one.by, type: "text", body: one.text, state: "sent", hlcTs: one.seq, hlcCount: 0, createdAtMs: NOW })) });
  }
  if (path.endsWith("/roster")) return reply({ members: [member(ME, "정하윤", "human", "owner"), member(YUN, "윤서", "human"), member(COMETTO, "코메토", "agent")] });
  if (path.endsWith("/channels")) return reply({ channels: [{ id: ROOM, workspaceId: WS, kind: "public", name: "배포", muted: false }, { id: TALK, workspaceId: WS, kind: "dm", dmKey: "a", memberIds: [ME, COMETTO], muted: false }, { id: WITH_YUN, workspaceId: WS, kind: "dm", dmKey: "b", memberIds: [ME, YUN, COMETTO], muted: false }] });
  if (path.endsWith("/approvals")) return reply({ approvals: [] });
  return reply({});
}

vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));

let root: Root | null = null;
let host: HTMLElement;
let client: QueryClient;
let front = true;
const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 20)); });
const until = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i += 1) await settle();
  expect(check()).toBe(true);
};
const rows = () => [...host.querySelectorAll<HTMLElement>('[data-testid="mailbox-row"]')];
const talkRow = () => rows().find((one) => one.dataset.entryKey === `dm:${TALK}`)!;
/** 새 답이 오면 인박스의 실시간 신호가 하는 일: 목록과 읽은 자리를 다시 읽는다. */
const arrive = async (one: Said) => {
  server.said.push(one);
  await act(async () => { await Promise.all([client.invalidateQueries({ queryKey: ["inbox", WS] }), client.invalidateQueries({ queryKey: ["read-state", WS] })]); });
  await settle();
};
const look = (inFront: boolean) => act(async () => { front = inFront; window.dispatchEvent(new Event(inFront ? "focus" : "blur")); });

async function mount() {
  const session = {
    session: { accessToken: "a", refreshToken: "r", member: { id: ME, workspaceId: WS, kind: "human", displayName: "정하윤", handle: "hayoon" }, realtimeWebSocketUrl: "wss://example.test" },
    workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
  } as unknown as SessionContextValue;
  client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  root = createRoot(host);
  const korean = await koreanLocale();
  const page = createElement(MemoryRouter, { initialEntries: ["/inbox"] }, createElement(TabTitleCount), createElement(InboxRoute));
  act(() => root!.render(createElement(LocaleProvider, { locale: korean, children: createElement(QueryClientProvider, { client }, createElement(SessionProvider, { value: session }, page)) })));
  await until(() => rows().length > 0);
}

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  front = true;
  vi.spyOn(document, "hasFocus").mockImplementation(() => front);
  Object.assign(server, {
    said: [
      ...Array.from({ length: 10 }, (_, i) => ({ channel: TALK, seq: 2 + i * 2, by: COMETTO, text: `답 ${i + 1}` })),
      { channel: WITH_YUN, seq: 3, by: YUN, text: "글씨는 크게 갈까요?" },
      { channel: WITH_YUN, seq: 5, by: COMETTO, text: "두 줄이면 넉넉해요." },
    ],
    asides: {}, readTo: new Map(), puts: [], itemReads: 0,
  });
  vi.stubGlobal("fetch", vi.fn(answer));
});
afterEach(() => {
  act(() => root?.unmount());
  client.clear();
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("에이전트가 든 대화의 줄 (#8126)", () => {
  it("코메토와 열 번 주고받아도 한 줄이고, 사람이 든 대화는 그 사람의 이름과 에이전트 얼굴과 수로 선다", async () => {
    await mount();
    await until(() => rows().length === 2 && talkRow() !== undefined);
    expect(talkRow().textContent).toContain("답 10");
    expect(talkRow().textContent).not.toContain("DM · 코메토");
    const withYun = rows().find((one) => one !== talkRow())!;
    expect(withYun.dataset.entryKey).toBe(`dm:${WITH_YUN}`);
    expect(withYun.textContent).toMatch(/윤서.*코메토: 두 줄이면 넉넉해요\./s);
    expect(withYun.querySelector('[data-testid="dm-agent-tag"] [data-numeric]')?.textContent).toBe("1");
    expect(withYun.getAttribute("aria-label")).toContain("윤서, 코메토 함께");
  });

  it("열면 접힌 답이 모두 읽히고, 보고 있는 동안 온 답도 읽힌다. 창이 뒤에 있으면 남는다", async () => {
    await mount();
    await until(() => talkRow()?.dataset.unread === "true");
    await act(async () => { talkRow().click(); });
    await until(() => talkRow().dataset.unread === "false");
    expect(server.puts).toEqual([{ channel: TALK, last_read_seq: 20, read_intent: "explicit_open" }]);
    expect(server.itemReads).toBe(0);

    // 보고 있는 동안 온 답: 줄은 그 답을 말하고, 안 읽음으로 남지 않는다.
    await arrive({ channel: TALK, seq: 22, by: COMETTO, text: "보는 동안 온 답" });
    await until(() => talkRow().textContent!.includes("보는 동안 온 답") && server.puts.length === 2);
    expect(server.puts[1]).toEqual({ channel: TALK, last_read_seq: 22 });
    await until(() => talkRow().dataset.unread === "false");

    // 창이 뒤에 있으면 본 것이 아니다. 돌아오면 읽는다.
    await look(false);
    await arrive({ channel: TALK, seq: 24, by: COMETTO, text: "뒤에 있을 때 온 답" });
    await until(() => talkRow().textContent!.includes("뒤에 있을 때 온 답"));
    await settle();
    expect(server.puts).toHaveLength(2);
    expect(talkRow().dataset.unread).toBe("true");
    await look(true);
    await until(() => server.puts.length === 3 && talkRow().dataset.unread === "false");
  });

  it("「처리할 일」의 수는 거기 선 줄의 수이고, 메뉴의 알약과 같은 것을 센다. 끝난 신호와 읽은 알림은 줄이 남아도 세지 않는다", async () => {
    const signal = (signalId: string, status: string) => ({
      id: signalId, signalId, installationId: "wh", channelId: ROOM, channelName: "배포", messageId: mid(ROOM, 2), messageSeq: 2, addressLabel: "배포 알림",
      assignedHumanId: ME, status, severity: "normal", automationStage: "triage_and_work", summary: "배포가 멈췄어요", createdAt: new Date(NOW).toISOString(),
    });
    const notice = (id: string, readAt: string | null) => ({ id, kind: "rollout_required", summaryLine: "정해 주세요", createdAt: new Date(NOW).toISOString(), readAt });
    server.asides = {
      signalItems: [signal("s-open", "failed"), signal("s-done", "resolved")],
      teamMemoryNotices: [notice("n-new", null), notice("n-old", new Date(NOW).toISOString())],
    };
    await mount();
    const task = host.querySelector<HTMLElement>('[data-testid="inbox-tab-task"]')!;
    await until(() => /2/.test(task.textContent!));
    expect(task.textContent).toBe("처리할 일2");
    await act(async () => { task.click(); });
    await until(() => host.querySelector('[data-testid="inbox-signal-card-s-open"]') !== null && host.querySelector('[data-testid="inbox-team-memory-notice-n-new"]') !== null);
    // 메뉴의 알약과 같은 셈(`useNeedsMeCount`)을 탭 제목에서 읽는다.
    expect(/^\((.+?)\)/.exec(document.title)?.[1]).toBe("2");
  });
});

// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseInboxPage } from "@momo/core/features/inbox/serverInbox";
import { projectQueryKeys } from "@momo/core/features/projects/api";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { MEMBER_AVATAR_SIZE_CLASS } from "@/features/common/MemberAvatar";
import { TabTitleCount } from "@/features/notifications/TabTitleCount";
import { projectHintKey } from "@/features/projects/projectMemory";
import { browserLaunchBlocked } from "@/testing/agentSandbox";
import { InboxRoute } from "./InboxRoute";
import { TAKEN_SAYS_MS } from "./useWorkArrivals";
import { WorkConfirmationsLiveSync } from "./useWorkConfirmations";

// 「할 일이 1인데 인박스가 비어 있어요」 (#8202): 서버가 준 「내 확인 차례」가 줄과 수에 함께 서고, 답하면 함께 사라진다.

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const PROJECT = "00000000-0000-7000-8000-000000000301";
const turn = (number: number, stepId: string, title = "배너 글자 크기") => ({
  number, title, projectId: PROJECT, projectName: "랜딩", stageName: "확인", stepId, requestedAt: "2026-12-23T01:00:00.123456Z",
});

const BY = "00000000-0000-7000-8000-000000000102";
const from = { projectId: PROJECT, projectName: "랜딩", byMemberId: BY };
/** 나에게 온 업무(openapi `WorkArrivalInboxItem`). 설명이 있으면 글의 판이 없다. */
const given = (number: number, title = "책갈피 종이 고르기", description = "") =>
  ({ ...from, kind: "assigned", number, title, hasDescription: description !== "", ...(description === "" ? { textVersion: `v${number}` } : {}) });
const back = (number: number, extra: Record<string, unknown> = {}) => ({ ...from, kind: "returned", number, title: "안내문 쓰기", reason: "둘째 줄이 길어요", ...extra });
const joined = () => ({ kind: "joined", projectId: PROJECT, projectName: "새 홈페이지", byMemberId: BY });

const server = vi.hoisted(() => ({
  /** `workConfirmationsPending`. null이면 칸이 없다(기능이 꺼진 서버). */
  seats: [] as unknown[],
  status: 200,
  turns: null as unknown[] | null,
  /** `workArrivalsPending`. null이면 칸이 없다. */
  came: null as Record<string, unknown>[] | null,
  fails: false,
  reads: 0,
  posts: [] as { path: string; body: Record<string, unknown> }[],
  /** 풀릴 때까지 인박스의 답과 받기의 답을 붙들어 둔다. */
  slow: null as Promise<void> | null,
  sending: null as Promise<void> | null,
  /** 단계 줄. null이면 읽기가 실패한다. 없으면 지금 확인 앞에 쪽지가 있다. */
  steps: undefined as unknown[] | null | undefined,
  /** 풀릴 때까지 단계 줄의 답을 붙들어 둔다. */
  reading: null as Promise<void> | null,
}));

vi.mock("@momo/core/lib/api", async (original) => {
  const real = await original<typeof import("@momo/core/lib/api")>();
  return {
    ...real,
    fetchInbox: async () => {
      server.reads += 1;
      await server.slow;
      if (server.fails) throw new real.ApiError(500, "x");
      return parseInboxPage({ items: [], hostedSeatRequestsPending: server.seats, nextCursor: null, unreadCount: 0, todoCount: server.seats.length, ...(server.turns ? { workConfirmationsPending: server.turns } : {}), ...(server.came ? { workArrivalsPending: server.came } : {}) });
    },
    authedResponse: async (path: string, init: {body: string}) => {
      const body = JSON.parse(init.body);
      server.posts.push({ path, body });
      await server.sending;
      if (!server.status) throw new TypeError("offline");
      server.seats = [];
      return { status: server.status, jsonOrNull: () => ({seatRequestId: SEAT_ID, status: body.approve ? "approved" : "declined"}) };
    },
    authedRequest: async (path: string, init?: { method?: string; body?: string }) => {
      if (init?.method !== "POST") {
        await server.reading;
        if (server.steps === null) throw new real.ApiError(500, "x");
        const number = Number(/work-items\/(\d+)\/steps/.exec(path)![1]);
        const open = (server.turns as { number: number; stepId: string }[] | null)?.find((t) => t.number === number);
        const steps = server.steps ?? [
          { id: open?.stepId ?? "gone", seq: 2, stageId: "s2", stageName: "확인", actor: "person", outcome: "open", agentReport: false, note: {} },
          { id: "old", seq: 1, stageId: "s1", stageName: "만들기", actor: "agent", outcome: "handed_on", agentReport: true, note: { done: "세 크기를 넣어 봤어요", caution: "아이폰 작은 화면은 못 봤어요" } },
        ];
        return { json: () => ({ steps, needs: [], stageChoices: [], nextBefore: null }) };
      }
      const body = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
      server.posts.push({ path, body });
      // 받기 (`work_item_steps_pg.rs`): 본 글의 판이 지금 것과 다르면 409이고 아무것도 받지 않는다. 되돌아온 업무는 받아도 줄이 남는다.
      const taking = /work-items\/(\d+)\/assignee\/accept$/.exec(path);
      if (taking) {
        await server.sending;
        const row = server.came!.find((c) => c.number === Number(taking[1]));
        if (row === undefined) throw new real.ApiError(404, "x");
        if (row.textVersion !== body.textVersion) throw new real.ApiError(409, "x", "work_item_text_changed");
        server.came = row.kind === "returned" ? server.came!.map((c) => (c === row ? { ...c, hasDescription: undefined, textVersion: undefined } : c)) : server.came!.filter((c) => c !== row);
        return { json: () => ({}) };
      }
      server.turns = (server.turns ?? []).filter((t) => (t as { stepId: string }).stepId !== body.stepId);
      return { json: () => ({}) };
    },
  };
});
vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));
vi.mock("@/features/reminders/useReminders", () => ({
  useReminders: () => ({ isLoading: false, isError: false, data: { reminders: [] }, dataUpdatedAt: 1, refetch: () => undefined }),
}));
vi.mock("./useMailbox", () => ({
  useMailbox: () => ({
    source: "server", serverUnreadCount: 0, hasMore: false, isFetchingMore: false, moreError: false, failure: null, fetchMore: () => undefined,
    entries: [], isLoading: false, error: false, tasksAbsent: false, ledgerAnswered: true, capped: false, updatedAtMs: 1, refetch: () => undefined,
  }),
  useMailboxReadActions: () => ({ markRead: () => undefined, markUnread: () => undefined, markAllRead: () => undefined }),
}));
vi.mock("./useInbox", () => ({
  useNeedsAction: () => ({ items: [], isLoading: false, error: false, absent: false, updatedAtMs: 1, refetch: () => undefined }),
  useFeedContext: () => ({ directory: { members: [], byId: new Map() }, labelFor: (id: string) => id, actorFor: () => ({ name: "x", isAgent: false }), isLoading: false }),
  useMentionCount: () => 0,
  useUnreadMentionChannels: () => [],
  useMarkRead: () => () => undefined,
  useInvalidateApprovals: () => () => undefined,
}));

let root: Root | null = null;
let host: HTMLElement;
let client: QueryClient;
let frame: ((data: unknown) => void) | null = null;

const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 20)); });
const until = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i += 1) await settle();
  expect(check()).toBe(true);
};
const at = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const rows = () => [...host.querySelectorAll<HTMLElement>("[data-testid='inbox-work-confirm'] [data-work-item]")];
/** 줄마다 얼굴의 자리와, 그 자리에 실제로 선 얼굴의 수. */
const slots = () => rows().map((row) => row.querySelectorAll(":scope > .member-faces").length);
const faces = () => rows().map((row) => row.querySelectorAll(":scope > .member-faces > [data-testid='member-avatar']").length);
/** 줄에 선 단추의 말. 줄 전체를 덮은 링크에는 글이 없다. */
const names = (row: HTMLElement) => [...row.querySelectorAll("a, button")].map((b) => b.textContent).filter(Boolean);
/** 손가락과 마우스의 누름. 막 선 단추는 받지 않는다. 키보드의 누름(`click()`)은 막지 않는다. */
const press = (el: HTMLElement) => act(() => {
  el.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  el.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
});
const signal = (number: number) => act(() => frame!({ type: "work_item.changed", v: 1, payload: { project_id: PROJECT, work_item_number: number } }));
const button = (row: HTMLElement, name: string) => [...row.querySelectorAll("button")].find((b) => b.textContent === name)!;
/** 나에게 필요한 일의 수. 메뉴의 배지와 같은 셈(`useNeedsMeCount`)을 탭 제목에서 읽는다: 인박스 제목 곁에는 수가 없다(#8126). */
const count = () => /^\((.+?)\)/.exec(document.title)?.[1] ?? null;

const later = (ms: number) => act(async () => { await new Promise((done) => setTimeout(done, ms)); });
/** 붙들어 둔 답. 부르면 풀린다. */
const held = () => {
  let free = () => {};
  const wait = new Promise<void>((done) => { free = done; });
  return [wait, () => act(async () => { free(); })] as const;
};
const LONG = "겨울 꾸러미에 넣을 안내문을 다시 쓰고, 배송 날짜와 교환 방법을 앞으로 옮기고, 받는 사람이 헷갈리지 않게 그림 넣을 자리를 비워 두기";
/**
 * jsdom에는 배치가 없다. 줄을 위에서부터 쌓아 단추의 자리를 준다. 줄의 높이는 실제 화면을 닮는다: 줄이지 않은 제목은 30자마다 한 줄이고, 확인할 차례는
 * 답하면 근거와 단추가 빠져 반으로 낮아진다.
 */
function stack() {
  const tall = (row: HTMLElement) => {
    const name = row.querySelector("b")!;
    return 50 + 21 * (name.classList.contains("truncate") ? 1 : Math.ceil(name.textContent!.length / 30)) + (row.querySelector(".work-ask-why, .work-return") ? 76 : 0);
  };
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const all = rows();
    const at = all.findIndex((row) => row.contains(this));
    const top = (host.querySelector("[data-testid='inbox-decision-note']") ? 49 : 0) + all.slice(0, Math.max(0, at)).reduce((sum, row) => sum + tall(row), 0);
    return { top, bottom: top + 28, left: 0, right: 1000, x: 0, y: top, width: 1000, height: 28 } as DOMRect;
  });
}

/** jsdom에는 배치가 없다. 이 상자가 화면에서 서 있는 높이를 준다. */
const stands = (el: HTMLElement, height: number) => { el.getBoundingClientRect = () => ({ height }) as DOMRect; };

let switchViewer: (workspaceId?: string) => void;
async function mount(path = "/inbox") {
  const session = {
    session: { accessToken: "a", refreshToken: "r", member: { id: ME, workspaceId: WS, kind: "human", displayName: "한지후", handle: "jihu" }, realtimeWebSocketUrl: "wss://example.test" },
    workspaceId: WS,
    realtime: { subscribePersonal: (_: string, on: { onFrame: (data: unknown) => void }) => { frame = on.onFrame; return () => { frame = null; }; } },
    connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
  } as unknown as SessionContextValue;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  root = createRoot(host);
  const page = createElement(MemoryRouter, { initialEntries: [path] }, createElement(WorkConfirmationsLiveSync), createElement(TabTitleCount), createElement(InboxRoute));
  const korean = await koreanLocale();
  switchViewer = (workspaceId = WS) => {
    const other = { ...session, workspaceId, session: { ...session.session, member: { ...session.session.member, workspaceId, id: BY } } };
    act(() => root!.render(createElement(LocaleProvider, { locale: korean, children: createElement(QueryClientProvider, { client }, createElement(SessionProvider, { value: other }, page)) })));
  };
  act(() => root!.render(createElement(LocaleProvider, { locale: korean, children: createElement(QueryClientProvider, { client }, createElement(SessionProvider, { value: session }, page)) })));
  await settle();
}

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  Object.assign(server, { seats: [], status: 200, turns: null, came: null, fails: false, reads: 0, posts: [], steps: undefined, reading: null, slow: null, sending: null });
});
afterEach(() => {
  vi.restoreAllMocks();
  act(() => root?.unmount());
  client.clear();
  host.remove();
});

describe("인박스의 「처리할 일」 (#8202)", () => {
  it("확인할 차례인 업무가 줄과 수에 함께 서고, 비어 있다고 말하지 않는다", async () => {
    server.turns = [turn(12, "s-1")];
    await mount();
    await until(() => rows().length === 1);
    expect(at("inbox-empty")).toBeNull();
    expect(count()).toBe("1");
    expect(rows()[0]!.textContent).toContain("배너 글자 크기");
    expect(rows()[0]!.textContent).toContain("랜딩");
    expect(rows()[0]!.querySelector("a")!.getAttribute("href")).toBe("/work?item=12");
  });

  it("쪽지 없이 사람이 옮겨 온 확인에도 얼굴이 선다. 읽는 동안에는 자리만 비고 승인한 뒤에도 남아, 제목이 옆으로 움직이지 않는다 (#8126)", async () => {
    const mine = { id: "s-1", seq: 2, stageId: "s2", stageName: "확인", actor: "person", outcome: "open", agentReport: false, note: {} };
    const before = { id: "old", seq: 1, stageId: "s1", stageName: "만들기", actor: "agent", outcome: "moved", agentReport: false, endedByMemberId: BY, note: {} };
    server.turns = [turn(12, "s-1")];
    server.came = [given(20)];
    server.steps = [mine, before];
    const [reading, read] = held();
    server.reading = reading;
    await mount();
    await until(() => rows().length === 2);
    await settle();
    expect([slots(), faces()]).toEqual([[1, 1], [0, 1]]);
    // 빈 자리의 크기는 거기 설 얼굴과 같다.
    expect(rows()[0]!.querySelector(":scope > .member-faces > span")!.className).toBe(MEMBER_AVATAR_SIZE_CLASS.pair);
    await read();
    await until(() => faces()[0] === 1);
    expect(slots()).toEqual([1, 1]);
    // 서버는 답한 확인을 닫고 다음 단계를 연다. 인박스의 답이 늦으면 답한 줄이 그동안 서 있다.
    const [slow, free] = held();
    server.slow = slow;
    server.steps = [{ ...mine, id: "s-2", seq: 3, stageId: "s3", stageName: "올리기", actor: "agent" }, { ...mine, outcome: "handed_on", endedByMemberId: ME }, before];
    act(() => button(rows()[0]!, "승인").click());
    await until(() => client.getQueryData<{ steps: unknown[] }>(projectQueryKeys.steps(WS, 12, PROJECT))?.steps.length === 3);
    await settle();
    expect(rows()[0]!.textContent).toContain("승인했어요");
    expect([slots(), faces()]).toEqual([[1, 1], [1, 1]]);
    await free();
  });

  it("다 읽었는데 누가 넘겼는지 모르거나 읽지 못했으면 얼굴의 자리도 없다 (#8126)", async () => {
    server.turns = [turn(12, "s-1")];
    server.steps = [{ id: "s-1", seq: 1, stageId: "s2", stageName: "확인", actor: "person", outcome: "open", agentReport: false, note: {} }];
    await mount();
    await until(() => rows().length === 1 && slots()[0] === 0);
    act(() => root?.unmount());
    server.steps = null;
    await mount();
    await until(() => rows()[0]?.textContent?.includes("일부를 불러오지 못했어요") === true);
    expect(slots()).toEqual([0]);
  });

  it("근거가 줄에 서고, 읽지 못했으면 업무의 첫 화면처럼 그렇다고 말한다", async () => {
    server.turns = [turn(12, "s-1")];
    await mount();
    await until(() => rows()[0]?.textContent?.includes("아이폰 작은 화면은 못 봤어요") === true);
    expect(rows()[0]!.textContent).toContain("세 크기를 넣어 봤어요");
    expect(rows()[0]!.textContent).not.toContain("일부를 불러오지 못했어요");
    act(() => root?.unmount());
    server.steps = null;
    await mount();
    await until(() => rows()[0]?.textContent?.includes("일부를 불러오지 못했어요") === true);
  });

  it("같은 업무의 다음 확인에 앞 확인의 쪽지를 근거로 대지 않고 다시 읽는다", async () => {
    server.turns = [turn(12, "s-1")];
    await mount();
    await until(() => rows()[0]?.textContent?.includes("아이폰 작은 화면은 못 봤어요") === true);
    server.turns = [turn(12, "s-9")];
    server.steps = [
      { id: "s-9", seq: 4, stageId: "s2", stageName: "확인", actor: "person", outcome: "open", agentReport: false, note: {} },
      { id: "s-8", seq: 3, stageId: "s1", stageName: "만들기", actor: "agent", outcome: "handed_on", agentReport: true, note: { done: "작은 화면도 고쳤어요" } },
    ];
    act(() => frame!({ type: "work_item.changed", v: 1, payload: { project_id: PROJECT, work_item_number: 12 } }));
    await until(() => rows()[0]?.textContent?.includes("작은 화면도 고쳤어요") === true);
    expect(rows()[0]!.textContent).not.toContain("못 봤어요");
  });

  it("승인하면 본 단계로 한 번 보내고, 줄과 수가 함께 사라지며 한 문장이 남는다", async () => {
    server.turns = [turn(12, "s-1"), turn(13, "s-2", "받기 단추")];
    await mount();
    await until(() => rows().length === 2);
    const yes = button(rows()[0]!, "승인");
    yes.focus();
    act(() => yes.click());
    await until(() => rows().length === 1);
    expect(server.posts).toEqual([{ path: expect.stringContaining("/work-items/12/confirm"), body: { stepId: "s-1", decision: "pass" } }]);
    expect(count()).toBe("1");
    expect(at("inbox-decision-note")!.textContent).toContain("승인했어요");
    // 초점은 다음 줄에 앉고, 그 줄의 「승인」에는 앉지 않는다.
    expect(document.activeElement?.getAttribute("data-work-open")).toBe("13");
  });

  it("수정 요청은 이 자리에서 까닭을 써서 보낸다", async () => {
    server.turns = [turn(12, "s-1")];
    await mount();
    await until(() => rows().length === 1);
    act(() => button(rows()[0]!, "수정 요청").click());
    const reason = at("work-return-reason") as HTMLInputElement;
    // 「수정 요청」 곁의 「취소」는 보조 단추의 테두리를 두른다(#8126).
    expect(button(reason.closest("form")!, "취소").classList.contains("control-edge")).toBe(true);
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(reason, "글자를 조금 더 크게요");
      reason.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => button(rows()[0]!, "수정 요청").click());
    await until(() => rows().length === 0);
    expect(server.posts[0]!.body).toEqual({ stepId: "s-1", decision: "return", reason: "글자를 조금 더 크게요" });
    expect(at("inbox-empty")).not.toBeNull();
    expect(at("inbox-decision-note")!.textContent).toContain("수정을 요청했어요");
    expect(count()).toBeNull();
  });

  it("기능이 꺼진 서버에서는 예전 그대로 비어 있고, 되풀이해 묻지 않는다", async () => {
    await mount();
    await until(() => at("inbox-empty") !== null);
    expect(at("inbox-work-confirm")).toBeNull();
    expect(count()).toBeNull();
    act(() => { window.dispatchEvent(new Event("focus")); });
    await settle();
    expect(server.reads).toBe(1);
  });

  it("읽지 못했으면 비어 있다고 하지 않는다", async () => {
    server.fails = true;
    await mount();
    await until(() => at("inbox-error") !== null);
    expect(at("inbox-empty")).toBeNull();
  });

  it("승인이 섞이지 않는 탭에는 서지 않지만 수는 그대로다", async () => {
    server.turns = [turn(12, "s-1")];
    await mount("/inbox?filter=dm");
    await until(() => count() === "1");
    expect(rows()).toHaveLength(0);
  });

  it("다른 화면에서 바뀌면 개인 채널의 신호로 다시 읽는다", async () => {
    await mount();
    await until(() => at("inbox-empty") !== null);
    server.turns = [turn(12, "s-1")];
    act(() => frame!({ type: "work_item.changed", v: 1, payload: { project_id: PROJECT, work_item_number: 12 } }));
    await until(() => rows().length === 1);
    expect(client.getQueryData(projectQueryKeys.confirmations(WS))).toMatchObject({ confirmations: [{ number: 12 }] });
  });
});

describe("인박스의 「나에게 온 업무」 (#8202, ADR-0236 증보 #work-arrivals)", () => {
  it("확인할 차례 아래 같은 카드에 서고, 접힌 줄까지 센 수가 탭과 탭 제목에서 같다. 모르는 종류는 그리지도 세지도 않는다", async () => {
    server.turns = [turn(12, "s-1")];
    server.came = [back(9), given(10), given(11, "여는 시간 고치기", "겨울에는 한 시간 늦게 열어요"), joined(), { ...given(77), kind: "handed_over" }];
    await mount();
    await until(() => rows().length === 4);
    expect(rows().map((r) => r.getAttribute("data-work-item"))).toEqual(["12", "9", "10", "11"]);
    expect(at("inbox-empty")).toBeNull();
    expect([count(), at("inbox-tab-task")!.textContent]).toEqual(["5", "처리할 일5"]);
    // 맡음의 단추는 하나다. 설명이 있으면 열어 읽는다.
    expect(rows().slice(1).map(names)).toEqual([["열어 보기"], ["받기"], ["읽고 받기"]]);
    expect(rows()[3]!.textContent).toContain("아직 받지 않은 업무예요");
    // 셋에서 접는다. 펴면 초점은 새로 보인 줄로 간다.
    at("arrivals-more")!.focus();
    act(() => at("arrivals-more")!.click());
    expect(rows()).toHaveLength(5);
    expect(at("arrivals-more")).toBeNull();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("새 홈페이지, 프로젝트에 들어왔어요");
    expect(rows()[4]!.textContent).toBe("새 홈페이지프로젝트에 들어왔어요열어 보기");
    expect(rows()[4]!.querySelector("a")!.getAttribute("href")).toBe(`/work?project=${PROJECT}`);
  });

  it("「처리할 일」에서는 접지 않고, 처리할 일이 섞이지 않는 탭에는 서지 않지만 수는 그대로다", async () => {
    server.came = [back(9), given(10), given(11), joined()];
    await mount("/inbox?filter=task");
    await until(() => rows().length === 4);
    expect(at("arrivals-more")).toBeNull();
    act(() => root?.unmount());
    await mount("/inbox?filter=dm");
    await until(() => count() === "4");
    expect(rows()).toHaveLength(0);
  });

  it("되돌아옴은 까닭이 줄에 바로 보이고 펴는 단추가 없다. 가려진 까닭은 없고, 열어 봐도 서버에 아무것도 보내지 않는다", async () => {
    server.came = [back(9), back(8, { reason: undefined })];
    await mount();
    await until(() => rows().length === 2);
    expect(rows()[0]!.textContent).toContain("수정 요청이 왔어요둘째 줄이 길어요");
    expect(rows()[1]!.textContent).toBe("안내문 쓰기수정 요청이 왔어요랜딩열어 보기");
    expect(rows().map(names)).toEqual([["열어 보기"], ["열어 보기"]]);
    const look = [...rows()[0]!.querySelectorAll("a")].find((a) => a.textContent === "열어 보기")!;
    expect(look.getAttribute("href")).toBe("/work?item=9");
    act(() => look.click());
    await settle();
    expect(server.posts).toEqual([]);
    expect(rows()).toHaveLength(2);
  });

  it("글이 0이고 온 업무 하나면 줄 하나다. 서 있는 동안 비어 있다고 하지 않는다", async () => {
    server.came = [joined()];
    await mount();
    await until(() => rows().length === 1);
    expect(at("inbox-empty")).toBeNull();
    expect(count()).toBe("1");
  });

  it("업무 신호 하나에 요청 하나다. 새 업무가 와도 앞 줄은 그 자리이고 새 줄은 아래에 붙는다. 다시 열면 서버의 차례대로다", async () => {
    server.came = [given(10)];
    await mount();
    await until(() => rows().length === 1);
    const button = rows()[0]!.querySelector("button");
    const before = server.reads;
    server.came = [given(20), given(10), joined()];
    signal(20);
    await until(() => rows().length === 3);
    await act(async () => { await new Promise((done) => setTimeout(done, 300)); });
    expect(server.reads).toBe(before + 1);
    expect(rows().map((r) => r.getAttribute("data-work-item"))).toEqual(["10", "20", ""]);
    expect(rows()[0]!.querySelector("button")).toBe(button);
    act(() => root?.unmount());
    await mount();
    await until(() => rows().length === 3);
    expect(rows().map((r) => r.getAttribute("data-work-item"))).toEqual(["20", "10", ""]);
  });

  it("업무 화면이 닫힌 동안 바뀐 업무는 낡았다고 적어 두어, 온 줄을 눌러 열면 새로 읽는다", async () => {
    await mount();
    const kept = [projectQueryKeys.work(WS, PROJECT), projectQueryKeys.done(WS, PROJECT), projectQueryKeys.steps(WS, 10, PROJECT)];
    for (const key of kept) client.setQueryData(key, []);
    signal(10);
    expect(kept.map((key) => client.getQueryState(key)!.isInvalidated)).toEqual([true, true, true]);
  });

  it("받으면 본 글의 판을 한 번 보내고 「받았어요」를 말한 뒤 걷힌다. 그동안 다음 줄은 올라오지 않는다", async () => {
    server.came = [given(10), given(20)];
    await mount();
    await until(() => rows().length === 2);
    const take = button(rows()[0]!, "받기");
    take.focus();
    act(() => { take.click(); take.click(); });
    await until(() => rows()[0]!.textContent!.includes("받았어요"));
    expect(server.posts).toEqual([{ path: expect.stringContaining("/work-items/10/assignee/accept"), body: { textVersion: "v10" } }]);
    // 수는 서버의 답을 따라 바로 준다. 초점은 받은 줄에 남는다.
    await until(() => count() === "1");
    expect(rows().map((r) => r.getAttribute("data-work-item"))).toEqual(["10", "20"]);
    expect(names(rows()[0]!)).toEqual([]);
    expect(document.activeElement?.getAttribute("data-work-open")).toBe("10");
    // 말을 다 한 줄은 접히며 빠진다(#8126). 접힘은 줄이 서 있던 높이에서 시작하고, 접히는 동안 초점은 그 줄에 남고, 빠지면 다음 줄로 간다.
    expect(rows()[0]!.classList.contains("fold-away")).toBe(false);
    stands(rows()[0]!, 74);
    await until(() => rows()[0]!.classList.contains("fold-away"));
    expect(rows().map((r) => r.style.getPropertyValue("--fold-from"))).toEqual(["74px", ""]);
    expect(rows().map((r) => r.classList.contains("fold-away"))).toEqual([true, false]);
    expect(at("inbox-work-confirm")!.classList.contains("fold-away")).toBe(false);
    expect(document.activeElement?.getAttribute("data-work-open")).toBe("10");
    await until(() => rows().length === 1);
    expect(document.activeElement?.getAttribute("data-work-open")).toBe("20");
  });

  it("마지막 줄이 접힐 때는 이름표와 카드도 함께 접힌다 (#8126)", async () => {
    server.came = [given(10)];
    await mount();
    await until(() => rows().length === 1);
    stands(rows()[0]!, 74);
    stands(at("inbox-work-confirm")!, 121);
    act(() => button(rows()[0]!, "받기").click());
    await until(() => at("inbox-work-confirm")?.classList.contains("fold-away") === true);
    expect(rows()[0]!.classList.contains("fold-away")).toBe(true);
    expect([at("inbox-work-confirm")!, rows()[0]!].map((el) => el.style.getPropertyValue("--fold-from"))).toEqual(["121px", "74px"]);
    await until(() => at("inbox-work-confirm") === null && at("inbox-empty") !== null);
  });

  it("줄이 빠져 다음 줄이 올라오면, 먼저 누르던 손은 다음 줄까지 받지 않는다", async () => {
    stack();
    server.came = [given(10), given(20)];
    await mount();
    await until(() => rows().length === 2);
    server.came = [given(20)];
    signal(10);
    await until(() => rows().length === 1);
    press(button(rows()[0]!, "받기"));
    await settle();
    expect(server.posts).toEqual([]);
    // 위에 확인할 차례가 새로 서서 밀려 내려온 때도 같다.
    await act(async () => { await new Promise((done) => setTimeout(done, 1050)); });
    server.turns = [turn(12, "s-1")];
    signal(12);
    await until(() => rows().length === 2);
    press(button(rows()[1]!, "받기"));
    await settle();
    expect(server.posts).toEqual([]);
    await act(async () => { await new Promise((done) => setTimeout(done, 1050)); });
    press(button(rows()[1]!, "받기"));
    await until(() => server.posts.length === 1);
  });

  it("윗줄의 제목이 짧아져 낮아진 바로 뒤의 누름은 받지 않는다", async () => {
    stack();
    server.came = [given(10, LONG), given(20), given(30)];
    await mount();
    await until(() => rows().length === 3);
    await later(1050);
    server.came = [{ ...given(10, "짧은 제목"), textVersion: "v10-2" }, given(20), given(30)];
    signal(10);
    await until(() => rows()[0]!.textContent!.includes("짧은 제목"));
    press(button(rows()[1]!, "받기"));
    await settle();
    expect(server.posts).toEqual([]);
    await later(1050);
    press(button(rows()[1]!, "받기"));
    await until(() => server.posts.length === 1);
    expect(server.posts[0]!.path).toContain("/work-items/20/");
  });

  it("위의 확인을 승인해 그 줄이 낮아진 바로 뒤의 누름은 받지 않는다", async () => {
    stack();
    server.turns = [turn(12, "s-1"), turn(13, "s-2")];
    server.came = [given(10), given(20)];
    await mount();
    await until(() => rows().length === 4);
    await later(1050);
    const [slow, free] = held();
    server.slow = slow;
    press(button(rows()[0]!, "승인"));
    await until(() => rows()[0]!.textContent!.includes("승인했어요"));
    press(button(rows()[2]!, "받기"));
    press(button(rows()[1]!, "승인"));
    await settle();
    expect(server.posts.map((p) => p.path)).toEqual([expect.stringContaining("/work-items/12/confirm")]);
    await free();
  });

  it("첫 확인에 수정 요청을 보낸 바로 뒤의 누름은 아랫줄을 승인하지 않는다", async () => {
    stack();
    server.turns = [turn(12, "s-1"), turn(13, "s-2"), turn(14, "s-3")];
    await mount();
    await until(() => rows().length === 3);
    act(() => button(rows()[0]!, "수정 요청").click());
    const reason = at("work-return-reason") as HTMLInputElement;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(reason, "날짜를 다시 봐 주세요");
      reason.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await later(1050);
    const [slow, free] = held();
    server.slow = slow;
    press(button(rows()[0]!, "수정 요청"));
    await until(() => rows()[0]!.textContent!.includes("수정을 요청했어요"));
    press(button(rows()[1]!, "승인"));
    await settle();
    expect(server.posts.map((p) => p.body.decision)).toEqual(["return"]);
    await later(1050);
    press(button(rows()[1]!, "승인"));
    await until(() => server.posts.length === 2);
    expect(server.posts[1]!.path).toContain("/work-items/13/");
    await free();
  });

  it("긴 제목은 받기 전에도 받은 뒤에도 줄이지 않는다. 줄의 높이가 그대로라 이어서 다음 업무를 받는다", async () => {
    stack();
    server.came = [given(10, LONG), given(20), given(30, LONG, "설명이 있어요")];
    await mount();
    await until(() => rows().length === 3);
    const cut = (row: HTMLElement) => row.querySelector("b")!.classList.contains("truncate");
    expect(rows().map(cut)).toEqual([false, false, true]);
    await later(1050);
    const [slow, free] = held();
    server.slow = slow;
    press(button(rows()[0]!, "받기"));
    await until(() => rows()[0]!.textContent!.includes("받았어요"));
    expect(cut(rows()[0]!)).toBe(false);
    press(button(rows()[1]!, "받기"));
    await until(() => server.posts.length === 2);
    expect(server.posts[1]!.path).toContain("/work-items/20/");
    await free();
  });

  it("목록을 굴려 옮겨진 단추는 움직인 것이 아니다", async () => {
    let scrolled = 0;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(() => ({ top: 300 - scrolled, width: 1000 }) as DOMRect);
    server.came = [given(10)];
    await mount();
    await until(() => rows().length === 1);
    await later(1050);
    scrolled = 200;
    act(() => { host.dispatchEvent(new Event("scroll")); });
    server.came = [given(10), given(20)];
    signal(20);
    await until(() => rows().length === 2);
    press(button(rows()[0]!, "받기"));
    await until(() => server.posts.length === 1);
  });

  it("답을 기다리는 동안에는 글이 바뀌어 와도 단추가 그대로고, 거절된 뒤에 바뀐다", async () => {
    server.came = [given(10)];
    await mount();
    await until(() => rows().length === 1);
    const [sending, free] = held();
    server.sending = sending;
    act(() => button(rows()[0]!, "받기").click());
    server.came = [{ ...given(10), title: "바뀐 제목", textVersion: "v10-2" }];
    signal(10);
    await until(() => rows()[0]!.textContent!.includes("바뀐 제목"));
    expect(names(rows()[0]!)).toEqual(["받기"]);
    await free();
    await until(() => names(rows()[0]!).includes("읽고 받기"));
    expect(server.posts).toHaveLength(1);
  });

  it("다시 읽는 답이 늦어도 받은 줄에 「받기」가 다시 서지 않는다. 수와 받아 둔 목록은 바로 맞고, 답이 오면 걷힌다", async () => {
    server.came = [given(10), back(11, { hasDescription: false, textVersion: "v11" }), given(20)];
    await mount();
    await until(() => rows().length === 3);
    const [slow, free] = held();
    server.slow = slow;
    // 앞의 읽기가 아직 오지 않은 때에 받는다: 그동안 고쳐 둔 목록은 화면에 오지 않는다.
    act(() => { void client.invalidateQueries({ queryKey: projectQueryKeys.confirmations(WS) }); });
    await settle();
    act(() => { button(rows()[0]!, "받기").click(); button(rows()[1]!, "받기").click(); });
    await until(() => rows()[0]!.textContent!.includes("받았어요") && rows()[1]!.textContent!.includes("받았어요"));
    expect(client.getQueryData(projectQueryKeys.confirmations(WS))).toMatchObject({ arrivals: [{ number: 11, hasDescription: null, textVersion: null }, { number: 20 }] });
    await later(TAKEN_SAYS_MS + 200);
    expect(rows().map(names)).toEqual([[], ["열어 보기"], ["받기"]]);
    expect(rows()[0]!.textContent).toContain("받았어요");
    server.slow = null;
    await free();
    await until(() => rows().length === 2);
    expect(rows()[0]!.textContent).toContain("수정 요청이 왔어요");
    expect(count()).toBe("2");
  });

  it("받은 답을 들으면 다시 읽는 답을 기다리지 않고 수가 준다", async () => {
    server.came = [given(10), given(20)];
    await mount();
    await until(() => rows().length === 2);
    const [slow, free] = held();
    server.slow = slow;
    act(() => button(rows()[0]!, "받기").click());
    await until(() => count() === "1");
    await free();
  });

  it("줄의 이름만 들어도 무슨 일인지 알고, 이어서 둘을 받으면 알림이 저마다 말한다", async () => {
    server.turns = [turn(12, "s-1")];
    server.came = [back(9), given(10, "초대장 쓰기"), given(20)];
    await mount("/inbox?filter=task");
    await until(() => rows().length === 4);
    expect(rows().map((r) => r.querySelector("[data-work-open]")!.getAttribute("aria-label"))).toEqual([
      "배너 글자 크기, 랜딩, 확인할 차례예요", "안내문 쓰기, 랜딩, 수정 요청이 왔어요, 둘째 줄이 길어요", "초대장 쓰기, 랜딩, 아직 받지 않은 업무예요", "책갈피 종이 고르기, 랜딩, 아직 받지 않은 업무예요",
    ]);
    const says = () => at("inbox-work-confirm")!.querySelector("[role='status']")!.textContent;
    // 아래를 먼저 받고 위를 받는다: 말하는 것은 줄의 차례가 아니라 받은 차례다.
    act(() => button(rows()[3]!, "받기").click());
    await until(() => says() === "책갈피 종이 고르기 받았어요");
    act(() => button(rows()[2]!, "받기").click());
    await until(() => rows()[2]!.textContent!.includes("받았어요"));
    expect(says()).toBe("초대장 쓰기 받았어요");
  });

  it("비었을 때 「전체」와 「처리할 일」은 제목 한 줄만 말한다", async () => {
    for (const [path, says] of [["/inbox", "인박스가 비어 있어요. 조용한 게 정상이에요."], ["/inbox?filter=task", "지금 처리할 일이 없어요. 조용한 게 정상이에요."]]) {
      await mount(path);
      await until(() => at("inbox-empty") !== null);
      expect(at("inbox-empty")!.textContent).toBe(says);
      // 한 줄뿐이면 칸의 가운데에, 92 내려와 옅은 글로 선다(#8126).
      expect([...at("inbox-empty")!.classList]).toEqual(expect.arrayContaining(["items-center", "text-center", "pt-empty-line"]));
      expect(at("inbox-empty")!.classList.contains("items-start")).toBe(false);
      expect(at("inbox-empty")!.querySelector("p")!.className).toBe("text-label text-ink-muted");
      act(() => root?.unmount());
    }
    // 설명이 붙은 빈 상태는 왼쪽에서 읽는다.
    await mount("/inbox?filter=mention");
    await until(() => at("inbox-empty") !== null);
    expect(at("inbox-empty")!.querySelectorAll("p").length).toBe(2);
    expect(at("inbox-empty")!.classList.contains("text-center")).toBe(false);
    expect(at("inbox-empty")!.querySelector("p")!.className).toContain("font-medium");
  });

  it.each([
    ["맡음", () => given(10)],
    ["되돌아옴", () => back(10, { hasDescription: false, textVersion: "v10" })],
  ])("%s: 줄이 선 뒤 남이 고친 제목이 신호로 먼저 와도 그 줄에서 받아지지 않는다", async (_name, row) => {
    server.came = [row()];
    await mount();
    await until(() => rows().length === 1 && names(rows()[0]!).includes("받기"));
    server.came = [{ ...row(), title: "바뀐 제목", textVersion: "v10-2" }];
    signal(10);
    await until(() => rows()[0]!.textContent!.includes("바뀐 제목"));
    expect(names(rows()[0]!)).toContain("읽고 받기");
    expect(names(rows()[0]!)).not.toContain("받기");
    // 자리가 바뀌어 단추가 새로 서도 처음 본 글은 그대로 쥐고 있다.
    server.turns = [turn(12, "s-1")];
    signal(12);
    await until(() => rows().length === 2);
    expect(names(rows()[1]!)).toContain("읽고 받기");
    expect(names(rows()[1]!)).not.toContain("받기");
  });

  it("처음에 받을 것이 없던 되돌아옴에 판이 뒤늦게 와도 그 줄에서 받지 않는다", async () => {
    server.came = [back(10)];
    await mount();
    await until(() => rows().length === 1);
    server.came = [back(10, { title: "바뀐 제목", hasDescription: false, textVersion: "v2" })];
    signal(10);
    await until(() => rows()[0]!.textContent!.includes("바뀐 제목"));
    expect(names(rows()[0]!)).toEqual(["열어 보기", "읽고 받기"]);
  });

  it("그 사이 글이 바뀌었으면 받지 않았다고 말하고 열어 읽게 한다. 셈에 없는 업무면 줄이 걷힌다", async () => {
    server.came = [given(10), given(20)];
    await mount();
    await until(() => rows().length === 2);
    server.came = [{ ...given(10), title: "바뀐 제목", textVersion: "v10-2" }];
    act(() => button(rows()[1]!, "받기").click());
    await until(() => rows().length === 1);
    act(() => { client.clear(); root?.unmount(); });
    server.came = [given(10)];
    await mount();
    await until(() => rows().length === 1);
    server.came = [{ ...given(10), title: "바뀐 제목", textVersion: "v10-2" }];
    act(() => button(rows()[0]!, "받기").click());
    await until(() => names(rows()[0]!).includes("읽고 받기"));
    expect(rows()[0]!.querySelector("[role='alert']")!.textContent).toBe("그 사이 글이 바뀌었어요. 다시 읽고 받아 주세요.");
    expect(rows()[0]!.textContent).not.toContain("받았어요");
    expect(count()).toBe("1");
  });

  it("되돌아온 줄에서 받으면 그 단추만 빠지고, 까닭과 자리와 초점은 그대로다", async () => {
    server.came = [back(10, { hasDescription: false, textVersion: "v10" }), given(20)];
    await mount();
    await until(() => rows().length === 2);
    expect(names(rows()[0]!)).toEqual(["열어 보기", "받기"]);
    const take = button(rows()[0]!, "받기");
    take.focus();
    act(() => take.click());
    await until(() => rows()[0]!.textContent!.includes("받았어요"));
    expect(document.activeElement?.getAttribute("data-work-open")).toBe("10");
    await act(async () => { await new Promise((done) => setTimeout(done, TAKEN_SAYS_MS + 50)); });
    expect(rows().map((r) => r.getAttribute("data-work-item"))).toEqual(["10", "20"]);
    expect(rows()[0]!.textContent).toContain("수정 요청이 왔어요둘째 줄이 길어요");
    expect(names(rows()[0]!)).toEqual(["열어 보기"]);
    // 줄의 높이가 그대로여야 다음 줄이 누르려던 손 아래로 올라오지 않는다.
    expect(rows()[0]!.querySelector(".work-decide")!.hasAttribute("data-low")).toBe(true);
    expect(count()).toBe("2");
  });

  it("화면이 줄곧 보인 채 창 초점만 돌아와도 한 번 묻는다. 줄이 0이어도, 기능이 없는 서버라고 적힌 기기에서도. 15초 안이면 묻지 않는다", async () => {
    window.localStorage.setItem(projectHintKey(WS), "0");
    const real = Date.now;
    let ahead = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => real() + ahead);
    try {
      await mount();
      await until(() => at("inbox-empty") !== null);
      expect(server.reads).toBe(1);
      const back = () => act(() => { window.dispatchEvent(new Event("focus")); document.dispatchEvent(new Event("visibilitychange", { bubbles: true })); });
      ahead = 14_000;
      back();
      await settle();
      expect(server.reads).toBe(1);
      server.came = [joined()];
      ahead = 16_000;
      act(() => { window.dispatchEvent(new Event("focus")); });
      await until(() => rows().length === 1);
      expect(server.reads).toBe(2);
      ahead = 40_000;
      back();
      await settle();
      expect(server.reads).toBe(3);
    } finally {
      clock.mockRestore();
      window.localStorage.clear();
    }
  });
});

const SEAT_ID = "00000000-0000-4000-8000-000000000501";
const seat = {
  kind: "hosted_seat_request", seatRequestId: SEAT_ID, requestedAt: "2026-12-16T03:00:00.123456Z",
  requester: { memberId: "00000000-0000-4000-8000-000000000502", displayName: "요청자", handle: "member" },
  agent: { memberId: "00000000-0000-4000-8000-000000000503", displayName: "도우미", handle: "helper",
    classification: "personal", executionPlace: "external_connection", verifiedBrandBadge: null },
  channel: { id: "00000000-0000-4000-8000-000000000504", name: "출시", kind: "private", hasGuests: true, isConfidential: true },
  effectiveScopes: ["agent:inbox:read", "agent:port:connect", "messages:read", "messages:write"],
  effectiveReadTier: "mention_thread", effectiveReadGrantId: null, effectiveReadApprovedAtMs: null,
  canWriteMessages: true, canReportRuns: false, canReceiveInbox: true, canClaimJobs: false,
  canProposeWorkspaceActions: false, callableAudience: "owner_only",
};

describe("seat decisions in the inbox", () => {
  async function openSeat() {
    server.seats = [seat];
    await mount("/inbox?filter=task");
    await until(() => !!at("mailbox-row"));
    act(() => at("mailbox-row")!.click());
    await until(() => !!at("seat-approve"));
  }
  it("locks both directions on a double click until the verified response, then refreshes the count", async () => {
    const [wait, finish] = held();
    server.sending = wait;
    await openSeat();
    expect(count()).toBe("1");
    expect(at("seat-decision")!.querySelectorAll("dt")).toHaveLength(3);
    for (const word of ["요청자 님이 도우미를 이 채널에 추가하려고 해요", "도우미 @helper", "처음에는 요청자 님만", "게스트", "기밀", "스레드"]) {
      expect(at("seat-decision")!.textContent).toContain(word);
    }
    act(() => { at("seat-approve")!.click(); at("seat-reject")!.click(); });
    await settle();
    expect(server.posts).toEqual([{path: `/v1/workspaces/${WS}/hosted-seat-requests/${SEAT_ID}/decision`, body: {approve: true}}]);
    for (const id of ["seat-approve", "seat-reject"]) expect(at(id)?.getAttribute("aria-disabled")).toBe("true");
    expect(at("inbox-decision-note")).toBeNull();
    await finish();
    await until(() => !at("mailbox-row") && count() === null);
    expect(at("inbox-decision-note")?.textContent).toContain("승인됨");
    expect(at("seat-decision")).toBeNull();
  });
  it.each([[409, "연결이나"], [403, "권한"], [404, "거둔"], [0, "응답을"]] as const)("rereads on %s", async (status, why) => {
    server.status = status;
    await openSeat();
    const reads = server.reads;
    act(() => at("seat-reject")!.click());
    await until(() => !!at("inbox-decision-note") && server.reads > reads);
    expect(at("inbox-decision-note")!.textContent).toContain(why);
    expect(at("inbox-decision-note")!.textContent).not.toContain("거부됨");
  });
  it("shows only the requested eligible row and can decline without verified permissions", async () => {
    server.seats = [{...seat, callableAudience: "future"}];
    await mount(`/inbox?filter=task&seat=${SEAT_ID}`);
    await until(() => !!at("seat-approve"));
    expect(host.textContent).toContain("권한을 확인할 수 없어요");
    act(() => at("seat-approve")!.click());
    expect(server.posts).toHaveLength(0);
    act(() => at("seat-reject")!.click());
    await until(() => !at("mailbox-row"));
    expect(server.posts.map(post => post.body)).toEqual([{approve: false}]);
  });
  it("does not offer a decision to the requester", async () => {
    server.seats = [{...seat, requester: {...seat.requester, memberId: ME}}];
    await mount(`/inbox?filter=task&seat=${SEAT_ID}`);
    await until(() => !!at("inbox-empty"));
    expect(at("mailbox-row")).toBeNull();
    expect(at("seat-approve")).toBeNull();
    expect(count()).toBeNull();
  });
  it.each([WS, PROJECT])("keeps late decisions out of the next account in %s", async (workspaceId) => {
    const [wait, finish] = held();
    server.sending = wait;
    await openSeat();
    act(() => at("seat-reject")!.click());
    await until(() => server.posts.length === 1);
    server.seats = [];
    switchViewer(workspaceId);
    expect(at("seat-decision")).toBeNull();
    await finish();
    await settle();
    expect(at("mailbox-row")).toBeNull();
    expect(at("inbox-decision-note")).toBeNull();
  });
});

// Exercise the actual selected inbox row, then measure that markup with the shipped CSS.
describe.skipIf(browserLaunchBlocked() !== null)("seat request layout", () => {
  it.each([1280, 402].flatMap(width => [false, true].map(dark => ({ width, dark }))))("$width dark=$dark", async ({ width, dark }) => {
    const { onEngine } = await import("@/testkit/markup.browser");
    const { ENGINES } = await import("@/design/appearance/compileTokensTestKit");
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(width < 600px)" && width < 600, addEventListener() {}, removeEventListener() {},
    }));
    try {
      server.seats = [seat];
      await mount("/inbox?filter=task");
      await until(() => !!at("mailbox-row"));
      act(() => at("mailbox-row")!.click());
      await until(() => !!at("seat-decision"));
      expect(ENGINES.length).toBeGreaterThan(0);
      for (const engine of ENGINES) {
        await onEngine(engine, `<main class="flex h-screen">${host.innerHTML}</main>`, async page => {
          await page.setViewportSize({width, height: 900});
          const decision = page.getByTestId("seat-decision");
          expect(await decision.locator("dt").count()).toBe(3);
          // 이름표는 한 줄에 선다.
          for (const height of await decision.locator("dt").evaluateAll(nodes => nodes.map(node => { const range = document.createRange(); range.selectNodeContents(node); return range.getClientRects().length; }))) expect(height).toBe(1);
          expect(await decision.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
          const buttons = await decision.locator("button").evaluateAll(nodes => nodes.map(node => {
            const {left, right, top, bottom, height} = node.getBoundingClientRect();
            return {left, right, top, bottom, height};
          }));
          expect(buttons).toHaveLength(2);
          for (const rect of buttons) {
            expect(rect.left).toBeGreaterThanOrEqual(0);
            expect(rect.right).toBeLessThanOrEqual(width);
            expect(rect.bottom).toBeLessThanOrEqual(900);
            expect(rect.height).toBeGreaterThanOrEqual(width === 402 ? 44 : 32);
          }
          expect(buttons[0]!.right).toBeLessThanOrEqual(buttons[1]!.left);
        }, {dark});
      }
    } finally {
      vi.unstubAllGlobals();
    }
  }, 60_000);
});

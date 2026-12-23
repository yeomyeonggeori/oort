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
import { InboxRoute } from "./InboxRoute";
import { WorkConfirmationsLiveSync } from "./useWorkConfirmations";

// 「할 일이 1인데 인박스가 비어 있어요」 (#8202): 서버가 준 「내 확인 차례」가 줄과 수에 함께 서고, 답하면 함께 사라진다.

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const PROJECT = "00000000-0000-7000-8000-000000000301";
const turn = (number: number, stepId: string, title = "배너 글자 크기") => ({
  number, title, projectId: PROJECT, projectName: "랜딩", stageName: "확인", stepId, requestedAt: "2026-12-23T01:00:00.123456Z",
});

const server = vi.hoisted(() => ({
  /** `workConfirmationsPending`. null이면 칸이 없다(기능이 꺼진 서버). */
  turns: null as unknown[] | null,
  fails: false,
  reads: 0,
  posts: [] as { path: string; body: Record<string, unknown> }[],
  /** 단계 줄. null이면 읽기가 실패한다. 없으면 지금 확인 앞에 쪽지가 있다. */
  steps: undefined as unknown[] | null | undefined,
}));

vi.mock("@momo/core/lib/api", async (original) => {
  const real = await original<typeof import("@momo/core/lib/api")>();
  return {
    ...real,
    fetchInbox: async () => {
      server.reads += 1;
      if (server.fails) throw new real.ApiError(500, "x");
      return parseInboxPage({ items: [], nextCursor: null, unreadCount: 0, todoCount: server.turns?.length ?? 0, ...(server.turns ? { workConfirmationsPending: server.turns } : {}) });
    },
    authedRequest: async (path: string, init?: { method?: string; body?: string }) => {
      if (init?.method !== "POST") {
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
const button = (row: HTMLElement, name: string) => [...row.querySelectorAll("button")].find((b) => b.textContent === name)!;
const count = () => at("inbox-needs-me-count")?.textContent ?? null;

async function mount(path = "/inbox") {
  const session = {
    session: { accessToken: "a", refreshToken: "r", member: { id: ME, workspaceId: WS, kind: "human", displayName: "한지후", handle: "jihu" }, realtimeWebSocketUrl: "wss://example.test" },
    workspaceId: WS,
    realtime: { subscribePersonal: (_: string, on: { onFrame: (data: unknown) => void }) => { frame = on.onFrame; return () => { frame = null; }; } },
    connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
  } as unknown as SessionContextValue;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  root = createRoot(host);
  const page = createElement(MemoryRouter, { initialEntries: [path] }, createElement(WorkConfirmationsLiveSync), createElement(InboxRoute));
  const korean = await koreanLocale();
  act(() => root!.render(createElement(LocaleProvider, { locale: korean, children: createElement(QueryClientProvider, { client }, createElement(SessionProvider, { value: session }, page)) })));
  await settle();
}

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  Object.assign(server, { turns: null, fails: false, reads: 0, posts: [], steps: undefined });
});
afterEach(() => {
  act(() => root?.unmount());
  client.clear();
  host.remove();
});

describe("인박스의 「결정 대기」 (#8202)", () => {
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
    expect(client.getQueryData(projectQueryKeys.confirmations(WS))).toHaveLength(1);
  });
});

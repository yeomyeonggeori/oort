// @vitest-environment jsdom

import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageNewEvent } from "@momo/core/lib/realtimeEvents";
import { DesktopNotifications } from "@/features/notifications/DesktopNotifications";
import { osNotifier } from "@/features/notifications/osNotifier";
import { reloadDesktopNotificationKindsForTest } from "@/features/notifications/preference";
import { ReminderDueWatcher } from "@/features/reminders/ReminderDueWatcher";
import { REMINDER_WATERMARK_STORAGE_KEY } from "@/features/reminders/watermark";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import type { HiddenReports } from "./hiddenContext";
import { ASKER, blocking, BOT, CH, hiding, installDom, LOUD, MARK, ME, messageId, PEER, quietClient, roster, session, within, WS } from "./hiddenTestKit";

// 배너는 되돌릴 수 없다: 한 번 뜬 이름과 글은 알림 센터에 남는다. 그래서 신고한 글의 목록을 모르는 동안에는 띄우지 않고 기다렸다가, 목록이 온
// 다음에 고른다 (ADR-0241 D5).

const shown = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => true));
vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  isDesktop: () => true,
  showNotification: (...args: unknown[]) => shown(...args),
  notificationClickSupported: () => Promise.resolve(false),
  onNotificationClick: () => Promise.resolve(() => undefined),
}));

let ko: AppLocale;
let answers: Record<string, unknown>;
let arrive: ((event: MessageNewEvent) => void) | null = null;
beforeAll(async () => {
  installDom();
  ko = await koreanLocale();
});
beforeEach(() => {
  shown.mockClear();
  localStorage.clear();
  reloadDesktopNotificationKindsForTest(localStorage);
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  answers = { "/roster": { members: roster }, "/channels": { channels: [{ id: CH, workspaceId: WS, kind: "public", name: "제품", muted: false }] } };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const { pathname } = new URL(String(input), "http://oort.test");
    const path = Object.keys(answers).find((end) => pathname.endsWith(end));
    return new Response(JSON.stringify(path === undefined ? {} : answers[path]), { status: path === undefined ? 404 : 200, headers: { "Content-Type": "application/json" } });
  }));
});
afterEach(() => {
  cleanup();
  reloadDesktopNotificationKindsForTest(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const said = () => shown.mock.calls.map((call) => call.slice(0, 2).join(" · "));
const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });

describe("새 글의 배너", () => {
  const mention = (seq: number, author: string, body: string): MessageNewEvent => ({
    type: "message.new", v: 1, ts: Date.now(), seq,
    payload: { id: messageId(seq).toUpperCase(), channel_id: CH, seq, type: "text", body, author_member_id: author, hlc_ts: Date.now(), hlc_count: 0, props: { mention_member_ids: [ME] } },
  } as MessageNewEvent);
  const sessionValue = {
    ...session,
    realtime: { subscribeChannel: (_ws: string, _ch: string, on: { onMessage: typeof arrive }) => { arrive = on.onMessage; return () => { arrive = null; }; } } as never,
  };
  async function open(value: HiddenReports) {
    const client = quietClient();
    const tree = (next: HiddenReports) => within(<DesktopNotifications />, { locale: ko, value: next, client, sessionValue });
    const view = render(tree(value));
    await waitFor(() => expect(arrive).not.toBeNull());
    await settle();
    return (next: HiddenReports) => { view.rerender(tree(next)); };
  }
  const come = (...events: MessageNewEvent[]) => act(async () => { for (const event of events) arrive?.(event); osNotifier().flush(); });

  it("신고한 글의 배너는 뜨지 않는다. 다른 글은 뜬다", async () => {
    await open(hiding([messageId(2)]));
    await come(mention(2, LOUD, MARK.body));
    expect(said()).toEqual([]);
    await come(mention(3, PEER, "보통 글"));
    expect(said()).toEqual([expect.stringContaining("보통 글")]);
  });

  it("목록을 모르는 동안 온 것은 기다렸다가 목록이 온 다음에 고른다. 두 번 띄우지 않는다", async () => {
    const know = await open(hiding([], { book: null }));
    await come(mention(2, LOUD, MARK.body), mention(3, PEER, "보통 글"));
    expect(said()).toEqual([]);
    know(hiding([messageId(2)]));
    await act(async () => osNotifier().flush());
    expect(said()).toEqual([expect.stringContaining("보통 글")]);
    expect(said().join()).not.toMatch(new RegExp(`${MARK.body}|${MARK.name}`));
    know(hiding([messageId(2), messageId(9)]));
    await act(async () => osNotifier().flush());
    expect(said()).toHaveLength(1);
  });

  it("차단한 사람의 글은 이름도 본문도 배너로 뜨지 않는다. 다른 사람의 글은 뜬다", async () => {
    await open(blocking([LOUD]));
    await come(mention(2, LOUD, MARK.body), mention(3, PEER, "보통 글"));
    expect(said()).toEqual([expect.stringContaining("보통 글")]);
    expect(said().join()).not.toMatch(new RegExp(`${MARK.body}|${MARK.name}`));
  });

  it("「○○ 님 요청」 글은 누가 부탁했는지 답이 온 다음에 고른다. 차단한 사람의 요청이면 뜨지 않는다", async () => {
    const asked: string[] = [];
    const know = await open(blocking([ASKER], { askRequester: (id) => void asked.push(id) }));
    const byRequest = (seq: number) => {
      const event = mention(seq, BOT, `${MARK.body} ${seq}`);
      return { ...event, payload: { ...event.payload, refs: [{ id: messageId(900 + seq), role: "origin", kind: "message", ordinal: 0 }] } } as MessageNewEvent;
    };
    await come(byRequest(4), byRequest(5));
    expect(said()).toEqual([]);
    expect(new Set(asked.map((id) => id.toLowerCase()))).toEqual(new Set([messageId(4), messageId(5)]));
    know(blocking([ASKER], { requesters: new Map([[messageId(4), ASKER], [messageId(5), PEER]]) }));
    await act(async () => osNotifier().flush());
    expect(said()).toEqual([expect.stringContaining(`${MARK.body} 5`)]);
  });

  it("오래 못 읽었으면 가장 최근 스무 개만 이어서 띄운다", async () => {
    const know = await open(hiding([], { book: null }));
    await come(...Array.from({ length: 27 }, (_, n) => mention(n + 1, PEER, `글 ${n + 1}`)));
    know(hiding([]));
    await act(async () => osNotifier().flush());
    // 한 묶음으로 뜨고, 제목에 몇 건인지 있다.
    expect(shown.mock.calls.map(([title]) => title)).toEqual([expect.stringMatching(/ 20건$/)]);
  });
});

describe("다시 알림의 배너", () => {
  const due = { id: messageId(500), workspaceId: WS, memberId: ME, channelId: CH, messageId: messageId(2), dueAtMs: 0, createdAtMs: 1, messagePreview: MARK.body, messageSeq: 2 };
  const watermark = () => localStorage.getItem(REMINDER_WATERMARK_STORAGE_KEY);

  it.each([
    ["신고하지 않은 글이면 그 글이 선다", [], MARK.body],
    ["신고한 글이면 「가린 글」만 선다", [messageId(2)], "가린 글"],
  ])("%s. 목록을 모르는 동안에는 기다린다", async (_name, reported, body) => {
    const now = Date.now();
    localStorage.setItem(REMINDER_WATERMARK_STORAGE_KEY, JSON.stringify({ [WS]: now - 30_000 }));
    const before = watermark();
    answers["/reminders"] = { reminders: [{ ...due, dueAtMs: now - 10_000 }] };
    const client = quietClient();
    const view = render(within(<ReminderDueWatcher />, { locale: ko, value: hiding([], { book: null }), client }));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    await settle();
    // 때도 적지 않는다: 적으면 목록이 온 다음에 이 알림을 이미 지난 것으로 친다.
    expect([said(), watermark()]).toEqual([[], before]);
    view.rerender(within(<ReminderDueWatcher />, { locale: ko, value: hiding(reported), client }));
    await settle();
    expect(shown.mock.calls.map((call) => call[1])).toEqual([body]);
  });
});

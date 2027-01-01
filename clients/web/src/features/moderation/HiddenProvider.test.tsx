// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { slotScopedName } from "@momo/core/lib/accountSet";
import { createDeferred } from "@momo/core/testkit";
import type { SessionContextValue } from "@/app/session";
import { Timeline } from "@/features/timeline/Timeline";
import type { AppLocale } from "@/i18n/localeStore";
import { getCurrentSlot } from "@/lib/session";
import { koreanLocale } from "@/testing/koLocale";
import { useHidden } from "./hiddenContext";
import { FIRST_ANSWER_MS, HiddenProvider } from "./HiddenProvider";
import { forgetHidden } from "./hiddenStore";
import { ASKER, BOT, directory, hiding, installDom, leaks, loud, LOUD, MARK, ME, messageId, PEER, quietClient, roster, say, session, within, WS } from "./hiddenTestKit";

// 신고 목록이 글보다 먼저다 (ADR-0241 D5의 「목록이 글보다 먼저예요」 · 「새로 깐 기기」 · 옛 서버). 서버와 가상 목록만 가짜다. 화면이 바뀔 때마다
// 표식을 세므로, 한 번이라도 비쳤으면 잡힌다.

vi.mock("react-virtuoso", async () => ({ Virtuoso: (await import("./hiddenTestKit")).FlatVirtuoso }));

const BAD = 2;
const mine = (...seqs: number[]) => ({ reports: seqs.map((seq) => ({ target: { kind: "message", id: messageId(seq) }, reportedAtMs: 1, state: "received" })) });
const KEY = () => slotScopedName("momo.web.hidden.v1", getCurrentSlot());
const OWNER = `${WS}:${ME}`;
const BLOCK_KEY = () => slotScopedName("momo.web.blocked.v1", getCurrentSlot());
/** 두 목록이 다 기기에 있다: 차단한 사람은 없다. */
const store = (...ids: string[]) => {
  localStorage.setItem(KEY(), JSON.stringify(ids));
  localStorage.setItem(BLOCK_KEY(), JSON.stringify(ids.slice(0, 1)));
};

type Reply = { status: number; body: unknown };
let ko: AppLocale;
let reply: () => Promise<Reply> | Reply;
let reads: number;
/** 차단 목록의 답. 보통은 차단이 없는 옛 서버다. */
let blocks: () => Promise<Reply> | Reply;
let blockReads: number;
let requests: Record<string, unknown>;
let resolves: string[];
let seen: Set<string>;
let watch: MutationObserver;
let personal: { onFrame(frame: unknown): void; onResync(): void } | null;
let hidden!: ReturnType<typeof useHidden>;

beforeAll(async () => {
  installDom();
  ko = await koreanLocale();
});
beforeEach(() => {
  localStorage.clear();
  reads = 0;
  blockReads = 0;
  requests = {};
  resolves = [];
  blocks = () => ({ status: 404, body: { error: { code: "not_found", message: "x" } } });
  personal = null;
  reply = () => ({ status: 200, body: mine(BAD) });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input), "http://oort.test");
    if (pathname.endsWith("/roster")) return new Response(JSON.stringify({ members: roster }));
    if (pathname.endsWith("/members/me/blocks")) {
      blockReads += 1;
      const { status, body } = await blocks();
      return new Response(JSON.stringify(body), { status });
    }
    if (pathname.endsWith("/message-refs/resolve")) {
      resolves.push(...(JSON.parse(String(init!.body)) as { messageIds: string[] }).messageIds);
      return new Response(JSON.stringify({ refs: requests }));
    }
    if (!pathname.endsWith("/moderation/reports/mine")) return new Response("{}", { status: 404 });
    reads += 1;
    const { status, body } = await reply();
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }));
  // 그리기 전에 붙인다: 첫 그림에 비친 것도 센다.
  seen = new Set();
  watch = new MutationObserver(() => leaks().forEach((mark) => seen.add(mark)));
  watch.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
});
afterEach(() => {
  watch.disconnect();
  cleanup();
  vi.unstubAllGlobals();
});

const sessionValue: SessionContextValue = {
  ...session,
  realtime: { subscribePersonal: (_id: string, on: NonNullable<typeof personal>) => { personal = on; return () => { personal = null; }; } } as never,
};
function Probe() {
  hidden = useHidden();
  return null;
}
const app = (over: Partial<SessionContextValue> = {}) =>
  within(
    <HiddenProvider>
      <Probe />
      <Timeline messages={[say(1, PEER, "보통 글"), loud(BAD)]} directory={directory} channelKind="public" status="ready" reachedStart actions={{ myMemberId: ME } as never} />
    </HiddenProvider>,
    { locale: ko, value: hiding([]), client: quietClient(), sessionValue: { ...sessionValue, ...over } }
  );
const settle = (ms = 5) => act(async () => { await new Promise((done) => setTimeout(done, ms)); });
const rows = () => screen.queryAllByTestId("timeline-message").length;

describe("새로 깐 기기의 첫 화면", () => {
  it("답이 올 때까지 글을 그리지 않고, 온 다음에도 신고한 글은 한 번도 비치지 않는다", async () => {
    const answer = createDeferred<Reply>();
    reply = () => answer.promise;
    render(app());
    await settle();
    expect(rows()).toBe(0);
    await act(async () => answer.resolve({ status: 200, body: mine(BAD) }));
    await waitFor(() => expect(rows()).toBe(2));
    await screen.findByRole("button", { name: "신고한 글 보기" });
    expect([...seen]).toEqual([]);
    expect(document.body.textContent).toContain("보통 글");
  });

  it("같은 재료로 신고한 것이 없으면 그 글이 보인다", async () => {
    reply = () => ({ status: 200, body: mine() });
    render(app());
    await waitFor(() => expect(leaks()).toContain(MARK.body));
    expect(seen.has(MARK.name)).toBe(true);
    expect(hidden.canReport).toBe(true);
  });

  it("1초가 지나도 답이 없으면 글을 보이고, 답이 오면 그때 가린다", async () => {
    const answer = createDeferred<Reply>();
    reply = () => answer.promise;
    render(app());
    await settle(FIRST_ANSWER_MS - 300);
    expect(rows()).toBe(0);
    await waitFor(() => expect(leaks()).toContain(MARK.body), { timeout: 2_000 });
    // 모르는 동안에는 신고할 수도 없고, 빈 목록을 답인 것처럼 적지도 않는다.
    expect([hidden.canReport, localStorage.getItem(KEY())]).toEqual([false, null]);
    await act(async () => answer.resolve({ status: 200, body: mine(BAD) }));
    await waitFor(() => expect(leaks()).toEqual([]));
    expect(rows()).toBe(2);
  });

  it("못 읽었으면 1초를 채우지 않고 글을 보인다. 신고한 적이 없는 사람이 빈 화면을 보지 않는다", async () => {
    reply = () => ({ status: 500, body: {} });
    render(app());
    await settle(FIRST_ANSWER_MS / 5);
    expect(leaks()).toContain(MARK.body);
    expect(screen.queryByRole("button", { name: "다시 시도" })).toBeNull();
    reply = () => ({ status: 200, body: mine(BAD) });
    act(() => personal!.onResync());
    await waitFor(() => expect(leaks()).toEqual([]));
  });
});

describe("알 수 없는 답", () => {
  it("앱이 내려가지 않는다: 못 읽은 것으로 보고 글을 보인다", async () => {
    // 볼 때마다 시각이 달라야 끝나지 않는 그리기가 드러난다. 빠른 기계에서는 같은 1ms 안에서 멎어 보인다.
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => (clock += 1));
    reply = () => ({ status: 200, body: {} });
    render(app());
    await settle(FIRST_ANSWER_MS / 5);
    expect(leaks()).toContain(MARK.body);
    expect(hidden.canReport).toBe(false);
    vi.restoreAllMocks();
  });
});

describe("기기에 둔 목록", () => {
  it("읽은 목록을 사람과 워크스페이스의 이름을 적어 둔다", async () => {
    render(app());
    await waitFor(() => expect(rows()).toBe(2));
    expect(JSON.parse(localStorage.getItem(KEY())!)).toEqual([OWNER, messageId(BAD)]);
  });

  it("있으면 답을 기다리지 않고 첫 그림부터 가린다. 서버에 닿지 못해도 그대로다", async () => {
    store(OWNER, messageId(BAD));
    const answer = createDeferred<Reply>();
    reply = () => answer.promise;
    render(app());
    expect(rows()).toBe(2);
    await act(async () => answer.resolve({ status: 503, body: {} }));
    await settle();
    expect(rows()).toBe(2);
    expect(screen.queryByRole("button", { name: "다시 시도" })).toBeNull();
    expect([...seen]).toEqual([]);
  });

  it("다른 사람이나 다른 워크스페이스의 것은 쓰지 않고 기다린다", async () => {
    for (const other of [`${WS}:${PEER}`, `00000000-0000-7000-8000-000000000002:${ME}`]) {
      store(other);
      reply = () => new Promise(() => undefined);
      const view = render(app());
      await settle();
      expect(rows()).toBe(0);
      view.unmount();
    }
    expect([...seen]).toEqual([]);
  });

  it("로그아웃하면 지워지고, 떠나 있던 읽기의 답이 늦게 와도 다시 적히지 않는다", async () => {
    store(OWNER, messageId(BAD));
    const answer = createDeferred<Reply>();
    reply = () => answer.promise;
    const view = render(app());
    act(() => forgetHidden(getCurrentSlot()));
    view.unmount();
    await act(async () => answer.resolve({ status: 200, body: mine(BAD, 1) }));
    await settle();
    expect(localStorage.getItem(KEY())).toBeNull();
  });
});

describe("신고가 없는 옛 서버", () => {
  it("404면 글이 그대로 보이고, 신고도 없고, 둔 것도 지운다", async () => {
    store(OWNER, messageId(BAD));
    reply = () => ({ status: 404, body: { error: { code: "not_found", message: "x" } } });
    render(app());
    await waitFor(() => expect(leaks()).toContain(MARK.body));
    expect(hidden.canReport).toBe(false);
    expect(localStorage.getItem(KEY())).toBeNull();
    expect(screen.queryByRole("button", { name: "다시 시도" })).toBeNull();
  });
});

describe("다른 기기와 이어진다", () => {
  beforeEach(() => { reply = () => ({ status: 200, body: mine() }); });
  const open = async () => {
    render(app());
    await waitFor(() => expect(leaks()).toContain(MARK.body));
    reply = () => ({ status: 200, body: mine(BAD) });
  };
  const covered = () => waitFor(() => expect(leaks()).toEqual([]));

  it("다른 기기에서 신고하면 개인 통로의 신호로 다시 읽어 가린다. 다른 신호에는 읽지 않는다", async () => {
    await open();
    act(() => personal!.onFrame({ type: "channel.read" }));
    await settle();
    expect(reads).toBe(1);
    act(() => personal!.onFrame({ type: "moderation.changed" }));
    await covered();
    expect(reads).toBe(2);
  });

  it("이어질 때마다 다시 읽는다. 켜고 처음 이어질 때도 그렇다: 읽고 나서 이어지기까지의 신고를 놓쳤을 수 있다", async () => {
    await open();
    act(() => personal!.onResync());
    await covered();
    expect(reads).toBe(2);
    act(() => personal!.onResync());
    await waitFor(() => expect(reads).toBe(3));
  });

  it("기기에 목록이 있고 켤 때의 읽기가 실패했어도, 처음 이어지면 다시 읽어 그 사이 신고한 글을 가린다", async () => {
    store(OWNER, messageId(1));
    reply = () => ({ status: 502, body: {} });
    render(app());
    await waitFor(() => expect(leaks()).toContain(MARK.body));
    await settle();
    reply = () => ({ status: 200, body: mine(1, BAD) });
    act(() => personal!.onResync());
    await covered();
  });

  it.each([["실패해도", { status: 502, body: {} }], ["이어지기 전의 답이어도", { status: 200, body: mine(1) }]])("켤 때의 읽기가 오는 중에 이어졌으면, 그 읽기가 %s 끝난 뒤에 한 번 더 읽는다", async (_name, first) => {
    store(OWNER, messageId(1));
    const answer = createDeferred<Reply>();
    reply = () => answer.promise;
    render(app());
    act(() => personal!.onResync());
    await settle();
    reply = () => ({ status: 200, body: mine(1, BAD) });
    await act(async () => answer.resolve(first));
    await covered();
  });

  it("방금 신고한 글은 바로 가려지고, 신고보다 먼저 떠난 읽기의 답이 늦게 와도 다시 비치지 않는다", async () => {
    await open();
    const late = createDeferred<Reply>();
    reply = () => late.promise;
    act(() => hidden.hide(messageId(BAD).toUpperCase()));
    expect(leaks()).toEqual([]);
    await act(async () => late.resolve({ status: 200, body: mine() }));
    await settle();
    expect(leaks()).toEqual([]);
    expect(JSON.parse(localStorage.getItem(KEY())!)).toEqual([OWNER, messageId(BAD)]);
  });
});

describe("차단한 사람의 목록", () => {
  const blocked = (...ids: string[]) => ({ status: 200, body: { blocks: ids.map((memberId) => ({ memberId, blockedAtMs: 1 })) } });
  const noReports = () => ({ status: 200, body: mine() });
  beforeEach(() => { reply = noReports; });

  it("답이 올 때까지 글을 그리지 않고, 차단한 사람의 글은 한 번도 비치지 않는다. 기기에는 번호만 둔다", async () => {
    const answer = createDeferred<Reply>();
    blocks = () => answer.promise;
    render(app());
    await settle();
    expect(rows()).toBe(0);
    await act(async () => answer.resolve(blocked(LOUD.toUpperCase())));
    await screen.findByRole("button", { name: "차단한 사람의 글 보기" });
    expect([...seen]).toEqual([]);
    expect(JSON.parse(localStorage.getItem(BLOCK_KEY())!)).toEqual([OWNER, LOUD]);
    expect(document.querySelector(".hidden-face[data-mark=blocked] svg.lucide-ban")).not.toBeNull();
  });

  it("기기에 있으면 첫 그림부터 가리고, 서버에 닿지 못해도 그대로다", async () => {
    localStorage.setItem(KEY(), JSON.stringify([OWNER]));
    localStorage.setItem(BLOCK_KEY(), JSON.stringify([OWNER, LOUD]));
    blocks = () => ({ status: 503, body: {} });
    render(app());
    await waitFor(() => expect(rows()).toBe(2));
    await settle();
    expect([...seen]).toEqual([]);
  });

  it("차단이 없는 서버(404)면 할 수 없다고 답하고, 신고는 그대로 가린다. 반대도 같다", async () => {
    reply = () => ({ status: 200, body: mine(BAD) });
    const view = render(app());
    await screen.findByRole("button", { name: "신고한 글 보기" });
    expect([hidden.canReport, hidden.canBlock]).toEqual([true, false]);
    view.unmount();
    localStorage.clear();
    reply = () => ({ status: 404, body: { error: { code: "not_found", message: "x" } } });
    blocks = () => blocked(LOUD);
    render(app());
    await screen.findByRole("button", { name: "차단한 사람의 글 보기" });
    expect([hidden.canReport, hidden.canBlock]).toEqual([false, true]);
  });

  it("다른 기기에서 차단하거나 풀면 신호로, 이어질 때마다 다시 읽는다", async () => {
    blocks = () => blocked();
    render(app());
    await waitFor(() => expect(leaks()).toContain(MARK.body));
    blocks = () => blocked(LOUD);
    act(() => personal!.onFrame({ type: "moderation.changed" }));
    await waitFor(() => expect(leaks()).toEqual([]));
    expect(blockReads).toBe(2);
    blocks = () => blocked();
    act(() => personal!.onResync());
    await waitFor(() => expect(leaks()).toContain(MARK.body));
  });

  it("방금 차단한 것은 바로 가려지고, 차단보다 먼저 떠난 읽기의 답이 늦게 와도 다시 비치지 않는다", async () => {
    blocks = () => blocked();
    render(app());
    await waitFor(() => expect(leaks()).toContain(MARK.body));
    const late = createDeferred<Reply>();
    blocks = () => late.promise;
    act(() => personal!.onFrame({ type: "moderation.changed" }));
    await settle();
    blocks = () => blocked(LOUD);
    act(() => hidden.setBlock(LOUD.toUpperCase(), { memberId: LOUD, blockedAtMs: 2 }));
    await waitFor(() => expect(leaks()).toEqual([]));
    seen.clear();
    await act(async () => late.resolve(blocked()));
    await settle();
    expect([...seen]).toEqual([]);
  });

  it("로그아웃하면 기기에 하나도 남지 않는다", async () => {
    blocks = () => blocked(LOUD);
    const view = render(app());
    await screen.findByRole("button", { name: "차단한 사람의 글 보기" });
    act(() => forgetHidden(getCurrentSlot()));
    view.unmount();
    await settle();
    expect(JSON.stringify({ ...localStorage })).not.toContain(LOUD);
  });

  it("「○○ 님 요청」 글은 부탁한 사람을 한 번에 묻고, 답이 오기 전에는 그리지 않는다", async () => {
    blocks = () => blocked(ASKER);
    const origin = (seq: number) => [{ id: messageId(900 + seq), role: "origin", kind: "message", ordinal: 0 }] as never;
    requests = { [messageId(4)]: [{ id: messageId(904), role: "origin", kind: "message", ordinal: 0, state: "ready", onBehalfOfMemberId: ASKER }] };
    render(within(
      <HiddenProvider>
        <Timeline messages={[say(4, BOT, MARK.body, { refs: origin(4) }), say(5, BOT, "다른 사람의 요청", { refs: origin(5) })]} directory={directory} channelKind="public" status="ready" reachedStart actions={{ myMemberId: ME } as never} />
      </HiddenProvider>,
      { locale: ko, value: hiding([]), client: quietClient(), sessionValue }
    ));
    await screen.findByRole("button", { name: "차단한 사람의 글 보기" });
    await waitFor(() => expect(document.body.textContent).toContain("다른 사람의 요청"));
    expect(seen.has(MARK.body)).toBe(false);
    expect(new Set(resolves)).toEqual(new Set([messageId(4), messageId(5)]));
  });
});

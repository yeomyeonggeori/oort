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
import { directory, hiding, installDom, leaks, loud, MARK, ME, messageId, PEER, quietClient, say, session, within, WS } from "./hiddenTestKit";

// 신고 목록이 글보다 먼저다 (ADR-0241 D5의 「목록이 글보다 먼저예요」 · 「새로 깐 기기」 · 옛 서버). 서버와 가상 목록만 가짜다. 화면이 바뀔 때마다
// 표식을 세므로, 한 번이라도 비쳤으면 잡힌다.

vi.mock("react-virtuoso", async () => ({ Virtuoso: (await import("./hiddenTestKit")).FlatVirtuoso }));

const BAD = 2;
const mine = (...seqs: number[]) => ({ reports: seqs.map((seq) => ({ target: { kind: "message", id: messageId(seq) }, reportedAtMs: 1, state: "received" })) });
const KEY = () => slotScopedName("momo.web.hidden.v1", getCurrentSlot());
const OWNER = `${WS}:${ME}`;
const store = (...ids: string[]) => localStorage.setItem(KEY(), JSON.stringify(ids));

type Reply = { status: number; body: unknown };
let ko: AppLocale;
let reply: () => Promise<Reply> | Reply;
let reads: number;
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
  personal = null;
  reply = () => ({ status: 200, body: mine(BAD) });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    if (!String(input).endsWith("/moderation/reports/mine")) return new Response("{}", { status: 404 });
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

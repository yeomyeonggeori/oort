// @vitest-environment jsdom
// 채널 줄에 마우스를 올리면 뜨는 두 줄(#4276, 확정 시안 4장 A).
import { act, createElement, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentWorkingSignal } from "@momo/core/features/agents/workingSignal";
import type { Channel, ReadState, RosterMember } from "@momo/core/lib/api";
import { ExpressionsContext } from "@/features/expressions/context";
import type { ExpressionStore } from "@/features/expressions/ExpressionStore";
import { runTopEscapeLayer } from "@/design/ui/escapeLayer";
import { HiddenContext, NO_HIDING } from "@/features/moderation/hiddenContext";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import type { MessageNewEvent } from "@/lib/realtime";
import { koreanLocale } from "@/testing/koLocale";
import { makeDirectory } from "@/features/workspace/useWorkspace";
import { ChannelActivityCard, type ChannelActivityInput } from "./ChannelActivityCard";
import { forgetLatestLines, noteFrame } from "./latestLineStore";

const ROOM = "00000000-0000-4000-8000-000000000001";
const NEXT = "00000000-0000-4000-8000-000000000002";
const ANN = "00000000-0000-4000-8000-000000000011";
const BOT = "00000000-0000-4000-8000-000000000012";
const ME = "00000000-0000-4000-8000-000000000013";
const SAID = "00000000-0000-4000-8000-0000000000a1";

const member = (id: string, displayName: string, kind: RosterMember["kind"]): RosterMember => ({
  id, kind, displayName, workspaceId: "ws", status: "active", handle: displayName, channelCount: 1, channelIds: [ROOM],
  capabilities: [], createdAtMs: 1, updatedAtMs: 1,
});
const directory = makeDirectory([member(ANN, "이도현", "human"), member(BOT, "코메토", "agent"), member(ME, "나", "human")]);
const working = (more: Partial<AgentWorkingSignal> = {}) =>
  ({ memberId: BOT, channelId: ROOM, state: "working", source: "run", startedAtMs: Date.now() - 125_000, ...more }) as AgentWorkingSignal;
const say = (body: string, seq = 7) =>
  noteFrame({
    type: "message.new", ts: seq,
    payload: { id: SAID, channel_id: ROOM, seq, author_member_id: ANN, type: "text", body },
  } as unknown as MessageNewEvent);

let ko: AppLocale;
let root: Root;
let host: HTMLElement;
let path = "";
let input: Record<string, Partial<ChannelActivityInput>>;
let reported: ReadonlySet<string> | null;
let blocked: ReadonlySet<string>;
const fetched = vi.fn();
/** 보관함에 :party: 하나가 있다. */
const shelf = { cache: { items: [{ id: "e1", name: "party", displayName: "파티", status: "active", tags: [] }] } } as unknown as ExpressionStore["snapshot"];
const expressions = { subscribe: () => () => {}, getSnapshot: () => shelf } as unknown as ExpressionStore;

beforeAll(async () => {
  ko = await koreanLocale();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", fetched);
  fetched.mockReset();
  input = { [ROOM]: {} };
  reported = new Set();
  blocked = new Set();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  act(() => forgetLatestLines());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const inputFor = (id: string): ChannelActivityInput | null =>
  input[id] === undefined
    ? null
    : {
        channel: { id, workspaceId: "ws", kind: "public", name: "출시", muted: false } as Channel,
        turns: [], counts: { unreadCount: 0, mentionCount: 0 }, readState: null, ...input[id],
      };
function Where() {
  const { pathname, search, hash } = useLocation();
  path = pathname + search + hash;
  return null;
}
function mount() {
  const paneRef = createRef<HTMLDivElement>();
  const link = (id: string) => createElement("a", { key: id, href: "#", "data-sidebar-row": "", "data-channel-id": id }, "#출시");
  const book = reported === null ? null : { reported, blocked };
  act(() =>
    root.render(
      createElement(LocaleProvider, {
        locale: ko,
        children: createElement(
          MemoryRouter,
          null,
          createElement(
            QueryClientProvider,
            { client: new QueryClient() },
            createElement(
              HiddenContext.Provider,
              { value: { ...NO_HIDING, book, canReport: true } },
              createElement("div", { ref: paneRef }, link(ROOM), link(NEXT)),
              createElement(ExpressionsContext.Provider, { value: expressions }, createElement(ChannelActivityCard, { paneRef, directory, selfMemberId: ME, inputFor })),
              createElement(Where)
            )
          )
        ),
      })
    )
  );
}
const row = (id = ROOM) => host.querySelector<HTMLElement>(`[data-channel-id="${id}"]`)!;
const card = () => document.querySelector<HTMLElement>('[data-testid="channel-activity-card"]');
const line = (kind: "worker" | "news") => document.querySelector<HTMLElement>(`[data-testid="activity-${kind}"]`);
const fire = (target: Element, type: string) => act(() => void target.dispatchEvent(new MouseEvent(type, { bubbles: true })));
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
async function hover(id = ROOM) {
  fire(row(id), "mouseover");
  await pass(400);
}

describe("무엇이 보이나", () => {
  it("일하는 에이전트 하나와 마지막 글 하나. 서버에는 묻지 않는다", async () => {
    input[ROOM] = { turns: [working(), working({ memberId: ME })], counts: { unreadCount: 3, mentionCount: 0 } };
    say("초안 올렸어요");
    mount();
    await hover();
    expect(line("worker")?.textContent).toContain("코메토 작업 중");
    expect(line("worker")?.textContent).toContain("2분");
    expect(line("news")?.textContent).toContain("이도현 초안 올렸어요");
    expect(line("news")?.textContent).toContain("3");
    expect(card()!.querySelectorAll("a")).toHaveLength(2);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("링크가 든 글은 주소 없이 누가 링크를 올렸는지만 말한다", async () => {
    input[ROOM] = { counts: { unreadCount: 1, mentionCount: 0 } };
    say("회의 자료예요 https://oort.example/doc");
    mount();
    await hover();
    expect(line("news")?.textContent).toContain("이도현 (링크)");
    expect(card()!.textContent).not.toContain("oort.example");
  });

  it("이모티콘은 글 사이에 있어도 이름 대신 「(이모티콘)」이다. 모르는 이름은 쓴 그대로다", async () => {
    input[ROOM] = { counts: { unreadCount: 1, mentionCount: 0 } };
    for (const [body, seen] of [["좋아요 :party: 바로 갈게요", "좋아요 (이모티콘) 바로 갈게요"], [":party:", "(이모티콘)"], ["회의는 10:30:45 :nobody:", "회의는 10:30:45 :nobody:"]] as const) {
      act(() => say(body));
      mount();
      fire(row().parentElement!, "mouseleave");
      await hover();
      expect(line("news")?.textContent, body).toContain(`이도현 ${seen}`);
    }
    expect(fetched).not.toHaveBeenCalled();
  });

  it("조용한 채널에는 뜨지 않는다: 다 읽었거나, 에이전트가 사람을 기다릴 뿐이거나", async () => {
    input[ROOM] = { turns: [working({ state: "awaiting_approval" })] };
    say("이미 읽은 글");
    mount();
    await hover();
    expect(card()).toBeNull();
  });

  it("놓친 글이 있으면 아는 글을 마지막이라고 하지 않는다", async () => {
    input[ROOM] = { counts: { unreadCount: 2, mentionCount: 0 }, readState: { latestReadableSeq: 9 } as ReadState };
    say("옛 글", 7);
    mount();
    await hover();
    expect(card()).toBeNull();
  });

  it("신고한 글은 이름도 글도 보이지 않고, 아직 모르는 동안에는 줄이 없다", async () => {
    input[ROOM] = { counts: { unreadCount: 1, mentionCount: 0 } };
    say("보이면 안 되는 글");
    reported = new Set([SAID]);
    mount();
    await hover();
    expect(line("news")?.textContent).toContain("가린 글");
    expect(document.body.textContent).not.toContain("보이면 안 되는 글");
    expect(line("news")?.textContent).not.toContain("이도현");
    reported = null;
    mount();
    expect(card()).toBeNull();
  });

  it("차단한 사람의 마지막 글도 이름과 글을 비운다", async () => {
    input[ROOM] = { counts: { unreadCount: 1, mentionCount: 0 } };
    say("차단한 사람의 글");
    blocked = new Set([ANN]);
    mount();
    await hover();
    expect(line("news")?.textContent).toContain("가린 글");
    expect(document.body.textContent).not.toContain("차단한 사람의 글");
    expect(line("news")?.textContent).not.toContain("이도현");
  });
});

describe("언제 뜨고 걷히나", () => {
  beforeEach(() => {
    input = { [ROOM]: { turns: [working()] }, [NEXT]: { turns: [working({ channelId: NEXT })] } };
  });

  it("지나가는 포인터에는 뜨지 않고, 뜬 뒤에는 옆 줄로 바로 옮긴다", async () => {
    mount();
    fire(row(), "mouseover");
    await pass(200);
    fire(host, "mouseover");
    fire(row().parentElement!, "mouseleave");
    await pass(1_000);
    expect(card()).toBeNull();
    await hover();
    fire(row(NEXT), "mouseover");
    await pass(0);
    expect(row(NEXT).getAttribute("aria-describedby")).toBe(card()!.id);
    expect(row().hasAttribute("aria-describedby")).toBe(false);
  });

  it("줄을 떠나면 걷히고, 카드로 건너가면 남는다", async () => {
    mount();
    await hover();
    fire(row().parentElement!, "mouseleave");
    fire(card()!, "mouseover");
    await pass(1_000);
    expect(card()).not.toBeNull();
    act(() => void card()!.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })));
    await pass(1_000);
    expect(card()).toBeNull();
  });

  it("키보드 초점에서 뜨고 초점은 줄에 남는다. Esc 로 닫힌다", async () => {
    mount();
    const matches = vi.spyOn(row(), "matches").mockReturnValue(true);
    act(() => row().focus());
    expect(matches).toHaveBeenCalledWith(":focus-visible");
    expect(card()).not.toBeNull();
    expect(document.activeElement).toBe(row());
    expect([...card()!.querySelectorAll("a")].every((one) => one.tabIndex === -1)).toBe(true);
    act(() => void runTopEscapeLayer(false));
    expect(card()).toBeNull();
    expect(document.activeElement).toBe(row());
  });

  it("누르기 · 우클릭 · 끌기 · 굴리기에는 비켜 선다", async () => {
    mount();
    for (const type of ["pointerdown", "contextmenu", "dragstart", "scroll"]) {
      fire(row().parentElement!, "mouseleave");
      await hover();
      expect(card(), type).not.toBeNull();
      fire(row(), type);
      expect(card(), type).toBeNull();
    }
  });

  it("오른쪽에 자리가 없으면 줄을 덮지 않고 뜨지 않는다", async () => {
    mount();
    vi.spyOn(row(), "getBoundingClientRect").mockReturnValue({ right: window.innerWidth - 100 } as DOMRect);
    await hover();
    expect(card()).toBeNull();
  });
});

it("글을 누르면 그 글로, 에이전트를 누르면 그 채널로 간다", async () => {
  input[ROOM] = { turns: [working()], counts: { unreadCount: 1, mentionCount: 1 } };
  say("확인 부탁해요");
  mount();
  await hover();
  act(() => line("worker")!.click());
  expect(path).toBe(`/c/${ROOM}`);
  expect(card()).toBeNull();
  fire(row().parentElement!, "mouseleave");
  await hover();
  act(() => line("news")!.click());
  expect(path).toContain(ROOM);
  expect(path).toContain(SAID);
});

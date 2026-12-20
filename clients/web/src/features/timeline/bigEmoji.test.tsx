// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message, RosterMember } from "@momo/core/lib/api";
import type { PendingMessage } from "@momo/core/features/timeline/model";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { STREAM_PROPS_KEY } from "@momo/core/features/timeline/streamStop";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";
import {
  BIG_EMOJI_ARRIVE_ANIMATION_NAME,
  BIG_EMOJI_ARRIVE_CLASS,
  BIG_EMOJI_ARRIVE_DELAY_MS,
  BIG_EMOJI_RECENT_WINDOW_MS,
} from "@/design/motion";
import { MessageBody } from "./MessageBody";
import { MessageRow } from "./MessageRow";
import { PendingRow } from "./PendingRow";
import { grantBigEmojiPop, resetBigEmojiPopLedger } from "./bigEmojiPop";

// =============================================================================
// 큰 이모지(R-9, #6768) — 어느 자리에서 크게 서는가, 몇 번 튀는가(jsdom, 마크업 · 장부).
//
// 크기 · 움직임의 실제 값은 실제 엔진이 잰다(`bigEmoji.browser.test.ts`). 여기는 그 앞의 결정만 잰다:
//   - 글 줄(`bigEmoji`)만 크게, 그 밖의 자리(기본값)는 보통 크기. 넷 · 글과 섞인 것 · 팀 표현은 보통 크기.
//   - 튐은 허락받은 글이 1초 안에 처음 그려질 때 한 번. 다시 그리기 · 열기(허락 없음) · 1초 넘김 · 동작 줄이기 = 0.
//   - 보내는 중인 줄 → 확정된 줄 = 모두 합쳐 1번.
//   - 흘러나오는 중인 에이전트 글 · 인용 카드가 싼 글은 보통 크기.
// =============================================================================

vi.mock("@/features/reminders/RemindDialog", () => ({ RemindDialog: () => null }));
vi.mock("@/features/emoji/EmojiPickerDialog", () => ({ EmojiPickerDialog: () => null }));

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000002";
const ME = "00000000-0000-7000-8000-0000000001ff";
const OTHER = "00000000-0000-7000-8000-0000000002ff";
const MSG = "0199eeee-0000-7000-8000-000000000601";
const T0 = new Date("2026-12-10T05:20:30Z").getTime();

let korean: AppLocale;
let reduced = false;
let frames: FrameRequestCallback[] = [];

beforeAll(async () => {
  korean = await koreanLocaleForTest();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView = () => undefined;
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {
        return undefined;
      }
      unobserve() {
        return undefined;
      }
      disconnect() {
        return undefined;
      }
    };
  }
  vi.useFakeTimers({ now: T0, toFake: ["Date"] });
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: reduced && query.includes("prefers-reduced-motion"),
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
  // 처음 칠해진 프레임을 시험이 손으로 넘긴다: 그 전에 떨어진 순간 붙음과 그 뒤의 다시 붙음을 가르려고.
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    frames[id - 1] = () => undefined;
  });
});
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const roots: { root: Root; host: HTMLElement }[] = [];
beforeEach(() => {
  reduced = false;
  frames = [];
  vi.setSystemTime(T0);
  resetBigEmojiPopLedger();
});
afterEach(() => {
  for (const { root, host } of roots.splice(0)) {
    act(() => root.unmount());
    host.remove();
  }
});

function paintFrame(): void {
  const due = frames;
  frames = [];
  act(() => {
    for (const callback of due) callback(0);
  });
}

function member(id: string, name: string, kind: "human" | "agent" = "human"): RosterMember {
  return {
    id,
    workspaceId: WS,
    kind,
    status: "active",
    displayName: name,
    handle: name,
    role: "member",
    channelCount: 1,
    channelIds: [CH],
    capabilities: [],
    createdAtMs: 1,
    updatedAtMs: 1,
  };
}
const directory = makeDirectory([member(ME, "seoyeon"), member(OTHER, "jihu")]);

function session(): SessionContextValue {
  return {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: { id: ME, workspaceId: WS, kind: "human", displayName: "seoyeon", handle: "seoyeon" },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

function mount(child: ReactElement): { host: HTMLElement; unmount: () => void } {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const node = createElement(LocaleProvider, {
    locale: korean,
    children: createElement(
      SessionProvider,
      { value: session() },
      createElement(OpenMemberProfileContext.Provider, { value: () => undefined }, createElement(QueryClientProvider, { client }, child))
    ),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(node));
  const entry = { root, host };
  roots.push(entry);
  return {
    host,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
      roots.splice(roots.indexOf(entry), 1);
    },
  };
}

function message(body: string, extra: Partial<Message> = {}): Message {
  return {
    id: MSG,
    channelId: CH,
    seq: 11,
    hlcTs: 1,
    hlcCount: 0,
    authorMemberId: OTHER,
    type: "text",
    body,
    state: "sent",
    createdAtMs: T0,
    ...extra,
  };
}

function pending(body: string, extra: Partial<PendingMessage> = {}): PendingMessage {
  return { clientMsgId: "k-6768", channelId: CH, authorMemberId: ME, body, createdAtMs: T0, sinceSeq: 10, status: "sending", ...extra };
}

const big = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-testid="message-big-emoji"]');
const pops = (host: HTMLElement) => host.querySelectorAll("[data-big-emoji-pop]").length;

describe("어느 자리에서 크게 서는가", () => {
  it.each([
    ["👍", true],
    ["👍 🎉 🇰🇷", true],
    ["👍👍👍👍", false],
    ["👍 좋아요", false],
    [":party:", false],
    ["> 👍", false],
    ["`👍`", false],
  ] as const)("글 줄에서 %j → 크게 %s", (body, expected) => {
    const { host } = mount(createElement(MessageBody, { body, bigEmoji: true }));
    expect(big(host) !== null).toBe(expected);
  });

  it("글 줄이 아닌 자리(기본값: 받은함 · 설정 미리 보기)는 이모지만 보낸 글도 보통 크기다", () => {
    const { host } = mount(createElement(MessageBody, { body: "🎉" }));
    expect(big(host)).toBeNull();
    expect(host.textContent).toBe("🎉");
  });

  it("큰 글자도 저자가 쓴 글자 그대로다(낭독이 읽는 글이 같다) — 앞뒤 빈칸만 뺀다", () => {
    const { host } = mount(createElement(MessageBody, { body: "  👍 🎉 ", bigEmoji: true }));
    expect(big(host)?.textContent).toBe("👍 🎉");
    expect(big(host)?.className).toContain("message-big-emoji");
  });

  it("확정된 글 줄: 크게 선다", () => {
    const { host } = mount(createElement(MessageRow, { message: message("🎉"), directory, startsGroup: true }));
    expect(big(host)).not.toBeNull();
  });

  it("흘러나오는 중인 에이전트의 글은 보통 크기, 끝나면 크게", () => {
    const streaming = mount(
      createElement(MessageRow, { message: message("🎉", { props: { [STREAM_PROPS_KEY]: { rev: 2, streaming: true } } }), directory, startsGroup: true })
    );
    expect(big(streaming.host)).toBeNull();
    const done = mount(
      createElement(MessageRow, { message: message("🎉", { props: { [STREAM_PROPS_KEY]: { rev: 3, streaming: false } } }), directory, startsGroup: true })
    );
    expect(big(done.host)).not.toBeNull();
  });

  it("인용 카드가 싼 글은 보통 크기 — 보내는 중인 줄과 확정된 줄이 같다", () => {
    const quoted = message("원문이에요", { id: "0199eeee-0000-7000-8000-000000000600", seq: 10 });
    const lookup = (id: string) => (id === quoted.id ? quoted : undefined);
    const row = mount(createElement(MessageRow, { message: message("🎉", { replyToId: quoted.id }), directory, startsGroup: true, quoteLookup: lookup }));
    expect(row.host.textContent).toContain("원문이에요");
    expect(big(row.host)).toBeNull();
    const echo = mount(createElement(PendingRow, { pending: pending("🎉", { replyToId: quoted.id }), directory, startsGroup: true, quoteLookup: lookup }));
    expect(echo.host.textContent).toContain("원문이에요");
    expect(big(echo.host)).toBeNull();
  });
});

describe("몇 번 튀는가 — 한 글에 한 번, 방금 도착한 글에서만", () => {
  const row = (extra: Partial<Message> = {}) => createElement(MessageRow, { message: message("🎉", extra), directory, startsGroup: true });

  it("실시간으로 도착한 글: 첫 그림에서 1번, 늦춤은 이름 붙은 값(CSSOM)", () => {
    grantBigEmojiPop(MSG);
    const { host } = mount(row());
    expect(pops(host)).toBe(1);
    const span = host.querySelector<HTMLElement>("[data-big-emoji-pop]")!;
    expect(span.className).toContain(BIG_EMOJI_ARRIVE_CLASS);
    expect(span.className).toContain("motion-reduce:animate-none");
    expect(span.style.getPropertyValue("--motion-delay")).toBe(`${BIG_EMOJI_ARRIVE_DELAY_MS}ms`);
  });

  it("대화를 열 때 · 올려 읽을 때(허락 없음) = 0번", () => {
    const { host } = mount(row());
    expect(big(host)).not.toBeNull();
    expect(pops(host)).toBe(0);
  });

  it("줄이 다시 그려질 때 = 0번(첫 프레임에 써 버렸다)", () => {
    grantBigEmojiPop(MSG);
    const first = mount(row());
    expect(pops(first.host)).toBe(1);
    paintFrame();
    first.unmount();
    const again = mount(row());
    expect(pops(again.host)).toBe(0);
  });

  it("첫 프레임 전에 떨어진 순간 붙음은 쓰지 않은 것으로 둔다 — 다음 붙음이 1번", () => {
    grantBigEmojiPop(MSG);
    const flash = mount(row());
    flash.unmount();
    paintFrame();
    const real = mount(row());
    expect(pops(real.host)).toBe(1);
  });

  it("도착한 지 1초를 넘겨 처음 그려지면 0번, 1초 안이면 1번", () => {
    grantBigEmojiPop(MSG, T0);
    vi.setSystemTime(T0 + BIG_EMOJI_RECENT_WINDOW_MS + 1);
    expect(pops(mount(row()).host)).toBe(0);
    resetBigEmojiPopLedger();
    grantBigEmojiPop(MSG, T0);
    vi.setSystemTime(T0 + BIG_EMOJI_RECENT_WINDOW_MS);
    expect(pops(mount(row()).host)).toBe(1);
  });

  it("동작 줄이기: 허락도 재생도 0번, 크게만 보인다", () => {
    reduced = true;
    grantBigEmojiPop(MSG);
    const { host } = mount(row());
    expect(big(host)).not.toBeNull();
    expect(pops(host)).toBe(0);
  });

  it("내가 보낸 글: 보내는 중인 줄에서 1번, 확정된 줄로 바뀔 때 0번 — 모두 합쳐 1번", () => {
    const echo = mount(createElement(PendingRow, { pending: pending("🎉"), directory, startsGroup: true }));
    let total = pops(echo.host);
    paintFrame();
    echo.unmount();
    const settled = mount(row({ authorMemberId: ME }));
    total += pops(settled.host);
    expect(total).toBe(1);
  });

  it("보내는 중인 줄이 다시 붙어도(다시 보내기 · 가상 목록) 0번", () => {
    const echo = mount(createElement(PendingRow, { pending: pending("🎉"), directory, startsGroup: true }));
    expect(pops(echo.host)).toBe(1);
    paintFrame();
    echo.unmount();
    const again = mount(createElement(PendingRow, { pending: pending("🎉", { status: "failed" }), directory, startsGroup: true, onResend: () => undefined }));
    expect(pops(again.host)).toBe(0);
  });

  it("오래전에 보낸 줄(1초 넘음)은 처음 그려져도 0번", () => {
    const echo = mount(createElement(PendingRow, { pending: pending("🎉", { createdAtMs: T0 - BIG_EMOJI_RECENT_WINDOW_MS - 1 }), directory, startsGroup: true }));
    expect(pops(echo.host)).toBe(0);
  });

  it("움직임이 끝나면 클래스를 걷는다(다른 이름의 끝은 무시)", () => {
    grantBigEmojiPop(MSG);
    const { host } = mount(row());
    const span = host.querySelector<HTMLElement>("[data-big-emoji-pop]")!;
    act(() => {
      span.dispatchEvent(Object.assign(new Event("animationend", { bubbles: true }), { animationName: "motion-enter-conversation" }));
    });
    expect(pops(host)).toBe(1);
    act(() => {
      span.dispatchEvent(Object.assign(new Event("animationend", { bubbles: true }), { animationName: BIG_EMOJI_ARRIVE_ANIMATION_NAME }));
    });
    expect(pops(host)).toBe(0);
    expect(span.className).not.toContain(BIG_EMOJI_ARRIVE_CLASS);
  });
});

describe("허락하는 자리(배선)", () => {
  const code = (name: string) =>
    readFileSync(new URL(name, import.meta.url), "utf8")
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n");

  it("남의 글: 줄 등장을 허락받은 실시간 도착(`play === 1`) 안에서만 허락한다", () => {
    const hook = code("./useTimeline.ts");
    const block = /if \(play === 1\) \{([\s\S]*?)\n {8}\}/.exec(hook);
    expect(block, "applyBatch 의 play === 1 블록").not.toBeNull();
    expect(block![1]).toContain("grantBigEmojiPop(message.id)");
    expect(hook.match(/grantBigEmojiPop\(/g)).toHaveLength(1);
  });

  it("내 스레드 답: 서버가 돌려준 글 id 로 허락한다(실패한 보냄은 허락 없음)", () => {
    const composer = code("./ThreadComposer.tsx");
    // #6897: 답글은 보내기 줄을 탄다. 허락은 줄이 확정을 알린 자리(`store`, 확정 때만 불린다)에서 서버가 돌려준 글 id 로 한다.
    expect(composer).toMatch(/store: \(index, message, last, held\) => \{\s*(?:\/\/[^\n]*\n\s*)*grantBigEmojiPop\(message\.id\);/);
    expect(composer.match(/grantBigEmojiPop\(/g)).toHaveLength(1);
  });
});

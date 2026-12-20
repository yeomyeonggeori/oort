// @vitest-environment jsdom
// #7454 (mcp-U1 · ADR-0216 D8 · S7): 글마다 꼬리에 「명령줄에서」 표식.
//   · sentVia === "dev"인 글에만 터미널 아이콘 12와 「명령줄에서」가 1번 선다.
//   · 앱 글 · 누락 · 모르는 값 · 삭제된 글에는 0개다.
//   · 본문 아래 「수정됨」 앞에 놓인다. 세 글을 묶어 둘째만 연결로 보냈을 때 둘째에만 서고 다시 읽어도 같다.
//   · 올리거나 초점을 주면 「명령줄·AI 도구 연결로 보낸 글이에요」가 보이고, 도구 이름·요청자 머리 줄을 덧붙이지 않는다.
//   · 영어 화면에서 새 한글 문구는 0개다.

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fetchMessages, type Message, type RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { emptyTimeline, reconcileMessages } from "@momo/core/features/timeline/model";
import { payloadToMessage } from "@momo/core/lib/realtimeEvents";
import { installCoreHost, resetCoreHost, type SessionPort } from "@momo/core/runtime/host";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { TOOLTIP_DELAY_MS } from "@/design/motion";
import { tooltipGroup } from "@/design/ui/tooltipGroup";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { LocaleContext } from "@/i18n/localeContext";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { MessageRow } from "./MessageRow";

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000002";
const ME = "00000000-0000-7000-8000-0000000001ff";

vi.mock("@/features/reminders/RemindDialog", () => ({ RemindDialog: () => null }));
vi.mock("@/features/emoji/EmojiPickerDialog", () => ({ EmojiPickerDialog: () => null }));

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let mountedRoot: Root | null = null;
let host: HTMLElement | null = null;
let ko: AppLocale;
let en: AppLocale;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(HTMLElement.prototype, "offsetParent", {
    configurable: true,
    get() {
      return this.parentElement;
    },
  });
  HTMLElement.prototype.scrollIntoView = () => undefined;
  HTMLElement.prototype.hasPointerCapture = () => false;
  HTMLElement.prototype.setPointerCapture = () => undefined;
  HTMLElement.prototype.releasePointerCapture = () => undefined;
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
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
  ko = await koreanLocaleForTest();
  en = await createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => {},
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { applyLang: () => {} }
  );
});

afterEach(() => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  host?.remove();
  host = null;
  tooltipGroup.reset();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetCoreHost();
});

function installTestCoreHost(): void {
  const session: SessionPort = {
    getAccessToken: () => "access",
    getRefreshToken: () => null,
    getPersistedSession: () => null,
    applyLogin: () => {},
    applyRotation: () => {},
    markAuthExpired: () => {},
    clearSession: () => {},
  };
  installCoreHost({
    apiBase: () => "https://oort.test",
    absoluteApiBase: () => "https://oort.test",
    buildMode: () => "test",
    session,
  });
}

function pointerEvent(
  el: Element,
  type: "pointerover" | "pointerout",
  pointerType = "mouse"
): void {
  const event = new MouseEvent(type, {
    bubbles: true,
    relatedTarget: type === "pointerout" ? document.body : null,
  });
  Object.defineProperty(event, "pointerType", { value: pointerType });
  act(() => {
    el.dispatchEvent(event);
  });
}

function stubFocusVisible(el: HTMLElement, visible: boolean): void {
  const original = el.matches.bind(el);
  vi.spyOn(el, "matches").mockImplementation((selector: string) =>
    selector === ":focus-visible" ? visible : original(selector)
  );
}

function member(id: string, displayName: string, handle: string): RosterMember {
  return {
    id,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName,
    handle,
    role: "member",
    channelCount: 1,
    channelIds: [CH],
    capabilities: [],
    createdAtMs: 1,
    updatedAtMs: 1,
  };
}

function sessionValue(): SessionContextValue {
  return {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: { id: ME, workspaceId: WS, kind: "human", displayName: "박서연", handle: "seoyeon" },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

function message(over: Partial<Message> = {}): Message {
  return {
    id: "0199eeee-0000-7000-8000-000000000701",
    channelId: CH,
    seq: 10,
    hlcTs: 10,
    hlcCount: 0,
    authorMemberId: ME,
    type: "text",
    body: "배포 로그를 정리했어요",
    state: "sent",
    createdAtMs: 10_000,
    ...over,
  };
}

const directory = makeDirectory([member(ME, "박서연", "seoyeon")]);

function mountTree(element: ReactElement, locale: AppLocale = ko): HTMLElement {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapped = createElement(
    LocaleContext.Provider,
    { value: locale },
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(
        MemoryRouter,
        null,
        createElement(
          SessionProvider,
          { value: sessionValue() },
          createElement(OpenMemberProfileContext.Provider, { value: () => undefined }, element)
        )
      )
    )
  );
  host = document.createElement("div");
  document.body.appendChild(host);
  mountedRoot = createRoot(host);
  act(() => mountedRoot?.render(wrapped));
  return host;
}

describe("꼬리 「명령줄에서」 표식 (#7454)", () => {
  it("sentVia가 dev인 글에만 터미널 아이콘 12와 「명령줄에서」가 1번 선다", () => {
    const root = mountTree(
      createElement(MessageRow, {
        message: message({ sentVia: "dev" }),
        startsGroup: true,
        directory,
      })
    );
    const marks = root.querySelectorAll('[data-testid="sent-via-mark"]');
    expect(marks).toHaveLength(1);
    const mark = marks[0] as HTMLElement;
    expect(mark.textContent).toBe("명령줄에서");
    expect(mark.tagName).toBe("SPAN");
    expect(mark.getAttribute("role")).toBe("note");
    expect(mark.hasAttribute("data-row-action")).toBe(true);
    const svg = mark.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute("width")).toBe("12");
    expect(svg?.getAttribute("height")).toBe("12");
    expect(svg?.getAttribute("aria-hidden")).toBe("true");
  });

  it("앱 글 · 누락 · 모르는 값 · 삭제된 글에는 표식이 0개다", () => {
    const cases: Array<[string, Partial<Message>]> = [
      ["앱 글(키 없음)", {}],
      ["server_template", { sentVia: "server_template" }],
      ["모르는 값", { sentVia: "unknown" as unknown as Message["sentVia"] }],
      ["삭제된 dev 글", { state: "deleted", body: undefined, sentVia: "dev" }],
    ];
    for (const [label, over] of cases) {
      const root = mountTree(
        createElement(MessageRow, {
          message: message(over),
          startsGroup: true,
            directory,
        })
      );
      expect(root.querySelectorAll('[data-testid="sent-via-mark"]'), label).toHaveLength(0);
      expect(root.textContent, label).not.toContain("명령줄에서");
      act(() => mountedRoot?.unmount());
      mountedRoot = null;
      host?.remove();
      host = null;
    }
  });

  it("본문 아래 「수정됨」 앞에 놓인다", () => {
    const root = mountTree(
      createElement(MessageRow, {
        message: message({
          sentVia: "dev",
          state: "edited",
          editedAtMs: Date.UTC(2026, 10, 5, 5, 10),
        }),
        startsGroup: true,
        directory,
      })
    );
    const meta = root.querySelector('[data-testid="message-meta"]');
    expect(meta).not.toBeNull();
    const sentVia = meta?.querySelector('[data-testid="sent-via-mark"]');
    const edited = meta?.querySelector('[data-testid="edited-mark"]');
    expect(sentVia).not.toBeNull();
    expect(edited).not.toBeNull();
    expect(
      Boolean(sentVia!.compareDocumentPosition(edited!) & Node.DOCUMENT_POSITION_FOLLOWING)
    ).toBe(true);
  });

  it("세 글을 묶어 둘째만 연결로 보냈을 때 둘째에만 서고 실시간 · REST 재조회 뒤에도 같다", async () => {
    const m1 = message({ id: "0199eeee-0000-7000-8000-000000000711", seq: 11, body: "첫째 글" });
    const m2 = message({
      id: "0199eeee-0000-7000-8000-000000000712",
      seq: 12,
      body: "둘째 글",
      sentVia: "dev",
    });
    const m3 = message({ id: "0199eeee-0000-7000-8000-000000000713", seq: 13, body: "셋째 글" });

    const renderGroup = (rows: Message[]) =>
      mountTree(
        createElement(
          "div",
          null,
          rows.map((row, idx) =>
            createElement(MessageRow, {
              key: row.id,
              message: row,
              startsGroup: idx === 0,
              directory,
            })
          )
        )
      );

    const unmountGroup = () => {
      act(() => mountedRoot?.unmount());
      mountedRoot = null;
      host?.remove();
      host = null;
    };

    const firstMount = renderGroup([m1, m2, m3]);
    const rowsBefore = firstMount.querySelectorAll("[data-message-id]");
    expect(rowsBefore).toHaveLength(3);
    expect(rowsBefore[0].querySelectorAll('[data-testid="sent-via-mark"]')).toHaveLength(0);
    expect(rowsBefore[1].querySelectorAll('[data-testid="sent-via-mark"]')).toHaveLength(1);
    expect(rowsBefore[2].querySelectorAll('[data-testid="sent-via-mark"]')).toHaveLength(0);
    unmountGroup();

    // 1) 실시간 수신(payloadToMessage) 합류 후에도 둘째 글에만 선다.
    const liveSecond = payloadToMessage({
      id: m2.id,
      channel_id: CH,
      seq: 12,
      type: "text",
      body: "둘째 글",
      author_member_id: ME,
      hlc_ts: 12,
      hlc_count: 0,
      created_at_ms: 12_000,
      state: "sent",
      sent_via: "dev",
    });
    const baseState = reconcileMessages(emptyTimeline(), [m1, m2, m3]);
    const afterLive = reconcileMessages(baseState, [m1, liveSecond, m3]);
    const liveMount = renderGroup(afterLive.messages);
    const rowsAfterLive = liveMount.querySelectorAll("[data-message-id]");
    expect(rowsAfterLive[0].querySelectorAll('[data-testid="sent-via-mark"]')).toHaveLength(0);
    expect(rowsAfterLive[1].querySelectorAll('[data-testid="sent-via-mark"]')).toHaveLength(1);
    expect(rowsAfterLive[2].querySelectorAll('[data-testid="sent-via-mark"]')).toHaveLength(0);
    unmountGroup();

    // 2) 실제 REST 재조회(fetchMessages)로 다시 읽어도 둘째 글에만 0·1·0으로 유지된다.
    installTestCoreHost();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            messages: [
              {
                id: m3.id,
                channelId: CH,
                seq: 13,
                hlcTs: 13,
                hlcCount: 0,
                authorMemberId: ME,
                type: "text",
                body: "셋째 글",
                state: "sent",
                createdAtMs: 13_000,
              },
              {
                id: m2.id,
                channelId: CH,
                seq: 12,
                hlcTs: 12,
                hlcCount: 0,
                authorMemberId: ME,
                type: "text",
                body: "둘째 글",
                state: "sent",
                createdAtMs: 12_000,
                sentVia: "dev",
              },
              {
                id: m1.id,
                channelId: CH,
                seq: 11,
                hlcTs: 11,
                hlcCount: 0,
                authorMemberId: ME,
                type: "text",
                body: "첫째 글",
                state: "sent",
                createdAtMs: 11_000,
              },
            ],
            nextBefore: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
    );
    const fetched = await fetchMessages(WS, CH, { limit: 50 });
    const afterRest = reconcileMessages(afterLive, fetched.messages).messages;
    const restMount = renderGroup(afterRest);
    const rowsAfterRest = restMount.querySelectorAll("[data-message-id]");
    expect(rowsAfterRest).toHaveLength(3);
    expect(rowsAfterRest[0].querySelectorAll('[data-testid="sent-via-mark"]')).toHaveLength(0);
    expect(rowsAfterRest[1].querySelectorAll('[data-testid="sent-via-mark"]')).toHaveLength(1);
    expect(rowsAfterRest[2].querySelectorAll('[data-testid="sent-via-mark"]')).toHaveLength(0);
  });

  it("초점을 주면 보이는 설명 툴팁이 뜨고 초점을 떼면 즉시 닫히며 도구 이름과 요청자 머리 줄을 덧붙이지 않는다", () => {
    const root = mountTree(
      createElement(MessageRow, {
        message: message({
          sentVia: "dev",
          props: {
            tool: "Claude Code",
            clientName: "Codex",
            requestedBy: "박서연",
          },
        }),
        startsGroup: true,
        directory,
      })
    );
    const mark = root.querySelector<HTMLElement>('[data-testid="sent-via-mark"]')!;
    expect(mark.textContent).toBe("명령줄에서");
    expect(mark.getAttribute("aria-label")).toBe("명령줄·AI 도구 연결로 보낸 글이에요");
    expect(root.textContent).not.toContain("Claude Code");
    expect(root.textContent).not.toContain("Codex");

    stubFocusVisible(mark, true);
    expect(root.querySelector('[data-testid="tooltip"]')).toBeNull();
    act(() => mark.focus());
    const tipOnFocus = root.querySelector<HTMLElement>('[data-testid="tooltip"]');
    expect(tipOnFocus).not.toBeNull();
    expect(tipOnFocus?.hidden).toBe(false);
    expect(tipOnFocus?.textContent).toBe("명령줄·AI 도구 연결로 보낸 글이에요");

    // 초점 해제 직후 보이는 툴팁 표지는 즉시 사라져야 한다(숨은 leaving 노드에 속지 않는다).
    act(() => mark.blur());
    expect(root.querySelector('[data-testid="tooltip"]')).toBeNull();
  });

  it("초점 없이 마우스 포인터를 올리면 지연 뒤에 보이는 설명 툴팁이 뜨고 나가면 닫힌다", () => {
    vi.useFakeTimers();
    tooltipGroup.reset();
    const root = mountTree(
      createElement(MessageRow, {
        message: message({ sentVia: "dev" }),
        startsGroup: true,
        directory,
      })
    );
    const mark = root.querySelector<HTMLElement>('[data-testid="sent-via-mark"]')!;
    expect(root.querySelector('[data-testid="tooltip"]')).toBeNull();
    expect(root.querySelector(".tooltip-surface")).toBeNull();

    pointerEvent(mark, "pointerover", "mouse");
    act(() => void vi.advanceTimersByTime(TOOLTIP_DELAY_MS - 1));
    expect(root.querySelector('[data-testid="tooltip"]')).toBeNull();

    act(() => void vi.advanceTimersByTime(1));
    const tipOnHover = root.querySelector<HTMLElement>('[data-testid="tooltip"]');
    expect(tipOnHover).not.toBeNull();
    expect(tipOnHover?.hidden).toBe(false);
    expect(tipOnHover?.textContent).toBe("명령줄·AI 도구 연결로 보낸 글이에요");

    pointerEvent(mark, "pointerout", "mouse");
    expect(root.querySelector('[data-testid="tooltip"]')).toBeNull();
  });

  it("행 키보드 방향키(rowFocus)로 표식에 도달하면 초점과 설명 툴팁이 열린다", () => {
    const root = mountTree(
      createElement(MessageRow, {
        message: message({
          sentVia: "dev",
          state: "edited",
          editedAtMs: Date.UTC(2026, 10, 5, 5, 10),
        }),
        startsGroup: true,
        directory,
      })
    );
    const mark = root.querySelector<HTMLElement>('[data-testid="sent-via-mark"]')!;
    const edited = root.querySelector<HTMLElement>('[data-testid="edited-mark"]')!;
    const items = Array.from(root.querySelectorAll<HTMLElement>("[data-row-action]"));
    const markIndex = items.indexOf(mark);
    expect(markIndex).toBeGreaterThan(0);
    expect(items.indexOf(edited)).toBe(markIndex + 1);

    stubFocusVisible(mark, true);

    // 앞 정거장에서 ArrowRight로 이동해 표식에 도달한다(rowFocus.ts:156-169).
    const before = items[markIndex - 1];
    act(() => before.focus());
    expect(document.activeElement).toBe(before);
    act(() => {
      before.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(mark);
    expect(mark.tabIndex).toBe(0);
    expect(before.tabIndex).toBe(-1);
    const tipFromRight = root.querySelector<HTMLElement>('[data-testid="tooltip"]');
    expect(tipFromRight).not.toBeNull();
    expect(tipFromRight?.hidden).toBe(false);
    expect(tipFromRight?.textContent).toBe("명령줄·AI 도구 연결로 보낸 글이에요");

    // 수정됨에서 ArrowLeft로 되돌아와도 표식에 도달해 툴팁이 열린다.
    act(() => edited.focus());
    expect(document.activeElement).toBe(edited);
    act(() => {
      edited.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(mark);
    expect(mark.tabIndex).toBe(0);
    expect(edited.tabIndex).toBe(-1);
    const tipFromLeft = root.querySelector<HTMLElement>('[data-testid="tooltip"]');
    expect(tipFromLeft).not.toBeNull();
    expect(tipFromLeft?.hidden).toBe(false);
    expect(tipFromLeft?.textContent).toBe("명령줄·AI 도구 연결로 보낸 글이에요");
  });

  it("영어 화면에서는 영어 사전 문구만 쓰고 새 한글 문구가 0개다", () => {
    const root = mountTree(
      createElement(MessageRow, {
        message: message({
          body: "Deployed release build",
          sentVia: "dev",
        }),
        startsGroup: true,
        directory,
      }),
      en
    );
    const mark = root.querySelector<HTMLElement>('[data-testid="sent-via-mark"]')!;
    expect(mark.textContent).toBe("From command line");
    expect(mark.getAttribute("aria-label")).toBe("Sent via command line or AI tool connection");
    expect(mark.textContent).not.toMatch(/[가-힣]/);
    expect(mark.getAttribute("aria-label")).not.toMatch(/[가-힣]/);
    stubFocusVisible(mark, true);
    act(() => mark.focus());
    const tip = root.querySelector<HTMLElement>('[data-testid="tooltip"]');
    expect(tip).not.toBeNull();
    expect(tip?.hidden).toBe(false);
    expect(tip?.textContent).toBe("Sent via command line or AI tool connection");
    expect(tip?.textContent).not.toMatch(/[가-힣]/);
  });
});

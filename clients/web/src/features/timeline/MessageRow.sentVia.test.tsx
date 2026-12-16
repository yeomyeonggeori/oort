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
import type { Message, RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { emptyTimeline, reconcileMessages } from "@momo/core/features/timeline/model";
import { payloadToMessage } from "@momo/core/lib/realtimeEvents";
import { SessionProvider, type SessionContextValue } from "@/app/session";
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
});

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

  it("세 글을 묶어 둘째만 연결로 보냈을 때 둘째에만 서고 다시 읽어도 같다", () => {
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

    const firstMount = renderGroup([m1, m2, m3]);
    const rowsBefore = firstMount.querySelectorAll("[data-message-id]");
    expect(rowsBefore).toHaveLength(3);
    expect(rowsBefore[0].querySelectorAll('[data-testid="sent-via-mark"]')).toHaveLength(0);
    expect(rowsBefore[1].querySelectorAll('[data-testid="sent-via-mark"]')).toHaveLength(1);
    expect(rowsBefore[2].querySelectorAll('[data-testid="sent-via-mark"]')).toHaveLength(0);

    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    host?.remove();
    host = null;

    // 실시간/다시 읽기(reconcile) 후에도 둘째 글에만 그대로 선다.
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
    const reloaded = reconcileMessages(baseState, [m1, liveSecond, m3]).messages;
    const secondMount = renderGroup(reloaded);
    const rowsAfter = secondMount.querySelectorAll("[data-message-id]");
    expect(rowsAfter[0].querySelectorAll('[data-testid="sent-via-mark"]')).toHaveLength(0);
    expect(rowsAfter[1].querySelectorAll('[data-testid="sent-via-mark"]')).toHaveLength(1);
    expect(rowsAfter[2].querySelectorAll('[data-testid="sent-via-mark"]')).toHaveLength(0);
  });

  it("웹에서 올리거나 초점을 주면 설명 툴팁이 보이고 도구 이름과 요청자 머리 줄을 덧붙이지 않는다", () => {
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

    // 초점 시 툴팁 표시
    expect(root.querySelector(".tooltip-surface")).toBeNull();
    act(() => mark.focus());
    const tipOnFocus = root.querySelector(".tooltip-surface");
    expect(tipOnFocus).not.toBeNull();
    expect(tipOnFocus?.textContent).toBe("명령줄·AI 도구 연결로 보낸 글이에요");

    // 초점 해제 후 마우스 올리기 시 툴팁 표시
    act(() => mark.blur());
    act(() => {
      mark.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    });
    const tipOnHover = root.querySelector(".tooltip-surface");
    expect(tipOnHover).not.toBeNull();
    expect(tipOnHover?.textContent).toBe("명령줄·AI 도구 연결로 보낸 글이에요");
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
    act(() => mark.focus());
    const tip = root.querySelector(".tooltip-surface");
    expect(tip?.textContent).toBe("Sent via command line or AI tool connection");
    expect(tip?.textContent).not.toMatch(/[가-힣]/);
  });
});

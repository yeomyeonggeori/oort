// @vitest-environment jsdom
// 실제 MessageRow를 그려 「에이전트」 배지가 눈에는 없고 낭독 낱말로만 남는지 본다 (#4065).

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Message, RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { MessageRow } from "./MessageRow";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000002";
const ME = "00000000-0000-7000-8000-0000000001ff";
const OTHER = "00000000-0000-7000-8000-000000000101";

vi.mock("@/features/reminders/RemindDialog", () => ({
  RemindDialog: () => null,
}));

vi.mock("@/features/emoji/EmojiPickerDialog", () => ({
  EmojiPickerDialog: () => null,
}));

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};

let mountedRoot: Root | null = null;
let host: HTMLElement | null = null;
const koLocale = await koreanLocale();

beforeAll(() => {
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
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  host?.remove();
  host = null;
});

const AGENT = "00000000-0000-7000-8000-000000000102";

function roster(id: string, kind: "human" | "agent", name: string, handle: string): RosterMember {
  return {
    id,
    workspaceId: WS,
    kind,
    status: "active",
    displayName: name,
    handle,
    role: "member",
    channelCount: 1,
    channelIds: [CH],
    capabilities: [],
    createdAtMs: 1,
    updatedAtMs: 1,
  };
}

function msg(author: string): Message {
  return {
    id: "0199eeee-0000-7000-8000-000000000501",
    channelId: CH,
    seq: 1,
    hlcTs: 1,
    hlcCount: 0,
    authorMemberId: author,
    type: "text",
    body: "안녕하세요",
    state: "sent",
    createdAtMs: 1000,
  };
}

function sessionValue(): SessionContextValue {
  return {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: {
        id: ME,
        workspaceId: WS,
        kind: "human",
        displayName: "한지후",
        handle: "jihu",
      },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime: null,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

function wrap(node: ReactElement, client: QueryClient): ReactElement {
  return createElement(LocaleProvider, { locale: koLocale, children: createElement(
    SessionProvider,
    { value: sessionValue() },
    createElement(
      OpenMemberProfileContext.Provider,
      { value: () => undefined },
      createElement(QueryClientProvider, { client }, node)
    )
  ) });
}

function mount(author: string): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  mountedRoot = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() => {
    mountedRoot?.render(
      wrap(
        createElement(MessageRow, {
          message: msg(author),
          startsGroup: true,
          directory: makeDirectory([
            roster(OTHER, "human", "김인턴", "intern-kim"),
            roster(AGENT, "agent", "그록", "grok"),
          ]),
        }),
        client
      )
    );
  });
  return host;
}

describe("메시지 이름 옆 「에이전트」 배지 제거 (#4065)", () => {
  it("에이전트 작성자 줄에 눈에 보이는 「에이전트」 배지가 없다", () => {
    const root = mount(AGENT);
    const visible = [...root.querySelectorAll("*")].filter(
      (el) => !el.closest(".sr-only") && el.children.length === 0
    );
    expect(visible.map((el) => el.textContent)).not.toContain("에이전트");
    expect(root.querySelector('[data-testid="row-avatar"]')?.getAttribute("data-avatar-kind")).toBe("agent");
  });

  it("에이전트임은 낭독 전용 낱말로 남는다", () => {
    const root = mount(AGENT);
    const sr = root.querySelector('[data-testid="row-agent-sr"]');
    expect(sr?.className).toContain("sr-only");
    expect(sr?.textContent).toContain("에이전트");
  });

  it("사람 작성자에는 낭독 낱말이 없다", () => {
    const root = mount(OTHER);
    expect(root.querySelector('[data-testid="row-agent-sr"]')).toBeNull();
  });
});

// #6826 (장면 K-10): 기본 신원(코메토)의 대화 줄 — 이름은 서버가 준 핸들을 지금 규칙대로(「@cometto」, 예외 0),
// 얼굴은 기본 밀도(32)에서 K6 배지, 화면 낭독은 얼굴을 읽지 않고 「에이전트」 낱말은 그대로다.
describe("기본 신원의 대화 줄 (#6826)", () => {
  const COMETTO = "00000000-0000-7000-8000-0000000006a1";
  function mountCometto(): HTMLElement {
    host = document.createElement("div");
    document.body.append(host);
    mountedRoot = createRoot(host);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() => {
      mountedRoot?.render(
        wrap(
          createElement(MessageRow, {
            message: msg(COMETTO),
            startsGroup: true,
            directory: makeDirectory([
              roster(OTHER, "human", "김인턴", "intern-kim"),
              { ...roster(COMETTO, "agent", "코메토", "cometto"), defaultIdentity: true, asleep: true },
            ]),
          }),
          client
        )
      );
    });
    return host;
  }

  it("이름 줄은 핸들이 아니라 이름, 얼굴은 배지, 낭독 낱말은 지금 그대로", () => {
    const root = mountCometto();
    expect(root.textContent).toContain("코메토");
    expect(root.textContent).not.toContain("@cometto");
    const face = root.querySelector('[data-testid="row-avatar"]');
    expect(face?.getAttribute("aria-hidden")).toBe("true");
    expect(face?.getAttribute("data-brand-face")).toBe("badge");
    expect(root.querySelector('[data-testid="row-agent-sr"]')?.textContent).toContain("에이전트");
  });
});

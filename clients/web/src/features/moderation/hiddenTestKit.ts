import { createElement, forwardRef, useImperativeHandle, type ReactElement, type Ref } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import type { Message, RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { BOT_NAME, MARK, ME_NAME, PEER_NAME, UNKNOWN } from "./fixtures/hiddenFixtureText";
import { HiddenContext, NO_HIDING, NOTHING_HIDDEN, useHidden, type HiddenReports } from "./hiddenContext";

// 가린 글의 시험 도구 (ADR-0241 D5). 신고한 글에 표식을 심고 화면 나무 전체(속성까지)에서 센다. 0을 단정하는 시험은 **같은 재료로 신고하지
// 않았을 때 표식이 보이는 것**도 함께 단정한다: 그러지 않으면 재료가 틀려도 초록이다.

export const WS = "00000000-0000-7000-8000-000000000001";
export const CH = "00000000-0000-7000-8000-000000000201";
export const ME = "00000000-0000-7000-8000-000000000101";
export const PEER = "00000000-0000-7000-8000-000000000102";
/** 신고된 글을 쓴 사람. */
export const LOUD = "00000000-0000-7000-8000-000000000103";
export const BOT = "00000000-0000-7000-8000-000000000104";
/** 에이전트에게 부탁한 사람. */
export const ASKER = "00000000-0000-7000-8000-000000000105";

export { MARK };

/** 화면 나무에 남은 표식. 찾은 낱말의 강조가 표식을 두 조각으로 나눠도 잡히게 이어 붙인 글자도 함께 본다. */
export function leaks(scope: Element | null = document.body): string[] {
  const seen = `${scope?.outerHTML ?? ""}${scope?.textContent ?? ""}`;
  return Object.values(MARK).filter((mark) => seen.includes(mark));
}

const T0 = 1_785_238_380_000;
/** 서버처럼 쓴 때가 앞에 적힌 번호(UUIDv7). */
export function messageId(seq: number): string {
  const hex = (T0 + seq * 60_000).toString(16).padStart(12, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8)}-7000-8000-${String(seq).padStart(12, "0")}`;
}

export function say(seq: number, authorMemberId: string, body: string | undefined, over: Partial<Message> = {}): Message {
  const createdAtMs = T0 + seq * 60_000;
  return { id: messageId(seq), channelId: CH, seq, hlcTs: createdAtMs, hlcCount: 0, authorMemberId, type: "text", body, state: "sent", createdAtMs, ...over };
}

/** 본문 · 링크 · 첨부에 모두 표식이 든 글. */
export const loud = (seq: number, over: Partial<Message> = {}): Message =>
  say(seq, LOUD, `${MARK.body} ${seq} ${MARK.link}`, {
    attachments: [{ id: messageId(900 + seq), messageId: messageId(seq), name: MARK.file, mime: "image/png", sizeBytes: 1200 } as never],
    ...over,
  });

const person = (id: string, displayName: string, handle: string, over: Partial<RosterMember> = {}): RosterMember => ({
  id, workspaceId: WS, kind: "human", status: "active", displayName, handle, role: "member", channelCount: 1, channelIds: [CH], capabilities: [], createdAtMs: 1, updatedAtMs: 1, ...over,
});
export const roster = [
  person(ME, ME_NAME, "haneul"),
  person(PEER, PEER_NAME, "yunjae"),
  person(LOUD, MARK.name, MARK.handle),
  person(BOT, BOT_NAME, "meetbot", { kind: "agent" }),
  person(ASKER, MARK.asker, "asker"),
];
export const directory = makeDirectory(roster);

/** `ids`를 신고한 사람의 값. */
export function hiding(ids: readonly string[], over: Partial<HiddenReports> = {}): HiddenReports {
  return {
    ...NO_HIDING,
    book: ids.length === 0 ? NOTHING_HIDDEN : { reported: new Set(ids.map((id) => id.toLowerCase())) },
    canReport: true, ...over,
  };
}

/** `people`를 차단한 사람의 값. 개인 에이전트까지 넣으려면 그 번호도 함께 넣는다. */
export function blocking(people: readonly string[], over: Partial<HiddenReports> = {}): HiddenReports {
  return hiding([], {
    book: { reported: new Set(), blocked: new Set(people.map((id) => id.toLowerCase())) },
    canBlock: true, blocks: people.map((id) => ({ memberId: id.toLowerCase(), blockedAtMs: 1 })), ...over,
  });
}

export const session: SessionContextValue = {
  session: {
    accessToken: "access", refreshToken: "refresh", realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    member: { id: ME, workspaceId: WS, kind: "human", displayName: ME_NAME, handle: "haneul" },
  },
  workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
};

export const quietClient = () => new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });

/** 화면 하나를 제품과 같은 바깥(언어 · 읽기 · 세션 · 주소 · 신고 목록)으로 감싼다. */
export function within(
  node: ReactElement,
  { locale, value, client = quietClient(), route = "/", sessionValue = session }: {
    locale: AppLocale;
    value: HiddenReports;
    client?: QueryClient;
    route?: string;
    sessionValue?: SessionContextValue;
  }
): ReactElement {
  return createElement(
    LocaleProvider,
    { locale, children: createElement(
      QueryClientProvider,
      { client },
      createElement(
        SessionProvider,
        { value: sessionValue },
        createElement(
          MemoryRouter,
          { initialEntries: [route] },
          createElement(OpenMemberProfileContext.Provider, { value: () => undefined }, createElement(HiddenContext.Provider, { value }, node))
        )
      )
    ) }
  );
}

/** 가상 목록 대신 모든 줄을 그대로 그린다(`react-virtuoso`의 자리). */
export const FlatVirtuoso = forwardRef(function FlatVirtuoso(
  props: { data: { key: string }[]; itemContent: (index: number, item: { key: string }) => ReactElement },
  ref: Ref<{ scrollToIndex: () => void }>
) {
  useImperativeHandle(ref, () => ({ scrollToIndex: () => undefined }));
  return createElement("div", { "data-testid": "timeline-virtuoso" }, props.data.map((item, index) => createElement("div", { key: item.key }, props.itemContent(index, item))));
});

/** 그 자리가 신고 목록을 아는지 적는 대역: 공급자 안에서 답을 기다리면 「모름」, 바깥이면 0이다. */
export function Knows(name: string) {
  return function KnowsReports() {
    const { book } = useHidden();
    return createElement("output", { "data-testid": `knows-${name}` }, book === null ? UNKNOWN : book.reported.size);
  };
}

/** jsdom에 없는 것들. */
export function installDom(): void {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(HTMLElement.prototype, "offsetParent", { configurable: true, get() { return (this as HTMLElement).parentElement; } });
  HTMLElement.prototype.scrollIntoView = () => undefined;
  HTMLElement.prototype.hasPointerCapture = () => false;
  HTMLElement.prototype.setPointerCapture = () => undefined;
  HTMLElement.prototype.releasePointerCapture = () => undefined;
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
  window.matchMedia = ((media: string) => ({
    matches: media.includes("prefers-reduced-motion"), media, onchange: null,
    addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false,
  })) as never;
}

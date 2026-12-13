// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel, Message, SentPlace, SentPlacesResponse } from "@momo/core/lib/api";
import type { MessageNewEvent } from "@momo/core/lib/realtimeEvents";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { LocaleContext } from "@/i18n/localeContext";
import { createAppLocale } from "@/i18n/localeStore";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { RealtimeHandle } from "@/lib/realtime";
import { SentPlacesCards, sentPlaceHref } from "./SentPlacesCards";
import { ThreadPanel } from "./ThreadPanel";

const api = vi.hoisted(() => ({ replies: vi.fn(), sent: vi.fn() }));
vi.mock("@momo/core/lib/api", async (orig) => ({ ...(await orig<typeof import("@momo/core/lib/api")>()), fetchThreadReplies: api.replies, fetchSentPlaces: api.sent }));
vi.mock("./MessageRow", () => ({ MessageRow: ({ message }: { message: Message }) => <div data-testid="timeline-message" data-message-id={message.id}>{message.body}</div> }));
vi.mock("./ThreadComposer", () => ({ ThreadComposer: () => null }));

const CH = "00000000-0000-7000-8000-000000000010";
const CH_EN = "00000000-0000-7000-8000-000000000011";
const CH_SECRET = "00000000-0000-7000-8000-000000000099";
const channels = [
  { id: CH, workspaceId: "ws", kind: "public", name: "배포공지", slug: "deploy" } as Channel,
  { id: CH_EN, workspaceId: "ws", kind: "public", name: "deploy", slug: "deploy" } as Channel,
  { id: CH_SECRET, workspaceId: "ws", kind: "private", name: "비밀임원방", slug: "secret" } as Channel,
];
const dir = makeDirectory([
  { id: "human", workspaceId: "ws", kind: "human", status: "active", role: "member", displayName: "도현", handle: "dohyun", channelCount: 1, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0 },
  { id: "bot", workspaceId: "ws", kind: "agent", status: "active", role: "member", displayName: "에이전트", handle: "bot", channelCount: 1, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0 },
] as never);
const koLocale = await koreanLocaleForTest();
const enLocale = await createAppLocale(
  { readPreference: () => "en-US", writePreference: () => undefined, readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }) },
  { loadCatalog: async () => enCatalog, applyLang: () => undefined }
);
const ready = (id: string, extra: Partial<SentPlace> = {}): SentPlace => ({ state: "ready", channelId: CH, messageId: id, seq: 7, excerpt: "배포 끝났어요", messageType: "text", createdAtMs: 1_753_400_000_000, ...extra });

beforeEach(() => { api.replies.mockReset(); api.sent.mockReset(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("SentPlacesCards (참조 ⑤-4)", () => {
  it("한 장 · 3장 + 「+n」 · 사진/파일/이모티콘 낱말 · 앱 안 경로만 + 긁어 복사 가능", () => {
    const places = [ready("m1", { rootId: "R1" }), ready("m2", { excerpt: "", messageType: "text" }), ready("m3", { excerpt: "", messageType: "artifact" }), ready("m4", { excerpt: ":party_parrot:" })];
    render(<LocaleContext.Provider value={koLocale}><SentPlacesCards entry={{ places, more: 2 }} channels={channels} directory={dir} /></LocaleContext.Provider>);
    expect(screen.getAllByTestId("sent-place-card")).toHaveLength(3);
    expect(screen.getByTestId("sent-places-more").textContent).toBe("+3");
    expect(screen.getByTestId("sent-places").className).toContain("max-w-sent-place-card");
    expect(screen.getAllByTestId("sent-place-open")[0]!.getAttribute("href")).toBe(`#/c/${CH}?msg=m1&seq=7&thread=r1`);
    expect(screen.getAllByText("#배포공지에 보냈어요")).toHaveLength(3);
    expect(screen.getByText("사진")).toBeTruthy();
    expect(screen.getByText("파일")).toBeTruthy();
    cleanup();
    render(<LocaleContext.Provider value={koLocale}><SentPlacesCards entry={{ places: [ready("m4", { excerpt: ":party_parrot:" }), { state: "deleted", channelId: CH }], more: 0 }} channels={channels} directory={dir} /></LocaleContext.Provider>);
    expect(screen.getByText("이모티콘")).toBeTruthy();
    expect(screen.getByText("삭제된 메시지")).toBeTruthy();
    expect(sentPlaceHref({ state: "deleted", channelId: CH })).toBeNull();
  });

  it("볼 수 없는 보낸 곳은 이름 · 발췌 · 시각 · 글 보기 0(답이 잘못 실어도 숨김, I11)", () => {
    const leaked = { state: "hidden", channelId: CH_SECRET, messageId: "m-secret", seq: 99, excerpt: "극비발췌", createdAtMs: 1_753_400_000_000 } as SentPlace;
    const { container } = render(<LocaleContext.Provider value={koLocale}><SentPlacesCards entry={{ places: [leaked], more: 0 }} channels={channels} directory={dir} /></LocaleContext.Provider>);
    const card = screen.getByTestId("sent-place-card");
    expect(card.textContent).toBe("볼 수 없는 대화");
    expect(container.innerHTML).not.toContain("비밀임원방");
    expect(container.innerHTML).not.toContain("극비발췌");
    expect(container.innerHTML).not.toContain("m-secret");
    expect(card.querySelectorAll("a, button")).toHaveLength(0);
  });

  it("영어 화면에 한글 0", () => {
    const { container } = render(<LocaleContext.Provider value={enLocale}><SentPlacesCards entry={{ places: [ready("m1", { channelId: CH_EN, excerpt: "Deploy done" }), { state: "hidden" }], more: 1 }} channels={channels} directory={dir} /></LocaleContext.Provider>);
    expect(container.textContent).not.toMatch(/[\uAC00-\uD7A3]/);
    expect(screen.getByTestId("sent-places").getAttribute("aria-label")).not.toMatch(/[\uAC00-\uD7A3]/);
  });

  it("스레드 열 때 + 새 글 올 때만 다시 읽고(폴링 0), 서버 빈 답이면 카드 0 · 마지막 에이전트 답 아래에 덧붙여 자리 이동 0", async () => {
    let handlers!: Parameters<RealtimeHandle["subscribeChannel"]>[2];
    const realtime = { subscribeChannel: (_w: string, _c: string, h: typeof handlers) => { handlers = h; return () => undefined; } } as unknown as RealtimeHandle;
    const root = { id: "req-1", channelId: "c1", seq: 1, authorMemberId: "human", type: "text", body: "공지해 줘", state: "sent", createdAtMs: 1, hlcTs: 1, hlcCount: 0 } as Message;
    const a1 = { ...root, id: "a1", rootId: "req-1", seq: 2, authorMemberId: "bot", body: "올리는 중" } as Message;
    const a2 = { ...root, id: "a2", rootId: "req-1", seq: 3, authorMemberId: "bot", body: "보냈어요" } as Message;
    let current = [a1, a2];
    let resolveSent!: (value: SentPlacesResponse) => void;
    api.replies.mockImplementation(async () => ({ messages: current }));
    api.sent.mockImplementationOnce(() => new Promise<SentPlacesResponse>((r) => { resolveSent = r; })).mockResolvedValueOnce({ sent: { "req-1": { places: [ready("m1")], more: 0 } } });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(<LocaleContext.Provider value={koLocale}><QueryClientProvider client={client}><ThreadPanel workspaceId="ws" channelId="c1" root={root} directory={dir} channels={channels} realtime={realtime} onClose={() => undefined} /></QueryClientProvider></LocaleContext.Provider>);
    await waitFor(() => expect(api.sent).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("sent-places")).toBeNull();
    await act(async () => { resolveSent({ sent: { "req-1": { places: [], more: 0 } } }); });
    expect(screen.queryByTestId("sent-places")).toBeNull();
    current = [a1, a2, { ...a2, id: "a3", seq: 4, body: "추가 답" }];
    act(() => handlers.onMessage({ type: "message.new", v: 1, ts: 2, seq: 4, payload: { id: "a3", root_id: "req-1", channel_id: "c1" } } as MessageNewEvent));
    await waitFor(() => expect(api.sent).toHaveBeenCalledTimes(2));
    const box = await screen.findByTestId("sent-places");
    expect(box.previousElementSibling?.getAttribute("data-message-id")).toBe("a3");
  });
});

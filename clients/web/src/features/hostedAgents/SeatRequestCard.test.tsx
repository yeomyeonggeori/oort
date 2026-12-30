// @vitest-environment jsdom
import { createElement, forwardRef, type ReactElement } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import type { HostedSeatListResult, HostedSeatRequestStatus } from "@momo/core/features/hostedAgents/seatRequest";
import { makeDirectory, type Directory } from "@momo/core/features/workspace/directory";
import type { Message } from "@momo/core/lib/api";
import { MemoryRouter } from "react-router-dom";
import { Timeline } from "@/features/timeline/Timeline";
import { isRowlessSystemMessage } from "@/features/timeline/systemLineRows";

// #7204 (시안 E-1a5 · 2판 T-10): 채널의 「추가 요청」 카드를 진짜 `Timeline`으로 그린다.
// 서버 카드 글 · 내 요청 읽기는 엔진 트랙에만 있어 코어 읽기 함수를 목으로 바꾼다(runtime-unverified).
// 카드 props 는 서버 글자 그대로 적는다 — 코어 상수를 가져다 쓰면 출처 글자를 바꿔도 이 시험이 초록이다.
const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-4000-8000-0000000000e1";
const OTHER = "00000000-0000-4000-8000-0000000000e2";
const AGENT = "00000000-0000-4000-8000-0000000000d1";
const CONN = "00000000-0000-4000-8000-0000000000c1";
const SEAT = "00000000-0000-4000-8000-0000000000b1";
const api = vi.hoisted(() => ({ own: vi.fn(), eligible: false }));
vi.mock("@/features/inbox/useWorkConfirmations", () => ({
  useWorkConfirmations: () => ({ seats: api.eligible ? [{ seatRequestId: SEAT }] : [] }),
}));
vi.mock("@momo/core/features/hostedAgents/api", async (orig) => ({
  ...(await orig<typeof import("@momo/core/features/hostedAgents/api")>()),
  listOwnHostedAgentSeatRequests: api.own,
}));
vi.mock("react-virtuoso", () => ({
  Virtuoso: forwardRef(function MockVirtuoso(props: { data: { key: string }[]; itemContent: (index: number, item: { key: string }) => ReactElement }, _ref) {
    return createElement("div", null, props.data.map((item, index) => createElement("div", { key: item.key }, props.itemContent(index, item))));
  }),
}));
vi.mock("@/features/timeline/MessageRow", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/timeline/MessageRow")>()),
  DayDivider: () => null,
  RecoveryDivider: () => null,
  UnreadDivider: () => null,
  MessageRow: ({ message }: { message: Message }) => <div data-testid="timeline-message" data-message-id={message.id} />,
}));

const people = makeDirectory([
  { id: ME, displayName: "사용자", handle: "me", kind: "human" },
  { id: OTHER, displayName: "동료", handle: "peer", kind: "human" },
  { id: AGENT, displayName: "도우미", handle: "helper", kind: "agent" },
] as never);
function cardMessage(props: Record<string, unknown> = {}): Message {
  return {
    id: "seat-card", channelId: "channel", seq: 1, hlcTs: 1, hlcCount: 0, authorMemberId: ME, type: "system",
    body: "server sentence", state: "sent", createdAtMs: 1,
    props: { source: "server.hosted_seat_request.v1", seat_request_id: SEAT, connection_id: CONN, agent_member_id: AGENT, requested_by_member_id: ME, has_guests: false, ...props },
  } as Message;
}
const rowOf = (status: HostedSeatRequestStatus, seatRequestId = SEAT) => ({ seatRequestId, channelId: "channel", status, requestedAt: "2026-12-13T00:00:00Z", decidedAt: null });
const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const flush = () => act(async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setTimeout(r, 0)); });

async function mount(viewer: string, message = cardMessage(), directory: Directory = people) {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } });
  const session = { session: { member: { id: viewer, workspaceId: WS } }, workspaceId: WS } as unknown as SessionContextValue;
  const ko = await koreanLocale();
  render(
    <LocaleProvider locale={ko}>
    <QueryClientProvider client={client}>
      <SessionProvider value={session}>
        <MemoryRouter><Timeline messages={[message]} directory={directory} status="ready" channelKind="public" channelName="general" canAddMember /></MemoryRouter>
      </SessionProvider>
    </QueryClientProvider>
    </LocaleProvider>
  );
  await flush();
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  api.eligible = false;
  api.own.mockReset().mockResolvedValue({ kind: "ok", requests: [rowOf("pending")] } satisfies HostedSeatListResult);
});
afterEach(() => cleanup());

describe("채널의 「추가 요청」 카드 (#7204)", () => {
  it("요청한 사람: 머리 · 상태 · 값 줄 · 꼬리, 목록은 카드의 연결 id 로 읽는다", async () => {
    await mount(ME);
    expect(api.own).toHaveBeenCalledWith(WS, CONN);
    expect(q("timeline-message")).toBeNull();
    expect(q("seat-request-card")?.dataset.viewer).toBe("requester");
    expect(q("seat-request-headline")?.textContent).toBe("도우미를 이 채널에 추가해 달라고 요청했어요");
    expect(q("seat-request-status")?.textContent).toBe("승인 기다리는 중");
    expect(q("seat-request-agent")?.textContent).toContain("도우미 @helper");
    expect(q("seat-request-callers")?.textContent).toContain("처음에는 나만");
    expect(q("seat-request-tail")?.textContent).toBe("내 요청은 내가 승인할 수 없어요. 이 채널의 다른 공간 관리자가 결정해요.");
    expect(q("seat-request-guests")).toBeNull();
  });

  it("요청한 사람: 상태는 요청 id 로 짝지은 줄의 것이다(같은 연결의 다른 요청 줄은 읽지 않음)", async () => {
    api.own.mockResolvedValue({ kind: "ok", requests: [rowOf("declined", "00000000-0000-4000-8000-0000000000b9"), rowOf("approved")] });
    await mount(ME);
    expect(q("seat-request-status")?.dataset.status).toBe("approved");
    expect(q("seat-request-status")?.textContent).toBe("승인됨");
  });

  it("그 밖의 사람: 상태 칸이 없고 내 요청 목록을 읽지 않는다, 머리 · 꼬리는 그 사람의 문장", async () => {
    await mount(OTHER, cardMessage({ has_guests: true }));
    expect(api.own).not.toHaveBeenCalled();
    expect(q("seat-request-card")?.dataset.viewer).toBe("other");
    expect(q("seat-request-status")).toBeNull();
    expect(q("seat-request-status-loading")).toBeNull();
    expect(q("seat-request-headline")?.textContent).toBe("사용자 님이 도우미를 이 채널에 추가하려고 해요");
    expect(q("seat-request-callers")?.textContent).toContain("처음에는 사용자 님만");
    expect(q("seat-request-tail")?.textContent).toBe("공간 관리자가 결정해요.");
    expect(q("seat-request-card")!.querySelector("a, button")).toBeNull();
    expect(q("seat-request-guests")?.textContent).toBe("게스트가 있는 채널이에요.");
  });

  it("판정에 맞지 않는 글(출처 글자가 다름)은 지금처럼 일반 행이다", async () => {
    expect(isRowlessSystemMessage(cardMessage()), "카드 다음 글은 새 묶음").toBe(true);
    expect(isRowlessSystemMessage(cardMessage({ source: "server.hosted_seat_request.v2" }))).toBe(false);
    await mount(ME, cardMessage({ source: "server.hosted_seat_request.v2" }));
    expect(q("seat-request")).toBeNull();
    expect(q("timeline-message")).not.toBeNull();
    expect(api.own).not.toHaveBeenCalled();
  });

  it("불러오는 중은 상태 칸 자리만 지키고, 못 읽으면 상태 칸 없이 값 줄만 선다", async () => {
    api.own.mockReturnValue(new Promise(() => undefined));
    await mount(ME);
    expect(q("seat-request-status-loading")).not.toBeNull();
    expect(q("seat-request-status")).toBeNull();
    cleanup();
    api.own.mockReset().mockResolvedValue({ kind: "failed", status: 500 });
    await mount(ME);
    expect(q("seat-request-status-loading")).toBeNull();
    expect(q("seat-request-status")).toBeNull();
    expect(q("seat-request-scope")?.textContent).toContain("이 채널에서 허용한 범위만 읽어요");
  });

  it("받은편지함에 있는 요청만 해당 줄로 이동하며 카드에서는 결정할 수 없다", async () => {
    api.eligible = true;
    await mount(OTHER);
    expect(q("seat-request-card")!.querySelector("a")?.getAttribute("href")).toBe(`/inbox?filter=task&seat=${SEAT}`);
    expect(q("seat-request-card")!.querySelector("button")).toBeNull();
  });

  it.each([ME, OTHER])("카드 갱신은 늦은 대기 목록보다 우선한다 (%s)", async viewer => {
    api.eligible = true;
    await mount(viewer, cardMessage({status: "declined"}));
    expect(q("seat-request-status")?.textContent).toBe("거부됨");
    expect(q("seat-request-tail")).toBeNull();
    expect(q("seat-request-card")!.querySelector("a, button")).toBeNull();
  });

  it("명부에 이름이 없으면 대체 이름을 쓰고 빈 이름표 · 빈 핸들을 그리지 않는다", async () => {
    const refresh = vi.spyOn(QueryClient.prototype, "refetchQueries");
    await mount(OTHER, cardMessage(), makeDirectory([{ id: OTHER, displayName: "동료", handle: "peer", kind: "human" }] as never));
    const card = q("seat-request-card")!;
    expect(card.textContent).not.toContain(" @");
    for (const label of card.querySelectorAll("dt")) expect(label.textContent?.trim()).not.toBe("");
    expect(q("seat-request-agent")?.textContent).not.toContain("꺼진");
    expect(refresh.mock.calls.filter(([filters]) => filters?.queryKey?.[0] === "roster")).toHaveLength(1);
    refresh.mockRestore();
    expect(q("seat-request-requester")?.textContent).toBe("요청한 사람나간 멤버");
  });
});

// @vitest-environment jsdom

import { act, createElement, forwardRef, useImperativeHandle, type ReactElement, type Ref } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "@/lib/coreHost";
import type { AgentRunProgress, Message, RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { resetRunProgress, startRunProgress } from "@/features/agents/agentRunProgressStore";
import { systemLineSelector } from "@/features/inbox/anchor";
import { ConnectionContext } from "@/features/common/connectionContext";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { connectionScene } from "@/testing/connectionViews";
import { koreanLocale } from "@/testing/koLocale";
import { resetSettledApprovalsForTest } from "./settledApprovals";
import { Timeline } from "./Timeline";

// =============================================================================
// 대화에 에이전트를 부르는 요청 (#8126, ADR-0217): 상자가 아니라 가운데의 줄 하나. 진짜 `Timeline`을 그려(가상 목록만 가짜) 서버가 보내는
// 모양 그대로의 카드가 어떻게 서는지, 누가 무엇을 누를 수 있는지, 상자가 어느 길로도 돌아오지 않는지 잰다. 문장의 표는 코어 시험이 잰다.
// =============================================================================

const scroll = vi.hoisted(() => ({ initial: undefined as unknown }));
vi.mock("react-virtuoso", () => ({
  Virtuoso: forwardRef(function MockVirtuoso(
    props: { data: { kind: string; key: string }[]; itemContent: (index: number, item: { kind: string; key: string }) => ReactElement; initialTopMostItemIndex?: unknown },
    ref: Ref<{ scrollToIndex: (opts: unknown) => void }>
  ) {
    scroll.initial = props.initialTopMostItemIndex;
    useImperativeHandle(ref, () => ({ scrollToIndex: () => undefined }));
    return createElement("div", { "data-testid": "timeline-virtuoso" }, props.data.map((item, index) => createElement("div", { key: item.key }, props.itemContent(index, item))));
  }),
}));
vi.mock("@/features/reminders/RemindDialog", () => ({ RemindDialog: () => null }));
vi.mock("@/features/emoji/EmojiPickerDialog", () => ({ EmojiPickerDialog: () => null }));

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const [WS, CH, CALLER, ASKED, THIRD, COM, RUN] = [1, 2, 11, 12, 13, 21, 31].map(id) as [string, string, string, string, string, string, string];
const T = 1_700_000_000_000;
const HOUR = 3_600_000;

const member = (memberId: string, displayName: string, kind: "human" | "agent" = "human"): RosterMember => ({
  id: memberId, workspaceId: WS, kind, status: "active", displayName, handle: displayName, role: "member", channelCount: 1, channelIds: [CH], capabilities: [], createdAtMs: 1, updatedAtMs: 1,
});
const directory = makeDirectory([member(CALLER, "정하윤"), member(ASKED, "윤서"), member(THIRD, "문태경"), member(COM, "코메토", "agent")]);

let seq = 0;
const row = (over: Partial<Message>): Message => {
  seq += 1;
  return { id: id(900 + seq), channelId: CH, seq, hlcTs: T + seq, hlcCount: 0, authorMemberId: CALLER, type: "text", body: `글 ${seq}`, state: "sent", createdAtMs: T + seq * 1000, ...over };
};
const card = (over: { target?: string; status?: string; admission?: string | null; superseded?: string } = {}): Message => {
  const { target = ASKED, status = "pending", admission = "0199dddd-0000-7000-8000-000000000001", superseded } = over;
  return row({
    type: "approval_request", body: "코메토 들이기 허락을 기다려요",
    props: {
      approval_id: id(5000 + seq), run_id: RUN, action_type: "workspace_action", status, title: "에이전트를 이 대화에 들이기", summary: "모두 허락하면 들어와요.",
      expires_at_ms: Date.now() + (status === "expired" ? -HOUR : HOUR), origin: "dm_agent_admission", target_member_id: target, decision_mode: "open",
      ...(admission === null ? {} : { dm_admission_id: admission, agent_member_id: COM, requested_by: CALLER, waiting_member_ids: [target] }),
      ...(superseded ? { superseded_by: superseded } : {}),
      action: { id: "dm.agent.admit", title: "에이전트 들이기", required_role: "dm_participant", target_member_id: target, rows: [{ label: "에이전트", value: "코메토 (@코메토)" }, { label: "읽는 범위", value: "들어온 뒤의 글" }] },
    },
  });
};

const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let ko: AppLocale;
let calls: { url: string; body: unknown }[] = [];
let answer: () => Response;
let stop: (() => void) | null = null;
beforeAll(async () => {
  ko = await koreanLocale();
  env.IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView = () => undefined;
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
});
beforeEach(() => {
  calls = [];
  answer = () => new Response("{}", { status: 200 });
  resetSettledApprovalsForTest();
  vi.stubGlobal("matchMedia", (media: string) => ({ matches: false, media, addEventListener: () => undefined, removeEventListener: () => undefined }));
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (init?.method !== "POST") return new Response("{}", { status: 404 });
    calls.push({ url: String(url), body: init.body ? JSON.parse(String(init.body)) : null });
    return answer();
  });
});
afterEach(() => {
  cleanup();
  stop?.();
  stop = null;
  resetRunProgress();
  vi.unstubAllGlobals();
});

function draw(viewer: string, messages: Message[], offline = false) {
  const session = {
    session: { accessToken: "a", refreshToken: "r", member: { id: viewer, workspaceId: WS, kind: "human", displayName: "나", handle: "me" }, realtimeWebSocketUrl: "wss://example.test/ws" },
    workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
  } as unknown as SessionContextValue;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const actions = { myMemberId: viewer, onToggleReaction: vi.fn(), onTogglePin: vi.fn(), onEditMessage: vi.fn(), onDeleteMessage: vi.fn() };
  const tree = createElement(Timeline, { messages, directory, actions, channelKind: "dm" } as never);
  return render(
    createElement(LocaleProvider, {
      locale: ko,
      children: createElement(QueryClientProvider, { client }, createElement(MemoryRouter, null, createElement(SessionProvider, { value: session },
        createElement(OpenMemberProfileContext.Provider, { value: () => undefined },
          createElement(ConnectionContext.Provider, { value: connectionScene(offline ? "deviceOffline" : "unknown") }, tree))))),
    })
  );
}
const lines = () => screen.queryAllByTestId("agent-call-line");
const text = (at = 0) => within(lines()[at]!).getByTestId("agent-call-text").textContent;
/** 상자의 어떤 조각도 없다: 카드 · 자세히 · 접은 값 · 남은 시간 · 결정 창으로 가는 단추. */
const noBox = () => {
  expect(screen.queryByTestId("agent-card")).toBeNull();
  expect(document.querySelector("details, summary")).toBeNull();
  expect(document.body.textContent).not.toMatch(/자세히|외 \d+건|남음|열어서 결정|승인 시간이 지나서|승인 필요/);
};

describe("부르는 요청은 가운데의 줄이다", () => {
  it("부른 사람: 한 줄뿐이고 누를 것이 없다", () => {
    draw(CALLER, [row({}), card()]);
    expect(lines()).toHaveLength(1);
    expect(text()).toBe("코메토를 불렀어요 · 윤서 님의 승인을 기다려요");
    expect(within(lines()[0]!).queryAllByRole("button")).toHaveLength(0);
    noBox();
  });

  it("허락할 사람: 물음과 거부 · 승인. 승인하면 같은 자리가 「들어왔어요」로 바뀌고 초점이 그 줄에 남는다", async () => {
    const asked = card();
    draw(ASKED, [row({}), asked]);
    expect(text()).toBe("정하윤 님이 코메토를 부르고 싶어 해요");
    expect(screen.getByRole("group", { name: "코메토를 들여도 될까요?" })).toBeTruthy();
    expect(within(lines()[0]!).getAllByRole("button").map((button) => button.textContent)).toEqual(["거부", "승인"]);
    noBox();
    answer = () => new Response(JSON.stringify({ approval_id: asked.props?.approval_id, status: "approved" }), { status: 200 });
    fireEvent.click(screen.getByTestId("agent-call-approve"));
    await waitFor(() => expect(text()).toBe("코메토가 들어왔어요"));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain(`/approvals/${String(asked.props?.approval_id)}/decision`);
    expect(calls[0]?.body).toMatchObject({ approve: true });
    expect(within(lines()[0]!).queryAllByRole("button")).toHaveLength(0);
    expect(lines()[0]!.contains(document.activeElement)).toBe(true);
  });

  it("거부 뒤: 한 줄이고 누구에게도 「다시 요청」이 없다", () => {
    for (const [viewer, said] of [[CALLER, "윤서 님이 코메토 부르기를 거부했어요"], [ASKED, "코메토 부르기를 거부했어요"]] as const) {
      draw(viewer, [row({}), card({ status: "rejected" })]);
      expect(text()).toBe(said);
      expect(within(lines()[0]!).queryAllByRole("button")).toHaveLength(0);
      noBox();
      cleanup();
    }
  });

  it("들어온 뒤: 카드와 「들어왔어요」 줄이 같은 말을 두 번 하지 않는다", () => {
    draw(CALLER, [row({}), card({ status: "approved" }), row({ type: "system", authorMemberId: ASKED, body: "코메토가 들어왔어요 · 이후 대화를 봐요", props: { kind: "dm_agent_membership", event: "joined", agent_member_id: COM } }), row({ authorMemberId: COM })]);
    expect(document.body.textContent?.match(/들어왔어요/g)).toHaveLength(1);
    expect(screen.getAllByTestId("system-line")).toHaveLength(1);
    noBox();
  });

  it("셋이 하는 대화: 카드가 둘이어도 줄은 하나이고, 저마다 제 승인에 답한다", () => {
    const both = [row({}), card(), card({ target: THIRD })];
    draw(CALLER, both);
    expect(lines().map((_, i) => text(i))).toEqual(["코메토를 불렀어요 · 윤서 님 외 1명의 승인을 기다려요"]);
    cleanup();
    draw(THIRD, both);
    expect(lines()).toHaveLength(1);
    fireEvent.click(screen.getByTestId("agent-call-reject"));
    expect(calls[0]?.url).toContain(String(both[2]!.props?.approval_id));
  });

  it("인박스와 알림이 그 글로 데려오면 이 줄에 닿는다", () => {
    const asked = card();
    draw(ASKED, [row({}), asked]);
    expect(document.querySelector(systemLineSelector(asked.id))?.contains(lines()[0]!)).toBe(true);
  });

  it("오프라인이면 단추 대신 까닭이 선다", () => {
    draw(ASKED, [row({}), card()], true);
    expect(screen.getByTestId("agent-call-offline").textContent).toContain("오프라인");
    expect(within(lines()[0]!).queryAllByRole("button")).toHaveLength(0);
  });
});

describe("다시 요청", () => {
  it("만료되면 부른 사람만 같은 줄에서 다시 요청하고, 보낸 뒤에는 단추가 물러난다", async () => {
    draw(CALLER, [row({}), card({ status: "expired" })]);
    expect(text()).toBe("코메토 부르기에 답이 없어 만료됐어요");
    const again = screen.getByTestId("agent-call-again");
    expect(again.textContent).toBe("다시 요청");
    answer = () => new Response(JSON.stringify({ status: "waiting", created: true, agentMemberId: COM, request: null }), { status: 201 });
    fireEvent.click(again);
    fireEvent.click(again);
    await waitFor(() => expect(screen.queryByTestId("agent-call-again")).toBeNull());
    expect(calls.map((call) => call.url.replace(/^.*\/v1/, "/v1"))).toEqual([`/v1/workspaces/${WS}/channels/${CH}/dm-agent-requests/0199dddd-0000-7000-8000-000000000001/again`]);
    noBox();
    cleanup();
    draw(ASKED, [row({}), card({ status: "expired" })]);
    expect(text()).toBe("코메토 부르기가 시간이 지나 만료됐어요");
    expect(within(lines()[0]!).queryAllByRole("button")).toHaveLength(0);
  });

  it("그 길이 없는 옛 서버에서는 단추가 서지 않는다", () => {
    draw(CALLER, [row({}), card({ status: "expired", admission: null })]);
    expect(text()).toBe("코메토 부르기에 답이 없어 만료됐어요");
    expect(screen.queryByTestId("agent-call-again")).toBeNull();
  });

  it("안 되면 까닭을 말하고 단추는 남는다. 이미 새 요청이 섰으면 할 말이 없다", async () => {
    draw(CALLER, [row({}), card({ status: "expired" })]);
    const refuse = (code: string) => () => new Response(JSON.stringify({ error: { code, message: "no" } }), { status: 409 });
    answer = refuse("dm_agent_request_limit");
    fireEvent.click(screen.getByTestId("agent-call-again"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("횟수를 다 썼어요"));
    answer = refuse("dm_agent_request_waiting");
    fireEvent.click(screen.getByTestId("agent-call-again"));
    await waitFor(() => expect(screen.queryByTestId("agent-call-again")).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("다시 요청한 지난 부름은 접히고 새 부름만 선다", () => {
    draw(CALLER, [row({}), card({ status: "expired", superseded: "next" }), card({ admission: "next" })]);
    expect(lines().map((_, i) => text(i))).toEqual(["코메토를 불렀어요 · 윤서 님의 승인을 기다려요"]);
  });
});

it("허락을 기다리는 실행은 부른 글 아래에 상태나 장으로 다시 서지 않는다", async () => {
  const asking = row({ body: "@코메토 정리해 줘" });
  const run = {
    id: RUN, channelId: CH, agentMemberId: COM, status: "awaiting_approval", phase: "awaiting_approval", triggerMessageId: asking.id, createdAtMs: Date.now() - 60_000, updatedAtMs: Date.now(),
  } as unknown as AgentRunProgress;
  await act(async () => {
    stop = startRunProgress({ workspaceId: WS, channelIds: [CH], realtime: null, fetchProgress: async () => [run] });
    draw(CALLER, [asking, card()]);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(screen.queryByTestId("request-card")).toBeNull();
  expect(screen.queryAllByTestId("message-run-status-slot").map((slot) => slot.textContent).join("")).toBe("");
  expect(text()).toBe("코메토를 불렀어요 · 윤서 님의 승인을 기다려요");
});

it("글 없이 부르면 대화에 한 줄뿐이다: 서버의 「불렀어요」 줄과 카드의 줄이 겹치지 않는다", () => {
  const invited = row({ type: "system", body: "정하윤님이 코메토를 이 대화에 부르고 싶어 해요", props: { kind: "agent_invited", actor_member_id: CALLER, agent_member_id: COM } });
  draw(CALLER, [row({}), invited, card()]);
  expect(document.body.textContent?.match(/불렀어요/g)).toHaveLength(1);
  expect(lines()).toHaveLength(1);
});

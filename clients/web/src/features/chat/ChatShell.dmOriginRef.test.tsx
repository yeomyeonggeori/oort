// @vitest-environment jsdom

import {
  act,
  createElement,
  forwardRef,
  useImperativeHandle,
  type ReactElement,
  type Ref,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@momo/core/lib/api";
import type { Channel, Message, RosterMember } from "@momo/core/lib/api";
import type { ResolvedMessageRef } from "@momo/core/features/timeline/originRef";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { emptyTimeline } from "@momo/core/features/timeline/model";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { LocaleContext } from "@/i18n/localeContext";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import type { AppLocale } from "@/i18n/localeStore";
import { ChatShell } from "./ChatShell";

const WS = "00000000-0000-7000-8000-000000000001";
const CH_PUB = "00000000-0000-7000-8000-000000000003";
const CH_DM = "00000000-0000-7000-8000-000000000005";
const ME = "00000000-0000-7000-8000-000000000101";
const PEER = "00000000-0000-7000-8000-000000000102";
const AGENT = "00000000-0000-7000-8000-000000000103";
const STUB_1_ID = "00000000-0000-7000-8000-000000000201";
const STUB_2_ID = "00000000-0000-7000-8000-000000000202";
const STUB_3_ID = "00000000-0000-7000-8000-000000000203";
const STUB_1 = { id: STUB_1_ID, role: "origin" as const, kind: "message" as const, ordinal: 0 };
const STUB_2 = { id: STUB_2_ID, role: "origin" as const, kind: "message" as const, ordinal: 0 };
const STUB_3 = { id: STUB_3_ID, role: "origin" as const, kind: "message" as const, ordinal: 0 };

vi.mock("@/features/reminders/RemindDialog", () => ({ RemindDialog: () => null }));
vi.mock("@/features/emoji/EmojiPickerDialog", () => ({ EmojiPickerDialog: () => null }));
vi.mock("@/features/sidebar/dmRevival", () => ({ useDmRevival: () => () => undefined }));
vi.mock("@/features/sidebar/goneUnreadVerdicts", () => ({ useGoneUnreadVerdicts: () => new Map<string, string>() }));
vi.mock("@/features/agents/AgentLivenessLabel", () => ({ AgentLivenessLabel: () => null }));
vi.mock("@/features/chat/usePersonalCall", () => ({
  usePersonalCall: () => ({ planFor: () => null, notice: null, retry: () => undefined, dismiss: () => undefined, clear: () => undefined }),
}));
vi.mock("@/features/chat/useTyping", () => ({ useTypingReceive: () => undefined }));
vi.mock("@/features/channels/useCreateChannel", () => ({ useOpenCreateChannel: () => () => undefined }));
vi.mock("@/features/channels/useAddChannelMember", () => ({ useOpenAddChannelMember: () => () => undefined }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));
vi.mock("@/features/agents/workLogStore", () => ({ useWorkPanelTarget: () => null, closeWorkPanel: () => undefined }));
vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));
vi.mock("@/features/chat/Composer", () => ({ Composer: () => createElement("textarea", { "data-testid": "composer-input" }) }));
vi.mock("@/features/hostedAgents/FirstMentionOnboarding", () => ({ FirstMentionOnboarding: () => null }));
vi.mock("@/features/huddles/HuddleHeaderControl", () => ({
  HuddleHeaderState: ({ children }: { children: (huddle: null) => ReactElement }) => children(null),
  HuddleHeaderControl: () => null,
  HuddleHeaderBanner: () => null,
}));
vi.mock("@/features/timeline/PinListMenu", () => ({ PinListMenu: () => null }));
vi.mock("@/features/chat/ChannelHeaderMenu", () => ({ ChannelHeaderMenu: () => null }));
vi.mock("@/features/timeline/LongPressHint", () => ({ LongPressHint: () => null }));
vi.mock("@/features/work/WorkPanel", () => ({ WorkPanel: () => null }));
vi.mock("@/features/capabilities/useSurfaceProvided", () => ({
  useSurfaceProvided: () => false,
  useSurfaceProvidedWhileOpen: () => false,
  useSurfaceProvidedPredicate: () => () => false,
  useWorkHostPresence: () => "absent",
}));
vi.mock("@/features/work/TerminalDock", () => ({ TerminalDock: () => null }));
vi.mock("@/features/timeline/ThreadComposer", () => ({ ThreadComposer: () => null }));
vi.mock("@/features/timeline/ThreadFollowButton", () => ({ ThreadFollowButton: () => null }));

vi.mock("react-virtuoso", () => ({
  Virtuoso: forwardRef(function MockVirtuoso(
    props: {
      data: { kind: string; key: string }[];
      itemContent: (index: number, item: { kind: string; key: string }) => ReactElement;
    },
    ref: Ref<{ scrollToIndex: (opts: unknown) => void }>
  ) {
    useImperativeHandle(ref, () => ({ scrollToIndex: () => undefined }));
    return createElement(
      "div",
      { "data-testid": "timeline-virtuoso" },
      props.data.map((item, index) => createElement("div", { key: item.key }, props.itemContent(index, item)))
    );
  }),
}));

const rm = (id: string, displayName: string, handle: string, extra: Partial<RosterMember> = {}): RosterMember => ({
  id,
  workspaceId: WS,
  kind: "human",
  status: "active",
  displayName,
  handle,
  role: "owner",
  channelCount: 1,
  channelIds: [CH_PUB],
  capabilities: [],
  createdAtMs: 1,
  updatedAtMs: 1,
  ...extra,
});

const pubChannel: Channel = { id: CH_PUB, workspaceId: WS, kind: "public", name: "배포", muted: false };
const activeDm: Channel = { id: CH_DM, workspaceId: WS, kind: "dm", muted: false, memberIds: [ME, AGENT] };

const channelsState = {
  isLoading: false,
  isError: false,
  error: null as Error | null,
  data: [pubChannel, activeDm] as Channel[],
  groups: { channels: [pubChannel], dms: [activeDm] },
  refetch: () => undefined,
};
let rosterMembers: RosterMember[] = [];
let timelineMessages: Message[] = [];

vi.mock("@/features/workspace/useWorkspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/workspace/useWorkspace")>();
  return {
    ...actual,
    useChannels: () => channelsState,
    useDirectory: () => ({
      directory: makeDirectory(rosterMembers),
      isPending: false,
      isFetching: false,
      isError: false,
      data: rosterMembers,
      error: null,
      refetch: () => undefined,
    }),
    useReadStates: () => ({
      byChannel: new Map(),
      data: [],
      isPending: false,
      error: null,
    }),
    useInvalidateReadStates: () => () => undefined,
  };
});

vi.mock("@/features/timeline/useTimeline", async () => {
  const { idleTimelineMock } = await import("@/features/timeline/idleTimelineMock");
  return {
    useTimeline: () =>
      idleTimelineMock({
        state: {
          ...emptyTimeline(),
          messages: timelineMessages,
          newestSeq: timelineMessages.at(-1)?.seq ?? null,
        },
        status: "ready",
      }),
  };
});

const msg = (over: Partial<Message> = {}): Message => ({
  id: "0199eeee-0000-7000-8000-000000000801",
  channelId: CH_DM,
  seq: 1,
  hlcTs: 1,
  hlcCount: 0,
  authorMemberId: AGENT,
  type: "text",
  body: "진행했어요",
  state: "sent",
  createdAtMs: 10_000,
  ...over,
});

describe("ChatShell DM 실시간 출처 줄 조회와 신호 판정 분리 (#7841)", () => {
  let root: Root | null = null;
  let host: HTMLElement | null = null;
  let ko: AppLocale;
  let queryClient: QueryClient;

  beforeAll(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(HTMLElement.prototype, "offsetParent", { configurable: true, get() { return this.parentElement; } });
    vi.stubGlobal("matchMedia", (q: string) => ({
      matches: false,
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }));
    ko = await koreanLocaleForTest();
  });

  beforeEach(() => {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    rosterMembers = [
      rm(ME, "박서연", "seoyeon"),
      rm(PEER, "한지후", "jihu", { role: "member" }),
      rm(AGENT, "루미", "lumi", { kind: "agent", role: "member", ownerHumanId: ME }),
    ];
    channelsState.data = [pubChannel, activeDm];
    channelsState.groups = { channels: [pubChannel], dms: [activeDm] };
    timelineMessages = [];
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = null;
    host?.remove();
    host = null;
    queryClient.clear();
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  const renderShell = async () => {
    const sess: SessionContextValue = {
      session: {
        accessToken: "a",
        refreshToken: "r",
        member: { id: ME, workspaceId: WS, kind: "human", displayName: "박서연", handle: "seoyeon" },
        realtimeWebSocketUrl: "wss://t",
      },
      workspaceId: WS,
      realtime: null,
      connStatus: "connected",
      logout: () => {},
      replaceSessionMember: () => {},
    };
    if (!host) {
      host = document.createElement("div");
      document.body.appendChild(host);
      root = createRoot(host);
    }
    await act(async () => {
      root!.render(
        createElement(
          LocaleContext.Provider,
          { value: ko },
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(
              MemoryRouter,
              { initialEntries: [`/c/${CH_DM}`] },
              createElement(
                SessionProvider,
                { value: sess },
                createElement(
                  OpenMemberProfileContext.Provider,
                  { value: () => {} },
                  createElement(
                    Routes,
                    null,
                    createElement(Route, { path: "/c/:channelId", element: createElement(ChatShell) }),
                    createElement(Route, { path: "/", element: createElement(ChatShell) })
                  )
                )
              )
            )
          )
        )
      );
      await Promise.resolve();
    });
    return host!;
  };

  it("타임라인: 참여 중인 DM의 미해결 첫 글만 한 번 조회해 표시하고, 이미 풀린 글·묶음 둘째 글·참여 종료 뒤에는 추가 조회하지 않으며 신호 자격은 닫아 둔다", async () => {
    const preResolved: ResolvedMessageRef = {
      id: STUB_1_ID,
      role: "origin",
      kind: "message",
      state: "ready",
      onBehalfOfMemberId: ME,
      channelId: CH_PUB,
      messageId: "m-pre",
      seq: 1,
    };
    const resolvedMsg = msg({
      id: "0199eeee-0000-7000-8000-000000000811",
      seq: 1,
      createdAtMs: 10_000,
      refs: [STUB_1],
      resolvedRefs: [preResolved],
    });
    const signalInDm = msg({
      id: "0199eeee-0000-7000-8000-000000000812",
      seq: 2,
      authorMemberId: PEER,
      createdAtMs: 20_000,
      body: "외부 신호 알림",
      props: {
        signal: {
          v: 1,
          id: "sig-dm-1",
          origin: { kind: "webhook", address_id: "addr-1", label: "QA 피드백" },
          type: "feedback",
          severity: "normal",
          group_key: "ticket-42",
          source_url: "https://tracker.example.com/tickets/42",
          trust: "external",
          payload: { stored: true, masked: 2, bytes: 1840, truncated_values: 1 },
          state: {
            status: "working",
            status_origin: "server",
            agent_member_id: AGENT,
            assignee_member_id: ME,
            agent_step: "원인 찾는 중",
          },
        },
      },
    });
    const liveFirst = msg({
      id: "0199eeee-0000-7000-8000-000000000813",
      seq: 3,
      createdAtMs: 30_000,
      refs: [STUB_2],
    });
    const liveSecondInSameGroup = msg({
      id: "0199eeee-0000-7000-8000-000000000814",
      seq: 4,
      createdAtMs: 35_000,
      refs: [STUB_3],
    });

    const resolves: Array<(v: api.ResolveMessageRefsResponse) => void> = [];
    const resolveSpy = vi.spyOn(api, "resolveVisibleOriginRefs").mockImplementation(
      () => new Promise((resolve) => { resolves.push(resolve); })
    );

    // 1) 이미 풀린 글만 있으면 조회 0회
    timelineMessages = [resolvedMsg, signalInDm];
    const el = await renderShell();
    expect(resolveSpy).toHaveBeenCalledTimes(0);
    expect(el.querySelector('[data-testid="origin-ref-line"]')?.textContent).toBe("내 요청·↗#배포");
    // DM에서는 신호 원문/조작 자격이 닫혀 있어야 한다(신호 판정 유지)
    expect(el.querySelector('[data-testid="signal-action-view-raw"]')).toBeNull();
    expect(el.querySelector('[data-testid="signal-action-pause"]')).toBeNull();

    // 2) 실시간 미해결 첫 글과 같은 묶음 둘째 글 도착 -> 첫 글 1건만 1회 조회
    timelineMessages = [resolvedMsg, signalInDm, liveFirst, liveSecondInSameGroup];
    await renderShell();
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    expect(resolveSpy.mock.calls[0][0]).toBe(WS);
    expect(resolveSpy.mock.calls[0][1].map((m) => m.id)).toEqual([liveFirst.id]);

    const linesBefore = Array.from(el.querySelectorAll<HTMLElement>('[data-testid="origin-ref-line"]'));
    expect(linesBefore).toHaveLength(2);
    expect(linesBefore[1].getAttribute("data-state")).toBe("pending");

    await act(async () => {
      resolves[0]({
        refs: {
          [liveFirst.id]: [
            {
              id: STUB_2_ID,
              role: "origin",
              kind: "message",
              state: "ready",
              onBehalfOfMemberId: PEER,
              channelId: CH_PUB,
              messageId: "m-live",
              seq: 2,
            },
          ],
        },
      });
      await Promise.resolve();
    });

    const linesAfter = Array.from(el.querySelectorAll<HTMLElement>('[data-testid="origin-ref-line"]'));
    expect(linesAfter[1].getAttribute("data-state")).toBe("ready");
    expect(linesAfter[1].textContent).toBe("한지후 님 요청·↗#배포");

    // 3) 참여가 끝난 뒤 새 미해결 첫 글이 와도 추가 조회 0회, 이전 메모리 풀이도 비워진다
    channelsState.data = [pubChannel];
    channelsState.groups = { channels: [pubChannel], dms: [] };
    const afterLeaveMsg = msg({
      id: "0199eeee-0000-7000-8000-000000000815",
      seq: 5,
      createdAtMs: 500_000,
      refs: [STUB_3],
    });
    timelineMessages = [resolvedMsg, signalInDm, liveFirst, afterLeaveMsg];
    await renderShell();
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    const linesAfterLeave = Array.from(el.querySelectorAll<HTMLElement>('[data-testid="origin-ref-line"]'));
    expect(linesAfterLeave).toHaveLength(3);
    expect(linesAfterLeave[1].getAttribute("data-state")).toBe("pending");
    expect(linesAfterLeave[2].getAttribute("data-state")).toBe("pending");
  });

  it("스레드: 참여 중인 DM 스레드에서 미해결 첫 답글만 한 번 조회해 표시하고, 이미 풀린 답글과 참여 종료 뒤에는 추가 조회하지 않는다", async () => {
    const rootMsg = msg({
      id: "0199eeee-0000-7000-8000-000000000820",
      seq: 10,
      authorMemberId: PEER,
      body: "스레드 뿌리",
      thread: {
        reply_count: 2,
        last_reply_seq: 13,
        last_reply_at_ms: 20_000,
        participant_ids: [AGENT],
        unread_reply_count: 0,
      },
    });
    const preResolvedReply = msg({
      id: "0199eeee-0000-7000-8000-000000000821",
      seq: 11,
      rootId: rootMsg.id,
      createdAtMs: 11_000,
      body: "이미 풀린 답글",
      refs: [STUB_1],
      resolvedRefs: [
        {
          id: STUB_1_ID,
          role: "origin",
          kind: "message",
          state: "ready",
          onBehalfOfMemberId: ME,
          channelId: CH_PUB,
          messageId: "m-t1",
          seq: 1,
        },
      ],
    });
    const liveFirstReply = msg({
      id: "0199eeee-0000-7000-8000-000000000822",
      seq: 12,
      rootId: rootMsg.id,
      createdAtMs: 600_000,
      body: "실시간 첫 답글",
      refs: [STUB_2],
    });
    const liveSecondReply = msg({
      id: "0199eeee-0000-7000-8000-000000000823",
      seq: 13,
      rootId: rootMsg.id,
      createdAtMs: 605_000,
      body: "같은 묶음 둘째 답글",
      refs: [STUB_3],
    });

    let currentReplies: Message[] = [preResolvedReply];
    vi.spyOn(api, "fetchThreadReplies").mockImplementation(async () => ({
      root: rootMsg,
      messages: currentReplies,
      following: false,
    }));
    vi.spyOn(api, "fetchSentPlaces").mockResolvedValue({ sent: [] });
    vi.spyOn(api, "markThreadRead").mockResolvedValue({
      channelId: CH_DM,
      rootId: rootMsg.id,
      lastReadReplySeq: 13,
      unreadReplyCount: 0,
    });

    const resolves: Array<(v: api.ResolveMessageRefsResponse) => void> = [];
    const resolveSpy = vi.spyOn(api, "resolveVisibleOriginRefs").mockImplementation(
      () => new Promise((resolve) => { resolves.push(resolve); })
    );

    timelineMessages = [rootMsg];
    const el = await renderShell();

    // 타임라인 롤업 단추를 눌러 실제 ThreadPanel을 연다
    const openThreadBtn = el.querySelector<HTMLButtonElement>('[data-testid="thread-anchor"]');
    expect(openThreadBtn).not.toBeNull();
    await act(async () => {
      openThreadBtn!.click();
    });

    const threadPanel = el.querySelector<HTMLElement>('[data-testid="thread-panel"]');
    expect(threadPanel).not.toBeNull();
    // 1) 이미 풀린 답글만 있으면 조회 0회
    await waitFor(() => {
      expect(threadPanel!.querySelector('[data-testid="origin-ref-line"]')?.textContent).toBe("내 요청·↗#배포");
    });
    expect(resolveSpy).toHaveBeenCalledTimes(0);

    // 2) 미해결 첫 답글과 같은 묶음 둘째 답글이 들어오면 첫 답글만 1회 조회
    currentReplies = [preResolvedReply, liveFirstReply, liveSecondReply];
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ["thread", WS, CH_DM, rootMsg.id] });
    });
    await waitFor(() => {
      expect(resolveSpy).toHaveBeenCalledTimes(1);
    });
    expect(resolveSpy.mock.calls[0][0]).toBe(WS);
    expect(resolveSpy.mock.calls[0][1].map((m) => m.id)).toEqual([liveFirstReply.id]);

    const threadLinesBefore = Array.from(threadPanel!.querySelectorAll<HTMLElement>('[data-testid="origin-ref-line"]'));
    expect(threadLinesBefore).toHaveLength(2);
    expect(threadLinesBefore[1].getAttribute("data-state")).toBe("pending");

    await act(async () => {
      resolves[0]({
        refs: {
          [liveFirstReply.id]: [
            {
              id: STUB_2_ID,
              role: "origin",
              kind: "message",
              state: "ready",
              onBehalfOfMemberId: PEER,
              channelId: CH_PUB,
              messageId: "m-t2",
              seq: 2,
            },
          ],
        },
      });
      await Promise.resolve();
    });

    const threadLinesAfter = Array.from(threadPanel!.querySelectorAll<HTMLElement>('[data-testid="origin-ref-line"]'));
    expect(threadLinesAfter[1].getAttribute("data-state")).toBe("ready");
    expect(threadLinesAfter[1].textContent).toBe("한지후 님 요청·↗#배포");

    // 3) DM 참여가 끝난 뒤(memberIds에서 빠짐) 새 미해결 첫 답글이 와도 추가 조회 0회
    const departedDm: Channel = { ...activeDm, memberIds: [AGENT] };
    channelsState.data = [pubChannel, departedDm];
    channelsState.groups = { channels: [pubChannel], dms: [departedDm] };
    const afterLeaveReply = msg({
      id: "0199eeee-0000-7000-8000-000000000824",
      seq: 14,
      rootId: rootMsg.id,
      createdAtMs: 1_200_000,
      body: "참여 종료 뒤 답글",
      refs: [STUB_3],
    });
    currentReplies = [preResolvedReply, liveFirstReply, afterLeaveReply];
    await renderShell();
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ["thread", WS, CH_DM, rootMsg.id] });
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(resolveSpy).toHaveBeenCalledTimes(1);
    const threadLinesAfterLeave = Array.from(threadPanel!.querySelectorAll<HTMLElement>('[data-testid="origin-ref-line"]'));
    expect(threadLinesAfterLeave).toHaveLength(3);
    expect(threadLinesAfterLeave[1].getAttribute("data-state")).toBe("pending");
    expect(threadLinesAfterLeave[2].getAttribute("data-state")).toBe("pending");
  });
});

import { createElement, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Message, RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { Timeline, type TimelineJump } from "@/features/timeline/Timeline";
import { useTimeline } from "@/features/timeline/useTimeline";
import { watchForMessage } from "@/features/inbox/anchor";
import type { RealtimeHandle } from "@/lib/realtime";

/**
 * 옛 쪽 읽기 시험대(#5662). 제품 경로가 아니다. 실제 `Timeline` + `useTimeline` 을 `ChatShell` 과 같은 선으로 잇고
 * (`onStartReached = loadOlder`, `reachedStart`, 옛 쪽 실패 줄), 가짜 `fetch` 가 대화 셋을 답한다:
 * - `general` — 메시지 0개(머리말 한 줄). 로그인 뒤 첫 화면 자리.
 * - `long` — 300줄. 첫 쪽 50줄, `before=` 마다 50줄.
 * - `short` — 첫 쪽이 4줄인데 더 옛 글이 있다(`nextBefore`). 진입 직후 이미 맨 위에 닿은 대화.
 * - `replies` — 200줄 중 101~196 이 스레드 답글(본류에 안 섬). 첫 쪽은 본류 4줄, 첫 옛 쪽은 본류 0줄, 그다음 쪽부터 본류 줄.
 * - `turns` — `long` 과 같고 두 사람이 번갈아 말한다.
 * - `mixed` — `turns` 와 같고 절반이 긴 글이다(폰 폭에서 여러 줄). 새로 그린 옛 줄이 목록의 어림보다 많이 커서, 옛 쪽이 붙으면 보던 줄이 한 프레임 목록에서 빠진다.
 * - `few` — 열여섯 줄뿐이다. 한 화면을 조금 넘어, 바닥에 앉은 뒤에도 첫 줄이 목록에 붙어 있다(#8126).
 * 시험은 `window.__timelineOlder` 로 대화를 바꾸고, 다음 옛 쪽 읽기를 망 오류로 끊고, 옛 쪽 읽기 기록을 읽는다.
 */

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-0000000001ff";
const OTHER = "00000000-0000-7000-8000-000000000101";
const CHANNELS = {
  general: "00000000-0000-7000-8000-00000000c001",
  long: "00000000-0000-7000-8000-00000000c002",
  short: "00000000-0000-7000-8000-00000000c003",
  replies: "00000000-0000-7000-8000-00000000c004",
  turns: "00000000-0000-7000-8000-00000000c005",
  mixed: "00000000-0000-7000-8000-00000000c006",
  few: "00000000-0000-7000-8000-00000000c007",
} as const;
type ChannelName = keyof typeof CHANNELS;
const TOTAL: Record<ChannelName, number> = { general: 0, long: 300, short: 120, replies: 200, turns: 300, mixed: 300, few: 16 };
const HEAD: Record<ChannelName, number> = { general: 0, long: 50, short: 4, replies: 50, turns: 50, mixed: 50, few: 50 };
/** `replies` 대화에서 스레드 답글인 줄(본류 밖). */
const isHiddenReply = (name: ChannelName, seq: number) => name === "replies" && seq >= 101 && seq <= 196;
/** 한 문장만큼의 한글 자리(낱말 길이만 있다). 뜻이 있는 글을 적으면 화면의 직접 문구로 세어진다. */
const SENTENCE = " " + [2, 3, 2, 3, 2, 3, 3].map((letters) => String.fromCodePoint(0xac00).repeat(letters)).join(" ") + ".";
/** `mixed` 의 긴 글: 줄마다 덧붙이는 문장 수. */
const LONG_TAIL = [0, 4, 0, 8, 0, 0, 12, 4];
const messageId = (name: ChannelName, seq: number) =>
  `0199bbbb-0000-7000-8000-${CHANNELS[name].slice(-4)}${String(seq).padStart(8, "0")}`;
const PAGE = 50;

const realtime = {
  subscribeChannel: () => () => undefined,
  subscribeAgent: () => () => undefined,
  subscribeTyping: () => () => undefined,
  subscribeWorkSession: () => () => undefined,
  subscribeCascade: () => () => undefined,
  subscribeHuddle: () => () => undefined,
  reconnect: () => undefined,
  dispose: () => undefined,
} as unknown as RealtimeHandle;

function member(): RosterMember {
  return {
    id: OTHER,
    workspaceId: WS,
    kind: "human",
    status: "active",
    displayName: "Dohyun Kim",
    handle: "dohyun-kim",
    role: "member",
    channelCount: 3,
    channelIds: Object.values(CHANNELS),
    capabilities: [],
    createdAtMs: 1,
    updatedAtMs: 1,
  };
}

function message(name: ChannelName, seq: number): Message {
  const channel = CHANNELS[name];
  return {
    id: messageId(name, seq),
    channelId: channel,
    ...(isHiddenReply(name, seq) ? { rootId: messageId(name, 100) } : {}),
    seq,
    hlcTs: seq,
    hlcCount: 0,
    authorMemberId: (name === "turns" || name === "mixed" || name === "few") && seq % 2 === 0 ? ME : OTHER,
    type: "text",
    body: [name, seq].join(" ") + (name === "mixed" ? SENTENCE.repeat(LONG_TAIL[seq % LONG_TAIL.length]) : ""),
    state: "sent",
    // 1분 간격 — 묶음이 줄마다 머리를 세워 줄 높이가 고르다.
    createdAtMs: 1_762_000_000_000 + seq * 60_000,
  };
}

/** `before` 아래(없으면 맨 끝부터) `limit` 줄. 내림차순, 더 옛 줄이 있으면 `nextBefore`. */
function page(name: ChannelName, before: number | null, limit: number) {
  const top = before === null ? TOTAL[name] : before - 1;
  const low = Math.max(1, top - limit + 1);
  const messages: Message[] = [];
  for (let seq = top; seq >= low; seq -= 1) messages.push(message(name, seq));
  return { messages, ...(low > 1 && messages.length > 0 ? { nextBefore: low } : {}) };
}

type OlderRequest = { at: number; channel: ChannelName; before: number; outcome: "ok" | "failed" | "pending" };

const control = {
  failOlder: 0,
  olderDelayMs: 60,
  headDelayMs: 0,
  requests: [] as OlderRequest[],
};

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

window.fetch = async (input: RequestInfo | URL) => {
  const url = new URL(String(input), "https://example.test");
  const match = /\/channels\/([0-9a-f-]+)\/messages$/.exec(url.pathname);
  if (match) {
    const name = (Object.keys(CHANNELS) as ChannelName[]).find((key) => CHANNELS[key] === match[1]);
    if (!name) return json({ messages: [] });
    if (url.searchParams.has("after")) return json({ messages: [] });
    const beforeParam = url.searchParams.get("before");
    if (beforeParam === null) {
      if (control.headDelayMs > 0) await sleep(control.headDelayMs);
      return json(page(name, null, HEAD[name]));
    }
    const entry: OlderRequest = {
      at: Math.round(performance.now()),
      channel: name,
      before: Number(beforeParam),
      outcome: "pending",
    };
    control.requests.push(entry);
    await sleep(control.olderDelayMs);
    if (control.failOlder > 0) {
      control.failOlder -= 1;
      entry.outcome = "failed";
      // 브라우저의 망 오류와 같은 모양(`fetch` 가 TypeError 로 거부한다).
      throw new TypeError("Failed to fetch");
    }
    entry.outcome = "ok";
    return json(page(name, Number(beforeParam), Number(url.searchParams.get("limit") ?? PAGE)));
  }
  if (url.pathname.includes("/reactions") || url.pathname.includes("/pins") || url.pathname.includes("/unfurls")) {
    return json({ reactions: [], pins: [], unfurls: [] });
  }
  return json({});
};

function sessionValue(): SessionContextValue {
  return {
    session: {
      accessToken: "access",
      refreshToken: "refresh",
      member: { id: ME, workspaceId: WS, kind: "human", displayName: "Seojun Lee", handle: "seojun" },
      realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    },
    workspaceId: WS,
    realtime,
    connStatus: "connected",
    logout: () => undefined,
    replaceSessionMember: () => undefined,
  };
}

// 내가 누구인지 알아야 말풍선 꼴로 선다(`Timeline` 의 `bubbles`). 주지 않으면 줄 꼴이다.
const bubbleActions: ComponentProps<typeof Timeline>["actions"] = {
  myMemberId: ME,
  onToggleReaction: () => undefined,
  onTogglePin: () => undefined,
  onEditMessage: async () => undefined,
  onDeleteMessage: async () => undefined,
};
const directory = makeDirectory([member()]);
let switchChannel: (name: ChannelName) => void = () => undefined;
let jumpTo: (seq: number) => boolean = () => false;
let openAt: (name: ChannelName, seq: number) => void = () => undefined;

function OlderTimeline(): ReactElement {
  const [name, setName] = useState<ChannelName>(
    (new URLSearchParams(window.location.search).get("start") as ChannelName | null) ?? window.__timelineOlderStart ?? "general"
  );
  // 메시지 링크로 들어간 대화와 그 글(`ChatShell` 의 `urlAnchor`). 다른 대화로 가면 걷힌다.
  const [link, setLink] = useState<{ name: ChannelName; seq: number } | null>(null);
  switchChannel = (next) => {
    setLink(null);
    setName(next);
  };
  openAt = (next, seq) => {
    setLink({ name: next, seq });
    setName(next);
  };
  const entryAnchor = useMemo(() => (link !== null && link.name === name ? { seq: link.seq } : null), [link, name]);
  // `ChatShell` 이 메시지 링크 · 검색 결과 · 알림에서 온 글로 가는 길 그대로: 한 번 옮기고, 그 줄이 화면에 설 때까지 다시 민다.
  const jumpHandleRef = useRef<TimelineJump | null>(null);
  jumpTo = (seq) => {
    const nudge = () => jumpHandleRef.current?.bringIntoView({ seq }) ?? false;
    if (!nudge()) return false;
    watchForMessage(seq, { nudge });
    return true;
  };
  const timeline = useTimeline(realtime, WS, CHANNELS[name], ME);
  // `ChatShell` 처럼 첫 쪽이 온 뒤에 그 글을 찾아 표시한다.
  const ready = timeline.state.messages.length > 0;
  useEffect(() => {
    if (!ready || entryAnchor === null) return undefined;
    const nudge = () => jumpHandleRef.current?.bringIntoView({ seq: entryAnchor.seq }) ?? false;
    if (!nudge()) return undefined;
    return watchForMessage(entryAnchor.seq, { nudge });
  }, [ready, entryAnchor]);
  // `ChatShell` 과 같은 선(#5662: 옛 쪽 실패 줄과 그 「다시 시도」까지).
  return createElement(Timeline, {
    messages: timeline.state.messages,
    directory,
    // `batchEntry`: 대화를 바꿀 때 「로딩」을 그리지 않는다 — 첫 쪽이 한 프레임 안에 와 엔진이 로딩과 준비됨을 한 번에 그린 경우
    // (#5641 검수 K2, WebKit 1280 · 900 실측)를 늘 만든다. 그때 가상 목록은 앞 대화의 인스턴스를 그대로 쓴다.
    status: window.__timelineOlderBatchEntry && timeline.status === "loading" ? "ready" : timeline.status,
    channelKind: "public",
    channelName: name,
    actions: window.__timelineOlderBubbles ? bubbleActions : undefined,
    pending: timeline.pending,
    echoPins: timeline.echoPins,
    serverOffsetMs: timeline.serverOffsetMs,
    reachedStart: timeline.reachedStart,
    onStartReached: timeline.loadOlder,
    onRetry: timeline.reload,
    olderFailed: timeline.olderFailed,
    onRetryOlder: timeline.retryOlder,
    jumpHandleRef,
    entryAnchor,
  });
}

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const rootNode = document.getElementById("root");
if (!rootNode) throw new Error("timeline older harness missing #root");
createRoot(rootNode).render(
  createElement(
    MemoryRouter,
    null,
    createElement(
      SessionProvider,
      { value: sessionValue() },
      createElement(
        OpenMemberProfileContext.Provider,
        { value: () => undefined },
        createElement(QueryClientProvider, { client }, createElement(OlderTimeline))
      )
    )
  )
);

window.__timelineOlder = {
  open: (name) => switchChannel(name),
  jump: (seq) => jumpTo(seq),
  openAt: (name, seq) => openAt(name, seq),
  failNextOlder: (count) => {
    control.failOlder = count;
  },
  setDelays: ({ head, older }) => {
    if (head !== undefined) control.headDelayMs = head;
    if (older !== undefined) control.olderDelayMs = older;
  },
  requests: () => control.requests.map((entry) => ({ ...entry })),
};

declare global {
  interface Window {
    __timelineOlderStart?: ChannelName;
    __timelineOlderBatchEntry?: boolean;
    __timelineOlderBubbles?: boolean;
    __timelineOlder: {
      open: (name: ChannelName) => void;
      /** 그 글로 이동한다. 아직 목록에 없으면 거짓. */
      jump: (seq: number) => boolean;
      /** 메시지 링크 · 검색 결과 · 알림으로 그 대화의 그 글에 들어간다. */
      openAt: (name: ChannelName, seq: number) => void;
      failNextOlder: (count: number) => void;
      setDelays: (delays: { head?: number; older?: number }) => void;
      requests: () => OlderRequest[];
    };
  }
}

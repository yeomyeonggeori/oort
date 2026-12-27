import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentRunProgress, Channel, Message, RosterMember } from "@momo/core/lib/api";
import { COMETTO_COLUMNS, COMETTO_SHEET, type ComettoMove } from "@momo/core/features/cometto/motion";
import { SEAM } from "@momo/core/features/waiting/roller";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { COMETTO_WORK_ART } from "@/design/brand/comettoMotionArt";
import { AgentWorkingRail } from "@/features/agents/AgentWorkingRail";
import { nudgeRunProgress, runProgressSnapshot } from "@/features/agents/agentRunProgressStore";
import { agentWorkingSnapshot } from "@/features/agents/agentWorkingSignal";
import { visibleCardsSnapshot } from "@/features/agents/requestCardStore";
import { RequestCardAsksProvider } from "@/features/agents/RequestCards";
import { Composer } from "@/features/chat/Composer";
import { OpenMemberProfileContext } from "@/features/directory/memberProfileContext";
import { OpenAgentProfileContext } from "@/features/routing/useAgentProfile";
import { useTalkChrome } from "@/features/timeline/talkInsets";
import { Timeline } from "@/features/timeline/Timeline";
import "@/lib/coreHost";
import "@/design/tokens.css";

/**
 * 입력창 위의 코메토가 아무것도 밟지 않고, 1:1에서 한 상태를 한 줄만 말하고, 읽던 글이 움직이지 않는가를 재는 시험대(#8126). 제품 경로가 아니다.
 * 진짜 `Timeline`과 진짜 `Composer`를 `ChatShell`의 열 그대로 세운다. 가짜인 것은 진행의 답과 네트워크뿐이다.
 */

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const HELPER = "00000000-0000-7000-8000-000000000301";
const ROOMS = { dm: "00000000-0000-7000-8000-000000000201", channel: "00000000-0000-7000-8000-000000000202" } as const;
const RUN = "0199aa11-2222-7000-8000-0000000000b1";
/** 뜻이 없는 채움 글자(글을 적으면 화면의 직접 문구로 세어진다). */
const filler = (letters: number) => String.fromCodePoint(0xac00).repeat(letters);

type Room = keyof typeof ROOMS;
type Phase = AgentRunProgress["phase"];
export type ComettoClearScene = { room: Room; layout: "bubble" | "row"; last: number; answered?: boolean };

const member = (id: string, kind: "human" | "agent", more: object = {}) =>
  ({
    id, workspaceId: WS, kind, status: "active", displayName: filler(3), handle: id.slice(-4), role: "member", channelCount: 2, channelIds: Object.values(ROOMS), capabilities: [], createdAtMs: 1, updatedAtMs: 1, ...more,
  }) as unknown as RosterMember;
const helper = member(HELPER, "agent", { defaultIdentity: true });
const directory = makeDirectory([member(ME, "human"), helper]);
const channels = [
  { id: ROOMS.dm, workspaceId: WS, kind: "dm", muted: false, memberIds: [ME, HELPER] },
  { id: ROOMS.channel, workspaceId: WS, kind: "public", name: filler(2), muted: false },
] as Channel[];
const session = {
  session: { accessToken: "a", refreshToken: "r", member: { id: ME, workspaceId: WS, kind: "human", displayName: filler(3), handle: "me" }, realtimeWebSocketUrl: "wss://example.test/connection/websocket" },
  workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
} as unknown as SessionContextValue;

const T0 = Date.now() - 3_600_000;
const messageId = (seq: number) => `0199bbbb-0000-7000-8000-${String(seq).padStart(12, "0")}`;
const row = (channelId: string, seq: number, authorMemberId: string, letters: number, props?: object) =>
  ({ id: messageId(seq), channelId, seq, hlcTs: seq, hlcCount: 0, authorMemberId, type: "text", body: filler(letters), state: "sent", createdAtMs: T0 + seq * 60_000, ...(props ? { props } : {}) }) as Message;
const CALL = 24;

let runs: AgentRunProgress[] = [];
window.fetch = async (input: RequestInfo | URL) => {
  const { pathname } = new URL(String(input), "https://example.test");
  const channelId = /\/channels\/([0-9a-f-]+)\/agent-runs\/progress$/.exec(pathname)?.[1];
  // 명단은 30초마다 다시 읽는다(`useDirectory`). 여기서 비면 에이전트가 없는 것이 되어 진행을 더는 듣지 않는다: 느린 기계에서 30초를 넘긴 뒤의 장면이 앞 장면의 부탁에 머물렀다.
  const body =
    channelId !== undefined ? { runs: runs.filter((run) => run.channelId === channelId) }
    : pathname.endsWith("/roster") ? { members: directory.members }
    : pathname.endsWith("/channels") ? { channels }
    : { approvals: [], scheduled: [], messages: [], hosts: [], commands: [] };
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
};

const nothing = () => undefined;
const actions = { myMemberId: ME, onToggleReaction: nothing, onTogglePin: nothing, onEditMessage: async () => undefined, onDeleteMessage: async () => undefined };
let show: (scene: ComettoClearScene) => void = nothing;

// eslint-disable-next-line react-refresh/only-export-components -- 독립 브라우저 시험의 마운트 함수와 같은 파일에서만 쓰는 화면이에요.
function Column({ scene }: { scene: ComettoClearScene }) {
  const column = useRef<HTMLDivElement>(null);
  useTalkChrome(column);
  const { room, layout, last, answered = false } = scene;
  const channelId = ROOMS[room];
  const messages = [
    ...Array.from({ length: CALL - 1 }, (_, i) => row(channelId, i + 1, i % 3 === 0 ? ME : HELPER, 4 + ((i * 7) % 40))),
    row(channelId, CALL, ME, last),
    ...(answered ? [row(channelId, CALL + 1, HELPER, last, { source: "team_ai", run_id: RUN })] : []),
  ];
  return (
    <div ref={column} data-talk-lane={layout === "bubble" ? "" : undefined} className="chat-region flex flex-1 flex-col">
      <header className="channel-head h-12 shrink-0" />
      <div className="talk-bleed timeline-inset flex-1 overflow-clip timeline-strip">
        <RequestCardAsksProvider channelId={channelId}>
          <Timeline
            messages={messages}
            directory={directory}
            status="ready"
            channelKind={room === "dm" ? "dm" : "public"}
            messageLayout={layout}
            channelName={filler(2)}
            channels={channels}
            peer={room === "dm" ? helper : null}
            actions={actions}
          />
        </RequestCardAsksProvider>
      </div>
      <Composer
        workspaceId={WS}
        channelId={channelId}
        directory={directory}
        channels={channels}
        channelLabel={filler(2)}
        recipient="place"
        dmAgent={room === "dm" ? helper : null}
        quote={null}
        onCancelQuote={nothing}
        onSend={nothing}
      />
    </div>
  );
}

// eslint-disable-next-line react-refresh/only-export-components -- 위와 같다.
function Stage() {
  const [scene, setScene] = useState<ComettoClearScene>({ room: "dm", layout: "bubble", last: 4 });
  show = setScene;
  return <Column key={`${scene.room} ${scene.layout}`} scene={scene} />;
}

interface Box { left: number; top: number; right: number; bottom: number }

/** 움직임마다, 모든 칸에서 그려진 끝(그림 한 변을 1로). 배포되는 그림을 그대로 읽는다. */
let drawn: Promise<{ move: ComettoMove; box: Box }[]> | null = null;
const drawnEnds = () =>
  (drawn ??= Promise.all(
    (Object.entries(COMETTO_WORK_ART.line) as [ComettoMove, string][]).map(async ([move, src]) => {
      const image = Object.assign(new Image(), { src });
      await image.decode();
      const side = image.naturalWidth / COMETTO_COLUMNS;
      const canvas = Object.assign(document.createElement("canvas"), { width: image.naturalWidth, height: image.naturalHeight });
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      const box = { left: 1, top: 1, right: 0, bottom: 0 };
      for (let frame = 0; frame < COMETTO_SHEET[move].ms.length; frame += 1) {
        const { data } = context.getImageData((frame % COMETTO_COLUMNS) * side, Math.floor(frame / COMETTO_COLUMNS) * side, side, side);
        for (let at = 3; at < data.length; at += 4) {
          if (data[at]! <= 8) continue;
          const x = ((at - 3) / 4) % side;
          const y = Math.floor((at - 3) / 4 / side);
          box.left = Math.min(box.left, x / side);
          box.right = Math.max(box.right, (x + 1) / side);
          box.top = Math.min(box.top, y / side);
          box.bottom = Math.max(box.bottom, (y + 1) / side);
        }
      }
      return { move, box };
    })
  ));

/** 서 있는 코메토가 어느 움직임의 어느 칸에서든, 뛰어오른 꼭대기에서든 차지하는 자리(창 좌표). 비켜서는 만큼은 진짜 CSS가 말한다. */
async function bodies(): Promise<Box[]> {
  const ends = await drawnEnds();
  return [...document.querySelectorAll<HTMLElement>('.cometto-at-work:is([data-cometto-at-work="talk"], [data-cometto-at-work="list"]) .cometto-sprite')].flatMap((sprite) =>
    ends.flatMap(({ move, box }) => {
      const pane = Object.assign(document.createElement("span"), { className: "cometto-sprite-pane" });
      pane.dataset.move = move;
      sprite.append(pane);
      const at = pane.getBoundingClientRect();
      pane.remove();
      return [0, SEAM.rise].map((up) => ({
        left: at.left + box.left * at.width,
        right: at.left + box.right * at.width,
        top: at.top + (box.top - up) * at.height,
        bottom: at.top + (box.bottom - up) * at.height,
      }));
    })
  );
}

/** 밟으면 안 되는 것: 대화의 글자 · 시각 · 말풍선 · 얼굴 · 부탁 카드, 줄의 글자, 입력창 카드와 그 테두리(1px). */
function things(): { what: string; box: Box }[] {
  const out: { what: string; box: Box }[] = [];
  const add = (what: string, { left, top, right, bottom }: Box, grow = 0) => {
    if (right > left && bottom > top) out.push({ what, box: { left: left - grow, top: top - grow, right: right + grow, bottom: bottom + grow } });
  };
  // 코메토에게 자리를 비켜 준 작은 얼굴은 보이지 않는다.
  const seen = (each: Element) => getComputedStyle(each).visibility === "visible";
  const talk = document.querySelector(".talk-bleed")!;
  for (const root of [talk, document.querySelector('[data-testid="composer-working"]')]) {
    if (root === null) continue;
    const words = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (words.nextNode()) {
      const text = words.currentNode;
      if (!text.textContent?.trim() || !seen(text.parentElement!) || text.parentElement!.closest(".sr-only, [data-cometto-at-work]")) continue;
      const range = document.createRange();
      range.selectNodeContents(text);
      for (const each of range.getClientRects()) add("text", each);
    }
  }
  for (const each of talk.querySelectorAll(".bubble-shape")) add("bubble", each.getBoundingClientRect());
  for (const each of talk.querySelectorAll("img, [data-testid='responding-avatar'], [data-testid='request-card']")) if (seen(each) && !each.closest("[data-cometto-at-work]")) add("face", each.getBoundingClientRect());
  add("composer", document.querySelector('[data-testid="composer-frame"]')!.getBoundingClientRect(), 1);
  return out;
}

const harness = {
  show: (scene: ComettoClearScene) => show(scene),
  /** 진행의 답을 바꾸고 곧바로 다시 읽게 한다. `null`이면 부탁이 없다. */
  run: (phase: Phase | null, over: Partial<AgentRunProgress> = {}) => {
    const now = Date.now();
    runs = phase === null ? [] : Object.values(ROOMS).map((channelId) => ({
      id: RUN, channelId, agentMemberId: HELPER, triggerMessageId: messageId(CALL), phase, status: phase === "claimed" ? "queued" : phase, leaseState: phase === "running" ? "live" : "none",
      ahead: [], stepCount: 1, createdAtMs: now - 60_000, updatedAtMs: now, lastEventAtMs: now, ...(phase === "queued" ? {} : { startedAtMs: now - 30_000 }),
      ...(["succeeded", "failed", "cancelled", "timed_out"].includes(phase) ? { finishedAtMs: now } : {}), ...over,
    }) as AgentRunProgress);
    for (const channelId of Object.values(ROOMS)) nudgeRunProgress(channelId);
  },
  filler,
  /** 화면 밖의 옛 글. 채널에서는 부탁 카드가 보이는 동안 입력창 위 줄이 그 일을 말하지 않으므로, 줄이 서는 장면은 이 글의 부탁이다. */
  above: messageId(1),
  /** 겹친 넓이(px²)가 있는 것들. 코메토가 서지 않았으면 `null`. */
  trodden: async () => {
    const all = await bodies();
    if (all.length === 0) return null;
    const hit = new Map<string, number>();
    for (const { what, box } of things())
      for (const body of all) {
        const area = Math.max(0, Math.min(box.right, body.right) - Math.max(box.left, body.left)) * Math.max(0, Math.min(box.bottom, body.bottom) - Math.max(box.top, body.top));
        if (area > 0) hit.set(what, Math.max(hit.get(what) ?? 0, Math.round(area * 10) / 10));
      }
    return Object.fromEntries(hit);
  },
  /** 대화와 입력창 위에서 이 부탁의 지금을 말하는 줄(눈에 보이는 것). */
  saying: () => [...document.querySelectorAll<HTMLElement>('[data-testid="request-waiting-line"], [data-testid="request-thought-line"], [data-testid="composer-working-text"], [data-testid="trigger-chip"]')].map((each) => each.dataset.testid),
  /** 화면 읽기가 듣는 자리에 지금 적힌 말. */
  aloud: () => [...document.querySelectorAll<HTMLElement>('[role="status"], [aria-live="polite"]')].filter((each) => each.closest(".chat-region")).map((each) => each.textContent ?? "").filter((words) => words.trim() !== ""),
  /** 위로 올려 읽는 동안: 이동 알약의 아래 끝과 독의 판이 시작하는 자리, 몸이 받침 밖으로 나온 가장 큰 폭(px). */
  behind: async () => {
    const dock = document.querySelector("[data-composer-shell]")!;
    const pane = dock.getBoundingClientRect().bottom - Number.parseFloat(getComputedStyle(dock, "::before").height);
    const spot = document.querySelector<HTMLElement>('.cometto-at-work[data-cometto-at-work="talk"]')!;
    const at = spot.getBoundingClientRect();
    const back = getComputedStyle(spot, "::before");
    const px = (value: string) => Number.parseFloat(value);
    const box = { left: at.left + px(back.left), top: at.top + px(back.top), right: at.right - px(back.right), bottom: at.bottom - px(back.bottom) };
    const out = Math.max(...(await bodies()).map((body) => Math.max(box.left - body.left, box.top - body.top, body.right - box.right, body.bottom - box.bottom)));
    return { pill: document.querySelector(".talk-pill-bottom")?.getBoundingClientRect().bottom ?? null, pane, out };
  },
  /** [진단] */
  n3: () => {
    const box = (each: Element | null) => (each === null ? null : (({ left, top, width, height }) => [left, top, width, height].map(Math.round))(each.getBoundingClientRect()));
    const list = document.querySelector<HTMLElement>('[data-testid="timeline-virtuoso"]');
    return {
      now: Math.round(performance.now()),
      rail: document.querySelector('[data-testid="composer-working"]')?.outerHTML.slice(0, 900) ?? null,
      cards: [...document.querySelectorAll<HTMLElement>('[data-testid="request-card"]')].map((card) => ({ state: card.dataset.state, row: card.closest<HTMLElement>("[data-seq]")?.dataset.seq, box: box(card) })),
      visibleCards: [...visibleCardsSnapshot()],
      list: list && { placed: list.getAttribute("data-placed"), top: list.scrollTop, sh: list.scrollHeight, ch: list.clientHeight, box: box(list), rows: list.querySelectorAll("[data-index]").length, first: list.querySelector("[data-index]")?.getAttribute("data-index"), hold: (list as unknown as { __n3Hold?: () => unknown }).__n3Hold?.() },
      signals: [...agentWorkingSnapshot()].map(([key, signal]) => [key.slice(-60), signal.state, signal.runId?.slice(-4)]),
      runs: [...runProgressSnapshot()].map(([key, rows]) => [key.slice(-4), rows.map((run) => [run.phase, run.triggerMessageId?.slice(-4), run.leaseState])]),
      sprite: [...document.querySelectorAll<HTMLElement>(".cometto-sprite")].map((each) => box(each)),
    };
  },
  /** 글마다의 위쪽 자리. */
  tops: (): Record<string, number> => Object.fromEntries([...document.querySelectorAll<HTMLElement>("[data-message-id]")].map((each) => [each.dataset.messageId, each.getBoundingClientRect().top])),
};
export type ComettoClearHarness = typeof harness;

export function mountComettoClearHarness() {
  Object.assign(window, { comettoClear: harness });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, refetchInterval: false } } });
  client.setQueryData(["channels", WS], channels);
  client.setQueryData(["roster", WS], directory.members);
  createRoot(document.getElementById("root")!).render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <SessionProvider value={session}>
          <OpenMemberProfileContext.Provider value={nothing}>
            <OpenAgentProfileContext.Provider value={nothing}>
              <AgentWorkingRail />
              <div className="flex h-dvh"><Stage /></div>
            </OpenAgentProfileContext.Provider>
          </OpenMemberProfileContext.Provider>
        </SessionProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

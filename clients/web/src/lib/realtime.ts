import type { ExpressionChanged, ExpressionChangedDetail } from "@momo/core/features/expressions/types";
import { readExpressionChangeDetail } from "@momo/core/features/expressions/changeNotice";
import { matchesExpressionContract } from "@momo/core/features/expressions/contracts";
import { Centrifuge, type Subscription } from "centrifuge";
import { fetchRealtimeTokenAs } from "@momo/core/lib/api";
import { isCurrentSession, sessionStamp } from "@momo/core/lib/sessionStamp";
import {
  asCascadeFallbackFrame,
  asHuddleLifecycleFrame,
  asMessageDeletedFrame,
  asPinFrame,
  asReactionFrame,
  asTypingFrame,
  asUnfurlFrame,
  asWorkSessionACPFrame,
  asWorkSessionLifecycleFrame,
  asWorkSessionControlFrame,
  asWorkSessionObserverFrame,
  asWorkSessionToolTransitionFrame,
  asAgentRunEventFrame,
  asWorkRunUpdatedFrame,
  asWorkSessionShareChangedFrame,
  centrifugoAgentChannelName,
  centrifugoChannelName,
  relayedRoomChannel,
  centrifugoOnlineChannelName,
  centrifugoTypingChannelName,
  createReplayGate,
  type AgentProgressEvent,
  type AgentRunEventFrame,
  type CascadeFallbackFrame,
  type HuddleLifecycleFrame,
  type MessageDeletedEvent,
  type MessageNewEvent,
  type PinEvent,
  type ReactionEvent,
  type RealtimeHandle,
  type RealtimeStatus,
  type SubscribedRecoveryContext,
  type TypingFrame,
  type UnfurlEvent,
  type WorkSessionACPFrame,
  type WorkSessionLifecycleFrame,
  type WorkSessionControlFrame,
  type WorkSessionObserverFrame,
  type WorkSessionToolTransitionFrame,
  type WorkRunUpdatedFrame,
  type WorkSessionShareChangedFrame,
} from "@momo/core/lib/realtimeEvents";
import { isTerminalProgressFrame } from "@momo/core/features/agents/agentRail";
import { workHostNoticeChannelName } from "@momo/core/features/settings/thisMacHost";
import {
  asInboxEvent,
  dmMembersChangedChannelId,
  isFollowedUnreadSignal,
  readStateRailChannelName,
  type InboxEvent,
} from "@momo/core/features/inbox/serverInbox";
import {
  asScheduledMessageFrame,
  type ScheduledMessageFrame,
} from "@momo/core/features/scheduled/events";
import { apiBase } from "./serverBase";

// =============================================================================
// Realtime TRANSPORT (goal RN-C1 / ADR-0137 D3).
//
// The frame vocabulary this file used to carry — every event interface, every
// `as*Frame` narrowing, the replay gate, the channel-name builders and the
// `RealtimeHandle` interface itself — now lives in
// `@momo/core/lib/realtimeEvents`, because none of it knows what a socket is.
// What stayed is the half that does: the centrifuge client, and the loopback
// rewrite that reads `window.location`.
//
// Re-exported wholesale so every existing `@/lib/realtime` import keeps
// resolving to the same names. This module is the web IMPLEMENTATION of the
// core's `RealtimeHandle` port; RN will supply its own with the same interface.
// =============================================================================

export * from "@momo/core/lib/realtimeEvents";

function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

/**
 * The host the REST client is actually talking to: the chosen/built-in server
 * base when there is one, otherwise the page's own origin (same-origin mode).
 */
function restHost(pageHost: string, base: string): string {
  if (base === "") return pageHost;
  try {
    return new URL(base).hostname;
  } catch {
    return pageHost;
  }
}

/**
 * SPIKE-ONLY (MOMO-595 finding): momowebqa's login returns an mDNS host
 * (`ws://<machine>.local:28001/...`). Chrome's WebSocket resolver hangs on that
 * `.local` name in this dev environment (raw connect: 127.0.0.1 opens in
 * ~270ms, `<machine>.local` never resolves), so the realtime rail never
 * connects in the browser. node/ping/curl resolve it fine, so this is a
 * webview-specific gap.
 *
 * ADR-0110 ("use the login-returned WS address verbatim, never derive it") is
 * PRESERVED: the rewrite fires ONLY when the REST base itself is loopback, i.e.
 * this client is talking to a server on this machine, and only to swap a
 * `.local`/bare-host for that same loopback.
 *
 * The anchor is the REST base, NOT the page origin (P2, MOMO-604). Inside the
 * Tauri shell the page is always served from `tauri://localhost`, so keying off
 * the page would have read every desktop session as "local dev" and rewritten a
 * real remote WS host down to localhost. A desktop client pointed at a remote
 * server now gets the login-returned address verbatim, which is the rule.
 *
 * The proper fix remains server-side: return a browser-resolvable host for the
 * target environment (tracked as a spike finding, not fixed here).
 */
export function resolveSpikeRealtimeUrl(
  url: string,
  options: { pageHost?: string; base?: string } = {}
): string {
  const pageHost =
    options.pageHost ??
    (typeof window === "undefined" ? "" : window.location.hostname);
  if (pageHost === "") return url;
  const base = options.base ?? apiBase();
  if (!isLoopbackHost(restHost(pageHost, base))) {
    return url; // production / remote server: verbatim (ADR-0110)
  }
  try {
    const u = new URL(url);
    if (!isLoopbackHost(u.hostname)) {
      u.hostname = restHost(pageHost, base); // e.g. <machine>.local -> 127.0.0.1
      return u.toString();
    }
  } catch {
    /* leave malformed URLs untouched */
  }
  return url;
}

type ExpressionWatcher = (workspaceId: string, changed: (frame: ExpressionChanged) => void, resync: () => void, detail?: (frame: ExpressionChangedDetail) => void) => () => void;
const expressionWatchers = new WeakMap<RealtimeHandle, ExpressionWatcher>();
/**
 * ADR-0218: a dedicated, subscribe-proxied workspace catalogue rail. §15 (#5491): a change also sends `expression.changed.detail` ahead of
 * `expression.changed`; `detail` receives it. A watcher with no `detail` ignores it, which is exactly what v0.1.44 does (the frame is not a `Changed`).
 */
export function watchExpressionChanges(handle: RealtimeHandle, workspaceId: string, changed: (frame: ExpressionChanged) => void, resync: () => void, detail?: (frame: ExpressionChangedDetail) => void): () => void {
  return expressionWatchers.get(handle)?.(workspaceId, changed, resync, detail) ?? (() => {});
}

/**
 * 받은 것이 있을 때마다 그 시각을 적는 웹소켓(#5660). centrifuge-js 는 서버 핑을 밖으로 알리지 않는다: 소켓의 `message` 사건을
 * 직접 들어야 「뒤에 있는 동안에도 서버의 말을 들었나」를 안다(`RealtimeHandle.lastHeardAt`). 받은 내용은 보지 않는다.
 * 웹소켓이 없는 곳(시험의 일부 환경)에서는 null 이고, 그러면 centrifuge 가 스스로 고른 것을 쓴다.
 */
function heardWebSocket(onHeard: () => void): typeof WebSocket | null {
  const Base = globalThis.WebSocket;
  if (typeof Base !== "function") return null;
  // 이벤트 대상이 아닌 바탕(시험·게이트의 가짜 소켓)은 감싸지 않는다: 생성자의 addEventListener 가 던지면 연결이 아예 안 열린다(#5700).
  if (typeof Base.prototype?.addEventListener !== "function") return null;
  return class HeardWebSocket extends Base {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      this.addEventListener("message", onHeard);
    }
  };
}

export function createRealtime(
  realtimeWebSocketUrl: string,
  onStatus: (status: RealtimeStatus) => void,
  /**
   * 로그인한 멤버(ADR-0177 증보 2026-11-14 D17, #5825). 있으면 방 구독이 개인 채널로 옮겨 온 그 방의 프레임(`room_channel`)도 받는다.
   * 없으면(시험·스트레스 도구) 지금까지처럼 방 채널만 듣는다.
   */
  selfMemberId?: string
): RealtimeHandle {
  let heardAt: number | null = null;
  const websocket = heardWebSocket(() => {
    heardAt = Date.now();
  });
  // The account this connection is made for (ADR-0227 D6 · 마3-17, #6176): a
  // reconnect asks for that account's token only, and nothing it delivers after
  // the app moved to another account (or signed out) reaches a handler.
  const createdAs = sessionStamp();
  const client = new Centrifuge(realtimeWebSocketUrl, {
    getToken: () => fetchRealtimeTokenAs(createdAs),
    minReconnectDelay: 500,
    maxReconnectDelay: 20_000,
    ...(websocket === null ? {} : { websocket }),
  });

  // `connecting` means two different things to a reader and only one thing to
  // centrifuge-js. Before the first `connected` it is the opening handshake, and
  // "연결 중" is the honest word. After it, it is the reconnect loop the client
  // enters on every drop, and it stays there for as long as the network is gone:
  // `disconnected` is emitted only when the SERVER closes the session on
  // purpose. Reporting both as "연결 중" is why a real 40s socket drop showed no
  // offline banner at all (measured): ChatShell gates the banner on
  // `disconnected`, which never arrived. Once we have been connected, not being
  // connected is being disconnected, and every rail-down surface (the banner,
  // the sidebar pill, the composer bar, the clocks) keys off that one fact.
  let everConnected = false;
  client.on("connecting", () =>
    onStatus(everConnected ? "disconnected" : "connecting")
  );
  client.on("connected", () => {
    everConnected = true;
    onStatus("connected");
  });
  client.on("disconnected", () => onStatus("disconnected"));
  client.connect();

  /**
   * `sub` as the handlers see it: every listener they add runs only while this
   * connection's account is still the current one (ADR-0227 I-3, #6176).
   */
  function ownSessionOnly(sub: Subscription): Subscription {
    const guards = new Map<string, Map<unknown, (...args: unknown[]) => void>>();
    return new Proxy(sub, {
      get(target, prop) {
        if (prop === "on") {
          return (event: string, listener: (...args: unknown[]) => void) => {
            const guard = (...args: unknown[]) => {
              if (isCurrentSession(createdAs)) listener(...args);
            };
            let byListener = guards.get(event);
            if (!byListener) guards.set(event, (byListener = new Map()));
            byListener.set(listener, guard);
            (target.on as (e: string, l: (...a: unknown[]) => void) => unknown)(event, guard);
            return target;
          };
        }
        if (prop === "off") {
          return (event: string, listener: (...args: unknown[]) => void) => {
            const guard = guards.get(event)?.get(listener);
            guards.get(event)?.delete(listener);
            (target.off as (e: string, l: (...a: unknown[]) => void) => unknown)(event, guard ?? listener);
            return target;
          };
        }
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
  }

  // One Centrifugo subscription per channel, shared by however many callers
  // want it, torn down when the last one lets go. Without the count the first
  // caller to unmount would unsubscribe a channel the other is still reading —
  // which is exactly what happens when the notification rail and the open
  // timeline watch the same channel and the user changes route.
  const shared = new Map<string, { sub: Subscription; refs: number }>();

  /**
   * Refcounted attach to one Centrifugo channel. `wire` registers the caller's
   * handlers and returns the matching detach, so the ownership rule lives in
   * one place for both the message rail and the agent progress rail.
   */
  function attach(
    name: string,
    options: { recoverable: boolean; positioned: boolean },
    wire: (sub: Subscription) => () => void
  ): () => void {
    let entry = shared.get(name);
    if (!entry) {
      const sub =
        client.getSubscription(name) ?? client.newSubscription(name, options);
      entry = { sub, refs: 0 };
      shared.set(name, entry);
    }
    entry.refs += 1;
    const sub = entry.sub;
    const detach = wire(ownSessionOnly(sub));
    if (sub.state !== "subscribed") sub.subscribe();

    let released = false;
    return () => {
      if (released) return; // a double cleanup must not release someone else's ref
      released = true;
      detach();
      const current = shared.get(name);
      if (!current || current.sub !== sub) return;
      current.refs -= 1;
      if (current.refs > 0) return;
      shared.delete(name);
      sub.unsubscribe();
      client.removeSubscription(sub);
    };
  }

  function subscribeChannel(
    workspaceId: string,
    channelId: string,
    handlers: {
      onSubscribed: (ctx: SubscribedRecoveryContext) => void;
      onMessage: (event: MessageNewEvent) => void;
      onMessageDeleted?: (event: MessageDeletedEvent) => void;
      onReaction?: (event: ReactionEvent) => void;
      onPin?: (event: PinEvent) => void;
      onUnfurl?: (event: UnfurlEvent) => void;
      onAttachedLive?: () => void;
      onInterrupted?: () => void;
    }
  ): () => void {
    const roomName = centrifugoChannelName(workspaceId, channelId);
    const detachRoom = attach(
      roomName,
      { recoverable: true, positioned: true },
      (sub) => {
        const onSubscribed = (ctx: SubscribedRecoveryContext) =>
          handlers.onSubscribed(ctx);
        const interrupt = () => handlers.onInterrupted?.();
        sub.on("subscribed", onSubscribed);
        sub.on("subscribing", interrupt);
        sub.on("unsubscribed", interrupt);
        sub.on("publication", onRoomPublication);
        // 이미 살아 있는 구독에 붙었다: 이 손의 다음 `subscribed` 는 재연결이다(#5885).
        if (sub.state === "subscribed") handlers.onAttachedLive?.();
        return () => {
          sub.off("subscribed", onSubscribed);
          sub.off("subscribing", interrupt);
          sub.off("unsubscribed", interrupt);
          sub.off("publication", onRoomPublication);
        };
      }
    );
    // 개인 채널로 옮겨 온 이 방의 프레임(ADR-0177 증보 2026-11-14 D17, #5825): 1:1 에서 상대가 나간 방의 하한 아래 옛 글에 대한 뒤늦은
    // 이벤트는 방 채널이 아니라 볼 수 있는 멤버의 개인 채널로 온다. `room_channel` 이 이 방이면 방 채널로 온 것과 같이 처리한다(적용은 seq·id
    // 기준이라 멱등). 개인 채널 구독은 받은함·예약 신호와 하나를 나눠 쓴다(`attach` 의 셈). 그런 프레임을 보내지 않는 옛 서버에서는 아무 일도 없다.
    const detachRelay =
      selfMemberId === undefined
        ? null
        : attach(
            readStateRailChannelName(selfMemberId),
            { recoverable: true, positioned: true },
            (sub) => {
              const onRelayed = (ctx: { data?: unknown }) => {
                const room = relayedRoomChannel(ctx.data);
                if (room !== null && room.toUpperCase() === roomName.toUpperCase()) onRoomPublication(ctx);
              };
              sub.on("publication", onRelayed);
              return () => sub.off("publication", onRelayed);
            }
          );
    return () => {
      detachRoom();
      detachRelay?.();
    };

    function onRoomPublication(ctx: { data?: unknown }): void {
      const event = ctx.data as MessageNewEvent | undefined;
      if (
        event &&
        (event.type === "message.new" || event.type === "message.edited") &&
        event.payload
      ) {
        handlers.onMessage(event);
        return;
      }
      // B11 — the two interaction frames. They ride the same channel as the
      // message they annotate and reuse its `seq`, so they arrive here in
      // order behind it rather than on a rail of their own.
      const tombstone = asMessageDeletedFrame(ctx.data);
      if (tombstone) {
        handlers.onMessageDeleted?.(tombstone);
        return;
      }
      const reaction = asReactionFrame(ctx.data);
      if (reaction) {
        handlers.onReaction?.(reaction);
        return;
      }
      // 이슈 #1112 — pin rides the same channel for the same reason, and
      // reuses the target's `seq` too, so the header list and the timeline
      // never disagree about which message a frame is about.
      const pin = asPinFrame(ctx.data);
      if (pin) {
        handlers.onPin?.(pin);
        return;
      }
      const unfurl = asUnfurlFrame(ctx.data);
      if (unfurl) handlers.onUnfurl?.(unfurl);
    }
  }

  function subscribeAgent(
    workspaceId: string,
    channelId: string,
    agentMemberId: string,
    handlers: { onEvent: (event: AgentProgressEvent) => void }
  ): () => void {
    // Asked for without recovery, unlike the message rail: progress is an
    // ephemeral projection of a run Postgres already owns, so a gap is nothing
    // to heal. The server does not honour that request (`agent` is
    // force_recovery in infra/centrifugo.json), which is why the flags alone
    // would have been a comment rather than a defence, and why the replay gate
    // below does the actual work: a reconnect after a laptop sleep replays every
    // frame of turns that finished minutes ago, and folding those in would put a
    // dead turn back on the sidebar with a fresh clock.
    return attach(
      centrifugoAgentChannelName(workspaceId, channelId, agentMemberId),
      { recoverable: false, positioned: false },
      (sub) => {
        const gate = createReplayGate();
        const onSubscribed = (ctx: SubscribedRecoveryContext) =>
          gate.onSubscribed(ctx);
        const onPublication = (ctx: { data?: unknown }) => {
          const event = ctx.data as AgentProgressEvent | undefined;
          if (
            !event ||
            (event.type !== "agent.status" && event.type !== "agent.partial") ||
            !event.payload
          ) {
            return;
          }
          // The replay batch is dropped EXCEPT for the frames that can only END
          // a turn — the same hole RN punched in this gate (channelRail.ts,
          // issue 994 2R H1), adopted here from the same core predicate so the two
          // clients cannot answer "is this turn over" differently.
          //
          // `isTerminalProgressFrame` records why letting them through is safe
          // BY CONSTRUCTION: `applyStatus`'s terminal branch only ever deletes
          // from the run table, so a replayed terminal frame cannot create a
          // turn, cannot refresh one, and cannot move a clock.
          //
          // What makes it necessary on the web is the laptop. A lid closed for
          // a minute is a socket gap, and a turn that ends inside that gap sends
          // its terminal frame into it; the resubscribe's replay is the only
          // place that frame is ever offered again. Dropping it left the sidebar
          // badge and the composer line claiming 「작업 중」 until the 90s TTL
          // swept them. 작업 패널(goal WEB-WP1) makes that worse rather than
          // equal: the panel is a surface someone is READING, and a run whose
          // ending we discarded sits there with a live-looking state chip.
          if (gate.isReplaying() && !isTerminalProgressFrame(event)) return;
          handlers.onEvent(event);
        };
        sub.on("subscribed", onSubscribed);
        sub.on("publication", onPublication);
        return () => {
          sub.off("subscribed", onSubscribed);
          sub.off("publication", onPublication);
        };
      }
    );
  }

  /**
   * 「작성 중」 (ADR-0149). **새 소켓이 아니다** — 이 파일의 `attach()`가 이미
   * 관리하는 그 centrifuge 클라이언트에 채널 하나를 더 붙인다.
   *
   * 세 가지가 다른 레일들과 다르고, 셋 다 서버 설정에서 따라 나온 것이다:
   *
   *   - **replay gate가 없다.** `agent` 네임스페이스에서 게이트가 필요했던 이유는
   *     `force_recovery`로 24시간 히스토리를 되쏘기 때문인데, `typing`은
   *     `history_size: 0`이다(infra/centrifugo.json). 되살릴 과거가 존재하지 않으므로
   *     막을 것도 없다.
   *   - **복구를 요구하지 않는다.** 끊긴 동안의 작성 중은 이미 만료됐다. 재구독 뒤
   *     첫 신호가 곧 현재 상태이고, 그것이 REST로 물어볼 것이 없는 유일한 레일인
   *     이유다.
   *   - **이미 만료된 신호는 버린다.** 지연된 프레임을 명부에 넣으면 다음 sweep까지
   *     한 번 깜박인다. 여기서 거르는 편이 값싸고, 판정 근거는 신호 자신이 들고 온
   *     `expires_at`이다(가드 4).
   */
  function subscribeTyping(
    workspaceId: string,
    channelId: string,
    handlers: { onTyping: (frame: TypingFrame) => void }
  ): () => void {
    return attach(
      centrifugoTypingChannelName(workspaceId, channelId),
      { recoverable: false, positioned: false },
      (sub) => {
        const onPublication = (ctx: { data?: unknown }) => {
          const frame = asTypingFrame(ctx.data);
          if (!frame) return;
          if (frame.payload.expires_at <= Date.now()) return;
          handlers.onTyping(frame);
        };
        sub.on("publication", onPublication);
        return () => {
          sub.off("publication", onPublication);
        };
      }
    );
  }

  /**
   * 작업공간 출석부 (ADR-0160 ② 가용성, #4692). **세어지려고** 구독한다: 이 채널
   * (`online:ws<WS>`)에 붙어 있는 동안 Centrifugo 의 presence 표에 「이 사람은 연결돼 있다」가
   * 적히고, 그 표는 서버만 읽어 명부 행의 `online` 으로 싣는다. 클라이언트가 이 구독에서
   * **받는 것은 없다** - 그래서 핸들러가 없고, 네임스페이스는 presence·history·publish·join/leave 를
   * 아무에게도 주지 않는다.
   *
   * 이 파일의 `attach()` 를 그대로 탄다(같은 소켓, 재연결 때 스스로 다시 구독, 소켓이 내려가면 함께
   * 내려간다). 복구도 위치 추적도 요구하지 않는다: 되살릴 과거가 없는 레일이다(`history_size: 0`).
   *
   * 거절(구서버·구설정의 `unknown channel`, 자격 만료의 403)은 이 구독 하나만 끝낸다 -
   * 연결은 그대로다(실측: 구독 `unsubscribed 102/403`, 연결 `connected` 유지). 그러면 명부에서
   * 이 사람은 연결 없음으로 보일 뿐이다.
   */
  function joinOnlineRollCall(workspaceId: string): () => void {
    return attach(
      centrifugoOnlineChannelName(workspaceId),
      { recoverable: false, positioned: false },
      () => () => {}
    );
  }

  function subscribeWorkSession(
    workspaceId: string,
    channelId: string,
    handlers: {
      onLifecycle: (frame: WorkSessionLifecycleFrame) => void;
      onToolTransition: (frame: WorkSessionToolTransitionFrame) => void;
      onAcpEvent: (frame: WorkSessionACPFrame) => void;
      onObserver: (frame: WorkSessionObserverFrame) => void;
      onControl?: (frame: WorkSessionControlFrame) => void;
      /** 팀 보드(#2863): 공유 켜짐·꺼짐·상태 변화. 신호일 뿐이니 받으면 GET으로 다시 읽는다. */
      onShareChanged?: (frame: WorkSessionShareChangedFrame) => void;
      /** 팀 보드(#3518): 호스팅 에이전트 작업 실행의 보드 상태 전환. 신호일 뿐이다. */
      onRunUpdated?: (frame: WorkRunUpdatedFrame) => void;
      onWorkItem?: (frame: unknown) => void;
      onResync: () => void;
    }
  ): () => void {
    // The SAME options the message rail asks for, because this is the same
    // Centrifugo channel and `attach` shares one subscription between them: a
    // second set of flags here would be a flag nobody reads, since whichever
    // caller arrives first creates the subscription.
    //
    // Which is exactly why the replay gate is not optional. The `ch:` namespace
    // IS recoverable, so a reconnect after a sleep replays every publication of
    // the gap, including the ACP frames of turns that ended minutes ago. Folding
    // those in would put a finished turn back on screen with a running clock,
    // which is the MOMO-789 blocker. Replayed frames are dropped and `onResync`
    // asks the caller to re-read Postgres instead, which is the only surface
    // that can answer "what is true now".
    return attach(
      centrifugoChannelName(workspaceId, channelId),
      { recoverable: true, positioned: true },
      (sub) => {
        const gate = createReplayGate();
        const onSubscribed = (ctx: SubscribedRecoveryContext) => {
          gate.onSubscribed(ctx);
          handlers.onResync();
        };
        const onPublication = (ctx: { data?: unknown }) => {
          if (gate.isReplaying()) return;
          const lifecycle = asWorkSessionLifecycleFrame(ctx.data);
          if (lifecycle) {
            handlers.onLifecycle(lifecycle);
            return;
          }
          const transition = asWorkSessionToolTransitionFrame(ctx.data);
          if (transition) {
            handlers.onToolTransition(transition);
            return;
          }
          const observer = asWorkSessionObserverFrame(ctx.data);
          if (observer) {
            handlers.onObserver(observer);
            return;
          }
          // Classified before the ACP arm for the same reason the two above
          // are: this envelope is a boundary fact, not a session event, and
          // the ACP parser would reject it anyway. Ordering it here keeps the
          // cheap discriminated checks together.
          const control = asWorkSessionControlFrame(ctx.data);
          if (control) {
            handlers.onControl?.(control);
            return;
          }
          // 공유 변화도 경계 사실이다: ACP 파서는 이 봉투를 어차피 거절한다.
          const shareChanged = asWorkSessionShareChangedFrame(ctx.data);
          if (shareChanged) {
            handlers.onShareChanged?.(shareChanged);
            return;
          }
          const runUpdated = asWorkRunUpdatedFrame(ctx.data);
          if (runUpdated) {
            handlers.onRunUpdated?.(runUpdated);
            return;
          }
          // 업무 얇은 프레임(#7271): 신호일 뿐이라 봉투째 넘긴다. ACP 파서는 이 봉투를 어차피 거절한다.
          const type = (ctx.data as { type?: unknown } | null | undefined)?.type;
          if (type === "work_item.event" || type === "work_item.changed") {
            handlers.onWorkItem?.(ctx.data);
            return;
          }
          const acp = asWorkSessionACPFrame(ctx.data);
          if (acp) handlers.onAcpEvent(acp);
        };
        sub.on("subscribed", onSubscribed);
        sub.on("publication", onPublication);
        return () => {
          sub.off("subscribed", onSubscribed);
          sub.off("publication", onPublication);
        };
      }
    );
  }

  function subscribeCascade(
    workspaceId: string,
    channelId: string,
    handlers: { onFallback: (frame: CascadeFallbackFrame) => void }
  ): () => void {
    // The SAME flags the message rail asks for, because `attach` hands back the
    // one subscription this channel already has; whichever caller arrives first
    // creates it. No replay gate: see the note above the frame type.
    return attach(
      centrifugoChannelName(workspaceId, channelId),
      { recoverable: true, positioned: true },
      (sub) => {
        const onPublication = (ctx: { data?: unknown }) => {
          const frame = asCascadeFallbackFrame(ctx.data);
          if (frame) handlers.onFallback(frame);
        };
        sub.on("publication", onPublication);
        return () => {
          sub.off("publication", onPublication);
        };
      }
    );
  }

  function subscribeHuddle(
    workspaceId: string,
    channelId: string,
    handlers: {
      onLifecycle: (frame: HuddleLifecycleFrame) => void;
      onResync: () => void;
    }
  ): () => void {
    return attach(
      centrifugoChannelName(workspaceId, channelId),
      { recoverable: true, positioned: true },
      (sub) => {
        const gate = createReplayGate();
        const onSubscribed = (ctx: SubscribedRecoveryContext) => {
          gate.onSubscribed(ctx);
          // REST owns current liveness. This also heals a non-recovered gap.
          handlers.onResync();
        };
        const onPublication = (ctx: { data?: unknown }) => {
          if (gate.isReplaying()) return;
          const frame = asHuddleLifecycleFrame(ctx.data);
          if (frame) handlers.onLifecycle(frame);
        };
        sub.on("subscribed", onSubscribed);
        sub.on("publication", onPublication);
        return () => {
          sub.off("subscribed", onSubscribed);
          sub.off("publication", onPublication);
        };
      }
    );
  }

  // ADR-0200 D2: the hosted-agent run ledger signal rides the channel topic.
  // A frame only says "read again" (no stage text, no sequence on the wire), so
  // a replayed one is dropped and `onResync` heals the gap from REST.
  function subscribeRunEvents(
    workspaceId: string,
    channelId: string,
    handlers: {
      onRunEvent: (frame: AgentRunEventFrame) => void;
      onResync: () => void;
    }
  ): () => void {
    return attach(
      centrifugoChannelName(workspaceId, channelId),
      { recoverable: true, positioned: true },
      (sub) => {
        const gate = createReplayGate();
        const onSubscribed = (ctx: SubscribedRecoveryContext) => {
          gate.onSubscribed(ctx);
          handlers.onResync();
        };
        const onPublication = (ctx: { data?: unknown }) => {
          if (gate.isReplaying()) return;
          const frame = asAgentRunEventFrame(ctx.data);
          if (frame) handlers.onRunEvent(frame);
        };
        sub.on("subscribed", onSubscribed);
        sub.on("publication", onPublication);
        return () => {
          sub.off("subscribed", onSubscribed);
          sub.off("publication", onPublication);
        };
      }
    );
  }

  // ADR-0188 D2 (#2778): the owner's user-limited notice channel. The frame
  // is handed over raw; `asWorkHostNotice` (core) decides what it is.
  function subscribeWorkHostNotices(
    memberId: string,
    handlers: { onNotice: (data: unknown) => void }
  ): () => void {
    return attach(
      workHostNoticeChannelName(memberId),
      { recoverable: true, positioned: true },
      (sub) => {
        const onPublication = (ctx: { data?: unknown }) =>
          handlers.onNotice(ctx.data);
        sub.on("publication", onPublication);
        return () => {
          sub.off("publication", onPublication);
        };
      }
    );
  }

  // ADR-0199 D7 (#3684): the member's inbox signals ride the personal read-state
  // channel. Frames hold ids and times only; the caller re-reads the inbox.
  function subscribeInbox(
    memberId: string,
    handlers: { onEvent: (event: InboxEvent) => void; onResync: () => void }
  ): () => void {
    return attach(
      readStateRailChannelName(memberId),
      { recoverable: true, positioned: true },
      (sub) => {
        const onSubscribed = () => handlers.onResync();
        const onPublication = (ctx: { data?: unknown }) => {
          const event = asInboxEvent(ctx.data);
          if (event) handlers.onEvent(event);
        };
        sub.on("subscribed", onSubscribed);
        sub.on("publication", onPublication);
        return () => {
          sub.off("subscribed", onSubscribed);
          sub.off("publication", onPublication);
        };
      }
    );
  }

  // ADR-0124 amendment 4 (#5667, #5660): `followed_unread.updated` rides the SAME personal channel (`attach`
  // shares the one subscription). Ids only: the caller re-reads the read-state list. Every other type is dropped.
  function subscribeFollowedUnread(
    memberId: string,
    handlers: { onSignal: () => void; onResync: () => void }
  ): () => void {
    return attach(
      readStateRailChannelName(memberId),
      { recoverable: true, positioned: true },
      (sub) => {
        const onSubscribed = () => handlers.onResync();
        const onPublication = (ctx: { data?: unknown }) => {
          if (isFollowedUnreadSignal(ctx.data)) handlers.onSignal();
        };
        sub.on("subscribed", onSubscribed);
        sub.on("publication", onPublication);
        return () => {
          sub.off("subscribed", onSubscribed);
          sub.off("publication", onPublication);
        };
      }
    );
  }

  // #8126: `dm.members.changed`도 같은 개인 채널(`attach`가 구독 하나를 나눠 쓴다)로 온다.
  // 대화 번호만 실려 있어 받으면 대화 목록을 다시 읽는다. 다른 종류나 모양이 틀린 프레임은 버린다.
  function subscribeDmMembers(
    memberId: string,
    handlers: { onSignal: (channelId: string) => void; onResync: () => void }
  ): () => void {
    return attach(
      readStateRailChannelName(memberId),
      { recoverable: true, positioned: true },
      (sub) => {
        const onSubscribed = () => handlers.onResync();
        const onPublication = (ctx: { data?: unknown }) => {
          const channelId = dmMembersChangedChannelId(ctx.data);
          if (channelId !== null) handlers.onSignal(channelId);
        };
        sub.on("subscribed", onSubscribed);
        sub.on("publication", onPublication);
        return () => {
          sub.off("subscribed", onSubscribed);
          sub.off("publication", onPublication);
        };
      }
    );
  }

  // ADR-0208 D12 (#4215): the scheduled-message signal rides the SAME personal channel as the inbox
  // signals (`attach` shares the one subscription). `asInboxEvent` drops every other type, so this
  // caller reads its own: `asScheduledMessageFrame` returns null for anything that is not
  // `scheduled_message.updated`. A frame carries ids, status and time only, so the caller reads the
  // list again for the text and `onResync` heals what a dropped socket missed.
  function subscribeScheduled(
    memberId: string,
    handlers: { onEvent: (frame: ScheduledMessageFrame) => void; onResync: () => void }
  ): () => void {
    return attach(
      readStateRailChannelName(memberId),
      { recoverable: true, positioned: true },
      (sub) => {
        const onSubscribed = () => handlers.onResync();
        const onPublication = (ctx: { data?: unknown }) => {
          const frame = asScheduledMessageFrame(ctx.data);
          if (frame) handlers.onEvent(frame);
        };
        sub.on("subscribed", onSubscribed);
        sub.on("publication", onPublication);
        return () => {
          sub.off("subscribed", onSubscribed);
          sub.off("publication", onPublication);
        };
      }
    );
  }

  // #8202: the project screens read `work_item.changed` off the SAME personal channel. No parsing here on purpose (see the type).
  function subscribePersonal(
    memberId: string,
    handlers: { onFrame: (frame: unknown) => void; onResync: () => void }
  ): () => void {
    return attach(
      readStateRailChannelName(memberId),
      { recoverable: true, positioned: true },
      (sub) => {
        const onSubscribed = () => handlers.onResync();
        const onPublication = (ctx: { data?: unknown }) => handlers.onFrame(ctx.data);
        sub.on("subscribed", onSubscribed);
        sub.on("publication", onPublication);
        return () => {
          sub.off("subscribed", onSubscribed);
          sub.off("publication", onPublication);
        };
      }
    );
  }

  // ADR-0122 증보 D-H6 (#2763, #2766): 채널의 허들 수명 프레임이 **같은 모양으로** 내 개인 채널에도 온다(`room_channel` 키 없이, 그 채널의
  // 살아 있는 활성 멤버에게만). 사이드바가 채널마다 방을 구독하지 않고도 어디서 통화 중인지 알게 하는 길이다. 프레임은 무효화 신호일 뿐이라
  // 값(`active_huddle`)은 채널 목록을 다시 읽어 얻는다. `attach`가 개인 채널 구독을 다른 신호와 나눠 쓴다.
  function subscribeHuddleSignals(
    memberId: string,
    handlers: { onSignal: (frame: HuddleLifecycleFrame) => void; onResync: () => void }
  ): () => void {
    return attach(
      readStateRailChannelName(memberId),
      { recoverable: true, positioned: true },
      (sub) => {
        const onSubscribed = () => handlers.onResync();
        const onPublication = (ctx: { data?: unknown }) => {
          const frame = asHuddleLifecycleFrame(ctx.data);
          if (frame) handlers.onSignal(frame);
        };
        sub.on("subscribed", onSubscribed);
        sub.on("publication", onPublication);
        return () => {
          sub.off("subscribed", onSubscribed);
          sub.off("publication", onPublication);
        };
      }
    );
  }

  const handle: RealtimeHandle = {
    subscribeHuddleSignals,
    subscribeInbox,
    subscribeFollowedUnread,
    subscribeDmMembers,
    subscribeScheduled,
    subscribePersonal,
    subscribeWorkHostNotices,
    subscribeChannel,
    joinOnlineRollCall,
    subscribeAgent,
    subscribeTyping,
    subscribeWorkSession,
    subscribeCascade,
    subscribeRunEvents,
    subscribeHuddle,
    reconnect: () => {
      client.disconnect();
      client.connect();
    },
    lastHeardAt: () => heardAt,
    dispose: () => {
      expressionWatchers.delete(handle);
      shared.clear();
      client.disconnect();
    },
  };
  expressionWatchers.set(handle, (workspaceId, changed, resync, detail) => attach(
    `expressions:ws${workspaceId.toUpperCase()}`, { recoverable: true, positioned: true }, (sub) => {
      const onSubscribed = () => resync();
      const onPublication = (ctx: { data?: unknown }) => {
        const found = readExpressionChangeDetail(workspaceId, ctx.data);
        if (found) { detail?.(found); return; }
        if (matchesExpressionContract("Changed", ctx.data)) changed(ctx.data as ExpressionChanged);
      };
      sub.on("subscribed", onSubscribed);
      sub.on("publication", onPublication);
      return () => { sub.off("subscribed", onSubscribed); sub.off("publication", onPublication); };
    }
  ));
  return handle;
}

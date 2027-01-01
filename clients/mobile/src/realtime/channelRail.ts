import type {Centrifuge, Subscription} from 'centrifuge';
import {isTerminalProgressFrame} from '@momo/core/features/agents/agentRail';
import {
  asInboxEvent,
  dmMembersChangedChannelId,
  readStateRailChannelName,
} from '@momo/core/features/inbox/serverInbox';
import {
  readExpressionChangedVersion,
  readExpressionChangeDetail,
} from '@momo/core/features/expressions/changeNotice';
import type {ExpressionChangedDetail} from '@momo/core/features/expressions/types';
import {
  asAgentRunEventFrame,
  asMessageDeletedFrame,
  asPinFrame,
  asReactionFrame,
  asTypingFrame,
  asUnfurlFrame,
  asWorkSessionACPFrame,
  asWorkSessionControlFrame,
  asWorkSessionLifecycleFrame,
  asWorkSessionObserverFrame,
  asWorkRunUpdatedFrame,
  asWorkSessionShareChangedFrame,
  asWorkSessionToolTransitionFrame,
  centrifugoAgentChannelName,
  centrifugoChannelName,
  centrifugoOnlineChannelName,
  relayedRoomChannel,
  centrifugoTypingChannelName,
  createReplayGate,
  type AgentProgressEvent,
  type AgentRunEventFrame,
  type MessageDeletedEvent,
  type MessageNewEvent,
  type PinEvent,
  type ReactionEvent,
  type RealtimeHandle,
  type SubscribedRecoveryContext,
  type TypingFrame,
  type UnfurlEvent,
} from '@momo/core/lib/realtimeEvents';

// =============================================================================
// `subscribeChannel`, implemented at last.
//
// `centrifugeTransport.ts` landed in goal RN-C3 with a note saying it did not
// implement `RealtimeHandle` because there was no caller: "Writing it now would
// be writing it against no caller." The timeline is that caller, so the half of
// the interface it needs is written here — and only that half.
//
// ## Why this is a SLICE and not the whole `RealtimeHandle`
//
// The core's `RealtimeHandle` has six subscribe methods. Four of them still
// serve surfaces this client does not have: work sessions, provider-cascade
// notices and huddles. Implementing them now would repeat exactly the mistake
// the scaffold refused to make, and worse — untested subscription bookkeeping
// that looks finished is more dangerous than an absent method, because the
// batch that finally needs it will trust it.
//
// So the type below is a structural SLICE of the core interface
// (`Pick<RealtimeHandle, "subscribeChannel" | "subscribeAgent" |
// "subscribeTyping">`). It is not a parallel invention: each signature is
// checked against the core's by the `Pick`, so the day the others arrive they
// widen this type rather than reconciling with it. `subscribeAgent` was the
// first one to arrive that way (goal RN-T2) and `subscribeTyping` the second
// (goal B3 M2) — the `Pick` grew by one name each time and nothing else about
// this file's shape changed.
//
// ## The refcount is not premature
//
// One Centrifugo subscription per channel name, shared, released by the last
// caller. Two callers exist the moment a conversation is open on this client:
// the timeline, and the same channel's re-subscribe after the background policy
// cycles the socket. `clients/web/src/lib/realtime.ts` learned this the hard
// way with its notification rail — the first caller to unmount unsubscribed a
// channel the other was still reading. Copying the ownership rule costs 20
// lines; rediscovering it costs a silent dead feed.
//
// ## The replay gate is on the agent rail and NOT on the message rail
//
// The web sibling gates replays on the agent, work-session and huddle rails and
// not on the message one, and this follows it exactly. Message frames are keyed
// by `seq` and `reconcileMessages` folds a replayed publication onto the row it
// already holds, so a replay is harmless — and it is not merely harmless, it is
// the point: the gap is exactly what a recovering subscription is for.
//
// A progress frame carries no `seq` and nothing folds it onto anything. It is a
// claim that an agent is working RIGHT NOW, so a replayed one is a claim about
// a turn that ended during the gap. `infra/centrifugo.json` gives the `agent`
// namespace `force_recovery: true` with `history_size: 100` and `history_ttl:
// 24h`, which means asking for `recoverable: false` is a request the server
// declines — the flags below are documentation and `createReplayGate` is the
// actual defence. Measured on web 2026-07-25: a 25s cut replayed all 8 frames of
// a finished turn on resubscribe.
//
// The gate has ONE hole in it, cut on purpose: a terminal `agent.status` is let
// through even while replaying. That same 24h history is where the frame saying
// the turn is OVER lives, and dropping it is how a phone came back from the app
// switcher to a badge that had nothing behind it. See `isTerminalProgressFrame`.
// =============================================================================

export type ChannelHandlers = Parameters<
  RealtimeHandle['subscribeChannel']
>[2];

export type AgentHandlers = Parameters<RealtimeHandle['subscribeAgent']>[3];

type TypingHandlers = Parameters<
  RealtimeHandle['subscribeTyping']
>[2];

/**
 * The slice of the core's realtime port this client implements.
 *
 * Both methods are taken from `RealtimeHandle` by `Pick`, so neither signature
 * can drift from the core's contract without a type error here.
 */
export type ChannelRail = Pick<
  RealtimeHandle,
  | 'subscribeChannel'
  | 'subscribeAgent'
  | 'subscribeTyping'
  // N2 (#3594): 작업 상세의 답 조각. 이 한 방법만 늘렸다.
  | 'subscribeWorkSession'
  // 프로젝트 업무의 신호(#8202, ADR-0236 D10). 방이 없는 업무라 내 개인 채널로 온다. 코어에서 선택 칸이다.
  | 'subscribePersonal'
  // DM 참여자 바뀜 신호(#8126). 같은 개인 채널 구독을 나눠 쓴다.
  | 'subscribeDmMembers'
  // 인박스 항목 바뀜 신호(#8126, ADR-0199 D7). 같은 개인 채널 구독을 나눠 쓴다.
  | 'subscribeInbox'
> & {
  /**
   * 작업공간 출석부에 **세어진다**(ADR-0160 ② 가용성, #4692). `online:ws<WS>` 에 붙어 있는 동안 Centrifugo 의
   * presence 표에 「이 사람은 연결돼 있다」가 적히고, 그 표는 서버만 읽어 명부 행의 `online` 으로 싣는다. 이
   * 구독에서 **받는 것은 없다**(핸들러가 없다). 다른 구독과 같은 refcount·같은 소켓이고, 소켓이 백그라운드
   * 정책으로 내려가면 함께 내려가서 그동안 이 폰은 「접속 없음」으로 보인다(그것이 폰에서 「온라인」의 뜻이다).
   */
  subscribeExpressions?: (
    workspaceId: string,
    handlers: {
      /** 옛 알림(`expression.changed`). `version` 은 같은 version 의 상세가 먼저 처리됐는지 알아보는 열쇠이고, 읽을 수 없으면 `null` 이다. */
      onChanged: (version?: string | null) => void;
      /** 상세 알림(`expression.changed.detail`, ADR-0218 §15). 없으면 상세는 무시된다(옛 처리기와 같다). */
      onDetail?: (detail: ExpressionChangedDetail) => void;
      onResync: () => void;
    },
  ) => () => void;
  joinOnlineRollCall: (workspaceId: string) => () => void;
  /**
   * 팀 작업 보드의 **신호**(#2864, ADR-0194 D8). 한 채널의 공유 변화·세션 수명주기·도구
   * 전환 프레임을 듣고, 프레임 안의 값은 하나도 넘기지 않는다: 받은 쪽은 REST 로 다시
   * 읽고 그 답이 진실이다. 재구독(되쏘기 포함)도 같은 신호다. 메시지 레일과 같은 구독을
   * 같은 refcount 로 쓴다.
   */
  subscribeWorkBoard: (
    workspaceId: string,
    channelId: string,
    handlers: {onSignal: () => void},
  ) => () => void;
  /**
   * hosted 에이전트 run 원장의 **신호**(`agent.run.event`, ADR-0200 D2, U4 #3750).
   * 프레임은 run id·채널 id·종류뿐이고 단계 문자열도 순번도 싣지 않는다: 받은 쪽은 그
   * 채널의 진행 목록을 REST로 다시 읽고 그 답이 진실이다. 재구독(되쏘기 포함)도 같은
   * 신호다. 메시지 레일과 같은 구독을 같은 refcount로 쓴다.
   */
  subscribeRunEvents: (
    workspaceId: string,
    channelId: string,
    handlers: {
      /** 프레임은 run id를 알려 준다(#3824: 그 run의 원장만 다시 읽게). */
      onRunEvent: (frame?: AgentRunEventFrame) => void;
      onResync: () => void;
    },
  ) => () => void;
};

/**
 * Wire the message rail onto an already-built Centrifuge client.
 *
 * Takes the client rather than a URL because the socket's lifecycle belongs to
 * `createRealtimeTransport` — it owns the background grace period, the network
 * -type reconnect and the token source (ADR-0137 D4). Two things opening
 * sockets would mean two sockets, and the second one would not honour any of
 * that policy.
 */
export function createChannelRail(
  getClient: () => Centrifuge,
  /**
   * 로그인한 멤버(ADR-0177 증보 2026-11-14 D17, #5876). 있으면 방 구독이 개인 채널(`user:read-state#<나>`)로 옮겨 온 그 방의 프레임
   * (`room_channel`)도 받는다 - 웹 `createRealtime(…, selfMemberId)` 와 같다. 구독 때마다 부른다(세션이 바뀌어도 낡은 값을 쥐지 않는다).
   * 없거나 `null` 이면 지금까지처럼 방 채널만 듣는다.
   */
  getSelfMemberId: () => string | null = () => null,
): ChannelRail {
  const shared = new Map<string, {sub: Subscription; refs: number}>();

  function attach(
    name: string,
    options: {recoverable: boolean; positioned: boolean},
    wire: (sub: Subscription) => () => void,
  ): () => void {
    const client = getClient();
    let entry = shared.get(name);
    if (!entry) {
      // `getSubscription` first: centrifuge-js throws if a second subscription
      // is created for a name it already holds, and it can hold one this map
      // does not know about after a reconnect rebuilt them.
      const sub =
        client.getSubscription(name) ?? client.newSubscription(name, options);
      entry = {sub, refs: 0};
      shared.set(name, entry);
    }
    entry.refs += 1;
    const sub = entry.sub;
    const detach = wire(sub);
    if (sub.state !== 'subscribed') sub.subscribe();

    let released = false;
    return () => {
      // A double cleanup must not release someone else's ref. React runs effect
      // cleanups twice under StrictMode, so this is a real path, not a defence
      // against a hypothetical caller.
      if (released) return;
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

  return {
    subscribeExpressions(workspaceId, handlers) {
      return attach(`expressions:ws${workspaceId.toUpperCase()}`, {recoverable: false, positioned: false}, sub => {
        const publication = (ctx: {data?: unknown}) => {
          // 상세 알림은 다른 `type` 이라 아래 옛 읽기는 이것을 알림으로 보지 않는다 — 옛 폰이 그대로 무시하는 까닭이다(ADR-0218 §15 P3).
          const detail = readExpressionChangeDetail(workspaceId, ctx.data);
          if (detail) {
            handlers.onDetail?.(detail);
            return;
          }
          const frame = ctx.data as {type?: string; workspaceId?: string} | undefined;
          if (frame?.type === 'expression.changed' && frame.workspaceId?.toLowerCase() === workspaceId.toLowerCase()) {
            handlers.onChanged(readExpressionChangedVersion(frame));
          }
        };
        sub.on('publication', publication);
        sub.on('subscribed', handlers.onResync);
        return () => { sub.off('publication', publication); sub.off('subscribed', handlers.onResync); };
      });
    },
    // 복구도 위치 추적도 요구하지 않는다: 되살릴 과거가 없는 레일이다(`history_size: 0`). 거절(구서버·구설정의
    // `unknown channel`, 자격 만료의 403)은 이 구독 하나만 끝내고 연결은 그대로다(실측).
    joinOnlineRollCall(workspaceId) {
      return attach(
        centrifugoOnlineChannelName(workspaceId),
        {recoverable: false, positioned: false},
        () => () => {},
      );
    },
    subscribeChannel(workspaceId, channelId, handlers: ChannelHandlers) {
      const roomName = centrifugoChannelName(workspaceId, channelId);
      // 방 채널로 온 프레임과 개인 채널로 옮겨 온 프레임이 **같은 처리**를 지난다(적용은 seq·id 기준이라 멱등 - 같은 프레임이 둘 다 와도 결과가 같다).
      const onPublication = (ctx: {data?: unknown}) => {
        const event = ctx.data as MessageNewEvent | undefined;
        if (
          event &&
          (event.type === 'message.new' || event.type === 'message.edited') &&
          event.payload
        ) {
          handlers.onMessage(event);
          return;
        }
        // The tombstone and reaction frames ride the same channel as the
        // message they annotate and reuse its `seq`, so they arrive here in
        // order behind it rather than on a rail of their own.
        const tombstone: MessageDeletedEvent | null = asMessageDeletedFrame(
          ctx.data,
        );
        if (tombstone) {
          handlers.onMessageDeleted?.(tombstone);
          return;
        }
        const reaction: ReactionEvent | null = asReactionFrame(ctx.data);
        if (reaction) {
          handlers.onReaction?.(reaction);
          return;
        }
        // 이슈 #1112 — pin rides the same channel and reuses the target's
        // `seq` too, so the pin list and the timeline can never disagree
        // about which message a frame is about.
        const pin: PinEvent | null = asPinFrame(ctx.data);
        if (pin) {
          handlers.onPin?.(pin);
          return;
        }
        // ADR-0170 D5 — 링크 카드의 전체 투영(`message.unfurl`)과 작성자의 지우기(`message.unfurl.removed`)도
        // 같은 채널·같은 `seq` 를 쓴다. 모르는 프레임은 여기서 조용히 끝난다(옛 서버·새 종류).
        const unfurl: UnfurlEvent | null = asUnfurlFrame(ctx.data);
        if (unfurl) handlers.onUnfurl?.(unfurl);
      };
      const detachRoom = attach(
        roomName,
        {recoverable: true, positioned: true},
        sub => {
          const onSubscribed = (ctx: SubscribedRecoveryContext) => {
            handlers.onSubscribed(ctx);
          };
          const interrupt = () => handlers.onInterrupted?.();
          sub.on('subscribed', onSubscribed);
          sub.on('subscribing', interrupt);
          sub.on('unsubscribed', interrupt);
          sub.on('publication', onPublication);
          // 이미 살아 있는 구독에 붙었다: 이 손의 다음 `subscribed` 는 재연결이다(#5885).
          if (sub.state === 'subscribed') handlers.onAttachedLive?.();
          return () => {
            sub.off('subscribed', onSubscribed);
            sub.off('subscribing', interrupt);
            sub.off('unsubscribed', interrupt);
            sub.off('publication', onPublication);
          };
        },
      );
      // 개인 채널로 옮겨 온 이 방의 프레임(D17): 1:1 에서 상대가 나간 방의 하한 아래 옛 글에 대한 뒤늦은 수정·반응·고정은 방 채널이 아니라 볼 수
      // 있는 멤버의 개인 채널로 온다. `room_channel` 이 **이 방**이면(대소문자 무시) 방 프레임과 같이 처리하고, 다른 방 이름·`room_channel` 없는
      // 신호는 넘기지 않는다. 이 구독의 `subscribed`(복구)는 방의 첫 구독·되살림 판정이 아니라서 `onSubscribed` 에 잇지 않는다. 그런 프레임을
      // 안 보내는 옛 서버에서는 아무 일도 없다. 하한 아래 프레임을 거르는 것은 처리기(`useTimeline` 의 `isBelowHistoryFloor`)의 몫이다.
      const self = getSelfMemberId();
      const detachRelay =
        self === null
          ? null
          : attach(
              readStateRailChannelName(self),
              {recoverable: true, positioned: true},
              sub => {
                const onRelayed = (ctx: {data?: unknown}) => {
                  const room = relayedRoomChannel(ctx.data);
                  if (room !== null && room.toUpperCase() === roomName.toUpperCase()) onPublication(ctx);
                };
                sub.on('publication', onRelayed);
                return () => sub.off('publication', onRelayed);
              },
            );
      return () => {
        detachRoom();
        detachRelay?.();
      };
    },

    // 웹 `lib/realtime.ts`와 같다: 프레임을 읽지 않고 넘긴다(`work_item.changed`에는 `ts`가 없다). 방 구독이 이미 붙잡은 개인 채널이면 그 구독을
    // 나눠 쓰는데, 살아 있는 구독에 붙은 손에는 `subscribed`가 오지 않는다. 붙기 전의 것은 놓쳤을 수 있으니 바로 한 번 알린다.
    subscribePersonal(memberId, handlers) {
      return attach(
        readStateRailChannelName(memberId),
        {recoverable: true, positioned: true},
        sub => {
          const onSubscribed = () => handlers.onResync();
          const onPublication = (ctx: {data?: unknown}) => handlers.onFrame(ctx.data);
          sub.on('subscribed', onSubscribed);
          sub.on('publication', onPublication);
          if (sub.state === 'subscribed') handlers.onResync();
          return () => {
            sub.off('subscribed', onSubscribed);
            sub.off('publication', onPublication);
          };
        },
      );
    },

    // DM 참여자 바뀜 신호(#8126). 새 구독을 만들지 않고 이미 듣는 개인 채널 구독을 나눠 쓴다.
    subscribeDmMembers(memberId, handlers) {
      return attach(
        readStateRailChannelName(memberId),
        {recoverable: true, positioned: true},
        sub => {
          const onSubscribed = () => handlers.onResync();
          const onPublication = (ctx: {data?: unknown}) => {
            const channelId = dmMembersChangedChannelId(ctx.data);
            if (channelId !== null) handlers.onSignal(channelId);
          };
          sub.on('subscribed', onSubscribed);
          sub.on('publication', onPublication);
          return () => {
            sub.off('subscribed', onSubscribed);
            sub.off('publication', onPublication);
          };
        },
      );
    },

    // 인박스 항목 바뀜 신호(#8126, 웹 `subscribeInbox`와 같은 규칙). 이미 듣는 개인 채널 구독을 나눠 쓴다.
    subscribeInbox(memberId, handlers) {
      return attach(
        readStateRailChannelName(memberId),
        {recoverable: true, positioned: true},
        sub => {
          const onSubscribed = () => handlers.onResync();
          const onPublication = (ctx: {data?: unknown}) => {
            const event = asInboxEvent(ctx.data);
            if (event !== null) handlers.onEvent(event);
          };
          sub.on('subscribed', onSubscribed);
          sub.on('publication', onPublication);
          return () => {
            sub.off('subscribed', onSubscribed);
            sub.off('publication', onPublication);
          };
        },
      );
    },

    // N2 (#3594). 작업 상세가 열려 있는 동안 ACP 프레임(`agent.partial` 등)을 듣는다.
    // 웹 `subscribeWorkSession` 과 같은 분류·같은 구독·같은 옵션이다(`ch:` 채널은 메시지
    // 레일과 한 구독을 나눠 쓴다). 되쏘기(replay)는 접어 넣지 않고 버린 뒤 `onResync` 로
    // 읽기에서 다시 맞춘다: 끝난 턴의 프레임이 달리는 시계로 되살아나는 것이 MOMO-789다.
    subscribeWorkSession(workspaceId, channelId, handlers) {
      return attach(
        centrifugoChannelName(workspaceId, channelId),
        {recoverable: true, positioned: true},
        sub => {
          const gate = createReplayGate();
          const onSubscribed = (ctx: SubscribedRecoveryContext) => {
            gate.onSubscribed(ctx);
            handlers.onResync();
          };
          const onPublication = (ctx: {data?: unknown}) => {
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
            const control = asWorkSessionControlFrame(ctx.data);
            if (control) {
              handlers.onControl?.(control);
              return;
            }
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
            const acp = asWorkSessionACPFrame(ctx.data);
            if (acp) handlers.onAcpEvent(acp);
          };
          sub.on('subscribed', onSubscribed);
          sub.on('publication', onPublication);
          return () => {
            sub.off('subscribed', onSubscribed);
            sub.off('publication', onPublication);
          };
        },
      );
    },

    subscribeRunEvents(workspaceId, channelId, handlers) {
      // 메시지 레일과 같은 옵션이어야 한다(`attach`는 먼저 온 호출의 구독을 나눠 쓴다).
      return attach(
        centrifugoChannelName(workspaceId, channelId),
        {recoverable: true, positioned: true},
        sub => {
          const gate = createReplayGate();
          const onSubscribed = (ctx: SubscribedRecoveryContext) => {
            gate.onSubscribed(ctx);
            // 끊긴 동안 놓친 프레임은 오지 않는다. 읽기로 고친다.
            handlers.onResync();
          };
          const onPublication = (ctx: {data?: unknown}) => {
            if (gate.isReplaying()) return;
            const frame = asAgentRunEventFrame(ctx.data);
            if (frame) handlers.onRunEvent(frame);
          };
          sub.on('subscribed', onSubscribed);
          sub.on('publication', onPublication);
          return () => {
            sub.off('subscribed', onSubscribed);
            sub.off('publication', onPublication);
          };
        },
      );
    },

    subscribeWorkBoard(workspaceId, channelId, handlers) {
      // 메시지 레일과 같은 옵션이어야 한다: `attach` 는 먼저 온 호출이 만든 구독을
      // 나눠 쓰므로, 여기서 다른 플래그를 주면 아무도 읽지 않는 플래그다.
      return attach(
        centrifugoChannelName(workspaceId, channelId),
        {recoverable: true, positioned: true},
        sub => {
          const gate = createReplayGate();
          const onSubscribed = (ctx: SubscribedRecoveryContext) => {
            gate.onSubscribed(ctx);
            // 놓친 것은 읽기로 고친다.
            handlers.onSignal();
          };
          const onPublication = (ctx: {data?: unknown}) => {
            if (gate.isReplaying()) return;
            if (
              asWorkSessionShareChangedFrame(ctx.data) ||
              // 호스팅 에이전트 작업 실행의 보드 상태 전환(#3518). 신호만이다.
              asWorkRunUpdatedFrame(ctx.data) ||
              asWorkSessionLifecycleFrame(ctx.data) ||
              asWorkSessionToolTransitionFrame(ctx.data)
            ) {
              handlers.onSignal();
            }
          };
          sub.on('subscribed', onSubscribed);
          sub.on('publication', onPublication);
          return () => {
            sub.off('subscribed', onSubscribed);
            sub.off('publication', onPublication);
          };
        },
      );
    },

    // =======================================================================
    // 「작성 중」 (ADR-0149). **새 소켓이 아니다** — 위의 `attach` 가 이미 관리
    // 하는 그 centrifuge 클라이언트에 채널 하나를 더 붙인다. 패킷의 하드 규칙이
    // 그것이고, 그 규칙이 있는 이유는 이 클라이언트의 소켓 수명이
    // `centrifugeTransport` 의 것이기 때문이다: 두 번째 소켓은 백그라운드 유예도
    // 네트워크 재연결도 토큰 갱신도 하나도 물려받지 못한다.
    //
    // 다른 레일과 세 가지가 다르고, 셋 다 서버 설정에서 따라 나온 것이다:
    //
    //   - **replay gate 가 없다.** `agent` 네임스페이스에서 게이트가 필요했던
    //     이유는 `force_recovery` 로 24시간 히스토리를 되쏘기 때문인데, `typing`
    //     은 `history_size: 0` 이다(infra/centrifugo.json). 되살릴 과거가 존재
    //     하지 않으므로 막을 것도 없다.
    //   - **복구를 요구하지 않는다.** 끊긴 동안의 작성 중은 이미 만료됐다.
    //     재구독 뒤 첫 신호가 곧 현재 상태이고, 그래서 REST 로 물어볼 것이 없는
    //     유일한 레일이다.
    //   - **`onSubscribed` 를 안 듣는다.** 다른 두 레일은 그 콜백으로 복구
    //     여부를 판정하는데 여기에는 판정할 복구가 없다.
    //
    // 이미 만료된 프레임은 여기서 버린다. 지연돼 도착한 신호를 명부에 넣으면
    // 다음 sweep 까지 한 번 깜박이고, 판정 근거는 신호 자신이 들고 온
    // `expires_at` 이다(가드 4) — 서버에 물을 필요가 없다.
    // =======================================================================
    subscribeTyping(workspaceId, channelId, handlers: TypingHandlers) {
      return attach(
        centrifugoTypingChannelName(workspaceId, channelId),
        {recoverable: false, positioned: false},
        sub => {
          const onPublication = (ctx: {data?: unknown}) => {
            const frame: TypingFrame | null = asTypingFrame(ctx.data);
            if (!frame) return;
            if (frame.payload.expires_at <= Date.now()) return;
            handlers.onTyping(frame);
          };
          sub.on('publication', onPublication);
          return () => {
            sub.off('publication', onPublication);
          };
        },
      );
    },

    subscribeAgent(workspaceId, channelId, agentMemberId, handlers: AgentHandlers) {
      // `agent:ws<WS>.<CHANNEL>.<AGENT>` — one subscription per (channel, agent)
      // pair, because that is the granularity the subscribe proxy authorises:
      // it grants the channel only when the observer AND the target agent are
      // both active members of that exact channel (`realtime.rs` ParsedChannel
      // ::Agent). A per-channel wildcard does not exist to ask for.
      return attach(
        centrifugoAgentChannelName(workspaceId, channelId, agentMemberId),
        {recoverable: false, positioned: false},
        sub => {
          const gate = createReplayGate();
          const onSubscribed = (ctx: SubscribedRecoveryContext) =>
            gate.onSubscribed(ctx);
          const onPublication = (ctx: {data?: unknown}) => {
            const event = ctx.data as AgentProgressEvent | undefined;
            if (
              !event ||
              (event.type !== 'agent.status' &&
                event.type !== 'agent.partial') ||
              !event.payload
            ) {
              return;
            }
            // The replay batch is dropped EXCEPT for the frames that can only
            // END a turn. `isTerminalProgressFrame` records why that is safe by
            // construction; what makes it necessary is this platform. The
            // background policy parks this socket 15 seconds after the person
            // looks at something else, so a turn that finishes while they are
            // away sends its terminal frame into a gap — and the resubscribe's
            // replay is the only place that frame is ever offered again.
            // Dropping it left the badge lit until the 90s TTL swept it: a phone
            // coming back to 「작업 중」 for an agent that had already stopped
            // (2R H1).
            if (gate.isReplaying() && !isTerminalProgressFrame(event)) return;
            handlers.onEvent(event);
          };
          sub.on('subscribed', onSubscribed);
          sub.on('publication', onPublication);
          return () => {
            sub.off('subscribed', onSubscribed);
            sub.off('publication', onPublication);
          };
        },
      );
    },
  };
}

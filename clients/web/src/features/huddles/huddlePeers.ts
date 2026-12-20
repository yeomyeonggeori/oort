import { uuidEq, type HuddleParticipant } from "@momo/core/lib/api";

// =============================================================================
// 참가자 판이 읽는 통화 서버의 살아 있는 상태 (#2765, 시안 19 U3 · U5).
//
// 이 파일은 LiveKit을 가져오지 않는다(허들 SDK는 참가를 누른 뒤에만 내려받는다). 런타임이 통화 서버의 말하는 사람 ·
// 참가자 · 마이크 이벤트를 `HuddlePeerState` 목록으로 접어 넘기면, 여기의 작은 저장소가 그것을 쥐고 판만 구독한다.
// 말하는 사람은 초 단위로 바뀌므로 공급자의 값(`HuddleSessionValue`)에 넣지 않는다: 넣으면 말할 때마다 줄 · 채널 머리가
// 모두 다시 그려진다.
// =============================================================================

/** 통화 서버가 보는 참가자 한 사람. `identity`는 서버가 토큰에 싣는 멤버 UUID다(대문자일 수 있어 `uuidEq`로 견준다). */
export interface HuddlePeerState {
  identity: string;
  /** 통화 서버가 「지금 소리를 내는 사람」으로 알린 사람. */
  speaking: boolean;
  /** 마이크가 켜져 실려 있는가. 마이크가 없거나(듣기만) 껐으면 거짓. */
  micOn: boolean;
}

export interface HuddleLiveStore {
  getSnapshot: () => readonly HuddlePeerState[];
  subscribe: (listener: () => void) => () => void;
  set: (peers: readonly HuddlePeerState[]) => void;
  clear: () => void;
}

const NO_PEERS: readonly HuddlePeerState[] = [];

function samePeers(
  a: readonly HuddlePeerState[],
  b: readonly HuddlePeerState[]
): boolean {
  return (
    a.length === b.length &&
    a.every((peer, index) => {
      const other = b[index];
      return (
        other !== undefined &&
        peer.identity === other.identity &&
        peer.speaking === other.speaking &&
        peer.micOn === other.micOn
      );
    })
  );
}

export function createHuddleLiveStore(): HuddleLiveStore {
  let peers = NO_PEERS;
  const listeners = new Set<() => void>();
  const publish = (next: readonly HuddlePeerState[]) => {
    if (samePeers(peers, next)) return;
    peers = next;
    for (const listener of [...listeners]) listener();
  };
  return {
    getSnapshot: () => peers,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (next) => publish(next.length === 0 ? NO_PEERS : [...next]),
    clear: () => publish(NO_PEERS),
  };
}

export function peerFor(
  peers: readonly HuddlePeerState[],
  memberId: string
): HuddlePeerState | undefined {
  return peers.find((peer) => uuidEq(peer.identity, memberId));
}

/** 말하는 중 링이 꺼지기 전에 기다리는 무음의 길이(시안 19 U3). 짧은 쉼표마다 깜빡이지 않게 한다. */
export const SPEAKING_HOLD_MS = 600;

export interface SpeakingHold {
  /** 지금 소리를 내는 사람들을 알린다. 빠진 사람은 무음이 `holdMs` 이어진 뒤에야 꺼진다. `present`를 넘기면 그 목록에 없는 사람(방에서 나감)은 유예 없이 즉시 지운다. */
  update: (speakingNow: Iterable<string>, present?: Iterable<string>) => void;
  dispose: () => void;
}

/**
 * 말하는 중 표시의 꺼짐을 늦춘다. 켜짐은 바로, 꺼짐은 그 사람의 무음이 `holdMs` 이어진 뒤. 다시 말하면 꺼짐 예약을
 * 지운다. 통화 서버 목록에서 사라진 사람(`present`에 없음)은 유예 없이 즉시 지운다. 사람은 소문자 UUID로 센다.
 */
export function createSpeakingHold(
  holdMs: number,
  onChange: (shown: ReadonlySet<string>) => void
): SpeakingHold {
  const shown = new Set<string>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const emit = () => onChange(new Set(shown));
  return {
    update(speakingNow, present) {
      const now = new Set<string>();
      for (const id of speakingNow) now.add(id.toLowerCase());
      let changed = false;
      if (present !== undefined) {
        const alive = new Set<string>();
        for (const id of present) alive.add(id.toLowerCase());
        for (const id of [...shown]) {
          if (alive.has(id)) continue;
          const timer = timers.get(id);
          if (timer !== undefined) {
            clearTimeout(timer);
            timers.delete(id);
          }
          if (shown.delete(id)) changed = true;
        }
      }
      for (const id of now) {
        const timer = timers.get(id);
        if (timer !== undefined) {
          clearTimeout(timer);
          timers.delete(id);
        }
        if (!shown.has(id)) {
          shown.add(id);
          changed = true;
        }
      }
      for (const id of shown) {
        if (now.has(id) || timers.has(id)) continue;
        timers.set(
          id,
          setTimeout(() => {
            timers.delete(id);
            if (shown.delete(id)) emit();
          }, holdMs)
        );
      }
      if (changed) emit();
    },
    dispose() {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      shown.clear();
    },
  };
}

/** 판 맨 위 한 줄이 알리는 들어옴 · 나감이 사라지기까지(시안 19 U5). */
export const PARTICIPANT_NOTICE_MS = 5_000;

export interface ParticipantNotice {
  id: number;
  kind: "joined" | "left";
  name: string;
}

/**
 * 참가자 목록이 바뀐 차이. 내 들어옴 · 나감은 알리지 않고(내가 한 일이다), 나간 사람의 이름은 앞 목록에서 읽는다.
 */
export function diffParticipants(
  previous: readonly HuddleParticipant[],
  next: readonly HuddleParticipant[],
  selfMemberId: string
): Array<Pick<ParticipantNotice, "kind" | "name">> {
  const events: Array<Pick<ParticipantNotice, "kind" | "name">> = [];
  for (const participant of next) {
    if (uuidEq(participant.memberId, selfMemberId)) continue;
    if (!previous.some((p) => uuidEq(p.memberId, participant.memberId))) {
      events.push({ kind: "joined", name: participant.displayName });
    }
  }
  for (const participant of previous) {
    if (uuidEq(participant.memberId, selfMemberId)) continue;
    if (!next.some((p) => uuidEq(p.memberId, participant.memberId))) {
      events.push({ kind: "left", name: participant.displayName });
    }
  }
  return events;
}

export interface ParticipantNoticeLine {
  getSnapshot: () => readonly ParticipantNotice[];
  subscribe: (listener: () => void) => () => void;
  push: (events: ReadonlyArray<Pick<ParticipantNotice, "kind" | "name">>) => void;
  dispose: () => void;
}

/** 알림은 저마다 `visibleMs` 뒤에 사라진다. 한 줄이 같은 때 온 알림을 함께 말한다. */
export function createParticipantNoticeLine(
  visibleMs: number
): ParticipantNoticeLine {
  let notices: readonly ParticipantNotice[] = [];
  let nextId = 0;
  const listeners = new Set<() => void>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const publish = (next: readonly ParticipantNotice[]) => {
    notices = next;
    for (const listener of [...listeners]) listener();
  };
  return {
    getSnapshot: () => notices,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    push(events) {
      if (events.length === 0) return;
      const added = events.map((event) => ({ ...event, id: (nextId += 1) }));
      publish([...notices, ...added]);
      const ids = new Set(added.map((notice) => notice.id));
      const timer = setTimeout(() => {
        timers.delete(timer);
        publish(notices.filter((notice) => !ids.has(notice.id)));
      }, visibleMs);
      timers.add(timer);
    },
    dispose() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      listeners.clear();
      notices = [];
    },
  };
}

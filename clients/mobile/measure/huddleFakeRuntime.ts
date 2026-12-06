import type {AudioRoute, HuddlePeerState} from '../src/features/huddle/callModel';
import type {
  ConnectHuddleAudioOptions,
  HuddleAudioSession,
  HuddleCallRuntime,
} from '../src/features/huddle/callRuntime';

// =============================================================================
// 가짜 통화 런타임 (#2768 1단계) — **시험과 측정 표면만** 쓴다. 제품 번들(`src/`)은 이 파일을 가져오지 않는다(`huddleProductionZero.test`가 지킨다).
//
// 실제 통화 부품이 하는 일을 대본으로 흉내 낸다: 붙기(곧바로 또는 `release()`까지 붙들기) · 마이크 실림 여부(듣기만) · 끊김/다시 연결/
// 포기 · 말하는 사람 목록 · 내 마이크 소리. 호출 기록(`calls`)이 시험의 눈이다 — 실제 소리는 만들지 않는다.
// =============================================================================

export interface FakeHuddleRuntimeOptions {
  /** 마이크가 실리는가. 거짓이면 듣기만(권한 거부). */
  microphonePublished?: boolean;
  /** 거짓이면 `connectHuddleAudio`가 `release()`를 부를 때까지 붙는 중으로 남는다(「연결 중」 장면). */
  autoConnect?: boolean;
  /** 붙기가 이 오류로 실패한다. */
  connectError?: Error;
  /** 마이크 켜기/끄기가 이 오류로 실패한다(마이크 실패 안내 장면 · 시험). */
  muteError?: Error;
}

export interface FakeHuddleRuntime {
  runtime: HuddleCallRuntime;
  calls: {
    connects: number;
    disconnects: number;
    muted: boolean[];
    routes: AudioRoute[];
  };
  /** 붙기를 놓아 준다(`autoConnect: false`일 때). */
  release: () => void;
  reconnecting: () => void;
  reconnected: () => void;
  /** 통화 서버가 끊었다(포기). */
  drop: () => void;
  peers: (peers: HuddlePeerState[]) => void;
  level: (value: number) => void;
}

export function createFakeHuddleRuntime(options: FakeHuddleRuntimeOptions = {}): FakeHuddleRuntime {
  const calls = {connects: 0, disconnects: 0, muted: [] as boolean[], routes: [] as AudioRoute[]};
  let last: ConnectHuddleAudioOptions | null = null;
  let held: (() => void) | null = null;
  let level = 0;
  const runtime: HuddleCallRuntime = {
    async connectHuddleAudio(connectOptions) {
      calls.connects += 1;
      last = connectOptions;
      if (options.autoConnect === false) {
        await new Promise<void>((resolve, reject) => {
          held = resolve;
          connectOptions.signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), {name: 'AbortError'}))
          );
        });
      }
      if (options.connectError) throw options.connectError;
      const session: HuddleAudioSession = {
        microphonePublished: options.microphonePublished ?? true,
        async disconnect() {
          calls.disconnects += 1;
        },
        async setMicrophoneMuted(muted) {
          if (options.muteError) throw options.muteError;
          calls.muted.push(muted);
          if (!muted) session.microphonePublished = true;
        },
        async setAudioRoute(route) {
          calls.routes.push(route);
        },
        readInputLevel: () => level,
      };
      return session;
    },
  };
  return {
    runtime,
    calls,
    release: () => held?.(),
    reconnecting: () => last?.onReconnecting?.(),
    reconnected: () => last?.onReconnected?.(),
    drop: () => last?.onDisconnected(),
    peers: peers => last?.onPeersChanged?.(peers),
    level: value => {
      level = value;
    },
  };
}

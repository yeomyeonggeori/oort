import type {
  ConnectHuddleAudioOptions,
  HuddleAudioSession,
} from "./huddleRuntime";
import type { HuddlePeerState } from "./huddlePeers";

type HuddleRuntime = {
  connectHuddleAudio: (
    options: ConnectHuddleAudioOptions
  ) => Promise<HuddleAudioSession>;
};

/**
 * huddle-gate 빌드의 가짜 통화 방을 브라우저 시험이 만지는 손잡이(#2765). 연결 횟수를 세고, 통화 서버가 알릴
 * 말하는 사람 · 마이크 상태를 시험이 밀어 넣고, 마이크 소리 크기를 정한다. 이 빌드에만 있다(아래 `MODE` 분기가
 * 일반 빌드에서는 통째로 걷힌다).
 */
export interface HuddleGateRoom {
  connects: number;
  disconnects: number;
  speakerDeviceIds: string[];
  level: number;
  emitPeers: (peers: HuddlePeerState[]) => void;
}

/**
 * Keep LiveKit outside the channel-open bundle. The huddle browser gate uses a
 * compile-time-only connector because it intentionally has no media server or
 * microphone; normal and design builds retain the real dynamic import.
 */
export function loadHuddleRuntime(): Promise<HuddleRuntime> {
  if (import.meta.env.MODE === "huddle-gate") {
    return Promise.resolve({
      connectHuddleAudio: async (options) => {
        const holder = window as unknown as { __huddleGateRoom?: HuddleGateRoom };
        // 한 방이 연결을 여러 번 겪어도 세는 값은 이어진다(펼치기 · 접기를 되풀이해도 연결이 하나임을 재는 데 쓴다).
        const room = (holder.__huddleGateRoom ??= {
          connects: 0,
          disconnects: 0,
          speakerDeviceIds: [],
          level: 0,
          emitPeers: () => undefined,
        });
        room.emitPeers = (peers) => options.onPeersChanged?.(peers);
        room.connects += 1;
        return {
          microphonePublished: true,
          disconnect: async () => {
            room.disconnects += 1;
          },
          setMicrophoneMuted: async () => undefined,
          setMicrophoneDeviceId: async (deviceId) => ({
            applied: true,
            deviceId,
          }),
          setMicrophoneGain: () => undefined,
          setSpeakerDeviceId: async (deviceId) => {
            room.speakerDeviceIds.push(deviceId);
            return { applied: true, deviceId };
          },
          readInputLevel: () => room.level,
        };
      },
    });
  }
  return import("./huddleRuntime");
}

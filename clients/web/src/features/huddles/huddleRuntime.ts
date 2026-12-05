// =============================================================================
// The LiveKit browser runtime, isolated behind one module so Vite code-splits it.
//
// Huddles are optional and LiveKit is a large media dependency. Importing it in
// ChatShell would charge its parse/download cost to every channel open, even for
// people who never join audio. This module is imported only after the user asks
// to start or join a huddle, matching terminalRuntime.ts's xterm boundary.
//
// The SDK is installed from npm and bundled locally (Apache-2.0): no CDN, remote
// script, font, or asset. The server-provided livekitUrl is passed through
// verbatim; this module never derives an address from the momo server.
// =============================================================================

import {
  Room,
  RoomEvent,
  Track,
  type LocalAudioTrack,
  type RemoteTrack,
} from "livekit-client";
import { cspBlockedHost } from "@/features/work/observerStream";
import type { HuddlePeerState } from "./huddlePeers";
import { installHuddleTurnRewriteShim } from "./huddleTurnRewrite";
import { MicGainProcessor, tryCreateAudioContext } from "./micGain";

class HuddleCspBlockedError extends Error {
  override name = "HuddleCspBlockedError";
}

class HuddleMicrophoneError extends Error {
  override name = "HuddleMicrophoneError";

  constructor(cause: unknown) {
    super("LiveKit microphone publication failed", { cause });
  }
}

export type MicrophoneDeviceSwitch = {
  applied: boolean;
  deviceId: string;
};

export interface HuddleAudioSession {
  /**
   * 마이크가 실렸는가. 권한 거부 · 장치 없음이면 거짓이고 연결은 듣기만으로 이어진다(#2764): 소리를 받는 데에는
   * 마이크가 필요 없어서, 마이크 하나 때문에 참가 전체를 되돌리지 않는다. 다시 켜기(`setMicrophoneMuted(false)`)가
   * 발행을 다시 시도한다.
   */
  microphonePublished: boolean;
  disconnect: () => Promise<void>;
  setMicrophoneMuted: (muted: boolean) => Promise<void>;
  setMicrophoneDeviceId: (deviceId: string) => Promise<MicrophoneDeviceSwitch>;
  setMicrophoneGain: (gain01: number) => void;
  /**
   * 소리 나갈 곳(스피커)을 바꾼다. 출력 고르기를 지원하지 않는 환경(WebKit 계열)에서는 던진다. 시험용 가짜 세션은 이 자리를
   * 비워 둘 수 있다.
   */
  setSpeakerDeviceId?: (deviceId: string) => Promise<MicrophoneDeviceSwitch>;
  /** 내 마이크가 싣는 소리의 크기 0-1. 판의 「내 소리」 띠가 읽는다. */
  readInputLevel?: () => number;
}

export interface ConnectHuddleAudioOptions {
  livekitUrl: string;
  token: string;
  onDisconnected: () => void;
  /** LiveKit이 끊긴 연결을 다시 붙이는 중(`RoomEvent.Reconnecting`). 실패하면 `onDisconnected`가 온다. */
  onReconnecting?: () => void;
  /** 다시 붙었다(`RoomEvent.Reconnected`). */
  onReconnected?: () => void;
  /**
   * 통화 서버가 아는 참가자(말하는 사람 · 마이크 켜짐)가 바뀔 때마다 전체 목록을 넘긴다(#2765). 붙은 직후에도 한 번.
   */
  onPeersChanged?: (peers: HuddlePeerState[]) => void;
  microphoneDeviceId?: string | null;
  microphoneGain01?: number;
  /**
   * 붙는 중인 참가를 그만둔다(#2764 연결 중 취소 · 페이지 떠남 · 로그아웃). 마이크 허용을 기다리는 동안이라도 방을 바로
   * 닫고, 연결은 `AbortError`로 끝난다.
   */
  signal?: AbortSignal;
}

function publishedMicrophone(room: Room): LocalAudioTrack | undefined {
  return room.localParticipant.getTrackPublication(Track.Source.Microphone)
    ?.audioTrack;
}

/**
 * Connect audio-only, publish the local microphone, and attach subscribed
 * remote audio tracks. Camera/video capture is never requested in this v0.
 */
export async function connectHuddleAudio(
  options: ConnectHuddleAudioOptions
): Promise<HuddleAudioSession> {
  const room = new Room({ adaptiveStream: false, dynacast: false });
  const attachedAudio = new Set<HTMLMediaElement>();
  let intentionalDisconnect = false;
  const gain = new MicGainProcessor(options.microphoneGain01 ?? 1);
  const audioContext = tryCreateAudioContext();
  let gainAttached = false;
  const signal = options.signal;
  let detachRoomListeners: () => void = () => undefined;
  const closeOnAbort = () => {
    intentionalDisconnect = true;
    detachRoomListeners();
    void room.disconnect();
  };
  const throwIfAborted = () => {
    if (signal?.aborted) {
      throw new DOMException("huddle connect aborted", "AbortError");
    }
  };
  signal?.addEventListener("abort", closeOnAbort, { once: true });

  const attachAudio = (track: RemoteTrack) => {
    if (intentionalDisconnect || track.kind !== Track.Kind.Audio) return;
    const element = track.attach();
    element.setAttribute("data-huddle-audio", "");
    element.setAttribute("aria-hidden", "true");
    document.body.append(element);
    attachedAudio.add(element);
  };
  const detachAudio = (track: RemoteTrack) => {
    for (const element of track.detach()) {
      attachedAudio.delete(element);
      element.remove();
    }
  };

  const emitPeers = () => {
    if (intentionalDisconnect || !options.onPeersChanged) return;
    const peers: HuddlePeerState[] = [];
    const local = room.localParticipant;
    if (local.identity) {
      peers.push({
        identity: local.identity,
        speaking: Boolean(local.isSpeaking),
        micOn: Boolean(local.isMicrophoneEnabled),
      });
    }
    for (const remote of room.remoteParticipants?.values() ?? []) {
      peers.push({
        identity: remote.identity,
        speaking: Boolean(remote.isSpeaking),
        micOn: Boolean(remote.isMicrophoneEnabled),
      });
    }
    options.onPeersChanged(peers);
  };
  const peerEvents = [
    RoomEvent.ActiveSpeakersChanged,
    RoomEvent.ParticipantConnected,
    RoomEvent.ParticipantDisconnected,
    RoomEvent.TrackPublished,
    RoomEvent.TrackUnpublished,
    RoomEvent.TrackMuted,
    RoomEvent.TrackUnmuted,
  ] as const;
  const onReconnecting = () => {
    if (!intentionalDisconnect) options.onReconnecting?.();
  };
  const onReconnected = () => {
    if (!intentionalDisconnect) options.onReconnected?.();
  };
  const onDisconnected = () => {
    for (const element of attachedAudio) element.remove();
    attachedAudio.clear();
    if (!intentionalDisconnect) options.onDisconnected();
  };
  for (const event of peerEvents) room.on(event, emitPeers);
  room.on(RoomEvent.TrackSubscribed, attachAudio);
  room.on(RoomEvent.TrackUnsubscribed, detachAudio);
  room.on(RoomEvent.Reconnecting, onReconnecting);
  room.on(RoomEvent.Reconnected, onReconnected);
  room.on(RoomEvent.Disconnected, onDisconnected);
  detachRoomListeners = () => {
    for (const event of peerEvents) room.off(event, emitPeers);
    room.off(RoomEvent.TrackSubscribed, attachAudio);
    room.off(RoomEvent.TrackUnsubscribed, detachAudio);
    room.off(RoomEvent.Reconnecting, onReconnecting);
    room.off(RoomEvent.Reconnected, onReconnected);
    room.off(RoomEvent.Disconnected, onDisconnected);
  };

  let restoreTurnRewrite: () => void = () => undefined;
  let microphonePublished = false;

  const attachGain = async () => {
    const microphone = publishedMicrophone(room);
    if (gainAttached || !microphone || !audioContext) return;
    try {
      gain.setAudioContext(audioContext);
      microphone.setAudioContext(audioContext);
      await microphone.setProcessor(gain);
      gainAttached = true;
    } catch {
      // Gain is additive. A processor the browser cannot run must not
      // fail the join; device selection still works on the raw track.
    }
  };

  try {
    // Like the observer socket, a connect-src refusal may never reach the
    // socket callbacks. Listen on document before dialling so a deployment
    // policy failure is named immediately instead of becoming a retryable
    // timeout or a misleading microphone SecurityError.
    let rejectPolicy: ((reason: HuddleCspBlockedError) => void) | null = null;
    const policyRefusal = new Promise<never>((_resolve, reject) => {
      rejectPolicy = reject;
    });
    const onViolation = (event: SecurityPolicyViolationEvent) => {
      if (!cspBlockedHost(event, options.livekitUrl)) return;
      rejectPolicy?.(new HuddleCspBlockedError());
    };
    document.addEventListener("securitypolicyviolation", onViolation);
    // JoinResponse iceServers carry the TURN credential. rtcConfig cannot
    // rewrite them without dropping that credential (livekit-client keeps
    // server iceServers only when rtcConfig.iceServers is unset), so the
    // PeerConnection constructor and prototype.setConfiguration are shimmed
    // for the huddle session. livekit-client builds an empty PC then injects
    // ICE via setConfiguration (#1847).
    // Host-gated: rewrite is turns:signalHost:443 only, so other PCs are
    // unaffected while the shim stays installed.
    restoreTurnRewrite = installHuddleTurnRewriteShim(options.livekitUrl);
    try {
      await Promise.race([
        room.connect(options.livekitUrl, options.token, {
          autoSubscribe: true,
        }),
        policyRefusal,
        // 방을 닫은 뒤에도 접속 약속이 매달려 있을 수 있다: 취소가 기다림도 끝낸다.
        new Promise<never>((_resolve, reject) => {
          if (!signal) return;
          const refuse = () =>
            reject(new DOMException("huddle connect aborted", "AbortError"));
          if (signal.aborted) refuse();
          else signal.addEventListener("abort", refuse, { once: true });
        }),
      ]);
    } finally {
      document.removeEventListener("securitypolicyviolation", onViolation);
    }
    throwIfAborted();
    try {
      // Preferred device is best-effort. An unplugged remembered id must not
      // fail the join: fall back to the browser default with no error.
      let published = false;
      if (options.microphoneDeviceId) {
        try {
          await room.localParticipant.setMicrophoneEnabled(true, {
            deviceId: options.microphoneDeviceId,
          });
          published = true;
        } catch (publishError) {
          void publishError;
        }
      }
      if (!published) {
        await room.localParticipant.setMicrophoneEnabled(true);
      }
      microphonePublished = true;
      await attachGain();
    } catch {
      // 마이크 거부 · 없음은 참가를 되돌리지 않는다(#2764 「듣기만」): 방은 이미 붙었고 받은 소리는 그대로 들린다.
      // 줄이 「듣기만 해요」와 「마이크 허용」으로 말하고, 다시 켜기가 발행을 다시 시도한다.
      microphonePublished = false;
    }
    // 마이크 허용을 기다리는 동안 취소됐으면 방은 이미 닫혔다: 늦게 잡힌 마이크까지 아래에서 함께 걷는다.
    throwIfAborted();
  } catch (error) {
    signal?.removeEventListener("abort", closeOnAbort);
    intentionalDisconnect = true;
    detachRoomListeners();
    try {
      await room.disconnect();
    } finally {
      for (const element of attachedAudio) element.remove();
      attachedAudio.clear();
      restoreTurnRewrite();
      if (audioContext && audioContext.state !== "closed") {
        void audioContext.close();
      }
    }
    throw error;
  }
  signal?.removeEventListener("abort", closeOnAbort);
  emitPeers();

  return {
    get microphonePublished() {
      return microphonePublished;
    },
    async disconnect() {
      intentionalDisconnect = true;
      detachRoomListeners();
      const microphone = publishedMicrophone(room);
      if (gainAttached && microphone) {
        try {
          await microphone.stopProcessor();
        } catch {
          // Session is ending; a processor that already tore down is fine.
        }
      }
      try {
        await room.disconnect();
      } finally {
        restoreTurnRewrite();
        if (audioContext && audioContext.state !== "closed") {
          void audioContext.close();
        }
      }
      for (const element of attachedAudio) element.remove();
      attachedAudio.clear();
    },
    async setMicrophoneMuted(muted: boolean) {
      try {
        await room.localParticipant.setMicrophoneEnabled(!muted);
      } catch (error) {
        throw new HuddleMicrophoneError(error);
      }
      if (!muted && !microphonePublished) {
        microphonePublished = true;
        await attachGain();
      }
    },
    async setMicrophoneDeviceId(deviceId: string) {
      const microphone = publishedMicrophone(room);
      const target = deviceId.trim() === "" ? "default" : deviceId.trim();
      try {
        if (microphone) {
          let applied = false;
          try {
            applied = Boolean(await microphone.setDeviceId(target));
          } catch (switchError) {
            if (target === "default") throw switchError;
            await microphone.setDeviceId("default");
            applied = false;
          }
          const actual = (await microphone.getDeviceId()) ?? "";
          if (target === "default") {
            return { applied: true, deviceId: actual };
          }
          return { applied, deviceId: actual };
        }
        const switched = await room.switchActiveDevice("audioinput", target);
        return {
          applied: Boolean(switched),
          deviceId: target === "default" ? "" : target,
        };
      } catch (error) {
        throw new HuddleMicrophoneError(error);
      }
    },
    setMicrophoneGain(gain01: number) {
      gain.setGain(gain01);
    },
    async setSpeakerDeviceId(deviceId: string) {
      const target = deviceId.trim() === "" ? "default" : deviceId.trim();
      try {
        const applied = Boolean(
          await room.switchActiveDevice("audiooutput", target)
        );
        return {
          applied,
          deviceId: applied ? (target === "default" ? "" : target) : "",
        };
      } catch (error) {
        throw new HuddleMicrophoneError(error);
      }
    },
    readInputLevel() {
      return gain.readLevel();
    },
  };
}

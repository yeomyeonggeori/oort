// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HuddlePeerState } from "./huddlePeers";

type Handler = () => void;
const handlers = new Map<string, Handler[]>();
const switchActiveDeviceMock = vi.fn();
const remote = new Map<string, unknown>();
const local = {
  identity: "LOCAL-ID",
  isSpeaking: false,
  isMicrophoneEnabled: true,
  setMicrophoneEnabled: vi.fn(),
  getTrackPublication: vi.fn(),
};

vi.mock("livekit-client", () => {
  class Room {
    localParticipant = local;
    remoteParticipants = remote;
    switchActiveDevice = switchActiveDeviceMock;
    on(event: string, handler: Handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return this;
    }
    off(event: string, handler: Handler) {
      handlers.set(
        event,
        (handlers.get(event) ?? []).filter((fn) => fn !== handler)
      );
      return this;
    }
    connect() {
      return Promise.resolve();
    }
    disconnect() {
      return Promise.resolve();
    }
  }
  return {
    Room,
    RoomEvent: {
      TrackSubscribed: "TrackSubscribed",
      TrackUnsubscribed: "TrackUnsubscribed",
      Disconnected: "Disconnected",
      ActiveSpeakersChanged: "ActiveSpeakersChanged",
      ParticipantConnected: "ParticipantConnected",
      ParticipantDisconnected: "ParticipantDisconnected",
      TrackPublished: "TrackPublished",
      TrackUnpublished: "TrackUnpublished",
      TrackMuted: "TrackMuted",
      TrackUnmuted: "TrackUnmuted",
    },
    Track: { Kind: { Audio: "audio" }, Source: { Microphone: "microphone" } },
  };
});

import { connectHuddleAudio } from "./huddleRuntime";

function emit(event: string) {
  for (const handler of handlers.get(event) ?? []) handler();
}

beforeEach(() => {
  handlers.clear();
  remote.clear();
  switchActiveDeviceMock.mockReset();
  local.isSpeaking = false;
  local.isMicrophoneEnabled = true;
  local.setMicrophoneEnabled.mockResolvedValue(undefined);
  local.getTrackPublication.mockReturnValue(undefined);
});

describe("huddleRuntime 참가자 상태 (#2765)", () => {
  it("붙은 직후 한 번, 말하는 사람이 바뀔 때마다 전체 목록을 넘긴다", async () => {
    remote.set("r1", {
      identity: "AAAA",
      isSpeaking: false,
      isMicrophoneEnabled: true,
    });
    const seen: HuddlePeerState[][] = [];
    await connectHuddleAudio({
      livekitUrl: "wss://livekit.example.test",
      token: "tok",
      onDisconnected: () => undefined,
      onPeersChanged: (peers) => seen.push(peers),
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual([
      { identity: "LOCAL-ID", speaking: false, micOn: true },
      { identity: "AAAA", speaking: false, micOn: true },
    ]);

    (remote.get("r1") as { isSpeaking: boolean }).isSpeaking = true;
    emit("ActiveSpeakersChanged");
    expect(seen.at(-1)?.find((p) => p.identity === "AAAA")?.speaking).toBe(true);

    (remote.get("r1") as { isMicrophoneEnabled: boolean }).isMicrophoneEnabled =
      false;
    emit("TrackMuted");
    expect(seen.at(-1)?.find((p) => p.identity === "AAAA")?.micOn).toBe(false);

    remote.delete("r1");
    emit("ParticipantDisconnected");
    expect(seen.at(-1)?.map((p) => p.identity)).toEqual(["LOCAL-ID"]);
  });

  it("소리 나갈 곳은 SDK의 audiooutput 전환으로 바꾸고, 못 하는 환경의 오류는 던진다", async () => {
    const session = await connectHuddleAudio({
      livekitUrl: "wss://livekit.example.test",
      token: "tok",
      onDisconnected: () => undefined,
    });
    switchActiveDeviceMock.mockResolvedValueOnce(true);
    await expect(session.setSpeakerDeviceId?.("spk-1")).resolves.toEqual({
      applied: true,
      deviceId: "spk-1",
    });
    expect(switchActiveDeviceMock).toHaveBeenCalledWith("audiooutput", "spk-1");

    switchActiveDeviceMock.mockResolvedValueOnce(true);
    await expect(session.setSpeakerDeviceId?.("")).resolves.toEqual({
      applied: true,
      deviceId: "",
    });
    expect(switchActiveDeviceMock).toHaveBeenLastCalledWith(
      "audiooutput",
      "default"
    );

    switchActiveDeviceMock.mockResolvedValueOnce(false);
    await expect(session.setSpeakerDeviceId?.("spk-3")).resolves.toEqual({
      applied: false,
      deviceId: "",
    });

    switchActiveDeviceMock.mockRejectedValueOnce(new Error("unsupported"));
    await expect(session.setSpeakerDeviceId?.("spk-2")).rejects.toThrow();
  });

  it("disconnect 뒤에는 방 이벤트 구독이 풀리고 늦게 온 이벤트가 onPeersChanged를 부르지 않는다", async () => {
    const seen: HuddlePeerState[][] = [];
    const session = await connectHuddleAudio({
      livekitUrl: "wss://livekit.example.test",
      token: "tok",
      onDisconnected: () => undefined,
      onPeersChanged: (peers) => seen.push(peers),
    });
    expect(seen).toHaveLength(1);

    await session.disconnect();
    expect(handlers.get("ActiveSpeakersChanged")).toEqual([]);
    emit("ActiveSpeakersChanged");
    expect(seen).toHaveLength(1);
  });
});

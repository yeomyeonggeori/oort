import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HuddleParticipant } from "@momo/core/lib/api";
import {
  PARTICIPANT_NOTICE_MS,
  SPEAKING_HOLD_MS,
  createHuddleLiveStore,
  createParticipantNoticeLine,
  createSpeakingHold,
  diffParticipants,
  peerFor,
} from "./huddlePeers";

const ME = "00000000-0000-7000-8000-0000000000a1";
const PEER_A = "00000000-0000-7000-8000-0000000000b1";
const PEER_B = "00000000-0000-7000-8000-0000000000b2";

function participant(memberId: string, displayName: string): HuddleParticipant {
  return { memberId, displayName, joinedAtMs: 1 };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("말하는 중 꺼짐 늦추기 (SpeakingHold)", () => {
  it("켜짐은 바로, 꺼짐은 무음이 유예만큼 이어진 뒤에야 알린다", () => {
    expect(SPEAKING_HOLD_MS).toBe(600);
    const seen: string[][] = [];
    const hold = createSpeakingHold(SPEAKING_HOLD_MS, (shown) =>
      seen.push([...shown].sort())
    );
    hold.update([PEER_A]);
    expect(seen.at(-1)).toEqual([PEER_A]);

    hold.update([]);
    vi.advanceTimersByTime(SPEAKING_HOLD_MS - 1);
    expect(seen.at(-1)).toEqual([PEER_A]);
    vi.advanceTimersByTime(1);
    expect(seen.at(-1)).toEqual([]);
    hold.dispose();
  });

  it("무음 사이에 다시 말하면 꺼짐 예약이 지워진다", () => {
    const seen: string[][] = [];
    const hold = createSpeakingHold(SPEAKING_HOLD_MS, (shown) =>
      seen.push([...shown])
    );
    hold.update([PEER_A]);
    hold.update([]);
    vi.advanceTimersByTime(400);
    hold.update([PEER_A]);
    vi.advanceTimersByTime(SPEAKING_HOLD_MS * 2);
    expect(seen.at(-1)).toEqual([PEER_A]);
    hold.dispose();
  });

  it("두 사람이 번갈아 말하면 표시가 따라간다", () => {
    const seen: string[][] = [];
    const hold = createSpeakingHold(SPEAKING_HOLD_MS, (shown) =>
      seen.push([...shown])
    );
    hold.update([PEER_A]);
    hold.update([PEER_B]);
    expect(seen.at(-1)?.sort()).toEqual([PEER_A, PEER_B]);
    vi.advanceTimersByTime(SPEAKING_HOLD_MS);
    expect(seen.at(-1)).toEqual([PEER_B]);
    hold.update([PEER_A]);
    vi.advanceTimersByTime(SPEAKING_HOLD_MS);
    expect(seen.at(-1)).toEqual([PEER_A]);
    hold.dispose();
  });

  it("대문자 UUID(통화 서버의 신원)도 소문자 키로 센다", () => {
    const seen: string[][] = [];
    const hold = createSpeakingHold(SPEAKING_HOLD_MS, (shown) =>
      seen.push([...shown])
    );
    hold.update([PEER_A.toUpperCase()]);
    expect(seen.at(-1)).toEqual([PEER_A]);
    hold.dispose();
  });

  it("방에서 사라진 참가자(present에 없음)는 유예 없이 바로 지워지고 재입장해도 남지 않는다", () => {
    const seen: string[][] = [];
    const hold = createSpeakingHold(SPEAKING_HOLD_MS, (shown) =>
      seen.push([...shown])
    );
    hold.update([PEER_A], [PEER_A, PEER_B]);
    expect(seen.at(-1)).toEqual([PEER_A]);
    hold.update([], [PEER_B]);
    expect(seen.at(-1)).toEqual([]);
    vi.advanceTimersByTime(200);
    hold.update([], [PEER_A, PEER_B]);
    expect(seen.at(-1)).toEqual([]);
    hold.dispose();
  });
});

describe("들어옴 · 나감 차이 (diffParticipants)", () => {
  it("나간 사람의 이름은 앞 목록에서 읽고, 내 들어옴 · 나감은 알리지 않는다", () => {
    const previous = [participant(PEER_A, "가"), participant(PEER_B, "나")];
    const next = [participant(PEER_B, "나"), participant(ME, "나 자신")];
    expect(diffParticipants(previous, next, ME)).toEqual([
      { kind: "left", name: "가" },
    ]);
    expect(
      diffParticipants(next, [...next, participant(PEER_A, "가")], ME)
    ).toEqual([{ kind: "joined", name: "가" }]);
  });

  it("같은 목록이면 아무것도 알리지 않는다", () => {
    const list = [participant(PEER_A, "가")];
    expect(diffParticipants(list, [...list], ME)).toEqual([]);
  });
});

describe("판 맨 위 한 줄 (ParticipantNoticeLine)", () => {
  it("알림은 5초 뒤에 사라진다", () => {
    expect(PARTICIPANT_NOTICE_MS).toBe(5_000);
    const line = createParticipantNoticeLine(PARTICIPANT_NOTICE_MS);
    line.push([{ kind: "joined", name: "가" }]);
    vi.advanceTimersByTime(PARTICIPANT_NOTICE_MS - 1);
    expect(line.getSnapshot()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(line.getSnapshot()).toHaveLength(0);
    line.dispose();
  });

  it("나중에 온 알림은 자기 5초를 따로 갖는다", () => {
    const line = createParticipantNoticeLine(PARTICIPANT_NOTICE_MS);
    line.push([{ kind: "joined", name: "가" }]);
    vi.advanceTimersByTime(3_000);
    line.push([{ kind: "left", name: "나" }]);
    vi.advanceTimersByTime(2_000);
    expect(line.getSnapshot().map((n) => n.name)).toEqual(["나"]);
    vi.advanceTimersByTime(3_000);
    expect(line.getSnapshot()).toEqual([]);
    line.dispose();
  });
});

describe("통화 서버 상태 저장소 (HuddleLiveStore)", () => {
  it("같은 내용이면 구독자를 깨우지 않고, 바뀌면 깨운다", () => {
    const store = createHuddleLiveStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.set([{ identity: PEER_A, speaking: true, micOn: true }]);
    store.set([{ identity: PEER_A, speaking: true, micOn: true }]);
    expect(listener).toHaveBeenCalledTimes(1);
    store.set([{ identity: PEER_A, speaking: false, micOn: true }]);
    expect(listener).toHaveBeenCalledTimes(2);
    store.clear();
    expect(store.getSnapshot()).toEqual([]);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("peerFor는 대문자 신원을 멤버 UUID로 찾는다", () => {
    const peers = [{ identity: PEER_A.toUpperCase(), speaking: false, micOn: false }];
    expect(peerFor(peers, PEER_A)?.micOn).toBe(false);
    expect(peerFor(peers, PEER_B)).toBeUndefined();
  });
});

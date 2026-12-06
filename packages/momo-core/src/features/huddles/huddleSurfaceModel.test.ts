import { describe, expect, it } from "vitest";
import { ApiError, type Huddle } from "../../lib/api";
import {
  HUDDLE_FULL_CODE,
  HUDDLE_PARTICIPANT_LIMIT,
  channelActiveHuddleOf,
  huddleDurationMinutes,
  huddleErrorKind,
  huddleIsFull,
  huddleRecordLiveFacts,
  huddleRecordOf,
} from "./huddleModel";

// #2766 — 사이드바 값 · 기록 글 payload · 가득 참의 읽는 규칙. 어긋난 모양은 그럴듯하게 그리지 않고 null로 떨어진다(기존 시스템 줄 · 표지 없음).

const ID = "00000000-0000-7000-8000-000000000643";
const AT = "2026-12-06T01:02:03.000Z";

describe("huddleIsFull — 한 방 15명", () => {
  it("14는 아니고 15부터 가득이다", () => {
    expect(HUDDLE_PARTICIPANT_LIMIT).toBe(15);
    expect(huddleIsFull(14)).toBe(false);
    expect(huddleIsFull(15)).toBe(true);
    expect(huddleIsFull(16)).toBe(true);
  });

  it("서버 거절은 409 + code huddle_full로만 알아본다 — 끝난 허들의 409와 섞이지 않는다", () => {
    expect(huddleErrorKind(new ApiError(409, "full", HUDDLE_FULL_CODE))).toBe("full");
    expect(huddleErrorKind(new ApiError(409, "ended"))).not.toBe("full");
    expect(huddleErrorKind(new ApiError(409, "ended", "huddle_ended"))).not.toBe("full");
    expect(huddleErrorKind(new ApiError(400, "x", HUDDLE_FULL_CODE))).not.toBe("full");
  });
});

describe("channelActiveHuddleOf — 채널 줄의 active_huddle", () => {
  const good = { huddle_id: ID, started_at: AT, participant_count: 3, member_ids: ["a", "b", "c", "d"] };

  it("정상 값을 camelCase로 읽고 얼굴은 셋까지만 둔다", () => {
    expect(channelActiveHuddleOf({ active_huddle: good })).toEqual({
      huddleId: ID,
      startedAtMs: Date.parse(AT),
      participantCount: 3,
      memberIds: ["a", "b", "c"],
    });
  });

  it("없음 · null · 어긋난 모양은 모두 null(표지를 세우지 않는다)", () => {
    expect(channelActiveHuddleOf({})).toBeNull();
    expect(channelActiveHuddleOf({ active_huddle: null })).toBeNull();
    const bad = [
      { ...good, huddle_id: "" },
      { ...good, started_at: "어제" },
      { ...good, participant_count: 0 },
      { ...good, participant_count: 1.5 },
      { ...good, participant_count: "3" },
      { ...good, member_ids: "a" },
      { ...good, member_ids: [1, 2] },
    ];
    for (const value of bad) {
      expect(channelActiveHuddleOf({ active_huddle: value as never })).toBeNull();
    }
  });
});

describe("huddleRecordOf — 기록 글 payload (D-H5 v1)", () => {
  const live = {
    kind: "huddle",
    v: 1,
    huddle_id: ID,
    state: "live",
    started_by: "m1",
    started_at: AT,
    participant_ids: ["m1", "m2"],
    participant_count: 2,
  };
  const msg = (props: Record<string, unknown> | undefined, over: Record<string, unknown> = {}) =>
    ({ type: "system", state: "sent", props, ...over }) as never;

  it("통화 중 글: 길이 없음, 인원은 글의 값", () => {
    const record = huddleRecordOf(msg(live));
    expect(record).toMatchObject({ state: "live", durationSeconds: null, participantCount: 2, startedBy: "m1" });
    expect(record?.participantIds).toEqual(["m1", "m2"]);
  });

  it("끝난 글은 길이를 가져야 읽힌다(없으면 본문으로 떨어진다)", () => {
    expect(huddleRecordOf(msg({ ...live, state: "ended" }))).toBeNull();
    const ended = huddleRecordOf(msg({ ...live, state: "ended", duration_s: 1920, participant_count: 4 }));
    expect(ended).toMatchObject({ state: "ended", durationSeconds: 1920, participantCount: 4 });
  });

  it("모르는 v · 다른 kind · 어긋난 모양 · text 글 · 지워진 글은 null이다", () => {
    expect(huddleRecordOf(msg({ ...live, v: 2 }))).toBeNull();
    expect(huddleRecordOf(msg({ ...live, kind: "run_cancelled" }))).toBeNull();
    expect(huddleRecordOf(msg({ ...live, state: "paused" }))).toBeNull();
    expect(huddleRecordOf(msg({ ...live, started_at: "x" }))).toBeNull();
    expect(huddleRecordOf(msg({ ...live, participant_ids: "m1" }))).toBeNull();
    expect(huddleRecordOf(msg(undefined))).toBeNull();
    expect(huddleRecordOf(msg(null as never))).toBeNull();
    expect(huddleRecordOf(msg("huddle" as never))).toBeNull();
    expect(huddleRecordOf(msg([] as never))).toBeNull();
    expect(huddleRecordOf(msg(live, { type: "text" }))).toBeNull();
    expect(huddleRecordOf(msg(live, { state: "deleted" }))).toBeNull();
  });

  it("같은 글이 live에서 ended로 바뀌어도 같은 함수가 두 모양을 낸다 — 새 글을 쓰지 않는다", () => {
    expect(huddleRecordOf(msg(live))?.state).toBe("live");
    expect(huddleRecordOf(msg({ ...live, state: "ended", duration_s: 60 }, { state: "edited" }))?.state).toBe("ended");
  });

  it("끝난 글의 분: 1분이 안 되어도 0분이라 하지 않는다", () => {
    expect(huddleDurationMinutes(5)).toBe(1);
    expect(huddleDurationMinutes(1920)).toBe(32);
  });
});

describe("huddleRecordLiveFacts — 서 있는 동안의 카드는 살아 있는 투영을 읽는다", () => {
  const huddle = (n: number, id = ID) =>
    ({
      id,
      participants: Array.from({ length: n }, (_, i) => ({ memberId: "m" + i, displayName: "m" + i, joinedAtMs: i })),
    }) as unknown as Huddle;

  it("같은 허들의 ready 투영만 정본이다", () => {
    expect(huddleRecordLiveFacts({ huddleId: ID }, { status: "ready", active: huddle(15) })).toMatchObject({
      count: 15,
      full: true,
    });
    expect(huddleRecordLiveFacts({ huddleId: ID }, { status: "ready", active: huddle(3) })).toMatchObject({
      count: 3,
      full: false,
    });
  });

  it("투영이 없거나 다른 허들이거나 준비 전이면 null — 참가 단추를 세우지 않는다", () => {
    expect(huddleRecordLiveFacts({ huddleId: ID }, null)).toBeNull();
    expect(huddleRecordLiveFacts({ huddleId: ID }, { status: "loading", active: huddle(3) })).toBeNull();
    expect(huddleRecordLiveFacts({ huddleId: ID }, { status: "unconfigured", active: null })).toBeNull();
    expect(
      huddleRecordLiveFacts({ huddleId: ID }, { status: "ready", active: huddle(3, "00000000-0000-7000-8000-000000000999") })
    ).toBeNull();
  });
});

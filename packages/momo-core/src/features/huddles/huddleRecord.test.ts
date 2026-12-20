import { describe, expect, it } from "vitest";
import type { Message } from "../../lib/api";
import { parseHuddleRecord } from "./huddleRecord";

// The ADR-0122 증보 D-H5 payload, as the server writes it at start and at end.
const live = {
  kind: "huddle",
  v: 1,
  huddle_id: "0193a8b2-0000-7000-8000-000000000001",
  state: "live",
  started_by: "0193a8b2-0000-7000-8000-0000000000aa",
  started_at: "2026-12-03T01:00:00.000Z",
  ended_at: null,
  duration_s: null,
  participant_count: 1,
  participant_ids: ["0193a8b2-0000-7000-8000-0000000000aa"],
};
const ended = {
  ...live,
  state: "ended",
  ended_at: "2026-12-03T01:32:05.000Z",
  duration_s: 1925,
  participant_count: 2,
  participant_ids: [
    "0193a8b2-0000-7000-8000-0000000000aa",
    "0193a8b2-0000-7000-8000-0000000000bb",
  ],
};

function system(props: Record<string, unknown>): Pick<Message, "type" | "props"> {
  return { type: "system", props };
}

describe("parseHuddleRecord (ADR-0122 증보 D-H5)", () => {
  it("reads the live and the ended record, ignoring fields it does not know", () => {
    expect(parseHuddleRecord(system({ ...live, later_field: { x: 1 } }))).toEqual({
      huddleId: live.huddle_id,
      state: "live",
      startedBy: live.started_by,
      startedAtMs: Date.parse(live.started_at),
      endedAtMs: null,
      durationS: null,
      participantCount: 1,
      participantIds: live.participant_ids,
    });
    expect(parseHuddleRecord(system(ended))).toEqual({
      huddleId: live.huddle_id,
      state: "ended",
      startedBy: live.started_by,
      startedAtMs: Date.parse(live.started_at),
      endedAtMs: Date.parse(ended.ended_at),
      durationS: 1925,
      participantCount: 2,
      participantIds: ended.participant_ids,
    });
  });

  it("falls back to the body line for a higher version, another kind or another message type", () => {
    expect(parseHuddleRecord(system({ ...live, v: 2 }))).toBeNull();
    expect(parseHuddleRecord(system({ ...live, kind: "work_session" }))).toBeNull();
    expect(parseHuddleRecord({ type: "text", props: live })).toBeNull();
    expect(parseHuddleRecord({ type: "system" })).toBeNull();
  });

  it("refuses a malformed record instead of drawing half of it", () => {
    expect(parseHuddleRecord(system({ ...live, state: "paused" }))).toBeNull();
    expect(parseHuddleRecord(system({ ...live, participant_ids: [1] }))).toBeNull();
    expect(parseHuddleRecord(system({ ...live, started_at: "어제" }))).toBeNull();
    expect(parseHuddleRecord(system({ ...ended, duration_s: null }))).toBeNull();
    expect(parseHuddleRecord(system({ ...ended, ended_at: undefined }))).toBeNull();
  });
});

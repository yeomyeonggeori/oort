// =============================================================================
// 허들 기록 글 (ADR-0122 증보 2026-09-26 D-H5, #2762).
//
// 허들마다 채널에 시스템 글 하나가 남는다: 시작 때 `state: "live"`로 서고, 끝날 때 **같은 글**이
// `message.edited`로 `state: "ended"` · 끝난 시각 · 길이 · 참가자로 바뀐다. 사람이 고친 것이 아니라서
// 서버는 `state` · `editedAtMs`를 건드리지 않는다 — 「수정됨」을 붙이지 않는다. 이 글은 허들 스레드의
// root다(`rootId` 답글).
//
// 이 파일은 타입과 파서만 둔다. 그리는 일은 화면 칸의 몫이다. 파서가 `null`을 주면(모르는 `kind`,
// 더 높은 `v`, 모양이 틀린 값) 화면은 `body`(옛 앱용 한 줄)를 보통 시스템 행으로 그린다. 모르는
// 필드는 무시한다(하위 호환).
// =============================================================================

import type { Message } from "../../lib/api";
import { num, record, str, stringArrayField } from "../../lib/wire";

/** `props.kind` of the record message. */
export const HUDDLE_RECORD_KIND = "huddle";
/** The highest `props.v` this build reads. */
export const HUDDLE_RECORD_VERSION = 1;

export type HuddleRecordState = "live" | "ended";

/** The record message's `props` (v1), camelCase and with times in epoch ms. */
export interface HuddleRecord {
  huddleId: string;
  state: HuddleRecordState;
  /** The member who started it (person or agent). */
  startedBy: string;
  startedAtMs: number;
  /** `null` while live. */
  endedAtMs: number | null;
  /** Whole seconds; `null` while live. */
  durationS: number | null;
  /** Everyone who ever joined; while live the server writes the starter only. */
  participantCount: number;
  /** Members who joined, in first-join order, at most 50 (the count can be larger). */
  participantIds: string[];
}

function count(value: number | undefined): number | null {
  return value !== undefined && Number.isInteger(value) && value >= 0 ? value : null;
}

function timeMs(value: string | undefined): number | null {
  if (value === undefined) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * The huddle record a message carries, or `null` when it is not one this build can draw.
 *
 * Only a `type: "system"` message counts: the server writes the record on that type, and reading
 * the marker on any other type would let a person's own message pass for a huddle line.
 */
export function parseHuddleRecord(
  message: Pick<Message, "type" | "props">
): HuddleRecord | null {
  if (message.type !== "system") return null;
  const props = record(message.props);
  if (props === null || props["kind"] !== HUDDLE_RECORD_KIND) return null;
  if (props["v"] !== HUDDLE_RECORD_VERSION) return null;

  const huddleId = str(props, "huddle_id");
  const state = str(props, "state");
  const startedBy = str(props, "started_by");
  const startedAtMs = timeMs(str(props, "started_at"));
  const participantCount = count(num(props, "participant_count"));
  const participantIds = stringArrayField(props, "participant_ids");
  if (
    huddleId === undefined ||
    (state !== "live" && state !== "ended") ||
    startedBy === undefined ||
    startedAtMs === null ||
    participantCount === null ||
    participantIds === null
  ) {
    return null;
  }

  if (state === "live") {
    return {
      huddleId,
      state,
      startedBy,
      startedAtMs,
      endedAtMs: null,
      durationS: null,
      participantCount,
      participantIds,
    };
  }
  const endedAtMs = timeMs(str(props, "ended_at"));
  const durationS = count(num(props, "duration_s"));
  if (endedAtMs === null || durationS === null) return null;
  return {
    huddleId,
    state,
    startedBy,
    startedAtMs,
    endedAtMs,
    durationS,
    participantCount,
    participantIds,
  };
}

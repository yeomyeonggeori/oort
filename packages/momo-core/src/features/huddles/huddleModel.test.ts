import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  activeHuddleFromWire,
  channelActiveHuddleFromWire,
  listChannels,
  huddleFromWire,
  leaveHuddle,
  type Huddle,
} from "../../lib/api";
import { WireShapeError } from "../../lib/wire";
import { asHuddleLifecycleFrame } from "../../lib/realtimeEvents";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { createMessageCopy } from "../../testkit";
import {
  HUDDLE_ERROR_KEYS,
  channelActiveHuddleOf,
  huddleControlShown,
  huddleErrorKind,
  huddleNamesTarget,
  huddleParticipantSummary,
  huddleRetryDelaySeconds,
  initialHuddleProjection,
  isHuddleUnsupportedStatus,
  reduceHuddleProjection,
  type HuddleHeaderFacts,
  type HuddleLoadStatus,
  type HuddleErrorKind,
} from "./huddleModel";

// 문장은 사전에 있다(#6020): 시험은 제품과 같은 생성물로 키를 풀어 그 문장을 단정한다.
const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const en = createMessageCopy({ messageLocale: "en-US", catalog: enCatalog });
const huddleErrorCopy = (kind: HuddleErrorKind) => ko(HUDDLE_ERROR_KEYS[kind]);
const summaryIn = (copy: typeof ko, huddle: Huddle) => {
  const ref = huddleParticipantSummary(huddle);
  return copy(ref.key, ref.values as never);
};

const ACTIVE: Huddle = {
  id: "00000000-0000-7000-8000-000000000643",
  workspaceId: "00000000-0000-7000-8000-000000000001",
  channelId: "00000000-0000-7000-8000-000000000201",
  startedBy: "019f94e3-7a10-79cd-9dee-208f47edd9a8",
  startedAtMs: 1_722_000_000_000,
  participants: [
    {
      memberId: "019f94e3-7a10-79cd-9dee-208f47edd9a8",
      displayName: "구민수",
      joinedAtMs: 1_722_000_001_000,
    },
    {
      memberId: "019f94e3-8b21-7ae0-b3c4-5f1a2d6e7c90",
      displayName: "Nadia Rahman",
      joinedAtMs: 1_722_000_002_000,
    },
  ],
};

describe("huddle projection ordering", () => {
  it("does not resurrect a Live badge from an active response delayed past huddle_ended", () => {
    let state = initialHuddleProjection(ACTIVE.channelId);
    state = reduceHuddleProjection(state, {
      type: "load-started",
      requestId: 1,
    });
    state = reduceHuddleProjection(state, {
      type: "huddle-ended",
      huddleId: ACTIVE.id.toUpperCase(),
    });
    state = reduceHuddleProjection(state, {
      type: "load-succeeded",
      requestId: 1,
      huddle: ACTIVE,
    });

    expect(state.status).toBe("ready");
    expect(state.active).toBeNull();
  });

  it("lets the newest active request win when fixture timings are inverted", () => {
    let state = initialHuddleProjection(ACTIVE.channelId);
    state = reduceHuddleProjection(state, {
      type: "load-started",
      requestId: 1,
    });
    state = reduceHuddleProjection(state, {
      type: "load-started",
      requestId: 2,
    });
    state = reduceHuddleProjection(state, {
      type: "load-succeeded",
      requestId: 2,
      huddle: ACTIVE,
    });
    state = reduceHuddleProjection(state, {
      type: "load-succeeded",
      requestId: 1,
      huddle: null,
    });

    expect(state.active?.id).toBe(ACTIVE.id);
  });

  it("keeps ready status across a re-read even when active is null, while error retries still enter loading (#6447)", () => {
    // 준비된 채널이 active=null(또는 huddle-ended 뒤)인 채 다시 읽어도 loading으로 내려가지 않는다.
    let state = initialHuddleProjection(ACTIVE.channelId);
    expect(state.refreshing).toBe(false);
    state = reduceHuddleProjection(state, { type: "load-started", requestId: 1 });
    expect(state.status).toBe("loading");
    expect(state.refreshing).toBe(false);
    state = reduceHuddleProjection(state, {
      type: "load-succeeded",
      requestId: 1,
      huddle: null,
    });
    expect(state.status).toBe("ready");
    expect(state.refreshing).toBe(false);
    expect(state.active).toBeNull();

    state = reduceHuddleProjection(state, { type: "load-started", requestId: 2 });
    expect(state.status).toBe("ready");
    expect(state.refreshing).toBe(true);
    expect(state.active).toBeNull();

    // huddle-ended 뒤의 다시 읽기도 준비된 null을 지키되 refreshing=true를 세운다(#6447 · #6468).
    state = reduceHuddleProjection(state, { type: "load-succeeded", requestId: 2, huddle: ACTIVE });
    expect(state.refreshing).toBe(false);
    state = reduceHuddleProjection(state, { type: "huddle-updated", huddle: ACTIVE });
    state = reduceHuddleProjection(state, { type: "huddle-ended", huddleId: ACTIVE.id });
    state = reduceHuddleProjection(state, { type: "load-started", requestId: 3 });
    expect(state.status).toBe("ready");
    expect(state.refreshing).toBe(true);
    expect(state.active).toBeNull();

    // 반면 오류가 난 뒤(active=null) 다시 시도는 loading으로 들어가 회전 표지를 세운다.
    state = reduceHuddleProjection(state, { type: "load-failed", requestId: 3 });
    expect(state.status).toBe("error");
    expect(state.refreshing).toBe(false);
    state = reduceHuddleProjection(state, { type: "load-started", requestId: 4 });
    expect(state.status).toBe("loading");
    expect(state.refreshing).toBe(false);
  });
});

describe("huddle wire parsing", () => {
  it("accepts the server DTO and preserves participant display names", () => {
    expect(huddleFromWire(ACTIVE)).toEqual(ACTIVE);
  });

  it("treats an omitted active huddle field as idle, matching openapi", () => {
    expect(activeHuddleFromWire({})).toBeNull();
  });

  it("still treats the legacy huddle:null envelope as idle", () => {
    expect(activeHuddleFromWire({ huddle: null })).toBeNull();
  });

  it("decodes a present huddle on the active envelope", () => {
    expect(activeHuddleFromWire({ huddle: ACTIVE })).toEqual(ACTIVE);
  });

  it.each([
    null,
    {},
    { ...ACTIVE, participants: null },
    { ...ACTIVE, participants: [{ memberId: 3 }] },
    { ...ACTIVE, startedAtMs: "yesterday" },
  ])("rejects malformed REST shapes: %j", (wire) => {
    expect(() => huddleFromWire(wire)).toThrow();
  });

  it("still rejects a present but unreadable huddle on the active envelope", () => {
    expect(() => activeHuddleFromWire({ huddle: {} })).toThrow(WireShapeError);
  });

  it("parses all three exact Core event names and rejects type inversions", () => {
    const base = {
      v: 1,
      ts: 1_722_000_003_000,
      payload: {
        huddle_id: ACTIVE.id,
        channel_id: ACTIVE.channelId,
        participant_member_ids: ACTIVE.participants.map(
          (participant) => participant.memberId
        ),
      },
    };
    for (const type of [
      "huddle_started",
      "huddle_participants_changed",
      "huddle_ended",
    ] as const) {
      expect(asHuddleLifecycleFrame({ ...base, type })?.type).toBe(type);
    }
    expect(
      asHuddleLifecycleFrame({
        ...base,
        type: "huddle_ended",
        payload: { ...base.payload, participant_member_ids: "none" },
      })
    ).toBeNull();
    expect(asHuddleLifecycleFrame({ ...base, type: "huddle.ended" })).toBeNull();
  });
});

describe("huddle user states", () => {
  it("maps an omitted active envelope to ready with no huddle", () => {
    const huddle = activeHuddleFromWire({});
    let state = initialHuddleProjection(ACTIVE.channelId);
    state = reduceHuddleProjection(state, {
      type: "load-started",
      requestId: 1,
    });
    state = reduceHuddleProjection(state, {
      type: "load-succeeded",
      requestId: 1,
      huddle,
    });
    expect(state.status).toBe("ready");
    expect(state.active).toBeNull();
  });

  it("treats 503 as operator configuration state, not a generic failure", () => {
    expect(huddleErrorKind(new ApiError(503, "허들 미구성"))).toBe(
      "unconfigured"
    );
    expect(huddleErrorCopy("unconfigured")).toContain("운영자가 LiveKit을 구성");
  });

  it("classifies a 503 that asks for a retry and resolves the same advice in both locales", () => {
    const kind = huddleErrorKind(new ApiError(503, "같은 오류 본문", undefined, 1));
    expect(kind).toBe("retry-later");
    expect(ko(HUDDLE_ERROR_KEYS[kind])).toBe("잠시 뒤에 다시 시도해 주세요.");
    expect(en(HUDDLE_ERROR_KEYS[kind])).toBe("Try again in a moment.");
    expect(huddleErrorKind(new ApiError(429, "같은 오류 본문", undefined, 1))).toBe("unknown");
  });

  it("keeps a present Retry-After distinguishable when the leave response has no usable seconds", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, {
      status: 503,
      headers: { "Retry-After": "invalid" },
    })));
    try {
      const failure: unknown = await leaveHuddle(ACTIVE.workspaceId, ACTIVE.id).catch(
        (error: unknown) => error
      );
      expect(failure).toBeInstanceOf(ApiError);
      expect(huddleErrorKind(failure)).toBe("retry-later");
      expect(huddleRetryDelaySeconds(failure)).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // goal B6. 실서버는 허들 라우트를 아직 싣지 않아 404를 답했고, 그 404가
  // `error`로 판정되어 모든 채널 헤더 아래에 빨간 배너가 섰다. 없는 기능은
  // 장애가 아니다. 판정 집합은 이 클라이언트의 다른 capability 게이트와 같다
  // (routing/capability.ts: 404/405/501), 여기에 이미 쓰던 503이 더해진다.
  it("reads a missing huddle route as absent capability, never as an outage", () => {
    for (const status of [404, 405, 501, 503]) {
      expect(isHuddleUnsupportedStatus(status)).toBe(true);
      expect(huddleErrorKind(new ApiError(status, "not here"))).toBe(
        "unconfigured"
      );
    }
    // 지원 서버가 실제로 넘어진 경우는 그대로 장애다: 그것까지 조용히 접으면
    // 사람은 허들이 없는 서버와 고장난 서버를 구별할 길이 없다.
    for (const status of [500, 502, 504]) {
      expect(isHuddleUnsupportedStatus(status)).toBe(false);
      expect(huddleErrorKind(new ApiError(status, "boom"))).toBe("unknown");
    }
    // 403은 권한이다. 이 워크스페이스에는 허들이 있고, 이 사람에게 없을 뿐이다.
    expect(isHuddleUnsupportedStatus(403)).toBe(false);
    expect(huddleErrorKind(new ApiError(403, "forbidden"))).toBe("membership");
  });

  it("names microphone denial and expiry without hiding the next action", () => {
    expect(
      huddleErrorKind(new DOMException("Permission denied", "NotAllowedError"))
    ).toBe("microphone-denied");
    expect(huddleErrorCopy("microphone-denied")).toContain(
      "브라우저 설정에서 마이크를 허용"
    );
    expect(huddleErrorCopy("expired")).toContain("다시 참가");
    // #2757: "expired" is only reachable before connecting now, so it must
    // not claim a live call was cut.
    expect(huddleErrorCopy("expired")).not.toContain("끊겼");
  });

  it("keeps SecurityError scoped to media capture and names CSP refusal", () => {
    const security = new DOMException("Blocked", "SecurityError");
    expect(huddleErrorKind(security)).toBe("unknown");
    expect(huddleErrorKind(security, "microphone")).toBe(
      "microphone-denied"
    );
    const csp = new Error("connect-src refused LiveKit");
    csp.name = "HuddleCspBlockedError";
    expect(huddleErrorKind(csp)).toBe("csp-blocked");
    expect(huddleErrorCopy("csp-blocked")).toContain("보안 정책");
    expect(huddleErrorCopy("csp-blocked")).toContain("운영자");
  });

  it("keeps a dense participant summary while preserving mixed team names", () => {
    expect(summaryIn(ko, ACTIVE)).toBe("구민수, Nadia Rahman");
    expect(
      summaryIn(ko, {
        ...ACTIVE,
        participants: [
          ...ACTIVE.participants,
          {
            memberId: "third",
            displayName: "박지훈",
            joinedAtMs: 1_722_000_003_000,
          },
        ],
      })
    ).toBe("구민수, Nadia Rahman 외 1명");
    // 영어는 같은 틀의 다른 문장이다: 「외 N명」을 이어 붙이던 조립이었다면 영어 화면에 한글이 섰다.
    const four = {
      ...ACTIVE,
      participants: ["third", "fourth"].reduce(
        (all, id) => [...all, { memberId: id, displayName: id, joinedAtMs: 1_722_000_003_000 }],
        [...ACTIVE.participants]
      ),
    };
    expect(summaryIn(en, four)).toBe("구민수, Nadia Rahman and 2 others");
    expect(summaryIn(en, { ...ACTIVE, participants: [] })).toBe("Waiting for participants");
  });
});

// =============================================================================
// 채널 머리의 허들 표면: 컨트롤이 서는 때와 참가자 이름 글이 서는 때 (#5206 · #5184).
// 웹 머리가 ⋮를 허들 컨트롤과 묶을지(`huddleControlShown`), 이름 글을 꼬리 칸에 세울지(`huddleNamesTarget`)를 이 두 함수로
// 정한다. 렌더와의 일치(컨트롤이 실제로 그리는 때와 같은가)는 웹 `HuddleHeaderNames.test.tsx`가 잰다.
// =============================================================================

const STATUSES: HuddleLoadStatus[] = ["loading", "ready", "unconfigured", "error"];

function facts(over: Partial<HuddleHeaderFacts>): HuddleHeaderFacts {
  return { joined: false, status: "ready", active: ACTIVE, ...over };
}

describe("huddle header surface", () => {
  it("draws the control whenever audio is joined, whatever the projection or the connection says", () => {
    for (const status of STATUSES) {
      for (const offline of [false, true]) {
        expect(huddleControlShown(facts({ joined: true, status }), offline)).toBe(true);
      }
    }
  });

  it("draws nothing offline or on a server without huddles, and draws every other state", () => {
    for (const status of STATUSES) {
      expect(huddleControlShown(facts({ status }), true)).toBe(false);
      expect(huddleControlShown(facts({ status }), false)).toBe(status !== "unconfigured");
    }
  });

  it("stands the participant names only on a live, ready projection or while joined", () => {
    // 참가 중: 투영·연결과 무관하게 서 있는 허들(없으면 null).
    for (const status of STATUSES) {
      for (const offline of [false, true]) {
        expect(huddleNamesTarget(facts({ joined: true, status }), offline)).toBe(ACTIVE);
        expect(huddleNamesTarget(facts({ joined: true, status, active: null }), offline)).toBeNull();
      }
    }
    // 참가 전: 온라인이고 준비된 투영에서만.
    expect(huddleNamesTarget(facts({}), false)).toBe(ACTIVE);
    expect(huddleNamesTarget(facts({}), true)).toBeNull();
    for (const status of ["loading", "unconfigured", "error"] as const) {
      expect(huddleNamesTarget(facts({ status }), false)).toBeNull();
    }
    expect(huddleNamesTarget(facts({ active: null }), false)).toBeNull();
  });

  it("never stands the names without the control that carries the live chip", () => {
    for (const joined of [false, true]) {
      for (const status of STATUSES) {
        for (const offline of [false, true]) {
          const state = facts({ joined, status });
          if (huddleNamesTarget(state, offline) !== null) {
            expect(huddleControlShown(state, offline)).toBe(true);
          }
        }
      }
    }
  });
});

// ADR-0122 증보 D-H6 (#2763) — 채널 목록의 `active_huddle`. wire 는 ADR 그대로 snake_case, 코어는 camelCase 로 푼다.
describe("channel list active_huddle", () => {
  const WIRE = {
    huddle_id: "01a23bf8-4114-722c-ab76-73fa15c48a34",
    started_at: "2026-12-03T12:54:15.054Z",
    participant_count: 4,
    member_ids: ["m-1", "m-2", "m-3"],
  };

  it("decodes the D-H6 shape", () => {
    expect(channelActiveHuddleFromWire(WIRE)).toEqual({
      huddleId: WIRE.huddle_id,
      startedAtMs: Date.UTC(2026, 11, 3, 12, 54, 15, 54),
      participantCount: 4,
      memberIds: ["m-1", "m-2", "m-3"],
    });
  });

  it.each([
    undefined,
    null,
    "live",
    { ...WIRE, huddle_id: undefined },
    { ...WIRE, started_at: "yesterday" },
    { ...WIRE, participant_count: -1 },
    { ...WIRE, participant_count: 1.5 },
    { ...WIRE, member_ids: [1] },
  ])("reads no huddle from an absent or unreadable value: %j", (wire) => {
    expect(channelActiveHuddleFromWire(wire)).toBeNull();
  });

  describe("on the wire", () => {
    afterEach(() => vi.unstubAllGlobals());

    it("adds activeHuddle to each row and keeps every other field", async () => {
      const live = { id: "c1", workspaceId: "w1", kind: "public", name: "general", muted: false, browseListed: true, active_huddle: WIRE };
      const idle = { id: "c2", workspaceId: "w1", kind: "dm", muted: true, memberIds: ["m-1", "m-2"], active_huddle: null };
      const older = { id: "c3", workspaceId: "w1", kind: "private", name: "old", muted: false };
      vi.stubGlobal("fetch", vi.fn(async () =>
        new Response(JSON.stringify({ channels: [live, idle, older] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      ));
      const rows = await listChannels("w1");
      const { active_huddle: _live, ...liveRest } = live;
      const { active_huddle: _idle, ...idleRest } = idle;
      expect(rows).toEqual([
        { ...liveRest, activeHuddle: channelActiveHuddleFromWire(WIRE) },
        { ...idleRest, activeHuddle: null },
        { ...older, activeHuddle: null },
      ]);
    });

    it("feeds listChannels() rows straight into channelActiveHuddleOf for the sidebar glyph", async () => {
      const live = { id: "c1", workspaceId: "w1", kind: "public", name: "general", muted: false, active_huddle: WIRE };
      const zero = {
        id: "c2",
        workspaceId: "w1",
        kind: "public",
        name: "empty",
        muted: false,
        active_huddle: { ...WIRE, participant_count: 0, member_ids: [] },
      };
      const idle = { id: "c3", workspaceId: "w1", kind: "dm", muted: false, active_huddle: null };
      vi.stubGlobal("fetch", vi.fn(async () =>
        new Response(JSON.stringify({ channels: [live, zero, idle] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      ));
      const [liveRow, zeroRow, idleRow] = await listChannels("w1");
      expect(channelActiveHuddleOf(liveRow)).toEqual({
        huddleId: WIRE.huddle_id,
        startedAtMs: Date.UTC(2026, 11, 3, 12, 54, 15, 54),
        participantCount: 4,
        memberIds: ["m-1", "m-2", "m-3"],
      });
      // 와이어 층은 participant_count: 0을 살려 두고, 화면 층(channelActiveHuddleOf)이 1명 미만을 거른다.
      expect(zeroRow.activeHuddle?.participantCount).toBe(0);
      expect(channelActiveHuddleOf(zeroRow)).toBeNull();
      expect(channelActiveHuddleOf(idleRow)).toBeNull();
    });
  });
});

import {
  ApiError,
  HuddleRetryLaterError,
  type Channel,
  type Huddle,
  type Message,
  uuidEq,
} from "../../lib/api";
import type { MessageKey } from "../../i18n/generated/messages";
import type { MessageRef, PlainMessageKey } from "../../i18n/keys";

export type HuddleLoadStatus =
  | "loading"
  | "ready"
  /**
   * 이 서버에는 허들이 **없다**. 운영자가 LiveKit을 끄고 올린 인스턴스(503)와
   * 허들 라우트 자체가 없는 세대의 서버(404/405/501)가 같은 상태다: 어느 쪽이든
   * 사람이 여기서 할 수 있는 일이 없으므로 표면을 접는다.
   */
  | "unconfigured"
  | "error";

/**
 * 지원 여부를 답으로 읽는 상태 코드 (goal B6).
 *
 * 이 집합은 이 파일이 발명한 것이 아니라 클라이언트의 기존 capability 판정과
 * 같은 규칙이다(features/routing/capability.ts: "404/405/501만 없다로 읽고, 그
 * 밖은 확인하지 못했다로 남긴다"). 여기에 503이 하나 더 붙는데, 서버가 허들을
 * 끄고 올라왔다는 뜻으로 이미 쓰고 있던 코드이기 때문이다.
 *
 * 왜 문제가 되었는가: 실서버는 허들 라우트를 아직 싣지 않아 `GET
 * …/huddles/active`에 404를 답한다. 404는 여기서 걸러지지 않아 `error`가 됐고,
 * 그래서 **모든 채널 헤더 아래에 빨간 배너**가 한 줄 서 있었다(owner iPhone
 * 실캡처). 없는 기능을 장애라고 말한 것이라, 고칠 것은 배너의 문구가 아니라
 * 판정이다.
 *
 * 404가 "이 채널이 없다"일 가능성은 남는다. 그때는 채널 표면 자체가 이미 서지
 * 못하고, 그 사실은 타임라인이 말한다. 없는 채널의 허들 컨트롤을 조용히 접는
 * 것은 그 화면에서도 옳은 답이다.
 */
export function isHuddleUnsupportedStatus(status: number): boolean {
  return status === 404 || status === 405 || status === 501 || status === 503;
}

export interface HuddleProjectionState {
  channelId: string;
  requestId: number;
  status: HuddleLoadStatus;
  /** 준비된 투영(`ready`)을 유지한 채 뒤에서 다시 읽는 중이다(#6468). `active === null`일 때 시작 단추를 세우지 않는다. */
  refreshing: boolean;
  active: Huddle | null;
  endedHuddleIds: ReadonlySet<string>;
}

export type HuddleProjectionAction =
  | { type: "channel"; channelId: string; requestId: number }
  | { type: "load-started"; requestId: number }
  | { type: "load-succeeded"; requestId: number; huddle: Huddle | null }
  | { type: "load-unconfigured"; requestId: number }
  | { type: "load-failed"; requestId: number }
  | { type: "huddle-ended"; huddleId: string }
  | { type: "huddle-updated"; huddle: Huddle };

export function initialHuddleProjection(
  channelId: string
): HuddleProjectionState {
  return {
    channelId,
    requestId: 0,
    status: "loading",
    refreshing: false,
    active: null,
    endedHuddleIds: new Set(),
  };
}

/**
 * Reconciles REST projections with realtime invalidations.
 *
 * The request id makes the newest fetch win. The ended-id tombstone is the
 * second guard: a delayed active response that started before `huddle_ended`
 * cannot resurrect its Live badge after that event already removed it.
 */
export function reduceHuddleProjection(
  state: HuddleProjectionState,
  action: HuddleProjectionAction
): HuddleProjectionState {
  switch (action.type) {
    case "channel":
      return {
        channelId: action.channelId,
        requestId: action.requestId,
        status: "loading",
        refreshing: false,
        active: null,
        endedHuddleIds: new Set(),
      };
    case "load-started": {
      if (action.requestId < state.requestId) return state;
      // 한 번 준비된 채널은 active가 null이어도 status를 ready로 지켜 사이드바 표지가 오래된 목록 값으로
      // 되돌아가지 않게 한다(#6447). 동시에 refreshing=true를 세워, 허들이 없던 채널을 다시 읽는 동안에는
      // 채널 머리 · 단축키가 「시작」 단추를 세우지 않고 확인 중(loading) 모양을 유지하게 한다(#6468).
      const nextStatus: HuddleLoadStatus =
        state.status === "ready" || state.active !== null
          ? "ready"
          : "loading";
      return {
        ...state,
        requestId: action.requestId,
        status: nextStatus,
        refreshing: nextStatus === "ready",
      };
    }
    case "load-succeeded":
      if (action.requestId !== state.requestId) return state;
      if (
        action.huddle &&
        state.endedHuddleIds.has(action.huddle.id.toLowerCase())
      ) {
        return { ...state, status: "ready", refreshing: false, active: null };
      }
      return { ...state, status: "ready", refreshing: false, active: action.huddle };
    case "load-unconfigured":
      if (action.requestId !== state.requestId) return state;
      return { ...state, status: "unconfigured", refreshing: false, active: null };
    case "load-failed":
      if (action.requestId !== state.requestId) return state;
      return { ...state, status: "error", refreshing: false };
    case "huddle-ended": {
      const endedHuddleIds = new Set(state.endedHuddleIds);
      endedHuddleIds.add(action.huddleId.toLowerCase());
      return {
        ...state,
        status: "ready",
        active:
          state.active && uuidEq(state.active.id, action.huddleId)
            ? null
            : state.active,
        endedHuddleIds,
      };
    }
    case "huddle-updated":
      if (state.endedHuddleIds.has(action.huddle.id.toLowerCase())) return state;
      return { ...state, status: "ready", active: action.huddle };
  }
}

export type HuddleErrorKind =
  | "unconfigured"
  | "retry-later"
  | "membership"
  /** 방 하나 15명(ADR-0122 증보 2026-11-30 D-H14): 서버가 참가를 거절했다(409 `huddle_full`). 끝난 허들의 409와 다른 답이다. */
  | "full"
  | "csp-blocked"
  | "microphone-denied"
  | "microphone-missing"
  | "expired"
  | "connection"
  | "unknown";

/** 허들 변경의 일시적인 503만 다시 보낸다. 읽을 수 없는 Retry-After는 1초로 기다린다. */
export function huddleRetryDelaySeconds(error: unknown): number | undefined {
  if (!(error instanceof ApiError) || error.status !== 503) return undefined;
  const seconds = error.retryAfterSeconds;
  if (seconds === undefined) {
    return error instanceof HuddleRetryLaterError ? 1 : undefined;
  }
  return Number.isSafeInteger(seconds) && seconds >= 0 ? Math.min(seconds, 5) : 1;
}

export function huddleErrorKind(
  error: unknown,
  phase: "unknown" | "microphone" = "unknown"
): HuddleErrorKind {
  if (error instanceof ApiError) {
    if (huddleRetryDelaySeconds(error) !== undefined) return "retry-later";
    if (isHuddleUnsupportedStatus(error.status)) return "unconfigured";
    // 가득 참은 `code`로만 알아본다: 같은 409가 「끝난 허들」도 뜻하므로(openapi join 409), 상태 코드만 보면 둘이 섞인다.
    if (error.status === 409 && error.code === HUDDLE_FULL_CODE) return "full";
    if (error.status === 403) return "membership";
  }
  if (error instanceof Error && error.name === "HuddleCspBlockedError") {
    return "csp-blocked";
  }
  if (error instanceof Error && error.name === "HuddleMicrophoneError") {
    return "microphone-denied";
  }
  if (
    error instanceof DOMException &&
    (error.name === "NotAllowedError" ||
      (phase === "microphone" && error.name === "SecurityError"))
  ) {
    return "microphone-denied";
  }
  if (error instanceof DOMException && error.name === "NotFoundError") {
    return "microphone-missing";
  }
  if (error instanceof Error) {
    const message = error.message.toLowerCase();
    if (
      message.includes("permission") ||
      message.includes("notallowed") ||
      message.includes("denied")
    ) {
      return "microphone-denied";
    }
    if (message.includes("microphone") || message.includes("audio input")) {
      return "microphone-missing";
    }
  }
  return "unknown";
}

/**
 * 오류 종류마다 배너가 하는 말의 사전 키. 문장은 화면이 그릴 때 지금 언어로 푼다.
 * `satisfies`가 종류를 더하고 키를 빠뜨리는 일을 컴파일에서 막는다.
 */
export const HUDDLE_ERROR_KEYS = {
  unconfigured: "huddles.error.unconfigured",
  "retry-later": "cliLogin.consent.retryLater",
  membership: "huddles.error.membership",
  full: "huddleSurface.full.sentence",
  "csp-blocked": "huddles.error.cspBlocked",
  "microphone-denied": "huddles.error.microphoneDenied",
  "microphone-missing": "huddles.error.microphoneMissing",
  expired: "huddles.error.expired",
  connection: "huddles.error.connection",
  unknown: "huddles.error.unknown",
} as const satisfies Record<HuddleErrorKind, PlainMessageKey>;

/**
 * 참가자 요약 한 줄(「Nadia, 김도현 외 3명」)의 키와 값. 앞의 두 이름만 세우고 나머지는 수로 말한다 — 이름을 쉼표로 잇고
 * 「외 N명」을 붙이는 조립은 언어마다 달라서 문장 틀 하나(`huddles.participants.*`)가 통째로 맡는다.
 */
export function huddleParticipantSummary(huddle: Huddle): MessageRef<HuddleParticipantSummaryKey> {
  const names = huddle.participants
    .map((participant) => participant.displayName.trim())
    .filter(Boolean);
  const [first, second] = names;
  if (first === undefined) return { key: "huddles.participants.waiting" };
  if (second === undefined) return { key: "huddles.participants.one", values: { first } };
  if (names.length === 2) return { key: "huddles.participants.two", values: { first, second } };
  return { key: "huddles.participants.many", values: { first, second, others: names.length - 2 } };
}

type HuddleParticipantSummaryKey = Extract<MessageKey, `huddles.participants.${string}`>;

/**
 * 채널 머리의 허들 표면이 읽는 사실 셋 (#5206 · #5184). 웹 `useHuddle`의 컨트롤러가 이 모양을 그대로 만족한다.
 */
export interface HuddleHeaderFacts {
  /** 오디오가 붙었다. REST 투영과 별개의 진실 면이라, 붙은 뒤에는 나가기·마이크가 투영의 어떤 상태보다 앞선다. */
  joined: boolean;
  status: HuddleLoadStatus;
  /** 서 있는 허들. 없으면 `null`. */
  active: Huddle | null;
}

/**
 * 머리의 허들 컨트롤이 무언가를 그리는가. 「그리는가」의 판단은 이 한 곳이다: 컨트롤은 거짓이면 아무것도 그리지 않고, 머리는 ⋮를
 * 허들 컨트롤과 줄바꿈 한 덩어리로 묶을지(허들이 선 때) 멤버 수와 묶을지(안 선 때)를 같은 판단으로 정한다. 둘이 갈라지면 ⋮가
 * 없는 컨트롤과 묶이거나 혼자 한 줄에 선다.
 *
 * - 오디오가 붙었으면(`joined`) 늘 그린다(나가기·마이크는 오프라인에서도 쓸 수 있다).
 * - 오프라인이면 아무것도 없다.
 * - 이 서버에 허들이 없으면(`unconfigured`) 컨트롤도 배너도 없다(goal B6, 없는 기능은 말하지 않는다).
 * - 나머지(불러오는 중의 회전 표지, 오류의 다시 불러오기, 시작·참가 단추)는 모두 그린다.
 */
export function huddleControlShown(
  facts: Pick<HuddleHeaderFacts, "joined" | "status">,
  offline: boolean
): boolean {
  if (facts.joined) return true;
  if (offline) return false;
  return facts.status !== "unconfigured";
}

/**
 * 머리에 허들 참가자 이름 글이 설 허들. 이름 글은 Live 칩을 세우는 판단과 같은 사실 위에 서야 한다(칩 없는 이름·이름 없는 칩
 * 금지): 오디오가 붙었으면 서 있는 허들이고, 아니면 온라인이고 투영이 준비된(`ready`) 때의 서 있는 허들이다. 없으면 `null`.
 */
export function huddleNamesTarget(
  facts: HuddleHeaderFacts,
  offline: boolean
): Huddle | null {
  if (facts.joined) return facts.active;
  return !offline && facts.status === "ready" ? facts.active : null;
}

// ---- 한 방 15명 ----------------------------------------------------------------

/** 서버가 참가를 거절하는 오류 코드(`POST …/huddles/{id}/join` 409, ADR-0122 증보 2026-11-30 D-H14). */
export const HUDDLE_FULL_CODE = "huddle_full";

/** 방 하나의 정원(본문 D3 · D-H14). 서버가 참가를 허락하기 전에 세어 거절하고, 화면은 같은 수에서 참가 단추를 미리 잠근다. */
export const HUDDLE_PARTICIPANT_LIMIT = 15;

/**
 * 이 인원이면 가득 찼는가. 미리 잠그는 화면의 판단은 이 한 곳이다: 이미 들어가 있는 사람은 정원이 막지 않지만(서버가 같은 자리를
 * 다시 내준다), 그 사람에게는 참가 단추가 서지 않으므로 이 함수는 「들어가 있지 않은 사람」 기준으로만 부른다.
 */
export function huddleIsFull(participantCount: number): boolean {
  return participantCount >= HUDDLE_PARTICIPANT_LIMIT;
}

// ---- 사이드바 값: 채널의 `active_huddle` -------------------------------------------

/** 채널 목록이 싣는 서 있는 허들의 읽은 값(와이어 snake_case → camelCase). */
export interface ChannelActiveHuddle {
  huddleId: string;
  startedAtMs: number;
  participantCount: number;
  /** 최대 셋, 참가 순서. */
  memberIds: readonly string[];
}

/**
 * 채널 줄이 든 허들(`listChannels`가 풀어 실은 `activeHuddle` 또는 원시 `active_huddle`)을 읽는다.
 * **없음(키가 없다) · `null` · 어긋난 모양은 모두 `null`이다** — 어긋난 값을 그럴듯하게 그리지 않는다
 * (`asHuddleLifecycleFrame`과 같은 방어). 인원이 0이면 아무도 없는 허들이라 줄에 표지를 세우지 않는다.
 */
export function channelActiveHuddleOf(
  channel: Pick<Channel, "active_huddle" | "activeHuddle">
): ChannelActiveHuddle | null {
  if (channel.activeHuddle !== undefined) {
    const decoded: unknown = channel.activeHuddle;
    if (typeof decoded !== "object" || decoded === null) return null;
    const source = decoded as Record<string, unknown>;
    const huddleId = source["huddleId"];
    const startedAtMs = source["startedAtMs"];
    const count = source["participantCount"];
    const members = source["memberIds"];
    if (typeof huddleId !== "string" || huddleId === "") return null;
    if (typeof startedAtMs !== "number" || !Number.isFinite(startedAtMs)) return null;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1) return null;
    if (!Array.isArray(members) || !members.every((id) => typeof id === "string")) return null;
    return {
      huddleId,
      startedAtMs,
      participantCount: count,
      memberIds: (members as string[]).slice(0, 3),
    };
  }
  const value: unknown = channel.active_huddle;
  if (typeof value !== "object" || value === null) return null;
  const source = value as Record<string, unknown>;
  const huddleId = source["huddle_id"];
  const startedAt = source["started_at"];
  const count = source["participant_count"];
  const members = source["member_ids"];
  if (typeof huddleId !== "string" || huddleId === "") return null;
  if (typeof startedAt !== "string") return null;
  const startedAtMs = Date.parse(startedAt);
  if (!Number.isFinite(startedAtMs)) return null;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1) return null;
  if (!Array.isArray(members) || !members.every((id) => typeof id === "string")) return null;
  return {
    huddleId,
    startedAtMs,
    participantCount: count,
    memberIds: (members as string[]).slice(0, 3),
  };
}

// ---- 대화 안 기록 글: `props.kind = 'huddle'` -------------------------------------

/** 기록 글 payload의 읽은 값(D-H5 v1). */
export interface HuddleRecord {
  huddleId: string;
  state: "live" | "ended";
  startedBy: string | null;
  startedAtMs: number;
  /** 끝난 글만. */
  durationSeconds: number | null;
  /** 시작할 때 쓴 값이다 — 서 있는 동안의 인원은 투영이 말한다(`huddleRecordLiveFacts`). */
  participantCount: number;
  /** 한 번이라도 참가한 멤버, 참가 순서(서버가 최대 50). */
  participantIds: readonly string[];
}

/** 이 payload 버전을 이 화면이 안다. 더 높은 `v`는 모르는 payload라 본문 그대로의 시스템 줄로 떨어진다(D-H5). */
export const HUDDLE_RECORD_VERSION = 1;

/**
 * 허들 기록 글을 읽는다. 아니면 `null`이고, 부르는 쪽은 **기존 시스템 줄로 떨어진다**(본문 그대로): `kind`가 허들이 아닌 글 ·
 * 모르는 `v` · 어긋난 모양 · 지워진 글.
 *
 * 종료 때 서버는 같은 글의 `props`를 고치고 `message.edited`를 낸다 — 사람의 편집이 아니므로 화면은 「편집됨」을 붙이지 않는다.
 * 이 함수가 `null`이 아닌 글은 `MessageRow`(편집됨 표지가 있는 행)로 가지 않는다.
 */
export function huddleRecordOf(
  message: Pick<Message, "type" | "props" | "state">
): HuddleRecord | null {
  if (message.type !== "system" || message.state === "deleted") return null;
  const rawProps: unknown = message.props;
  if (typeof rawProps !== "object" || rawProps === null || Array.isArray(rawProps)) return null;
  const props = rawProps as Record<string, unknown>;
  if (props["kind"] !== "huddle") return null;
  if (props["v"] !== HUDDLE_RECORD_VERSION) return null;
  const huddleId = props["huddle_id"];
  const state = props["state"];
  if (typeof huddleId !== "string" || huddleId === "") return null;
  if (state !== "live" && state !== "ended") return null;
  const startedAtRaw = props["started_at"];
  if (typeof startedAtRaw !== "string") return null;
  const startedAtMs = Date.parse(startedAtRaw);
  if (!Number.isFinite(startedAtMs)) return null;
  const ids = props["participant_ids"];
  const participantIds =
    Array.isArray(ids) && ids.every((id) => typeof id === "string") ? (ids as string[]) : null;
  if (participantIds === null) return null;
  const countRaw = props["participant_count"];
  const participantCount =
    typeof countRaw === "number" && Number.isSafeInteger(countRaw) && countRaw >= 0
      ? countRaw
      : participantIds.length;
  const durationRaw = props["duration_s"];
  const durationSeconds =
    typeof durationRaw === "number" && Number.isFinite(durationRaw) && durationRaw >= 0
      ? durationRaw
      : null;
  // 끝난 글은 「허들 · N분」을 말해야 한다. 길이를 모르면 그릴 수 없으니 본문(서버가 쓴 평문)으로 떨어진다.
  if (state === "ended" && durationSeconds === null) return null;
  const startedBy = props["started_by"];
  return {
    huddleId,
    state,
    startedBy: typeof startedBy === "string" && startedBy !== "" ? startedBy : null,
    startedAtMs,
    durationSeconds: state === "ended" ? durationSeconds : null,
    participantCount,
    participantIds,
  };
}

/** 끝난 글의 「N분」. 1분이 안 되어도 「0분」이라 하지 않는다. */
export function huddleDurationMinutes(durationSeconds: number): number {
  return Math.max(1, Math.round(durationSeconds / 60));
}

/**
 * 서 있는 동안 기록 글 카드가 읽는 **살아 있는 사실**. 글의 `props`는 시작 때 쓴 값이라 인원이 늘고 줄어도 그대로이고(종료 때만 채운다),
 * 채널 머리가 읽는 REST 투영만 지금을 안다. 같은 허들의 투영이 있으면 그것이 정본이고, 없으면(다른 채널 · 아직 못 읽음 · 끝남) `null`이다.
 */
export function huddleRecordLiveFacts(
  record: Pick<HuddleRecord, "huddleId">,
  projection: { status: HuddleLoadStatus; active: Huddle | null } | null
): { huddle: Huddle; count: number; full: boolean } | null {
  if (projection === null || projection.status !== "ready" || projection.active === null) return null;
  if (!uuidEq(projection.active.id, record.huddleId)) return null;
  const count = projection.active.participants.length;
  return { huddle: projection.active, count, full: huddleIsFull(count) };
}

import type { MessageService } from "../../i18n/types";
import { uuidEq } from "../../lib/api";

// =============================================================================
// 「작성 중」 — 두 클라이언트가 공유하는 정본 (ADR-0149, goal B3 W2/M2).
//
// ## 어휘가 이 파일의 첫 번째 계약이다
//
// **사람은 작성 중, 에이전트는 작업 중.** 서버가 두 곳에 그 문장을 적어 뒀고
// (`momo-ephemeral/src/signal.rs`, `routes/ephemeral.rs`), 이유는 ADR-0101이
// 거부한 봇 래핑이다: 에이전트가 일하는 중이라는 사실은 `agent_run`으로 **영속**
// 하고, 그것을 사람의 어포던스로 분장하면 에이전트를 1급 멤버로 올린 결정 자체가
// 무의미해진다. 그래서 이 파일의 문구에는 「작업」이라는 글자가 없고, 그 사실을
// 테스트가 못박는다(typing.test.ts).
//
// ## 서버가 상태를 안 들고 있다 (가드 4) — 그 비용을 여기서 낸다
//
// 서버에는 「지금 누가 작성 중인가」가 없다. 신호 하나하나가 자기 `expires_at`을
// 들고 오고, 잊는 일은 **구독자의 몫**이다. 그래서 이 파일에는 두 기계가 있다:
//
//   * **송신** [`nextTypingAction`] — 타이머가 **없다**. 키를 누를 때마다 「지금
//     발행할 때인가」를 묻는 순수 함수이고, 그래서 흐림(blur)·백그라운드·언마운트에
//     정리할 것이 하나도 없다. 입력이 멈추면 발행도 멈추고, 소멸은 TTL이 한다
//     (「정지」 신호는 계약에 없다).
//   * **수신** [`pruneTypingSignals`] / [`liveTypists`] — 받은 신호를 만료 시각으로
//     스스로 버린다. 서버에 「아직 치고 있나」를 묻는 길은 없고, 있어야 할 이유도 없다.
//
// ## 숫자의 출처
//
// | 값 | 어디서 오나 |
// |---|---|
// | 만료 | **신호 자신** (`payload.expires_at`). 설정이 필요 없는 유일한 축이다 |
// | 재발행 간격 | **grant 응답** (`republishIntervalMs`). 서버가 정하고 클라가 읽는다 |
// | 뭉치는 임계 | **화면의 고정 규칙** (1명 · 2명 · 3명부터, 아래 상수). grant의 `aggregateThreshold`는 읽지 않는다 |
//
// 읽는 사람은 grant를 받을 이유가 없다(grant는 **발행** 자격이다). 임계를 grant에서 읽으면 같은 채널을 보는 두 사람이 「내가
// 쳐 본 적이 있나」에 따라 다른 꼴을 볼 수 있고, 웹 사전은 one/two/many 세 꼴뿐이라 3이 아닌 값을 그릴 문장도 없다. 그래서
// 두 클라 모두 이 고정 규칙을 쓴다(#5582 R2-M3, `docs/design-system/typing-line.md` 「뭉치는 수」).
// =============================================================================

/**
 * 몇 명부터 「첫 이름 외 N명」으로 뭉치나 — **화면의 고정 규칙**이고 서버 `TYPING_AGGREGATE_THRESHOLD`(3, 컴파일 상수)와 같은 값이다.
 *
 * grant 응답의 `aggregateThreshold`는 화면이 읽지 않는다(#5582 R2-M3): 한 번도 타이핑하지 않은 사람은 grant가 없어서, 읽으면
 * 같은 채널을 보는 두 사람이 다른 꼴을 볼 수 있다. 웹은 사전의 one/two/many 세 꼴이 같은 규칙을 진다(`typingLineParts`).
 * 이름은 앞 판의 것(FALLBACK)을 그대로 둔다 — 두 클라와 시험이 이 이름으로 읽는다.
 */
export const TYPING_AGGREGATE_THRESHOLD_FALLBACK = 3;

/**
 * grant가 만료 직전일 때 미리 새로 받는 여유.
 *
 * 재발행 간격(3s)의 두 배보다 커야 한다: 그보다 작으면 만료 직전에 발행한 요청이
 * 서버에 도착하는 사이에 grant가 죽어 403을 받고, 그 403은 지금 치고 있는 사람의
 * 표시가 한 번 끊기는 것으로 보인다.
 *
 * **상한이지 고정값이 아니다.** 아래 [`renewMargin`]이 grant의 실제 수명 절반으로
 * 한 번 더 깎는다 — 이 값을 그냥 빼면 수명이 이보다 짧은 grant를 주는 서버에서
 * 클라가 「아직 못 쓴다」와 「새로 받는다」 사이를 영원히 돌고 **한 번도 발행하지
 * 않는다.** 실측으로 잡았다: `gate-typing`의 GRANT red seam이 TTL을 1초로 줄였을 때
 * 7초를 치는 동안 발행이 0건이었다.
 */
export const TYPING_GRANT_RENEW_MARGIN_MS = 10_000;

// ---------------------------------------------------------------------------
// 송신 — 타이머 없는 케이던스
// ---------------------------------------------------------------------------

/** `POST …/typing/grant`가 돌려준 것. 값은 전부 서버가 정한다. */
export interface TypingGrant {
  token: string;
  /** 구독할 Centrifugo 채널. 메시지 레일과 **다른** 채널이다(가드 1). */
  channel: string;
  expiresAtMs: number;
  signalTtlMs: number;
  republishIntervalMs: number;
  aggregateThreshold: number;
}

export interface TypingSendState {
  /** 손에 든 발행 자격, 또는 null. */
  grant: TypingGrant | null;
  /**
   * 그 자격을 언제 받았나. 수명(만료 - 발급)을 알아야 여유를 그 절반으로 깎을 수
   * 있고, 그 깎기가 짧은 TTL 서버에서 클라가 갇히지 않게 하는 유일한 장치다.
   */
  grantIssuedAtMs: number | null;
  lastPublishAtMs: number | null;
  /** 429를 받았다. 이 시각까지는 아무것도 보내지 않는다(가드 5는 서버의 것이다). */
  backoffUntilMs: number | null;
  /**
   * 서버가 503으로 「이 인스턴스는 휘발 신호를 하지 않는다」고 답했다.
   *
   * 다시 묻지 않는다. dto의 문장이 그 뜻이다: 라우트는 있고 인스턴스에 Centrifugo
   * 발행 자격이 없는 것이므로, 클라가 알 수 있는 것은 「그만 물어라」뿐이다.
   */
  disabled: boolean;
}

export function emptyTypingSendState(): TypingSendState {
  return {
    grant: null,
    grantIssuedAtMs: null,
    lastPublishAtMs: null,
    backoffUntilMs: null,
    disabled: false,
  };
}

/** 지금 무엇을 할 것인가. `wait`가 압도적으로 흔한 답이고, 그것이 정상이다. */
export type TypingSendAction =
  | { kind: "wait" }
  | { kind: "grant" }
  | { kind: "publish"; grant: string };

/**
 * 이 자격에 대해 「미리 갱신」을 시작할 여유.
 *
 * 상한은 [`TYPING_GRANT_RENEW_MARGIN_MS`]이고, 그 아래로는 **수명의 절반**이다.
 * 두 번째 항이 없으면 수명이 여유보다 짧은 grant는 태어나자마자 「갱신해야 함」이
 * 되고, 클라는 발행 한 번 없이 grant만 계속 받는다.
 */
export function renewMargin(
  grant: TypingGrant,
  issuedAtMs: number | null
): number {
  if (issuedAtMs === null) return TYPING_GRANT_RENEW_MARGIN_MS;
  const lifetime = grant.expiresAtMs - issuedAtMs;
  if (lifetime <= 0) return 0;
  return Math.min(TYPING_GRANT_RENEW_MARGIN_MS, Math.floor(lifetime / 2));
}

function grantUsable(state: TypingSendState, nowMs: number): boolean {
  if (state.grant === null) return false;
  return (
    state.grant.expiresAtMs - renewMargin(state.grant, state.grantIssuedAtMs) >
    nowMs
  );
}

/**
 * 사람이 방금 한 글자 쳤다. 무엇을 해야 하나.
 *
 * **여기 타이머가 없는 것이 설계의 요점이다.** 3초 인터벌을 돌리면 흐림·탭 전환·
 * 라우트 이동·언마운트마다 그것을 끄는 코드가 필요하고, 그 중 하나를 잊으면 컴포저를
 * 떠난 사람이 계속 작성 중으로 남는다 — 「입력이 멈추면 송신도 멈춘다」를 코드가
 * 아니라 **구조**로 지킨다. 키를 누르지 않으면 이 함수가 불리지 않고, 불리지 않으면
 * 아무것도 나가지 않는다.
 */
export function nextTypingAction(
  state: TypingSendState,
  nowMs: number
): TypingSendAction {
  if (state.disabled) return { kind: "wait" };
  if (state.backoffUntilMs !== null && nowMs < state.backoffUntilMs) {
    return { kind: "wait" };
  }
  if (!grantUsable(state, nowMs)) return { kind: "grant" };
  const grant = state.grant as TypingGrant;
  if (state.lastPublishAtMs === null) return { kind: "publish", grant: grant.token };
  // 첫 타에 즉시 한 번 나가고 그 뒤로는 서버가 말한 간격이다. 「멈춘 뒤 다시
  // 시작」도 같은 규칙을 탄다: 간격을 넘겼으면 그것은 새 버스트의 첫 타다.
  if (nowMs - state.lastPublishAtMs >= grant.republishIntervalMs) {
    return { kind: "publish", grant: grant.token };
  }
  return { kind: "wait" };
}

export function withTypingGrant(
  state: TypingSendState,
  grant: TypingGrant,
  issuedAtMs: number
): TypingSendState {
  return { ...state, grant, grantIssuedAtMs: issuedAtMs, backoffUntilMs: null };
}

export function withTypingPublished(
  state: TypingSendState,
  atMs: number
): TypingSendState {
  return { ...state, lastPublishAtMs: atMs, backoffUntilMs: null };
}

/**
 * 서버가 거절했다. 상태가 어떻게 되나.
 *
 * 네 갈래를 구분하는 이유는 각각 **다음 행동이 다르기** 때문이다:
 * 403은 자격이 죽은 것이라 다시 받으면 되고, 429는 기다려야 하고, 503은 영구히
 * 그만 묻는 것이고, 502는 브로커가 흔들린 것이라 다음 타가 곧 재시도다.
 */
export function withTypingRefusal(
  state: TypingSendState,
  status: number,
  options: { nowMs: number; retryAfterMs?: number } = { nowMs: 0 }
): TypingSendState {
  if (status === 503) {
    return { ...state, disabled: true, grant: null, grantIssuedAtMs: null };
  }
  if (status === 403) return { ...state, grant: null, grantIssuedAtMs: null };
  if (status === 429) {
    // Retry-After가 없으면 재발행 간격만큼 쉰다. 0으로 두면 다음 타에 또 맞는다.
    const wait =
      options.retryAfterMs ?? state.grant?.republishIntervalMs ?? 3_000;
    return { ...state, backoffUntilMs: options.nowMs + wait };
  }
  // 502(브로커 불가) 및 그 밖의 5xx: 상태를 바꾸지 않는다. 다음 키가 재시도이고,
  // 그것이 서버가 202가 아니라 502를 준 이유다.
  return state;
}

/** grant 응답에서 이 클라가 지켜야 할 값만 뽑는다. */
export function typingGrantFrom(wire: {
  grant: string;
  channel: string;
  expiresAtMs: number;
  signalTtlMs: number;
  republishIntervalMs: number;
  aggregateThreshold: number;
}): TypingGrant {
  return {
    token: wire.grant,
    channel: wire.channel,
    expiresAtMs: wire.expiresAtMs,
    signalTtlMs: wire.signalTtlMs,
    republishIntervalMs: wire.republishIntervalMs,
    aggregateThreshold: wire.aggregateThreshold,
  };
}

// ---------------------------------------------------------------------------
// 수신 — 스스로 잊는 명부
// ---------------------------------------------------------------------------

/**
 * 한 사람이 한 채널에서 `expiresAtMs`까지 작성 중이다.
 *
 * **시각이 두 개인 것이 H-1의 수리다.** 처음에는 `sentAtMs` 하나로 「언제부터 치고
 * 있나」와 「가장 최근 발행이 언제인가」를 겸하려 했는데, 그 둘은 재발행이 일어나는
 * 순간 갈라진다: 재발행마다 `sentAtMs`가 갱신되므로 그 값으로 오름차순 정렬하면
 * **가장 최근에 발행한 사람이 항상 맨 뒤**로 간다.
 *
 * 그 한 문장이 결함의 전부이고, 그래서 결함에는 **조건이 없다.** 처음 이것을 「두
 * 사람이 위상차를 두고 치면 1.5초마다 뒤집힌다」로 적었는데 위상차는 필요 없었다 —
 * 폰 실측(B3M)이 정정했고 코어 시뮬레이션으로 확인했다:
 *
 * ```
 * 1.5초 위상차          -> A>B, B>A, A>B, B>A …
 * 100ms 차              -> A>B, B>A, A>B, B>A …
 * 완전 동시(같은 tick)  -> A>B, B>A, A>B, B>A …
 * ```
 *
 * 세 경우가 같은 이유: 발행은 순차로 처리되므로 **누가 발행하든 그 순간 그 사람이
 * 맨 뒤가 된다.** 두 사람이 치고 있는 한 발행마다 순서가 뒤집히고, 정확한 서술은
 * 「**먼저 시작한 사람이 계속 치면 계속 뒤로 밀린다**」다 — 먼저 시작한 쪽이 앞에
 * 있어야 할 근거가 바로 그 사람이 계속 친다는 사실에 의해 무너진다.
 *
 * 그 줄은 사라질 때가 아니라 **살아 있는 동안** 흔들리고, 12px 회색 한 줄이 3초마다
 * 자기 텍스트를 다시 쓰면 「새 사람이 들어왔나」로 읽혀 눈이 되돌아온다 — 주변시로
 * 흘려보내야 할 신호가 정반대로 작동한다.
 */
export interface TypingSignal {
  channelId: string;
  memberId: string;
  /**
   * 이 사람이 **이번 버스트에서 처음** 치기 시작한 시각. 재발행이 갱신하지 않는다.
   * 이름 순서의 유일한 근거다.
   *
   * 만료로 명부에서 빠진 뒤 다시 치면 새 엔트리이므로 새 시작 시각을 받는다 — 「잠깐
   * 멈췄다 다시 시작」은 실제로 새 버스트이므로 그게 맞다.
   */
  startedAtMs: number;
  /** 가장 최근 발행 시각. 진단용이며 **정렬에 쓰지 않는다**. */
  sentAtMs: number;
  expiresAtMs: number;
}

function sameTypist(a: TypingSignal, b: TypingSignal): boolean {
  return uuidEq(a.channelId, b.channelId) && uuidEq(a.memberId, b.memberId);
}

/**
 * 새 신호를 명부에 넣는다. 같은 (채널, 사람)은 **하나뿐**이고, 만료가 더 늦은 쪽이
 * 이긴다.
 *
 * 늦은 쪽이 이기는 것이 load-bearing이다: 재발행이 순서를 바꿔 도착하면(휘발
 * 네임스페이스는 순서를 보장하지 않는다 — seq가 없다) 늦게 도착한 **오래된** 신호가
 * 살아 있는 표시를 과거로 되돌린다.
 */
export function mergeTypingSignal(
  list: TypingSignal[],
  signal: TypingSignal
): TypingSignal[] {
  const index = list.findIndex((entry) => sameTypist(entry, signal));
  if (index < 0) return [...list, signal];
  const existing = list[index];
  if (existing.expiresAtMs >= signal.expiresAtMs) return list;
  const next = [...list];
  // **시작 시각은 살아남는다** (H-1). 엔트리를 통째로 갈아 끼우면 재발행이 시작
  // 시각을 덮어쓰고, 그 값으로 정렬하는 이름 순서가 1.5초마다 뒤집힌다. 갱신되는
  // 것은 만료와 최근 발행 시각뿐이다.
  next[index] = { ...signal, startedAtMs: existing.startedAtMs };
  return next;
}

/**
 * 만료된 것을 버린다 (가드 4). 참조가 바뀌지 않으면 같은 배열을 돌려준다 — 이
 * 함수는 1Hz로 돌므로, 버릴 것이 없을 때 새 배열을 만들면 그것만으로 화면이 초당
 * 한 번 다시 그려진다.
 */
export function pruneTypingSignals(
  list: TypingSignal[],
  nowMs: number
): TypingSignal[] {
  const live = list.filter((signal) => signal.expiresAtMs > nowMs);
  return live.length === list.length ? list : live;
}

/**
 * 그 사람의 새 글이 그 방에 서면 「작성 중」을 바로 걷는다.
 * 해당 신호가 없으면 같은 배열을 돌려주어 불필요한 재렌더를 막는다.
 */
export function clearTypingSignal(
  list: TypingSignal[],
  channelId: string,
  memberId: string
): TypingSignal[] {
  const kept = list.filter(
    (signal) =>
      !(uuidEq(signal.channelId, channelId) && uuidEq(signal.memberId, memberId))
  );
  return kept.length === list.length ? list : kept;
}

export interface LiveTypistOptions {
  channelId: string;
  nowMs: number;
  /** 나. 자기 자신은 절대 그리지 않는다. */
  myMemberId?: string;
  /**
   * 이 멤버를 「작성 중」으로 그려도 되나. 웹/폰이 명부(roster)로 답한다.
   *
   * **에이전트를 여기서 떨군다.** 서버가 발행을 403으로 막지만(`require_human`),
   * 그것은 서버의 방어이고 이것은 화면의 방어다: 어떤 경로로든 에이전트 id를 실은
   * 신호가 도착하면 그것을 그리는 순간 「사람은 작성 중, 에이전트는 작업 중」이
   * 화면에서 깨진다. 판정을 못 하는 멤버(명부에 아직 없는 id)도 그리지 않는다 —
   * 이름 없는 「누군가 작성 중」은 나르는 정보가 0이다.
   */
  isEligible: (memberId: string) => boolean;
}

/** 지금 이 채널에서 작성 중인 사람들의 id, 도착한 순서대로. */
export function liveTypists(
  list: TypingSignal[],
  options: LiveTypistOptions
): string[] {
  return list
    .filter(
      (signal) =>
        uuidEq(signal.channelId, options.channelId) &&
        signal.expiresAtMs > options.nowMs &&
        !uuidEq(signal.memberId, options.myMemberId) &&
        options.isEligible(signal.memberId)
    )
    // 시작 시각으로 정렬한다 — 재발행이 갱신하지 않는 유일한 시각이다(H-1).
    //
    // 동시에 시작한 두 사람은 **member id로** 가른다. 이 tie-break는 수용 기준 밖의
    // 추가분이고, 근거는 이 모듈이 존재하는 이유와 같다: V8의 안정 정렬은 tie에서
    // **삽입 순서**를 지키는데 삽입 순서는 프레임 도착 순서이고, 그것은 웹과 폰이
    // 다를 수 있다. 같은 상태를 두 기기가 다르게 읽는 것은 접기 임계를 기기별로
    // 정하는 것과 같은 종류의 결함이다. id 순서도 사람에게는 임의지만 **일관되게**
    // 임의다.
    //
    // (같은 `startedAtMs`가 실제로 나오려면 두 사람의 첫 프레임이 같은 서버 ms를
    // 달고 와야 한다 — 드물지만 불가능하지 않다.)
    .sort(
      (a, b) =>
        a.startedAtMs - b.startedAtMs || (a.memberId < b.memberId ? -1 : 1)
    )
    .map((signal) => signal.memberId);
}

// ---------------------------------------------------------------------------
// 문구와 조각 — 사전 문장을 이름(조사째) | 서술어로 나눈다 (#5567, #6149)
//
// 웹(`TypingLine`)과 폰(`TypingBar`)이 같은 나누기 규칙과 같은 조각 꼴을 쓴다.
// 문구는 전부 사전(`timeline.typing.*` · `chat.typing.*`)에 있고, 이 파일에는
// 사용자 문구 리터럴을 두지 않는다(direct-copy 장부 0).
// ---------------------------------------------------------------------------

/** 「작성 중」 한 줄의 사전 키 셋(1명 · 2명 · 3명 이상). */
export interface TypingLineKeys {
  one: "timeline.typing.one" | "chat.typing.one";
  two: "timeline.typing.two" | "chat.typing.two";
  many: "timeline.typing.many" | "chat.typing.many";
}

/** 웹 줄의 사전 키 셋(「○○ 님이 작성 중…」). */
export const WEB_TYPING_KEYS: TypingLineKeys = {
  one: "timeline.typing.one",
  two: "timeline.typing.two",
  many: "timeline.typing.many",
};

/** 폰 줄의 사전 키 셋(「○○ 작성 중」 · 「○○, △△ 작성 중」 · 「○○ 외 N명 작성 중」). */
export const PHONE_TYPING_KEYS: TypingLineKeys = {
  one: "chat.typing.one",
  two: "chat.typing.two",
  many: "chat.typing.many",
};

/**
 * 번역문에서 이름 자리를 찾는 표지(U+2063 INVISIBLE SEPARATOR, U+2064 INVISIBLE PLUS).
 * 사람이 이름에 넣을 수 없는 글자다. 이스케이프로 적는다(#5582 R2-L1): 날 글자는
 * 편집기·diff에서 빈 문자열로 보여, 누가 지우면 `indexOf`가 0을 돌려 조각이 조용히 틀어진다.
 */
const FIRST_MARK = "\u2063";
const SECOND_MARK = "\u2064";

/** 이름에 붙어 함께 잘리는 글: 빈칸 없이 이어진 글자와, 한 칸 띄어 쓰는 존칭 「님」(과 그 조사). 이름만 잘리고 「님이」가 남으면 가리키는 이름이 없다. */
const ATTACHED = /^(?: 님)?\S*/u;

/** 줄어드는 쪽의 한 조각. 이름이면 굵게(사람 잉크로) 선다. */
export interface TypingLeadPiece {
  text: string;
  name: boolean;
}

export interface TypingLineParts {
  /** 줄어드는 쪽: 이름(들)과 그 사이 글, 마지막 이름에 붙은 글(「님이」)까지. 함께 잘린다. */
  lead: TypingLeadPiece[];
  /** 이름 없이 서는 서술어(3명 이상은 「 외 N명 작성 중」 등). 잘리지 않는다. */
  tail: string;
  /** 보조기술이 읽는 온전한 문장. 말줄임표가 없다. */
  label: string;
}

/**
 * 지금 치는 사람들의 표시 이름으로 줄의 조각을 만든다. 아무도 없으면 `null`.
 *
 * 한 사람은 그 이름, 둘은 두 이름 다, 셋부터는 첫 이름 + 「외 N명」의 고정 규칙이다(#5582 R2-M3).
 * 번역문에서 마지막 이름 뒤에 빈칸 없이 붙은 글(조사·구두점)까지를 앞부분(`lead`)으로 두어
 * 넘칠 때 고아 조사가 남지 않게 하고(W-3), 서술어(`tail`)는 잘리지 않는다(M-3).
 */
export function typingLineParts(
  format: MessageService["formatMessage"],
  names: readonly string[],
  keys: TypingLineKeys = WEB_TYPING_KEYS
): TypingLineParts | null {
  const [first, second] = names;
  if (first === undefined) return null;
  const sentence = (a: string, b: string) =>
    names.length === 1
      ? format(keys.one, { name: a })
      : names.length === 2
        ? format(keys.two, { name: a, second: b })
        : format(keys.many, { name: a, count: names.length - 1 });
  const label = sentence(first, second ?? "").replace(/…$/u, "");
  const marked = sentence(FIRST_MARK, SECOND_MARK);
  const slots = [
    { at: marked.indexOf(FIRST_MARK), name: first },
    { at: marked.indexOf(SECOND_MARK), name: second ?? "" },
  ]
    .filter((slot) => slot.at >= 0)
    .sort((a, b) => a.at - b.at);
  const last = slots[slots.length - 1];
  if (last === undefined) {
    return {
      lead: [{ text: sentence(first, second ?? ""), name: false }],
      tail: "",
      label,
    };
  }
  // 마지막 이름에 붙은 글(「님이」)까지가 앞부분이다. 붙은 글이 없으면 그 뒤 빈칸부터 꼬리다.
  const afterLast = last.at + 1;
  const end =
    afterLast + (ATTACHED.exec(marked.slice(afterLast))?.[0].length ?? 0);
  const lead: TypingLeadPiece[] = [];
  let cursor = 0;
  for (const slot of slots) {
    if (slot.at > cursor) {
      lead.push({ text: marked.slice(cursor, slot.at), name: false });
    }
    lead.push({ text: slot.name, name: true });
    cursor = slot.at + 1;
  }
  if (end > cursor) {
    lead.push({ text: marked.slice(cursor, end), name: false });
  }
  return { lead, tail: marked.slice(end), label };
}

/** 줄어드는 쪽의 칸 하나(#5582 R2-M1). 이름 칸은 넘치면 **자기 안에서** 말줄임되고, 이름 아닌 칸(사이 글)은 줄지 않는다. */
export interface TypingLeadCell {
  pieces: TypingLeadPiece[];
  name: boolean;
}

/**
 * 조각을 이름마다 한 칸으로 묶는다. 이름 칸 = 이름 + 거기 붙은 글자(`ATTACHED`, 「,」·「님,」·「님이」)다.
 *
 * 붙은 글자가 이름과 같은 칸인 이유는 W-3이다: 조사·쉼표는 이름에 붙는 조각이라, 이름만 잘리고
 * 뒤에 남으면 고아 조사·쉼표가 선다. 같은 칸이면 이름과 함께 잘린다. 이어 붙이면 `lead`와 한 글자도 다르지 않다.
 */
export function typingLeadCells(
  lead: readonly TypingLeadPiece[]
): TypingLeadCell[] {
  const cells: TypingLeadCell[] = [];
  for (const piece of lead) {
    if (piece.name) {
      cells.push({ pieces: [piece], name: true });
      continue;
    }
    let rest = piece.text;
    const previous = cells[cells.length - 1];
    if (previous?.name === true) {
      const attached = ATTACHED.exec(rest)?.[0] ?? "";
      if (attached !== "") {
        previous.pieces.push({ text: attached, name: false });
      }
      rest = rest.slice(attached.length);
    }
    if (rest === "") continue;
    if (previous !== undefined && !previous.name) {
      previous.pieces.push({ text: rest, name: false });
    } else {
      cells.push({ pieces: [{ text: rest, name: false }], name: false });
    }
  }
  return cells;
}

import { initialExpressionSuggestPace } from "./suggestInitial";
import type { ExpressionSuggestCandidate } from "./suggest";
import {
  expressionSuggestLine,
  keyJamo,
  readExpressionSuggestText,
  type ExpressionSuggestIndex,
  type ExpressionSuggestReading,
  type ExpressionSuggestUse,
  type ExpressionSuggestWord,
} from "./suggestMeaning";

export { initialExpressionSuggestPace };

// =============================================================================
// 뜨고 지기 (#8101, ADR-0218 §21): `(상태, 사건) → (상태, 다음에 깨울 때)` 인 순수 함수 하나다. 보일 줄은 `state.shown?.items` 다.
//
// 화면이 할 일은 셋이다: 글이 바뀔 때마다 `text` 를 넣고, `wakeAt` 이 있으면 그때 `tick` 을 한 번 넣고(새 답이 오면 앞의 예약은 버린다),
// 손·포인터·초점이 줄에 드나들 때 `freeze` 를 넣는다. 가만히 있던 포인터 밑에 줄이 뜬 것은 화면이 세지 않는다.
// 보관함이 바뀌면 색인을 새로 만들어 `tick` 을 넣는다: 숨기거나 지운 그림은 그 자리에서 빠진다. 대화를 옮기면 그 대화의 상태를 넣는다.
//
//   언제 뜸   확실한 말은 낱말이 끝나면(띄어쓰기·부호·ㅋㅋ·「-습니다」) 곧바로, 아니면 그 사람 타자 간격에 맞춰 쉴 때. 이름말로도 쓰는 말은 더 길게 쉴 때만
//   유지      다음 글자를 쳐도 그대로다. 같은 뜻이면 그림 배열도 같은 것을 돌려준다(다시 그리지 않는다)
//   바뀜      다른 뜻을 치면 같은 자리에서 그림만 바뀐다. 새 뜻이 앞, 앞에 친 뜻이 뒤
//   사라짐    그 말 뒤로 더 치면 걷힌다. 낱말이 딴말이 되면(좋아요 → 좋아요를) 곧, 글을 비우면 바로
//   얼림      줄에 손이 있으면 바뀌지도 사라지지도 않는다
//   닫기·고르기는 그 낱말까지, 끄기(✕)는 이 상태가 사는 동안 그 **뜻**(비슷한 말 묶음)이다
//
// 조합 신호를 보지 않아 웹과 폰이 같이 쓴다. 시계는 사건의 `now` 로만 들어온다. 네트워크·저장소를 만지지 않는다.
// =============================================================================

/** 손이 쉬기를 기다리는 시간: 그 사람 타자 간격의 `times` 배, `min`~`max` 밀리초 안. */
export interface ExpressionSuggestRest {
  times: number;
  min: number;
  max: number;
}
export interface ExpressionSuggestTiming {
  sure: ExpressionSuggestRest;
  soft: ExpressionSuggestRest;
  /** 한번 뜨면 적어도 이만큼은 선다. */
  stay: number;
  /** 다른 뜻으로 바꾸기 전에 적어도 이만큼은 그대로 둔다. */
  swap: number;
  /** 낱말이 딴말이 되면 뜬 때부터 이만큼은 서 있다가 걷는다. */
  revoke: number;
  /** 그 낱말보다 앞으로 지워 가면 이만큼 뒤에 걷는다. */
  back: number;
  /** 그 낱말 뒤로 낱자를 이만큼 더 치면 걷는다(다음 말도 맞을 듯하면 두 배까지). */
  past: number;
}
export const EXPRESSION_SUGGEST_TIMING: ExpressionSuggestTiming = {
  sure: { times: 1.5, min: 150, max: 560 },
  soft: { times: 2.6, min: 420, max: 1000 },
  stay: 1200,
  swap: 450,
  revoke: 350,
  back: 150,
  past: 10,
};
/** 이 대화에서 이만큼 내리 안 고른 뜻은 확실한 말이어도 쉴 때만 띄운다. */
const IGNORED_LIMIT = 4;
/** 타자 간격으로 치지 않는 긴 멈춤(밀리초). */
const LONG_PAUSE = 1200;

type Spot = { meaning: string; at: number };
interface Candidate extends Spot {
  keyword: string;
  sure: boolean;
  /** 낱말이 끝났다: 쉬기를 기다리지 않는다. */
  done: boolean;
}
export interface ExpressionSuggestShown<T> extends Spot {
  keyword: string;
  sure: boolean;
  items: readonly T[];
  /** 다음 낱말로 넘길 때 뒤의 이웃 그림은 제외한다. */
  directCount: number;
  /** 이 그림들이 뜬 때. */
  since: number;
  /** 그 낱말 뒤로 더 친 낱자 수. */
  past: number;
  /** 걷기로 한 때. 없으면 `null`. */
  hideAt: number | null;
}
/** 입력창 하나·대화 하나의 상태. 화면은 `shown` 만 읽는다. */
export interface ExpressionSuggestPace<T> {
  shown: ExpressionSuggestShown<T> | null;
  text: string;
  caret: number | null;
  /** 최근 타자 간격의 가중 평균(밀리초). */
  pace: number;
  last: number;
  candidate: Candidate | null;
  /** 닫았거나 고른 낱말: 다른 낱말을 칠 때까지 다시 안 띄운다. */
  held: Spot | null;
  /** 끈 뜻들(끈 차례). */
  off: readonly string[];
  /** 뜻마다 내리 안 고른 수. */
  ignored: Readonly<Record<string, number>>;
  frozen: boolean;
}

export type ExpressionSuggestEvent =
  | { type: "text"; text: string; caret?: number | null; now: number }
  | { type: "tick"; now: number }
  | { type: "freeze"; on: boolean; now: number }
  /** close = 이번만 닫기 · pick = 그림을 골랐다 · mute = 이 대화에서 이 뜻 끄기 · unmute = 방금 끈 것 되돌리기 */
  | { type: "close" | "pick" | "mute" | "unmute"; now: number };

export interface ExpressionSuggestStep<T> {
  state: ExpressionSuggestPace<T>;
  /** 이때 `tick` 을 한 번 넣는다. 없으면 `null`. */
  wakeAt: number | null;
}

/** 띄어쓰기 없이도 끝난 것으로 보는 꼴: 부호·자모 이어 치기·뒤에 더 붙는 일이 드문 긴 끝말. 「요」 하나는 뺐다(좋아요 → 좋아요를). */
const CLOSED = /[!?~.,…ㅋㅎㅠㅜ;]$|(?:습니다|합니다|입니다|됩니다|드립니다|니당|하세요|네요|했어요|셨어요|드려요)$/u;

const isSame = (a: Spot | null, b: Spot): boolean => a !== null && a.meaning === b.meaning && a.at === b.at;
const restFor = (rest: ExpressionSuggestRest, pace: number): number => Math.round(Math.min(rest.max, Math.max(rest.min, rest.times * pace)));
const typedLength = (text: string): number => keyJamo(text.normalize("NFC")).length;
/** 두 글의 낱자 수 차이. 앞의 같은 부분은 세지 않는다: 긴 글에서도 한 타의 값이 늘지 않는다. */
function typedBetween(a: string, b: string): number {
  let same = 0;
  while (same < a.length && a[same] === b[same]) same += 1;
  return Math.abs(typedLength(a.slice(same)) - typedLength(b.slice(same)));
}

/** 뒤로 더 친 만큼 센다. 넘치면 걷을 때를 정한다. */
function passBy<T>(shown: ExpressionSuggestShown<T>, typed: number, at: number, now: number, timing: ExpressionSuggestTiming): ExpressionSuggestShown<T> {
  const past = shown.past + (at > shown.at ? typed : 0);
  return { ...shown, past, hideAt: shown.hideAt ?? (past >= timing.past ? Math.max(now, shown.since + timing.stay) : null) };
}

/** 아는 낱말을 읽었다: 같은 뜻이면 이어 가고, 다른 뜻이면 다음 후보로 둔다. */
function onWord<T>(state: ExpressionSuggestPace<T>, word: ExpressionSuggestWord, read: ExpressionSuggestReading, typed: number, now: number, timing: ExpressionSuggestTiming): ExpressionSuggestPace<T> {
  const { shown } = state;
  const next: Candidate = {
    meaning: word.meaning,
    at: read.at,
    keyword: word.keyword,
    sure: word.sure && (state.ignored[word.meaning] ?? 0) < IGNORED_LIMIT,
    done: !word.composing && (read.blank || CLOSED.test(read.raw)),
  };
  if (state.off.includes(next.meaning) || isSame(state.held, next)) return { ...state, candidate: null };
  if (shown !== null && shown.meaning === next.meaning) {
    const kept = { ...shown, at: next.at, keyword: next.keyword, sure: shown.sure || next.sure, past: read.blank ? shown.past : 0, hideAt: null };
    return { ...state, held: null, candidate: null, shown: kept };
  }
  return { ...state, held: null, candidate: next, shown: shown && passBy(shown, typed, read.at, now, timing) };
}

/** 모르는 낱말이거나(`pending` 아님) 아직 모르는 낱말이다. */
function onOther<T>(state: ExpressionSuggestPace<T>, read: ExpressionSuggestReading, typed: number, now: number, timing: ExpressionSuggestTiming): ExpressionSuggestPace<T> {
  const pending = read.word === "pending";
  const onIt = (spot: Spot): boolean => spot.at === read.at && !read.blank;

  let { candidate, shown } = state;
  if (candidate !== null) {
    if (onIt(candidate)) candidate = pending ? { ...candidate, done: false } : null;
    else if (candidate.sure) candidate = { ...candidate, done: true };
    else candidate = null;
  }
  if (shown !== null) {
    const revoked = shown.hideAt ?? Math.max(now, shown.since + timing.revoke);
    if (onIt(shown)) shown = { ...shown, hideAt: pending ? null : revoked };
    // 다음 말도 맞을 듯하면 걷지 않고 이어 간다(넵 알겠습…).
    else if (pending && shown.sure && shown.hideAt === null && shown.past < timing.past * 2 && typedLength(read.raw) >= 4) shown = { ...shown, past: shown.past + typed };
    else if (!read.blank && !shown.sure && read.at > shown.at) shown = { ...shown, hideAt: revoked };
    else if (read.at < shown.at) shown = { ...shown, hideAt: shown.hideAt ?? now + timing.back };
    else shown = passBy(shown, typed, read.at, now, timing);
  }
  return { ...state, candidate, shown };
}

function onText<T extends ExpressionSuggestCandidate>(
  prev: ExpressionSuggestPace<T>,
  event: { text: string; caret?: number | null; now: number },
  index: ExpressionSuggestIndex<T>,
  timing: ExpressionSuggestTiming,
): ExpressionSuggestPace<T> {
  const { text, now } = event;
  const caret = event.caret ?? null;
  if (text === prev.text) return { ...prev, caret };
  if (text.trim() === "") {
    // 보냈거나 다 지웠다. 끈 뜻·안 고른 수·타자 간격은 이 대화의 것이라 남는다.
    const left = prev.shown?.meaning;
    const ignored = left === undefined ? prev.ignored : { ...prev.ignored, [left]: (prev.ignored[left] ?? 0) + 1 };
    return { ...initialExpressionSuggestPace<T>(), pace: prev.pace, off: prev.off, ignored, last: now };
  }
  const typed = Math.max(1, typedBetween(prev.text, text));
  const gap = now - prev.last;
  const pace = prev.text !== "" && gap > 0 && gap < LONG_PAUSE ? prev.pace * 0.8 + gap * 0.2 : prev.pace;
  const state = { ...prev, text, caret, pace, last: now };
  const read = readExpressionSuggestText(text, caret, index);
  const word = read.word;
  // 이름말 뒤의 공백은 다음 말을 쓰려는 신호다. 이미 뜬 줄과 정확히 같은 꼬리표는 유지한다.
  if (word && word !== "pending" && (word.sure || !read.blank || index.isTag(word.keyword))) {
    return onWord(state, word, read, typed, now, timing);
  }
  return onOther(state, read, typed, now, timing);
}

/** 끈 것을 되돌린다. 글이 아직 그 낱말에 있으면 줄도 다시 선다. */
function onUnmute<T extends ExpressionSuggestCandidate>(prev: ExpressionSuggestPace<T>, index: ExpressionSuggestIndex<T>): ExpressionSuggestPace<T> {
  const back = prev.off[prev.off.length - 1];
  const state = { ...prev, off: prev.off.slice(0, -1) };
  const { word, at } = readExpressionSuggestText(prev.text, prev.caret, index, true);
  if (word === null || word === "pending" || word.meaning !== back) return state;
  return { ...state, candidate: { meaning: back, at, keyword: word.keyword, sure: true, done: true } };
}

/** 색인에 없는(숨기거나 지운) 그림을 뺀다. 그대로면 같은 값을 돌려준다. */
function dropGone<T extends ExpressionSuggestCandidate>(state: ExpressionSuggestPace<T>, index: ExpressionSuggestIndex<T>): ExpressionSuggestPace<T> {
  const { shown } = state;
  if (shown === null || shown.items.every((item) => index.items.has(item.id))) return state;
  const directCount = shown.items.slice(0, shown.directCount).filter((item) => index.items.has(item.id)).length;
  const items = shown.items.filter((item) => index.items.has(item.id));
  return items.length > 0 ? { ...state, shown: { ...shown, items, directCount } } : { ...state, shown: null, frozen: false };
}

/** 때가 된 일을 하고, 다음에 깨울 때를 정한다. */
function settle<T extends ExpressionSuggestCandidate>(
  prev: ExpressionSuggestPace<T>,
  now: number,
  index: ExpressionSuggestIndex<T>,
  use: ExpressionSuggestUse,
  timing: ExpressionSuggestTiming,
): ExpressionSuggestStep<T> {
  const state = { ...dropGone(prev, index) };
  if (state.frozen) return { state, wakeAt: null };
  const wakes: number[] = [];
  // 한 음절은 다음 글자를 조합하는 도중일 수도 있다(와 → 완 → 완료).
  const short = state.text.length === 1 && /^[가-힣]$/u.test(state.text);
  const softAt = state.last + (short ? timing.soft.max : restFor(timing.soft, state.pace));

  // 손이 쉬면 한 번 더 읽는다: 잘못 친 긴 낱말은 이때만 고쳐 읽는다.
  const onWordEnd = /\S$/u.test(state.text.slice(0, state.caret ?? state.text.length));
  if (state.candidate === null && state.shown === null && onWordEnd) {
    if (now < softAt) wakes.push(softAt);
    else {
      const { word, at } = readExpressionSuggestText(state.text, state.caret, index, true);
      if (word !== null && word !== "pending" && !state.off.includes(word.meaning) && !isSame(state.held, { meaning: word.meaning, at })) {
        state.candidate = { meaning: word.meaning, at, keyword: word.keyword, sure: word.sure, done: false };
      }
    }
  }
  const { candidate, shown } = state;
  if (candidate !== null) {
    const rested = !candidate.sure ? softAt : candidate.done ? now : state.last + restFor(timing.sure, state.pace);
    const due = Math.max(rested, shown === null ? 0 : shown.since + timing.swap);
    if (now < due) wakes.push(due);
    else {
      const kept = shown !== null && shown.at < candidate.at && shown.hideAt === null ? shown.items.slice(0, shown.directCount) : [];
      const { items, directCount } = expressionSuggestLine(index, candidate, use, { previous: kept, muted: state.off });
      if (items.length > 0) {
        const { meaning, at, keyword, sure } = candidate;
        state.shown = { meaning, at, keyword, sure, items, directCount, since: now, past: 0, hideAt: null };
      }
      state.candidate = null;
    }
  }
  if (state.shown !== null && state.shown.hideAt !== null) {
    if (now >= state.shown.hideAt) state.shown = null;
    else wakes.push(state.shown.hideAt);
  }
  return { state, wakeAt: wakes.length > 0 ? Math.min(...wakes) : null };
}

/** 사건 하나를 넣는다. 받은 값을 바꾸지 않는다. */
export function stepExpressionSuggest<T extends ExpressionSuggestCandidate>(
  prev: ExpressionSuggestPace<T>,
  event: ExpressionSuggestEvent,
  index: ExpressionSuggestIndex<T>,
  use: ExpressionSuggestUse = {},
  timing: ExpressionSuggestTiming = EXPRESSION_SUGGEST_TIMING,
): ExpressionSuggestStep<T> {
  const { shown } = prev;
  // 줄이 없어지면 얼림도 끝난다: 사라진 줄에서는 손이 나갔다는 사건이 오지 않는다.
  const gone = { ...prev, shown: null, candidate: null, frozen: false };
  switch (event.type) {
    case "text":
      return settle(onText(prev, event, index, timing), event.now, index, use, timing);
    case "tick":
      return settle(prev, event.now, index, use, timing);
    case "freeze":
      return settle({ ...prev, frozen: event.on && shown !== null }, event.now, index, use, timing);
    case "close":
      return { state: shown === null ? gone : { ...gone, held: { meaning: shown.meaning, at: shown.at } }, wakeAt: null };
    case "pick":
      return { state: shown === null ? gone : { ...gone, held: { meaning: shown.meaning, at: shown.at }, ignored: { ...prev.ignored, [shown.meaning]: 0 } }, wakeAt: null };
    case "mute":
      return { state: shown === null ? gone : { ...gone, off: [...prev.off, shown.meaning] }, wakeAt: null };
    case "unmute":
      return settle(onUnmute(prev, index), event.now, index, use, timing);
  }
}

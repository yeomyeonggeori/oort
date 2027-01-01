import { initialExpressionSuggestPace } from "./suggestInitial";
import { EXPRESSION_SUGGEST_LIMIT, isKeywordOnlyInput, type ExpressionSuggestCandidate } from "./suggest";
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
//   닫기는 그 낱말까지, 끄기(✕)는 이 상태가 사는 동안 그 **뜻**(비슷한 말 묶음)이다
//   고르기(#8110)  줄은 남는다. 고른 그림이 있는 동안에는 글을 비워도, 더 쳐도 걷히지 않고, 다른 뜻을 치면 그림만 바뀐다. 다른 칸을 고르면 그것으로 바뀌고
//             고른 칸을 한 번 더 고르면 보낸다(`effect.send`). 글이 그 말뿐이면 글을 지우고(`effect.text`), 그림을 빼면(`drop`) 지운 글이 돌아온다
//   여섯째부터  `shown.more` 에 있고 `turn` 이 다섯 칸씩 넘긴다. 줄에 지금 선 것은 `shown.view` 다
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
/** 맞은 말이 글에서 차지하는 낱말들과 그 글자. */
interface Matched {
  span: readonly [number, number];
  words: string;
}
interface Candidate extends Spot, Matched {
  keyword: string;
  sure: boolean;
  /** 낱말이 끝났다: 쉬기를 기다리지 않는다. */
  done: boolean;
}
export interface ExpressionSuggestShown<T> extends Spot, Matched {
  keyword: string;
  sure: boolean;
  /** 처음 다섯. */
  items: readonly T[];
  /** 여섯째부터. */
  more: readonly T[];
  /** 몇 번째 묶음인가(0부터)와, 지금 줄에 선 그 묶음의 그림들. 첫 묶음이면 `items` 그대로다. */
  turn: number;
  view: readonly T[];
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
  /** 보내려고 고른 그림의 id. 이모티콘 창에서 고른 것도 여기 있다(그때는 줄이 없을 수 있다). */
  chosen: string | null;
  /** 그 그림으로 바꾸며 지운 글. 빼면 돌려준다. 보냈거나 새 글을 치면 잊는다. */
  taken: string | null;
  /** 고른 채로 끈 줄. 되돌리면 그대로 다시 선다(글이 비어 있어 다시 읽을 수 없다). */
  parked: ExpressionSuggestShown<T> | null;
}

export type ExpressionSuggestEvent =
  | { type: "text"; text: string; caret?: number | null; now: number }
  | { type: "tick"; now: number }
  | { type: "freeze"; on: boolean; now: number }
  /** 코드가 바꾼 글(초안·멘션·이모지)이거나, 지금은 줄을 세우지 않는 때의 글: 자리만 맞추고 띄우지 않는다. `rest` 면 고른 그림이 있어도 줄을 걷는다. */
  | { type: "place"; text: string; caret?: number | null; rest?: boolean; now: number }
  /** 줄이나 비슷한 것에서 그림을 눌렀다. `text` 는 누른 순간 입력칸의 글이다. */
  | { type: "pick"; id: string; text: string; now: number }
  /** 줄 밖에서 고른 그림이 바뀌었다: 이모티콘 창에서 골랐거나(id), 보냈거나 대화를 옮겼다(`null`). */
  | { type: "chosen"; id: string | null; now: number }
  /** drop = 고른 그림 빼기 · turn = 다음 묶음 · close = 이번만 닫기 · mute = 이 대화에서 이 뜻 끄기 · unmute = 방금 끈 것 되돌리기 */
  | { type: "drop" | "turn" | "close" | "mute" | "unmute"; now: number };

/** 화면이 입력칸에 할 일. */
export interface ExpressionSuggestEffect {
  /** 입력칸의 글을 이것으로 바꾼다(지우기는 빈 글). */
  text?: string;
  /** 지금 보낸다: 고른 그림을 한 번 더 골랐다. */
  send?: true;
}
export interface ExpressionSuggestStep<T> {
  state: ExpressionSuggestPace<T>;
  /** 이때 `tick` 을 한 번 넣는다. 없으면 `null`. */
  wakeAt: number | null;
  effect?: ExpressionSuggestEffect;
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

/** 글의 낱말들과 그 자리(UTF-16). 읽기는 NFC 로 바꾼 글을 보므로 자리는 늘 입력칸의 글에서 센다. */
const wordsOf = (text: string): Array<{ start: number; end: number; word: string }> =>
  [...text.matchAll(/\S+/gu)].map((match) => ({ start: match.index, end: match.index + match[0].length, word: match[0].normalize("NFC") }));
function wordsIn(text: string, [from, to]: Matched["span"]): { start: number; end: number; words: string } | null {
  const words = wordsOf(text).slice(from, to + 1);
  if (words.length !== to - from + 1) return null;
  return { start: words[0].start, end: words[words.length - 1].end, words: words.map((one) => one.word).join(" ") };
}
const matchedOf = (text: string, span: Matched["span"]): Matched => ({ span, words: wordsIn(text, span)?.words ?? "" });

/** 줄을 띄운 말이 글에서 차지하는 자리 `[시작, 끝)`. 줄이 없거나, 그 말이 이미 딴말이 됐거나, 그림을 고른 뒤면 없다. */
export function expressionSuggestMark<T>({ shown, chosen, text }: Pick<ExpressionSuggestPace<T>, "shown" | "chosen" | "text">): readonly [number, number] | null {
  if (shown === null || chosen !== null) return null;
  const at = wordsIn(text, shown.span);
  return at !== null && at.words === shown.words ? [at.start, at.end] : null;
}

/** 글이 줄을 띄운 말뿐인가: 그러면 고를 때 글이 그림으로 바뀐다. 꼬리표와 똑같은 글은 줄과 상관없이 그렇다. */
function onlyMatched<T extends ExpressionSuggestCandidate>(text: string, shown: ExpressionSuggestShown<T> | null, item: T | undefined): boolean {
  if (text.trim() === "") return false;
  if (item !== undefined && isKeywordOnlyInput(text, item)) return true;
  const mark = expressionSuggestMark({ shown, chosen: null, text });
  return mark !== null && text.slice(0, mark[0]).trim() === "" && text.slice(mark[1]).trim() === "";
}

/** `turn` 번째 묶음. */
function viewOf<T>(items: readonly T[], more: readonly T[], turn: number): readonly T[] {
  return turn === 0 ? items : more.slice((turn - 1) * EXPRESSION_SUGGEST_LIMIT, turn * EXPRESSION_SUGGEST_LIMIT);
}

/** 이 그림이 든 묶음으로 넘긴다: 비슷한 것에서 골라도 그 칸이 줄에 서서 한 번 더 눌러 보낼 수 있다. */
function turnTo<T extends { id: string }>(shown: ExpressionSuggestShown<T>, id: string): ExpressionSuggestShown<T> {
  const at = shown.more.findIndex((item) => item.id === id);
  if (at < 0 || shown.view.some((item) => item.id === id)) return shown;
  const turn = 1 + Math.floor(at / EXPRESSION_SUGGEST_LIMIT);
  return { ...shown, turn, view: viewOf(shown.items, shown.more, turn) };
}

/** 뒤로 더 친 만큼 센다. 넘치면 걷을 때를 정한다. */
function passBy<T>(shown: ExpressionSuggestShown<T>, typed: number, at: number, now: number, timing: ExpressionSuggestTiming): ExpressionSuggestShown<T> {
  const past = shown.past + (at > shown.at ? typed : 0);
  return { ...shown, past, hideAt: shown.hideAt ?? (past >= timing.past ? Math.max(now, shown.since + timing.stay) : null) };
}

/** 아는 낱말을 읽었다: 같은 뜻이면 이어 가고, 다른 뜻이면 다음 후보로 둔다. */
function onWord<T>(state: ExpressionSuggestPace<T>, word: ExpressionSuggestWord, read: ExpressionSuggestReading, typed: number, now: number, timing: ExpressionSuggestTiming): ExpressionSuggestPace<T> {
  const { shown } = state;
  const matched = matchedOf(state.text, read.span);
  const next: Candidate = {
    ...matched,
    meaning: word.meaning,
    at: read.at,
    keyword: word.keyword,
    sure: word.sure && (state.ignored[word.meaning] ?? 0) < IGNORED_LIMIT,
    done: !word.composing && (read.blank || CLOSED.test(read.raw)),
  };
  if (state.off.includes(next.meaning) || isSame(state.held, next)) return { ...state, candidate: null };
  if (shown !== null && shown.meaning === next.meaning) {
    const kept = { ...shown, ...matched, at: next.at, keyword: next.keyword, sure: shown.sure || next.sure, past: read.blank ? shown.past : 0, hideAt: null };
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
  // 고른 그림이 있으면 글을 비워도 줄이 남는다: 다른 칸으로 바꾸거나 한 번 더 눌러 보낼 수 있다.
  if (text.trim() === "" && prev.chosen !== null) return { ...prev, text, caret, last: now, candidate: null };
  if (text.trim() === "") {
    // 보냈거나 다 지웠다. 끈 뜻·안 고른 수·타자 간격은 이 대화의 것이라 남는다.
    const left = prev.shown?.meaning;
    const ignored = left === undefined ? prev.ignored : { ...prev.ignored, [left]: (prev.ignored[left] ?? 0) + 1 };
    return { ...initialExpressionSuggestPace<T>(), pace: prev.pace, off: prev.off, ignored, last: now };
  }
  const typed = Math.max(1, typedBetween(prev.text, text));
  const gap = now - prev.last;
  const pace = prev.text !== "" && gap > 0 && gap < LONG_PAUSE ? prev.pace * 0.8 + gap * 0.2 : prev.pace;
  const state = { ...prev, text, caret, pace, last: now, taken: null };
  const read = readExpressionSuggestText(text, caret, index);
  const word = read.word;
  // 이름말 뒤의 공백은 다음 말을 쓰려는 신호다. 이미 뜬 줄과 정확히 같은 꼬리표는 유지한다.
  if (word && word !== "pending" && (word.sure || !read.blank || index.isTag(word.keyword))) {
    return keepChosen(onWord(state, word, read, typed, now, timing));
  }
  return keepChosen(onOther(state, read, typed, now, timing));
}

/** 고른 그림이 있는 동안 줄은 저절로 걷히지 않는다. */
function keepChosen<T>(state: ExpressionSuggestPace<T>): ExpressionSuggestPace<T> {
  return state.chosen === null || state.shown === null || state.shown.hideAt === null ? state : { ...state, shown: { ...state.shown, hideAt: null } };
}

/** 끈 것을 되돌린다. 글이 아직 그 낱말에 있으면 줄도 다시 선다. */
function onUnmute<T extends ExpressionSuggestCandidate>(prev: ExpressionSuggestPace<T>, index: ExpressionSuggestIndex<T>): ExpressionSuggestPace<T> {
  const back = prev.off[prev.off.length - 1];
  const state = { ...prev, off: prev.off.slice(0, -1), parked: null };
  if (prev.chosen !== null && prev.parked !== null) return { ...state, shown: prev.parked };
  const { word, at, span } = readExpressionSuggestText(prev.text, prev.caret, index, true);
  if (word === null || word === "pending" || word.meaning !== back) return state;
  return { ...state, candidate: { ...matchedOf(prev.text, span), meaning: back, at, keyword: word.keyword, sure: true, done: true } };
}

/** 색인에 없는(숨기거나 지운) 그림을 뺀다. 그대로면 같은 값을 돌려준다. */
function dropGone<T extends ExpressionSuggestCandidate>(state: ExpressionSuggestPace<T>, index: ExpressionSuggestIndex<T>): ExpressionSuggestPace<T> {
  const { shown } = state;
  if (shown === null) return state;
  const has = (item: T): boolean => index.items.has(item.id);
  if (shown.items.every(has) && shown.more.every(has)) return state;
  const left = shown.items.filter(has);
  const rest = shown.more.filter(has);
  // 처음 다섯이 모두 빠졌으면 여섯째부터가 앞으로 온다.
  const items = left.length > 0 ? left : rest.slice(0, EXPRESSION_SUGGEST_LIMIT);
  const more = left.length > 0 ? rest : rest.slice(EXPRESSION_SUGGEST_LIMIT);
  if (items.length === 0) return { ...state, shown: null, frozen: false };
  const directCount = left.length > 0 ? shown.items.slice(0, shown.directCount).filter(has).length : items.length;
  const turn = viewOf(items, more, shown.turn).length > 0 ? shown.turn : 0;
  return { ...state, shown: { ...shown, items, more, directCount, turn, view: viewOf(items, more, turn) } };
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
      const { word, at, span } = readExpressionSuggestText(state.text, state.caret, index, true);
      if (word !== null && word !== "pending" && !state.off.includes(word.meaning) && !isSame(state.held, { meaning: word.meaning, at })) {
        state.candidate = { ...matchedOf(state.text, span), meaning: word.meaning, at, keyword: word.keyword, sure: word.sure, done: false };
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
      const { items, directCount, more } = expressionSuggestLine(index, candidate, use, { previous: kept, muted: state.off });
      if (items.length > 0) {
        const { meaning, at, keyword, sure, span, words } = candidate;
        state.shown = { meaning, at, keyword, sure, span, words, items, more, turn: 0, view: items, directCount, since: now, past: 0, hideAt: null };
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
    case "place": {
      const state = { ...prev, text: event.text, caret: event.caret ?? null, last: event.now, candidate: null, taken: event.text.trim() === "" ? prev.taken : null };
      return { state: state.chosen !== null && event.rest !== true ? state : { ...state, shown: null, frozen: false }, wakeAt: null };
    }
    case "pick": {
      if (event.id === prev.chosen) return { state: prev, wakeAt: null, effect: { send: true } };
      const only = onlyMatched(event.text, shown, index.items.get(event.id));
      const text = only ? "" : event.text;
      const state = {
        ...prev,
        text,
        caret: only ? 0 : prev.caret,
        candidate: null,
        chosen: event.id,
        // 다른 칸으로 바꿔도 처음에 지운 글을 기억한다.
        taken: only ? event.text : text.trim() === "" ? prev.taken : null,
        ...(shown && { shown: { ...turnTo(shown, event.id), hideAt: null }, held: { meaning: shown.meaning, at: shown.at }, ignored: { ...prev.ignored, [shown.meaning]: 0 } }),
      };
      return { state, wakeAt: null, ...(only && { effect: { text: "" } }) };
    }
    case "chosen":
      if (event.id === prev.chosen) return { state: prev, wakeAt: null };
      if (event.id !== null) return { state: { ...prev, chosen: event.id, taken: null, shown: shown && { ...shown, hideAt: null } }, wakeAt: null };
      return { state: { ...gone, held: null, chosen: null, taken: null, parked: null }, wakeAt: null };
    case "drop": {
      const back = prev.text.trim() === "" ? prev.taken : null;
      const text = back ?? prev.text;
      const state = { ...prev, text, caret: back === null ? prev.caret : back.length, chosen: null, taken: null, parked: null, held: null, candidate: null };
      // 글이 비면 줄이 설 까닭도 없다.
      return { state: text.trim() === "" ? { ...state, shown: null, frozen: false } : state, wakeAt: null, ...(back !== null && { effect: { text: back } }) };
    }
    case "turn": {
      if (shown === null) return { state: prev, wakeAt: null };
      const turn = viewOf(shown.items, shown.more, shown.turn + 1).length > 0 ? shown.turn + 1 : 0;
      return settle({ ...prev, shown: { ...shown, turn, view: viewOf(shown.items, shown.more, turn) } }, event.now, index, use, timing);
    }
    case "close":
      return { state: shown === null ? gone : { ...gone, held: { meaning: shown.meaning, at: shown.at } }, wakeAt: null };
    case "mute":
      return { state: shown === null ? gone : { ...gone, off: [...prev.off, shown.meaning], parked: prev.chosen === null ? null : shown }, wakeAt: null };
    case "unmute":
      return settle(onUnmute(prev, index), event.now, index, use, timing);
  }
}

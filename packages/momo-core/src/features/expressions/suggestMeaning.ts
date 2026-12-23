import { expressionKindOf } from "./kind";
import { canonicalKeyword, EXPRESSION_SUGGEST_LIMIT, EXPRESSION_SUGGEST_WHOLE_TEXT_MAX, normalizeKeyword } from "./suggest";
import type { ExpressionSuggestCandidate } from "./suggest";
import lexicon from "./suggestLexicon.json";
import { EXPRESSION_LIMITS } from "./types";

// =============================================================================
// 뜻으로 맞추기 (#8101, ADR-0218 §21). 방금 친 낱말을 읽어 「어느 뜻인가」를 돌려주고, 그 뜻의 그림을 고른다. 언제 띄우고 거두는지는 `suggestPace.ts` 다.
//
// 낱말표(`suggestLexicon.json`)는 **줄기와 끝말이 둘 다 닫힌 목록**이다. 처음 쓸 때 한 번 약 5천 낱말로 펼치고, 돌면서 어미를 떼는 규칙은 없다 —
// 그래서 「감사팀」·「미안하다고」·「좋아하는」은 걸리지 않는다. 표의 칸:
//   · pred: [밑말, 이어진 꼴, 지난 꼴] · hada: 「~하다」가 붙는 이름말 · deuri: 「~드리다」 · cop: 「~이다」 · only: 앞에 이 말이 붙어야만 넣는 밑말
//   · sure: 그대로 적은 확실한 낱말 · soft: 이름말로도 쓰여 손이 쉴 때만 띄우는 낱말
//   · 끝말은 문장을 맺는 꼴뿐이다. 꾸미는 꼴(웃긴)과 전하는 꼴(감사하다고)은 일부러 없다. 「~지」는 「~지 않아」와 못 갈라 뺐다.
// 표에 없는 꼬리표(충전·회식)와 지금 규칙(`canonicalKeyword`)으로 똑같은 꼬리표·이름은 그대로 맞는다.
//
// 네트워크·저장소·시계를 만지지 않는다. 친 글은 이 함수들 밖으로 나가지 않는다.
// =============================================================================

interface MeaningEntry {
  pred?: string[][];
  hada?: string[];
  deuri?: string[];
  cop?: string[];
  sure?: string[];
  soft?: string[];
  only?: Record<string, string[]>;
}
const MEANINGS: Readonly<Record<string, MeaningEntry>> = lexicon.meanings;

// ── 한글 낱자 ──
const INITIALS = [...lexicon.jamo.initials];
const VOWELS = [...lexicon.jamo.vowels];
const FINALS = ["", ...lexicon.jamo.finals];
const SPLIT: Readonly<Record<string, string>> = lexicon.jamo.split;
const DRAWL: Readonly<Record<string, string>> = lexicon.jamo.drawl;
const LAUGH = lexicon.jamo.laugh;
const CRY = lexicon.jamo.cry;
const SILENT_INITIAL = 11; // ㅇ
const FINAL_L = 8;
const FINAL_B = 17;
const FINAL_NG = 21;

const isSyllable = (char: string): boolean => /^[가-힣]$/u.test(char);
const partsOf = (char: string): [number, number, number] => {
  const n = char.charCodeAt(0) - 0xac00;
  return [Math.floor(n / 588), Math.floor((n % 588) / 28), n % 28];
};
const syllable = (initial: number, vowel: number, final: number): string => String.fromCharCode(0xac00 + initial * 588 + vowel * 28 + final);

/** 자판에서 누르는 차례의 낱자. 조합 중인 글자(배곺)도 다 친 글자(배고파)의 앞부분이 된다. */
export function keyJamo(text: string): string {
  let out = "";
  for (const char of text) {
    if (isSyllable(char)) {
      const [initial, vowel, final] = partsOf(char);
      out += INITIALS[initial] + (SPLIT[VOWELS[vowel]] ?? VOWELS[vowel]) + (SPLIT[FINALS[final]] ?? FINALS[final]);
    } else out += SPLIT[char] ?? char;
  }
  return out;
}

// ── 낱말표 펼치기 ──
interface Form {
  meaning: string;
  sure: boolean;
}
interface Forms {
  words: Map<string, Form>;
  /** 확실한 낱말의 낱자 앞부분: 아직 치는 중인지 본다. */
  prefixes: Set<string>;
  /** 첫 두 글자 → 긴 낱말들: 낱자 하나 틀린 것을 고쳐 읽는다. */
  fuzzy: Map<string, Array<{ word: string; jamo: string; meaning: string }>>;
}

const setFinal = (word: string, final: number): string => {
  const [initial, vowel] = partsOf(word.slice(-1));
  return word.slice(0, -1) + syllable(initial, vowel, final);
};
/** 「ㄹ」 받침 밑말(힘들)이 받침을 떨구고 받는 끝말의 첫 글자: 네·넹·군·구. */
const DROPS_L = /^[네넹군구]/u;

function buildForms(): Forms {
  const words: Forms["words"] = new Map();
  const add = (word: string, meaning: string, sure: boolean): void => {
    const old = words.get(word);
    if (!old || (!old.sure && sure)) words.set(word, { meaning, sure });
  };
  const { stems, endings } = lexicon;
  for (const [meaning, entry] of Object.entries(MEANINGS)) {
    const preds = [
      ...(entry.pred ?? []),
      ...(entry.hada ?? []).map((noun) => stems.hada.map((stem) => noun + stem)),
      ...(entry.deuri ?? []).map((noun) => stems.deuri.map((stem) => noun + stem)),
    ];
    for (const noun of entry.deuri ?? []) for (const ending of endings.deuri) add(noun + ending, meaning, true);
    for (const [base, joined, past] of preds) {
      const heads = entry.only?.[base] ?? [""];
      const put = (word: string): void => heads.forEach((head) => add(head + word, meaning, true));
      const final = partsOf(base.slice(-1))[2];
      for (const ending of endings.base) {
        if (/^습/u.test(ending)) {
          if (final !== 0 && final !== FINAL_L) put(base + ending); // 가다 → 갑니다(아래), 힘들다 → 힘듭니다(아래)
        } else put((final === FINAL_L && DROPS_L.test(ending) ? setFinal(base, 0) : base) + ending);
      }
      if (final === 0 || final === FINAL_L) {
        for (const [jamo, ending] of endings.baseFinal) {
          const code = FINALS.indexOf(jamo);
          if (final === FINAL_L && code !== FINAL_B) continue;
          const word = setFinal(base, code) + ending;
          if (ending === "") add(heads[0] + word, meaning, false); // 「피곤함」처럼 이름말이 되는 꼴은 쉴 때만
          else put(word);
        }
      }
      if (joined !== "") for (const ending of endings.joined) put(joined + ending);
      for (const ending of endings.past) put(past + ending);
    }
    for (const noun of entry.cop ?? []) for (const ending of endings.noun) add(noun + ending, meaning, true);
    for (const word of entry.sure ?? []) add(word, meaning, true);
    for (const word of entry.soft ?? []) add(word, meaning, false);
  }
  const prefixes: Forms["prefixes"] = new Set();
  const fuzzy: Forms["fuzzy"] = new Map();
  for (const [word, { meaning, sure }] of words) {
    if (!sure) continue;
    const jamo = keyJamo(word);
    for (let length = 2; length < jamo.length; length += 1) prefixes.add(jamo.slice(0, length));
    if (jamo.length >= 9 && word.length >= 4 && /[다요용당]$/u.test(word)) {
      const key = word.slice(0, 2);
      const list = fuzzy.get(key) ?? [];
      list.push({ word, jamo, meaning });
      fuzzy.set(key, list);
    }
  }
  return { words, prefixes, fuzzy };
}
let built: Forms | null = null;
/** 처음 쓸 때 한 번만 펼친다: 앱을 켤 때 치르는 값이 없다. */
const forms = (): Forms => (built ??= buildForms());

// ── 낱말 하나 읽기 ──
const JAMO_ONLY = /^[ㄱ-ㅎㅏ-ㅣ]+$/u;
const EDGE = /^[\s\p{P}\p{Sm}\p{Sk}\p{Sc}]+|[\s\p{P}\p{Sm}\p{Sk}\p{Sc}]+$/gu;
/** 등록된 꼬리표인가(보관함 색인이 답한다). */
type IsTag = (keyword: string) => boolean;

/** 표에 없는 꼬리표로 맞은 낱말의 뜻 이름. 낱말표의 뜻과 섞이지 않게 앞에 `#` 을 단다. */
const tagMeaning = (keyword: string): string => `#${keyword}`;

/** 낱자만 이어 친 것 줄이기: ㅋㅋㅌㅋ → ㅋㅋ, ㅠㅜㅠ → ㅠㅠ, ㅊㅋㅊㅋ → ㅊㅋ. */
function foldJamo(run: string): string {
  const laughs = [...run].filter((char) => char === LAUGH[0]).length;
  if (laughs >= 2 && laughs / run.length >= 0.6 && /^[ㅋㅌㄱㅎㅊㅡㅜㅏ]+$/u.test(run)) return LAUGH;
  if (run.length >= 2 && /^[ㅠㅜ]+$/u.test(run)) return CRY;
  const short = run.replace(/(.)\1{2,}/gu, "$1$1");
  const half = short.slice(0, short.length / 2);
  return short.length >= 4 && short.length % 2 === 0 && half === short.slice(short.length / 2) ? half : short;
}

/** 표 그대로, 아니면 두 글자 이상인 꼬리표 그대로. */
function plainForm(word: string, isTag: IsTag): Form | null {
  return forms().words.get(word) ?? (word.length >= 2 && isTag(word) ? { meaning: tagMeaning(word), sure: false } : null);
}

/** 표에서 찾기: 그대로 → 늘여 쓴 끝 줄이기(배고파아·고마웡) → 앞의 세기 말 떼기(개웃기네) → 두 번 겹친 말(미안미안). */
function findForm(word: string, isTag: IsTag): Form | null {
  const plain = plainForm(word, isTag);
  if (plain || word.length < 2) return plain;
  let short = word;
  while (short.length >= 3) {
    const last = short.slice(-1);
    const before = short.slice(-2, -1);
    if (!isSyllable(last) || !isSyllable(before)) break;
    const [initial, vowel, final] = partsOf(last);
    const [, beforeVowel, beforeFinal] = partsOf(before);
    const drawn = vowel === beforeVowel || DRAWL[VOWELS[beforeVowel]] === VOWELS[vowel];
    if (initial !== SILENT_INITIAL || final !== 0 || beforeFinal !== 0 || !drawn) break;
    short = short.slice(0, -1);
  }
  if (short !== word) {
    const found = plainForm(short, isTag);
    if (found) return found;
  }
  if (isSyllable(short.slice(-1)) && partsOf(short.slice(-1))[2] === FINAL_NG) {
    const found = forms().words.get(setFinal(short, 0));
    if (found?.sure) return found;
  }
  for (const boost of lexicon.boost) {
    if (!short.startsWith(boost) || short.length - boost.length < 2) continue;
    const found = forms().words.get(short.slice(boost.length));
    if (found?.sure) return found;
  }
  const half = short.slice(0, short.length / 2);
  if (short.length >= 4 && short.length % 2 === 0 && half === short.slice(short.length / 2)) {
    const found = forms().words.get(half);
    if (found) return { meaning: found.meaning, sure: true };
  }
  return null;
}

const fixTypos = (word: string): string => lexicon.typos.reduce((fixed, [wrong, right]) => fixed.split(wrong).join(right), word);

/** 아직 치는 중인 낱말인가. 앞의 세기 말(개웃기ㄴ → 웃긴다)도 떼고 본다. */
function isGrowing(word: string): boolean {
  const { prefixes } = forms();
  return prefixes.has(keyJamo(word)) || lexicon.boost.some((boost) => word.length > boost.length && word.startsWith(boost) && prefixes.has(keyJamo(word.slice(boost.length))));
}

/** 낱자 하나 차이(바뀜·빠짐·더함·앞뒤 바뀜)인가. */
function isNear(a: string, b: string): boolean {
  if (a === b) return true;
  const gap = a.length - b.length;
  if (Math.abs(gap) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  if (gap > 0) return a.slice(i + 1) === b.slice(i);
  if (gap < 0) return a.slice(i) === b.slice(i + 1);
  return a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}

/** 읽어 낸 낱말. */
export interface ExpressionSuggestWord {
  /** 뜻: 낱말표의 묶음 이름(`laugh`), 표에 없는 꼬리표로만 맞았으면 `#꼬리표`. ✕ 는 이것 하나를 끈다. */
  meaning: string;
  /** 꼬리표와 대 보는 꼴. */
  keyword: string;
  /** 확실한 낱말인가. 아니면(이름말로도 쓰는 「감사」·「축하」) 손이 쉴 때만 띄운다. */
  sure: boolean;
  /** 끝 글자를 아직 조합하고 있어 보인다(고마워ㅇ). */
  composing: boolean;
}
type Reading = ExpressionSuggestWord | "pending" | null;
const wordOf = (form: Form, keyword: string, composing = false): ExpressionSuggestWord => ({ ...form, keyword, composing });

/** 표로 읽기. `finished`: 뒤에 띄어쓰기가 왔거나 손이 쉬었다. */
function readByTable(raw: string, isTag: IsTag, finished: boolean): Reading {
  const word = raw.toLowerCase().replace(EDGE, "");
  const { words, fuzzy } = forms();
  if (word === "") return /^;{2,}$/u.test(raw) && words.has(";;") ? wordOf(words.get(";;") as Form, ";;") : null;
  if (JAMO_ONLY.test(word)) {
    const folded = foldJamo(word);
    const form = plainForm(folded, isTag);
    return form ? wordOf(form, folded) : word.length < 2 ? "pending" : null;
  }
  const lead = /^([ㄱ-ㅎㅏ-ㅣ]{2,})(.+)$/u.exec(word);
  const tail = /^(.*?[^ㄱ-ㅎㅏ-ㅣ])([ㄱ-ㅎㅏ-ㅣ]+)$/u.exec(word);
  const body = fixTypos((tail?.[1] ?? lead?.[2] ?? word).replace(/(.)\1{2,}/gu, "$1$1").replace(/[\p{P}\p{Sm}\ufe0f]/gu, ""));
  const form = findForm(body, isTag);
  if (tail) {
    const folded = foldJamo(tail[2]);
    if (form) {
      if (folded.length >= 2 || /^[ㅏ-ㅣ]$/u.test(folded)) return wordOf({ ...form, sure: true }, body);
      return wordOf(form, body, form.sure || !finished);
    }
    const run = folded.length >= 2 ? words.get(folded) : undefined;
    if (run) return wordOf(run, folded);
    return isGrowing(word) ? "pending" : null;
  }
  if (form) return wordOf({ ...form, sure: form.sure || /[!~♡♥]$/u.test(raw) }, body);
  if (lead) {
    const folded = foldJamo(lead[1]);
    const run = words.get(folded);
    if (run) return wordOf(run, folded);
  }
  if (finished && body.length >= 4) {
    const jamo = keyJamo(body);
    const near = fuzzy.get(body.slice(0, 2))?.find((entry) => isNear(jamo, entry.jamo));
    if (near) return wordOf({ meaning: near.meaning, sure: true }, near.word);
  }
  return isGrowing(body) ? "pending" : null;
}

/** 지금 규칙(`canonicalKeyword`)으로 꼬리표·이름과 똑같으면 표가 모르는 낱말도 맞는다. */
function readWord(raw: string, isTag: IsTag, finished: boolean): Reading {
  const reading = readByTable(raw, isTag, finished);
  const keyword = canonicalKeyword(raw);
  if (keyword === "" || !isTag(keyword)) return reading;
  if (reading !== null && reading !== "pending") return { ...reading, keyword };
  return wordOf(forms().words.get(keyword) ?? { meaning: tagMeaning(keyword), sure: false }, keyword);
}

/** 이보다 긴 글은 「짧은 글 전체」가 될 수 없다고 보고 정리하지 않는다: 긴 글의 한 타마다 전체를 훑지 않는다. */
const SHORT_TEXT = 64;

/** `readExpressionSuggestText` 의 답. */
export interface ExpressionSuggestReading {
  /** 방금 친 낱말이 몇째 낱말인가(0부터). */
  at: number;
  /** 방금 친 낱말. `pending` = 아는 낱말의 앞부분이라 아직 모른다. */
  word: Reading;
  /** 방금 친 낱말의 글자 그대로. */
  raw: string;
  /** 캐럿 바로 앞이 띄어쓰기인가(낱말이 끝났다). */
  blank: boolean;
}

/**
 * 글과 캐럿 → 방금 친 낱말의 뜻. 바로 앞 낱말과 붙여 읽어 두 낱말짜리 말(잘 자·빵 터졌어)도 잡고, 앞이 「안·못·별로」면 버린다.
 * 코드 조각(백틱)·주소·멘션 안에서는 읽지 않는다. 캐럿을 모르면 글 끝이다.
 */
export function readExpressionSuggestText(
  text: string,
  caret: number | null | undefined,
  index: Pick<ExpressionSuggestIndex<ExpressionSuggestCandidate>, "isTag">,
  finished = false,
): ExpressionSuggestReading {
  const cut = typeof caret === "number" && Number.isFinite(caret) ? Math.min(Math.max(Math.floor(caret), 0), text.length) : text.length;
  const head = text.slice(0, cut).normalize("NFC");
  const blank = head === "" || /\s$/u.test(head);
  const rest = blank ? "" : (/^\S+/u.exec(text.slice(cut))?.[0] ?? "").normalize("NFC");
  const words = (head + rest).split(/\s+/u).filter(Boolean);
  const at = Math.max(0, words.length - 1);
  const raw = words[at] ?? "";
  const answer = (word: Reading): ExpressionSuggestReading => ({ at, word, raw, blank });
  if (raw === "" || (head.match(/`/gu)?.length ?? 0) % 2 === 1 || /^[@#:/]|:\/\/|\w\.\w/u.test(raw)) return answer(null);

  const { isTag } = index;
  const { words: known, prefixes } = forms();
  const before = at > 0 ? words[at - 1] : "";
  const joined = at > 0 ? (before + raw).replace(EDGE, "") : "";
  // 짧은 글 전체(「회의 중」)도 맞춰 보는 것은 지금 화면의 규칙 그대로다.
  const short = text.length <= SHORT_TEXT ? normalizeKeyword(text) : "";
  const whole = [...short].length <= EXPRESSION_SUGGEST_WHOLE_TEXT_MAX ? canonicalKeyword(short) : "";
  /** 꼬리표와 대 볼 꼴은 긴 것부터 고른다: 글 전체 → 앞말과 붙인 것 → 낱말. 뜻은 읽은 그대로다. */
  const found = (word: ExpressionSuggestWord): ExpressionSuggestReading => {
    const keyword = [whole, canonicalKeyword(joined), canonicalKeyword(raw)].find((key) => key !== "" && isTag(key));
    return answer(keyword === undefined ? word : { ...word, keyword });
  };
  if (joined !== "") {
    const pair = /[.,!?~]$/u.test(before) ? null : findForm(fixTypos(joined), () => false);
    if (pair?.sure && !findForm(before.replace(EDGE, ""), () => false)?.sure) return found(wordOf(pair, joined));
    const triple = at > 1 ? known.get(words[at - 2] + joined) : undefined;
    if (triple?.sure) return found(wordOf(triple, words[at - 2] + joined));
  }
  const negated = lexicon.negate.includes(before);
  let word = readWord(raw, isTag, finished || blank);
  if (word !== "pending" && negated) word = null;
  if (word === null && !blank && joined !== "" && prefixes.has(keyJamo(joined))) word = "pending";
  if (word !== null && word !== "pending") return found(word);
  return answer(whole !== "" && isTag(whole) ? wordOf({ meaning: known.get(whole)?.meaning ?? tagMeaning(whole), sure: false }, whole) : word);
}

// ── 보관함 색인 ──
/** 이름·표시 이름보다 꼬리표가 먼저다. */
const TIER_TAG = 0;
const TIER_NAME = 1;
const TIER_MEANING = 2;

/** 보관함을 한 번 읽어 만든 색인. 보관함이 바뀌면 새로 만든다. */
export interface ExpressionSuggestIndex<T> {
  isTag: IsTag;
  /** 색인에 든 그림들(id → 항목). 숨기거나 지운 그림은 없다. */
  items: ReadonlyMap<string, T>;
  byKeyword: ReadonlyMap<string, ReadonlyMap<string, number>>;
  byMeaning: ReadonlyMap<string, ReadonlySet<string>>;
}

/** 큰 이모티콘·GIF만, active 인 것만 담는다(지금 추천과 같다). 꼬리표도 같은 낱말표로 읽으므로 등록된 것을 고칠 필요가 없다. */
export function indexExpressionSuggest<T extends ExpressionSuggestCandidate>(catalog: readonly T[]): ExpressionSuggestIndex<T> {
  const items = new Map<string, T>();
  const byKeyword = new Map<string, Map<string, number>>();
  const byMeaning = new Map<string, Set<string>>();
  for (const item of catalog) {
    if (items.has(item.id) || expressionKindOf(item) === "emoji" || (item.status !== undefined && item.status !== "active")) continue;
    items.set(item.id, item);
    const labels: Array<[string, number]> = [...item.tags.map((tag): [string, number] => [tag, TIER_TAG]), [item.displayName, TIER_NAME], [item.name, TIER_NAME]];
    for (const [label, tier] of labels) {
      const normalized = normalizeKeyword(label);
      const plain = JAMO_ONLY.test(normalized) ? foldJamo(normalized) : normalized;
      const canonical = canonicalKeyword(label);
      for (const keyword of new Set([canonical, plain])) {
        if (keyword === "") continue;
        const hits = byKeyword.get(keyword) ?? new Map<string, number>();
        hits.set(item.id, Math.min(tier, hits.get(item.id) ?? tier));
        byKeyword.set(keyword, hits);
      }
      const meaning = (forms().words.get(plain) ?? forms().words.get(canonical))?.meaning;
      if (meaning === undefined) continue;
      const same = byMeaning.get(meaning) ?? new Set<string>();
      same.add(item.id);
      byMeaning.set(meaning, same);
    }
  }
  return { isTag: (keyword) => byKeyword.has(keyword), items, byKeyword, byMeaning };
}

/** 순서를 정하는 것들. 모두 순서만 바꾸고, 맞지 않는 그림을 채워 넣지 않는다. */
export interface ExpressionSuggestUse {
  /** 이 대화에서 그 뜻으로 고른 그림의 id(뜻 → 최근에 고른 것이 앞). */
  picked?: Readonly<Record<string, readonly string[]>>;
  /** 최근 쓴 그림의 id, 가장 최근 것이 앞. */
  recent?: readonly string[];
  favorites?: readonly string[];
}

/** 낱말에 맞는 그림들. 순서: 이 대화에서 그 뜻으로 고른 것 → 꼬리표가 똑같은 것 → 이름이 똑같은 것 → 최근 → 즐겨찾기 → 이름 → id. */
export function expressionSuggestItems<T extends ExpressionSuggestCandidate>(
  index: ExpressionSuggestIndex<T>,
  word: Pick<ExpressionSuggestWord, "meaning" | "keyword">,
  use: ExpressionSuggestUse = {},
): T[] {
  const tiers = new Map<string, number>(index.byKeyword.get(word.keyword) ?? []);
  // `#꼬리표` 로 읽은 낱말은 그 꼬리표의 그림이 같은 뜻이다.
  const same = word.meaning.startsWith("#") ? index.byKeyword.get(word.meaning.slice(1))?.keys() : index.byMeaning.get(word.meaning);
  for (const id of same ?? []) if (!tiers.has(id)) tiers.set(id, TIER_MEANING);
  const place = (list: readonly string[] | undefined, id: string): number => {
    const at = list?.indexOf(id) ?? -1;
    return at < 0 ? Number.MAX_SAFE_INTEGER : at;
  };
  const picked = use.picked?.[word.meaning];
  return [...tiers]
    .flatMap(([id, tier]) => {
      const item = index.items.get(id);
      return item ? [{ item, tier, picked: place(picked, id), recent: place(use.recent, id), favorite: use.favorites?.includes(id) ? 0 : 1 }] : [];
    })
    .sort((a, b) => a.picked - b.picked || a.tier - b.tier || a.recent - b.recent || a.favorite - b.favorite ||
      a.item.name.localeCompare(b.item.name, "en") || a.item.id.localeCompare(b.item.id, "en"))
    .slice(0, EXPRESSION_SUGGEST_LIMIT)
    .map((hit) => hit.item);
}

// ── 없는 낱말로 만들기 (#8136) ──
/** 방금 친 낱말을 고르개의 검색칸에 넣을 꼴로. 이모티콘이 될 만한 말이 아니거나(표에도 꼬리표에도 없다) 아직 치는 중이면 null 이다. */
export function expressionWordAt(
  text: string,
  caret: number | null | undefined,
  index: Pick<ExpressionSuggestIndex<ExpressionSuggestCandidate>, "isTag">,
): string | null {
  const { word } = readExpressionSuggestText(text, caret, index, true);
  return word === null || word === "pending" ? null : word.keyword;
}

/** 낱말 하나에 맞는 그림이 보관함 어디에든 있는가: 이름이 달라도 뜻이 같으면 있다(배고프네 → 배고파). */
export function expressionsForWord<T extends ExpressionSuggestCandidate>(index: ExpressionSuggestIndex<T>, word: string): T[] {
  const { word: read } = readExpressionSuggestText(word, null, index, true);
  return read === null || read === "pending" ? [] : expressionSuggestItems(index, read);
}

/** 새로 만들 이모티콘의 꼬리표 제안: 이름 그대로가 앞이고, 낱말표가 아는 뜻이면 그 말의 다른 꼴이 뒤따른다. */
export function expressionTagsForName(name: string, max: number = EXPRESSION_SUGGEST_LIMIT): string[] {
  const own = name.normalize("NFC").replace(/\s+/gu, "");
  const form = findForm(normalizeKeyword(own), () => false);
  const entry = form === null ? undefined : MEANINGS[form.meaning];
  const tags = [own];
  if (entry) {
    const { hada = [], pred = [], sure = [], soft = [] } = entry;
    const typed = keyJamo(own);
    const endings = lexicon.tagEndings;
    for (const noun of hada) if (typed.startsWith(keyJamo(noun).slice(0, 3))) tags.push(...endings.hada.map((ending) => noun + ending));
    for (const [base, joined] of pred) {
      if (!typed.startsWith(keyJamo(base).slice(0, 3))) continue;
      if (joined) tags.push(...endings.joined.map((ending) => joined + ending));
      tags.push(...endings.base.map((ending) => base + ending));
    }
    tags.push(...sure.slice(0, 3), ...soft.slice(0, 1));
  }
  return [...new Set(tags)].filter((tag) => tag !== "" && [...tag].length <= EXPRESSION_LIMITS.tagChars).slice(0, max);
}

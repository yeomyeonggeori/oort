import { groupExpressionSets } from "./sets";
import { expressionKindOf } from "./kind";
import { canonicalKeyword, EXPRESSION_SUGGEST_LIMIT, EXPRESSION_SUGGEST_WHOLE_TEXT_MAX, normalizeKeyword } from "./suggest";
import type { ExpressionSuggestCandidate } from "./suggest";
import lexicon from "./suggestLexicon.json";
import { EXPRESSION_LIMITS } from "./types";

// =============================================================================
// 뜻으로 맞추기 (#8101, ADR-0218 §21). 방금 친 낱말을 읽어 「어느 뜻인가」를 돌려주고, 그 뜻의 그림을 고른다. 언제 띄우고 거두는지는 `suggestPace.ts` 다.
//
// 낱말표(`suggestLexicon.json`)는 **줄기와 끝말이 둘 다 닫힌 목록**이다. 처음 쓸 때 한 번 낱말로 펼치고, 돌면서 어미를 떼는 규칙은 없다 —
// 그래서 「감사팀」·「미안하다고」·「좋아하는」은 걸리지 않는다. 표의 칸:
//   · pred: [밑말, 이어진 꼴, 지난 꼴] · hada: 「~하다」가 붙는 이름말 · deuri: 「~드리다」 · cop: 「~이다」 · only: 앞에 이 말이 붙어야만 넣는 밑말
//   · stems: chatEndings에 있는 끝말만 붙이는 줄기. en은 영어 낱말·구절 그대로만, neighbors는 그림이 모자랄 때 한 단계만 본다.
//   · standalone: 글 전체가 해당 구절일 때만 읽는 뜻(뜻 안의 설정) 또는 낱말(표 위쪽 목록)
//   · asked: 물음표로 끝나면 되묻는 말이 되는 대답(네? · 예?). 표의 낱말과 뜻이 갈린다
//   · sure: 그대로 적은 확실한 낱말 · soft: 이름말로도 쓰여 손이 쉴 때만 띄우는 낱말
//   · 끝말은 문장을 맺는 꼴뿐이다. 꾸미는 꼴(웃긴)과 전하는 꼴(감사하다고)은 일부러 없다. 「~지」는 「~지 않아」와 못 갈라 뺐다.
// 표에 없는 꼬리표(충전·회식)와 지금 규칙(`canonicalKeyword`)으로 똑같은 꼬리표·이름은 그대로 맞는다.
//
// 네트워크·저장소·시계를 만지지 않는다. 친 글은 이 함수들 밖으로 나가지 않는다.
// =============================================================================

interface MeaningEntry {
  /** 같은 말로 끝나는 업무 문장에서는 읽지 않는다. */
  standalone?: boolean;
  stems?: Record<string, string[]>;
  en: string[];
  neighbors: string[];
  pred?: string[][];
  hada?: string[];
  deuri?: string[];
  cop?: string[];
  sure?: string[];
  soft?: string[];
  only?: Record<string, string[]>;
}
const MEANINGS: Readonly<Record<string, MeaningEntry>> = lexicon.meanings;

const STANDALONE = new Set(lexicon.standalone);
const SOFT_ENDINGS = new Set(lexicon.softEndings);
const ASKED = new Map(Object.entries(lexicon.asked));
/** 물음표가 없을 때의 뜻(대답). 되묻는 그림은 이 뜻으로 서지 않는다. */
const ANSWER = "ok";
/** 되묻는 「네?」인가. 그러면 뜻이 대답(「네」)이 아니고, 맞추는 꼴도 물음표까지다. */
function askedForm(raw: string): { keyword: string; meaning: string } | null {
  const word = /^(\S+?)[?？]+$/u.exec(raw.normalize("NFC").trim())?.[1];
  const meaning = word === undefined ? undefined : ASKED.get(word);
  return meaning === undefined ? null : { keyword: `${word}?`, meaning };
}

// ── 한글 낱자 ──
const INITIALS = [...lexicon.jamo.initials];
const VOWELS = [...lexicon.jamo.vowels];
const FINALS = ["", ...lexicon.jamo.finals];
const SPLIT: Readonly<Record<string, string>> = lexicon.jamo.split;
const DRAWL: Readonly<Record<string, string>> = lexicon.jamo.drawl;
const VOWEL_KEYS = VOWELS.map((key) => SPLIT[key] ?? key);
const FINAL_KEYS = FINALS.map((key) => SPLIT[key] ?? key);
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
    const code = char.charCodeAt(0) - 0xac00;
    if (code >= 0 && code < 11172) {
      out += INITIALS[Math.floor(code / 588)] + VOWEL_KEYS[Math.floor(code / 28) % 21] + FINAL_KEYS[code % 28];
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
  /** 앞의 두 낱자가 같은 확실한 낱말끼리 모은다. */
  groups: Map<string, string[]>;
  expanded: Map<string, JamoGroup>;
}
interface JamoGroup {
  prefixes: string[];
  fuzzy: Map<string, Array<{ word: string; jamo: string }>>;
}

// 첫 음절에서 받침만 뺀 19 × 21가지. 겹모음도 자판 순서대로 첫 모음까지만 본다.
const FIRST_KEYS = INITIALS.flatMap((initial) => VOWEL_KEYS.map((keys) => initial + keys[0]));

const setFinal = (word: string, final: number): string => {
  const [initial, vowel] = partsOf(word.slice(-1));
  return word.slice(0, -1) + syllable(initial, vowel, final);
};
/** 「ㄹ」 받침 밑말(힘들)이 받침을 떨구고 받는 끝말의 첫 글자: 네·넹·군·구. */
const DROPS_L = /^[네넹군구]/u;

function buildForms(): Forms {
  const words: Forms["words"] = new Map();
  const { stems, endings } = lexicon;
  const chatEndings: Record<string, string[]> = lexicon.chatEndings;
  for (const [meaning, entry] of Object.entries(MEANINGS)) {
    // 펼친 꼴 수만 개가 뜻마다 같은 두 객체를 공유한다. 읽은 결과는 wordOf에서 복사한다.
    const strong = { meaning, sure: true };
    const soft = { meaning, sure: false };
    const add = (word: string, sure: boolean): void => {
      const old = words.get(word);
      if (!old || (!old.sure && sure)) words.set(word, sure ? strong : soft);
    };
    const preds = [
      ...(entry.pred ?? []),
      ...(entry.hada ?? []).map((noun) => stems.hada.map((stem) => noun + stem)),
      ...(entry.deuri ?? []).map((noun) => stems.deuri.map((stem) => noun + stem)),
    ];
    for (const noun of entry.deuri ?? []) for (const ending of endings.deuri) add(noun + ending, true);
    for (const [base, joined, past] of preds) {
      const heads = entry.only?.[base] ?? [""];
      const put = (word: string): void => heads.forEach((head) => add(head + word, true));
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
          if (ending === "") add(heads[0] + word, false); // 「피곤함」처럼 이름말이 되는 꼴은 쉴 때만
          else put(word);
        }
      }
      if (joined !== "") for (const ending of endings.joined) put(joined + ending);
      for (const ending of endings.past) {
        for (const head of heads) add(head + past + ending, !SOFT_ENDINGS.has(ending));
      }
    }
    for (const noun of entry.cop ?? []) for (const ending of endings.noun) add(noun + ending, !SOFT_ENDINGS.has(ending));
    for (const [group, heads] of Object.entries(entry.stems ?? {})) {
      for (const ending of chatEndings[group]) {
        // 「작업 중」「보냈음」「리뷰 부탁」처럼 구절도 이름말로 끝날 수 있다.
        const sure = !SOFT_ENDINGS.has(ending);
        for (const head of heads) add(head + ending, sure);
      }
    }
    for (const word of entry.sure ?? []) add(word, true);
    // 명사형은 펼친 꼴과 겹쳐도 늦게 띄운다.
    for (const word of entry.soft ?? []) words.set(word, soft);
    for (const word of entry.en) add(word, lexicon.enSure.includes(word));
  }
  const groups: Forms["groups"] = new Map();
  for (const [word, form] of words) {
    if (!form.sure || /^[a-z]/u.test(word)) continue;
    const first = FIRST_KEYS[Math.floor((word.charCodeAt(0) - 0xac00) / 28)] ?? keyJamo(word).slice(0, 2);
    const group = groups.get(first);
    if (group) group.push(word);
    else groups.set(first, [word]);
  }
  return { words, groups, expanded: new Map() };
}
let built: Forms | null = null;
/** 처음 쓸 때 한 번만 펼친다: 앱을 켤 때 치르는 값이 없다. */
const forms = (): Forms => (built ??= buildForms());

/** 정확히 맞을 때는 낱자 색인이 필요 없다. 조합·오타 판정에 쓰인 묶음만 표에서 한 번 펼친다. */
function jamoGroup(jamo: string): JamoGroup | undefined {
  const { groups, expanded } = forms();
  const first = jamo.slice(0, 2);
  const group = groups.get(first);
  if (!group) return expanded.get(first);
  const prefixes: string[] = [];
  const fuzzy: JamoGroup["fuzzy"] = new Map();
  for (const word of group) {
    const full = keyJamo(word);
    prefixes.push(full);
    if (full.length >= 9 && word.length >= 4 && /[다요용당]$/u.test(word)) {
      const key = word.slice(0, 2);
      const list = fuzzy.get(key) ?? [];
      list.push({ word, jamo: full });
      fuzzy.set(key, list);
    }
  }
  const result = { prefixes, fuzzy };
  expanded.set(first, result);
  groups.delete(first);
  return result;
}

// ── 낱말 하나 읽기 ──
const JAMO_ONLY = /^[ㄱ-ㅎㅏ-ㅣ]+$/u;
const EDGE = /^[\s\p{P}\p{Sm}\p{Sk}\p{Sc}]+|[\s\p{P}\p{Sm}\p{Sk}\p{Sc}]+$/gu;
/** 영문 구절은 단어 경계를 보존한다. PR·CI처럼 한글 앞에 붙이는 약어만 붙여 쓴 꼴로 찾는다. */
function englishKey(text: string): string {
  const key = text.toLowerCase().replace(EDGE, "").replace(/[ㅋㅎㅠㅜ]{2,}$/u, "").replace(/’/gu, "'");
  return /^(?:pr|ci|ai가)\s*[가-힣]/u.test(key) ? key.replace(/\s+/gu, "") : key.replace(/\s+/gu, " ");
}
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
function findForm(word: string, isTag: IsTag): (Form & { source?: string }) | null {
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
    if (found) return { ...found, source: short };
  }
  if (isSyllable(short.slice(-1)) && partsOf(short.slice(-1))[2] === FINAL_NG) {
    const source = setFinal(short, 0);
    const found = forms().words.get(source);
    if (found?.sure) return { ...found, source };
  }
  for (const boost of lexicon.boost) {
    if (!short.startsWith(boost) || short.length - boost.length < 2) continue;
    const source = short.slice(boost.length);
    const found = forms().words.get(source);
    if (found?.sure) return { ...found, source };
  }
  const half = short.slice(0, short.length / 2);
  if (short.length >= 4 && short.length % 2 === 0 && half === short.slice(short.length / 2)) {
    const found = forms().words.get(half);
    if (found) return { meaning: found.meaning, sure: true, source: half };
  }
  return null;
}

const fixTypos = (word: string): string => lexicon.typos.reduce((fixed, [wrong, right]) => fixed.split(wrong).join(right), word);

/** 아직 치는 중인 낱말인가. 앞의 세기 말(개웃기ㄴ → 웃긴다)도 떼고 본다. */
function isPrefix(word: string): boolean {
  const jamo = keyJamo(word);
  const bucket = jamoGroup(jamo)?.prefixes;
  return bucket?.some((full) => full.length > jamo.length && full.startsWith(jamo)) ?? false;
}

function isGrowing(word: string): boolean {
  return isPrefix(word) || lexicon.boost.some((boost) => word.length > boost.length && word.startsWith(boost) && isPrefix(word.slice(boost.length)));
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
const wordOf = ({ meaning, sure }: Form, keyword: string, composing = false): ExpressionSuggestWord => ({ meaning, sure, keyword, composing });

/** 표로 읽기. `finished`: 뒤에 띄어쓰기가 왔거나 손이 쉬었다. */
function readByTable(raw: string, isTag: IsTag, finished: boolean): Reading {
  const word = raw.toLowerCase().replace(EDGE, "");
  const { words } = forms();
  if (word === "") return /^;{2,}$/u.test(raw) && words.has(";;") ? wordOf(words.get(";;") as Form, ";;") : null;
  // 영문은 대소문자와 양끝 부호, 뒤의 웃음·눈물만 허용한다. 반복·세기 말·오타 보정은 하지 않는다.
  if (/[a-z]/u.test(word)) {
    const exact = englishKey(word);
    const form = words.get(exact);
    return form ? wordOf(form, exact) : null;
  }
  if (JAMO_ONLY.test(word)) {
    const folded = words.has(word) ? word : foldJamo(word);
    const form = plainForm(folded, isTag);
    return form ? wordOf(form, folded) : word.length < 2 ? "pending" : null;
  }
  // 자음으로 시작하는 등록어(ㄱㄱ요)는 앞의 자음을 떼기 전에 본다.
  const exact = words.get(word);
  if (exact) return wordOf({ ...exact, sure: exact.sure || /[!~♡♥]$/u.test(raw) }, word);
  const lead = /^([ㄱ-ㅎㅏ-ㅣ]{2,})(.+)$/u.exec(word);
  const tail = /^(.*?[^ㄱ-ㅎㅏ-ㅣ])([ㄱ-ㅎㅏ-ㅣ]+)$/u.exec(word);
  const body = fixTypos((tail?.[1] ?? lead?.[2] ?? word).replace(/(.)\1{2,}/gu, "$1$1").replace(/[\p{P}\p{Sm}\ufe0f]/gu, ""));
  const form = findForm(body, isTag);
  // 「갈게요오」처럼 늘여 써도 단독 답변의 경계는 원래 낱말로 판단한다.
  const keyword = form?.source && STANDALONE.has(form.source) ? form.source : body;
  if (tail) {
    const folded = foldJamo(tail[2]);
    if (form) {
      if (folded.length >= 2 || /^[ㅏ-ㅣ]$/u.test(folded)) return wordOf({ ...form, sure: true }, keyword);
      return wordOf(form, keyword, form.sure || !finished);
    }
    const run = folded.length >= 2 ? words.get(folded) : undefined;
    if (run) return wordOf(run, folded);
    return isGrowing(word) ? "pending" : null;
  }
  if (form) return wordOf({ ...form, sure: form.sure || /[!~♡♥]$/u.test(raw) }, keyword);
  // 붙여 쓴 앞 자음만 떼어 맞추지 않는다(ㅋㅋ오톡, ㅅㄱ표시).
  if (lead) return null;
  // 이어지는 말끝을 한 타 차이로 고쳐 읽지 않는다(피곤한데 → 피곤한다).
  if (finished && body.length >= 4 && !/(?:[데고는은던]|나요|까요|가요|니까)$/u.test(body)) {
    const jamo = keyJamo(body);
    const near = jamoGroup(jamo)?.fuzzy.get(body.slice(0, 2))?.find((entry) => isNear(jamo, entry.jamo));
    if (near) return wordOf(words.get(near.word)!, near.word);
  }
  return isGrowing(body) ? "pending" : null;
}

/** 지금 규칙(`canonicalKeyword`)으로 꼬리표·이름과 똑같으면 표가 모르는 낱말도 맞는다. */
function readWord(raw: string, isTag: IsTag, finished: boolean): Reading {
  const asked = askedForm(raw);
  if (asked) return wordOf({ meaning: asked.meaning, sure: false }, asked.keyword);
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
  /** 맞은 말이 차지하는 낱말들: 첫 낱말과 마지막 낱말(0부터). 앞말과 붙여 읽었으면(회의 중이에요) 둘이 다르다. */
  span: readonly [number, number];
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
  const after = text.slice(cut);
  const rest = blank ? "" : (/^\S+/u.exec(after)?.[0] ?? "").normalize("NFC");
  const words = (head + rest).split(/\s+/u).filter(Boolean);
  const at = Math.max(0, words.length - 1);
  const raw = words[at] ?? "";
  const answer = (word: Reading, from = at, to = at): ExpressionSuggestReading => ({ at, span: [from, to], word, raw, blank });
  if (raw === "" || (head.match(/`/gu)?.length ?? 0) % 2 === 1 || /^[@#:/]|:\/\/|\w\.\w/u.test(raw)) return answer(null);

  const { isTag } = index;
  const { words: known } = forms();
  const before = at > 0 ? words[at - 1] : "";
  const joined = at > 0 ? (before + raw).replace(EDGE, "") : "";
  // 짧은 글 전체(「회의 중」)도 맞춰 보는 것은 지금 화면의 규칙 그대로다.
  const short = text.length <= SHORT_TEXT ? normalizeKeyword(text) : "";
  const whole = [...short].length <= EXPRESSION_SUGGEST_WHOLE_TEXT_MAX ? canonicalKeyword(short) : "";
  // 문장 끝의 평범한 서술·질문(뉴스 봤어요?, 로그인이 안 돼요)은 단독 답변일 때만 읽는다.
  // 짧은 글 전체와 같은 꼬리표는 보존한다. 마지막 말만 같은 꼬리표로 이 제한을 풀지 않는다.
  const hasFollowing = blank ? /\S/u.test(after) : /^\S*\s+\S/u.test(after);
  const reject = (word: ExpressionSuggestWord, start: number): boolean => {
    if (word.meaning === "fine" && /[?？]/u.test(raw)) return true;
    if (!start && !hasFollowing) return false;
    return (STANDALONE.has(word.keyword) || MEANINGS[word.meaning]?.standalone === true) && !isTag(whole);
  };
  const last = at + (hasFollowing ? after.slice(blank ? 0 : (/^\S*/u.exec(after)?.[0].length ?? 0)).split(/\s+/u).filter(Boolean).length : 0);
  /** 꼬리표와 대 볼 꼴은 긴 것부터 고른다: 글 전체 → 앞말과 붙인 것 → 낱말. 뜻은 읽은 그대로다. */
  const found = (word: ExpressionSuggestWord, from = at): ExpressionSuggestReading => {
    if (askedForm(raw)) return answer(word);
    const keys = [whole, canonicalKeyword(joined), canonicalKeyword(raw)];
    const hit = keys.findIndex((key) => key !== "" && isTag(key));
    if (hit < 0) return answer(word, from);
    const keyword = keys[hit];
    // 낱말 하나로도 같은 꼴이면 그 낱말만 맞은 것이다(한 낱말짜리 글의 「글 전체」).
    if (keyword === keys[2]) return answer({ ...word, keyword }, from);
    return hit === 0 ? answer({ ...word, keyword }, 0, last) : answer({ ...word, keyword }, Math.min(from, at - 1));
  };
  // 영어 구절은 짧은 답변 전체만 대 본다. 공백을 없애면 「o k」까지 「ok」로 읽게 된다.
  if (at > 0 && !hasFollowing && text.length <= SHORT_TEXT && /[a-z]/iu.test(raw) && !/^[@#:/]/u.test(words[0])) {
    const phrase = englishKey(text);
    const pair = known.get(phrase);
    if (pair) return found(wordOf(pair, phrase), 0);
  }
  // 긴 구절이 먼저다(생일 축하해, 사실 안 괜찮아, 새해 복 많이 받으세요).
  // 앞뒤 낱말을 무작정 합쳐 영단어·주소·멘션을 만들지 않는다.
  if (at > 0 && !/[a-z]/iu.test(raw)) {
    const tail = /[ㅋㅎㅠㅜ]{2,}$/u;
    let phrase = raw.replace(EDGE, "").replace(tail, "");
    let match: ExpressionSuggestWord | undefined;
    let matchStart = at;
    for (let start = at - 1; phrase !== "" && start >= Math.max(0, at - 4); start -= 1) {
      const part = words[start];
      if (!/^(?:[가-힣ㄱ-ㅎ]+|[0-9]+분[가-힣]*|pr|ci|ai가)$/iu.test(part)) break;
      phrase = part.toLowerCase() + phrase;
      const pair = known.get(phrase) ?? known.get(fixTypos(phrase));
      if (pair && !lexicon.negate.includes(words[start - 1])) {
        matchStart = start;
        match = wordOf({ ...pair, sure: pair.sure || tail.test(raw) }, phrase);
      }
    }
    if (match) {
      if (reject(match, matchStart)) return answer(null);
      // 「안 괜찮아」에 「괜찮아」 그림이 섞이지 않게 구절 자체의 꼬리표만 대 본다.
      const own = canonicalKeyword(match.keyword);
      if (whole && whole !== own && isTag(whole)) return answer({ ...match, keyword: whole }, 0, last);
      return answer(isTag(own) ? { ...match, keyword: own } : match, matchStart);
    }
  }
  const negated = lexicon.negate.includes(before);
  let word = readWord(raw, isTag, finished || blank);
  if (word && word !== "pending" && (negated || reject(word, at))) word = null;
  if (word === null && !blank && joined !== "" && isPrefix(joined)) word = "pending";
  if (word !== null && word !== "pending") return found(word);
  return whole !== "" && isTag(whole) ? answer(wordOf({ meaning: known.get(whole)?.meaning ?? tagMeaning(whole), sure: false }, whole), 0, last) : answer(word);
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
  /** §12 L9. 같은 앞머리가 둘 이상인 실제 세트만 센다. */
  setById: ReadonlyMap<string, string>;
}

/** 세트 작성자가 적은 뜻 열쇠, 또는 표의 낱말로 읽히는 꼬리표. 모르는 말은 정확히 맞추기만 한다. */
export function expressionMeaningForTag(tag: string): string | null {
  const key = tag.trim().toLowerCase();
  if (Object.hasOwn(MEANINGS, key)) return key;
  const asked = askedForm(tag);
  if (asked) return asked.meaning;
  if (/[a-z]/u.test(key)) return forms().words.get(englishKey(key))?.meaning ?? null;
  const normalized = normalizeKeyword(tag);
  const plain = JAMO_ONLY.test(normalized) ? foldJamo(normalized) : normalized;
  const { words } = forms();
  const body = plain.replace(/[ㅋㅎㅠㅜ]{2,}$/u, "");
  return (words.get(key) ?? words.get(plain) ?? words.get(canonicalKeyword(tag)) ?? words.get(fixTypos(body)))?.meaning ?? null;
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
    // 되묻는 그림(「네?」)은 꼬리표에 「ㅇㅋ」가 있어도 대답의 뜻으로는 서지 않는다. 그 꼬리표를 그대로 치면 선다.
    const asks = labels.some(([label]) => askedForm(label) !== null);
    for (const [label, tier] of labels) {
      const asked = askedForm(label);
      const normalized = normalizeKeyword(label);
      const plain = JAMO_ONLY.test(normalized) ? foldJamo(normalized) : normalized;
      const canonical = canonicalKeyword(label);
      for (const keyword of asked ? [asked.keyword] : new Set([canonical, plain])) {
        if (keyword === "") continue;
        const hits = byKeyword.get(keyword) ?? new Map<string, number>();
        hits.set(item.id, Math.min(tier, hits.get(item.id) ?? tier));
        byKeyword.set(keyword, hits);
      }
      const meaning = expressionMeaningForTag(label);
      if (meaning === null || (asks && !asked && meaning === ANSWER)) continue;
      const same = byMeaning.get(meaning) ?? new Set<string>();
      same.add(item.id);
      byMeaning.set(meaning, same);
    }
  }
  const setById = new Map<string, string>();
  for (const group of groupExpressionSets([...items.values()]).sets) {
    for (const item of group.items) setById.set(item.id, group.prefix);
  }
  return { isTag: (keyword) => byKeyword.has(keyword), items, byKeyword, byMeaning, setById };
}

/** 순서를 정하는 것들. 모두 순서만 바꾸고, 맞지 않는 그림을 채워 넣지 않는다. */
export interface ExpressionSuggestUse {
  /** 이 대화에서 그 뜻으로 고른 그림의 id(뜻 → 최근에 고른 것이 앞). */
  picked?: Readonly<Record<string, readonly string[]>>;
  /** 최근 쓴 그림의 id, 가장 최근 것이 앞. */
  recent?: readonly string[];
  favorites?: readonly string[];
}

type MatchWord = Pick<ExpressionSuggestWord, "meaning" | "keyword">;

/** 이웃 후보는 따로 줄을 세워 최근·즐겨찾기로도 정확한 뜻을 앞지를 수 없다. */
function ranked<T extends ExpressionSuggestCandidate>(
  index: ExpressionSuggestIndex<T>, tiers: ReadonlyMap<string, number>, meaning: string, use: ExpressionSuggestUse,
): T[] {
  const place = (list: readonly string[] | undefined, id: string): number => {
    const at = list?.indexOf(id) ?? -1;
    return at < 0 ? Number.MAX_SAFE_INTEGER : at;
  };
  const picked = use.picked?.[meaning];
  return [...tiers]
    .flatMap(([id, tier]) => {
      const item = index.items.get(id);
      return item ? [{ item, tier, picked: place(picked, id), recent: place(use.recent, id), favorite: use.favorites?.includes(id) ? 0 : 1 }] : [];
    })
    .sort((a, b) => a.picked - b.picked || a.tier - b.tier || a.recent - b.recent || a.favorite - b.favorite ||
      a.item.name.localeCompare(b.item.name, "en") || a.item.id.localeCompare(b.item.id, "en"))
    .map((hit) => hit.item);
}

const NEIGHBOR_LIMIT = 2;
const PER_SET = 2;
/** 여섯째부터의 목록이 담는 수. 줄이 다섯 칸씩 넘기므로 처음 다섯을 더해 여섯 묶음이다. */
export const EXPRESSION_SUGGEST_MORE_LIMIT = EXPRESSION_SUGGEST_LIMIT * 5;

interface LineOptions<T> {
  previous?: readonly T[];
  muted?: readonly string[];
  exactOnly?: boolean;
}

/**
 * 새 낱말 → 앞 낱말 → 새 낱말의 이웃. 합친 줄 하나에 세트 상한과 GIF 섞기를 적용한다.
 * `more` 는 여섯째부터다: 뜻이 같은데 다섯 칸에 못 든 그림을 같은 차례로 잇는다. 이웃은 넣지 않는다.
 */
export function expressionSuggestLine<T extends ExpressionSuggestCandidate>(
  index: ExpressionSuggestIndex<T>,
  word: MatchWord,
  use: ExpressionSuggestUse,
  { previous = [], muted = [], exactOnly = false }: LineOptions<T> = {},
): { items: T[]; directCount: number; more: T[] } {
  const tiers = new Map<string, number>(index.byKeyword.get(word.keyword) ?? []);
  // `#꼬리표` 로 읽은 낱말은 그 꼬리표의 그림이 같은 뜻이다.
  const same = word.meaning.startsWith("#") ? index.byKeyword.get(word.meaning.slice(1))?.keys() : index.byMeaning.get(word.meaning);
  for (const id of same ?? []) if (!tiers.has(id)) tiers.set(id, TIER_MEANING);
  const nearby = new Map<string, number>();
  if (!exactOnly && Object.hasOwn(MEANINGS, word.meaning)) {
    for (const neighbor of MEANINGS[word.meaning].neighbors) {
      if (muted.includes(neighbor)) continue;
      for (const id of index.byMeaning.get(neighbor) ?? []) if (!tiers.has(id)) nearby.set(id, TIER_MEANING);
    }
  }
  if (!tiers.size && !nearby.size) return { items: [], directCount: 0, more: [] };

  const direct = ranked(index, tiers, word.meaning, use);
  for (const item of previous) {
    if (!tiers.has(item.id)) direct.push(item);
    nearby.delete(item.id);
  }
  const neighbors = ranked(index, nearby, word.meaning, use);
  const prefixes = new Set([...direct, ...neighbors].map((item) => index.setById.get(item.id)));
  prefixes.delete(undefined);
  const counts = new Map<string, number>();
  const items: T[] = [];
  const moving = (item: T) => item.media?.large.mime === "image/gif";

  const take = (candidates: T[], limit: number) => {
    const start = items.length;
    for (const item of candidates) {
      const prefix = index.setById.get(item.id);
      const full = prefix !== undefined && prefixes.size > 1 && (counts.get(prefix) ?? 0) >= PER_SET;
      if (!full && items.length < limit) {
        items.push(item);
        if (prefix) counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
        continue;
      }
      // 한 종류뿐일 때만 같은 등급의 가장 뒤 한 칸을 바꾼다. 세트가 꽉 찼으면 그 세트 안에서만 교체한다.
      if (items.length < 2 || items.some((other) => moving(other) === moving(item))) continue;
      for (let i = items.length - 1; i > 0 && i >= start; i -= 1) {
        const old = index.setById.get(items[i].id);
        if (full && old !== prefix) continue;
        items.splice(i, 1);
        items.push(item);
        if (old) counts.set(old, (counts.get(old) ?? 0) - 1);
        if (prefix) counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
        break;
      }
    }
  };
  take(direct, EXPRESSION_SUGGEST_LIMIT);
  const directCount = items.length;
  if (directCount < EXPRESSION_SUGGEST_LIMIT) take(neighbors, Math.min(EXPRESSION_SUGGEST_LIMIT, directCount + NEIGHBOR_LIMIT));
  const more = direct.filter((item) => !items.includes(item)).slice(0, EXPRESSION_SUGGEST_MORE_LIMIT);
  return { items, directCount, more };
}

export function expressionSuggestItems<T extends ExpressionSuggestCandidate>(
  index: ExpressionSuggestIndex<T>, word: MatchWord, use: ExpressionSuggestUse = {},
): T[] {
  return expressionSuggestLine(index, word, use).items;
}

/**
 * 이 그림과 비슷한 그림들(이 그림이 맨 앞)과 그것을 부르는 말. 추천 줄 없이 고른 그림(이모티콘 창에서 고른 것)의 「비슷한 것」이다:
 * 꼬리표에서 처음으로 읽히는 뜻의 그림을 모으고, 읽히는 뜻이 없으면 첫 꼬리표가 같은 그림을 모은다.
 */
export function expressionsLike<T extends ExpressionSuggestCandidate>(
  index: ExpressionSuggestIndex<T>, id: string, use: ExpressionSuggestUse = {},
): { keyword: string; items: T[] } {
  const own = index.items.get(id);
  if (!own) return { keyword: "", items: [] };
  const labels = [...own.tags, own.displayName].filter((label) => label.trim() !== "");
  const label = labels.find((one) => expressionMeaningForTag(one) !== null) ?? labels[0] ?? own.name;
  const keyword = canonicalKeyword(label);
  const line = expressionSuggestLine(index, { meaning: expressionMeaningForTag(label) ?? tagMeaning(keyword), keyword }, use, { exactOnly: true });
  return { keyword: label, items: [own, ...[...line.items, ...line.more].filter((item) => item.id !== id)] };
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
  return read === null || read === "pending" ? [] : expressionSuggestLine(index, read, {}, { exactOnly: true }).items;
}

/** 새로 만들 이모티콘의 꼬리표 제안: 이름 그대로가 앞이고, 낱말표가 아는 뜻이면 그 말의 다른 꼴이 뒤따른다. */
export function expressionTagsForName(name: string, max: number = EXPRESSION_SUGGEST_LIMIT): string[] {
  const own = name.normalize("NFC").replace(/\s+/gu, "");
  const form = askedForm(own) ?? findForm(normalizeKeyword(own), () => false);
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

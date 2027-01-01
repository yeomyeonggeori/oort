// 비슷하게 들린 이름 권하기 (#8098, ADR-0232 증보 2의 8). 함께 쓰는 사람 · 에이전트 · 채널의 이름을 이 기기 안에서만 견준다.
// 권하기만 한다: 글을 고치는 것은 사람이 누를 때뿐이다.
//
// 한 낱말을 「이름 + 뒤에 붙는 말(님 · 한테 · 이 …)」로 갈라, 이름 몫의 소리를 자모로 견준다. 소리가 가까운 자모(ㅇ과 ㅎ, ㅗ와 ㅓ)는 덜 다르고
// 받침 하나가 더 들린 것은 반쯤 다르다. 붙는 말이 표에 없으면 이름으로 보지 않는다: 「코미디언」은 「코메토」가 아니다.

export interface NamedOne {
  id: string;
  name: string;
}

export interface NearName<T extends NamedOne = NamedOne> {
  one: T;
  /** 바꿀 글의 자리. */
  from: number;
  to: number;
  /** 들린 그대로(「서한님이」). */
  heard: string;
  /** 권하는 글(「서아 님이」). */
  text: string;
}

const LEADS = [..."ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ"];
const VOWELS = [..."ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ"];
const TAILS = ["", ..."ㄱㄲㄳㄴㄵㄶㄷㄹㄺㄻㄼㄽㄾㄿㅀㅁㅂㅄㅅㅆㅇㅈㅊㅋㅌㅍㅎ"];
const NEAR_LEADS = ["ㄱㄲㅋ", "ㄷㄸㅌ", "ㅂㅃㅍ", "ㅈㅉㅊ", "ㅅㅆ", "ㅇㅎ"];
const NEAR_VOWELS = ["ㅐㅔㅒㅖ", "ㅣㅔㅐ", "ㅗㅓ", "ㅗㅜ", "ㅡㅜ", "ㅡㅓ", "ㅏㅑ", "ㅓㅕ", "ㅜㅠ", "ㅗㅛ", "ㅙㅚㅞ", "ㅣㅟㅢ"];

/** 이름 뒤에 붙는 말. 앞 글자의 받침에 따라 바뀌는 것은 짝을 함께 적는다. */
const PAIRS: readonly (readonly [withTail: string, withoutTail: string])[] = [
  ["은", "는"], ["이", "가"], ["을", "를"], ["과", "와"], ["아", "야"], ["이랑", "랑"], ["으로", "로"], ["이나", "나"],
];
const ENDS = [
  "", "한테", "한테서", "에게", "에게서", "께", "께서", "의", "도", "만", "에", "에서", "에도", "까지", "부터", "보다", "하고", "처럼",
];
const HONORIFICS = ["님", "씨"];

/**
 * 다른 정도가 이보다 크면 권하지 않는다(한 글자가 통째로 다르면 1). 두 글자 이름은 보통 낱말과 쉽게 가까워지므로(「정리하고」와 「졸리」) 더 닮아야
 * 하고, 뒤에 「님」이나 「씨」가 붙었으면 이름이라고 보고 늦춘다.
 */
const FAR = 0.24;
const FAR_SHORT = 0.16;

interface Sound {
  lead: number;
  vowel: number;
  tail: number;
}

function soundOf(char: string): Sound | null {
  const at = char.charCodeAt(0) - 0xac00;
  return at < 0 || at >= 11_172 ? null : { lead: Math.floor(at / 588), vowel: Math.floor((at % 588) / 28), tail: at % 28 };
}

const together = (groups: readonly string[], a: string, b: string) => groups.some((group) => group.includes(a) && group.includes(b));

function syllableDistance(a: Sound, b: Sound): number {
  const lead = a.lead === b.lead ? 0 : together(NEAR_LEADS, LEADS[a.lead], LEADS[b.lead]) ? 0.12 : 0.5;
  const vowel = a.vowel === b.vowel ? 0 : together(NEAR_VOWELS, VOWELS[a.vowel], VOWELS[b.vowel]) ? 0.2 : 0.55;
  const tail = a.tail === b.tail ? 0 : TAILS[a.tail] === "" || TAILS[b.tail] === "" ? 0.25 : 0.2;
  return Math.min(1, lead + vowel + tail);
}

/** 글자 수가 같은 두 말의 다른 정도(0은 같음). 한글이 아닌 글자가 있으면 견주지 않는다. */
function distance(heard: string, name: string): number {
  const [a, b] = [[...heard], [...name]];
  if (a.length !== b.length) return Infinity;
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) {
    const [x, y] = [soundOf(a[i]), soundOf(b[i])];
    if (x === null || y === null) return Infinity;
    sum += syllableDistance(x, y);
  }
  return sum / a.length;
}

const endsWithTail = (word: string): boolean => (soundOf([...word].at(-1) ?? "")?.tail ?? 0) !== 0;

/** 붙는 말을 새 이름에 맞춘다(「서한은」 → 「서아는」). 이름에 붙는 말이 아니면 `null`이다. */
function ending(rest: string, name: string): string | null {
  const honorific = HONORIFICS.find((word) => rest.startsWith(word));
  if (honorific !== undefined) {
    const after = ending(rest.slice(honorific.length), honorific);
    return after === null ? null : ` ${honorific}${after}`;
  }
  if (ENDS.includes(rest)) return rest;
  const pair = PAIRS.find((both) => both.includes(rest));
  return pair === undefined ? null : pair[endsWithTail(name) ? 0 : 1];
}

/**
 * 말한 글(`from`부터 `to`까지)에서 이름과 비슷하게 들린 첫 낱말. 이미 누군가의 이름인 낱말과 `kept`(그대로 두기로 한 낱말)는 건너뛴다.
 */
export function nearName<T extends NamedOne>(
  value: string,
  range: { from: number; to: number },
  ones: readonly T[],
  kept: ReadonlySet<string> = new Set()
): NearName<T> | null {
  // 두 글자부터다: 한 글자 이름은 거의 모든 낱말과 비슷하다.
  const names = ones.flatMap((one) => {
    const name = one.name.trim();
    return [...name].length >= 2 && [...name].every((char) => soundOf(char) !== null) ? [{ one, name }] : [];
  });
  const known = (word: string) => names.some(({ name }) => word.startsWith(name) && ending(word.slice(name.length), name) !== null);
  for (const match of value.slice(range.from, range.to).matchAll(/[가-힣]+/gu)) {
    const word = match[0];
    if (kept.has(word) || known(word)) continue;
    const at = range.from + match.index;
    let best: { far: number; near: NearName<T> } | null = null;
    for (const { one, name } of names) {
      const stem = word.slice(0, name.length);
      const end = stem.length === name.length ? ending(word.slice(name.length), name) : null;
      if (end === null) continue;
      const far = distance(stem, name);
      const limit = name.length > 2 || end.startsWith(" ") ? FAR : FAR_SHORT;
      if (far > 0 && far <= limit && (best === null || far < best.far)) {
        best = { far, near: { one, from: at, to: at + word.length, heard: word, text: name + end } };
      }
    }
    if (best !== null) return best.near;
  }
  return null;
}

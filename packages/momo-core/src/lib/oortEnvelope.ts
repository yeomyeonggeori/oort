// 이 제품이 내는 자격 봉투의 꼴: `momo_<이름>_v<숫자>.<조각>[.<조각>…]` (에이전트 자격 · 연결 값 · 초대 코드 · OAuth 값 ·
// 개발자 연결 · 웹훅 비밀). 접두를 하나씩 적지 않고 꼴로 본다(ADR-0162 증보 18 「가리는 자리」): 목록은 새 자격이 생길 때마다 하나씩
// 모자랐다. 서버의 `momo-wire` `oort_envelope.rs`와 같은 판정이고, 시험이 그 파일의 사례를 읽어 견준다.

const PREFIX = "momo_";
const NAME_CHAR = /[a-z0-9_]/;
const SEGMENT_CHAR = /[A-Za-z0-9_~-]/;
/** 접두 뒤: 이름 하나 이상 + `_v` + 숫자. */
const NAME_AND_VERSION = /^[a-z0-9_]+_v[0-9]+$/;

function skip(text: string, from: number, allowed: RegExp): number {
  let at = from;
  while (at < text.length && allowed.test(text.charAt(at))) at += 1;
  return at;
}

/**
 * `text` 안의 모든 봉투가 선 자리 `[시작, 끝]`. 주소의 `#` 뒤나 낱말 한가운데에서 시작해도 찾는다.
 * 한 번 훑는다: 이름 글자가 이어지는 구간은 끝이 같아서, 첫 시작이 봉투가 아니면 그 안의 다른 시작도 아니다.
 */
export function oortEnvelopes(text: string): [start: number, end: number][] {
  const found: [number, number][] = [];
  let start = text.indexOf(PREFIX);
  while (start !== -1) {
    const nameEnd = skip(text, start, NAME_CHAR);
    let end = nameEnd;
    if (NAME_AND_VERSION.test(text.slice(start + PREFIX.length, nameEnd))) {
      while (text.charAt(end) === ".") {
        const segmentEnd = skip(text, end + 1, SEGMENT_CHAR);
        if (segmentEnd === end + 1) break;
        end = segmentEnd;
      }
    }
    if (end > nameEnd) found.push([start, end]);
    start = text.indexOf(PREFIX, end);
  }
  return found;
}

/** `text` 안의 모든 봉투를 `mark`로 바꾼다. */
export function maskOortEnvelopes(text: string, mark: string): { text: string; count: number } {
  const found = oortEnvelopes(text);
  let out = "";
  let done = 0;
  for (const [start, end] of found) {
    out += text.slice(done, start) + mark;
    done = end;
  }
  return { text: out + text.slice(done), count: found.length };
}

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
 * `text` 안의 모든 봉투를 `mark`로 바꾼다. 주소의 `#` 뒤나 낱말 한가운데에서 시작해도 찾는다.
 * 한 번 훑는다: 이름 글자가 이어지는 구간은 끝이 같아서, 첫 시작이 봉투가 아니면 그 안의 다른 시작도 아니다.
 */
export function maskOortEnvelopes(text: string, mark: string): { text: string; count: number } {
  let out = "";
  let count = 0;
  let done = 0;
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
    if (end > nameEnd) {
      out += text.slice(done, start) + mark;
      count += 1;
      done = end;
    }
    start = text.indexOf(PREFIX, end);
  }
  return { text: out + text.slice(done), count };
}

/** 백분율 글자를 겹친 만큼(세 번까지) 푼다. 찾기에만 쓰고 보여 주지 않는다. */
function unescaped(text: string): string {
  let out = text;
  for (let turn = 0; turn < 3 && out.includes("%"); turn += 1) {
    out = out.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  }
  return out;
}

/** 사람 초대 링크: `join?` 뒤 어디든 `code=` 값이 있다. */
const JOIN_LINK = /join\/?\?(?:.*[?&#])?code=/i;

/**
 * 초대가 든 낱말을 통째로 `mark`로 바꾼다: 사람 초대 링크와, 백분율로 바꿔 쓰거나 대문자가 섞인 oort 자격(자판은 문장의 첫 글자를 대문자로
 * 바꾼다). 서버의 가리개(`momo_wire::invite_link::mask_links`)가 이들을 가리는 규칙과 같다. 원문을 받은 화면이 글의 사본(OS 알림)을 만들 때 쓴다.
 */
export function maskInviteWords(text: string, mark: string): string {
  return text.replace(/\S+/g, (word) => {
    const plain = unescaped(word);
    const hidden = JOIN_LINK.test(plain) || maskOortEnvelopes(plain.toLowerCase(), "").count > 0;
    return hidden ? mark : word;
  });
}

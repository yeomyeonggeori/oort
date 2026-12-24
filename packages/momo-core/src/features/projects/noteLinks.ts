// =============================================================================
// 넘김 쪽지의 「결과물」에서 열 수 있는 주소 (#8202, ADR-0236 D8). 서버는 결과물의 주소를 업무 링크와 같은 검사로 받는다(`work_item_links.rs`
// `parse_link_url` · `work_item_steps.rs` `names_only_links`). 화면은 그 검사를 여기서 한 번 더 하고, 지난 것만 연다. 나머지 글자는 쓴 그대로
// 일반 글자다.
//
// **`new URL()`로 가르지 않는다.** 그것은 `GitHub.com` · `:443` · `..` · `%2e%2e`를 지날 수 있는 꼴로 고쳐 준다. 서버처럼 글자를 그대로 본다.
// 웹과 폰이 함께 쓴다.
// =============================================================================

const URL_MAX = 512;
/** 서버의 `char::is_whitespace`와 같은 글자들. `\s`는 U+0085를 빼고 U+FEFF를 더해서 쓰지 않는다. */
const SPACE = /([\t-\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+)/;
const isControl = (c: string) => { const n = c.codePointAt(0)!; return n < 0x20 || (n >= 0x7f && n < 0xa0); };

/** 주소의 한 칸: 퍼센트를 풀고 나서 본다. 푼 글자가 영문 · 숫자 · `. _ ~ -`뿐이고 점만으로 된 칸이 아니어야 한다. */
function segmentOf(raw: string): string | null {
  if (/%(?![0-9a-fA-F]{2})/.test(raw)) return null;
  const plain = raw.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return /^[A-Za-z0-9._~-]+$/.test(plain) && plain !== "." && plain !== ".." ? plain : null;
}

/** 업무 링크로 받아들이는 주소의 정한 꼴. 서버가 거절할 주소면 null이다. */
export function workLinkUrl(raw: string): string | null {
  if ([...raw].length > URL_MAX || SPACE.test(raw) || [...raw].some(isControl) || !raw.startsWith("https://")) return null;
  const rest = raw.slice("https://".length).split(/[#?]/)[0]!;
  const slash = rest.indexOf("/");
  if (slash < 0) return null;
  const host = rest.slice(0, slash);
  const path = rest.slice(slash + 1);
  if (path.includes("//")) return null;
  const parts = path.split("/").filter((p) => p !== "").map(segmentOf);
  if (parts.some((p) => p === null)) return null;
  const at = parts as string[];
  let keep = 0;
  if (host === "github.com" && at.length >= 4) {
    if ((at[2] === "pull" || at[2] === "issues") && /^[0-9]+$/.test(at[3]!)) keep = 4;
    else if (at[2] === "commit" && /^[0-9a-fA-F]+$/.test(at[3]!)) keep = 4;
    else if (at[2] === "tree") keep = at.length;
    else if (at[2] === "releases" && at[3] === "tag" && at.length >= 5) keep = 5;
    // 주인과 저장소의 이름, 커밋의 번호는 크고 작은 글자를 가리지 않는다. 가지와 판의 이름은 가린다.
    const lower = at[2] === "commit" ? 4 : 2;
    for (let i = 0; i < lower; i += 1) at[i] = at[i]!.toLowerCase();
  } else if (host === "linear.app" && at.length >= 3 && at[1] === "issue") keep = 3;
  return keep === 0 ? null : `https://${host}/${at.slice(0, keep).join("/")}`;
}

export interface NotePiece { text: string; /** 있으면 여는 주소다. */ href?: string }

/** 결과물의 글을 조각으로 가른다. 이어 붙이면 쓴 글 그대로다. 띄어 쓰지 않은 한 낱말에 주소가 둘이면 어느 것도 열지 않는다. */
export function notePieces(text: string): NotePiece[] {
  const pieces: NotePiece[] = [];
  const plain = (words: string) => {
    const last = pieces[pieces.length - 1];
    if (words === "") return;
    if (last !== undefined && last.href === undefined) last.text += words;
    else pieces.push({ text: words });
  };
  for (const word of text.split(SPACE)) {
    const at = word.indexOf("://");
    const start = at < 0 ? 0 : at - /[A-Za-z0-9]*$/.exec(word.slice(0, at))![0].length;
    const address = word.slice(start).replace(/[)\]>,.;"'`」]+$/, "");
    const href = at < 0 || word.indexOf("://", at + 3) >= 0 ? null : workLinkUrl(address);
    if (href === null) plain(word);
    else {
      plain(word.slice(0, start));
      pieces.push({ text: address, href });
      plain(word.slice(start + address.length));
    }
  }
  return pieces;
}

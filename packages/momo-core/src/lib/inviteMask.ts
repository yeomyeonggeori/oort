import type { LocaleService } from "../i18n";
import { oortEnvelopes } from "./oortEnvelope";

// =============================================================================
// 글의 사본에서 초대 코드를 가리는 규칙 (ADR-0243 D12 · I-6, #4253).
//
// 화면이 원문에서 만드는 사본(OS 알림 · 인용 · 받은함의 한 줄)과, 쓰는 중의 링크 미리 보기가 묻는 자리다. 원래 글은 그대로다.
//
// 앱이 초대로 읽는 모양은 모두 가린다: 길이 무엇이든 `code=` 뒤가 초대 코드 모양이면 그 낱말을 통째로 가리고, 같은 코드가 다시 적힌
// 낱말(여섯 줄 글의 「초대 코드」 줄)도 가린다. 서버의 `momo_wire::invite_link`를 단계마다 그대로 옮긴 것이고, 시험이 서버와 같은 사례
// 파일(`invite_link_shapes.json`)로 견준다. 하나를 고치면 둘 다 고친다.
// =============================================================================

/** 붙여 넣기에 딸려 오고 아무도 못 보는 글자. 앱은 이것을 걷고 링크를 읽으므로 가릴 때도 걷고 본다. */
const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;

/** 낱말을 가르는 공백. 서버와 같다: `\s`와 달리 U+FEFF는 들지 않는다. */
const SPACE = "\\t-\\r \\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000";
const WORD = new RegExp(`[^${SPACE}]+`, "g");

/** 다른 낱말에서도 찾아볼 만큼 긴 코드, 그리고 자격으로 볼 만큼 긴 봉투의 몸. 더 짧으면 보통 낱말일 수 있다. */
const CODE_MIN = 16;

/** `code=` 뒤에 초대 코드가 섰다. 서버가 만드는 코드는 22자부터다. 더 긴 이름의 끝(`postcode=`)은 아니다. */
const CODE_PARAM = new RegExp(`(?:^|[^A-Za-z0-9_-])code=[+\\u0085${SPACE}]*([A-Za-z0-9_-]{22,})`, "gi");

/** 무엇이 드러난 코드인가: 사람 초대 링크의 것, oort가 내는 자격(에이전트 초대 코드도)의 것. */
export type InviteCodeKind = "invite" | "credential";
export interface InviteCode {
  kind: InviteCodeKind;
  code: string;
}

/** 이어진 백분율 글자를 푼다. 글자가 되지 못하는 바이트는 하나씩 U+FFFD로 두고 나머지는 읽는다. */
function decoded(run: string): string {
  let out = "";
  for (let at = 0; at < run.length; ) {
    const byte = parseInt(run.slice(at + 1, at + 3), 16);
    const end = at + 3 * (byte < 0x80 ? 1 : byte < 0xe0 ? 2 : byte < 0xf0 ? 3 : 4);
    try {
      out += decodeURIComponent(run.slice(at, end));
      at = end;
    } catch {
      out += "\uFFFD";
      at += 3;
    }
  }
  return out;
}

/** 백분율 글자를 겹친 만큼(세 번까지) 푼다. 찾기에만 쓰고 보여 주지 않는다. */
function unescaped(text: string): string {
  let out = text;
  for (let turn = 0; turn < 3 && out.includes("%"); turn += 1) {
    out = out.replace(/(?:%[0-9a-f]{2})+/gi, decoded);
  }
  return out;
}

/** `join?` 뒤 어디든 `code`가 있으면 그 값. 스스로 초대라고 말하는 주소라서 얼마나 짧든(비었어도) 초대다. */
function joinLinkCode(text: string): string | null {
  const bare = text.search(/join\?/i);
  const from = bare >= 0 ? bare : text.search(/join\/\?/i);
  if (from < 0) return null;
  let code: string | null = null;
  for (const part of text.slice(from).split(/[?&#]/)) {
    if (/^code=/i.test(part)) code = /^[A-Za-z0-9_-]*/.exec(part.slice("code=".length))?.[0] ?? "";
  }
  return code;
}

function addressCodes(text: string): string[] {
  const codes = [...text.matchAll(CODE_PARAM)].map((hit) => hit[1] ?? "");
  const join = joinLinkCode(text);
  return join === null ? codes : [...codes, join];
}

/** 이 낱말의 주소들이 드러내는 초대 코드. 초대가 없으면 비어 있다. */
function linkCodes(word: string): string[] {
  if (!word.includes("%") && !/code=/i.test(word)) return [];
  const text = unescaped(word);
  // 앱이 걷고 읽는 글자는 백분율로도 온다. 걷으면 코드가 뒤엣말과 이어질 수도 있어서 두 가지로 모두 읽는다.
  const read = text.replace(INVISIBLE, "").replace(/[\t\n\r]/g, "");
  return read === text ? addressCodes(text) : [...addressCodes(text), ...addressCodes(read)];
}

/** 이 낱말의 oort 자격들이 드러내는 비밀(마지막 점 뒤). 자판이 대문자로 바꾼 것과 백분율로 바꿔 쓴 것도 본다. */
function credentialCodes(word: string): string[] {
  const read = (text: string) => {
    // 자리가 어긋나지 않게 글자 수가 그대로인 ASCII만 내린다.
    const lower = text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
    return oortEnvelopes(lower).flatMap(([start, end]) => {
      const envelope = text.slice(start, end);
      const body = envelope.slice(envelope.indexOf(".") + 1);
      return body.length >= CODE_MIN ? [body.slice(body.lastIndexOf(".") + 1)] : [];
    });
  };
  return word.includes("%") ? [...read(word), ...read(unescaped(word))] : read(word);
}

function codesOfWord(word: string): InviteCode[] {
  const seen = word.replace(INVISIBLE, "");
  return [
    ...linkCodes(seen).map((code) => ({ kind: "invite" as const, code })),
    ...credentialCodes(seen).map((code) => ({ kind: "credential" as const, code })),
  ];
}

/** 이 넷이 하나도 없는 글에는 코드도 없다. 거의 모든 글이 여기서 끝난다. */
const HINT = /code=|momo_|%|[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/i;

/** 이 글이 드러내는 코드 모두. */
export function inviteCodesIn(text: string): InviteCode[] {
  return HINT.test(text) ? (text.match(WORD) ?? []).flatMap(codesOfWord) : [];
}

/**
 * 초대나 oort 자격이 든 낱말과, 그 코드가 다시 적힌 낱말을 통째로 `mark`로 바꾼다. 공백은 그대로다. `known`은 이 글에는 이제 없지만
 * 원문에 있던 코드다(코드 블록을 걷은 글을 가릴 때).
 */
export function maskInvites(
  text: string,
  mark: (kind: InviteCodeKind) => string,
  known: readonly InviteCode[] = []
): string {
  if (known.length === 0 && !HINT.test(text)) return text;
  const words = (text.match(WORD) ?? []).map(codesOfWord);
  const spelled = [...known, ...words.flat()].filter(({ code }) => code.length >= CODE_MIN);
  let at = 0;
  return text.replace(WORD, (word) => {
    const own = words[at++]?.[0];
    const hidden = own ?? spelled.find(({ code }) => word.replace(INVISIBLE, "").includes(code));
    return hidden === undefined ? word : mark(hidden.kind);
  });
}

/**
 * 사본에서 초대가 있던 자리에 서는 말(「[초대 링크]」)의 사전 키. 한국어로는 서버의 사본(`PLACEHOLDER`)과 글자까지 같고, 다른 언어에서는
 * 그 언어의 말이다.
 */
export const INVITE_MARK_KEY = "common.masked.invite";

/** 화면이 원문에서 만드는 사본 한 조각: 인용, 받은함의 한 줄. */
export function copyWithoutInvites(text: string, formatMessage: LocaleService["formatMessage"]): string {
  return maskInvites(text, () => formatMessage(INVITE_MARK_KEY));
}

/** 이 주소가 초대인가. 링크 미리 보기가 묻는다: 초대는 어느 서버 것이든 카드가 없고, 읽으러 가지도 않는다. `#` 뒤까지 든 주소로 묻는다. */
export function addressIsInvite(address: string): boolean {
  return linkCodes(address.replace(INVISIBLE, "")).length > 0;
}

/** 이 주소가 oort 자격을 드러내는가. 링크 미리 보기가 바깥으로 보낼 주소를 두고 묻는다. */
export function addressHoldsCredential(address: string): boolean {
  return credentialCodes(address).length > 0;
}

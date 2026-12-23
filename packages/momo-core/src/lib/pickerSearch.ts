import { COMPOUND_FINALS, looseTailIncludes } from "../features/channels/nameSearch";
import { koreanInitials } from "../features/expressions/search";

// 고르는 창의 거르기 규칙 (#8146): 글자 그대로 · 덜 친 글자 · 첫소리. 띄어쓰기와 대소문자는 보지 않는다.
//
//   글자 그대로   「결제」 → 간편결제
//   덜 친 글자    「도」 → 도담 · 돌봄, 「결ㅈ」 → 결제. 한글을 짓는 동안 줄이 사라졌다 돌아오지 않는다(`nameSearch.ts`의 규칙)
//   첫소리        「ㄷㄷ」 → 도담. 하나만 치면 낱말의 첫 글자에만 맞는다(「ㄷ」 → 도담, 코덱스는 아니다).
//                 입력기가 두 자음을 하나로 붙여도(ㄱㅅ → ㄳ) 나눠서 본다

/** 겹자음을 두 첫소리로. 나머지 글자는 그대로 둔다. */
const split = (ch: string): string => {
  const pair = COMPOUND_FINALS[ch.codePointAt(0)!];
  return pair ? String.fromCodePoint(...pair) : ch;
};
const fold = (text: string) => text.normalize("NFC").toLowerCase().replace(/\s+/g, "");

export function matchesPickerQuery(query: string, text: string): boolean {
  const q = fold(query);
  if (q === "") return true;
  const t = fold(text);
  if (t.includes(q) || looseTailIncludes(q, t)) return true;
  const initials = Array.from(q, split).join("");
  if (!/^[\u3131-\u314e]+$/.test(initials)) return false;
  return initials.length === 1
    ? text.trim().split(/\s+/).some((word) => koreanInitials(word).startsWith(initials))
    : koreanInitials(t).includes(initials);
}

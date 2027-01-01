import type { MessageRef } from "../../i18n/keys";
import type { HiddenMark } from "./hidden";

// 가린 글의 모양과 말 (ADR-0241 D5). 가린 글이 하나라도 있을 때만 받는 묶음에 든다.

/** 화면 읽기가 읽는 이름: 「신고한 글 보기」 · 「차단한 사람의 글 보기」. 겹쳐 둔 것이 둘 이상일 때만 수가 붙는다. */
export function hiddenOpenLabel(count: number, mark: HiddenMark = "reported"): MessageRef<"moderation.hidden.open" | "moderation.hidden.openBlocked"> {
  return { key: mark === "blocked" ? "moderation.hidden.openBlocked" : "moderation.hidden.open", values: { count } };
}

/** 받침 없는 한글 음절 하나. 사전에 둘 말이 아니라 모양만 빌린 글자다. */
const syllable = (n: number) => String.fromCharCode(0xac00 + (n % 399) * 28);

/**
 * 흐린 무늬의 글자. 뜻이 없고, 진짜 글의 것은 아무것도 담지 않는다: 길이까지 글의 번호에서 나온다(진짜 길이를 쓰면 짧은 글과 긴 글이
 * 갈려 보인다). 같은 글은 늘 같은 무늬다.
 */
export function mistGlyphs(messageId: string): string {
  let seed = 7;
  for (const char of messageId.toLowerCase()) seed = (seed * 31 + char.charCodeAt(0)) % 9973;
  const length = 7 + (seed % 9);
  return Array.from({ length }, (_, i) => (i % 5 === 3 ? " " : syllable(i * 89 + seed))).join("");
}

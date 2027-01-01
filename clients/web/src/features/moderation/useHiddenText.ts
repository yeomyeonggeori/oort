import { useCallback } from "react";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useHiddenVerdict, type Said } from "./hiddenContext";

/** 실행을 시킨 사람. 서버가 알려 줄 때만 있다. */
export const askedBy = (run: { requestedByMemberId?: string } | null | undefined): Said => ({ requesterMemberId: run?.requestedByMemberId });

/**
 * 가린 글에서 뽑은 한 줄(에이전트를 부른 말 · 발췌)은 「가린 글」로 바꾼다(ADR-0241 D5). 어느 글에서 왔는지(번호)를 모르는 줄은 그대로다.
 *
 * 실행은 부른 글을 몰라도(작업 요청) 시킨 사람이 차단한 사람이면 가린다: 그 번호를 `said`로 넣는다.
 *
 * 화면이 아니라 값을 바꾼다: 같은 글이 보이는 글 · 낭독 이름 · 말풍선 도움말(`title`)로 세 번 쓰이는 자리가 많다.
 */
export function useHiddenText(): <T>(messageId: string | null | undefined, text: T, said?: Said) => T | string {
  const verdictOf = useHiddenVerdict();
  const hidden = useFormatMessage()("moderation.hidden.text");
  return useCallback((messageId, text, said) => (verdictOf(messageId, said) === null ? text : hidden), [verdictOf, hidden]);
}

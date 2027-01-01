import { useCallback } from "react";
import type { AgentCardModel } from "@momo/core/features/timeline/agentCardModel";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useHiddenVerdict } from "./hiddenContext";

/**
 * 카드에 따로 실려 온 가린 글의 말과 이름을 비운다 (ADR-0241 D5).
 *
 * 다른 글을 가리키는 카드(글을 고정하자는 제안): 서버가 읽어 적은 쓴 사람 · 쓴 때 · 앞 120자가 줄로 실려 오고, 제안한 까닭에도 그 말이 섞일 수 있다.
 * 줄의 이름은 서버의 글자라 골라 비울 수 없으므로 모두 비우고 「가린 글」 한 줄만 세운다. 그 글로 가는 문(「전문 보기」)과 결정 단추는 그대로라, 가서
 * 펼쳐 보고 정할 수 있다.
 *
 * 도우미가 부탁받아 올린 카드: 부탁한 글의 스레드에 서고 「요청: ○○」을 말한다. 그 첫 글이 가린 글이면 그 줄을 비운다. 정하는 단추는 그대로이고, 첫 글을
 * 펼치면 누구인지 보인다. 부탁한 사람이 내가 차단한 사람일 때도 그 줄만 비운다: 승인은 차단해도 그대로다(D6). 스레드의 답글로 부탁했으면 카드에 부탁한 글의 번호가 없어서, 그 답글만 신고한 때는 여기서 알 수 없다.
 */
export function useMaskCard(): <Card extends AgentCardModel>(card: Card) => Card {
  const verdictOf = useHiddenVerdict();
  const text = useFormatMessage()("moderation.hidden.text");
  return useCallback(
    (card) => {
      if (card.kind !== "approval") return card;
      const { action } = card;
      const asked = card.proposedVia !== undefined && verdictOf(card.rootId, { requesterMemberId: card.proposedVia.requesterId }) !== null;
      const pointed = action !== null && verdictOf(action.messagePreview?.messageId) !== null;
      if (!asked && !pointed) return card;
      return {
        ...card,
        ...(asked && { proposedVia: { kind: "team_ai", requesterId: null, requesterName: null, hidden: true } }),
        ...(pointed && { summary: text, detail: { rows: [], withheld: 0 }, action: { ...action, rows: [], omittedRows: 0, rationale: null } }),
      };
    },
    [verdictOf, text]
  );
}

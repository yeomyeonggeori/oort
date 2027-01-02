import { ApiError } from "../../lib/api";
import type { LocaleService } from "../../i18n/context";
import { takesFinalForm } from "../../lib/koreanParticle";
import { keyCompanyName, fetchProviderKeys, PROVIDER_KEYS_QUERY_KEY, type ProviderKeys } from "../settings/providerKeys";
import type { ExpiryReadCache } from "./keyExpiry";

// 팀 AI 키가 거절됐거나 크레딧이 떨어졌거나 고른 모델이 사라졌을 때, 설치 운영자의 인박스에 서는 한 장(#8099). 키 만료 카드(#8591)와 같은
// 자리 · 같은 길이다. 둘 다 있으면 지금 막힌 것을 먼저 말하고, 고치면 만료가 그 자리에 선다.

/** 눌러서 갈 곳. 웹의 키 화면이 같은 이름을 줄의 id로 쓴다. */
export const KEY_ROW_ANCHOR = "ai-key-";
export const MODEL_CARD_ANCHOR = "ai-models-card-title";
export const KEYS_CARD_ANCHOR = "ai-team-keys-card-title";

export interface KeyAttentionCard {
  readonly title: string;
  readonly action: "aiHub.teamKeys.changeKey" | "aiHub.keyList.pickModel" | "aiHub.keyList.look";
  readonly anchor: string;
}

/** 팀 키 화면과 같은 캐시다. 운영자로 확인된 뒤에만 묻고, 403과 옛 서버의 404는 다시 묻지 않는다. */
export function keyAttentionQuery(cache: ExpiryReadCache, operator: boolean) {
  const error = cache.getQueryState(PROVIDER_KEYS_QUERY_KEY)?.error;
  return {
    queryKey: PROVIDER_KEYS_QUERY_KEY,
    queryFn: fetchProviderKeys,
    enabled: operator && !(error instanceof ApiError && (error.status === 403 || error.status === 404)),
    retry: false,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: "always",
  } as const;
}

/** 키에 관한 카드는 한 장이다. 지금 막힌 것이 만료보다 먼저다. */
export function keyInboxCard(attention: KeyAttentionCard | null, expiryTitle: string | null): KeyAttentionCard | null {
  return attention ?? (expiryTitle === null ? null : { title: expiryTitle, action: "aiHub.teamKeys.changeKey", anchor: KEYS_CARD_ANCHOR });
}

export function keyAttentionCard(formatMessage: LocaleService["formatMessage"], list: ProviderKeys): KeyAttentionCard | null {
  const cards = list.attention.flatMap((one): KeyAttentionCard[] => {
    if (one.kind === "model_gone") {
      const josa = takesFinalForm(one.label) ? "final" : "other";
      return [{ title: formatMessage("inbox.keyAttention.modelGone", { model: one.label, josa }), action: "aiHub.keyList.pickModel", anchor: MODEL_CARD_ANCHOR }];
    }
    const key = list.keys.find((row) => row.id === one.keyId);
    if (!key) return [];
    const title = formatMessage(one.kind === "key_rejected" ? "inbox.keyAttention.rejected" : "inbox.keyAttention.noCredit", { company: keyCompanyName(key) });
    return [{ title, action: "aiHub.teamKeys.changeKey", anchor: `${KEY_ROW_ANCHOR}${key.id}` }];
  });
  if (cards.length < 2) return cards[0] ?? null;
  const keys = cards.every((card) => card.action === "aiHub.teamKeys.changeKey");
  return {
    title: formatMessage(keys ? "inbox.keyAttention.manyKeys" : "inbox.keyAttention.many", { count: cards.length }),
    action: "aiHub.keyList.look",
    anchor: KEYS_CARD_ANCHOR,
  };
}

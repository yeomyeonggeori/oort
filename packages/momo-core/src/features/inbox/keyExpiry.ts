import { fetchProviderChain, fetchProviderLink, type ProviderLink } from "../settings/api";
import { parseProviderChain } from "../settings/chainModel";
import { COMPANY_LABEL, describeKeyExpiry, limitsCompanyOf, type KeyCreditLocale } from "../settings/keyLimits";
import { TEAM_AI_QUERY_KEYS } from "../settings/teamAiStageModel";
import { isOperatorDenied } from "../settings/model";

// 팀 키 화면과 같은 캐시다. 공간 역할과 무관하게 설치 운영자 GET의 답으로만 판단한다.
// 403은 배지·목록이 다시 붙거나 앱으로 돌아와도 재시도하지 않는다.
export interface ExpiryReadCache {
  getQueryState(queryKey: readonly unknown[]): { error: unknown } | undefined;
}

function expiryRead(cache: ExpiryReadCache, queryKey: readonly unknown[], allowed: boolean) {
  return {
    enabled: allowed && !isOperatorDenied(cache.getQueryState(queryKey)?.error),
    retry: false,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: "always",
  } as const;
}

export function expiryLinkQuery(cache: ExpiryReadCache, human: boolean) {
  const queryKey = TEAM_AI_QUERY_KEYS.providerLink;
  return { queryKey, queryFn: fetchProviderLink, ...expiryRead(cache, queryKey, human) };
}

export function expiryChainQuery(cache: ExpiryReadCache, operator: boolean) {
  const queryKey = TEAM_AI_QUERY_KEYS.providerLinkChain;
  return { queryKey, queryFn: fetchProviderChain, ...expiryRead(cache, queryKey, operator) };
}

/** 기본 키는 교체 직후에도 link가 정본이다. chain의 0번에 옛 날짜가 남아도 되살리지 않는다. */
export function keyExpiryTitle(
  link: Pick<ProviderLink, "baseUrl" | "keyExpiresAtMs">,
  chain: unknown,
  nowMs: number,
  locale: KeyCreditLocale
): string | null {
  const entries = parseProviderChain(chain)?.entries ?? [];
  const keys = [link, ...entries.filter(entry => entry.position > 0 && entry.enabled)];
  const due = keys.flatMap(key => {
    const expires = key.keyExpiresAtMs;
    if (typeof expires !== "number" || !Number.isFinite(new Date(expires).getTime())) return [];
    const view = describeKeyExpiry(expires, nowMs, locale);
    return view && view.kind !== "later" ? [{ view, baseUrl: key.baseUrl }] : [];
  });
  if (!due.length) return null;
  if (due.length > 1) {
    const expired = due.filter(key => key.view.kind === "expired").length;
    if (expired === 0) return locale.formatMessage("inbox.keyExpiry.many", { count: due.length });
    if (expired === due.length) return locale.formatMessage("inbox.keyExpiry.manyExpired", { count: expired });
    return locale.formatMessage("inbox.keyExpiry.mixed", { expired, soon: due.length - expired });
  }

  const { view, baseUrl } = due[0];
  const known = limitsCompanyOf(baseUrl);
  const company = known ? COMPANY_LABEL[known] : locale.formatMessage("inbox.keyExpiry.team");
  if (view.kind === "expired") return locale.formatMessage("inbox.keyExpiry.expired", { company });
  if (view.kind === "today") return locale.formatMessage("inbox.keyExpiry.today", { company });
  return view.days === undefined ? null : locale.formatMessage("inbox.keyExpiry.soon", { company, days: view.days });
}

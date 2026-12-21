import type { LocaleService } from "../../i18n/context";
import type { PlainMessageKey } from "../../i18n/keys";

// =============================================================================
// 팀 AI 키(provider_link)의 진단 줄을 사전 문장으로 (#7281, #7248 화면 몫).
//
// 서버의 `GET /v1/provider/link` `diagnostics[]`는 코드가 아니라 영어 운영 문장이다. 그 문장이
// 곧 계약이다(momo-settings `ProviderConfig::validation_errors` · momo-server `provider_link.rs`의
// 상수). 그래서 이 표는 **문장 그대로**를 열쇠로 쓴다. 화면은 서버 문장을 내지 않는다: 아는 문장은
// 사전 문장으로, 모르는 문장은 모두 합쳐 일반 문장 한 줄로.
// 서버 응답 모양은 바꾸지 않는다(#7281 범위 밖).
// =============================================================================

/** 서버 진단 문장(정확히 같은 글자) → 사전 열쇠. Rust의 `\` 줄 이음은 빈칸 하나로 붙는다. */
export const PROVIDER_LINK_DIAGNOSTIC_KEYS: Readonly<Record<string, PlainMessageKey>> = Object.freeze({
  "HERMES_BASE_URL is missing": "aiHub.linkDiagnostic.baseUrlMissing",
  "HERMES_BASE_URL must be an absolute HTTP(S) URL": "aiHub.linkDiagnostic.baseUrlInvalid",
  "HERMES_BASE_URL must use https:// unless AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK=1 targets localhost/127.0.0.1 in local mode":
    "aiHub.linkDiagnostic.httpsRequired",
  "AGENT_PROVIDER_LOCAL_HOSTS matches exact hosts only (no wildcard or suffix)":
    "aiHub.linkDiagnostic.localHostsExact",
  "HERMES_BASE_URL must use http:// or https://": "aiHub.linkDiagnostic.schemeInvalid",
  "HERMES_BASE_URL must not point at mock-hermes for external-hermes": "aiHub.linkDiagnostic.mockHost",
  "HERMES_BASE_URL must not point at localhost for external-hermes unless AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK=1 in local mode":
    "aiHub.linkDiagnostic.localhost",
  "HERMES_API_KEY is missing": "aiHub.linkDiagnostic.keyMissing",
  "HERMES_API_KEY uses a placeholder/dev value": "aiHub.linkDiagnostic.keyPlaceholder",
  "model vault envelope unreadable": "aiHub.linkDiagnostic.vaultUnreadable",
  "model vault masked state not recorded": "aiHub.linkDiagnostic.maskMissing",
});

/** 표에 없는 진단(새 서버 문장 · 문자열이 아닌 값)의 일반 문장. 몇 개가 와도 한 줄이다. */
export const PROVIDER_LINK_DIAGNOSTIC_UNKNOWN_KEY: PlainMessageKey = "aiHub.linkDiagnostic.unknown";

/**
 * 와이어의 `diagnostics` 값 → 보일 사전 열쇠들(서버 차례, 같은 열쇠는 한 번). 배열이 아니면 빈 목록이다.
 * 빈 문자열 · 문자열이 아닌 값도 「모르는 진단」이다: 서버가 무언가를 보냈으니 숨기지 않는다.
 */
export function providerLinkDiagnosticKeys(diagnostics: unknown): PlainMessageKey[] {
  if (!Array.isArray(diagnostics)) return [];
  const keys: PlainMessageKey[] = [];
  for (const line of diagnostics) {
    const key =
      (typeof line === "string" && Object.hasOwn(PROVIDER_LINK_DIAGNOSTIC_KEYS, line)
        ? PROVIDER_LINK_DIAGNOSTIC_KEYS[line]
        : undefined) ?? PROVIDER_LINK_DIAGNOSTIC_UNKNOWN_KEY;
    if (!keys.includes(key)) keys.push(key);
  }
  return keys;
}

/** 보일 진단 문장들(화면이 그리는 언어로). 열쇠도 함께 준다: React 목록 열쇠로 쓴다. */
export function providerLinkDiagnosticLines(
  formatMessage: LocaleService["formatMessage"],
  diagnostics: unknown
): { key: PlainMessageKey; text: string }[] {
  return providerLinkDiagnosticKeys(diagnostics).map((key) => ({ key, text: formatMessage(key) }));
}

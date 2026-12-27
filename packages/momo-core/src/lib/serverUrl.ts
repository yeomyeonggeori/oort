// =============================================================================
// Server address validation — the pure half of the web client's serverBase.ts
// (ADR-0137 D3, goal RN-C1).
//
// Split, not rewritten: the storage half (which server this device chose, and
// where that choice is kept) stays in the host, because it is localStorage on
// web and MMKV on RN. What moved here is the part that has no platform in it —
// deciding whether a string a person typed, a deep link carried, or an mDNS
// record advertised is a usable API base, and folding it to the one shape every
// request concatenates onto.
//
// The host installs its storage-backed reader through `runtime/host.ts`; this
// module knows nothing about it.
// =============================================================================

export type ServerUrlCheck =
  | { ok: true; base: string }
  | { ok: false; message: string };

/** Neutral example, never a real host: RFC 2606 reserves example.com. */
export const SERVER_URL_PLACEHOLDER = "https://oort.example.com";

const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * `http(s)` 주소에서 호스트가 서는 자리의 글자, 웹 주소가 아니면 `null`. `URL`이 아니라 글자로 본다: `@`가 하나라도 있으면
 * 알아야 하는데 `URL`은 빈 사용자 이름(`https://@나`)을 말해 주지 않는다. `URL`처럼 줄바꿈과 탭은 없는 것으로, 이어진
 * 빗금은 하나로 본다.
 */
export function webAuthority(address: string): string | null {
  return /^https?:[/\\]*([^/\\?#]*)/i.exec(address.replace(/[\t\n\r]/g, ""))?.[1] ?? null;
}

/**
 * 「가」로 읽히지만 「나」로 가는 서버 주소(`https://가@나`, 스킴 없이 `가@나`)인가(ADR-0243 D1). `normalizeServerUrl`은 `@` 앞을
 * 말없이 버리므로, 남이 적어 보낸 주소는 그 앞에서 이것으로 거른다.
 */
export function disguisesHost(raw: string): boolean {
  const address = raw.trim();
  return (webAuthority(address) ?? webAuthority(`https://${address}`) ?? "").includes("@");
}

/**
 * Validate and normalise a server address (the web sibling of the mac client's
 * `MomoServerSessionForm.validatedBaseURL()`).
 *
 * Accepts a bare host (`momo.example.com:28000`) by reading it as https, which
 * is the safer of the two guesses: a plaintext guess would silently downgrade a
 * TLS server. A LAN server that only speaks http is reached by typing `http://`
 * or by taking the discovery card's suggestion, which carries its own scheme.
 *
 * Returns the origin plus any path prefix (a reverse proxy may mount the API
 * under `/momo`), with the trailing slash, query and fragment dropped so the
 * value concatenates cleanly with `/v1/...`.
 *
 * RN NOTE (spike #837 게이트 2): `new URL` here is the platform's, and React
 * Native's core URL is not WHATWG-complete. The RN host must install
 * `react-native-url-polyfill` before anything calls this.
 */
export function normalizeServerUrl(raw: string): ServerUrlCheck {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { ok: false, message: "서버 주소를 입력하세요." };
  }
  const candidate = SCHEME_RE.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return {
      ok: false,
      message: `주소를 확인하세요. 예: ${SERVER_URL_PLACEHOLDER}`,
    };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return {
      ok: false,
      message: "주소는 http:// 또는 https:// 로 시작해야 해요.",
    };
  }
  if (url.hostname === "") {
    return {
      ok: false,
      message: `호스트가 없어요. 예: ${SERVER_URL_PLACEHOLDER}`,
    };
  }
  const path = url.pathname.replace(/\/+$/, "");
  return { ok: true, base: `${url.origin}${path}` };
}

// =============================================================================
// First-owner claim path parsing (ADR-0166 / T-1).
//
// Shared by web (HashRouter sits behind `window.location.pathname`) and core
// `classifyEntry` so both web and mobile classify `/claim/<token>` with one rule.
// The token is read once from the path and is never copied into errors or logs.
// =============================================================================

export const CLAIM_PATH_PREFIX = "/claim/";

/** Sealed shape: 32 bytes, base64url without padding. */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export function isClaimPath(pathname: string): boolean {
  return pathname === "/claim" || pathname === "/claim/" || pathname.startsWith(CLAIM_PATH_PREFIX);
}

export function readClaimToken(pathname: string): string | null {
  if (!pathname.startsWith(CLAIM_PATH_PREFIX)) return null;
  let rest = pathname.slice(CLAIM_PATH_PREFIX.length);
  try {
    rest = decodeURIComponent(rest);
  } catch {
    return null;
  }
  if (rest.endsWith("/")) rest = rest.slice(0, -1);
  if (rest.includes("/") || !TOKEN_SHAPE.test(rest)) return null;
  return rest;
}

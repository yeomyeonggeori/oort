import { apiBase, coreHost, coreSession, type AccountPort } from "../runtime/host";
import { AccountOriginRefused, originOfBase, originOfRequestUrl } from "./accountSet";

// =============================================================================
// Where a credential may go (ADR-0227 I-1 · I-2 · D4, #6176).
//
// Every place that puts the access token (or a refresh token) on a request
// reads it here, together with the server and the origin the token is pinned
// to, in one tick — "the binding". The request is then built from the binding
// alone: a retry after a 401's rotation, or a send after an await, never
// re-reads the stored server. And before anything reaches the network the
// URL's origin is compared with the pinned origin; a mismatch is refused
// (`AccountOriginRefused`) without a byte leaving.
//
// A token is also good for one workspace only. A read of several steps can
// outlive its account: the person moves on while the first page is on its way,
// and the next page would go out with the account on screen by then. So where
// the host says which workspace the token was issued for
// (`SessionPort.accountWorkspace`, #4289), a path naming another one is refused
// the same way (`AccountWorkspaceRefused`): the left account's read fails there,
// and no other account's token is spent on it.
//
// The pinned origin is the host's to answer (`SessionPort.accountOrigin`): the
// web and desktop hosts answer the origin their account ledger recorded at
// sign-in. A host that does not pin (the phone until #4289) answers nothing
// and the base's own origin stands in, which is the single-login rule as it
// was.
//
// `clients/web/src/testing/credentialReadSites.test.ts` keeps the list of modules allowed to read
// the token or the server directly; a new reader outside it goes red.
// =============================================================================

/** The origin a credential is pinned to, and the page origin a relative base resolves against. */
export interface OriginPin {
  readonly origin: string | null;
  readonly pageOrigin: string;
  /** The workspace the credential was issued for. Absent from a host that does not say, and for a credential that names none. */
  readonly workspace?: string | null;
}

/** A request named another workspace than its token's. Nothing was sent. */
export class AccountWorkspaceRefused extends Error {
  constructor() {
    super("account_workspace_mismatch");
    this.name = "AccountWorkspaceRefused";
  }
}

/** The stored session's pin, read now. */
/** The host's absolute base; "" from a host that cannot name one. */
function pageOriginNow(): string {
  const host = coreHost();
  return typeof host.absoluteApiBase === "function" ? host.absoluteApiBase() : "";
}

export function currentPin(): OriginPin {
  return pinOfAccount(coreSession());
}

/**
 * The pin of one account's token (ADR-0227 I-1 · I-2, #6176): that account's
 * own origin, whichever account is current — a rotation, a retry or a
 * revocation finishing on an account the app has switched away from is held
 * to its own pin, never the current one's.
 */
export function pinOfAccount(account: Pick<AccountPort, "accountOrigin" | "accountWorkspace">): OriginPin {
  const pageOrigin = pageOriginNow();
  const pinned = account.accountOrigin ? account.accountOrigin() : undefined;
  return {
    origin: pinned === undefined ? originOfBase(pageOrigin) : pinned,
    pageOrigin,
    ...(account.accountWorkspace ? { workspace: account.accountWorkspace() } : {}),
  };
}

/**
 * Where one account's token goes and the origin it is pinned to, read from
 * that account in one tick (ADR-0227 I-1 · I-2): never the device's chosen
 * server beside another account's pin.
 */
export function bindingOfAccount(
  account: Pick<AccountPort, "accountOrigin" | "accountBase" | "accountWorkspace">
): { base: string; pin: OriginPin } {
  return { base: account.accountBase ? account.accountBase() : apiBase(), pin: pinOfAccount(account) };
}

/**
 * Refuse, before the network, a credential-bearing request whose URL leaves the
 * pinned origin. A relative URL with no page origin to resolve against can only
 * go to the page's own origin and passes; a host with no pin passes (see the
 * header). Throws `AccountOriginRefused`.
 */
export function assertOwnOrigin(url: string, pin: OriginPin): void {
  const target = originOfRequestUrl(url, pin.pageOrigin);
  if (target === null) {
    if (url.startsWith("/") && !url.startsWith("//")) return;
    throw new AccountOriginRefused();
  }
  if (pin.origin !== null && target !== pin.origin) throw new AccountOriginRefused();
}

const NAMED_WORKSPACE = /^\/v1\/workspaces\/([^/?#]+)/;

/** Refuse, before the network, a path naming another workspace than the credential's (see the header). */
function assertOwnWorkspace(path: string, pin: OriginPin): void {
  const named = NAMED_WORKSPACE.exec(path)?.[1];
  if (named === undefined || !pin.workspace) return;
  if (named.toLowerCase() !== encodeURIComponent(pin.workspace).toLowerCase()) throw new AccountWorkspaceRefused();
}

/**
 * The pin of a credential a server has just issued (a sign-in's or a device
 * link's pair): the issuing server's own origin, whatever is stored by now.
 */
export function pinOfIssuer(base: string): OriginPin {
  const pageOrigin = pageOriginNow();
  return { origin: originOfRequestUrl(`${base}/`, pageOrigin), pageOrigin };
}

/** A credential, the server it belongs to and its pin, read in one tick (I-2). */
export interface BoundCredential {
  readonly token: string | null;
  readonly base: string;
  readonly pin: OriginPin;
}

export function bindCredential(): BoundCredential {
  const session = coreSession();
  return { token: session.getAccessToken(), ...bindingOfAccount(session) };
}

/** `base + path`, refused before the network when the token would leave its origin or its workspace. */
export function credentialUrl(bound: { token: string | null; base: string; pin: OriginPin }, path: string): string {
  const url = `${bound.base}${path}`;
  if (bound.token) {
    assertOwnOrigin(url, bound.pin);
    assertOwnWorkspace(path, bound.pin);
  }
  return url;
}

/** Headers with the bearer, when there is one. */
export function bearerHeaders(token: string | null, init?: HeadersInit): Headers {
  const headers = new Headers(init);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return headers;
}

/**
 * An authenticated request does not follow redirects (D4, a new rule): the
 * answer of `redirect: "manual"` is an opaque redirect in a browser and the 3xx
 * itself elsewhere, and either is refused as if nothing had answered. React
 * Native's fetch ignores the option and the phone's own rule is #4289's.
 */
export const AUTHED_REDIRECT: RequestRedirect = "manual";

export function isRedirectAnswer(res: { type?: string; status: number }): boolean {
  return res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400);
}

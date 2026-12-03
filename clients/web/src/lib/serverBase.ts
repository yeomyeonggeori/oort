import { logout } from "@momo/core/lib/api";
import { normalizeServerUrl } from "@momo/core/lib/serverUrl";
import { coreSession } from "@momo/core/runtime/host";
import { API_BASE_DEFAULT, IS_TAURI } from "./env";
import { markServerSwitchSignedOutNotice } from "./sessionNotice";

export {
  normalizeServerUrl,
  SERVER_URL_PLACEHOLDER,
  type ServerUrlCheck,
} from "@momo/core/lib/serverUrl";

// =============================================================================
// Which server this client talks to (MOMO-604 / ADR-0133 P2).
//
// goal RN-C1: the VALIDATION half of this module (`normalizeServerUrl`) moved to
// `@momo/core/lib/serverUrl` and is re-exported above, so every existing
// `@/lib/serverBase` import keeps resolving. What stayed is the half that has a
// platform in it: the stored choice, kept in localStorage here and in MMKV on
// RN.
//
// The P0/P1 build assumed same-origin: the browser asked `/v1/...` and the
// dev/preview server proxied it. That assumption holds for a web deployment and
// breaks everywhere else, because the Tauri shell serves the bundle from
// `tauri://localhost`, where a relative `/v1` addresses the app bundle and no
// server at all. A remote browser session pointed at a separate API host has
// the same problem.
//
// So the base is now a runtime value with three layers, most specific first:
//   1. the server the person chose on the connect screen (localStorage);
//   2. VITE_MOMO_API_BASE baked into the build (API_BASE_DEFAULT);
//   3. "" = same-origin relative paths, which is what keeps the existing web
//      deployment and the dev proxy working unchanged.
//
// The stored value is re-validated on read: a base arrives from a deep link, a
// discovery record or a text field, and none of those are trusted input.
//
// NOT stored here: the realtime WebSocket address. That is returned by login
// and used verbatim (ADR-0110); it is never derived from this base.
// =============================================================================

const STORAGE_KEY = "momo.web.server.v1";

// ---- the stored choice ------------------------------------------------------

function readStorage(): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const checked = normalizeServerUrl(raw);
    return checked.ok ? checked.base : null;
  } catch {
    return null;
  }
}

function writeStorage(value: string | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (value) localStorage.setItem(STORAGE_KEY, value);
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage unavailable (private mode, quota, embedded webview policy): the
    // choice simply does not survive a reload, and the connect screen asks
    // again. Nothing else degrades.
  }
}

let chosen: string | null = readStorage();
const listeners = new Set<() => void>();

/**
 * What ends the stored sign-ins before the server moves (ADR-0227 I-1 · D7,
 * #6176): the session module registers it — every account slot, not only the
 * one on screen — because it imports this module and the reverse import would
 * be a cycle. Answers whether the account on screen had a session to end.
 */
let serverMove: (() => boolean) | null = null;

export function onServerMove(handler: () => boolean): void {
  serverMove = handler;
}

/** No account module registered: the one stored session, as before. */
function endStoredSession(): boolean {
  if (coreSession().getRefreshToken() === null) return false;
  void logout();
  return true;
}

/**
 * Another tab of this origin moved the stored server (security r3 M1 ①,
 * #6176): this tab follows it, so a login screen left open here signs in to
 * the server the device now names and never stores another server's sign-in
 * under it. The tab that moved it already ended the sign-ins, so nothing is
 * ended again here; the subscribers only hear the new value.
 */
function onStoredServer(event: StorageEvent): void {
  if (event.key !== STORAGE_KEY && event.key !== null) return;
  const stored = readStorage();
  if (stored === chosen) return;
  chosen = stored;
  for (const listener of listeners) listener();
}

try {
  globalThis.addEventListener?.("storage", onStoredServer as EventListener);
} catch {
  // Not a window: there are no other tabs to hear from.
}

export function subscribeServerBase(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The stored choice, or null when this device is running on same-origin. */
export function getServerBase(): string | null {
  return chosen;
}

/**
 * Remember (or forget, with null) the server this device connects to. Accepts
 * only an already-normalised base; callers run `normalizeServerUrl` first so
 * the field can report what is wrong before anything is stored.
 */
export function setServerBase(base: string | null): void {
  const next = base === null || base === "" ? null : base;
  if (next === chosen) return;
  // A stored session belongs to the server that issued it (#5816): every request
  // reads the stored session and the stored server together. Moving the server
  // under one ends it first, at its own server (`logout` reads the server before
  // it changes below), so none of its values is ever sent to the next one.
  const previous = absoluteApiBase();
  // The login screen says which server's sign-in just ended, never that it is kept.
  if (serverMove ? serverMove() : endStoredSession()) markServerSwitchSignedOutNotice(previous);
  chosen = next;
  writeStorage(next);
  for (const listener of listeners) listener();
}

/**
 * The base every request is built on. "" means same-origin relative paths,
 * which is the web deployment's normal mode and the dev proxy's whole point.
 */
export function apiBase(): string {
  return chosen ?? API_BASE_DEFAULT;
}

/**
 * True when this runtime cannot fall back to same-origin, so a server address
 * is required rather than optional: inside the Tauri shell the page origin is
 * the app bundle, not an API.
 */
export function requiresServerUrl(): boolean {
  return IS_TAURI && API_BASE_DEFAULT === "";
}

/**
 * The absolute origin to hand someone else (invite links, "point your client
 * here"). Same-origin resolves to the browser's own origin, which is the honest
 * answer for a web deployment.
 */
export function absoluteApiBase(): string {
  const base = apiBase();
  if (base) return base;
  if (typeof window === "undefined") return "";
  return window.location.origin;
}

/**
 * `absoluteApiBase()` as the shared store holds it NOW (ADR-0227 D3, #6176): a
 * tab of another build may have moved the stored server since this tab read it
 * at start. Reconciling the account ledger with a sign-in that tab stored reads
 * the server that sign-in was made on from here, not from this tab's memory.
 */
export function storedAbsoluteApiBase(): string {
  const base = readStorage() ?? API_BASE_DEFAULT;
  if (base) return base;
  if (typeof window === "undefined") return "";
  return window.location.origin;
}

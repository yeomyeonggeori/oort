import {
  ACCOUNT_LEDGER_KEY,
  ACCOUNT_SLOT_MAX,
  ACCOUNT_SLOTS,
  FIRST_SLOT,
  admitAccountOrigin,
  dropRow,
  freeSlot,
  isAccountSlot,
  markReauth,
  markRemoving,
  orphanSlots,
  originOfBase,
  parseLedger,
  placeAccount,
  reconcileFirstSlot,
  rowOf,
  serializeLedger,
  sameAccount,
  slotScopedName,
  unfinishedRemovals,
  withRow,
  type AccountLedger,
  type AccountState,
  type FirstSlotProbe,
  type LedgerRow,
} from "@momo/core/lib/accountSet";
import {
  adoptAuthenticated,
  authenticate,
  leaveWorkspaceAs,
  logout,
  logoutAccount,
  revokeIssuedPair,
  type LoginResponse,
  type LogoutOptions,
  redeemInvite,
  type SignOutOutcome,
} from "@momo/core/lib/api";
import { nextSessionEpoch } from "@momo/core/lib/sessionStamp";
import type { AccountPort } from "@momo/core/runtime/host";
import {
  parsePersistedMetadata,
  parsePersistedSession,
  sessionMetadataOf,
  type PersistedSession,
  type SessionStorageMode,
} from "@momo/core/lib/sessionModel";
import type {
  HostRefreshAnswer,
  HostRefreshRequest,
  HostRevokeRequest,
} from "@momo/core/runtime/host";
import { forgetWallpaperOnSignOut } from "../design/wallpaper/signOut";
import { forgetExpressionDiskForSlot, forgetExpressionDiskOnSignOut } from "../features/expressions/disk/signOut";
import { withRotationLock } from "./rotationLock";
import { absoluteApiBase, apiBase, onServerMove, storedAbsoluteApiBase } from "./serverBase";
import { markServerSwitchSignedOutNotice } from "./sessionNotice";
import * as tauriBridge from "./tauri";
import { desktopKeychain, desktopRotationHold, desktopSession, isDesktop } from "./tauri";

export {
  parsePersistedMetadata,
  parsePersistedSession,
  restoredLoginResponse,
  type PersistedMetadata,
  type PersistedSession,
  type SessionStorageMode,
} from "@momo/core/lib/sessionModel";

// =============================================================================
// Session persistence (M9). Split by secrecy, not by convenience:
//
//   access token   MEMORY ONLY. Never written where a script can read it back
//                  after a reload; it lives 15 minutes and is re-minted by a
//                  refresh rotation instead.
//   refresh token  the OS keychain in the desktop shell, localStorage in a
//                  browser (see "Where the refresh token lives" below).
//                  Single-use rotation (POST /v1/auth/refresh revokes the
//                  presented token and returns a fresh pair, AuthRoutes.swift /
//                  MOMO-300). This is the one thing that makes a reload or a
//                  webview restart resume.
//   metadata       member identity plus the server-owned realtimeWebSocketUrl
//                  (ADR-0110: the ONLY websocket address authority). Not
//                  secret, but the refresh response does not repeat them, so a
//                  restored session has to read them from here.
//
// Ported from f399e417:clients/web-legacy/src/auth/session.ts, which is the
// working reference implementation of the same rotation (ADR-0119 D3-A).
//
// XSS: localStorage is readable by any script that reaches this origin, so a
// successful injection steals the refresh token and can keep rotating it for
// 30 days. Two things bound that today and neither is a fix:
//   - CSP (style-src 'self', no external origins, no CDN) is the actual
//     mitigation, which is why the design pre-flight treats an inline style or
//     a remote asset as a hard failure rather than a style preference;
//   - single-use rotation makes theft detectable, because the legitimate
//     client's next rotation fails once the thief has spent the token.
// The real fix is an httpOnly Secure SameSite=Strict cookie. That needs a
// server change, and this ticket ships against an unchanged server, so it is
// stated here rather than pretended away.
//
// -----------------------------------------------------------------------------
// Where the refresh token lives (ADR-0133 P2, MOMO-603)
//
// Detected at RUNTIME, not at build time, because one bundle serves both:
//
//   The credential store is touched ONLY when there is a session to resume, a
//   token to move (MOMO-606: see `hydrate()`), or an item a sign-out that was
//   cut off has left, by name (`finishFirstSlotClear()`).
//
//   desktop + keychain   token in the OS credential store, metadata in
//                        `momo.desktop.session.v1`. Since #3106 the SHELL
//                        rotates it (with the refresh-key proof) and this
//                        module holds only a handle (`shell:` + a hash): the
//                        raw token is in webview memory only between a
//                        sign-in and its first (immediate, bind) rotation. An
//                        injected script can no longer read the token back and
//                        cannot make the shell send it to another server; it
//                        can still ASK the shell to rotate or revoke it, which
//                        is a real and smaller residual risk.
//   browser, or a shell  the pre-existing `momo.web.session.v1` record, token
//   whose keychain       included. Unchanged, and honest: a Linux box with no
//   will not answer      Secret Service still signs in, it just does not gain a
//                        guarantee it cannot provide. `getSessionStorageMode()`
//                        reports which of the two is in force.
//
// The keychain is async and the rest of this module is deliberately synchronous
// (every caller in ./api.ts reads the token inline), so hydration is a one-shot
// `initSessionStore()` that boot awaits BEFORE the first render — see main.tsx.
// =============================================================================

// -----------------------------------------------------------------------------
// Account slots (ADR-0227 D1 · D2 · D3, #6176)
//
// The device holds up to nine sign-ins, one per slot. Everything above describes
// ONE slot's store; there is now one store per slot, and the module's exports
// answer for the tab's current slot ("지금 칸" is per tab on web, D2). Slot 1 is
// the single-login build's sign-in: its keys, its keychain item, its rotation
// lock and its cross-window signal keep their names byte for byte, and with one
// sign-in the only thing this build adds is one ledger line (I-6).
// -----------------------------------------------------------------------------

const STORAGE_KEY = "momo.web.session.v1";
/** Desktop metadata record. Separate key, because it never holds the token. */
const DESKTOP_METADATA_KEY = "momo.desktop.session.v1";
/**
 * Desktop only: bumped after every keychain write that landed (#3067). The token
 * itself never touches localStorage in keychain mode, so without this no other
 * window would hear a rotation. Not secret — a nonce, not the token.
 */
const DESKTOP_ROTATED_KEY = "momo.desktop.session.rotated.v1";
/** Identifies the first-slot item whose removal is still outstanding across restarts. */
const FIRST_PENDING_CLEAR = "momo.desktop.session.pendingClear.v1";
const UNIDENTIFIED_ITEM = "unconfirmed";
/** The tab's current slot (ADR-0227 D2: per tab on web). Written only by a switch. */
const TAB_SLOT_KEY = "momo.accounts.tabSlot.v1";

function probeRaw(key: string): string | null | undefined {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage.getItem(key);
  } catch {
    return undefined;
  }
}

function readRaw(key: string): string | null {
  return probeRaw(key) ?? null;
}

/** True when the write landed. */
function writeRaw(key: string, value: string | null): boolean {
  try {
    if (typeof localStorage === "undefined") return false;
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    return true;
  } catch {
    // Storage unavailable (private mode, quota, embedded webview policy): the
    // session simply will not survive a reload. In-memory state keeps working.
    return false;
  }
}

/** A handle the shell answers with in place of the token (#3106). */
export const SHELL_HANDLE_PREFIX = "shell:";

function isShellHandle(token: string): boolean {
  return token.startsWith(SHELL_HANDLE_PREFIX);
}

/**
 * How long a rotation waits on the credential store before going on without it
 * (#3072 review M2). A keychain call can hang — a macOS access prompt left open
 * for an item another build signed — and the rotation holds the cross-tab lock
 * while it waits, so an unbounded wait would stall this window's every 401 retry
 * and its logout's revocation, and every other window behind the lock.
 */
export const KEYCHAIN_WAIT_MS = 5_000;

/** `work`'s value, or `fallback` once `ms` has passed. Never rejects. */
function within<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((settle) => {
    timer = setTimeout(() => settle(fallback), ms);
  });
  return Promise.race([work.catch(() => fallback), late]).finally(() => clearTimeout(timer));
}

const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function subscribeSession(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The keys one slot's store goes by. Slot 1: the single-login names, unchanged. */
export function slotStorageKeys(slot: number): {
  session: string;
  desktopMetadata: string;
  desktopRotated: string;
} {
  return {
    session: slotScopedName(STORAGE_KEY, slot),
    desktopMetadata: slotScopedName(DESKTOP_METADATA_KEY, slot),
    desktopRotated: slotScopedName(DESKTOP_ROTATED_KEY, slot),
  };
}

/** What the shell's start-up read said of one slot's keychain item (ADR-0227 I-5). */
type SlotState = "present" | "absent" | "unreadable";

/** One slot's session store: everything the single-login build kept, per slot. */
function createSlotStore(slot: number) {
  const keys = slotStorageKeys(slot);
  const STORAGE_KEY = keys.session;
  const DESKTOP_METADATA_KEY = keys.desktopMetadata;
  const DESKTOP_ROTATED_KEY = keys.desktopRotated;

  let storageMode: SessionStorageMode = "web";

  // Keychain writes are async while this module's surface is deliberately not, so
  // they are serialised instead of fired in parallel: two rotations overlapping
  // could otherwise land out of order and leave the REVOKED token stored, which
  // costs a sign-in on next launch.
  let keychainWrites: Promise<unknown> = Promise.resolve();

  function queueKeychain(work: () => Promise<unknown>): void {
    keychainWrites = keychainWrites.then(work, work);
  }

  /**
   * The answer of the last queued keychain delete (ADR-0227 I-5): true once it
   * ran and the item is gone — or was never there, which the shell answers as
   * a success — false when the keychain refused it. A removal mark is dropped
   * on true only.
   */
  let lastClear: Promise<boolean> = Promise.resolve(true);

  function queueClear(target?: string): void {
    const duty = target ?? (first ? readRaw(FIRST_PENDING_CLEAR) : null);
    const stamp = changes;
    if (first && (!duty || duty === UNIDENTIFIED_ITEM)) {
      // With no item identity even a successful read may belong to a later login.
      const removing = rowOf(readLedger(), slot)?.removing === true;
      if (removing && !duty) writeRaw(FIRST_PENDING_CLEAR, UNIDENTIFIED_ITEM);
      lastClear = Promise.resolve(!removing && !duty);
      return;
    }
    if (first && duty) {
      writeRaw(FIRST_PENDING_CLEAR, isShellHandle(duty) ? duty : UNIDENTIFIED_ITEM);
    }
    let settle: (ok: boolean) => void = () => {};
    lastClear = new Promise<boolean>((resolve) => (settle = resolve));
    queueKeychain(async () => {
      let ok = false;
      try {
        let handle = duty;
        if (handle && !isShellHandle(handle)) {
          const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(handle));
          handle = SHELL_HANDLE_PREFIX + [...new Uint8Array(digest, 0, 16)].map(byte => byte.toString(16).padStart(2, "0")).join("");
          if (first && changes === stamp) writeRaw(FIRST_PENDING_CLEAR, handle);
        }
        ok = handle ? await desktopKeychain.clear(first ? undefined : slot, handle) : await keychainClear();
        if (first && ok && handle && readRaw(FIRST_PENDING_CLEAR) === handle) writeRaw(FIRST_PENDING_CLEAR, null);
      } catch {
        // An unconfirmed clear leaves its duty outstanding.
      }
      settle(ok);
      return ok;
    });
  }

  // New records carry their ledger generation in the same write as the token
  // (or metadata). A delayed storage notification cannot pair two generations.
  function generationMatches(raw: string | null): boolean {
    if (!raw) return true;
    try {
      const generation: unknown = JSON.parse(raw)?.accountGeneration;
      return generation === undefined || generation === rowOf(readLedger(), slot)?.generation;
    } catch {
      return false;
    }
  }

  function readStorage(): PersistedSession | null {
    const raw = readRaw(STORAGE_KEY);
    return generationMatches(raw) ? parsePersistedSession(raw) : null;
  }

  function encode(value: PersistedSession, metadata = false): string {
    const record = metadata ? sessionMetadataOf(value) : value;
    return JSON.stringify({ ...record, accountGeneration: binding?.generation });
  }

  // The shell's commands for this slot. Slot 1 passes no slot at all, so the
  // single-login build's IPC is exactly what it was (I-6).
  const first = slot === FIRST_SLOT;
  const keychainHandle = () => (first ? desktopKeychain.handle() : desktopKeychain.handle(slot));
  const keychainStore = (token: string, origin: string) =>
    first ? desktopKeychain.store(token, origin) : desktopKeychain.store(token, origin, slot);
  const keychainClear = () => (first ? desktopKeychain.clear() : desktopKeychain.clear(slot));

  function writeStorage(value: PersistedSession | null, clearTarget?: string): void {
    if (value && (volatileLedger !== undefined || (binding && binding.generation !== rowOf(readLedger(), slot)?.generation))) {
      webStoreHolds = false;
      return;
    }
    if (storageMode === "keychain") {
      if (!value) {
        writeRaw(DESKTOP_METADATA_KEY, null);
        queueClear(clearTarget);
        return;
      }
      // The token's server, read with the token (#5816): the queued write may run
      // after the stored server has moved on. The slot's own (ADR-0227 I-1).
      const origin = slotBase(slot);
      const stamp = changes;
      queueKeychain(async () => {
        // The shell rotated and already stored the successor; a handle is not
        // a token and must never overwrite one. Other windows still hear it.
        if (isShellHandle(value.refreshToken)) {
          if (changes !== stamp) return false;
          keychainMetadataSaved = writeRaw(DESKTOP_METADATA_KEY, encode(value, true));
          if (!keychainMetadataSaved) return false;
          writeRaw(DESKTOP_ROTATED_KEY, `${Date.now()}:${Math.random()}`);
          return true;
        }
        if (await keychainStore(value.refreshToken, origin)) {
          if (changes !== stamp) return true;
          keychainMetadataSaved = writeRaw(DESKTOP_METADATA_KEY, encode(value, true));
          if (!keychainMetadataSaved) return false;
          if (first) writeRaw(FIRST_PENDING_CLEAR, null);
          writeRaw(STORAGE_KEY, null);
          writeRaw(DESKTOP_ROTATED_KEY, `${Date.now()}:${Math.random()}`);
          return true;
        }
        // A slot 2..9 write the shell refused (its origin differs from another
        // slot's, ADR-0227 I-15) is never carried into web storage instead: the
        // shell's refusal would close nothing if the token landed in a store any
        // script can read. The sign-in lasts this run, in memory only.
        if (changes !== stamp || persisted !== value) return false;
        if (!first) {
          keychainMetadataSaved = false;
          return false;
        }
        // The credential store refused the write: no Secret Service, or an item
        // this build's signature may not overwrite. Dropping the token here would
        // sign the person out on the next launch for no reason they could act on,
        // so the run demotes to web storage and `getSessionStorageMode()` stops
        // claiming a guarantee it is no longer delivering.
        storageMode = "web";
        writeRaw(DESKTOP_METADATA_KEY, null);
        webStoreHolds = writeRaw(STORAGE_KEY, encode(value));
        return false;
      });
      return;
    }
    webStoreHolds = writeRaw(STORAGE_KEY, value ? encode(value) : null);
    if (value && webStoreHolds && isDesktop()) writeRaw(DESKTOP_METADATA_KEY, null);
  }

  let accessToken: string | null = null;
  let persisted: PersistedSession | null = readStorage();
  let binding = rowOf(readLedger(), slot);
  function bindSession(row: LedgerRow | null): void {
    binding = row;
  }
  /**
   * Web mode: whether the shared record is known to mirror this tab's session —
   * true after a write here landed or a record was read from it. When storage
   * refuses writes (private mode, quota) the stored record is absent or stale,
   * and a re-read must not turn that into "signed out elsewhere" or into a spent
   * token (#3067).
   */
  let webStoreHolds = persisted !== null;
  let keychainMetadataSaved = true;
  let authExpired = false;
  let initPromise: Promise<void> | null = null;
  /**
   * Bumped by everything that replaces or erases this slot's session — a
   * sign-in, an erase, another tab's record — so a start-up read that answers
   * after one of them can tell that what it read is no longer the slot's
   * (code r3 High 1): it then adopts nothing and erases nothing.
   */
  let changes = 0;

  /**
   * `shellState`: what the shell's start-up read said of this slot's item. A
   * token read that fails is then not taken for absence (ADR-0227 I-5): when the
   * shell said "unreadable", or said "present" and the read still came back
   * empty (`handle()` answers null for an error too), the stored record is kept
   * for the next start instead of being dropped. Only "absent" — or no word from
   * the shell at all, the single-login rule — lets a half session go.
   */
  function initSessionStore(shellState?: SlotState): Promise<void> {
    initPromise ??= hydrate(shellState);
    return initPromise;
  }

  async function hydrate(shellState: SlotState | undefined): Promise<void> {
    if (!isDesktop() || changes !== 0) return;

    // The server the stored session belongs to, read before the first await
    // (#5816): a session is never adopted under another server than its own.
    const base = apiBase();
    // A record left by a browser-mode run of this same bundle: an earlier build, or
    // a run where the keychain was unavailable.
    const legacy = persisted;
    const metadataRaw = readRaw(DESKTOP_METADATA_KEY);
    if (!generationMatches(metadataRaw)) return;
    const metadata = parsePersistedMetadata(metadataRaw);

    // NOTHING is stored: no session to resume, no token to move. Do not touch the
    // credential store at all (MOMO-606). On macOS an item left by a build with a
    // different signature is answered with a login-keychain PASSWORD DIALOG rather
    // than an error, and putting that in front of someone who has not signed in
    // yet — to answer a question whose answer is not used until they do — is the
    // fastest way to teach them that this app asks for their password at random.
    // Assume the keychain; the first write settles it for real, and demotes to web
    // storage if it cannot.
    if (!legacy && !metadata) {
      storageMode = "keychain";
      return;
    }

    // What this slot held when the read began: a sign-in or an erase after it wins.
    const stamp = changes;
    if (first && legacy && readRaw(FIRST_PENDING_CLEAR)) return;
    if (!(await desktopKeychain.available()) || changes !== stamp) return; // degraded: stay on web storage

    // Move the legacy record, and only then drop the web copy — losing the token
    // here would sign someone out for no reason, and leaving it behind would
    // defeat the point of moving it at all.
    if (legacy) {
      // Moving the server ends the stored session (#5816); an ended one is never
      // moved into the keychain, and one that ended while it was being moved is
      // taken back out.
      if (persisted !== legacy) return;
      if (!(await keychainStore(legacy.refreshToken, slotBase(slot)))) return;
      if (persisted !== legacy) {
        queueClear(legacy.refreshToken);
        return;
      }
      if (!writeRaw(DESKTOP_METADATA_KEY, encode(legacy, true))) return;
      storageMode = "keychain";
      writeRaw(STORAGE_KEY, null);
      return;
    }

    storageMode = "keychain";
    const refreshToken = await keychainHandle();
    // A sign-in landed in this slot, or the slot was erased, while the keychain
    // answered: the member and token read here are no longer one pair with
    // what the slot holds now. Neither adopt them nor clear what is there.
    if (changes !== stamp || readRaw(DESKTOP_METADATA_KEY) !== metadataRaw || !generationMatches(metadataRaw)) return;
    if (metadata && refreshToken && apiBase() !== base) {
      // The stored server moved while the keychain answered (#5816). The session it
      // read belongs to the previous server: end it on this device instead of
      // adopting it under the next one, and say so on the login screen. A session
      // signed in meanwhile is the next server's own and is left alone.
      if (persisted === null) {
        writeRaw(DESKTOP_METADATA_KEY, null);
        queueClear(refreshToken);
        if (base) markServerSwitchSignedOutNotice(base);
      }
      return;
    }
    if (metadata && refreshToken) {
      persisted = { refreshToken, ...metadata };
      notify();
      return;
    }
    // Half a session is no session: metadata alone cannot resume, and a token
    // alone has no websocket address to dial (ADR-0110). Clear both rather than
    // carry a fragment that can only fail later — unless the keychain could not
    // be read at all, which is not absence (ADR-0227 I-5).
    if (metadata && !refreshToken && (shellState === "unreadable" || shellState === "present")) return;
    if (metadata || refreshToken) {
      writeRaw(DESKTOP_METADATA_KEY, null);
      if (refreshToken) queueClear(refreshToken);
    }
  }

  function markAuthExpired(): void {
    if (authExpired) return;
    authExpired = true;
    notify();
  }

  function applyLogin(response: LoginResponse): void {
    if (first && isDesktop() && readRaw(FIRST_PENDING_CLEAR)) storageMode = "keychain";
    changes += 1;
    accessToken = response.accessToken;
    authExpired = false;
    persisted = {
      refreshToken: response.refreshToken,
      realtimeWebSocketUrl: response.realtimeWebSocketUrl,
      member: response.member,
    };
    writeStorage(persisted);
    notify();
  }

  function replacePersistedMember(member: LoginResponse["member"]): void {
    if (!persisted) return;
    persisted = { ...persisted, member };
    writeStorage(persisted);
    notify();
  }

  function applyRotation(newAccess: string, newRefresh: string): void {
    if (!persisted) return;
    accessToken = newAccess;
    authExpired = false;
    persisted = { ...persisted, refreshToken: newRefresh };
    writeStorage(persisted);
    notify();
  }

  const flushKeychain = () => within(keychainWrites.then(() => true), KEYCHAIN_WAIT_MS, false);
  /**
   * True once every queued keychain write has run and the last delete among
   * them removed the item; false when the keychain refused it (I-5). A late
   * answer counts too, so this is never awaited in front of a screen: giving up
   * at the wait would leave the removing mark until someone signs in there again.
   */
  const keychainSettled = () => keychainWrites.then(() => lastClear).catch(() => false);

  /** Adopt whatever the shared store holds now. Never writes, so it never echoes. */
  async function resyncFromStore(): Promise<void> {
    const stamp = changes;
    if (volatileLedger !== undefined) return;
    if (storageMode === "keychain") {
      // This window's own writes first, or the read below races them.
      if (!(await flushKeychain()) || stamp !== changes) return;
    }
    // Re-checked AFTER the flush: a refused keychain write demotes the run to web
    // storage (and drops the metadata record) while it is being awaited.
    if (storageMode === "keychain") {
      if (!keychainMetadataSaved) return;
      const raw = probeRaw(DESKTOP_METADATA_KEY);
      if (raw === undefined || !generationMatches(raw)) return;
      const metadata = parsePersistedMetadata(raw);
      if (!metadata) {
        adoptExternal(null);
        return;
      }
      // A failed read answers null; keep what memory holds rather than turning a
      // flaky credential store into a sign-out.
      const refreshToken = await within(keychainHandle(), KEYCHAIN_WAIT_MS, null);
      if (refreshToken && stamp === changes && readRaw(DESKTOP_METADATA_KEY) === raw && generationMatches(raw)) adoptExternal({ refreshToken, ...metadata });
      return;
    }
    if (!webStoreHolds) return; // the store never held this session; memory is the truth
    const raw = probeRaw(STORAGE_KEY);
    if (raw !== undefined && generationMatches(raw)) adoptExternal(parsePersistedSession(raw));
  }

  /**
   * Take a record written by another tab (or re-read from the store) as this
   * tab's truth, without writing it back.
   */
  function adoptExternal(next: PersistedSession | null): void {
    const current = persisted;
    if (next !== current) changes += 1;
    if (next === null) {
      if (current === null) return;
      // A sign-out marks the line before it erases the record (D3). An expiry
      // the other tab met leaves it, waiting for the same person.
      const line = rowOf(readLedger(), slot);
      if (!line || line.removing) announceSignedElsewhere(slot);
      // Signed out elsewhere. `authExpired` is the lever the app shell already
      // answers by returning to the connect screen (app/session.tsx); its local
      // clearSession() then finds the store already empty.
      persisted = null;
      accessToken = null;
      authExpired = true;
      notify();
      return;
    }
    let row = rowOf(readLedger(), slot);
    if (!row || row.memberId.toLowerCase() !== next.member.id.toLowerCase() || row.workspaceId.toLowerCase() !== next.member.workspaceId.toLowerCase()) {
      // A legacy first-slot record has no generation; reconcile its own identity
      // before publishing it or waking a request listener.
      const base = storedAbsoluteApiBase();
      const origin = originOfBase(base);
      if (!first || !origin) return;
      row = reconcileWith({ kind: "present", identity: { origin, base, workspaceId: next.member.workspaceId, memberId: next.member.id } });
      if (!row) return;
    }
    const changedGeneration = binding && row.generation !== binding.generation;
    if (changedGeneration && current?.refreshToken === next.refreshToken) return;
    binding = row;
    if (current && (changedGeneration || current.member.id !== next.member.id || current.member.workspaceId !== next.member.workspaceId)) {
      // Another account signed in over this one in a different tab. This tab's UI,
      // caches and realtime rail all belong to the old identity; start over.
      persisted = next;
      accessToken = null;
      announceSignedElsewhere(slot);
      if (slot !== currentSlot) return; // not on screen in this tab: nothing to restart
      try {
        globalThis.location?.reload();
      } catch {
        // Not a browser: the next request 401s and rotates as the new account.
      }
      return;
    }
    if (current?.refreshToken === next.refreshToken) return;
    persisted = next;
    if (!current) {
      authExpired = false;
      announceSignedElsewhere(slot);
    }
    notify();
  }

  function exclusiveRotation<T>(work: () => Promise<T>): Promise<T> {
    return withRotationLock(
      async () => {
        await resyncFromStore();
        // Desktop: from here until the new token is written, closing the window
        // waits for this rotation instead of destroying it mid-air (#3098). Taken
        // after the lock and the re-read — a rotation still queued behind another
        // window has spent nothing and needs no hold.
        // Bounded like every other shell call here (#3072 M2): a stuck IPC must
        // not stall every 401 retry behind the lock.
        const held =
          isDesktop() && (await within(desktopRotationHold.begin(), KEYCHAIN_WAIT_MS, false));
        try {
          const result = await work();
          // Release only once the rotated token is where the next holder reads it.
          // localStorage writes are synchronous; the keychain's are queued, and a
          // hung one is waited on only up to KEYCHAIN_WAIT_MS.
          await flushKeychain();
          return result;
        } finally {
          if (held) void desktopRotationHold.end();
        }
      },
      undefined,
      slot
    );
  }

  async function refreshThroughHost(request: HostRefreshRequest): Promise<HostRefreshAnswer | null> {
    if (!isDesktop() || storageMode !== "keychain") return null;
    // Only once the keychain has answered with a handle is the shell known to
    // hold this session's token (`exclusiveRotation`'s re-read adopts it, after
    // the sign-in's queued write). A raw token still in memory means the
    // keychain has not confirmed it — a write stuck behind an access prompt, a
    // read that failed — so the core rotates it as before rather than have the
    // shell find nothing and sign the person out.
    const current = persisted?.refreshToken;
    if (!current || !isShellHandle(current)) {
      // The bind refresh must not go without the proof: it would spend the
      // sign-in's first token and leave the sign-in unbound (#3079 MUST 1).
      // Nothing answered → the core keeps the token and retries the bind.
      if (request.bind) throw new Error("the keychain has not confirmed the sign-in's token yet");
      return null;
    }
    // Anything still queued (a clear) lands first.
    await flushKeychain();
    if (storageMode !== "keychain" || current !== persisted?.refreshToken) return null;
    // `request.apiBase` is the server the core read with the session; the store's
    // current choice may already name another (#5816). Never re-read here.
    return first ? desktopSession.refreshAttempt(request) : desktopSession.refreshAttempt(request, slot);
  }

  async function revokeThroughHost(request: HostRevokeRequest): Promise<boolean | "revoked"> {
    if (!isDesktop() || storageMode !== "keychain") return false;
    // A raw token is one the core itself rotated to (the keychain never
    // confirmed the session) — it is not in the shell; revoke it directly.
    if (request.refreshToken && !isShellHandle(request.refreshToken)) return false;
    const { accessToken: access, workspaceId, memberId, apiBase: base } = request;
    try {
      // The shell answers whether the server confirmed it (ADR-0227 D7).
      const args = { apiBase: base, accessToken: access, workspaceId, memberId, expectedHandle: request.refreshToken ?? undefined };
      const confirmed = await within(
        first ? desktopSession.revoke(args) : desktopSession.revoke(args, slot),
        20_000,
        false
      );
      if (confirmed === true) return "revoked";
    } catch {
      // Best effort, like every revocation.
    }
    return true;
  }

  function onStorage(event: StorageEvent): Promise<void> | void {
    if (volatileLedger !== undefined) return;
    // `key === null` is localStorage.clear() in another tab.
    if (event.key === null) {
      return resyncFromStore();
    }
    if (storageMode === "keychain") {
      if (event.key === DESKTOP_METADATA_KEY || event.key === DESKTOP_ROTATED_KEY) {
        return resyncFromStore();
      }
      return;
    }
    if (event.key !== STORAGE_KEY || event.newValue !== probeRaw(STORAGE_KEY) || !generationMatches(event.newValue)) return;
    if (event.newValue === null) {
      adoptExternal(null);
      return;
    }
    // A record this build cannot parse (another bundle version, a partial write)
    // is not a logout. Ignore it rather than sign every tab out.
    const next = parsePersistedSession(event.newValue);
    if (!next) return;
    webStoreHolds = true;
    adoptExternal(next);
  }

  /** The slot's own half of an erase: memory, the stored record, the keychain item. */
  function wipe(): void {
    const target = persisted?.refreshToken;
    changes += 1;
    accessToken = null;
    persisted = null;
    authExpired = false;
    writeStorage(null, target);
  }

  /** Erase a slot this tab never loaded (an orphan, or another slot's leftovers). */
  function wipeStored(): void {
    const target = persisted?.refreshToken;
    changes += 1;
    accessToken = null;
    persisted = null;
    authExpired = false;
    writeRaw(STORAGE_KEY, null);
    writeRaw(DESKTOP_METADATA_KEY, null);
    if (isDesktop()) queueClear(target);
  }

  /** The keychain delete an earlier run left outstanding (`FIRST_PENDING_CLEAR`). Touches no record. */
  function finishClear(): void {
    queueClear();
  }

  return {
    slot,
    bindSession,
    binding: () => binding,
    initSessionStore,
    acceptsStoredGeneration: () => generationMatches(readRaw(STORAGE_KEY)) && generationMatches(readRaw(DESKTOP_METADATA_KEY)),
    getStorageMode: () => storageMode,
    getAccessToken: () => accessToken,
    getRefreshToken: () => persisted?.refreshToken ?? null,
    getPersistedSession: () => persisted,
    getAuthExpired: () => authExpired,
    markAuthExpired,
    applyLogin,
    replacePersistedMember,
    applyRotation,
    exclusiveRotation,
    refreshThroughHost,
    revokeThroughHost,
    onStorage,
    wipe,
    wipeStored,
    finishClear,
    flushKeychain,
    keychainSettled,
  };
}

type SlotStore = ReturnType<typeof createSlotStore>;

const stores = new Map<number, SlotStore>();

function storeFor(slot: number): SlotStore {
  let store = stores.get(slot);
  if (!store) {
    store = createSlotStore(slot);
    stores.set(slot, store);
  }
  return store;
}

// ---- the ledger and the tab's current slot ------------------------------------

let volatileLedger: AccountLedger | null | undefined;

function readLedger(): AccountLedger | null {
  if (volatileLedger !== undefined) return volatileLedger;
  return parseLedger(readRaw(ACCOUNT_LEDGER_KEY));
}

function writeLedger(ledger: AccountLedger | null, publishing = false): boolean {
  if (volatileLedger !== undefined) {
    volatileLedger = ledger;
    return true;
  }
  if (writeRaw(ACCOUNT_LEDGER_KEY, ledger ? serializeLedger(ledger) : null)) return true;
  if (!publishing) return false;
  if (isDesktop() || readRaw(ACCOUNT_LEDGER_KEY) || readRaw(STORAGE_KEY)) {
    throw new Error("account ledger could not be saved");
  }
  volatileLedger = ledger;
  return true;
}

function readTabSlot(): number | null {
  try {
    if (typeof sessionStorage === "undefined") return null;
    const value = Number(sessionStorage.getItem(TAB_SLOT_KEY));
    return isAccountSlot(value) ? value : null;
  } catch {
    return null;
  }
}

function writeTabSlot(slot: number): void {
  try {
    sessionStorage.setItem(TAB_SLOT_KEY, String(slot));
  } catch {
    // No tab storage: the switch holds for this page's life.
  }
}

function startingSlot(): number {
  const ledger = readLedger();
  const usable = (slot: number | null) => {
    const row = slot === null ? null : rowOf(ledger, slot);
    return row !== null && !row.removing ? row.slot : null;
  };
  return usable(readTabSlot()) ?? usable(ledger?.lastSlot ?? null) ?? FIRST_SLOT;
}

let currentSlot = startingSlot();

function active(): SlotStore {
  return storeFor(currentSlot);
}

/**
 * A slot's account as its own port (SessionPort.currentAccount, ADR-0227 I-2):
 * the core finishes a 401's rotation and retry on the account that sent the
 * request, even after this tab switched to another one. One object per slot,
 * so the core can key its in-flight rotation by it.
 */
const ports = new Map<number, AccountPort>();

function portFor(slot: number): AccountPort {
  let port = ports.get(slot);
  if (!port) {
    const slotStore = storeFor(slot);
    port = {
      getAccessToken: slotStore.getAccessToken,
      getRefreshToken: slotStore.getRefreshToken,
      getPersistedSession: slotStore.getPersistedSession,
      applyLogin: (response) => {
        // The line first, then the slot's record (security r3 M1 ② · L1): another
        // tab hearing the record already sees whose line it is, and the token's
        // keychain write is pinned to the line this sign-in wrote.
        recordSignIn(slotStore, response);
        slotStore.applyLogin(response);
      },
      applyRotation: slotStore.applyRotation,
      markAuthExpired: () => {
        slotStore.markAuthExpired();
        // The screen's expiry effect watches the current slot only. A slot this
        // tab is not showing takes the refusal here, at once: its secrets go and
        // its line becomes "다시 로그인 필요" (ADR-0227 D7), the others stay.
        if (slot !== currentSlot) clearSlotSession(slot);
      },
      clearSession: (reason) => clearSlotSession(slot, reason === "signed-out"),
      exclusiveRotation: slotStore.exclusiveRotation,
      refreshThroughHost: slotStore.refreshThroughHost,
      revokeThroughHost: slotStore.revokeThroughHost,
      accountOrigin: () => slotStore.binding()?.origin ?? originOfBase(absoluteApiBase()),
      accountBase: () => slotBase(slot),
    };
    ports.set(slot, port);
  }
  return port;
}

/**
 * The server base a slot's token is sent to (ADR-0227 I-1 · I-2), read with
 * its pin: the device's chosen base verbatim while that is the slot's own
 * origin — every single-login request is built exactly as before — and the
 * base the slot signed in on once the chosen server is another one. A line
 * that is being erased, or one that never recorded a base, answers the chosen
 * base, which its pin then refuses before the network.
 */
function slotBase(slot: number): string {
  const row = storeFor(slot).binding();
  const chosen = apiBase();
  if (!row || row.removing || originOfBase(absoluteApiBase()) === row.origin) return chosen;
  return row.base ?? chosen;
}

/** SessionPort.accountBase: the current slot's server base (see `slotBase`). */
export function accountBase(): string {
  return slotBase(currentSlot);
}

/** SessionPort.currentAccount: this tab's current slot's port. */
export function currentAccount(): AccountPort {
  return portFor(currentSlot);
}

/**
 * Any slot's own port (the same object `currentAccount` hands out for it). The
 * idle-account checker (ADR-0227 D10) reads and rotates a slot this tab is not
 * showing through it; the core pins every request to the slot's ledger origin.
 */
export function accountPortOf(slot: number): AccountPort {
  return portFor(slot);
}

/** The tab's current slot (ADR-0227 D2). */
export function getCurrentSlot(): number {
  return currentSlot;
}

/**
 * An account on this device as a work-host command names it (ADR-0227
 * 마3-23): its slot, the generation that filled it and its identity, from the
 * ledger. Null for a slot with no usable line.
 */
export function accountClaimOf(
  slot: number
): { slot: number; generation: string; workspaceId: string; memberId: string; origin: string } | null {
  const row = rowOf(readLedger(), slot);
  if (!row || row.removing) return null;
  const store = stores.get(slot);
  const member = store?.getPersistedSession()?.member;
  if (member && (store?.binding()?.generation !== row.generation || member.id !== row.memberId || member.workspaceId !== row.workspaceId)) return null;
  return { slot: row.slot, generation: row.generation, workspaceId: row.workspaceId, memberId: row.memberId, origin: row.origin };
}

/** The current account's claim (see `accountClaimOf`). */
export function currentAccountClaim(): { slot: number; generation: string; workspaceId: string; memberId: string; origin: string } | null {
  return accountClaimOf(currentSlot);
}

/** The ledger as stored now. Not secret. */
export function getAccountLedger(): AccountLedger | null {
  return readLedger();
}

/** One account entry rendered in the workspace rail (ADR-0227 D1 · 시안 5 K1). */
export interface RailAccountItem {
  readonly slot: number;
  readonly workspaceId: string;
  readonly memberId: string;
  readonly workspaceName?: string;
  readonly state: AccountState;
  readonly current: boolean;
}

export interface RailAccountsSnapshot {
  readonly currentSlot: number;
  readonly accounts: readonly RailAccountItem[];
}

let cachedRailSnapshot: {
  slot: number;
  raw: string | null;
  volatile: AccountLedger | null | undefined;
  value: RailAccountsSnapshot;
} | null = null;

/**
 * Referentially stable snapshot of accounts on this device for the workspace
 * rail (`useSyncExternalStore`). Preserves ledger addition order (시안 5 K1),
 * hides rows marked `removing` (I-5), and caps at `ACCOUNT_SLOT_MAX` (9).
 */
export function getRailAccountsSnapshot(): RailAccountsSnapshot {
  const raw = volatileLedger !== undefined ? null : readRaw(ACCOUNT_LEDGER_KEY);
  if (
    cachedRailSnapshot !== null &&
    cachedRailSnapshot.slot === currentSlot &&
    cachedRailSnapshot.raw === raw &&
    cachedRailSnapshot.volatile === volatileLedger
  ) {
    return cachedRailSnapshot.value;
  }
  const ledger = readLedger();
  const accounts: RailAccountItem[] = (ledger?.rows ?? [])
    .filter((row) => !row.removing)
    .slice(0, ACCOUNT_SLOT_MAX)
    .map((row) => ({
      slot: row.slot,
      workspaceId: row.workspaceId,
      memberId: row.memberId,
      ...(row.workspaceName ? { workspaceName: row.workspaceName } : {}),
      state: row.state,
      current: row.slot === currentSlot,
    }));
  const value: RailAccountsSnapshot = { currentSlot, accounts };
  cachedRailSnapshot = { slot: currentSlot, raw, volatile: volatileLedger, value };
  return value;
}

/**
 * Update the cached workspace name copy in the ledger for `slot` (ADR-0227 D1).
 * Display-only for the rail tile: never used for routing, only written when
 * `slot` still holds `workspaceId` and the trimmed name actually changed.
 */
export function updateLedgerWorkspaceCopy(
  slot: number,
  workspaceId: string,
  copy: { workspaceName?: string }
): void {
  const trimmed = copy.workspaceName?.trim();
  if (!trimmed || !isAccountSlot(slot)) return;
  const ledger = readLedger();
  const row = rowOf(ledger, slot);
  if (!ledger || !row || row.removing) return;
  if (row.workspaceId.toLowerCase() !== workspaceId.toLowerCase()) return;
  if (row.workspaceName === trimmed) return;
  writeLedger(withRow(ledger, { ...row, workspaceName: trimmed }));
  notify();
}

/** Ensure `slot`'s store has settled where its refresh token lives before restoring it. */
export function ensureSlotStoreReady(slot: number): Promise<void> {
  if (!isAccountSlot(slot)) return Promise.resolve();
  return storeFor(slot).initSessionStore();
}

/** Read at the shell’s request. Unknown storage cannot establish that an owner is absent. */
export function workHostLedgerSnapshot(): AccountLedger | null {
  const raw = probeRaw(ACCOUNT_LEDGER_KEY);
  if (raw === undefined || volatileLedger !== undefined) return null;
  const ledger = raw === null ? { version: 1 as const, rows: [], lastSlot: null } : parseLedger(raw);
  if (!ledger) return null;
  for (const slot of ACCOUNT_SLOTS) {
    const row = rowOf(ledger, slot);
    const agrees = (member: LoginResponse["member"]) =>
      row && !row.removing && row.workspaceId.toLowerCase() === member.workspaceId.toLowerCase() &&
      row.memberId.toLowerCase() === member.id.toLowerCase();
    const keys = slotStorageKeys(slot);
    for (const key of [keys.session, keys.desktopMetadata]) {
      const stored = probeRaw(key);
      if (stored === undefined) return null;
      if (stored === null) continue;
      const member = parsePersistedMetadata(stored)?.member;
      if (!member || !agrees(member)) return null;
      const generation: unknown = JSON.parse(stored).accountGeneration;
      if (generation !== undefined && generation !== row?.generation) return null;
    }
    const store = stores.get(slot);
    const member = store?.getPersistedSession()?.member;
    if (member && (!agrees(member) || store?.binding()?.generation !== row?.generation)) return null;
  }
  return ledger;
}

/**
 * The origin the current slot's token is pinned to (ADR-0227 I-1): the ledger's
 * line for the slot, written when it signed in. Null when there is none yet.
 */
export function accountOrigin(): string | null {
  // Before the ledger has a line (the first boot of this build, a sign-in still
  // being recorded) the single-login rule stands: the server's own origin.
  return active().binding()?.origin ?? originOfBase(absoluteApiBase());
}

/**
 * One ledger change at a time across this origin's tabs (ADR-0227 D1 · I-5):
 * choosing a free slot and reserving it is one step, so two sign-ins being
 * added at once never take the same number. The Locks API where there is one;
 * within this tab a queue either way.
 */
const LEDGER_LOCK_NAME = "momo.accounts.ledger";
let ledgerQueue: Promise<unknown> = Promise.resolve();

function withLedgerLock<T>(work: () => T): Promise<T> {
  const locks = (globalThis.navigator as { locks?: LockManager } | undefined)?.locks;
  const run = (): Promise<T> =>
    locks && typeof locks.request === "function"
      ? (locks.request(LEDGER_LOCK_NAME, () => work()) as Promise<T>)
      : Promise.resolve().then(work);
  const next = ledgerQueue.then(run, run);
  ledgerQueue = next.catch(() => undefined);
  return next;
}

/**
 * An account's things are erased with it (ADR-0227 D5 · I-5, #6176): whatever
 * keeps an account's data outside this module — caches, previews, drafts, the
 * last known usage — listens here and drops that account's share, leaving the
 * other accounts' as they are. `generation` is the erased line's, `"-"` when
 * the slot had none; `workspaceId` null when the slot had no line.
 */
export interface ErasedAccount {
  readonly slot: number;
  readonly generation: string;
  readonly workspaceId: string | null;
  readonly memberId: string | null;
  readonly retainDrafts: boolean;
}
const erasedListeners = new Set<(account: ErasedAccount) => void>();

export function subscribeAccountErased(listener: (account: ErasedAccount) => void): () => void {
  erasedListeners.add(listener);
  return () => {
    erasedListeners.delete(listener);
  };
}

/**
 * This tab moved to another account slot (ADR-0227 D4 · D5, #6368): ephemeral
 * tab memory that must not cross an account boundary clears here, and
 * slot-scoped reactive stores re-read the new slot's state.
 */
export interface AccountSwitchEvent {
  readonly fromSlot: number;
  readonly toSlot: number;
}
const switchListeners = new Set<(event: AccountSwitchEvent) => void>();

export function subscribeAccountSwitch(listener: (event: AccountSwitchEvent) => void): () => void {
  switchListeners.add(listener);
  return () => {
    switchListeners.delete(listener);
  };
}

function announceSwitched(fromSlot: number, toSlot: number): void {
  if (fromSlot === toSlot) return;
  const event: AccountSwitchEvent = { fromSlot, toSlot };
  for (const listener of switchListeners) {
    try {
      listener(event);
    } catch {
      // One listener's failure does not block the switch or other cleanups.
    }
  }
}

/**
 * 계정 추가 길(`addAccount`)로 칸에 계정이 새로 앉거나 다시 열렸다(ADR-0227 D8 · #6422).
 * 지워진 칸을 닫아 둔 초안 저장소 등이 새로고침 없이 이 칸의 쓰기를 다시 연다.
 */
export interface AccountAddedEvent {
  readonly slot: number;
  readonly memberId: string;
  readonly session: LoginResponse;
}
const addedListeners = new Set<(event: AccountAddedEvent) => void>();

export function subscribeAccountAdded(listener: (event: AccountAddedEvent) => void): () => void {
  addedListeners.add(listener);
  return () => {
    addedListeners.delete(listener);
  };
}

function announceAdded(slot: number, memberId: string, session: LoginResponse): void {
  const event: AccountAddedEvent = { slot, memberId, session };
  for (const listener of addedListeners) {
    try {
      listener(event);
    } catch {
      // One listener's failure does not block account adoption.
    }
  }
}

/**
 * Another tab signed this tab's account out, or signed one in where this tab
 * had none or another (#4253). What this tab still held for whoever was on it
 * goes with that, as it does when they sign out here (`app/session.tsx`). A
 * rotation is not one of these, nor is an expiry: the same person goes on.
 */
const elsewhereListeners = new Set<() => void>();

export function subscribeSignedElsewhere(listener: () => void): () => void {
  elsewhereListeners.add(listener);
  return () => {
    elsewhereListeners.delete(listener);
  };
}

/** Told before the store notifies, so the next screen starts without it. A slot this tab is not showing says nothing. */
function announceSignedElsewhere(slot: number): void {
  if (slot !== currentSlot) return;
  for (const listener of elsewhereListeners) {
    try {
      listener();
    } catch {
      // One listener's failure does not hold back the session change.
    }
  }
}

function announceErased(slot: number, row: LedgerRow | null, retainDrafts = false): void {
  try {
    sessionStorage.removeItem(slotScopedName("momo.web.deviceLinkLive.v1", slot));
  } catch {
    // Tab storage is optional.
  }
  const account: ErasedAccount = { slot, generation: row?.generation ?? "-", workspaceId: row?.workspaceId ?? null, memberId: row?.memberId ?? null, retainDrafts };
  for (const listener of erasedListeners) {
    try {
      listener(account);
    } catch {
      // One listener's failure does not keep the others' data behind.
    }
  }
}

/** A fresh slot generation (I-3, I-5). */
function newGeneration(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now()}-${Math.random()}`;
  }
}

function identityOf(
  slotStore: SlotStore,
  base: string = absoluteApiBase()
): { origin: string; base: string; workspaceId: string; memberId: string } | null {
  const member = slotStore.getPersistedSession()?.member;
  const origin = originOfBase(base);
  return member && origin ? { origin, base, workspaceId: member.workspaceId, memberId: member.id } : null;
}

/**
 * Erase slots (D3 · I-5): mark each "removing" in the ledger first, then its
 * secrets and stored record, then drop its line. A run cut off in the middle
 * leaves the mark, and the next start finishes that slot only.
 */
function eraseSlots(slots: readonly number[], ledger: AccountLedger | null): AccountLedger | null {
  if (slots.length === 0) return ledger;
  for (const slot of slots) announceErased(slot, rowOf(ledger, slot));
  let next = ledger;
  if (next) {
    for (const slot of slots) if (rowOf(next, slot)) next = markRemoving(next, slot);
    writeLedger(next);
  }
  for (const slot of slots) {
    const slotStore = storeFor(slot);
    if (slot === currentSlot) slotStore.wipe();
    else slotStore.wipeStored();
  }
  if (!next) return next;
  if (isDesktop()) {
    // The keychain deletes are queued, not done: each mark stays until its
    // slot's delete has run (I-5), so a run cut off before it finishes that
    // slot on the next start instead of reading the item back as a sign-in.
    afterKeychain(slots, (settled) => {
      let now = readLedger();
      if (!now) return;
      for (const slot of slots) if (settled.has(slot) && rowOf(now, slot)?.removing) now = dropRow(now, slot);
      writeLedger(now);
    });
    return next;
  }
  for (const slot of slots) next = dropRow(next, slot);
  writeLedger(next);
  return next;
}

/**
 * Run `then` once the slots' queued keychain writes have run (desktop), with
 * the slots whose queue settled in time; at once in a browser, where every
 * write is already done.
 */
function afterKeychain(slots: readonly number[], then: (settled: ReadonlySet<number>) => void): void {
  if (!isDesktop()) {
    then(new Set(slots));
    return;
  }
  const generations = slots.map(slot => rowOf(readLedger(), slot)?.generation);
  void Promise.all(slots.map((slot) => storeFor(slot).keychainSettled())).then((done) => {
    then(new Set(slots.filter((slot, at) => done[at] && rowOf(readLedger(), slot)?.generation === generations[at])));
  });
}

/** Bring the ledger in line with slot 1's entry (D3), then finish and sweep. */
function reconcileWith(
  probe: FirstSlotProbe,
  slotStates?: ReadonlyMap<number, "present" | "absent" | "unreadable">,
  atStart = false,
  fromSignIn = false
): LedgerRow | null {
  const raw = probeRaw(ACCOUNT_LEDGER_KEY);
  let ledger = readLedger();
  if (volatileLedger === undefined && (raw === undefined || (raw !== null && !ledger))) {
    if (fromSignIn) throw new Error("account ledger unavailable");
    return null;
  }
  // A run that stopped mid-erase: finish those slots first (slot 1's own mark
  // is reconciled against its entry below).
  const unfinished = unfinishedRemovals(ledger).filter((slot) => slot !== FIRST_SLOT);
  ledger = eraseSlots(unfinished, ledger);
  const before = ledger;
  const firstBefore = rowOf(ledger, FIRST_SLOT);
  const handle = storeFor(FIRST_SLOT).getRefreshToken();
  const finishesItem = !isDesktop() || (handle !== null && handle === readRaw(FIRST_PENDING_CLEAR));
  const out = reconcileFirstSlot(ledger, probe, { generation: newGeneration(), nowMs: Date.now() }, atStart && finishesItem, fromSignIn);
  // Slot 1's own entry is wiped from here only when the ledger has just
  // dropped its line: a removal of that same account that a run left
  // unfinished (D3). Otherwise it is already gone (absent), or it now holds the
  // sign-in that won (present).
  const finishesFirst =
    atStart && probe.kind === "present" && firstBefore?.removing === true && out.ledger !== null && !rowOf(out.ledger, FIRST_SLOT);
  // Another person now holds slot 1 — a sign-in here or another tab's — while
  // its line was still the previous account's (decision ①, security r3 L5):
  // what that account kept for its own next sign-in goes with it now. Before
  // the new line is stored, so nothing of the new sign-in is erased.
  const firstAfter = out.ledger ? rowOf(out.ledger, FIRST_SLOT) : null;
  if (out.ledger) {
    ledger = out.ledger;
    // Finishing slot 1's removal on the desktop: its mark is kept until the
    // keychain delete has removed the item (I-5), never dropped before it.
    const saved = writeLedger(finishesFirst && isDesktop() && firstBefore ? withRow(ledger, firstBefore) : ledger, fromSignIn);
    if (saved && atStart && probe.kind === "present" && firstAfter) {
      storeFor(FIRST_SLOT).bindSession(firstAfter);
    }
    if (firstBefore && !firstBefore.removing && firstAfter && firstAfter.generation !== firstBefore.generation) {
      announceErased(FIRST_SLOT, firstBefore);
    }
  }
  if (finishesFirst) {
    announceErased(FIRST_SLOT, firstBefore ?? null);
    const first = storeFor(FIRST_SLOT);
    if (currentSlot === FIRST_SLOT) first.wipe();
    else first.wipeStored();
    dropFirstRowOnceCleared();
  }
  const erase = out.erase.filter((slot) => slot !== FIRST_SLOT);
  // The erased accounts' lines as they were before the reconcile dropped them:
  // their workspace and generation name the data that goes with them.
  for (const slot of erase) announceErased(slot, rowOf(before, slot));
  for (const slot of erase) {
    const slotStore = storeFor(slot);
    if (slot === currentSlot) slotStore.wipe();
    else slotStore.wipeStored();
  }
  const states = slotStates ?? webSlotStates();
  const orphans = orphanSlots(ledger, states);
  eraseSlots(orphans, null);
  if (!rowOf(readLedger(), currentSlot) && currentSlot !== FIRST_SLOT) {
    const previous = currentSlot;
    currentSlot = startingSlot();
    nextSessionEpoch();
    announceSwitched(previous, currentSlot);
  }
  return rowOf(ledger, FIRST_SLOT);
}

/**
 * Slot 1 was signed out and the app closed before the keychain answered: its
 * record is gone, and its item may still be there (I-5). This is the one start
 * that touches slot 1's item with nothing to resume (MOMO-606), and only when
 * the duty that run left names the item: the shell deletes it while it is still
 * the one named, so a sign-in that has taken its place stays. An item without a
 * name is left as it was. Nobody waits for this: the first screen comes before
 * the keychain's answer, and a sign-in made meanwhile is queued behind it. A
 * keychain that refuses keeps the duty and the mark for the next start.
 */
function finishFirstSlotClear(): void {
  if (!isShellHandle(readRaw(FIRST_PENDING_CLEAR) ?? "")) return;
  storeFor(FIRST_SLOT).finishClear();
  dropFirstRowOnceCleared();
}

/** Slot 1's line goes once its keychain delete has run (I-5). */
function dropFirstRowOnceCleared(): void {
  afterKeychain([FIRST_SLOT], (settled) => {
    const now = readLedger();
    if (now && settled.has(FIRST_SLOT) && rowOf(now, FIRST_SLOT)?.removing) writeLedger(dropRow(now, FIRST_SLOT));
  });
}

/** Web storage answers present/absent for every slot; it cannot be "unreadable". */
function webSlotStates(): Map<number, "present" | "absent" | "unreadable"> {
  const states = new Map<number, "present" | "absent" | "unreadable">();
  for (const slot of ACCOUNT_SLOTS) {
    const keys = slotStorageKeys(slot);
    const records = [probeRaw(keys.session), probeRaw(keys.desktopMetadata)];
    states.set(slot, records.includes(undefined) ? "unreadable" : records.some(value => value !== null) ? "present" : "absent");
  }
  return states;
}

/**
 * Slot 1's entry as its store sees it. A session with no origin to pin it to
 * (no page origin to resolve against) is left alone, like an unreadable one.
 */
function firstSlotProbe(base: string = absoluteApiBase()): FirstSlotProbe {
  const first = storeFor(FIRST_SLOT);
  if (probeRaw(slotStorageKeys(FIRST_SLOT).session) === undefined || !first.acceptsStoredGeneration()) return { kind: "unreadable" };
  const identity = identityOf(first, base);
  if (identity && first.binding()?.generation !== rowOf(readLedger(), FIRST_SLOT)?.generation) {
    return { kind: "unreadable" };
  }
  if (identity) return { kind: "present", identity };
  return first.getPersistedSession() ? { kind: "unreadable" } : { kind: "absent" };
}

// ---- the module's surface: the current slot's store ----------------------------

/**
 * Where the refresh token is being kept, after `initSessionStore()` has settled.
 * Exposed so the shell can be honest about a degraded run rather than implying a
 * guarantee it is not delivering.
 */
export function getSessionStorageMode(): SessionStorageMode {
  return active().getStorageMode();
}

/**
 * Settle where the refresh token lives, and load it if it lives somewhere async.
 *
 * MUST be awaited before the first render (see `main.tsx`). `hasPersistedSession()`
 * is read synchronously on the first render to decide "restoring" vs "anonymous",
 * and that decision is final — rendering before the keychain answers would drop a
 * signed-in person on the login screen and leave them there.
 *
 * Then the account ledger is reconciled with slot 1's entry (ADR-0227 D3): with
 * one sign-in that writes the ledger's one line and nothing else.
 */
let bootPromise: Promise<void> | null = null;
export function initSessionStore(): Promise<void> {
  bootPromise ??= (async () => {
    if (isDesktop()) {
      // Whether slot 1 has a session to resume, read BEFORE its hydrate (which
      // drops a record whose token it could not read). Only then is slot 1's
      // keychain item read here (MOMO-606).
      const hasFirst =
        readRaw(slotStorageKeys(FIRST_SLOT).desktopMetadata) !== null ||
        readRaw(slotStorageKeys(FIRST_SLOT).session) !== null;
      const fallback = readRaw(FIRST_PENDING_CLEAR) !== null && readRaw(slotStorageKeys(FIRST_SLOT).session) !== null;
      const states = await desktopKeychain.slotStates(hasFirst && !fallback);
      // No word for slot 1 when it had something stored is not "absent" (I-5).
      const firstState: SlotState | undefined = hasFirst ? (states.get(FIRST_SLOT) ?? "unreadable") : undefined;
      await storeFor(FIRST_SLOT).initSessionStore(firstState);
      // Every listed slot settles where its token lives, so a switch finds it —
      // each with ITS OWN item's state, so an unreadable one is kept (I-5).
      for (const row of readLedger()?.rows ?? []) {
        if (row.slot !== FIRST_SLOT && !row.removing) {
          await storeFor(row.slot).initSessionStore(states.get(row.slot) ?? "unreadable");
        }
      }
      // Slot 1 is "absent" only when nothing was stored for it or the shell
      // said its item is absent. A session that did not load for any other
      // reason (the read failed after the sweep, the keychain did not answer)
      // is unreadable, never absence (I-5).
      let probe = firstSlotProbe();
      if (probe.kind === "absent" && hasFirst && firstState !== "absent") probe = { kind: "unreadable" };
      // Slot 1 marked "removing" whose record is already gone (code r3 High 3,
      // decision ⑦): start does not read slot 1's item (MOMO-606), so nothing
      // confirmed the item is gone. The mark — the duty to finish it — stays
      // until the shell says the item is gone (`finishFirstSlotClear` asks it
      // to delete one that is named) or a sign-in in slot 1 overwrites it.
      if (probe.kind === "absent" && firstState !== "absent" && rowOf(readLedger(), FIRST_SLOT)?.removing) {
        probe = { kind: "unreadable" };
      }
      if (probe.kind === "present" && !fallback && firstState !== "unreadable") {
        const pending = readRaw(FIRST_PENDING_CLEAR);
        const loaded = storeFor(FIRST_SLOT).getRefreshToken();
        if (pending && isShellHandle(pending) && loaded && isShellHandle(loaded) && loaded !== pending) writeRaw(FIRST_PENDING_CLEAR, null);
      }
      if (firstState === "absent" && !fallback && probe.kind === "absent") writeRaw(FIRST_PENDING_CLEAR, null);
      reconcileWith(probe, states, true);
      if (!hasFirst) finishFirstSlotClear();
    } else {
      await storeFor(FIRST_SLOT).initSessionStore();
      if (currentSlot !== FIRST_SLOT) await active().initSessionStore();
      reconcileWith(firstSlotProbe(), undefined, true);
    }
  })();
  return bootPromise;
}

export function getAccessToken(): string | null {
  return active().getAccessToken();
}

export function getRefreshToken(): string | null {
  return active().getRefreshToken();
}

export function getPersistedSession(): PersistedSession | null {
  return active().getPersistedSession();
}

/** True when a reload has something to resume from, checked before any await. */
export function hasPersistedSession(): boolean {
  return active().getPersistedSession() !== null;
}

/**
 * 이 기기에 정상 로그인(`state === "ok"`이고 지우는 중이 아닌) 칸이 남아 있는가.
 * `excludeSlot`을 넘기면 그 칸을 빼고 센다(부팅 청소와 로그아웃 경계가 같은 기준을 쓴다 · #6368).
 */
function hasSignedInAccount(excludeSlot?: number): boolean {
  const ledger = readLedger();
  if (ledger?.rows.some((row) => row.slot !== excludeSlot && !row.removing && row.state === "ok")) {
    return true;
  }
  return excludeSlot === undefined && hasPersistedSession();
}

/** True when any account slot on this device still holds a usable sign-in. */
export function hasAnyPersistedSession(): boolean {
  return hasSignedInAccount();
}

/** Set when a 401 survived a rotation attempt: the session is over, not slow. */
export function getAuthExpired(): boolean {
  return active().getAuthExpired();
}

export function markAuthExpired(): void {
  active().markAuthExpired();
}

/** Full login response to session state (the access token stays in memory). */
export function applyLogin(response: LoginResponse): void {
  const slotStore = active();
  // The line first (see `portFor`'s applyLogin).
  recordSignIn(slotStore, response);
  slotStore.applyLogin(response);
}

/** Keep a server-confirmed self member across reload (same write as login). */
export function replacePersistedMember(member: LoginResponse["member"]): void {
  active().replacePersistedMember(member);
}

/** Rotation result to a new pair; identity and websocket address are unchanged. */
export function applyRotation(newAccess: string, newRefresh: string): void {
  active().applyRotation(newAccess, newRefresh);
}

/**
 * The host half of the core's rotation (SessionPort.exclusiveRotation): lock,
 * re-read, rotate, flush, release — under the current slot's own lock.
 */
export function exclusiveRotation<T>(work: () => Promise<T>): Promise<T> {
  return active().exclusiveRotation(work);
}

/**
 * SessionPort.refreshThroughHost (#3106): in keychain mode the shell carries
 * the refresh — token, proof, POST, keychain write — and answers with a
 * handle. Null (the core POSTs itself) in a browser or a run demoted to web
 * storage, where this module still holds the token.
 */
export function refreshThroughHost(request: HostRefreshRequest): Promise<HostRefreshAnswer | null> {
  return active().refreshThroughHost(request);
}

/**
 * SessionPort.revokeThroughHost (#3106): logout's server half with the token
 * the shell holds (the shell also rotates it with a proof when the access
 * token has expired). False in a browser or a demoted run.
 */
export function revokeThroughHost(request: HostRevokeRequest): Promise<boolean | "revoked"> {
  return active().revokeThroughHost(request);
}

/**
 * A sign-in is landing in `slotStore`: its ledger line is written first (D1,
 * D3), from the sign-in's own answer and the server it was issued by — the
 * device's chosen server in this tick, which `refuseIfServerMoved` has just
 * held it to.
 */
function recordSignIn(slotStore: SlotStore, response: LoginResponse): void {
  const base = absoluteApiBase();
  const origin = originOfBase(base);
  if (!origin) {
    if (readLedger()) throw new Error("account issuer unavailable");
    return;
  }
  const identity = { origin, base, workspaceId: response.member.workspaceId, memberId: response.member.id };
  if (slotStore.slot === FIRST_SLOT) {
    if (isDesktop() && rowOf(readLedger(), FIRST_SLOT)?.removing && !readRaw(FIRST_PENDING_CLEAR)) {
      if (!writeRaw(FIRST_PENDING_CLEAR, UNIDENTIFIED_ITEM)) throw new Error("account cleanup could not be saved");
    }
    slotStore.bindSession(reconcileWith({ kind: "present", identity }, undefined, false, true));
    return;
  }
  const ledger = readLedger();
  const previous = rowOf(ledger, slotStore.slot);
  const keepWorkspaceName =
    previous && sameAccount(previous, identity) && !previous.removing ? previous.workspaceName : undefined;
  const row: LedgerRow = {
    slot: slotStore.slot,
    generation: previous && sameAccount(previous, identity) && !previous.removing ? previous.generation : newGeneration(),
    ...identity,
    ...(keepWorkspaceName ? { workspaceName: keepWorkspaceName } : {}),
    addedAtMs: previous?.addedAtMs ?? Date.now(),
    state: "ok",
  };
  // Another person takes the slot (decision ①, security r3 L5): what the
  // previous account kept for its own next sign-in goes now.
  // The same rules as a sign-in landing in slot 1 (D1 · I-15): the sign-in that
  // just succeeded wins. A slot on another origin cannot stay beside it (one
  // origin per ledger in stage 1), and another slot holding the same place
  // (workspace on this origin) is emptied, so one place has one account.
  const erase = (ledger?.rows ?? [])
    .filter((other) => other.slot !== row.slot)
    .filter(
      (other) =>
        other.origin !== row.origin ||
        other.workspaceId.toLowerCase() === row.workspaceId.toLowerCase()
    )
    .map((other) => other.slot);
  const next = withRow(ledger, row);
  writeLedger(next, true);
  if (previous && !previous.removing && previous.generation !== row.generation) announceErased(row.slot, previous);
  eraseSlots(erase, next);
  slotStore.bindSession(row);
}

function onStorage(event: StorageEvent): void {
  if (volatileLedger !== undefined) return;
  if (event.key === ACCOUNT_LEDGER_KEY) {
    // Another tab added, removed or reconciled a slot. This tab's slot may be
    // gone: then it moves to what is left (D2).
    // With no ledger at all (another tab signed out of every account) the tab
    // goes back to slot 1, where the next sign-in belongs (I-6).
    if (!rowOf(readLedger(), currentSlot) && (readLedger() !== null || currentSlot !== FIRST_SLOT)) {
      const previous = currentSlot;
      // The line can be gone before its record's own event arrives here.
      if (storeFor(previous).getPersistedSession()) announceSignedElsewhere(previous);
      currentSlot = startingSlot();
      nextSessionEpoch();
      announceSwitched(previous, currentSlot);
      notify();
    }
    return;
  }
  let firstRead: Promise<void> | void = undefined;
  for (const slotStore of stores.values()) {
    const read = slotStore.onStorage(event);
    if (slotStore.slot === FIRST_SLOT) firstRead = read;
  }
  // A single-login tab of the previous build signed out or in on slot 1 (D3):
  // reconcile when slot 1's record moved.
  if (event.key === null || event.key === slotStorageKeys(FIRST_SLOT).session || event.key === slotStorageKeys(FIRST_SLOT).desktopMetadata) {
    // The server that sign-in was stored with is the shared store's now, not
    // the one this tab read at start (another build may have moved it).
    const reconcile = () => {
      if (event.key && event.newValue !== probeRaw(event.key)) return;
      if (readLedger() !== null) reconcileWith(firstSlotProbe(storedAbsoluteApiBase()));
    };
    if (firstRead) void firstRead.then(reconcile);
    else reconcile();
  }
}

try {
  globalThis.addEventListener?.("storage", onStorage as EventListener);
} catch {
  // Not a window: there are no other tabs to hear from.
}

/**
 * Complete local erasure of the current slot: the in-memory access token, the
 * stored refresh token and every byte of stored metadata. Called
 * unconditionally on logout, before the network revocation is even attempted,
 * so a failed or slow revoke can never leave a usable token behind on this
 * device.
 *
 * In keychain mode the in-memory half is gone the instant this returns; the
 * credential-store delete is queued behind any write still in flight, so the
 * ordering holds even when a rotation was mid-air when logout was clicked.
 *
 * The ledger follows (ADR-0227 D7): a slot whose refresh was refused keeps its
 * line as "다시 로그인 필요"; a slot signed out loses it, marked "removing"
 * first so a run cut off here finishes on the next start.
 */
export function clearSession(reason?: "signed-out"): void {
  clearSlotSession(currentSlot, reason === "signed-out");
}

/**
 * `clearSession` for any slot; the device-wide wipes only for the current one.
 * `signedOut`: the person ended this account, so its line and its things go
 * whatever its state — a line waiting for a sign-in included (D7).
 */
/** Best-effort clear of any shell preview/approval pin and staged file on session transition (#7459). */
function clearDevMcpInstallOnSessionTransition(): void {
  try {
    void tauriBridge.devMcpInstallClearStaged?.();
  } catch {
    // Partial unit-test mocks of `./tauri` may omit `devMcpInstallClearStaged`.
  }
}

function clearSlotSession(slot: number, signedOut = false): void {
  if (slot === currentSlot) {
    clearDevMcpInstallOnSessionTransition();
  }
  const slotStore = storeFor(slot);
  let ledger = readLedger();
  const row = rowOf(ledger, slotStore.slot);
  // Otherwise a slot already marked "다시 로그인 필요" stays so when it is
  // cleared again (the screen's expiry effect follows the core's own wipe):
  // its line and its account's things wait for the same account's next
  // sign-in (D7, O-9).
  const expired = !signedOut && (slotStore.getAuthExpired() || row?.state === "reauth");
  // Only drafts and AI defaults survive expiry for the same account's next sign-in.
  announceErased(slotStore.slot, row, expired);
  if (ledger && row && !expired) {
    ledger = markRemoving(ledger, slotStore.slot);
    writeLedger(ledger);
  }
  slotStore.wipe();
  if (ledger && row) {
    if (expired) writeLedger(markReauth(ledger, slotStore.slot));
    // The line goes once the slot's keychain delete has run (I-5).
    else
      afterKeychain([slotStore.slot], (settled) => {
        const now = readLedger();
        if (now && settled.has(slotStore.slot) && rowOf(now, slotStore.slot)?.removing) {
          writeLedger(dropRow(now, slotStore.slot));
        }
      });
  }
  const remainingOther = hasSignedInAccount(slotStore.slot);
  if (slot !== currentSlot) {
    if (!remainingOther) {
      forgetWallpaperOnSignOut();
      void forgetExpressionDiskOnSignOut();
    }
    notify();
    return;
  }

  if (remainingOther) {
    // 다른 계정이 기기에 남아 있으면 기기 배경 사진은 유지하고, 나가는 칸의 표현 캐시만 비운다(ADR-0227 D5).
    void forgetExpressionDiskForSlot(slotStore.slot, row?.workspaceId ?? null, row?.memberId ?? null);
  } else {
    // 배경 사진은 사람의 것이다(ADR-0189 증보 3 D4): 마지막 계정이 떠나는 세션 경계에서 지운다.
    forgetWallpaperOnSignOut();
    // 이모티콘 그림의 기기 캐시도 같은 자리에서 지운다(ADR-0218 §14 M2.5): 세대를 먼저 동기로 올리고 삭제는 비동기. 어떤 실패도 던지지 않는다.
    void forgetExpressionDiskOnSignOut();
  }
  notify();
}

// ---- switching, adding, removing (ADR-0227 D4 · D7 · D8) -----------------------

/**
 * Make `slot` this tab's current account (D4). The session epoch moves first,
 * so nothing still in the air for the previous account lands on this one (I-3).
 * False when the slot holds no usable account.
 */
export function switchAccount(slot: number): boolean {
  const row = rowOf(readLedger(), slot);
  if (!row || row.removing || row.state !== "ok") return false;
  if (slot === currentSlot) return true;
  const previous = currentSlot;
  clearDevMcpInstallOnSessionTransition();
  nextSessionEpoch();
  currentSlot = slot;
  writeTabSlot(slot);
  const ledger = readLedger();
  if (ledger) writeLedger({ ...ledger, lastSlot: slot });
  announceSwitched(previous, slot);
  void active().initSessionStore();
  notify();
  return true;
}

export type AddAccountResult =
  | { kind: "added"; slot: number }
  | { kind: "existing"; slot: number }
  | { kind: "replace-needs-confirmation"; slot: number }
  | { kind: "full" };

/**
 * No account can be added on this device (ADR-0227 O-1: nine): no free slot and
 * no line waiting for its own sign-in ("다시 로그인 필요" is restored in place).
 * The one predicate both the add itself and the screen that offers it read.
 */
export function accountSlotsFull(ledger: AccountLedger | null = readLedger()): boolean {
  const hasReauthSlot = ledger?.rows.some((row) => !row.removing && row.state === "reauth") ?? false;
  return freeSlot(ledger) === null && !hasReauthSlot;
}

/**
 * Add an account by signing in (D8). The origin is admitted BEFORE anything is
 * sent (I-15), the sign-in goes out without touching the current account, and
 * only a sign-in that succeeded takes a slot and becomes current (I-8). A
 * failure throws the sign-in's own error and leaves no trace.
 */
export function addAccount(credentials: {
  email: string;
  password: string;
  workspace?: string;
  /** The server to sign in to; this device's server when absent. */
  server?: string;
}): Promise<AddAccountResult> {
  return addIssuedAccount(credentials.server, (base) =>
    authenticate(credentials.email, credentials.password, credentials.workspace, base)
  );
}

/**
 * Add an account by redeeming an invite (D8 ②), the same steps as `addAccount`:
 * the origin is admitted and a full device is refused BEFORE the join is sent
 * (a join creates a member, which revoking the pair afterwards would not undo),
 * and only a join that succeeded takes a slot and becomes current (I-8).
 */
export function addAccountByInvite(invite: {
  code: string;
  email: string;
  password: string;
  displayName?: string;
  /** The server the invite belongs to; this device's server when absent. */
  server?: string;
}): Promise<AddAccountResult> {
  return addIssuedAccount(invite.server, (base) =>
    redeemInvite(invite.code, invite.email, invite.password, invite.displayName, base)
  );
}

async function addIssuedAccount(
  server: string | undefined,
  issue: (base: string) => Promise<LoginResponse>
): Promise<AddAccountResult> {
  const base = server ?? apiBase();
  const absolute = server ?? absoluteApiBase();
  // A sign-in not yet in the ledger (it was made before this build's first
  // reconcile) takes its line first, so it is never mistaken for a free slot 1.
  if (!readLedger()) reconcileWith(firstSlotProbe());
  const ledger = readLedger();
  admitAccountOrigin(ledger, absolute);
  if (accountSlotsFull(ledger)) return { kind: "full" };
  const response = await issue(base);
  const origin = originOfBase(absolute);
  // Choose and reserve in one step (I-5): the reserved line is marked
  // "removing" until the sign-in is adopted, so no other add takes the number,
  // and a run cut off before adopting it finishes the removal on the next start.
  let reservation: string | null = null;
  const placement = await withLedgerLock(() => {
    const now = readLedger();
    const chosen = origin
      ? placeAccount(now, { origin, workspaceId: response.member.workspaceId, memberId: response.member.id })
      : ({ kind: "full" } as const);
    if (chosen.kind === "existing") reservation = rowOf(now, chosen.slot)?.generation ?? null;
    if (chosen.kind === "new" && origin) {
      reservation = newGeneration();
      writeLedger(
        withRow(now, {
          slot: chosen.slot,
          generation: reservation,
          origin,
          workspaceId: response.member.workspaceId,
          memberId: response.member.id,
          addedAtMs: Date.now(),
          state: "ok",
          removing: true,
        }), true
      );
    }
    return chosen;
  }).catch(error => {
    void revokeIssuedPair(response, base);
    throw error;
  });
  // The account is already here but signed out ("다시 로그인 필요", D7) — or
  // its slot cannot be switched to: this sign-in is what restores it, in its
  // own slot (same generation: its data is still its own).
  const recovers = placement.kind === "existing" && !switchAccount(placement.slot);
  if (placement.kind === "full" || placement.kind === "replace" || (placement.kind === "existing" && !recovers)) {
    // Nothing takes this pair: end it where it was minted (best effort).
    void revokeIssuedPair(response, base);
    if (placement.kind === "existing") return { kind: "existing", slot: placement.slot };
    if (placement.kind === "replace") return { kind: "replace-needs-confirmation", slot: placement.slot };
    return { kind: "full" };
  }
  const slot = placement.slot;
  // The new slot's store settles where its token will live first (the desktop
  // keychain), so the sign-in and its bind refresh go through the shell.
  await storeFor(slot).initSessionStore();
  if (rowOf(readLedger(), slot)?.generation !== reservation) {
    void revokeIssuedPair(response, base);
    throw new Error("account slot changed");
  }
  const previous = currentSlot;
  clearDevMcpInstallOnSessionTransition();
  nextSessionEpoch();
  currentSlot = slot;
  writeTabSlot(slot);
  announceSwitched(previous, slot);
  try {
    adoptAuthenticated(response, base);
  } catch (error) {
    // Not adopted (the server moved meanwhile): the current account stays (I-8),
    // and a reservation this add made is given back.
    nextSessionEpoch();
    currentSlot = previous;
    writeTabSlot(previous);
    announceSwitched(slot, previous);
    const left = readLedger();
    if (!recovers && left && rowOf(left, slot)?.removing && rowOf(left, slot)?.generation === reservation) writeLedger(dropRow(left, slot));
    throw error;
  }
  const after = readLedger();
  if (after) writeLedger({ ...after, lastSlot: slot });
  announceAdded(slot, response.member.id, response);
  return recovers ? { kind: "existing", slot } : { kind: "added", slot };
}

/**
 * 「○○에서 로그아웃」 for a slot this tab is NOT showing (D7). The device side
 * is done before this returns — its secrets, record and account data go, its
 * line goes, the other slots stay — and the server side follows with that
 * slot's own tokens, to its own pin (`logoutAccount`). The promise answers
 * what the server said; whatever it says, nothing of the slot is left on the
 * device (an unconfirmed revocation ends on its own when the token expires).
 * A line that is waiting for a sign-in ("다시 로그인 필요") has no token left
 * to revoke and is only erased. The current slot signs out through the core's
 * `logout()`.
 */
export function forgetAccount(slot: number): Promise<SignOutOutcome> {
  if (!isAccountSlot(slot) || slot === currentSlot) return Promise.resolve("nothing");
  const outcome = signOutSlot(slot);
  notify();
  return outcome;
}

/**
 * 「워크스페이스 나가기」 for a usable slot this tab is NOT showing (ADR-0227 D7, #7188): that slot's own port, to
 * the workspace its ledger line names. The current slot leaves through the core's `leaveWorkspace`.
 */
export async function leaveWorkspaceInSlot(slot: number): Promise<{ memberId: string; status: string }> {
  const usable = () => {
    const row = rowOf(readLedger(), slot);
    if (!isAccountSlot(slot) || slot === currentSlot || !row || row.removing || row.state !== "ok") throw new Error("slot_not_idle");
    return row;
  };
  usable();
  await ensureSlotStoreReady(slot);
  return leaveWorkspaceAs(portFor(slot), usable().workspaceId);
}

/** One slot not on screen: server revocation for a usable line, device erase for every case. */
function signOutSlot(slot: number): Promise<SignOutOutcome> {
  const row = rowOf(readLedger(), slot);
  if (row && row.state === "ok" && !row.removing && storeFor(slot).getRefreshToken()) {
    // The core wipes the slot (its `clearSession`) before its first await.
    return logoutAccount(portFor(slot));
  }
  eraseSlots([slot], readLedger());
  return Promise.resolve("nothing");
}

/**
 * Moving the device's server ends every account on it, not only the one on
 * screen (ADR-0227 I-1 · D7, #5816): a slot left behind would keep a token
 * under a server it does not belong to. Each slot not on screen signs out
 * with its own tokens to its own server, the one on screen through the core's
 * `logout()` exactly as a single sign-in always did, a line waiting for a
 * sign-in is erased, and the tab is left on slot 1, where the next sign-in
 * belongs. Runs before the chosen server changes. True when the account on
 * screen had a session to end.
 */
function endEveryAccountForServerMove(): boolean {
  const idle = (readLedger()?.rows ?? []).filter((row) => row.slot !== currentSlot).map((row) => row.slot);
  for (const slot of idle) void signOutSlot(slot);
  const signedIn = active().getRefreshToken() !== null;
  if (signedIn) void logout();
  else if (rowOf(readLedger(), currentSlot)) eraseSlots([currentSlot], readLedger());
  if (currentSlot !== FIRST_SLOT) {
    const previous = currentSlot;
    nextSessionEpoch();
    currentSlot = FIRST_SLOT;
    writeTabSlot(FIRST_SLOT);
    announceSwitched(previous, FIRST_SLOT);
    notify();
  }
  return signedIn;
}

onServerMove(endEveryAccountForServerMove);

/** One account slot's sign-out, as `forgetAllAccounts` answers it. */
export interface SlotSignOut {
  readonly slot: number;
  readonly outcome: SignOutOutcome;
}

/**
 * 「모든 워크스페이스에서 로그아웃」 (D7), one entry point: every listed slot —
 * the one on screen, the others, a line waiting for a sign-in — signs out,
 * each with its own tokens to its own server, and every slot 1..9 is erased on
 * this device whether listed or not. The device half is done before this
 * returns, whatever the servers do; the promise answers each signed-out slot's
 * server outcome (`revoked` · `unconfirmed` · `nothing`), the one on screen
 * first. Each line goes once its slot's keychain delete has run (I-5), and a
 * ledger left with no line goes at once. Device things (theme, language,
 * window places) stay.
 */
export function forgetAllAccounts(options: LogoutOptions = {}): Promise<SlotSignOut[]> {
  const onScreen = currentSlot;
  const listed = (readLedger()?.rows ?? []).map((row) => row.slot);
  // The slots not on screen first, each with its own tokens; each one's device
  // half is done before this goes on.
  const idle = listed
    .filter((slot) => slot !== onScreen)
    .map((slot) => signOutSlot(slot).then((outcome): SlotSignOut => ({ slot, outcome })));
  // The one on screen through the core's sign-out, its device half before the
  // first await — a line waiting for a sign-in included ("signed-out").
  const current = logoutAccount(currentAccount(), options).then((outcome): SlotSignOut => ({ slot: onScreen, outcome }));
  // Slots 1..9 the ledger does not list: their leftovers go from this device.
  eraseSlots(
    ACCOUNT_SLOTS.filter((slot) => slot !== onScreen && !listed.includes(slot)),
    null
  );
  if (readLedger()?.rows.length === 0) writeLedger(null);
  if (currentSlot !== FIRST_SLOT) {
    const previous = currentSlot;
    nextSessionEpoch();
    currentSlot = FIRST_SLOT;
    writeTabSlot(FIRST_SLOT);
    announceSwitched(previous, FIRST_SLOT);
  }
  notify();
  return Promise.all([current, ...idle]);
}

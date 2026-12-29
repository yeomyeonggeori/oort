import {logout, logoutAccount, type LoginResponse, type LogoutOptions, type SignOutOutcome} from '@momo/core/lib/api';
import {
  ACCOUNT_SLOTS,
  FIRST_SLOT,
  dropRow,
  markReauth,
  markRemoving,
  orphanSlots,
  originOfBase,
  reconcileFirstSlot,
  rowOf,
  sameAccount,
  unfinishedRemovals,
  withRow,
  type LedgerRow,
} from '@momo/core/lib/accountSet';
import {
  parsePersistedMetadata,
  parsePersistedSession,
  sessionMetadataOf,
  type PersistedSession,
} from '@momo/core/lib/sessionModel';
import {nextSessionEpoch} from '@momo/core/lib/sessionStamp';
import type {AccountPort, SessionPort} from '@momo/core/runtime/host';
import {AppState} from 'react-native';
import {resetGenericPassword, setGenericPassword} from 'react-native-keychain';
import {refreshKeySupported, signRefreshProof} from '../deviceKey/refreshKey';
import {keychainAccessGroup} from '../push/native';
import {forgetAppRuns} from '../features/appRuns/appRuns';
import {withBackgroundTask} from '../lib/backgroundTask';
import {
  __resetAccountLedger,
  accountLedger,
  copyFace,
  holdLedger,
  holdPush,
  ledgerIsForeign,
  ledgerOnDisk,
  ledgerUnread,
  putLedger,
  restLine,
  seatSignIn,
  sureOf,
  type AccountFace,
} from './accountLedger';
import {
  clearItem,
  clearSlot,
  firstOwner,
  KEYCHAIN_ACCESSIBLE,
  KEYCHAIN_SERVICE,
  ORIGIN_SERVICE,
  readItem,
  readOrigin,
  readSlot,
  slotItemOf,
  writeOrigin,
  writeSlot,
  type VaultRead,
} from './accountVault';
import {appOnlyGroupFrom} from './keychainGroups';
import {NON_SECRET_KEYS, nonSecretStore, rewriteNonSecretStore} from './kv';
import {apiBase, onServerMove} from './serverBase';

// Kept exported from here: `gate/harness` and tests import them from this module.
export {NSE_KEYCHAIN_ACCESS_GROUP} from './keychainGroups';
export {KEYCHAIN_SERVICE} from './accountVault';

// =============================================================================
// Session persistence on iOS (ADR-0137 D7). Split by SECRECY, not convenience —
// the same three-way split the web client documents, resolved to this platform:
//
//   access token   MEMORY ONLY. It lives 15 minutes and is re-minted by a
//                  refresh rotation; writing it anywhere durable buys nothing
//                  and adds a place it can leak from.
//   refresh token  the iOS KEYCHAIN, via `react-native-keychain`. Single-use
//                  rotation (MOMO-300): the server revokes the presented token
//                  as it issues the next pair, so the stored copy must be
//                  replaced in step or the next launch signs the person out.
//   metadata       member identity + the login-returned `realtimeWebSocketUrl`
//                  (ADR-0110). Not secret, and the refresh response does not
//                  repeat them, so a resumed session reads them from MMKV.
//
// ## Why not MMKV for the token
//
// Because MMKV's encryption takes an `encryptionKey` that then has to be kept
// safely somewhere — which is the problem we started with, now with a false
// sense of having solved it. The ADR spells this out (D7) and the core's own
// README repeats it. The keychain is the platform's answer and it is already
// what the Swift kit uses.
//
// ## The synchronous/asynchronous seam
//
// `SessionPort` is synchronous: `@momo/core/lib/api.ts` reads the token inline
// on every request. The keychain is asynchronous. The web client hit exactly
// this on desktop and solved it with a one-shot hydrate awaited before first
// render, plus a serialised write queue — that shape is reused here rather than
// reinvented, including the reason for the queue: two rotations overlapping
// could otherwise land out of order and leave the REVOKED token stored, which
// costs a sign-in on the next launch.
//
// ## Slots (ADR-0227 D1 · D2, #4289)
//
// A phone may hold up to nine sign-ins, one per slot. Everything in this header
// describes ONE slot's store; there is one store per slot and this module's
// exports answer for the slot on screen. Slot 1 is the single sign-in that was
// always here: its keychain item, its metadata key and the values
// written there are byte for byte what the build before slots used, so an update
// asks nobody to sign in again and going back to that build still resumes it
// (I-6, I-7). What slot 1 gains is one ledger line (`accountLedger.ts`) and one
// keychain item naming the server and the owner of its token (`accountVault.ts`).
// Slots 2..9 keep the token, that server and the identity in one item.
//
// Each store is also the account's own port to the core (`currentAccount`): a
// request rotates and retries on the account that sent it, whichever one is on
// screen by then (I-2).
//
// ## The NSE seam — settled by 이행 순서 5 (RN-N1), narrowed by #3121
//
// The notification extension reads ONE keychain item, through the shared access
// group (`src/push/pushFetchSession.ts`, `ios/MomoPushKit/PushNotification.swift`).
// Since #3121 that item is NOT this session: it is a `push_fetch` token minted
// by `POST /v1/auth/push-fetch-token` — two read routes, no refresh half
// (ADR-0188 §8.7). The access token stays in memory, and the REFRESH token below
// is written to the APP-ONLY group (`app.momo.ios.devicekey`, declared by the
// app's entitlements and not the extension's), so the extension has no credential
// that can be spent for a new session.
//
// Why the group is named on every call: with a `keychain-access-groups`
// entitlement present, an item written WITHOUT an explicit group lands in the
// first group listed, and the first group listed is the shared one (its order is
// pinned so that pre-#3121 items did not move). Leaving the group implicit would
// put the refresh token exactly where this change is taking it out of.
//
// Installs from before #3121 hold the refresh token in the shared group. The
// first launch after the upgrade copies it to the app-only group and only then
// deletes the shared copy (`migrateFromShared`); if any step fails the session
// simply keeps working from where it is and the next launch tries again. A
// failed move never signs anyone out.
// =============================================================================

/** The keychain stores one credential; the username half is a fixed label. */
const KEYCHAIN_ACCOUNT = 'refreshToken';

// ---- slot 1's two records, as the build before slots kept them -----------------

/** What slot 1's record holds. An emptied one is no record; one that could not be read is not absent (I-5). */
function recordText(): string | null | undefined {
  try {
    return nonSecretStore().getString(NON_SECRET_KEYS.sessionMetadata) || null;
  } catch {
    return undefined;
  }
}

const metadataIsGone = (): boolean => recordText() === null;

function writeMetadata(value: PersistedSession | null): boolean {
  try {
    const store = nonSecretStore();
    const key = NON_SECRET_KEYS.sessionMetadata;
    if (value === null) {
      try {
        store.remove(key);
      } catch {
        // What it holds now is what counts.
      }
      if (!metadataIsGone()) store.set(key, '');
      return metadataIsGone();
    }
    const raw = JSON.stringify(sessionMetadataOf(value));
    store.set(key, raw);
    return store.getString(key) === raw;
  } catch {
    return false;
  }
}

/** The two team-prefixed groups, or null where the native side cannot name them
 *  (a simulator without the plist key, Jest). Null means "no group", as before. */
function resolveGroups(): {shared: string; appOnly: string} | null {
  const shared = keychainAccessGroup();
  const appOnly = appOnlyGroupFrom(shared);
  return shared && appOnly ? {shared, appOnly} : null;
}

async function storeToken(token: string): Promise<boolean> {
  try {
    const groups = resolveGroups();
    const result = await setGenericPassword(KEYCHAIN_ACCOUNT, token, {
      service: KEYCHAIN_SERVICE,
      accessible: KEYCHAIN_ACCESSIBLE,
      ...(groups ? {accessGroup: groups.appOnly} : {}),
    });
    if (result === false) {
      return false;
    }
    if (sharedSweepPending && groups) {
      sharedSweepPending = !(await sweepShared());
    }
    return true;
  } catch {
    return false;
  }
}

/** Where a loaded token was found. `shared` is the pre-#3121 location. */
type Loaded =
  | {readonly kind: 'present'; readonly secret: string; readonly source: 'app-only' | 'shared' | 'default'}
  | Exclude<VaultRead, {kind: 'present'}>;

/** A place that could not be read ends the search: an older copy found further
 *  on may be one the server has already seen spent. */
async function loadToken(appOnly = false): Promise<Loaded> {
  const groups = resolveGroups();
  const places = groups
    ? ([
        ['app-only', groups.appOnly],
        ['shared', groups.shared],
        // An item from a build older than the shared group sits in the app's own
        // default group, which the extension cannot read: usable, nothing to move.
        ['default', undefined],
      ] as const)
    : ([['default', undefined]] as const);
  for (const [source, group] of places) {
    if (appOnly && groups && source !== 'app-only') break;
    const found = await readItem(KEYCHAIN_SERVICE, group);
    if (found.kind === 'present') return {...found, source};
    if (found.kind === 'unreadable') return found;
  }
  return {kind: 'absent'};
}

/**
 * Move a refresh token found in the shared group to the app-only group.
 *
 * Order is the whole point: write the new copy, READ IT BACK, and only then
 * delete the shared one — and that delete names the shared group explicitly,
 * because a delete with no group would sweep both. Any failure returns with the
 * shared copy intact; the caller has already adopted the token, so nobody is
 * signed out, and the next launch retries.
 */
async function migrateFromShared(token: string): Promise<boolean> {
  const groups = resolveGroups();
  if (!groups) return true;
  // Do not let storeToken sweep the old item before verification.
  sharedSweepPending = false;
  const written = await storeToken(token);
  const kept = written ? await readItem(KEYCHAIN_SERVICE, groups.appOnly) : null;
  if (kept?.kind !== 'present' || kept.secret !== token) {
    sharedSweepPending = true;
    return false;
  }
  sharedSweepPending = !(await sweepShared());
  return true;
}

/** Delete a leftover shared-group copy. Names the shared group explicitly, so
 *  it can never touch the app-only copy. */
async function sweepShared(): Promise<boolean> {
  const groups = resolveGroups();
  if (!groups) {
    return true;
  }
  try {
    await resetGenericPassword({
      service: KEYCHAIN_SERVICE,
      accessGroup: groups.shared,
    });
    return true;
  } catch {
    // Retried at the next launch, or at the next successful write.
    return false;
  }
}

/** True from the moment hydrate finds the refresh token in the shared group
 *  until a sweep of that group has succeeded. While it is set, every
 *  successful app-only write retries the sweep, so a move that failed at launch
 *  does not leave the token where the extension can read it for the whole run. */
let sharedSweepPending = false;

/**
 * Delete slot 1's token and its owner's slip, in whichever group they sit: with no group named the delete matches across
 * all the groups this app can see, which is what a sign-out wants (and what a migration must never do). The service names
 * slot 1's two items and nothing else, so the other slots' stay (#4289).
 *
 * Two states mean something else on this phone, so the order never passes through them, wherever it is cut off:
 *   no record, no token, the slip    the build before slots signed out (it does not know the slip): every slot ends
 *                                    (read so only where the ledger has a line for slot 1)
 *   record and token, no slip        the build before slots signed in: a phone without a ledger adopts them
 */
async function clearFirst(): Promise<boolean> {
  const [one, two] = ledgerOnDisk() ? [ORIGIN_SERVICE, KEYCHAIN_SERVICE] : [KEYCHAIN_SERVICE, ORIGIN_SERVICE];
  return (await clearItem(one)) && clearItem(two);
}

// ---- listeners -------------------------------------------------------------------

const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeSession(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Why a slot's account is no longer in it. */
export interface AccountLeft {
  readonly slot: number;
  /** Who it was; null when the slot never had a line. */
  readonly row: LedgerRow | null;
  /**
   *   signed-out  a person ended it, or the server it belongs to is gone from this phone
   *   replaced    another account took the slot
   *   expired     its sign-in ended; the line waits for the same person
   */
  readonly how: 'signed-out' | 'replaced' | 'expired';
}

const leftListeners = new Set<(left: AccountLeft) => void>();

/** Told before the session listeners, so the next screen starts without what the account left in memory. */
export function subscribeAccountLeft(listener: (left: AccountLeft) => void): () => void {
  leftListeners.add(listener);
  return () => {
    leftListeners.delete(listener);
  };
}

function announceLeft(left: AccountLeft): void {
  for (const listener of leftListeners) {
    listener(left);
  }
}

// ---- one slot ----------------------------------------------------------------------

/**
 * How long a rotation waits for its keychain write before letting go of the
 * background task anyway. Same bound and same reason as the web client's
 * KEYCHAIN_WAIT_MS: the core's single flight is held until this returns, so a
 * write that never answers must not stall every later 401 with it.
 */
export const ROTATION_KEYCHAIN_WAIT_MS = 5_000;

const noop = (): void => {};

function settledWithin(writes: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>(settle => {
    timer = setTimeout(settle, ms);
  });
  return Promise.race([writes.then(noop, noop), late]).finally(
    () => clearTimeout(timer),
  );
}

/** The background task's name, as it shows in iOS diagnostics. */
export const ROTATION_TASK_NAME = 'oort.refresh-rotation';

/**
 *   ready   a sign-in is in memory
 *   empty   there is none to resume here
 *   locked  the keychain did not answer. Nothing is known and nothing was touched.
 */
export type SlotOpened = 'ready' | 'empty' | 'locked';

interface SlotStore extends AccountPort {
  getAuthExpired(): boolean;
  replaceMember(member: LoginResponse['member']): void;
  /** Bring the stored sign-in into memory, once. */
  open(): Promise<SlotOpened>;
  /** The account goes, and its line with it once the keychain has let go (I-5). */
  erase(row: LedgerRow | null): void;
  settled(): Promise<unknown>;
  adopt(session: PersistedSession | null): void;
}

const fresh = () => ({generation: crypto.randomUUID(), nowMs: Date.now()});

const lineOf = (slot: number): LedgerRow | null => rowOf(accountLedger(), slot);

function createStore(slot: number): SlotStore {
  const first = slot === FIRST_SLOT;
  let access: string | null = null;
  let persisted: PersistedSession | null = null;
  let expired = false;
  /** Where this slot's token may go: read from the keychain, or set by the sign-in just made. */
  let bound: {base: string; origin: string} | null = null;
  /** Raised by every sign-in and every erase, so a read that comes back after one adopts nothing. */
  let changes = 0;
  // Only a fully stored sign-in may update the two legacy records independently.
  let savedOwner: string | null = null;
  /** Whom slot 1's record names, as far as this run knows: the same person's next sign-in is written over what is there. */
  let standing: string | null = null;
  /** Somebody else's may still be in slot 1: they have not been seen to go. */
  let uncleared = false;
  const clearLeft = async (): Promise<boolean> => {
    const gone = await clearFirst();
    if (gone) uncleared = false;
    return gone;
  };
  /** What was read is no longer the newest: a second reading of one sign-in must not bring back a token that has been spent since. */
  const stale = (stamp: number): boolean => stamp !== changes || persisted !== null;

  // Keychain writes are async while this module's surface deliberately is not, so
  // they are serialised instead of fired in parallel.
  let writes: Promise<unknown> = Promise.resolve();
  const queue = (work: () => Promise<unknown>): void => {
    writes = writes.then(work, work);
  };

  /** Slots 2..9: the whole item, every time any part of it changes. */
  const storeItem = async (): Promise<void> => {
    const row = lineOf(slot);
    if (persisted === null || bound === null || row === null) return;
    if (await writeSlot(slot, {...persisted, base: bound.base, generation: row.generation})) sureOf(row.generation);
  };

  /** Memory is empty the instant this returns; the delete is queued behind any
   *  write still in flight, so the ordering holds even when a rotation was
   *  mid-air when logout was tapped. */
  function wipe(): Promise<boolean> {
    changes += 1;
    access = null;
    persisted = null;
    expired = false;
    bound = null;
    savedOwner = null;
    standing = null;
    // In the same tick: without its record slot 1 opens for nobody, even where the ledger would not take a mark.
    const recordGone = !first || writeMetadata(null);
    return new Promise<boolean>(answer => {
      queue(async () => answer((await (first ? clearLeft() : clearSlot(slot))) && recordGone));
    });
  }

  function erase(row: LedgerRow | null): void {
    const ledger = accountLedger();
    if (ledger !== null && lineOf(slot) !== null) putLedger(markRemoving(ledger, slot));
    void wipe().then(gone => {
      const now = accountLedger();
      const line = lineOf(slot);
      if (!gone || now === null || !line?.removing || line.generation !== row?.generation) return;
      putLedger(dropRow(now, slot));
      // The line named a person: it leaves the file too, not only its key (#4253).
      rewriteNonSecretStore();
    });
    announceLeft({slot, row, how: 'signed-out'});
    notify();
  }

  function endSignIn(reason?: 'signed-out'): void {
    const row = lineOf(slot);
    if (reason === 'signed-out') {
      try {
        // The count is the server's, and the accounts left behind are on the same one.
        if (!accountRows().some(other => other.slot !== slot && other.state === 'ok')) forgetAppRuns();
      } catch {
        // A count that cannot be removed must not leave the credentials behind.
      }
      erase(row);
      return;
    }
    if (row !== null && !row.removing) restLine(slot);
    void wipe();
    // On screen, the sign-in screen does this once everything of theirs is gone (`useSession.tsx`).
    if (slot !== currentSlot) rewriteNonSecretStore();
    announceLeft({slot, row, how: 'expired'});
    notify();
  }

  function takeSignIn(response: LoginResponse): void {
    const base = apiBase();
    const origin = originOfBase(base);
    changes += 1;
    access = response.accessToken;
    expired = false;
    persisted = {
      refreshToken: response.refreshToken,
      realtimeWebSocketUrl: response.realtimeWebSocketUrl,
      member: response.member,
    };
    bound = null;
    let generation: string | null = null;
    const stamp = changes;
    const session = persisted;
    const before = accountLedger();
    const previous = rowOf(before, slot);
    const owner = origin === null ? null : firstOwner(origin, session.member);
    /** The same person, with nobody else's in the way: what is stored stays good until it is written over. */
    let returning = owner !== null && standing === owner;
    savedOwner = null;
    if (origin !== null) {
      const {id: memberId, workspaceId, displayName} = response.member;
      const seated = seatSignIn(before, slot, {origin, base, workspaceId, memberId}, displayName, fresh());
      generation = seated.row.generation;
      // Whoever leaves for this sign-in must not be back if the run ends before it is stored: their lines say so on disk
      // first, and slot 1's record goes in the same tick.
      const leaving = seated.replaced === null ? seated.displaced : [seated.replaced, ...seated.displaced];
      if (before !== null && leaving.length > 0) putLedger(leaving.reduce((kept, row) => markRemoving(kept, row.slot), before));
      holdLedger(seated.ledger, generation);
      if (first) {
        if (seated.replaced !== null || previous?.removing || (previous === null && !returning && !metadataIsGone())) uncleared = true;
        returning &&= !uncleared;
        if (!returning) {
          standing = null;
          if (!metadataIsGone()) writeMetadata(null);
        }
      }
      bound = {base, origin};
      if (seated.replaced !== null) announceLeft({slot, row: seated.replaced, how: 'replaced'});
      for (const row of seated.displaced) storeFor(row.slot).erase(row);
    }
    if (first) {
      const replaces = uncleared;
      queue(async () => {
        if (!owner || !generation) return;
        if (returning) {
          if (stamp !== changes || !writeMetadata(session)) return;
        } else {
          // Neither a cut here nor an old build may pair a new token with the old record. The one who left goes whole,
          // even when somebody newer has come in meanwhile.
          const recordGone = metadataIsGone() || writeMetadata(null);
          if (!(await (replaces ? clearLeft() : clearItem(ORIGIN_SERVICE)))) return;
          if (!recordGone || stamp !== changes) return;
        }
        if (!(await storeToken(session.refreshToken)) || stamp !== changes) return;
        if (!(await writeOrigin(owner)) || stamp !== changes) return;
        if (!returning && !writeMetadata(session)) return;
        // A future ledger format stays untouched. The two legacy items and
        // their owner still suffice for a single sign-in on this build, and
        // whoever is back still has the line they had.
        if (ledgerIsForeign() || sureOf(generation) || returning) standing = savedOwner = owner;
        else writeMetadata(null);
      });
    } else {
      queue(storeItem);
    }
    notify();
  }

  /** Slot 1: only an upgrade from the build without slots can have neither ledger nor owner. */
  async function openFirst(): Promise<SlotOpened> {
    const stamp = changes;
    const text = recordText();
    const ledger = accountLedger();
    if (text === undefined || ledgerUnread()) return 'locked';
    const metadata = parsePersistedMetadata(text);
    const firstRow = rowOf(ledger, slot);
    const base = apiBase();
    if (!metadata && !ledger && !base) return 'empty';
    const here = originOfBase(base);
    const owner = here && metadata ? firstOwner(here, metadata.member) : null;
    standing = owner;
    const pin = await readOrigin();
    const superseded = (): SlotOpened => persisted === null ? 'empty' : 'ready';
    if (stale(stamp)) return superseded();
    if (pin.kind === 'unreadable') return 'locked';

    const rejectFirst = (): SlotOpened => {
      if (firstRow?.removing) erase(firstRow);
      else {
        endSignIn();
        expired = true;
      }
      return 'empty';
    };
    const upgrade = pin.kind === 'absent' && ledger === null && !ledgerIsForeign();
    if (metadata && (!owner || (!upgrade && (pin.kind !== 'present' || pin.secret !== owner)))) return rejectFirst();

    // A current owner only vouches for the app-only item, never a legacy copy.
    const token = await loadToken(!!metadata && !upgrade);
    if (stale(stamp)) return superseded();
    if (token.kind === 'unreadable') return 'locked';
    if (!metadata) {
      if (token.kind === 'present' || !metadataIsGone()) return rejectFirst();
      if (!firstRow) {
        if (pin.kind === 'present') queue(() => clearItem(ORIGIN_SERVICE));
        return 'empty';
      }
      // The old build's sign-out leaves the slip, which it does not know. This build takes the slip first (`clearFirst`),
      // so a good line with nothing beside it is slot 1's own loss.
      const {origin, memberId: id, workspaceId} = firstRow;
      if (usable(firstRow) && (pin.kind !== 'present' || pin.secret !== firstOwner(origin, {id, workspaceId}))) return rejectFirst();
      // Marked in one write, so that a run cut off here still ends every one of them.
      const left = reconcileFirstSlot(ledger, {kind: 'absent'}, fresh(), true).erase.map(at => ({at, row: lineOf(at)}));
      if (ledger !== null) putLedger(left.reduce((kept, {at}) => markRemoving(kept, at), ledger));
      for (const {at, row} of left) storeFor(at).erase(row);
      return 'empty';
    }
    // An idle expired slot may still have both records if removing the first one failed.
    const idleExpired = firstRow?.state === 'reauth' && ledger?.lastSlot !== slot;
    if (token.kind === 'absent' || !here || !owner || firstRow?.removing || idleExpired) return rejectFirst();
    const {id: memberId, workspaceId} = metadata.member;
    const out = reconcileFirstSlot(ledger, {kind: 'present', identity: {origin: here, base, workspaceId, memberId}}, fresh(), true);
    const row = rowOf(out.ledger ?? ledger, slot);
    if (!row || row.origin !== here || out.erase.length > 0) return rejectFirst();
    bound = {base, origin: here};
    if (!upgrade) savedOwner = owner;
    if (out.ledger !== null) {
      holdLedger(withRow(out.ledger, {...row, displayName: metadata.member.displayName}), row.generation);
      queue(async () => {
        if (upgrade) {
          // A legacy session may rotate while the group migration is retried.
          if (stamp !== changes) return;
          savedOwner = owner;
          if (token.source !== 'app-only' && resolveGroups() && !(await migrateFromShared(token.secret))) return;
          if (!(await writeOrigin(owner))) return;
        }
        if (stamp === changes && sureOf(row.generation)) savedOwner = owner;
      });
    }
    persisted = {refreshToken: token.secret, ...metadata};
    notify();
    if (token.source === 'app-only') queue(sweepShared);
    return 'ready';
  }

  async function openItem(): Promise<SlotOpened> {
    const row = lineOf(slot);
    if (row === null || row.removing || row.state !== 'ok') return 'empty';
    const stamp = changes;
    const found = await readSlot(slot);
    if (stale(stamp)) return persisted === null ? 'empty' : 'ready';
    if (found.kind === 'unreadable') return 'locked';
    const item = found.kind === 'present' ? slotItemOf(found.secret, row) : null;
    if (item === null) {
      endSignIn();
      expired = true;
      return 'empty';
    }
    const {base, refreshToken, realtimeWebSocketUrl, member} = item;
    bound = {base, origin: row.origin};
    persisted = {refreshToken, realtimeWebSocketUrl, member};
    notify();
    return 'ready';
  }

  return {
    getAccessToken: () => access,
    getRefreshToken: () => persisted?.refreshToken ?? null,
    getPersistedSession: () => persisted,
    getAuthExpired: () => expired,
    applyLogin: takeSignIn,
    applyRotation(newAccess, newRefresh) {
      if (!persisted) {
        return;
      }
      access = newAccess;
      expired = false;
      persisted = {...persisted, refreshToken: newRefresh};
      if (first) {
        const session = persisted;
        const stamp = changes;
        queue(async () => {
          if (stamp !== changes || !savedOwner || !writeMetadata(session)) return;
          if (!(await storeToken(newRefresh))) savedOwner = null;
        });
      } else {
        queue(storeItem);
      }
      notify();
    },
    markAuthExpired() {
      if (expired) {
        return;
      }
      if (slot !== currentSlot) {
        // Nobody is looking at it: its secrets go now and its line asks for a sign-in (D7).
        if (persisted !== null) endSignIn();
        return;
      }
      expired = true;
      const ledger = accountLedger();
      if (ledger !== null && lineOf(slot)?.state === 'ok') putLedger(markReauth(ledger, slot));
      // Slot 1 keeps its refused token until the next launch, as it always has.
      if (!first) queue(() => clearSlot(slot));
      notify();
    },
    clearSession: endSignIn,
    replaceMember(member) {
      if (!persisted || persisted.member.id !== member.id || persisted.member.workspaceId !== member.workspaceId) return;
      persisted = {...persisted, member};
      if (first) {
        const stamp = changes;
        const session = persisted;
        queue(async () => {
          if (stamp === changes && savedOwner) writeMetadata(session);
        });
      } else queue(storeItem);
      const row = lineOf(slot);
      if (row !== null && row.displayName !== member.displayName) putLedger(withRow(accountLedger(), {...row, displayName: member.displayName}));
      notify();
    },
    // A token's own server, whatever this phone points at by now (I-1).
    accountOrigin: () => bound?.origin ?? originOfBase(apiBase()),
    accountBase: () => bound?.base ?? apiBase(),
    // And its own workspace: a later step of a left account's read is refused, not sent with this token (I-2).
    accountWorkspace: () => persisted?.member.workspaceId ?? null,
    /**
     * SessionPort.exclusiveRotation for the phone (#3098). This process has one JS
     * context, so there is no cross-context lock to take; what the phone needs is
     * TIME. The whole rotation — the refresh POST, its response, and the keychain
     * write of the new token — runs inside one iOS background task, begun before
     * the POST leaves and ended only once the write has landed. Without it, going
     * to the background mid-rotation froze the app about five seconds later with
     * the old token already revoked by the server and the new one never stored.
     */
    exclusiveRotation: work =>
      withBackgroundTask(ROTATION_TASK_NAME, async () => {
        try {
          return await work();
        } finally {
          // `applyRotation` only queued the write; the task has to outlive it.
          await settledWithin(writes, ROTATION_KEYCHAIN_WAIT_MS);
        }
      }),
    // Every refresh carries the refresh key's proof (#3106), on every slot: the
    // core reads this from the account that rotates. Only where an enclave
    // exists: a simulator (and the gate builds on one) has no key, so it gets
    // neither a proof nor the extra bind refresh after a sign-in.
    ...(refreshKeySupported() ? {signRefreshProof: signRefreshProof} : {}),
    open: () => (persisted === null ? (first ? openFirst() : openItem()) : Promise.resolve<SlotOpened>('ready')),
    erase,
    settled: () => writes,
    adopt(session) {
      persisted = session;
    },
  };
}

// ---- the slots, and the one on screen --------------------------------------------------

/** One store per slot for the life of the process: the core keys a rotation in flight by this object. */
const stores = new Map<number, SlotStore>();
let currentSlot = FIRST_SLOT;

function storeFor(slot: number): SlotStore {
  let store = stores.get(slot);
  if (!store) {
    store = createStore(slot);
    stores.set(slot, store);
  }
  return store;
}

const active = (): SlotStore => storeFor(currentSlot);

let sweeping: Promise<void> = Promise.resolve();

/** Awaitable in tests, so a written token can be observed rather than raced. */
export async function keychainSettled(): Promise<void> {
  await sweeping;
  await Promise.all([...stores.values()].map(store => store.settled()));
}

const usable = (row: LedgerRow | null): row is LedgerRow => row !== null && !row.removing && row.state === 'ok';

/** The slot last seen while it can still be used, else any that can, else the first. */
function startingSlot(): number {
  const ledger = accountLedger();
  const last = rowOf(ledger, ledger?.lastSlot ?? FIRST_SLOT);
  return (usable(last) ? last : ledger?.rows.find(usable))?.slot ?? FIRST_SLOT;
}

/** How many times a locked keychain is asked again while the app is in front. */
export const LOCKED_TRIES = 5;
export const LOCKED_RETRY_MS = 1_000;

/** A second, or the moment the app comes to the front — a phone is unlocked by then. */
function nextChance(): Promise<void> {
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      front.remove();
      resolve();
    };
    const timer = setTimeout(done, LOCKED_RETRY_MS);
    const front = AppState.addEventListener('change', next => {
      if (next === 'active') done();
    });
  });
}

let initPromise: Promise<void> | null = null;

/**
 * Bring the ledger in line with slot 1 and load the slot on screen.
 *
 * MUST be awaited before the first render. `hasPersistedSession()` is read
 * synchronously to decide "restoring" vs "signed out", and that decision is
 * final: rendering before the keychain answers would drop a signed-in person on
 * the connect screen and leave them there. A keychain that will not answer yet
 * (the app was started before the phone was first unlocked) is not an answer
 * either: nothing is erased, and it is asked again. Past `LOCKED_TRIES` in front
 * of a person the app opens on what it has, with everything stored still in place.
 */
export function initSessionStore(): Promise<void> {
  initPromise ??= boot();
  return initPromise;
}

async function boot(): Promise<void> {
  for (let tries = 0; (await openAll()) === 'locked'; ) {
    if (AppState.currentState !== 'background' && ++tries >= LOCKED_TRIES) return;
    await nextChance();
  }
  sweeping = sweepOrphans();
}

async function openAll(): Promise<SlotOpened> {
  const firstOpened = await storeFor(FIRST_SLOT).open();
  const ledger = accountLedger();
  for (const slot of unfinishedRemovals(ledger)) {
    if (slot !== FIRST_SLOT) storeFor(slot).erase(rowOf(ledger, slot));
  }
  currentSlot = startingSlot();
  return currentSlot === FIRST_SLOT ? firstOpened : active().open();
}

/**
 * Slots 2..9 that hold an item no line names: the app was deleted (its ledger
 * went, the keychain stayed) and installed again. After the first screen, never
 * in front of it.
 */
async function sweepOrphans(): Promise<void> {
  if (ledgerIsForeign()) return;
  const found = new Map<number, VaultRead['kind']>();
  for (const slot of ACCOUNT_SLOTS) {
    if (slot !== FIRST_SLOT && lineOf(slot) === null) found.set(slot, (await readSlot(slot)).kind);
  }
  for (const slot of orphanSlots(accountLedger(), found)) storeFor(slot).erase(null);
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

/** True when a relaunch has something to resume from, read before any await. */
export function hasPersistedSession(): boolean {
  return getPersistedSession() !== null;
}

/** Set when a 401 survived a rotation attempt: the session is over, not slow. */
export function getAuthExpired(): boolean {
  return active().getAuthExpired();
}

export function markAuthExpired(): void {
  active().markAuthExpired();
}

export function applyLogin(response: LoginResponse): void {
  // An account this phone already holds goes back to its own slot, whichever
  // screen the person signed in on (D1).
  const {id: memberId, workspaceId} = response.member;
  const origin = originOfBase(apiBase());
  const home = accountRows().find(row => origin !== null && sameAccount(row, {origin, workspaceId, memberId}));
  if (home !== undefined) goToSlot(home.slot);
  active().applyLogin(response);
}

export function applyRotation(newAccess: string, newRefresh: string): void {
  active().applyRotation(newAccess, newRefresh);
}

/** Adopt a server-confirmed self profile without touching either credential. */
export function replacePersistedMember(member: LoginResponse['member']): void {
  active().replaceMember(member);
}

/**
 * Complete local erasure of the slot on screen.
 *
 * `signed-out` is a person leaving, whichever way they left (the button, or a change of server). What this server was
 * still to be told about crashes goes with them (#8174, ADR-0238 D5); an expired session keeps it for the next sign-in.
 */
export function clearSession(reason?: 'signed-out'): void {
  active().clearSession(reason);
}

export function exclusiveRotation<T>(work: () => Promise<T>): Promise<T> {
  return active().exclusiveRotation!(work);
}

/** The core's port, assembled from the functions above. */
export const sessionPort: SessionPort = {
  getAccessToken,
  getRefreshToken,
  getPersistedSession,
  applyLogin,
  applyRotation,
  markAuthExpired,
  clearSession,
  exclusiveRotation,
  accountOrigin: () => active().accountOrigin!(),
  accountBase: () => active().accountBase!(),
  accountWorkspace: () => active().accountWorkspace!(),
  currentAccount: active,
  ...(refreshKeySupported() ? {signRefreshProof: signRefreshProof} : {}),
};

// ---- the other slots (#4289). `session/accounts.ts` is the door screens use. --------------

export interface AccountMoved {
  readonly from: number;
  readonly to: number;
  /**
   * An account's screens were up in `from`. False: the person was on the sign-in
   * screen, which stays where it is, or is coming in through it right now.
   */
  readonly signedIn: boolean;
}

const movedListeners = new Set<(moved: AccountMoved) => void>();

/** Told in the same tick the slot on screen changes, before anything renders for the new one. */
export function subscribeAccountMoved(listener: (moved: AccountMoved) => void): () => void {
  movedListeners.add(listener);
  return () => {
    movedListeners.delete(listener);
  };
}

export const getCurrentSlot = (): number => currentSlot;

/** 늦은 답을 쓰기 직전에 묻는다. 다른 칸으로 옮겨도 원래 칸에 그 세대가 남아 있으면 된다. */
export function captureSlotGeneration(): () => boolean {
  const slot = currentSlot;
  const generation = lineOf(slot)?.generation;
  return () => {
    const row = lineOf(slot);
    return !row?.removing && row?.generation === generation;
  };
}

/** The lines a person may see, in the order the accounts were added. */
export function accountRows(): readonly LedgerRow[] {
  return (accountLedger()?.rows ?? []).filter(row => !row.removing);
}

const isLineOf = (row: LedgerRow, workspaceId: string, memberId: string): boolean =>
  row.workspaceId.toLowerCase() === workspaceId.toLowerCase() && row.memberId.toLowerCase() === memberId.toLowerCase();

/** That account's line while its sign-in is good. Undefined once it left, or while it waits to be signed in again. */
export const usableRow = (workspaceId: string, memberId: string): LedgerRow | undefined =>
  accountRows().find(row => usable(row) && isLineOf(row, workspaceId, memberId));

/** That account is still on this phone, signed in or waiting to be: what the person wrote here stays (D7). */
export const accountHere = (workspaceId: string, memberId: string): boolean => accountRows().some(row => isLineOf(row, workspaceId, memberId));

/** A slot's own port. The core sends, rotates and signs out as that account through it. */
export const accountPort = (slot: number): AccountPort => storeFor(slot);

export const openSlot = (slot: number): Promise<SlotOpened> => storeFor(slot).open();

/**
 * Put `slot` on screen. The epoch moves in the same tick, so an answer to a
 * request made before this can no longer be taken for the new account's (I-3).
 */
export function goToSlot(slot: number): void {
  if (slot === currentSlot) return;
  const from = currentSlot;
  const leaving = storeFor(from);
  const signedIn = leaving.getPersistedSession() !== null && !leaving.getAuthExpired();
  nextSessionEpoch();
  currentSlot = slot;
  // What an ended sign-in kept while it was on screen goes now (D7).
  if (leaving.getAuthExpired()) leaving.clearSession();
  const ledger = accountLedger();
  if (ledger !== null && rowOf(ledger, slot) !== null) putLedger({...ledger, lastSlot: slot});
  for (const listener of movedListeners) listener({from, to: slot, signedIn});
  notify();
}

/** Somebody on this phone is still signed in, whether or not on screen: what belongs to the phone stays. */
export const accountStays = (): boolean => accountRows().some(usable);

/** This phone's notifications are that line's from here on, until it leaves (D11). The first line to get here keeps them. */
export function givePushTo(generation: string): void {
  if (holdPush(generation)) notify();
}

/** What a screen has read of its workspace, copied for the list of accounts. Never used to route anything. */
export function copyAccountFace(workspaceId: string, face: AccountFace): void {
  if (copyFace(currentSlot, workspaceId, face)) notify();
}

/**
 * Sign out a slot that is not on screen (D7). It is gone from every list before this
 * returns, and a run cut off after that finishes the erasing on its next start.
 */
export function signOutSlot(slot: number, options: LogoutOptions = {}): Promise<SignOutOutcome> {
  const store = storeFor(slot);
  if (store.getRefreshToken() !== null) return logoutAccount(store, options);
  const row = lineOf(slot);
  if (!usable(row)) {
    // An ended sign-in has no token left to read. It goes now: whoever is seated
    // here next (D1) must not be what a late answer to this erases.
    store.clearSession('signed-out');
    return Promise.resolve('nothing');
  }
  // Its token is in the keychain only. The read is under way before the line is
  // marked, so the server can be told too.
  const reading = store.open();
  const ledger = accountLedger();
  if (ledger !== null) putLedger(markRemoving(ledger, slot));
  // The read has its copy already.
  if (slot === FIRST_SLOT) writeMetadata(null);
  notify();
  return reading.then(read => {
    // Somebody signed in here while it was read. They stay, and whoever left could not be told of.
    if (lineOf(slot)?.generation !== row.generation) return 'unconfirmed';
    if (store.getRefreshToken() !== null) return logoutAccount(store, options);
    store.clearSession('signed-out');
    return read === 'locked' ? 'unconfirmed' : 'nothing';
  });
}

/**
 * The phone is about to point at another server: every account on it ends first,
 * each with its own tokens on its own server, not only the one on screen (I-15,
 * #5816). The one on screen signs out exactly as a single sign-in always did.
 */
onServerMove(() => {
  for (const {slot} of accountRows()) if (slot !== currentSlot) void signOutSlot(slot);
  if (active().getRefreshToken() !== null) void logout();
  // A line waiting for its next sign-in waits for one on the server that is left behind.
  else if (lineOf(currentSlot) !== null) active().erase(lineOf(currentSlot));
  // Left by the build before slots and not read yet: it names no server, so it must not be taken for the next one's.
  else if (accountLedger() === null && !metadataIsGone()) storeFor(FIRST_SLOT).erase(null);
  goToSlot(FIRST_SLOT);
});

/** Test seam: forget everything in memory, including the hydrate latch. */
export function __resetSessionStore(): void {
  sharedSweepPending = false;
  stores.clear();
  currentSlot = FIRST_SLOT;
  __resetAccountLedger();
  initPromise = null;
  sweeping = Promise.resolve();
  listeners.clear();
}

/** Test seam: adopt a stored blob the way a hydrate would have. */
export function __adoptPersisted(raw: string | null): void {
  active().adopt(parsePersistedSession(raw));
}

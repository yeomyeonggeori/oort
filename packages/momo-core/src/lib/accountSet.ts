// =============================================================================
// The account set (ADR-0227 D1 · D3 · D4 · I-1 · I-5 · I-6 · I-7 · I-15, #6176).
//
// A device may hold up to nine sign-ins. An account is (server origin,
// workspace id, member id); it lives in a numbered SLOT, 1..9, and the slot
// number is never derived from the server or the workspace. Each time a slot
// is filled with a new account its GENERATION changes, so a late answer for a
// slot that has since been emptied and refilled is recognisably not its own.
//
// This module is the pure half: the ledger's shape, the slot-scoped names, and
// the decisions (which slot, which origin is admitted, what a boot or another
// tab's write reconciles to). It touches no storage and no network; the hosts
// (web localStorage + tab storage, the desktop shell's keychain slots) carry the
// decisions out.
//
// Slot 1 IS the pre-ledger sign-in (D3, I-7). Its secrets, its stored session
// record, its rotation lock and lease, and its cross-window "rotated" signal
// keep the names the single-login build used, byte for byte, so that build and
// this one — open in two tabs on release day — rotate the same token under the
// same lock, and rolling back to it never asks for a sign-in again. Slots 2..9
// get new names. Nothing is ever moved or copied between slots: a refresh
// token is single-use and a copy is a token the server reads as stolen.
// =============================================================================

/** Lowest and highest slot number (ADR-0227 O-1: nine accounts per device). */
export const ACCOUNT_SLOT_MIN = 1;
export const ACCOUNT_SLOT_MAX = 9;
/** The slot the single-login build's sign-in occupies. */
export const FIRST_SLOT = 1;

/** Every slot number, in order. */
export const ACCOUNT_SLOTS: readonly number[] = Array.from(
  { length: ACCOUNT_SLOT_MAX - ACCOUNT_SLOT_MIN + 1 },
  (_, i) => ACCOUNT_SLOT_MIN + i
);

/** Where the (not secret) ledger is kept on web and desktop. New in #6176. */
export const ACCOUNT_LEDGER_KEY = "momo.accounts.ledger.v1";

/** A closed slot number: an integer 1..9 and nothing else. */
export function isAccountSlot(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= ACCOUNT_SLOT_MIN &&
    value <= ACCOUNT_SLOT_MAX
  );
}

/**
 * The name a per-slot resource goes by. Slot 1 answers the single-login
 * build's name unchanged (I-6); slots 2..9 add the slot number. Throws on a
 * value that is not a slot, so a free-form key can never be built here.
 */
export function slotScopedName(legacyName: string, slot: number): string {
  if (!isAccountSlot(slot)) throw new RangeError("not an account slot");
  return slot === FIRST_SLOT ? legacyName : `${legacyName}.slot${slot}`;
}

// ---- origin -----------------------------------------------------------------

/**
 * The origin (scheme, host, port) a token is pinned to, of an ABSOLUTE http(s)
 * base. Null for anything else — a relative base has no origin of its own and
 * the host resolves it (`absoluteApiBase()`) before asking.
 */
export function originOfBase(base: string): string | null {
  let url: URL;
  try {
    url = new URL(base.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.hostname === "" || url.username !== "" || url.password !== "") return null;
  return url.origin;
}

/**
 * The origin `url` would actually be sent to. A relative URL resolves against
 * `pageOrigin` (same-origin web deployment); null when it cannot be resolved.
 */
export function originOfRequestUrl(url: string, pageOrigin: string): string | null {
  try {
    const resolved = pageOrigin ? new URL(url, pageOrigin) : new URL(url);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
    return resolved.origin;
  } catch {
    return null;
  }
}

/** A credential bound to one origin was about to leave for another (I-1). */
export class AccountOriginRefused extends Error {
  constructor(message = "account_origin_mismatch") {
    super(message);
    this.name = "AccountOriginRefused";
  }
}

// ---- the ledger ---------------------------------------------------------------

export type AccountState = "ok" | "reauth";

/** One slot's line. Not secret: the tokens live elsewhere, under the slot's names. */
export interface LedgerRow {
  slot: number;
  /** Changes every time the slot is filled with a new account (I-3, I-5). */
  generation: string;
  /** The origin the slot's token is pinned to (I-1). */
  origin: string;
  /**
   * The absolute base the slot signed in on, under `origin`: where its token
   * is sent when the device's chosen server is another one (I-1 · I-2).
   * Optional: a line without it is read as it was.
   */
  base?: string;
  workspaceId: string;
  memberId: string;
  /** Copies for the rail; refreshed by the host, never trusted for routing. */
  displayName?: string;
  workspaceName?: string;
  addedAtMs: number;
  state: AccountState;
  /** Set before a slot's secrets are erased, dropped after (D3 "지우는 중"). */
  removing?: true;
}

export interface AccountLedger {
  version: 1;
  /** In the order the accounts were added (시안 5 K1). */
  rows: LedgerRow[];
  /** The slot a new tab starts on. */
  lastSlot: number | null;
}

export const EMPTY_LEDGER: AccountLedger = { version: 1, rows: [], lastSlot: null };

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function parseRow(value: unknown): LedgerRow | null {
  if (typeof value !== "object" || value === null) return null;
  const row = value as Record<string, unknown>;
  const slot = row.slot;
  const generation = str(row.generation);
  const origin = str(row.origin);
  const workspaceId = str(row.workspaceId);
  const memberId = str(row.memberId);
  const addedAtMs = row.addedAtMs;
  const state = row.state;
  if (!isAccountSlot(slot) || !generation || !origin || !workspaceId || !memberId) return null;
  if (originOfBase(origin) !== origin) return null;
  if (typeof addedAtMs !== "number" || !Number.isFinite(addedAtMs)) return null;
  if (state !== "ok" && state !== "reauth") return null;
  const parsed: LedgerRow = { slot, generation, origin, workspaceId, memberId, addedAtMs, state };
  const displayName = str(row.displayName);
  const workspaceName = str(row.workspaceName);
  const base = str(row.base);
  // A base off the line's own origin is ignored, never trusted for routing.
  if (base && originOfBase(base) === origin) parsed.base = base;
  if (displayName) parsed.displayName = displayName;
  if (workspaceName) parsed.workspaceName = workspaceName;
  if (row.removing === true) parsed.removing = true;
  return parsed;
}

/**
 * The stored ledger, or null when there is none or it cannot be read as one.
 * A line that does not parse, or a slot named twice, rejects the whole record:
 * a half-understood ledger must not decide which secrets to erase.
 */
export function parseLedger(raw: string | null): AccountLedger | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || !Array.isArray(record.rows)) return null;
  const rows: LedgerRow[] = [];
  const seen = new Set<number>();
  for (const item of record.rows) {
    const row = parseRow(item);
    if (!row || seen.has(row.slot)) return null;
    seen.add(row.slot);
    rows.push(row);
  }
  const lastSlot = isAccountSlot(record.lastSlot) && seen.has(record.lastSlot) ? record.lastSlot : null;
  return { version: 1, rows, lastSlot };
}

export function serializeLedger(ledger: AccountLedger): string {
  return JSON.stringify(ledger);
}

export function rowOf(ledger: AccountLedger | null, slot: number): LedgerRow | null {
  return ledger?.rows.find((row) => row.slot === slot) ?? null;
}

/** The identity a stored sign-in names. */
export interface AccountIdentity {
  origin: string;
  workspaceId: string;
  memberId: string;
  /** The absolute base it was read under; kept on a new line (`LedgerRow.base`). */
  base?: string;
}

const lower = (value: string) => value.toLowerCase();

function samePlace(a: { origin: string; workspaceId: string }, b: { origin: string; workspaceId: string }): boolean {
  return a.origin === b.origin && lower(a.workspaceId) === lower(b.workspaceId);
}

export function sameAccount(a: AccountIdentity, b: AccountIdentity): boolean {
  return samePlace(a, b) && lower(a.memberId) === lower(b.memberId);
}

// ---- adding -------------------------------------------------------------------

/**
 * Stage 1 admits one origin per ledger (I-15): adding an account on another
 * origin is refused BEFORE any credential (email, password, invite code, QR
 * token) is sent. Call it with the absolute base the sign-in would go to.
 */
export function admitAccountOrigin(ledger: AccountLedger | null, candidateBase: string): string {
  const origin = originOfBase(candidateBase);
  if (!origin) throw new AccountOriginRefused("account_origin_invalid");
  for (const row of ledger?.rows ?? []) {
    if (row.origin !== origin) throw new AccountOriginRefused();
  }
  return origin;
}

/**
 * The slot a new sign-in may be written into: the lowest one with no line —
 * a line marked "removing" still holds its number (I-5). Null when all nine
 * are taken.
 */
export function freeSlot(ledger: AccountLedger | null): number | null {
  const taken = new Set((ledger?.rows ?? []).map((row) => row.slot));
  for (const slot of ACCOUNT_SLOTS) if (!taken.has(slot)) return slot;
  return null;
}

/**
 * Where a sign-in that succeeded belongs (D1, D8):
 *   existing  the device already holds this account — switch to it, add nothing;
 *   replace   another member of the same place holds a slot — after the person
 *             confirms, that slot is emptied first and then reused;
 *   new       a free slot;
 *   full      nine accounts already.
 */
export type Placement =
  | { kind: "existing"; slot: number }
  | { kind: "replace"; slot: number }
  | { kind: "new"; slot: number }
  | { kind: "full" };

export function placeAccount(ledger: AccountLedger | null, identity: AccountIdentity): Placement {
  for (const row of ledger?.rows ?? []) {
    if (row.removing) continue;
    if (sameAccount(row, identity)) return { kind: "existing", slot: row.slot };
    if (samePlace(row, identity)) return { kind: "replace", slot: row.slot };
  }
  const slot = freeSlot(ledger);
  return slot === null ? { kind: "full" } : { kind: "new", slot };
}

/** The ledger with `row` written into its slot (replacing any line there). */
export function withRow(ledger: AccountLedger | null, row: LedgerRow): AccountLedger {
  const rows = (ledger?.rows ?? []).filter((existing) => existing.slot !== row.slot);
  const at = (ledger?.rows ?? []).findIndex((existing) => existing.slot === row.slot);
  if (at >= 0) rows.splice(at, 0, row);
  else rows.push(row);
  return { version: 1, rows, lastSlot: ledger?.lastSlot ?? row.slot };
}

// ---- removing (D3 "지우는 중", I-5) -----------------------------------------------

/** Step 1 of erasing a slot: mark it, durably, before touching its secrets. */
export function markRemoving(ledger: AccountLedger, slot: number): AccountLedger {
  return {
    ...ledger,
    rows: ledger.rows.map((row) => (row.slot === slot ? { ...row, removing: true as const } : row)),
  };
}

/** Last step: the slot's secrets and account data are gone; drop its line. */
export function dropRow(ledger: AccountLedger, slot: number): AccountLedger {
  const rows = ledger.rows.filter((row) => row.slot !== slot);
  const lastSlot = ledger.lastSlot === slot ? (rows[0]?.slot ?? null) : ledger.lastSlot;
  return { version: 1, rows, lastSlot };
}

/** A refresh was refused (not a request's 401/403): only this slot needs a sign-in. */
export function markReauth(ledger: AccountLedger, slot: number): AccountLedger {
  return {
    ...ledger,
    rows: ledger.rows.map((row) => (row.slot === slot ? { ...row, state: "reauth" as const } : row)),
  };
}

// ---- reconciling with the first slot's entry (D3) -------------------------------

/**
 * What reading the first slot's existing entry found. `unreadable` — a locked
 * keychain, a refused prompt, a transient error — is NOT absence (I-5).
 */
export type FirstSlotProbe =
  | { kind: "present"; identity: AccountIdentity }
  | { kind: "absent" }
  | { kind: "unreadable" };

export interface Reconciled {
  /** The ledger to store; null = leave the stored one (or its absence) alone. */
  ledger: AccountLedger | null;
  /** Slots whose secrets and account data are to be erased now. */
  erase: number[];
}

/**
 * Bring the ledger in line with the first slot's entry, at boot and when another
 * tab (possibly a single-login build) changed the store. The entry wins:
 *
 *   no ledger, entry present   → one line for slot 1. That is the whole
 *                                migration (I-6, I-7): nothing is moved.
 *   unreadable                 → nothing changes, nothing is erased.
 *   line for slot 1, entry gone, not "removing"
 *                              → a single-login build signed out ("이 기기를
 *                                비움"); it could not reach slots 2..9, so they
 *                                are erased too.
 *   line for slot 1 "reauth", entry gone
 *                              → expected (its secrets went when the refresh
 *                                was refused); the line stays (D7, O-9).
 *   line for slot 1 "removing", entry gone
 *                              → this build was erasing slot 1 and stopped;
 *                                finish slot 1 only, the others stay.
 *   entry names another account than the line (or there is no line)
 *                              → a single-login build signed in; slot 1 becomes
 *                                that account. Another slot holding the same
 *                                place is emptied (D1), and if the new origin
 *                                differs from any other slot's, slots 2..9 are
 *                                all erased (I-15).
 */
export function reconcileFirstSlot(
  ledger: AccountLedger | null,
  probe: FirstSlotProbe,
  fresh: { generation: string; nowMs: number },
  /**
   * True at start: a "removing" mark is then one a run left unfinished, and an
   * entry still naming that same account is its leftover — the removal is
   * finished, not undone. A sign-in made while this run is still erasing keeps
   * the default: it is a new sign-in.
   */
  atStart = false,
  /**
   * True only when called for a sign-in this run has just made. A line's
   * origin is written by a sign-in alone (I-1): read at start or from another
   * tab's write, the same account under another origin is the stored server
   * having moved, not a new sign-in, and the line — with its pin — stays.
   */
  fromSignIn = false
): Reconciled {
  if (probe.kind === "unreadable") return { ledger: null, erase: [] };
  const first = rowOf(ledger, FIRST_SLOT);
  if (atStart && ledger && first?.removing && probe.kind === "present" && sameAccount(first, probe.identity)) {
    return { ledger: dropRow(ledger, FIRST_SLOT), erase: [FIRST_SLOT] };
  }
  if (probe.kind === "absent") {
    if (!ledger || !first) return { ledger: null, erase: [] };
    if (first.removing) return { ledger: dropRow(ledger, FIRST_SLOT), erase: [FIRST_SLOT] };
    // A slot whose refresh was refused keeps its line, with nothing stored, until
    // the person removes it (D7, O-9): its absence is expected, not a sign-out.
    if (first.state === "reauth") return { ledger: null, erase: [] };
    const others = ledger.rows.map((row) => row.slot);
    return { ledger: { ...EMPTY_LEDGER }, erase: others };
  }
  const identity = probe.identity;
  if (
    !fromSignIn &&
    first &&
    !first.removing &&
    first.origin !== identity.origin &&
    lower(first.workspaceId) === lower(identity.workspaceId) &&
    lower(first.memberId) === lower(identity.memberId)
  ) {
    return { ledger: null, erase: [] };
  }
  if (first && !first.removing && sameAccount(first, identity)) {
    if (first.state === "ok") return { ledger: null, erase: [] };
    // The same account signed in again after its refresh was refused: usable
    // again, same generation (the same account's data is still its own).
    return { ledger: withRow(ledger, { ...first, state: "ok" }), erase: [] };
  }
  const row: LedgerRow = {
    slot: FIRST_SLOT,
    generation: fresh.generation,
    origin: identity.origin,
    workspaceId: identity.workspaceId,
    memberId: identity.memberId,
    addedAtMs: first?.addedAtMs ?? fresh.nowMs,
    state: "ok",
  };
  if (identity.base && originOfBase(identity.base) === identity.origin) row.base = identity.base;
  if (!ledger) return { ledger: { version: 1, rows: [row], lastSlot: FIRST_SLOT }, erase: [] };
  const others = ledger.rows.filter((existing) => existing.slot !== FIRST_SLOT);
  const crossOrigin = others.some((existing) => existing.origin !== identity.origin);
  const erase = crossOrigin
    ? others.map((existing) => existing.slot)
    : others.filter((existing) => samePlace(existing, identity)).map((existing) => existing.slot);
  let next = withRow(ledger, row);
  for (const slot of erase) next = dropRow(next, slot);
  // A first slot that was being erased is now someone else's sign-in: its
  // old data still goes (it was the old account's), the new line stays.
  if (first?.removing) erase.unshift(FIRST_SLOT);
  return { ledger: { ...next, lastSlot: next.lastSlot ?? FIRST_SLOT }, erase };
}

/**
 * Slots 2..9 whose secrets survive with no line in the ledger (the ledger went
 * with the web storage, the keychain item did not, D3). Runs AFTER the first
 * slot has been reconciled, never touches slot 1, and skips a slot the store
 * could not read.
 */
export function orphanSlots(
  ledger: AccountLedger | null,
  probes: ReadonlyMap<number, "present" | "absent" | "unreadable">
): number[] {
  const listed = new Set((ledger?.rows ?? []).map((row) => row.slot));
  const orphans: number[] = [];
  for (const slot of ACCOUNT_SLOTS) {
    if (slot === FIRST_SLOT || listed.has(slot)) continue;
    if (probes.get(slot) === "present") orphans.push(slot);
  }
  return orphans;
}

/** Slots marked "removing" by a run that stopped before finishing (I-5). */
export function unfinishedRemovals(ledger: AccountLedger | null): number[] {
  return (ledger?.rows ?? []).filter((row) => row.removing).map((row) => row.slot);
}

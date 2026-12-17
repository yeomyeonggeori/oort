import { purgeGuardedQueries } from "@momo/core/lib/guardedQueryScopes";
import { QueryClient, type QueryClientConfig } from "@tanstack/react-query";
import { rowOf } from "@momo/core/lib/accountSet";
import { RequestRefusedError } from "@momo/core/lib/api";
import { getAccountLedger, getCurrentSlot, subscribeAccountErased } from "@/lib/session";

/**
 * A query the server refused on a live session (a 401 after an accepted
 * refresh, ADR-0227 D7) is not retried by itself: asking again gets the same
 * answer. A person's retry, or a change of session, asks again.
 */
export function retriesAfter(failureCount: number, error: unknown): boolean {
  return failureCount < 1 && !(error instanceof RequestRefusedError);
}
const CONFIG: QueryClientConfig = {
  defaultOptions: {
    queries: { retry: retriesAfter, refetchOnWindowFocus: false, staleTime: 30_000 },
  },
};

class AccountQueryClient extends QueryClient {
  override clear(): void {
    purgeGuardedQueries(this);
    super.clear();
  }
}

export const queryClient: QueryClient = new AccountQueryClient(CONFIG);

// =============================================================================
// One query cache per account slot (ADR-0227 D5 · I-4, #6176).
//
// The cache's keys go only as far as the workspace id, and a workspace id is
// not unique across servers (the demo workspace's id is the same on every
// server). So accounts are kept apart by giving each slot its own cache rather
// than by adding the slot to every key — one key that forgot it would leak.
//
// Slot 1 is `queryClient` above, the single-login build's one cache: with one
// sign-in nothing about the cache changes (I-6). Slots 2..9 get a cache per
// GENERATION — a slot emptied and refilled with another account starts empty
// (I-5) — and the previous account's cache is the only resting one kept in
// memory (D5 [제안]: 직전 1개).
// =============================================================================

interface SlotCache {
  generation: string;
  client: QueryClient;
}

const slotCaches = new Map<number, SlotCache>();
/**
 * The generation slot 1's cache was last filled under. Slot 1 keeps the one
 * `queryClient` object (I-6) but not its contents across accounts: another
 * account in slot 1 finds it empty (I-5). "-" (no ledger line yet — the first
 * start of this build, or a sign-out in between) never counts as a change.
 */
let firstGeneration: string | null = null;
/** Slots in the order they were last asked for, most recent last. */
const recent: number[] = [];
const KEEP_RESTING = 1;

/** The cache of the account in `slot` (filled with `generation`). */
export function queryClientFor(slot: number, generation: string): QueryClient {
  if (slot === 1) {
    if (generation !== "-") {
      if (firstGeneration !== null && firstGeneration !== generation) queryClient.clear();
      firstGeneration = generation;
    }
    touch(slot);
    return queryClient;
  }
  const cached = slotCaches.get(slot);
  if (cached && cached.generation === generation) {
    touch(slot);
    return cached.client;
  }
  // Another account now holds this slot: the old cache is not its to read.
  cached?.client.clear();
  const client = new AccountQueryClient(CONFIG);
  slotCaches.set(slot, { generation, client });
  touch(slot);
  return client;
}

/** Only a usable ledger row owns an active generation. */
export function currentAccountKey(): string {
  const slot = getCurrentSlot();
  const row = rowOf(getAccountLedger(), slot);
  return `${slot}:${row?.state === "ok" && !row.removing ? row.generation : "-"}`;
}

/** The cache of this tab's current account. */
export function currentQueryClient(): QueryClient {
  const [slot, generation] = currentAccountKey().split(":") as [string, string];
  return queryClientFor(Number(slot), generation);
}

// A slot emptied takes its cache with it (I-5); the other slots' stay.
subscribeAccountErased(({ slot }) => forgetQueryClient(slot));

/** A slot was emptied: its cache goes with it (I-5). */
function forgetQueryClient(slot: number): void {
  if (slot === 1) {
    queryClient.clear();
    return;
  }
  slotCaches.get(slot)?.client.clear();
  slotCaches.delete(slot);
  const at = recent.indexOf(slot);
  if (at >= 0) recent.splice(at, 1);
}

function touch(slot: number): void {
  const at = recent.indexOf(slot);
  if (at >= 0) recent.splice(at, 1);
  recent.push(slot);
  // The one in use plus KEEP_RESTING others stay; older resting caches go.
  while (recent.length > KEEP_RESTING + 1) {
    const oldest = recent.shift()!;
    if (oldest === 1) queryClient.clear();
    else {
      slotCaches.get(oldest)?.client.clear();
      slotCaches.delete(oldest);
    }
  }
}

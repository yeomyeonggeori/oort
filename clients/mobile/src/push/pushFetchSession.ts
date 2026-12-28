import {
  ACCESSIBLE,
  resetGenericPassword,
  setGenericPassword,
} from 'react-native-keychain';

import {PUSH_FETCH_SESSION_ACCOUNT, PUSH_KEYCHAIN_SERVICE} from './contract';
import {keychainAccessGroup} from './native';
import type {MintedPushFetchToken} from './pushFetchToken';

// =============================================================================
// The app→extension handoff (goal RN-N1). THIS is the load-bearing seam.
//
// ADR-0120 D2-A ships id-only payloads: the push carries a message id and no
// content, and the extension fetches the real title/body itself while the phone
// is locked. To do that it needs a base URL, a workspace id and a token, and the
// two processes share exactly one channel for them — a keychain item in a shared
// ACCESS GROUP.
//
// The token is a push-fetch token (#3121, ADR-0188 §8.7): it can read one
// channel's messages and the roster and nothing else, and it cannot be
// refreshed. It is the ONLY credential the shared group holds; the session's
// access token stays in memory and its refresh token is in the app-only group.
//
// Not the App Group. ADR-0137 D7 정오 2항 corrected the ADR on this: the App
// Group is declared in both entitlement files but nothing on the extension's
// code path reads it. `MomoKeychainValueStore` uses `kSecAttrAccessGroup`
// (PushNotification.swift:73). Get the App Group right and the access group
// wrong and the extension does not crash — it fails open and shows the
// placeholder alert forever.
//
// ## Why JS is allowed to write an item Swift reads
//
// The attributes have to match exactly or `SecItemCopyMatching` returns
// errSecItemNotFound. react-native-keychain's write path was read to confirm
// each one (node_modules/react-native-keychain/ios/RNKeychainManager/RNKeychainManager.m):
//
//   kSecClass            kSecClassGenericPassword   :453  == PushNotification.swift:68
//   kSecAttrService      options.service            :455  == :69
//   kSecAttrAccount      username argument          :456  == :70
//   kSecAttrSynchronizable  false by default        :457, cloudSyncValue :138-144 == :71
//   kSecAttrAccessGroup  options.accessGroup        :251  == :73
//   kSecAttrAccessible   options.accessible         :247  == :58
//
// The reader's query omits kSecAttrAccessible, so that one only has to be
// permissive enough — AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY is required because
// the extension runs on a locked screen, which is exactly when a push arrives.
// =============================================================================

/** The JSON shape `PushFetchSession` decodes — PushNotification.swift:93-103.
 *  Swift's JSONDecoder uses property names verbatim here (no key strategy), so
 *  these three keys are the contract, capitalisation included.
 *
 *  `accessToken` is the Swift property's name and stays. Since #3121 the VALUE
 *  is a push-fetch token (two read routes, no refresh), never the session's
 *  access token — `PushFetchSessionInput.fetchToken` says so at the call site. */
interface PushFetchSessionPayload {
  baseURL: string;
  workspaceID: string;
  accessToken: string;
}

type PushFetchSessionOutcome =
  | {kind: 'published'; accessGroup: string}
  /** The build could not resolve the shared access group. Writing without one
   *  would put the item in the app's private group where the extension cannot
   *  see it — silently. Refusing is better than writing to nowhere. */
  | {kind: 'no-access-group'}
  /** The keychain refused. On device the interesting case is
   *  errSecMissingEntitlement (-34018): the access group is not granted to this
   *  binary. The simulator is permissive and will not reproduce it. */
  | {kind: 'failed'; reason: string};

/**
 * What this run put in the extension's item, for as long as it is there. The
 * provider that mints comes up again on every move between accounts (#4289),
 * and the server lets one sign-in hold four of these tokens at once: without
 * this, the fifth move within six hours would leave the extension with none.
 */
let parked: MintedPushFetchToken | null = null;
/** Raised by every clear, so a write that lands after one is not remembered. */
let clears = 0;

/** The token in the item now, when this run put it there. */
export const parkedPushFetchToken = (): MintedPushFetchToken | null => parked;

/** Test seam: the run is over, and the keychain keeps what it had. */
export function __forgetParkedPushFetchToken(): void {
  parked = null;
}

export interface PushFetchSessionInput {
  /** Absolute origin the extension will fetch from, e.g. `https://host:28001`. */
  baseUrl: string;
  workspaceId: string;
  /** A token from `mintPushFetchToken()` — NOT the session's access token.
   *  Written under the Swift key `accessToken` (see the payload note above). */
  fetchToken: string;
  /** The same token with its lifetime, to remember while the item stands. */
  minted?: MintedPushFetchToken;
}

/**
 * Publish (or refresh) the session the extension fetches with.
 *
 * Must be called again before the push-fetch token expires
 * (`pushFetchKeeper.ts` decides when). An expired token makes the extension's
 * fetch 401, and a 401 is indistinguishable to the user from a working push
 * with an empty body, because the resolver falls back to the placeholder either
 * way (PushNotification.swift:248-252).
 */
export async function publishPushFetchSession(
  input: PushFetchSessionInput,
): Promise<PushFetchSessionOutcome> {
  const accessGroup = keychainAccessGroup();
  if (!accessGroup) {
    return {kind: 'no-access-group'};
  }

  const payload: PushFetchSessionPayload = {
    baseURL: input.baseUrl,
    workspaceID: input.workspaceId,
    accessToken: input.fetchToken,
  };

  const before = clears;
  parked = null;
  try {
    await setGenericPassword(
      PUSH_FETCH_SESSION_ACCOUNT,
      JSON.stringify(payload),
      {
        service: PUSH_KEYCHAIN_SERVICE,
        accessGroup,
        accessible: ACCESSIBLE.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
      },
    );
    if (before === clears) parked = input.minted ?? null;
    return {kind: 'published', accessGroup};
  } catch (cause) {
    return {kind: 'failed', reason: describe(cause)};
  }
}

/**
 * Drop the extension's copy of the session.
 *
 * Called on sign-out. If this is skipped, a signed-out phone keeps resolving
 * push bodies against the previous account's token until the server revokes it
 * — the extension has no idea anyone signed out.
 */
export async function clearPushFetchSession(): Promise<void> {
  parked = null;
  clears += 1;
  const accessGroup = keychainAccessGroup();
  try {
    await resetGenericPassword({
      service: PUSH_KEYCHAIN_SERVICE,
      ...(accessGroup ? {accessGroup} : {}),
    });
  } catch {
    // Deliberately swallowed: sign-out must not be blocked by the keychain, and
    // the token it protects is revoked server-side by the same flow.
  }
}

function describe(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  return String(cause);
}

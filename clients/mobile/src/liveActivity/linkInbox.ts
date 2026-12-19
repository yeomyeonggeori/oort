import {Linking} from 'react-native';

import {isLiveActivityDeepLinkUrl} from './bindings';

// =============================================================================
// Cold & warm deep-link inbox for Live Activity taps (LA-P2 AC3 & AC4).
//
// Why this lives at module scope and installs from `App.tsx`:
// - On a cold launch (closed app), `Linking.getInitialURL()` arrives while
//   `App.tsx` is still booting or restoring the session. Holding the tap here
//   delivers it ONCE when `AppShell` mounts for that restored session.
// - If the app lands on `signedOut` (logged out or expired), any pending cold
//   tap is dropped immediately so a DIFFERENT account signing in later NEVER
//   inherits or sees the previous tap (AC4).
// - On a warm launch (running app), `Linking.addEventListener('url', ...)`
//   delivers the tap immediately to `useLiveActivityTapRouting`.
// =============================================================================

export interface PendingLiveActivityLink {
  readonly token: number;
  readonly url: string;
}

let installed = false;
let nextToken = 1;
let pending: PendingLiveActivityLink | null = null;
const listeners = new Set<() => void>();
let urlSubscription: {remove(): void} | null = null;

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function enqueueLiveActivityDeepLink(url: string | null | undefined): boolean {
  if (!isLiveActivityDeepLinkUrl(url)) {
    return false;
  }
  pending = {token: nextToken++, url: (url as string).trim()};
  notify();
  return true;
}

export function getPendingLiveActivityDeepLink(): PendingLiveActivityLink | null {
  return pending;
}

export function consumePendingLiveActivityDeepLink(token: number): void {
  if (pending?.token === token) {
    pending = null;
    notify();
  }
}

/**
 * Drops any queued cold-launch Live Activity tap when the app reaches the
 * signed-out screen so a subsequent login (possibly by another account) never
 * inherits a stale tap.
 */
export function dropPendingLiveActivityTapOnSignedOut(): void {
  if (pending !== null) {
    pending = null;
    notify();
  }
}

export function subscribeLiveActivityDeepLink(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function installLiveActivityLinkInbox(): () => void {
  if (installed) {
    return () => {};
  }
  installed = true;
  let cancelled = false;

  Linking.getInitialURL()
    .then(url => {
      if (cancelled) return;
      enqueueLiveActivityDeepLink(url);
    })
    .catch(() => {
      // No initial URL is the normal case.
    });

  urlSubscription = Linking.addEventListener('url', ({url}) => {
    enqueueLiveActivityDeepLink(url);
  });

  return () => {
    cancelled = true;
    installed = false;
    urlSubscription?.remove();
    urlSubscription = null;
  };
}

/** Test seam: resets module-level inbox state between tests. */
export function __resetLiveActivityLinkInboxForTest(): void {
  urlSubscription?.remove();
  urlSubscription = null;
  installed = false;
  pending = null;
  nextToken = 1;
  listeners.clear();
}

import {parseJoinDeepLink, type JoinPrefill} from '@momo/core/features/auth/deepLink';
import {useEffect, useSyncExternalStore} from 'react';
import {Linking} from 'react-native';

// =============================================================================
// Invite deep links on iOS (`oort://join?server=…&code=…`).
//
// The parser is the core's. What belongs here is only the platform half — how a
// URL reaches the app — and there are two ways in, both needed:
//
//   cold start   the link launched the app. There is no event to listen for
//                because it fired before anything here existed;
//                `getInitialURL()` is the only way to see it.
//   warm         the app was already running. `Linking` emits 'url'.
//
// ## One inbox for the whole app (ADR-0243 D9, #4253)
//
// `App.tsx` installs it once, and whoever is on screen reads it: the connect
// screen fills its form from EVERY link that arrives, and the signed-in shell
// shows 「초대를 받았어요」. A link is held until one of them takes it, so it
// survives the session being restored, and it is taken once — `getInitialURL()`
// keeps answering with the launch link for the life of the process, so a reader
// per screen would hand the same spent invite back after every sign-out.
//
// The invite code is a bearer secret. It lives in this one variable until it is
// taken, and it is never stored and never logged — including in the failure
// path below, which says nothing at all.
// =============================================================================

export interface JoinArrival {
  readonly token: number;
  readonly prefill: JoinPrefill;
}

let pending: JoinArrival | null = null;
/** The launch link has been read, or the platform declined to answer. */
let launchRead = false;
let nextToken = 1;
let holders = 0;
let stop: (() => void) | null = null;
const listeners = new Set<() => void>();

function tell(): void {
  for (const listener of [...listeners]) listener();
}

function put(next: JoinArrival | null): void {
  pending = next;
  tell();
}

/** True when the URL was a join link, whether or not it carried a code. */
function offer(url: string | null): boolean {
  const prefill = url ? parseJoinDeepLink(url) : null;
  if (!prefill) return false;
  put({token: nextToken++, prefill});
  return true;
}

function listen(): () => void {
  let live = true;
  // A link that arrives while the launch link is still being read is the newer one.
  let newer = false;
  const subscription = Linking.addEventListener('url', ({url}) => {
    if (offer(url)) newer = true;
  });
  Linking.getInitialURL()
    .then(url => {
      if (live && !newer) offer(url);
    })
    .catch(() => {
      // No initial URL, or the platform declined to answer. A person who did
      // not arrive by link is the normal case, not an error to report.
    })
    .finally(() => {
      if (!live) return;
      launchRead = true;
      tell();
    });
  return () => {
    live = false;
    launchRead = false;
    subscription.remove();
    put(null);
  };
}

/** Starts listening, once however many ask. The last one to let go stops it and forgets the held link. */
export function installJoinLinkInbox(): () => void {
  holders += 1;
  stop ??= listen();
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    holders -= 1;
    if (holders > 0) return;
    stop?.();
    stop = null;
  };
}

/** Whoever acts on a link takes it. A token that has been replaced takes nothing. */
export function takeJoinArrival(token: number): void {
  if (pending?.token === token) put(null);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const peek = () => pending;
const read = () => launchRead;

/** The join link nobody has taken yet. Null until one arrives, and again once it is taken. */
export function useJoinArrival(): JoinArrival | null {
  // The app has installed the inbox already. A screen that stands alone starts it itself.
  useEffect(() => installJoinLinkInbox(), []);
  return useSyncExternalStore(subscribe, peek, peek);
}

/** Whether the launch link has been read. Until then the first screen does not know if the app was opened by an invite. */
export function useLaunchLinkRead(): boolean {
  useEffect(() => installJoinLinkInbox(), []);
  return useSyncExternalStore(subscribe, read, read);
}

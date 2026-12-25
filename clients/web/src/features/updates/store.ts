import { useEffect, useSyncExternalStore } from "react";
import {
  localWorkVerdict,
  type LocalWorkFacts,
  type LocalWorkVerdict,
} from "@momo/core/features/workbench/localWork";
import { recordConnectionDiag } from "@/features/common/connectionDiag";
import { subscribeServerReconnect } from "@/features/common/serverReconnect";
import { appVersion, desktopUpdater, isDesktop } from "@/lib/tauri";
import type { AvailableUpdate } from "@/lib/tauri";
import { UPDATER_DISABLED, type UpdateState } from "./model";
import { flushBeforeRelaunch } from "./relaunchFlush";
import { startUpdateSchedule, type ScheduledCheckResult } from "./schedule";

// =============================================================================
// The one update channel this app run has (ADR-0133 P2, MOMO-606).
//
// A module singleton rather than a hook's local state, because two surfaces
// render the same fact: the sidebar badge and the settings panel. Two hooks
// would mean two independent checks racing the same manifest, two progress
// bars disagreeing during the same download, and a badge that keeps offering an
// update the settings panel already installed.
//
// Same shape as `lib/session.ts` (subscribe + snapshot + notify), read through
// `useSyncExternalStore` so React never tears between the two renderers.
// =============================================================================

// How often a long-running window asks again lives in `schedule.ts` (#5661, #6014):
// at launch, every hour of WALL-CLOCK time, thirty minutes after a failure
// (longer when failures repeat), and once when the Mac wakes, the window comes
// back, the device returns online, or the realtime connection reconnects
// (respecting the ten-minute floor).
//
// The app never restarts by itself (#8115, owner 2026-12-22): a finished
// install asks, and only the person's 「지금 다시 시작」 restarts.

let state: UpdateState = { kind: "idle" };
let currentVersion: string | null = null;
let watching = false;
let inFlight = false;
/** One install at a time (#5661 H1): a second 「업데이트」 while the first is still downloading does nothing. */
let installInFlight = false;
/** When the last check that actually asked (or learned it cannot ask) finished. */
let lastCheckedAt: number | null = null;
/** `update.check.off` goes into the connection log once per run, not on every scheduled check. */
let offRecorded = false;

/**
 * Where this run reads its local work (#5661: never cut work that is running on this Mac without saying so). `App`
 * wires the real one through `startUpdateWatch`; without one (a test that mounts a single surface) nothing is said.
 */
export interface LocalWorkSource {
  /** Re-read what needs a round trip (the work daemon's status). Never rejects: what it cannot read is unknown. */
  refresh(): Promise<void>;
  /** The facts as of now. Synchronous: 「지금 다시 시작」 asks it once more right before it restarts. */
  read(): LocalWorkFacts;
}

/** What 「지금 다시 시작」 would stop. */
export type RestartCut = Extract<LocalWorkVerdict, { kind: "busy" }>;

/** While a surface is asking about the restart, the facts are read again this often. */
export const RESTART_CUT_TICK_MS = 5_000;

let localWork: LocalWorkSource | null = null;
/** What a restart would stop, as the surfaces show it. Null when nothing would be cut. */
let restartCut: RestartCut | null = null;
/** Surfaces asking 「다시 시작할까요?」 right now. The facts are read only while there is one, not for days after 「나중에」. */
let askingSurfaces = 0;
let cutTimer: number | null = null;
/**
 * The person closed the card after this install finished (#5661 수리 2회차): 「나중에」, Esc, or a press outside. A card
 * that mounts again — the list column folded or unfolded, the settings screen opened — does not open itself.
 */
let cardDismissed = false;

const listeners = new Set<() => void>();

function set(next: UpdateState): void {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function snapshot(): UpdateState {
  return state;
}

function versionSnapshot(): string | null {
  return currentVersion;
}

function lastCheckedSnapshot(): number | null {
  return lastCheckedAt;
}

function cutSnapshot(): RestartCut | null {
  return restartCut;
}

function notify(): void {
  for (const listener of listeners) listener();
}

function messageOf(error: unknown): string | null {
  if (error === null || error === undefined) return null;
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return String(error);
}

/** The running build, once `startUpdateWatch()` has resolved it. */
export function useAppVersion(): string | null {
  return useSyncExternalStore(subscribe, versionSnapshot, versionSnapshot);
}

/** The shared update state. */
export function useUpdateState(): UpdateState {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** When the last finished check ran (epoch ms), or null before the first one. */
export function useLastCheckedAt(): number | null {
  return useSyncExternalStore(subscribe, lastCheckedSnapshot, lastCheckedSnapshot);
}

/**
 * What a restart would stop right now, for a surface that is asking about it. While `asking` is true the facts are read
 * at once and then every `RESTART_CUT_TICK_MS`, so a card reopened hours after 「나중에」 names the work of that moment.
 */
export function useRestartCut(asking: boolean): RestartCut | null {
  useEffect(() => (asking ? watchRestartCut() : undefined), [asking]);
  return useSyncExternalStore(subscribe, cutSnapshot, cutSnapshot);
}

/**
 * Ask the manifest.
 *
 * A check while a download is running would be answered from a stale slot and
 * could replace the update being installed, so it is refused rather than
 * queued. Failure is a state, not a thrown error: every caller here is a click
 * handler or a timer, and neither has anywhere to put an exception.
 *
 * The channel/dev/debug guard is NOT here. This exact bundle ships in a
 * `tauri dev` run, a local `cargo tauri build`, and a published channel
 * artifact, so the web side cannot tell a local build (which the published
 * manifest would only ever downgrade) from a shipping one. That judgement
 * lives in the shell, where the build kind is known: `updater_check` in
 * `clients/desktop/src-tauri/src/updater.rs` does not ask the feed unless
 * `MOMO_CHANNEL_BUILD=1` was set at compile time (#1281, W-B2-5). Then the
 * shell rejects with `UPDATER_DISABLED`, and that becomes `{kind: "off"}` here
 * — never `current`: a build that did not look must not say 「최신」 (#5661).
 *
 * A check while an installed update waits for its restart is refused too: the
 * running version is still the old one, so the manifest would offer the same
 * build again and flip 「다시 시작할까요?」 back to 「새 버전」.
 *
 * While a new build is already on offer, a re-check keeps the offer on screen
 * (#5661): no 「확인 중」 blink of the pill on every wake or window return, and a
 * re-check that fails because the network is not back yet does not take the
 * pill away. The shell keeps the update it found (`pending`) when a check
 * errors, so 「업데이트」 still installs that build. The failure is still logged.
 *
 * Resolves with what it learned, for the schedule (`schedule.ts`). A failed
 * check goes into the connection log (설정 > 업데이트 > 연결 기록) as a time and
 * a kind only. 「마지막 확인」 moves only when a check got an answer.
 *
 * Because the pill stays up during a re-check, 「업데이트」 can be pressed while
 * that check is still out (#5661 H1). Its answer then arrives after the download
 * started, and must not put 「새 버전」 back over 「받는 중」 or 「설치됨」 — a second
 * press would run a second install beside the first.
 */
export async function checkForUpdate(): Promise<ScheduledCheckResult> {
  if (!isDesktop()) return "refused";
  if (inFlight || installStarted()) return "refused";
  inFlight = true;
  const offered = state.kind === "available";
  if (!offered) set({ kind: "checking" });
  try {
    const found = await desktopUpdater.check();
    lastCheckedAt = Date.now();
    if (!installStarted()) set(found ? { kind: "available", update: found } : { kind: "current" });
    return found ? "available" : "current";
  } catch (error) {
    const at = Date.now();
    if (messageOf(error) === UPDATER_DISABLED) {
      if (!offRecorded) {
        offRecorded = true;
        recordConnectionDiag("update.check.off", at);
      }
      if (!installStarted()) set({ kind: "off" });
      return "off";
    }
    recordConnectionDiag("update.check.failed", at);
    if (offered || installStarted()) return "failed";
    set({
      kind: "failed",
      phase: "check",
      messageKey: "settings.updates.checkFailed",
      detail: messageOf(error),
      update: null,
    });
    return "failed";
  } finally {
    inFlight = false;
  }
}

/** A download is running or has finished and waits for its restart: what the manifest says next cannot change that. */
function installStarted(): boolean {
  return state.kind === "installing" || state.kind === "installed";
}

/**
 * Download, verify and swap the bundle. Does not restart.
 *
 * Progress arrives as shell events; the subscription is opened before the
 * install starts and closed in `finally`, so a failed install cannot leave a
 * listener behind that reports bytes for an update that no longer exists.
 */
export async function installUpdate(): Promise<void> {
  if (!isDesktop() || installInFlight) return;
  const pending: AvailableUpdate | null =
    state.kind === "available" || state.kind === "failed" ? state.update : null;
  if (!pending) return;

  installInFlight = true;
  set({ kind: "installing", update: pending, downloaded: 0, total: null });
  // 받는 동안 이 맥의 작업 사실을 미리 읽어 둔다(#5661): 설치가 끝나는 순간의 판정이 「모름」으로 시작하지 않게.
  void localWork?.refresh();

  const stop = await desktopUpdater.onProgress(({ downloaded, total }) => {
    // Ignore late events from a previous attempt: only the live install owns
    // the progress numbers.
    if (state.kind !== "installing") return;
    set({ kind: "installing", update: pending, downloaded, total });
  });

  try {
    await desktopUpdater.install();
    // The question opens already knowing what it would stop (read ahead above); it never shows a clear card first.
    restartCut = readRestartCut();
    cardDismissed = false;
    set({ kind: "installed", update: pending });
  } catch (error) {
    set({
      kind: "failed",
      phase: "install",
      messageKey: "settings.updates.installFailed",
      detail: messageOf(error),
      // Deliberately dropped: the shell consumed its pending update, so a retry
      // has to check again rather than reuse a handle that is already spent.
      update: null,
    });
  } finally {
    stop();
    installInFlight = false;
  }
}

function readRestartCut(): RestartCut | null {
  if (localWork === null) return null;
  const verdict = localWorkVerdict(localWork.read());
  return verdict.kind === "busy" ? verdict : null;
}

function showRestartCut(): void {
  const next = readRestartCut();
  const same =
    next === restartCut ||
    (next !== null &&
      restartCut !== null &&
      next.panes === restartCut.panes &&
      next.sessions === restartCut.sessions &&
      next.unknown === restartCut.unknown);
  if (same) return;
  restartCut = next;
  notify();
}

function clearCutTimer(): void {
  if (cutTimer !== null) {
    window.clearTimeout(cutTimer);
    cutTimer = null;
  }
}

/** Read the facts (the work daemon included) and again every tick while a surface asks. */
async function pollRestartCut(): Promise<void> {
  const source = localWork;
  if (source === null) return;
  await source.refresh();
  if (localWork !== source || askingSurfaces === 0) return;
  showRestartCut();
  clearCutTimer();
  cutTimer = window.setTimeout(() => {
    cutTimer = null;
    void pollRestartCut();
  }, RESTART_CUT_TICK_MS);
}

function watchRestartCut(): () => void {
  askingSurfaces += 1;
  if (localWork !== null && askingSurfaces === 1) {
    showRestartCut();
    void pollRestartCut();
  }
  return () => {
    askingSurfaces = Math.max(0, askingSurfaces - 1);
    if (askingSurfaces === 0) clearCutTimer();
  };
}

/**
 * Restart into the installed build. Never returns on success.
 *
 * Every restart (the card, Settings, the connect screen) is a press and goes
 * through here, so this is the one place that makes sure unsent text is on disk
 * first. It reads the local work once more: when something started since the
 * surface last said 「끊길 것 없음」, the press shows that line instead of cutting
 * the work unannounced, and the next press restarts (#5661). A failed restart
 * keeps the installed state and the buttons, so nothing is lost.
 */
export async function relaunchIntoUpdate(): Promise<void> {
  const started = restartCut === null ? readRestartCut() : null;
  if (started !== null) {
    restartCut = started;
    notify();
    return;
  }
  flushBeforeRelaunch();
  try {
    await desktopUpdater.relaunch();
  } catch {
    /* The installed state and 「지금 다시 시작」 stay. */
  }
}

/** Whether the person closed the card since this install finished (read by a card that mounts, not rendered). */
export function updateCardDismissed(): boolean {
  return cardDismissed;
}

/** The person closed the card (「나중에」, Esc, or a press outside it): it does not open itself again for this install. */
export function noteUpdateCardClosed(): void {
  if (state.kind === "installed") cardDismissed = true;
  notify();
}

const restartAsked = (): boolean => state.kind === "installed" && !cardDismissed;

/** 「다시 시작할까요?」가 묻고 있고, 사람이 아직 닫지 않았다. 다른 알림은 이것이 닫힌 뒤에 선다(#8174). */
export function useRestartAsked(): boolean {
  return useSyncExternalStore(subscribe, restartAsked, restartAsked);
}

/**
 * Resolve the running version and start the schedule (`schedule.ts`): a check
 * now, then by the wall clock, and once when the Mac wakes, the window is shown
 * again or the device comes back online. Idempotent, and a no-op in a browser
 * tab, where there is no app bundle to replace and a reload already gets the
 * newest bundle.
 *
 * Returns the cleanup. Deliberately NOT tied to a component's lifetime beyond
 * the shell: navigating to another route must not restart the check.
 *
 * `localWork` is what the restart question names (#5661). The app passes the
 * real reader (`localWorkSource.ts`); it is a parameter so this module does not
 * pull the terminal manager into every test that renders an update surface.
 */
export function startUpdateWatch(options: { localWork?: LocalWorkSource } = {}): () => void {
  if (!isDesktop() || watching) return () => {};
  watching = true;
  localWork = options.localWork ?? null;

  void appVersion().then((version) => {
    currentVersion = version;
    for (const listener of listeners) listener();
  });

  const schedule = startUpdateSchedule({
    now: () => Date.now(),
    setTimer: (run, ms) => window.setTimeout(run, ms),
    clearTimer: (handle) => window.clearTimeout(handle as number),
    check: checkForUpdate,
  });
  const onVisible = () => {
    if (document.visibilityState === "visible") schedule.nudge();
  };
  const onBack = () => schedule.nudge();
  const onOnline = () => schedule.nudge("online");
  const stopReconnect = subscribeServerReconnect(() => schedule.nudge("reconnect"));
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("focus", onBack);
  window.addEventListener("online", onOnline);
  return () => {
    schedule.stop();
    stopReconnect();
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("focus", onBack);
    window.removeEventListener("online", onOnline);
    watching = false;
    localWork = null;
    clearCutTimer();
  };
}

/** Test and capture seam: put the store into a given state without a manifest. */
export function seedUpdateStateForTest(
  next: UpdateState,
  cut: RestartCut | null = null
): void {
  state = next;
  restartCut = cut;
  notify();
}

/** Test seam: reset the singleton between cases. */
export function resetUpdateStoreForTest(): void {
  state = { kind: "idle" };
  currentVersion = null;
  watching = false;
  inFlight = false;
  installInFlight = false;
  lastCheckedAt = null;
  offRecorded = false;
  localWork = null;
  restartCut = null;
  askingSurfaces = 0;
  clearCutTimer();
  cardDismissed = false;
  listeners.clear();
}

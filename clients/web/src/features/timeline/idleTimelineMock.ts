import type { UseTimelineResult } from "./useTimeline";
import { emptyTimeline } from "@momo/core/features/timeline/model";

/**
 * Shared idle `useTimeline` mock (#2050 R3 N-3 / R4 N-3). ChatShell.intro /
 * .skel and markUnread.rollback.visit each held a hand-extended copy, and
 * a new ChatShell read made all three drift. One helper,
 * `satisfies UseTimelineResult` so a dropped member is a type error.
 */
export function idleTimelineMock(
  over: {
    state?: UseTimelineResult["state"];
  } = {}
): UseTimelineResult {
  return {
    state: over.state ?? emptyTimeline(),
    status: "ready" as const,
    loadCause: null,
    resume: { lastRecovered: null, lastBackfillCount: 0, resubscribeCount: 0 },
    recoveryMarkers: [],
    pending: [],
    echoPins: new Map(),
    serverOffsetMs: 0,
    send: async () => undefined,
    resend: async () => undefined,
    discard: () => null,
    resendAll: async () => undefined,
    failureKinds: new Map(),
    sendEntries: new Map(),
    discardAll: () => 0,
    discardableCount: 0,
    loadOlder: async () => undefined,
    reload: () => undefined,
    loadingOlder: false,
    reachedStart: true,
    olderFailed: false,
    retryOlder: () => undefined,
    reactions: {},
    toggleReaction: async () => undefined,
    pins: {},
    pinsStatus: "ready" as const,
    reloadPins: () => undefined,
    noteVisibleRange: () => undefined,
    togglePin: async () => undefined,
    editMessage: async () => undefined,
    deleteMessage: async () => undefined,
    unfurls: {},
    removeUnfurls: async () => undefined,
    isPlayEntrance: () => false,
    consumeEntrance: () => undefined,
    applyThreadRead: () => undefined,
    capUnmountedArrivals: () => undefined,
  } satisfies UseTimelineResult;
}

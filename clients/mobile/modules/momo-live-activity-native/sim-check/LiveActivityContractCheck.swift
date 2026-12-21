import Foundation

// =============================================================================
// Standalone Swift contract verifier for LA-P1 (#7523).
// Compiled together with the real shared files:
//   - modules/momo-live-activity-native/ios/MomoLiveActivityAttributes.swift
//   - modules/momo-live-activity-native/ios/MomoLiveActivityPresentation.swift
// =============================================================================

func assertEqual<T: Equatable>(_ lhs: T, _ rhs: T, _ label: String) {
    if lhs != rhs {
        fputs("FAIL [\(label)]: expected \(rhs), got \(lhs)\n", stderr)
        exit(1)
    }
}

func assertTrue(_ condition: Bool, _ label: String) {
    if !condition {
        fputs("FAIL [\(label)]\n", stderr)
        exit(1)
    }
}

@main
enum LiveActivityContractCheck {
    static func main() throws {

// 1. LA-E0 / LA-E2 shared APNs JSON wire compatibility (4 canonical payloads)
struct APNsEnvelope: Decodable {
    struct APS: Decodable {
        let timestamp: Int64
        let event: String
        let contentState: MomoWorkActivityAttributes.ContentState
        let staleDate: Int64?
        let dismissalDate: Int64?

        enum CodingKeys: String, CodingKey {
            case timestamp
            case event
            case contentState = "content-state"
            case staleDate = "stale-date"
            case dismissalDate = "dismissal-date"
        }
    }
    let aps: APS
}

let wireExamplesJSON = """
[
  {
    "aps": {
      "timestamp": 1797340920,
      "event": "update",
      "stale-date": 1797341220,
      "content-state": {
        "status": "running",
        "selected_at": 1797340800,
        "last_confirmed_at": 1797340920
      }
    }
  },
  {
    "aps": {
      "timestamp": 1797341040,
      "event": "update",
      "stale-date": 1797341340,
      "content-state": {
        "status": "awaiting_approval",
        "selected_at": 1797340800,
        "last_confirmed_at": 1797341040
      }
    }
  },
  {
    "aps": {
      "timestamp": 1797341500,
      "event": "end",
      "dismissal-date": 1797341800,
      "content-state": {
        "status": "succeeded",
        "selected_at": 1797340800,
        "last_confirmed_at": 1797341500
      }
    }
  },
  {
    "aps": {
      "timestamp": 1797341560,
      "event": "end",
      "dismissal-date": 1797341560,
      "content-state": {
        "status": "ended",
        "selected_at": 0,
        "last_confirmed_at": 0
      }
    }
  }
]
"""

let decoded = try JSONDecoder().decode([APNsEnvelope].self, from: Data(wireExamplesJSON.utf8))
assertEqual(decoded.map(\.aps.contentState.status), [.running, .awaiting_approval, .succeeded, .ended], "wire statuses")
assertEqual(decoded.map(\.aps.contentState.selectedAt), [1797340800, 1797340800, 1797340800, 0], "wire selected_at")
assertEqual(decoded.map(\.aps.contentState.lastConfirmedAt), [1797340920, 1797341040, 1797341500, 0], "wire last_confirmed_at")

// 2. 4KB ActivityKit budget with real static attributes (including opaque linkKey) + worst-case ContentState
let sampleLinkKey = String(repeating: "a", count: 32)
let baseAttrs = MomoWorkActivityAttributes(
    workspaceId: "019b2c10-4b2a-7c10-8a11-000000000001",
    channelId: "019b2c10-4b2a-7c10-8a11-000000000002",
    runId: "019b2c10-4b2a-7c10-8a11-000000000003",
    logoKey: "cometto",
    canApprove: true,
    linkKey: sampleLinkKey
)
let encoder = JSONEncoder()
let fixedBytes = try encoder.encode(baseAttrs).count
let maxStateBytes = try MomoLiveActivityStatus.allCases.map { status -> Int in
    let st = MomoWorkActivityAttributes.ContentState(
        status: status,
        selectedAt: MomoLiveActivityTiming.maxValidUnixSeconds,
        lastConfirmedAt: MomoLiveActivityTiming.maxValidUnixSeconds
    )
    return try encoder.encode(st).count
}.max()!
assertTrue(fixedBytes + maxStateBytes <= MomoLiveActivityTiming.payloadBudgetBytes, "4KB budget")

// 3. Logo fallback rules (AC2)
assertEqual(MomoLiveActivityLogo.resolveAssetName(logoKey: "cometto"), "cometto-badge", "cometto fallback")
assertEqual(MomoLiveActivityLogo.resolveAssetName(logoKey: "claude"), "cometto-badge", "unverified product fallback")
assertEqual(MomoLiveActivityLogo.resolveAssetName(logoKey: "spoofed-client-info"), "cometto-badge", "arbitrary string fallback")
assertEqual(MomoLiveActivityLogo.resolveAssetName(logoKey: "   "), "cometto-badge", "blank logoKey fallback")
assertEqual(
    MomoLiveActivityLogo.resolveAssetName(
        logoKey: "demo",
        verifiedAssets: ["demo": "demo-logo"],
        assetExists: { $0 == "demo-logo" }
    ),
    "demo-logo",
    "verified product + file uses official logo"
)
assertEqual(
    MomoLiveActivityLogo.resolveAssetName(
        logoKey: "demo",
        verifiedAssets: ["demo": "demo-logo"],
        assetExists: { _ in false }
    ),
    "cometto-badge",
    "verified product missing bundled file falls back to cometto"
)

// 4. Presentation rules across core 5 states + queued/claimed/delayed/timed_out/cancelled/ended (AC3, AC4, AC5)
let now: Int64 = 1_797_341_000
let startTs: Int64 = 1_797_340_800
let startDate = Date(timeIntervalSince1970: TimeInterval(startTs))

// running
let runningPres = MomoLiveActivityPresentation.resolve(
    attributes: baseAttrs,
    state: .init(status: .running, selectedAt: startTs, lastConfirmedAt: now - 30),
    isStale: false,
    nowUnix: now
)
assertEqual(runningPres.effectiveStatus, .running, "running status")
assertEqual(runningPres.compactTrailing, .elapsedTimer(startDate), "running compact trailing elapsed timer")
assertEqual(runningPres.minimalMark, .logo, "running minimal mark")
assertEqual(runningPres.action, .open, "running expanded action")
assertEqual(runningPres.elapsedStartDate, startDate, "running start date")

// awaiting_approval WITH approval right
let approvalPres = MomoLiveActivityPresentation.resolve(
    attributes: baseAttrs,
    state: .init(status: .awaiting_approval, selectedAt: startTs, lastConfirmedAt: now - 10),
    isStale: false,
    nowUnix: now
)
assertEqual(approvalPres.effectiveStatus, .awaiting_approval, "approval status with permission")
assertEqual(approvalPres.compactTrailing, .approvalMark, "approval compact trailing mark")
assertEqual(approvalPres.minimalMark, .approvalMark, "approval minimal mark")
assertEqual(approvalPres.action, .checkInApp, "approval action check in app")

// awaiting_approval WITHOUT approval right -> renders as running (AC4)
let noApprovalAttrs = MomoWorkActivityAttributes(
    workspaceId: baseAttrs.workspaceId,
    channelId: baseAttrs.channelId,
    runId: baseAttrs.runId,
    logoKey: baseAttrs.logoKey,
    canApprove: false
)
let downgradedPres = MomoLiveActivityPresentation.resolve(
    attributes: noApprovalAttrs,
    state: .init(status: .awaiting_approval, selectedAt: startTs, lastConfirmedAt: now - 10),
    isStale: false,
    nowUnix: now
)
assertEqual(downgradedPres.effectiveStatus, .running, "no approval right downgrades to running")
assertEqual(downgradedPres.compactTrailing, .elapsedTimer(startDate), "downgraded shows elapsed timer")
assertEqual(downgradedPres.action, .open, "downgraded action is open")

// paused
let pausedPres = MomoLiveActivityPresentation.resolve(
    attributes: baseAttrs,
    state: .init(status: .paused, selectedAt: startTs, lastConfirmedAt: now - 10),
    isStale: false,
    nowUnix: now
)
assertEqual(pausedPres.effectiveStatus, .paused, "paused status")
assertEqual(pausedPres.compactTrailing, .pausedMark, "paused compact trailing mark")
assertEqual(pausedPres.minimalMark, .pausedMark, "paused minimal mark")
assertEqual(pausedPres.action, .open, "paused action")

// queued & claimed -> empty time (AC3)
for waitingStatus in [MomoLiveActivityStatus.queued, .claimed] {
    let waitingPres = MomoLiveActivityPresentation.resolve(
        attributes: baseAttrs,
        state: .init(status: waitingStatus, selectedAt: startTs, lastConfirmedAt: now - 10),
        isStale: false,
        nowUnix: now
    )
    assertEqual(waitingPres.compactTrailing, .empty, "\(waitingStatus.rawValue) hides compact time")
    assertEqual(waitingPres.elapsedStartDate, nil, "\(waitingStatus.rawValue) hides lock screen clock")
    assertEqual(waitingPres.action, .open, "\(waitingStatus.rawValue) action is open")
}

// 5-minute stale confirmation boundary (299s vs 300s) (AC4)
let freshPres = MomoLiveActivityPresentation.resolve(
    attributes: baseAttrs,
    state: .init(status: .running, selectedAt: startTs, lastConfirmedAt: now - 299),
    isStale: false,
    nowUnix: now
)
assertEqual(freshPres.effectiveStatus, .running, "299s is still fresh")

let staleByTimePres = MomoLiveActivityPresentation.resolve(
    attributes: baseAttrs,
    state: .init(status: .running, selectedAt: startTs, lastConfirmedAt: now - 300),
    isStale: false,
    nowUnix: now
)
assertEqual(staleByTimePres.effectiveStatus, .delayed, "300s becomes delayed")
assertEqual(staleByTimePres.statusTitleKey, "live_activity.status.delayed", "delayed title key")
assertEqual(staleByTimePres.compactTrailing, .staleMark, "delayed compact mark")

let staleByOSPres = MomoLiveActivityPresentation.resolve(
    attributes: baseAttrs,
    state: .init(status: .running, selectedAt: startTs, lastConfirmedAt: now),
    isStale: true,
    nowUnix: now
)
assertEqual(staleByOSPres.effectiveStatus, .delayed, "OS isStale becomes delayed")

// Terminal states: succeeded, failed, timed_out, cancelled (AC4, AC5)
for terminalStatus in [MomoLiveActivityStatus.succeeded, .failed, .timed_out, .cancelled] {
    let termPres = MomoLiveActivityPresentation.resolve(
        attributes: baseAttrs,
        state: .init(status: terminalStatus, selectedAt: startTs, lastConfirmedAt: now - 600),
        isStale: true,
        nowUnix: now
    )
    assertEqual(termPres.effectiveStatus, terminalStatus, "\(terminalStatus.rawValue) stays terminal even after 5m")
    assertTrue(termPres.isTerminalIslandPreviewOnly, "\(terminalStatus.rawValue) island is preview-only")
    assertEqual(termPres.compactTrailing, .terminalPreviewMark(terminalStatus), "\(terminalStatus.rawValue) preview mark")
    assertEqual(termPres.minimalMark, .terminalPreviewMark(terminalStatus), "\(terminalStatus.rawValue) minimal preview mark")
    assertEqual(termPres.action, .open, "\(terminalStatus.rawValue) action is open")

    let dismissal = MomoLiveActivityPresentation.dismissalBehavior(
        status: terminalStatus,
        endedAtUnix: now,
        nowUnix: now
    )
    assertEqual(
        dismissal,
        .lockScreenOnlyForFiveMinutes(dismissAtUnix: now + 300),
        "\(terminalStatus.rawValue) keeps lock screen 5m"
    )
}

// Silent end (`ended`, 0/0) -> immediate removal & hidden (AC4)
let silentEndPres = MomoLiveActivityPresentation.resolve(
    attributes: baseAttrs,
    state: .init(status: .ended, selectedAt: 0, lastConfirmedAt: 0),
    isStale: false,
    nowUnix: now
)
assertTrue(silentEndPres.isHidden, "silent end hidden")
assertEqual(silentEndPres.compactTrailing, .empty, "silent end compact empty")
assertEqual(silentEndPres.minimalMark, .hidden, "silent end minimal hidden")
assertEqual(silentEndPres.action, .none, "silent end no action")
assertEqual(
    MomoLiveActivityPresentation.dismissalBehavior(status: .ended, endedAtUnix: now, nowUnix: now),
    .immediate,
    "silent end immediate dismissal"
)

// Missing or invalid start time (AC5)
for badStart: Int64? in [nil, 0, -5, MomoLiveActivityTiming.maxValidUnixSeconds + 1] {
    let missingStartPres = MomoLiveActivityPresentation.resolve(
        attributes: baseAttrs,
        state: .init(status: .running, selectedAt: badStart, lastConfirmedAt: now),
        isStale: false,
        nowUnix: now
    )
    assertEqual(missingStartPres.elapsedStartDate, nil, "missing/invalid start hides clock")
    assertEqual(missingStartPres.compactTrailing, .empty, "missing/invalid start hides compact timer")
}

// Accessibility Dynamic Type layout (<= 160pt, drop detail note, move clock below title)
let normalLayout = MomoLiveActivityLockScreenLayout.resolve(isAccessibilitySize: false)
assertEqual(normalLayout.showsDetailNote, true, "normal shows detail note")
assertEqual(normalLayout.clockPlacement, .trailing, "normal clock trailing")
assertEqual(normalLayout.maxHeightPt, nil, "normal no forced max height")

let a11yLayout = MomoLiveActivityLockScreenLayout.resolve(isAccessibilitySize: true)
assertEqual(a11yLayout.showsDetailNote, false, "large text hides detail note")
assertEqual(a11yLayout.clockPlacement, .belowTitle, "large text moves clock below title")
assertEqual(a11yLayout.maxHeightPt, 160, "large text caps height at 160pt")

// 5. LA-P2 Opaque deep-link contract (AC3: zero workspace/channel/run/approval IDs in URL)
let builtURL = MomoLiveActivityDeepLink.url(linkKey: sampleLinkKey)
assertEqual(builtURL?.absoluteString, "oort://live-activity?k=\(sampleLinkKey)", "opaque widgetURL format")
assertEqual(builtURL.flatMap(MomoLiveActivityDeepLink.parseLinkKey(from:)), sampleLinkKey, "parse valid oort URL")
assertEqual(
    MomoLiveActivityDeepLink.parseLinkKey(from: URL(string: "momo://live-activity?k=\(sampleLinkKey)")!),
    sampleLinkKey,
    "parse valid legacy momo URL"
)
assertEqual(MomoLiveActivityDeepLink.url(linkKey: ""), nil, "blank linkKey produces nil URL")
assertEqual(MomoLiveActivityDeepLink.url(linkKey: "short"), nil, "short linkKey produces nil URL")
assertEqual(
    MomoLiveActivityDeepLink.parseLinkKey(from: URL(string: "oort://live-activity?k=\(sampleLinkKey)&runId=123")!),
    nil,
    "extra query params rejected"
)
assertEqual(
    MomoLiveActivityDeepLink.parseLinkKey(from: URL(string: "https://evil.example/live-activity?k=\(sampleLinkKey)")!),
    nil,
    "non-oort scheme rejected"
)

// 6. LA-P2 Observer state machine (AC1, AC2: single activity, delayed/rotated/replaced tokens, swipe dismiss, 0 auto-restart)
var observer = MomoLiveActivityObserverState()
assertEqual(observer.beginActivity(activityId: "act-a"), [], "first activity starts cleanly")
// Delayed initial token arrives
assertEqual(
    observer.receivePushToken(activityId: "act-a", tokenHex: "AABBCCDD00112233"),
    .register(tokenHex: "aabbccdd00112233", isInitial: true),
    "initial delayed token registers"
)
// Duplicate token ignored
assertEqual(
    observer.receivePushToken(activityId: "act-a", tokenHex: "aabbccdd00112233"),
    .ignoreDuplicateToken,
    "duplicate token ignored"
)
// Rotated token for same activity registers
assertEqual(
    observer.receivePushToken(activityId: "act-a", tokenHex: "eeff001122334455"),
    .register(tokenHex: "eeff001122334455", isInitial: false),
    "rotated token registers"
)
// Replacement with act-b immediately ends act-a
assertEqual(observer.beginActivity(activityId: "act-b"), ["act-a"], "replacement returns old activity to end")
// Late token from replaced act-a is ignored
assertEqual(
    observer.receivePushToken(activityId: "act-a", tokenHex: "9988776655443322"),
    .ignoreStaleActivity,
    "late token from replaced activity ignored"
)
// Current act-b token registers
assertEqual(
    observer.receivePushToken(activityId: "act-b", tokenHex: "1122334455667788"),
    .register(tokenHex: "1122334455667788", isInitial: true),
    "replacement activity token registers"
)
// Swipe-dismiss clears currentActivityId and emits ended notification (0 auto-restart)
assertEqual(
    observer.receiveActivityState(activityId: "act-b", state: .dismissed),
    .notifyEnded(.dismissed),
    "swipe dismiss notifies end"
)
assertEqual(observer.currentActivityId, nil, "dismissal clears current activity")
assertEqual(
    observer.receivePushToken(activityId: "act-b", tokenHex: "deadbeef00112233"),
    .ignoreStaleActivity,
    "post-dismissal late token ignored"
)
// Adopting multiple surviving activities keeps newest and ends extras; dismissed ones are never restarted
let snapOld = MomoLiveActivityDeviceSnapshot(
    activityId: "act-old",
    workspaceId: "w1",
    channelId: "c1",
    runId: "r1",
    logoKey: "cometto",
    canApprove: false,
    linkKey: sampleLinkKey,
    state: .active,
    contentState: .init(status: .running, selectedAt: 100, lastConfirmedAt: 100),
    pushTokenHex: nil
)
let snapNew = MomoLiveActivityDeviceSnapshot(
    activityId: "act-new",
    workspaceId: "w1",
    channelId: "c1",
    runId: "r2",
    logoKey: "cometto",
    canApprove: true,
    linkKey: "sample-link-key-2",
    state: .active,
    contentState: .init(status: .running, selectedAt: 200, lastConfirmedAt: 200),
    pushTokenHex: nil
)
let snapDismissed = MomoLiveActivityDeviceSnapshot(
    activityId: "act-gone",
    workspaceId: "w1",
    channelId: "c1",
    runId: "r3",
    logoKey: "cometto",
    canApprove: false,
    linkKey: "sample-link-key-3",
    state: .dismissed,
    contentState: .init(status: .ended, selectedAt: 0, lastConfirmedAt: 0),
    pushTokenHex: nil
)
let adoption = observer.adoptDeviceActivities([snapOld, snapNew, snapDismissed])
assertEqual(adoption.adoptedActivityId, "act-new", "adopts newest active activity")
assertEqual(adoption.extraActivityIdsToEnd, ["act-old"], "marks older extra activity to end")

print("OK: LA-P1 Swift contract check passed (fixed=\(fixedBytes)B maxState=\(maxStateBytes)B total=\(fixedBytes + maxStateBytes)B/4096B)")
    }
}

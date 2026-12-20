import Foundation
#if canImport(ActivityKit) && os(iOS)
import ActivityKit
#endif

// =============================================================================
// LA-P2 (#7524) — ActivityKit lifecycle & token/state observation.
//
// Invariants:
// - At most one active Live Activity per phone (starting a new one ends older
//   local activities immediately and filters out late tokens from them).
// - Observes both `pushTokenUpdates` (first-token delay, rotation, replacement)
//   and `activityStateUpdates` (active, dismissed, ended, stale).
// - Zero remote push-to-start (`pushToStartToken` is never requested or read).
// - Zero automatic restarts after dismissal, termination, or 8-hour expiry.
// - Never logs raw activity push tokens.
// =============================================================================

public enum MomoLiveActivitySystemState: String, Codable, Equatable, Sendable {
    case active
    case dismissed
    case ended
    case stale
}

public enum MomoLiveActivityTokenDecision: Equatable, Sendable {
    case register(tokenHex: String, isInitial: Bool)
    case ignoreInvalidToken
    case ignoreStaleActivity
    case ignoreDuplicateToken
}

public enum MomoLiveActivityStateAction: Equatable, Sendable {
    case none
    case notifyStale
    case notifyEnded(MomoLiveActivitySystemState)
}

public struct MomoLiveActivityDeviceSnapshot: Equatable, Sendable {
    public let activityId: String
    public let workspaceId: String
    public let channelId: String
    public let runId: String
    public let logoKey: String
    public let canApprove: Bool
    public let linkKey: String
    public let state: MomoLiveActivitySystemState
    public let contentState: MomoWorkActivityAttributes.ContentState
    public let pushTokenHex: String?

    public init(
        activityId: String,
        workspaceId: String,
        channelId: String,
        runId: String,
        logoKey: String,
        canApprove: Bool,
        linkKey: String,
        state: MomoLiveActivitySystemState,
        contentState: MomoWorkActivityAttributes.ContentState,
        pushTokenHex: String?
    ) {
        self.activityId = activityId
        self.workspaceId = workspaceId
        self.channelId = channelId
        self.runId = runId
        self.logoKey = logoKey
        self.canApprove = canApprove
        self.linkKey = linkKey
        self.state = state
        self.contentState = contentState
        self.pushTokenHex = pushTokenHex
    }
}

public struct MomoLiveActivityAdoptionResult: Equatable, Sendable {
    public let adoptedActivityId: String?
    public let extraActivityIdsToEnd: [String]
}

/// Pure, Foundation-only observation state machine tested by `LiveActivityContractCheck.swift`
/// and driven by `MomoLiveActivityCoordinator` on iOS 16.4+.
public struct MomoLiveActivityObserverState: Sendable {
    public private(set) var currentActivityId: String?
    public private(set) var endedActivityIds: Set<String> = []
    public private(set) var lastTokensByActivityId: [String: String] = [:]

    public init() {}

    public static func normalizePushTokenHex(_ raw: String) -> String? {
        let lowered = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let count = lowered.utf8.count
        guard count >= 16, count <= 512, count % 2 == 0 else {
            return nil
        }
        let isHex = lowered.utf8.allSatisfy { byte in
            (byte >= 48 && byte <= 57) || (byte >= 97 && byte <= 102)
        }
        return isHex ? lowered : nil
    }

    public static func hexString(from data: Data) -> String {
        data.map { String(format: "%02x", $0) }.joined()
    }

    /// Registers a newly started local activity as the sole current activity on this phone.
    /// Returns any previously current activity ID that must be ended immediately.
    @discardableResult
    public mutating func beginActivity(activityId: String) -> [String] {
        var toEnd: [String] = []
        if let previous = currentActivityId, previous != activityId {
            endedActivityIds.insert(previous)
            toEnd.append(previous)
        }
        endedActivityIds.remove(activityId)
        currentActivityId = activityId
        return toEnd
    }

    /// Evaluates a token yielded by `activity.pushTokenUpdates` (or initial `activity.pushToken`).
    /// Only the currently active activity's new/rotated tokens pass; tokens from replaced or
    /// already-ended activities are always ignored.
    public mutating func receivePushToken(
        activityId: String,
        tokenHex rawToken: String
    ) -> MomoLiveActivityTokenDecision {
        guard let normalized = Self.normalizePushTokenHex(rawToken) else {
            return .ignoreInvalidToken
        }
        guard currentActivityId == activityId, !endedActivityIds.contains(activityId) else {
            return .ignoreStaleActivity
        }
        if lastTokensByActivityId[activityId] == normalized {
            return .ignoreDuplicateToken
        }
        let isInitial = lastTokensByActivityId[activityId] == nil
        lastTokensByActivityId[activityId] = normalized
        return .register(tokenHex: normalized, isInitial: isInitial)
    }

    /// Evaluates a state change yielded by `activity.activityStateUpdates`.
    /// Dismissal or termination clears `currentActivityId` and NEVER triggers a restart.
    public mutating func receiveActivityState(
        activityId: String,
        state: MomoLiveActivitySystemState
    ) -> MomoLiveActivityStateAction {
        switch state {
        case .active:
            return .none
        case .stale:
            return currentActivityId == activityId ? .notifyStale : .none
        case .dismissed, .ended:
            endedActivityIds.insert(activityId)
            if currentActivityId == activityId {
                currentActivityId = nil
                return .notifyEnded(state)
            }
            return .none
        }
    }

    /// Marks the target activity (or current activity when nil) as ended locally.
    @discardableResult
    public mutating func markLocalEnd(activityId: String?) -> [String] {
        if let target = activityId {
            endedActivityIds.insert(target)
            if currentActivityId == target {
                currentActivityId = nil
            }
            return [target]
        }
        if let current = currentActivityId {
            endedActivityIds.insert(current)
            currentActivityId = nil
            return [current]
        }
        return []
    }

    /// Reconciles surviving OS activities on cold start / foreground without ever restarting
    /// dismissed or ended activities. Keeps at most one active/stale activity.
    public mutating func adoptDeviceActivities(
        _ snapshots: [MomoLiveActivityDeviceSnapshot]
    ) -> MomoLiveActivityAdoptionResult {
        let live = snapshots.filter {
            ($0.state == .active || $0.state == .stale) && !endedActivityIds.contains($0.activityId)
        }
        guard !live.isEmpty else {
            currentActivityId = nil
            return MomoLiveActivityAdoptionResult(adoptedActivityId: nil, extraActivityIdsToEnd: [])
        }
        // Prefer the currently tracked activity if it is still alive; otherwise keep the newest by selectedAt.
        let keeper: MomoLiveActivityDeviceSnapshot
        if let tracked = currentActivityId,
           let matched = live.first(where: { $0.activityId == tracked }) {
            keeper = matched
        } else {
            keeper = live.max(by: {
                ($0.contentState.selectedAt ?? 0) < ($1.contentState.selectedAt ?? 0)
            }) ?? live[0]
        }
        currentActivityId = keeper.activityId
        let extras = live
            .filter { $0.activityId != keeper.activityId }
            .map(\.activityId)
        for id in extras {
            endedActivityIds.insert(id)
        }
        return MomoLiveActivityAdoptionResult(
            adoptedActivityId: keeper.activityId,
            extraActivityIdsToEnd: extras
        )
    }
}

#if canImport(ActivityKit) && os(iOS)
@available(iOS 16.4, *)
public final class MomoLiveActivityCoordinator: @unchecked Sendable {
    public typealias EventEmitter = @Sendable (String, [String: Any]) -> Void

    private let lock = NSLock()
    private var observerState = MomoLiveActivityObserverState()
    private var tokenTasks: [String: Task<Void, Never>] = [:]
    private var stateTasks: [String: Task<Void, Never>] = [:]
    private var emitter: EventEmitter?

    public init() {}

    public func setEmitter(_ emitter: EventEmitter?) {
        lock.withLock {
            self.emitter = emitter
        }
    }

    public func cancelAllObservationTasks() {
        let (tokens, states): ([Task<Void, Never>], [Task<Void, Never>]) = lock.withLock {
            let t = Array(tokenTasks.values)
            let s = Array(stateTasks.values)
            tokenTasks.removeAll()
            stateTasks.removeAll()
            return (t, s)
        }
        for task in tokens { task.cancel() }
        for task in states { task.cancel() }
    }

    private func emit(_ name: String, _ payload: [String: Any]) {
        let fn = lock.withLock { emitter }
        fn?(name, payload)
    }

    private func mapActivityState(_ state: ActivityState) -> MomoLiveActivitySystemState {
        switch state {
        case .active:
            return .active
        case .dismissed:
            return .dismissed
        case .ended:
            return .ended
        case .stale:
            return .stale
        case .pending:
            return .active
        @unknown default:
            return .ended
        }
    }

    private func snapshotDictionary(
        for activity: Activity<MomoWorkActivityAttributes>
    ) -> [String: Any] {
        let state = mapActivityState(activity.activityState)
        let contentState = activity.content.state
        var dict: [String: Any] = [
            "activityId": activity.id,
            "workspaceId": activity.attributes.workspaceId,
            "channelId": activity.attributes.channelId,
            "runId": activity.attributes.runId,
            "logoKey": activity.attributes.logoKey,
            "canApprove": activity.attributes.canApprove,
            "linkKey": activity.attributes.linkKey,
            "state": state.rawValue,
            "status": contentState.status.rawValue,
            "lastConfirmedAt": contentState.lastConfirmedAt,
        ]
        if let selectedAt = contentState.selectedAt {
            dict["selectedAt"] = selectedAt
        }
        if let tokenData = activity.pushToken {
            dict["pushTokenHex"] = MomoLiveActivityObserverState.hexString(from: tokenData)
        }
        return dict
    }

    private func snapshotModel(
        for activity: Activity<MomoWorkActivityAttributes>
    ) -> MomoLiveActivityDeviceSnapshot {
        MomoLiveActivityDeviceSnapshot(
            activityId: activity.id,
            workspaceId: activity.attributes.workspaceId,
            channelId: activity.attributes.channelId,
            runId: activity.attributes.runId,
            logoKey: activity.attributes.logoKey,
            canApprove: activity.attributes.canApprove,
            linkKey: activity.attributes.linkKey,
            state: mapActivityState(activity.activityState),
            contentState: activity.content.state,
            pushTokenHex: activity.pushToken.map(MomoLiveActivityObserverState.hexString(from:))
        )
    }

    private func cancelTasks(for activityId: String) {
        let (t, s): (Task<Void, Never>?, Task<Void, Never>?) = lock.withLock {
            (
                tokenTasks.removeValue(forKey: activityId),
                stateTasks.removeValue(forKey: activityId)
            )
        }
        t?.cancel()
        s?.cancel()
    }

    private func attachObservers(to activity: Activity<MomoWorkActivityAttributes>) {
        let activityId = activity.id
        let attributes = activity.attributes

        // Emit current token immediately if ActivityKit already produced one synchronously.
        if let existingToken = activity.pushToken {
            handlePushToken(
                activityId: activityId,
                attributes: attributes,
                tokenHex: MomoLiveActivityObserverState.hexString(from: existingToken)
            )
        }

        let alreadyObserving = lock.withLock {
            tokenTasks[activityId] != nil && stateTasks[activityId] != nil
        }
        if alreadyObserving {
            return
        }

        let tokenTask = Task { [weak self] in
            for await tokenData in activity.pushTokenUpdates {
                guard !Task.isCancelled, let self else { break }
                let hex = MomoLiveActivityObserverState.hexString(from: tokenData)
                self.handlePushToken(activityId: activityId, attributes: attributes, tokenHex: hex)
            }
        }

        let stateTask = Task { [weak self] in
            for await nextState in activity.activityStateUpdates {
                guard !Task.isCancelled, let self else { break }
                let mapped = self.mapActivityState(nextState)
                self.handleActivityState(
                    activityId: activityId,
                    attributes: attributes,
                    state: mapped
                )
                if mapped == .dismissed || mapped == .ended {
                    self.cancelTasks(for: activityId)
                    break
                }
            }
        }

        lock.withLock {
            tokenTasks[activityId]?.cancel()
            stateTasks[activityId]?.cancel()
            tokenTasks[activityId] = tokenTask
            stateTasks[activityId] = stateTask
        }
    }

    private func handlePushToken(
        activityId: String,
        attributes: MomoWorkActivityAttributes,
        tokenHex: String
    ) {
        let decision = lock.withLock {
            observerState.receivePushToken(activityId: activityId, tokenHex: tokenHex)
        }

        if case let .register(normalizedHex, isInitial) = decision {
            emit("onPushTokenUpdate", [
                "activityId": activityId,
                "workspaceId": attributes.workspaceId,
                "channelId": attributes.channelId,
                "runId": attributes.runId,
                "linkKey": attributes.linkKey,
                "pushTokenHex": normalizedHex,
                "isInitial": isInitial,
            ])
        }
    }

    private func handleActivityState(
        activityId: String,
        attributes: MomoWorkActivityAttributes,
        state: MomoLiveActivitySystemState
    ) {
        let action = lock.withLock {
            observerState.receiveActivityState(activityId: activityId, state: state)
        }

        switch action {
        case .none:
            break
        case .notifyStale:
            emit("onActivityStateUpdate", [
                "activityId": activityId,
                "workspaceId": attributes.workspaceId,
                "channelId": attributes.channelId,
                "runId": attributes.runId,
                "linkKey": attributes.linkKey,
                "state": MomoLiveActivitySystemState.stale.rawValue,
            ])
        case .notifyEnded(let endedState):
            emit("onActivityStateUpdate", [
                "activityId": activityId,
                "workspaceId": attributes.workspaceId,
                "channelId": attributes.channelId,
                "runId": attributes.runId,
                "linkKey": attributes.linkKey,
                "state": endedState.rawValue,
            ])
        }
    }

    private func silentEndContent() -> ActivityContent<MomoWorkActivityAttributes.ContentState> {
        let state = MomoWorkActivityAttributes.ContentState(
            status: .ended,
            selectedAt: 0,
            lastConfirmedAt: 0
        )
        return ActivityContent(state: state, staleDate: nil)
    }

    public func startActivity(
        attributes: MomoWorkActivityAttributes,
        initialState: MomoWorkActivityAttributes.ContentState,
        staleAtUnix: Int64?
    ) async throws -> [String: Any] {
        guard ActivityAuthorizationInfo().areActivitiesEnabled else {
            throw NSError(
                domain: "MomoLiveActivityNative",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: "live_activities_disabled"]
            )
        }

        // End any pre-existing local activities immediately before starting the new one so
        // at most 1 Live Activity is active on this phone (AC1 / AC2).
        let existingActivities = Activity<MomoWorkActivityAttributes>.activities
        for existing in existingActivities {
            cancelTasks(for: existing.id)
            _ = lock.withLock { observerState.markLocalEnd(activityId: existing.id) }
            await existing.end(silentEndContent(), dismissalPolicy: .immediate)
        }

        let staleDate = staleAtUnix.map { Date(timeIntervalSince1970: TimeInterval($0)) }
        let content = ActivityContent(state: initialState, staleDate: staleDate)
        let activity = try Activity<MomoWorkActivityAttributes>.request(
            attributes: attributes,
            content: content,
            pushType: .token
        )

        _ = lock.withLock { observerState.beginActivity(activityId: activity.id) }

        attachObservers(to: activity)
        return snapshotDictionary(for: activity)
    }

    public func attachObserversToExistingActivities() async -> [[String: Any]] {
        let activities = Activity<MomoWorkActivityAttributes>.activities
        let models = activities.map(snapshotModel(for:))
        let adoption = lock.withLock { observerState.adoptDeviceActivities(models) }

        // End any stray extra activities immediately so invariant <= 1 holds.
        if !adoption.extraActivityIdsToEnd.isEmpty {
            let extraSet = Set(adoption.extraActivityIdsToEnd)
            for activity in activities where extraSet.contains(activity.id) {
                cancelTasks(for: activity.id)
                await activity.end(silentEndContent(), dismissalPolicy: .immediate)
            }
        }

        if let keeperId = adoption.adoptedActivityId,
           let keeper = activities.first(where: { $0.id == keeperId }) {
            attachObservers(to: keeper)
        }

        return Activity<MomoWorkActivityAttributes>.activities.map(snapshotDictionary(for:))
    }

    public func getActiveActivities() -> [[String: Any]] {
        Activity<MomoWorkActivityAttributes>.activities.map(snapshotDictionary(for:))
    }

    public func updateActivity(
        activityId: String,
        contentState: MomoWorkActivityAttributes.ContentState,
        staleAtUnix: Int64?
    ) async -> Bool {
        guard let activity = Activity<MomoWorkActivityAttributes>.activities.first(where: {
            $0.id == activityId
        }) else {
            return false
        }
        let staleDate = staleAtUnix.map { Date(timeIntervalSince1970: TimeInterval($0)) }
        let content = ActivityContent(state: contentState, staleDate: staleDate)
        await activity.update(content)
        return true
    }

    public func endActivity(
        activityId: String?,
        contentState: MomoWorkActivityAttributes.ContentState,
        dismissalPolicy: String,
        dismissAtUnix: Int64?
    ) async -> Bool {
        let targets: [Activity<MomoWorkActivityAttributes>]
        if let activityId, !activityId.isEmpty {
            targets = Activity<MomoWorkActivityAttributes>.activities.filter { $0.id == activityId }
        } else {
            targets = Activity<MomoWorkActivityAttributes>.activities
        }
        guard !targets.isEmpty else {
            _ = lock.withLock { observerState.markLocalEnd(activityId: activityId) }
            return false
        }

        let content = ActivityContent(state: contentState, staleDate: nil)
        let policy: ActivityUIDismissalPolicy
        if dismissalPolicy == "after_5m", let dismissAtUnix, dismissAtUnix > 0 {
            policy = .after(Date(timeIntervalSince1970: TimeInterval(dismissAtUnix)))
        } else {
            policy = .immediate
        }

        for activity in targets {
            cancelTasks(for: activity.id)
            _ = lock.withLock { observerState.markLocalEnd(activityId: activity.id) }
            await activity.end(content, dismissalPolicy: policy)
        }
        return true
    }

    public func endAllActivitiesImmediate() async -> Int {
        let activities = Activity<MomoWorkActivityAttributes>.activities
        for activity in activities {
            cancelTasks(for: activity.id)
            _ = lock.withLock { observerState.markLocalEnd(activityId: activity.id) }
            await activity.end(silentEndContent(), dismissalPolicy: .immediate)
        }
        return activities.count
    }
}
#endif

import ExpoModulesCore
import Foundation
#if canImport(ActivityKit)
import ActivityKit
#endif

/// Local Expo module sharing `MomoWorkActivityAttributes` and `ContentState` with
/// the `MomoMobileLiveActivity` Widget Extension (LA-P1 + LA-P2).
///
/// LA-P2 adds single-activity lifecycle management, `pushTokenUpdates` and
/// `activityStateUpdates` observation, and immediate/5-minute dismissal.
/// Out of scope: remote push-to-start, lock-screen approval buttons, and third-party
/// brand logo redrawing.
public final class MomoLiveActivityNativeModule: Module {
    #if canImport(ActivityKit) && os(iOS)
    private var _coordinatorBox: AnyObject?

    @available(iOS 16.4, *)
    private var coordinator: MomoLiveActivityCoordinator {
        if let existing = _coordinatorBox as? MomoLiveActivityCoordinator {
            return existing
        }
        let created = MomoLiveActivityCoordinator()
        _coordinatorBox = created
        return created
    }
    #endif

    public func definition() -> ModuleDefinition {
        Name("MomoLiveActivityNative")

        Events("onPushTokenUpdate", "onActivityStateUpdate")

        OnCreate {
            #if canImport(ActivityKit) && os(iOS)
            if #available(iOS 16.4, *) {
                self.coordinator.setEmitter { [weak self] eventName, payload in
                    self?.sendEvent(eventName, payload)
                }
            }
            #endif
        }

        OnDestroy {
            #if canImport(ActivityKit) && os(iOS)
            if #available(iOS 16.4, *) {
                self.coordinator.setEmitter(nil)
                self.coordinator.cancelAllObservationTasks()
            }
            #endif
        }

        Function("isSupported") { () -> Bool in
            #if canImport(ActivityKit)
            if #available(iOS 16.4, *) {
                return true
            }
            #endif
            return false
        }

        Function("areActivitiesEnabled") { () -> Bool in
            #if canImport(ActivityKit)
            if #available(iOS 16.4, *) {
                return ActivityAuthorizationInfo().areActivitiesEnabled
            }
            #endif
            return false
        }

        Function("resolveLogoAsset") { (logoKey: String) -> String in
            MomoLiveActivityLogo.resolveAssetName(logoKey: logoKey)
        }

        Function("decodeContentState") { (jsonString: String) -> [String: Any]? in
            guard let data = jsonString.data(using: .utf8),
                  let decoded = try? JSONDecoder().decode(
                      MomoWorkActivityAttributes.ContentState.self,
                      from: data
                  )
            else {
                return nil
            }
            var dict: [String: Any] = [
                "status": decoded.status.rawValue,
                "last_confirmed_at": decoded.lastConfirmedAt,
            ]
            if let selectedAt = decoded.selectedAt {
                dict["selected_at"] = selectedAt
            }
            return dict
        }

        Function("validatePayloadBudget") { (
            workspaceId: String,
            channelId: String,
            runId: String,
            logoKey: String,
            canApprove: Bool
        ) -> [String: Any] in
            let attributes = MomoWorkActivityAttributes(
                workspaceId: workspaceId,
                channelId: channelId,
                runId: runId,
                logoKey: logoKey,
                canApprove: canApprove,
                linkKey: String(repeating: "a", count: 32)
            )
            let encoder = JSONEncoder()
            let fixedBytes = (try? encoder.encode(attributes).count) ?? 0
            let maxStateBytes = MomoLiveActivityStatus.allCases.compactMap { status -> Int? in
                let state = MomoWorkActivityAttributes.ContentState(
                    status: status,
                    selectedAt: MomoLiveActivityTiming.maxValidUnixSeconds,
                    lastConfirmedAt: MomoLiveActivityTiming.maxValidUnixSeconds
                )
                return try? encoder.encode(state).count
            }.max() ?? 0
            let totalBytes = fixedBytes + maxStateBytes
            return [
                "fixedBytes": fixedBytes,
                "maxStateBytes": maxStateBytes,
                "totalBytes": totalBytes,
                "budgetBytes": MomoLiveActivityTiming.payloadBudgetBytes,
                "withinBudget": totalBytes <= MomoLiveActivityTiming.payloadBudgetBytes,
            ]
        }

        AsyncFunction("startActivity") { (options: [String: Any]) async throws -> [String: Any] in
            #if canImport(ActivityKit) && os(iOS)
            if #available(iOS 16.4, *) {
                guard let workspaceId = options["workspaceId"] as? String,
                      let channelId = options["channelId"] as? String,
                      let runId = options["runId"] as? String,
                      let linkKey = options["linkKey"] as? String,
                      MomoLiveActivityDeepLink.isValidLinkKey(linkKey),
                      let statusRaw = options["status"] as? String,
                      let status = MomoLiveActivityStatus(rawValue: statusRaw)
                else {
                    throw NSError(
                        domain: "MomoLiveActivityNative",
                        code: 2,
                        userInfo: [NSLocalizedDescriptionKey: "invalid_start_options"]
                    )
                }
                let logoKey = (options["logoKey"] as? String) ?? MomoLiveActivityLogo.fallbackKey
                let canApprove = (options["canApprove"] as? Bool) ?? false
                let selectedAt = Self.int64Value(options["selectedAt"])
                let lastConfirmedAt = Self.int64Value(options["lastConfirmedAt"]) ?? 0
                let staleAtUnix = Self.int64Value(options["staleAtUnix"])

                let attributes = MomoWorkActivityAttributes(
                    workspaceId: workspaceId,
                    channelId: channelId,
                    runId: runId,
                    logoKey: logoKey,
                    canApprove: canApprove,
                    linkKey: linkKey
                )
                let state = MomoWorkActivityAttributes.ContentState(
                    status: status,
                    selectedAt: selectedAt,
                    lastConfirmedAt: lastConfirmedAt
                )
                return try await self.coordinator.startActivity(
                    attributes: attributes,
                    initialState: state,
                    staleAtUnix: staleAtUnix
                )
            }
            #endif
            throw NSError(
                domain: "MomoLiveActivityNative",
                code: 3,
                userInfo: [NSLocalizedDescriptionKey: "live_activities_unsupported"]
            )
        }

        AsyncFunction("attachObservers") { () async -> [[String: Any]] in
            #if canImport(ActivityKit) && os(iOS)
            if #available(iOS 16.4, *) {
                return await self.coordinator.attachObserversToExistingActivities()
            }
            #endif
            return []
        }

        AsyncFunction("getActiveActivities") { () async -> [[String: Any]] in
            #if canImport(ActivityKit) && os(iOS)
            if #available(iOS 16.4, *) {
                return self.coordinator.getActiveActivities()
            }
            #endif
            return []
        }

        AsyncFunction("updateActivity") { (
            activityId: String,
            stateDict: [String: Any],
            staleAtUnix: Double?
        ) async -> Bool in
            #if canImport(ActivityKit) && os(iOS)
            if #available(iOS 16.4, *) {
                guard let statusRaw = stateDict["status"] as? String,
                      let status = MomoLiveActivityStatus(rawValue: statusRaw)
                else {
                    return false
                }
                let state = MomoWorkActivityAttributes.ContentState(
                    status: status,
                    selectedAt: Self.int64Value(stateDict["selectedAt"]),
                    lastConfirmedAt: Self.int64Value(stateDict["lastConfirmedAt"]) ?? 0
                )
                let staleAt = staleAtUnix.map { Int64($0) }
                return await self.coordinator.updateActivity(
                    activityId: activityId,
                    contentState: state,
                    staleAtUnix: staleAt
                )
            }
            #endif
            return false
        }

        AsyncFunction("endActivity") { (
            activityId: String?,
            stateDict: [String: Any],
            dismissalPolicy: String,
            dismissAtUnix: Double?
        ) async -> Bool in
            #if canImport(ActivityKit) && os(iOS)
            if #available(iOS 16.4, *) {
                let statusRaw = (stateDict["status"] as? String) ?? MomoLiveActivityStatus.ended.rawValue
                let status = MomoLiveActivityStatus(rawValue: statusRaw) ?? .ended
                let state = MomoWorkActivityAttributes.ContentState(
                    status: status,
                    selectedAt: Self.int64Value(stateDict["selectedAt"]),
                    lastConfirmedAt: Self.int64Value(stateDict["lastConfirmedAt"]) ?? 0
                )
                let dismissAt = dismissAtUnix.map { Int64($0) }
                return await self.coordinator.endActivity(
                    activityId: activityId,
                    contentState: state,
                    dismissalPolicy: dismissalPolicy,
                    dismissAtUnix: dismissAt
                )
            }
            #endif
            return false
        }

        AsyncFunction("endAllActivitiesImmediate") { () async -> Int in
            #if canImport(ActivityKit) && os(iOS)
            if #available(iOS 16.4, *) {
                return await self.coordinator.endAllActivitiesImmediate()
            }
            #endif
            return 0
        }
    }

    private static func int64Value(_ raw: Any?) -> Int64? {
        if let num = raw as? Int64 { return num }
        if let num = raw as? Int { return Int64(num) }
        if let num = raw as? Double, num.isFinite { return Int64(num) }
        if let num = raw as? NSNumber { return num.int64Value }
        return nil
    }
}

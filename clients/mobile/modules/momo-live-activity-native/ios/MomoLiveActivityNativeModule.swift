import ExpoModulesCore
import Foundation
#if canImport(ActivityKit)
import ActivityKit
#endif

/// Local Expo module sharing `MomoWorkActivityAttributes` and `ContentState` with
/// the `MomoMobileLiveActivity` Widget Extension (LA-P1).
///
/// Out of scope for LA-P1: live server subscription, deep-link tap navigation,
/// remote push-to-start, and third-party brand logo redrawing.
public final class MomoLiveActivityNativeModule: Module {
    public func definition() -> ModuleDefinition {
        Name("MomoLiveActivityNative")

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
                canApprove: canApprove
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
    }
}

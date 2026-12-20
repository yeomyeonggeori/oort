import Foundation

/// Presentation and lifecycle rules shared by the Widget Extension and local Expo module.
/// Kept pure (Foundation-only) so both iOS WidgetKit views and CLI/unit tests execute
/// the exact same state machine.
public enum MomoLiveActivityTiming {
    /// 5 minutes without confirmation -> "업데이트 확인 필요" (ADR-0204 LA4-2 #3).
    public static let staleWindowSeconds: Int64 = 300
    /// Terminal states remain on the Lock Screen for 5 minutes while leaving Dynamic Island immediately.
    public static let terminalDismissWindowSeconds: Int64 = 300
    /// Hard ActivityKit / APNs payload budget in bytes.
    public static let payloadBudgetBytes: Int = 4096
    /// Maximum Unix seconds (year 9999) to guard against millisecond inputs (LA-E2).
    public static let maxValidUnixSeconds: Int64 = 253_402_300_799
    /// Maximum Lock Screen card height under Accessibility Dynamic Type (LA-P1 screen review).
    public static let accessibilityMaxCardHeightPt: Double = 160
}

public enum MomoLiveActivityCompactTrailing: Equatable, Sendable {
    case elapsedTimer(Date)
    case approvalMark
    case pausedMark
    case staleMark
    case terminalPreviewMark(MomoLiveActivityStatus)
    case empty
}

public enum MomoLiveActivityMinimalMark: Equatable, Sendable {
    case logo
    case approvalMark
    case pausedMark
    case staleMark
    case queuedMark
    case terminalPreviewMark(MomoLiveActivityStatus)
    case hidden
}

public enum MomoLiveActivityActionKind: String, Equatable, Sendable {
    case open
    case checkInApp
    case none

    public var localizationKey: String? {
        switch self {
        case .open:
            return "live_activity.action.open"
        case .checkInApp:
            return "live_activity.action.check_in_app"
        case .none:
            return nil
        }
    }
}

public enum MomoLiveActivityDismissalBehavior: Equatable, Sendable {
    case active
    /// Removes from Dynamic Island immediately and keeps the Lock Screen card until `dismissAtUnix`.
    case lockScreenOnlyForFiveMinutes(dismissAtUnix: Int64)
    /// Silent end (`status == .ended`): removes immediately from both Dynamic Island and Lock Screen.
    case immediate
}

public enum MomoLiveActivityClockPlacement: Equatable, Sendable {
    case trailing
    case belowTitle
}

public struct MomoLiveActivityLockScreenLayout: Equatable, Sendable {
    public let showsDetailNote: Bool
    public let clockPlacement: MomoLiveActivityClockPlacement
    public let maxHeightPt: Double?

    public static func resolve(isAccessibilitySize: Bool) -> MomoLiveActivityLockScreenLayout {
        if isAccessibilitySize {
            return MomoLiveActivityLockScreenLayout(
                showsDetailNote: false,
                clockPlacement: .belowTitle,
                maxHeightPt: MomoLiveActivityTiming.accessibilityMaxCardHeightPt
            )
        }
        return MomoLiveActivityLockScreenLayout(
            showsDetailNote: true,
            clockPlacement: .trailing,
            maxHeightPt: nil
        )
    }
}

public struct MomoLiveActivityPresentation: Equatable, Sendable {
    public let effectiveStatus: MomoLiveActivityStatus
    public let logoAssetName: String
    public let statusTitleKey: String
    public let detailNoteKey: String?
    public let elapsedStartDate: Date?
    public let compactTrailing: MomoLiveActivityCompactTrailing
    public let minimalMark: MomoLiveActivityMinimalMark
    public let action: MomoLiveActivityActionKind
    /// `true` for normal terminal states (`succeeded`/`failed`/`timed_out`/`cancelled`):
    /// removed from Dynamic Island at runtime, shown on Island only in SwiftUI previews.
    public let isTerminalIslandPreviewOnly: Bool
    /// `true` when `status == .ended` (silent end): render nothing while OS dismisses immediately.
    public let isHidden: Bool

    public static func effectiveStatus(
        state: MomoWorkActivityAttributes.ContentState,
        canApprove: Bool,
        isStale: Bool,
        nowUnix: Int64
    ) -> MomoLiveActivityStatus {
        if state.status.isSilentEnd {
            return .ended
        }
        if state.status.isTerminal {
            return state.status
        }
        let confirmationTimedOut =
            state.lastConfirmedAt > 0
            && nowUnix >= state.lastConfirmedAt
            && (nowUnix - state.lastConfirmedAt) >= MomoLiveActivityTiming.staleWindowSeconds
        if isStale || state.status == .delayed || confirmationTimedOut {
            return .delayed
        }
        if state.status == .awaiting_approval && !canApprove {
            return .running
        }
        return state.status
    }

    public static func validStartDate(selectedAt: Int64?) -> Date? {
        guard let ts = selectedAt,
              ts > 0,
              ts <= MomoLiveActivityTiming.maxValidUnixSeconds
        else {
            return nil
        }
        return Date(timeIntervalSince1970: TimeInterval(ts))
    }

    public static func dismissalBehavior(
        status: MomoLiveActivityStatus,
        endedAtUnix: Int64?,
        nowUnix: Int64
    ) -> MomoLiveActivityDismissalBehavior {
        if status.isSilentEnd {
            return .immediate
        }
        if status.isTerminal {
            let base = endedAtUnix ?? nowUnix
            let target = max(nowUnix, base + MomoLiveActivityTiming.terminalDismissWindowSeconds)
            return .lockScreenOnlyForFiveMinutes(dismissAtUnix: target)
        }
        return .active
    }

    public static func resolve(
        attributes: MomoWorkActivityAttributes,
        state: MomoWorkActivityAttributes.ContentState,
        isStale: Bool,
        nowUnix: Int64,
        verifiedAssets: [String: String] = MomoLiveActivityLogo.verifiedBundledAssets,
        assetExists: (String) -> Bool = { _ in true }
    ) -> MomoLiveActivityPresentation {
        let resolvedStatus = effectiveStatus(
            state: state,
            canApprove: attributes.canApprove,
            isStale: isStale,
            nowUnix: nowUnix
        )
        let logoAsset = MomoLiveActivityLogo.resolveAssetName(
            logoKey: attributes.logoKey,
            verifiedAssets: verifiedAssets,
            assetExists: assetExists
        )

        if resolvedStatus.isSilentEnd {
            return MomoLiveActivityPresentation(
                effectiveStatus: .ended,
                logoAssetName: logoAsset,
                statusTitleKey: "live_activity.status.ended",
                detailNoteKey: nil,
                elapsedStartDate: nil,
                compactTrailing: .empty,
                minimalMark: .hidden,
                action: .none,
                isTerminalIslandPreviewOnly: false,
                isHidden: true
            )
        }

        let startDate: Date? = {
            switch resolvedStatus {
            case .running:
                return validStartDate(selectedAt: state.selectedAt)
            case .queued, .claimed, .paused, .awaiting_approval, .delayed,
                 .succeeded, .failed, .timed_out, .cancelled, .ended:
                return nil
            }
        }()

        let compactTrailing: MomoLiveActivityCompactTrailing = {
            switch resolvedStatus {
            case .running:
                if let startDate {
                    return .elapsedTimer(startDate)
                }
                return .empty
            case .awaiting_approval:
                return .approvalMark
            case .paused:
                return .pausedMark
            case .queued, .claimed:
                return .empty
            case .delayed:
                return .staleMark
            case .succeeded, .failed, .timed_out, .cancelled:
                return .terminalPreviewMark(resolvedStatus)
            case .ended:
                return .empty
            }
        }()

        let minimalMark: MomoLiveActivityMinimalMark = {
            switch resolvedStatus {
            case .running:
                return .logo
            case .awaiting_approval:
                return .approvalMark
            case .paused:
                return .pausedMark
            case .queued, .claimed:
                return .queuedMark
            case .delayed:
                return .staleMark
            case .succeeded, .failed, .timed_out, .cancelled:
                return .terminalPreviewMark(resolvedStatus)
            case .ended:
                return .hidden
            }
        }()

        let action: MomoLiveActivityActionKind = {
            switch resolvedStatus {
            case .awaiting_approval:
                return .checkInApp
            case .ended:
                return .none
            case .queued, .claimed, .running, .paused, .delayed,
                 .succeeded, .failed, .timed_out, .cancelled:
                return .open
            }
        }()

        return MomoLiveActivityPresentation(
            effectiveStatus: resolvedStatus,
            logoAssetName: logoAsset,
            statusTitleKey: statusTitleKey(for: resolvedStatus),
            detailNoteKey: detailNoteKey(for: resolvedStatus),
            elapsedStartDate: startDate,
            compactTrailing: compactTrailing,
            minimalMark: minimalMark,
            action: action,
            isTerminalIslandPreviewOnly: resolvedStatus.isTerminal && !resolvedStatus.isSilentEnd,
            isHidden: false
        )
    }

    public static func statusTitleKey(for status: MomoLiveActivityStatus) -> String {
        switch status {
        case .queued, .claimed:
            return "live_activity.status.queued"
        case .running:
            return "live_activity.status.running"
        case .paused:
            return "live_activity.status.paused"
        case .awaiting_approval:
            return "live_activity.status.awaiting_approval"
        case .delayed:
            return "live_activity.status.delayed"
        case .succeeded:
            return "live_activity.status.succeeded"
        case .failed:
            return "live_activity.status.failed"
        case .timed_out:
            return "live_activity.status.timed_out"
        case .cancelled:
            return "live_activity.status.cancelled"
        case .ended:
            return "live_activity.status.ended"
        }
    }

    public static func detailNoteKey(for status: MomoLiveActivityStatus) -> String? {
        switch status {
        case .queued, .claimed:
            return "live_activity.note.queued"
        case .running:
            return "live_activity.note.running"
        case .paused:
            return "live_activity.note.paused"
        case .awaiting_approval:
            return "live_activity.note.awaiting_approval"
        case .delayed:
            return "live_activity.note.delayed"
        case .succeeded:
            return "live_activity.note.succeeded"
        case .failed:
            return "live_activity.note.failed"
        case .timed_out:
            return "live_activity.note.timed_out"
        case .cancelled:
            return "live_activity.note.cancelled"
        case .ended:
            return nil
        }
    }
}

import Foundation
#if canImport(ActivityKit) && os(iOS)
import ActivityKit
public typealias MomoActivityAttributesBase = ActivityAttributes
#else
/// Allows the exact same source file to be compiled and tested by the macOS Swift CLI
/// without duplicating `MomoWorkActivityAttributes` or `ContentState`.
public protocol MomoActivityAttributesBase: Codable, Hashable {
    associatedtype ContentState: Codable & Hashable
}
#endif

/// Closed status vocabulary shared across LA-E0 (ADR-0204 증보 8 LA3-2),
/// LA-E2 (`momo-push-relay`), and LA-P1 (Widget Extension + local Expo module).
public enum MomoLiveActivityStatus: String, Codable, Hashable, CaseIterable, Sendable {
    case queued
    case claimed
    case running
    case paused
    case awaiting_approval
    case delayed
    case succeeded
    case failed
    case timed_out
    case cancelled
    case ended

    public var isTerminal: Bool {
        switch self {
        case .succeeded, .failed, .timed_out, .cancelled, .ended:
            return true
        case .queued, .claimed, .running, .paused, .awaiting_approval, .delayed:
            return false
        }
    }

    public var isSilentEnd: Bool {
        self == .ended
    }
}

/// Shared ActivityAttributes compiled by both the local Expo module (`MomoLiveActivityNative`)
/// and the Widget Extension (`MomoMobileLiveActivity`).
///
/// Static fields stay local to the phone and are never sent through the push relay or APNs.
/// By contract (LA-P1 AC3 / ADR-0204 증보 8 LA3-1), names, channel titles, stage labels,
/// and approval IDs are omitted (0 fields).
public struct MomoWorkActivityAttributes: MomoActivityAttributesBase, Sendable {
    public struct ContentState: Codable, Hashable, Sendable {
        public let status: MomoLiveActivityStatus
        /// Unix timestamp in seconds when the user selected this run, or `nil` / `0` when omitted.
        public let selectedAt: Int64?
        /// Unix timestamp in seconds of the last server confirmation (`0` for silent `ended`).
        public let lastConfirmedAt: Int64

        public enum CodingKeys: String, CodingKey {
            case status
            case selectedAt = "selected_at"
            case lastConfirmedAt = "last_confirmed_at"
        }

        public init(
            status: MomoLiveActivityStatus,
            selectedAt: Int64?,
            lastConfirmedAt: Int64
        ) {
            self.status = status
            self.selectedAt = selectedAt
            self.lastConfirmedAt = lastConfirmedAt
        }
    }

    public let workspaceId: String
    public let channelId: String
    public let runId: String
    /// Closed logo key resolved locally on the phone (`"cometto"` fallback).
    public let logoKey: String
    /// Local capability flag: when `false`, `awaiting_approval` renders as `running`.
    public let canApprove: Bool
    /// Locally generated opaque link key used in `.widgetURL` so tapping never embeds
    /// workspace/channel/run/approval IDs or names in the URL (LA-P2 AC3).
    public let linkKey: String

    public init(
        workspaceId: String,
        channelId: String,
        runId: String,
        logoKey: String = MomoLiveActivityLogo.fallbackKey,
        canApprove: Bool = false,
        linkKey: String = ""
    ) {
        self.workspaceId = workspaceId
        self.channelId = channelId
        self.runId = runId
        self.logoKey = logoKey
        self.canApprove = canApprove
        self.linkKey = linkKey
    }
}

/// Opaque deep-link builder/parser shared between Widget Extension and host app (LA-P2 AC3).
/// Carries only an opaque local key (`oort://live-activity?k=<key>`): zero workspace,
/// channel, run, approval IDs, tokens, or names.
public enum MomoLiveActivityDeepLink {
    public static let scheme = "oort"
    public static let legacyScheme = "momo"
    public static let host = "live-activity"
    public static let keyQueryName = "k"
    public static let minKeyLength = 16
    public static let maxKeyLength = 128

    public static func isValidLinkKey(_ raw: String) -> Bool {
        let count = raw.utf8.count
        guard count >= minKeyLength, count <= maxKeyLength else {
            return false
        }
        return raw.utf8.allSatisfy { byte in
            (byte >= 48 && byte <= 57)     // 0-9
            || (byte >= 65 && byte <= 90)  // A-Z
            || (byte >= 97 && byte <= 122) // a-z
            || byte == 45                  // -
            || byte == 95                  // _
        }
    }

    public static func url(linkKey: String) -> URL? {
        guard isValidLinkKey(linkKey) else {
            return nil
        }
        var components = URLComponents()
        components.scheme = scheme
        components.host = host
        components.queryItems = [URLQueryItem(name: keyQueryName, value: linkKey)]
        return components.url
    }

    public static func parseLinkKey(from url: URL) -> String? {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let rawScheme = components.scheme?.lowercased(),
              rawScheme == scheme || rawScheme == legacyScheme,
              components.host?.lowercased() == host,
              components.path.isEmpty || components.path == "/"
        else {
            return nil
        }
        let items = components.queryItems ?? []
        guard items.count == 1,
              items[0].name == keyQueryName,
              let value = items[0].value,
              isValidLinkKey(value)
        else {
            return nil
        }
        return value
    }
}

/// Verified brand logo resolution for the Dynamic Island leading slot and lock screen badge.
///
/// Policy (LA-P1 AC2 / ADR-0204 증보 8 LA3-4):
/// - Only verified product keys with confirmed license/terms AND bundled asset files may render
///   a product logo.
/// - Whenever product identity, terms/license, or bundled file is unverified, always fall back
///   to the bundled `cometto-badge` asset.
/// - Zero external network fetches.
public enum MomoLiveActivityLogo {
    public static let fallbackKey = "cometto"
    public static let fallbackAssetName = "cometto-badge"

    /// Closed map of verified product keys -> bundled asset catalog names.
    /// Currently empty until external product terms/licenses and bundled assets are confirmed.
    public static let verifiedBundledAssets: [String: String] = [:]

    public static func resolveAssetName(
        logoKey: String,
        verifiedAssets: [String: String] = verifiedBundledAssets,
        assetExists: (String) -> Bool = { _ in true }
    ) -> String {
        let normalized = logoKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !normalized.isEmpty, normalized != fallbackKey else {
            return fallbackAssetName
        }
        guard let candidate = verifiedAssets[normalized], !candidate.isEmpty else {
            return fallbackAssetName
        }
        return assetExists(candidate) ? candidate : fallbackAssetName
    }
}

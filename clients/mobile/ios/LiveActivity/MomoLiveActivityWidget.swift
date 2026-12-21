import ActivityKit
import Foundation
import SwiftUI
import WidgetKit

// =============================================================================
// MomoMobileLiveActivity Widget Extension (LA-P1, ADR-0204 증보 8)
//
// Invariants:
// - Shares `MomoWorkActivityAttributes` and `ContentState` with `MomoLiveActivityNative`.
// - Zero outbound network requests (no URLSession, no AsyncImage, no remote logo URLs).
// - Zero names (agent/channel/run titles), zero stage slots, zero direct approve buttons.
// - Leading logo uses verified bundled product logo or falls back to `cometto-badge`.
// - Compact trailing: elapsed timer on running, approval mark on awaiting_approval,
//   pause mark on paused, empty on queued/claimed or missing start time.
// - Minimal: single mark only.
// - Expanded: single action label ("열기" or "앱에서 확인").
// - Lock screen: light/dark adaptive, VoiceOver labels, and Accessibility Dynamic Type
//   drops detail note and moves clock below title within 160pt height.
// =============================================================================

@main
struct MomoLiveActivityWidgetBundle: WidgetBundle {
    var body: some Widget {
        MomoLiveActivityWidget()
    }
}

struct MomoLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: MomoWorkActivityAttributes.self) { context in
            let presentation = Self.presentation(for: context)
            MomoLockScreenActivityView(context: context)
                .activityBackgroundTint(Color(.secondarySystemBackground))
                .activitySystemActionForegroundColor(Color.primary)
                .widgetURL(Self.tapURL(for: context, presentation: presentation))
        } dynamicIsland: { context in
            let presentation = Self.presentation(for: context)

            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    if !presentation.isHidden {
                        MomoActivityLogoBadge(
                            assetName: presentation.logoAssetName,
                            size: 24,
                            onDarkIsland: true
                        )
                        .accessibilityHidden(true)
                    }
                }

                DynamicIslandExpandedRegion(.trailing) {
                    if !presentation.isHidden {
                        MomoIslandTrailingIndicator(
                            presentation: presentation,
                            font: .subheadline.weight(.semibold)
                        )
                    }
                }

                DynamicIslandExpandedRegion(.bottom) {
                    if !presentation.isHidden {
                        MomoExpandedBottomView(presentation: presentation)
                    }
                }
            } compactLeading: {
                if !presentation.isHidden {
                    MomoActivityLogoBadge(
                        assetName: presentation.logoAssetName,
                        size: 20,
                        onDarkIsland: true
                    )
                    .accessibilityHidden(true)
                }
            } compactTrailing: {
                if !presentation.isHidden {
                    MomoIslandTrailingIndicator(
                        presentation: presentation,
                        font: .caption2.weight(.semibold)
                    )
                }
            } minimal: {
                if !presentation.isHidden {
                    MomoMinimalIndicator(presentation: presentation)
                }
            }
            .widgetURL(Self.tapURL(for: context, presentation: presentation))
            .keylineTint(MomoActivityTone.accentColor(for: presentation.effectiveStatus, onDark: true))
        }
    }

    static func tapURL(
        for context: ActivityViewContext<MomoWorkActivityAttributes>,
        presentation: MomoLiveActivityPresentation
    ) -> URL? {
        guard !presentation.isHidden else {
            return nil
        }
        return MomoLiveActivityDeepLink.url(linkKey: context.attributes.linkKey)
    }

    static func presentation(
        for context: ActivityViewContext<MomoWorkActivityAttributes>,
        nowUnix: Int64 = Int64(Date().timeIntervalSince1970)
    ) -> MomoLiveActivityPresentation {
        MomoLiveActivityPresentation.resolve(
            attributes: context.attributes,
            state: context.state,
            isStale: context.isStale,
            nowUnix: nowUnix
        )
    }
}

// MARK: - Localization helper

private enum MomoActivityCopy {
    static func string(_ key: String) -> String {
        NSLocalizedString(key, tableName: nil, bundle: .main, value: key, comment: "")
    }
}

// MARK: - Semantic tones

private enum MomoActivityTone {
    static func accentColor(for status: MomoLiveActivityStatus, onDark: Bool) -> Color {
        switch status {
        case .running:
            return onDark ? Color(red: 0.45, green: 0.72, blue: 1.0) : Color.accentColor
        case .awaiting_approval:
            return onDark ? Color(red: 1.0, green: 0.72, blue: 0.30) : Color(red: 0.80, green: 0.44, blue: 0.04)
        case .paused, .queued, .claimed:
            return onDark ? Color(white: 0.78) : Color.secondary
        case .delayed:
            return onDark ? Color(red: 1.0, green: 0.76, blue: 0.36) : Color(red: 0.72, green: 0.43, blue: 0.05)
        case .succeeded:
            return onDark ? Color(red: 0.36, green: 0.84, blue: 0.56) : Color(red: 0.11, green: 0.55, blue: 0.28)
        case .failed, .timed_out:
            return onDark ? Color(red: 1.0, green: 0.50, blue: 0.48) : Color(red: 0.78, green: 0.16, blue: 0.16)
        case .cancelled, .ended:
            return onDark ? Color(white: 0.68) : Color.secondary
        }
    }

    static func symbolName(for status: MomoLiveActivityStatus) -> String {
        switch status {
        case .running:
            return "circle.fill"
        case .awaiting_approval:
            return "exclamationmark.circle.fill"
        case .paused:
            return "pause.fill"
        case .queued, .claimed:
            return "clock.fill"
        case .delayed:
            return "clock.badge.exclamationmark"
        case .succeeded:
            return "checkmark.circle.fill"
        case .failed:
            return "xmark.circle.fill"
        case .timed_out:
            return "clock.badge.xmark"
        case .cancelled:
            return "slash.circle"
        case .ended:
            return "circle"
        }
    }
}

// MARK: - Shared subviews

private struct MomoActivityLogoBadge: View {
    let assetName: String
    let size: CGFloat
    let onDarkIsland: Bool

    var body: some View {
        Image(assetName)
            .resizable()
            .scaledToFit()
            .frame(width: size, height: size)
            .clipShape(Circle())
            .overlay(
                Circle()
                    .strokeBorder(
                        onDarkIsland ? Color.white.opacity(0.18) : Color.primary.opacity(0.10),
                        lineWidth: 0.5
                    )
            )
    }
}

private struct MomoElapsedClockText: View {
    let startDate: Date
    let font: Font
    let foreground: Color

    var body: some View {
        Text(startDate, style: .timer)
            .font(font.monospacedDigit())
            .foregroundStyle(foreground)
            .multilineTextAlignment(.trailing)
            .lineLimit(1)
            .minimumScaleFactor(0.75)
    }
}

private struct MomoIslandTrailingIndicator: View {
    let presentation: MomoLiveActivityPresentation
    let font: Font

    var body: some View {
        let tone = MomoActivityTone.accentColor(for: presentation.effectiveStatus, onDark: true)

        switch presentation.compactTrailing {
        case .elapsedTimer(let startDate):
            MomoElapsedClockText(startDate: startDate, font: font, foreground: .white)
                .frame(maxWidth: 46, alignment: .trailing)
                .accessibilityLabel(MomoActivityCopy.string(presentation.statusTitleKey))
        case .approvalMark:
            Image(systemName: MomoActivityTone.symbolName(for: .awaiting_approval))
                .font(.caption.weight(.semibold))
                .foregroundStyle(tone)
                .accessibilityLabel(MomoActivityCopy.string("live_activity.a11y.approval_mark"))
        case .pausedMark:
            Image(systemName: MomoActivityTone.symbolName(for: .paused))
                .font(.caption2.weight(.bold))
                .foregroundStyle(tone)
                .accessibilityLabel(MomoActivityCopy.string("live_activity.a11y.paused_mark"))
        case .staleMark:
            Image(systemName: MomoActivityTone.symbolName(for: .delayed))
                .font(.caption.weight(.semibold))
                .foregroundStyle(tone)
                .accessibilityLabel(MomoActivityCopy.string("live_activity.status.delayed"))
        case .terminalPreviewMark(let status):
            Image(systemName: MomoActivityTone.symbolName(for: status))
                .font(.caption.weight(.semibold))
                .foregroundStyle(tone)
                .accessibilityLabel(MomoActivityCopy.string(presentation.statusTitleKey))
        case .empty:
            EmptyView()
        }
    }
}

private struct MomoMinimalIndicator: View {
    let presentation: MomoLiveActivityPresentation

    var body: some View {
        let tone = MomoActivityTone.accentColor(for: presentation.effectiveStatus, onDark: true)

        switch presentation.minimalMark {
        case .logo:
            MomoActivityLogoBadge(
                assetName: presentation.logoAssetName,
                size: 18,
                onDarkIsland: true
            )
            .accessibilityLabel(MomoActivityCopy.string(presentation.statusTitleKey))
        case .approvalMark:
            Image(systemName: MomoActivityTone.symbolName(for: .awaiting_approval))
                .font(.caption.weight(.semibold))
                .foregroundStyle(tone)
                .accessibilityLabel(MomoActivityCopy.string("live_activity.a11y.approval_mark"))
        case .pausedMark:
            Image(systemName: MomoActivityTone.symbolName(for: .paused))
                .font(.caption2.weight(.bold))
                .foregroundStyle(tone)
                .accessibilityLabel(MomoActivityCopy.string("live_activity.a11y.paused_mark"))
        case .staleMark:
            Image(systemName: MomoActivityTone.symbolName(for: .delayed))
                .font(.caption.weight(.semibold))
                .foregroundStyle(tone)
                .accessibilityLabel(MomoActivityCopy.string("live_activity.status.delayed"))
        case .queuedMark:
            Image(systemName: MomoActivityTone.symbolName(for: .queued))
                .font(.caption2.weight(.semibold))
                .foregroundStyle(tone)
                .accessibilityLabel(MomoActivityCopy.string("live_activity.status.queued"))
        case .terminalPreviewMark(let status):
            Image(systemName: MomoActivityTone.symbolName(for: status))
                .font(.caption.weight(.semibold))
                .foregroundStyle(tone)
                .accessibilityLabel(MomoActivityCopy.string(presentation.statusTitleKey))
        case .hidden:
            EmptyView()
        }
    }
}

private struct MomoExpandedBottomView: View {
    let presentation: MomoLiveActivityPresentation

    var body: some View {
        let title = MomoActivityCopy.string(presentation.statusTitleKey)
        let actionLabel = presentation.action.localizationKey.map(MomoActivityCopy.string)
        let tone = MomoActivityTone.accentColor(for: presentation.effectiveStatus, onDark: true)

        HStack(alignment: .center, spacing: 10) {
            Text(title)
                .font(.headline)
                .foregroundStyle(.white)
                .lineLimit(1)
                .minimumScaleFactor(0.85)

            Spacer(minLength: 8)

            if let actionLabel {
                Text(actionLabel)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(presentation.action == .checkInApp ? Color.black : Color.white)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(
                        Capsule()
                            .fill(presentation.action == .checkInApp ? tone : Color.white.opacity(0.18))
                    )
                    .lineLimit(1)
            }
        }
        .padding(.top, 4)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(
            actionLabel.map { "\(title), \($0)" } ?? title
        )
    }
}

// MARK: - Lock Screen / Banner view

private struct MomoLockScreenActivityView: View {
    let context: ActivityViewContext<MomoWorkActivityAttributes>

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let presentation = MomoLiveActivityWidget.presentation(for: context)

        if presentation.isHidden {
            EmptyView()
        } else {
            let layout = MomoLiveActivityLockScreenLayout.resolve(
                isAccessibilitySize: dynamicTypeSize.isAccessibilitySize
            )
            let title = MomoActivityCopy.string(presentation.statusTitleKey)
            let detail = layout.showsDetailNote
                ? presentation.detailNoteKey.map(MomoActivityCopy.string)
                : nil
            let actionLabel = presentation.action.localizationKey.map(MomoActivityCopy.string)
            let tone = MomoActivityTone.accentColor(
                for: presentation.effectiveStatus,
                onDark: colorScheme == .dark
            )

            Group {
                if layout.clockPlacement == .belowTitle {
                    // Accessibility Dynamic Type: drop detail note, move clock below title, fit <= 160pt.
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(alignment: .center, spacing: 10) {
                            MomoActivityLogoBadge(
                                assetName: presentation.logoAssetName,
                                size: 28,
                                onDarkIsland: colorScheme == .dark
                            )
                            .accessibilityHidden(true)

                            Text(title)
                                .font(.headline)
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                                .minimumScaleFactor(0.75)

                            Spacer(minLength: 4)
                        }

                        HStack(alignment: .center, spacing: 10) {
                            if let startDate = presentation.elapsedStartDate {
                                MomoElapsedClockText(
                                    startDate: startDate,
                                    font: .subheadline.weight(.semibold),
                                    foreground: .secondary
                                )
                            } else {
                                MomoLockScreenStatusGlyph(
                                    status: presentation.effectiveStatus,
                                    tone: tone
                                )
                            }

                            Spacer(minLength: 6)

                            if let actionLabel {
                                MomoLockScreenActionPill(
                                    label: actionLabel,
                                    isApproval: presentation.action == .checkInApp,
                                    tone: tone
                                )
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: layout.maxHeightPt ?? 160, alignment: .leading)
                } else {
                    HStack(alignment: .center, spacing: 12) {
                        MomoActivityLogoBadge(
                            assetName: presentation.logoAssetName,
                            size: 32,
                            onDarkIsland: colorScheme == .dark
                        )
                        .accessibilityHidden(true)

                        VStack(alignment: .leading, spacing: 2) {
                            Text(title)
                                .font(.headline)
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                                .minimumScaleFactor(0.85)

                            if let detail {
                                Text(detail)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.85)
                            }
                        }

                        Spacer(minLength: 8)

                        VStack(alignment: .trailing, spacing: 4) {
                            if let startDate = presentation.elapsedStartDate {
                                MomoElapsedClockText(
                                    startDate: startDate,
                                    font: .subheadline.weight(.semibold),
                                    foreground: .primary
                                )
                            } else {
                                MomoLockScreenStatusGlyph(
                                    status: presentation.effectiveStatus,
                                    tone: tone
                                )
                            }

                            if let actionLabel {
                                MomoLockScreenActionPill(
                                    label: actionLabel,
                                    isApproval: presentation.action == .checkInApp,
                                    tone: tone
                                )
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
            .accessibilityElement(children: .combine)
            .accessibilityLabel(accessibilitySummary(title: title, detail: detail, actionLabel: actionLabel))
        }
    }

    private func accessibilitySummary(title: String, detail: String?, actionLabel: String?) -> String {
        [title, detail, actionLabel]
            .compactMap { $0 }
            .joined(separator: ", ")
    }
}

private struct MomoLockScreenStatusGlyph: View {
    let status: MomoLiveActivityStatus
    let tone: Color

    var body: some View {
        switch status {
        case .queued, .claimed:
            EmptyView()
        case .running, .awaiting_approval, .paused, .delayed,
             .succeeded, .failed, .timed_out, .cancelled:
            Image(systemName: MomoActivityTone.symbolName(for: status))
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(tone)
                .accessibilityHidden(true)
        case .ended:
            EmptyView()
        }
    }
}

private struct MomoLockScreenActionPill: View {
    let label: String
    let isApproval: Bool
    let tone: Color

    var body: some View {
        Text(label)
            .font(.caption.weight(.semibold))
            .foregroundStyle(isApproval ? Color.white : Color.primary)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(
                Capsule()
                    .fill(isApproval ? tone : Color.primary.opacity(0.10))
            )
            .lineLimit(1)
            .minimumScaleFactor(0.8)
    }
}

// MARK: - SwiftUI Previews (AC5: 4 shapes x 5 core states + edge states)
// Terminal states on Dynamic Island appear in previews only; runtime dismissal removes them
// from the Island immediately and keeps only the Lock Screen card for 5 minutes.

#if DEBUG
@available(iOS 17.0, *)
private extension MomoWorkActivityAttributes {
    static let previewDefault = MomoWorkActivityAttributes(
        workspaceId: "019b2c10-4b2a-7c10-8a11-000000000001",
        channelId: "019b2c10-4b2a-7c10-8a11-000000000002",
        runId: "019b2c10-4b2a-7c10-8a11-000000000003",
        logoKey: MomoLiveActivityLogo.fallbackKey,
        canApprove: true
    )

    static let previewNoApprovalRight = MomoWorkActivityAttributes(
        workspaceId: "019b2c10-4b2a-7c10-8a11-000000000001",
        channelId: "019b2c10-4b2a-7c10-8a11-000000000002",
        runId: "019b2c10-4b2a-7c10-8a11-000000000003",
        logoKey: MomoLiveActivityLogo.fallbackKey,
        canApprove: false
    )
}

@available(iOS 17.0, *)
private extension MomoWorkActivityAttributes.ContentState {
    private static var recentStart: Int64 { Int64(Date().timeIntervalSince1970) - 180 }
    private static var nowUnix: Int64 { Int64(Date().timeIntervalSince1970) }

    static let previewRunning = Self(status: .running, selectedAt: recentStart, lastConfirmedAt: nowUnix)
    static let previewApproval = Self(status: .awaiting_approval, selectedAt: recentStart, lastConfirmedAt: nowUnix)
    static let previewSucceeded = Self(status: .succeeded, selectedAt: recentStart, lastConfirmedAt: nowUnix)
    static let previewFailed = Self(status: .failed, selectedAt: recentStart, lastConfirmedAt: nowUnix)
    static let previewPaused = Self(status: .paused, selectedAt: recentStart, lastConfirmedAt: nowUnix)
    static let previewQueued = Self(status: .queued, selectedAt: recentStart, lastConfirmedAt: nowUnix)
    static let previewDelayed = Self(status: .delayed, selectedAt: recentStart, lastConfirmedAt: nowUnix - 360)
    static let previewTimedOut = Self(status: .timed_out, selectedAt: recentStart, lastConfirmedAt: nowUnix)
    static let previewCancelled = Self(status: .cancelled, selectedAt: recentStart, lastConfirmedAt: nowUnix)
    static let previewMissingStart = Self(status: .running, selectedAt: nil, lastConfirmedAt: nowUnix)
}

@available(iOS 17.0, *)
#Preview("Lock Screen", as: .content, using: MomoWorkActivityAttributes.previewDefault) {
    MomoLiveActivityWidget()
} contentStates: {
    MomoWorkActivityAttributes.ContentState.previewRunning
    MomoWorkActivityAttributes.ContentState.previewApproval
    MomoWorkActivityAttributes.ContentState.previewSucceeded
    MomoWorkActivityAttributes.ContentState.previewFailed
    MomoWorkActivityAttributes.ContentState.previewPaused
    MomoWorkActivityAttributes.ContentState.previewQueued
    MomoWorkActivityAttributes.ContentState.previewDelayed
    MomoWorkActivityAttributes.ContentState.previewTimedOut
    MomoWorkActivityAttributes.ContentState.previewCancelled
    MomoWorkActivityAttributes.ContentState.previewMissingStart
}

@available(iOS 17.0, *)
#Preview("Island Compact", as: .dynamicIsland(.compact), using: MomoWorkActivityAttributes.previewDefault) {
    MomoLiveActivityWidget()
} contentStates: {
    MomoWorkActivityAttributes.ContentState.previewRunning
    MomoWorkActivityAttributes.ContentState.previewApproval
    MomoWorkActivityAttributes.ContentState.previewSucceeded
    MomoWorkActivityAttributes.ContentState.previewFailed
    MomoWorkActivityAttributes.ContentState.previewPaused
}

@available(iOS 17.0, *)
#Preview("Island Minimal", as: .dynamicIsland(.minimal), using: MomoWorkActivityAttributes.previewDefault) {
    MomoLiveActivityWidget()
} contentStates: {
    MomoWorkActivityAttributes.ContentState.previewRunning
    MomoWorkActivityAttributes.ContentState.previewApproval
    MomoWorkActivityAttributes.ContentState.previewSucceeded
    MomoWorkActivityAttributes.ContentState.previewFailed
    MomoWorkActivityAttributes.ContentState.previewPaused
}

@available(iOS 17.0, *)
#Preview("Island Expanded", as: .dynamicIsland(.expanded), using: MomoWorkActivityAttributes.previewDefault) {
    MomoLiveActivityWidget()
} contentStates: {
    MomoWorkActivityAttributes.ContentState.previewRunning
    MomoWorkActivityAttributes.ContentState.previewApproval
    MomoWorkActivityAttributes.ContentState.previewSucceeded
    MomoWorkActivityAttributes.ContentState.previewFailed
    MomoWorkActivityAttributes.ContentState.previewPaused
}
#endif

import ExpoModulesCore

// =============================================================================
// MomoPasteNativeModule — single wrapper view for composer image paste (#6589).
//
// Deliberately exposes ZERO clipboard-reading functions (`Function`/`AsyncFunction`).
// Clipboard content is read exclusively inside user-initiated `paste(_:)` on the
// `RCTUITextView` wrapped by `MomoPasteInputView`.
// =============================================================================

public class MomoPasteNativeModule: Module {
  public func definition() -> ModuleDefinition {
    Name("MomoPasteNative")

    View(MomoPasteInputView.self) {
      Events("onPasteStart", "onPasteImages")

      Prop("enabled") { (view: MomoPasteInputView, enabled: Bool) in
        view.isPasteEnabled = enabled
      }

      Prop("offline") { (view: MomoPasteInputView, offline: Bool) in
        view.isOffline = offline
      }

      Prop("maxImages") { (view: MomoPasteInputView, maxImages: Int) in
        view.maxImages = maxImages
      }
    }
  }
}

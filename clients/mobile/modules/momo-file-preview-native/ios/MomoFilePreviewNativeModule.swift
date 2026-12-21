import ExpoModulesCore
import QuickLook
import UIKit

// =============================================================================
// MomoFilePreview (#6675) — in-app QuickLook preview, open-in-another-app
// fallback, and UIScene-safe presenter validation.
//
// Why this exists:
//   1. QuickLook (`QLPreviewController`) opens PDFs, Office docs, text, audio,
//      etc. inside the app without third-party dependencies, and natively tells
//      us via `QLPreviewController.canPreview(_:)` when a format is unsupported.
//   2. Unsupported formats hand off to `UIDocumentInteractionController`
//      (`presentOpenInMenu`), whose Bool return tells JS explicitly when no
//      installed app can handle the file (instead of failing silently).
//   3. React Native's `Share.share` (`RCTActionSheetManager.mm`) does not guard
//      against `RCTPresentedViewController() == nil` or an already-presenting
//      controller, silently dropping the sheet without invoking either callback.
//      `checkPresenterReady` validates file existence and waits briefly for any
//      dismissing transition so JS either opens the sheet cleanly or surfaces a
//      visible error with retry.
// =============================================================================

private final class MomoFilePreviewError: GenericException<String> {
  override var code: String { param }
  override var reason: String {
    switch param {
    case "ERR_INVALID_FILE_URI":
      return "Only local file:// URIs can be previewed or shared."
    case "ERR_FILE_MISSING":
      return "The downloaded file no longer exists on disk."
    case "ERR_NO_VIEW_CONTROLLER":
      return "No active window view controller is available to present the sheet."
    case "ERR_PRESENTER_BUSY":
      return "Another system sheet or modal is currently being presented."
    default:
      return "File preview could not be presented."
    }
  }
}

private final class MomoPreviewItem: NSObject, QLPreviewItem {
  let previewItemURL: URL?
  let previewItemTitle: String?

  init(url: URL, title: String) {
    self.previewItemURL = url
    self.previewItemTitle = title
    super.init()
  }
}

/// Retains QLPreviewController's data source & delegate until dismissal completes.
private final class QuickLookCoordinator: NSObject,
  QLPreviewControllerDataSource,
  QLPreviewControllerDelegate,
  UIAdaptivePresentationControllerDelegate
{
  private let item: MomoPreviewItem
  private let onFinish: () -> Void

  init(item: MomoPreviewItem, onFinish: @escaping () -> Void) {
    self.item = item
    self.onFinish = onFinish
    super.init()
  }

  func numberOfPreviewItems(in controller: QLPreviewController) -> Int {
    1
  }

  func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
    item
  }

  func previewControllerDidDismiss(_ controller: QLPreviewController) {
    onFinish()
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    onFinish()
  }
}

/// Retains UIDocumentInteractionController & its delegate until the open-in menu closes.
private final class OpenInCoordinator: NSObject, UIDocumentInteractionControllerDelegate {
  let controller: UIDocumentInteractionController
  private let onFinish: () -> Void

  init(url: URL, title: String, onFinish: @escaping () -> Void) {
    self.controller = UIDocumentInteractionController(url: url)
    self.onFinish = onFinish
    super.init()
    self.controller.name = title
    self.controller.delegate = self
  }

  func documentInteractionControllerDidDismissOpenInMenu(_ controller: UIDocumentInteractionController) {
    onFinish()
  }
}

/// UIScene-safe key window lookup (mirrors `MomoKeyboardNativeModule.swift`).
private func activeKeyWindow() -> UIWindow? {
  let isUsable: (UIWindow) -> Bool = { !$0.isHidden && $0.windowLevel == .normal }
  for scene in UIApplication.shared.connectedScenes {
    guard let windowScene = scene as? UIWindowScene,
          windowScene.activationState == .foregroundActive
    else { continue }
    if let key = windowScene.windows.first(where: { $0.isKeyWindow && isUsable($0) }) {
      return key
    }
    if let normal = windowScene.windows.first(where: isUsable) {
      return normal
    }
  }
  let allWindows = UIApplication.shared.connectedScenes
    .compactMap { $0 as? UIWindowScene }
    .flatMap { $0.windows }
  return allWindows.first(where: { $0.isKeyWindow && isUsable($0) })
    ?? allWindows.first(where: isUsable)
}

private enum PresenterLookup {
  case ready(UIViewController)
  case transitioning
  case missing
}

private func lookupTopPresenter() -> PresenterLookup {
  guard let root = activeKeyWindow()?.rootViewController else {
    return .missing
  }
  var current = root
  while let presented = current.presentedViewController {
    if presented.isBeingDismissed || presented.isBeingPresented {
      return .transitioning
    }
    current = presented
  }
  if current.isBeingDismissed || current.isBeingPresented || current.transitionCoordinator != nil {
    return .transitioning
  }
  return .ready(current)
}

/// Waits briefly (up to 350ms) when another modal/sheet is mid-dismissal so a
/// tap right after closing a sheet does not silently drop presentation.
private func waitForStablePresenter(
  remainingAttempts: Int = 7,
  completion: @escaping (Result<UIViewController, MomoFilePreviewError>) -> Void
) {
  switch lookupTopPresenter() {
  case .ready(let controller):
    completion(.success(controller))
  case .missing:
    completion(.failure(MomoFilePreviewError("ERR_NO_VIEW_CONTROLLER")))
  case .transitioning:
    guard remainingAttempts > 0 else {
      completion(.failure(MomoFilePreviewError("ERR_PRESENTER_BUSY")))
      return
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(50)) {
      waitForStablePresenter(remainingAttempts: remainingAttempts - 1, completion: completion)
    }
  }
}

public final class MomoFilePreviewNativeModule: Module {
  private let gate = MomoFilePreviewGate()
  private var activeQuickLook: QuickLookCoordinator?
  private var activeOpenIn: OpenInCoordinator?

  private func validateFileURL(_ uri: String) -> Result<URL, MomoFilePreviewError> {
    switch resolveLocalFileURL(uri) {
    case .valid(let url):
      return .success(url)
    case .invalidScheme:
      return .failure(MomoFilePreviewError("ERR_INVALID_FILE_URI"))
    case .missingFile:
      return .failure(MomoFilePreviewError("ERR_FILE_MISSING"))
    }
  }

  public func definition() -> ModuleDefinition {
    Name("MomoFilePreview")

    // Preflight before `Share.share`: verifies the cached file exists and the
    // UIScene presenter is ready (waiting out transient dismissals) so iOS never
    // silently swallows a share sheet request.
    AsyncFunction("checkPresenterReady") { [weak self] (uri: String, promise: Promise) in
      guard let self else {
        promise.reject(MomoFilePreviewError("ERR_NO_VIEW_CONTROLLER"))
        return
      }
      if case .failure(let error) = self.validateFileURL(uri) {
        promise.reject(error)
        return
      }
      if self.gate.isBusy {
        promise.reject(MomoFilePreviewError("ERR_PRESENTER_BUSY"))
        return
      }
      waitForStablePresenter { [weak self] result in
        guard let self else {
          promise.reject(MomoFilePreviewError("ERR_NO_VIEW_CONTROLLER"))
          return
        }
        if self.gate.isBusy {
          promise.reject(MomoFilePreviewError("ERR_PRESENTER_BUSY"))
          return
        }
        switch result {
        case .success:
          promise.resolve(true)
        case .failure(let error):
          promise.reject(error)
        }
      }
    }.runOnQueue(.main)

    // In-app preview via Apple QuickLook. Resolves:
    //   - "previewed": QuickLook opened and was dismissed by the user.
    //   - "unsupported": QuickLook cannot preview this file type (JS should
    //     continue to `openInOtherApp`).
    AsyncFunction("previewFile") { [weak self] (uri: String, title: String?, promise: Promise) in
      guard let self else {
        promise.reject(MomoFilePreviewError("ERR_NO_VIEW_CONTROLLER"))
        return
      }
      let url: URL
      switch self.validateFileURL(uri) {
      case .success(let resolved):
        url = resolved
      case .failure(let error):
        promise.reject(error)
        return
      }

      let displayTitle = normalizedPreviewTitle(title, fallbackURL: url)
      let item = MomoPreviewItem(url: url, title: displayTitle)
      guard QLPreviewController.canPreview(item) else {
        promise.resolve("unsupported")
        return
      }

      waitForStablePresenter { [weak self] result in
        guard let self else {
          promise.reject(MomoFilePreviewError("ERR_NO_VIEW_CONTROLLER"))
          return
        }
        let presenter: UIViewController
        switch result {
        case .success(let vc):
          presenter = vc
        case .failure(let error):
          promise.reject(error)
          return
        }

        guard let token = self.gate.acquire() else {
          promise.reject(MomoFilePreviewError("ERR_PRESENTER_BUSY"))
          return
        }

        let coordinator = QuickLookCoordinator(item: item) { [weak self] in
          guard let self, self.gate.release(token) else { return }
          self.activeQuickLook = nil
          promise.resolve("previewed")
        }
        self.activeQuickLook = coordinator

        let preview = QLPreviewController()
        preview.dataSource = coordinator
        preview.delegate = coordinator
        preview.presentationController?.delegate = coordinator
        presenter.present(preview, animated: true, completion: nil)
        // UIKit attaches `presentingViewController` synchronously when `present`
        // accepts presentation, and does NOT invoke the completion closure when
        // presentation is refused. Checking synchronously guarantees the gate
        // and JS promise can never deadlock on refusal.
        if preview.presentingViewController == nil {
          if self.gate.release(token) {
            self.activeQuickLook = nil
            promise.reject(MomoFilePreviewError("ERR_PRESENTER_BUSY"))
          }
        }
      }
    }.runOnQueue(.main)

    // "Open in another app" via UIDocumentInteractionController. Resolves:
    //   - "opened": menu opened and was closed by the user.
    //   - "no_app": no installed app can open this file type (JS falls back to
    //     share sheet or surfaces a visible failure).
    AsyncFunction("openInOtherApp") { [weak self] (uri: String, title: String?, promise: Promise) in
      guard let self else {
        promise.reject(MomoFilePreviewError("ERR_NO_VIEW_CONTROLLER"))
        return
      }
      let url: URL
      switch self.validateFileURL(uri) {
      case .success(let resolved):
        url = resolved
      case .failure(let error):
        promise.reject(error)
        return
      }

      let displayTitle = normalizedPreviewTitle(title, fallbackURL: url)
      waitForStablePresenter { [weak self] result in
        guard let self else {
          promise.reject(MomoFilePreviewError("ERR_NO_VIEW_CONTROLLER"))
          return
        }
        let presenter: UIViewController
        switch result {
        case .success(let vc):
          presenter = vc
        case .failure(let error):
          promise.reject(error)
          return
        }

        guard let token = self.gate.acquire() else {
          promise.reject(MomoFilePreviewError("ERR_PRESENTER_BUSY"))
          return
        }

        let coordinator = OpenInCoordinator(url: url, title: displayTitle) { [weak self] in
          guard let self, self.gate.release(token) else { return }
          self.activeOpenIn = nil
          promise.resolve("opened")
        }
        self.activeOpenIn = coordinator

        guard presenter.view.window != nil else {
          if self.gate.release(token) {
            self.activeOpenIn = nil
            promise.reject(MomoFilePreviewError("ERR_NO_VIEW_CONTROLLER"))
          }
          return
        }
        let bounds = presenter.view.bounds
        let anchor = CGRect(x: bounds.midX, y: max(bounds.maxY - 1, 0), width: 1, height: 1)
        let shown = coordinator.controller.presentOpenInMenu(
          from: anchor,
          in: presenter.view,
          animated: true
        )
        if !shown {
          if self.gate.release(token) {
            self.activeOpenIn = nil
            promise.resolve("no_app")
          }
        }
      }
    }.runOnQueue(.main)
  }
}

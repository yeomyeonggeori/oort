import ExpoModulesCore
import ObjectiveC.runtime
import UIKit
import UniformTypeIdentifiers

// =============================================================================
// MomoPasteInputView — composer-scoped iOS image paste wrapper (#6589, 9 V1).
//
// ## Privacy & alert contract (Acceptance A1–A3)
//   - Exactly ONE pasteboard query exists outside `paste(_:)`:
//       `canPerformAction(_:withSender:)` checks `UIPasteboard.general.hasImages`
//       ONLY when `action == #selector(UIResponderStandardEditActions.paste(_:))`,
//       the wrapped `RCTUITextView` is editable and its context menu is visible,
//       and UIKit's default check returned `false`.
//     `hasImages` is a metadata-only check and never raises the iOS paste alert.
//   - Zero pasteboard queries run on app launch, foreground transition, view
//     mount, layout, or input focus.
//   - Content reads execute strictly synchronously inside UIKit's user-initiated
//     `paste(_:)` action (Edit Menu Paste or hardware keyboard Cmd+V), then
//     copied `Data` bytes are written to `Caches/oort-pasted-*` on a background
//     queue without touching `UIPasteboard` again.
//
// ## Instance scoping
//   `RCTUITextView` is swizzled once on its own class (never on `UITextView`
//   globally). Every hooked call checks a weak associated host reference AND
//   `textView.isDescendant(of: host)`. Unwrapped inputs (`MessageEditorSheet`,
//   search, sign-in) take the original IMP directly with zero pasteboard checks.
// =============================================================================

public final class MomoPasteInputView: ExpoView {
  let onPasteImages = EventDispatcher()

  var isPasteEnabled: Bool = true {
    didSet {
      guard isPasteEnabled != oldValue else { return }
      if isPasteEnabled {
        attachToDescendantTextViewIfNeeded()
      } else {
        detachAttachedTextView()
      }
    }
  }

  var isOffline: Bool = false
  var maxImages: Int = 20

  private weak var attachedTextView: UITextView?
  private var savedPasteConfiguration: UIPasteConfiguration?
  private var savedPasteConfigRecorded = false
  private var isSwappingPasteConfig = false

  private static let writerQueue = DispatchQueue(
    label: "app.momo.ios.paste-writer",
    qos: .userInitiated
  )

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
  }

  deinit {
    let textView = attachedTextView
    let savedConfig = savedPasteConfiguration
    let hadSavedConfig = savedPasteConfigRecorded
    if let textView {
      MainActor.assumeIsolated {
        MomoPasteTextViewHook.detach(
          from: textView,
          owner: self,
          restorePasteConfiguration: hadSavedConfig ? savedConfig : nil,
          shouldRestoreConfig: hadSavedConfig
        )
      }
    }
  }

  public override func didAddSubview(_ subview: UIView) {
    super.didAddSubview(subview)
    attachToDescendantTextViewIfNeeded()
  }

  public override func willRemoveSubview(_ subview: UIView) {
    super.willRemoveSubview(subview)
    if let attached = attachedTextView, attached.isDescendant(of: subview) {
      detachAttachedTextView()
    }
  }

  public override func didMoveToWindow() {
    super.didMoveToWindow()
    if window != nil {
      attachToDescendantTextViewIfNeeded()
    } else {
      detachAttachedTextView()
    }
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    if isPasteEnabled && attachedTextView == nil {
      attachToDescendantTextViewIfNeeded()
    }
  }

  // MARK: - Attachment lifecycle

  func attachToDescendantTextViewIfNeeded() {
    guard isPasteEnabled else {
      detachAttachedTextView()
      return
    }
    if let current = attachedTextView, current.isDescendant(of: self) {
      return
    }
    detachAttachedTextView()
    guard let textView = findDescendantTextView(in: self) else {
      return
    }
    MomoPasteTextViewHook.installIfNeeded(for: textView)
    savedPasteConfiguration = textView.pasteConfiguration
    savedPasteConfigRecorded = true
    applyImagePasteConfiguration(to: textView)
    MomoPasteTextViewHook.attach(host: self, to: textView)
    attachedTextView = textView
  }

  private func detachAttachedTextView() {
    guard let textView = attachedTextView else { return }
    MomoPasteTextViewHook.detach(
      from: textView,
      owner: self,
      restorePasteConfiguration: savedPasteConfiguration,
      shouldRestoreConfig: savedPasteConfigRecorded
    )
    attachedTextView = nil
    savedPasteConfiguration = nil
    savedPasteConfigRecorded = false
  }

  private func applyImagePasteConfiguration(to textView: UITextView) {
    var types = textView.pasteConfiguration?.acceptableTypeIdentifiers ?? []
    let required = [
      UTType.utf8PlainText.identifier,
      UTType.plainText.identifier,
      UTType.image.identifier,
    ]
    for uti in required where !types.contains(uti) {
      types.append(uti)
    }
    textView.pasteConfiguration = UIPasteConfiguration(acceptableTypeIdentifiers: types)
  }

  private func findDescendantTextView(in root: UIView) -> UITextView? {
    // Prefer React Native's multiline backing view (`RCTUITextView`), falling back
    // to any UITextView inside this wrapper.
    var fallback: UITextView?
    var queue: [UIView] = root.subviews
    var cursor = 0
    while cursor < queue.count {
      let view = queue[cursor]
      cursor += 1
      if let tv = view as? UITextView {
        if NSStringFromClass(type(of: tv)) == "RCTUITextView" {
          return tv
        }
        if fallback == nil {
          fallback = tv
        }
      }
      if !view.subviews.isEmpty {
        queue.append(contentsOf: view.subviews)
      }
    }
    return fallback
  }

  // MARK: - Hook callbacks (MainActor, invoked from RCTUITextView)

  /// The ONE pasteboard query added outside `paste(_:)`: decides whether the
  /// Edit Menu / Cmd+V should offer Paste when the clipboard holds images only.
  func canPasteImage(for textView: UITextView) -> Bool {
    guard isPasteEnabled,
          textView.isEditable,
          textView.isDescendant(of: self),
          !isContextMenuHidden(on: textView)
    else {
      return false
    }
    return UIPasteboard.general.hasImages
  }

  /// Synchronously executes inside UIKit's user-initiated `paste(_:)` action.
  func handlePaste(for textView: UITextView, callOriginalPaste: () -> Void) {
    guard isPasteEnabled, textView.isDescendant(of: self) else {
      callOriginalPaste()
      return
    }

    let board = UIPasteboard.general

    // Fast path: plain-text-only (or empty) clipboard — zero content reads here,
    // delegate immediately to stock RCTUITextView.paste(_:).
    guard board.hasImages else {
      callOriginalWithRestoredPasteConfig(on: textView, callOriginalPaste: callOriginalPaste)
      return
    }

    // Offline fast path when no plain text strings exist on the pasteboard:
    // refuse without touching clipboard bytes and suppress URL/HTML leakage.
    if isOffline && !board.hasStrings {
      onPasteImages([
        "files": [],
        "totalCount": 0,
        "failedCount": 0,
        "refused": "offline",
      ])
      return
    }

    // Synchronous read of pasteboard items inside `paste(_:)` while UIKit's
    // user-initiated paste authorization is active.
    let reader = UIKitPasteboardReader(board: board)
    let classification = MomoPasteClassifier.classifyAndExtract(
      from: reader,
      offline: isOffline,
      maxImages: maxImages
    )

    switch classification {
    case .passThroughText:
      callOriginalWithRestoredPasteConfig(on: textView, callOriginalPaste: callOriginalPaste)

    case .refusedOffline:
      onPasteImages([
        "files": [],
        "totalCount": 0,
        "failedCount": 0,
        "refused": "offline",
      ])

    case let .images(payloads, skippedForLimit, initialFailed):
      if payloads.isEmpty {
        onPasteImages([
          "files": [],
          "totalCount": skippedForLimit,
          "failedCount": initialFailed,
        ])
        return
      }

      let cacheDir = FileManager.default.urls(
        for: .cachesDirectory,
        in: .userDomainMask
      ).first ?? FileManager.default.temporaryDirectory
      let now = Date()

      // All bytes are now plain `Data` in memory — `UIPasteboard` is never
      // accessed off the main thread or after `paste(_:)` returns.
      Self.writerQueue.async { [weak self] in
        let result = MomoPasteFileWriter.writePayloads(
          payloads,
          to: cacheDir,
          now: now,
          transcode: MomoUIImageTranscoder.transcode
        )
        let totalFailed = initialFailed + result.failedCount
        DispatchQueue.main.async {
          guard let self, self.window != nil, self.isPasteEnabled else {
            MomoPasteFileWriter.removeTemporaryFiles(result.files)
            return
          }
          let fileDicts: [[String: Any]] = result.files.map { file in
            [
              "uri": file.uri,
              "name": file.name,
              "mime": file.mime,
              "sizeBytes": file.sizeBytes,
            ]
          }
          self.onPasteImages([
            "files": fileDicts,
            "totalCount": result.files.count + skippedForLimit,
            "failedCount": totalFailed,
          ])
        }
      }
    }
  }

  private func callOriginalWithRestoredPasteConfig(
    on textView: UITextView,
    callOriginalPaste: () -> Void
  ) {
    guard savedPasteConfigRecorded, !isSwappingPasteConfig else {
      callOriginalPaste()
      return
    }
    let activeConfig = textView.pasteConfiguration
    isSwappingPasteConfig = true
    textView.pasteConfiguration = savedPasteConfiguration
    defer {
      textView.pasteConfiguration = activeConfig
      isSwappingPasteConfig = false
    }
    callOriginalPaste()
  }

  private func isContextMenuHidden(on textView: UITextView) -> Bool {
    let sel = Selector(("contextMenuHidden"))
    guard textView.responds(to: sel),
          let value = textView.value(forKey: "contextMenuHidden") as? Bool
    else {
      return false
    }
    return value
  }
}

// MARK: - UIKit Pasteboard Reader (used ONLY inside `paste(_:)`)

private final class UIKitPasteboardReader: MomoPasteboardReadable {
  private let board: UIPasteboard
  private let cachedTypes: [[String]]

  init(board: UIPasteboard) {
    self.board = board
    let count = board.numberOfItems
    if count > 0, let types = board.types(forItemSet: IndexSet(integersIn: 0..<count)) {
      self.cachedTypes = types
    } else {
      self.cachedTypes = []
    }
  }

  var numberOfItems: Int {
    return cachedTypes.count
  }

  func types(forItemIndex index: Int) -> [String] {
    guard index >= 0 && index < cachedTypes.count else { return [] }
    return cachedTypes[index]
  }

  func data(forType typeIdentifier: String, itemIndex index: Int) -> Data? {
    return board.data(
      forPasteboardType: typeIdentifier,
      inItemSet: IndexSet(integer: index)
    )?.first
  }

  func stringValue(forType typeIdentifier: String, itemIndex index: Int) -> String? {
    guard let value = board.values(
      forPasteboardType: typeIdentifier,
      inItemSet: IndexSet(integer: index)
    )?.first else {
      return nil
    }
    if let string = value as? String {
      return string
    }
    if let data = value as? Data {
      return String(data: data, encoding: .utf8) ?? String(data: data, encoding: .utf16)
    }
    return nil
  }

  func urlString(forType typeIdentifier: String, itemIndex index: Int) -> String? {
    guard let value = board.values(
      forPasteboardType: typeIdentifier,
      inItemSet: IndexSet(integer: index)
    )?.first else {
      return nil
    }
    if let url = value as? URL {
      return url.absoluteString
    }
    if let string = value as? String {
      return string
    }
    if let data = value as? Data {
      return String(data: data, encoding: .utf8)
    }
    return nil
  }

  func fallbackEncodedImage(
    forItemIndex index: Int,
    candidateTypes: [String]
  ) -> (data: Data, mime: String, fileExtension: String)? {
    let itemSet = IndexSet(integer: index)
    for uti in candidateTypes {
      guard let value = board.values(forPasteboardType: uti, inItemSet: itemSet)?.first else {
        continue
      }
      if let data = value as? Data, !data.isEmpty {
        return MomoUIImageTranscoder.transcode(data: data, sourceUTI: uti)
      }
      if let image = value as? UIImage {
        return MomoUIImageTranscoder.encode(image: image)
      }
    }
    return nil
  }
}

// MARK: - Raster Image Transcoder (HEIC / HEIF / TIFF / UIImage -> JPEG or PNG)

private enum MomoUIImageTranscoder {
  /// Matches `HEIC_JPEG_QUALITY` in `src/features/attachments/photosNative.ts`.
  private static let jpegQuality: CGFloat = 0.9

  static func transcode(
    data: Data,
    sourceUTI: String
  ) -> (data: Data, mime: String, fileExtension: String)? {
    guard let image = UIImage(data: data) else { return nil }
    return encode(image: image)
  }

  static func encode(image: UIImage) -> (data: Data, mime: String, fileExtension: String)? {
    if hasAlphaChannel(image), let png = image.pngData(), !png.isEmpty {
      return (png, "image/png", "png")
    }
    if let jpeg = image.jpegData(compressionQuality: jpegQuality), !jpeg.isEmpty {
      return (jpeg, "image/jpeg", "jpg")
    }
    if let png = image.pngData(), !png.isEmpty {
      return (png, "image/png", "png")
    }
    return nil
  }

  private static func hasAlphaChannel(_ image: UIImage) -> Bool {
    guard let cgImage = image.cgImage else { return false }
    switch cgImage.alphaInfo {
    case .first, .last, .premultipliedFirst, .premultipliedLast, .alphaOnly:
      return true
    case .none, .noneSkipFirst, .noneSkipLast:
      return false
    @unknown default:
      return false
    }
  }
}

// MARK: - Scoped RCTUITextView Swizzling

private final class MomoWeakPasteHostBox: NSObject {
  weak var host: MomoPasteInputView?

  init(_ host: MomoPasteInputView) {
    self.host = host
  }
}

@MainActor
private enum MomoPasteTextViewHook {
  private static var hookedClasses = Set<ObjectIdentifier>()
  private static var originalCanPerformByClass: [ObjectIdentifier: IMP] = [:]
  private static var originalPasteByClass: [ObjectIdentifier: IMP] = [:]
  private static var hostAssocKey: UInt8 = 0

  private typealias CanPerformIMP = @convention(c) (AnyObject, Selector, Selector, AnyObject?) -> ObjCBool
  private typealias PasteIMP = @convention(c) (AnyObject, Selector, AnyObject?) -> Void

  static func attach(host: MomoPasteInputView, to textView: UITextView) {
    objc_setAssociatedObject(
      textView,
      &hostAssocKey,
      MomoWeakPasteHostBox(host),
      .OBJC_ASSOCIATION_RETAIN_NONATOMIC
    )
  }

  static func detach(
    from textView: UITextView,
    owner: MomoPasteInputView,
    restorePasteConfiguration: UIPasteConfiguration?,
    shouldRestoreConfig: Bool
  ) {
    if let box = objc_getAssociatedObject(textView, &hostAssocKey) as? MomoWeakPasteHostBox,
       box.host === owner {
      objc_setAssociatedObject(
        textView,
        &hostAssocKey,
        nil,
        .OBJC_ASSOCIATION_RETAIN_NONATOMIC
      )
      if shouldRestoreConfig {
        textView.pasteConfiguration = restorePasteConfiguration
      }
    }
  }

  static func associatedHost(for object: AnyObject) -> MomoPasteInputView? {
    guard let box = objc_getAssociatedObject(object, &hostAssocKey) as? MomoWeakPasteHostBox else {
      return nil
    }
    return box.host
  }

  static func installIfNeeded(for textView: UITextView) {
    // Target `RCTUITextView` (or the text view's logical class via `type(of:)`,
    // never a dynamic KVO `NSKVONotifying_*` subclass or global `UITextView`).
    let targetClass: AnyClass = NSClassFromString("RCTUITextView") ?? type(of: textView)
    let classId = ObjectIdentifier(targetClass)
    guard !hookedClasses.contains(classId) else { return }
    hookedClasses.insert(classId)

    installCanPerformHook(on: targetClass, classId: classId)
    installPasteHook(on: targetClass, classId: classId)
  }

  private static func installCanPerformHook(on targetClass: AnyClass, classId: ObjectIdentifier) {
    let selector = #selector(UIResponder.canPerformAction(_:withSender:))
    guard let method = class_getInstanceMethod(targetClass, selector) else { return }
    let existingIMP = method_getImplementation(method)
    let encoding = method_getTypeEncoding(method)

    let block: @convention(block) (AnyObject, Selector, AnyObject?) -> ObjCBool = { target, action, sender in
      let callOriginal: () -> ObjCBool = {
        guard let imp = originalCanPerformByClass[classId] else { return ObjCBool(false) }
        let fn = unsafeBitCast(imp, to: CanPerformIMP.self)
        return fn(target, selector, action, sender)
      }

      let base = callOriginal()
      if base.boolValue {
        return base
      }
      guard action == #selector(UIResponderStandardEditActions.paste(_:)),
            let textView = target as? UITextView,
            let host = associatedHost(for: textView)
      else {
        return base
      }
      return ObjCBool(host.canPasteImage(for: textView))
    }

    let newIMP = imp_implementationWithBlock(block)
    let previous = class_replaceMethod(targetClass, selector, newIMP, encoding)
    originalCanPerformByClass[classId] = previous ?? existingIMP
  }

  private static func installPasteHook(on targetClass: AnyClass, classId: ObjectIdentifier) {
    let selector = #selector(UIResponderStandardEditActions.paste(_:))
    guard let method = class_getInstanceMethod(targetClass, selector) else { return }
    let existingIMP = method_getImplementation(method)
    let encoding = method_getTypeEncoding(method)

    let block: @convention(block) (AnyObject, AnyObject?) -> Void = { target, sender in
      let callOriginal: () -> Void = {
        guard let imp = originalPasteByClass[classId] else { return }
        let fn = unsafeBitCast(imp, to: PasteIMP.self)
        fn(target, selector, sender)
      }

      guard let textView = target as? UITextView,
            let host = associatedHost(for: textView)
      else {
        callOriginal()
        return
      }
      host.handlePaste(for: textView, callOriginalPaste: callOriginal)
    }

    let newIMP = imp_implementationWithBlock(block)
    let previous = class_replaceMethod(targetClass, selector, newIMP, encoding)
    originalPasteByClass[classId] = previous ?? existingIMP
  }
}

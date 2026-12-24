import ExpoModulesCore
import Foundation
import ObjectiveC.runtime
import UIKit
import UniformTypeIdentifiers

// =============================================================================
// Runs the REAL `MomoPasteInputView.swift` and `MomoPasteClassifier.swift` against UIKit on this Mac
// (Mac Catalyst target, no Xcode build, no simulator).
//
// Nobody's clipboard is read or written: `UIPasteboard.general` answers with a private, uniquely named board in
// this process only, and the cache folder lives under a throwaway home (`run-view.sh`).
// =============================================================================

setvbuf(stdout, nil, _IONBF, 0)

private var failures: [String] = []
private var passed = 0
private var generalCalls = 0

private func check(_ ok: Bool, _ what: String, line: UInt = #line) {
  if ok { passed += 1 } else { failures.append("\(line): FAIL — \(what)") }
}

/// Same name as React Native's backing view, so the hook lands on this class.
@objc(RCTUITextView) private class RCTUITextView: UITextView {
  @objc var contextMenuHidden = false
  var stockPastes = 0
  override var isFirstResponder: Bool { true }
  @objc dynamic override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
    contextMenuHidden ? false : super.canPerformAction(action, withSender: sender)
  }
  @objc dynamic override func paste(_ sender: Any?) {
    stockPastes += 1
    super.paste(sender)
  }
}

/// The same kind of field that the hook never touches: what UIKit asks on its own.
private final class StockTextView: UITextView {
  override var isFirstResponder: Bool { true }
}

private let pasteSel = #selector(UIResponderStandardEditActions.paste(_:))
private let link = "https://example.invalid/a.png"
private let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first!

@MainActor private func picture(opaque: Bool, size: CGFloat = 4) -> UIImage {
  let format = UIGraphicsImageRendererFormat()
  format.opaque = opaque
  format.scale = 1
  return UIGraphicsImageRenderer(size: CGSize(width: size, height: size), format: format).image { context in
    (opaque ? UIColor.red : UIColor.red.withAlphaComponent(0.4)).setFill()
    context.fill(CGRect(x: 0, y: 0, width: size, height: size))
  }
}

private func leftovers() -> [String] {
  ((try? FileManager.default.contentsOfDirectory(atPath: caches.path)) ?? []).filter { $0.hasPrefix("oort-pasted-") }
}

private func clearLeftovers() {
  for name in leftovers() { try? FileManager.default.removeItem(at: caches.appendingPathComponent(name)) }
}

@MainActor private func spin(_ seconds: Double = 0.4) { RunLoop.main.run(until: Date().addingTimeInterval(seconds)) }

/// Waits for the background file writer instead of guessing how long it takes.
@MainActor private func wait(_ what: String, until done: () -> Bool) {
  let limit = Date().addingTimeInterval(15)
  while !done(), Date() < limit { spin(0.02) }
  check(done(), "timed out: \(what)")
}

// A window needs an app object. The container's `window` getter answers with an empty shell instead.
private var onWindow = Set<ObjectIdentifier>()
private let shellWindow = class_createInstance(UIWindow.self, 0) as AnyObject

@MainActor private final class Rig {
  let container = MomoPasteInputView(appContext: nil)
  let shell = UIView(frame: CGRect(x: 0, y: 0, width: 300, height: 60))
  let text = RCTUITextView(frame: CGRect(x: 0, y: 0, width: 300, height: 60))
  var starts: [[String: Any]] = []
  var ends: [[String: Any]] = []
  var order: [String] = []

  init() {
    container.frame = shell.frame
    container.onPasteStart.handler = { [weak self] event in
      self?.starts.append(event)
      self?.order.append("start \(event["batch"] ?? "-")")
    }
    container.onPasteImages.handler = { [weak self] event in
      self?.ends.append(event)
      self?.order.append("images \(event["batch"] ?? "-")")
    }
    shell.addSubview(text)
    container.addSubview(shell)
    enter()
    container.setNeedsLayout()
    container.layoutIfNeeded()
  }

  func enter() { onWindow.insert(ObjectIdentifier(container)); container.didMoveToWindow() }
  func leave() { onWindow.remove(ObjectIdentifier(container)); container.didMoveToWindow() }

  func files(_ index: Int = 0) -> [[String: Any]] { (ends[index]["files"] as? [[String: Any]]) ?? [] }
  func number(_ key: String, _ index: Int = 0) -> Int { (ends[index][key] as? Int) ?? -1 }
}

@MainActor private func run() {
  precondition(caches.path.contains("momo-paste-view-check"), "cache folder is not the throwaway home: \(caches.path)")
  let board = UIPasteboard.withUniqueName()
  let general = NSSelectorFromString("generalPasteboard")
  let method = class_getClassMethod(UIPasteboard.self, general)!
  let answer: @convention(block) (AnyObject) -> UIPasteboard = { _ in generalCalls += 1; return board }
  class_replaceMethod(object_getClass(UIPasteboard.self)!, general, imp_implementationWithBlock(answer), method_getTypeEncoding(method))
  precondition(UIPasteboard.general === board, "the private board is not in place")
  let window: @convention(block) (AnyObject) -> AnyObject? = { me in onWindow.contains(ObjectIdentifier(me)) ? shellWindow : nil }
  precondition(class_addMethod(MomoPasteInputView.self, #selector(getter: UIView.window), imp_implementationWithBlock(window), "@@:"))

  /// UIKit's own text view already asks the board when it decides about Paste. Ours may add one question, for a wrapped field only.
  func asked(_ field: UITextView) -> Int {
    let before = generalCalls
    _ = field.canPerformAction(pasteSel, withSender: nil)
    return generalCalls - before
  }
  let png = picture(opaque: false).pngData()!
  let textItem: [String: Any] = [UTType.utf8PlainText.identifier: "글"]
  let imageItem: [String: Any] = [UTType.png.identifier: png]
  let urlItem: [String: Any] = [UTType.url.identifier: URL(string: link)!]

  // 1. Showing, laying out, focusing, turning on and off, leaving and coming back never ask the clipboard.
  do {
    board.items = [imageItem]
    let before = generalCalls
    let rig = Rig()
    _ = rig.text.becomeFirstResponder()
    rig.container.isPasteEnabled = false
    rig.container.isPasteEnabled = true
    rig.leave(); rig.enter()
    spin(0.1)
    check(generalCalls == before, "the clipboard was asked \(generalCalls - before) times without a menu or a paste")
    rig.leave()
  }

  // 2. Text goes through the stock paste, exactly once, and lands. No attachment events.
  for (name, items, landed) in [
    ("text only", [textItem], "글"),
    ("link only", [urlItem], link),
    ("text and picture", [textItem.merging(imageItem) { a, _ in a }], "글"),
  ] {
    board.items = items
    let rig = Rig()
    check(rig.text.canPerformAction(pasteSel, withSender: nil), "\(name): the menu offers Paste")
    rig.text.paste(nil)
    wait("\(name) lands") { rig.text.text == landed }
    check(rig.text.stockPastes == 1, "\(name): stock paste ran \(rig.text.stockPastes) times")
    check(rig.starts.isEmpty && rig.ends.isEmpty, "\(name): no attachment events")
    rig.leave()
  }

  // 3. Pictures become files; the text stays as it was. One start, then one finish with the same number.
  for (name, items, sent, total) in [
    ("picture only", [imageItem], 1, 1),
    ("picture and link", [imageItem.merging(urlItem) { a, _ in a }], 1, 1),
    ("25 pictures", Array(repeating: imageItem, count: 25), 20, 25),
  ] {
    board.items = items
    let rig = Rig()
    check(rig.text.canPerformAction(pasteSel, withSender: nil), "\(name): the menu offers Paste")
    let stock = asked(StockTextView(frame: rig.text.frame))
    check(asked(rig.text) <= stock + 1, "\(name): the menu asked \(asked(rig.text)) times, a stock field \(stock)")
    rig.text.paste(nil)
    check(rig.starts.count == 1 && rig.starts.first?["count"] as? Int == sent, "\(name): the count comes at once — \(rig.starts)")
    check(rig.ends.isEmpty, "\(name): files come later")
    wait("\(name) files") { !rig.ends.isEmpty }
    check(rig.order == ["start 1", "images 1"], "\(name): \(rig.order)")
    check(rig.files().count == sent && rig.number("totalCount") == total && rig.number("failedCount") == 0, "\(name): \(rig.ends)")
    check(rig.text.text.isEmpty && rig.text.stockPastes == 0, "\(name): the text was touched")
    rig.leave()
    clearLeftovers()
  }

  // 4. Two pastes in a row keep their own numbers.
  do {
    board.items = [imageItem]
    let rig = Rig()
    rig.text.paste(nil); rig.text.paste(nil)
    wait("two pastes") { rig.ends.count == 2 }
    check(rig.order == ["start 1", "start 2", "images 1", "images 2"], "\(rig.order)")
    rig.leave()
    clearLeftovers()
  }

  // 5. An empty clipboard is the stock paste.
  do {
    board.items = []
    let rig = Rig()
    rig.text.paste(nil)
    check(rig.text.stockPastes == 1 && rig.starts.isEmpty && rig.ends.isEmpty, "empty clipboard")
    rig.leave()
  }

  // 6. Other text fields of the same class (settings, search, sheets) stay stock, also while a composer stands.
  do {
    let rig = Rig()
    for (name, items) in [("text", [textItem]), ("picture", [imageItem])] {
      board.items = items
      let other = RCTUITextView(frame: rig.text.frame)
      check(asked(other) == asked(StockTextView(frame: rig.text.frame)), "another field asks more than a stock field (\(name))")
      other.paste(nil)
      spin(0.1)
      check(other.stockPastes == 1, "another field's paste was taken (\(name))")
    }
    check(rig.starts.isEmpty && rig.ends.isEmpty, "the composer took another field's paste")
    rig.leave()
  }

  // 7. Offline refuses a picture out loud and writes nothing. A hidden menu stays hidden.
  do {
    board.items = [imageItem]
    let rig = Rig()
    rig.container.isOffline = true
    rig.text.paste(nil)
    check(rig.starts.isEmpty && rig.ends.count == 1 && rig.ends.first?["refused"] as? String == "offline", "offline: \(rig.order)")
    check(leftovers().isEmpty, "offline left files")
    rig.text.contextMenuHidden = true
    check(!rig.text.canPerformAction(pasteSel, withSender: nil), "hidden menu")
    rig.leave()
  }

  // 8. Leaving the window while the files are being written: nothing stays on disk and the batch still closes.
  do {
    board.items = [imageItem]
    let rig = Rig()
    rig.text.paste(nil)
    rig.leave()
    wait("the batch closes") { !rig.ends.isEmpty }
    check(rig.order == ["start 1", "images 1"], "\(rig.order)")
    check(rig.files().isEmpty && rig.number("failedCount") == 1, "\(rig.ends)")
    check(leftovers().isEmpty, "files left behind: \(leftovers())")
  }

  // 9. The container goes away mid-write: nothing stays on disk, and the field is stock again.
  do {
    board.items = [imageItem]
    let text = RCTUITextView(frame: CGRect(x: 0, y: 0, width: 300, height: 60))
    autoreleasepool {
      var container: MomoPasteInputView? = MomoPasteInputView(appContext: nil)
      container!.addSubview(text)
      text.paste(nil)
      text.removeFromSuperview()
      container = nil
    }
    spin(0.5)
    check(leftovers().isEmpty, "files left behind: \(leftovers())")
    check(asked(text) == asked(StockTextView(frame: text.frame)), "a field without a container asks more than a stock field")
  }

  // 10. React Native may replace the text view inside the same shell.
  do {
    board.items = [imageItem]
    let rig = Rig()
    rig.shell.removeFromSuperview()
    check(asked(rig.text) == asked(StockTextView(frame: rig.text.frame)), "a removed field still asks more than a stock field")
    let next = RCTUITextView(frame: rig.text.frame)
    let shell = UIView(frame: rig.shell.frame)
    shell.addSubview(next)
    rig.container.addSubview(shell)
    check(next.canPerformAction(pasteSel, withSender: nil), "the new field offers Paste")
    rig.leave()
  }

  // 11. Drag and drop accepts exactly what a field without the wrapper accepts.
  do {
    let rig = Rig()
    let plain = RCTUITextView(frame: rig.text.frame)
    for (name, provider) in [
      ("link", { NSItemProvider(object: NSURL(string: link)!) }),
      ("text", { NSItemProvider(object: "글" as NSString) }),
      ("picture", { NSItemProvider(object: UIImage(data: png)!) }),
    ] as [(String, () -> NSItemProvider)] {
      check(plain.canPaste([provider()]) == rig.text.canPaste([provider()]), "dropping a \(name) differs from a plain field")
    }
    check(rig.text.canPaste([NSItemProvider(object: NSURL(string: link)!)]), "a dragged link is refused")
    rig.leave()
  }

  // 12. A photo copied as a UIImage carries PNG and JPEG. Opaque: the small JPEG. See-through: the PNG.
  for (name, opaque, mime) in [("opaque photo", true, "image/jpeg"), ("see-through picture", false, "image/png")] {
    let image = picture(opaque: opaque, size: 64)
    board.items = [[UTType.png.identifier: image.pngData()!, UTType.jpeg.identifier: image.jpegData(compressionQuality: 0.9)!]]
    let rig = Rig()
    rig.text.paste(nil)
    wait(name) { !rig.ends.isEmpty }
    check(rig.files().first?["mime"] as? String == mime, "\(name): \(rig.files())")
    rig.leave()
    clearLeftovers()
  }

  UIPasteboard.remove(withName: board.name)
}

MainActor.assumeIsolated { run() }

if failures.isEmpty {
  print("PASS momo-paste-native view check (\(passed) checks)")
  exit(0)
}
for failure in failures { fputs("\(failure)\n", stderr) }
fputs("FAIL momo-paste-native view check (\(failures.count) failed, \(passed) passed)\n", stderr)
exit(1)

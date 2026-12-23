import Foundation
import ObjectiveC.runtime
import UniformTypeIdentifiers

// =============================================================================
// sim-check for `momo-paste-native` (#6589, mockup 9 V1).
//
// Compiles `MomoPasteClassifier.swift` verbatim and tests every classification,
// format-priority (GIF/WebP raw passthrough vs PNG/JPEG vs HEIC/TIFF fallback),
// overflow truncation, offline refusal, temporary file write/cleanup, and
// ObjC runtime method-swizzling instance scoping invariant.
// =============================================================================

private var failures: [String] = []
private var passed = 0

private func check(_ condition: @autoclosure () -> Bool, _ message: String, file: StaticString = #file, line: UInt = #line) {
  if condition() {
    passed += 1
  } else {
    failures.append("\(file):\(line): FAIL — \(message)")
  }
}

private struct FakeItem {
  let types: [String]
  let dataByType: [String: Data]
  let stringByType: [String: String]
  let urlByType: [String: String]
  let fallback: (data: Data, mime: String, fileExtension: String)?

  init(
    types: [String],
    dataByType: [String: Data] = [:],
    stringByType: [String: String] = [:],
    urlByType: [String: String] = [:],
    fallback: (data: Data, mime: String, fileExtension: String)? = nil
  ) {
    self.types = types
    self.dataByType = dataByType
    self.stringByType = stringByType
    self.urlByType = urlByType
    self.fallback = fallback
  }
}

private final class FakeBoard: MomoPasteboardReadable {
  let items: [FakeItem]
  var readDataLog: [(Int, String)] = []

  init(_ items: [FakeItem]) {
    self.items = items
  }

  var numberOfItems: Int { items.count }

  func types(forItemIndex index: Int) -> [String] {
    items[index].types
  }

  func data(forType typeIdentifier: String, itemIndex index: Int) -> Data? {
    readDataLog.append((index, typeIdentifier))
    return items[index].dataByType[typeIdentifier]
  }

  func stringValue(forType typeIdentifier: String, itemIndex index: Int) -> String? {
    items[index].stringByType[typeIdentifier]
  }

  func urlString(forType typeIdentifier: String, itemIndex index: Int) -> String? {
    items[index].urlByType[typeIdentifier]
  }

  func fallbackEncodedImage(
    forItemIndex index: Int,
    candidateTypes: [String]
  ) -> (data: Data, mime: String, fileExtension: String)? {
    return items[index].fallback
  }
}

private let gifBytes = Data([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00]) // GIF89a...
private let webpBytes = Data("RIFF\u{00}\u{00}\u{00}\u{00}WEBPVP8X".utf8)
private let pngBytes = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00])
private let jpegBytes = Data([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10])
private let heicBytes = Data("ftypheic-raw".utf8)
private let tiffBytes = Data([0x49, 0x49, 0x2A, 0x00, 0x08, 0x00])

// ---- 1. UTI helpers ---------------------------------------------------------

check(MomoPasteClassifier.isPlainTextUTI(UTType.utf8PlainText.identifier), "utf8PlainText is plain text")
check(MomoPasteClassifier.isPlainTextUTI(UTType.plainText.identifier), "plainText is plain text")
check(MomoPasteClassifier.isPlainTextUTI(UTType.utf16PlainText.identifier), "utf16PlainText is plain text")
check(!MomoPasteClassifier.isPlainTextUTI(UTType.html.identifier), "html is NOT plain text")
check(!MomoPasteClassifier.isPlainTextUTI(UTType.rtf.identifier), "rtf is NOT plain text")
check(!MomoPasteClassifier.isPlainTextUTI(UTType.url.identifier), "url is NOT plain text")
check(!MomoPasteClassifier.isPlainTextUTI(UTType.fileURL.identifier), "fileURL is NOT plain text")
check(!MomoPasteClassifier.isPlainTextUTI(UTType.png.identifier), "png is NOT plain text")

check(MomoPasteClassifier.isRasterImageUTI(UTType.gif.identifier), "gif is raster image")
check(MomoPasteClassifier.isRasterImageUTI(UTType.webP.identifier), "webp is raster image")
check(MomoPasteClassifier.isRasterImageUTI(UTType.png.identifier), "png is raster image")
check(MomoPasteClassifier.isRasterImageUTI(UTType.jpeg.identifier), "jpeg is raster image")
check(MomoPasteClassifier.isRasterImageUTI(UTType.heic.identifier), "heic is raster image")
check(MomoPasteClassifier.isRasterImageUTI(UTType.tiff.identifier), "tiff is raster image")
check(MomoPasteClassifier.isRasterImageUTI("com.apple.uikit.image"), "uikit image is raster image")
check(!MomoPasteClassifier.isRasterImageUTI(UTType.svg.identifier), "svg is excluded from raster image")
check(!MomoPasteClassifier.isRasterImageUTI(UTType.pdf.identifier), "pdf is NOT raster image")

// ---- 2. Text-only and empty pass-through ------------------------------------

do {
  let empty = FakeBoard([])
  check(
    MomoPasteClassifier.classifyAndExtract(from: empty, offline: false, maxImages: 20) == .passThroughText,
    "empty clipboard passes through"
  )

  let textOnly = FakeBoard([
    FakeItem(
      types: [UTType.utf8PlainText.identifier],
      stringByType: [UTType.utf8PlainText.identifier: "회의 메모"]
    ),
  ])
  check(
    MomoPasteClassifier.classifyAndExtract(from: textOnly, offline: false, maxImages: 20) == .passThroughText,
    "plain text only passes through"
  )

  let urlOnly = FakeBoard([
    FakeItem(
      types: [UTType.url.identifier],
      urlByType: [UTType.url.identifier: "https://example.invalid/doc"]
    ),
  ])
  check(
    MomoPasteClassifier.classifyAndExtract(from: urlOnly, offline: false, maxImages: 20) == .passThroughText,
    "URL only (no image) passes through so URL pastes as text"
  )

  let pdfOnly = FakeBoard([
    FakeItem(
      types: [UTType.pdf.identifier],
      dataByType: [UTType.pdf.identifier: Data("%PDF-1.7".utf8)]
    ),
  ])
  check(
    MomoPasteClassifier.classifyAndExtract(from: pdfOnly, offline: false, maxImages: 20) == .passThroughText,
    "non-image file (PDF) passes through (out of scope)"
  )
}

// ---- 3. Text + Image -> text wins, 0 image bytes read -----------------------

do {
  let textAndImage = FakeBoard([
    FakeItem(
      types: [UTType.utf8PlainText.identifier, UTType.html.identifier, UTType.png.identifier],
      dataByType: [UTType.png.identifier: pngBytes],
      stringByType: [UTType.utf8PlainText.identifier: "표\t상태\n빌드\t완료"]
    ),
  ])
  let verdict = MomoPasteClassifier.classifyAndExtract(from: textAndImage, offline: false, maxImages: 20)
  check(verdict == .passThroughText, "text + image -> text wins")
  check(textAndImage.readDataLog.isEmpty, "text + image never reads image bytes")

  let twoItemsTextAndImage = FakeBoard([
    FakeItem(types: [UTType.png.identifier], dataByType: [UTType.png.identifier: pngBytes]),
    FakeItem(
      types: [UTType.utf8PlainText.identifier],
      stringByType: [UTType.utf8PlainText.identifier: "설명 문장"]
    ),
  ])
  check(
    MomoPasteClassifier.classifyAndExtract(from: twoItemsTextAndImage, offline: false, maxImages: 20) == .passThroughText,
    "multi-item clipboard containing real text + image -> text wins"
  )

  // Offline + real text + image: text still pastes normally!
  check(
    MomoPasteClassifier.classifyAndExtract(from: textAndImage, offline: true, maxImages: 20) == .passThroughText,
    "offline + text + image -> text still passes through"
  )
}

// ---- 4. Image + URL / Image + HTML / Image + whitespace+U+FFFC -> image -----

do {
  let imageAndURL = FakeBoard([
    FakeItem(
      types: [UTType.png.identifier, UTType.url.identifier],
      dataByType: [UTType.png.identifier: pngBytes],
      urlByType: [UTType.url.identifier: "https://example.invalid/cat.png"]
    ),
  ])
  let r1 = MomoPasteClassifier.classifyAndExtract(from: imageAndURL, offline: false, maxImages: 20)
  check(
    r1 == .images(payloads: [.raw(data: pngBytes, mime: "image/png", fileExtension: "png")], skippedForLimit: 0, failedCount: 0),
    "image + URL -> attaches 1 image"
  )

  // Browser mirroring exact URL into plainText alongside image + URL -> still image
  let imageAndMirroredURL = FakeBoard([
    FakeItem(
      types: [UTType.png.identifier, UTType.url.identifier, UTType.utf8PlainText.identifier],
      dataByType: [UTType.png.identifier: pngBytes],
      stringByType: [UTType.utf8PlainText.identifier: "https://example.invalid/cat.png"],
      urlByType: [UTType.url.identifier: "https://example.invalid/cat.png"]
    ),
  ])
  let r2 = MomoPasteClassifier.classifyAndExtract(from: imageAndMirroredURL, offline: false, maxImages: 20)
  check(
    r2 == .images(payloads: [.raw(data: pngBytes, mime: "image/png", fileExtension: "png")], skippedForLimit: 0, failedCount: 0),
    "image + mirrored URL in plainText -> attaches 1 image"
  )

  // Distinct caption text + URL + image -> real text wins!
  let captionURLImage = FakeBoard([
    FakeItem(
      types: [UTType.png.identifier, UTType.url.identifier, UTType.utf8PlainText.identifier],
      dataByType: [UTType.png.identifier: pngBytes],
      stringByType: [UTType.utf8PlainText.identifier: "참고 https://example.invalid/cat.png"],
      urlByType: [UTType.url.identifier: "https://example.invalid/cat.png"]
    ),
  ])
  check(
    MomoPasteClassifier.classifyAndExtract(from: captionURLImage, offline: false, maxImages: 20) == .passThroughText,
    "caption text containing URL + image -> text wins"
  )

  let imageAndHTML = FakeBoard([
    FakeItem(
      types: [UTType.jpeg.identifier, UTType.html.identifier],
      dataByType: [UTType.jpeg.identifier: jpegBytes],
      stringByType: [UTType.html.identifier: "<img src=\"https://example.invalid/a.jpg\">"]
    ),
  ])
  let r3 = MomoPasteClassifier.classifyAndExtract(from: imageAndHTML, offline: false, maxImages: 20)
  check(
    r3 == .images(payloads: [.raw(data: jpegBytes, mime: "image/jpeg", fileExtension: "jpg")], skippedForLimit: 0, failedCount: 0),
    "image + HTML -> attaches 1 image"
  )

  let imageAndObjectReplacement = FakeBoard([
    FakeItem(
      types: [UTType.png.identifier, UTType.utf8PlainText.identifier],
      dataByType: [UTType.png.identifier: pngBytes],
      stringByType: [UTType.utf8PlainText.identifier: " \u{FFFC}\n\t\u{FEFF} "]
    ),
  ])
  let r4 = MomoPasteClassifier.classifyAndExtract(from: imageAndObjectReplacement, offline: false, maxImages: 20)
  check(
    r4 == .images(payloads: [.raw(data: pngBytes, mime: "image/png", fileExtension: "png")], skippedForLimit: 0, failedCount: 0),
    "image + whitespace/U+FFFC/BOM only -> attaches 1 image"
  )
}

// ---- 5. Animated GIF / WebP priority & HEIC/TIFF fallback -------------------

do {
  let gifWithPngPreview = FakeBoard([
    FakeItem(
      types: [UTType.tiff.identifier, UTType.png.identifier, UTType.gif.identifier],
      dataByType: [
        UTType.tiff.identifier: tiffBytes,
        UTType.png.identifier: pngBytes,
        UTType.gif.identifier: gifBytes,
      ]
    ),
  ])
  let rGif = MomoPasteClassifier.classifyAndExtract(from: gifWithPngPreview, offline: false, maxImages: 20)
  check(
    rGif == .images(payloads: [.raw(data: gifBytes, mime: "image/gif", fileExtension: "gif")], skippedForLimit: 0, failedCount: 0),
    "GIF wins over PNG/TIFF preview on same item and preserves exact raw bytes"
  )

  let webpWithPng = FakeBoard([
    FakeItem(
      types: [UTType.png.identifier, UTType.webP.identifier],
      dataByType: [
        UTType.png.identifier: pngBytes,
        UTType.webP.identifier: webpBytes,
      ]
    ),
  ])
  let rWebp = MomoPasteClassifier.classifyAndExtract(from: webpWithPng, offline: false, maxImages: 20)
  check(
    rWebp == .images(payloads: [.raw(data: webpBytes, mime: "image/webp", fileExtension: "webp")], skippedForLimit: 0, failedCount: 0),
    "WebP wins over PNG fallback and preserves exact raw bytes"
  )

  let heicOnly = FakeBoard([
    FakeItem(
      types: [UTType.heic.identifier],
      dataByType: [UTType.heic.identifier: heicBytes]
    ),
  ])
  let rHeic = MomoPasteClassifier.classifyAndExtract(from: heicOnly, offline: false, maxImages: 20)
  check(
    rHeic == .images(payloads: [.needsTranscode(data: heicBytes, sourceUTI: UTType.heic.identifier)], skippedForLimit: 0, failedCount: 0),
    "HEIC-only item is marked for transcoding"
  )

  let uiImageOnlyFallback = FakeBoard([
    FakeItem(
      types: [UTType.png.identifier],
      fallback: (data: pngBytes, mime: "image/png", fileExtension: "png")
    ),
  ])
  let rFallback = MomoPasteClassifier.classifyAndExtract(from: uiImageOnlyFallback, offline: false, maxImages: 20)
  check(
    rFallback == .images(payloads: [.raw(data: pngBytes, mime: "image/png", fileExtension: "png")], skippedForLimit: 0, failedCount: 0),
    "UIImage-backed item without raw Data falls back to encoded bytes"
  )
}

// ---- 6. Multiple images + maxImages truncation (18 + 5 -> 2 written, 3 skipped)

do {
  let fiveImages = FakeBoard((0..<5).map { idx in
    FakeItem(
      types: [UTType.png.identifier],
      dataByType: [UTType.png.identifier: pngBytes + Data([UInt8(idx)])]
    )
  })
  let r2of5 = MomoPasteClassifier.classifyAndExtract(from: fiveImages, offline: false, maxImages: 2)
  if case let .images(payloads, skipped, failed) = r2of5 {
    check(payloads.count == 2, "only 2 payloads extracted when maxImages=2")
    check(skipped == 3, "3 images reported as skippedForLimit")
    check(failed == 0, "0 failed")
    check(fiveImages.readDataLog.count == 2, "items 2..4 bytes were never even read")
  } else {
    check(false, "expected .images for 5-image paste")
  }

  let zeroRoom = FakeBoard(fiveImages.items)
  let r0of5 = MomoPasteClassifier.classifyAndExtract(from: zeroRoom, offline: false, maxImages: 0)
  check(
    r0of5 == .images(payloads: [], skippedForLimit: 5, failedCount: 0),
    "maxImages=0 skips all 5 without reading bytes"
  )
  check(zeroRoom.readDataLog.isEmpty, "maxImages=0 performs 0 byte reads")
}

// ---- 7. Offline refusal (image only & image + URL & image + U+FFFC) ---------

do {
  let offlineBoard = FakeBoard([
    FakeItem(
      types: [UTType.png.identifier, UTType.url.identifier],
      dataByType: [UTType.png.identifier: pngBytes],
      urlByType: [UTType.url.identifier: "https://example.invalid/offline.png"]
    ),
  ])
  check(
    MomoPasteClassifier.classifyAndExtract(from: offlineBoard, offline: true, maxImages: 20) == .refusedOffline,
    "offline image + URL returns .refusedOffline"
  )
  check(offlineBoard.readDataLog.isEmpty, "offline refusal reads 0 image bytes")
}

// ---- 8. File writer: raw GIF preserved byte-for-byte, multi naming, cleanup -

do {
  let tmpDir = FileManager.default.temporaryDirectory
    .appendingPathComponent("momo-paste-sim-check-\(UUID().uuidString)")
  defer { try? FileManager.default.removeItem(at: tmpDir) }

  var comps = DateComponents()
  comps.year = 2026
  comps.month = 12
  comps.day = 7
  comps.hour = 14
  comps.minute = 5
  comps.second = 9
  let fixedDate = Calendar.current.date(from: comps)!

  // Single GIF preserves exact bytes and single-file name format
  let singleWrite = MomoPasteFileWriter.writePayloads(
    [.raw(data: gifBytes, mime: "image/gif", fileExtension: "gif")],
    to: tmpDir,
    now: fixedDate,
    transcode: { _, _ in nil }
  )
  check(singleWrite.failedCount == 0, "single GIF write succeeded")
  check(singleWrite.files.count == 1, "single GIF produced 1 file")
  if let file = singleWrite.files.first {
    check(file.name == "image-20261207-140509.gif", "single file display name matches convention")
    check(file.mime == "image/gif", "GIF mime preserved")
    check(file.sizeBytes == gifBytes.count, "GIF byte count matches")
    let fileURL = URL(string: file.uri)!
    check(fileURL.lastPathComponent.hasPrefix(MomoPasteFileWriter.tempFilePrefix), "disk file uses oort-pasted- prefix")
    let diskBytes = try? Data(contentsOf: fileURL)
    check(diskBytes == gifBytes, "GIF bytes written verbatim")
  }

  // Multiple files (raw + transcode + broken transcode)
  let multiWrite = MomoPasteFileWriter.writePayloads(
    [
      .raw(data: pngBytes, mime: "image/png", fileExtension: "png"),
      .needsTranscode(data: heicBytes, sourceUTI: UTType.heic.identifier),
      .needsTranscode(data: Data([0x00]), sourceUTI: UTType.tiff.identifier),
    ],
    to: tmpDir,
    now: fixedDate,
    transcode: { data, uti in
      if uti == UTType.heic.identifier && data == heicBytes {
        return (jpegBytes, "image/jpeg", "jpg")
      }
      return nil
    }
  )
  check(multiWrite.files.count == 2, "2 valid files written from 3 payloads")
  check(multiWrite.failedCount == 1, "1 failed transcode counted")
  check(multiWrite.files[0].name == "image-20261207-140509-1.png", "multi name #1 indexed")
  check(multiWrite.files[1].name == "image-20261207-140509-2.jpg", "multi name #2 indexed and transcoded to jpg")

  // Cleanup removes all written temp files
  MomoPasteFileWriter.removeTemporaryFiles(singleWrite.files + multiWrite.files)
  for file in singleWrite.files + multiWrite.files {
    let url = URL(string: file.uri)!
    check(!FileManager.default.fileExists(atPath: url.path), "temp file cleaned up: \(url.lastPathComponent)")
  }
}

// ---- 9. ObjC swizzle ABI & instance-scoping verification --------------------
// Proves the exact `imp_implementationWithBlock` + `class_replaceMethod` +
// `@convention(c)` + `ObjCBool` + associated-object pattern used in
// `MomoPasteInputView.swift` works cleanly on this Swift/ObjC runtime and leaves
// unwrapped instances 100% untouched.

private class DummyTextView: NSObject {
  var originalCanPerformCalls = 0
  var originalPasteCalls = 0
  var allowBasePaste = false

  @objc(canPerformAction:withSender:)
  dynamic func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
    originalCanPerformCalls += 1
    if action == #selector(DummyTextView.paste(_:)) {
      return allowBasePaste
    }
    return false
  }

  @objc(paste:)
  dynamic func paste(_ sender: Any?) {
    originalPasteCalls += 1
  }
}

do {
  var assocKey: UInt8 = 0
  var origCanPerform: IMP?
  var origPaste: IMP?
  var interceptedCanPerformCount = 0
  var interceptedPasteCount = 0

  typealias CanPerformFn = @convention(c) (AnyObject, Selector, Selector, AnyObject?) -> ObjCBool
  typealias PasteFn = @convention(c) (AnyObject, Selector, AnyObject?) -> Void

  let targetClass: AnyClass = DummyTextView.self
  let canSel = #selector(DummyTextView.canPerformAction(_:withSender:))
  let pasteSel = #selector(DummyTextView.paste(_:))

  let canMethod = class_getInstanceMethod(targetClass, canSel)!
  let canExisting = method_getImplementation(canMethod)
  let canBlock: @convention(block) (AnyObject, Selector, AnyObject?) -> ObjCBool = { target, action, sender in
    let fn = unsafeBitCast(origCanPerform!, to: CanPerformFn.self)
    let base = fn(target, canSel, action, sender)
    if base.boolValue { return base }
    guard action == pasteSel,
          objc_getAssociatedObject(target, &assocKey) != nil
    else { return base }
    interceptedCanPerformCount += 1
    return ObjCBool(true)
  }
  origCanPerform = class_replaceMethod(targetClass, canSel, imp_implementationWithBlock(canBlock), method_getTypeEncoding(canMethod)) ?? canExisting

  let pasteMethod = class_getInstanceMethod(targetClass, pasteSel)!
  let pasteExisting = method_getImplementation(pasteMethod)
  let pasteBlock: @convention(block) (AnyObject, AnyObject?) -> Void = { target, sender in
    guard objc_getAssociatedObject(target, &assocKey) != nil else {
      let fn = unsafeBitCast(origPaste!, to: PasteFn.self)
      fn(target, pasteSel, sender)
      return
    }
    interceptedPasteCount += 1
  }
  origPaste = class_replaceMethod(targetClass, pasteSel, imp_implementationWithBlock(pasteBlock), method_getTypeEncoding(pasteMethod)) ?? pasteExisting

  let wrapped = DummyTextView()
  let unwrapped = DummyTextView()
  objc_setAssociatedObject(wrapped, &assocKey, NSObject(), .OBJC_ASSOCIATION_RETAIN_NONATOMIC)

  // Unwrapped text view (e.g., MessageEditorSheet): 0 interception, original runs
  check(!unwrapped.canPerformAction(pasteSel, withSender: nil), "unwrapped text view keeps base false")
  check(interceptedCanPerformCount == 0, "unwrapped text view never hits image query")
  unwrapped.paste(nil)
  check(unwrapped.originalPasteCalls == 1 && interceptedPasteCount == 0, "unwrapped paste delegates straight to original")

  // Wrapped text view: image-only clipboard enables Paste & intercepts paste:
  check(wrapped.canPerformAction(pasteSel, withSender: nil), "wrapped text view enables Paste when image available")
  check(interceptedCanPerformCount == 1, "wrapped text view queries once for paste:")
  check(!wrapped.canPerformAction(NSSelectorFromString("copy:"), withSender: nil), "non-paste selector never queries clipboard")
  check(interceptedCanPerformCount == 1, "non-paste selector kept query count at 1")
  wrapped.paste(nil)
  check(interceptedPasteCount == 1 && wrapped.originalPasteCalls == 0, "wrapped paste intercepted")

  // Wrapped text view when base already allows (text clipboard): skips image query!
  wrapped.allowBasePaste = true
  check(wrapped.canPerformAction(pasteSel, withSender: nil), "text clipboard returns true from base")
  check(interceptedCanPerformCount == 1, "base=true skips image query")
}

if failures.isEmpty {
  print("PASS momo-paste-native sim-check (\(passed) checks)")
  exit(0)
} else {
  for failure in failures {
    fputs("\(failure)\n", stderr)
  }
  fputs("FAIL momo-paste-native sim-check (\(failures.count) failed, \(passed) passed)\n", stderr)
  exit(1)
}

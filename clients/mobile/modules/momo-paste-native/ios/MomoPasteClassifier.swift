import Foundation
import UniformTypeIdentifiers

// =============================================================================
// MomoPasteClassifier — pure pasteboard classification, image extraction, and
// temporary cache file writer (#6589, mockup 9 V1).
//
// Deliberately free of UIKit and ExpoModulesCore so `sim-check/` compiles and
// executes these exact bytes on macOS with `swiftc -O -warnings-as-errors`.
//
// Classification parity with web/desktop (#6153 `useComposerDropZone.ts`):
//   1. Real human-readable plain text wins -> delegate to stock UITextView paste.
//      Whitespace-only and U+FFFC (Object Replacement Character) are NOT text.
//      HTML (`public.html`), RTF (`public.rtf`), and URL (`public.url`) metadata
//      alone are NOT plain text. When an item carries an image + `public.url` and
//      a browser mirrors that exact same URL string into `public.utf8-plain-text`,
//      that mirrored URL is treated as URL metadata rather than prose.
//   2. Otherwise, if at least one raster image item is present:
//      - When offline: refuse without reading image bytes or pasting URLs.
//      - When online: preserve original bytes for GIF / WebP / PNG / JPEG in
//        that priority order (so animated GIF/WebP never lose frames), and mark
//        HEIC / HEIF / TIFF / BMP for raster transcoding off the main thread.
//      - Stop reading after `maxImages` items and report the remaining count so
//        the composer shows the overflow notice without writing wasted temp files.
// =============================================================================

public protocol MomoPasteboardReadable {
  var numberOfItems: Int { get }
  func types(forItemIndex index: Int) -> [String]
  func data(forType typeIdentifier: String, itemIndex index: Int) -> Data?
  func stringValue(forType typeIdentifier: String, itemIndex index: Int) -> String?
  func urlString(forType typeIdentifier: String, itemIndex index: Int) -> String?
  func fallbackEncodedImage(
    forItemIndex index: Int,
    candidateTypes: [String]
  ) -> (data: Data, mime: String, fileExtension: String)?
}

public enum MomoPasteImagePayload: Sendable, Equatable {
  /// Bytes already in a server/client-supported format (GIF, WebP, PNG, JPEG).
  /// Written verbatim to preserve animated frames and avoid needless re-encoding.
  case raw(data: Data, mime: String, fileExtension: String)
  /// Raster image bytes in another format (HEIC, HEIF, TIFF, BMP, etc.) to be
  /// transcoded to JPEG (opaque) or PNG (alpha) off the main thread.
  case needsTranscode(data: Data, sourceUTI: String)
}

public enum MomoPasteClassification: Sendable, Equatable {
  /// Let RCTUITextView run its original `paste:` unmodified.
  case passThroughText
  /// Suppress `paste:` and report offline refusal with 0 temp files written.
  case refusedOffline
  /// Suppress `paste:` and hand extracted images + counts to JS.
  case images(
    payloads: [MomoPasteImagePayload],
    skippedForLimit: Int,
    failedCount: Int
  )
}

public struct MomoPasteTempFile: Sendable, Equatable {
  public let uri: String
  public let name: String
  public let mime: String
  public let sizeBytes: Int

  public init(uri: String, name: String, mime: String, sizeBytes: Int) {
    self.uri = uri
    self.name = name
    self.mime = mime
    self.sizeBytes = sizeBytes
  }
}

public enum MomoPasteClassifier {
  private struct DirectImageSpec {
    let type: UTType
    let mime: String
    let fileExtension: String
  }

  /// Priority order within a single pasteboard item:
  /// GIF and WebP come FIRST so animated images keep their raw bytes even when
  /// the source app also attaches a static PNG/TIFF preview to the same item.
  private static let directSpecs: [DirectImageSpec] = [
    DirectImageSpec(type: .gif, mime: "image/gif", fileExtension: "gif"),
    DirectImageSpec(type: .webP, mime: "image/webp", fileExtension: "webp"),
    DirectImageSpec(type: .png, mime: "image/png", fileExtension: "png"),
    DirectImageSpec(type: .jpeg, mime: "image/jpeg", fileExtension: "jpg"),
  ]

  private static let knownPlainTextUTIs: Set<String> = [
    UTType.plainText.identifier,
    UTType.utf8PlainText.identifier,
    UTType.utf16PlainText.identifier,
    UTType.utf16ExternalPlainText.identifier,
    "com.apple.traditional-mac-plain-text",
  ]

  private static let knownNonPlainTextUTIs: Set<String> = [
    UTType.html.identifier,
    UTType.rtf.identifier,
    UTType.url.identifier,
    UTType.fileURL.identifier,
  ]

  private static let knownURLUTIs: Set<String> = [
    UTType.url.identifier,
    UTType.fileURL.identifier,
  ]

  private static let knownRasterImageUTIs: Set<String> = [
    UTType.image.identifier,
    UTType.gif.identifier,
    UTType.webP.identifier,
    UTType.png.identifier,
    UTType.jpeg.identifier,
    UTType.heic.identifier,
    UTType.heif.identifier,
    UTType.tiff.identifier,
    UTType.bmp.identifier,
    UTType.ico.identifier,
    UTType.icns.identifier,
    "public.avif",
    "public.avci",
    "public.camera-raw-image",
    "com.apple.uikit.image",
  ]

  /// True when `typeIdentifier` represents plain text (NOT HTML, RTF, or URL).
  public static func isPlainTextUTI(_ typeIdentifier: String) -> Bool {
    if knownPlainTextUTIs.contains(typeIdentifier) { return true }
    if knownNonPlainTextUTIs.contains(typeIdentifier) { return false }
    guard let utType = UTType(typeIdentifier) else { return false }
    if utType.conforms(to: .html) || utType.conforms(to: .rtf) || utType.conforms(to: .url) {
      return false
    }
    return utType.conforms(to: .plainText)
  }

  /// True when `typeIdentifier` represents a URL (`public.url`, `public.file-url`).
  public static func isURLUTI(_ typeIdentifier: String) -> Bool {
    if knownURLUTIs.contains(typeIdentifier) { return true }
    guard let utType = UTType(typeIdentifier) else { return false }
    return utType.conforms(to: .url)
  }

  /// True when `typeIdentifier` represents a raster image (excludes SVG).
  public static func isRasterImageUTI(_ typeIdentifier: String) -> Bool {
    if typeIdentifier == UTType.svg.identifier {
      return false
    }
    if knownRasterImageUTIs.contains(typeIdentifier) {
      return true
    }
    guard let utType = UTType(typeIdentifier) else { return false }
    if utType.conforms(to: .svg) {
      return false
    }
    return utType.conforms(to: .image)
  }

  /// Strips Unicode whitespace, BOM (U+FEFF), and Object Replacement Character
  /// (U+FFFC) — matches web `useComposerDropZone.ts`'s `/[\uFFFC\s]/gu`.
  public static func stripIgnorableText(_ text: String) -> String {
    var scalars = String.UnicodeScalarView()
    scalars.reserveCapacity(text.unicodeScalars.count)
    for scalar in text.unicodeScalars {
      if scalar.properties.isWhitespace || scalar.value == 0xFFFC || scalar.value == 0xFEFF {
        continue
      }
      scalars.append(scalar)
    }
    return String(scalars)
  }

  public static func isMeaningfulPlainText(_ text: String) -> Bool {
    return !stripIgnorableText(text).isEmpty
  }

  /// Synchronously classifies and extracts pasteboard contents.
  /// Must be called synchronously inside `UIResponder.paste(_:)` on iOS so every
  /// pasteboard read executes under UIKit's user-initiated paste grant.
  public static func classifyAndExtract(
    from board: MomoPasteboardReadable,
    offline: Bool,
    maxImages: Int
  ) -> MomoPasteClassification {
    let count = board.numberOfItems
    guard count > 0 else {
      return .passThroughText
    }

    var allTypes: [[String]] = []
    allTypes.reserveCapacity(count)
    for index in 0..<count {
      allTypes.append(board.types(forItemIndex: index))
    }

    // 1. Plain text priority (web #6153 parity).
    if hasMeaningfulPlainText(in: board, allTypes: allTypes) {
      return .passThroughText
    }

    // 2. Locate items carrying at least one raster image UTI.
    var imageIndices: [(index: Int, rasterTypes: [String])] = []
    for (index, itemTypes) in allTypes.enumerated() {
      let raster = itemTypes.filter { isRasterImageUTI($0) }
      if !raster.isEmpty {
        imageIndices.append((index: index, rasterTypes: raster))
      }
    }

    guard !imageIndices.isEmpty else {
      return .passThroughText
    }

    // 3. Offline refusal — suppress stock paste (no URL/HTML leak) and skip byte I/O.
    if offline {
      return .refusedOffline
    }

    // 4. Extract up to `limit` images; count overflow without reading extra bytes.
    let limit = max(0, maxImages)
    var payloads: [MomoPasteImagePayload] = []
    var skippedForLimit = 0
    var failedCount = 0

    for entry in imageIndices {
      if payloads.count >= limit {
        skippedForLimit += 1
        continue
      }
      if let extracted = extractImage(
        from: board,
        itemIndex: entry.index,
        rasterTypes: entry.rasterTypes
      ) {
        payloads.append(extracted)
      } else {
        failedCount += 1
      }
    }

    return .images(
      payloads: payloads,
      skippedForLimit: skippedForLimit,
      failedCount: failedCount
    )
  }

  private static func hasMeaningfulPlainText(
    in board: MomoPasteboardReadable,
    allTypes: [[String]]
  ) -> Bool {
    for (index, itemTypes) in allTypes.enumerated() {
      let plainUTIs = itemTypes.filter { isPlainTextUTI($0) }
      guard !plainUTIs.isEmpty else { continue }

      let hasImageOnSameItem = itemTypes.contains { isRasterImageUTI($0) }
      let mirroredURLs: Set<String>
      if hasImageOnSameItem {
        let urlUTIs = itemTypes.filter { isURLUTI($0) }
        var urls = Set<String>()
        for uti in urlUTIs {
          if let rawURL = board.urlString(forType: uti, itemIndex: index) {
            let stripped = stripIgnorableText(rawURL)
            if !stripped.isEmpty {
              urls.insert(stripped)
            }
          }
        }
        mirroredURLs = urls
      } else {
        mirroredURLs = []
      }

      for uti in plainUTIs {
        guard let text = readPlainText(from: board, typeIdentifier: uti, itemIndex: index) else {
          continue
        }
        let stripped = stripIgnorableText(text)
        guard !stripped.isEmpty else { continue }
        // If an app copied an image + URL and mirrored the exact same URL into
        // plain text on the same item, treat it as URL metadata rather than prose.
        if hasImageOnSameItem && mirroredURLs.contains(stripped) {
          continue
        }
        return true
      }
    }
    return false
  }

  private static func readPlainText(
    from board: MomoPasteboardReadable,
    typeIdentifier: String,
    itemIndex: Int
  ) -> String? {
    if let direct = board.stringValue(forType: typeIdentifier, itemIndex: itemIndex) {
      return direct
    }
    guard let data = board.data(forType: typeIdentifier, itemIndex: itemIndex), !data.isEmpty else {
      return nil
    }
    if let utType = UTType(typeIdentifier),
       utType.conforms(to: .utf16PlainText) || utType.conforms(to: .utf16ExternalPlainText),
       let utf16 = String(data: data, encoding: .utf16) {
      return utf16
    }
    return String(data: data, encoding: .utf8) ?? String(data: data, encoding: .utf16)
  }

  private static func extractImage(
    from board: MomoPasteboardReadable,
    itemIndex: Int,
    rasterTypes: [String]
  ) -> MomoPasteImagePayload? {
    // Pass 1: Direct raw bytes in priority order (GIF -> WebP -> PNG -> JPEG).
    for spec in directSpecs {
      if let matchingUTI = findMatchingUTI(for: spec.type, in: rasterTypes),
         let data = board.data(forType: matchingUTI, itemIndex: itemIndex),
         !data.isEmpty {
        // A photo copied as a `UIImage` carries PNG and JPEG of the same picture. The PNG is worth its
        // size (about ten times the JPEG) only when it can hold transparency.
        if spec.type == .png, !pngMayHoldTransparency(data),
           let jpegUTI = findMatchingUTI(for: .jpeg, in: rasterTypes),
           let jpeg = board.data(forType: jpegUTI, itemIndex: itemIndex),
           !jpeg.isEmpty {
          return .raw(data: jpeg, mime: "image/jpeg", fileExtension: "jpg")
        }
        return .raw(data: data, mime: spec.mime, fileExtension: spec.fileExtension)
      }
    }

    // Pass 2: Other raster image UTIs with raw bytes (HEIC, HEIF, TIFF, BMP, etc.).
    for uti in rasterTypes {
      if let data = board.data(forType: uti, itemIndex: itemIndex), !data.isEmpty {
        return .needsTranscode(data: data, sourceUTI: uti)
      }
    }

    // Pass 3: Fallback when pasteboard exposes an in-memory UIImage without raw Data.
    if let fallback = board.fallbackEncodedImage(
      forItemIndex: itemIndex,
      candidateTypes: rasterTypes
    ), !fallback.data.isEmpty {
      return .raw(
        data: fallback.data,
        mime: fallback.mime,
        fileExtension: fallback.fileExtension
      )
    }

    return nil
  }

  /// `false` only when the PNG header proves the picture opaque: no alpha channel and no `tRNS` chunk before the pixels.
  static func pngMayHoldTransparency(_ data: Data) -> Bool {
    let bytes = [UInt8](data.prefix(256 * 1024))
    let signature: [UInt8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
    guard bytes.count >= 33, Array(bytes[0..<8]) == signature,
          Array(bytes[12..<16]) == Array("IHDR".utf8)
    else {
      return true
    }
    let colorType = bytes[25]
    guard colorType == 0 || colorType == 2 || colorType == 3 else { return true }
    var at = 33
    while at + 8 <= bytes.count {
      let kind = Array(bytes[(at + 4)..<(at + 8)])
      if kind == Array("IDAT".utf8) { return false }
      if kind == Array("tRNS".utf8) { return true }
      let length = bytes[at..<(at + 4)].reduce(0) { $0 << 8 | Int($1) }
      at += 12 + length
    }
    return true
  }

  private static func findMatchingUTI(for target: UTType, in types: [String]) -> String? {
    if let exact = types.first(where: { $0 == target.identifier }) {
      return exact
    }
    return types.first { uti in
      guard let candidate = UTType(uti) else { return false }
      return candidate.conforms(to: target)
    }
  }
}

public enum MomoPasteFileWriter {
  /// Prefix shared with JS `clipboardImage.ts` so temporary cache files follow one convention.
  public static let tempFilePrefix = "oort-pasted-"

  /// Timestamp string matching `clipboardImage.ts` (`YYYYMMDD-HHmmss`).
  public static func timestampString(for date: Date, calendar: Calendar = .current) -> String {
    let c = calendar.dateComponents([.year, .month, .day, .hour, .minute, .second], from: date)
    let y = c.year ?? 1970
    let mo = c.month ?? 1
    let d = c.day ?? 1
    let h = c.hour ?? 0
    let mi = c.minute ?? 0
    let s = c.second ?? 0
    return String(format: "%04d%02d%02d-%02d%02d%02d", y, mo, d, h, mi, s)
  }

  /// Writes extracted payloads to `directory` as temporary cache files.
  /// Safe to call on a background queue: touches only in-memory `Data` and `FileManager`.
  public static func writePayloads(
    _ payloads: [MomoPasteImagePayload],
    to directory: URL,
    now: Date = Date(),
    transcode: (Data, String) -> (data: Data, mime: String, fileExtension: String)?
  ) -> (files: [MomoPasteTempFile], failedCount: Int) {
    guard !payloads.isEmpty else { return ([], 0) }

    do {
      try FileManager.default.createDirectory(
        at: directory,
        withIntermediateDirectories: true
      )
    } catch {
      return ([], payloads.count)
    }

    let stamp = timestampString(for: now)
    let multiple = payloads.count > 1
    var written: [MomoPasteTempFile] = []
    var failed = 0

    for (idx, payload) in payloads.enumerated() {
      let resolved: (data: Data, mime: String, fileExtension: String)?
      switch payload {
      case let .raw(data, mime, ext):
        resolved = data.isEmpty ? nil : (data, mime, ext)
      case let .needsTranscode(data, sourceUTI):
        resolved = transcode(data, sourceUTI)
      }

      guard let item = resolved, !item.data.isEmpty else {
        failed += 1
        continue
      }

      let displayName = multiple
        ? "image-\(stamp)-\(idx + 1).\(item.fileExtension)"
        : "image-\(stamp).\(item.fileExtension)"
      let diskName = "\(tempFilePrefix)\(UUID().uuidString.lowercased())-\(displayName)"
      let fileURL = directory.appendingPathComponent(diskName)

      do {
        try item.data.write(to: fileURL, options: [.atomic])
        written.append(
          MomoPasteTempFile(
            uri: fileURL.absoluteString,
            name: displayName,
            mime: item.mime,
            sizeBytes: item.data.count
          )
        )
      } catch {
        try? FileManager.default.removeItem(at: fileURL)
        failed += 1
      }
    }

    return (written, failed)
  }

  /// Removes temporary files produced by `writePayloads` (e.g. if the host view unmounted mid-write).
  public static func removeTemporaryFiles(_ files: [MomoPasteTempFile]) {
    for file in files {
      guard let url = URL(string: file.uri), url.isFileURL else { continue }
      try? FileManager.default.removeItem(at: url)
    }
  }
}

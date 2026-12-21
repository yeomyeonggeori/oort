import Foundation

// =============================================================================
// UIKit-free logic for MomoFilePreview (#6675).
//
// Kept separate from MomoFilePreviewNativeModule.swift so sim-check can compile
// and run every URL guard and single-flight presentation invariant directly.
// =============================================================================

/// Result of resolving a JS file URI string into a local file URL.
public enum MomoLocalFileURLResult: Equatable {
  case valid(URL)
  case invalidScheme
  case missingFile
}

/// Validates that `uri` is a local `file://` URL pointing to an existing regular
/// file (never `http`, `https`, `javascript`, or a non-existent path).
public func resolveLocalFileURL(
  _ uri: String,
  fileExists: (String) -> Bool = { path in
    var isDirectory: ObjCBool = false
    let exists = FileManager.default.fileExists(atPath: path, isDirectory: &isDirectory)
    return exists && !isDirectory.boolValue
  }
) -> MomoLocalFileURLResult {
  let trimmed = uri.trimmingCharacters(in: .whitespacesAndNewlines)
  guard !trimmed.isEmpty, let url = URL(string: trimmed), url.isFileURL else {
    return .invalidScheme
  }
  let standardized = url.standardizedFileURL
  let path = standardized.path
  guard !path.isEmpty, fileExists(path) else {
    return .missingFile
  }
  return .valid(standardized)
}

/// Normalizes a preview display title so empty/whitespace strings fall back to
/// the local file's last path component.
public func normalizedPreviewTitle(_ title: String?, fallbackURL: URL) -> String {
  let trimmed = (title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
  return trimmed.isEmpty ? fallbackURL.lastPathComponent : trimmed
}

/// Single-flight gate guaranteeing at most one native file presentation at a
/// time and ensuring each presentation completes exactly once (even if both
/// QLPreviewControllerDelegate and UIAdaptivePresentationControllerDelegate
/// fire on dismissal).
public final class MomoFilePreviewGate {
  private var activeToken: UInt64?
  private var nextToken: UInt64 = 1

  public init() {}

  public var isBusy: Bool {
    activeToken != nil
  }

  /// Acquires the gate if idle; returns `nil` when another presentation is active.
  public func acquire() -> UInt64? {
    guard activeToken == nil else {
      return nil
    }
    let token = nextToken
    nextToken &+= 1
    if nextToken == 0 { nextToken = 1 }
    activeToken = token
    return token
  }

  /// Releases the gate for `token`. Returns `true` only on the first release for
  /// that token so callers never resolve or reject a Promise twice.
  @discardableResult
  public func release(_ token: UInt64) -> Bool {
    guard activeToken == token else {
      return false
    }
    activeToken = nil
    return true
  }
}

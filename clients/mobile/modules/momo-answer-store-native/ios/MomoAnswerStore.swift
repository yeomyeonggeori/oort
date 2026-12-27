import Foundation

// =============================================================================
// What this app keeps of a server's answers between launches (#4253).
//
// One rule: an answer is kept only when the server said for how long. That is the 200 of a GET whose Cache-Control
// names a lifetime and does not say no-store: a picture whose address carries its version. Every other answer, and
// every request that sends something, is used once and not written down. The rule does not depend on which server it
// is or how old it is.
//
// Every session made from the default configuration uses `URLCache.shared`, so `install` has to run before the first
// request.
// =============================================================================

public final class MomoAnswerStore: URLCache, @unchecked Sendable {
  public private(set) static var installed: MomoAnswerStore?

  /// Set from the moment someone left until something is kept again. A launch that finds it starts with nothing.
  static let emptyKey = "momo.answers.empty"
  /// The system removes in its own time: answers within 4 seconds, cookies within 10 (measured on iOS 27.2). Until this
  /// much has passed the store is closed, for reading too.
  static let removalTakes: TimeInterval = 20
  private static var asked = 0

  private let defaults: UserDefaults
  /// False when the files could not be removed after someone left. Then nothing is kept nor handed out until the app ends,
  /// and the next launch asks again.
  private let isEmptied: Bool
  private let lock = NSLock()
  /// Goes up each time someone leaves. An answer asked for before that is not kept when it arrives after.
  private var stay = 0
  private var leftAt: TimeInterval?

  /// First thing in `application(_:didFinishLaunchingWithOptions:)`.
  public static func install() {
    guard installed == nil,
      let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
    else { return }
    let store = MomoAnswerStore(folder: caches.appendingPathComponent("oort-answers", isDirectory: true), defaults: .standard)
    installed = store
    URLCache.shared = store
    MomoFormerAnswers.remove()
  }

  init(folder: URL, defaults: UserDefaults) {
    self.defaults = defaults
    if defaults.bool(forKey: Self.emptyKey) {
      // The app may have ended before the removal did. Nothing is open yet, so the files themselves go.
      try? FileManager.default.removeItem(at: folder)
      Self.removeCookies()
      isEmptied = !FileManager.default.fileExists(atPath: folder.path)
    } else {
      isEmptied = true
    }
    // The Objective-C initializer. The Swift one (`directory:`) is a symbol that an iOS older than the SDK may not have, and
    // then the app would not start.
    super.init(__memoryCapacity: 4 << 20, diskCapacity: 64 << 20, directoryURL: folder)
    if !isEmptied { removeAllCachedResponses() }
  }

  // ---- the rule -----------------------------------------------------------------

  static func keeps(_ response: URLResponse, to request: URLRequest) -> Bool {
    guard request.httpMethod == "GET", let answer = response as? HTTPURLResponse, answer.statusCode == 200,
      let control = answer.value(forHTTPHeaderField: "Cache-Control")
    else { return false }
    let said = control.lowercased().split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
    return !said.contains("no-store")
      && said.contains { $0.hasPrefix("max-age=") && (Int($0.dropFirst("max-age=".count)) ?? 0) > 0 }
  }

  override public func storeCachedResponse(_ answer: CachedURLResponse, for task: URLSessionDataTask) {
    // The current request: after a redirect it is no longer the one the task began with.
    guard let request = task.currentRequest, let url = request.url, Self.keeps(answer.response, to: request) else { return }
    let asked = objc_getAssociatedObject(task, &Self.asked) as? Int
    guard isOpen, asked == lock.withLock({ stay }) else { return }
    // Kept under the address alone. What went along with the request is not part of the answer.
    super.storeCachedResponse(answer, for: URLRequest(url: url))
    if defaults.bool(forKey: Self.emptyKey) { defaults.removeObject(forKey: Self.emptyKey) }
  }

  /// An answer that comes without its task is a redirect on its way to another address. Not an answer to keep.
  override public func storeCachedResponse(_ answer: CachedURLResponse, for request: URLRequest) {}

  // ---- leaving --------------------------------------------------------------------

  /// The person left this server: nothing it said stays on this phone, nor the cookies that came with it.
  public func forget() {
    lock.withLock {
      stay += 1
      leftAt = ProcessInfo.processInfo.systemUptime
    }
    defaults.set(true, forKey: Self.emptyKey)
    removeAllCachedResponses()
    Self.removeCookies()
  }

  /// One by one: that way the system brings its file up to date too, within the time above (measured on iOS 27.2).
  private static func removeCookies() {
    HTTPCookieStorage.shared.cookies?.forEach(HTTPCookieStorage.shared.deleteCookie)
  }

  private var isOpen: Bool {
    isEmptied && lock.withLock { leftAt.map { ProcessInfo.processInfo.systemUptime - $0 > Self.removalTakes } ?? true }
  }

  /// A task looks here before it goes to the server: that is when it was asked for.
  override public func getCachedResponse(
    for task: URLSessionDataTask, completionHandler: @escaping (CachedURLResponse?) -> Void
  ) {
    // Once: a redirect looks again, and that is still the same question.
    if objc_getAssociatedObject(task, &Self.asked) == nil {
      objc_setAssociatedObject(task, &Self.asked, lock.withLock { stay }, .OBJC_ASSOCIATION_RETAIN)
    }
    super.getCachedResponse(for: task, completionHandler: completionHandler)
  }

  override public func cachedResponse(for request: URLRequest) -> CachedURLResponse? {
    isOpen ? super.cachedResponse(for: request) : nil
  }
}

/// What passes through the temporary folder on its way somewhere else: a picked photo or file, the start of a download. It
/// belongs to no one at a launch, nor once the person has left (#4253).
public enum MomoPassingFiles {
  /// The caller names the folder: sim-check compiles this file too, and there the temporary folder is the Mac's own.
  public static func remove(in folder: URL) {
    let files = FileManager.default
    for item in (try? files.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? [] {
      try? files.removeItem(at: item)
    }
  }
}

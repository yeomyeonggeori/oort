import Foundation

// =============================================================================
// Nothing uses the system's own answer store any more (MomoAnswerStore, #4253), so its files go: the files themselves,
// in the caches folder of the process. Each launch asks again, so what could not be removed now goes the next time, and
// when nothing is there this does nothing.
//
// The notification extension compiles this file too: its caches folder is its own and the app cannot reach it. That is
// why this is a file of its own, clear of the APIs that need a declared reason (projectShape.test.ts).
// =============================================================================

public enum MomoFormerAnswers {
  public static func remove() {
    guard let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first,
      let bundle = Bundle.main.bundleIdentifier
    else { return }
    remove(in: caches.appendingPathComponent(bundle, isDirectory: true))
  }

  static func remove(in folder: URL) {
    for name in ["Cache.db", "Cache.db-wal", "Cache.db-shm", "fsCachedData"] {
      try? FileManager.default.removeItem(at: folder.appendingPathComponent(name))
    }
  }
}

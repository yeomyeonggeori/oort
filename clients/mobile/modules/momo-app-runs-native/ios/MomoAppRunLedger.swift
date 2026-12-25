import Foundation

// =============================================================================
// The phone's ledger of uses and unexpected ends (#8174, ADR-0238 D2).
//
// ONE file holds all of it: the mark of the run in progress, the finished runs by
// day, and the batches being sent. Every change replaces the file once, so a
// process that dies between two steps can neither count a run twice nor lose one.
//
// The rules of the day lines are the core's (packages/momo-core/src/features/
// appRuns/model.ts). They are repeated here because a run has to be counted before
// any JS exists; sim-check runs both sides through the same table of cases.
//
// "Which server" is a short key the app made up. No address, name, id or time of
// day is ever written here.
// =============================================================================

/** 「쓰는 중」: the run in progress. Its version, build, day and server, and nothing else. */
struct MomoAppRunMark: Codable, Equatable {
  var day: String
  var appVersion: String
  var build: String
  /** nil before anyone has signed in. */
  var slot: String?
}

struct MomoAppRunLine: Codable, Equatable {
  var day: String
  var appVersion: String
  var build: String
  var slot: String?
  var sessions: Int
  var endedUnknown: Int
}

struct MomoAppRunPending: Codable, Equatable {
  var slot: String
  var batch: String
  var lines: [MomoAppRunLine]
  /** Epoch milliseconds the server asked us to wait for. */
  var notBefore: Double?
}

struct MomoAppRunBook: Codable, Equatable {
  /** The server that is open now. */
  var slot: String?
  var open: MomoAppRunMark?
  var lines: [MomoAppRunLine] = []
  var pending: [MomoAppRunPending] = []
}

enum MomoAppRunRules {
  /** A shorter stay is not a use, unless the app died in it. */
  static let shortestRun: TimeInterval = 2
  static let keepDays = 14
  private static let day: TimeInterval = 86_400

  static func utcDay(_ date: Date) -> String { formatter.string(from: date) }

  /** The day a finished run belongs to, or nil when the clock went back or jumped more than a day ahead meanwhile. */
  static func runDay(startedAt: Date, endedAt: Date, ranFor: TimeInterval) -> String? {
    let byClock = endedAt.timeIntervalSince(startedAt)
    return byClock < 0 || byClock - ranFor > day ? nil : utcDay(startedAt)
  }

  /** Does a mark found at launch count? A mark from a later day than today means the clock went back. */
  static func leftoverCounts(day: String, today: String) -> Bool {
    daysOld(day, today).map { (0...keepDays).contains($0) } ?? false
  }

  /**
   * The server refuses a day more than 14 days back. A line of a day still to come stays as long: it is the clock that is
   * wrong, then or now, and the core leaves such a line out of every batch until its day is here. In a batch that is
   * already made it cannot stay: the server would refuse the lines beside it too.
   */
  static func isKept(day: String, today: String, inBatch: Bool) -> Bool {
    daysOld(day, today).map { ((inBatch ? -1 : -keepDays)...keepDays).contains($0) } ?? false
  }

  /** The server takes digits and dots only, and one line it refuses costs the whole batch. */
  static func isCountable(_ version: String) -> Bool {
    version.range(of: "^[0-9.]{1,32}$", options: .regularExpression) != nil
  }

  static func add(_ line: MomoAppRunLine, to lines: inout [MomoAppRunLine]) {
    if let at = lines.firstIndex(where: { isSame($0, line) }) {
      lines[at].sessions += line.sessions
      lines[at].endedUnknown += line.endedUnknown
    } else {
      lines.append(line)
    }
  }

  static func isSame(_ a: MomoAppRunLine, _ b: MomoAppRunLine) -> Bool {
    a.day == b.day && a.appVersion == b.appVersion && a.build == b.build && a.slot == b.slot
  }

  private static func daysOld(_ day: String, _ today: String) -> Int? {
    guard let from = formatter.date(from: day), let to = formatter.date(from: today) else { return nil }
    return Int((to.timeIntervalSince(from) / Self.day).rounded())
  }

  private static let formatter: DateFormatter = {
    let formatter = DateFormatter()
    formatter.calendar = Calendar(identifier: .iso8601)
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.timeZone = TimeZone(secondsFromGMT: 0)
    formatter.dateFormat = "yyyy-MM-dd"
    formatter.isLenient = false
    return formatter
  }()
}

final class MomoAppRunLedger {
  struct Clock {
    var now: () -> Date
    /** Seconds that no one can set: the length of a run is measured with these. */
    var ran: () -> TimeInterval

    static let system = Clock(now: Date.init, ran: { ProcessInfo.processInfo.systemUptime })
  }

  /** Kept apart from the folder: 「끄기」 removes the folder, and the next launch must know why it is gone before any JS runs. */
  static let offKey = "momo.app-runs.off"

  private let folder: URL
  private var file: URL { folder.appendingPathComponent("ledger.json") }
  private let defaults: UserDefaults
  private let clock: Clock
  private let appVersion: String
  private let build: String

  /** UIKit's notifications arrive on the main thread and JS calls on its own. */
  private let lock = NSLock()
  private var book: MomoAppRunBook?
  private var began: (at: Date, ran: TimeInterval)?

  init(folder: URL, defaults: UserDefaults, appVersion: String, build: String, clock: Clock = .system) {
    self.folder = folder
    self.defaults = defaults
    self.appVersion = appVersion
    self.build = build
    self.clock = clock
  }

  // ---- the run in progress ----------------------------------------------------

  /** The app came to the front. Again while it is already there: nothing. */
  func begin() {
    lock.withLock { beginLocked() }
  }

  /** The app left the front, or is being ended properly. */
  func end() {
    lock.withLock {
      guard let started = began else { return }
      began = nil
      change { book in
        prune(&book)
        // No mark: this server's share was thrown away while the run was going on.
        guard let mark = book.open else { return }
        book.open = nil
        let ranFor = clock.ran() - started.ran
        guard ranFor >= MomoAppRunRules.shortestRun,
          MomoAppRunRules.runDay(startedAt: started.at, endedAt: clock.now(), ranFor: ranFor) != nil
        else { return }
        MomoAppRunRules.add(Self.one(mark, endedUnknown: false), to: &book.lines)
      }
    }
  }

  /** It was not a use after all: forget the mark and count nothing. */
  func cancel() {
    lock.withLock {
      guard began != nil else { return }
      began = nil
      change { $0.open = nil }
    }
  }

  // ---- which server -------------------------------------------------------------

  /** A server is open. What was counted before anyone signed in goes to it, the run in progress included. */
  func openServer(_ slot: String) {
    lock.withLock {
      change { book in
        book.slot = slot
        if book.open != nil, book.open?.slot == nil { book.open?.slot = slot }
        let early = book.lines.filter { $0.slot == nil }
        book.lines.removeAll { $0.slot == nil }
        for var line in early {
          line.slot = slot
          MomoAppRunRules.add(line, to: &book.lines)
        }
      }
    }
  }

  /** The sign-in screen: no server is open. A run in progress stays with the server it began on. */
  func closeServer() {
    lock.withLock { change { $0.slot = nil } }
  }

  /**
   * The person left this server: everything of it goes, the run in progress included. False when that could not be written:
   * all of it is then still in the file, and the app has to ask again.
   */
  @discardableResult
  func forgetServer(_ slot: String) -> Bool {
    lock.withLock {
      // Off: the file is gone, and this server's share with it.
      guard var next = loaded() else { return !isOn }
      Self.dropUnsent(slot, from: &next)
      if next.open?.slot == slot { next.open = nil }
      if next.slot == slot { next.slot = nil }
      return save(next)
    }
  }

  /** The server does not take these. */
  func dropUnsent(_ slot: String) {
    lock.withLock { change { Self.dropUnsent(slot, from: &$0) } }
  }

  // ---- sending ------------------------------------------------------------------

  /** What this server has not been told yet. nil when it cannot be read now, or counting is off. */
  func unsent(_ slot: String) -> (lines: [MomoAppRunLine], pending: MomoAppRunPending?)? {
    lock.withLock {
      guard let book = loaded() else { return nil }
      return (book.lines.filter { $0.slot == slot }, book.pending.first { $0.slot == slot })
    }
  }

  /**
   * Move `lines` from the day lines into a batch, in one write. False, and nothing changed, when the ledger does not hold
   * that much, when this server already has a batch on its way, or when the write failed: then nothing may be sent.
   */
  func seal(_ slot: String, batch: String, lines: [MomoAppRunLine]) -> Bool {
    lock.withLock {
      guard var next = loaded(), !lines.isEmpty, !next.pending.contains(where: { $0.slot == slot }) else { return false }
      for var part in lines {
        part.slot = slot
        guard let at = next.lines.firstIndex(where: { MomoAppRunRules.isSame($0, part) }) else { return false }
        next.lines[at].sessions -= part.sessions
        next.lines[at].endedUnknown -= part.endedUnknown
        let left = next.lines[at]
        guard part.sessions > 0, left.endedUnknown >= 0, left.sessions >= left.endedUnknown else { return false }
      }
      next.lines.removeAll { $0.sessions == 0 }
      next.pending.append(MomoAppRunPending(slot: slot, batch: batch, lines: lines, notBefore: nil))
      return save(next)
    }
  }

  /** What is left of a batch, and when it may go again. A batch that is gone stays gone: a late answer brings nothing back. */
  func keepPending(_ batch: String, lines: [MomoAppRunLine], notBefore: Double?) {
    lock.withLock {
      change { book in
        guard let at = book.pending.firstIndex(where: { $0.batch == batch }) else { return }
        if lines.isEmpty {
          book.pending.remove(at: at)
        } else {
          book.pending[at].lines = lines
          book.pending[at].notBefore = notBefore
        }
      }
    }
  }

  // ---- on and off ------------------------------------------------------------------

  var isOn: Bool { !defaults.bool(forKey: Self.offKey) }

  /** Off: stop counting and remove the folder. On: count from now, and the app is in front because someone just pressed the switch. */
  func setOn(_ on: Bool) {
    lock.withLock {
      if on {
        defaults.removeObject(forKey: Self.offKey)
        beginLocked()
      } else {
        defaults.set(true, forKey: Self.offKey)
        began = nil
        _ = loaded()
      }
    }
  }

  // ---- the file -----------------------------------------------------------------------

  private func beginLocked() {
    guard began == nil, MomoAppRunRules.isCountable(appVersion), MomoAppRunRules.isCountable(build),
      var next = loaded()
    else { return }
    let now = clock.now()
    next.open = MomoAppRunMark(day: MomoAppRunRules.utcDay(now), appVersion: appVersion, build: build, slot: next.slot)
    if save(next) { began = (now, clock.ran()) }
  }

  /**
   * The book, read once. A mark found in it was left by a process that never said goodbye: one unexpected end, on the day
   * and in the version written on it.
   *
   * Not being able to read (a phone that has not been unlocked since it started) is not an empty book: nil, and nothing is
   * written over it.
   */
  private func loaded() -> MomoAppRunBook? {
    guard isOn else {
      book = nil
      try? FileManager.default.removeItem(at: folder)
      return nil
    }
    if let book { return book }
    var found = MomoAppRunBook()
    do {
      let data = try Data(contentsOf: file)
      // A file that reads but makes no sense cannot be repaired; the next write replaces it.
      found = (try? JSONDecoder().decode(MomoAppRunBook.self, from: data)) ?? found
    } catch CocoaError.fileReadNoSuchFile {
      // Nothing counted yet.
    } catch {
      return nil
    }
    book = found
    if let mark = found.open {
      found.open = nil
      if MomoAppRunRules.leftoverCounts(day: mark.day, today: MomoAppRunRules.utcDay(clock.now())) {
        MomoAppRunRules.add(Self.one(mark, endedUnknown: true), to: &found.lines)
      }
    }
    prune(&found)
    // Settled in this process even if the write fails; the mark is then still in the file for the next one.
    if !save(found) { book = found }
    return found
  }

  private func prune(_ book: inout MomoAppRunBook) {
    let today = MomoAppRunRules.utcDay(clock.now())
    book.lines.removeAll { !MomoAppRunRules.isKept(day: $0.day, today: today, inBatch: false) }
    for at in book.pending.indices {
      book.pending[at].lines.removeAll { !MomoAppRunRules.isKept(day: $0.day, today: today, inBatch: true) }
    }
    book.pending.removeAll { $0.lines.isEmpty }
  }

  private func change(_ edit: (inout MomoAppRunBook) -> Void) {
    guard var next = loaded() else { return }
    edit(&next)
    _ = save(next)
  }

  private func save(_ next: MomoAppRunBook) -> Bool {
    if next == book { return true }
    do {
      if !FileManager.default.fileExists(atPath: folder.path) {
        // Both are set on the FOLDER: replacing a file loses what was set on the file.
        try FileManager.default.createDirectory(
          at: folder, withIntermediateDirectories: true,
          attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var here = folder
        try here.setResourceValues(values)
      }
      try JSONEncoder().encode(next).write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
      book = next
      return true
    } catch {
      return false
    }
  }

  private static func one(_ mark: MomoAppRunMark, endedUnknown: Bool) -> MomoAppRunLine {
    MomoAppRunLine(
      day: mark.day, appVersion: mark.appVersion, build: mark.build, slot: mark.slot,
      sessions: 1, endedUnknown: endedUnknown ? 1 : 0)
  }

  private static func dropUnsent(_ slot: String, from book: inout MomoAppRunBook) {
    book.lines.removeAll { $0.slot == slot }
    book.pending.removeAll { $0.slot == slot }
  }
}

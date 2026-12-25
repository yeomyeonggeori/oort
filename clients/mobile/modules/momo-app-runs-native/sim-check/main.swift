import Foundation

// Check of the ledger (#8174, ADR-0238 D2) with nothing but its UIKit-free half: when a run counts, what a leftover mark
// becomes, which server a run belongs to, and that no step can count twice, lose a run, or bring back what was removed.
// The day rules run through the same table as the core's test (packages/momo-core/src/features/appRuns/__fixtures__/
// runCases.json). Run by ./run.sh.

var failures = 0
func check(_ ok: Bool, _ what: String) {
  print("\(ok ? "ok" : "FAIL"): \(what)")
  if !ok { failures += 1 }
}

let files = FileManager.default
let home = files.temporaryDirectory.appendingPathComponent("app-runs-check-\(getpid())", isDirectory: true)
let suite = "momo.app-runs.check.\(getpid())"
let defaults = UserDefaults(suiteName: suite)!

func date(_ text: String) -> Date { ISO8601DateFormatter().date(from: text)! }

/** One phone: a folder, a clock someone can set, and processes that come and go. */
final class Phone {
  let folder: URL
  var now = date("2026-12-24T12:00:00Z")
  var ran: TimeInterval = 1_000
  var version = "0.1.52"
  var build = "3120"
  private(set) var app: MomoAppRunLedger!

  init(_ name: String) {
    folder = home.appendingPathComponent(name, isDirectory: true)
    defaults.removeObject(forKey: MomoAppRunLedger.offKey)
    launch()
  }
  /** A new process on the same phone. Whatever the last one held in memory is gone. */
  func launch() {
    app = MomoAppRunLedger(
      folder: folder, defaults: defaults, appVersion: version, build: build,
      clock: .init(now: { self.now }, ran: { self.ran }))
  }
  func pass(_ seconds: TimeInterval) {
    now += seconds
    ran += seconds
  }
  func use(_ seconds: TimeInterval) {
    app.begin()
    pass(seconds)
    app.end()
  }
  var file: URL { folder.appendingPathComponent("ledger.json") }
  var exists: Bool { files.fileExists(atPath: folder.path) }
  /** sessions/endedUnknown of a server's unsent lines. */
  func count(_ slot: String) -> String {
    guard let lines = app.unsent(slot)?.lines else { return "unread" }
    return "\(lines.reduce(0) { $0 + $1.sessions })/\(lines.reduce(0) { $0 + $1.endedUnknown })"
  }
  func line(_ sessions: Int, _ endedUnknown: Int = 0, day: String = "2026-12-24") -> MomoAppRunLine {
    MomoAppRunLine(day: day, appVersion: version, build: build, slot: nil, sessions: sessions, endedUnknown: endedUnknown)
  }
}

// ---- the table shared with the core ----------------------------------------------

struct Cases: Decodable {
  struct RunDay: Decodable { let why, startedAt, endedAt: String; let ranForSeconds: Double; let day: String? }
  struct Leftover: Decodable { let why, day, today: String; let counts: Bool }
  struct Run: Decodable { let day, appVersion, build, end: String }
  struct Line: Decodable { let day, appVersion, build: String; let sessions, endedUnknown: Int }
  struct Add: Decodable { let why: String; let runs: [Run]; let lines: [Line] }
  let runDays: [RunDay]
  let leftovers: [Leftover]
  let adds: [Add]
}

do {
  let cases = try JSONDecoder().decode(Cases.self, from: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1])))
  check(cases.runDays.count >= 5 && cases.leftovers.count >= 5 && cases.adds.count >= 2, "the shared table is not empty")
  for one in cases.runDays {
    let day = MomoAppRunRules.runDay(startedAt: date(one.startedAt), endedAt: date(one.endedAt), ranFor: one.ranForSeconds)
    check(day == one.day, "table, day of a run: \(one.why)")
  }
  for one in cases.leftovers {
    check(MomoAppRunRules.leftoverCounts(day: one.day, today: one.today) == one.counts, "table, leftover mark: \(one.why)")
  }
  for one in cases.adds {
    var lines: [MomoAppRunLine] = []
    for run in one.runs {
      MomoAppRunRules.add(
        MomoAppRunLine(
          day: run.day, appVersion: run.appVersion, build: run.build, slot: nil,
          sessions: 1, endedUnknown: run.end == "endedUnknown" ? 1 : 0),
        to: &lines)
    }
    let want = one.lines.map {
      MomoAppRunLine(
        day: $0.day, appVersion: $0.appVersion, build: $0.build, slot: nil,
        sessions: $0.sessions, endedUnknown: $0.endedUnknown)
    }
    check(lines == want, "table, day lines: \(one.why)")
  }
}

// ---- what is a run --------------------------------------------------------------------

do {
  let phone = Phone("runs")
  phone.app.openServer("a")
  phone.use(2)
  check(phone.count("a") == "1/0", "2 seconds in front is one run")
  phone.use(1.9)
  check(phone.count("a") == "1/0", "less than 2 seconds is not a run")
  phone.app.begin()
  phone.pass(1.5)
  phone.app.begin()
  phone.pass(1.5)
  phone.app.end()
  check(phone.count("a") == "2/0", "coming to the front twice in a row does not restart the run")
  phone.app.end()
  check(phone.count("a") == "2/0", "leaving twice counts once")
  phone.app.begin()
  phone.pass(60)
  phone.app.cancel()
  phone.launch()
  check(phone.count("a") == "2/0", "a run that turned out not to be one leaves nothing")
}

do {
  let phone = Phone("died")
  phone.app.openServer("a")
  phone.app.begin()
  phone.pass(300)
  phone.now = date("2026-12-26T09:00:00Z")
  phone.version = "0.1.53"
  phone.build = "3130"
  phone.launch()
  let lines = phone.app.unsent("a")?.lines ?? []
  check(lines.count == 1 && lines[0].sessions == 1 && lines[0].endedUnknown == 1, "dying in front is one run and one unexpected end")
  check(
    lines.first?.day == "2026-12-24" && lines.first?.appVersion == "0.1.52" && lines.first?.build == "3120",
    "it is written on the day and in the version it died in, not today's")
  phone.launch()
  check(phone.count("a") == "1/1", "the next launch does not count it again")
  phone.app.begin()
  phone.pass(0.2)
  phone.launch()
  check(phone.count("a") == "2/2", "dying within 2 seconds counts, as a run too")
  phone.use(30)
  phone.launch()
  check(phone.count("a") == "3/2", "dying in the back counts nothing")
}

do {
  let phone = Phone("clock")
  phone.app.openServer("a")
  phone.app.begin()
  phone.pass(60)
  phone.now -= 3_600
  phone.app.end()
  check(phone.count("a") == "0/0", "the clock went back during the run: no line")
  phone.app.begin()
  phone.pass(60)
  phone.now += 2 * 86_400
  phone.app.end()
  check(phone.count("a") == "0/0", "the clock jumped two days ahead during the run: no line")
  phone.app.begin()
  phone.now -= 86_400
  phone.launch()
  check(phone.count("a") == "0/0", "a leftover mark from tomorrow: no line")
}

do {
  let phone = Phone("version")
  phone.version = "0.1.52-dev"
  phone.launch()
  phone.app.openServer("a")
  phone.use(60)
  check(phone.count("a") == "0/0", "a version the server would refuse is not counted")
}

do {
  // Two servers with a share each, a batch on its way, and a clock someone set two days back and then right again.
  let phone = Phone("clock set back")
  phone.app.openServer("a")
  for _ in 0..<4 { phone.use(10) }
  phone.app.begin()
  phone.launch()
  check(phone.count("a") == "5/1", "a share waits to be sent")
  phone.now -= 2 * 86_400
  phone.launch()
  phone.use(10)
  phone.now += 2 * 86_400
  phone.launch()
  phone.use(10)
  check(phone.count("a") == "7/1", "a clock two days behind for a while: what was counted before it is still there")

  phone.now += 4 * 86_400
  phone.use(10)
  phone.now -= 4 * 86_400
  phone.use(10)
  let days = Set(phone.app.unsent("a")!.lines.map(\.day))
  check(days == ["2026-12-22", "2026-12-24", "2026-12-28"], "a clock four days ahead: its line waits beside the others")
  phone.now -= 11 * 86_400
  phone.use(10)
  check(!phone.app.unsent("a")!.lines.contains { $0.day == "2026-12-28" }, "but not one more than 14 days ahead")
}

do {
  let phone = Phone("batch from a wrong clock")
  phone.app.openServer("a")
  phone.use(10)
  phone.now += 2 * 86_400
  phone.use(10)
  check(phone.app.seal("a", batch: "first", lines: [phone.line(1), phone.line(1, day: "2026-12-26")]), "two days sealed")
  phone.now -= 2 * 86_400
  phone.use(10)
  check(
    phone.app.unsent("a")?.pending?.lines.map(\.day) == ["2026-12-24"],
    "a day the server would refuse leaves the batch, so the lines beside it still count")
}

// ---- which server ------------------------------------------------------------------------

do {
  let phone = Phone("servers")
  phone.use(10)
  phone.app.begin()
  phone.pass(10)
  check(phone.count("a") == "0/0", "before anyone signs in nothing belongs to a server")
  phone.app.openServer("a")
  phone.app.end()
  check(phone.count("a") == "2/0", "what came before the first sign-in goes to that server, the run in progress too")

  phone.app.begin()
  phone.app.closeServer()
  phone.app.openServer("b")
  phone.pass(10)
  phone.app.end()
  check(phone.count("a") == "3/0" && phone.count("b") == "0/0", "a run belongs to the server that was open when it began")
  phone.use(10)
  check(phone.count("a") == "3/0" && phone.count("b") == "1/0", "the next run belongs to the new server")
  check(phone.app.seal("b", batch: "b1", lines: [phone.line(1)]), "sealed for b")

  phone.app.begin()
  phone.app.forgetServer("b")
  phone.pass(10)
  phone.app.end()
  check(
    phone.count("b") == "0/0" && phone.app.unsent("b")?.pending == nil,
    "signing out throws away that server's lines, its batch and the run in progress")
  check(phone.count("a") == "3/0", "and leaves the other server's alone")
  phone.app.begin()
  phone.pass(10)
  phone.app.forgetServer("b")
  phone.app.openServer("c")
  phone.app.end()
  check(phone.count("c") == "1/0", "a run that began on the sign-in screen goes to the server signed in to next")

  phone.app.begin()
  phone.app.forgetServer("c")
  phone.launch()
  phone.app.openServer("d")
  check(phone.count("d") == "0/0", "dying after signing out is not carried to the next server")
}

do {
  let phone = Phone("cannot forget")
  phone.app.openServer("a")
  phone.use(10)
  try files.setAttributes([.posixPermissions: 0o500], ofItemAtPath: phone.folder.path)
  check(!phone.app.forgetServer("a"), "a sign-out that cannot be written says so")
  try files.setAttributes([.posixPermissions: 0o700], ofItemAtPath: phone.folder.path)
  phone.launch()
  check(phone.count("a") == "1/0", "and the share is still there, so it has to be asked again")
  check(phone.app.forgetServer("a") && phone.count("a") == "0/0", "which then works")
  check(phone.app.forgetServer("a"), "nothing left to forget is done")
  phone.app.setOn(false)
  check(phone.app.forgetServer("a"), "and so is a phone that does not count")
}

// ---- sending ---------------------------------------------------------------------------------

do {
  let phone = Phone("sending")
  phone.app.openServer("a")
  for _ in 0..<3 { phone.use(10) }
  check(!phone.app.seal("a", batch: "x", lines: [phone.line(4)]), "a batch cannot take more than there is")
  check(!phone.app.seal("a", batch: "x", lines: [phone.line(1, 1)]), "nor an end that did not happen")
  check(!phone.app.seal("a", batch: "x", lines: []), "nor nothing")
  check(!phone.app.seal("b", batch: "x", lines: [phone.line(1)]), "nor another server's")
  check(phone.count("a") == "3/0" && phone.app.unsent("a")?.pending == nil, "and a refused batch changes nothing")

  let taken = [phone.line(3)]
  phone.use(10)
  check(phone.app.seal("a", batch: "first", lines: taken), "sealed")
  check(phone.count("a") == "1/0", "a run that ended while the batch was being made is still there")
  check(!phone.app.seal("a", batch: "second", lines: [phone.line(1)]), "one batch at a time for a server")

  phone.launch()
  let again = phone.app.unsent("a")?.pending
  check(again?.batch == "first" && again?.lines == taken, "dying while sending: the same batch, with the same lines, goes again")
  check(phone.count("a") == "1/0", "and its lines are not counted a second time")

  phone.app.keepPending("first", lines: taken, notBefore: 1_798_200_000_000)
  phone.launch()
  check(phone.app.unsent("a")?.pending?.notBefore == 1_798_200_000_000, "the time the server asked for survives a launch")
  phone.app.keepPending("first", lines: [], notBefore: nil)
  check(phone.app.unsent("a")?.pending == nil && phone.count("a") == "1/0", "settled")
  phone.app.keepPending("first", lines: taken, notBefore: nil)
  check(phone.app.unsent("a")?.pending == nil, "a late answer does not bring a settled batch back")

  check(phone.app.seal("a", batch: "third", lines: [phone.line(1)]), "sealed again")
  phone.use(10)
  phone.app.dropUnsent("a")
  check(phone.count("a") == "0/0" && phone.app.unsent("a")?.pending == nil, "a server that does not take them: all of it dropped")
}

do {
  let phone = Phone("old")
  phone.app.openServer("a")
  phone.use(10)
  phone.pass(86_400)
  phone.use(10)
  check(phone.app.seal("a", batch: "first", lines: [phone.line(1), phone.line(1, day: "2026-12-25")]), "two days sealed")
  phone.use(10)
  phone.now = date("2027-01-08T00:00:00Z")
  phone.launch()
  let pending = phone.app.unsent("a")?.pending
  check(pending?.batch == "first" && pending?.lines.map(\.day) == ["2026-12-25"], "a line 15 days old leaves the batch, and the batch keeps its id")
  phone.now = date("2027-01-09T00:00:00Z")
  phone.use(10)
  check(phone.app.unsent("a")?.pending == nil && phone.count("a") == "1/0", "nothing older than 14 days is kept, also without a new launch")
}

// ---- off, and what is on the disk -----------------------------------------------------------------

do {
  let phone = Phone("off")
  phone.app.openServer("a")
  phone.use(10)
  phone.app.begin()
  check(phone.exists, "counting keeps a file")
  let attributes = try phone.folder.resourceValues(forKeys: [.isExcludedFromBackupKey])
  check(attributes.isExcludedFromBackup == true, "the folder stays out of backups")
  let written = try JSONSerialization.jsonObject(with: Data(contentsOf: phone.file)) as! [String: Any]
  check(Set(written.keys) == ["slot", "open", "lines", "pending"], "the file holds these four and nothing else")
  check(Set((written["open"] as! [String: Any]).keys) == ["day", "appVersion", "build", "slot"], "the mark: version, build, day and server")
  check(
    Set((written["lines"] as! [[String: Any]])[0].keys) == ["day", "appVersion", "build", "slot", "sessions", "endedUnknown"],
    "a line: the same and two numbers")

  phone.app.setOn(false)
  check(!phone.exists && !phone.app.isOn, "off: the folder is gone")
  phone.pass(10)
  phone.app.end()
  phone.use(10)
  phone.app.openServer("a")
  phone.app.keepPending("late", lines: [phone.line(1)], notBefore: nil)
  check(!phone.app.seal("a", batch: "x", lines: [phone.line(1)]), "off: nothing can be sealed")
  check(phone.app.unsent("a") == nil && !phone.exists, "off: using the app, signing in and a late answer write nothing")
  phone.launch()
  phone.use(10)
  check(!phone.exists && !phone.app.isOn, "still off after a launch")

  phone.app.setOn(true)
  phone.app.openServer("a")
  phone.pass(10)
  phone.app.end()
  check(phone.app.isOn && phone.count("a") == "1/0", "on again: counts from now")
}

do {
  let phone = Phone("locked")
  phone.app.openServer("a")
  phone.use(10)
  phone.launch()
  try files.setAttributes([.posixPermissions: 0], ofItemAtPath: phone.file.path)
  phone.app.openServer("b")
  phone.use(10)
  check(phone.app.unsent("a") == nil, "a file that cannot be read is not an empty one")
  try files.setAttributes([.posixPermissions: 0o644], ofItemAtPath: phone.file.path)
  check(phone.count("a") == "1/0" && phone.count("b") == "0/0", "and nothing was written over it")
  try Data("not json".utf8).write(to: phone.file)
  phone.launch()
  phone.app.openServer("a")
  phone.use(10)
  check(phone.count("a") == "1/0", "a broken file is replaced and counting goes on")
}

do {
  // The main thread and JS at the same time.
  let phone = Phone("threads")
  phone.app.openServer("a")
  DispatchQueue.concurrentPerform(iterations: 400) { at in
    if at % 2 == 0 {
      phone.app.begin()
      phone.app.cancel()
    } else if phone.app.seal("a", batch: "\(at)", lines: [phone.line(1)]) {
      phone.app.keepPending("\(at)", lines: [], notBefore: nil)
    } else {
      _ = phone.app.unsent("a")
    }
  }
  check(phone.count("a") == "0/0", "two threads at once leave the ledger whole")
}

try? files.removeItem(at: home)
defaults.removePersistentDomain(forName: suite)
print(failures == 0 ? "PASS" : "FAILED \(failures)")
exit(failures == 0 ? 0 : 1)

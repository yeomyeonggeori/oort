import Foundation
import Network

// Check of the answer store (#4253): which answers the system's networking leaves in it, what is written on the disk with
// them, and what is there after someone left. Run by ./run.sh, under a home of its own.

var failures = 0
func check(_ ok: Bool, _ what: String) {
  print("\(ok ? "ok" : "FAIL"): \(what)")
  if !ok { failures += 1 }
}

let files = FileManager.default
let home = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let caches = files.urls(for: .cachesDirectory, in: .userDomainMask)[0]
guard caches.resolvingSymlinksInPath().path.hasPrefix(home.resolvingSymlinksInPath().path) else {
  print("FAIL: this run would write outside its own home (\(caches.path))")
  exit(2)
}
try files.createDirectory(at: caches, withIntermediateDirectories: true)

func wait(_ seconds: TimeInterval) { Thread.sleep(forTimeInterval: seconds) }
/** Until `done`, at most `limit` seconds: the system writes and removes in its own time. */
@discardableResult
func wait(upTo limit: TimeInterval, _ done: () -> Bool) -> Bool {
  let end = Date().addingTimeInterval(limit)
  while !done(), Date() < end { wait(0.2) }
  return done()
}

/** Files under `folder` that hold `text`. */
func holding(_ text: String, in folder: URL) -> [String] {
  let all = files.enumerator(at: folder, includingPropertiesForKeys: nil)?.compactMap { $0 as? URL } ?? []
  return all.filter { (try? Data(contentsOf: $0))?.range(of: Data(text.utf8)) != nil }.map(\.lastPathComponent)
}

// ---- the server ------------------------------------------------------------------

struct Answer {
  var status = 200
  var headers: [String: String] = [:]
  var body = ""
  var after: TimeInterval = 0
}

final class Server: @unchecked Sendable {
  private let listener = try! NWListener(using: .tcp, on: .any)
  private let queue = DispatchQueue(label: "server", attributes: .concurrent)
  private let lock = NSLock()
  private var answers: [String: Answer] = [:]
  private var seen: [String] = []
  var base: String { "http://127.0.0.1:\(listener.port!.rawValue)" }

  init() {
    let ready = DispatchSemaphore(value: 0)
    listener.stateUpdateHandler = { if case .ready = $0 { ready.signal() } }
    listener.newConnectionHandler = { connection in
      connection.start(queue: self.queue)
      self.read(connection, Data())
    }
    listener.start(queue: queue)
    ready.wait()
  }
  func on(_ path: String, _ answer: Answer) { lock.withLock { answers[path] = answer } }
  func count(_ path: String) -> Int { lock.withLock { seen.filter { $0 == path }.count } }

  private func read(_ connection: NWConnection, _ before: Data) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 1 << 16) { data, _, done, error in
      let all = before + (data ?? Data())
      let text = String(decoding: all, as: UTF8.self)
      if let end = text.range(of: "\r\n\r\n") {
        let head = text[..<end.lowerBound].lowercased()
        let length = head.components(separatedBy: "content-length: ").dropFirst().first
          .flatMap { Int($0.prefix { $0.isNumber }) } ?? 0
        if text[end.upperBound...].utf8.count >= length {
          self.answer(connection, String(text.split(separator: " ")[1]))
          return
        }
      }
      if !done, error == nil { self.read(connection, all) }
    }
  }
  private func answer(_ connection: NWConnection, _ path: String) {
    let answer = lock.withLock { () -> Answer in
      seen.append(path)
      return answers[path] ?? Answer(status: 404)
    }
    var head = "HTTP/1.1 \(answer.status) X\r\nContent-Length: \(answer.body.utf8.count)\r\nConnection: close\r\n"
    for (name, value) in answer.headers { head += "\(name): \(value)\r\n" }
    queue.asyncAfter(deadline: .now() + answer.after) {
      connection.send(content: Data((head + "\r\n" + answer.body).utf8), completion: .contentProcessed { _ in connection.cancel() })
    }
  }
}

let server = Server()

// ---- asking, the way the app does -------------------------------------------------------

let credential = "a-made-up-credential"

func request(_ path: String, _ method: String = "GET", sending body: String? = nil) -> URLRequest {
  var request = URLRequest(url: URL(string: server.base + path)!)
  request.httpMethod = method
  request.setValue("Bearer \(credential)", forHTTPHeaderField: "Authorization")
  request.httpBody = body.map { Data($0.utf8) }
  return request
}
final class Pending: @unchecked Sendable {
  private let done = DispatchSemaphore(value: 0)
  private(set) var body: String?
  init(_ session: URLSession, _ request: URLRequest) {
    session.dataTask(with: request) { data, _, _ in
      self.body = data.map { String(decoding: $0, as: UTF8.self) }
      self.done.signal()
    }.resume()
  }
  @discardableResult func value() -> String? {
    done.wait()
    return body
  }
}

let longLived = "private, max-age=31536000, immutable"

// ---- the extension's reader (before the store is there: an extension has none) --------------------

do {
  let system = home.appendingPathComponent("system-store", isDirectory: true)
  URLCache.shared = URLCache(__memoryCapacity: 1 << 20, diskCapacity: 64 << 20, directoryURL: system)
  let plain = URLSession(configuration: .default)
  server.on("/seen", Answer(body: "an answer to compare with"))
  Pending(plain, request("/seen")).value()
  let space = "11111111-1111-4111-8111-111111111111", room = "22222222-2222-4222-8222-222222222222"
  let message = "33333333-3333-4333-8333-333333333333"
  let page = "/v1/workspaces/\(space)/channels/\(room)/messages?limit=200", roster = "/v1/workspaces/\(space)/roster"
  server.on(page, Answer(body: #"{"messages":[{"id":"\#(message)","authorMemberId":"a","body":"text of a message"}]}"#))
  server.on(roster, Answer(body: #"{"members":[{"id":"a","displayName":"name of a member"}]}"#))
  let session = PushFetchSession(baseURL: URL(string: server.base)!, workspaceID: space, accessToken: credential)
  let envelope = try MomoPushParser.parse(data: JSONSerialization.data(withJSONObject: [
    "aps": ["badge": 1, "thread-id": room, "category": "momo.message"],
    "momo": [
      "schema": "momo.push.notification.v2", "server_id": "s", "workspace_id": space, "channel_id": room,
      "message_id": message, "collapse_id": message, "reason": "dm",
    ],
  ]))
  let done = DispatchSemaphore(value: 0)
  Task {
    _ = try? await MomoPushRESTFetcher().fetch(envelope: envelope, session: session)
    done.signal()
  }
  done.wait()
  check(
    wait(upTo: 15) { !holding("an answer to compare with", in: system).isEmpty },
    "the comparison: an answer that is on the disk is found")
  wait(1)
  check(server.count(page) == 1 && server.count(roster) == 1, "the extension's reader asked for its two answers")
  for text in ["text of a message", "name of a member", "/roster"] {
    check(holding(text, in: home).isEmpty, "the extension's reader writes nothing down (\(text))")
  }
}

// ---- which answers stay ----------------------------------------------------------------------------

MomoAnswerStore.install()
let store = MomoAnswerStore.installed!
let folder = caches.appendingPathComponent("oort-answers", isDirectory: true)
check(URLCache.shared === store, "installed: the store every default session uses")
MomoAnswerStore.install()
check(MomoAnswerStore.installed === store, "installing twice changes nothing")
let app = URLSession(configuration: .default)

struct Case {
  let what: String
  var method = "GET"
  var status = 200
  let control: String?
  let stays: Bool
}
let cases = [
  Case(what: "no Cache-Control", control: nil, stays: false),
  Case(what: "no-store", control: "no-store", stays: false),
  Case(what: "private, no-store", control: "private, no-store", stays: false),
  Case(what: "private, no-cache", control: "private, no-cache", stays: false),
  Case(what: "max-age=0", control: "private, max-age=0", stays: false),
  Case(what: "no-store beside a lifetime", control: "No-Store, max-age=600", stays: false),
  Case(what: "a lifetime that is not a number", control: "max-age=soon", stays: false),
  Case(what: "private with a lifetime", control: longLived, stays: true),
  Case(what: "public with a lifetime", control: "public, Max-Age=600", stays: true),
  Case(what: "a lifetime on a POST", method: "POST", control: longLived, stays: false),
  Case(what: "a lifetime on a PUT", method: "PUT", control: longLived, stays: false),
  Case(what: "no Cache-Control on a POST", method: "POST", control: nil, stays: false),
  Case(what: "a lifetime on a 404", status: 404, control: longLived, stays: false),
  Case(what: "a lifetime on a 410", status: 410, control: longLived, stays: false),
]
for (at, one) in cases.enumerated() {
  server.on("/case/\(at)", Answer(status: one.status, headers: one.control.map { ["Cache-Control": $0] } ?? [:], body: "answer-\(at)."))
  Pending(app, request("/case/\(at)", one.method, sending: one.method == "GET" ? nil : "sent-\(at).")).value()
}
server.on("/moved", Answer(status: 301, headers: ["Location": "/new-place", "Cache-Control": longLived], body: "answer-moved."))
server.on("/new-place", Answer(headers: ["Cache-Control": longLived], body: "answer-new-place."))
check(Pending(app, request("/moved")).value() == "answer-new-place.", "a redirect is followed")
// What stays is on the disk by then, and so would be what should not: it was asked for before.
wait(upTo: 15) { !holding("answer-new-place.", in: home).isEmpty }
wait(1)
for (at, one) in cases.enumerated() {
  let kept = store.cachedResponse(for: URLRequest(url: URL(string: server.base + "/case/\(at)")!)) != nil
  let onDisk = !holding("answer-\(at).", in: home).isEmpty
  check(kept == one.stays && onDisk == one.stays, "\(one.what): \(one.stays ? "stays" : "does not stay")")
  // The system may drop some of these by itself. The rule has to say it without that.
  let url = URL(string: server.base + "/case/\(at)")!
  let answer = HTTPURLResponse(
    url: url, statusCode: one.status, httpVersion: nil, headerFields: one.control.map { ["Cache-Control": $0] })!
  var asked = URLRequest(url: url)
  asked.httpMethod = one.method
  check(MomoAnswerStore.keeps(answer, to: asked) == one.stays, "\(one.what): the rule says so")
  if one.method != "GET" { check(holding("sent-\(at).", in: home).isEmpty, "\(one.what): nor what was sent") }
}
check(holding("answer-moved.", in: home).isEmpty && !holding("answer-new-place.", in: home).isEmpty, "after a redirect only the answer itself stays")
check(holding(credential, in: caches).isEmpty, "what stays does not name who asked")

for (at, one) in cases.enumerated() where one.method == "GET" && one.status == 200 {
  let body = Pending(app, request("/case/\(at)")).value()
  check(body == "answer-\(at)." && server.count("/case/\(at)") == (one.stays ? 1 : 2), "\(one.what), asked again: \(one.stays ? "no request" : "a new request")")
}
server.on("/varies", Answer(headers: ["Cache-Control": longLived, "Vary": "origin"], body: "answer-varies."))
for _ in 0..<2 { Pending(app, request("/varies")).value() }
check(server.count("/varies") == 1, "an answer that varies by origin serves an app that has none")

// ---- the next launch -----------------------------------------------------------------------------------

func cookies() -> Int { HTTPCookieStorage.shared.cookies?.count ?? 0 }
server.on("/cookie", Answer(headers: ["Set-Cookie": "visit=a-made-up-visit; Path=/; Max-Age=86400"]))
Pending(app, request("/cookie")).value()

let suite = "momo.answers.check.\(getpid())"
let defaults = UserDefaults(suiteName: suite)!
let kept = URLRequest(url: URL(string: server.base + "/case/7")!)
wait(upTo: 15) { !holding("answer-varies.", in: folder).isEmpty }
for (name, left) in [("next-launch", false), ("next-launch-after-leaving", true)] {
  let copy = home.appendingPathComponent(name, isDirectory: true)
  try files.copyItem(at: folder, to: copy)
  defaults.set(left, forKey: MomoAnswerStore.emptyKey)
  let next = MomoAnswerStore(folder: copy, defaults: defaults)
  check((next.cachedResponse(for: kept) != nil) == !left, left ? "ended while leaving: the next launch starts empty" : "the next launch still has what stays")
  check(holding("answer-7.", in: copy).isEmpty == left, left ? "and no file holds it" : "in its files")
  check(cookies() == (left ? 0 : 1), left ? "and no cookie" : "and its cookie")
}
do {
  let copy = home.appendingPathComponent("cannot-be-removed", isDirectory: true)
  try files.copyItem(at: folder, to: copy)
  try files.setAttributes([.posixPermissions: 0o500], ofItemAtPath: copy.path)
  defaults.set(true, forKey: MomoAnswerStore.emptyKey)
  let next = MomoAnswerStore(folder: copy, defaults: defaults)
  check(files.fileExists(atPath: copy.path), "what was left cannot be removed at this launch")
  check(next.cachedResponse(for: kept) == nil, "then nothing is handed out")
  let configuration = URLSessionConfiguration.default
  configuration.urlCache = next
  let asks = server.count("/case/7")
  check(
    Pending(URLSession(configuration: configuration), request("/case/7")).value() == "answer-7." && server.count("/case/7") == asks + 1,
    "nor to a request")
  wait(1)
  check(defaults.bool(forKey: MomoAnswerStore.emptyKey), "nor kept: the next launch is still told")
  try files.setAttributes([.posixPermissions: 0o700], ofItemAtPath: copy.path)
  let after = MomoAnswerStore(folder: copy, defaults: defaults)
  check(after.cachedResponse(for: kept) == nil && holding("answer-7.", in: copy).isEmpty, "and starts with nothing")
}

// ---- leaving ---------------------------------------------------------------------------------------------

let standard = UserDefaults.standard
Pending(app, request("/cookie")).value()
check(wait(upTo: 10) { !holding("a-made-up-visit", in: home).isEmpty } && cookies() == 1, "a cookie was there, in a file")

server.on("/slow", Answer(headers: ["Cache-Control": longLived], body: "answer-slow.", after: 1))
let slow = Pending(app, request("/slow"))
// Two that arrive when the store is open again: one straight, one by way of a redirect.
let late = MomoAnswerStore.removalTakes + 3
server.on("/late", Answer(headers: ["Cache-Control": longLived], body: "answer-late.", after: late))
server.on("/late-moved", Answer(status: 302, headers: ["Location": "/late-place"], after: late))
server.on("/late-place", Answer(headers: ["Cache-Control": longLived], body: "answer-late-place."))
let latest = [Pending(app, request("/late")), Pending(app, request("/late-moved"))]
wait(0.4)
let leftAt = Date()
store.forget()
check(store.cachedResponse(for: kept) == nil, "after leaving nothing is handed out")
let asks = server.count("/case/7")
check(Pending(app, request("/case/7")).value() == "answer-7." && server.count("/case/7") == asks + 1, "it is asked for again")
check(cookies() == 0, "nor a cookie")
check(standard.bool(forKey: MomoAnswerStore.emptyKey), "the next launch is told, in case this one ends now")
check(slow.value() == "answer-slow.", "an answer arrives after that")
for text in ["answer-7.", "answer-8.", "answer-new-place.", "answer-varies.", "answer-slow."] {
  check(wait(upTo: 8) { holding(text, in: folder).isEmpty }, "a few seconds later no file holds \(text)")
}
check(wait(upTo: 15) { holding("a-made-up-visit", in: home).isEmpty }, "nor the cookie")
check(Date().timeIntervalSince(leftAt) < MomoAnswerStore.removalTakes, "all of it gone before the store opens again")
check(standard.bool(forKey: MomoAnswerStore.emptyKey), "the next launch would still start with nothing")

wait(max(0, MomoAnswerStore.removalTakes - Date().timeIntervalSince(leftAt)) + 0.5)
server.on("/after-opening", Answer(headers: ["Cache-Control": longLived], body: "answer-after-opening."))
Pending(app, request("/after-opening")).value()
check(wait(upTo: 8) { !holding("answer-after-opening.", in: folder).isEmpty }, "open again: an answer stays")
check(store.cachedResponse(for: request("/after-opening")) != nil, "and is handed out")
check(!standard.bool(forKey: MomoAnswerStore.emptyKey), "and the next launch keeps it")
check(latest.map { $0.value() } == ["answer-late.", "answer-late-place."], "two answers asked for before leaving arrive only now")
wait(3)
check(holding("answer-late.", in: folder).isEmpty && holding("answer-late-place.", in: folder).isEmpty, "and do not stay")

// ---- the place used before -----------------------------------------------------------------------------------

do {
  let before = home.appendingPathComponent("before", isDirectory: true)
  MomoFormerAnswers.remove(in: before)
  check(!files.fileExists(atPath: before.path), "nothing there: nothing happens")
  try files.createDirectory(at: before.appendingPathComponent("fsCachedData"), withIntermediateDirectories: true)
  for name in ["Cache.db", "Cache.db-wal", "Cache.db-shm", "fsCachedData/one", "someone-elses"] {
    try Data("x".utf8).write(to: before.appendingPathComponent(name))
  }
  MomoFormerAnswers.remove(in: before)
  check(try files.contentsOfDirectory(atPath: before.path) == ["someone-elses"], "the four former files go, a file beside them stays")

  try Data("x".utf8).write(to: before.appendingPathComponent("Cache.db"))
  try files.setAttributes([.posixPermissions: 0o500], ofItemAtPath: before.path)
  MomoFormerAnswers.remove(in: before)
  check(files.fileExists(atPath: before.appendingPathComponent("Cache.db").path), "one that cannot be removed now is left")
  try files.setAttributes([.posixPermissions: 0o700], ofItemAtPath: before.path)
  MomoFormerAnswers.remove(in: before)
  check(!files.fileExists(atPath: before.appendingPathComponent("Cache.db").path), "and goes the next time")
}

// ---- what passes through the temporary folder ------------------------------------------------------------------

do {
  // One of its own. The process's temporary folder is this Mac's.
  let passing = home.appendingPathComponent("passing", isDirectory: true)
  MomoPassingFiles.remove(in: passing)
  check(!files.fileExists(atPath: passing.path), "no such folder: nothing happens")
  try files.createDirectory(at: passing.appendingPathComponent("picked-Inbox"), withIntermediateDirectories: true)
  for name in ["a photo.heic", "part-of-a-download.tmp", "picked-Inbox/a file.txt"] {
    try Data("x".utf8).write(to: passing.appendingPathComponent(name))
  }
  MomoPassingFiles.remove(in: passing)
  check(try files.contentsOfDirectory(atPath: passing.path).isEmpty, "everything in it goes, the folder stays")
}

defaults.removePersistentDomain(forName: suite)
print(failures == 0 ? "PASS momo-answer-store-native sim-check" : "FAILED \(failures)")
exit(failures == 0 ? 0 : 1)

import Foundation

// Check of dictation (#8098, ADR-0232) without a microphone: how results become text, and that a go ends exactly once,
// with the microphone closed, whatever ends it. The recognizer here is a pretend one, because a simulator's cannot be
// started: it says no at first, and yes once iOS has fetched the language, but then fails to load it (iOS 27.2,
// kLSRErrorDomain 300). Run by ./run.sh.
//
// In a simulator it also runs the real files against the system: the languages the recognizer can do by itself, that a no
// opens nothing, and that the system's own notifications end a go.

var failures = 0
func check(_ ok: Bool, _ what: String) {
  print("\(ok ? "ok" : "FAIL"): \(what)")
  if !ok { failures += 1 }
}

// ---- results into text ------------------------------------------------------------

func text(_ results: [(String, Bool)]) -> MomoDictationTranscript {
  var transcript = MomoDictationTranscript()
  for (result, closes) in results { transcript.hear(result, closes: closes) }
  return transcript
}

let whole = "내일 회의를 세 시로 옮겨 줘."
check(
  text([("내일", false), ("내일 회의", false), ("내일 회의를 세 시로", false), (whole, true)]).settled == whole,
  "results that carry the whole go: the last one stands")
check(
  text([("내일 회의를", false), ("내일 회의를 세 시로.", true), ("그리고", false), ("그리고 지수한테도", false), ("그리고 지수한테도 알려 줘.", true)])
    .settled == "내일 회의를 세 시로. 그리고 지수한테도 알려 줘.",
  "results that begin again after a pause: nothing said before it is lost")
check(
  text([("내일 회의를 세 시로 옮겨", false), ("그리고", false), ("그리고 지수한테도 알려 줘.", true)]).settled
    == "내일 회의를 세 시로 옮겨 그리고 지수한테도 알려 줘.",
  "beginning again without closing the last one loses nothing either")
check(
  text([("내일 회의를", true), ("내일 회의를 세 시로", false), (whole, true)]).settled == whole,
  "a closed utterance that comes back inside the next result is not written twice")
check(
  text([("내일 회의를 세 시로 옮겨 줘", true), (whole, true)]).settled == whole,
  "nor when the last result is the same words with a full stop")
check(
  text([("하나.", true), ("둘.", true), ("둘.", true)]).settled == "하나. 둘.",
  "nor when only the utterance that was just closed comes back as the last result")
check(
  text([("하나.", true), ("둘", false), ("둘.", true), ("둘", false), ("둘.", true)]).settled == "하나. 둘. 둘.",
  "a word that is really said twice is written twice")
check(text([("내일 회의를", false), ("", true)]).settled == "내일 회의를", "an empty last result takes nothing back")
check(text([("네일 회의를", false), ("내일 회의를", false)]).heard == "내일 회의를", "a word it changes its mind about is replaced")
check(text([("  ", true)]).heard.isEmpty, "nothing said is nothing")
let halfway = text([("하나", true), ("둘", false)])
check(halfway.settled == "하나" && halfway.heard == "하나 둘", "what is settled and what is not are told apart")

// ---- one go -----------------------------------------------------------------------

final class PretendEar: MomoDictationEar {
  struct Refused: Error {}
  var level = 0.5
  var refuses = false
  private(set) var calls: [String] = []
  private(set) var hear: ((MomoDictationHearing) -> Void)?
  var isOpen: Bool { calls.last { $0 != "tick" } == "open" }

  func open(locale: String, hear: @escaping (MomoDictationHearing) -> Void) throws {
    if refuses { throw Refused() }
    calls.append("open")
    self.hear = hear
  }
  func close() { calls.append("close") }
  func drop() { calls.append("drop") }
}

final class Phone {
  let ear = PretendEar()
  var time: TimeInterval = 100
  private(set) var events: [(id: Int, event: MomoDictationSession.Event)] = []
  private(set) lazy var session = MomoDictationSession(ear: ear, now: { [unowned self] in time }) { [unowned self] id, event in
    events.append((id, event))
  }
  func start(_ id: Int = 1) { try! session.start(id, locale: "ko-KR") }
  func say(_ text: String, closes: Bool = false, last: Bool = false) { ear.hear?(.text(text, closes: closes || last, last: last)) }
  func ticks(_ count: Int) { for _ in 0..<count { session.tick() } }
  var ends: [MomoDictationSession.Event] {
    events.map(\.event).filter { if case .ended = $0 { return true } else { return false } }
  }
}

do {
  let phone = Phone()
  phone.start()
  phone.say("안녕")
  phone.say("안녕")
  phone.say("안녕하세요")
  phone.session.tick()
  check(
    phone.events.map(\.event) == [.heard("안녕"), .heard("안녕하세요"), .level(0.5, left: 60)],
    "words as they change, and how loud it is with the time that is left")
  phone.session.stop(1)
  check(phone.events.last?.event == .closing(.stopped) && phone.ear.calls == ["open", "close"], "stop closes the microphone at once")
  phone.session.tick()
  phone.say("안녕하세요.", last: true)
  check(phone.ends == [.ended("안녕하세요.", .stopped)] && phone.ear.calls.last == "drop", "and gives the last word when it comes")
  phone.say("안녕하세요. 또", last: true)
  phone.session.stop(1)
  phone.session.halt(.left)
  phone.ticks(100)
  check(phone.ends.count == 1 && !phone.session.isGoing, "a go ends once")
}

do {
  let phone = Phone()
  phone.start()
  phone.say("보내지 말 것")
  phone.session.cancel(1)
  check(phone.ends == [.ended("", .cancelled)] && phone.ear.calls == ["open", "drop"], "cancel throws the words away")
  phone.start(2)
  let before = phone.events.count
  phone.session.stop(1)
  phone.session.cancel(1)
  check(phone.events.count == before && phone.ear.isOpen, "a late call for the go before does not touch the next one")
}

do {
  let phone = Phone()
  phone.start(1)
  let late = phone.ear.hear
  phone.session.cancel(1)
  phone.start(2)
  late?(.text("지난 말", closes: true, last: true))
  late?(.failed)
  check(phone.session.isGoing && phone.ends.count == 1, "a late result of the go before belongs to nobody")
  phone.say("하나.", closes: true)
  phone.say("둘")
  phone.start(3)
  check(phone.events.last { $0.id == 2 }?.event == .ended("하나.", .interrupted), "another go: the one before ends with what was settled")
}

do {
  let phone = Phone()
  phone.start()
  phone.say("길게")
  phone.time += 59.9
  phone.session.tick()
  check(phone.ear.isOpen, "just under a minute it still listens")
  phone.time += 0.1
  phone.session.tick()
  check(phone.events.last?.event == .closing(.limit) && !phone.ear.isOpen, "at 60 seconds the microphone closes by itself")
  phone.ticks(MomoDictationSession.settleTicks - 1)
  check(phone.ends.isEmpty, "the last words get their time to settle")
  phone.session.tick()
  check(phone.ends == [.ended("길게", .limit)], "a recognizer that never answers: what was heard, after 3 seconds")
}

for why in [MomoDictationEnd.left, .interrupted] {
  let phone = Phone()
  phone.start()
  phone.say("하나.", closes: true)
  phone.say("둘")
  phone.session.halt(why)
  check(phone.ear.calls == ["open", "close"], "\(why.rawValue): the microphone closes at once")
  phone.ticks(MomoDictationSession.settleTicks)
  check(phone.ends == [.ended("하나.", why)], "\(why.rawValue): only what was settled stays")

  let answered = Phone()
  answered.start()
  answered.say("하나 둘")
  answered.session.halt(why)
  answered.time += 600
  answered.session.tick()
  answered.say("하나 둘.", last: true)
  check(answered.ends == [.ended("하나 둘.", why)], "\(why.rawValue): a phone that slept for ten minutes still gets the last word")
}

do {
  let phone = Phone()
  phone.start()
  phone.say("하나.", closes: true)
  phone.say("둘")
  phone.ear.hear?(.failed)
  check(phone.ends == [.ended("하나.", .failed)] && phone.ear.calls.last == "drop", "the recognizer breaks: only what was settled stays")
  phone.start(2)
  phone.session.stop(2)
  phone.ear.hear?(.failed)
  check(phone.ends.last == .ended("", .stopped), "stopping without having said anything is not a failure")
  phone.ear.refuses = true
  check((try? phone.session.start(3, locale: "ko-KR")) == nil && !phone.session.isGoing, "a refusal leaves nothing going")
  phone.ear.refuses = false
  phone.start(4)
  check(phone.session.isGoing, "and the next press works")
  let before = phone.events.count
  phone.session.drop()
  check(phone.events.count == before && phone.ear.calls.last == "drop", "the app's JS is gone: closed without a word")
}

#if os(iOS)
checkSystem()
#endif

print(failures == 0 ? "PASS" : "FAILED \(failures)")
exit(failures == 0 ? 0 : 1)

import Foundation

// =============================================================================
// One go of dictation, from the microphone opening to the last word (#8098, ADR-0232).
//
// Nothing here knows Speech or AVFAudio: `MomoDictationEar` is the microphone and the recognizer together, and sim-check
// puts a pretend one in its place. Everything runs on one serial queue, the caller's.
//
// The rules:
//   - the microphone closes first, always. What was already said may then take a moment to settle.
//   - only the person's own cancel throws words away.
//   - what the recognizer had not settled is kept only when the person ended the go (or its time ran out).
//   - every go ends exactly once, also when the recognizer never answers.
// =============================================================================

enum MomoDictationEnd: String {
  /** The person ended it, or the recognizer said it was done. */
  case stopped
  /** The time of one go ran out. */
  case limit
  /** The app went to the back or the phone was locked. */
  case left
  /** A call, another app's sound, or a headset that was pulled. */
  case interrupted
  /** The person threw it away. */
  case cancelled
  case failed

  var keepsUnsettled: Bool { self == .stopped || self == .limit }
}

enum MomoDictationHearing {
  /** `closes`: this utterance does not change any more. `last`: nor does anything come after it. */
  case text(String, closes: Bool, last: Bool)
  case failed
}

protocol MomoDictationEar: AnyObject {
  /** How loud it is now, 0...1. */
  var level: Double { get }
  /** Opens the microphone and an on-device recognizer. Throws before any sound is taken. */
  func open(locale: String, hear: @escaping (MomoDictationHearing) -> Void) throws
  /** Closes the microphone. The recognizer goes on with what it already has. */
  func close()
  /** Closes everything. */
  func drop()
}

final class MomoDictationSession {
  enum Event: Equatable {
    case heard(String)
    case level(Double, left: TimeInterval)
    /** The microphone is closed and the last words are settling. */
    case closing(MomoDictationEnd)
    case ended(String, MomoDictationEnd)
  }

  static let limit: TimeInterval = 60
  static let ticksPerSecond = 15
  /**
   * How long the last words may take to settle, counted in ticks: a phone that puts the app to sleep in between stops the
   * ticks too, so coming back is not taken for the time having run out.
   */
  static let settleTicks = 3 * ticksPerSecond

  private struct Go {
    let id: Int
    let startedAt: TimeInterval
    var transcript = MomoDictationTranscript()
    var closing: MomoDictationEnd?
    var ticksClosing = 0
  }

  private let ear: MomoDictationEar
  private let now: () -> TimeInterval
  private let emit: (Int, Event) -> Void
  private var go: Go?

  var isGoing: Bool { go != nil }

  init(
    ear: MomoDictationEar, now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
    emit: @escaping (Int, Event) -> Void
  ) {
    self.ear = ear
    self.now = now
    self.emit = emit
  }

  func start(_ id: Int, locale: String) throws {
    // Two at once cannot be: the one before ends with what it had settled.
    if let go { end(go.transcript.settled, .interrupted) }
    go = Go(id: id, startedAt: now())
    do {
      try ear.open(locale: locale) { [weak self] in self?.hear($0, id) }
    } catch {
      go = nil
      throw error
    }
  }

  func stop(_ id: Int) {
    if go?.id == id { close(.stopped) }
  }

  func cancel(_ id: Int) {
    if go?.id == id { end("", .cancelled) }
  }

  /** Something other than the person ends it. While the last words settle the microphone is closed already. */
  func halt(_ why: MomoDictationEnd) {
    close(why)
  }

  /** Nobody is there to hear about it any more. */
  func drop() {
    go = nil
    ear.drop()
  }

  /** Called `ticksPerSecond` times a second while a go is on. */
  func tick() {
    guard let going = go else { return }
    if going.closing != nil {
      go?.ticksClosing += 1
      if going.ticksClosing + 1 >= Self.settleTicks { endClosing() }
      return
    }
    let left = Self.limit - (now() - going.startedAt)
    if left > 0 {
      emit(going.id, .level(ear.level, left: left))
    } else {
      close(.limit)
    }
  }

  private func hear(_ hearing: MomoDictationHearing, _ id: Int) {
    // A result of a go that is over, or was thrown away.
    guard let going = go, going.id == id else { return }
    switch hearing {
    case .text(let text, let closes, let last):
      go?.transcript.hear(text, closes: closes)
      let heard = go?.transcript.heard ?? ""
      if last {
        end(heard, going.closing ?? .stopped)
      } else if heard != going.transcript.heard {
        emit(id, .heard(heard))
      }
    case .failed:
      // After the microphone closed this is also how the recognizer says that nobody spoke.
      if going.closing != nil { endClosing() } else { end(going.transcript.settled, .failed) }
    }
  }

  private func close(_ why: MomoDictationEnd) {
    guard let going = go, going.closing == nil else { return }
    go?.closing = why
    ear.close()
    emit(going.id, .closing(why))
  }

  /** The recognizer did not get to its last word. */
  private func endClosing() {
    guard let going = go, let why = going.closing else { return }
    end(why.keepsUnsettled ? going.transcript.heard : going.transcript.settled, why)
  }

  private func end(_ text: String, _ why: MomoDictationEnd) {
    guard let going = go else { return }
    go = nil
    ear.drop()
    emit(going.id, .ended(text, why))
  }
}

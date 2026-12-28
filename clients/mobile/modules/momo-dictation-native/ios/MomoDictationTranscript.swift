import Foundation

/**
 * The words of one go, put together from what the recognizer says (#8098, ADR-0232).
 *
 * The recognizer repeats itself: every result replaces the one before it. Some versions carry the whole go in each result.
 * Others close an utterance at a pause and begin the next result from nothing, and taking that one as it is would throw
 * away what was said before the pause. This handles both, so it does not matter which one the phone has.
 */
struct MomoDictationTranscript: Equatable {
  /** Utterances the recognizer has closed. They do not change any more. */
  private(set) var settled = ""
  /** The utterance it is still changing its mind about. */
  private(set) var open = ""

  var heard: String { Self.joined(settled, open) }

  mutating func hear(_ result: String, closes: Bool) {
    let text = result.trimmingCharacters(in: .whitespacesAndNewlines)
    // An empty last result takes nothing back.
    if !text.isEmpty {
      let new = Self.letters(text)
      if !settled.isEmpty, new.hasPrefix(Self.letters(settled)) {
        // It carries the closed utterances too.
        settled = ""
      } else if closes, open.isEmpty, Self.letters(settled).hasSuffix(new) {
        // The utterance that was just closed, once more. A word the person says twice comes as a result that is open first.
        return
      } else if new.count * 2 < Self.letters(open).count {
        // It began again without closing the last one: a result never loses half of its words otherwise.
        settled = heard
      }
      open = text
    }
    if closes {
      settled = heard
      open = ""
    }
  }

  private static func joined(_ a: String, _ b: String) -> String {
    a.isEmpty || b.isEmpty ? a + b : a + " " + b
  }

  /** Spacing and punctuation change between results; the letters are what tells two of them apart. */
  private static func letters(_ text: String) -> String {
    String(text.lowercased().filter { $0.isLetter || $0.isNumber })
  }
}

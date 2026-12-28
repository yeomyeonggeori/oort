import AVFAudio

// =============================================================================
// The microphone (#8098). The one file of the app that may open it; __tests__/projectShape.test.ts looks for any other.
//
// The audio session is borrowed: what the app had is remembered before, and given back once when the microphone closes,
// whichever way it closes.
// =============================================================================

final class MomoDictationMicrophone {
  private struct Before {
    let category: AVAudioSession.Category
    let mode: AVAudioSession.Mode
    let policy: AVAudioSession.RouteSharingPolicy
    let options: AVAudioSession.CategoryOptions
  }

  private let meter = MomoDictationMeter()
  private var engine: AVAudioEngine?
  private var before: Before?

  var level: Double { meter.level }

  func open(_ take: @escaping (AVAudioPCMBuffer) -> Void) throws {
    let session = AVAudioSession.sharedInstance()
    before = Before(
      category: session.category, mode: session.mode, policy: session.routeSharingPolicy, options: session.categoryOptions)
    // `.record` pauses other sound while the person speaks. It goes on in `close`.
    try session.setCategory(.record, mode: .measurement)
    try session.setActive(true)

    // Only now: the input's format is the route's, and there is no route before the session is active.
    let engine = AVAudioEngine()
    let input = engine.inputNode
    let format = input.outputFormat(forBus: 0)
    // `installTap` raises an exception that Swift cannot catch when there is no input.
    guard format.sampleRate > 0, format.channelCount > 0 else { throw MomoDictationRefusal.microphone }
    self.engine = engine
    input.installTap(onBus: 0, bufferSize: 1024, format: format) { [meter] buffer, _ in
      take(buffer)
      meter.take(buffer)
    }
    engine.prepare()
    try engine.start()
  }

  /** Once for every opening: whatever comes after finds nothing left to do. */
  func close() {
    if let engine {
      engine.inputNode.removeTap(onBus: 0)
      engine.stop()
    }
    engine = nil
    meter.reset()
    guard let before else { return }
    self.before = nil
    let session = AVAudioSession.sharedInstance()
    // First let go, so the music that was paused is told to go on; then put back what the app had.
    try? session.setActive(false, options: .notifyOthersOnDeactivation)
    try? session.setCategory(before.category, mode: before.mode, policy: before.policy, options: before.options)
  }
}

/** How loud the last buffer was, 0...1. Written on the audio thread and read on the session's queue. */
final class MomoDictationMeter: @unchecked Sendable {
  private let lock = NSLock()
  private var last = 0.0

  var level: Double { lock.withLock { last } }

  func reset() { lock.withLock { last = 0 } }

  func take(_ buffer: AVAudioPCMBuffer) {
    guard let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return }
    var sum: Float = 0
    for at in 0..<Int(buffer.frameLength) { sum += samples[at] * samples[at] }
    let level = Self.level(rms: Double((sum / Float(buffer.frameLength)).squareRoot()))
    lock.withLock { last = level }
  }

  /** A quiet room is about -50 dB and a voice close to the phone about -10. */
  static func level(rms: Double) -> Double {
    guard rms > 0 else { return 0 }
    return min(1, max(0, (20 * log10(rms) + 50) / 40))
  }
}

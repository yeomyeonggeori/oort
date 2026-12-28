import ExpoModulesCore

// =============================================================================
// MomoDictation: what JS can ask for (#8098, ADR-0232 addendum 1). `src/lib/dictation.ts` is the only caller.
//
// JS names each go with a number and every event carries it, so a word that arrives after the person threw the go away
// belongs to nobody. Words cross as text and only the final ones are for the draft; sound never crosses.
// =============================================================================

public class MomoDictationNativeModule: Module {
  /** Opening and closing the audio session can take a while, so neither happens on the main thread. */
  private let queue = DispatchQueue(label: "app.momo.dictation", qos: .userInitiated)
  private var watch: MomoDictationWatch?
  private var timer: DispatchSourceTimer?
  private lazy var session = MomoDictationSession(ear: MomoDictationSpeechEar(queue: queue)) { [weak self] id, event in
    self?.send(id, event)
  }

  public func definition() -> ModuleDefinition {
    Name("MomoDictation")

    Events("onHeard", "onLevel", "onClosing", "onEnded")

    OnCreate { startWatching() }

    OnDestroy {
      watch = nil
      queue.async { [self] in
        timer?.cancel()
        session.drop()
      }
    }

    // Asks nobody anything: it only looks.
    AsyncFunction("availability") { (locale: String) -> [String: Any] in
      [
        "onDevice": MomoDictationSpeechEar.onDevice(locale) != nil,
        "permission": MomoDictationPermission.now.rawValue,
      ]
    }.runOnQueue(queue)

    AsyncFunction("askPermission") { (promise: Promise) in
      MomoDictationPermission.ask { promise.resolve($0.rawValue) }
    }

    AsyncFunction("start") { (id: Int, locale: String) throws in
      do {
        guard MomoDictationPermission.now == .granted else { throw MomoDictationRefusal.denied }
        try session.start(id, locale: locale)
        startTicking()
      } catch let refusal as MomoDictationRefusal {
        throw Exception(name: "MomoDictationRefusal", description: "Dictation did not start.", code: refusal.rawValue)
      }
    }.runOnQueue(queue)

    AsyncFunction("stop") { (id: Int) in session.stop(id) }.runOnQueue(queue)
    AsyncFunction("cancel") { (id: Int) in session.cancel(id) }.runOnQueue(queue)
  }

  private func startWatching() {
    watch = MomoDictationWatch(queue: queue) { [weak self] why in self?.session.halt(why) }
  }

  private func startTicking() {
    timer?.cancel()
    let timer = DispatchSource.makeTimerSource(queue: queue)
    let every = 1.0 / Double(MomoDictationSession.ticksPerSecond)
    timer.schedule(deadline: .now() + every, repeating: every, leeway: .milliseconds(10))
    timer.setEventHandler { [weak self] in
      guard let self else { return }
      self.session.tick()
      if !self.session.isGoing { self.stopTicking() }
    }
    self.timer = timer
    timer.resume()
  }

  private func stopTicking() {
    timer?.cancel()
    timer = nil
  }

  private func send(_ id: Int, _ event: MomoDictationSession.Event) {
    switch event {
    case .heard(let text): sendEvent("onHeard", ["id": id, "text": text])
    case .level(let level, let left): sendEvent("onLevel", ["id": id, "level": level, "left": left])
    case .closing(let why): sendEvent("onClosing", ["id": id, "why": why.rawValue])
    case .ended(let text, let why): sendEvent("onEnded", ["id": id, "text": text, "why": why.rawValue])
    }
  }
}

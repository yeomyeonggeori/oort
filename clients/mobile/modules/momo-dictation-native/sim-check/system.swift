import AVFAudio
import Speech
import UIKit

/** The real files against the simulator's own system. No microphone is opened. */
func checkSystem() {
  let locales = ["ko-KR", "en-US", "ja-JP", "zh-Hans", "zh-Hant", "es-419", "fr-FR"]
  for locale in locales {
    let known = SFSpeechRecognizer(locale: Locale(identifier: locale))
    print("info: \(locale) → \(known?.locale.identifier ?? "none"), on this phone by itself: \(known?.supportsOnDeviceRecognition ?? false)")
    check(known != nil, "the app's language \(locale) is one the recognizer knows")
  }
  check(MomoDictationSpeechEar.onDevice("tlh") == nil, "a language it does not know is a no")

  // One that the recognizer knows and this phone cannot do by itself: the one that would send the sound away.
  let refused = locales.first { MomoDictationSpeechEar.onDevice($0) == nil }
  check(refused != nil, "there is a language here to refuse")
  let session = AVAudioSession.sharedInstance()
  let before = (session.category, session.mode, session.categoryOptions)
  let ear = MomoDictationSpeechEar(queue: DispatchQueue(label: "check"))
  do {
    try ear.open(locale: refused ?? "") { _ in check(false, "a phone that cannot must hear nothing") }
    check(false, "a phone that cannot must refuse")
  } catch {
    check(error as? MomoDictationRefusal == .unsupported, "\(refused ?? "") is refused")
  }
  ear.drop()
  check(before == (session.category, session.mode, session.categoryOptions), "and the audio session was not touched")

  var halts: [MomoDictationEnd] = []
  let queue = DispatchQueue(label: "check")
  var watch: MomoDictationWatch? = MomoDictationWatch(queue: queue) { halts.append($0) }
  let center = NotificationCenter.default
  func post(_ name: Notification.Name, _ info: [String: UInt] = [:]) { center.post(name: name, object: nil, userInfo: info) }
  post(UIApplication.willResignActiveNotification)
  post(AVAudioSession.interruptionNotification, [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.ended.rawValue])
  post(AVAudioSession.routeChangeNotification, [AVAudioSessionRouteChangeReasonKey: AVAudioSession.RouteChangeReason.categoryChange.rawValue])
  queue.sync {}
  check(halts.isEmpty, "being inactive, a call that is over and our own change of route end nothing")
  post(UIApplication.didEnterBackgroundNotification)
  post(AVAudioSession.interruptionNotification, [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue])
  post(
    AVAudioSession.routeChangeNotification,
    [AVAudioSessionRouteChangeReasonKey: AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue])
  post(AVAudioSession.mediaServicesWereResetNotification)
  center.post(name: .AVAudioEngineConfigurationChange, object: AVAudioEngine())
  queue.sync {}
  check(
    halts == [.left, .interrupted, .interrupted, .interrupted, .interrupted],
    "the back, a call, a pulled headset, a sound system that restarts and an input that changed do")
  watch = nil
  post(UIApplication.didEnterBackgroundNotification)
  queue.sync {}
  check(watch == nil && halts.count == 5, "and nobody listens after the module is gone")

  let both = MomoDictationPermission.both
  check(
    both(.granted, .granted) == .granted && both(.granted, .denied) == .denied && both(.denied, .undetermined) == .denied
      && both(.granted, .undetermined) == .undetermined,
    "two permissions, one answer")

  let meter = MomoDictationMeter()
  let format = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1)!
  let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1024)!
  buffer.frameLength = 1024
  func level(_ amplitude: Float) -> Double {
    for at in 0..<1024 { buffer.floatChannelData![0][at] = at % 2 == 0 ? amplitude : -amplitude }
    meter.take(buffer)
    return meter.level
  }
  check(level(0) == 0 && level(0.001) == 0 && level(1) == 1, "silence is 0 and shouting is 1")
  check(abs(level(0.1) - 0.75) < 0.01, "a voice is in between")
}

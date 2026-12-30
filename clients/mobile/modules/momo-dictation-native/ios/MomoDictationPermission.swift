import AVFAudio
import Speech

/** The two permissions dictation needs, as one answer: the microphone and speech recognition. */
enum MomoDictationPermission: String {
  case granted
  case denied
  case undetermined

  static var now: MomoDictationPermission { both(microphone, speech) }

  static func both(_ a: MomoDictationPermission, _ b: MomoDictationPermission) -> MomoDictationPermission {
    if a == .denied || b == .denied { return .denied }
    return a == .granted && b == .granted ? .granted : .undetermined
  }

  /** iOS asks each question once. After a no to the first the second is not asked. */
  static func ask(_ done: @escaping (MomoDictationPermission) -> Void) {
    let askSpeech = { (microphone: Bool) in
      guard microphone else { return done(.denied) }
      SFSpeechRecognizer.requestAuthorization { _ in done(now) }
    }
    if #available(iOS 17.0, *) {
      AVAudioApplication.requestRecordPermission(completionHandler: askSpeech)
    } else {
      AVAudioSession.sharedInstance().requestRecordPermission(askSpeech)
    }
  }

  private static var microphone: MomoDictationPermission {
    if #available(iOS 17.0, *) {
      switch AVAudioApplication.shared.recordPermission {
      case .granted: return .granted
      case .undetermined: return .undetermined
      default: return .denied
      }
    }
    switch AVAudioSession.sharedInstance().recordPermission {
    case .granted: return .granted
    case .undetermined: return .undetermined
    default: return .denied
    }
  }

  private static var speech: MomoDictationPermission {
    switch SFSpeechRecognizer.authorizationStatus() {
    case .authorized: return .granted
    case .notDetermined: return .undetermined
    // Restricted: the person cannot change it, but the app is refused all the same.
    default: return .denied
    }
  }
}
